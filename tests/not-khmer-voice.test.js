// The real /api/generate-audio route of backend/server.js, with a fake voice worker: a Khmer
// voice is never sent a line it can't say. 2026-12-21: the Thai "พอ!" got "No audio was
// received" from Microsoft on every try, was retried for minutes, and Dub Whole Series stopped.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { forKhmerVoice } = require('../backend/lib/text-rules');

const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'backend', 'server.js'), 'utf8').replace(/\r\n/g, '\n');
const start = serverSrc.indexOf("app.post('/api/generate-audio'");
const end = serverSrc.indexOf('// (5b. /api/generate-batch-audio was removed');
const route = serverSrc.slice(start, end);

let server, base;
const sent = []; // what the voice worker was asked to say
before(async () => {
    const app = express();
    app.use(express.json());
    const presets = { Male: { gender: 'Male', baseVoice: 'km-KH-PisethNeural', pitch: '+0Hz', rate: '+0%' } };
    const ttsWorker = {
        usable: () => true,
        request: (job) => { sent.push(job); return { promise: Promise.resolve({ success: true, duration: 1 }), cancel() { } }; },
    };
    new Function('app', 'ttsWorker', 'forKhmerVoice', 'resolveCharacterPreset', `
        const ttsCache = new Map(), setTtsCache = () => { }, fs = { existsSync: () => false };
        const PYTHON_CMD = 'python', getPythonScriptPath = (n) => n, resolveAudioOutputFile = () => '/tmp/out.mp3';
        const getEmotionProsody = (e, pitch, volume, speed, rate) => ({ rate, pitch, volume });
        const applyFitRate = (rate) => rate;
        const getTtsCacheKey = (...a) => a.join('|');
        ${route}
    `)(app, ttsWorker, forKhmerVoice, (c) => presets[c] || presets.Male);
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const say = async (body) => {
    const res = await fetch(`${base}/api/generate-audio`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
};

describe('the Khmer voice is sent only what it can say', () => {
    test('the route is found in the source', () => {
        assert.ok(start > 0 && end > start && route.includes('forKhmerVoice(text)'), 'markers moved - update this test');
    });

    test('a line in Thai is answered at once (not retried), and never sent to Microsoft', async () => {
        sent.length = 0;
        const r = await say({ text: 'พอ!', gender: 'Male' });
        assert.equal(r.status, 422);
        assert.equal(r.data.errorCode, 'NOT_KHMER');
        assert.match(r.data.error, /^Not Khmer: "พอ!"/);
        assert.equal(sent.length, 0);
    });

    test('a stray foreign word is not sent; Khmer is sent as it is', async () => {
        sent.length = 0;
        assert.equal((await say({ text: 'គ្រប់ហើយ 够了', gender: 'Male' })).data.success, true);
        assert.equal((await say({ text: 'គ្រប់ហើយ!', gender: 'Male' })).data.success, true);
        assert.deepEqual(sent.map((j) => j.text), ['គ្រប់ហើយ', 'គ្រប់ហើយ!']);
    });

    test('another language\'s voice is left alone', async () => {
        sent.length = 0;
        assert.equal((await say({ text: 'พอ!', voice: 'th-TH-NiwatNeural' })).data.success, true);
        assert.deepEqual(sent.map((j) => j.text), ['พอ!']);
    });
});
