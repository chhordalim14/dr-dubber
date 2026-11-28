// Intro & Outro (Export Settings): the saved clips (lib/branding.js), which clips an export gets,
// and real exports with them joined in (FFmpeg; skipped when it isn't there).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const { createBranding, MAX_CLIP_SECONDS } = require('../backend/lib/branding');

const repo = path.join(__dirname, '..');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'branding-'));
const touch = (dir, name) => { const p = path.join(dir, name); fs.writeFileSync(p, 'x'); return p; };
// Stand-in probe: a file named *.mp4 is a video of the length in its name (intro_3.mp4 = 3 s).
const probe = async (p) => {
    if (!/\.mp4$/.test(p)) return { videoStream: null, duration: 5 };
    const m = path.basename(p).match(/_(\d+)\.mp4$/);
    return { videoStream: { codec_name: 'h264' }, duration: m ? +m[1] : 3, hasAudio: true };
};

test('a clip is saved, read back and cleared; nothing set means no clips', async () => {
    const dir = tmp();
    const b = createBranding({ file: path.join(dir, 'branding.json'), probe });
    assert.deepEqual(b.get(), { intro: null, outro: null });
    assert.deepEqual(b.forRender(), { introPath: null, outroPath: null, missing: [] });
    const intro = touch(dir, 'intro_3.mp4');
    const r = await b.set('intro', intro);
    assert.equal(r.intro.name, 'intro_3.mp4');
    assert.equal(r.intro.exists, true);
    assert.equal(b.forRender().introPath, intro);
    // Another copy of the app reads the same file.
    assert.equal(createBranding({ file: path.join(dir, 'branding.json'), probe }).get().intro.path, intro);
    await b.set('intro', null);
    assert.equal(b.get().intro, null);
});

test('which clips an export gets: both, intro, outro, none', async () => {
    const dir = tmp();
    const b = createBranding({ file: path.join(dir, 'branding.json'), probe });
    const intro = touch(dir, 'intro_3.mp4'), outro = touch(dir, 'outro_2.mp4');
    await b.set('intro', intro);
    await b.set('outro', outro);
    const pick = (w) => { const r = b.forRender(w); return [r.introPath && 'intro', r.outroPath && 'outro'].filter(Boolean).join('+') || 'none'; };
    assert.equal(pick(undefined), 'intro+outro');
    assert.equal(pick('both'), 'intro+outro');
    assert.equal(pick('intro'), 'intro');
    assert.equal(pick('outro'), 'outro');
    assert.equal(pick('none'), 'none');
    assert.equal(pick('anything else'), 'intro+outro');
});

test('a clip that was deleted is left out and named, not an error', async () => {
    const dir = tmp();
    const b = createBranding({ file: path.join(dir, 'branding.json'), probe });
    const intro = touch(dir, 'intro_3.mp4');
    await b.set('intro', intro);
    fs.unlinkSync(intro);
    const r = b.forRender();
    assert.equal(r.introPath, null);
    assert.deepEqual(r.missing, ['intro (intro_3.mp4)']);
    assert.equal(b.get().intro.exists, false);
});

test('not a video, too long, missing file or unknown slot are turned away', async () => {
    const dir = tmp();
    const b = createBranding({ file: path.join(dir, 'branding.json'), probe });
    await assert.rejects(b.set('intro', touch(dir, 'notes.txt')), /not a video/);
    await assert.rejects(b.set('outro', touch(dir, `episode_${MAX_CLIP_SECONDS + 1}.mp4`)), /can be up to/);
    await assert.rejects(b.set('intro', path.join(dir, 'gone.mp4')), /not there/);
    await assert.rejects(b.set('logo', touch(dir, 'a_3.mp4')), /Unknown slot/);
    assert.deepEqual(b.get(), { intro: null, outro: null }, 'nothing saved');
});

test('a damaged settings file (e.g. zeroed by a crash) means no clips', () => {
    const dir = tmp();
    const file = path.join(dir, 'branding.json');
    fs.writeFileSync(file, Buffer.alloc(64));
    assert.deepEqual(createBranding({ file, probe }).forRender(), { introPath: null, outroPath: null, missing: [] });
});

test('the clips come only from the saved setting, never from an export request', () => {
    const route = fs.readFileSync(path.join(repo, 'backend', 'routes', 'render.js'), 'utf8');
    const call = route.slice(route.indexOf('renderVideo({'));
    // Set after ...renderOpts, so a request's own introPath/outroPath is always replaced.
    assert.ok(call.indexOf('...renderOpts') < call.indexOf('introPath: clips.introPath'));
    assert.match(call, /outroPath: clips\.outroPath/);
});

