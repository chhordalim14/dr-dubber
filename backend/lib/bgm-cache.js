// Helpers for BGM isolation (/api/remove-vocals and friends), kept out of
// server.js so they can be tested on their own:
//  - a result cache, so the same tab is never separated twice (a series run,
//    a Continue after a pause or a re-isolate all reuse the stems in a second);
//  - the answer /api/bgm-job-status gives for a job id;
//  - how many CPU threads each separator may use;
//  - killing a separator's whole process tree when the user presses Stop.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const CACHE_FOLDER = 'bgm-cache';
const BGM_FILE = 'accompaniment.wav';
const VOCAL_FILE = 'vocals.wav';
const META_FILE = 'meta.json';
const GB = 1024 ** 3;
// Stems used this recently belong to a part that is being dubbed, waiting for its export, or
// prepared early (Dub Whole Series): three parts of 8 tabs are ~8 GB, over the cache's 4 GB, and
// pruning for size took the oldest first - the ones an export was about to read.
const IN_USE_MS = 3 * 60 * 60 * 1000;
// ...unless the disk is this short of room: then size wins, as before.
const IN_USE_MIN_FREE = 20 * GB;
// The next part's stems are only made early with this much room left.
const EARLY_MIN_FREE = 25 * GB;

function freeBytes(dir) {
    try { const st = fs.statfsSync(dir); return st.bavail * st.bsize; } catch (e) { return null; }
}

// Why the next part's BGM is not isolated early, or null. FFmpeg's own separation is not
// cached, so doing it early would only do it twice.
function earlyStemsHold({ separatedDir, engine, free = freeBytes(separatedDir) }) {
    if (engine === 'ffmpeg') return 'FFmpeg separation is not kept for later';
    if (free !== null && free < EARLY_MIN_FREE) return `only ${(free / GB).toFixed(0)} GB free on the disk`;
    return null;
}

// Anything that changes the sound of the stems is part of the key: the file
// itself (path, size and modified time - a re-split tab with the same name gets
// a new key) and the engine + model that separated it.
function bgmCacheKey({ sourcePath, size, mtimeMs, engine, model }) {
    let p = path.resolve(String(sourcePath || ''));
    // Windows paths are case-insensitive: C:\A.mp4 and c:\a.mp4 are one file.
    if (process.platform === 'win32') p = p.toLowerCase();
    const parts = [p, Number(size) || 0, Math.round(Number(mtimeMs) || 0), String(engine || ''), String(model || '')];
    return crypto.createHash('sha1').update(parts.join('|')).digest('hex');
}

function cacheKeyForFile(sourcePath, engine, model) {
    try {
        const st = fs.statSync(sourcePath);
        if (!st.isFile()) return null;
        return bgmCacheKey({ sourcePath, size: st.size, mtimeMs: st.mtimeMs, engine, model });
    } catch (e) {
        return null;
    }
}

function cacheDirFor(separatedDir, key) {
    return path.join(separatedDir, CACHE_FOLDER, key);
}

function nonEmptyFile(p) {
    try {
        const st = fs.statSync(p);
        return st.isFile() && st.size > 0;
    } catch (e) {
        return false;
    }
}

// A hit needs both stems and meta.json (written last, so a half-written entry
// never counts). Returns { bgm, vocal, method } or null.
function lookupCachedStems(separatedDir, key) {
    if (!key) return null;
    const dir = cacheDirFor(separatedDir, key);
    const bgm = path.join(dir, BGM_FILE);
    const vocal = path.join(dir, VOCAL_FILE);
    const metaPath = path.join(dir, META_FILE);
    if (!nonEmptyFile(bgm) || !nonEmptyFile(vocal) || !nonEmptyFile(metaPath)) return null;
    let meta = {};
    try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) || {}; } catch (e) { return null; }
    // Touch meta.json so pruning counts from the last use, not from when it was made.
    try { const now = new Date(); fs.utimesSync(metaPath, now, now); } catch (e) {}
    return { bgm, vocal, method: meta.method || null };
}

