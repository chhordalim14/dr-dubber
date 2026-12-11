// The editor's zoom slider sets videoZoom and videoScaleX/Y to the same value; the preview scales
// by videoScaleX/Y only, but the export multiplied the two, so 120% came out at 144% (2026-12-09).
// The export now scales the picture as the preview does (pictureScale in backend/render_service.js).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { _pictureScale: pictureScale } = require('../backend/render_service');

test('the slider at 120% exports at 120%, not 144%', () => {
    assert.deepEqual(pictureScale({ videoZoom: 1.2, videoScaleX: 1.2, videoScaleY: 1.2 }), { x: 1.2, y: 1.2 });
});

test('a stretch is kept as the preview shows it', () => {
    assert.deepEqual(pictureScale({ videoZoom: 1.2, videoScaleX: 1.2, videoScaleY: 1.5 }), { x: 1.2, y: 1.5 });
    assert.deepEqual(pictureScale({ videoZoom: 1, videoScaleX: 1.3 }), { x: 1.3, y: 1.3 }, 'no Y: same as X, as before');
});

test('videoZoom alone (no scale sent) still zooms', () => {
    assert.deepEqual(pictureScale({ videoZoom: 1.1 }), { x: 1.1, y: 1.1 });
    assert.deepEqual(pictureScale({ videoZoom: '1.1', videoScaleX: null, videoScaleY: undefined }), { x: 1.1, y: 1.1 });
});

test('nothing, or nonsense: no zoom', () => {
    assert.deepEqual(pictureScale(), { x: 1, y: 1 });
    assert.deepEqual(pictureScale({ videoZoom: 'x', videoScaleX: 0, videoScaleY: -2 }), { x: 1, y: 1 });
    assert.deepEqual(pictureScale({ videoScaleX: 0.01 }), { x: 0.05, y: 0.05 }, 'kept above 5%');
});

test('both export paths still send the tab\'s scale', () => {
    const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'frontend', 'js', 'studio-main.js'), 'utf8');
    assert.ok(src.includes('videoScaleX: targetProject.videoScaleX || projVideoZoom,'), 'Export button');
    assert.ok(src.includes('videoScaleX: proj.videoScaleX || projVideoZoom,'), 'render queue');
});

// ── A real export (FFmpeg): the zoomed picture is as wide as the preview shows it ──
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
let FF = null;
try {
    FF = require('../backend/ffmpeg_env').getFFmpegBinary();
    if (spawnSync(FF, ['-version']).status !== 0) FF = null;
} catch (e) { FF = null; }

test('the slider at 120% exports a 360 px wide box 432 px wide (it was 518)', { skip: !FF && 'FFmpeg not found', timeout: 180000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zoom-export-'));
    try {
        // 720x1280 black with a white box in the middle, half the width.
        const src = path.join(dir, 'box.mp4');
        assert.equal(spawnSync(FF, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=720x1280:r=25:d=2', '-f', 'lavfi', '-i', 'sine=f=440:d=2',
            '-vf', 'drawbox=x=180:y=320:w=360:h=640:color=white:t=fill', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', src]).status, 0);
        const { renderVideo } = require('../backend/render_service');
        const out = await new Promise((resolve, reject) => renderVideo({
            videoPath: src, outputPath: path.join(dir, 'out.mp4'), duration: 2, muteOriginal: false, encoder: 'libx264',
            resolution: '720x1280', // its own size (no aspect picked would be 1080p)
            videoWidth: 720, videoHeight: 1280, videoZoom: 1.2, videoScaleX: 1.2, videoScaleY: 1.2, // what the slider at 120% sends
        }, () => { }, (o) => resolve(o), reject));
        // The middle rows of a frame (two: 4:2:0 video crops by even heights): count the white pixels.
        const rows = spawnSync(FF, ['-v', 'error', '-ss', '1', '-i', out, '-frames:v', '1', '-vf', 'crop=iw:2:0:ih/2', '-f', 'rawvideo', '-pix_fmt', 'gray', '-']).stdout;
        assert.equal(rows.length, 2 * 720, 'same frame size');
        const row = rows.subarray(0, 720);
        const white = [...row].filter((v) => v > 128).length;
        assert.ok(Math.abs(white - 432) <= 4, `box ${white} px wide`);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
