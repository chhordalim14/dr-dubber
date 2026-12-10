// Split Movie: cut one long movie (2-3 hours) into ~30 minute parts that are dubbed as
// separate projects. Each part transcribes/translates on its own, so a quota wall or a
// failed chunk only costs that part - finished parts are kept, and the rest can be done
// later (e.g. the next day, when the keys' daily quota has reset).
//
// Parts are stream-copied (no re-encode, takes seconds) with FFmpeg's segment muxer, so
// they are contiguous: no gap, no overlap, and joining the dubbed parts back together
// (Join Episodes) gives the original timeline. Copy cuts can only happen on a video
// keyframe, so each cut is placed on a keyframe that falls inside a quiet moment near the
// even-split point - a line of dialogue is not cut in half.
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const SEARCH_WINDOW_SEC = 90;   // look up to this far either side of each even-split point...
const SEARCH_WINDOW_SHARE = 0.15; // ...but no more than 15% of a part, so short parts stay even
const MIN_PART_SEC = 60;
// An episode's start (from "<part>_episodes.txt", whole seconds) is cut on the keyframe this
// close to it: every episode starts on a keyframe in a joined part.
const EPISODE_SNAP_SEC = 1.5;
const COPY_EXTS = new Set(['.mp4', '.m4v', '.mov', '.mkv', '.webm']); // other containers are re-wrapped as .mkv
// Audio-only files (audio dramas): AAC and MP3 are cut by stream copy into their own
// container; any other codec (WMA, AC3, FLAC, Opus...) is converted to AAC .m4a.
const AUDIO_COPY = { aac: '.m4a', mp3: '.mp3' };
// "Under 4 GB" (Dub Whole Series' logo-only full video): 4,000,000,000 bytes, which is under
// 4 GiB too, so it holds for upload limits and for FAT32 USB drives alike. Pieces are aimed at
// 90% of it: cutting at an episode start makes them a little uneven.
const SIZE_LIMIT_BYTES = 4e9;
const SIZE_AIM_SHARE = 0.9;

