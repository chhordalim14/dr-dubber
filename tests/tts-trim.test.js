// Edge TTS silence trimming (tts_generator.py --trim-only) on generated tone clips. Edge pads
// every voice clip with ~0.25s of silence before and ~0.8s after, which made the voice start
// late and short lines look rushed. Skipped when FFmpeg or the app's Python isn't available
// (FFmpeg and python_env are git-ignored, so a fresh checkout or worktree may not have them).
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn, spawnSync } = require('node:child_process');

const repo = path.join(__dirname, '..');
// A git worktree lives under <main checkout>/.claude/worktrees/<name>; its main checkout holds the binaries.
const roots = [repo, path.join(repo, '..', '..', '..'), 'C:\\dr-dubber'];
const find = (...rel) => roots.map((r) => path.join(r, ...rel)).find((p) => fs.existsSync(p));
const exe = process.platform === 'win32' ? '.exe' : '';
const FF = find('backend', 'bin', `ffmpeg${exe}`);
const FP = find('backend', 'bin', `ffprobe${exe}`);
const PY = find('backend', 'python_env', process.platform === 'win32' ? 'python.exe' : path.join('bin', 'python'));
const SCRIPT = path.join(repo, 'backend', 'python', 'tts_generator.py');
const skip = !FF || !FP || !PY ? 'FFmpeg or the app python_env not found' : false;

