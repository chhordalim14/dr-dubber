// Dub Whole Series finds the next part's burned-in subtitles and isolates its BGM while the current
// part is dubbed (startEarlyPrep, frontend/js/studio-main.js), run here with fakes around it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const main = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'js', 'studio-main.js'), 'utf8').replace(/\r\n/g, '\n');
const cut = (from, to) => {
    const a = main.indexOf(from), b = main.indexOf(to, a + from.length);
    assert.ok(a > 0 && b > a, `markers moved - update this test: ${from}`);
    return main.slice(a, b);
};
const decl = cut('      const earlyPreps = new Set();', '      const earlyPrepOf') + main.match(/      const earlyPrepOf = .*\n/)[0];
const fnSrc = cut('      function startEarlyPrep(k, current, pieces) {', '      stopSeriesEarlyTranscribe = () => {');
const tick = () => new Promise((r) => setImmediate(r));
const until = async (cond) => { for (let i = 0; i < 500 && !cond(); i++) await tick(); assert.ok(cond(), 'never happened'); };

// bgm: (file) => the job's last status, or 'hold' to keep it running.
function setup({ off = [], bgm = () => ({ status: 'done', method: 'mdx' }), start = () => ({ success: true }), atOnce = 2 } = {}) {
    const plan = { current: 0, parts: [{}, {}], stepState: {} };
    const log = { detect: [], bgm: [], cancelled: [], bodies: [] };
    const jobFile = new Map();
    const env = {
        plan, API: '', wanted: (s) => !off.includes(s), render: () => { }, sleep: tick,
        bgmTabsAtOnce: async () => atOnce,
        bgmIsolateSettings: () => ({ engine: 'mdx', removeMusic: true, bgmKeep: 'sfx' }),
        console: { log: () => { }, warn: () => { } },
        postJson: async (url, body) => {
            if (url === '/detect-text') { log.detect.push(body.videoPath); return { success: true, jobId: `d${body.videoPath}`, status: 'running' }; }
            if (url === '/remove-vocals') {
                const r = start(body.videoPath);
                if (r.success) { log.bgm.push(body.videoPath); log.bodies.push(body); jobFile.set(body.jobId, body.videoPath); }
                return r;
            }
            log.cancelled.push(url);
            return {};
        },
        getJson: async (url) => {
            if (url.startsWith('/detect-text-status')) return { status: 'done' };
            const r = bgm(jobFile.get(decodeURIComponent(url.split('jobId=')[1])));
            return r === 'hold' ? { status: 'processing' } : r;
        },
    };
    const api = new Function(...Object.keys(env), `let bgIsolatedPart = -1; let stopSeriesEarlyPrep; let earlyMatch = null; ${decl} ${fnSrc};
        return { start: startEarlyPrep, of: earlyPrepOf, stop: () => stopSeriesEarlyPrep(), isolated: (p) => { bgIsolatedPart = p; } };`)(...Object.values(env));
    return { api, plan, log };
}
const files = ['a', 'b', 'c'];

test('subtitles at once; the BGM only after the current part has its own', async () => {
    const { api, log } = setup();
    api.start(1, 0, files);
    const { promise } = api.of(1);
    await until(() => log.detect.length === 3);
    for (let i = 0; i < 30; i++) await tick();
    assert.deepEqual(log.bgm, [], 'two isolations would slow the part that is dubbed now');
    api.isolated(0);
    await promise;
    assert.deepEqual(log.bgm, files);
    assert.equal(api.of(1), null);
});

test('asked with the settings the tab itself is isolated with, so the kept stems are found', async () => {
    const { api, log } = setup();
    api.isolated(0);
    api.start(1, 0, files);
    await api.of(1).promise;
    for (const b of log.bodies) assert.deepEqual([b.engine, b.removeMusic, b.bgmKeep, b.early, b.parallelJobs], ['mdx', true, 'sfx', true, 2]);
    const own = cut('    async function isolateBgmForProject(', '        } else {\n          const formData');
    assert.match(own, /const settings = bgmIsolateSettings\(\);/);
    assert.match(own, /\.\.\.settings,/);
});

test('the part opens: nothing new is started, and what is under way is waited for', async () => {
    let hold = true;
    const { api, plan, log } = setup({ atOnce: 1, bgm: () => (hold ? 'hold' : { status: 'done', method: 'mdx' }) });
    api.isolated(0);
    api.start(1, 0, files);
    const { promise } = api.of(1);
    await until(() => log.bgm.length === 1);
    plan.current = 1;
    let over = false;
    promise.then(() => { over = true; });
    for (let i = 0; i < 30; i++) await tick();
    assert.equal(over, false, 'the part must not isolate tab a beside this');
    hold = false;
    await promise;
    assert.deepEqual(log.bgm, ['a']);
    assert.deepEqual(log.cancelled, []);
    assert.match(main, /startBackgroundIsolate\(earlyPrepOf\(i\)\?\.promise\);/);
});

