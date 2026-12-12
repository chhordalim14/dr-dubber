// Dub Whole Series' logo-only full video over 4 GB: split into pieces under the limit, beside it,
// cut where an episode starts, the big file deleted once the pieces are checked. Real FFmpeg on a
// small file, with a small limit standing in for 4 GB.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createVideoSplitter, SIZE_LIMIT_BYTES } = require('../backend/video_splitter');

let FF = null, FP = null;
try {
    FF = require('../backend/ffmpeg_env').getFFmpegBinary();
    FP = require('../backend/ffmpeg_env').getFFprobeBinary();
    if (spawnSync(FF, ['-version']).status !== 0 || spawnSync(FP, ['-version']).status !== 0) FF = null;
} catch (e) { FF = null; }
const skip = !FF && 'FFmpeg not found';

const splitter = () => createVideoSplitter({ getFFmpegBinary: () => FF, getFFprobeBinary: () => FP, trackProcess: null });
const waitJob = async (s, id) => { for (;;) { await new Promise((r) => setTimeout(r, 100)); const st = s.status(id); if (st.status !== 'running') return st; } };
const duration = (f) => parseFloat(spawnSync(FP, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f], { encoding: 'utf8' }).stdout);

// A joined "full video": four 2:30 episodes (a keyframe every second, as joined episodes start on
// one), and the joiner's list of where each starts.
function makeFull(dir, name = 'Show_logo') {
    const file = path.join(dir, `${name}.mp4`);
    const r = spawnSync(FF, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=160x120:r=25:d=600', '-f', 'lavfi', '-i', 'sine=f=440:d=600',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-c:a', 'aac', '-shortest', file]);
    assert.equal(r.status, 0, String(r.stderr));
    fs.writeFileSync(path.join(dir, `${name}_episodes.txt`), '00:00:00 EP1\n00:02:30 EP2\n00:05:00 EP3\n00:07:30 EP4\n');
    return file;
}

test('the limit is 4,000,000,000 bytes: under 4 GB and under 4 GiB', () => {
    assert.equal(SIZE_LIMIT_BYTES, 4e9);
    assert.ok(SIZE_LIMIT_BYTES < 4 * 1024 ** 3);
});

