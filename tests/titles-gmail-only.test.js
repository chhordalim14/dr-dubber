// Titles with only Gmail accounts (Gemini Web Router) and no API key: Title AI and the series
// cover's Suggest titles, through the app's real routes. The Router itself is faked: no network.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'titles-gmail-'));
process.env.APP_STORAGE_DIR = dir;
process.env.APP_SHARED_DIR = dir;
const express = require('express');
const { getGeminiWebRouter } = require('../backend/lib/gemini-web-router');
const createGeminiRouter = require('../backend/routes/gemini');

const gw = getGeminiWebRouter();
const sent = [];
let server, base;
before(async () => {
  gw.settings = () => ({ useForDubbing: true, routerFirst: true, gmailOnly: true, taskSplit: false });
  gw.keysForDubber = () => ['gweb:a1'];
  gw.generate = async (key, payload) => {
    sent.push({ key, parts: payload.contents[0].parts });
    const t = { khmer: 'លោកប្រធាន', khmerTitle: 'លោកប្រធាន' };
    return { success: true, text: 'Here you go:\n```json\n' + JSON.stringify({ synopsis: 'រឿង', titles: [t], best: t.khmer }) + '\n```' };
  };
  const app = express();
  app.use(express.json({ limit: '30mb' }));
  app.use('/api', createGeminiRouter({}));
  server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  base = `http://127.0.0.1:${server.address().port}/api`;
});
after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
const post = async (url, body) => (await fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();

test('Title AI: a Gmail answers', async () => {
  const r = await post('/suggest-movie-title', { originalTitle: 'The CEO', apiKeys: [] });
  assert.equal(r.success, true, r.message);
  assert.equal(r.data[0].khmerTitle, 'លោកប្រធាន');
  assert.equal(sent.pop().key, 'gweb:a1');
});

test('Suggest titles: a Gmail answers, and gets the poster', async () => {
  const posterPath = path.join(dir, 'poster.jpg');
  fs.writeFileSync(posterPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  const r = await post('/cover-titles', { posterPath, apiKeys: [] });
  assert.equal(r.success, true, r.message);
  assert.equal(r.best, 'លោកប្រធាន');
  assert.equal(sent.pop().parts[1].inlineData.mimeType, 'image/jpeg');
});

test('the window does not ask for an API key while a Gmail is ready', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'js', 'studio-main.js'), 'utf8');
  assert.match(src, /!keys\.length && !window\.textAi\?\.ready\(\) && !\(await routerHasGmails\(\)\)/);
});