let dir;
const ff = (args) => execFileSync(FF, ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
const duration = (f) => parseFloat(execFileSync(FP, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).toString());

// Builds an Edge-like clip (mono 24 kHz MP3) from [seconds, 'silence' | 'tone'] parts.
function makeClip(name, parts) {
    const inputs = [], labels = [];
    parts.forEach(([secs, kind], i) => {
        inputs.push('-f', 'lavfi', '-i', kind === 'tone'
            ? `sine=frequency=440:sample_rate=24000:duration=${secs}`
            : `anullsrc=r=24000:cl=mono:d=${secs}`);
        labels.push(`[${i}:a]`);
    });
    const file = path.join(dir, name);
    ff([...inputs, '-filter_complex', `${labels.join('')}concat=n=${parts.length}:v=0:a=1,aformat=sample_fmts=s16:channel_layouts=mono[a]`,
        '-map', '[a]', '-c:a', 'libmp3lame', '-b:a', '48k', '-ar', '24000', file]);
    return file;
}

// [start, end] of each silence (noise=-45dB, d=0.05), the same measure used on real Edge clips.
function parseSilences(file) {
    const r = spawnSync(FF, ['-hide_banner', '-nostats', '-i', file, '-af', 'silencedetect=noise=-45dB:d=0.05', '-f', 'null', '-'], { encoding: 'utf8' });
    const spans = [];
    let start = null;
    for (const line of r.stderr.split(/\r?\n/)) {
        const s = line.match(/silence_start: ([\d.]+)/);
        const e = line.match(/silence_end: ([\d.]+)/);
        if (s) start = parseFloat(s[1]);
        if (e && start !== null) { spans.push([start, parseFloat(e[1])]); start = null; }
    }
    if (start !== null) spans.push([start, duration(file)]);
    return spans;
}

// Runs the trim; the JSON result comes back with the child's stderr (where the
// "[TTS trim] kept original" notes go) attached as .stderr.
function trim(file, env = {}) {
    const r = spawnSync(PY, [SCRIPT, `--trim-only=${file}`], {
        env: { ...process.env, DR_FFMPEG_PATH: FF, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', ...env },
        encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    return { ...JSON.parse(r.stdout.trim().split(/\r?\n/).pop()), stderr: r.stderr };
}

// server.js forwards those notes to the server log (the TTS call itself still succeeds, so its
// stderr is otherwise dropped). server.js starts the whole backend when required, so the
// helper is lifted out of its source and run against a fake console.
function loadTrimNoteLogger() {
    const src = fs.readFileSync(path.join(repo, 'backend', 'server.js'), 'utf8');
    const m = src.match(/const TTS_TRIM_NOTES_SHOWN = \d+;\r?\nfunction logTtsTrimNotes\([\s\S]*?\r?\n\}\r?\n/);
    assert.ok(m, 'logTtsTrimNotes not found in server.js');
    const warned = [];
    const fn = new Function('console', `${m[0]}\nreturn logTtsTrimNotes;`)({ warn: (line) => warned.push(line) });
    return { log: fn, warned };
}

describe('server log gets the "kept original" trim notes', () => {
    test('passes on only the [TTS trim] lines', () => {
        const { log, warned } = loadTrimNoteLogger();
        const n = log('some edge-tts chatter\r\n[TTS trim] kept original (ffmpeg not found): C:\\a\\1.mp3\r\n\r\n');
        assert.equal(n, 1);
        assert.deepEqual(warned, ['[TTS trim] kept original (ffmpeg not found): C:\\a\\1.mp3']);
    });

    test('a batch where every clip failed prints a few notes and a count, not hundreds of lines', () => {
        const { log, warned } = loadTrimNoteLogger();
        const lines = Array.from({ length: 40 }, (_, i) => `[TTS trim] kept original (ffmpeg not found): clip${i}.mp3`);
        assert.equal(log(lines.join('\n')), 40);
        assert.equal(warned.length, 6);
        assert.deepEqual(warned.slice(0, 5), lines.slice(0, 5));
        assert.match(warned[5], /35 more clip/);
    });

    test('nothing is printed when every clip trimmed fine', () => {
        const { log, warned } = loadTrimNoteLogger();
        assert.equal(log(''), 0);
        assert.equal(log(undefined), 0);
        assert.deepEqual(warned, []);
    });
});

// Silence at the very start / end of the file (0 when the clip starts or ends with sound).
const leadOf = (spans) => (spans.length && spans[0][0] < 0.001 ? spans[0][1] : 0);
const tailOf = (spans, total) => (spans.length && Math.abs(spans[spans.length - 1][1] - total) < 0.03 ? total - spans[spans.length - 1][0] : 0);
const interior = (spans, total) => spans.filter(([s, e]) => s > 0.001 && Math.abs(e - total) >= 0.03);

describe('Edge TTS silence trimming', { skip }, () => {
    before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drdub-trim-')); });
    after(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

    test('trims the lead/tail pads and keeps a short (0.4s) interior pause', () => {
        const file = makeClip('short-pause.mp3', [[0.3, 'silence'], [1, 'tone'], [0.4, 'silence'], [1, 'tone'], [0.9, 'silence']]);
        const before = duration(file);
        const res = trim(file);
        assert.equal(res.success, true);
        assert.equal(res.trimmed, true);
        const total = duration(file);
        const spans = parseSilences(file);
        assert.ok(leadOf(spans) <= 0.12, `lead silence ${leadOf(spans)}`);
        assert.ok(tailOf(spans, total) <= 0.12, `tail silence ${tailOf(spans, total)}`);
        const gaps = interior(spans, total);
        assert.equal(gaps.length, 1, JSON.stringify(spans));
        const gap = gaps[0][1] - gaps[0][0];
        assert.ok(Math.abs(gap - 0.4) < 0.06, `interior pause ${gap}`);
        // 2s of tone + 0.4s pause + 0.04s lead + 0.08s tail: all the sound is still there.
        assert.ok(total >= 2.4 && total <= 2.6, `trimmed duration ${total}`);
        assert.ok(before - total > 0.9, `saved ${before - total}s`);
        // The duration handed back to the app is the trimmed file's real duration.
        assert.ok(Math.abs(res.duration - total) < 0.03, `reported ${res.duration} vs ffprobe ${total}`);
    });

    // Inside the voice worker (soundfile) or with FFmpeg (an env without it): the same clip.
    test('trimmed in-process and by FFmpeg: same length, same pauses', (t) => {
        const hasSf = spawnSync(PY, ['-c', 'import numpy, soundfile'], { encoding: 'utf8' }).status === 0;
        if (!hasSf) return t.skip('soundfile is not in python_env (run setup_python_env.bat)');
        const parts = [[0.3, 'silence'], [1, 'tone'], [0.8, 'silence'], [0.6, 'tone'], [0.9, 'silence']];
        // No FFmpeg to be found: only the in-process trim can have done it. A Khmer file name too.
        const a = makeClip('សំឡេង-a.mp3', parts), b = makeClip('b.mp3', parts);
        const own = trim(a, { DR_FFMPEG_PATH: path.join(dir, 'none.exe'), PATH: '', Path: '' });
        const byFfmpeg = trim(b, { DR_TTS_TRIM: 'ffmpeg' });
        assert.equal(own.trimmed, true, own.stderr);
        assert.equal(byFfmpeg.trimmed, true, byFfmpeg.stderr);
        assert.ok(Math.abs(own.duration - byFfmpeg.duration) < 0.01, `${own.duration} vs ${byFfmpeg.duration}`);
        assert.ok(Math.abs(duration(a) - own.duration) < 0.03, `reported ${own.duration} vs ffprobe ${duration(a)}`);
        const [ga, gb] = [a, b].map((f) => interior(parseSilences(f), duration(f)));
        assert.equal(ga.length, 1);
        assert.ok(Math.abs((ga[0][1] - ga[0][0]) - (gb[0][1] - gb[0][0])) < 0.02);
    });

    // The voice worker trims while it waits on stdin for the next line. On Windows, numpy first
    // imported then (v1.30.0) hung until another line came: all lines at work waited 240 s. The
    // clips are ready-made here (no Microsoft), and stdin stays open with nothing more sent.
    for (const mode of ['', 'ffmpeg']) {
        test(`the voice worker trims without waiting for another line (${mode || 'in-process'})`, async (t) => {
            const parts = [[0.3, 'silence'], [1, 'tone'], [0.9, 'silence']];
            const files = [1, 2, 3].map((n) => makeClip(`serve-${mode}${n}.mp3`, parts));
            const code = [
                'import asyncio, sys',
                `sys.path.insert(0, ${JSON.stringify(path.dirname(SCRIPT))})`,
                'import tts_generator as g',
                'async def ready_made(text, voice, rate, pitch, volume, out, sem=None):',
                '    await asyncio.sleep(0.5)  # the worker is waiting on stdin again by now',
                '    return {"success": True, "trim": await asyncio.get_running_loop().run_in_executor(None, g.trim_silence, out)}',
                'g.generate_single_item = ready_made',
                'asyncio.run(g.serve(3))',
            ].join('\n');
            const p = spawn(PY, ['-c', code], { env: { ...process.env, PYTHONUTF8: '1', DR_FFMPEG_PATH: FF, DR_TTS_TRIM: mode } });
            t.after(() => p.kill());
            let out = '', err = '';
            p.stderr.on('data', (d) => { err += d; });
            const answered = new Promise((resolve) => {
                p.stdout.on('data', (d) => { out += d; if (out.split('\n').length > files.length) resolve(true); });
                p.on('close', () => resolve(false));
            });
            files.forEach((output, id) => p.stdin.write(JSON.stringify({ id, text: 'x', output }) + '\n'));
            let timer;
            const inTime = await Promise.race([answered, new Promise((r) => { timer = setTimeout(() => r(false), 25000); })]);
            clearTimeout(timer);
            assert.ok(inTime, `the worker did not answer: ${out} ${err}`);
            const results = out.trim().split('\n').map((l) => JSON.parse(l));
            assert.ok(results.every((r) => r.trim && r.trim.trimmed), out + err);
        });
    }

    test('shortens a long (0.8s) interior pause to about 0.3s', () => {
        const file = makeClip('long-pause.mp3', [[0.3, 'silence'], [1, 'tone'], [0.8, 'silence'], [1, 'tone'], [0.9, 'silence']]);
        const res = trim(file);
        assert.equal(res.trimmed, true);
        const total = duration(file);
        const spans = parseSilences(file);
        const gaps = interior(spans, total);
        assert.equal(gaps.length, 1, JSON.stringify(spans));
        const gap = gaps[0][1] - gaps[0][0];
        assert.ok(Math.abs(gap - 0.3) < 0.06, `interior pause ${gap}`);
        assert.ok(total >= 2.3 && total <= 2.5, `trimmed duration ${total}`);
        assert.ok(Math.abs(res.duration - total) < 0.03, `reported ${res.duration} vs ffprobe ${total}`);
    });

    test('never trims a clip down to nothing: near-silent clips stay as they were', () => {
        const file = makeClip('blip.mp3', [[0.5, 'silence'], [0.08, 'tone'], [0.5, 'silence']]);
        const bytes = fs.readFileSync(file);
        const res = trim(file);
        assert.equal(res.trimmed, false);
        assert.ok(fs.readFileSync(file).equals(bytes), 'clip was rewritten');
        assert.ok(res.duration > 1, `duration ${res.duration}`);
    });

    test('a clip it cannot decode is left untouched', () => {
        const file = path.join(dir, 'broken.mp3');
        fs.writeFileSync(file, Buffer.from('not really an mp3'));
        const res = trim(file);
        assert.equal(res.trimmed, false);
        assert.equal(fs.readFileSync(file, 'utf8'), 'not really an mp3');
        assert.equal(fs.readdirSync(dir).some((f) => f.endsWith('.trim.tmp')), false);
        // ...and the failure is reported in a form the server passes on to its log.
        assert.match(res.stderr, /\[TTS trim\] kept original \(decode failed/);
        const { log, warned } = loadTrimNoteLogger();
        assert.equal(log(res.stderr), 1);
        assert.ok(warned[0].includes('broken.mp3'), warned[0]);
    });
});
