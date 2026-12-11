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

const file = (dir) => path.join(dir, 'branding.json');

test('clips are added to the library once, read back by another copy of the app, and removed', async () => {
    const dir = tmp();
    const b = createBranding({ file: file(dir), probe });
    assert.deepEqual(b.get(), { clips: [], presets: [], active: null });
    const r = await b.addClips([touch(dir, 'intro_3.mp4'), touch(dir, 'sub_2.mp4')]);
    assert.deepEqual(r.errors, []);
    assert.equal(r.added.length, 2);
    assert.deepEqual(r.clips.map((c) => [c.name, c.duration, c.exists]), [['intro_3.mp4', 3, true], ['sub_2.mp4', 2, true]]);
    const again = await b.addClips([path.join(dir, 'intro_3.mp4')]);
    assert.equal(again.clips.length, 2, 'the same file is not added twice');
    assert.equal(again.added[0], r.added[0]);
    assert.equal(createBranding({ file: file(dir), probe }).get().clips.length, 2);
    await b.savePreset({ name: 'A', items: [{ clipId: r.added[0], place: 'before' }, { clipId: r.added[1], place: 'after' }] });
    const left = b.removeClip(r.added[0]);
    assert.deepEqual(left.clips.map((c) => c.name), ['sub_2.mp4']);
    assert.deepEqual(left.presets[0].items.map((it) => it.place), ['after'], 'gone from the preset too');
});

test('not a video, too long or missing are turned away; the others are still added', async () => {
    const dir = tmp();
    const b = createBranding({ file: file(dir), probe });
    const r = await b.addClips([touch(dir, 'notes.txt'), touch(dir, `episode_${MAX_CLIP_SECONDS + 1}.mp4`), path.join(dir, 'gone.mp4'), touch(dir, 'ok_4.mp4')]);
    assert.equal(r.errors.length, 3);
    assert.match(r.errors[0], /not a video/);
    assert.match(r.errors[1], /can be up to/);
    assert.match(r.errors[2], /not there/);
    assert.deepEqual(r.clips.map((c) => c.name), ['ok_4.mp4']);
});

test('presets: the first becomes active; saved, renamed, switched and deleted', async () => {
    const dir = tmp();
    const b = createBranding({ file: file(dir), probe });
    const [c] = (await b.addClips([touch(dir, 'logo_2.mp4')])).added;
    const a = b.savePreset({ name: 'Channel A', items: [{ clipId: c, place: 'before' }] });
    assert.equal(a.active, a.id);
    const second = b.savePreset({ name: '  Channel   B ', items: [{ clipId: c, place: 'at', at: 65.5 }] });
    assert.equal(second.active, a.id, 'a second preset does not take over');
    assert.equal(second.presets[1].name, 'Channel B');
    assert.equal(second.presets[1].items[0].at, 65.5);
    b.savePreset({ id: a.id, name: 'Main', items: [] });
    assert.equal(b.get().presets[0].name, 'Main');
    assert.equal(b.setActive(second.id).active, second.id);
    assert.equal(b.deletePreset(second.id).active, null, 'the active one deleted: none');
    assert.throws(() => b.savePreset({ name: 'x', items: [{ clipId: 'nope', place: 'before' }] }), /not in the library/);
    assert.throws(() => b.savePreset({ name: 'x', items: [{ clipId: c, place: 'at', at: 0 }] }), /time after 0:00/);
    assert.throws(() => b.savePreset({ name: 'x', items: [{ clipId: c, place: 'middle' }] }), /before, at a time, or after/);
    assert.throws(() => b.setActive('gone'), /deleted/);
});

