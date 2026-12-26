// "Join Episodes" feature: many short downloaded episodes -> a few ~1 hour
// parts to dub. Thin wrapper around episode_joiner.js's already-isolated
// service object. Extracted verbatim out of server.js.
const express = require('express');
const fs = require('fs');
const path = require('path');
const { resolveLocalFilePath } = require('../lib/paths');
const { isNetworkPath } = require('../lib/security');

module.exports = function createEpisodesRouter({ episodeJoiner }) {
    const router = express.Router();

    router.post('/scan', async (req, res) => {
        const folder = resolveLocalFilePath((req.body || {}).folder);
        if (!folder || !fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) return res.json({ success: false, error: 'Folder not found' });
        try {
            res.json({ success: true, ...(await episodeJoiner.scan(folder)) });
        } catch (e) {
            res.json({ success: false, error: e.message });
        }
    });

    router.post('/join', async (req, res) => {
        const { parts, outDir, seriesName, partNumbers, fileName, soundAhead } = req.body || {};
        if (!outDir || typeof outDir !== 'string' || isNetworkPath(outDir)) return res.json({ success: false, error: 'No output folder' });
        try {
            const jobId = await episodeJoiner.start({ parts, outDir: resolveLocalFilePath(outDir) || outDir, seriesName, partNumbers, fileName, soundAhead });
            res.json({ success: true, jobId });
        } catch (e) {
            res.json({ success: false, error: e.message });
        }
    });

    router.get('/status', (req, res) => {
        const st = episodeJoiner.status(String(req.query.jobId || ''));
        res.json(st ? { success: true, ...st } : { success: false, error: 'Unknown job' });
    });

    router.post('/cancel', (req, res) => {
        res.json({ success: episodeJoiner.cancel(String((req.body || {}).jobId || '')) });
    });

    // Dub Whole Series' "Delete working files when done": the joined parts and their split tabs,
    // once every part is exported. Only files straight inside a "DR Dubber Joined" or "DR Dubber
    // Split" folder (the folders the app makes for them), and only media and their lists - any
    // other path is refused, whatever the page sends.
    router.post('/delete-working', (req, res) => {
        const paths = [].concat((req.body || {}).paths || []).slice(0, 2000);
        let deleted = 0, freed = 0;
        const refused = [];
        for (const p of paths) {
            if (!isWorkingFile(p)) { refused.push(String(p)); continue; }
            try {
                const st = fs.statSync(p);
                if (!st.isFile()) continue;
                fs.rmSync(p, { force: true });
                deleted++;
                freed += st.size;
            } catch (e) { /* already gone */ }
        }
        if (refused.length) console.warn(`[Series] Refused to delete ${refused.length} file(s) outside the app's working folders`);
        res.json({ success: true, deleted, freed, refused: refused.length });
    });

    // "Keep only the joined full video": once Name_Dubbed_full.mp4 exists and is non-empty,
    // remove the individual exported part videos sitting beside it in the same export folder.
    // Never touches keepFile itself or anything outside its folder.
    router.post('/delete-part-exports', (req, res) => {
        const body = req.body || {};
        const keepRaw = resolveLocalFilePath(body.keepFile) || body.keepFile;
        if (!isValidFullKeepFile(keepRaw)) {
            return res.json({ success: false, error: 'Joined full video not found' });
        }
        const keepResolved = path.resolve(keepRaw);
        const paths = [].concat(body.paths || []).slice(0, 2000);
        let deleted = 0, freed = 0;
        const refused = [];
        for (const raw of paths) {
            const p = resolveLocalFilePath(raw) || raw;
            if (!isPartExportFile(p, keepResolved)) { refused.push(String(raw)); continue; }
            try {
                const st = fs.statSync(path.resolve(p));
                if (!st.isFile()) continue;
                fs.rmSync(path.resolve(p), { force: true });
                deleted++;
                freed += st.size;
            } catch (e) { /* already gone */ }
        }
        if (refused.length) console.warn(`[Series] Refused to delete ${refused.length} file(s) outside the full export folder`);
        res.json({ success: true, deleted, freed, refused: refused.length });
    });

    // Dub Whole Series' "Name the folder and videos after the title": the series' exported files
    // get new names in their folder, then the folder a new name beside it. Only files straight
    // inside `dir`, only media / covers / episode lists, the extension kept, and nothing is ever
    // overwritten: a name already taken gets " (2)", " (3)"... A file that can't be renamed (gone,
    // open in a player) keeps its name and is reported; so is the folder.
    // Body: { dir, files: [{ from, to }] (to: a name without extension), folderName }.
    // Answer: { success, dir (where the files are now), files: [{ from, path | error }], folderError }.
    router.post('/rename-exports', (req, res) => {
        const body = req.body || {};
        const dirRaw = resolveLocalFilePath(body.dir) || body.dir;
        if (!isPlainLocalPath(dirRaw)) return res.json({ success: false, error: 'The series folder is not on this computer.' });
        const dir = path.resolve(dirRaw);
        try {
            if (!fs.statSync(dir).isDirectory()) throw new Error();
        } catch (e) {
            return res.json({ success: false, error: 'The series folder is not there any more.' });
        }
        const results = [];
        for (const item of [].concat(body.files || []).slice(0, 2000)) {
            const fromRaw = resolveLocalFilePath(item && item.from) || (item && item.from);
            const name = safeFileName(item && item.to);
            if (!isPlainLocalPath(fromRaw) || !name) { results.push({ from: String(item && item.from), error: 'refused' }); continue; }
            const from = path.resolve(fromRaw);
            const ext = path.extname(from);
            // Straight inside the folder (path.relative ignores case where the disk does: Windows).
            if (path.relative(dir, path.dirname(from)) !== '' || !RENAME_EXTS.has(ext.toLowerCase())) { results.push({ from, error: 'refused' }); continue; }
            try {
                if (!fs.statSync(from).isFile()) throw new Error('not a file');
                const to = freePath(path.dirname(from), name, ext, from);
                if (to !== from) fs.renameSync(from, to);
                results.push({ from, path: to });
            } catch (e) {
                results.push({ from, error: e.code === 'ENOENT' ? 'gone' : e.message });
            }
        }
        let finalDir = dir, folderError = null;
        const folderName = safeFileName(body.folderName);
        if (folderName && folderName !== path.basename(dir)) {
            try {
                const to = freePath(path.dirname(dir), folderName, '', dir);
                if (to !== dir) fs.renameSync(dir, to);
                finalDir = to;
            } catch (e) {
                folderError = e.code === 'EBUSY' || e.code === 'EPERM' || e.code === 'EACCES'
                    ? 'a program is using the folder or a video in it - close it and change the title again, or rename the folder by hand'
                    : e.message;
            }
        }
        const moved = (p) => (finalDir === dir ? p : path.join(finalDir, path.basename(p)));
        res.json({ success: true, dir: finalDir, folderError, files: results.map((r) => (r.path ? { from: r.from, path: moved(r.path) } : r)) });
    });

    return router;
};