test('over the limit: pieces under it, cut at episode starts, nothing lost, the big file deleted', { skip, timeout: 120000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drdub-undersize-'));
    try {
        const file = makeFull(dir);
        const size = fs.statSync(file).size;
        const s = splitter();
        // A limit of 60% of the file: 2 pieces aimed at 90% of it would not do (each ~50%... cut at
        // an episode start, 5:00/5:00), so this also shows the count comes from the size.
        const id = await s.startUnderSize({ file, maxBytes: Math.round(size * 0.6), deleteOriginal: true });
        const st = await waitJob(s, id);
        assert.equal(st.status, 'done', st.error);
        assert.equal(st.unsplit, false);
        assert.equal(st.originalDeleted, true);
        assert.ok(!fs.existsSync(file), 'the big file is gone');
        assert.deepEqual(st.parts.map((p) => path.basename(p.outPath)), ['Show_logo_part01.mp4', 'Show_logo_part02.mp4']);
        assert.ok(st.parts.every((p) => p.size > 0 && p.size < size * 0.6), st.parts.map((p) => p.size).join(', '));
        // Cut where EP3 starts (5:00): the middle of the video.
        assert.ok(Math.abs(duration(st.parts[0].outPath) - 300) < 0.2, `first piece ${duration(st.parts[0].outPath)} s`);
        const total = st.parts.reduce((t, p) => t + duration(p.outPath), 0);
        assert.ok(Math.abs(total - 600) < 0.3, `pieces ${total} s`);
        assert.equal(st.episodeCuts, 1);
        assert.ok(!fs.existsSync(path.join(dir, 'Show_logo_parts.txt')), 'no "dub each part" note: these are finished videos');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the piece count follows the size: a limit of a third gives at least 4 pieces at episode starts', { skip, timeout: 120000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drdub-undersize-'));
    try {
        const file = makeFull(dir);
        const size = fs.statSync(file).size;
        const s = splitter();
        const id = await s.startUnderSize({ file, maxBytes: Math.round(size * 0.34), deleteOriginal: false });
        const st = await waitJob(s, id);
        assert.equal(st.status, 'done', st.error);
        assert.equal(st.parts.length, 4); // ceil(1 / (0.34 * 0.9)) = 4: one per episode
        assert.ok(st.parts.every((p) => p.size < size * 0.34));
        assert.ok(st.parts.every((p) => Math.abs(duration(p.outPath) - 150) < 0.2));
        assert.equal(st.originalDeleted, false);
        assert.ok(fs.existsSync(file), 'kept when not asked to delete it');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('under the limit: left alone, one file', { skip, timeout: 60000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drdub-undersize-'));
    try {
        const file = makeFull(dir);
        const s = splitter();
        const st = await waitJob(s, await s.startUnderSize({ file, deleteOriginal: true })); // the real 4 GB limit
        assert.equal(st.status, 'done');
        assert.equal(st.unsplit, true);
        assert.deepEqual(st.parts, []);
        assert.ok(fs.existsSync(file));
        assert.deepEqual(fs.readdirSync(dir).sort(), ['Show_logo.mp4', 'Show_logo_episodes.txt']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('not enough disk space for the pieces: said, and the big file kept', { skip, timeout: 60000 }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drdub-undersize-'));
    try {
        const file = makeFull(dir);
        const size = fs.statSync(file).size;
        t.mock.method(fs, 'statfsSync', () => ({ bavail: 1, bsize: 4096 }));
        const s = splitter();
        const st = await waitJob(s, await s.startUnderSize({ file, maxBytes: Math.round(size * 0.6), deleteOriginal: true }));
        assert.equal(st.status, 'error');
        assert.match(st.error, /^not enough free disk space - splitting needs about [\d.]+ GB free, 0\.0 GB is$/);
        assert.ok(fs.existsSync(file));
        assert.ok(!fs.readdirSync(dir).some((n) => /_part\d+/.test(n)), 'no pieces written');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('stopped while splitting: the pieces go, the big file stays', { skip, timeout: 60000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drdub-undersize-'));
    try {
        const file = makeFull(dir);
        const size = fs.statSync(file).size;
        const s = splitter();
        const id = await s.startUnderSize({ file, maxBytes: Math.round(size * 0.6), deleteOriginal: true });
        s.cancel(id);
        const st = await waitJob(s, id);
        assert.equal(st.status, 'cancelled');
        assert.ok(fs.existsSync(file));
        assert.ok(!fs.readdirSync(dir).some((n) => /_part\d+/.test(n)));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// Only the logo-only full video is ever split: the main full video (banner + sponsors) stays one file.
test('the server splits only a logo-only full video, whatever the page sends', () => {
    const { isLogoOnlyVideo } = require('../backend/routes/split');
    for (const f of ['D:\\out\\Show_Dubbed_full_logo.mp4', '/out/Show_Dubbed_full_logo.mp4', '/out/ស្នេហ៍_logo.mp4', '/out/T_LOGO.MOV']) assert.equal(isLogoOnlyVideo(f), true, f);
    for (const f of ['/out/Show_Dubbed_full.mp4', '/out/ស្នេហ៍.mp4', '/out/Show_logo_part01.mp4', '/out/Show_01_logo.txt', '/out/logo.mp4', '', null]) assert.equal(isLogoOnlyVideo(f), false, String(f));
});

test('the series asks to split the logo-only full video, never the main full video', async () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'js', 'studio-main.js'), 'utf8');
    const a = src.indexOf('      async function splitLogoCopy() {'), b = src.indexOf('      function stopLogoSplit() {');
    assert.ok(a > 0 && b > a, 'splitLogoCopy found in studio-main.js');
    // firstFrame: the "Also as the video's first frame" setting; firstFrameFails: that step fails.
    const run = async (plan, { firstFrame = false, firstFrameFails = false } = {}) => {
        const sent = [];
        const env = {
            plan, sent, handsFree: () => true, titleRenaming: null, API: 'api', sleep: async () => { },
            setLabel: () => { }, render: () => { }, savePlan: () => { }, showToast: () => { },
            localStorage: { getItem: (k) => (k === 'aiDubberCoverFirstFrame' ? (firstFrame ? '1' : '0') : null) },
            window: { seriesCover: {
                embedFor: async (folder, video) => { sent.push({ url: 'cover', file: video }); return 1000; },
                firstFrameFor: async (folder, video) => { sent.push({ url: 'first', file: video }); if (firstFrameFails) throw new Error('other picture settings'); return { ms: 900, attached: true }; },
            } },
            postJson: async (url, body) => { sent.push({ url, ...body }); return { success: true, jobId: 'j' }; },
            getJson: async () => ({ success: true, status: 'done', unsplit: false, size: 6e9, parts: [{ outPath: '/out/x_part01.mp4', size: 3e9 }, { outPath: '/out/x_part02.mp4', size: 3e9 }] }),
        };
        const fn = new Function(...Object.keys(env), `${src.slice(a, b)}\nreturn splitLogoCopy();`);
        await fn(...Object.values(env));
        return sent;
    };
    const plan = { fullMerged: '/out/Show_Dubbed_full.mp4', fullMergedLogo: '/out/Show_Dubbed_full_logo.mp4', coverSaved: '/out/Show_Dubbed_full_cover.jpg', folder: '/eps' };
    const sent = await run(plan);
    // Split, then the series cover put inside each piece (as the big file had it).
    assert.deepEqual(sent.map((s) => [s.url, s.file]), [['api/split/under-size', '/out/Show_Dubbed_full_logo.mp4'], ['cover', '/out/x_part01.mp4'], ['cover', '/out/x_part02.mp4']]);
    // "Also as the video's first frame": each piece opens on the cover, put inside it in the same
    // copy; a piece whose first frame cannot be changed still gets the cover inside.
    const pieces = (sent) => sent.slice(1).map((s) => [s.url, s.file]);
    const fresh = () => ({ fullMerged: plan.fullMerged, fullMergedLogo: plan.fullMergedLogo, coverSaved: plan.coverSaved, folder: plan.folder });
    assert.deepEqual(pieces(await run(fresh(), { firstFrame: true })), [['first', '/out/x_part01.mp4'], ['first', '/out/x_part02.mp4']]);
    assert.deepEqual(pieces(await run(fresh(), { firstFrame: true, firstFrameFails: true })),
        [['first', '/out/x_part01.mp4'], ['cover', '/out/x_part01.mp4'], ['first', '/out/x_part02.mp4'], ['cover', '/out/x_part02.mp4']]);
    // No cover saved for the series: the pieces are split, nothing put inside them.
    assert.deepEqual((await run({ fullMergedLogo: '/out/Show_Dubbed_full_logo.mp4' })).map((s) => s.url), ['api/split/under-size']);
    assert.deepEqual(plan.logoSplit.pieces, ['/out/x_part01.mp4', '/out/x_part02.mp4']);
    assert.equal(plan.fullMerged, '/out/Show_Dubbed_full.mp4', 'the main full video untouched');
    // No logo-only video (the tick box off): nothing is split, the main full video included.
    assert.deepEqual(await run({ fullMerged: '/out/Show_Dubbed_full.mp4' }), []);
    // A plan whose two names somehow match: still not sent.
    assert.deepEqual(await run({ fullMerged: '/out/Show_logo.mp4', fullMergedLogo: '/out/Show_logo.mp4' }), []);
});

test('a logo-only video that has its cover inside: split cleanly, and each piece then carries the cover', { skip, timeout: 120000 }, async () => {
    const { embedCover } = require('../backend/lib/embed-cover');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drdub-undersize-'));
    const streams = (f) => JSON.parse(spawnSync(FP, ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,width:stream_disposition=attached_pic', '-of', 'json', f], { encoding: 'utf8' }).stdout).streams;
    try {
        const file = makeFull(dir);
        const cover = path.join(dir, 'cover.jpg');
        assert.equal(spawnSync(FF, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=108x192', '-frames:v', '1', cover]).status, 0);
        await embedCover({ ffmpeg: FF, video: file, cover }); // the big file, as the series leaves it
        assert.ok(streams(file).some((x) => x.disposition.attached_pic === 1));
        const s = splitter();
        const st = await waitJob(s, await s.startUnderSize({ file, maxBytes: Math.round(fs.statSync(file).size * 0.6), deleteOriginal: true }));
        assert.equal(st.status, 'done', st.error);
        assert.equal(st.parts.length, 2);
        for (const p of st.parts) {
            // The movie's picture (not the cover) and its sound, cut at the episode start.
            const before = streams(p.outPath);
            assert.deepEqual(before.map((x) => [x.codec_type, x.codec_name, x.disposition.attached_pic]), [['video', 'h264', 0], ['audio', 'aac', 0]]);
            assert.ok(Math.abs(duration(p.outPath) - 300) < 0.2);
            // Then the series cover goes inside it (what the series does for each piece).
            await embedCover({ ffmpeg: FF, video: p.outPath, cover });
            const after = streams(p.outPath);
            assert.deepEqual(after.map((x) => [x.codec_type, x.codec_name, x.disposition.attached_pic]), [['video', 'h264', 0], ['audio', 'aac', 0], ['video', 'mjpeg', 1]]);
            assert.ok(Math.abs(duration(p.outPath) - 300) < 0.2, 'still the whole piece');
        }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
