// Sponsor banner (lib/sponsor-banner.js): a video, usually on a green background, looping over the
// whole dubbed video where the user dragged it. The export lays over a copy keyed once.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// The keyed copies go to this run's own storage, not the app's.
const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'banner-store-'));
process.env.APP_STORAGE_DIR = STORE;
process.on('exit', () => { try { fs.rmSync(STORE, { recursive: true, force: true }); } catch (e) { } });

const sb = require('../backend/lib/sponsor-banner');
const { createBranding } = require('../backend/lib/branding');

let FF = null;
try {
    FF = require('../backend/ffmpeg_env').getFFmpegBinary();
    if (spawnSync(FF, ['-version']).status !== 0) FF = null;
} catch (e) { FF = null; }
const ff = (args) => assert.equal(spawnSync(FF, ['-v', 'error', '-y', ...args]).status, 0, args.join(' '));

test('a saved banner is kept in range; its key defaults to removing green', () => {
    assert.equal(sb.cleanBanner(null), null);
    assert.equal(sb.cleanBanner({ x: 0.1 }), null, 'no file: no banner');
    assert.deepEqual(sb.cleanBanner({ path: '/b.mp4' }), { path: '/b.mp4', x: 0.05, y: 0.62, w: 0.9, opacity: 100, key: { on: true, color: '00ff00', tolerance: 80 } });
    const b = sb.cleanBanner({ path: '/b.mp4', x: -5, y: 9, w: 3, opacity: 0, key: { on: false, color: '#00B140', tolerance: 999 } });
    assert.deepEqual(b, { path: '/b.mp4', x: -0.98, y: 0.98, w: 1, opacity: 10, key: { on: false, color: '00b140', tolerance: 255 } });
    assert.equal(sb.cleanKey({ color: 'green' }).color, '00ff00', 'not a colour: the default');
});

test('its box in the export: width a share of the frame, height from its own shape, both even', () => {
    // A 1200x300 banner (4:1) at 90 % of a 1080x1920 frame.
    assert.deepEqual(sb.bannerGeometry({ path: 'b', x: 0.05, y: 0.62, w: 0.9, opacity: 90 }, 1200, 300, 1080, 1920), { w: 972, h: 244, x: 54, y: 1190, alpha: 0.9 });
    const g = sb.bannerGeometry({ path: 'b', x: 0, y: 0, w: 0.333 }, 1000, 333, 361, 641);
    assert.equal(g.w % 2, 0);
    assert.equal(g.h % 2, 0);
});

test('a key off only fits the banner; a green key removes and despills; another colour keys by distance', () => {
    assert.deepEqual(sb.bannerFilters('0:v', 'b', 100, 26, { on: false }), ['[0:v]scale=100:26,format=rgba[b]']);
    assert.ok(sb.bannerFilters('0:v', 'b', 100, 26, { on: false }, 0.5)[0].endsWith('colorchannelmixer=aa=0.5[b]'));
    const green = sb.bannerFilters('0:v', 'b', 100, 26, { color: '00b140' }).join(';');
    assert.match(green, /extractplanes/);
    assert.match(green, /\[b\]$/);
    assert.match(sb.chromaKeyFilters('i', 'o', { color: 'ff00ff' }, 't')[0], /geq=/);
});

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'banner-'));
const touch = (dir, name) => { const p = path.join(dir, name); fs.writeFileSync(p, 'x'); return p; };
const probe = async () => ({ duration: 3, videoStream: { width: 1200, height: 300 } });

