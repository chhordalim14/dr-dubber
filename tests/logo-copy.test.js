// Dub Whole Series' logo-only copy of a tab, made from the tab's finished export when the two show
// the same picture (backend/lib/logo-copy.js): measured 2026-12-23, every copy of a 5-part series
// was its export again frame for frame and sample for sample, at 2.5-5 min of a Mac's one video
// encoder a tab. The decision, the route (copy the file / reuse the picture / render), the page's
// queue helpers, and the "reuse the picture" export on real FFmpeg (skipped without it).
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const express = require('express');
const { logoCopyPlan } = require('../backend/lib/logo-copy');

const LOGO = { path: '/logo.png', corner: 'tr', size: 12, opacity: 0.9, margin: 10 };
const plain = (over = {}) => ({ before: [], inserts: [], after: [], logo: LOGO, banner: null, ...over });

describe('logoCopyPlan', () => {
    const base = { main: plain(), copy: plain(), tabLength: 300, sameCover: true, sameSound: true };

    test('the same picture and sound: the file is copied; its own sound: the picture is reused', () => {
        assert.equal(logoCopyPlan(base), 'file');
        assert.equal(logoCopyPlan({ ...base, sameSound: false }), 'video');
    });

    test('a banner, an intro or outro, another logo or another cover: rendered', () => {
        assert.equal(logoCopyPlan({ ...base, main: plain({ banner: { path: '/b.mp4' } }) }), null);
        assert.equal(logoCopyPlan({ ...base, main: plain({ before: ['/intro.mp4'] }) }), null);
        assert.equal(logoCopyPlan({ ...base, main: plain({ after: ['/outro.mp4'] }) }), null);
        assert.equal(logoCopyPlan({ ...base, copy: plain({ logo: { ...LOGO, corner: 'tl' } }) }), null);
        assert.equal(logoCopyPlan({ ...base, copy: plain({ logo: null }) }), null);
        assert.equal(logoCopyPlan({ ...base, sameCover: false }), null);
        assert.equal(logoCopyPlan({ ...base, main: null }), null);
    });

    test('only a sponsor clip inside this tab counts (a whole-series video lists them all)', () => {
        const ins = (...at) => plain({ inserts: at.map((a) => ({ at: a, path: '/s.mp4' })) });
        assert.equal(logoCopyPlan({ ...base, main: ins(-120, 300, 950) }), 'file', 'before it, at its very end, after it');
        assert.equal(logoCopyPlan({ ...base, main: ins(299.96) }), 'file', 'within 0.05 s of the end is left out by the render');
        assert.equal(logoCopyPlan({ ...base, main: ins(0) }), null);
        assert.equal(logoCopyPlan({ ...base, main: ins(150) }), null);
        assert.equal(logoCopyPlan({ ...base, main: ins(950), tabLength: 0 }), null, 'length unknown: every insert counts');
    });

    test('no logo on either (the preset has none): still the same picture', () => {
        assert.equal(logoCopyPlan({ ...base, main: plain({ logo: null }), copy: plain({ logo: null }) }), 'file');
    });
});