function moveFile(from, to) {
    try {
        fs.renameSync(from, to);
    } catch (e) {
        // Different drive (custom storage folder): copy, then drop the original.
        fs.copyFileSync(from, to);
        try { fs.unlinkSync(from); } catch (e2) {}
    }
}

// Moves freshly separated stems into the cache and returns their new paths.
// The entry is built in a temp folder and renamed into place, so a crash
// half-way never leaves an entry that looks complete. Returns null (and the
// caller keeps using the original files) if anything goes wrong.
function storeStems(separatedDir, key, { bgm, vocal, method, source }) {
    if (!key || !nonEmptyFile(bgm) || !nonEmptyFile(vocal)) return null;
    const finalDir = cacheDirFor(separatedDir, key);
    const existing = lookupCachedStems(separatedDir, key);
    if (existing) return existing; // another run of the same tab got there first
    const tmpDir = `${finalDir}.tmp-${process.pid}-${Date.now()}`;
    try {
        fs.mkdirSync(tmpDir, { recursive: true });
        moveFile(bgm, path.join(tmpDir, BGM_FILE));
        moveFile(vocal, path.join(tmpDir, VOCAL_FILE));
        fs.writeFileSync(path.join(tmpDir, META_FILE), JSON.stringify({ method: method || null, source: source || null, created: Date.now() }));
        fs.rmSync(finalDir, { recursive: true, force: true });
        fs.renameSync(tmpDir, finalDir);
        try { pruneBgmCacheDefault(separatedDir); } catch (e) {}
        return { bgm: path.join(finalDir, BGM_FILE), vocal: path.join(finalDir, VOCAL_FILE), method: method || null };
    } catch (e) {
        // Put the stems back where the caller expects them before giving up.
        try { if (!fs.existsSync(bgm)) moveFile(path.join(tmpDir, BGM_FILE), bgm); } catch (e2) {}
        try { if (!fs.existsSync(vocal)) moveFile(path.join(tmpDir, VOCAL_FILE), vocal); } catch (e2) {}
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e2) {}
        return null;
    }
}

function dirSizeBytes(dir) {
    let size = 0;
    try {
        const files = fs.readdirSync(dir);
        for (const file of files) {
            try {
                const st = fs.statSync(path.join(dir, file));
                if (st.isFile()) size += st.size;
            } catch (e) {}
        }
    } catch (e) {}
    return size;
}

// Stems are ~100 MB each per 9-minute tab, so entries not used for maxAgeMs
// are deleted (and so are leftovers from crashed or stopped runs).
// If maxBytes is provided (> 0), least recently used stems are pruned until
// total cache size is within budget.
// Entries used in the last keepRecentMs are not pruned for size.
function pruneBgmCache(separatedDir, maxAgeMs, now = Date.now(), maxBytes = 0, keepRecentMs = 0) {
    const root = path.join(separatedDir, CACHE_FOLDER);
    let removed = 0;
    let names = [];
    try { names = fs.readdirSync(root); } catch (e) { return 0; }
    const validEntries = [];
    for (const name of names) {
        const dir = path.join(root, name);
        let lastUse = 0;
        try {
            lastUse = name.includes('.tmp-') ? fs.statSync(dir).mtimeMs : fs.statSync(path.join(dir, META_FILE)).mtimeMs;
        } catch (e) {
            try { lastUse = fs.statSync(dir).mtimeMs; } catch (e2) { continue; }
        }
        if (now - lastUse > maxAgeMs || name.includes('.tmp-')) {
            try { fs.rmSync(dir, { recursive: true, force: true }); removed++; } catch (e) {}
        } else {
            validEntries.push({ dir, lastUse, size: maxBytes > 0 ? dirSizeBytes(dir) : 0 });
        }
    }
    if (maxBytes > 0 && validEntries.length > 0) {
        let totalBytes = validEntries.reduce((sum, e) => sum + e.size, 0);
        if (totalBytes > maxBytes) {
            validEntries.sort((a, b) => a.lastUse - b.lastUse);
            for (const entry of validEntries) {
                if (totalBytes <= maxBytes || now - entry.lastUse < keepRecentMs) break; // oldest first: the rest are newer
                try {
                    fs.rmSync(entry.dir, { recursive: true, force: true });
                    removed++;
                    totalBytes -= entry.size;
                } catch (e) {}
            }
        }
    }
    return removed;
}

