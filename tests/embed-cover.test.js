// The series cover put inside the full video as its thumbnail (backend/lib/embed-cover.js and
// routes/render.js POST /embed-cover): real FFmpeg on a small made-up video (skipped when it
// isn't there), then the route's checks with a fake.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const express = require('express');
const { embedCover, embedArgs } = require('../backend/lib/embed-cover');

let ffmpeg = null, ffprobe = null;
try {
    ffmpeg = require('../backend/ffmpeg_env').getFFmpegBinary();
    ffprobe = require('../backend/ffmpeg_env').getFFprobeBinary();
} catch (e) { /* no ffmpeg on this machine */ }
// With nothing found, getFFmpegBinary() answers the bare name 'ffmpeg': check it really runs,
// or a machine without FFmpeg (GitHub's test runner) fails these tests instead of skipping them.
const runs = (bin) => !!bin && spawnSync(bin, ['-version'], { windowsHide: true }).status === 0;
if (!runs(ffmpeg) || !runs(ffprobe)) ffmpeg = ffprobe = null;

const streams = (file) => JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name:stream_disposition=attached_pic', '-of', 'json', file]).toString()).streams;

describe('cover inside the video', () => {
    let dir;
    before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-cover-')); });
    after(() => fs.rmSync(dir, { recursive: true, force: true }));

    test('the arguments copy every stream and mark the cover as the thumbnail', () => {
        const a = embedArgs('/v/full.mp4', '/c/cover.jpg', '/v/tmp.part');
        assert.ok(a.includes('copy') && !a.some((x) => /libx264|h264_|hevc_/.test(x)), 'no re-encoding');
        assert.deepEqual(a.slice(a.indexOf('-disposition:v:1'), a.indexOf('-disposition:v:1') + 2), ['-disposition:v:1', 'attached_pic']);
        assert.equal(a[a.indexOf('-map') + 1], '0:V:0', 'the real picture only: an old cover is replaced, not kept');
        assert.equal(a[a.length - 2], 'mp4', 'the temp file has no .mp4 name: the format is said');
    });

    test('a real MP4 gets the cover inside; the picture and sound are the same bytes', { skip: !ffmpeg || !ffprobe }, async () => {
        const video = path.join(dir, 'Series_Dubbed_full.mp4');
        const cover = path.join(dir, 'cover.jpg');
        execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=180x320:rate=10:duration=1', '-f', 'lavfi', '-i', 'sine=duration=1',
            '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-movflags', '+faststart', video]);
        execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=red:size=180x320', '-frames:v', '1', cover]);
        const md5 = (f, sel) => execFileSync(ffmpeg, ['-v', 'error', '-i', f, '-map', sel, '-c', 'copy', '-f', 'md5', '-']).toString().trim();
        const before = { v: md5(video, '0:V:0'), a: md5(video, '0:a:0') };

        await embedCover({ ffmpeg, video, cover });
        const s = streams(video);
        assert.deepEqual(s.map((x) => `${x.codec_type}:${x.codec_name}:${x.disposition.attached_pic}`), ['video:h264:0', 'audio:aac:0', 'video:mjpeg:1']);
        assert.deepEqual({ v: md5(video, '0:V:0'), a: md5(video, '0:a:0') }, before, 'not re-encoded');
        assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.part')), [], 'no temp file left');

        // Again (a Continue after a stop): the cover is replaced, not added twice.
        await embedCover({ ffmpeg, video, cover });
        assert.equal(streams(video).filter((x) => x.disposition.attached_pic).length, 1);
    });

    test('a failure leaves the video as it was', { skip: !ffmpeg }, async () => {
        const video = path.join(dir, 'broken.mp4');
        fs.writeFileSync(video, 'not a video');
        await assert.rejects(embedCover({ ffmpeg, video, cover: path.join(dir, 'cover.jpg') }));
        assert.equal(fs.readFileSync(video, 'utf8'), 'not a video');
        assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.part')), []);
        await assert.rejects(embedCover({ ffmpeg, video: path.join(dir, 'x.mkv'), cover: 'c.jpg' }), /MP4 or MOV/);
    });
});

describe('POST /embed-cover', () => {
    const createRenderRouter = require('../backend/routes/render');
    const storage = require('../backend/lib/paths').STORAGE_BASE;
    const stash = path.join(storage, 'covers', 'series-embedtest.jpg');
    let server, base, dir, video, calls = [];
    const post = async (body) => {
        const res = await fetch(`${base}/api/embed-cover`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        return { status: res.status, ...(await res.json()) };
    };
    before(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-route-'));
        video = path.join(dir, 'Full.mp4');
        fs.writeFileSync(video, 'video');
        fs.mkdirSync(path.dirname(stash), { recursive: true });
        fs.writeFileSync(stash, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        const app = express();
        app.use(express.json());
        app.use('/api', createRenderRouter({
            upload: { any: () => (q, s, n) => n() }, renderVideo() {}, cancelRender: () => true, getRenderProgress: () => ({ status: 'idle' }),
            embedCover: async (v, c) => { calls.push({ v, c }); if (v.includes('fail')) throw new Error('disk full'); return { ms: 1234 }; },
        }));
        server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
        base = `http://127.0.0.1:${server.address().port}`;
    });
    after(() => {
        server.close();
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(stash, { force: true });
    });

    test('the series cover goes inside the full video', async () => {
        const r = await post({ outputPath: video, fromStash: 'embedtest' });
        assert.equal(r.success, true, r.error);
        assert.equal(r.ms, 1234);
        assert.deepEqual(calls.pop(), { v: video, c: stash });
    });

    test('refused: no cover, not an MP4, not there, a network share; a failure is told', async () => {
        assert.match((await post({ outputPath: video, fromStash: 'missing' })).error, /Import it again/);
        assert.match((await post({ outputPath: path.join(dir, 'Full.mkv'), fromStash: 'embedtest' })).error, /MP4 or MOV/);
        assert.match((await post({ outputPath: path.join(dir, 'Gone.mp4'), fromStash: 'embedtest' })).error, /not there/);
        assert.match((await post({ outputPath: '\\\\server\\share\\Full.mp4', fromStash: 'embedtest' })).error, /not on this computer/);
        assert.equal(calls.length, 0, 'nothing run');
        const failing = path.join(dir, 'fail.mp4');
        fs.writeFileSync(failing, 'v');
        const r = await post({ outputPath: failing, fromStash: 'embedtest' });
        assert.equal(r.status, 500);
        assert.match(r.error, /Could not put the cover inside the video: disk full/);
    });
});
