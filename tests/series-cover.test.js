// Dub Whole Series ➔ Cover: the user's two-step Google Flow routine (titles in the app, the
// picture in Flow). backend/lib/cover-ai.js (prompts, requests, reading the answers),
// backend/routes/cover-ai.js (poster finder, titles, the prompt for Flow) and the series cover
// kept in storage and copied beside the full video (POST /api/save-cover { stash } / { fromStash }).
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const ai = require('../backend/lib/cover-ai');

describe('cover prompts', () => {
    test('the title prompt is the user\'s own, asked to answer as data', () => {
        assert.match(ai.DEFAULT_TITLE_PROMPT, /^AI Prompt: Generate Khmer Drama Cover Titles/);
        assert.match(ai.DEFAULT_TITLE_PROMPT, /Do not generate or edit the cover image/);
        const req = ai.buildTitleRequest({ prompt: '', seriesName: '总裁追妻', story: 'A CEO chases his wife.', image: { mimeType: 'image/jpeg', data: 'AAA' } });
        const [text, pic] = req.contents[0].parts;
        assert.ok(text.text.startsWith(ai.DEFAULT_TITLE_PROMPT), 'no prompt given: the default');
        assert.match(text.text, /Answer with JSON only/);
        assert.match(text.text, /Folder \/ series name: 总裁追妻/);
        assert.match(text.text, /A CEO chases his wife\./);
        assert.deepEqual(pic, { inlineData: { mimeType: 'image/jpeg', data: 'AAA' } });
        assert.equal(req.generationConfig.responseMimeType, 'application/json');
        const own = ai.buildTitleRequest({ prompt: 'My prompt', seriesName: 'x', image: null });
        assert.ok(own.contents[0].parts[0].text.startsWith('My prompt'));
        assert.equal(own.contents[0].parts.length, 1, 'no poster: text only');
    });

    test('the titles are read from JSON, a fenced reply, or JSON inside words', () => {
        const body = { titles: [{ khmer: 'ក', english: 'A', why: 'w' }, { khmer: '', english: 'empty' }, { khmerTitle: 'ខ' }], best: 'ខ' };
        assert.deepEqual(ai.parseTitles(JSON.stringify(body)), { titles: [{ khmer: 'ក', english: 'A', why: 'w' }, { khmer: 'ខ', english: '', why: '' }], best: 'ខ' });
        assert.equal(ai.parseTitles('```json\n' + JSON.stringify(body) + '\n```').best, 'ខ');
        assert.equal(ai.parseTitles('Here you go: ' + JSON.stringify(body) + ' Enjoy').titles.length, 2);
        assert.equal(ai.parseTitles(JSON.stringify({ titles: [{ khmer: 'គ' }] })).best, 'គ', 'no best: the first');
        assert.equal(ai.parseTitles('no json'), null);
        assert.equal(ai.parseTitles(JSON.stringify({ titles: [] })), null);
    });

    test('the cover prompt is the user\'s, made general, with the exact title and the notes', () => {
        assert.match(ai.DEFAULT_IMAGE_PROMPT, /Replace the original Chinese title with Khmer text/);
        assert.doesNotMatch(ai.DEFAULT_IMAGE_PROMPT, /three characters|restaurant|yellow/i, 'nothing from one particular poster');
        const p = ai.buildImagePrompt('', 'លោកប្រធានតាមស្នេហ៍ភរិយាផ្ដាច់ការ', 'Keep the three characters.');
        assert.match(p, /\*\*Exact Khmer title:\*\*\nលោកប្រធានតាមស្នេហ៍ភរិយាផ្ដាច់ការ\n/);
        assert.match(p, /MORE ABOUT THIS POSTER\n\nKeep the three characters\./);
        assert.doesNotMatch(p, /\{title\}|\{notes\}/);
        assert.doesNotMatch(ai.buildImagePrompt('', 'ក', ''), /MORE ABOUT/, 'no notes: no notes section');
        // A prompt the user rewrote without the placeholders still gets the title and notes.
        const own = ai.buildImagePrompt('Put the title on it.', 'ក', 'gold');
        assert.match(own, /Put the title on it\./);
        assert.match(own, /gold/);
        assert.match(own, /Exact Khmer title:\nក$/);
    });

    test('the drama\'s title in a folder name: episode counts, sizes and tags go; English over Chinese', () => {
        const t = 'The Fake Girlfriend Is Actually the Real Boss';
        assert.equal(ai.titleFromFolder('The fake girlfriend is actually the real boss'), 'The fake girlfriend is actually the real boss');
        assert.equal(ai.titleFromFolder(`[1080p] ${t} (EP1-80)`), t);
        assert.equal(ai.titleFromFolder(`假女友竟是真老板 ${t} 第1-80集`), t);
        assert.equal(ai.titleFromFolder('The.Fake.Girlfriend.EP01-80.1080p'), 'The Fake Girlfriend');
        assert.equal(ai.titleFromFolder('D:\\Dramas\\The CEO Secret Wife'), 'The CEO Secret Wife');
        assert.equal(ai.titleFromFolder('总裁追妻 1-60集'), '总裁追妻');
        assert.equal(ai.titleFromFolder('总裁追妻（全集）'), '总裁追妻');
        assert.equal(ai.titleFromFolder('123'), '');
    });

    test('with the original title, every Khmer title must keep its meaning, Title 1 closest to it', () => {
        const t = 'The Fake Girlfriend Is Actually the Real Boss';
        const text = ai.buildTitleRequest({ prompt: '', seriesName: t, originalTitle: t, image: null }).contents[0].parts[0].text;
        const rule = text.indexOf(`THE DRAMA'S ORIGINAL TITLE: "${t}"`);
        assert.ok(rule > ai.DEFAULT_TITLE_PROMPT.length - 1, 'right after the user\'s prompt');
        assert.ok(rule < text.indexOf('Answer with JSON only'), 'before the answer format and the material');
        assert.match(text, /Title 1 must be the closest natural Khmer version of this title/);
        assert.match(text, /BEST TITLE FOR THE COVER must also keep this title's meaning/);
        assert.match(text, /MATERIAL:\nOriginal title: The Fake Girlfriend/);
        assert.doesNotMatch(text, /Folder \/ series name/, 'not twice');
        assert.doesNotMatch(ai.buildTitleRequest({ prompt: '', seriesName: 'x', image: null }).contents[0].parts[0].text, /ORIGINAL TITLE/, 'no title known: no rule');
    });

    test('the poster in an episodes folder: one named like a poster, else the biggest picture', () => {
        assert.equal(ai.pickPoster([{ name: 'EP01.mp4', size: 9e8 }, { name: 'a.jpg', size: 900 }, { name: '海报.png', size: 100 }]), '海报.png');
        assert.equal(ai.pickPoster([{ name: 'a.jpg', size: 900 }, { name: 'b.webp', size: 5000 }]), 'b.webp');
        assert.equal(ai.pickPoster([{ name: 'EP01.mp4', size: 9e8 }, { name: 'notes.txt', size: 10 }]), null);
        assert.equal(ai.pickPoster([{ name: 'huge.jpg', size: 50 * 1024 * 1024 }]), null, 'too big to send');
    });
});

describe('cover routes', () => {
    const { registerCoverAi } = require('../backend/routes/cover-ai');
    const createRenderRouter = require('../backend/routes/render');
    let server, base, dir, poster, calls, storage, textOnly = [];
    const post = async (url, body) => {
        const res = await fetch(`${base}/api${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        return { status: res.status, ...(await res.json()) };
    };

    before(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'series-cover-'));
        poster = path.join(dir, 'poster.jpg');
        fs.writeFileSync(poster, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 9, 0xff, 0xd9]));
        fs.writeFileSync(path.join(dir, 'EP01.mp4'), 'video');
        calls = [];
        const app = express();
        app.use(express.json({ limit: '30mb' }));
        const router = express.Router();
        registerCoverAi(router, {
            pictureKeys: (given) => given.filter((k) => !k.startsWith('cc_')),
            textOnlyKeys: () => textOnly,
            generate: async (key, model, payload) => {
                calls.push({ key, model, payload });
                return { success: true, text: JSON.stringify({ titles: [{ khmer: 'លោកប្រធាន', english: 'The CEO', why: 'hook' }], best: 'លោកប្រធាន' }) };
            },
            askTitles: async (keys, ask) => { const { r, parsed } = await ask(keys[0]); return parsed ? { ok: true, parsed } : { ok: false, result: r }; },
            failure: (res, r) => res.status(r.status || 500).json({ success: false, error: r.error }),
        });
        app.use('/api', router);
        storage = require('../backend/lib/paths').STORAGE_BASE;
        app.use('/api', createRenderRouter({ upload: { any: () => (q, s, n) => n() }, renderVideo() {}, cancelRender: () => true, getRenderProgress: () => ({ status: 'idle' }) }));
        server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
        base = `http://127.0.0.1:${server.address().port}`;
    });
    after(() => {
        server.close();
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(path.join(storage, 'covers', 'series-test1.jpg'), { force: true });
    });

    test('the episodes folder gives the poster and the drama\'s title', async () => {
        const r = await post('/cover-folder', { folder: dir });
        assert.equal(r.path, poster);
        assert.equal(r.originalTitle, ai.titleFromFolder(path.basename(dir)));
        assert.equal((await post('/cover-folder', { folder: '\\\\server\\share' })).path, null);
    });

    test('titles: the poster goes with the prompt; no Google key, no request', async () => {
        const r = await post('/cover-titles', { posterPath: poster, seriesName: '总裁', originalTitle: 'The CEO Chases His Wife', apiKeys: ['AIza1'], model: 'gemini-3.8-flash' });
        assert.equal(r.success, true, r.error);
        assert.equal(r.best, 'លោកប្រធាន');
        const sent = calls.pop();
        assert.match(sent.payload.contents[0].parts[0].text, /THE DRAMA'S ORIGINAL TITLE: "The CEO Chases His Wife"/);
        assert.equal(sent.key, 'AIza1');
        assert.equal(sent.payload.contents[0].parts[1].inlineData.mimeType, 'image/jpeg');
        assert.equal((await post('/cover-titles', { posterPath: poster, apiKeys: ['cc_only'] })).status, 400);
        assert.equal((await post('/cover-titles', { posterPath: path.join(dir, 'EP01.mp4'), apiKeys: ['AIza1'] })).status, 400, 'not a picture');
    });

    test('with only CodeCraft, titles come from the drama\'s title, without the poster', async () => {
        textOnly = ['cc_1'];
        try {
            const r = await post('/cover-titles', { posterPath: poster, originalTitle: 'The CEO Chases His Wife', apiKeys: [] });
            assert.equal(r.success, true, r.error);
            const sent = calls.pop();
            assert.equal(sent.key, 'cc_1');
            assert.equal(sent.payload.contents[0].parts.length, 1, 'no picture: it takes none');
            assert.equal((await post('/cover-titles', { posterPath: poster, apiKeys: [] })).status, 400, 'nothing but the poster: CodeCraft can\'t');
        } finally { textOnly = []; }
    });

    test('titles are read out of other words, and a cut-off answer keeps its complete ones', () => {
        const json = JSON.stringify({ synopsis: 'រឿង "មួយ"', titles: [{ khmer: 'មួយ', why: 'a' }, { khmer: 'ពីរ', why: 'b' }], best: 'ពីរ' });
        assert.equal(ai.parseTitles('Here:\n```json\n' + json + '\n```\nEnjoy!').best, 'ពីរ');
        const cut = json.slice(0, json.indexOf('"b"'));
        assert.deepEqual(ai.parseTitles(cut).titles.map((t) => t.khmer), ['មួយ']);
        assert.equal(ai.readTitlesJson(cut).synopsis, 'រឿង "មួយ"');
        assert.equal(ai.parseTitles('Sorry, I can\'t.'), null);
    });

    test('the cover prompt for Google Flow has the title and the notes in it', async () => {
        const r = await post('/cover-flow-prompt', { title: 'លោកប្រធាន', notes: 'Keep the gold title.', prompt: '' });
        assert.equal(r.success, true, r.error);
        assert.match(r.text, /Replace the original Chinese title with Khmer text/);
        assert.match(r.text, /លោកប្រធាន/);
        assert.match(r.text, /Keep the gold title\./);
        assert.match((await post('/cover-flow-prompt', { title: 'ក', prompt: 'Mine: {title}' })).text, /^Mine: ក$/);
        assert.equal((await post('/cover-flow-prompt', { title: '  ' })).status, 400, 'no title');
        assert.equal((await fetch(`${base}/api/cover-image`, { method: 'POST' })).status, 404, 'no AI picture any more');
    });

    test('the series cover waits in storage, then is copied beside the full video', async () => {
        const JPEG = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 0xff, 0xd9]).toString('base64')}`;
        const kept = await post('/save-cover', { stash: 'test1', image: JPEG });
        assert.equal(kept.success, true, kept.error);
        assert.equal(kept.path, path.join(storage, 'covers', 'series-test1.jpg'));
        const full = path.join(dir, 'Drama_Dubbed_full.mp4');
        fs.writeFileSync(full, 'video');
        const beside = await post('/save-cover', { fromStash: 'test1', outputPath: full });
        assert.equal(beside.success, true, beside.error);
        assert.equal(beside.path, path.join(dir, 'Drama_Dubbed_full_cover.jpg'));
        assert.deepEqual(fs.readFileSync(beside.path), fs.readFileSync(kept.path));
        assert.equal((await post('/save-cover', { fromStash: 'nope', outputPath: full })).status, 400);
        assert.equal((await post('/save-cover', { stash: '../../x', image: JPEG })).path, path.join(storage, 'covers', 'series-x.jpg'), 'the id stays a name');
        fs.rmSync(path.join(storage, 'covers', 'series-x.jpg'), { force: true });
    });
});
