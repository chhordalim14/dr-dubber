const { spawn, execSync, execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);
const path = require('path');
const fs = require('fs');
const os = require('os');
const { getFFmpegBinary, getFFprobeBinary } = require('./ffmpeg_env');
const { buildTextBlurFilters, probeDisplaySize } = require('./lib/text-blur');
const { buildColorFilters } = require('./lib/video-color');
const { colourTags, colourFilter, exportBitrateK, hwEncoderArgs, HW_ENCODER_KEY, exportFrameRate, sourceVideoKbps, displaySize, hd1080Size } = require('./export_video_settings');
// The cover as an export's first frames (Telegram, phones and Reels show the first frame).
const { COVER_FRAMES, coverFrameFilters } = require('./lib/cover-frame');
const sponsorBanner = require('./lib/sponsor-banner');
const { SEPARATED_DIR } = require('./lib/paths');
// Keyed sponsor-banner copies (lib/sponsor-banner.js), shared with the page's previews.
const SPONSOR_BANNER_DIR = path.join(SEPARATED_DIR, 'sponsor-banners');


function escapeFfmpegFilterPath(p) {
    if (!p || typeof p !== 'string') return '';
    // Normalize to forward slashes, escape colons for FFmpeg filter parser, and escape single quotes.
    // Inside a filter arg already wrapped in '...', a literal quote must become '\'' (close, escaped
    // quote, reopen) — NOT '\\'' (extra backslash), which breaks filtergraph parsing for any path
    // containing an apostrophe (e.g. a Windows user folder like C:\Users\O'Brien).
    return p.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "'\\''");
}
// Exports by job id (the page's render token, or a made-up id). Two can run at once: measured
// 2026-11-08, one 7.6-min tab alone 119 s, two side by side 90 s each. currentRenderJob is the
// export started last, for callers that ask without a token.
const renderJobs = new Map();