const RENAME_EXTS = new Set(['.mp4', '.mkv', '.mov', '.m4v', '.webm', '.mp3', '.m4a', '.wav', '.jpg', '.txt']);
function isPlainLocalPath(p) {
    return typeof p === 'string' && path.isAbsolute(p) && !isNetworkPath(p) && !p.split(/[\\/]/).includes('..');
}
// A name Windows and macOS both accept: no reserved characters, no trailing dots or spaces, not
// too long for the path ("" when nothing is left).
function safeFileName(s) {
    const name = String(s || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '');
    return Array.from(name).slice(0, 100).join('').trim();
}
// dir/name+ext, or "name (2)"... when that is taken by another file. `self` (what is being
// renamed) doesn't count as taken: on a disk that ignores case, a name that only changes case is
// the same file, renamed in place.
function freePath(dir, name, ext, self) {
    const selfIno = fs.statSync(self).ino;
    for (let n = 1; n < 1000; n++) {
        const p = path.join(dir, `${name}${n > 1 ? ` (${n})` : ''}${ext}`);
        // Same name but for case, and the same file (FAT reports every file's id as 0, but it
        // ignores case too, so the names alone tell it there).
        const sameFile = () => p.toLowerCase() === self.toLowerCase() && fs.statSync(p).ino === selfIno;
        if (p === self || !fs.existsSync(p) || sameFile()) return p;
    }
    throw new Error('no free name');
}
module.exports.safeFileName = safeFileName;

const WORKING_DIRS = new Set(['DR Dubber Joined', 'DR Dubber Split']);
const WORKING_EXTS = new Set(['.mp4', '.mkv', '.mov', '.m4v', '.webm', '.m4a', '.mp3', '.txt']);
const EXPORT_VIDEO_EXTS = new Set(['.mp4', '.mkv', '.mov', '.m4v', '.webm']);
function isWorkingFile(p) {
    if (typeof p !== 'string' || !path.isAbsolute(p) || isNetworkPath(p)) return false;
    const resolved = path.resolve(p);
    if (resolved !== path.normalize(p)) return false; // no "..", no tricks
    return WORKING_DIRS.has(path.basename(path.dirname(resolved))) && WORKING_EXTS.has(path.extname(resolved).toLowerCase());
}
function isValidFullKeepFile(keepFile) {
    if (typeof keepFile !== 'string' || !path.isAbsolute(keepFile) || isNetworkPath(keepFile)) return false;
    const resolved = path.resolve(keepFile);
    if (resolved !== path.normalize(keepFile)) return false;
    if (!EXPORT_VIDEO_EXTS.has(path.extname(resolved).toLowerCase())) return false;
    try {
        const st = fs.statSync(resolved);
        return st.isFile() && st.size > 0;
    } catch (e) {
        return false;
    }
}
function isPartExportFile(p, keepFile) {
    if (typeof p !== 'string' || !path.isAbsolute(p) || isNetworkPath(p)) return false;
    if (typeof keepFile !== 'string' || !path.isAbsolute(keepFile) || isNetworkPath(keepFile)) return false;
    const resolved = path.resolve(p);
    const keepResolved = path.resolve(keepFile);
    if (resolved !== path.normalize(p) || keepResolved !== path.normalize(keepFile)) return false;
    if (resolved === keepResolved) return false;
    if (path.dirname(resolved) !== path.dirname(keepResolved)) return false;
    return EXPORT_VIDEO_EXTS.has(path.extname(resolved).toLowerCase());
}
module.exports.isWorkingFile = isWorkingFile;
module.exports.isPartExportFile = isPartExportFile;