test('Dub Whole Series: joined tabs get the intro on the first and the outro on the last only', () => {
    const js = fs.readFileSync(path.join(repo, 'frontend', 'js', 'studio-main.js'), 'utf8');
    assert.match(js, /setIntroOutroPlaces\(i, items\);\s*seriesExports\.set\(part/);
    assert.match(js, /it\.config\.introOutro = intro && outro \? "both" : intro \? "intro" : outro \? "outro" : "none";/);
    // A failed tab rendered again keeps its place.
    assert.match(js, /const introOutro = item\.config\.introOutro;[\s\S]{0,300}if \(introOutro\) item\.config\.introOutro = introOutro;/);
});

// ── Real exports (FFmpeg) ──
let FF = null, FP = null;
try {
    const env = require('../backend/ffmpeg_env');
    FF = env.getFFmpegBinary(); FP = env.getFFprobeBinary();
    if (spawnSync(FF, ['-version']).status !== 0) FF = null;
} catch (e) { FF = null; }

function makeClips(dir) {
    const run = (args) => assert.equal(spawnSync(FF, ['-v', 'error', '-y', ...args]).status, 0);
    // Main: vertical 720x1280 at 25 fps with sound; intro: landscape 640x480 at 30 fps with a tone;
    // outro: 1920x1080 at 24 fps without sound.
    run(['-f', 'lavfi', '-i', 'testsrc2=s=720x1280:r=25:d=6', '-f', 'lavfi', '-i', 'sine=f=440:d=6', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path.join(dir, 'main.mp4')]);
    run(['-f', 'lavfi', '-i', 'testsrc2=s=640x480:r=30:d=2', '-f', 'lavfi', '-i', 'sine=f=880:d=2:sample_rate=48000', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path.join(dir, 'intro.mp4')]);
    run(['-f', 'lavfi', '-i', 'color=c=red:s=1920x1080:r=24:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(dir, 'outro.mp4')]);
}
function info(f) {
    const j = JSON.parse(execFileSync(FP, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', f]).toString());
    const v = j.streams.find((s) => s.codec_type === 'video');
    // r_frame_rate, not avg_frame_rate: ffprobe divides the frames by the last frame's start, so a
    // steady 25 fps file sometimes reads 5625/224 (225 frames / 8.96 s). The frame count is checked too.
    return { duration: +(+j.format.duration).toFixed(1), size: `${v.width}x${v.height}`, fps: v.r_frame_rate, frames: +v.nb_frames, audio: j.streams.some((s) => s.codec_type === 'audio') };
}
function exportWith(dir, name, extra) {
    const { renderVideo } = require('../backend/render_service');
    return new Promise((resolve, reject) => renderVideo({
        videoPath: path.join(dir, 'main.mp4'), outputPath: path.join(dir, name), duration: 6, muteOriginal: false, encoder: 'libx264', ...extra,
    }, () => { }, (out, i) => resolve({ out, warnings: (i && i.warnings) || [] }), reject));
}

test('an export gets the intro and outro fitted to its frame, length and frame rate', { skip: !FF && 'FFmpeg not found', timeout: 180000 }, async () => {
    const dir = tmp();
    makeClips(dir);
    const r = await exportWith(dir, 'both.mp4', { introPath: path.join(dir, 'intro.mp4'), outroPath: path.join(dir, 'outro.mp4') });
    assert.deepEqual(r.warnings, []);
    assert.deepEqual(info(r.out), { duration: 9, size: '720x1280', fps: '25/1', frames: 225, audio: true }, '2 s intro + 6 s + 1 s outro, every frame at 25 fps');
    const errs = spawnSync(FF, ['-v', 'error', '-i', r.out, '-f', 'null', '-'], { encoding: 'utf8' }).stderr.trim();
    assert.equal(errs, '', 'decodes cleanly');
});

test('a clip that cannot be read is left out with a note, and the export still comes out', { skip: !FF && 'FFmpeg not found', timeout: 180000 }, async () => {
    const dir = tmp();
    makeClips(dir);
    const bad = path.join(dir, 'broken.mp4');
    fs.writeFileSync(bad, 'not a video');
    const r = await exportWith(dir, 'broken.mp4.out.mp4', { introPath: bad, outroPath: path.join(dir, 'outro.mp4') });
    assert.equal(info(r.out).duration, 7, '6 s + 1 s outro');
    assert.match(r.warnings.join(' '), /without the intro/);
});
