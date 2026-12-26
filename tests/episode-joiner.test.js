// Episode joiner + splitter on real (tiny, generated) media. Skipped when FFmpeg isn't in
// backend/bin. Each case is a bug or a feature of Dub Whole Series.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createEpisodeJoiner } = require('../backend/episode_joiner');
const { createVideoSplitter } = require('../backend/video_splitter');

const bin = (name) => [path.join(__dirname, '..', 'backend', 'bin', `${name}.exe`), path.join(__dirname, '..', 'backend', 'bin', name)].find((p) => fs.existsSync(p));
const FF = bin('ffmpeg'), FP = bin('ffprobe');
const skip = !FF || !FP ? 'FFmpeg not found in backend/bin' : false;

let root, vdir, adir, out, joiner, splitter;
const ff = (args) => execFileSync(FF, ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
const duration = (f) => parseFloat(execFileSync(FP, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).toString());
const hasVideo = (f) => execFileSync(FP, ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', f]).toString().includes('video');
const waitJob = async (get) => { for (;;) { await new Promise((r) => setTimeout(r, 150)); const st = get(); if (st.status !== 'running') return st; } };
const join = async (parts, partNumbers, seriesName = 'S') => {
    const id = await joiner.start({ parts, partNumbers, outDir: out, seriesName });
    return waitJob(() => joiner.status(id));
};

describe('episode joiner', { skip }, () => {
    before(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'drdub-join-'));
        vdir = path.join(root, 'video'); adir = path.join(root, 'audio'); out = path.join(root, 'out');
        [vdir, adir].forEach((d) => fs.mkdirSync(d));
        const v = (sec, size) => ['-f', 'lavfi', '-i', `testsrc2=s=${size}:r=25:d=${sec}`, '-f', 'lavfi', '-i', `sine=f=440:d=${sec}`, '-shortest'];
        ff([...v(2, '320x240'), '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', path.join(vdir, 'E01.mp4')]);
        ff([...v(2, '320x240'), '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', path.join(vdir, 'E02.mp4')]);
        ff([...v(2, '320x244'), '-c:v', 'mpeg4', '-c:a', 'mp3', path.join(vdir, 'E03.avi')]); // odd size + other container: converted
        ff([...v(2, '320x240'), '-c:v', 'wmv2', '-c:a', 'wmav2', path.join(vdir, 'E04.wmv')]);
        ff(['-f', 'lavfi', '-i', 'sine=d=2', '-c:a', 'libmp3lame', path.join(vdir, 'transcribe_E01.mp3')]); // the app's own file
        ff(['-f', 'lavfi', '-i', 'sine=d=3', '-c:a', 'libmp3lame', path.join(adir, 'E01.mp3')]);
        ff(['-f', 'lavfi', '-i', 'sine=d=3', '-c:a', 'flac', path.join(adir, 'E02.flac')]);
        ff(['-f', 'lavfi', '-i', 'sine=d=3', '-c:a', 'wmav2', path.join(adir, 'E03.wma')]);
        const opts = { getFFmpegBinary: () => FF, getFFprobeBinary: () => FP, trackProcess: null };
        joiner = createEpisodeJoiner({ ...opts, detectAvailableEncoders: async () => ({}), audioRepair: null });
        splitter = createVideoSplitter(opts);
    });
    after(() => fs.rmSync(root, { recursive: true, force: true }));

    test('scan: a video folder lists its videos and ignores audio next to them', async () => {
        const r = await joiner.scan(vdir);
        assert.deepEqual(r.files.map((f) => f.name), ['E01.mp4', 'E02.mp4', 'E03.avi', 'E04.wmv']);
        assert.ok(r.files.every((f) => !f.error));
    });

    test('scan: a folder with only audio is an audio series', async () => {
        const r = await joiner.scan(adir);
        assert.deepEqual(r.files.map((f) => f.name), ['E01.mp3', 'E02.flac', 'E03.wma']);
    });

    test("the next join's sound is made during this one: the same file, nothing left behind, and Stop stops it", async () => {
        const files = [path.join(vdir, 'E02.mp4'), path.join(vdir, 'E01.mp4')], dir = path.join(root, 'ahead');
        const run = async (fileName, parts, soundAhead) => { const id = await joiner.start({ parts: [parts], outDir: dir, seriesName: 'A', fileName, soundAhead }); return { id, st: await waitJob(() => joiner.status(id)) }; };
        const sound = (p) => execFileSync(FF, ['-v', 'error', '-i', p, '-map', '0:a', '-f', 'md5', '-']).toString();
        const plain = await run('plain', files);
        await run('full', [path.join(vdir, 'E01.mp4')], files);
        assert.equal(fs.readdirSync(dir).filter((n) => /^\.join_tmp_.*_sound$/.test(n)).length, 1, 'made meanwhile');
        const logo = await run('logo', files);
        assert.deepEqual([plain.st.status, logo.st.status, logo.st.parts[0].percent], ['done', 'done', 100]);
        assert.equal(sound(logo.st.parts[0].outPath), sound(plain.st.parts[0].outPath));
        const left = async () => { for (let i = 0; i < 40; i++) { if (!fs.readdirSync(dir).some((n) => n.startsWith('.join_tmp_'))) return false; await new Promise((r) => setTimeout(r, 100)); } return fs.readdirSync(dir); };
        assert.equal(await left(), false);
        // Its files can't be read: that join makes its own sound (and says what is wrong itself).
        await run('full2', [path.join(vdir, 'E01.mp4')], [path.join(vdir, 'gone.mp4')]);
        const id = await joiner.start({ parts: [files], outDir: dir, seriesName: 'A', fileName: 'stopped', soundAhead: [path.join(vdir, 'E01.mp4')] });
        joiner.cancel(id);
        assert.equal((await waitJob(() => joiner.status(id))).status, 'cancelled');
        assert.equal(await left(), false, 'Stop drops the sound made ahead too');
    });

    test('parts are named by their real number (a background job for parts 2 and 3 must not write _part01)', async () => {
        await join([[path.join(vdir, 'E01.mp4')]], [1]);
        const st = await join([[path.join(vdir, 'E02.mp4')], [path.join(vdir, 'E01.mp4')]], [2, 3]);
        assert.deepEqual(st.parts.map((p) => path.basename(p.outPath)), ['S_part02.mp4', 'S_part03.mp4']);
        const list = (n) => fs.readFileSync(path.join(out, `S_part${n}_episodes.txt`), 'utf8');
        assert.match(list('01'), /EP1\n$/);
        assert.match(list('02'), /EP2\n$/);
    });

    test('a finished part is reused; a file holding other episodes is rebuilt', async () => {
        let st = await join([[path.join(vdir, 'E02.mp4')]], [2]);
        assert.equal(st.parts[0].reused, true);
        fs.writeFileSync(path.join(out, 'S_part02_episodes.txt'), '00:00:00 EP99\n');
        st = await join([[path.join(vdir, 'E02.mp4')]], [2]);
        assert.equal(st.parts[0].status, 'done');
        assert.equal(st.parts[0].reused, false);
    });

    test('fileName: the whole series in one video under its own name, every piece in order', async () => {
        const files = [path.join(vdir, 'E01.mp4'), path.join(vdir, 'E02.mp4'), path.join(vdir, 'E01.mp4')];
        const id = await joiner.start({ parts: [files], partNumbers: [1], outDir: out, seriesName: 'S_Dubbed', fileName: 'S_Dubbed_full' });
        const st = await waitJob(() => joiner.status(id));
        assert.equal(st.parts[0].status, 'done', st.parts[0].error);
        assert.equal(path.basename(st.parts[0].outPath), 'S_Dubbed_full.mp4');
        assert.ok(Math.abs(duration(st.parts[0].outPath) - 6) < 0.3);
        assert.ok(fs.existsSync(path.join(out, 'S_Dubbed_full_episodes.txt')));
    });

    // 2026-12-10: the logo-only full video of a 2 h series ran out of disk on its last step and
    // said only "could not combine audio and video: Conversion failed!", after 13 minutes.
    test('not enough disk space: said before the join starts, with what it needs', async (t) => {
        t.mock.method(fs, 'statfsSync', () => ({ bavail: 10, bsize: 4096 })); // 40 KB free
        const files = [path.join(vdir, 'E01.mp4'), path.join(vdir, 'E02.mp4')];
        const id = await joiner.start({ parts: [files], partNumbers: [1], outDir: out, seriesName: 'S_Dubbed', fileName: 'S_Dubbed_nospace' });
        const st = await waitJob(() => joiner.status(id));
        assert.equal(st.parts[0].status, 'error');
        assert.match(st.parts[0].error, /^not enough free disk space - joining needs about [\d.]+ GB free, 0\.0 GB is\. Free some space and try again\.$/);
        assert.ok(!fs.existsSync(path.join(out, 'S_Dubbed_nospace.mp4')));
        assert.ok(!fs.readdirSync(out).some((n) => n.startsWith('.join_tmp_')), 'no work folder made');
    });

    test('the disk filling up during the join is said as that, not "Conversion failed!"', async () => {
        if (process.platform === 'win32') return; // the stand-in FFmpeg is a shell script
        const fake = path.join(root, 'ff-full.sh');
        fs.writeFileSync(fake, `#!/bin/sh\nfor a in "$@"; do [ "$a" = "-shortest" ] && { echo "Error writing trailer: No space left on device" >&2; echo "Conversion failed!" >&2; exit 1; }; done\nexec "${FF}" "$@"\n`);
        fs.chmodSync(fake, 0o755);
        const full = createEpisodeJoiner({ getFFmpegBinary: () => fake, getFFprobeBinary: () => FP, trackProcess: null, detectAvailableEncoders: async () => ({}), audioRepair: null });
        const id = await full.start({ parts: [[path.join(vdir, 'E01.mp4'), path.join(vdir, 'E02.mp4')]], partNumbers: [1], outDir: out, seriesName: 'S_Dubbed', fileName: 'S_Dubbed_full2' });
        const st = await waitJob(() => full.status(id));
        assert.equal(st.parts[0].status, 'error');
        assert.match(st.parts[0].error, /^not enough free disk space - joining needs about [\d.]+ GB free, [\d.]+ GB is \(could not combine audio and video: Conversion failed!\)\. Free some space and try again\.$/);
        assert.ok(!fs.existsSync(path.join(out, 'S_Dubbed_full2.mp4')));
    });

    test('a file written after the part was joined (a part dubbed again) rebuilds it', async () => {
        const src = path.join(root, 'redub.mp4');
        fs.copyFileSync(path.join(vdir, 'E01.mp4'), src);
        let st = await join([[src]], [7]);
        assert.equal(st.parts[0].status, 'done');
        st = await join([[src]], [7]);
        assert.equal(st.parts[0].reused, true);
        const later = new Date(Date.now() + 5000);
        fs.utimesSync(src, later, later); // rendered again: same name, same length
        st = await join([[src]], [7]);
        assert.equal(st.parts[0].status, 'done');
        assert.equal(st.parts[0].reused, false);
    });

    test('an episode that can no longer be read fails its part instead of being left out', async () => {
        const broken = path.join(root, 'E05.mp4');
        fs.writeFileSync(broken, 'not a video'); // scanned fine, then damaged or locked
        const st = await join([[path.join(vdir, 'E01.mp4'), broken]], [5]);
        assert.equal(st.parts[0].status, 'error');
        assert.match(st.parts[0].error, /1 episode\(s\) could not be read: E05\.mp4/);
        assert.ok(!fs.existsSync(path.join(out, 'S_part05.mp4')));
    });

    // ByteDance's BVC2 (Douyin / Hongguo downloads) has no decoder anywhere. Made here by renaming
    // an H.264 track's 'avc1' to 'bvc2': ffprobe then says codec "unknown", tag "bvc2", like the
    // real files (2026-11-25: 28 of a 79-episode series; the join sat at 0%).
    test('an episode in a video codec nothing can decode is flagged by the scan and fails its part', async () => {
        const dir = path.join(root, 'bvc');
        fs.mkdirSync(dir);
        fs.copyFileSync(path.join(vdir, 'E01.mp4'), path.join(dir, 'E01.mp4'));
        const b = fs.readFileSync(path.join(vdir, 'E02.mp4'));
        for (let i; (i = b.indexOf('avc1')) >= 0;) b.write('bvc2', i);
        fs.writeFileSync(path.join(dir, 'E02.mp4'), b);
        const r = await joiner.scan(dir);
        assert.equal(r.files[0].error, null);
        assert.match(r.files[1].error, /can't be read \(codec "bvc2", ByteDance BVC\)/);
        assert.ok(r.warnings.some((w) => /1 episode\(s\) are in ByteDance's BVC video format/.test(w)), r.warnings.join(' | '));
        const st = await join([[path.join(dir, 'E01.mp4'), path.join(dir, 'E02.mp4')]], [1], 'Bvc');
        assert.equal(st.parts[0].status, 'error');
        assert.match(st.parts[0].error, /E02\.mp4 \(its video can't be read/);
    });

    test('stop while an episode\'s audio is being checked ends the job (it used to sit at 0% forever)', async () => {
        const slow = createEpisodeJoiner({
            getFFmpegBinary: () => FF, getFFprobeBinary: () => FP, trackProcess: null, detectAvailableEncoders: async () => ({}),
            audioRepair: {
                getAudioSource: async (p) => { await new Promise((r) => setTimeout(r, 1500)); return { path: p, repaired: false }; },
                defaultAudioMap: async () => '0:a:0',
            },
        });
        const id = await slow.start({ parts: [['E01.mp4', 'E03.avi'].map((n) => path.join(vdir, n))], partNumbers: [1], outDir: out, seriesName: 'Slow' });
        await new Promise((r) => setTimeout(r, 700)); // files read, first audio check under way
        slow.cancel(id);
        const st = await Promise.race([waitJob(() => slow.status(id)), new Promise((r) => setTimeout(() => r({ status: 'still running after 15 s' }), 15000))]);
        assert.equal(st.status, 'cancelled');
    });

    test('mixed formats and sizes join into one playable part of the right length', async () => {
        const files = ['E01.mp4', 'E02.mp4', 'E03.avi', 'E04.wmv'].map((n) => path.join(vdir, n));
        const st = await join([files], [4]);
        assert.equal(st.parts[0].status, 'done', st.parts[0].error);
        assert.ok(Math.abs(duration(st.parts[0].outPath) - 8) < 0.5);
    });

    test('a part given as { files } joins its files (clips sent by an older page are left out)', async () => {
        const files = [path.join(vdir, 'E01.mp4'), path.join(vdir, 'E02.mp4')];
        const st = await join([{ files, inserts: [{ at: 2, path: path.join(vdir, 'E03.avi') }] }], [7], 'Files');
        assert.equal(st.parts[0].status, 'done', st.parts[0].error);
        assert.equal(st.parts[0].videoMode, 'copied');
        assert.ok(Math.abs(duration(st.parts[0].outPath) - 4) < 0.25);
        // A copied part carries its episodes' bitrate too, so all its pieces export alike.
        const tag = execFileSync(FP, ['-v', 'error', '-show_entries', 'format_tags=description', '-of', 'csv=p=0', st.parts[0].outPath], { encoding: 'utf8' }).trim();
        assert.match(tag, /^DR Dubber source video \d+k$/);
    });

    test('an audio-only episode in a video part gets black frames', async () => {
        const st = await join([[path.join(vdir, 'E01.mp4'), path.join(adir, 'E01.mp3')]], [5]);
        assert.equal(st.parts[0].status, 'done', st.parts[0].error);
        assert.ok(hasVideo(st.parts[0].outPath));
        assert.ok(Math.abs(duration(st.parts[0].outPath) - 5) < 0.5);
    });

    test('an audio series joins into an .m4a part', async () => {
        const st = await join([['E01.mp3', 'E02.flac', 'E03.wma'].map((n) => path.join(adir, n))], [1], 'A');
        assert.equal(st.parts[0].status, 'done', st.parts[0].error);
        assert.match(st.parts[0].outPath, /A_part01\.m4a$/);
        assert.equal(hasVideo(st.parts[0].outPath), false);
        assert.ok(Math.abs(duration(st.parts[0].outPath) - 9) < 0.5);
    });

    test('stop works at once, even while the files are still being read', async () => {
        const id = await joiner.start({ parts: [['E01.mp4', 'E02.mp4', 'E03.avi'].map((n) => path.join(vdir, n))], partNumbers: [9], outDir: out, seriesName: 'S' });
        joiner.cancel(id);
        const st = await waitJob(() => joiner.status(id));
        assert.equal(st.status, 'cancelled');
        assert.equal(st.parts[0].error, null); // not "none of its files can be read"
    });

    test('a folder of joined parts is recognised as ready parts', async () => {
        const dir = path.join(root, 'joined');
        fs.mkdirSync(dir);
        for (const n of ['01', '02']) {
            fs.copyFileSync(path.join(out, `S_part${n}.mp4`), path.join(dir, `S_part${n}.mp4`));
            fs.copyFileSync(path.join(out, `S_part${n}_episodes.txt`), path.join(dir, `S_part${n}_episodes.txt`));
        }
        const r = await joiner.scan(dir);
        assert.equal(r.seriesName, 'S');
        assert.deepEqual(r.joinedParts.map((p) => p.number), [1, 2]);
    });

    test('the splitter cuts audio-only files (WMA is converted to .m4a)', async () => {
        const id = await splitter.start({ file: path.join(adir, 'E03.wma'), outDir: path.join(root, 'split'), partCount: 1, baseName: 'W' });
        const st = await waitJob(() => splitter.status(id));
        assert.equal(st.status, 'done', st.error);
        assert.match(st.parts[0].outPath, /W_part01\.m4a$/);
        assert.ok(Math.abs(st.parts[0].duration - 3) < 0.3);
    });

    test('a joined part is cut where an episode starts, so each tab holds whole episodes', async () => {
        // Uneven episodes 50, 75, 60, 80, 65 s: starts at 50, 125, 185, 265. Two tabs: the even
        // point is 165 s, the nearest episode start 185 s. Keyframes every 10 s (and at each start).
        const edir = path.join(root, 'uneven');
        fs.mkdirSync(edir);
        const lengths = [50, 75, 60, 80, 65];
        const files = lengths.map((sec, i) => {
            const f = path.join(edir, `E${String(i + 1).padStart(2, '0')}.mp4`);
            ff(['-f', 'lavfi', '-i', `testsrc2=s=160x120:r=25:d=${sec}`, '-f', 'lavfi', '-i', `sine=f=440:d=${sec}`, '-shortest',
                '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '250', '-c:a', 'aac', f]);
            return f;
        });
        const id = await joiner.start({ parts: [files], partNumbers: [1], outDir: path.join(root, 'uneven-out'), seriesName: 'U' });
        const joined = await waitJob(() => joiner.status(id));
        assert.equal(joined.parts[0].status, 'done', joined.parts[0].error);
        const part = joined.parts[0].outPath;

        const split = async (dir) => {
            const sid = await splitter.start({ file: part, outDir: path.join(root, dir), partCount: 2, baseName: 'U' });
            const st = await waitJob(() => splitter.status(sid));
            assert.equal(st.status, 'done', st.error);
            return st;
        };
        const st = await split('uneven-split');
        assert.equal(st.episodeCuts, 1);
        assert.ok(Math.abs(st.parts[0].duration - 185) < 0.3, `first tab ${st.parts[0].duration}s, expected 185s (EP1-EP3)`);
        assert.ok(Math.abs(st.parts[1].duration - 145) < 0.3, `second tab ${st.parts[1].duration}s, expected 145s (EP4-EP5)`);

        // The same file without its episode list is cut near the even point, inside EP3.
        fs.renameSync(part.replace(/\.mp4$/, '_episodes.txt'), part.replace(/\.mp4$/, '_episodes.off'));
        const plain = await split('uneven-split-plain');
        assert.equal(plain.episodeCuts, 0);
        assert.ok(Math.abs(plain.parts[0].duration - 165) <= 10, `first tab ${plain.parts[0].duration}s`);
    });
});

describe('choosing episode starts as cut points', () => {
    const { episodeAnchors, episodeStartsFor } = require('../backend/video_splitter');

    test('short episodes: every cut moves to the nearest episode start', () => {
        // 20 episodes of 150 s = 50 min, 7 tabs: even points every ~428 s.
        const starts = Array.from({ length: 19 }, (_, i) => (i + 1) * 150);
        const targets = Array.from({ length: 6 }, (_, i) => (i + 1) * 3000 / 7);
        const anchors = episodeAnchors(targets, starts, 3000);
        assert.ok(anchors.every((a) => a !== null && starts.includes(a)));
        anchors.forEach((a, i) => assert.ok(Math.abs(a - targets[i]) <= 75));
    });

    test('long episodes: points with no episode start nearby keep the usual cut', () => {
        // 20-minute episodes, 7-minute tabs: only a point within half a tab of a start moves.
        const anchors = episodeAnchors([420, 840, 1260, 1680, 2100], [1200, 2400], 2520);
        assert.deepEqual(anchors, [null, null, 1200, null, null]);
    });

    test('two points never take the same episode start', () => {
        const anchors = episodeAnchors([300, 330], [310], 900);
        assert.deepEqual(anchors, [310, null]);
    });

    test('reads "<part>_episodes.txt"; other files have none', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drdub-eps-'));
        try {
            const part = path.join(dir, 'S_part01.mp4');
            fs.writeFileSync(path.join(dir, 'S_part01_episodes.txt'), '00:00:00 EP1\n00:02:31 EP2\n01:00:05 EP3 extra words\n');
            assert.deepEqual(episodeStartsFor(part), [151, 3605]);
            assert.deepEqual(episodeStartsFor(path.join(dir, 'Movie.mp4')), []);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