describe('the render route with copyOf', () => {
    const createRenderRouter = require('../backend/routes/render');
    let server, base, dir, src, video, renders, mainAnswer;
    const post = async (data) => {
        const res = await fetch(`${base}/api/render`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data: JSON.stringify(data) }) });
        return { status: res.status, ...(await res.json()) };
    };
    const request = (over = {}) => ({
        videoFilePath: video, exportPath: dir, outputFileName: 'tab_Khmer_Dubbed_logo.mp4', videoDuration: 300,
        bgmTrack: { serverPath: path.join(dir, 'bgm.wav'), volume: 0.5 }, lineup: { logoOnly: true }, coverFrameStash: 'series-1',
        copyOf: { path: src, lineup: { joined: true, before: false, after: false, offset: 600 }, bgmPath: path.join(dir, 'bgm.wav'), coverFrameStash: 'series-1' },
        ...over,
    });

    before(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logo-copy-'));
        video = path.join(dir, 'tab.mp4');
        src = path.join(dir, 'tab_Khmer_Dubbed.mp4');
        fs.writeFileSync(video, 'source');
        fs.writeFileSync(src, 'the finished export');
        fs.writeFileSync(path.join(dir, 'bgm.wav'), 'bgm');
        fs.writeFileSync(path.join(dir, 'bgm_full.wav'), 'bgm with music');
        renders = [];
        const branding = { forRender: async (o) => (o.logoOnly ? { ...plain(), missing: [] } : { ...mainAnswer, missing: [] }) };
        const renderVideo = (opts, onProgress, onComplete) => {
            renders.push(opts);
            fs.writeFileSync(opts.outputPath, 'rendered');
            onComplete(opts.outputPath, { madeFrom: opts.reuseVideoFrom ? 'video' : undefined });
        };
        const app = express();
        app.use(express.json());
        app.use('/api', createRenderRouter({ upload: { any: () => (q, s, n) => n() }, renderVideo, cancelRender: () => true, getRenderProgress: () => ({ status: 'idle' }), audioRepair: { getAudioSource: async (p) => ({ path: p }) }, branding }));
        server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
        base = `http://127.0.0.1:${server.address().port}`;
    });
    after(() => {
        server.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    test('the same picture and sound: the export is copied, nothing rendered', async () => {
        mainAnswer = plain();
        renders.length = 0;
        const r = await post(request());
        assert.equal(r.success, true);
        assert.equal(r.madeFrom, 'file');
        assert.equal(r.outputPath, path.join(dir, 'tab_Khmer_Dubbed_logo.mp4'));
        assert.equal(fs.readFileSync(r.outputPath, 'utf8'), 'the finished export');
        assert.equal(renders.length, 0);
        assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.part')), [], 'no temp file left');
    });

    test('"Keep the music" (another BGM): the picture is reused, the sound mixed', async () => {
        mainAnswer = plain();
        renders.length = 0;
        const r = await post(request({ bgmTrack: { serverPath: path.join(dir, 'bgm_full.wav'), volume: 0.5 } }));
        assert.equal(r.madeFrom, 'video');
        assert.equal(renders.length, 1);
        assert.equal(renders[0].reuseVideoFrom, src);
        assert.equal(renders[0].bgmPath, path.join(dir, 'bgm_full.wav'));
    });

    test('the export has a banner, or another cover: the copy is rendered the whole way', async () => {
        mainAnswer = plain({ banner: { path: '/b.mp4' } });
        renders.length = 0;
        await post(request());
        mainAnswer = plain();
        await post(request({ coverFrameStash: null }));
        assert.equal(renders.length, 2);
        assert.deepEqual(renders.map((o) => o.reuseVideoFrom), [null, null]);
    });

    test('never from the page: reuseVideoFrom sent directly, copyOf on a normal export, or a missing export', async () => {
        mainAnswer = plain();
        renders.length = 0;
        await post(request({ copyOf: undefined, reuseVideoFrom: src }));
        await post(request({ lineup: { joined: true }, outputFileName: 'tab_Khmer_Dubbed_again.mp4' }));
        await post(request({ copyOf: { ...request().copyOf, path: path.join(dir, 'gone.mp4') } }));
        assert.equal(renders.length, 3);
        assert.deepEqual(renders.map((o) => o.reuseVideoFrom), [null, null, null]);
    });
});

// The page's helpers (frontend/js/studio-main.js), run as they are.
describe('the render queue helpers', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'js', 'studio-main.js'), 'utf8').replace(/\r\n/g, '\n');
    const a = src.indexOf('    function exportOfLogoCopy(');
    const b = src.indexOf('    function logoCopyWaits(');
    const c = b > 0 ? src.indexOf('\n    }\n', b) : -1;
    const block = a > 0 && c > b ? src.slice(a, c + 6) : null;
    const h = block ? new Function(`${block}; return { exportOfLogoCopy, sameExportBesidesLogo, logoCopySource, logoCopyWaits };`)() : null;

    const cfg = (over = {}) => ({ videoFilePath: '/v/tab1.mp4', outputFileName: 'tab1_Khmer_Dubbed.mp4', bgmTrack: { serverPath: '/bgm.wav', volume: 0.5 }, textBlurs: [{ start: 1, end: 2 }], lineup: { joined: true }, ...over });
    const pair = () => {
        const main = { status: 'done', outputPath: '/out/tab1_Khmer_Dubbed.mp4', seriesTag: 'p1', config: cfg({ coverFrameStash: 'c1' }) };
        const copy = { status: 'pending', seriesTag: 'p1', config: cfg({ outputFileName: 'tab1_Khmer_Dubbed_logo.mp4', lineup: { logoOnly: true }, coverFrameStash: 'c1', bgmTrack: { volume: 0.5, serverPath: '/bgm_full.wav' } }) };
        return { main, copy, queue: [main, copy] };
    };

    test('the helpers are found in studio-main.js', () => assert.ok(h, 'update the markers in this test'));

    test('a copy finds its own tab\'s export, not another tab\'s or another part\'s', () => {
        const { main, copy } = pair();
        const other = { ...main, config: cfg({ videoFilePath: '/v/tab2.mp4' }) };
        const otherPart = { ...main, seriesTag: 'p2' };
        assert.equal(h.exportOfLogoCopy([other, otherPart, main, copy], copy), main);
        assert.equal(h.exportOfLogoCopy([main, copy], main), null, 'an export is not a copy');
    });

    test('the copy is sent with its export\'s file, lineup, BGM and cover; settings compared whatever their order', () => {
        const { main, copy, queue } = pair();
        copy.config = Object.fromEntries(Object.entries(copy.config).reverse());
        assert.deepEqual(h.logoCopySource(queue, copy), { path: '/out/tab1_Khmer_Dubbed.mp4', lineup: { joined: true }, bgmPath: '/bgm.wav', coverFrameStash: 'c1' });
    });

    test('rendered as before: export not done, another setting different, or a cover sent with the request', () => {
        for (const change of [
            ({ main }) => { main.status = 'error'; },
            ({ main }) => { main.outputPath = null; },
            ({ copy }) => { copy.config.textBlurs = []; },
            ({ copy }) => { copy.config.bgmTrack.volume = 0.7; },
            ({ main }) => { main._coverFirstFrame = true; },
        ]) {
            const p = pair();
            change(p);
            assert.equal(h.logoCopySource(p.queue, p.copy), null, String(change));
        }
    });

    test('a copy waits while its export is to render in this run or rendering', () => {
        const { main, copy, queue } = pair();
        main.status = 'pending';
        assert.equal(h.logoCopyWaits(queue, copy, new Set([main, copy])), true);
        assert.equal(h.logoCopyWaits(queue, copy, new Set([copy])), false, 'its export is not asked for: no wait');
        main.status = 'running';
        assert.equal(h.logoCopyWaits(queue, copy, new Set([copy])), true);
        for (const s of ['done', 'error', 'cancelled']) {
            main.status = s;
            assert.equal(h.logoCopyWaits(queue, copy, new Set([main, copy])), false, s);
        }
    });
});

