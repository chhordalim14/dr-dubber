// The series cover on the first frames of each piece of the logo-only full video split under
// 4 GB (backend/lib/cover-frame.js coverHead): only the piece's start is encoded again, with the
// encoder that made it, and the rest is copied. Real FFmpeg: episodes encoded as the app's exports
// are, joined, split by the app's splitter, then every piece checked frame by frame.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { coverHead, headEnd, headBitrates, headEncoderArgs, concatPath, parameterSets } = require('../backend/lib/cover-frame');
const { createVideoSplitter } = require('../backend/video_splitter');

let FF = null, FP = null;
try {
    FF = require('../backend/ffmpeg_env').getFFmpegBinary();
    FP = require('../backend/ffmpeg_env').getFFprobeBinary();
    if (spawnSync(FF, ['-version']).status !== 0) FF = null;
} catch (e) { FF = null; }
const skip = !FF && 'FFmpeg not found';
// Quick Sync is listed by FFmpeg on every Windows PC: only an encode tells if this one has it.
const hasQSV = !!FF && process.platform === 'win32' && spawnSync(FF, ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=320x568:r=25', '-frames:v', '5', '-pix_fmt', 'yuv420p', '-c:v', 'h264_qsv', '-f', 'null', '-']).status === 0;
const hasVT = !!FF && process.platform === 'darwin' && /h264_videotoolbox/.test(spawnSync(FF, ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout);

const ff = (args) => { const r = spawnSync(FF, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
// -fps_mode passthrough: the frames as they are (a picture that starts after 0 would otherwise
// get its first frame doubled by FFmpeg while reading).
const frameMd5s = (f) => execFileSync(FF, ['-v', 'error', '-i', f, '-map', '0:v:0', '-fps_mode', 'passthrough', '-f', 'framemd5', '-'], { maxBuffer: 1 << 28 }).toString()
    .split('\n').filter((l) => l && l[0] !== '#').map((l) => l.split(',').pop().trim());
const firstColours = (f, n) => {
    const raw = execFileSync(FF, ['-v', 'error', '-i', f, '-map', '0:v:0', '-fps_mode', 'passthrough', '-frames:v', String(n), '-vf', 'scale=1:1:flags=area', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
    const out = [];
    for (let i = 0; i + 2 < raw.length; i += 3) out.push([raw[i], raw[i + 1], raw[i + 2]]);
    return out;
};
const isBlue = ([r, g, b]) => b > 150 && r < 80 && g < 80;
const facts = (f) => JSON.parse(execFileSync(FP, ['-v', 'error', '-show_entries', 'stream=codec_type,nb_frames:stream_disposition=attached_pic:format=duration', '-of', 'json', f]).toString());
const packetTimes = (f, sel) => execFileSync(FP, ['-v', 'error', '-select_streams', sel, '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', f], { maxBuffer: 1 << 26 }).toString();

test('the new start ends at the first keyframe after the cover; the encoder from the tag', () => {
    const p = [{ t: 0, key: true }, { t: 0.08, key: false }, { t: 0.04, key: false }, { t: 0.4, key: true }, { t: 0.44, key: false }, { t: 0.8, key: true }];
    assert.deepEqual(headEnd(p), { at: 0.4, frames: 3 });
    assert.equal(headEnd([{ t: 0, key: true }, { t: 0.04, key: false }]), null, 'no second keyframe');
    assert.deepEqual(headEncoderArgs('Lavc62.28.102 libx264', 0).slice(0, 4), ['-c:v', 'libx264', '-preset', 'veryfast']);
    assert.deepEqual(headEncoderArgs('Lavc61.19.101 h264_nvenc', 5000), ['-c:v', 'h264_nvenc', '-preset', 'p4', '-tune', 'hq', '-b:v', '5000k']);
    assert.equal(headEncoderArgs('Lavc libx265', 0), null);
    assert.equal(headEncoderArgs(undefined, 0), null);
    assert.equal(concatPath("C:\\Movies\\Tom's Show_logo_part02.mp4"), "'C:\\Movies\\Tom'\\''s Show_logo_part02.mp4'");
});

test('the bitrates tried for a new start: the export steps nearest the measured one first, itself last', () => {
    assert.deepEqual(headBitrates(4290), [4500, 3500, 3000, 6500, 2000, 1500, 1000, 4290]);
    assert.equal(headBitrates(2110)[0], 2000);
    assert.equal(headBitrates(4500).length, 7, 'a step is tried once');
    assert.equal(headBitrates(0)[0], 3500, 'unknown: near 4000');
});

// The app's export settings for each encoder (render_service.js applyEncoderSettings).
const ENCODERS = [
    { name: 'libx264', args: ['-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'fastdecode', '-crf', '20'], size: '160x284', run: true },
    // An export step: Quick Sync writes it in the SPS, and the measured bitrate is another number.
    { name: 'h264_qsv', args: ['-c:v', 'h264_qsv', '-preset', 'medium', '-b:v', '1000k'], size: '320x568', run: hasQSV },
    { name: 'h264_videotoolbox', args: ['-c:v', 'h264_videotoolbox', '-b:v', '800k'], size: '320x568', run: hasVT },
];

for (const enc of ENCODERS) {
    describe(`pieces of a split ${enc.name} video`, { skip: skip || (!enc.run && 'not on this computer') }, () => {
        let dir, cover, pieces, originals;
        before(async () => {
            dir = fs.mkdtempSync(path.join(os.tmpdir(), `cover-head-${enc.name}-`));
            cover = path.join(dir, 'series cover.jpg');
            ff(['-f', 'lavfi', '-i', 'color=blue:size=1080x1920', '-frames:v', '1', cover]);
            // Four 2:30 episodes, each its own encode (as each tab is), each its own colours.
            const eps = [0, 1, 2, 3].map((k) => {
                const f = path.join(dir, `ep${k + 1}.mp4`);
                ff(['-f', 'lavfi', '-i', `testsrc2=s=${enc.size}:r=25,hue=h=${k * 90}`, '-f', 'lavfi', '-i', `sine=f=${300 + k * 100}`, '-t', '150',
                    ...enc.args, '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '64k', '-ar', '44100', '-ac', '2', f]);
                return f;
            });
            fs.writeFileSync(path.join(dir, 'list.txt'), eps.map((f) => `file ${concatPath(f)}`).join('\n'));
            const full = path.join(dir, "Tom's Show_logo.mp4");
            ff(['-f', 'concat', '-safe', '0', '-i', path.join(dir, 'list.txt'), '-c', 'copy', '-movflags', '+faststart', full]);
            fs.writeFileSync(path.join(dir, "Tom's Show_logo_episodes.txt"), '00:00:00 EP1\n00:02:30 EP2\n00:05:00 EP3\n00:07:30 EP4\n');
            const s = createVideoSplitter({ getFFmpegBinary: () => FF, getFFprobeBinary: () => FP, trackProcess: null });
            const id = await s.startUnderSize({ file: full, maxBytes: Math.round(fs.statSync(full).size * 0.4) });
            let st;
            for (;;) { await new Promise((r) => setTimeout(r, 100)); st = s.status(id); if (st.status !== 'running') break; }
            assert.equal(st.status, 'done', st.error);
            pieces = st.parts.map((p) => p.outPath);
            assert.ok(pieces.length >= 3, `${pieces.length} pieces`);
            originals = pieces.map((p, k) => { const c = path.join(dir, `orig${k}.mp4`); fs.copyFileSync(p, c); return c; });
        });
        after(() => fs.rmSync(dir, { recursive: true, force: true }));

        test('every piece opens on the cover; the rest, the sound and the length are the same', { timeout: 300000 }, async () => {
            for (let k = 0; k < pieces.length; k++) {
                const r = await coverHead({ ffmpeg: FF, ffprobe: FP, video: pieces[k], cover, attach: true });
                const c = firstColours(pieces[k], 4);
                assert.ok(c.slice(0, 3).every(isBlue), `piece ${k + 1} opens on the cover: ${JSON.stringify(c)}`);
                assert.ok(!isBlue(c[3]), `then its own picture: ${JSON.stringify(c[3])}`);

                const a = frameMd5s(originals[k]), b = frameMd5s(pieces[k]);
                assert.equal(b.length, a.length, 'no frame added or lost');
                const headFrames = Math.round(r.headSec * 25);
                assert.ok(headFrames >= 3 && headFrames <= 300, `encoded again: ${headFrames} frames`);
                assert.deepEqual(b.slice(headFrames), a.slice(headFrames), 'every frame after the new start is the same picture');
                // In display order: inside the new start the encoder may store its frames in another
                // order (where it puts its B-frames), but each one shows at the same time.
                const shown = (f) => packetTimes(f, 'v:0').trim().split('\n').map(Number).sort((x, y) => x - y).join(',');
                assert.equal(shown(pieces[k]), shown(originals[k]), 'every frame at its time');
                assert.equal(packetTimes(pieces[k], 'a:0'), packetTimes(originals[k], 'a:0'), 'the sound untouched');
                assert.equal(await parameterSets(FF, pieces[k]), await parameterSets(FF, originals[k]));
                const errs = spawnSync(FF, ['-v', 'error', '-i', pieces[k], '-f', 'null', '-'], { encoding: 'utf8' }).stderr.trim();
                assert.equal(errs, '', 'decodes cleanly');
                const f = facts(pieces[k]);
                assert.equal(f.streams.filter((s) => s.disposition.attached_pic).length, 1, 'the cover inside it too');
            }
            assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('.')), [], 'no temp file left');
        });

        test('again on the same piece: still one cover inside, same frames', { timeout: 120000 }, async () => {
            await coverHead({ ffmpeg: FF, ffprobe: FP, video: pieces[1], cover, attach: true });
            assert.equal(frameMd5s(pieces[1]).length, frameMd5s(originals[1]).length);
            assert.equal(facts(pieces[1]).streams.filter((s) => s.disposition.attached_pic).length, 1);
        });
    });
}

test('a longer frame right before the join: the rest still comes at its own time', { skip, timeout: 60000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cover-head-gap-'));
    try {
        const cover = path.join(dir, 'cover.jpg'), v = path.join(dir, 'gap.mp4');
        ff(['-f', 'lavfi', '-i', 'color=blue:size=1080x1920', '-frames:v', '1', cover]);
        // Two exports joined, the second 16 ms late: its first frame (14) is the next keyframe.
        const clips = [14, 86].map((n, k) => {
            const c = path.join(dir, `clip${k}.mp4`);
            ff(['-f', 'lavfi', '-i', `testsrc2=s=160x284:r=25,hue=h=${k * 90}`, '-frames:v', String(n), ...ENCODERS[0].args, '-pix_fmt', 'yuv420p', c]);
            return c;
        });
        const list = path.join(dir, 'list.txt');
        fs.writeFileSync(list, `ffconcat version 1.0\nfile ${concatPath(clips[0])}\nduration 0.576\nfile ${concatPath(clips[1])}\n`);
        ff(['-f', 'concat', '-safe', '0', '-i', list, '-f', 'lavfi', '-i', 'sine=d=4', '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', v]);
        const times = () => packetTimes(v, 'v:0').trim().split(/\r?\n/).map(Number).sort((x, y) => x - y);
        const was = times();
        assert.ok(was[14] - was[13] > 0.05, `the gap is there: ${was[14] - was[13]}`);
        const { headSec } = await coverHead({ ffmpeg: FF, ffprobe: FP, video: v, cover });
        assert.ok(Math.abs(headSec - was[14]) < 1e-3, 'joined at the gap');
        assert.deepEqual(times(), was);
        assert.ok(firstColours(v, 3).every(isBlue));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

describe('a video whose start cannot be matched is left as it was', { skip }, () => {
    let dir, cover;
    before(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cover-head-refuse-'));
        cover = path.join(dir, 'cover.jpg');
        ff(['-f', 'lavfi', '-i', 'color=blue:size=1080x1920', '-frames:v', '1', cover]);
    });
    after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const same = async (video, re) => {
        const bytes = fs.readFileSync(video);
        await assert.rejects(coverHead({ ffmpeg: FF, ffprobe: FP, video, cover }), re);
        assert.ok(fs.readFileSync(video).equals(bytes), 'not changed');
        assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('.')), [], 'no temp file left');
    };

    test('libx264 with other settings (ultrafast: other picture settings)', { timeout: 60000 }, async () => {
        const v = path.join(dir, 'other.mp4');
        ff(['-f', 'lavfi', '-i', 'testsrc2=s=160x284:r=25:d=4', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-pix_fmt', 'yuv420p', v]);
        await same(v, /other picture settings/);
    });
    test('not H.264, or not made by this app', { timeout: 60000 }, async () => {
        const v = path.join(dir, 'mpeg4.mp4');
        ff(['-f', 'lavfi', '-i', 'testsrc2=s=160x284:r=25:d=2', '-c:v', 'mpeg4', v]);
        await same(v, /only an H\.264 video/);
        const m = path.join(dir, 'clip.mkv');
        fs.writeFileSync(m, 'x');
        await same(m, /MP4 or MOV/);
    });
});

// POST /api/cover-first-frame (routes/render.js) and the split step that calls it
// (studio-main.js splitLogoCopy).
describe('POST /cover-first-frame', () => {
    const express = require('express');
    const createRenderRouter = require('../backend/routes/render');
    const storage = require('../backend/lib/paths').STORAGE_BASE;
    const stash = path.join(storage, 'covers', 'series-headtest.jpg');
    let server, base, dir, calls = [];
    const post = async (body) => {
        const res = await fetch(`${base}/api/cover-first-frame`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        return { status: res.status, ...(await res.json()) };
    };
    before(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cover-head-route-'));
        fs.mkdirSync(path.dirname(stash), { recursive: true });
        fs.writeFileSync(stash, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        const app = express();
        app.use(express.json());
        app.use('/api', createRenderRouter({
            upload: { any: () => (q, s, n) => n() }, renderVideo() { }, cancelRender: () => true, getRenderProgress: () => ({ status: 'idle' }),
            coverHead: async (v, c, attach) => { calls.push({ v, c, attach }); if (v.includes('fail')) throw new Error('other picture settings'); return { ms: 900, headSec: 0.4 }; },
        }));
        server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
        base = `http://127.0.0.1:${server.address().port}`;
    });
    after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(stash, { force: true }); });

    test('a piece gets the series cover on its first frames, and inside it when asked', async () => {
        const piece = path.join(dir, 'Show_logo_part02.mp4');
        fs.writeFileSync(piece, 'v');
        const r = await post({ outputPath: piece, fromStash: 'headtest', attach: true });
        assert.equal(r.success, true, r.error);
        assert.equal(r.attached, true);
        assert.deepEqual(calls.pop(), { v: piece, c: stash, attach: true });
        assert.equal((await post({ outputPath: piece, fromStash: 'headtest' })).attached, false);
        assert.equal(calls.pop().attach, false);
    });

    test('refused: no cover, not an MP4, not there, a network share; a failure is told', async () => {
        const piece = path.join(dir, 'p.mp4');
        fs.writeFileSync(piece, 'v');
        assert.match((await post({ outputPath: piece, fromStash: 'missing' })).error, /Import it again/);
        assert.match((await post({ outputPath: path.join(dir, 'p.mkv'), fromStash: 'headtest' })).error, /MP4 or MOV/);
        assert.match((await post({ outputPath: path.join(dir, 'gone.mp4'), fromStash: 'headtest' })).error, /not there/);
        assert.match((await post({ outputPath: '\\\\server\\share\\p.mp4', fromStash: 'headtest' })).error, /not on this computer/);
        assert.equal(calls.length, 0, 'nothing run');
        const failing = path.join(dir, 'fail.mp4');
        fs.writeFileSync(failing, 'v');
        const r = await post({ outputPath: failing, fromStash: 'headtest' });
        assert.equal(r.status, 500);
        assert.match(r.error, /Could not put the cover on the first frame: other picture settings/);
    });

    test('the split step: each piece gets the cover on its first frame (and inside, in one copy); else inside only', () => {
        const js = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'js', 'studio-main.js'), 'utf8');
        const fn = js.slice(js.indexOf('async function splitLogoCopy'), js.indexOf('function stopLogoSplit'));
        assert.match(fn, /const firstFrame = localStorage\.getItem\("aiDubberCoverFirstFrame"\) !== "0";\s*for \(const piece of plan\.logoSplit\.pieces\)/);
        assert.match(fn, /firstFrameFor\(plan\.folder, piece\);\s*if \(!r \|\| r\.attached\) continue;/);
        assert.match(fn, /embedFor\(plan\.folder, piece\)/, 'inside it when the first frame is off or could not be changed');
        const sc = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'js', 'series-cover.js'), 'utf8');
        assert.match(sc, /cover-first-frame`, \{ fromStash: st\.id, outputPath: video, attach: st\.embed !== false \}/);
    });
});
