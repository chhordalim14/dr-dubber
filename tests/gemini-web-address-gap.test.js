// Gemini Web Router (backend/lib/gemini-web-router.js): Gmails that share one outside address
// (most often this PC's) send their requests a few seconds apart, never all at the same moment;
// a Gmail alone on its address never waits; a stopped job stops waiting. The real router code
// against a fake Python service.
const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gweb-gap-test-'));
process.env.APP_STORAGE_DIR = tmp;
const { getGeminiWebRouter } = require('../backend/lib/gemini-web-router');

const DIR = path.join(tmp, 'gemini_web');
const GAP = 150;
const PAYLOAD = { contents: [{ role: 'user', parts: [{ text: 'Translate this.' }] }] };

function setup(gmails) {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(path.join(DIR, 'accounts.json'), JSON.stringify(gmails.map((g) => ({ enabled: true, ...g }))));
    const gw = getGeminiWebRouter();
    gw._settings = null;
    gw.inFlight.clear();
    gw.nextStartAt.clear();
    gw.addressGapMs = GAP;
    gw.addressJitterMs = 0;
    gw.ensureService = async () => true;
    gw.keepSessionsAlive = async () => {};
    const sent = []; // [account id, time the request reached the service]
    gw.call = async (pathname, body) => {
        if (pathname === '/generate') { sent.push([body.account, Date.now()]); return { ok: true, text: 'ok', email: body.account }; }
        return { ok: true, accounts: [] };
    };
    return { gw, sent };
}

describe('Gemini Web Router: requests from one address are spaced out', () => {
    beforeEach(() => { getGeminiWebRouter()._settings = null; });

    test('Gmails on this PC send one after another, at least the gap apart', async () => {
        const { gw, sent } = setup(['a', 'b', 'c'].map((id) => ({ id, email: `${id}@gmail.com` })));
        // When each request's turn came (the request then goes to the service): what the gap spaces.
        const turns = [];
        const send = gw.generateOnce.bind(gw);
        gw.generateOnce = (...args) => { turns.push(Date.now()); return send(...args); };
        const results = await Promise.all(['a', 'b', 'c'].map((id) => gw.generate(`gweb:${id}`, PAYLOAD)));
        delete gw.generateOnce;
        assert.ok(results.every((r) => r.success));
        assert.equal(sent.length, 3);
        const times = turns.sort((x, y) => x - y);
        assert.equal(times.length, 3);
        for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= GAP - 15, `request ${i + 1} waited the gap (${times[i] - times[i - 1]} ms)`);
    });

    test('the log shows each request and how long after the last one from this address it went', async () => {
        const { gw } = setup(['a', 'b'].map((id) => ({ id, email: `${id}@gmail.com` })));
        // 300 ms, not GAP: the log gives the gap to 0.1 s, and 150 ms sits on the rounding edge
        // (a timer on time logs 0.150 s as "0.1"). 300 ms logs "0.3" whether a timer is a ms early or late.
        const gap = 300;
        gw.addressGapMs = gap;
        gw.lastSentAt.clear();
        const lines = [];
        const log = console.log;
        console.log = (...args) => { lines.push(args.join(' ')); };
        try {
            await gw.generate('gweb:a', PAYLOAD);
            await gw.generate('gweb:b', PAYLOAD);
        } finally { console.log = log; }
        const sent = lines.filter((l) => l.includes('request sent from'));
        assert.equal(sent.length, 2);
        assert.match(sent[0], /a@gmail\.com: request sent from this PC's address$/);
        const m = sent[1].match(/b@gmail\.com: request sent from this PC's address, ([\d.]+) s after the last one/);
        assert.ok(m, sent[1]);
        assert.ok(Number(m[1]) >= (gap - 50) / 1000, `the gap is in the log (${m[1]} s)`);
    });

    test('Gmails on different addresses do not wait for each other', async () => {
        const { gw, sent } = setup([
            { id: 'a', email: 'a@gmail.com' },
            { id: 'b', email: 'b@gmail.com', proxy: 'http://own1:1' }
        ]);
        gw.addressGapMs = 3000;
        const t0 = Date.now();
        await Promise.all(['a', 'b'].map((id) => gw.generate(`gweb:${id}`, PAYLOAD)));
        assert.equal(sent.length, 2);
        assert.ok(sent.every(([, t]) => t - t0 < 1500), 'both go at once');
    });

    test('a Gmail alone on its address never waits', async () => {
        const { gw, sent } = setup([{ id: 'a', email: 'a@gmail.com' }]);
        gw.addressGapMs = 3000;
        const t0 = Date.now();
        await gw.generate('gweb:a', PAYLOAD);
        await gw.generate('gweb:a', PAYLOAD);
        assert.equal(sent.length, 2);
        assert.ok(Date.now() - t0 < 1500, 'no gap for a lone Gmail');
    });

    test('a job stopped while waiting for its turn sends nothing and lets the Gmail go', async () => {
        const { gw, sent } = setup(['a', 'b'].map((id) => ({ id, email: `${id}@gmail.com` })));
        gw.addressGapMs = 5000;
        await gw.generate('gweb:a', PAYLOAD); // takes the first turn; the next is 5 s away
        const ctrl = new AbortController();
        const p = gw.generate('gweb:b', PAYLOAD, ctrl.signal);
        setTimeout(() => ctrl.abort(), 30);
        await assert.rejects(p, { name: 'AbortError' });
        assert.equal(sent.length, 1, 'b never reached the service');
        assert.equal(gw.inFlight.get('b') || 0, 0, 'b is free again');
    });
});
