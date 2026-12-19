// The cover as an export's first frames (backend/render_service.js coverFrameFilters): real
// FFmpeg on small made-up videos (skipped when it isn't there). The first COVER_FRAMES frames show
// the cover, the rest is the video untouched, and the length and frame count do not change.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { _coverFrameFilters: coverFrameFilters } = require('../backend/render_service');

let ffmpeg = null, ffprobe = null;
try {
    ffmpeg = require('../backend/ffmpeg_env').getFFmpegBinary();
    ffprobe = require('../backend/ffmpeg_env').getFFprobeBinary();
} catch (e) { /* no ffmpeg on this machine */ }
// With nothing found, getFFmpegBinary() answers the bare name 'ffmpeg': check it really runs,
// or a machine without FFmpeg (GitHub's test runner) fails these tests instead of skipping them.
const runs = (bin) => !!bin && spawnSync(bin, ['-version'], { windowsHide: true }).status === 0;
if (!runs(ffmpeg) || !runs(ffprobe)) ffmpeg = ffprobe = null;

// The mean colour of each frame (r, g, b) at 1x1.
const frameColours = (file, n) => {
    const raw = execFileSync(ffmpeg, ['-v', 'error', '-i', file, '-frames:v', String(n), '-vf', 'scale=1:1:flags=area', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
    const out = [];
    for (let i = 0; i + 2 < raw.length; i += 3) out.push([raw[i], raw[i + 1], raw[i + 2]]);
    return out;
};
const frameCount = (file) => +execFileSync(ffprobe, ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', file]).toString().trim();
const isBlue = ([r, g, b]) => b > 150 && r < 80 && g < 80;

describe('cover as the first frames', () => {
    let dir, cover;
    before(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cover-first-'));
        cover = path.join(dir, 'cover.jpg');
        if (ffmpeg) execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=blue:size=1080x1920', '-frames:v', '1', cover]);
    });
    after(() => fs.rmSync(dir, { recursive: true, force: true }));

    test('the filters: the cover over the first 3 frames only, fitted on a blurred copy', () => {
        const f = coverFrameFilters(4, 'final_video', 'final_video_cover', 1920, 1080);
        assert.equal(f[0], '[4:v]split=2[cover_fg0][cover_bg0]');
        assert.match(f[1], /scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,boxblur/);
        assert.match(f[2], /force_original_aspect_ratio=decrease/);
        assert.equal(f[4], "[final_video][cover_still]overlay=0:0:eof_action=repeat:enable='lt(n,3)'[final_video_cover]");
    });

    for (const [w, h] of [[180, 320], [320, 180]]) {
        test(`a ${w}x${h} video opens on the cover; the rest and the length are the same`, { skip: !ffmpeg || !ffprobe }, () => {
            const src = path.join(dir, `src-${w}x${h}.mp4`);
            const out = path.join(dir, `out-${w}x${h}.mp4`);
            execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `color=red:size=${w}x${h}:rate=30:duration=1`,
                '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', src]);
            const graph = [`[0:v]null[final_video]`, ...coverFrameFilters(1, 'final_video', 'final_video_cover', w, h)].join(';');
            execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-i', cover, '-filter_complex', graph,
                '-map', '[final_video_cover]', '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', out]);

            assert.equal(frameCount(out), frameCount(src), 'no frame added or lost');
            const c = frameColours(out, 6);
            assert.ok(c.slice(0, 3).every(isBlue), `the first 3 frames are the cover: ${JSON.stringify(c.slice(0, 3))}`);
            assert.ok(c.slice(3).every((x) => !isBlue(x) && x[0] > 150), `then the video: ${JSON.stringify(c.slice(3))}`);
        });
    }
});