// renderVideo with reuseVideoFrom on real FFmpeg: the export's video stream copied packet for
// packet, its own sound mixed; an export with no picture to copy is rendered the whole way.
let ffmpeg = null;
try { ffmpeg = require('../backend/ffmpeg_env').getFFmpegBinary(); } catch (e) { /* none */ }
if (!ffmpeg || spawnSync(ffmpeg, ['-version'], { windowsHide: true }).status !== 0) ffmpeg = null;

describe('reuse the export\'s picture (real FFmpeg)', { skip: !ffmpeg && 'no FFmpeg' }, () => {
    const { renderVideo } = require('../backend/render_service');
    let dir;
    const run = (opts) => new Promise((resolve, reject) => renderVideo({ audioTracks: [], subtitles: [], showSubtitles: false, encoder: 'libx264', ...opts }, () => {}, (out, info) => resolve({ out, info }), reject));
    const md5 = (file, map) => execFileSync(ffmpeg, ['-v', 'error', '-i', file, '-map', map, '-c', 'copy', '-f', 'md5', '-']).toString().trim();
    const streams = (file) => execFileSync(ffmpeg.replace(/ffmpeg(\.exe)?$/, 'ffprobe$1'), ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', file]).toString().trim().split(/\s+/);

    before(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logo-copy-ff-'));
        const gen = (args, out) => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args, path.join(dir, out)]);
        gen(['-f', 'lavfi', '-i', 'testsrc2=size=180x320:rate=25:duration=3', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=3', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest'], 'tab.mp4');
        gen(['-f', 'lavfi', '-i', 'testsrc=size=180x320:rate=25:duration=3', '-f', 'lavfi', '-i', 'sine=frequency=500:duration=3', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest'], 'export.mp4');
        gen(['-f', 'lavfi', '-i', 'sine=frequency=700:duration=3'], 'bgm_full.wav');
        gen(['-f', 'lavfi', '-i', 'sine=frequency=900:duration=1'], 'voice.wav');
        fs.writeFileSync(path.join(dir, 'audio.mp4'), fs.readFileSync(path.join(dir, 'bgm_full.wav'))); // no picture in it
    });
    after(() => fs.rmSync(dir, { recursive: true, force: true }));

    test('the export\'s picture packet for packet, with the copy\'s own sound', async () => {
        const out = path.join(dir, 'copy.mp4');
        const r = await run({
            videoPath: path.join(dir, 'tab.mp4'), outputPath: out, reuseVideoFrom: path.join(dir, 'export.mp4'),
            bgmPath: path.join(dir, 'bgm_full.wav'), audioTracks: [{ file: path.join(dir, 'voice.wav'), start: 0.5 }], duration: 3, videoDuration: 3,
        });
        assert.equal(r.info.madeFrom, 'video');
        assert.equal(md5(out, '0:v'), md5(path.join(dir, 'export.mp4'), '0:v'));
        assert.notEqual(md5(out, '0:a'), md5(path.join(dir, 'export.mp4'), '0:a'), 'its own sound, not the export\'s');
        assert.deepEqual(streams(out).sort(), ['audio', 'video']);
    });

    test('nothing to copy the picture from: the copy is rendered the whole way', async () => {
        const out = path.join(dir, 'copy2.mp4');
        const r = await run({
            videoPath: path.join(dir, 'tab.mp4'), outputPath: out, reuseVideoFrom: path.join(dir, 'audio.mp4'),
            bgmPath: path.join(dir, 'bgm_full.wav'), duration: 3, videoDuration: 3,
        });
        assert.notEqual(r.info.madeFrom, 'video');
        assert.ok(fs.existsSync(out));
        assert.deepEqual(streams(out).sort(), ['audio', 'video']);
    });
});
