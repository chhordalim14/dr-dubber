// Lines Gemini gives no Khmer for. 2026-12-30: 40 lines in a row of one tab came back empty, were
// asked for once more, and the series was exported with 3 minutes of silent, blurred dialogue.
// Now they are asked for a few at a time, and Dub Whole Series pauses when some are left.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8').replace(/\r\n/g, '\n');
const gemini = read('backend', 'routes', 'gemini.js');
const studio = read('frontend', 'js', 'studio-main.js');
const cut = (src, from, to) => {
    const a = src.indexOf(from), b = src.indexOf(to, a);
    assert.ok(a > 0 && b > a, `not found: ${from}`);
    return src.slice(a, b);
};

// The real translateSourceLines. answer(indexes): the lines Gemini gives Khmer for, or null (the
// request failed).
function loadTranslate(answer) {
    const asked = [];
    const translate = new Function('asked', 'answer', `
        const TRANSCRIBE_MAX_LANES = 8, TRANSLATE_RESPONSE_SCHEMA = {}, KHMER_CHAR_RE = /[\\u1780-\\u17FF]/;
        const console = { warn() { } };
        const buildTranslateSystemPrompt = () => '', buildTranslateUserPrompt = ({ lines }) => JSON.stringify(lines);
        const translatePromptLine = (i) => i, addTokenUsage = () => { }, sanitizeKhmerDialogue = (t) => t;
        const parseJsonArrayLoose = JSON.parse, textLaneCount = () => 1, textLaneKeys = (k) => k;
        const geminiShouldRetry = () => false, isGeminiBusy = () => false, geminiRetryWaitMs = () => 0, sleepAbortable = async () => { };
        const tryKeysOnce = (keys, call) => call(keys[0]);
        const generateText = async (key, model, payload) => {
            const idx = JSON.parse(payload.contents[0].parts[0].text);
            asked.push(idx);
            const got = answer(idx, asked.length);
            return got ? { success: true, text: JSON.stringify(got.map((i) => ({ i, text: 'ខ្មែរ' + i }))) } : { success: false, error: 'no' };
        };
        ${cut(gemini, 'const TRANSLATE_BATCH_SIZE', 'const EMOTION_BATCH')}
        return translateSourceLines;
    `)(asked, answer);
    return { asked, run: (n) => translate({ sourceLines: Array.from({ length: n }, (_, i) => ({ text: `line ${i}` })), keyPool: ['k'], model: 'm' }) };
}

describe('translating: skipped lines', () => {
    test('a line Gemini refuses takes only its small group with it, not the whole batch', async () => {
        const { asked, run } = loadTranslate((idx) => (idx.includes(20) ? [] : idx)); // line 20 empties its request
        const { results, failure } = await run(90);
        assert.equal(failure, null);
        const blank = results.map((r, i) => (r ? -1 : i)).filter((i) => i >= 0);
        assert.ok(blank.includes(20) && blank.length <= 8, `left: ${blank}`);
        assert.deepEqual(asked.slice(0, 2).map((a) => a.length), [90, 90]);
        assert.ok(asked.slice(2).every((a) => a.length <= 30));
    });

    test('nothing skipped: one request, as before', async () => {
        const { asked, run } = loadTranslate((idx) => idx);
        const { results } = await run(90);
        assert.ok(results.every(Boolean));
        assert.equal(asked.length, 1);
    });

    test('a small request that fails keeps what was translated', async () => {
        const { run } = loadTranslate((idx, n) => (n <= 2 ? idx.filter((i) => i >= 40) : null));
        const { results, failure } = await run(90);
        assert.equal(failure, null);
        assert.equal(results.filter(Boolean).length, 50);
    });
});

test('Repair: lines still without Khmer are asked for in smaller and smaller requests', async () => {
    const sizes = [];
    const run = new Function('sizes', `
        const KHMER_CHAR_RE = /[\\u1780-\\u17FF]/, hasForeignText = () => false, stripForeignScript = (t) => t, textKeys = (k) => k;
        const cueNeedsTranslation = (c) => !!c.originalText && !KHMER_CHAR_RE.test(c.text || '');
        const REPAIR_TRANSLATE_BATCH = 40;
        ${gemini.match(/const REPAIR_TRANSLATE_AGAIN = [^\n]+/)[0]}
        const retranslateCues = async (targets, all, { batchSize }) => {
            sizes.push([batchSize, targets.length]);
            let fixed = 0;
            for (let b = 0; b < targets.length; b += batchSize) {
                const batch = targets.slice(b, b + batchSize);
                if (!batch.some((t) => t.index === 7)) batch.forEach((t) => { t.cue.text = 'ខ្មែរ'; fixed++; });
            }
            return { fixed };
        };
        ${cut(gemini, 'async function translateLeftovers(', "\nconst CHARACTER_SHEETS_DIR")}
        return translateLeftovers;
    `)(sizes);
    const cues = Array.from({ length: 40 }, (_, i) => ({ originalText: `l${i}`, text: '' }));
    const report = await run({ cues, keys: ['k'], report: {} });
    assert.deepEqual(sizes, [[40, 40], [12, 40], [4, 12]]);
    assert.equal(report.stillUntranslated, 4);
    assert.equal(report.retranslated, 36);
});

