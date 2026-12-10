// Gemini Web Router: signing a Gmail in again from its own line, and getting off a dead proxy
// without the proxy menu (backend/lib/gemini-web-router.js signInAgain, routes/gemini-web.js).
// Before: "Sign in again" went through the Add form, where "No proxy" kept the Gmail's old,
// dead proxy - so you had to pick No proxy in the menu and Save first.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gweb-signin-test-'));
process.env.APP_STORAGE_DIR = tmp;
const { getGeminiWebRouter } = require('../backend/lib/gemini-web-router');

const DIR = path.join(tmp, 'gemini_web');
const DEAD = 'http://u:p@10.0.0.1:8000';
const OWN = 'http://u:p@10.0.0.2:8000';

let gw;
let started;
beforeEach(() => {
    fs.rmSync(DIR, { recursive: true, force: true });
    fs.mkdirSync(path.join(DIR, 'cookies'), { recursive: true });
    fs.writeFileSync(path.join(DIR, 'accounts.json'), JSON.stringify([
        { id: 'g1', email: 'a@gmail.com', enabled: true, proxy: DEAD, autoProxy: false, proxySource: 'typed' }
    ]));
    fs.writeFileSync(path.join(DIR, 'settings.json'), '{}');
    gw = getGeminiWebRouter();
    gw._settings = null;
    gw.proxyDeadSince.clear();
    started = [];
    gw.startSignIn = async (id, password) => { started.push({ id, password, acc: gw.accounts().find(a => a.id === id) }); return { state: 'working' }; };
    gw.ownProxies = () => [{ id: 'p0', url: OWN }];
    gw.findWorkingProxies = async ({ ownOnly }) => (ownOnly ? [{ proxy: OWN, ip: '2.2.2.2', source: 'own' }] : []);
});

test("'pc' drops the dead proxy before the sign-in", async () => {
    await gw.signInAgain('g1', 'pw', 'pc');
    assert.equal(started.length, 1);
    assert.equal(started[0].password, 'pw');
    assert.equal(started[0].acc.proxy, null);
    assert.equal(started[0].acc.autoProxy, false);
});

test("'auto' gives it one of your own proxies before the sign-in", async () => {
    await gw.signInAgain('g1', 'pw', 'auto');
    assert.equal(started[0].acc.proxy, OWN);
    assert.equal(started[0].acc.autoProxy, true);
});

test("'auto' with no spare proxy signs in from this PC (a proxy follows after)", async () => {
    gw.findWorkingProxies = async () => [];
    await gw.signInAgain('g1', 'pw', 'auto');
    assert.equal(started[0].acc.proxy, null);
    assert.equal(started[0].acc.autoProxy, true);
});

test("'keep' leaves the proxy as it is", async () => {
    await gw.signInAgain('g1', 'pw', 'keep');
    assert.equal(started[0].acc.proxy, DEAD);
});

test('no password: refused, nothing changed', async () => {
    await assert.rejects(gw.signInAgain('g1', '', 'pc'), /password/i);
    assert.equal(started.length, 0);
    assert.equal(gw.accounts()[0].proxy, DEAD);
});

test('status marks a Gmail whose proxy does not answer', async () => {
    gw.envReady = () => true;
    gw.ensureService = async () => true;
    gw.libInfo = () => ({});
    gw.call = async () => ({ accounts: [{ id: 'g1', state: 'error', error: 'curl: (56) CONNECT tunnel failed, response 502' }] });
    const st = await gw.status();
    assert.equal(st.accounts[0].proxyDead, true);
    assert.ok(!/u:p@/.test(st.accounts[0].proxy), 'proxy password never sent to the page');
    gw.call = async () => ({ accounts: [{ id: 'g1', state: 'signed_out', error: 'Signed out' }] });
    assert.equal((await gw.status()).accounts[0].proxyDead, false);
});

test('route: Add with "No proxy" clears an old Gmail\'s proxy; signin passes the address', async () => {
    const express = require('express');
    const app = express();
    app.use(express.json());
    gw.envReady = () => true;
    app.use('/api/gemini-web', require('../backend/routes/gemini-web')());
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}/api/gemini-web`;
    try {
        const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
        let r = await post('/accounts', { email: 'a@gmail.com', password: 'pw', noProxy: true });
        assert.equal(r.success, true, r.error);
        assert.equal(started[0].acc.proxy, null);

        fs.writeFileSync(path.join(DIR, 'accounts.json'), JSON.stringify([{ id: 'g1', email: 'a@gmail.com', enabled: true, proxy: DEAD }]));
        r = await post('/accounts/g1/signin', { password: 'pw', address: 'pc' });
        assert.equal(r.success, true, r.error);
        assert.equal(started[1].acc.proxy, null);

        r = await post('/accounts/g1/signin', { password: 'pw', address: 'bogus' }); // unknown: keep
        assert.equal(r.success, true, r.error);
    } finally { server.close(); }
});