function fmtClock(sec) {
    const s = Math.max(0, Math.round(sec));
    return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

// Where each episode starts in a joined part (Join Episodes / Dub Whole Series write
// "<part>_episodes.txt" beside it: "00:02:31 EP2" per line), in seconds from the part's start.
// Empty for any other file.
function episodeStartsFor(file) {
    try {
        const list = file.replace(/\.(?:mp4|m4a)$/i, '_episodes.txt');
        if (list === file || !fs.existsSync(list)) return [];
        return fs.readFileSync(list, 'utf8').split(/\r?\n/)
            .map(l => /^(\d+):(\d{2}):(\d{2})\s/.exec(l.trim()))
            .filter(Boolean)
            .map(m => +m[1] * 3600 + +m[2] * 60 + +m[3])
            .filter(t => t > 0);
    } catch (e) {
        return [];
    }
}

// For each even-split point: the episode start to cut at instead, or null. A tab then holds
// whole episodes - an episode's end is a natural break, while a cut inside one splits a scene
// and Gemini hears its first line without the one before. Only an episode start within half
// a tab of the point is taken, so long episodes are still split near the chosen tab length.
function episodeAnchors(targetsRel, episodeStarts, duration) {
    const tabLen = targetsRel.length ? duration / (targetsRel.length + 1) : duration;
    let prev = 0;
    return targetsRel.map((t) => {
        const near = episodeStarts
            .filter(s => Math.abs(s - t) <= tabLen / 2 && s >= prev + MIN_PART_SEC && s <= duration - MIN_PART_SEC)
            .sort((a, b) => Math.abs(a - t) - Math.abs(b - t))[0];
        if (near === undefined) return null;
        prev = near;
        return near;
    });
}

function createVideoSplitter({ getFFmpegBinary, getFFprobeBinary, trackProcess }) {
    const jobs = new Map();

    const probe = (file) => new Promise((resolve) => {
        execFile(getFFprobeBinary(), ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file],
            { timeout: 60000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
                // ffprobe's own reason ("<path>: Invalid data found..."), without the path.
                if (err) return resolve({ error: String(stderr || '').split('\n').map(l => l.trim()).filter(Boolean).pop()?.replace(/^.*?:\s+(?=[A-Z])/, '') || 'unknown error' });
                try { resolve(JSON.parse(stdout)); } catch (e) { resolve({ error: 'unreadable probe output' }); }
            });
    });

    async function inspect(file) {
        if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error('File not found.');
        const info = await probe(file);
        if (info.error) throw new Error(`This file can't be read as a video or audio file (${info.error}).`);
        const streams = info.streams || [];
        // Cover art in MP3/M4A shows up as an image "video" stream - it isn't video.
        const v = streams.find(s => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
        const audios = streams.filter(s => s.codec_type === 'audio');
        const a = audios.find(s => s.disposition && s.disposition.default) || audios[0];
        const duration = parseFloat(info.format && info.format.duration) || 0;
        if (!v && !a) throw new Error('This file has no audio or video.');
        if (!(duration > 0)) throw new Error('Could not read the length of this file.');
        return {
            path: file,
            name: path.basename(file),
            duration,
            startTime: parseFloat(info.format && info.format.start_time) || 0,
            audioOnly: !v,
            videoIndex: v ? v.index : null,
            audioIndex: a ? a.index : null,
            audioCodec: a ? a.codec_name : null,
            audioTracks: audios.length,
            video: v ? { codec: v.codec_name, width: v.width, height: v.height } : null,
        };
    }

    // Spawns a process, keeps a stderr tail, streams stdout lines to onLine.
    function run(job, bin, args, { onLine } = {}) {
        return new Promise((resolve) => {
            const proc = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
            job.proc = proc;
            if (trackProcess) trackProcess(proc);
            let tail = '', buf = '';
            proc.stdout.on('data', (d) => {
                if (!onLine) return;
                buf += d;
                const lines = buf.split('\n');
                buf = lines.pop();
                lines.forEach(onLine);
            });
            proc.stderr.on('data', (d) => { tail = (tail + d).slice(-20000); });
            proc.on('error', (e) => resolve({ code: -1, tail: e.message }));
            proc.on('close', (code) => {
                if (onLine && buf) onLine(buf);
                job.proc = null;
                resolve({ code, tail });
            });
        });
    }

    const partPath = (job, num) => path.join(job.outDir, `${job.baseName}_part${String(num).padStart(2, '0')}${job.ext}`);

    const lastLine = (t) => String(t || '').split('\n').map(l => l.trim()).filter(Boolean).pop() || '';

    // Video keyframes inside the given windows, as { pts, dts } (absolute stream time). pts is
    // when the frame is shown - what the audio lines up with. dts is what the segment muxer
    // compares cut times against; with B-frames it runs a little behind pts (0.16s is common),
    // so cutting "at pts" would skip to the NEXT keyframe, seconds later. Reads packet headers
    // only, so it's fast even for a 3 hour file.
    async function keyframesIn(job, src, windows) {
        const intervals = windows.map(([a, b]) => `${a.toFixed(3)}%${b.toFixed(3)}`).join(',');
        const byPts = new Map();
        await run(job, getFFprobeBinary(), ['-v', 'error', '-select_streams', String(src.videoIndex), '-read_intervals', intervals,
            '-show_entries', 'packet=pts_time,dts_time,flags', '-of', 'csv=p=0', src.path], {
            onLine: (line) => {
                const [ptsStr, dtsStr, flags] = line.trim().split(',');
                if (!flags || !flags.includes('K')) return;
                const pts = parseFloat(ptsStr), dts = parseFloat(dtsStr);
                const shown = Number.isFinite(pts) ? pts : dts;
                if (Number.isFinite(shown)) byPts.set(shown, Number.isFinite(dts) ? dts : shown);
            }
        });
        return [...byPts].map(([pts, dts]) => ({ pts, dts })).sort((a, b) => a.pts - b.pts);
    }

    // Speech-band loudness (dB) of every 0.1s block in [from, to], as [time, dB]. Dramas have
    // music under nearly all dialogue, so a fixed silence threshold rarely fires; comparing
    // blocks with each other finds the pauses between lines anyway. 300-3400 Hz is where
    // voices are. Times come from FFmpeg, not from counting blocks: damaged downloads have
    // stretches that don't decode, and those leave gaps rather than shifting everything after.
    async function loudnessIn(job, src, from, to) {
        const blocks = [];
        let t = null;
        // -ss is relative to the file start; `from` is stream time (keyframe times are too).
        await run(job, getFFmpegBinary(), ['-hide_banner', '-nostats', '-loglevel', 'error', '-max_error_rate', '1',
            '-ss', Math.max(0, from - src.startTime).toFixed(3), '-t', (to - from).toFixed(3), '-i', src.path,
            '-vn', '-sn', '-dn', '-af', 'aresample=16000,aformat=channel_layouts=mono,highpass=f=300,lowpass=f=3400,asetnsamples=n=1600:p=0,' +
            'astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=RMS_level,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-',
            '-f', 'null', '-'], {
            onLine: (line) => {
                const p = line.match(/pts_time:(-?[\d.]+)/);
                if (p) t = from + parseFloat(p[1]);
                const m = line.match(/RMS_level=(\S+)/);
                if (m && t !== null) blocks.push([t, Math.max(-120, parseFloat(m[1]) || -120)]); // "-inf" = digital silence
            }
        });
        return blocks;
    }

    // Best keyframe near `target`: the one in the quietest spot (loudness at the cut, and a
    // little around it), with a small pull towards the even-split point (0.05 dB per second
    // away). "quiet" means the cut is clearly below the typical loudness around it - a pause,
    // not a word.
    function pickCut(target, keyframes, loud, lo, hi) {
        const cands = keyframes.map(k => k.pts).filter(k => k > lo && k < hi);
        if (!cands.length) return null;
        const closest = cands.reduce((a, b) => Math.abs(b - target) < Math.abs(a - target) ? b : a);
        if (!loud.length) return { time: closest, dts: keyframes.find(k => k.pts === closest).dts, quiet: false }; // no audio, or none of it decodes
        const sorted = loud.map(b => b[1]).sort((a, b) => a - b);
        const median = sorted[Math.floor(sorted.length / 2)];
        // Loudest 0.1s block within `reach` of k. No decodable audio there -> unknown, counted as typical.
        const peakNear = (k, reach = 0.3) => {
            let peak = null;
            for (const [bt, db] of loud) if (bt > k - reach - 0.1 && bt < k + reach) peak = peak === null ? db : Math.max(peak, db);
            return peak === null ? median : peak;
        };
        let best = closest, bestScore = Infinity;
        for (const k of cands) {
            // Mostly "is the cut itself in a pause" (±0.1s), partly "is there room around it" (±0.3s).
            const score = 0.6 * peakNear(k, 0.1) + 0.4 * peakNear(k, 0.3) + Math.abs(k - target) * 0.05;
            if (score < bestScore) { best = k; bestScore = score; }
        }
        // Choosing uses ±0.3s so cuts keep a margin; "quiet" only asks whether the cut itself
        // is in a pause, so a keyframe 0.2s before the next line isn't flagged.
        const peak = peakNear(best, 0.1);
        return { time: best, dts: keyframes.find(k => k.pts === best).dts, quiet: peak <= -50 || peak <= median - 10 };
    }

    async function runJob(job) {
        const { src } = job;
        try {
            // 1. Choose cut points.
            job.phase = 'analyzing';
            const n = job.partCount;
            const targets = Array.from({ length: n - 1 }, (_, i) => src.startTime + (i + 1) * src.duration / n);
            const reach = Math.min(SEARCH_WINDOW_SEC, SEARCH_WINDOW_SHARE * src.duration / n);
            const windows = targets.map(t => [Math.max(src.startTime, t - reach), Math.min(src.startTime + src.duration, t + reach)]);
            const anchors = episodeAnchors(targets.map(t => t - src.startTime), episodeStartsFor(src.path), src.duration)
                .map(a => (a === null ? null : src.startTime + a));
            const anchorWindows = anchors.filter(a => a !== null).map(a => [a - EPISODE_SNAP_SEC, a + EPISODE_SNAP_SEC]);
            const keyframes = targets.length && !src.audioOnly ? await keyframesIn(job, src, [...windows, ...anchorWindows]) : [];
            if (job.cancelled) throw new Error('cancelled');
            const cuts = [];
            for (let i = 0; i < targets.length; i++) {
                if (job.cancelled) throw new Error('cancelled');
                const prevCut = cuts.length ? cuts[cuts.length - 1].time : src.startTime;
                const a = anchors[i];
                if (a !== null && a > prevCut + MIN_PART_SEC) {
                    // Cut where the next episode starts (it begins on a keyframe); no loudness check
                    // needed - an episode's end is a break by itself.
                    const k = src.audioOnly ? { pts: a, dts: a }
                        : keyframes.filter(kf => Math.abs(kf.pts - a) <= EPISODE_SNAP_SEC && kf.pts > prevCut + MIN_PART_SEC)
                            .sort((x, y) => Math.abs(x.pts - a) - Math.abs(y.pts - a))[0];
                    if (k) {
                        cuts.push({ time: k.pts, dts: k.dts, quiet: true, episode: true });
                        job.percent = Math.round((i + 1) / targets.length * 15);
                        continue;
                    }
                    // No keyframe at the episode's start (rare): the usual quiet cut near the point.
                }
                const [from, to] = windows[i];
                const loud = await loudnessIn(job, src, from, to);
                const prev = cuts.length ? cuts[cuts.length - 1].time : src.startTime;
                // Audio only: no keyframes, so every 0.1s block is a possible cut (the quietest wins).
                const points = !src.audioOnly ? keyframes
                    : loud.length ? loud.map(([t]) => ({ pts: t, dts: t })) : [{ pts: targets[i], dts: targets[i] }];
                const cut = pickCut(targets[i], points, loud, Math.max(from, prev + MIN_PART_SEC), Math.min(to, src.startTime + src.duration - MIN_PART_SEC));
                if (cut) cuts.push(cut);
                job.percent = Math.round((i + 1) / targets.length * 15);
            }

            // 2. Cut, stream copy. segment_times are relative to the output timeline, which
            // FFmpeg starts at 0 (the input's start_time is subtracted), and are compared with
            // the keyframe's dts. Aim a hair early: the muxer cuts on the first keyframe at or
            // after each time, and the keyframe before is always seconds earlier.
            job.phase = 'splitting';
            const times = cuts.map(c => Math.max(0.01, c.dts - src.startTime - 0.01).toFixed(3));
            const pattern = path.join(job.outDir, `${job.baseName.replace(/%/g, '%%')}_part%02d${job.ext}`);
            const streamArgs = !src.audioOnly
                ? ['-map', `0:${src.videoIndex}`, '-map', '0:a?', '-sn', '-dn', '-c', 'copy']
                : ['-map', `0:${src.audioIndex}`, '-vn', '-sn', '-dn', ...(AUDIO_COPY[src.audioCodec] ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k'])];
            const args = ['-hide_banner', '-nostdin', '-y', '-i', src.path, ...streamArgs,
                '-f', 'segment', '-reset_timestamps', '1', '-avoid_negative_ts', 'make_zero', '-segment_start_number', '1'];
            if (times.length) args.push('-segment_times', times.join(','));
            else args.push('-segment_time', String(Math.ceil(src.duration + 60)));
            if (job.ext === '.mp4' || job.ext === '.m4v' || job.ext === '.mov' || job.ext === '.m4a') {
                args.push('-segment_format_options', 'movflags=+faststart');
                if (src.video && src.video.codec === 'hevc') args.push('-tag:v', 'hvc1');
            }
            args.push('-progress', 'pipe:1', '-nostats', pattern);
            const r = await run(job, getFFmpegBinary(), args, {
                onLine: (line) => {
                    const m = line.match(/^out_time_us=(\d+)/);
                    if (m) job.percent = Math.min(99, 15 + Math.round(parseInt(m[1], 10) / 1e6 / src.duration * 84));
                }
            });
            if (job.cancelled) throw new Error('cancelled');
            if (r.code !== 0) throw new Error(`FFmpeg could not split the video: ${lastLine(r.tail)}`);

            // 3. Report what was written. Durations come from the files themselves.
            const bounds = [src.startTime, ...cuts.map(c => c.time), src.startTime + src.duration];
            let offset = 0;
            for (let i = 0; i < bounds.length - 1; i++) {
                const file = partPath(job, i + 1);
                if (!fs.existsSync(file)) continue;
                const info = await probe(file);
                const duration = parseFloat(info.format && info.format.duration) || (bounds[i + 1] - bounds[i]);
                job.parts.push({ outPath: file, start: offset, duration, quietCut: i === 0 ? true : cuts[i - 1].quiet });
                offset += duration;
            }
            if (!job.parts.length) throw new Error('No parts were written.');
            if (job.underSize) { // startUnderSize checks the pieces and finishes the job
                job.episodeCuts = cuts.filter(c => c.episode).length;
                return;
            }
            const lines = job.parts.map((p, i) => `Part ${String(i + 1).padStart(2, '0')}  ${fmtClock(p.start)} - ${fmtClock(p.start + p.duration)}  (${fmtClock(p.duration)})  ${path.basename(p.outPath)}`);
            fs.writeFileSync(path.join(job.outDir, `${job.baseName}_parts.txt`),
                `${src.name}\nSplit into ${job.parts.length} parts. After dubbing, render each part and join them with Join Episodes to get the full movie back.\n\n${lines.join('\n')}\n`);
            job.percent = 100;
            job.status = 'done';
            const atEpisode = cuts.filter(c => c.episode).length;
            console.log(`[Split] ${src.name}: ${job.parts.length} parts (${cuts.filter(c => c.quiet).length}/${cuts.length} cuts on a quiet moment` +
                `${atEpisode ? `, ${atEpisode} between episodes` : ''})`);
            job.episodeCuts = atEpisode;
        } catch (e) {
            if (job.cancelled) {
                job.status = 'cancelled';
                // Don't leave half-written parts behind.
                for (let i = 1; i <= job.partCount; i++) fs.rmSync(partPath(job, i), { force: true });
            } else {
                job.status = 'error';
                job.error = e.message;
                console.warn('[Split] Failed:', e.message);
            }
        }
    }

    async function start({ file, outDir, partCount, baseName }) {
        const src = await inspect(file);
        const n = Math.max(1, Math.min(40, Math.round(Number(partCount) || 1)));
        if (n > 1 && src.duration / n < MIN_PART_SEC * 2) throw new Error('Parts would be too short. Choose fewer parts.');
        fs.mkdirSync(outDir, { recursive: true });
        const srcExt = path.extname(src.path).toLowerCase();
        const safeName = String(baseName || path.basename(src.path, srcExt)).replace(/[<>:"/\\|?*]+/g, '').trim() || 'Movie';
        const job = { id: crypto.randomUUID(), status: 'running', phase: 'analyzing', percent: 0, error: null, cancelled: false, proc: null,
            src, outDir, partCount: n, baseName: safeName,
            ext: src.audioOnly ? (AUDIO_COPY[src.audioCodec] || '.m4a') : COPY_EXTS.has(srcExt) ? srcExt : '.mkv', parts: [] };
        jobs.set(job.id, job);
        runJob(job);
        return job.id;
    }

    // One video over maxBytes -> pieces under it, beside it, cut where an episode starts (its
    // "<name>_episodes.txt") and stream-copied: "<name>_part01.mp4", "<name>_part02.mp4"...
    // Each piece is checked; one still over gets the split done again in one more piece. With
    // deleteOriginal the video goes once its pieces are all there and as long as it was. A video
    // under maxBytes is left alone (status: done, unsplit).
    async function startUnderSize({ file, maxBytes = SIZE_LIMIT_BYTES, deleteOriginal = false }) {
        const src = await inspect(file);
        if (src.audioOnly) throw new Error('Only a video is split by size.');
        const ext = path.extname(src.path).toLowerCase();
        const job = { id: crypto.randomUUID(), status: 'running', phase: 'analyzing', percent: 0, error: null, cancelled: false, proc: null,
            src, outDir: path.dirname(src.path), partCount: 1, baseName: path.basename(src.path, path.extname(src.path)),
            ext: COPY_EXTS.has(ext) ? ext : '.mkv', parts: [], underSize: true, size: fs.statSync(src.path).size, unsplit: false, originalDeleted: false };
        jobs.set(job.id, job);
        runUnderSize(job, maxBytes, deleteOriginal);
        return job.id;
    }

    async function runUnderSize(job, maxBytes, deleteOriginal) {
        const gb = (b) => `${(b / 1024 ** 3).toFixed(1)} GB`;
        const removePieces = () => job.parts.forEach(p => fs.rmSync(p.outPath, { force: true }));
        try {
            if (job.size <= maxBytes) return Object.assign(job, { status: 'done', percent: 100, unsplit: true });
            let free = null;
            try { const st = fs.statfsSync(job.outDir); free = st.bavail * st.bsize; } catch (e) { }
            if (free !== null && free < job.size * 1.05) throw new Error(`not enough free disk space - splitting needs about ${gb(job.size * 1.05)} free, ${gb(free)} is`);
            for (let n = Math.max(2, Math.ceil(job.size / (maxBytes * SIZE_AIM_SHARE))), tries = 0; ; n++, tries++) {
                if (job.src.duration / n < MIN_PART_SEC * 2) throw new Error('the pieces would be too short');
                Object.assign(job, { partCount: n, parts: [], phase: 'analyzing', percent: 0 });
                await runJob(job);
                if (job.status !== 'running') return; // stopped or failed (runJob said why)
                job.parts.forEach(p => { p.size = fs.statSync(p.outPath).size; });
                const over = job.parts.find(p => p.size >= maxBytes);
                if (!over) break;
                removePieces();
                if (tries >= 2) throw new Error(`a piece was still ${gb(over.size)}`);
            }
            const total = job.parts.reduce((s, p) => s + p.duration, 0);
            if (Math.abs(total - job.src.duration) > 2) {
                removePieces();
                throw new Error(`the pieces are ${fmtClock(total)} long, the video ${fmtClock(job.src.duration)}`);
            }
            if (deleteOriginal) {
                fs.rmSync(job.src.path, { force: true });
                job.originalDeleted = true;
            }
            console.log(`[Split] ${job.src.name}: ${gb(job.size)} -> ${job.parts.map(p => gb(p.size)).join(' + ')} (${job.episodeCuts}/${job.parts.length - 1} cuts at an episode start)`);
            Object.assign(job, { status: 'done', percent: 100 });
        } catch (e) {
            if (job.cancelled) {
                job.status = 'cancelled';
                removePieces();
            } else {
                Object.assign(job, { status: 'error', error: e.message });
                console.warn('[Split] Under size failed:', e.message);
            }
        }
    }

    function status(jobId) {
        const job = jobs.get(jobId);
        if (!job) return null;
        return {
            status: job.status, phase: job.phase, percent: job.status === 'done' ? 100 : Math.min(99, job.percent), error: job.error, outDir: job.outDir, episodeCuts: job.episodeCuts || 0,
            parts: job.parts.map(p => ({ outPath: p.outPath, start: p.start, duration: p.duration, quietCut: p.quietCut, size: p.size })),
            ...(job.underSize ? { size: job.size, unsplit: job.unsplit, originalDeleted: job.originalDeleted } : {})
        };
    }

    function cancel(jobId) {
        const job = jobs.get(jobId);
        if (!job) return false;
        job.cancelled = true;
        if (job.proc) { try { job.proc.kill('SIGKILL'); } catch (e) { } }
        return true;
    }

    return { inspect, start, startUnderSize, status, cancel };
}

module.exports = { createVideoSplitter, episodeStartsFor, episodeAnchors, SIZE_LIMIT_BYTES };