describe('Dub Whole Series: lines with no Khmer', () => {
    // fix(tab, call): what Fix Missing does to the tabs it is given.
    function load(tabs, fix, passes = 2) {
        const calls = [];
        const api = new Function('projects', 'calls', 'fix', 'passes', `
            const isSpeakableText = (t) => /[\\p{L}\\p{N}]/u.test(t || ''), liveSubtitlesOf = (p) => p.subtitles;
            const plan = { current: 0, parts: [1] }, setLabel = () => { }, checkStop = () => { }, sleep = async () => { };
            const seriesRetryPasses = () => passes, stoppedError = () => new Error('stopped'), QUOTA_MSG = 'quota';
            const tabNumbers = (l) => l.map((p) => projects.indexOf(p) + 1).join(', ');
            const fixMissingAllTabs = async (o) => { calls.push(o); return fix(o.only, calls.length) || {}; };
            ${cut(studio, '      const blankLinesOf = (p) =>', '      // Every tab must come back with subtitles')}
            return fillBlankLines;
        `)(tabs, calls, fix, passes);
        return { run: api, calls };
    }
    const blank = (t) => ({ textStart: t, text: '', originalText: '你好' });
    const done = (t) => ({ textStart: t, text: 'សួស្តី', originalText: '你好' });

    test('none: nothing is asked; text that is not Khmer, and lines with no dialogue, are not counted', async () => {
        const { run, calls } = load([{ subtitles: [done(0), { text: 'Hello', originalText: 'Hello' }, { text: '♪', originalText: '♪' }, { text: '' }] }], () => { });
        assert.equal(await run(), 0);
        assert.equal(calls.length, 0);
    });

    test('only the tabs with such lines are asked again, and the series goes on when all are filled', async () => {
        const tabs = [{ subtitles: [done(0)] }, { subtitles: [blank(1), blank(5), done(9)] }];
        const { run, calls } = load(tabs, (only, n) => { only[0].subtitles[n - 1].text = 'បាទ'; });
        assert.equal(await run(), 2);
        assert.equal(calls.length, 2);
        assert.deepEqual(calls[0], { keyPerTab: true, only: [tabs[1]], checkGaps: false });
    });

    test('still some: it pauses and says where, in words hands-free tries again for', async () => {
        const { run, calls } = load([{ subtitles: [done(0)] }, { subtitles: [blank(1), blank(65), blank(70), blank(80), blank(183)] }], () => { });
        let msg = '';
        await assert.rejects(run(), (e) => { msg = e.message; return true; });
        assert.match(msg, /^5 line\(s\) have no Khmer .*tab 2: 0:01, 1:05, 1:10, 1:20 \.\.\. 3:03\./);
        assert.equal(calls.length, 2);
        const kind = new Function(`const QUOTA_MSG = 'q'; ${cut(studio, 'const autoResumeKind = (msg) => {', '      function cancelAutoResume()')} return autoResumeKind;`)();
        assert.equal(kind(msg), 'other');
    });

    test('no retries set in Settings: still asked once; the quota used up pauses as that', async () => {
        const tabs = () => [{ subtitles: [blank(1)] }];
        const none = load(tabs(), () => { }, 0);
        await assert.rejects(none.run());
        assert.equal(none.calls.length, 1);
        await assert.rejects(load(tabs(), () => ({ quotaOut: true })).run(), /^Error: quota$/);
    });

    test('checked after Transcribe and again before the voices', () => {
        assert.match(studio, /const filled = \(f\?\.fixedLines \|\| 0\) \+ await fillBlankLines\(\);/);
        assert.match(studio, /async function generateStep\(\) \{\n\s+await fillBlankLines\(\);/);
    });
});
