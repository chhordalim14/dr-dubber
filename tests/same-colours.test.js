// Episodes of one series with other colour tags (2026-12-31: some full range, "pc"). The tags are
// in the H.264 header: exports that kept them could not be joined as they are, the joined video
// changed its range on the way, and a split piece of it opened without its cover.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const { colourTags, colourFilter, hwEncoderArgs } = require('../backend/export_video_settings');
const { createEpisodeJoiner } = require('../backend/episode_joiner');
const { coverHead, parameterSets } = require('../backend/lib/cover-frame');

let FF = null, FP = null;
try {
    FF = require('../backend/ffmpeg_env').getFFmpegBinary();
    FP = require('../backend/ffmpeg_env').getFFprobeBinary();
    if (spawnSync(FF, ['-version']).status !== 0) FF = null;
} catch (e) { FF = null; }
const skip = !FF && 'FFmpeg not found';
const hasQSV = !!FF && process.platform === 'win32' && spawnSync(FF, ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=320x568:r=25', '-frames:v', '5', '-pix_fmt', 'yuv420p', '-c:v', 'h264_qsv', '-f', 'null', '-']).status === 0;
const ff = (args) => { const r = spawnSync(FF, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };

const TV709 = { range: 'tv', space: 'bt709', transfer: 'bt709', primaries: 'bt709' };
const NONE = { range: 'unknown', space: 'unknown', transfer: 'unknown', primaries: 'unknown' };
const PC = { ...NONE, range: 'pc' };
const set = (c) => `setparams=range=${c.range}:colorspace=${c.space}:color_trc=${c.transfer}:color_primaries=${c.primaries}`;
const tagsOf = (f) => colourTags(JSON.parse(execFileSync(FP, ['-v', 'error', '-select_streams', 'v:0', '-show_streams', '-of', 'json', f]).toString()).streams[0]);
// The header at a time of a video (each keyframe has its own).
const headerAt = (f, t, dir) => { const o = path.join(dir, 'at.mp4'); ff(['-ss', String(t), '-i', f, '-map', '0:v:0', '-c', 'copy', '-t', '0.5', o]); return parameterSets(FF, o); };
// Mean brightness (0-255 as stored) at a time.
const luma = (f, t) => { const b = execFileSync(FF, ['-v', 'error', '-ss', String(t), '-i', f, '-frames:v', '1', '-vf', 'extractplanes=y', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 1 << 26 }); return b.reduce((a, x) => a + x, 0) / b.length; };

test('the filter: none for a normal picture, tags only when there are none, values converted for full range and BT.601', () => {
    assert.equal(colourFilter(TV709), '');
    assert.equal(colourFilter(NONE), set(TV709));
    assert.match(colourFilter(PC), /^scale=in_range=pc:out_range=tv:in_color_matrix=bt709:out_color_matrix=bt709,format=yuv420p[^,]*,setparams=range=tv/);
    assert.match(colourFilter({ range: 'tv', space: 'smpte170m', transfer: 'smpte170m', primaries: 'smpte170m' }), /in_color_matrix=bt601:out_color_matrix=bt709/);
    assert.equal(colourFilter({ range: 'tv', space: 'bt2020nc', transfer: 'smpte2084', primaries: 'bt2020' }), '', 'HDR is left as it is');
    assert.equal(colourFilter(TV709, NONE), set(NONE));
    assert.equal(colourFilter(NONE, NONE), '');
    assert.deepEqual(colourTags({ pix_fmt: 'yuvj420p' }), PC);
    assert.deepEqual(colourTags({ pix_fmt: 'yuv420p', color_range: 'tv', color_space: 'bt709', color_transfer: 'bt709', color_primaries: 'bt709' }), TV709);
});

describe('joining', { skip }, () => {
    let dir;
    before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'same-colours-')); });
    after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const joinAll = async (files, name, encoders) => {
        const j = createEpisodeJoiner({ getFFmpegBinary: () => FF, getFFprobeBinary: () => FP, trackProcess: null, audioRepair: null, detectAvailableEncoders: async () => encoders });
        const id = await j.start({ parts: [files], partNumbers: [1], outDir: path.join(dir, name), seriesName: name });
        for (;;) {
            await new Promise((r) => setTimeout(r, 100));
            const st = j.status(id);
            if (st.status !== 'running') { assert.equal(st.parts[0].status, 'done', st.parts[0].error); return st.parts[0]; }
        }
    };
    // A grey of 120 (normal range) and the same grey stored full range: 121.
    const clip = (name, c, enc, { size = '320x568', rate = 25, sec = 3 } = {}) => {
        const f = path.join(dir, name);
        const y = c.range === 'pc' ? 121 : 120;
        ff(['-f', 'lavfi', '-i', `color=black:s=${size}:r=${rate}:d=${sec}`, '-f', 'lavfi', '-i', `sine=d=${sec}`, '-vf', `format=yuv420p,geq=lum=${y}+20*sin(X/9+N/5):cb=128:cr=128,${set(c)}`, '-shortest', ...enc, '-pix_fmt', 'yuv420p', '-c:a', 'aac', f]);
        return f;
    };

    test('converted episodes: one header from start to end, the full-range one converted', { timeout: 60000 }, async () => {
        const x = ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '10'];
        const files = [clip('a.mp4', PC, x), clip('b.mp4', TV709, x, { size: '320x560' }), clip('c.mp4', NONE, x)];
        assert.deepEqual(tagsOf(files[0]).range, 'pc');
        const part = await joinAll(files, 'X', {});
        assert.equal(part.videoMode, 'converted');
        assert.deepEqual(tagsOf(part.outPath), TV709);
        const h = [await headerAt(part.outPath, 0.1, dir), await headerAt(part.outPath, 4.5, dir), await headerAt(part.outPath, 7.5, dir)];
        assert.equal(new Set(h).size, 1, h.join('\n'));
        const before = luma(files[0], 1), now = luma(part.outPath, 1);
        assert.ok(Math.abs(now - (16 + before * 219 / 255)) < 1.5, `${before} -> ${now}`);
    });

    test('Quick Sync tabs: the odd one is made to match, the rest joined as they are', { skip: !hasQSV && 'no Quick Sync', timeout: 90000 }, async () => {
        const q = hwEncoderArgs('h264_qsv', 1500);
        for (const [name, most, odd] of [['Q1', TV709, PC], ['Q2', PC, TV709], ['Q3', NONE, TV709]]) {
            const part = await joinAll([clip(`${name}0.mp4`, odd, q), clip(`${name}1.mp4`, most, q), clip(`${name}2.mp4`, most, q)], name, { qsv: true });
            assert.equal(part.videoMode, 'copied', name);
            assert.equal(await headerAt(part.outPath, 0.1, dir), await headerAt(part.outPath, 7, dir), name);
        }
    });

    for (const [label, enc, encoders, run] of [['Quick Sync', hwEncoderArgs('h264_qsv', 3000), { qsv: true }, hasQSV], ['libx264', ['-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'fastdecode', '-crf', '20'], {}, true]]) {
        test(`${label} tabs that had to be converted: the cover still goes on the first frames`, { skip: !run && 'not on this computer', timeout: 90000 }, async () => {
            const files = [clip(`${label}1.mp4`, PC, enc, { rate: 25, sec: 12 }), clip(`${label}2.mp4`, TV709, enc, { rate: 30 }), clip(`${label}3.mp4`, NONE, enc, { rate: 24 })];
            const part = await joinAll(files, `C ${label}`, encoders);
            assert.equal(part.videoMode, 'converted');
            const cover = path.join(dir, 'cover.jpg');
            ff(['-f', 'lavfi', '-i', 'color=white:s=320x568', '-frames:v', '1', cover]);
            await coverHead({ ffmpeg: FF, ffprobe: FP, video: part.outPath, cover });
            assert.ok(luma(part.outPath, 0) > 220, 'opens on the cover');
            assert.ok(luma(part.outPath, 1) < 150, 'then the video');
        });
    }
});

describe('the export', { skip }, () => {
    test('a full-range, an untagged and a normal episode export with the same header', { timeout: 120000 }, async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'same-colours-export-'));
        try {
            const { renderVideo } = require('../backend/render_service');
            const sets = [], lumas = [];
            const voice = path.join(dir, 'voice.wav'), logo = path.join(dir, 'logo.png'), cover = path.join(dir, 'cover.jpg');
            ff(['-f', 'lavfi', '-i', 'sine=f=300:d=1', voice]);
            ff(['-f', 'lavfi', '-i', 'color=red:s=80x40', '-frames:v', '1', logo]);
            ff(['-f', 'lavfi', '-i', 'color=white:s=320x568', '-frames:v', '1', cover]);
            for (const [name, c, grey] of [['pc', PC, 121], ['none', NONE, 120], ['tv', TV709, 120]]) {
                const src = path.join(dir, `${name}.mp4`), outputPath = path.join(dir, `${name}_out.mp4`);
                ff(['-f', 'lavfi', '-i', 'color=black:s=360x640:r=25:d=2', '-vf', `format=yuv420p,geq=lum=${grey}:cb=128:cr=128,${set(c)}`, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', src]);
                await new Promise((resolve, reject) => renderVideo({
                    videoPath: src, outputPath, encoder: 'libx264', duration: 2, muteOriginal: true, burnSubtitles: false, isFlippedH: true,
                    audioTracks: [{ file: voice, start: 0.5, end: 1.5, startTime: 0.5, endTime: 1.5 }], textBlurs: [{ start: 0.2, end: 1.2, x: 20, y: 70, w: 60, h: 6 }],
                    brandLogo: { path: logo, corner: 'tl', size: 15, opacity: 80 }, coverFrame: { path: cover },
                }, null, resolve, reject));
                assert.deepEqual(tagsOf(outputPath), TV709, name);
                sets.push(await parameterSets(FF, outputPath));
                lumas.push(luma(outputPath, 1.5));
                assert.ok(luma(outputPath, 0) > 220, 'the cover first');
            }
            assert.ok(Math.max(...lumas) - Math.min(...lumas) < 1.5, `the same grey: ${lumas}`);
            assert.equal(new Set(sets).size, 1);
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
});
