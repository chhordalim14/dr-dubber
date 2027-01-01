// The cover (a 9:16 JPEG, js/cover-maker.js) as a video's first frames: Telegram, phones and
// Reels take the first frame as the video's picture, which the cover put inside the MP4 as an
// attached picture (lib/embed-cover.js) does not change.
//
// coverFrameFilters: the filters for an export (render_service.js), drawn in its own encode.
//
// coverHead: the same on a video that is already made - a piece of the logo-only full video split
// under 4 GB (video_splitter.js), which starts at an episode with no cover. Only the start is
// encoded again, up to the next keyframe (0.4 s with VideoToolbox, ~8 s with libx264), with the
// encoder that made the video (its "encoder" tag); the rest is copied as it is. That join is only
// sound when the new start's picture settings (SPS/PPS) are the same bytes as the video's, which
// they are for the same encoder at the same size (checked 2026-12-11: two tabs from different
// sources and bitrates, VideoToolbox and libx264 both) - and, on Quick Sync, at the same bitrate
// setting, which it writes there (headBitrates). They are compared, and so are the frame
// and sound counts and the length: anything different leaves the video untouched.
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { EXPORT_BITRATES_K, hwEncoderFromTag, hwEncoderArgs } = require('../export_video_settings');

// 3 frames: 0.1 s at 30 fps; one frame alone can be lost to a platform's re-encode.
const COVER_FRAMES = 3;
const HEAD_EXTS = new Set(['.mp4', '.m4v', '.mov']);
// The keyframe that ends the new start is looked for this far in (an x264 GOP is ~8-10 s).
const KEYFRAME_SEARCH_SEC = 60;
// The libx264 settings of an export (render_service.js applyEncoderSettings).
const X264_ARGS = ['-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'fastdecode', '-crf', '20'];

// The joiner's own conversion on a PC with no hardware encoder (episode_joiner.js videoEncoderArgs).
const X264_JOIN_ARGS = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20'];

// The cover fitted inside the frame on a blurred copy of itself (a 16:9 video gets the 9:16 cover
// in the middle), over the first `frames` frames of [inTag] only: the sound and the subtitles
// keep their time, and the viewer sees it for a blink.
function coverFrameFilters(idx, inTag, outTag, canvasW, canvasH, frames = COVER_FRAMES) {
    const W = canvasW, H = canvasH;
    return [
        `[${idx}:v]split=2[cover_fg0][cover_bg0]`,
        `[cover_bg0]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},boxblur=20:2,setsar=1[cover_bg]`,
        `[cover_fg0]scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1[cover_fg]`,
        `[cover_bg][cover_fg]overlay=(W-w)/2:(H-h)/2,format=yuv420p[cover_still]`,
        `[${inTag}][cover_still]overlay=0:0:eof_action=repeat:enable='lt(n,${frames})'[${outTag}]`,
    ];
}

// The bitrates to try for a new start, likeliest first. Quick Sync writes the bitrate it was asked
// for into the SPS (its HRD), and a video's measured one is never quite that: until 2026-12-29 the
// new start was made at the measured one (4290k for a 4500k export), its settings never matched,
// and no piece split on an Intel PC opened on the cover. An export uses one of a few fixed steps
// (EXPORT_BITRATES_K); the measured one is last, for a video made at another.
function headBitrates(kbps) {
    const measured = Math.max(300, Math.round(kbps) || 4000);
    const steps = [...EXPORT_BITRATES_K].sort((a, b) => Math.abs(a - measured) - Math.abs(b - measured));
    return [...new Set([...steps, measured])];
}

// The encoder arguments for a video's new start: the encoder its tag names, at a bitrate.
function headEncoderArgs(encoderTag, kbps) {
    const hw = hwEncoderFromTag(encoderTag);
    if (hw) return hwEncoderArgs(hw, Math.max(300, Math.round(kbps) || 4000));
    if (/\blibx264\b/.test(String(encoderTag || ''))) return X264_ARGS;
    return null; // made by something else: its settings cannot be matched
}

// The new start ends at the first keyframe after the cover's frames. packets: [{ t, key }] of
// the video's first seconds (decode order). Returns { at, frames } or null.
function headEnd(packets, minAt = 0.15) {
    const keys = packets.filter((p) => p.key && p.t > minAt).map((p) => p.t);
    if (!keys.length) return null;
    const at = Math.min(...keys);
    return { at, frames: packets.filter((p) => p.t < at - 1e-6).length };
}

// A line for the concat demuxer: a path in single quotes (a ' inside written as '\'').
const concatPath = (p) => `'${String(p).replace(/'/g, "'\\''")}'`;

// The SPS and PPS of a video's first frame (Annex B bytes, hex), to compare two encodes.
function parameterSets(ffmpeg, file) {
    return new Promise((resolve, reject) => {
        execFile(ffmpeg, ['-v', 'error', '-i', file, '-map', '0:v:0', '-c', 'copy', '-bsf:v', 'h264_mp4toannexb', '-frames:v', '1', '-f', 'h264', '-'],
            { encoding: 'buffer', maxBuffer: 64 << 20, windowsHide: true }, (err, out) => {
                if (err) return reject(new Error(`could not read the picture settings: ${err.message.split('\n')[0]}`));
                const starts = [];
                for (let k = 0; k + 3 < out.length; k++) if (out[k] === 0 && out[k + 1] === 0 && out[k + 2] === 1) starts.push(k + 3);
                const sets = starts.map((s, j) => out.subarray(s, j + 1 < starts.length ? starts[j + 1] - 3 : out.length))
                    .filter((n) => n.length && [7, 8].includes(n[0] & 0x1f))
                    .map((n) => n.toString('hex').replace(/(00)+$/, ''));
                resolve(sets.join('|'));
            });
    });
}

function probeJson(ffprobe, args) {
    return new Promise((resolve, reject) => {
        execFile(ffprobe, ['-v', 'error', ...args, '-of', 'json'], { maxBuffer: 64 << 20, windowsHide: true }, (err, out) => {
            if (err) return reject(new Error(`ffprobe: ${err.message.split('\n')[0]}`));
            try { resolve(JSON.parse(out)); } catch (e) { reject(new Error('ffprobe gave no answer')); }
        });
    });
}

// What is checked before and after: the streams' frame counts (from the file's index: instant).
async function streamFacts(ffprobe, file) {
    const j = await probeJson(ffprobe, ['-show_entries', 'stream=index,codec_type,codec_name,width,height,time_base,start_time,bit_rate,nb_frames:stream_disposition=attached_pic:stream_tags=encoder:format=duration', file]);
    const streams = (j.streams || []).filter((s) => !(s.disposition && s.disposition.attached_pic));
    const v = streams.find((s) => s.codec_type === 'video');
    const a = streams.find((s) => s.codec_type === 'audio');
    return { v, a, duration: +((j.format || {}).duration) || 0 };
}

function runFfmpeg(ffmpeg, args, trackProcess) {
    return new Promise((resolve, reject) => {
        const proc = spawn(ffmpeg, ['-hide_banner', '-nostdin', '-y', ...args], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
        if (trackProcess) trackProcess(proc);
        let tail = '';
        proc.stderr.on('data', (d) => { tail = (tail + d.toString('utf8')).slice(-2000); });
        proc.on('error', (e) => reject(new Error(`ffmpeg did not start: ${e.message}`)));
        proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(tail.trim().split('\n').pop() || `ffmpeg stopped (code ${code})`))));
    });
}