test('a preset keeps a banner: checked when set, kept when only moved, sized or keyed', async () => {
    const dir = tmpDir();
    try {
        const b = createBranding({ file: path.join(dir, 'branding.json'), probe });
        const mp4 = touch(dir, 'sponsor.mp4');
        const a = b.savePreset({ name: 'A', items: [], banner: { path: mp4 } });
        assert.deepEqual(a.presets[0].banner, { path: mp4, x: 0.05, y: 0.62, w: 0.9, opacity: 100, key: { on: true, color: '00ff00', tolerance: 80 }, name: 'sponsor.mp4', exists: true });
        b.savePreset({ id: a.id, name: 'A', items: [], banner: { path: mp4, x: 0.2, y: 0.1, w: 0.5, opacity: 80, key: { color: '00b140', tolerance: 120 } } });
        const kept = b.savePreset({ id: a.id, name: 'A renamed', items: [] }).presets[0].banner;
        assert.deepEqual([kept.x, kept.y, kept.w, kept.opacity, kept.key.color, kept.key.tolerance], [0.2, 0.1, 0.5, 80, '00b140', 120], 'a save without banner keeps it');
        assert.throws(() => b.savePreset({ id: a.id, name: 'A', items: [], banner: { path: touch(dir, 'notes.txt') } }), /not an MP4/);
        assert.throws(() => b.savePreset({ id: a.id, name: 'A', items: [], banner: { path: path.join(dir, 'gone.mp4') } }), /not there any more/);
        assert.equal(b.savePreset({ id: a.id, name: 'A', items: [], banner: null }).presets[0].banner, null, 'taken off');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('every export of the preset gets the banner, with where its tab starts in a joined video', async () => {
    const dir = tmpDir();
    try {
        const lengths = { 'tab1.mp4': 100, 'tab2.mp4': 50 };
        const b = createBranding({ file: path.join(dir, 'branding.json'), probe: async (p) => ({ duration: lengths[path.basename(p)] || 3, videoStream: { width: 1, height: 1 } }) });
        const mp4 = touch(dir, 'sponsor.mp4');
        b.savePreset({ name: 'A', items: [], banner: { path: mp4, x: 0.1 } });
        const r = await b.forRender({});
        assert.equal(r.banner.path, mp4);
        assert.equal(r.banner.x, 0.1);
        assert.equal(r.bannerAt, 0);
        const third = await b.forRender({ before: false, prev: [touch(dir, 'tab1.mp4'), touch(dir, 'tab2.mp4')] });
        assert.equal(third.bannerAt, 150, 'the third tab starts 150 s into the joined video');
        fs.unlinkSync(mp4);
        const gone = await b.forRender({});
        assert.equal(gone.banner, null);
        assert.equal(gone.missingBanner, 'sponsor.mp4');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// ── With FFmpeg: the green found, a keyed copy made once, and a real export ──
function greenBanner(dir) {
    // 400x100 green screen with a red box in its middle (100x50 at 150,25).
    const p = path.join(dir, 'sponsor.mp4');
    ff(['-f', 'lavfi', '-i', 'color=c=0x00b140:s=400x100:r=25:d=2', '-vf', 'drawbox=x=150:y=25:w=100:h=50:color=red:t=fill',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', p]);
    return p;
}

test('the banner\'s green is found from its border', { skip: !FF && 'FFmpeg not found' }, async () => {
    const dir = tmpDir();
    try {
        const k = await sb.detectKeyColor(FF, greenBanner(dir), 2);
        assert.equal(k.keyable, true);
        const [r, g, bl] = [0, 2, 4].map((i) => parseInt(k.color.slice(i, i + 2), 16));
        assert.ok(g > 150 && r < 40 && bl < 100, `found #${k.color}`);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('the keyed copy is made once and reused', { skip: !FF && 'FFmpeg not found' }, async () => {
    const dir = tmpDir();
    try {
        const src = greenBanner(dir);
        const o = { ffmpeg: FF, dir: path.join(dir, 'cache'), src, w: 200, h: 50, key: { color: '00b140' }, alpha: 1 };
        const [a, b] = await Promise.all([sb.prepareForRender(o), sb.prepareForRender(o)]);
        assert.equal(a, b, 'two tabs at once share one copy');
        const made = fs.statSync(a).mtimeMs;
        assert.equal(await sb.prepareForRender(o), a);
        assert.equal(fs.readdirSync(o.dir).length, 1, 'no temp files left');
        assert.notEqual(await sb.prepareForRender({ ...o, key: { color: '00b140', tolerance: 200 } }), a, 'another key: another copy');
        assert.ok(fs.statSync(a).mtimeMs >= made);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

for (const [how, extra] of [['', {}], [', mirrored, colours changed, subtitles blurred (it hung until 2027-01-01)', { isFlippedH: true, colorAdjustments: { contrast: 101 }, textBlurs: [{ start: 0.2, end: 1.2, x: 20, y: 90, w: 60, h: 6 }] }]]) test(`an export lays the banner over the whole video: green gone, where it was put, to the last frame${how}`, { skip: !FF && 'FFmpeg not found', timeout: 180000 }, async () => {
    const dir = tmpDir();
    try {
        const banner = greenBanner(dir);
        // 360x640 blue, 5 s (the 2 s banner loops in it).
        const src = path.join(dir, 'movie.mp4');
        ff(['-f', 'lavfi', '-i', 'color=c=0x2040a0:s=360x640:r=25:d=5', '-f', 'lavfi', '-i', 'sine=f=440:d=5',
            '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', src]);
        const { renderVideo } = require('../backend/render_service');
        const out = await new Promise((resolve, reject) => renderVideo({
            videoPath: src, outputPath: path.join(dir, 'out.mp4'), duration: 5, muteOriginal: false, encoder: 'libx264',
            resolution: '360x640', videoWidth: 360, videoHeight: 640, // its own size, not 1080p
            // 80 % wide (288x72) at 36,400: the red box lands at 144..252 x 418..454.
            ...extra,
            brandBanner: { path: banner, x: 0.1, y: 0.625, w: 0.8, opacity: 100, key: { on: true, color: '00b140', tolerance: 80 }, at: 0 },
        }, () => { }, (o) => resolve(o), reject));
        const len = parseFloat(spawnSync(require('../backend/ffmpeg_env').getFFprobeBinary(), ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', out], { encoding: 'utf8' }).stdout);
        assert.ok(Math.abs(len - 5) < 0.2, `the export is the video's length (${len} s), not the banner's or endless`);
        for (const at of ['1', '4.5']) {
            const px = spawnSync(FF, ['-v', 'error', '-ss', at, '-i', out, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']).stdout;
            const rgb = (x, y) => [...px.subarray((y * 360 + x) * 3, (y * 360 + x) * 3 + 3)];
            const [r, g] = rgb(198, 436);
            assert.ok(r > 180 && g < 80, `red box where it was put at ${at} s: ${rgb(198, 436)}`);
            const bg = rgb(60, 410); // inside the banner's box, on its green
            assert.ok(bg[2] > 120 && bg[1] < 110, `the green is gone (the movie's blue shows) at ${at} s: ${bg}`);
            const outside = rgb(180, 100);
            assert.ok(outside[2] > 120, `the rest of the picture untouched: ${outside}`);
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// ── MOV banners: a green screen in a MOV, and a MOV with its own transparency (ProRes 4444) ──
function transparentMov(dir) {
    // 400x100, clear, a red box in its middle (100x50 at 150,25).
    const p = path.join(dir, 'sponsor_alpha.mov');
    ff(['-f', 'lavfi', '-i', 'color=c=black@0.0:s=400x100:r=25:d=2,format=rgba', '-vf', 'drawbox=x=150:y=25:w=100:h=50:color=red:t=fill:replace=1',
        '-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le', p]);
    return p;
}
async function exportWith(dir, bannerPath, key) {
    const src = path.join(dir, 'movie.mp4');
    if (!fs.existsSync(src)) {
        ff(['-f', 'lavfi', '-i', 'color=c=0x2040a0:s=360x640:r=25:d=3', '-f', 'lavfi', '-i', 'sine=f=440:d=3',
            '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', src]);
    }
    const { renderVideo } = require('../backend/render_service');
    const out = await new Promise((resolve, reject) => renderVideo({
        videoPath: src, outputPath: path.join(dir, `out_${Date.now()}.mp4`), duration: 3, muteOriginal: false, encoder: 'libx264',
        resolution: '360x640', videoWidth: 360, videoHeight: 640, // its own size, not 1080p
        brandBanner: { path: bannerPath, x: 0.1, y: 0.625, w: 0.8, opacity: 100, key, at: 0 },
    }, () => { }, (o) => resolve(o), reject));
    const px = spawnSync(FF, ['-v', 'error', '-ss', '1.5', '-i', out, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']).stdout;
    return (x, y) => [...px.subarray((y * 360 + x) * 3, (y * 360 + x) * 3 + 3)];
}

test('a transparent MOV is seen as transparent: nothing to take out, its clear border not read as black', { skip: !FF && 'FFmpeg not found' }, async () => {
    const dir = tmpDir();
    try {
        const b = createBranding({ file: path.join(dir, 'b.json'), probe: require('../backend/render_service').probeMediaFile, ffmpeg: () => FF, bannerDir: path.join(dir, 'cache') });
        const info = await b.inspectBanner(transparentMov(dir));
        assert.equal(info.transparent, true);
        assert.equal(info.keyable, false, 'not mistaken for a black screen');
        const green = path.join(dir, 'green.mov');
        ff(['-f', 'lavfi', '-i', 'color=c=0x00b140:s=400x100:r=25:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', green]);
        const g = await b.inspectBanner(green);
        assert.deepEqual([g.transparent, g.keyable], [false, true], 'a green MOV: its green found');
        // The preview is made with the key off too (the page can't play ProRes), keeping the transparency.
        const prev = await b.bannerPreview(info.path, { on: false });
        assert.match(prev.file, /\.webm$/);
        const tags = spawnSync(require('../backend/ffmpeg_env').getFFprobeBinary(), ['-v', 'error', '-show_entries', 'stream_tags=alpha_mode', '-of', 'csv=p=0', prev.file], { encoding: 'utf8' }).stdout.trim();
        assert.equal(tags, '1', 'the preview has its transparency');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('an export with a transparent MOV: its own transparency kept, with the key off or on', { skip: !FF && 'FFmpeg not found', timeout: 180000 }, async () => {
    const dir = tmpDir();
    try {
        const mov = transparentMov(dir);
        for (const key of [{ on: false }, { on: true, color: '00ff00' }]) {
            const rgb = await exportWith(dir, mov, key);
            const [r, g] = rgb(198, 436);
            assert.ok(r > 180 && g < 80, `red box where it was put (key ${key.on}): ${rgb(198, 436)}`);
            const clear = rgb(60, 410);
            assert.ok(clear[2] > 120 && clear[0] < 100, `the clear part shows the movie (key ${key.on}): ${clear}`);
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('an export with a green-screen MOV: the green taken out', { skip: !FF && 'FFmpeg not found', timeout: 180000 }, async () => {
    const dir = tmpDir();
    try {
        const mov = path.join(dir, 'sponsor.mov');
        ff(['-f', 'lavfi', '-i', 'color=c=0x00b140:s=400x100:r=25:d=2', '-vf', 'drawbox=x=150:y=25:w=100:h=50:color=red:t=fill', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', mov]);
        const rgb = await exportWith(dir, mov, { on: true, color: '00b140' });
        assert.ok(rgb(198, 436)[0] > 180, `red box: ${rgb(198, 436)}`);
        const bg = rgb(60, 410);
        assert.ok(bg[2] > 120 && bg[1] < 110, `green gone: ${bg}`);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// ── Sponsor clips spread over a Dub Whole Series full video (lib/branding.js sponsorTimes) ──
const { sponsorTimes } = require('../backend/lib/branding');

test('sponsor places by the movie\'s length: under 2 h 3, 2-3 h 4, over 3 h 5; the last after the movie', () => {
    const mins = (total) => sponsorTimes(total).map((t) => (t.end ? 'end' : t.at / 60));
    assert.deepEqual(mins(90 * 60), [30, 60, 'end']);
    assert.deepEqual(mins(119 * 60), [119 / 3, 238 / 3, 'end']);
    assert.deepEqual(mins(120 * 60), [30, 60, 90, 'end'], 'your example: 2 hours');
    assert.deepEqual(mins(180 * 60), [45, 90, 135, 'end'], 'exactly 3 hours: still 4');
    assert.deepEqual(mins(200 * 60), [40, 80, 120, 160, 'end']);
    assert.deepEqual(sponsorTimes(0), []);
    assert.deepEqual(sponsorTimes(undefined), []);
});

test('a joined series\' tabs get the sponsors in their own time; sponsor k takes place k, a place without one is left out', async () => {
    const dir = tmpDir();
    try {
        const lengths = { 'tab1.mp4': 3600, 'tab2.mp4': 3600 };
        const b = createBranding({ file: path.join(dir, 'branding.json'), probe: async (p) => ({ duration: lengths[path.basename(p)] || 20, videoStream: { width: 1080, height: 1920 } }) });
        const ads = (await b.addClips(['ad1.mp4', 'ad2.mp4', 'ad3.mp4'].map((n) => touch(dir, n)))).added;
        const outro = (await b.addClips([touch(dir, 'outro.mp4')])).added[0];
        const png = touch(dir, 'logo.png');
        b.savePreset({ name: 'A', items: [{ clipId: outro, place: 'after' }], sponsors: ads, logo: { path: png } });
        const total = 2 * 3600 + 1800; // 2 h 30: 4 places, at 37:30, 1:15:00, 1:52:30 and the end
        const name = (p) => path.basename(p);
        // Tab 1 (0 - 1 h): only the first sponsor is in it.
        const t1 = await b.forRender({ sponsorTotal: total, after: false });
        assert.deepEqual(t1.inserts.map((i) => [i.at, name(i.path)]).filter((i) => i[0] >= 0 && i[0] < 3600), [[2250, 'ad1.mp4']]);
        assert.deepEqual(t1.after, [], 'not the last tab: no after clips');
        // The last tab (from 2 h): the third sponsor at 1:52:30 is in the tab before; the 4th place has no sponsor.
        const t3 = await b.forRender({ sponsorTotal: total, before: false, prev: [touch(dir, 'tab1.mp4'), touch(dir, 'tab2.mp4')] });
        assert.deepEqual(t3.inserts.map((i) => [i.at, name(i.path)]), [[2250 - 7200, 'ad1.mp4'], [4500 - 7200, 'ad2.mp4'], [6750 - 7200, 'ad3.mp4']], 'all before this tab (the render leaves them out)');
        assert.deepEqual(t3.after.map(name), ['outro.mp4'], 'only 3 sponsors for 4 places: nothing after the movie but the outro');
        // A 4th sponsor: it plays after the movie, before the outro.
        const ad4 = (await b.addClips([touch(dir, 'ad4.mp4')])).added[0];
        b.savePreset({ id: b.get().presets[0].id, name: 'A', items: [{ clipId: outro, place: 'after' }], sponsors: [...ads, ad4] });
        assert.deepEqual((await b.forRender({ sponsorTotal: total })).after.map(name), ['ad4.mp4', 'outro.mp4']);
        // Not a whole-series video, or its logo-only copy: no sponsors.
        assert.deepEqual((await b.forRender({})).inserts, []);
        const copy = await b.forRender({ sponsorTotal: total, logoOnly: true });
        assert.deepEqual([copy.inserts, copy.after], [[], []]);
        // A sponsor taken out of the library goes from the list too.
        b.removeClip(ads[1]);
        assert.deepEqual(b.get().presets[0].sponsors, [ads[0], ads[2], ad4]);
        assert.throws(() => b.savePreset({ id: b.get().presets[0].id, name: 'A', items: [], sponsors: ['nope'] }), /not in the library/);
        assert.throws(() => b.savePreset({ id: b.get().presets[0].id, name: 'A', items: [], sponsors: [ads[0], ads[0], ads[0], ads[0], ads[0], ads[0]] }), /up to 5 sponsors/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('a sponsor clip inside the movie or after it gets no banner and no logo; the movie around it has both', { skip: !FF && 'FFmpeg not found', timeout: 180000 }, async () => {
    const dir = tmpDir();
    try {
        const banner = greenBanner(dir);
        const logo = path.join(dir, 'logo.png');
        ff(['-f', 'lavfi', '-i', 'color=c=yellow:s=100x100', '-frames:v', '1', logo]);
        // A 2 s grey sponsor, at 2 s of a 4 s blue movie.
        const ad = path.join(dir, 'ad.mp4');
        ff(['-f', 'lavfi', '-i', 'color=c=0x808080:s=360x640:r=25:d=2', '-f', 'lavfi', '-i', 'sine=f=880:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', ad]);
        const src = path.join(dir, 'movie.mp4');
        ff(['-f', 'lavfi', '-i', 'color=c=0x2040a0:s=360x640:r=25:d=4', '-f', 'lavfi', '-i', 'sine=f=440:d=4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', src]);
        const { renderVideo } = require('../backend/render_service');
        const out = await new Promise((resolve, reject) => renderVideo({
            videoPath: src, outputPath: path.join(dir, 'out.mp4'), duration: 4, muteOriginal: false, encoder: 'libx264', resolution: '360x640', videoWidth: 360, videoHeight: 640, // its own size, not 1080p
            brandLineup: { before: [], inserts: [{ at: 2, path: ad }], after: [ad] }, // as the full movie's sponsors 1 and 3
            brandLogo: { path: logo, corner: 'tr', size: 20, opacity: 100, margin: 0 },
            brandBanner: { path: banner, x: 0.1, y: 0.625, w: 0.8, opacity: 100, key: { on: true, color: '00b140' }, at: 0 },
        }, () => { }, (o) => resolve(o), reject));
        const frame = (at) => {
            const px = spawnSync(FF, ['-v', 'error', '-ss', String(at), '-i', out, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']).stdout;
            return (x, y) => [...px.subarray((y * 360 + x) * 3, (y * 360 + x) * 3 + 3)];
        };
        // 0-2 s movie, 2-4 s sponsor, 4-6 s movie, 6-8 s the sponsor after the movie.
        const movie = frame(1), sponsor = frame(3), after = frame(5), end = frame(7);
        for (const [f, when] of [[movie, 'before the sponsor'], [after, 'after it']]) {
            assert.ok(f(198, 436)[0] > 180 && f(198, 436)[1] < 80, `banner on the movie ${when}: ${f(198, 436)}`);
            assert.ok(f(340, 20)[0] > 180 && f(340, 20)[1] > 180, `logo on the movie ${when}: ${f(340, 20)}`);
        }
        const grey = (v) => v.every((c) => Math.abs(c - 128) < 25);
        for (const [f, which] of [[sponsor, 'inside the movie'], [end, 'after the movie']]) {
            assert.ok(grey(f(198, 436)), `no banner on the sponsor ${which}: ${f(198, 436)}`);
            assert.ok(grey(f(340, 20)), `no logo on the sponsor ${which}: ${f(340, 20)}`);
            assert.ok(grey(f(180, 320)) && grey(f(20, 620)), `the sponsor ${which} is all its own picture`);
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