// While a subtitle search runs, an export runs at low priority (and routes/render.js starts no
// new one): the next part's voices wait for the search, the export is not needed until the end.
// Measured 2026-11-09 (16 threads, NVENC, 4 searches + exports of a 6-min piece): searches with
// 2 exports beside them at normal priority moved at 0.68 steps/s against 22.3 alone (33x slower),
// the exports at 2.6 s of video/s against 6.3; with the export at low priority the searches did
// 9.3 and one export 1.2. They share the GPU's video decoder and memory, so taking turns wins.
let searchBusy = false;
function setRenderPriority(proc, low) {
    try {
        if (proc && proc.pid) os.setPriority(proc.pid, low ? os.constants.priority.PRIORITY_BELOW_NORMAL : os.constants.priority.PRIORITY_NORMAL);
    } catch (e) { }
}
function setSearchBusy(busy) {
    busy = !!busy;
    if (busy === searchBusy) return;
    searchBusy = busy;
    for (const j of renderJobs.values()) if (j.status === 'rendering' && j.proc) setRenderPriority(j.proc, busy);
    console.log(`[Render] ${busy ? 'Subtitle search running: exports wait / run at low priority' : 'Subtitle search done: exports at full speed'}`);
}
const isSearchBusy = () => searchBusy;
let currentRenderJob = {
    status: 'idle',
    progress: 0,
    eta: '0s',
    outputFile: null,
    error: null
};
function newRenderJob(renderToken, outputPath) {
    const token = renderToken ? String(renderToken).slice(0, 64) : null;
    const job = {
        id: token || `r_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        status: 'rendering', progress: 0, eta: 'Calculating...', outputFile: outputPath, error: null,
        token, cancelRequested: false, proc: null, startedAt: Date.now()
    };
    renderJobs.set(job.id, job);
    for (const [id, j] of renderJobs) {
        if (j.status !== 'rendering' && Date.now() - j.startedAt > 60 * 60 * 1000) renderJobs.delete(id);
    }
    return job;
}
const runningRenderJobs = () => [...renderJobs.values()].filter(j => j.status === 'rendering');

let _subtitlesFilterSupported = null;
function hasSubtitlesFilter() {
    if (_subtitlesFilterSupported !== null) return _subtitlesFilterSupported;
    try {
        const ffBin = getFFmpegBinary();
        const filters = execSync(`"${ffBin}" -filters`, { encoding: 'utf8', windowsHide: true });
        _subtitlesFilterSupported = filters.includes(' subtitles ') || filters.includes('subtitles ');
    } catch (e) {
        _subtitlesFilterSupported = false;
    }
    return _subtitlesFilterSupported;
}

// Tries a throwaway 1-frame encode to confirm a hardware encoder actually
// works, not just that ffmpeg was compiled with it. Verified with a real
// render: a build with NVENC compiled in reports h264_nvenc as present even
// on a machine with only an integrated Intel/AMD GPU and no NVIDIA hardware;
// "auto" then picked h264_nvenc and every render failed at runtime with
// "Terminating thread with return code -1 (Operation not permitted)" /
// "Nothing was written into output file".
const codecByKey = { nvenc: 'h264_nvenc', qsv: 'h264_qsv', amf: 'h264_amf', mf: 'h264_mf', videotoolbox: 'h264_videotoolbox' };

function canEncodeWith(codec) {
    return new Promise((resolve) => {
        let settled = false;
        let timer = null;
        const finish = (ok) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(ok);
        };
        let p;
        try {
            // Test with realistic parameters to ensure encoder works with standard dimensions and yuv420p
            p = spawn(getFFmpegBinary(), [
                '-hide_banner', '-loglevel', 'error',
                '-f', 'lavfi', '-i', 'color=black:s=640x360:r=25',
                '-frames:v', '1', '-c:v', codec, '-pix_fmt', 'yuv420p', '-f', 'null', '-'
            ], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] });
        } catch (e) {
            return finish(false);
        }
        p.on('error', () => finish(false));
        p.on('close', (code) => finish(code === 0));
        // A laptop's NVIDIA GPU asleep (switched off while the integrated one drives the screen)
        // takes seconds to wake: 4 s let NVENC fail the test on an RTX 3060 laptop, and every
        // render of the session went to the slower integrated AMD encoder instead.
        timer = setTimeout(() => { try { p.kill(); } catch (e) { } finish(false); }, 15000);
    });
}

let _detectedEncoders = null;
// A render failed with NVIDIA decoding the video and worked without it (see renderVideo).
let _hwDecodeBroken = false;
// Whether this FFmpeg can feed one -filter_complex from another (newer versions can): tried once
// on two tiny frames.
let _graphsChain = null;
function graphsCanChain() {
    if (!_graphsChain) {
        _graphsChain = execFileAsync(getFFmpegBinary(), ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'color=s=64x64:d=0.08:r=25',
            '-filter_complex', '[0:v]null[a]', '-filter_complex', '[a]null[b]', '-map', '[b]', '-f', 'null', '-'], { timeout: 15000, windowsHide: true })
            .then(() => true, () => false);
    }
    return _graphsChain;
}

async function detectAvailableEncoders() {
    if (_detectedEncoders) return _detectedEncoders;
    let compiled = { nvenc: false, qsv: false, amf: false, mf: false, videotoolbox: false, libx264: true };
    try {
        const { stdout: out } = await execFileAsync(getFFmpegBinary(), ['-encoders'], { timeout: 5000 });
        compiled = {
            nvenc: out.includes('h264_nvenc'),
            qsv: out.includes('h264_qsv'),
            amf: out.includes('h264_amf'),
            mf: out.includes('h264_mf'),
            videotoolbox: out.includes('h264_videotoolbox'),
            libx264: out.includes('libx264')
        };
    } catch (e) {
        _detectedEncoders = { libx264: true };
        return _detectedEncoders;
    }

    const verified = { ...compiled };
    for (const [key, codec] of Object.entries(codecByKey)) {
        if (compiled[key]) verified[key] = await canEncodeWith(codec);
    }

    _detectedEncoders = verified;
    return _detectedEncoders;
}

// Keyed by path+mtime so an edited/replaced file at the same path still gets a fresh probe.
// (execSync here used to block the entire Node event loop — audio streaming, TTS
// generation, progress polling for every other tab — for as long as ffprobe took,
// on every single render; execFileAsync also avoids shell-interpolating videoPath.)
const _mediaProbeCache = new Map();
async function probeMediaFile(videoPath) {
    if (!videoPath) return null;
    let cacheKey = videoPath;
    try {
        const st = fs.statSync(videoPath);
        cacheKey = `${videoPath}:${st.size}:${st.mtimeMs}`;
        if (_mediaProbeCache.has(cacheKey)) return _mediaProbeCache.get(cacheKey);
    } catch (e) {
        return null;
    }

    try {
        const { stdout } = await execFileAsync(getFFprobeBinary(), [
            '-v', 'error',
            '-show_format',
            '-show_streams',
            '-of', 'json',
            videoPath
        ], { timeout: 10000 });
        const data = JSON.parse(stdout);
        const format = data.format || {};
        const streams = data.streams || [];
        const videoStream = streams.find(s => s.codec_type === 'video');
        const audioStream = streams.find(s => s.codec_type === 'audio');

        const dur = parseFloat(format.duration || (videoStream && videoStream.duration) || (audioStream && audioStream.duration));
        const duration = (!isNaN(dur) && dur > 0) ? dur : null;

        let dimensions = null;
        if (videoStream && videoStream.width && videoStream.height) {
            dimensions = { width: videoStream.width, height: videoStream.height };
        }

        const info = {
            duration,
            dimensions,
            formatBitRate: parseInt(format.bit_rate, 10) || 0,
            formatTags: format.tags || {}, // sourceVideoKbps: a converted joined part's episode bitrate
            hasAudio: !!audioStream,
            videoStream,
            audioStream
        };
        if (_mediaProbeCache.size > 200) {
            const firstKey = _mediaProbeCache.keys().next().value;
            _mediaProbeCache.delete(firstKey);
        }
        _mediaProbeCache.set(cacheKey, info);
        return info;
    } catch (e) {
        return null;
    }
}

async function getVideoDuration(videoPath) {
    const info = await probeMediaFile(videoPath);
    return info ? info.duration : null;
}

async function getVideoDimensions(videoPath) {
    const info = await probeMediaFile(videoPath);
    return info ? info.dimensions : null;
}

async function videoHasAudio(videoPath) {
    const info = await probeMediaFile(videoPath);
    return info ? info.hasAudio : false;
}

function parseTimeToSeconds(timeStr) {
    if (typeof timeStr === 'number') return isNaN(timeStr) ? 0 : timeStr;
    if (!timeStr) return 0;
    const parts = String(timeStr).replace(',', '.').split(':');
    if (parts.length === 3) {
        const val = parseFloat(parts[0]) * 3600 + parseFloat(parts[1]) * 60 + parseFloat(parts[2]);
        return isNaN(val) ? 0 : val;
    } else if (parts.length === 2) {
        const val = parseFloat(parts[0]) * 60 + parseFloat(parts[1]);
        return isNaN(val) ? 0 : val;
    }
    const val = parseFloat(timeStr);
    return isNaN(val) ? 0 : val;
}

// "5:03" / "1:02:03" for a clip's place in a note.
function fmtClipTime(sec) {
    const t = Math.max(0, Math.round(sec)), h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), r = t % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}

function formatSrtTimestamp(seconds) {
    const secNum = Math.max(0, parseFloat(seconds) || 0);
    if (isNaN(secNum) || !isFinite(secNum)) return '00:00:00,000';
    const hrs = Math.floor(secNum / 3600);
    const mins = Math.floor((secNum % 3600) / 60);
    const secs = Math.floor(secNum % 60);
    const ms = Math.min(999, Math.floor((secNum % 1) * 1000));
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

function sanitizeSrtContent(rawSrt) {
    if (!rawSrt || typeof rawSrt !== 'string') return '';
    // Strip HTML/font tags
    const cleaned = rawSrt.replace(/<\/?font[^>]*>/gi, '').replace(/<[^>]+>/g, '').trim();
    if (!cleaned) return '';

    const blocks = cleaned.split(/\r?\n\r?\n+/);
    const validBlocks = [];
    let cueIndex = 1;

    for (const block of blocks) {
        const lines = block.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        if (lines.length < 2) continue;

        const timeLineIdx = lines.findIndex(l => l.includes('-->'));
        if (timeLineIdx === -1) continue;

        const timeLine = lines[timeLineIdx];
        const timeParts = timeLine.split('-->').map(t => t.trim());
        if (timeParts.length !== 2) continue;

        const startSec = parseTimeToSeconds(timeParts[0]);
        const endSec = parseTimeToSeconds(timeParts[1]);
        if (isNaN(startSec) || isNaN(endSec) || endSec <= startSec) continue;

        const textLines = lines.slice(timeLineIdx + 1).join('\n').trim();
        if (!textLines) continue;

        validBlocks.push(`${cueIndex++}\n${formatSrtTimestamp(startSec)} --> ${formatSrtTimestamp(endSec)}\n${textLines}`);
    }

    return validBlocks.join('\n\n');
}

function createSrtFile(subtitles, outputPath) {
    let srtContent = '';
    let cueIndex = 1;
    (subtitles || []).forEach((sub) => {
        const text = (sub.text || '').trim();
        if (!text) return;
        const rawStart = sub.startTime !== undefined ? sub.startTime : (sub.textStart !== undefined ? sub.textStart : (sub.start !== undefined ? sub.start : (sub.audioStart !== undefined ? sub.audioStart : 0)));
        const startSec = Math.max(0, parseTimeToSeconds(rawStart));
        const rawEnd = sub.endTime !== undefined ? sub.endTime : (sub.textEnd !== undefined ? sub.textEnd : (sub.end !== undefined ? sub.end : (sub.audioEnd !== undefined ? sub.audioEnd : (startSec + 2))));
        const endSec = Math.max(startSec + 0.1, parseTimeToSeconds(rawEnd));
        if (isNaN(startSec) || isNaN(endSec) || endSec <= startSec) return;
        srtContent += `${cueIndex++}\n${formatSrtTimestamp(startSec)} --> ${formatSrtTimestamp(endSec)}\n${text}\n\n`;
    });
    if (srtContent.trim().length > 0) {
        fs.writeFileSync(outputPath, srtContent.trim() + '\n', 'utf8');
        return true;
    }
    return false;
}

function formatAssTimestamp(seconds) {
    const num = Math.max(0, parseFloat(seconds) || 0);
    const hrs = Math.floor(num / 3600);
    const mins = Math.floor((num % 3600) / 60);
    const secs = Math.floor(num % 60);
    const centis = Math.min(99, Math.floor((num % 1) * 100));
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(centis).padStart(2, '0')}`;
}

function escapeAssText(text) {
    return String(text)
        .replace(/\\/g, '\\\\')
        .replace(/\{/g, '\\{')
        .replace(/\}/g, '\\}')
        .replace(/\r\n|\r|\n/g, '\\N');
}

// ---------------------------------------------------------------------------
// Burned-in subtitles that match the editor preview.
//
// The preview sizes, wraps and places subtitles itself (studio-main.js
// updateSubtitleDisplay + frontend/js/subtitle-layout.js). The export used to hand
// libass a plain SRT with force_style, which (1) measured everything in libass's
// default 384x288 script space, so sizes and margins had nothing to do with the
// preview, and (2) left line breaking to libass, which only breaks at spaces, so
// long Khmer lines ran off the frame. Now an ASS file is written whose script size
// is the video size, whose lines are already broken exactly like the preview, and
// whose font size is converted from the preview's CSS size with the font's metrics.
// ---------------------------------------------------------------------------
const SubtitleLayout = require('../frontend/js/subtitle-layout.js');

const SUBTITLE_FONTS_DIR = path.join(__dirname, '..', 'frontend', 'fonts');

// The fonts folder ffmpeg is pointed at. In the installed app frontend/fonts lives
// inside app.asar, which only Electron can read: ffmpeg would silently find no
// fonts and libass would fall back to some system font (or boxes). So the bundled
// fonts are copied next to the render's temp files first (Electron's fs can read
// the archive). In development the folder is used as it is.
function getFfmpegFontsDir(tempDir) {
    if (!/app\.asar(?!\.unpacked)/.test(SUBTITLE_FONTS_DIR) || !tempDir) return SUBTITLE_FONTS_DIR;
    const target = path.join(tempDir, 'fonts');
    try {
        fs.mkdirSync(target, { recursive: true });
        for (const f of fs.readdirSync(SUBTITLE_FONTS_DIR)) {
            if (!/\.(ttf|otf)$/i.test(f)) continue;
            const dest = path.join(target, f);
            if (!fs.existsSync(dest)) fs.writeFileSync(dest, fs.readFileSync(path.join(SUBTITLE_FONTS_DIR, f)));
        }
        return target;
    } catch (e) {
        console.warn('[Render] Could not copy subtitle fonts out of the app archive:', e.message);
        return SUBTITLE_FONTS_DIR;
    }
}

// Reads the few facts about a .ttf/.otf the layout needs, with small partial reads
// (system font folders hold some very large files).
function readFontFaceInfo(filePath) {
    let fd = null;
    try {
        fd = fs.openSync(filePath, 'r');
        const header = Buffer.alloc(12);
        if (fs.readSync(fd, header, 0, 12, 0) < 12) return null;
        const version = header.readUInt32BE(0);
        if (version !== 0x00010000 && version !== 0x4F54544F && version !== 0x74727565) return null;
        const numTables = header.readUInt16BE(4);
        const dir = Buffer.alloc(16 * numTables);
        fs.readSync(fd, dir, 0, dir.length, 12);
        const tables = {};
        for (let i = 0; i < numTables; i++) {
            const o = 16 * i;
            tables[dir.toString('latin1', o, o + 4)] = { offset: dir.readUInt32BE(o + 8), length: dir.readUInt32BE(o + 12) };
        }
        const readTable = (tag) => {
            const t = tables[tag];
            if (!t || t.length <= 0 || t.length > 4 * 1024 * 1024) return null;
            const buf = Buffer.alloc(t.length);
            fs.readSync(fd, buf, 0, t.length, t.offset);
            return buf;
        };
        const head = readTable('head');
        const name = readTable('name');
        if (!head || !name) return null;
        const upem = head.readUInt16BE(18) || 1000;
        const os2 = readTable('OS/2');
        const hhea = readTable('hhea');
        let weight = 400, fsSelection = 0, typoAsc = 0, typoDesc = 0, winAsc = 0, winDesc = 0;
        if (os2 && os2.length >= 78) {
            weight = os2.readUInt16BE(4);
            fsSelection = os2.readUInt16BE(62);
            typoAsc = os2.readInt16BE(68);
            typoDesc = Math.abs(os2.readInt16BE(70));
            winAsc = os2.readUInt16BE(74);
            winDesc = os2.readUInt16BE(76);
        }
        const hheaAsc = hhea ? hhea.readInt16BE(4) : 0;
        const hheaDesc = hhea ? Math.abs(hhea.readInt16BE(6)) : 0;
        if (!(winAsc + winDesc)) { winAsc = hheaAsc || typoAsc; winDesc = hheaDesc || typoDesc; }

        const names = {};
        const count = name.readUInt16BE(2);
        const strings = name.readUInt16BE(4);
        for (let i = 0; i < count; i++) {
            const r = 6 + 12 * i;
            if (r + 12 > name.length) break;
            const platform = name.readUInt16BE(r);
            const id = name.readUInt16BE(r + 6);
            const len = name.readUInt16BE(r + 8);
            const off = strings + name.readUInt16BE(r + 10);
            if (![1, 2, 16].includes(id) || off + len > name.length) continue;
            let value = '';
            if (platform === 3 || platform === 0) {
                for (let k = 0; k + 1 < len; k += 2) value += String.fromCharCode(name.readUInt16BE(off + k));
                names[id] = value; // Windows names win over Mac ones
            } else if (platform === 1 && !names[id]) {
                names[id] = name.toString('latin1', off, off + len);
            }
        }
        if (!names[1]) return null;
        // Chromium (the preview) uses the typo metrics when the font asks for them
        // (USE_TYPO_METRICS), else the Windows ones; libass always uses the Windows ones.
        const useTypo = (fsSelection & 0x80) && (typoAsc + typoDesc) > 0;
        return {
            file: filePath,
            family: names[1],
            subfamily: names[2] || 'Regular',
            typographicFamily: names[16] || names[1],
            weight,
            italic: !!(fsSelection & 1) || /italic|oblique/i.test(names[2] || ''),
            libassHeight: (winAsc + winDesc) / upem,
            libassDescent: winDesc / upem,
            cssAscent: (useTypo ? typoAsc : winAsc) / upem,
            cssDescent: (useTypo ? typoDesc : winDesc) / upem,
        };
    } catch (e) {
        return null;
    } finally {
        if (fd !== null) { try { fs.closeSync(fd); } catch (e) { /* ignore */ } }
    }
}

const _fontFolderCache = new Map();
function listFontFaces(dir) {
    if (_fontFolderCache.has(dir)) return _fontFolderCache.get(dir);
    let faces = [];
    try {
        faces = fs.readdirSync(dir)
            .filter(f => /\.(ttf|otf)$/i.test(f))
            .map(f => readFontFaceInfo(path.join(dir, f)))
            .filter(Boolean);
    } catch (e) {
        faces = [];
    }
    _fontFolderCache.set(dir, faces);
    return faces;
}

// Finds the font file the preview would use for this family and weight, and the
// name libass must be given to load exactly that file. The bundled Kantumruy Pro
// shows why: the preview's normal weight is the Medium file, whose family name is
// "Kantumruy Pro Medium" — asking libass for "Kantumruy Pro" gets the Bold file.
function resolveSubtitleFace(family, bold) {
    const wanted = String(family || '').trim().toLowerCase();
    if (!wanted) return null;
    const folders = [SUBTITLE_FONTS_DIR];
    if (process.platform === 'win32') {
        if (process.env.WINDIR) folders.push(path.join(process.env.WINDIR, 'Fonts'));
        if (process.env.LOCALAPPDATA) folders.push(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Windows', 'Fonts'));
    }
    for (const dir of folders) {
        const matches = listFontFaces(dir).filter(f => !f.italic && (
            f.typographicFamily.toLowerCase() === wanted || f.family.toLowerCase() === wanted));
        if (matches.length === 0) continue;
        const target = bold ? 700 : 400;
        matches.sort((a, b) => (Math.abs(a.weight - target) - Math.abs(b.weight - target))
            || (bold ? b.weight - a.weight : a.weight - b.weight));
        const face = matches[0];
        return { ...face, fontName: face.family, boldFlag: /bold|black|heavy/i.test(face.subfamily) ? -1 : 0 };
    }
    return null;
}

// Cues from the (already sanitised) SRT text: [{ start, end, text }].
function parseSrtCues(srt) {
    const cues = [];
    for (const block of String(srt || '').split(/\r?\n\r?\n+/)) {
        const lines = block.split(/\r?\n/);
        const t = lines.findIndex(l => l.includes('-->'));
        if (t === -1) continue;
        const [a, b] = lines[t].split('-->').map(s => s.trim());
        const start = parseTimeToSeconds(a);
        const end = parseTimeToSeconds(b);
        const text = lines.slice(t + 1).join('\n').trim();
        if (!text || isNaN(start) || isNaN(end) || end <= start) continue;
        cues.push({ start, end, text });
    }
    return cues;
}

// Text for one ASS line: libass would read braces as override tags and a
// backslash as an escape, so those are swapped for look-alikes.
function toAssLine(text) {
    return String(text).replace(/\{/g, '(').replace(/\}/g, ')').replace(/\\/g, '/');
}

// ASS style + events reproducing the preview at canvasW x canvasH.
// Returns { content, style } (style is reported for logs/tests).
function buildSubtitleAss(cues, options, canvasW, canvasH) {
    const W = Math.max(2, Math.round(canvasW || 1920));
    const H = Math.max(2, Math.round(canvasH || 1080));
    const s = SubtitleLayout.resolveStyle(options);

    let primary = hexToAssColor(s.color, '&H00FFFFFF');
    let outlineCol = hexToAssColor(s.outlineColor, '&H00000000');
    let shadowCol = hexToAssColor(s.shadowColor, '&H00000000');
    let outlinePx = SubtitleLayout.previewPxToVideoPx(s.outlineWidth, W, H);
    let shadowPx = SubtitleLayout.previewPxToVideoPx(s.shadowDepth, W, H);
    let marginPercent = s.marginPercent;
    let bold = s.bold;
    let sizeMultiplier = 1;
    // Export-only looks picked in the export dialog (the preview does not show them).
    // Their outline/shadow numbers are in the same preview pixels as the user's.
    if (s.preset === 'tiktok_pop') {
        sizeMultiplier = 1.15; primary = '&H0000E5FF'; outlineCol = '&H00000000';
        outlinePx = SubtitleLayout.previewPxToVideoPx(4, W, H); shadowPx = SubtitleLayout.previewPxToVideoPx(2, W, H);
        marginPercent = Math.min(90, marginPercent * 1.5); bold = true;
    } else if (s.preset === 'neon_cyan') {
        primary = '&H00FFFF00'; outlineCol = '&H00111111';
        outlinePx = SubtitleLayout.previewPxToVideoPx(3, W, H); shadowPx = SubtitleLayout.previewPxToVideoPx(2, W, H); bold = true;
    } else if (s.preset === 'royal_gold') {
        primary = '&H003AD3F5'; outlineCol = '&H00151535';
        outlinePx = SubtitleLayout.previewPxToVideoPx(3, W, H); shadowPx = SubtitleLayout.previewPxToVideoPx(2, W, H); bold = true;
    }

    const face = resolveSubtitleFace(s.font, bold);
    const fontName = assSafeName(face ? face.fontName : s.font);
    const boldFlag = face ? face.boldFlag : (bold ? -1 : 0);
    // libass makes "Fontsize" the font's full Windows height (ascent + descent), CSS
    // makes font-size the em. Convert so the letters are as tall as in the preview.
    const libassHeight = face ? face.libassHeight : 1.25;

    const sample = SubtitleLayout.layoutSubtitle('', { baseSize: s.baseSize, videoWidth: W, videoHeight: H, sizeMultiplier });
    const emPx = sample.fontSize * SubtitleLayout.CSS_FONT_RATIO;
    const assFontSize = Math.round(emPx * libassHeight * 10) / 10;
    // Preview: the bottom of the 1.2-line-height box sits marginPercent above the
    // video's bottom edge. libass puts the bottom of the font's descent at MarginV.
    // Shift by the difference so the text's baseline lands where the preview's does.
    let baselineFix = 0;
    if (face) {
        const cssBaseline = (SubtitleLayout.CSS_LINE_HEIGHT - (face.cssAscent + face.cssDescent)) / 2 + face.cssDescent;
        baselineFix = (cssBaseline - face.libassDescent) * emPx;
    }
    const marginV = Math.max(0, Math.round(H * marginPercent / 100 + baselineFix));
    // Shadow colour at ~75% so the hard ASS shadow reads like the preview's soft one.
    const bgr = shadowCol.replace(/^&H/i, '').replace(/&$/, '');
    const shadowAss = `&H40${bgr.length >= 8 ? bgr.slice(-6) : bgr.padStart(6, '0')}`.toUpperCase();
    const r1 = (n) => Math.round(n * 10) / 10;

    const header = [
        '[Script Info]',
        'ScriptType: v4.00+',
        `PlayResX: ${W}`,
        `PlayResY: ${H}`,
        // 2 = never wrap: the lines below are already broken exactly like the preview.
        'WrapStyle: 2',
        'ScaledBorderAndShadow: yes',
        'YCbCr Matrix: None',
        '',
        '[V4+ Styles]',
        'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
        `Style: Default,${fontName},${assFontSize},${primary},${primary},${outlineCol},${shadowAss},${boldFlag},${s.italic ? -1 : 0},${s.underline ? -1 : 0},0,100,100,0,0,1,${r1(outlinePx)},${r1(shadowPx)},2,${sample.sideMargin},${sample.sideMargin},${marginV},1`,
        '',
        '[Events]',
        'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ];
    const events = [];
    for (const cue of cues || []) {
        const layout = SubtitleLayout.layoutSubtitle(cue.text, { baseSize: s.baseSize, videoWidth: W, videoHeight: H, sizeMultiplier });
        if (layout.chunks.length === 0) continue;
        const times = SubtitleLayout.chunkTimes(cue.start, cue.end, layout.chunks.length);
        layout.chunks.forEach((lines, i) => {
            const text = lines.map(toAssLine).join('\\N');
            events.push(`Dialogue: 0,${formatAssTimestamp(times[i].start)},${formatAssTimestamp(times[i].end)},Default,,0,0,0,,${text}`);
        });
    }
    return {
        content: header.concat(events).join('\n') + '\n',
        style: { fontName, fontFile: face ? face.file : null, assFontSize, marginV, outline: r1(outlinePx), shadow: r1(shadowPx), primary, boldFlag, events: events.length },
    };
}

// Renders draggable "free text" overlays (persistent, full-duration captions the user
// positions freely on the canvas) by piggy-backing on the libass `subtitles` filter,
// since this ffmpeg build path already guarantees libass availability via hasSubtitlesFilter().
// Free text motion, as the editor previews it (tickOverlayMotion in studio-main.js):
// scroll-left / -right / -up / -down move across the frame and come back in from the other
// side, bounce-x goes left and right between the edges. The preview moves speed x 0.035 % of the
// frame per animation frame (about 60 a second), so speed x 2.1 % of the frame a second.
// Older names (scroll_left) are read the same way.
const MOTION_PCT_PER_SEC = 2.1;
function normalizeMotion(motion) {
    return String(motion || 'none').trim().toLowerCase().replace(/_/g, '-');
}
function motionSpeed(speed) {
    const v = parseFloat(speed);
    return Math.min(10, Math.max(0.1, Number.isFinite(v) ? v : 2));
}

// A free text's moves along one axis over the video, as the preview makes them:
// [{ t0, t1, p0, p1 }] (seconds, % of the frame), or null when it doesn't move.
const TEXT_MOTION_RANGE = {
    'scroll-left': { lo: -20, hi: 110, dir: -1 },
    'scroll-right': { lo: -20, hi: 110, dir: 1 },
    'scroll-up': { lo: -10, hi: 110, dir: -1 },
    'scroll-down': { lo: -10, hi: 110, dir: 1 },
    'bounce-x': { lo: 10, hi: 90, dir: 1, bounce: true }
};
function textMotionSegments(motion, start, speed, duration) {
    const range = TEXT_MOTION_RANGE[normalizeMotion(motion)];
    const v = motionSpeed(speed) * MOTION_PCT_PER_SEC;
    if (!range || !(duration > 0)) return null;
    const { lo, hi, bounce } = range;
    let dir = range.dir;
    let p = Math.min(hi, Math.max(lo, parseFloat(start) || 0));
    let t = 0;
    const out = [];
    while (t < duration && out.length < 5000) {
        const target = dir < 0 ? lo : hi;
        const dt = Math.abs(target - p) / v;
        if (dt > 0) {
            const t1 = Math.min(duration, t + dt);
            const p1 = p + (target - p) * ((t1 - t) / dt);
            out.push({ t0: t, t1, p0: p, p1 });
            t = t1;
            p = p1;
            if (t >= duration) break;
        }
        if (bounce) dir = -dir;
        else p = dir < 0 ? hi : lo; // off one side: back in from the other
    }
    return out;
}

// The editor's idle styles (index.html, @keyframes idle-*) in video pixels: keyframes over one
// cycle as [phase 0..1, value]. dur: seconds a cycle at strength 5; strength 10 is twice as fast.
// alpha: opacity factor, glow: halo amount 0..1, dx / dy: offset px, rot: degrees clockwise.
const TEXT_IDLE = {
    pulse: { dur: 2, key: 'alpha', track: [[0, 1], [0.5, 0.45], [1, 1]] },
    glow: { dur: 2, key: 'glow', track: [[0, 0], [0.5, 1], [1, 0]] },
    shake: { dur: 0.6, key: 'dx', track: [[0, 0], [0.15, -18], [0.3, 18], [0.45, -14], [0.6, 14], [0.75, -8], [0.9, 8], [1, 0]] },
    wobble: { dur: 1.2, key: 'rot', track: [[0, 0], [0.25, -12], [0.75, 12], [1, 0]] },
    float: { dur: 2.5, key: 'dy', track: [[0, 0], [0.5, -24], [1, 0]] }
};
const TEXT_MAX_EVENTS = 120000; // per text; past it the idle style is left out (the motion stays)

function trackAt(track, phase) {
    for (let i = 1; i < track.length; i++) {
        const [p1, v1] = track[i];
        if (phase <= p1) {
            const [p0, v0] = track[i - 1];
            return p1 > p0 ? v0 + ((v1 - v0) * (phase - p0)) / (p1 - p0) : v1;
        }
    }
    return track[track.length - 1][1];
}

// A CSS colour (#rgb, #rrggbb, rgb()/rgba()) as an ASS inline colour &HBBGGRR&; null if not one.
function cssColorToAss(value) {
    const v = String(value || '').trim();
    let rgb = null;
    let m = v.match(/^#?([0-9a-f]{3})$/i);
    if (m) rgb = m[1].split('').map((c) => parseInt(c + c, 16));
    if (!rgb && (m = v.match(/^#?([0-9a-f]{6})(?:[0-9a-f]{2})?$/i))) rgb = [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16));
    if (!rgb && (m = v.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i))) rgb = [m[1], m[2], m[3]].map((n) => Math.min(255, parseInt(n, 10)));
    if (!rgb) return null;
    const hex = (n) => n.toString(16).padStart(2, '0').toUpperCase();
    return `&H${hex(rgb[2])}${hex(rgb[1])}${hex(rgb[0])}&`;
}

const HTML_ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decodeHtmlEntities(text) {
    return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
        if (e[0] === '#') {
            const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
            return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
        }
        return HTML_ENTITIES[e.toLowerCase()] ?? m;
    });
}

// A free text as the editor keeps it - the HTML of its contenteditable box (sanitizeRichText:
// b / strong, i / em, u, span / font with a colour, br, div, p) - as ASS text with the same
// bold, italic, underline, colours and line breaks. base: { b, i, u, c } of the whole text.
function richTextToAss(html, base) {
    const out = [];
    const stack = [{ ...base, tag: null }];
    const top = () => stack[stack.length - 1];
    const switchTags = (from, to) => {
        let tags = '';
        if (!!from.b !== !!to.b) tags += `\\b${to.b ? 1 : 0}`;
        if (!!from.i !== !!to.i) tags += `\\i${to.i ? 1 : 0}`;
        if (!!from.u !== !!to.u) tags += `\\u${to.u ? 1 : 0}`;
        if (from.c !== to.c && to.c) tags += `\\c${to.c}`;
        return tags ? `{${tags}}` : '';
    };
    const lineBreak = () => { if (out.length && out[out.length - 1] !== '\\N') out.push('\\N'); };
    const re = /<(\/?)([a-z][a-z0-9]*)([^>]*)>|([^<]+)/gi;
    let m;
    while ((m = re.exec(String(html ?? '')))) {
        if (m[4] !== undefined) {
            out.push(escapeAssText(decodeHtmlEntities(m[4])).replace(/ /g, '\\h'));
            continue;
        }
        const closing = m[1] === '/';
        const tag = m[2].toLowerCase();
        if (tag === 'br') { out.push('\\N'); continue; }
        if (!closing) {
            if (tag === 'div' || tag === 'p') lineBreak(); // a new line in the box
            const prev = top();
            const next = { ...prev, tag };
            if (tag === 'b' || tag === 'strong') next.b = true;
            if (tag === 'i' || tag === 'em') next.i = true;
            if (tag === 'u') next.u = true;
            const attrs = m[3] || '';
            const styleColor = attrs.match(/color\s*:\s*([^;"']+)/i);
            const fontColor = tag === 'font' && attrs.match(/color\s*=\s*["']?([^"'\s>]+)/i);
            const color = cssColorToAss(decodeHtmlEntities((styleColor || fontColor || [])[1] || ''));
            if (color) next.c = color;
            stack.push(next);
            out.push(switchTags(prev, next));
        } else {
            let k = stack.length - 1;
            while (k > 0 && stack[k].tag !== tag) k--;
            if (k === 0) continue; // a closing tag never opened
            const before = top();
            stack.length = k;
            out.push(switchTags(before, top()));
        }
    }
    return out.join('').replace(/^(\\N)+/, '').replace(/(\\N)+(\{[^}]*\})*$/, '$2');
}

const assAlphaByte = (opacity) => Math.round((1 - Math.min(1, Math.max(0, opacity))) * 255).toString(16).padStart(2, '0').toUpperCase();

// One free text as ASS events over the video: the timeline is cut wherever the motion turns or
// wraps and at each idle keyframe, and every piece moves / fades / turns straight from its
// start to its end value (\move, \t), so motion and idle style play together as in the preview.
function freeTextEvents(t, ctx) {
    const { w, h, duration, styleName, text, opacity, outlineW } = ctx;
    const r2 = (v) => Math.round(v * 100) / 100;
    const motion = normalizeMotion(t.motion);
    const vertical = motion === 'scroll-up' || motion === 'scroll-down';
    const segments = textMotionSegments(motion, vertical ? t.y : t.x, t.speed, duration);
    const baseX = (w * (parseFloat(t.x) || 0)) / 100;
    const baseY = (h * (parseFloat(t.y) || 0)) / 100;
    let idle = TEXT_IDLE[String(t.idleStyle || '').toLowerCase()] || null;
    const strength = Math.min(10, Math.max(1, parseFloat(t.idleStrength) || 5));
    const cycle = idle ? idle.dur / (strength / 5) : 0;

    const cutsOf = (withIdle) => {
        const cuts = new Set([0, r2(duration)]);
        (segments || []).forEach((sg) => { cuts.add(r2(sg.t0)); cuts.add(r2(sg.t1)); });
        if (withIdle) {
            for (let c = 0; c * cycle < duration && cuts.size <= TEXT_MAX_EVENTS; c++) {
                idle.track.forEach(([ph]) => { const x = r2((c + ph) * cycle); if (x < duration) cuts.add(x); });
            }
        }
        return [...cuts].filter((x) => x >= 0 && x <= duration).sort((a, b) => a - b);
    };
    let cuts = cutsOf(!!idle);
    if (idle && cuts.length > TEXT_MAX_EVENTS) {
        console.warn(`[Render] Free text "${String(t.text).slice(0, 30)}": its ${t.idleStyle} style is too many steps for this long a video - left out.`);
        idle = null;
        cuts = cutsOf(false);
    }

    // Where the motion has it at a time inside segment sg (or still).
    let segIdx = 0;
    const segmentAt = (mid) => {
        if (!segments) return null;
        while (segIdx < segments.length - 1 && segments[segIdx].t1 <= mid) segIdx++;
        return segments[segIdx];
    };
    const posAt = (sg, time) => {
        if (!sg) return [baseX, baseY];
        const f = sg.t1 > sg.t0 ? Math.min(1, Math.max(0, (time - sg.t0) / (sg.t1 - sg.t0))) : 0;
        const p = ((sg.p0 + (sg.p1 - sg.p0) * f) * (vertical ? h : w)) / 100;
        return vertical ? [baseX, p] : [p, baseY];
    };
    const idleAt = (time, mid) => {
        if (!idle) return null;
        const c = Math.floor(mid / cycle);
        return trackAt(idle.track, Math.min(1, Math.max(0, time / cycle - c)));
    };

    const lines = [];
    const glowColor = cssColorToAss(t.strokeColor) || '&HFFFFFF&';
    for (let k = 0; k + 1 < cuts.length; k++) {
        const a = cuts[k], b = cuts[k + 1];
        const from = formatAssTimestamp(a), to = formatAssTimestamp(b);
        if (from === to) continue;
        const mid = (a + b) / 2;
        const sg = segmentAt(mid);
        let [xa, ya] = posAt(sg, a);
        let [xb, yb] = posAt(sg, b);
        const va = idleAt(a, mid), vb = idleAt(b, mid);
        if (idle?.key === 'dx') { xa += va; xb += vb; }
        if (idle?.key === 'dy') { ya += va; yb += vb; }
        [xa, ya, xb, yb] = [xa, ya, xb, yb].map(Math.round);
        const place = xa === xb && ya === yb ? `\\pos(${xa},${ya})` : `\\move(${xa},${ya},${xb},${yb})`;
        let fx = `\\alpha&H${assAlphaByte(opacity)}&`;
        if (idle?.key === 'alpha') {
            fx = `\\alpha&H${assAlphaByte(opacity * va)}&`;
            if (va !== vb) fx += `\\t(\\alpha&H${assAlphaByte(opacity * vb)}&)`;
        }
        // CSS turns clockwise for a positive angle, ASS counter-clockwise.
        if (idle?.key === 'rot') fx += `\\frz${r2(-va)}` + (va !== vb ? `\\t(\\frz${r2(-vb)})` : '');
        if (idle?.key === 'glow') {
            // The halo under the text: its outline grown and blurred in the glow colour, fading in and out.
            const ga = assAlphaByte(opacity * 0.85 * va), gb = assAlphaByte(opacity * 0.85 * vb);
            lines.push(`Dialogue: 0,${from},${to},${styleName},,0,0,0,,{\\an5${place}\\1a&HFF&\\shad0\\3c${glowColor}\\bord${r2(outlineW + 4)}\\blur8\\3a&H${ga}&${ga !== gb ? `\\t(\\3a&H${gb}&)` : ''}}${text}`);
        }
        lines.push(`Dialogue: 1,${from},${to},${styleName},,0,0,0,,{\\an5${place}${fx}}${text}`);
    }
    return lines;
}

// The Intro & Outro preset's logo in the export's frame: its width (even) as a share of the
// frame's width, its margin from the corner as a share of the frame's shorter side (0-25 %,
// default 10), its opacity.
// Returns the scale width and the overlay x/y expressions (overlay_w/h: the scaled logo).
function logoGeometry(logo, canvasW, canvasH) {
    const size = Math.min(40, Math.max(4, +logo.size || 12));
    const opacity = Math.min(100, Math.max(10, +logo.opacity || 85));
    const w = Math.max(2, Math.round((canvasW * size) / 100 / 2) * 2);
    const margin = logo.margin != null && logo.margin !== '' && Number.isFinite(+logo.margin) ? Math.min(25, Math.max(0, +logo.margin)) : 10;
    const m = Math.round((Math.min(canvasW, canvasH) * margin) / 100);
    const corner = ['tl', 'tr', 'bl', 'br'].includes(logo.corner) ? logo.corner : 'tr';
    return {
        w,
        alpha: +(opacity / 100).toFixed(2),
        x: corner[1] === 'l' ? String(m) : `main_w-overlay_w-${m}`,
        y: corner[0] === 't' ? String(m) : `main_h-overlay_h-${m}`,
    };
}

function buildFreeTextAssFile(freeTexts, canvasW, canvasH, videoDuration, tempDir) {
    const w = canvasW || 1920;
    const h = canvasH || 1080;
    const duration = Math.max(0.1, videoDuration || 60);

    const events = freeTexts.map((t) => {
        const fontName = assSafeName(t.fontFamily) || 'Kantumruy Pro';
        const fontSize = parseInt(t.fontSize, 10) || 28;
        const primaryColor = hexToAssColor(t.color, '&H00FFFFFF');
        const outlineColor = hexToAssColor(t.strokeColor, '&H00000000');
        const outlineW = t.strokeWidth !== undefined ? Math.max(0, parseFloat(t.strokeWidth) || 0) : 0;
        const rawOpacity = t.opacity !== undefined ? parseFloat(t.opacity) : 100;
        const opacityPct = !isNaN(rawOpacity) ? Math.min(100, Math.max(0, rawOpacity)) : 100;

        const styleName = `FT_${Math.random().toString(36).slice(2, 8)}`;
        const styleLine = `Style: ${styleName},${fontName},${fontSize},${primaryColor},${primaryColor},${outlineColor},&H64000000,${t.bold ? -1 : 0},${t.italic ? -1 : 0},${t.underline ? -1 : 0},0,100,100,0,0,1,${outlineW},0,5,0,0,0,1`;
        const text = richTextToAss(t.text, { b: !!t.bold, i: !!t.italic, u: !!t.underline, c: cssColorToAss(t.color) || '&HFFFFFF&' });
        const dialogueLines = freeTextEvents(t, { w, h, duration, styleName, text, opacity: opacityPct / 100, outlineW });
        return { styleLine, dialogueLines };
    });

    if (events.length === 0) return null;

    const assContent = [
        '[Script Info]',
        'ScriptType: v4.00+',
        `PlayResX: ${w}`,
        `PlayResY: ${h}`,
        'WrapStyle: 0',
        'ScaledBorderAndShadow: yes',
        '',
        '[V4+ Styles]',
        'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
        ...events.map(e => e.styleLine),
        '',
        '[Events]',
        'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
        ...events.flatMap(e => e.dialogueLines)
    ].join('\n');

    const assPath = path.join(tempDir, 'freetext_burn.ass');
    fs.writeFileSync(assPath, assContent, 'utf8');
    return assPath;
}

/**
 * Builds a chain of valid FFmpeg atempo filters.
 * FFmpeg's atempo filter strictly requires values between 0.5 and 2.0.
 * To achieve speeds outside this range (e.g. 2.5x or 0.35x), filters must be chained.
 */
function buildAtempoFilterChain(speed) {
    const filters = [];
    let remaining = Math.max(0.25, Math.min(4.0, parseFloat(speed) || 1.0));
    if (Math.abs(remaining - 1.0) <= 0.01) return [];

    while (remaining > 2.0) {
        filters.push('atempo=2.0');
        remaining /= 2.0;
    }
    while (remaining < 0.5) {
        filters.push('atempo=0.5');
        remaining /= 0.5;
    }
    if (Math.abs(remaining - 1.0) > 0.01) {
        filters.push(`atempo=${remaining.toFixed(4)}`);
    }
    return filters;
}

function buildClipAudioFilters(item, voiceVolume) {
    const rawStart = item.start !== undefined ? item.start : (item.audioStart !== undefined ? item.audioStart : (item.textStart !== undefined ? item.textStart : (item.startTime || 0)));
    const startSec = Math.max(0, parseTimeToSeconds(rawStart));
    const delayMs = Math.round(startSec * 1000);
    const subVol = parseFloat(item.volume || '1.0') || 1.0;
    const totalVol = (voiceVolume * subVol).toFixed(2);
    const speed = (item.speed && parseFloat(item.speed) > 0) ? parseFloat(item.speed) : 1.0;

    const afParts = [];

    // 1. Timeline trim / duration capping
    const offset = item.sourceOffset ? parseFloat(item.sourceOffset) : 0;
    const dur = item.duration ? parseFloat(item.duration) : null;

    if (offset > 0 || (dur !== null && dur > 0)) {
        if (dur !== null && dur > 0) {
            // The clip's length comes from times kept to 1/100 s (and a voice length the TTS
            // server rounds too), so it can be a few ms short of the voice: a little slack, or
            // the last sound of a line is cut off.
            const sourceDuration = (dur * speed + 0.05).toFixed(3);
            afParts.push(`atrim=start=${offset.toFixed(3)}:duration=${sourceDuration}`, 'asetpts=PTS-STARTPTS');
        } else if (offset > 0) {
            afParts.push(`atrim=start=${offset.toFixed(3)}`, 'asetpts=PTS-STARTPTS');
        }
    }

    // 2. Speed (atempo multi-stage time-stretching)
    if (Math.abs(speed - 1.0) > 0.01) {
        const atempoFilters = buildAtempoFilterChain(speed);
        if (atempoFilters.length > 0) {
            afParts.push(...atempoFilters);
        }
    }

    // 3. Pitch shifting (semitones: -12 to +12)
    if (item.pitch && Math.abs(parseFloat(item.pitch)) > 0.01) {
        const pitchVal = parseFloat(item.pitch);
        const pitchRatio = Math.pow(2, pitchVal / 12).toFixed(4);
        afParts.push(`rubberband=pitch=${pitchRatio}`);
    }

    // 4. Acoustic Reverb & Spatial Reflections (Multi-tap diffused reflections with natural wall/air damping)
    if (item.reverb && (item.reverb.enabled === true || item.reverb.enabled === 'true' || item.reverb === true)) {
        const preset = item.reverb.preset || 'room';
        const str = Math.min(1.0, Math.max(0.05, (parseFloat(item.reverb.strength !== undefined ? item.reverb.strength : 30) || 30) / 100));
        if (preset === 'phone' || preset === 'radio') {
            // Telephone / walkie-talkie bandpass effect
            afParts.push('highpass=f=350,lowpass=f=3400,volume=1.1');
        } else if (preset === 'car') {
            // Enclosed vehicle: fast early reflections, warm upholstery damping
            const d1 = (0.16 * str).toFixed(2);
            const d2 = (0.09 * str).toFixed(2);
            afParts.push(`aecho=0.85:0.75:14|26:${d1}|${d2}`, 'lowpass=f=3400');
        } else if (preset === 'palace' || preset === 'hall') {
            // Large grand hall: multi-tap spatial reflections with acoustic room roll-off
            const d1 = (0.32 * str).toFixed(2);
            const d2 = (0.24 * str).toFixed(2);
            const d3 = (0.18 * str).toFixed(2);
            const d4 = (0.10 * str).toFixed(2);
            afParts.push(`aecho=0.8:0.82:35|68|115|180:${d1}|${d2}|${d3}|${d4}`, 'lowpass=f=3800');
        } else if (preset === 'outdoor') {
            // Outdoor open space: wide reflections with ground dissipation
            const d1 = (0.20 * str).toFixed(2);
            const d2 = (0.10 * str).toFixed(2);
            afParts.push(`aecho=0.86:0.68:65|135:${d1}|${d2}`, 'highpass=f=120', 'lowpass=f=5200');
        } else if (preset === 'flashback') {
            // Dreamy ethereal memory: elongated delays with softened highs
            const d1 = (0.38 * str).toFixed(2);
            const d2 = (0.28 * str).toFixed(2);
            const d3 = (0.18 * str).toFixed(2);
            afParts.push(`aecho=0.76:0.78:120|240|360:${d1}|${d2}|${d3}`, 'lowpass=f=4200');
        } else {
            // Natural Room: 3-tap diffused reflections with wall damping (warm dry room)
            const d1 = (0.22 * str).toFixed(2);
            const d2 = (0.15 * str).toFixed(2);
            const d3 = (0.09 * str).toFixed(2);
            afParts.push(`aecho=0.82:0.72:18|32|50:${d1}|${d2}|${d3}`, 'lowpass=f=4600');
        }
    }

    // 5. Timeline delay and master volume
    afParts.push(`adelay=${delayMs}|${delayMs}`, `volume=${totalVol}`);
    return afParts;
}

/**
 * Fast Dialogue Stem Pre-Assembly.
 * Combines all subtitle audio cues into a single master PCM dialogue track in a lightning-fast pass.
 * For large cue lists (e.g. 100-1000 items), cues are assembled in batches of 40 to prevent exceeding
 * Windows CreateProcess 32KB command line limits (spawn ENAMETOOLONG).
 */
async function assembleDialogueStemBatch(items, outPath, voiceVolume) {
    const args = ['-y'];
    const filterParts = [];
    const streamNames = [];

    items.forEach((sub, i) => {
        const aPath = sub.file || sub.audioPath;
        args.push('-i', aPath);
        const afParts = buildClipAudioFilters(sub, voiceVolume);
        filterParts.push(`[${i}:a]${afParts.join(',')}[a${i}]`);
        streamNames.push(`[a${i}]`);
    });

    filterParts.push(`${streamNames.join('')}amix=inputs=${items.length}:normalize=0:duration=longest[aout]`);
    args.push('-filter_complex', filterParts.join(';'));
    args.push('-map', '[aout]', '-c:a', 'pcm_s16le', '-ar', '44100', '-ac', '2', outPath);

    await new Promise((resolve, reject) => {
        const p = spawn(getFFmpegBinary(), args, { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] });
        p.on('close', code => (code === 0 && fs.existsSync(outPath)) ? resolve() : reject(new Error(`Stem batch exit code ${code}`)));
        p.on('error', reject);
    });
    return fs.existsSync(outPath) ? outPath : null;
}

async function assembleDialogueStem(validSubs, tempDir, voiceVolume = 1.0) {
    if (!validSubs || validSubs.length === 0) return null;
    const stemPath = path.join(tempDir, 'dialogue_stem.wav');

    // Filter to only items where file exists on disk and is non-empty
    const existing = validSubs.filter(sub => {
        const aPath = sub.file || sub.audioPath;
        if (!aPath) return false;
        try {
            return fs.existsSync(aPath) && fs.statSync(aPath).size > 0;
        } catch (e) {
            return false;
        }
    });
    if (existing.length === 0) return null;

    if (existing.length === 1) {
        const item = existing[0];
        const aPath = item.file || item.audioPath;
        const afParts = buildClipAudioFilters(item, voiceVolume);

        const args = [
            '-y', '-i', aPath,
            '-af', afParts.join(','),
            '-c:a', 'pcm_s16le', '-ar', '44100', '-ac', '2',
            stemPath
        ];
        await new Promise((resolve, reject) => {
            const p = spawn(getFFmpegBinary(), args, { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] });
            p.on('close', code => (code === 0 && fs.existsSync(stemPath)) ? resolve() : reject(new Error(`Stem exit code ${code}`)));
            p.on('error', reject);
        });
        return fs.existsSync(stemPath) ? stemPath : null;
    }

    const CHUNK_SIZE = 40;
    if (existing.length <= CHUNK_SIZE) {
        return assembleDialogueStemBatch(existing, stemPath, voiceVolume);
    }

    // Chunk into intermediate mixes to prevent exceeding Windows 32KB command-line limit.
    // Each chunk is rendered relative to its own first clip, so it is only as long as
    // its ~40 clips (about a minute) instead of the whole video. Full-length chunks cost
    // ~60GB of temp disk on a 2-hour drama; these cost a few hundred MB.
    const clipStartSec = (item) => {
        const raw = item.start !== undefined ? item.start : (item.audioStart !== undefined ? item.audioStart : (item.textStart !== undefined ? item.textStart : (item.startTime || 0)));
        return Math.max(0, parseTimeToSeconds(raw));
    };
    const ordered = [...existing].sort((a, b) => clipStartSec(a) - clipStartSec(b));
    const chunkFiles = [];
    for (let c = 0; c < ordered.length; c += CHUNK_SIZE) {
        const chunk = ordered.slice(c, c + CHUNK_SIZE);
        const offsetSec = clipStartSec(chunk[0]);
        const shifted = chunk.map(item => ({ ...item, start: clipStartSec(item) - offsetSec }));
        const chunkPath = path.join(tempDir, `dialogue_chunk_${Math.floor(c / CHUNK_SIZE)}.wav`);
        await assembleDialogueStemBatch(shifted, chunkPath, voiceVolume);
        if (fs.existsSync(chunkPath)) {
            chunkFiles.push({ path: chunkPath, offsetMs: Math.round(offsetSec * 1000) });
        }
    }

    if (chunkFiles.length === 0) return null;

    // Mix the intermediate chunks together, each placed back at its timeline offset
    const args = ['-y'];
    chunkFiles.forEach(cf => args.push('-i', cf.path));
    const placed = chunkFiles.map((cf, i) => `[${i}:a]adelay=${cf.offsetMs}|${cf.offsetMs}[c${i}]`);
    const mixIn = chunkFiles.map((_, i) => `[c${i}]`).join('');
    args.push('-filter_complex', chunkFiles.length === 1
        ? placed[0].replace(/\[c0\]$/, '[aout]')
        : `${placed.join(';')};${mixIn}amix=inputs=${chunkFiles.length}:normalize=0:duration=longest[aout]`);
    args.push('-map', '[aout]', '-c:a', 'pcm_s16le', '-ar', '44100', '-ac', '2', stemPath);

    await new Promise((resolve, reject) => {
        const p = spawn(getFFmpegBinary(), args, { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] });
        p.on('close', code => (code === 0 && fs.existsSync(stemPath)) ? resolve() : reject(new Error(`Mix chunks exit code ${code}`)));
        p.on('error', reject);
    });

    return fs.existsSync(stemPath) ? stemPath : null;
}

const ASPECT_PRESETS = {
    '9:16': { w: 1080, h: 1920 },
    '16:9': { w: 1920, h: 1080 },
    '1:1': { w: 1080, h: 1080 },
    '4:5': { w: 1080, h: 1350 },
    '4:3': { w: 1440, h: 1080 },
    '21:9': { w: 2560, h: 1080 },
    '2:3': { w: 1080, h: 1620 },
    '1080p': { w: 1920, h: 1080 },
    '720p': { w: 1280, h: 720 },
};

// Font names go into comma-separated ASS "Style:" lines.
function assSafeName(name) {
    return String(name || '').replace(/[,\r\n{}\\]/g, ' ').trim();
}

function hexToAssColor(hex, defaultVal = '&H00FFFFFF') {
    if (!hex || typeof hex !== 'string') return defaultVal;
    if (hex.startsWith('&H') || hex.startsWith('&h')) return /^&H[0-9A-F]{6,8}&?$/i.test(hex.trim()) ? hex.trim() : defaultVal;
    const clean = hex.replace('#', '').trim();
    if (!/^[0-9a-fA-F]{3}$|^[0-9a-fA-F]{6}$|^[0-9a-fA-F]{8}$/.test(clean)) return defaultVal;
    if (clean.length === 3) {
        const r = clean[0] + clean[0];
        const g = clean[1] + clean[1];
        const b = clean[2] + clean[2];
        return `&H00${b}${g}${r}`.toUpperCase();
    }
    if (clean.length === 6) {
        const r = clean.slice(0, 2);
        const g = clean.slice(2, 4);
        const b = clean.slice(4, 6);
        return `&H00${b}${g}${r}`.toUpperCase();
    }
    if (clean.length === 8) {
        const r = clean.slice(0, 2);
        const g = clean.slice(2, 4);
        const b = clean.slice(4, 6);
        const a = clean.slice(6, 8);
        return `&H${a}${b}${g}${r}`.toUpperCase();
    }
    return defaultVal;
}

function resolveTargetDimensions(options) {
    const { customAspectRatio, aspectRatio, resolution, bgBlur, blurStrength } = options;

    let targetW = null;
    let targetH = null;
    let fit = 'crop'; // default fit in UI

    if (customAspectRatio) {
        if (typeof customAspectRatio === 'object') {
            const w = parseInt(customAspectRatio.w, 10);
            const h = parseInt(customAspectRatio.h, 10);
            if (w > 0 && h > 0) {
                targetW = w;
                targetH = h;
            }
            if (customAspectRatio.fit) {
                fit = customAspectRatio.fit;
            }
        } else if (typeof customAspectRatio === 'string') {
            const arStr = customAspectRatio.trim();
            if (ASPECT_PRESETS[arStr]) {
                targetW = ASPECT_PRESETS[arStr].w;
                targetH = ASPECT_PRESETS[arStr].h;
            } else if (arStr.includes(':')) {
                const [rw, rh] = arStr.split(':').map(Number);
                if (rw > 0 && rh > 0) {
                    if (rw < rh) {
                        targetW = 1080;
                        targetH = Math.round((1080 * rh) / rw);
                    } else {
                        targetH = 1080;
                        targetW = Math.round((1080 * rw) / rh);
                    }
                }
            }
        }
    }

    if (!targetW && aspectRatio) {
        const arStr = String(aspectRatio).trim();
        if (ASPECT_PRESETS[arStr]) {
            targetW = ASPECT_PRESETS[arStr].w;
            targetH = ASPECT_PRESETS[arStr].h;
        } else if (arStr.includes(':')) {
            const [rw, rh] = arStr.split(':').map(Number);
            if (rw > 0 && rh > 0) {
                if (rw < rh) {
                    targetW = 1080;
                    targetH = Math.round((1080 * rh) / rw);
                } else {
                    targetH = 1080;
                    targetW = Math.round((1080 * rw) / rh);
                }
            }
        }
    }

    if (!targetW && resolution && resolution !== 'original') {
        const resStr = String(resolution).trim();
        if (ASPECT_PRESETS[resStr]) {
            targetW = ASPECT_PRESETS[resStr].w;
            targetH = ASPECT_PRESETS[resStr].h;
        } else if (resStr.includes('x')) {
            const [rw, rh] = resStr.split('x').map(Number);
            if (rw > 0 && rh > 0) {
                targetW = rw;
                targetH = rh;
            }
        }
    }

    if (targetW) targetW = Math.round(targetW / 2) * 2;
    if (targetH) targetH = Math.round(targetH / 2) * 2;

    const useBgBlur = (bgBlur === true || bgBlur === 'true');
    const bgBlurRadius = Math.max(5, Math.min(50, parseInt(blurStrength, 10) || 20));

    return { targetW, targetH, fit, useBgBlur, bgBlurRadius };
}

// outW/outH: the exported picture's size. source: probeMediaFile() of the video, for its bitrate.
async function applyEncoderSettings(args, encoderPreference, outW, outH, source) {
    const encoders = await detectAvailableEncoders();
    let chosen = encoderPreference || 'auto';

    if (chosen === 'auto') {
        if (encoders.nvenc) chosen = 'h264_nvenc';
        else if (encoders.qsv) chosen = 'h264_qsv';
        else if (encoders.amf) chosen = 'h264_amf';
        else if (encoders.videotoolbox && process.platform === 'darwin') chosen = 'h264_videotoolbox';
        else chosen = 'libx264';
    }

    const cpuCores = (os.cpus() && os.cpus().length) || 4;
    const renderThreads = Math.max(2, Math.min(cpuCores - 1, 8));
    args.push('-threads', String(renderThreads));

    const vs = source && source.videoStream;
    const kbps = exportBitrateK({ outW, outH, srcW: vs && vs.width, srcH: vs && vs.height, srcKbps: sourceVideoKbps(source) });

    const hw = encoders[HW_ENCODER_KEY[chosen]] ? hwEncoderArgs(chosen, kbps) : null;
    if (hw) {
        args.push(...hw);
        console.log(`[Render] Video bitrate ${kbps}k (source ${Math.round(sourceVideoKbps(source)) || '?'}k${vs ? ` at ${vs.width}x${vs.height}` : ''}, output ${outW}x${outH})`);
    } else {
        chosen = 'libx264';
        args.push('-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'fastdecode', '-crf', '20');
    }
    return chosen;
}

// The filters as -filter_complex arguments, cut at the given places. FFmpeg runs each graph on a
// thread of its own but everything inside one graph in turn: the sound mix, the subtitle blur, the
// colours and the scaling (5-10x real time each alone) waited for each other. Cut, they run side
// by side, with the same picture and sound bit for bit (tests/render-graphs.test.js). Not cut
// before the loudness (loudnorm in a graph of its own ended the sound early, FFmpeg 8.1). An
// FFmpeg that can't chain graphs gets one graph, as before.
async function addFilterGraphs(args, filters, cuts, tempDir) {
    const at = [...new Set(cuts)].filter((n) => n > 0 && n < filters.length).sort((a, b) => a - b);
    const chained = at.length > 0 && await graphsCanChain();
    const graphs = chained ? [0, ...at].map((from, k) => filters.slice(from, at[k])) : [filters];
    // Several graphs with a thread per core each would be far more threads than cores.
    if (chained) args.push('-filter_complex_threads', String(Math.max(1, Math.min(4, os.cpus().length))));
    graphs.forEach((graph, k) => {
        const text = graph.join(';');
        // A long graph (one blur per on-screen subtitle box) goes in a file: Windows cuts a
        // command line off at 32K characters.
        if (text.length > 8000 || (chained && text.length > 3000)) {
            const graphFile = path.join(tempDir, `filter_graph${k || ''}.txt`);
            fs.writeFileSync(graphFile, text, 'utf8');
            args.push('-/filter_complex', graphFile);
        } else {
            args.push('-filter_complex', text);
        }
    });
}

async function renderVideo(options, onProgress, onComplete, onError) {
    const {
        videoPath,
        audioOnly = false,
        audioFormat = 'mp3',
        audioTracks = [],
        subtitles = [],
        srtContent,
        showSubtitles,
        bgmPath,
        bgmVolume = 0.5,
        bgmStart = 0,
        bgmFadeIn = 0,
        bgmFadeOut = 0,
        voiceVolume = 1.0,
        duckingEnabled = true,
        duckingDepth = 'standard', // 'light' | 'standard' | 'deep'
        dialogueMastering = true, // Professional broadcast dialogue strip (HPF + presence EQ + optical leveling)
        // Every export at the same loudness: -14 LUFS (YouTube / Facebook), peaks under -1.5 dB.
        normalizeLoudness = true,
        muteOriginal = true,
        isOriginalAudioMuted,
        originalAudioPath, // repaired copy of the video's own audio (see audio_repair.js)
        burnSubtitles = true,
        // Subtitle style: no defaults here on purpose. SubtitleLayout.resolveStyle()
        // picks what the editor sent (subtitleSize/subtitleColor) over the old names
        // (subtitleFontSize/subtitleFontColor) and falls back to the preview's defaults.
        // A default on an old name used to win over the value the editor sent.
        subtitlePreset, // 'classic' | 'tiktok_pop' | 'neon_cyan' | 'royal_gold'
        subtitleFont,
        subtitleFontSize,
        subtitleSize,
        subtitleColor,
        subtitleFontColor,
        subtitleOutlineColor,
        subtitleOutlineWidth,
        subtitleShadowColor,
        subtitleShadowDepth,
        subtitleMarginV,
        subtitleBold,
        subtitleItalic,
        subtitleUnderline,
        resolution,
        aspectRatio,
        customAspectRatio,
        bgBlur = false,
        blurStrength = 20,
        encoder = 'auto',
        outputPath,
        videoColorAdj,
        colorAdjustments,
        colorAdj,
        videoVignette,
        vignette,
        isFlippedH,
        flipHorizontal,
        isFlippedV,
        flipVertical,
        cropConfig,
        duration: providedDuration,
        videoDuration: optVideoDuration,
        blurBoxes = [],
        textBlurs = [], // burned-in subtitles to blur: [{ start, end, x, y, w, h }] (s, % of the source frame)
        freeTexts = [],
        videoPan,
        videoZoom = 1,
        videoScaleX = 1,
        videoScaleY,
        // Intro & Outro clips joined before/after the export (lib/branding.js; the route sets
        // these from the saved setting, never from the page). Video exports only.
        introPath = null,
        outroPath = null,
        // The Intro & Outro lineup (lib/branding.js forRender, set by the route from the saved
        // presets): { before: [path], inserts: [{ at, path }], after: [path], partOfJoin }.
        // 'at' is seconds of this export's own video; partOfJoin: a tab of a joined video, whose
        // other tabs take the inserts outside it.
        brandLineup = null,
        // The preset's logo (lib/branding.js forRender, set by the route): { path, corner, size,
        // opacity, margin } drawn over the dubbed video, not over the clips joined in. Video exports only.
        brandLogo = null,
        // The preset's sponsor banner (lib/sponsor-banner.js cleanBanner, set by the route) plus
        // `at`: where this export starts in a joined video (s). Loops over the whole dubbed video.
        brandBanner = null,
        // { path } of a JPEG drawn over the first frames (coverFrameFilters), or null. Video exports only.
        coverFrame = null
    } = options;
    // Notes for the page about a finished export (a clip that had to be left out).
    const exportWarnings = [...(options._warnings || [])];

    // This export's own job (two exports can run at once): status, progress, its FFmpeg. The
    // page's token names it - a page that lost its request (Wi-Fi switched off or on drops it,
    // even to localhost) asks /api/render-progress?token= whether its render went on. A retry
    // (NVIDIA-decode or CPU-encoder fallback) carries on the same job.
    const job = options._job || newRenderJob(options.renderToken, outputPath);
    if (options._job) Object.assign(job, { status: 'rendering', progress: 0, eta: 'Calculating...', error: null, proc: null });
    currentRenderJob = job;
    try {
        // Stop before FFmpeg has started (voice track, probes): cancelRender() marks this job,
        // and the render ends at the next check instead of rendering the whole tab after Stop.
        const stopIfCancelled = () => {
            if (job.cancelRequested) throw Object.assign(new Error('Render cancelled'), { cancelled: true });
        };

        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dr_dubber_render_'));

        // Ensure output parent directory exists
        // A failed render only cleans up a file it created itself, never one that was already there.
        const outputPreexisted = options._outputPreexisted !== undefined ? options._outputPreexisted : fs.existsSync(outputPath);
        const outDir = path.dirname(outputPath);
        if (!fs.existsSync(outDir)) {
            try { fs.mkdirSync(outDir, { recursive: true }); } catch (e) { }
        }

        // Gather all audio items (from audioTracks or subtitles)
        const allAudioItems = (audioTracks && audioTracks.length > 0) ? audioTracks : subtitles;
        const validSubs = (allAudioItems || []).filter(s => {
            const aPath = s.file || s.audioPath;
            return aPath && fs.existsSync(aPath);
        });

        // 1. Pre-assemble dialogue stem
        // Timed in the log: a real export took ~75 s more than its video work alone (measured
        // 2026-10-24) and this step, plus the final mix, are where that time can be.
        let dialogueStemPath = null;
        const stemStartedAt = Date.now();
        if (validSubs.length > 0) {
            try {
                dialogueStemPath = await assembleDialogueStem(validSubs, tempDir, voiceVolume);
                console.log(`[Render] Dialogue track: ${validSubs.length} voice line(s) in ${((Date.now() - stemStartedAt) / 1000).toFixed(1)} s`);
            } catch (stemErr) {
                console.warn('[Render Warning] Fast dialogue stem pre-assembly failed:', stemErr.message);
                dialogueStemPath = null;
            }
        }
        stopIfCancelled();
        // A dub without its voices is not a finished export: the render fails (the queue tries it
        // again, and Dub Whole Series pauses) instead of reporting "done" with only the music.
        const withVoicePath = (allAudioItems || []).filter(s => s.file || s.audioPath).length;
        if (withVoicePath > 0 && validSubs.length === 0) {
            throw new Error(`None of the ${withVoicePath} voice file(s) exist any more - generate the voices again, then export.`);
        }
        if (validSubs.length > 0 && !(dialogueStemPath && fs.existsSync(dialogueStemPath))) {
            throw new Error('Could not build the voice track from the voice files (one may be damaged, or the disk is full).');
        }
        if (validSubs.length < withVoicePath) {
            console.warn(`[Render Warning] ${withVoicePath - validSubs.length} of ${withVoicePath} voice file(s) are missing - those lines are silent.`);
        }

        const renderStartTime = Date.now();

        // BGM start offset + fade in/out (mirrors the live editor preview envelope, which
        // computes fadeMult from bgmTrack.start/fadeIn/fadeOut against bgmTrack.duration).
        let bgmFilterChain = `volume=${bgmVolume}`;
        if (bgmPath && fs.existsSync(bgmPath) && (bgmStart > 0 || bgmFadeIn > 0 || bgmFadeOut > 0)) {
            const parts = [];
            if (bgmStart > 0) {
                const delayMs = Math.round(bgmStart * 1000);
                parts.push(`adelay=${delayMs}|${delayMs}`);
            }
            parts.push(`volume=${bgmVolume}`);
            if (bgmFadeIn > 0) {
                parts.push(`afade=t=in:st=${bgmStart.toFixed(3)}:d=${bgmFadeIn}`);
            }
            if (bgmFadeOut > 0) {
                const bgmDurationSec = await getVideoDuration(bgmPath);
                if (bgmDurationSec && bgmDurationSec > 0) {
                    const fadeOutStart = Math.max(bgmStart, bgmStart + bgmDurationSec - bgmFadeOut);
                    parts.push(`afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${bgmFadeOut}`);
                }
            }
            bgmFilterChain = parts.join(',');
        }

        // Determine reliable target duration (from options or ffprobe)
        const rawDuration = providedDuration || optVideoDuration || (videoPath ? await getVideoDuration(videoPath) : 0) || 0;
        const effectiveVideoDuration = rawDuration > 0 ? Math.max(0.1, parseFloat(rawDuration)) : (videoPath ? await getVideoDuration(videoPath) : null);
        const videoDuration = effectiveVideoDuration || 60;
        // loudnorm resamples internally; the aformat after it brings the audio back to 44.1 kHz.
        const loudnessFilter = normalizeLoudness ? 'loudnorm=I=-14:TP=-1.5:LRA=11,' : '';

        // ─────────────────────────────────────────────────────────────
        // AUDIO ONLY EXPORT
        // ─────────────────────────────────────────────────────────────
        if (audioOnly) {
            console.log(`[Render] Audio Only export to: ${outputPath}`);
            const args = ['-y'];
            let currentIn = 0;
            let dIndex = -1;
            let bIndex = -1;

            if (dialogueStemPath && fs.existsSync(dialogueStemPath)) {
                args.push('-i', dialogueStemPath);
                dIndex = currentIn++;
            }
            if (bgmPath && fs.existsSync(bgmPath)) {
                args.push('-i', bgmPath);
                bIndex = currentIn++;
            }

            if (dIndex >= 0 && bIndex >= 0) {
                // Studio Dialogue Mastering Strip: HPF 80Hz + presence boost 3.2kHz + optical leveling compressor
                const dialogueMasterFilter = (dialogueMastering !== false && dialogueMastering !== 'false' && dialogueMastering !== 0 && dialogueMastering !== '0')
                    ? 'highpass=f=80,equalizer=f=3200:t=q:w=1.2:g=1.8,acompressor=threshold=-21dB:ratio=2.5:attack=12:release=140:makeup=1.5dB'
                    : 'anull';
                let sidechainParams = 'threshold=0.07:ratio=5:attack=22:release=450';
                if (duckingDepth === 'light') {
                    sidechainParams = 'threshold=0.11:ratio=3.5:attack=30:release=500';
                } else if (duckingDepth === 'deep') {
                    sidechainParams = 'threshold=0.035:ratio=8:attack=15:release=400';
                }
                const duckingPocketEq = 'equalizer=f=1800:t=q:w=0.9:g=-5';

                // sidechaincompress stops as soon as its shorter input reaches EOF, so if dialogue
                // ends before the BGM/video does, the ducked output (and the final mix) would be cut
                // short. Pad the sidechain-control copy out to the full export duration first.
                const fComplex = [
                    `[${dIndex}:a]${dialogueMasterFilter}[d_master]`,
                    `[d_master]asplit=2[d_sc_raw][d_mix]`,
                    `[d_sc_raw]apad=whole_dur=${videoDuration.toFixed(3)}[d_sc]`,
                    `[${bIndex}:a]${bgmFilterChain}[bgm_vol]`,
                    `[bgm_vol][d_sc]sidechaincompress=${sidechainParams}[bgm_ducked]`,
                    `[bgm_ducked]${duckingPocketEq}[bgm_clean]`,
                    `[bgm_clean][d_mix]amix=inputs=2:normalize=0:duration=longest[final_audio]`,
                    `[final_audio]${loudnessFilter}aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[clean_audio]`
                ];
                args.push('-filter_complex', fComplex.join(';'));
                args.push('-map', '[clean_audio]');
            } else if (dIndex >= 0) {
                const dialogueMasterFilter = (dialogueMastering !== false && dialogueMastering !== 'false' && dialogueMastering !== 0 && dialogueMastering !== '0')
                    ? 'highpass=f=80,equalizer=f=3200:t=q:w=1.2:g=1.8,acompressor=threshold=-21dB:ratio=2.5:attack=12:release=140:makeup=1.5dB'
                    : 'anull';
                args.push('-filter_complex', `[${dIndex}:a]${dialogueMasterFilter},${loudnessFilter}aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[clean_audio]`);
                args.push('-map', '[clean_audio]');
            } else if (bIndex >= 0) {
                args.push('-filter_complex', `[${bIndex}:a]${bgmFilterChain},${loudnessFilter}aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[clean_audio]`);
                args.push('-map', '[clean_audio]');
            } else {
                throw new Error('No audio track or BGM found to export.');
            }

            if (audioFormat === 'wav') {
                args.push('-c:a', 'pcm_s16le', '-ar', '44100', '-ac', '2', '-channel_layout', 'stereo');
            } else {
                args.push('-c:a', 'libmp3lame', '-b:a', '192k', '-ar', '44100', '-ac', '2', '-channel_layout', 'stereo');
            }

            if (effectiveVideoDuration && effectiveVideoDuration > 0) {
                args.push('-t', effectiveVideoDuration.toFixed(3));
            }
            args.push(outputPath);

            console.log(`[Render] Spawning FFmpeg to export audio: ${outputPath}`);
            stopIfCancelled();
            const ffmpeg = spawn(getFFmpegBinary(), args, { windowsHide: true });
            job.proc = ffmpeg;
            if (searchBusy) setRenderPriority(ffmpeg, true);

            let fullStderr = '';
            ffmpeg.stderr.on('data', (data) => {
                const text = data.toString();
                fullStderr += text;
                const timeMatch = text.match(/time=(\d{2}):(\d{2}):(\d{2}\.\d{2})/);
                if (timeMatch && effectiveVideoDuration && effectiveVideoDuration > 0) {
                    const currentSec = parseFloat(timeMatch[1]) * 3600 + parseFloat(timeMatch[2]) * 60 + parseFloat(timeMatch[3]);
                    const progressPct = Math.min(99, Math.max(1, Math.round((currentSec / effectiveVideoDuration) * 100)));
                    const elapsedSec = (Date.now() - renderStartTime) / 1000;
                    const speed = currentSec / (elapsedSec || 0.001);
                    const etaSec = Math.max(0, Math.round((effectiveVideoDuration - currentSec) / (speed || 1)));
                    const etaStr = etaSec < 60 ? `${etaSec}s` : `${Math.floor(etaSec / 60)}m ${etaSec % 60}s`;

                    job.progress = progressPct;
                    job.eta = etaStr;
                    if (onProgress) onProgress(progressPct, etaStr);
                }
            });

            ffmpeg.on('close', (code) => {
                job.proc = null;
                try { if (fs.existsSync(tempDir)) fs.rmSync(tempDir, { recursive: true, force: true }); } catch (e) { }
                if (code === 0 && fs.existsSync(outputPath)) {
                    job.status = 'done';
                    job.progress = 100;
                    job.eta = '0s';
                    if (onComplete) onComplete(outputPath);
                } else {
                    try { if (!outputPreexisted && fs.existsSync(outputPath)) fs.unlinkSync(outputPath); } catch (e) { }
                    if (job.status === 'cancelled') {
                        job.error = 'Render cancelled';
                        if (onError) onError(new Error(job.error));
                        return;
                    }
                    job.status = 'error';
                    job.error = `Audio export exited with code ${code}`;
                    if (onError) onError(new Error(job.error));
                }
            });

            ffmpeg.on('error', (err) => {
                job.proc = null;
                try { if (fs.existsSync(tempDir)) fs.rmSync(tempDir, { recursive: true, force: true }); } catch (e) { }
                job.status = 'error';
                job.error = err.message;
                if (onError) onError(err);
            });

            return;
        }

        // ─────────────────────────────────────────────────────────────
        // VIDEO EXPORT
        // ─────────────────────────────────────────────────────────────
        const args = ['-y'];

        // Main video input (input 0). Decoded by NVIDIA's decoder whenever NVENC works (so there
        // is a working NVIDIA GPU), whichever encoder was picked: decoding a 1080x1920 HEVC tab
        // on the CPU is about half of a render's CPU work (60 s of a tab: 33 s of CPU, 9 cores
        // busy), which the blur and colour filters need. The frames come back to system memory,
        // so every filter runs as before, and decoding is exact: the picture is the same (checked
        // through the whole blur + colour chain). Without a usable decoder FFmpeg stops at once
        // (it does not fall back by itself), so a render that fails with it is tried once more
        // without it; when that works, the rest of the session decodes on the CPU.
        // On a Mac (no NVIDIA) VideoToolbox decodes it instead: the same frames bit for bit
        // (checked through the colour + sharpen chain), ~9% less CPU on an M4, same speed - and
        // the same retry on the CPU if it ever fails.
        const hwDecoder = (options._noHwDecode || _hwDecodeBroken) ? null
            : (await detectAvailableEncoders()).nvenc ? 'cuda'
            : process.platform === 'darwin' ? 'videotoolbox' : null;
        const hwDecode = !!hwDecoder;
        const hwDecoderLabel = hwDecoder === 'cuda' ? 'NVIDIA' : 'VideoToolbox';
        if (hwDecode) args.push('-hwaccel', hwDecoder);
        args.push('-i', videoPath);

        // BGM input (input 1, if present)
        let bgmInputIndex = -1;
        let nextInputIndex = 1;
        if (bgmPath && fs.existsSync(bgmPath)) {
            args.push('-i', bgmPath);
            bgmInputIndex = nextInputIndex++;
        }

        // Dialogue audio input
        let dialogueInputIndex = -1;
        if (dialogueStemPath && fs.existsSync(dialogueStemPath)) {
            args.push('-i', dialogueStemPath);
            dialogueInputIndex = nextInputIndex++;
        }

        // Intro & Outro: each clip checked now (a clip that can't be read is left out, the export
        // goes on), joined in after the main picture and mix are finished (see below).
        const lineupIn = {
            before: [...(introPath ? [introPath] : []), ...((brandLineup && brandLineup.before) || [])],
            inserts: (brandLineup && brandLineup.inserts) || [],
            after: [...((brandLineup && brandLineup.after) || []), ...(outroPath ? [outroPath] : [])],
        };
        const clipInfo = new Map();
        const readClip = async (clipPath) => {
            if (!clipInfo.has(clipPath)) {
                const info = fs.existsSync(clipPath) ? await probeMediaFile(clipPath) : null;
                clipInfo.set(clipPath, info && info.videoStream && info.duration > 0 ? { duration: info.duration, hasAudio: info.hasAudio } : null);
                if (!clipInfo.get(clipPath)) {
                    console.warn(`[Render] The clip can't be read, exported without it: ${clipPath}`);
                    exportWarnings.push(`Exported without "${path.basename(clipPath)}": it could not be read.`);
                }
            }
            return clipInfo.get(clipPath);
        };
        const brandClips = []; // { slot: 'before'|'at'|'after', path, duration, hasAudio, at }
        for (const slot of ['before', 'after']) {
            for (const clipPath of lineupIn[slot]) {
                const info = typeof clipPath === 'string' ? await readClip(clipPath) : null;
                if (info) brandClips.push({ slot, path: clipPath, ...info });
            }
        }
        // Inside the video: only where it has a picture to cut (a tab of a joined video leaves the
        // others' times to them; a whole video names a time past its end).
        const mainLenKnown = effectiveVideoDuration && effectiveVideoDuration > 0 ? effectiveVideoDuration : null;
        for (const ins of lineupIn.inserts) {
            const at = +(ins && ins.at);
            if (!ins || typeof ins.path !== 'string' || !(at >= 0)) continue;
            if (mainLenKnown && at >= mainLenKnown - 0.05) {
                if (!(brandLineup && brandLineup.partOfJoin)) {
                    exportWarnings.push(`"${path.basename(ins.path)}" was not joined in: it is placed at ${fmtClipTime(at)}, after the video ends (${fmtClipTime(mainLenKnown)}).`);
                }
                continue;
            }
            const info = await readClip(ins.path);
            if (info) brandClips.push({ slot: 'at', path: ins.path, at: Math.max(0, at), ...info });
        }
        const beforeLen = brandClips.filter((c) => c.slot === 'before').reduce((n, c) => n + c.duration, 0);
        // A time of the video -> its time in the export (after the clips before it).
        const exportTimeOf = (t) => t + beforeLen + brandClips.filter((c) => c.slot === 'at' && c.at <= t).reduce((n, c) => n + c.duration, 0);

        // 3. Build Filter Graph for Audio & Video
        const filterComplex = [];

        // Audio mixing & Studio Auto-Ducking
        const sourceHasAudio = videoPath ? await videoHasAudio(videoPath) : false;
        const isMuted = isOriginalAudioMuted !== undefined ? isOriginalAudioMuted : muteOriginal;
        const includeOrigAudio = !isMuted && sourceHasAudio;
        // When the video's own audio track was repaired, mix that copy instead of [0:a].
        let origAudioIn = '[0:a]';
        if (includeOrigAudio && originalAudioPath && originalAudioPath !== videoPath && fs.existsSync(originalAudioPath)) {
            args.push('-i', originalAudioPath);
            origAudioIn = `[${nextInputIndex++}:a]`;
        }

        const isDucking = (duckingEnabled === true || duckingEnabled === 'true' || duckingEnabled === 1 || duckingEnabled === '1');

        if (dialogueInputIndex >= 0) {
            // Studio Dialogue Mastering Strip: HPF 80Hz + presence boost 3.2kHz + optical leveling compressor
            const dialogueMasterFilter = (dialogueMastering !== false && dialogueMastering !== 'false' && dialogueMastering !== 0 && dialogueMastering !== '0')
                ? 'highpass=f=80,equalizer=f=3200:t=q:w=1.2:g=1.8,acompressor=threshold=-21dB:ratio=2.5:attack=12:release=140:makeup=1.5dB'
                : 'anull';
            let sidechainParams = 'threshold=0.07:ratio=5:attack=22:release=450';
            if (duckingDepth === 'light') {
                sidechainParams = 'threshold=0.11:ratio=3.5:attack=30:release=500';
            } else if (duckingDepth === 'deep') {
                sidechainParams = 'threshold=0.035:ratio=8:attack=15:release=400';
            }
            const duckingPocketEq = 'equalizer=f=1800:t=q:w=0.9:g=-5';

            filterComplex.push(`[${dialogueInputIndex}:a]${dialogueMasterFilter}[d_master]`);
            const dialogueTag = '[d_master]';

            if (bgmInputIndex >= 0) {
                filterComplex.push(`[${bgmInputIndex}:a]${bgmFilterChain}[bgm_vol]`);
                let bgmFinalTag = '[bgm_vol]';

                if (isDucking) {
                    // Pad the sidechain-control split(s) to the full export duration so
                    // sidechaincompress doesn't stop early when dialogue ends before the video does.
                    if (includeOrigAudio) {
                        filterComplex.push(`${dialogueTag}asplit=3[d_sc1_raw][d_sc2_raw][d_mix]`);
                        filterComplex.push(`[d_sc1_raw]apad=whole_dur=${videoDuration.toFixed(3)}[d_sc1]`);
                        filterComplex.push(`[d_sc2_raw]apad=whole_dur=${videoDuration.toFixed(3)}[d_sc2]`);
                        filterComplex.push(`[bgm_vol][d_sc1]sidechaincompress=${sidechainParams}[bgm_ducked]`);
                        filterComplex.push(`[bgm_ducked]${duckingPocketEq}[bgm_clean]`);
                        bgmFinalTag = '[bgm_clean]';

                        filterComplex.push(`${origAudioIn}volume=1.0[orig_vol]`);
                        filterComplex.push(`[orig_vol][d_sc2]sidechaincompress=${sidechainParams}[orig_ducked]`);
                        filterComplex.push(`[orig_ducked]${duckingPocketEq}[orig_clean]`);
                        filterComplex.push(`${bgmFinalTag}[orig_clean][d_mix]amix=inputs=3:normalize=0:duration=longest[final_audio]`);
                    } else {
                        filterComplex.push(`${dialogueTag}asplit=2[d_sc1_raw][d_mix]`);
                        filterComplex.push(`[d_sc1_raw]apad=whole_dur=${videoDuration.toFixed(3)}[d_sc1]`);
                        filterComplex.push(`[bgm_vol][d_sc1]sidechaincompress=${sidechainParams}[bgm_ducked]`);
                        filterComplex.push(`[bgm_ducked]${duckingPocketEq}[bgm_clean]`);
                        bgmFinalTag = '[bgm_clean]';
                        filterComplex.push(`${bgmFinalTag}[d_mix]amix=inputs=2:normalize=0:duration=longest[final_audio]`);
                    }
                } else {
                    if (includeOrigAudio) {
                        filterComplex.push(`${origAudioIn}volume=1.0[orig_vol]`);
                        filterComplex.push(`${bgmFinalTag}[orig_vol]${dialogueTag}amix=inputs=3:normalize=0:duration=longest[final_audio]`);
                    } else {
                        filterComplex.push(`${bgmFinalTag}${dialogueTag}amix=inputs=2:normalize=0:duration=longest[final_audio]`);
                    }
                }
            } else {
                if (includeOrigAudio) {
                    filterComplex.push(`${origAudioIn}volume=1.0[orig_vol]`);
                    if (isDucking) {
                        filterComplex.push(`${dialogueTag}asplit=2[d_sc1_raw][d_mix]`);
                        filterComplex.push(`[d_sc1_raw]apad=whole_dur=${videoDuration.toFixed(3)}[d_sc1]`);
                        filterComplex.push(`[orig_vol][d_sc1]sidechaincompress=${sidechainParams}[orig_ducked]`);
                        filterComplex.push(`[orig_ducked]${duckingPocketEq}[orig_clean]`);
                        filterComplex.push(`[orig_clean][d_mix]amix=inputs=2:normalize=0:duration=longest[final_audio]`);
                    } else {
                        filterComplex.push(`${origAudioIn}${dialogueTag}amix=inputs=2:normalize=0:duration=longest[final_audio]`);
                    }
                } else {
                    filterComplex.push(`${dialogueTag}anull[final_audio]`);
                }
            }
        } else if (bgmInputIndex >= 0) {
            if (includeOrigAudio) {
                filterComplex.push(`[${bgmInputIndex}:a]${bgmFilterChain}[bgm_vol]`);
                filterComplex.push(`${origAudioIn}volume=1.0[orig_a]`);
                filterComplex.push(`[bgm_vol][orig_a]amix=inputs=2:normalize=0:duration=longest[final_audio]`);
            } else {
                filterComplex.push(`[${bgmInputIndex}:a]${bgmFilterChain}[final_audio]`);
            }
        } else {
            if (includeOrigAudio) {
                filterComplex.push(`${origAudioIn}volume=1.0[final_audio]`);
            } else {
                // No dialogue, no BGM, original audio muted or missing — generate silent audio stream
                filterComplex.push(`aevalsrc=0:c=stereo:s=44100:d=${videoDuration}[final_audio]`);
            }
        }

        // Standardize audio stream format to guaranteed 44.1kHz stereo fltp, and pad with
        // silence to the full video length: otherwise the audio track stops after the last
        // voice clip (e.g. 8s of audio in a 4-minute video), which some players/sites mishandle.
        const padToVideo = Number(videoDuration) > 0 ? `,apad=whole_dur=${Number(videoDuration).toFixed(3)}` : '';
        // Where the filters may be cut into graphs of their own (addFilterGraphs).
        const graphCuts = [];
        filterComplex.push(`[final_audio]${loudnessFilter}aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo${padToVideo}[clean_audio]`);

        // Dub Whole Series' logo-only copy made from its tab's finished export (lib/logo-copy.js
        // 'video': the same picture, its own sound): the export's video stream as it is, only the
        // sound mixed here - seconds instead of a second encode. Anything going wrong: the copy is
        // rendered the whole way instead.
        if (options.reuseVideoFrom) {
            const src = options.reuseVideoFrom;
            const idx = nextInputIndex++;
            args.push('-i', src);
            await addFilterGraphs(args, filterComplex, options._oneGraph ? [] : graphCuts, tempDir);
            args.push('-map', `${idx}:v:0`, '-map', '[clean_audio]', '-c:v', 'copy');
            args.push('-c:a', 'aac', '-b:a', '192k', '-ar', '44100', '-ac', '2', '-channel_layout', 'stereo');
            if (effectiveVideoDuration && effectiveVideoDuration > 0) args.push('-t', effectiveVideoDuration.toFixed(3));
            if (/\.(mp4|m4v|mov)$/i.test(outputPath)) args.push('-movflags', '+faststart');
            args.push(outputPath);
            stopIfCancelled();
            const ffmpeg = spawn(getFFmpegBinary(), args, { windowsHide: true });
            job.proc = ffmpeg;
            let errTail = '';
            ffmpeg.stderr.on('data', (d) => { errTail = (errTail + d.toString()).slice(-2000); });
            let settled = false;
            const done = (code) => {
                if (settled) return;
                settled = true;
                job.proc = null;
                try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (e) { }
                if (code === 0 && fs.existsSync(outputPath)) {
                    console.log(`[Render] Finished ${path.basename(outputPath)}: picture copied from ${path.basename(src)}, its own sound mixed, in ${((Date.now() - stemStartedAt) / 1000).toFixed(1)} s`);
                    Object.assign(job, { status: 'done', progress: 100, eta: '0s' });
                    if (onComplete) onComplete(outputPath, { warnings: exportWarnings, madeFrom: 'video' });
                    return;
                }
                try { if (!outputPreexisted && fs.existsSync(outputPath)) fs.unlinkSync(outputPath); } catch (e) { }
                if (job.status === 'cancelled') {
                    job.error = 'Render cancelled';
                    if (onError) onError(new Error(job.error));
                    return;
                }
                console.warn(`[Render] Copying the picture from ${path.basename(src)} failed (${code === null ? 'did not start' : `exit code ${code}`}: ${errTail.trim().split('\n').pop() || 'no detail'}). Rendering the copy the whole way...`);
                renderVideo({ ...options, reuseVideoFrom: null, _oneGraph: true, _job: job, _outputPreexisted: outputPreexisted }, onProgress, onComplete, onError);
            };
            ffmpeg.on('close', done);
            ffmpeg.on('error', () => done(null));
            return;
        }

        // Video Filters: Color Filters, Presets, Flips, User Crop, Scaling & Subtitle Burning
        let videoInTag = '0:v';
        const vFilters = [];
        graphCuts.push(filterComplex.length);

        // The same colour tags on every export, whatever the episode's: they are in the H.264
        // header, and a series' tabs are joined as they are only when their headers are the same.
        const pictureInfo = videoPath ? await probeMediaFile(videoPath) : null;
        const sameColours = pictureInfo && pictureInfo.videoStream ? colourFilter(colourTags(pictureInfo.videoStream)) : '';
        if (sameColours) {
            filterComplex.push(`[${videoInTag}]${sameColours}[v_colours]`);
            videoInTag = 'v_colours';
        }

        // Burned-in subtitles found by the text detector: blurred on the source picture (before
        // flip/crop/scale, so the blur stays on the text), only while they show.
        if (Array.isArray(textBlurs) && textBlurs.length && videoPath) {
            const size = await probeDisplaySize(videoPath, getFFprobeBinary());
            // Without the size the blur can't be placed: fail (the queue tries again) rather than
            // export with the old subtitles showing.
            if (!size) throw new Error('Could not read the video size to blur the burned-in subtitles (the computer may be very busy) - try the export again.');
            const tb = buildTextBlurFilters(textBlurs, { ...size, inTag: videoInTag });
            if (tb) {
                filterComplex.push(...tb.parts);
                videoInTag = tb.outTag;
                graphCuts.push(filterComplex.length);
                console.log(`[Render] Blurring on-screen subtitles: ${tb.segments} time range(s) in ${tb.boxes} box(es)`);
            }
        }

        // Flips
        const flippedH = isFlippedH || flipHorizontal;
        const flippedV = isFlippedV || flipVertical;
        if (flippedH) vFilters.push('hflip');
        if (flippedV) vFilters.push('vflip');

        // Color Adjustments & Filters (graded like the editor's preview: see lib/video-color.js)
        vFilters.push(...buildColorFilters(colorAdjustments || videoColorAdj || colorAdj || {}));

        // Vignette
        const vig = videoVignette || vignette;
        if (vig && (vig.enabled || parseFloat(vig.strength) > 0 || parseFloat(vig.radius) > 0)) {
            const rad = vig.radius !== undefined ? parseFloat(vig.radius) : (parseFloat(vig.strength) / 100 || 0.5);
            if (rad > 0) {
                vFilters.push(`vignette=angle=${(rad * Math.PI / 2).toFixed(2)}`);
            }
        }

        // User Crop Box (cropConfig)
        const cropKept = { w: 1, h: 1 }; // the share of the picture the crop keeps, for the 1080p size below
        if (cropConfig && (cropConfig.active || (cropConfig.w !== undefined && (cropConfig.w < 100 || cropConfig.h < 100)))) {
            const cx = Math.max(0, parseFloat(cropConfig.x) || 0);
            const cy = Math.max(0, parseFloat(cropConfig.y) || 0);
            const cw = Math.max(1, Math.min(100 - cx, parseFloat(cropConfig.w) || 100));
            const ch = Math.max(1, Math.min(100 - cy, parseFloat(cropConfig.h) || 100));
            if (cw < 100 || ch < 100 || cx > 0 || cy > 0) {
                cropKept.w = cw / 100;
                cropKept.h = ch / 100;
                vFilters.push(`crop=w=trunc(iw*${(cw / 100).toFixed(4)}/2)*2:h=trunc(ih*${(ch / 100).toFixed(4)}/2)*2:x=trunc(iw*${(cx / 100).toFixed(4)}/2)*2:y=trunc(ih*${(cy / 100).toFixed(4)}/2)*2`);
            }
        }

        if (vFilters.length > 0) {
            console.log(`[Render] Video Color & Geometry Filters applied: ${vFilters.join(',')}`);
            filterComplex.push(`[${videoInTag}]${vFilters.join(',')}[v_proc]`);
            videoInTag = 'v_proc';
            graphCuts.push(filterComplex.length);
        }

        // Aspect ratio / Resolution scaling
        let { targetW, targetH, fit, useBgBlur, bgBlurRadius } = resolveTargetDimensions({
            customAspectRatio,
            aspectRatio,
            resolution,
            bgBlur,
            blurStrength
        });
        // No aspect ratio picked: the picture's own shape, always at 1080p (Facebook, Telegram).
        if (!targetW || !targetH) {
            const probed = await probeMediaFile(videoPath);
            const shown = displaySize(probed && probed.videoStream);
            const hd = shown && hd1080Size(shown.width * cropKept.w, shown.height * cropKept.h);
            if (hd) {
                targetW = hd.w;
                targetH = hd.h;
                fit = 'stretch'; // the same shape: no crop, no bars
                console.log(`[Render] Exporting at 1080p: ${shown.width}x${shown.height} -> ${targetW}x${targetH}`);
            }
        }

        let canvasW = targetW;
        let canvasH = targetH;
        if (!canvasW || !canvasH) {
            const dims = await getVideoDimensions(videoPath);
            canvasW = dims ? dims.width : 1280;
            canvasH = dims ? dims.height : 720;
        }

        const scaledTag = 'v_scaled';
        if (targetW && targetH) {
            if (fit === 'crop' || fit === 'cover') {
                filterComplex.push(`[${videoInTag}]scale=${targetW}:${targetH}:force_original_aspect_ratio=increase,crop=${targetW}:${targetH},setsar=1[${scaledTag}]`);
            } else if (fit === 'contain' || fit === 'pad') {
                if (useBgBlur) {
                    filterComplex.push(`[${videoInTag}]split=2[v_for_bg][v_for_fg]`);
                    filterComplex.push(`[v_for_bg]scale=${targetW}:${targetH}:force_original_aspect_ratio=increase,crop=${targetW}:${targetH},boxblur=${bgBlurRadius}:5,setsar=1[v_bg]`);
                    filterComplex.push(`[v_for_fg]scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease,setsar=1[v_fg]`);
                    filterComplex.push(`[v_bg][v_fg]overlay=(W-w)/2:(H-h)/2[${scaledTag}]`);
                } else {
                    filterComplex.push(`[${videoInTag}]scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease,pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2:black,setsar=1[${scaledTag}]`);
                }
            } else if (fit === 'stretch' || fit === 'fill') {
                filterComplex.push(`[${videoInTag}]scale=${targetW}:${targetH},setsar=1[${scaledTag}]`);
            } else {
                filterComplex.push(`[${videoInTag}]scale=${targetW}:${targetH}:force_original_aspect_ratio=increase,crop=${targetW}:${targetH},setsar=1[${scaledTag}]`);
            }
        } else {
            filterComplex.push(`[${videoInTag}]scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1[${scaledTag}]`);
        }

        // Apply Video Pan / Zoom / Stretch (repositions the video content within the frame;
        // blur boxes and free text are positioned in fixed frame coordinates and are
        // intentionally unaffected by this, matching the editor's DOM layering)
        let currentVideoTag = scaledTag;
        {
            const scale = pictureScale({ videoZoom, videoScaleX, videoScaleY });
            const panXPct = (videoPan && videoPan.x !== undefined) ? (parseFloat(videoPan.x) || 0) : 0;
            const panYPct = (videoPan && videoPan.y !== undefined) ? (parseFloat(videoPan.y) || 0) : 0;

            const hasPanZoom = Math.abs(scale.x - 1) > 0.001 || Math.abs(scale.y - 1) > 0.001 || Math.abs(panXPct) > 0.001 || Math.abs(panYPct) > 0.001;

            if (hasPanZoom) {
                const placedW = Math.max(2, Math.round(canvasW * scale.x / 2) * 2);
                const placedH = Math.max(2, Math.round(canvasH * scale.y / 2) * 2);

                const posX = Math.round((canvasW - placedW) / 2 + (canvasW * panXPct / 100));
                const posY = Math.round((canvasH - placedH) / 2 + (canvasH * panYPct / 100));

                filterComplex.push(`color=c=black:s=${canvasW}x${canvasH}[pz_bg]`);
                filterComplex.push(`[${currentVideoTag}]scale=${placedW}:${placedH},setsar=1[pz_scaled]`);
                filterComplex.push(`[pz_bg][pz_scaled]overlay=x=${posX}:y=${posY}:eof_action=repeat[pz_out]`);
                currentVideoTag = 'pz_out';
            }
        }

        // Apply Blur Boxes (censor regions)
        const validBlurBoxes = (Array.isArray(blurBoxes) ? blurBoxes : []).filter(b => (parseFloat(b.strength) || 0) > 0);
        if (validBlurBoxes.length > 0) {
            console.log(`[Render] Applying ${validBlurBoxes.length} blur box(es):`, validBlurBoxes.map(b => `[x:${b.x}%, y:${b.y}%, w:${b.w}%, h:${b.h}%, str:${b.strength}%]`));
        }
        validBlurBoxes.forEach((box, bIdx) => {
            let bx = Math.max(0, Math.min(canvasW - 2, Math.round((canvasW * (parseFloat(box.x) || 0)) / 100)));
            let by = Math.max(0, Math.min(canvasH - 2, Math.round((canvasH * (parseFloat(box.y) || 0)) / 100)));
            let bw = Math.max(2, Math.min(canvasW - bx, Math.round((canvasW * (parseFloat(box.w) || 20)) / 100)));
            let bh = Math.max(2, Math.min(canvasH - by, Math.round((canvasH * (parseFloat(box.h) || 10)) / 100)));
            if (bw % 2 !== 0) bw = Math.max(2, bw - 1);
            if (bh % 2 !== 0) bh = Math.max(2, bh - 1);
            if (bx % 2 !== 0) bx = Math.max(0, bx - 1);
            if (by % 2 !== 0) by = Math.max(0, by - 1);
            // Match the editor preview's scale (frontend uses backdropFilter blur(strength/100*40)px)
            // so the exported blur strength matches what the user sees while editing.
            let rawRadius = Math.max(1, Math.min(40, Math.round((parseFloat(box.strength) || 0) / 100 * 40)));
            // Boxblur in FFmpeg strictly requires radius to not exceed floor(min(dim) / 2) for luma
            // and floor(min(dim) / 4) for chroma in YUV420p. Exceeding throws:
            // "Invalid chroma_param radius value ... Failed to evaluate filter params: -22"
            const maxLumaR = Math.max(0, Math.floor(Math.min(bw, bh) / 2) - 1);
            const maxChromaR = Math.max(0, Math.floor(Math.min(bw, bh) / 4) - 1);
            const lumaR = Math.max(0, Math.min(rawRadius, maxLumaR));
            const chromaR = Math.max(0, Math.min(rawRadius, maxChromaR));

            const mainTag = `blur_main_${bIdx}`;
            const srcTag = `blur_src_${bIdx}`;
            const cropTag = `blur_crop_${bIdx}`;
            const blurredTag = `blur_blurred_${bIdx}`;
            const outTag = `blur_out_${bIdx}`;

            filterComplex.push(`[${currentVideoTag}]split=2[${mainTag}][${srcTag}]`);
            filterComplex.push(`[${srcTag}]crop=${bw}:${bh}:${bx}:${by}[${cropTag}]`);
            filterComplex.push(`[${cropTag}]boxblur=${lumaR}:2:${chromaR}:2[${blurredTag}]`);
            filterComplex.push(`[${mainTag}][${blurredTag}]overlay=${bx}:${by}[${outTag}]`);
            currentVideoTag = outTag;
        });

        // Sponsor banner over the picture, under the subtitles and free text (they stay readable
        // on it), looping to the end. The input is a copy keyed once at its size here and with its
        // opacity (lib/sponsor-banner.js): the export only reads it and lays it over. In a joined
        // video each tab starts the loop where the tab before left it.
        if (brandBanner && typeof brandBanner.path === 'string' && fs.existsSync(brandBanner.path)) {
            try {
                const info = await probeMediaFile(brandBanner.path);
                const dims = info && info.dimensions;
                if (!dims) throw new Error('not a video the app can read');
                const g = sponsorBanner.bannerGeometry(brandBanner, dims.width, dims.height, canvasW, canvasH);
                const madeAt = Date.now();
                const copy = await sponsorBanner.prepareForRender({
                    ffmpeg: getFFmpegBinary(), dir: SPONSOR_BANNER_DIR, src: brandBanner.path,
                    w: g.w, h: g.h, key: brandBanner.key, alpha: g.alpha,
                });
                stopIfCancelled();
                const loopLen = Math.min(sponsorBanner.MAX_BANNER_SECONDS, info.duration || 0);
                const phase = loopLen > 0.1 ? (Math.max(0, +brandBanner.at || 0) % loopLen) : 0;
                const idx = nextInputIndex++;
                args.push('-stream_loop', '-1', ...(phase > 0.02 ? ['-ss', phase.toFixed(3)] : []), '-i', copy);
                // The picture in one graph (the sound still in its own): mirrored, colour-changed or
                // subtitle-blurred in a graph before the banner's, FFmpeg 8.1 stopped for ever near
                // the end, each graph waiting for the other.
                graphCuts.length = Math.min(graphCuts.length, 1);
                // shortest: the banner loops for ever, the picture decides where it ends.
                filterComplex.push(`[${currentVideoTag}][${idx}:v]overlay=x=${g.x}:y=${g.y}:shortest=1:format=auto[v_banner]`);
                currentVideoTag = 'v_banner';
                const k = sponsorBanner.cleanKey(brandBanner.key);
                console.log(`[Render] Sponsor banner: ${path.basename(brandBanner.path)} ${g.w}x${g.h} at ${g.x},${g.y}, ${Math.round(g.alpha * 100)}%${k.on ? `, #${k.color} removed` : ''}${phase > 0.02 ? `, from ${phase.toFixed(1)} s` : ''} (copy ready in ${((Date.now() - madeAt) / 1000).toFixed(1)} s)`);
            } catch (e) {
                if (e && e.cancelled) throw e;
                console.warn(`[Render] Sponsor banner left out: ${e.message}`);
                exportWarnings.push(`Exported without the sponsor banner "${path.basename(brandBanner.path)}": ${e.message}.`);
            }
        } else if (brandBanner) {
            exportWarnings.push(`Exported without the sponsor banner "${path.basename(String(brandBanner.path || ''))}": the video is not there any more.`);
        }

        // Subtitles burning or soft muxing
        let softSrtInputIndex = -1;
        const shouldBurnSubs = (burnSubtitles === true || burnSubtitles === 'true' || showSubtitles === true || showSubtitles === 'true') && burnSubtitles !== false && showSubtitles !== false;

        let validSrtPath = null;
        if (shouldBurnSubs) {
            const srtPath = path.join(tempDir, 'subtitles_burn.srt');
            let srtReady = false;

            if (typeof srtContent === 'string' && srtContent.trim().length > 0) {
                const cleanedSrt = sanitizeSrtContent(srtContent);
                if (cleanedSrt && cleanedSrt.trim().length > 0) {
                    fs.writeFileSync(srtPath, cleanedSrt, 'utf8');
                    srtReady = true;
                }
            }

            if (!srtReady && Array.isArray(subtitles) && subtitles.length > 0) {
                srtReady = createSrtFile(subtitles, srtPath);
            }

            if (srtReady && fs.existsSync(srtPath)) {
                try {
                    const stats = fs.statSync(srtPath);
                    if (stats.size > 0) {
                        validSrtPath = srtPath;
                    }
                } catch (e) {
                    validSrtPath = null;
                }
            }
        }

        if (validSrtPath) {
            const fontsDir = escapeFfmpegFilterPath(getFfmpegFontsDir(tempDir));

            if (hasSubtitlesFilter()) {
                // An ASS file in video pixels with the preview's line breaks (see
                // buildSubtitleAss). The values the editor sent win over the old option names.
                const assPath = path.join(tempDir, 'subtitles_burn.ass');
                const ass = buildSubtitleAss(parseSrtCues(fs.readFileSync(validSrtPath, 'utf8')), {
                    subtitleSize, subtitleFontSize, subtitleColor, subtitleFontColor, subtitleFont,
                    subtitleOutlineColor, subtitleOutlineWidth, subtitleShadowColor, subtitleShadowDepth,
                    subtitleMarginV, subtitleBold, subtitleItalic, subtitleUnderline, subtitlePreset,
                }, canvasW, canvasH);
                fs.writeFileSync(assPath, ass.content, 'utf8');
                console.log(`[Render] Subtitles: ${ass.style.events} events, font "${ass.style.fontName}" size ${ass.style.assFontSize}, MarginV ${ass.style.marginV}, on ${canvasW}x${canvasH}`);
                // The 'ass' filter, not 'subtitles': only 'ass' lets us ask libass for complex
                // (HarfBuzz) shaping. With the 'subtitles' filter's simple shaping Khmer comes
                // out broken — coeng subscripts drawn as separate marks, vowels in the wrong place.
                filterComplex.push(`[${currentVideoTag}]ass=filename='${escapeFfmpegFilterPath(assPath)}':fontsdir='${fontsDir}':shaping=complex[final_video]`);
            } else {
                filterComplex.push(`[${currentVideoTag}]null[final_video]`);
                softSrtInputIndex = nextInputIndex++;
                let softSrt = validSrtPath;
                if (brandClips.some((c) => c.slot !== 'after')) {
                    // The lines move with the video: after the clips before it and inside it.
                    softSrt = path.join(tempDir, 'subtitles_soft.srt');
                    const cues = parseSrtCues(fs.readFileSync(validSrtPath, 'utf8'));
                    fs.writeFileSync(softSrt, cues.map((c, k) => `${k + 1}\n${formatSrtTimestamp(exportTimeOf(c.start))} --> ${formatSrtTimestamp(exportTimeOf(c.end - 0.001))}\n${c.text}\n`).join('\n'), 'utf8');
                }
                args.push('-i', softSrt);
            }
        } else {
            filterComplex.push(`[${currentVideoTag}]null[final_video]`);
        }

        // Apply Free Text overlays (draggable persistent captions)
        let finalVideoTag = 'final_video';
        const validFreeTexts = (Array.isArray(freeTexts) ? freeTexts : []).filter(t => t && typeof t.text === 'string' && t.text.trim().length > 0);
        if (validFreeTexts.length > 0 && hasSubtitlesFilter()) {
            const assPath = buildFreeTextAssFile(validFreeTexts, canvasW, canvasH, videoDuration, tempDir);
            if (assPath) {
                const escapedAssPath = escapeFfmpegFilterPath(assPath);
                const ftFontsDir = escapeFfmpegFilterPath(getFfmpegFontsDir(tempDir));
                // Same complex shaping as the subtitles above, so Khmer free text renders correctly too.
                filterComplex.push(`[${finalVideoTag}]ass=filename='${escapedAssPath}':fontsdir='${ftFontsDir}':shaping=complex[final_video_ft]`);
                finalVideoTag = 'final_video_ft';
            }
        }

        // Logo over the dubbed video, in this same encode (so the Intro & Outro clips joined
        // below don't get it). A still image: overlay keeps its one frame up to the end.
        if (brandLogo && typeof brandLogo.path === 'string' && fs.existsSync(brandLogo.path)) {
            const g = logoGeometry(brandLogo, canvasW, canvasH);
            const idx = nextInputIndex++;
            args.push('-i', brandLogo.path);
            filterComplex.push(`[${idx}:v]scale=${g.w}:-2,format=rgba,colorchannelmixer=aa=${g.alpha}[logo_img]`);
            // In the video's own colour format. "auto" took the logo's (RGB): every 1080p frame was
            // turned into RGB and back for it, slower and a little less sharp everywhere (43 dB).
            filterComplex.push(`[${finalVideoTag}][logo_img]overlay=x=${g.x}:y=${g.y}:eof_action=repeat:format=yuv420[final_video_logo]`);
            finalVideoTag = 'final_video_logo';
            console.log(`[Render] Logo: ${path.basename(brandLogo.path)} ${brandLogo.corner || 'tr'}, ${g.w}px wide, ${Math.round(g.alpha * 100)}%`);
        } else if (brandLogo) {
            exportWarnings.push(`Exported without the logo "${path.basename(String(brandLogo.path || ''))}": the image is not there any more.`);
        }

        // Intro & Outro joined in: each clip fitted inside the export's frame (black bars when its
        // shape differs), at the export's frame rate, its sound at the same loudness as the dub
        // (or silence when it has none); the main part cut to its length here instead of by -t,
        // and cut again at each time a clip plays inside it. In this same encode, so the picture
        // settings match all through (Dub Whole Series copy-joins its tabs, which needs that).
        let finalAudioTag = 'clean_audio';
        let totalDuration = effectiveVideoDuration && effectiveVideoDuration > 0 ? effectiveVideoDuration : null;
        if (brandClips.length) {
            const mainInfo = await probeMediaFile(videoPath);
            const vs = mainInfo && mainInfo.videoStream;
            const rateNum = (r) => { const [n, d] = String(r).split('/').map(Number); return d ? n / d : n; };
            const rateOk = (r) => typeof r === 'string' && /^\d+(\/\d+)?$/.test(r) && rateNum(r) > 5 && rateNum(r) <= 121;
            const rate = exportFrameRate(vs) || (vs && rateOk(vs.avg_frame_rate) ? vs.avg_frame_rate : vs && rateOk(vs.r_frame_rate) ? vs.r_frame_rate : '30');
            // Unknown length (no -t either way before): the main part's last piece is not cut.
            const mainLen = totalDuration;
            const inserts = brandClips.filter((c) => c.slot === 'at').sort((x, y) => x.at - y.at);
            // Where the video is cut: each insert's time (two at one time play one after the other).
            const cuts = [...new Set(inserts.map((c) => +c.at.toFixed(3)).filter((t) => t > 0.05))];
            const pieces = [0, ...cuts].map((from, k) => ({ from, to: k < cuts.length ? cuts[k] : mainLen }));
            const ts = (t) => t.toFixed(3);
            const trimArgs = (pc) => [pc.from > 0 ? `start=${ts(pc.from)}` : '', pc.to ? `end=${ts(pc.to)}` : ''].filter(Boolean).join(':');
            if (pieces.length === 1) {
                const cut = (f) => (mainLen ? `${f}=duration=${mainLen.toFixed(3)},` : '');
                filterComplex.push(`[${finalVideoTag}]${cut('trim')}setpts=PTS-STARTPTS[main_seg_v0]`);
                filterComplex.push(`[clean_audio]${cut('atrim')}asetpts=PTS-STARTPTS[main_seg_a0]`);
            } else {
                filterComplex.push(`[${finalVideoTag}]split=${pieces.length}${pieces.map((_, k) => `[main_src_v${k}]`).join('')}`);
                filterComplex.push(`[clean_audio]asplit=${pieces.length}${pieces.map((_, k) => `[main_src_a${k}]`).join('')}`);
                pieces.forEach((pc, k) => {
                    filterComplex.push(`[main_src_v${k}]trim=${trimArgs(pc)},setpts=PTS-STARTPTS[main_seg_v${k}]`);
                    filterComplex.push(`[main_src_a${k}]atrim=${trimArgs(pc)},asetpts=PTS-STARTPTS[main_seg_a${k}]`);
                });
            }
            // Each use of a clip is an input of its own: a clip played twice is read twice, never
            // held in memory between its two places.
            let segN = 0;
            const seg = (clip) => {
                const idx = nextInputIndex++;
                args.push('-i', clip.path);
                const d = clip.duration.toFixed(3);
                const v = `brand_seg_v${segN}`, a = `brand_seg_a${segN}`;
                segN++;
                filterComplex.push(`[${idx}:v]scale=${canvasW}:${canvasH}:force_original_aspect_ratio=decrease,pad=${canvasW}:${canvasH}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=${rate},format=yuv420p,trim=duration=${d},setpts=PTS-STARTPTS[${v}]`);
                filterComplex.push(clip.hasAudio
                    ? `[${idx}:a]${loudnessFilter}aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,apad,atrim=duration=${d},asetpts=PTS-STARTPTS[${a}]`
                    : `anullsrc=r=44100:cl=stereo,atrim=duration=${d},aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[${a}]`);
                return `[${v}][${a}]`;
            };
            const order = [];
            brandClips.filter((c) => c.slot === 'before').forEach((c) => order.push(seg(c)));
            pieces.forEach((pc, k) => {
                if (k > 0) inserts.filter((c) => +c.at.toFixed(3) === pc.from).forEach((c) => order.push(seg(c)));
                else inserts.filter((c) => !(+c.at.toFixed(3) > 0.05)).forEach((c) => order.push(seg(c))); // at 0:00: before the video
                order.push(`[main_seg_v${k}][main_seg_a${k}]`);
            });
            brandClips.filter((c) => c.slot === 'after').forEach((c) => order.push(seg(c)));
            filterComplex.push(`${order.join('')}concat=n=${order.length}:v=1:a=1[branded_v][branded_a]`);
            finalVideoTag = 'branded_v';
            finalAudioTag = 'branded_a';
            totalDuration = mainLen ? mainLen + brandClips.reduce((s, c) => s + c.duration, 0) : null;
            console.log(`[Render] Intro & Outro: ${brandClips.map((c) => `${c.slot === 'at' ? `at ${fmtClipTime(c.at)}` : c.slot} ${path.basename(c.path)} (${c.duration.toFixed(1)} s)`).join(', ')} at ${canvasW}x${canvasH}, ${rate} fps`);
        }

        // The cover as the first frames, over the intro when there is one: what the video opens on.
        if (coverFrame && typeof coverFrame.path === 'string' && fs.existsSync(coverFrame.path)) {
            const idx = nextInputIndex++;
            args.push('-i', coverFrame.path);
            filterComplex.push(...coverFrameFilters(idx, finalVideoTag, 'final_video_cover', canvasW, canvasH));
            finalVideoTag = 'final_video_cover';
            console.log(`[Render] Cover as the first ${COVER_FRAMES} frames at ${canvasW}x${canvasH}`);
        } else if (coverFrame) {
            exportWarnings.push('Exported without the cover as its first frame: the cover picture is not there any more.');
        }
        const progressDuration = totalDuration || videoDuration;

        // With clips joined in, one graph as before: its concat takes the picture and the sound in turn.
        await addFilterGraphs(args, filterComplex, options._oneGraph || brandClips.length ? [] : graphCuts, tempDir);
        args.push('-map', `[${finalVideoTag}]`);
        args.push('-map', `[${finalAudioTag}]`);
        if (softSrtInputIndex >= 0) {
            args.push('-map', `${softSrtInputIndex}:s?`);
            args.push('-c:s', 'mov_text');
        }

        // Hardware-Accelerated Video Encoder Configuration
        const sourceInfo = await probeMediaFile(videoPath);
        const chosenEncoder = await applyEncoderSettings(args, encoder, canvasW, canvasH, sourceInfo);
        const forcedRate = exportFrameRate(sourceInfo && sourceInfo.videoStream);
        if (forcedRate) {
            console.log(`[Render] Source says ${sourceInfo.videoStream.r_frame_rate} fps but its frames come at ${sourceInfo.videoStream.avg_frame_rate}: exporting at ${forcedRate}`);
            args.push('-r', forcedRate);
        }

        args.push('-c:a', 'aac');
        args.push('-b:a', '192k');
        args.push('-ar', '44100');
        args.push('-ac', '2');
        args.push('-channel_layout', 'stereo');
        args.push('-pix_fmt', 'yuv420p');
        if (totalDuration) {
            args.push('-t', totalDuration.toFixed(3));
        }
        // Index at the front: Telegram and Facebook start playing before the whole file is in.
        if (/\.(mp4|m4v|mov)$/i.test(outputPath)) args.push('-movflags', '+faststart');
        args.push(outputPath);

        console.log(`[Render] Spawning FFmpeg to render (${chosenEncoder}${hwDecode ? `, ${hwDecoderLabel} decoding` : ''}): ${outputPath}`);
        stopIfCancelled();
        const ffmpeg = spawn(getFFmpegBinary(), args, { windowsHide: true });
        job.proc = ffmpeg;
        if (searchBusy) setRenderPriority(ffmpeg, true);
        const renderStartedAt = Date.now();

        function cleanupTempDir() {
            try {
                if (tempDir && fs.existsSync(tempDir)) {
                    fs.rmSync(tempDir, { recursive: true, force: true });
                }
            } catch (e) { }
        }

        let fullStderr = '';
        ffmpeg.stderr.on('data', (data) => {
            const text = data.toString();
            fullStderr += text;
            const timeMatch = text.match(/time=(\d{2}):(\d{2}):(\d{2}\.\d{2})/);
            if (timeMatch) {
                const currentSec = parseFloat(timeMatch[1]) * 3600 + parseFloat(timeMatch[2]) * 60 + parseFloat(timeMatch[3]);
                const progressPct = Math.min(99, Math.max(1, Math.round((currentSec / progressDuration) * 100)));
                const elapsedSec = (Date.now() - renderStartTime) / 1000;
                const speed = currentSec / (elapsedSec || 0.001);
                const etaSec = Math.max(0, Math.round((progressDuration - currentSec) / (speed || 1)));
                const etaStr = etaSec < 60 ? `${etaSec}s` : `${Math.floor(etaSec / 60)}m ${etaSec % 60}s`;

                job.progress = progressPct;
                job.eta = etaStr;
                if (onProgress) onProgress(progressPct, etaStr);
            }
        });

        ffmpeg.on('close', (code) => {
            job.proc = null;
            cleanupTempDir();
            if (code === 0 && fs.existsSync(outputPath)) {
                const now = Date.now();
                console.log(`[Render] Finished ${path.basename(outputPath)}: video + mix ${((now - renderStartedAt) / 1000).toFixed(1)} s, whole export ${((now - stemStartedAt) / 1000).toFixed(1)} s`);
                job.status = 'done';
                job.progress = 100;
                job.eta = '0s';
                if (onComplete) onComplete(outputPath, { warnings: exportWarnings });
            } else {
                // Failed with NVIDIA decoding the video: once more with the CPU decoding it (and the
                // same encoder - the decoder may be what broke).
                if (hwDecode && job.status !== 'cancelled') {
                    console.warn(`[Render Auto-Fallback] FFmpeg failed (exit code ${code}) with ${hwDecoderLabel} decoding the video. Retrying with the CPU decoding it...`);
                    try { if (!outputPreexisted && fs.existsSync(outputPath)) fs.unlinkSync(outputPath); } catch (e) { }
                    return renderVideo({
                        ...options,
                        _job: job,
                        _noHwDecode: true,
                        _oneGraph: true,
                        _outputPreexisted: outputPreexisted
                    }, onProgress, (out, info) => {
                        _hwDecodeBroken = true;
                        if (onComplete) onComplete(out, info);
                    }, onError);
                }
                // If a hardware encoder failed and this wasn't already a retry, and render was not cancelled,
                // seamlessly fall back to the ultra-reliable CPU encoder (libx264)
                if (chosenEncoder !== 'libx264' && !options._isRetry && job.status !== 'cancelled') {
                    console.warn(`[Render Auto-Fallback] Hardware encoder "${chosenEncoder}" failed (exit code ${code}). Automatically retrying with CPU encoder (libx264)...`);
                    if (_detectedEncoders) {
                        for (const [k, c] of Object.entries(codecByKey)) {
                            if (c === chosenEncoder) _detectedEncoders[k] = false;
                        }
                    }
                    try { if (!outputPreexisted && fs.existsSync(outputPath)) fs.unlinkSync(outputPath); } catch (e) { }
                    return renderVideo({
                        ...options,
                        _job: job,
                        encoder: 'libx264',
                        _isRetry: true,
                        _oneGraph: true,
                        _outputPreexisted: outputPreexisted
                    }, onProgress, onComplete, onError);
                }
                // Still failing with an intro/outro joined in: the dub matters more than the clip -
                // export it once more without them, and say so.
                if (brandClips.length && job.status !== 'cancelled') {
                    console.warn(`[Render Auto-Fallback] FFmpeg failed (exit code ${code}) with the Intro & Outro clips joined in. Exporting without them...`);
                    try { if (!outputPreexisted && fs.existsSync(outputPath)) fs.unlinkSync(outputPath); } catch (e) { }
                    return renderVideo({
                        ...options,
                        _job: job,
                        introPath: null,
                        outroPath: null,
                        brandLineup: null,
                        _warnings: [...exportWarnings, `Exported without the Intro & Outro clips: joining ${[...new Set(brandClips.map((c) => `"${path.basename(c.path)}"`))].join(' and ')} failed. Try another copy of the clip (an MP4 works best).`],
                        _outputPreexisted: outputPreexisted
                    }, onProgress, onComplete, onError);
                }

                // A stopped or failed render leaves a half-written, unplayable file behind.
                try { if (!outputPreexisted && fs.existsSync(outputPath)) fs.unlinkSync(outputPath); } catch (e) { }
                if (job.status === 'cancelled') {
                    job.error = 'Render cancelled';
                    if (onError) onError(new Error(job.error));
                    return;
                }
                console.error(`[Render FFmpeg Error Code ${code}] Full stderr:\n`, fullStderr);
                job.status = 'error';
                const errLines = fullStderr
                    .split('\n')
                    .map(l => l.trim())
                    .filter(l => l.includes('Error') || l.includes('Invalid') || l.includes('Failed') || l.includes('Unable') || l.includes('could not') || l.includes('Cannot'))
                    .filter(l => !l.includes('Task finished with error code') && !l.includes('Terminating thread with return code'));
                const errDetail = errLines.length > 0 ? errLines.slice(-3).join(' | ') : fullStderr.slice(-1500);
                job.error = `FFmpeg exited with code ${code}: ${errDetail}`;
                if (onError) onError(new Error(job.error));
            }
        });

        ffmpeg.on('error', (err) => {
            job.proc = null;
            cleanupTempDir();
            if (chosenEncoder !== 'libx264' && !options._isRetry && job.status !== 'cancelled') {
                console.warn(`[Render Auto-Fallback] Hardware encoder "${chosenEncoder}" process error: ${err.message}. Retrying with libx264...`);
                try { if (!outputPreexisted && fs.existsSync(outputPath)) fs.unlinkSync(outputPath); } catch (e) { }
                return renderVideo({
                    ...options,
                    _job: job,
                    encoder: 'libx264',
                    _isRetry: true,
                    _oneGraph: true,
                    _outputPreexisted: outputPreexisted
                }, onProgress, onComplete, onError);
            }
            job.status = 'error';
            job.error = err.message;
            if (onError) onError(err);
        });

    } catch (err) {
        job.status = err.cancelled ? 'cancelled' : 'error';
        job.error = err.message;
        if (onError) onError(err);
    }
}

// token: that export; none: the export started last that is still running (older callers).
function cancelRender(token) {
    const job = token ? renderJobs.get(String(token).slice(0, 64)) : runningRenderJobs().pop();
    if (!job || job.status !== 'rendering') return false;
    // Still preparing (voice track, probes): FFmpeg hasn't started, so mark the job - it stops
    // at its next check (renderVideo's stopIfCancelled).
    if (!job.proc) {
        job.cancelRequested = true;
        return true;
    }
    try {
        if (process.platform === 'win32') {
            const { exec } = require('child_process');
            exec(`taskkill /pid ${job.proc.pid} /T /F`, () => { });
        } else {
            job.proc.kill('SIGKILL');
        }
    } catch (e) { }
    job.proc = null;
    job.status = 'cancelled';
    return true;
}

// token: that export (status 'idle' when the server has none by that token); none: the export
// started last that is still running, else the one started last.
function getRenderProgress(token) {
    if (token) return renderJobs.get(String(token).slice(0, 64)) || { status: 'idle', progress: 0, eta: '0s', outputFile: null, error: null, token: String(token).slice(0, 64) };
    return runningRenderJobs().pop() || currentRenderJob;
}

// Exports running now (the route lets two run at once).
function renderingCount() {
    return runningRenderJobs().length;
}

// The output files being written now (two exports of one file would collide).
function renderingOutputs() {
    return runningRenderJobs().map(j => j.outputFile).filter(Boolean);
}

// How much the picture is enlarged (x, y), as the editor shows it: by videoScaleX/Y, which the
// zoom slider and the stretch handles set. The editor's videoZoom is only a copy of the slider,
// so it counts only when no scale is sent. Multiplying the two exported a 120% zoom at 144%
// (2026-12-09).
function pictureScale({ videoZoom, videoScaleX, videoScaleY } = {}) {
    const num = (v) => {
        const n = parseFloat(v);
        return Number.isFinite(n) && n > 0 ? n : null;
    };
    const sx = num(videoScaleX), sy = num(videoScaleY);
    const zoom = num(videoZoom) || 1;
    const x = sx ?? sy ?? zoom, y = sy ?? sx ?? zoom;
    return { x: Math.max(0.05, x), y: Math.max(0.05, y) };
}

module.exports = {
    renderVideo,
    cancelRender,
    getRenderProgress,
    renderingCount,
    renderingOutputs,
    setSearchBusy,
    isSearchBusy,
    detectAvailableEncoders,
    probeMediaFile, // lib/branding.js checks an intro/outro clip with it
    // Exposed for tests (tests/subtitle-layout.test.js).
    _buildSubtitleAss: buildSubtitleAss,
    _resolveSubtitleFace: resolveSubtitleFace,
    _textMotionSegments: textMotionSegments,
    _buildFreeTextAssFile: buildFreeTextAssFile,
    _logoGeometry: logoGeometry,
    _coverFrameFilters: coverFrameFilters, // tests/cover-first-frame.test.js
    _pictureScale: pictureScale, // tests/zoom-export.test.js
    _richTextToAss: richTextToAss
};