test('what an export gets: the active preset or the one it names, in lineup order', async () => {
    const dir = tmp();
    const b = createBranding({ file: file(dir), probe });
    const [logo, intro, sub, outro, next] = (await b.addClips(['logo_1.mp4', 'intro_3.mp4', 'sub_2.mp4', 'outro_4.mp4', 'next_5.mp4'].map((n) => touch(dir, n)))).added;
    const p = (n) => path.join(dir, n);
    const main = b.savePreset({ name: 'Main', items: [
        { clipId: intro, place: 'before' }, { clipId: logo, place: 'before' },
        { clipId: sub, place: 'at', at: 600 }, { clipId: sub, place: 'at', at: 300 },
        { clipId: outro, place: 'after' }, { clipId: next, place: 'after' },
    ] });
    const other = b.savePreset({ name: 'Other', items: [{ clipId: logo, place: 'after' }] });
    let r = await b.forRender();
    assert.deepEqual(r.before, [p('intro_3.mp4'), p('logo_1.mp4')]);
    assert.deepEqual(r.inserts, [{ at: 300, path: p('sub_2.mp4') }, { at: 600, path: p('sub_2.mp4') }], 'by time');
    assert.deepEqual(r.after, [p('outro_4.mp4'), p('next_5.mp4')]);
    assert.equal(r.preset, 'Main');
    r = await b.forRender({ preset: other.id });
    assert.deepEqual([r.before, r.after], [[], [p('logo_1.mp4')]]);
    assert.equal((await b.forRender({ preset: 'deleted-one' })).preset, 'Main', 'a deleted preset: the active one');
    assert.deepEqual(await b.forRender({ preset: 'none' }), { before: [], inserts: [], after: [], logo: null, missing: [], missingLogo: null, banner: null, missingBanner: null, bannerAt: 0, preset: null });
    b.setActive(null);
    assert.equal((await b.forRender()).preset, null, 'no active preset: no clips');
    assert.equal((await b.forRender({ preset: main.id })).before.length, 2);
});

test('a tab of a joined video: before/after only at its ends, inside clips by its offset', async () => {
    const dir = tmp();
    const b = createBranding({ file: file(dir), probe });
    const [intro, sub] = (await b.addClips([touch(dir, 'intro_3.mp4'), touch(dir, 'sub_2.mp4')])).added;
    b.savePreset({ name: 'Main', items: [{ clipId: intro, place: 'before' }, { clipId: sub, place: 'at', at: 700 }] });
    // Earlier tabs of this part: two videos of 120 s and 180 s; earlier parts: 300 s.
    const prev = [touch(dir, 'tab1_120.mp4'), touch(dir, 'tab2_180.mp4')];
    const r = await b.forRender({ before: false, after: false, offset: 300, prev });
    assert.deepEqual(r.before, []);
    assert.deepEqual(r.inserts, [{ at: 100, path: path.join(dir, 'sub_2.mp4') }], '700 - (300 + 120 + 180)');
    // The first version's per-tab places still work for an export queued before presets.
    assert.deepEqual((await b.forRender('outro')).before, []);
    assert.deepEqual((await b.forRender('none')).inserts, []);
});

test('a clip that was deleted is left out and named, not an error', async () => {
    const dir = tmp();
    const b = createBranding({ file: file(dir), probe });
    const intro = touch(dir, 'intro_3.mp4');
    const [id] = (await b.addClips([intro])).added;
    b.savePreset({ name: 'Main', items: [{ clipId: id, place: 'before' }] });
    fs.unlinkSync(intro);
    const r = await b.forRender();
    assert.deepEqual(r.before, []);
    assert.deepEqual(r.missing, ['intro_3.mp4']);
    assert.equal(b.get().clips[0].exists, false);
});

test('the first version\'s intro and outro become the library and an active "Default" preset', async () => {
    const dir = tmp();
    const intro = touch(dir, 'intro_3.mp4'), outro = touch(dir, 'outro_2.mp4');
    fs.writeFileSync(file(dir), JSON.stringify({ intro, outro }));
    const b = createBranding({ file: file(dir), probe });
    const g = b.get();
    assert.deepEqual(g.clips.map((c) => c.name), ['intro_3.mp4', 'outro_2.mp4']);
    assert.equal(g.presets[0].name, 'Default');
    assert.equal(g.active, g.presets[0].id);
    assert.deepEqual(b.get().presets[0].id, g.presets[0].id, 'kept, not made again on each read');
    const r = await b.forRender();
    assert.deepEqual([r.before, r.after], [[intro], [outro]]);
});

test('a damaged settings file (e.g. zeroed by a crash) means no clips', async () => {
    const dir = tmp();
    fs.writeFileSync(file(dir), Buffer.alloc(64));
    assert.deepEqual(await createBranding({ file: file(dir), probe }).forRender(), { before: [], inserts: [], after: [], logo: null, missing: [], missingLogo: null, banner: null, missingBanner: null, bannerAt: 0, preset: null });
});

test('the clips come only from the saved setting, never from an export request', () => {
    const route = fs.readFileSync(path.join(repo, 'backend', 'routes', 'render.js'), 'utf8');
    const call = route.slice(route.indexOf('renderVideo({'));
    // Set after ...renderOpts, so a request's own clip paths are always replaced.
    assert.ok(call.indexOf('...renderOpts') < call.indexOf('introPath: null'));
    assert.ok(call.indexOf('...renderOpts') < call.indexOf('brandLineup,'));
    assert.match(call, /outroPath: null/);
});