// A real export (renderVideo, the whole chain: picture, sound, intro): it opens on the
// cover, the length is the same as without it, and it decodes cleanly.
describe('an export with the cover as its first frames', () => {
    let dir;
    before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cover-export-')); });
    after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const run = (args) => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
    const exportWith = (name, extra) => new Promise((resolve, reject) => require('../backend/render_service').renderVideo({
        videoPath: path.join(dir, 'main.mp4'), outputPath: path.join(dir, name), duration: 2, muteOriginal: false, encoder: 'libx264', ...extra,
    }, () => { }, (out, i) => resolve({ out, warnings: (i && i.warnings) || [] }), reject));
    const length = (f) => +(+execFileSync(ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).toString()).toFixed(1);

    test('opens on the cover, over the intro; same length and frames; decodes cleanly', { skip: !ffmpeg || !ffprobe, timeout: 180000 }, async () => {
        run(['-f', 'lavfi', '-i', 'color=red:s=360x640:r=25:d=2', '-f', 'lavfi', '-i', 'sine=f=440:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path.join(dir, 'main.mp4')]);
        run(['-f', 'lavfi', '-i', 'color=green:s=360x640:r=25:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(dir, 'intro.mp4')]);
        run(['-f', 'lavfi', '-i', 'color=blue:size=1080x1920', '-frames:v', '1', path.join(dir, 'cover.jpg')]);
        const plain = await exportWith('plain.mp4', { introPath: path.join(dir, 'intro.mp4') });
        const r = await exportWith('cover.mp4', { introPath: path.join(dir, 'intro.mp4'), coverFrame: { path: path.join(dir, 'cover.jpg') } });
        assert.deepEqual(r.warnings, []);
        assert.equal(length(r.out), length(plain.out));
        assert.equal(frameCount(r.out), frameCount(plain.out));
        const c = frameColours(r.out, 5);
        assert.ok(c.slice(0, 3).every(isBlue), `the cover first: ${JSON.stringify(c)}`);
        assert.ok(c[3][1] > 100 && !isBlue(c[3]), `then the green intro: ${JSON.stringify(c[3])}`);
        const errs = spawnSync(ffmpeg, ['-v', 'error', '-i', r.out, '-f', 'null', '-'], { encoding: 'utf8' }).stderr.trim();
        assert.equal(errs, '');
    });

    test('a cover that is not there any more: exported without it, with a note', { skip: !ffmpeg || !ffprobe, timeout: 180000 }, async () => {
        const r = await exportWith('gone.mp4', { coverFrame: { path: path.join(dir, 'nope.jpg') } });
        assert.match(r.warnings.join(' '), /without the cover as its first frame/);
        assert.ok(!isBlue(frameColours(r.out, 1)[0]));
    });
});

// POST /render (routes/render.js): the tab's cover sent as "coverFrame" reaches the render and
// is deleted after it; a series cover by its id; neither for an audio export or a non-JPEG.
describe('POST /render with a cover for the first frame', () => {
    const express = require('express');
    const multer = require('multer');
    const createRenderRouter = require('../backend/routes/render');
    const storage = require('../backend/lib/paths').STORAGE_BASE;
    const stash = path.join(storage, 'covers', 'series-firstframetest.jpg');
    let server, base, dir, uploads, video, seen = [];
    before(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cover-route-'));
        uploads = path.join(dir, 'uploads');
        fs.mkdirSync(uploads);
        video = path.join(dir, 'tab.mp4');
        fs.writeFileSync(video, 'video');
        fs.mkdirSync(path.dirname(stash), { recursive: true });
        fs.writeFileSync(stash, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        const app = express();
        app.use('/api', createRenderRouter({
            upload: multer({ dest: uploads }),
            renderVideo(opts, onProgress, onDone) {
                seen.push({ coverFrame: opts.coverFrame, existed: !!(opts.coverFrame && fs.existsSync(opts.coverFrame.path)) });
                setImmediate(() => onDone(opts.outputPath, {}));
            },
            cancelRender: () => true, getRenderProgress: () => ({ status: 'idle' }),
        }));
        server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
        base = `http://127.0.0.1:${server.address().port}`;
    });
    after(() => {
        server.close();
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(stash, { force: true });
    });
    const send = async (data, cover) => {
        const form = new FormData();
        form.append('data', JSON.stringify({ videoPath: video, outputPath: path.join(dir, `out-${seen.length}.mp4`), ...data }));
        if (cover) form.append('coverFrame', new Blob([cover], { type: 'image/jpeg' }), 'cover.jpg');
        const res = await fetch(`${base}/api/render`, { method: 'POST', body: form });
        return { status: res.status, ...(await res.json()) };
    };
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0xff, 0xd9]);

    test('the sent cover is used, then deleted', async () => {
        const r = await send({}, jpeg);
        assert.equal(r.success, true, r.error);
        const s = seen.pop();
        assert.ok(s.coverFrame && s.existed, 'the render got the file');
        await new Promise((ok) => setTimeout(ok, 50));
        assert.deepEqual(fs.readdirSync(uploads), [], 'deleted after the render');
    });

    test('a series cover by its id; nothing for a non-JPEG, an audio export or no cover', async () => {
        await send({ coverFrameStash: 'firstframetest' });
        assert.deepEqual(seen.pop().coverFrame, { path: stash });
        await send({}, Buffer.from('not a jpeg'));
        assert.equal(seen.pop().coverFrame, null);
        await send({ coverFrameStash: 'missing' });
        assert.equal(seen.pop().coverFrame, null);
        await send({ audioOnly: true }, jpeg);
        assert.equal(seen.pop().coverFrame, null);
        await new Promise((ok) => setTimeout(ok, 50));
        assert.deepEqual(fs.readdirSync(uploads), []);
    });
});

// Dub Whole Series (studio-main.js setIntroOutroPlaces): the series cover goes on the tab each
// joined video opens with - the full video's and the logo-only full video's - and on no other;
// a tab rendered again keeps it.
test('series: the full video and the logo-only full video each open with the cover, once', () => {
    const js = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'js', 'studio-main.js'), 'utf8');
    const fn = js.slice(js.indexOf('function setIntroOutroPlaces'), js.indexOf('function queuePartExport'));
    assert.match(fn, /allItems\.filter\(isLogoCopy\)\.forEach\(\(it, k\) => \{[\s\S]{0,200}if \(seriesCoverId && i === 0 && k === 0\) it\.config\.coverFrameStash = seriesCoverId;\s*else delete it\.config\.coverFrameStash;/);
    assert.match(fn, /const coverStash = firstPart \? seriesCoverId : null;[\s\S]{0,200}if \(coverStash && k === 0\) it\.config\.coverFrameStash = coverStash;\s*else delete it\.config\.coverFrameStash;/);
    assert.match(fn, /if \(!mergeWanted\(\)\) \{[\s\S]{0,200}delete it\.config\.coverFrameStash;/, 'not joined: no cover frame');
    assert.match(js, /if \(coverFrameStash\) item\.config\.coverFrameStash = coverFrameStash;/, 'kept when a tab is rendered again');
});