// Puts cover (a JPEG file) on the first frames of video, in place. attach: the cover also inside
// the file as its thumbnail (lib/embed-cover.js), in the same copy. Resolves { ms, headSec };
// rejects with a message for the user, and the video is then as it was.
async function coverHead({ ffmpeg, ffprobe, video, cover, attach = false, trackProcess = null }) {
    if (!HEAD_EXTS.has(path.extname(video).toLowerCase())) throw new Error('Only an MP4 or MOV video can have the cover put on its first frame.');
    const t0 = Date.now();
    const before = await streamFacts(ffprobe, video);
    const v = before.v;
    if (!v || v.codec_name !== 'h264') throw new Error('only an H.264 video made by this app can have its first frame changed without encoding it again');
    const encoder = v.tags && v.tags.encoder;
    if (!headEncoderArgs(encoder, 0)) throw new Error('the video was not made by this app, so its first frame cannot be changed without encoding it all again');
    const pk = await probeJson(ffprobe, ['-select_streams', 'v:0', '-show_entries', 'packet=pts_time,flags', '-read_intervals', `%+${KEYFRAME_SEARCH_SEC}`, video]);
    const end = headEnd((pk.packets || []).filter((p) => p.pts_time !== undefined).map((p) => ({ t: +p.pts_time, key: String(p.flags || '').startsWith('K') })));
    if (!end || end.frames < 1) throw new Error(`no keyframe in its first ${KEYFRAME_SEARCH_SEC} s`);

    let free = null;
    try { const st = fs.statfsSync(path.dirname(video)); free = st.bavail * st.bsize; } catch (e) { }
    const size = fs.statSync(video).size;
    if (free !== null && free < size * 1.05 + 50e6) throw new Error(`not enough free disk space - it needs about ${(size * 1.05 / 1024 ** 3).toFixed(1)} GB free`);

    const stem = path.join(path.dirname(video), `.${path.basename(video)}.cover-${process.pid}-${Date.now()}`);
    const head = `${stem}.head.mp4`, list = `${stem}.txt`, out = `${stem}.part`;
    const drop = () => [head, list, out].forEach((f) => { try { fs.unlinkSync(f); } catch (_) { } });
    try {
        // 1. The new start: the video's first frames with the cover over the first 3, same encoder,
        // same frame times (the same time scale, every frame's time kept).
        const graph = ['[0:v]null[head_in]', ...coverFrameFilters(1, 'head_in', 'head_out', v.width, v.height)].join(';');
        // -copyts + passthrough: each frame at its own time, none added (a picture that starts after
        // 0 would otherwise get its first frame doubled to fill the gap, and the cover one late).
        const makeHead = (encArgs, frames) => runFfmpeg(ffmpeg, ['-copyts', '-i', video, '-i', cover, '-filter_complex', graph, '-map', '[head_out]', '-frames:v', String(frames), '-fps_mode', 'passthrough',
            ...encArgs, '-pix_fmt', 'yuv420p', '-video_track_timescale', String(v.time_base).split('/')[1] || '15360', '-an', '-sn', '-dn', head], trackProcess);
        const want = await parameterSets(ffmpeg, video);
        // The bitrate whose settings are the video's is found on a few frames, then the start is
        // made with it. libx264 has no bitrate (CRF): an export's settings, then the joiner's.
        const tries = hwEncoderFromTag(encoder) ? headBitrates((+v.bit_rate || 0) / 1000).map((kbps) => headEncoderArgs(encoder, kbps)) : [X264_ARGS, X264_JOIN_ARGS];
        let encArgs = null;
        for (const args of tries) {
            await makeHead(args, Math.min(end.frames, COVER_FRAMES));
            if (want && await parameterSets(ffmpeg, head) === want) { encArgs = args; break; }
        }
        if (encArgs) await makeHead(encArgs, end.frames);
        if (!encArgs || await parameterSets(ffmpeg, head) !== want) throw new Error('the new first frames came out with other picture settings than the video (made on another computer or encoder?)');

        const vStart = Math.max(0, +v.start_time || 0);
        // 2. The new start, then the video from that keyframe on, copied; the sound copied whole.
        // The concat demuxer starts the joined picture at 0: it is moved to where the video's own
        // picture started (a piece cut by the splitter can start its picture 20-80 ms after 0),
        // and -copyts keeps every other time as it is (the sound's too), so the picture and the
        // sound stay together to the frame.
        // The new start lasts until that keyframe's own time: its last frame can show a little longer
        // than the others (a tab's end in a joined series), and by the start's own length everything
        // after it came that much early (16 ms on a series of 2026-12-29).
        fs.writeFileSync(list, `ffconcat version 1.0\nfile ${concatPath(head)}\nduration ${(end.at - vStart).toFixed(6)}\nfile ${concatPath(video)}\ninpoint ${end.at.toFixed(6)}\n`);
        const isMov = path.extname(video).toLowerCase() === '.mov';
        await runFfmpeg(ffmpeg, ['-copyts', ...(vStart > 0 ? ['-itsoffset', vStart.toFixed(6)] : []), '-f', 'concat', '-safe', '0', '-i', list, '-i', video, ...(attach ? ['-i', cover] : []),
            '-map', '0:v:0', '-map', '1:a?', ...(attach ? ['-map', '2:v:0'] : []), '-c', 'copy', '-map_metadata', '1',
            '-disposition:v:0', 'default', ...(attach ? ['-disposition:v:1', 'attached_pic'] : []),
            '-movflags', '+faststart', '-f', isMov ? 'mov' : 'mp4', out], trackProcess);

        // 3. The same frames, the same sound, the same length, about the same size.
        const after = await streamFacts(ffprobe, out);
        const n = (s) => (s ? +s.nb_frames || 0 : 0);
        if (n(after.v) !== n(v)) throw new Error(`the copy has ${n(after.v)} frames, the video ${n(v)}`);
        if (n(after.a) !== n(before.a)) throw new Error(`the copy has ${n(after.a)} sound frames, the video ${n(before.a)}`);
        const at = (s) => +((s && s.start_time) || 0);
        if (Math.abs(at(after.v) - at(v)) > 0.002 || Math.abs(at(after.a) - at(before.a)) > 0.002) {
            throw new Error(`the picture and the sound would not start together as before (${at(after.v).toFixed(3)}/${at(after.a).toFixed(3)} s, was ${at(v).toFixed(3)}/${at(before.a).toFixed(3)} s)`);
        }
        if (Math.abs(after.duration - before.duration) > 0.1) throw new Error(`the copy is ${after.duration.toFixed(2)} s long, the video ${before.duration.toFixed(2)} s`);
        if (fs.statSync(out).size < size * 0.95) throw new Error('the copy came out too small');
        fs.renameSync(out, video);
        return { ms: Date.now() - t0, headSec: end.at };
    } finally {
        drop();
    }
}

module.exports = { COVER_FRAMES, coverFrameFilters, coverHead, headEnd, headBitrates, headEncoderArgs, concatPath, parameterSets };