test('Dub Whole Series: a joined video gets the before clips once, the after clips once, inside clips by offset', () => {
    const js = fs.readFileSync(path.join(repo, 'frontend', 'js', 'studio-main.js'), 'utf8');
    assert.match(js, /setIntroOutroPlaces\(i, items\);\s*seriesExports\.set\(part/);
    assert.match(js, /before: firstPart && k === 0,\s*after: lastPart && k === items\.length - 1,\s*offset,\s*prev: paths\.slice\(0, k\)/);
    // A failed tab rendered again keeps its place.
    assert.match(js, /const \{ introOutro, lineup, coverFrameStash \} = item\.config;[\s\S]{0,400}if \(coverFrameStash\) item\.config\.coverFrameStash = coverFrameStash;\s*if \(lineup\) item\.config\.lineup = lineup;/);
    // The route reads the lineup and asks the saved presets for the clips.
    const route = fs.readFileSync(path.join(repo, 'backend', 'routes', 'render.js'), 'utf8');
    assert.match(route, /branding\.forRender\(\{[\s\S]{0,400}offset: lineup\.offset,[\s\S]{0,200}prev:/);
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
        videoPath: path.join(dir, 'main.mp4'), outputPath: path.join(dir, name), duration: 6, muteOriginal: false, encoder: 'libx264', resolution: '720x1280', ...extra, // its own size, not 1080p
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
    assert.match(r.warnings.join(' '), /without "broken\.mp4"/);
});

// The picture's colour at time t (one pixel, the frame averaged): [r, g, b].
function colorAt(f, t) {
    const raw = spawnSync(FF, ['-v', 'error', '-ss', String(t), '-i', f, '-frames:v', '1', '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']).stdout;
    return [...raw.subarray(0, 3)];
}

test('a clip placed inside the video plays there: the video is cut and goes on after it', { skip: !FF && 'FFmpeg not found', timeout: 180000 }, async () => {
    const dir = tmp();
    makeClips(dir);
    const red = path.join(dir, 'outro.mp4'); // 1 s, red, no sound
    const r = await exportWith(dir, 'inside.mp4', {
        brandLineup: { before: [path.join(dir, 'intro.mp4')], inserts: [{ at: 3, path: red }, { at: 30, path: red }], after: [red] },
    });
    // 2 s intro + 3 s + 1 s red + 3 s + 1 s red; the clip at 30 s is past the 6 s video's end.
    assert.deepEqual(info(r.out), { duration: 10, size: '720x1280', fps: '25/1', frames: 250, audio: true });
    assert.match(r.warnings.join(' '), /"outro\.mp4" was not joined in: it is placed at 0:30, after the video ends/);
    // Red with black bars above and below (a landscape clip in a portrait frame).
    const isRed = ([R, G, B]) => R > 60 && G < 30 && B < 30;
    assert.ok(isRed(colorAt(r.out, 5.5)), 'the inside clip at 2 s + 3 s');
    assert.ok(!isRed(colorAt(r.out, 4.5)) && !isRed(colorAt(r.out, 6.5)), 'the video before and after it');
    assert.ok(isRed(colorAt(r.out, 9.5)), 'the after clip');
    const errs = spawnSync(FF, ['-v', 'error', '-i', r.out, '-f', 'null', '-'], { encoding: 'utf8' }).stderr.trim();
    assert.equal(errs, '', 'decodes cleanly');
});

test('a tab of a joined video says nothing about inside clips that belong to the other tabs', { skip: !FF && 'FFmpeg not found', timeout: 180000 }, async () => {
    const dir = tmp();
    makeClips(dir);
    const r = await exportWith(dir, 'tab.mp4', { brandLineup: { before: [], inserts: [{ at: 30, path: path.join(dir, 'outro.mp4') }], after: [], partOfJoin: true } });
    assert.deepEqual(r.warnings, []);
    assert.equal(info(r.out).duration, 6);
});

// ── Logo (a preset's image over the dubbed video) ──

test('a logo-only export (Dub Whole Series\' copy) gets the preset\'s logo and nothing else', async () => {
    const dir = tmp();
    const b = createBranding({ file: file(dir), probe });
    const [intro] = (await b.addClips([touch(dir, 'intro_3.mp4')])).added;
    const png = touch(dir, 'logo.png');
    const mp4 = touch(dir, 'sponsor.mp4');
    b.savePreset({ name: 'A', items: [{ clipId: intro, place: 'before' }, { clipId: intro, place: 'at', at: 30 }], logo: { path: png }, banner: { path: mp4 } });
    const full = await b.forRender({});
    assert.ok(full.before.length && full.inserts.length && full.banner && full.logo, 'the export as the preset says');
    const copy = await b.forRender({ logoOnly: true });
    assert.deepEqual([copy.before, copy.inserts, copy.after, copy.banner], [[], [], [], null]);
    assert.equal(copy.logo.path, png);
    fs.unlinkSync(png);
    assert.equal((await b.forRender({ logoOnly: true })).missingLogo, 'logo.png');
    assert.equal((await b.forRender({ logoOnly: true, preset: 'none' })).logo, null);
});

test('a preset keeps a logo: checked when set, kept when only its corner, size, opacity or distance change', async () => {
    const dir = tmp();
    const b = createBranding({ file: file(dir), probe });
    const png = touch(dir, 'logo.png');
    const a = b.savePreset({ name: 'A', items: [], logo: { path: png } });
    assert.deepEqual(a.presets[0].logo, { path: png, corner: 'tr', size: 12, opacity: 85, margin: 10, name: 'logo.png', exists: true }, 'defaults: top-right, 12 %, 85 %, 10 % from the edge');
    const moved = b.savePreset({ id: a.id, name: 'A', items: [], logo: { path: png, corner: 'bl', size: 99, opacity: 1, margin: 60 } });
    assert.deepEqual(moved.presets[0].logo, { path: png, corner: 'bl', size: 40, opacity: 10, margin: 25, name: 'logo.png', exists: true }, 'size, opacity and distance kept in range');
    assert.equal(b.savePreset({ id: a.id, name: 'A', items: [], logo: { path: png, margin: 0 } }).presets[0].logo.margin, 0, 'right in the corner is allowed');
    assert.equal(b.savePreset({ id: a.id, name: 'A', items: [], logo: { path: png, margin: null } }).presets[0].logo.margin, 10, 'no distance: the default');
    b.savePreset({ id: a.id, name: 'A', items: [], logo: { path: png, corner: 'bl', size: 40, opacity: 10 } });
    assert.equal(b.savePreset({ id: a.id, name: 'A renamed', items: [] }).presets[0].logo.corner, 'bl', 'a save without logo keeps it');
    assert.equal(createBranding({ file: file(dir), probe }).get().presets[0].logo.corner, 'bl', 'read back by another copy');
    assert.throws(() => b.savePreset({ id: a.id, name: 'A', items: [], logo: { path: touch(dir, 'notes.txt') } }), /not a PNG, JPG or WebP/);
    assert.throws(() => b.savePreset({ id: a.id, name: 'A', items: [], logo: { path: path.join(dir, 'gone.png') } }), /not there any more/);
    assert.equal(b.savePreset({ id: a.id, name: 'A', items: [], logo: null }).presets[0].logo, null, 'removed');
});

test('every export of the preset gets its logo, every tab of a joined video too; a gone image is named', async () => {
    const dir = tmp();
    const b = createBranding({ file: file(dir), probe });
    const png = touch(dir, 'mark.png');
    const a = b.savePreset({ name: 'A', items: [], logo: { path: png, corner: 'tl', size: 20, opacity: 70 } });
    assert.deepEqual((await b.forRender({})).logo, { path: png, corner: 'tl', size: 20, opacity: 70, margin: 10 });
    assert.deepEqual((await b.forRender({ preset: a.id, before: false, after: false, offset: 600 })).logo.path, png, 'a middle tab');
    assert.equal((await b.forRender({ preset: 'none' })).logo, null);
    fs.unlinkSync(png);
    const gone = await b.forRender({});
    assert.equal(gone.logo, null);
    assert.equal(gone.missingLogo, 'mark.png');
    assert.equal(b.get().presets[0].logo.exists, false);
    assert.equal(b.savePreset({ id: a.id, name: 'A', items: [], logo: { path: png, corner: 'br' } }).presets[0].logo.corner, 'br', 'the same (moved) image can still be adjusted');
});

test('the route takes the logo from the saved preset only, never from the request', () => {
    const route = fs.readFileSync(path.join(repo, 'backend', 'routes', 'render.js'), 'utf8');
    const call = route.slice(route.indexOf('renderVideo({'), route.indexOf('outputPath\n', route.indexOf('renderVideo({')));
    assert.ok(call.indexOf('...renderOpts') < call.indexOf('brandLogo,'), 'set after the request is spread in');
    assert.match(route, /const brandLogo = clips \? clips\.logo : null;/);
});

test('logo geometry: width a share of the frame, a margin from the chosen corner', () => {
    const { _logoGeometry: g } = require('../backend/render_service');
    // No distance saved (a logo from before there was one): 10 % of the shorter side.
    assert.deepEqual(g({ corner: 'tr', size: 12, opacity: 85 }, 1920, 1080), { w: 230, alpha: 0.85, x: 'main_w-overlay_w-108', y: '108' });
    assert.deepEqual(g({ corner: 'bl', size: 20, opacity: 100 }, 720, 1280), { w: 144, alpha: 1, x: '72', y: 'main_h-overlay_h-72' });
    assert.deepEqual(g({ corner: 'br', size: 12, opacity: 85, margin: 5 }, 1080, 1920), { w: 130, alpha: 0.85, x: 'main_w-overlay_w-54', y: 'main_h-overlay_h-54' });
    assert.deepEqual(g({ corner: 'tl', size: 12, opacity: 85, margin: 0 }, 1080, 1920), { w: 130, alpha: 0.85, x: '0', y: '0' }, 'right in the corner');
    const big = g({ corner: 'nope', size: 500, opacity: 0, margin: 90 }, 1000, 1000);
    assert.deepEqual([big.w, big.y], [400, '250'], 'kept in range');
});

test('a real export draws the logo in its corner on the dubbed video, not on the intro', { skip: !FF && 'FFmpeg not found', timeout: 180000 }, async () => {
    const dir = tmp();
    makeClips(dir);
    const logo = path.join(dir, 'logo.png');
    assert.equal(spawnSync(FF, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=200x100', '-frames:v', '1', logo]).status, 0);
    const r = await exportWith(dir, 'logo.mp4', {
        brandLineup: { before: [path.join(dir, 'intro.mp4')], inserts: [], after: [] },
        brandLogo: { path: logo, corner: 'tr', size: 25, opacity: 100 },
    });
    assert.deepEqual(r.warnings, []);
    assert.deepEqual(info(r.out), { duration: 8, size: '720x1280', fps: '25/1', frames: 200, audio: true }, '2 s intro + 6 s');
    // One pixel inside the logo's box (720x1280: 180 px wide, 90 tall, 72 px (10 %) from the top-right).
    const px = (f, t, x, y) => [...spawnSync(FF, ['-v', 'error', '-ss', String(t), '-i', f, '-frames:v', '1', '-vf', `crop=4:4:${x}:${y},scale=1:1`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']).stdout.subarray(0, 3)];
    const isRed = ([R, G, B]) => R > 180 && G < 60 && B < 60;
    const near = (p, q) => p.every((v, k) => Math.abs(v - q[k]) < 40);
    const main = path.join(dir, 'main.mp4');
    assert.ok(isRed(px(r.out, 5, 720 - 72 - 90, 72 + 40)), 'the logo, top-right of the dubbed video');
    assert.ok(isRed(px(r.out, 7.5, 720 - 72 - 90, 72 + 40)), 'still there at the end');
    assert.ok(near(px(r.out, 5, 72 + 40, 72 + 40), px(main, 3, 72 + 40, 72 + 40)), 'top-left is the video as it was');
    assert.ok(!isRed(px(r.out, 1, 720 - 72 - 90, 72 + 40)), 'not on the intro clip');
    const errs = spawnSync(FF, ['-v', 'error', '-i', r.out, '-f', 'null', '-'], { encoding: 'utf8' }).stderr.trim();
    assert.equal(errs, '', 'decodes cleanly');
});

test('the main preview shows the exports\' logo on the export\'s frame, with the export\'s margin', () => {
    const html = fs.readFileSync(path.join(repo, 'frontend', 'index.html'), 'utf8');
    const js = fs.readFileSync(path.join(repo, 'frontend', 'js', 'intro-outro.js'), 'utf8');
    const css = fs.readFileSync(path.join(repo, 'frontend', 'css', 'intro-outro.css'), 'utf8');
    const render = fs.readFileSync(path.join(repo, 'backend', 'render_service.js'), 'utf8');
    // In the frame box (#preview-aspect-wrapper > #video-bounds-inner), beside the Video text layer.
    const bounds = html.slice(html.indexOf('id="video-bounds-inner"'), html.indexOf('id="subtitle-overlay"'));
    assert.match(bounds, /id="free-text-layer"[\s\S]*id="preview-logo-layer"[^>]*><img id="preview-logo"/);
    // The preset exports use; shown only while a video is open, and only when the image is there.
    assert.match(js, /const p = presetOf\(data\.active\);\s*const l = p && p\.logo && p\.logo\.exists !== false \? p\.logo : null;/);
    // On the empty frame too (placed before a video is open); not on an audio-only tab.
    assert.match(js, /const show = !!l && !audioOnlyTab\(\);/);
    assert.match(js, /listeners\.add\(renderPreviewLogo\);/);
    // Margin: the preset's Distance, % of the frame's shorter side in both (cqmin in the preview,
    // Math.min(canvasW, canvasH) in the export), 10 when none is saved.
    assert.match(render, /Math\.round\(\(Math\.min\(canvasW, canvasH\) \* margin\) \/ 100\)/);
    assert.match(js, /layer\.style\.setProperty\("--logo-margin", String\(marginOf\(l\)\)\);/);
    assert.match(css, /#preview-logo-layer \{[^}]*container-type: size;[^}]*--m: calc\(var\(--logo-margin, 10\) \* 1cqmin\);/);
    assert.match(css, /\.io-logo-frame \{[^}]*--m: calc\(var\(--logo-margin, 10\) \* 1cqmin\);/);
    for (const c of ['tl', 'tr', 'bl', 'br']) assert.match(css, new RegExp(`#preview-logo-layer\\[data-corner="${c}"\\] #preview-logo \\{[^}]*var\\(--m\\)`));
    // The Distance slider in Intro & Outro, sent with the preset.
    assert.match(js, /data-logo-margin min="0" max="25"/);
    assert.match(js, /setLogo\(\{ margin: \+e\.target\.value \}, false\)/);
    assert.match(js, /opacity: l\.opacity, margin: marginOf\(l\) \}/);
});

test('Dub Whole Series "Join into one video": the joined video has the logo all through it', { skip: !FF && 'FFmpeg not found', timeout: 300000 }, async () => {
    const dir = tmp();
    makeClips(dir);
    const logo = path.join(dir, 'logo.png');
    assert.equal(spawnSync(FF, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=200x100', '-frames:v', '1', logo]).status, 0);
    const brandLogo = { path: logo, corner: 'tr', size: 25, opacity: 100 };
    // Two tabs of one part, each exported as the route does it: the first with the intro before it.
    const tab1 = await exportWith(dir, 'tab1.mp4', { brandLineup: { before: [path.join(dir, 'intro.mp4')], inserts: [], after: [], partOfJoin: true }, brandLogo });
    const tab2 = await exportWith(dir, 'tab2.mp4', { brandLineup: { before: [], inserts: [], after: [], partOfJoin: true }, brandLogo });
    // Joined the way the series joins them (POST /api/episodes/join with the tabs' videos).
    const { createEpisodeJoiner } = require('../backend/episode_joiner');
    const joiner = createEpisodeJoiner({ getFFmpegBinary: () => FF, getFFprobeBinary: () => FP, trackProcess: null, detectAvailableEncoders: async () => ({}), audioRepair: null });
    const jobId = await joiner.start({ parts: [[tab1.out, tab2.out]], partNumbers: [1], outDir: dir, seriesName: 'Series_Dubbed' });
    let st;
    for (;;) {
        await new Promise((r) => setTimeout(r, 300));
        st = joiner.status(jobId);
        if (st.status !== 'running') break;
    }
    assert.equal(st.parts[0].status, 'done', st.parts[0].error);
    const joined = st.parts[0].outPath;
    assert.equal(info(joined).duration, 14, '2 s intro + 6 s + 6 s');
    const px = (t) => [...spawnSync(FF, ['-v', 'error', '-ss', String(t), '-i', joined, '-frames:v', '1', '-vf', `crop=4:4:${720 - 72 - 90}:${72 + 40},scale=1:1`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']).stdout.subarray(0, 3)];
    const isRed = ([R, G, B]) => R > 180 && G < 60 && B < 60;
    assert.ok(!isRed(px(1)), 'not on the intro');
    for (const t of [3, 7.5, 9, 13.5]) assert.ok(isRed(px(t)), `the logo at ${t} s of the joined video`);
});
