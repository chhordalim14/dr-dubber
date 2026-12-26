// An export's filters cut into graphs of their own, which FFmpeg runs side by side
// (render_service.js addFilterGraphs): the same picture as one graph, bit for bit, and the same
// sound. Real FFmpeg on two seconds of generated video. Skipped when it isn't in backend/bin.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const FF = ['ffmpeg.exe', 'ffmpeg'].map((n) => path.join(__dirname, '..', 'backend', 'bin', n)).find((p) => fs.existsSync(p));

test('cut or in one graph: the same export; more than 100 blur times work', { skip: !FF && 'FFmpeg not found in backend/bin' }, async () => {
    const { renderVideo } = require('../backend/render_service');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'graphs-'));
    const ff = (...a) => { const r = spawnSync(FF, ['-hide_banner', '-v', 'error', '-y', ...a], { windowsHide: true, maxBuffer: 1 << 28 }); assert.equal(r.status, 0, String(r.stderr)); return r.stdout; };
    try {
        const f = (n) => path.join(dir, n);
        ff('-f', 'lavfi', '-i', 'testsrc2=s=360x640:r=25:d=2', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', f('in.mp4'));
        ff('-f', 'lavfi', '-i', 'sine=f=300:d=1', f('voice.wav'));
        ff('-f', 'lavfi', '-i', 'anoisesrc=d=2:a=0.1:seed=1', f('bgm.wav'));
        ff('-f', 'lavfi', '-i', 'color=red:s=80x40', '-frames:v', '1', f('logo.png'));
        const textBlurs = [{ start: 0.2, end: 1.2, x: 20, y: 70, w: 60, h: 6 }];
        // The same box at 150 separate later times: FFmpeg refused a sum of more than 100.
        for (let i = 0; i < 150; i++) textBlurs.push({ start: 10 + i, end: 10.5 + i, x: 20, y: 70, w: 60, h: 6 });
        const commands = [];
        const log = console.log;
        const go = (name, extra) => new Promise((ok, no) => renderVideo({
            videoPath: f('in.mp4'), audioTracks: [{ file: f('voice.wav'), start: 0.5, end: 1.5, startTime: 0.5, endTime: 1.5 }], bgmPath: f('bgm.wav'), encoder: 'libx264',
            duration: 2, muteOriginal: true, burnSubtitles: false, isFlippedH: true, colorAdjustments: { contrast: 110, saturation: 115 },
            textBlurs, brandLogo: { path: f('logo.png'), corner: 'tl', size: 15, opacity: 80 }, outputPath: f(name), ...extra,
        }, null, ok, no));
        console.log = (...a) => commands.push(a.join(' '));
        try { await go('cut.mp4', {}); await go('one.mp4', { _oneGraph: true }); } finally { console.log = log; }
        const raw = (name, s) => ff('-i', f(name), '-map', `0:${s}`, '-f', 'md5', '-').toString();
        assert.equal(raw('cut.mp4', 'v'), raw('one.mp4', 'v'), 'the same picture');
        const pcm = (name) => { const b = ff('-i', f(name), '-map', '0:a', '-f', 's16le', '-'); return new Int16Array(b.buffer.slice(b.byteOffset, b.byteOffset + (b.length & ~1))); };
        const a = pcm('cut.mp4'), b = pcm('one.mp4');
        assert.ok(a.length >= b.length && a.length / 88200 > 1.95, `the sound is whole: ${a.length / 88200} s`);
        let same = 0, diff = 0;
        for (let i = 0; i < Math.min(b.length, 88200); i++) { same += b[i] ** 2; diff += (a[i] - b[i]) ** 2; } // its first second
        assert.ok(10 * Math.log10(same / Math.max(diff, 1e-9)) > 60, 'the same sound');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('only an FFmpeg that can chain graphs gets them; retries and joined-in clips use one', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'backend', 'render_service.js'), 'utf8').replace(/\r\n/g, '\n');
    assert.match(src, /const chained = at\.length > 0 && await graphsCanChain\(\);/);
    assert.match(src, /options\._oneGraph \|\| brandClips\.length \? \[\] : graphCuts/);
    assert.equal(src.match(/_isRetry: true,\n +_oneGraph: true,/g).length, 2);
    assert.match(src, /_noHwDecode: true,\n +_oneGraph: true,/);
    // RGB (what "auto" took from the logo) turned every 1080p frame into RGB and back.
    assert.match(src, /\[logo_img\]overlay=[^`]*format=yuv420\[final_video_logo\]/);
});