// The cache's usual prune: 14 days, 4 GB, stems in use kept while the disk has room.
function pruneBgmCacheDefault(separatedDir, { now = Date.now(), free = freeBytes(separatedDir) } = {}) {
    const keepRecentMs = free === null || free >= IN_USE_MIN_FREE ? IN_USE_MS : 0;
    return pruneBgmCache(separatedDir, 14 * 24 * 60 * 60 * 1000, now, 4 * GB, keepRecentMs);
}

// /api/bgm-job-status answer. An id the server never saw (or forgot after a
// restart) is a failure: answering "done" made the app wait for stems that
// never existed.
function jobStatusFor(jobs, jobId) {
    const job = jobId ? jobs.get(jobId) : null;
    if (!job) return { success: false, status: 'unknown', error: 'Unknown job' };
    return job;
}

// Threads per separator: the app runs `parallelJobs` separations at once (2 for
// Isolate All), so each gets its share of the CPU instead of every torch
// process grabbing all cores and fighting the others.
function pickSeparatorThreads(cpuCount, parallelJobs) {
    const cpus = Math.max(1, Math.floor(Number(cpuCount) || 1));
    const jobs = Math.max(1, Math.floor(Number(parallelJobs) || 1));
    return Math.max(1, Math.floor(cpus / jobs));
}

// Stop must end the separator and everything it started (vocal_separator.py
// runs Demucs/Spleeter as its own child process). On Windows taskkill /T walks
// the tree; elsewhere the separator is started in its own process group
// (spawn detached) and the whole group is killed.
function killProcessTree(child) {
    if (!child || !child.pid || child.exitCode !== null || child.signalCode) return false;
    try {
        if (process.platform === 'win32') {
            const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
            killer.on('error', () => { try { child.kill('SIGKILL'); } catch (e) {} });
        } else {
            try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { child.kill('SIGKILL'); }
        }
        return true;
    } catch (e) {
        return false;
    }
}

// Where a separator did its work, for the log: the GPU, or the CPU and why. On 2026-12-21/22
// every tab of a series went through the CPU (Settings said CPU), 3-6 min a tab, and the log
// only said "(cpu)". device: what the Python answered ("mps", "cuda", "gpu" or "cpu").
function separatorDeviceNote({ device, askedGpu, voxHeld, gpuError } = {}) {
    const d = String(device || 'cpu').toLowerCase();
    if (d === 'mps') return 'on the Apple GPU';
    if (d === 'cuda') return 'on the NVIDIA GPU';
    if (d !== 'cpu') return 'on the GPU';
    if (gpuError) return `on the CPU: the GPU failed (${String(gpuError).replace(/\s+/g, ' ').slice(0, 200)})`;
    if (!askedGpu) return 'on the CPU: Settings > GPU or CPU is set to CPU';
    if (voxHeld) return 'on the CPU: VoxCPM2 is holding the GPU';
    return 'on the CPU: no GPU it can use on this computer';
}

module.exports = {
    CACHE_FOLDER,
    bgmCacheKey,
    cacheKeyForFile,
    cacheDirFor,
    lookupCachedStems,
    storeStems,
    pruneBgmCache,
    pruneBgmCacheDefault,
    earlyStemsHold,
    jobStatusFor,
    pickSeparatorThreads,
    killProcessTree,
    separatorDeviceNote,
};