test('Stop and a pause cancel what runs and start nothing else', async () => {
    const { api, log } = setup({ bgm: () => 'hold' });
    api.isolated(0);
    api.start(1, 0, files);
    const { promise } = api.of(1);
    await until(() => log.bgm.length === 2);
    api.stop();
    await promise;
    assert.equal(log.bgm.length, 2);
    assert.equal(log.cancelled.filter((u) => u === '/cancel-remove-vocals').length, 2);
    assert.match(cut('      stopSeriesEarlyTranscribe = () => {', '        const job = earlyRun;'), /stopSeriesEarlyPrep\(\)/);
    assert.match(main, /stopSeriesEarlyPrep\(\); \/\/ paused[^\n]*\n\s+const wait = scheduleAutoResume\(e\);/);
});

test('not enough room, or only the FFmpeg stand-in: the rest is left for the part itself', async () => {
    const full = setup({ start: () => ({ success: false, skipped: true, error: 'only 10 GB free on the disk' }), atOnce: 1 });
    full.api.isolated(0);
    full.api.start(1, 0, files);
    await full.api.of(1).promise;
    assert.deepEqual(full.log.bgm, []);
    const poor = setup({ bgm: () => ({ status: 'done', method: 'ffmpeg_fallback' }), atOnce: 1 });
    poor.api.isolated(0);
    poor.api.start(1, 0, files);
    await poor.api.of(1).promise;
    assert.deepEqual(poor.log.bgm, ['a']);
});

test('steps that are switched off are not done early', async () => {
    const { api, log } = setup({ off: ['isolate', 'match', 'blurtext'] });
    api.start(1, 0, files);
    await api.of(1).promise;
    assert.deepEqual([log.detect, log.bgm], [[], []]);
});

// ── The next part's Match questions, asked early (startEarlyMatch) ──
const matchSrc = cut('      let earlyMatch = null;', '      // ── The next part\'s subtitles and BGM, found early ──');
const stopSrc = cut('      stopSeriesEarlyPrep = () => {', '      stopSeriesEarlyTranscribe = () => {');
function setupMatch({ off = [], saved = () => [{ text: 'ទៅ' }], hold = null } = {}) {
    const plan = { current: 0 };
    const log = { asked: [], cancelled: [] };
    const step = (kind) => async ({ ahead, checkStop, requestIds }) => {
        checkStop();
        log.asked.push(`${kind} ${ahead[0].videoFilePath}`);
        requestIds.add(kind);
        if (hold) await hold.promise;
        requestIds.delete(kind);
    };
    const env = {
        plan, API: '', wanted: (s) => !off.includes(s), stoppedError: () => new Error('stopped'), earlyPreps: new Set(),
        window: { daiStudio: { savedTranscript: async (f) => saved(f) } },
        transcriptToSubtitles: (l) => l.map((s) => ({ ...s })), autoAssignVoxProfiles: () => { },
        syncSubtitlesToScreen: async (p) => ({ ok: p.videoFilePath !== 'unreadable' }),
        fillMissingScreenLinesAllTabs: step('missing'), splitJoinedLinesAllTabs: step('split'),
        postJson: async (url, body) => { log.cancelled.push([url, body.requestId]); return {}; },
        console: { log: () => { }, warn: (m) => { throw new Error(m); } },
    };
    const api = new Function(...Object.keys(env), `let stopSeriesEarlyPrep; ${matchSrc} ${stopSrc}
        return { start: startEarlyMatch, now: () => earlyMatch, stop: () => stopSeriesEarlyPrep() };`)(...Object.values(env));
    return { api, plan, log };
}

test('match: one tab after another; a tab with no kept lines or an unreadable video is left for the part', async () => {
    const { api, log } = setupMatch({ saved: (f) => (f === 'b' ? null : [{ text: 'ទៅ' }]) });
    api.start(1, ['a', 'b', 'unreadable', 'c']);
    await api.now().promise;
    assert.deepEqual(log.asked, ['missing a', 'split a', 'missing c', 'split c']);
});

test('match: the part begins - the question under way is finished, no new one is asked', async () => {
    const hold = {};
    hold.promise = new Promise((r) => { hold.done = r; });
    const { api, plan, log } = setupMatch({ hold });
    api.start(1, ['a', 'b']);
    await until(() => log.asked.length === 1);
    plan.current = 1;
    hold.done();
    await api.now().promise;
    assert.deepEqual(log.asked, ['missing a']);
    assert.deepEqual(log.cancelled, []);
    assert.match(main, /if \(earlyMatch\?\.index === plan\.current\) await earlyMatch\.promise;\n\s*checkStop\(\);\n\s*const r = await syncSubtitlesAllProjects/);
});

test('match: Stop cancels the question under way; switched off, nothing is asked', async () => {
    const hold = {};
    hold.promise = new Promise((r) => { hold.done = r; });
    const { api, log } = setupMatch({ hold });
    api.start(1, ['a', 'b']);
    await until(() => log.asked.length === 1);
    api.stop();
    assert.deepEqual(log.cancelled, [['/cancel-transcribe', 'missing']]);
    hold.done();
    await api.now().promise;
    assert.equal(log.asked.length, 1);
    const off = setupMatch({ off: ['match'] });
    off.api.start(1, ['a']);
    assert.equal(off.api.now(), null);
    assert.match(main, /if \(!ctrl\.signal\.aborted\) startEarlyMatch\(k, pieces\);/);
});
