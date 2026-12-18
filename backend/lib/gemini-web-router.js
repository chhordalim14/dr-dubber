// Gemini Web Router: DR Dubber's transcribe / translate requests answered by gemini.google.com
// with spare Gmail accounts instead of API keys (no key, no API quota; each free account has its
// own credits). Pieces:
//  - python/gemini_web_server.py: one Gemini connection per Gmail from its saved sign-in
//    cookies (no browser), round robin, credits. Runs in its own small venv (gemini_webapi).
//  - Add Gmail: email + password typed into a hidden Chrome (lib/gemini-web.js drives it);
//    when Google asks for a code the app shows a box for it; the cookies are then saved and
//    Chrome closes. Passwords are never stored.
//  - Each ready account is a pool key "gweb:<id>" (keysForDubber), so the existing key rotation,
//    lanes and retries in routes/gemini.js work unchanged; executeGeminiGenerate hands such a
//    key to generate() here. Transcription then retimes the lines on the PC (gemini-web-timing).

const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { STORAGE_BASE } = require('./paths');
const { trackProcess } = require('./process-tracker');
const { GeminiWebSession } = require('./gemini-web');
const { parseProxyString, maskProxyUrl } = require('./proxy');

const KEY_PREFIX = 'gweb:';
const DIR = path.join(STORAGE_BASE, 'gemini_web');
const ACCOUNTS_FILE = path.join(DIR, 'accounts.json');
const SETTINGS_FILE = path.join(DIR, 'settings.json');
const COOKIE_DIR = path.join(DIR, 'cookies');
const PROXY_HISTORY_FILE = path.join(DIR, 'proxy_history.json'); // free proxies that worked before
const ENV_DIR = path.join(os.homedir(), 'DR Dubber Gemini Web');
const isWin = process.platform === 'win32';
// The sign-in Chrome profiles live here, outside the app folder: Chrome puts its built-in
// extensions (with their own *.test.js files) in them, which `npm test` would pick up.
const PROFILE_DIR = path.join(ENV_DIR, 'profiles');
const VENV_PY = path.join(ENV_DIR, 'venv', isWin ? 'Scripts\\python.exe' : 'bin/python');
const SERVER_SCRIPT = path.join(__dirname, '..', 'python', 'gemini_web_server.py').replace('app.asar', 'app.asar.unpacked');
// gemini_webapi 2.1.0 and later need Python 3.11+ (2.0.0 was the last for 3.10): a PC with only
// Python 3.10 made a 3.10 venv and pip found no 2.1.1 for it, so Install always failed there
// (2026-11-28). The PC's Python is used only from 3.11 on.
const MIN_PY = [3, 11];
// When the PC has no Python 3.11+, the app's own Python is used (backend/python_env: the embeddable
// Python 3.11 the installer ships). It has no venv module, so the library goes into LIB_DIR with
// pip --target, and LIB_DIR is put first on sys.path when the Router's Python runs.
// A copy run from its source folder (npm start) has no backend/python_env until
// setup_python_env.bat is run, and Install then failed on a PC with only Python 3.10 (2026-12-10):
// it uses the installed DR Dubber's Python instead - the same embeddable 3.11 - and the library
// folder that copy already filled. Only read from there; the library always goes into LIB_DIR.
const BUNDLED_PY = (() => {
    const own = path.join(__dirname, '..', 'python_env', isWin ? 'python.exe' : 'bin/python3').replace('app.asar', 'app.asar.unpacked');
    if (!isWin || fs.existsSync(own)) return own;
    const bases = [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'), process.env.ProgramFiles].filter(Boolean);
    const installed = bases.flatMap(b => ['DR Dubber Pro', 'DR Dubber'].map(n => path.join(b, n, 'resources', 'app.asar.unpacked', 'backend', 'python_env', 'python.exe')));
    return installed.find(f => fs.existsSync(f)) || own;
})();
const LIB_DIR = path.join(ENV_DIR, 'lib');
const LIB_VERSION = '2.1.1';
const SERVICE_PORT = 8790;
const SIGNIN_TIMEOUT_MS = 6 * 60 * 1000;
const KEEPER_MS = 10 * 60 * 1000;           // how often sign-ins are checked

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Google cookies from Chrome, by name. Some names exist once per Google site (OSID: one for
// gemini.google.com, others for mail/myaccount...): gemini.google.com's copy wins, then
// .google.com's. Since 2026-11-24 Gemini needs SID and its own OSID besides __Secure-1PSID(TS).
function googleCookieJar(cookies) {
    const rank = (d) => (/(^|\.)gemini\.google\.com$/.test(d) ? 2 : (d === '.google.com' || d === 'google.com') ? 1 : 0);
    const jar = {};
    cookies.filter(c => /(^|\.)google\.com$/.test(c.domain))
        .sort((a, b) => rank(a.domain) - rank(b.domain))
        .forEach(c => { jar[c.name] = c.value; });
    return jar;
}
const abortError = () => Object.assign(new Error('Aborted'), { name: 'AbortError' });
const QUOTA_WAIT_DEFAULT_MS = 30 * 60 * 1000; // out of credits and Google gave no reset time
const CANCEL_SETTLE_MS = 10000; // how long a stopped request may take to let go of its Gmail
// Gmails that share one outside address (most often this PC's) send their requests at least this
// far apart, plus a random part, so Google never sees a burst of Gmails from one address at the
// same moment (8 tabs used to send 8 at once). A request takes 30 s to minutes, so it costs little.
const ADDRESS_GAP_MS = 5000;
const ADDRESS_JITTER_MS = 5000; // so 5-10 s apart
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } };
function writeJson(f, data) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    try {
        fs.writeFileSync(`${f}.tmp`, JSON.stringify(data, null, 1));
        fs.renameSync(`${f}.tmp`, f);
    } catch (e) {
        fs.writeFileSync(f, JSON.stringify(data, null, 1));
        try { if (fs.existsSync(`${f}.tmp`)) fs.unlinkSync(`${f}.tmp`); } catch (_) {}
    }
}

function run(cmd, args, onLine) {
    return new Promise((resolve) => {
        const p = spawn(cmd, args, { windowsHide: true });
        trackProcess(p);
        let out = '';
        const take = (d) => {
            const s = d.toString('utf8');
            out += s;
            if (onLine) s.split(/\r?\n/).filter(Boolean).forEach(onLine);
        };
        p.stdout.on('data', take);
        p.stderr.on('data', take);
        p.on('error', (e) => resolve({ code: -1, out: String(e.message) }));
        p.on('close', (code) => resolve({ code, out }));
    });
}

// pip --target --upgrade replaces a package's folder but leaves the old version's .dist-info
// beside the new one, and importlib.metadata / pip freeze then report the old version. Keep the
// newest .dist-info of each package: the one pip just wrote (also after a rollback to an older one).
function tidyLibDir() {
    let names;
    try { names = fs.readdirSync(LIB_DIR).filter(n => n.endsWith('.dist-info')); } catch (e) { return; }
    const groups = new Map();
    for (const n of names) {
        const key = n.replace(/-[^-]+\.dist-info$/, '').toLowerCase().replace(/[-_.]+/g, '_');
        let at = 0;
        try { at = fs.statSync(path.join(LIB_DIR, n)).mtimeMs; } catch (e) { }
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push({ n, at });
    }
    for (const list of groups.values()) {
        list.sort((a, b) => b.at - a.at);
        for (const { n } of list.slice(1)) fs.rmSync(path.join(LIB_DIR, n), { recursive: true, force: true });
    }
}

function findChrome() {
    const pf = [process.env['PROGRAMFILES'], process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean);
    const list = isWin
        ? [...pf.map(p => path.join(p, 'Google', 'Chrome', 'Application', 'chrome.exe')), ...pf.map(p => path.join(p, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))]
        : ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'];
    return list.find(p => fs.existsSync(p)) || null;
}

function freePort() {
    return new Promise((resolve, reject) => {
        const s = net.createServer();
        s.unref();
        s.on('error', reject);
        s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
    });
}

// payload (Gemini API request) -> one prompt text + files for the website.
function payloadToPrompt(payload, tmpDir) {
    const EXT = { 'audio/mpeg': '.mp3', 'audio/mp3': '.mp3', 'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/ogg': '.ogg', 'audio/flac': '.flac', 'audio/aac': '.aac', 'audio/mp4': '.m4a', 'audio/webm': '.webm', 'video/mp4': '.mp4', 'video/webm': '.webm', 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };
    const texts = [];
    const files = [];
    const sys = payload && payload.systemInstruction && payload.systemInstruction.parts;
    if (Array.isArray(sys)) texts.push(sys.map(p => p.text || '').join('\n'));
    let pictures = 0;
    for (const c of (payload && payload.contents) || []) {
        for (const p of c.parts || []) {
            if (p.text) texts.push(p.text);
            const d = p.inlineData || p.inline_data;
            if (d && d.data) {
                const mime = d.mimeType || d.mime_type || 'application/octet-stream';
                const f = path.join(tmpDir, `part${files.length + 1}${EXT[mime] || '.bin'}`);
                fs.writeFileSync(f, Buffer.from(d.data, 'base64'));
                files.push(f);
                if (/^image\//.test(mime)) texts.push(`[attached picture ${++pictures}]`);
                else if (/^audio\//.test(mime)) texts.push('[the attached audio file]');
                else if (/^video\//.test(mime)) texts.push('[the attached video file]');
            }
        }
    }
    const gen = payload && payload.generationConfig;
    if (gen && (gen.responseMimeType === 'application/json' || gen.responseSchema)) {
        texts.push('Output ONLY the raw JSON. No markdown code fences, no words before or after it.');
    }
    return { prompt: texts.filter(Boolean).join('\n\n'), files };
}

function maskProxy(url) {
    return url ? String(url).replace(/\/\/([^:@/]*):[^@/]*@/, '//$1:****@') : null;
}

function stripFences(t) {
    const s = String(t || '').trim();
    const m = s.match(/^```[a-zA-Z]*\s*\n([\s\S]*?)\n?```\s*$/);
    return m ? m[1].trim() : s;
}

class GeminiWebRouter {
    constructor() {
        this.proc = null;
        this.starting = null;
        this.statusCache = { at: 0, accounts: [] };
        this.signIns = new Map(); // id -> { state, message, detail, chrome, session, password, code }
        this.inFlight = new Map(); // account id -> requests from this app being answered right now
        this.nextStartAt = new Map(); // outside address -> earliest time its next request may go (ms)
        this.lastSentAt = new Map(); // outside address -> when its last request went (ms), for the log
        this.addressGapMs = ADDRESS_GAP_MS;
        this.addressJitterMs = ADDRESS_JITTER_MS;
        this.refreshTried = new Map(); // account id -> last refresh from its Chrome profile (ms)
        this.refreshFailed = new Set(); // Gmails whose Chrome profile is signed out too (need Sign in again)
        this.proxyRotateTried = new Map(); // account id -> last auto-proxy rotation (ms)
        this.proxyDeadSince = new Map(); // account id -> when its proxy was first seen dead (ms)
        this.publicProxyCache = { at: 0, list: [] }; // cached candidate proxy URLs from public feeds
        this.failLogged = new Map(); // "id|code" -> last time that failure was logged
        this.install = { running: false, lines: [], error: null };
        this.libUpdate = { running: false, lines: [], error: null, result: null };
        this.libLatest = { at: 0, version: null, checking: false };
        this.updating = false; // the library is being updated: Gmails are out of the key pool
        this.usage = { since: Date.now(), events: [], total: {} };
        this.run = run; // tests replace it
        this.serviceError = null;
        fs.mkdirSync(COOKIE_DIR, { recursive: true });
    }

    // ---- settings / accounts ---------------------------------------------------------------
    // model: '' = each Gmail's own default (free Gmails only have Auto); thinking: standard | extended.
    // routerFirst: Gmails before API keys (see orderPool in routes/gemini.js). Read for every
    // request, so cached for a few seconds.
    settings() {
        if (this._settings && Date.now() - this._settings.at < 3000) return this._settings.value;
        const value = { useForDubbing: true, model: '', thinking: 'standard', routerFirst: true, gmailOnly: false, taskSplit: false, freeProxies: true, ...readJson(SETTINGS_FILE, {}) };
        this._settings = { at: Date.now(), value };
        return value;
    }
    setSettings(patch) {
        const clean = {};
        if ('useForDubbing' in patch) clean.useForDubbing = !!patch.useForDubbing;
        if ('routerFirst' in patch) clean.routerFirst = !!patch.routerFirst;
        if ('gmailOnly' in patch) clean.gmailOnly = !!patch.gmailOnly;
        if ('taskSplit' in patch) clean.taskSplit = !!patch.taskSplit;
        if ('freeProxies' in patch) clean.freeProxies = !!patch.freeProxies;
        if ('model' in patch) clean.model = String(patch.model || '').slice(0, 80);
        if ('thinking' in patch) clean.thinking = patch.thinking === 'extended' ? 'extended' : 'standard';
        if (clean.useForDubbing === false) {
            clean.routerFirst = false;
            clean.gmailOnly = false;
            clean.taskSplit = false;
        }
        const s = { ...this.settings(), ...clean };
        writeJson(SETTINGS_FILE, s);
        this._settings = { at: Date.now(), value: s };
        return s;
    }
    accounts() { return readJson(ACCOUNTS_FILE, []).filter(a => a && a.id); }
    saveAccounts(list) { writeJson(ACCOUNTS_FILE, list); }

    // A proxy from own list ({proxyId}) or typed in ({proxy}); '' / null = none.
    resolveProxy({ proxyId, proxy } = {}) {
        const val = proxy || (proxyId && this.ownProxies().find(x => x.id === proxyId)?.url);
        if (!val || !String(val).trim()) return null;
        const parsed = parseProxyString(String(val));
        if (!parsed) throw new Error('Could not read that proxy. Use host:port, host:port:user:pass or http://user:pass@host:port.');
        if (!/^(https?|socks5h?|socks4)$/.test(parsed.protocol)) throw new Error(`Proxy type "${parsed.protocol}" is not supported (http, https or socks5).`);
        return parsed.url;
    }

    proxyChoices() {
        try {
            return (this.settings().proxies || []).filter(p => p.enabled !== false)
                .map(p => ({ id: p.id, label: maskProxy(p.url), status: p.status || null }));
        } catch (e) { return []; }
    }

    // ---- proxies ---------------------------------------------------------------------------
    // Every Gmail gets its own outside address, so Google cannot tie them together. Your own
    // proxies come first; free public proxies only fill the gap, when settings.freeProxies is on.
    // A Gmail keeps its proxy while it works and moves only when the proxy itself is dead.
    // One Gmail may stay on this PC's own address.

    // One proxy = host + port + user (a sticky residential gateway is one host with a user per IP).
    proxyKey(u) {
        const p = u && parseProxyString(String(u));
        return p ? `${p.host}:${p.port}:${p.username || ''}`.toLowerCase() : String(u || '').toLowerCase();
    }
    ownProxies() {
        try {
            return (this.settings().proxies || []).filter(p => p.enabled !== false && p.url);
        } catch (e) { return []; }
    }
    isOwnProxy(url) {
        const k = this.proxyKey(url);
        return !!url && this.ownProxies().some(p => this.proxyKey(p.url) === k);
    }
    // own | free | typed | null (no proxy). Gmails moved by the old auto proxy were all on free ones.
    proxySourceOf(acc) {
        if (!acc || !acc.proxy) return null;
        if (this.isOwnProxy(acc.proxy)) return 'own';
        if (acc.proxySource) return acc.proxySource;
        return acc.autoProxy ? 'free' : 'typed';
    }
    chromeCanUse(url) {
        const p = url && parseProxyString(String(url));
        return !!p && !(/^socks/.test(p.protocol) && (p.username || p.password));
    }
    // The sign-in and refresh Chrome goes through the Gmail's proxy, so Google sees one address
    // from the start - except a free one, which can die in the middle of a sign-in.
    chromeProxyFor(acc) {
        if (!acc || !acc.proxy || this.proxySourceOf(acc) === 'free') return null;
        const p = parseProxyString(String(acc.proxy));
        if (p && /^socks/.test(p.protocol) && (p.username || p.password)) {
            throw new Error('Chrome cannot sign in through a SOCKS proxy with a password. Use an http proxy for this Gmail, or none.');
        }
        return p || null;
    }

    // Free proxies a Gmail worked through before are tried first next time.
    proxyHistory() { return readJson(PROXY_HISTORY_FILE, {}); }
    noteProxy(url, ok) {
        if (!url) return;
        const h = this.proxyHistory();
        const k = this.proxyKey(url);
        const e = h[k] || { url, ok: 0, fail: 0 };
        e.url = url;
        if (ok) { e.ok++; e.lastOk = Date.now(); } else { e.fail++; e.lastFail = Date.now(); }
        h[k] = e;
        const keys = Object.keys(h).sort((a, b) => Math.max(h[b].lastOk || 0, h[b].lastFail || 0) - Math.max(h[a].lastOk || 0, h[a].lastFail || 0));
        for (const old of keys.slice(300)) delete h[old];
        writeJson(PROXY_HISTORY_FILE, h);
    }
    provenFreeProxies() {
        const h = this.proxyHistory();
        const week = Date.now() - 7 * 24 * 3600 * 1000;
        return Object.values(h)
            .filter(e => e.ok > 0 && e.ok >= e.fail && (e.lastOk || 0) > week && !this.isOwnProxy(e.url))
            .sort((a, b) => (b.lastOk || 0) - (a.lastOk || 0))
            .map(e => e.url);
    }
    recentlyFailedFreeKeys() {
        const h = this.proxyHistory();
        const cutoff = Date.now() - 10 * 60 * 1000;
        const dead = new Set();
        for (const [k, e] of Object.entries(h)) {
            if (!e || this.isOwnProxy(e.url)) continue;
            if ((e.lastFail || 0) > cutoff && (e.lastFail || 0) > (e.lastOk || 0)) dead.add(k);
        }
        return dead;
    }

    async fetchPublicProxyCandidates() {
        if (this.publicProxyCache.list.length && Date.now() - this.publicProxyCache.at < 3 * 60 * 1000) {
            return this.publicProxyCache.list;
        }
        const feeds = [
            ['http', 'https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master/https.txt'],
            ['http', 'https://api.proxyscrape.com/v2/?request=displayproxies&protocol=http&timeout=3000&country=all&ssl=yes&anonymity=elite'],
            ['http', 'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt'],
            ['socks5', 'https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master/socks5.txt'],
            ['socks5', 'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt']
        ];
        const httpList = [];
        const socksList = [];
        await Promise.all(feeds.map(async ([proto, url]) => {
            const ctrl = new AbortController();
            const t = setTimeout(() => ctrl.abort(), 6000);
            try {
                const res = await fetch(url, { signal: ctrl.signal });
                if (!res.ok) return;
                const txt = await res.text();
                for (const raw of txt.split(/\r?\n/)) {
                    const s = raw.trim();
                    if (!/^\d+\.\d+\.\d+\.\d+:\d+$/.test(s)) continue;
                    (proto === 'http' ? httpList : socksList).push(`${proto}://${s}`);
                }
            } catch (e) { } finally { clearTimeout(t); }
        }));
        const uniq = [...new Set([...httpList.slice(0, 300), ...socksList.slice(0, 150)])];
        if (uniq.length) this.publicProxyCache = { at: Date.now(), list: uniq };
        return uniq;
    }

    // Tested without any Gmail's cookies (see test_proxies in gemini_web_server.py).
    async testProxies(proxies, { accountId = null, avoidIps = [], need = 3, timeoutSec = 5, maxMs = 5000 } = {}) {
        if (!proxies.length) return [];
        const r = await this.call('/test-proxies', {
            proxies, avoidIps, account: accountId, need, timeoutSec, maxMs, rounds: 2
        }, 180000).catch(() => null);
        return (r && r.proxies) || [];
    }

    // Working proxies no other Gmail uses (by proxy and by outside IP), own ones first.
    // ownOnly: only DR Router PRO's; forChrome: one the sign-in Chrome can use too.
    async findWorkingProxies({ accountId = null, need = 3, avoidProxies = [], avoidIps = [], ownOnly = false, forChrome = false } = {}) {
        if (!(await this.ensureService())) throw new Error(this.serviceError || 'Gemini Web Router service is not running.');
        const usedKeys = new Set(avoidProxies.filter(Boolean).map(u => this.proxyKey(u)));
        for (const a of this.accounts()) if (a.proxy) usedKeys.add(this.proxyKey(a.proxy));
        const usedIps = new Set(avoidIps.filter(Boolean));
        for (const live of (this.statusCache.accounts || [])) {
            if (live.ip && live.id !== accountId) usedIps.add(live.ip);
        }
        const results = [];
        const take = (found, source) => {
            for (const item of found) {
                if (results.length >= need) break;
                const k = this.proxyKey(item.proxy);
                if (usedKeys.has(k) || usedIps.has(item.ip)) continue;
                usedKeys.add(k);
                usedIps.add(item.ip);
                results.push({ ...item, source });
            }
        };

        const own = this.ownProxies()
            .filter(p => p.status !== 'offline' && !usedKeys.has(this.proxyKey(p.url)) && (!forChrome || this.chromeCanUse(p.url)))
            .map(p => p.url);
        // Bought proxies can be far away: more time, still checked twice.
        take(await this.testProxies(own, { accountId, avoidIps: [...usedIps], need, timeoutSec: 8, maxMs: 10000 }), 'own');
        if (results.length >= need || ownOnly || this.settings().freeProxies === false) return results;

        const seen = new Set();
        const recentlyFailed = this.recentlyFailedFreeKeys();
        const free = [];
        for (const u of [...this.provenFreeProxies(), ...(await this.fetchPublicProxyCandidates())]) {
            const k = this.proxyKey(u);
            if (seen.has(k) || usedKeys.has(k) || recentlyFailed.has(k)) continue;
            seen.add(k);
            free.push(u);
        }
        // Free ones must be quick both times: return as soon as enough fast ones pass.
        take(await this.testProxies(free.slice(0, 360), { accountId, avoidIps: [...usedIps], need: need - results.length, timeoutSec: 4, maxMs: 4000 }), 'free');
        return results;
    }

    // Saves `cand` as the Gmail's proxy and starts it through it. A Gmail with no cookies yet
    // (signing in next) is not checked: the proxy itself was just tested.
    async tryProxyOn(id, cand, hadCookies) {
        this.saveAccounts(this.accounts().map(a => (a.id === id ? { ...a, proxy: cand.proxy, autoProxy: true, proxySource: cand.source } : a)));
        const st = await this.reload();
        const live = st && Array.isArray(st.accounts) && st.accounts.find(a => a.id === id);
        const ok = !hadCookies || !!(live && live.state === 'ready');
        if (hadCookies && cand.source === 'free') this.noteProxy(cand.proxy, ok);
        return { ok, live };
    }

    proxyShortfallMessage() {
        const gmails = this.accounts().filter(a => a.enabled).length;
        const own = this.ownProxies().length;
        const freeOff = this.settings().freeProxies === false;
        return `No working proxy with a new address is free right now (you have ${own} proxy${own === 1 ? '' : 'ies'} of your own for ${gmails} Gmail${gmails === 1 ? '' : 's'}). `
            + (freeOff ? 'Free proxies are turned off.' : 'Try again in a few minutes (free ones come and go).');
    }

    // Gives Gmail `id` a working proxy no other Gmail uses, and checks it comes up ready on it.
    async assignAutoProxy(id, { avoidProxies = [], avoidIps = [], ownOnly = false } = {}) {
        const prevAcc = this.accounts().find(a => a.id === id);
        if (!prevAcc) throw new Error('Unknown account.');
        const hadCookies = fs.existsSync(path.join(COOKIE_DIR, `${id}.json`));
        const candidates = await this.findWorkingProxies({ accountId: id, need: 3, avoidProxies, avoidIps, ownOnly, forChrome: !hadCookies });
        if (!candidates.length) throw new Error(this.proxyShortfallMessage());
        // At most 3 tries, one address at a time: each try shows Google the session from that address.
        for (const cand of candidates) {
            const { ok, live } = await this.tryProxyOn(id, cand, hadCookies);
            if (ok) return { id, email: prevAcc.email, proxy: maskProxy(cand.proxy), ip: (live && live.ip) || cand.ip, source: cand.source };
        }
        this.saveAccounts(this.accounts().map(a => (a.id === id ? { ...a, proxy: prevAcc.proxy || null, autoProxy: !!prevAcc.autoProxy, proxySource: prevAcc.proxySource || null } : a)));
        await this.reload();
        throw new Error('The proxies passed the test, but Google did not accept this Gmail through them. Try again later.');
    }

    // A new Gmail set to Auto: one of your own proxies before it signs in, so the sign-in goes
    // through the address it will work from. Without one it signs in from this PC and gets a
    // proxy afterwards (runSignIn).
    async prepareAutoProxyForSignIn(id) {
        const cands = await this.findWorkingProxies({ accountId: id, need: 1, ownOnly: true, forChrome: true }).catch(() => []);
        if (!cands.length) return null;
        this.saveAccounts(this.accounts().map(a => (a.id === id ? { ...a, proxy: cands[0].proxy, autoProxy: true, proxySource: 'own' } : a)));
        return cands[0];
    }

    // "Give each Gmail its own address": Gmails that share an address, have none, or whose proxy
    // is dead get one; a Gmail on a free proxy moves to one of your own when one is spare; a
    // working Gmail with its own address is left alone. One Gmail may keep this PC's address.
    // One run at a time: the button and the keeper's retry (fixSharedAddresses) share it.
    // ownOnly: only your own proxies, never free ones (the keeper, which runs unasked).
    async autoAssignAllProxies({ ownOnly = false } = {}) {
        if (this.proxyFixing) throw new Error('Already giving each Gmail its own address: wait for it to finish.');
        this.proxyFixing = true;
        try { return await this.assignAllProxiesOnce({ ownOnly }); } finally { this.proxyFixing = false; }
    }

    async assignAllProxiesOnce({ ownOnly = false } = {}) {
        const list = this.accounts().filter(a => a.enabled);
        if (!list.length) throw new Error('No Gmail accounts in the router yet.');
        if (!(await this.ensureService())) throw new Error(this.serviceError || 'Gemini Web Router service is not running.');
        await this.call('/status').catch(() => null);
        const liveById = new Map(((this.statusCache && this.statusCache.accounts) || []).map(a => [a.id, a]));
        const working = (live) => live && ['ready', 'limited'].includes(live.state);
        const seenKeys = new Set();
        const seenIps = new Set();
        const kept = [];
        const todo = [];
        const upgrade = [];
        let pcTaken = false;
        // Own proxies first, so a Gmail on a bought proxy keeps it over a free one with the same IP.
        const rank = (a) => ({ own: 0, typed: 1, free: 2 }[this.proxySourceOf(a)] ?? 3);
        for (const acc of [...list].sort((a, b) => rank(a) - rank(b))) {
            const live = liveById.get(acc.id);
            const ip = (live && live.ip) || '';
            if (!acc.proxy) {
                if (!pcTaken && (!ip || !seenIps.has(ip))) { pcTaken = true; if (ip) seenIps.add(ip); kept.push({ acc, live, source: 'pc' }); }
                else todo.push(acc);
                continue;
            }
            const k = this.proxyKey(acc.proxy);
            if (working(live) && !seenKeys.has(k) && (!ip || !seenIps.has(ip))) {
                seenKeys.add(k);
                if (ip) seenIps.add(ip);
                kept.push({ acc, live, source: this.proxySourceOf(acc) });
                if (this.proxySourceOf(acc) === 'free') upgrade.push(acc);
            } else {
                todo.push(acc);
            }
        }
        const avoidProxies = kept.filter(x => x.acc.proxy).map(x => x.acc.proxy);
        const avoidIps = kept.map(x => x.live && x.live.ip).filter(Boolean);
        const prevOf = new Map(list.map(a => [a.id, { proxy: a.proxy || null, autoProxy: !!a.autoProxy, proxySource: a.proxySource || null }]));
        const assigned = [];
        const upgraded = [];

        // Several Gmails at once: save every pick, start them all with one reload, then check each.
        const applyBatch = async (accs, opts) => {
            const cands = await this.findWorkingProxies({ accountId: accs[0].id, need: accs.length + 2, avoidProxies, avoidIps, ...opts }).catch(() => []);
            const picks = new Map();
            for (const acc of accs) {
                const c = cands.shift();
                if (!c) break;
                picks.set(acc.id, c);
                avoidProxies.push(c.proxy);
                if (c.ip) avoidIps.push(c.ip);
            }
            if (!picks.size) return { done: [], left: accs, refused: [] };
            this.saveAccounts(this.accounts().map(a => {
                const c = picks.get(a.id);
                return c ? { ...a, proxy: c.proxy, autoProxy: true, proxySource: c.source } : a;
            }));
            const st = await this.reload();
            const cur = new Map(((st && st.accounts) || []).map(a => [a.id, a]));
            const done = [];
            const left = [];
            const refused = []; // given a proxy that Google then did not accept
            for (const acc of accs) {
                const c = picks.get(acc.id);
                if (!c) { left.push(acc); continue; }
                const hadCookies = fs.existsSync(path.join(COOKIE_DIR, `${acc.id}.json`));
                const live = cur.get(acc.id);
                const ok = !hadCookies || !!(live && live.state === 'ready');
                if (hadCookies && c.source === 'free') this.noteProxy(c.proxy, ok);
                if (ok) done.push({ id: acc.id, email: acc.email, proxy: maskProxy(c.proxy), ip: (live && live.ip) || c.ip, source: c.source });
                else { left.push(acc); refused.push(acc); }
            }
            return { done, left, refused };
        };
        const restore = async (accs) => {
            if (!accs.length) return;
            const ids = new Set(accs.map(a => a.id));
            this.saveAccounts(this.accounts().map(a => (ids.has(a.id) ? { ...a, ...prevOf.get(a.id) } : a)));
            await this.reload();
        };

        let pending = todo;
        for (let pass = 0; pass < 3 && pending.length; pass++) {
            const { done, left } = await applyBatch(pending, { ownOnly });
            assigned.push(...done);
            if (!done.length) break;
            pending = left;
        }
        // Not given one: back to what they had (they may still share - the page says so).
        await restore(pending);

        // Free -> own, only when one of your own proxies is spare (a working Gmail is not moved to
        // another free one).
        if (upgrade.length) {
            const { done, refused } = await applyBatch(upgrade, { ownOnly: true });
            upgraded.push(...done);
            await restore(refused); // back on the free proxy that worked
        }

        return {
            assigned,
            upgraded,
            kept: kept.length,
            failed: pending.map(a => ({ id: a.id, email: a.email, error: this.proxyShortfallMessage() })),
            summary: this.proxySummary()
        };
    }

    // For the page: how the Gmails reach Google, and which ones share an address.
    proxySummary() {
        const live = new Map(((this.statusCache && this.statusCache.accounts) || []).map(a => [a.id, a]));
        const list = this.accounts().filter(a => a.enabled);
        const count = { own: 0, free: 0, typed: 0, pc: 0 };
        const byIp = new Map();
        for (const a of list) {
            const src = this.proxySourceOf(a) || 'pc';
            count[src]++;
            const ip = live.get(a.id) && live.get(a.id).ip;
            if (ip) byIp.set(ip, [...(byIp.get(ip) || []), a.email]);
        }
        const shared = [...byIp.entries()].filter(([, emails]) => emails.length > 1).map(([ip, emails]) => ({ ip, emails }));
        // This PC's address counts as one; every other Gmail needs a proxy of your own.
        const needMore = Math.max(0, list.length - 1 - this.ownProxies().length);
        return { gmails: list.length, ...count, ownProxies: this.ownProxies().length, shared, needMore, freeProxies: this.settings().freeProxies !== false };
    }

    // A proxy that does not answer (not a Gmail Google signed out).
    proxyDead(live) {
        return !!live && live.state === 'error' && /proxy|timed? ?out|timeout|connect|tunnel|curl|ssl|refused|reset/i.test(String(live.error || ''));
    }

    // autoProxy: the app picks and changes this Gmail's proxy. proxy === undefined: keep its own.
    addAccount(email, proxy, { autoProxy = false } = {}) {
        email = String(email || '').trim().toLowerCase();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('Type a full Gmail address.');
        const list = this.accounts();
        const have = list.find(a => a.email === email);
        if (have) {
            if (autoProxy) have.autoProxy = true;
            else if (proxy !== undefined) {
                have.proxy = proxy || null;
                have.autoProxy = false;
                have.proxySource = proxy ? (this.isOwnProxy(proxy) ? 'own' : 'typed') : null;
            }
            this.saveAccounts(list);
            return have;
        }
        const acc = {
            id: `g${crypto.randomBytes(4).toString('hex')}`, email, enabled: true, addedAt: Date.now(),
            proxy: (!autoProxy && proxy) || null, autoProxy: !!autoProxy,
            proxySource: (!autoProxy && proxy) ? (this.isOwnProxy(proxy) ? 'own' : 'typed') : null
        };
        list.push(acc);
        this.saveAccounts(list);
        return acc;
    }

    // A proxy picked or typed by hand: the app does not change it.
    async setProxy(id, proxy) {
        if (!this.accounts().some(a => a.id === id)) throw new Error('Unknown account.');
        this.saveAccounts(this.accounts().map(a => (a.id === id ? { ...a, proxy: proxy || null, autoProxy: false, proxySource: proxy ? (this.isOwnProxy(proxy) ? 'own' : 'typed') : null } : a)));
        await this.reload();
    }

    async removeAccount(id) {
        this.cancelSignIn(id);
        this.saveAccounts(this.accounts().filter(a => a.id !== id));
        fs.rmSync(path.join(COOKIE_DIR, `${id}.json`), { force: true });
        fs.rmSync(path.join(PROFILE_DIR, id), { recursive: true, force: true });
        await this.reload();
    }

    async setEnabled(id, enabled) {
        this.saveAccounts(this.accounts().map(a => (a.id === id ? { ...a, enabled: !!enabled } : a)));
        await this.reload();
    }

    // ---- Python environment ----------------------------------------------------------------
    // How to run the Router's Python: its own venv (made from a Python on the PC), or the app's
    // Python with the library in LIB_DIR. null: neither is set up yet. The venv commands are the
    // ones used before the bundled Python was an option, unchanged.
    pyEnv() {
        if (fs.existsSync(VENV_PY)) {
            return {
                exe: VENV_PY, bundled: false,
                code: (src) => ['-c', src],
                script: (file, args) => ['-I', file, ...args],
                pipInstall: (args) => ['-m', 'pip', 'install', ...args],
                pipFreeze: () => ['-m', 'pip', 'freeze', '--disable-pip-version-check'],
                afterPip: () => {}
            };
        }
        if (fs.existsSync(LIB_DIR) && fs.existsSync(BUNDLED_PY)) {
            // -I keeps the user's PYTHONPATH and user site out; LIB_DIR goes first, so the
            // library's own dependencies win over the ones the app's Python already has.
            const withLib = `import sys; sys.path.insert(0, ${JSON.stringify(LIB_DIR)})`;
            return {
                exe: BUNDLED_PY, bundled: true,
                code: (src) => ['-I', '-c', `${withLib}; ${src}`],
                script: (file, args) => ['-I', '-c', `${withLib}; import runpy; sys.argv = [${JSON.stringify(file)}, *sys.argv[1:]]; runpy.run_path(${JSON.stringify(file)}, run_name='__main__')`, ...args],
                // --upgrade: without it pip leaves a package already in the target folder as it is.
                pipInstall: (args) => ['-I', '-m', 'pip', 'install', '--target', LIB_DIR, '--upgrade', '--no-warn-script-location', ...args],
                pipFreeze: () => ['-I', '-m', 'pip', 'freeze', '--path', LIB_DIR, '--disable-pip-version-check'],
                afterPip: tidyLibDir
            };
        }
        return null;
    }

    envReady() { return !!this.pyEnv() && fs.existsSync(path.join(ENV_DIR, 'ready.json')); }

    async installEnv() {
        if (this.install.running) return;
        this.install = { running: true, lines: [], error: null };
        const say = (l) => { this.install.lines.push(l); if (this.install.lines.length > 200) this.install.lines.shift(); };
        try {
            fs.mkdirSync(ENV_DIR, { recursive: true });
            const newEnough = `import sys; print(sys.version_info[:2] >= (${MIN_PY.join(', ')}))`;
            // A venv from an older Python (an Install that failed for that reason) or whose Python
            // is gone: the library can't go into it, so it is made again.
            if (fs.existsSync(VENV_PY)) {
                const v = await run(VENV_PY, ['-c', newEnough]);
                if (v.code !== 0 || !/True/.test(v.out)) {
                    say(`The private Python environment's Python is older than ${MIN_PY.join('.')} (gemini_webapi needs ${MIN_PY.join('.')}+): making it again.`);
                    fs.rmSync(path.join(ENV_DIR, 'venv'), { recursive: true, force: true });
                }
            }
            if (!this.pyEnv()) {
                const tries = isWin ? [['py', ['-3.13']], ['py', ['-3.12']], ['py', ['-3.11']], ['python', []]] : [['python3', []], ['python', []]];
                // Every Python the py launcher knows, newest first (3.14 and later too).
                if (isWin) {
                    const listed = await run('py', ['-0p']);
                    const found = [];
                    for (const line of String(listed.out || '').split(/\r?\n/)) {
                        const m = line.match(/-(?:V:)?(\d+)\.(\d+)\S*\s+\*?\s*(\S.*\.exe)\s*$/i);
                        if (m && (+m[1] > MIN_PY[0] || (+m[1] === MIN_PY[0] && +m[2] >= MIN_PY[1]))) found.push([+m[1] * 100 + +m[2], m[3].trim()]);
                    }
                    found.sort((a, b) => b[0] - a[0]);
                    tries.unshift(...found.map(([, exe]) => [exe, []]));
                }
                let made = false;
                for (const [cmd, pre] of tries) {
                    const v = await run(cmd, [...pre, '-c', newEnough]);
                    if (v.code !== 0 || !/True/.test(v.out)) continue;
                    say(`Creating a private Python environment with ${cmd} ${pre.join(' ')}`);
                    const r = await run(cmd, [...pre, '-m', 'venv', path.join(ENV_DIR, 'venv')], say);
                    if (r.code === 0) { made = true; break; }
                }
                if (!made) {
                    if (!fs.existsSync(BUNDLED_PY)) {
                        throw new Error(`Python ${MIN_PY.join('.')} or newer was not found on this PC, and this copy of DR Dubber has no Python of its own (backend/python_env). `
                            + 'Install Python 3.11+ from python.org (tick "Add to PATH"), or install DR Dubber Pro, or run setup_python_env.bat in this folder, then try again.');
                    }
                    // A half-made venv from a failed try above would be picked before LIB_DIR.
                    fs.rmSync(path.join(ENV_DIR, 'venv'), { recursive: true, force: true });
                    say(`No Python ${MIN_PY.join('.')} or newer on this PC: using the Python that comes with DR Dubber.`);
                    fs.mkdirSync(LIB_DIR, { recursive: true });
                }
            }
            const env = this.pyEnv();
            say(`Installing gemini_webapi ${LIB_VERSION}`);
            const r = await run(env.exe, env.pipInstall(['--disable-pip-version-check', '--no-input', `gemini_webapi==${LIB_VERSION}`]), say);
            env.afterPip();
            if (r.code !== 0) throw new Error('Installing gemini_webapi failed (see the log above).');
            writeJson(path.join(ENV_DIR, 'ready.json'), { lib: LIB_VERSION, at: Date.now() });
            say('Done.');
        } catch (e) {
            this.install.error = e.message;
            say(`Error: ${e.message}`);
        } finally {
            this.install.running = false;
        }
    }

    // ---- updating the gemini_webapi library -----------------------------------------------------
    // Google changes gemini.google.com now and then, and the pinned library stops working until
    // an app release. "Update" installs the newest library, restarts the service, checks it with
    // a test request through a Gmail, and puts the old packages back if anything fails.
    installedLib() { return readJson(path.join(ENV_DIR, 'ready.json'), {}).lib || null; }

    // The newest version on PyPI, looked up in the background (at most every 6 h).
    refreshLatestLib() {
        if (this.libLatest.checking || Date.now() - this.libLatest.at < 6 * 3600 * 1000) return;
        this.libLatest.checking = true;
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 8000);
        fetch('https://pypi.org/pypi/gemini_webapi/json', { signal: ctrl.signal })
            .then(r => (r.ok ? r.json() : null))
            .then(j => { if (j && j.info && j.info.version) this.libLatest.version = String(j.info.version); })
            .catch(() => {})
            .finally(() => { clearTimeout(t); this.libLatest.at = Date.now(); this.libLatest.checking = false; });
    }

    libInfo() {
        this.refreshLatestLib();
        return { installed: this.installedLib(), latest: this.libLatest.version, update: this.libUpdate };
    }

    startLibUpdate() {
        if (this.libUpdate.running) return this.libUpdate;
        if (!this.envReady()) throw new Error('Install the Gemini Web part first.');
        if (this.external) throw new Error('The Router service is run by the other copy of DR Dubber. Close that copy, then update here.');
        if ([...this.inFlight.values()].some(n => n > 0)) throw new Error('The Gmails are working on a job. Update when no job is running.');
        if (this.signIns.size) throw new Error('A Gmail is signing in. Finish or cancel the sign-in first.');
        this.libUpdate = { running: true, lines: [], error: null, result: null };
        this.runLibUpdate().catch((e) => { this.libUpdate.error = e.message; });
        return this.libUpdate;
    }

    async libVersion() {
        const env = this.pyEnv();
        if (!env) return null;
        const r = await this.run(env.exe, env.code("import importlib.metadata as m; print(m.version('gemini_webapi'))"));
        const v = (r.out || '').trim().split(/\r?\n/).pop();
        return r.code === 0 && /^\d+(\.\d+)*/.test(v) ? v : null;
    }

    async stopServiceAndWait() {
        this.stopService();
        // Wait until the old service no longer answers, or ensureService takes it for another copy's.
        for (let i = 0; i < 20; i++) {
            try { await this.call('/status', undefined, 800); } catch (e) { break; }
            await sleep(500);
        }
        this.external = false;
    }

    async restartService() {
        await this.stopServiceAndWait();
        return this.ensureService();
    }

    // The service is up and, if a Gmail was ready before, a Gmail answers a test request.
    async libWorks(hadReady, say) {
        if (!(await this.restartService())) return { ok: false, why: this.serviceError || 'the service did not start' };
        let accs = [];
        for (let i = 0; i < 60; i++) { // Gmails reconnect with the new library (seconds each)
            const st = await this.call('/status').catch(() => null);
            accs = (st && st.accounts) || [];
            if (!accs.some(a => a.state === 'starting')) break;
            await sleep(1500);
        }
        if (!hadReady) { say('No Gmail was ready before the update, so only the service start was checked.'); return { ok: true }; }
        const ready = accs.filter(a => a.enabled && a.state === 'ready');
        if (!ready.length) return { ok: false, why: `no Gmail came back ready (${accs.map(a => `${a.email}: ${a.state}${a.error ? ` - ${a.error}` : ''}`).join('; ') || 'none'})` };
        say(`Test request through ${ready[0].email}…`);
        const r = await this.generate(KEY_PREFIX + ready[0].id, { contents: [{ role: 'user', parts: [{ text: 'Translate to Khmer, answer with the Khmer only: 我们回家吧' }] }] }, null, { timeoutMs: 120000, duringUpdate: true });
        if (!r || !r.success || !String(r.text || '').trim()) return { ok: false, why: `the test request failed: ${(r && (r.message || r.error)) || 'no answer'}` };
        say(`Answered: ${String(r.text).trim().slice(0, 80)}`);
        return { ok: true };
    }

    async runLibUpdate() {
        const u = this.libUpdate;
        const say = (l) => { u.lines.push(l); if (u.lines.length > 200) u.lines.shift(); };
        const freezeFile = path.join(ENV_DIR, 'rollback-packages.txt');
        this.updating = true;
        try {
            const before = await this.libVersion();
            const st = await this.call('/status').catch(() => null);
            const hadReady = !!(st && st.accounts && st.accounts.some(a => a.enabled && a.state === 'ready'));
            const env = this.pyEnv();
            const frozen = await this.run(env.exe, env.pipFreeze());
            if (frozen.code !== 0 || !frozen.out.trim()) throw new Error('Could not record the installed packages, so nothing was changed.');
            fs.writeFileSync(freezeFile, frozen.out);
            // pip replaces package folders, which Windows refuses while the running service has
            // their .pyd files open - with pip --target (bundled Python) and in a venv alike: stop
            // it first (libWorks starts it again).
            await this.stopServiceAndWait();
            say(`Installed now: gemini_webapi ${before || '?'}. Installing the newest version…`);
            const up = await this.run(env.exe, env.pipInstall(['--upgrade', '--disable-pip-version-check', '--no-input', 'gemini_webapi']), say);
            env.afterPip();
            const after = await this.libVersion();
            if (up.code === 0 && after && after === before) {
                await this.ensureService(); // stopped above
                u.result = { status: 'current', version: after, message: `gemini_webapi ${after} is already the newest version.` };
                say(u.result.message);
                return;
            }
            const check = up.code === 0 && after ? await this.libWorks(hadReady, say) : { ok: false, why: 'pip could not install it' };
            if (check.ok) {
                writeJson(path.join(ENV_DIR, 'ready.json'), { lib: after, at: Date.now(), previous: before });
                u.result = { status: 'updated', from: before, version: after, message: `Updated gemini_webapi ${before} → ${after}. The Gmails work with it.` };
                say(u.result.message);
                return;
            }
            say(`The new version did not work: ${check.why}. Putting ${before || 'the old version'} back…`);
            await this.stopServiceAndWait();
            const back = await this.run(env.exe, env.pipInstall(['--disable-pip-version-check', '--no-input', '-r', freezeFile]), say);
            env.afterPip();
            await this.restartService();
            const now = await this.libVersion();
            if (back.code !== 0 || (before && now !== before)) {
                throw new Error(`The update failed and the old version could not be put back (now ${now || '?'}). Press Update again later, or reinstall the Gemini Web part.`);
            }
            u.result = { status: 'rolled_back', version: before, tried: after, message: `gemini_webapi ${after || 'newest'} did not work (${check.why}), so ${before} was put back.` };
            say(u.result.message);
        } catch (e) {
            u.error = e.message;
            say(`Error: ${e.message}`);
            if (!this.proc) await this.ensureService().catch(() => {});
        } finally {
            this.updating = false;
            u.running = false;
        }
    }

    // ---- who answered: Gmails or API keys --------------------------------------------------------
    // routes/gemini.js reports every answer while the Router is on: a Gmail's answer or the reason
    // it was passed over, and each API key answer. The page shows the last hour and since start, so
    // you can see whether the Gmails carry the work or it quietly goes to API keys.
    usageReason(r) {
        const code = r && r.code;
        if (code === 'GWEB_BUSY') return 'busy';
        if (code === 'GWEB_SIGNED_OUT') return 'signedOut';
        if (r && Number(r.status) === 429) return r.isDailyQuota ? 'credits' : 'blocked';
        if (r && Number(r.status) === 504) return 'timeout';
        return 'error';
    }
    noteUsage(kind, result) {
        const ok = !!(result && result.success);
        if (kind !== 'gmail' && !ok) return; // API key failures are the key pool's business
        const what = ok ? (kind === 'gmail' ? 'gmail' : 'api') : this.usageReason(result);
        const now = Date.now();
        const ev = this.usage.events;
        ev.push({ at: now, what });
        this.usage.total[what] = (this.usage.total[what] || 0) + 1;
        let drop = 0;
        while (drop < ev.length && ev[drop].at < now - 3600 * 1000) drop++;
        if (ev.length - drop > 20000) drop = ev.length - 20000;
        if (drop) ev.splice(0, drop);
    }
    usageSummary() {
        const cut = Date.now() - 3600 * 1000;
        const lastHour = {};
        for (const e of this.usage.events) if (e.at >= cut) lastHour[e.what] = (lastHour[e.what] || 0) + 1;
        return { since: this.usage.since, lastHour, total: { ...this.usage.total } };
    }

    // ---- the service -----------------------------------------------------------------------
    async call(pathname, body, timeoutMs = 15000) {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            const res = await fetch(`http://127.0.0.1:${SERVICE_PORT}${pathname}`, body === undefined
                ? { signal: ctrl.signal }
                : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: ctrl.signal });
            const j = await res.json();
            if (j && Array.isArray(j.accounts)) this.statusCache = { at: Date.now(), accounts: j.accounts };
            return j;
        } finally { clearTimeout(t); }
    }

    running() { return !!this.proc; }

    async ensureService() {
        if (this.proc) return true;
        if (this.starting) return this.starting;
        if (!this.envReady()) { this.serviceError = 'The Gemini Web Python part is not installed yet.'; return false; }
        this.starting = (async () => {
            // A service left over from an earlier run (or the other copy of the app) answers already.
            try { const j = await this.call('/status', undefined, 1500); if (j && j.ok) { this.external = true; return true; } } catch (e) { }
            const env = this.pyEnv();
            const p = spawn(env.exe, env.script(SERVER_SCRIPT, ['--dir', DIR, '--port', String(SERVICE_PORT)]), { windowsHide: true });
            trackProcess(p);
            let tail = '';
            const onData = (d) => {
                const s = d.toString('utf8');
                tail = (tail + s).slice(-3000);
                s.split(/\r?\n/).filter(l => l.startsWith('[GeminiWeb]')).forEach(l => console.log(l));
            };
            p.stdout.on('data', onData);
            p.stderr.on('data', onData);
            p.on('close', (code) => {
                if (this.proc === p) this.proc = null;
                this.serviceError = `Gemini Web service stopped (code ${code}): ${tail.split('\n').filter(Boolean).slice(-2).join(' | ')}`;
                console.warn(`[GeminiWeb] ${this.serviceError}`);
            });
            this.proc = p;
            // Up to 2 minutes: the service answers once every Gmail has started, and Gmails on one
            // address start a few seconds apart (START_GAP_SEC in gemini_web_server.py).
            for (let i = 0; i < 240; i++) {
                await sleep(500);
                if (!this.proc) return false;
                try { const j = await this.call('/status', undefined, 1500); if (j && j.ok) { this.serviceError = null; this.startKeeper(); return true; } } catch (e) { }
            }
            this.serviceError = 'Gemini Web service did not start in 2 minutes.';
            return false;
        })();
        try { return await this.starting; } finally { this.starting = null; }
    }

    stopService() {
        clearInterval(this.keeperTimer);
        this.keeperTimer = null;
        if (this.proc) { try { this.proc.kill(); } catch (e) { } this.proc = null; }
    }

    // ---- keeping sign-ins alive -------------------------------------------------------------
    // Google ends a session whose cookies are used outside the browser that signed in, after a
    // few hours (2026-11-08: a Gmail signed in at 09:10 was signed out by ~12:30; four signed
    // in the evening before were all out by morning). The sign-in Chrome profile stays signed
    // in, so its fresh cookies bring the Gmail back - no password. Checked every KEEPER_MS (and
    // at once when a request is refused as signed out); a working Gmail is left alone.
    startKeeper() {
        if (this.keeperTimer) return;
        const run = () => this.keepSessionsAlive().catch((e) => console.warn(`[GeminiWeb] keeping sign-ins alive failed: ${e.message}`));
        setTimeout(run, 15000);
        this.keeperTimer = setInterval(run, KEEPER_MS);
        if (this.keeperTimer.unref) this.keeperTimer.unref();
    }

    async keepSessionsAlive() {
        if (this.keeping || this.updating) return; // a library update restarts every Gmail itself
        this.keeping = true;
        try {
            const st = await this.call('/status').catch(() => null);
            if (!st || !Array.isArray(st.accounts)) return;
            const list = this.accounts();
            for (const live of st.accounts) {
                const acc = list.find((a) => a.id === live.id);
                if (!acc || !acc.enabled || this.signIns.has(acc.id)) continue;
                // A dead proxy: tried once more on the next check (a short drop), then the Gmail
                // moves to a spare proxy of your own, or else back to this PC's address - never to
                // another free one, unasked: free proxies die within minutes or Google refuses the
                // Gmail through them (LOCATION_REJECTED), and each move restarts it from a new
                // country (2026-12-18: 11 Gmails ready at 11:49, the keeper moved them through free
                // proxies, and by 11:56 four were out; the page asked the user to pick for each).
                // Any other error keeps the proxy.
                if (acc.autoProxy && acc.proxy && this.proxyDead(live)) {
                    const since = this.proxyDeadSince.get(acc.id);
                    if (!since) {
                        this.proxyDeadSince.set(acc.id, Date.now());
                        this.reload().catch(() => {});
                        continue;
                    }
                    if (Date.now() - since >= 60 * 1000 && Date.now() - (this.proxyRotateTried.get(acc.id) || 0) >= 2 * 60 * 1000) {
                        this.proxyRotateTried.set(acc.id, Date.now());
                        if (this.proxySourceOf(acc) === 'free') this.noteProxy(acc.proxy, false);
                        try {
                            const r = await this.assignAutoProxy(acc.id, { ownOnly: true });
                            this.proxyDeadSince.delete(acc.id);
                            console.log(`[GeminiWeb] ${acc.email}: its proxy stopped working -> ${r.source} proxy ${r.proxy} (IP ${r.ip || '?'})`);
                        } catch (e) {
                            // autoProxy stays on: a proxy of your own added later is given to it.
                            this.saveAccounts(this.accounts().map(a => (a.id === acc.id ? { ...a, proxy: null, proxySource: null } : a)));
                            await this.reload().catch(() => {});
                            this.proxyDeadSince.delete(acc.id);
                            console.log(`[GeminiWeb] ${acc.email}: its proxy stopped working -> this PC's address`);
                        }
                    }
                    continue;
                }
                this.proxyDeadSince.delete(acc.id);
                if (!fs.existsSync(path.join(PROFILE_DIR, acc.id))) continue; // nothing to refresh from
                // Only a Gmail Google signed out. A planned refresh of working ones (every 2 h)
                // was tried and did harm: 2026-11-08 it caught Chrome before it had renewed the
                // session, wrote dead cookies and took all five Gmails out for ~30 min.
                if (live.state !== 'signed_out') continue;
                if (Date.now() - (this.refreshTried.get(acc.id) || 0) < 10 * 60 * 1000) continue;
                this.refreshTried.set(acc.id, Date.now());
                const ok = await this.refreshFromProfile(acc.id);
                if (ok) this.refreshFailed.delete(acc.id); else this.refreshFailed.add(acc.id);
                console.log(`[GeminiWeb] ${acc.email}: ${ok ? 'signed in again from its Chrome profile' : 'still signed out - its Chrome profile could not bring it back: sign in again'}`);
            }
            await this.fixSharedAddresses(st.accounts);
        } finally { this.keeping = false; }
    }

    // Gmails that share an address (most often this PC's, after their free proxy died or none was
    // found at sign-in) get their own again, as "Give each Gmail its own address" does. Free
    // proxies come and go, so it is tried again later rather than once: at most every 30 minutes,
    // and not while a Gmail is answering or signing in (a new proxy restarts it).
    // Only your own proxies: moving working Gmails onto free ones unasked took them out (see
    // keepSessionsAlive). "Give each Gmail its own address" still uses free ones when it is on.
    async fixSharedAddresses(liveList) {
        if (Date.now() - (this.shareFixTried || 0) < 30 * 60 * 1000 || this.proxyFixing) return;
        if (!this.ownProxies().length) return;
        const enabled = new Set(this.accounts().filter(a => a.enabled).map(a => a.id));
        const perIp = new Map();
        for (const live of liveList) {
            if (enabled.has(live.id) && live.ip) perIp.set(live.ip, (perIp.get(live.ip) || 0) + 1);
        }
        if (![...perIp.values()].some(n => n > 1)) return;
        if ([...this.inFlight.values()].some(n => n > 0)) return;
        if ([...this.signIns.values()].some(s => s.state !== 'done' && s.state !== 'failed')) return;
        this.shareFixTried = Date.now();
        try {
            const r = await this.autoAssignAllProxies({ ownOnly: true });
            const moved = [...r.assigned, ...r.upgraded].map(x => `${x.email} -> ${x.source} proxy (IP ${x.ip || '?'})`);
            if (moved.length) console.log(`[GeminiWeb] shared addresses: ${moved.join('; ')}`);
            if (r.failed.length) console.log(`[GeminiWeb] shared addresses: ${r.failed.length} Gmail(s) still share one, tried again in 30 min: ${r.failed.map(x => x.email).join(', ')}`);
        } catch (e) {
            console.warn(`[GeminiWeb] shared addresses could not be fixed: ${e.message}`);
        }
    }

    // Opens the Gmail's sign-in Chrome profile hidden; if Gemini there is signed in as that
    // Gmail, its cookies replace the saved ones and the service reconnects it. true / false.
    async refreshFromProfile(id) {
        const acc = this.accounts().find((a) => a.id === id);
        const chromePath = findChrome();
        const profile = path.join(PROFILE_DIR, id);
        if (!acc || !chromePath || !fs.existsSync(profile) || this.signIns.has(id)) return false;
        let chromeProxy = null;
        try { chromeProxy = this.chromeProxyFor(acc); } catch (e) { chromeProxy = null; }
        const port = await freePort();
        const chrome = spawn(chromePath, [
            `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, '--no-first-run', '--no-default-browser-check',
            '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
            '--window-position=-32000,-32000', '--window-size=1000,900', '--lang=en-US',
            ...(chromeProxy ? [`--proxy-server=${chromeProxy.protocol.replace(/^socks5h$/, 'socks5')}://${chromeProxy.host}:${chromeProxy.port}`, '--proxy-bypass-list=<-loopback>'] : []),
            'about:blank'
        ], { windowsHide: false, stdio: 'ignore' });
        trackProcess(chrome);
        let session = null;
        try {
            for (let i = 0; i < 40 && !session; i++) {
                await sleep(500);
                try { session = await new GeminiWebSession({ port, match: null }).connect(); } catch (e) { }
            }
            if (!session) return false;
            if (chromeProxy) {
                const p = chromeProxy;
                if (p.username || p.password) {
                    session.cdp.listeners.add((msg) => {
                        if (msg.sessionId !== session.sid) return;
                        if (msg.method === 'Fetch.authRequired') session.cdp.send('Fetch.continueWithAuth', { requestId: msg.params.requestId, authChallengeResponse: msg.params.authChallenge && msg.params.authChallenge.source === 'Proxy' ? { response: 'ProvideCredentials', username: p.username, password: p.password } : { response: 'Default' } }, session.sid).catch(() => {});
                        else if (msg.method === 'Fetch.requestPaused') session.cdp.send('Fetch.continueRequest', { requestId: msg.params.requestId }, session.sid).catch(() => {});
                    });
                    await session.cdp.send('Fetch.enable', { handleAuthRequests: true, patterns: [{ urlPattern: '*' }] }, session.sid);
                }
            }
            // Chrome renews the session a little after the page opens; cookies taken too early
            // are already dead (seen 2026-11-08). So: copy, check the Gmail really comes back,
            // and if not, reload Gemini, wait longer and copy again.
            for (let attempt = 1; attempt <= 3; attempt++) {
                await session.cdp.send('Page.navigate', { url: 'https://gemini.google.com/app' }, session.sid);
                await session.waitFor('editor()', 45000, 'the Gemini page');
                await sleep(attempt * 5000);
                const who = await session.account();
                if (!who.signedIn || (who.email && who.email.toLowerCase() !== acc.email.toLowerCase())) return false;
                const { cookies } = await session.cdp.send('Storage.getCookies');
                const jar = googleCookieJar(cookies);
                if (!jar['__Secure-1PSID']) return false;
                writeJson(path.join(COOKIE_DIR, `${id}.json`), jar);
                this.saveAccounts(this.accounts().map((a) => (a.id === id ? { ...a, refreshedAt: Date.now() } : a)));
                await this.reload();
                for (let i = 0; i < 20; i++) {
                    const st = await this.call('/status').catch(() => null);
                    const live = st && st.accounts && st.accounts.find((a) => a.id === id);
                    if (live && live.state === 'ready') return true;
                    if (live && live.state !== 'starting') break;
                    await sleep(1500);
                }
                console.log(`[GeminiWeb] ${acc.email}: fresh cookies not accepted yet (try ${attempt} of 3)`);
            }
            return false;
        } catch (e) {
            return false;
        } finally {
            try { if (session) await session.cdp.send('Browser.close'); } catch (e) { }
            try { if (session) session.close(); } catch (e) { }
            setTimeout(() => { try { if (chrome.exitCode === null) chrome.kill(); } catch (e) { } }, 3000);
        }
    }

    async reload() {
        if (!(await this.ensureService())) return null;
        return this.call('/reload', {}, 120000).catch(() => null);
    }

    async status({ quota = false } = {}) {
        let svc = null;
        // Not while the library is updated: it restarts the service itself, and a start from here
        // in the middle would find the old service still closing and take it for another copy's.
        if (this.envReady() && !this.updating) {
            const up = await this.ensureService();
            if (up) svc = await this.call(quota ? '/quota' : '/status', quota ? {} : undefined, 60000).catch(() => null);
        }
        const live = new Map(((svc && svc.accounts) || []).map(a => [a.id, a]));
        return {
            envReady: this.envReady(),
            install: this.install,
            running: !!svc,
            serviceError: svc ? null : this.serviceError,
            settings: this.settings(),
            chrome: !!findChrome(),
            timing: require('./gemini-web-timing').available(),
            proxyChoices: this.proxyChoices(),
            proxySummary: this.proxySummary(),
            usage: this.usageSummary(),
            lib: this.envReady() ? this.libInfo() : null,
            updating: this.updating,
            accounts: this.accounts().map(a => ({
                ...a,
                proxySource: this.proxySourceOf(a),
                ...(live.get(a.id) || { state: fs.existsSync(path.join(COOKIE_DIR, `${a.id}.json`)) ? 'starting' : 'signed_out' }),
                // Its proxy does not answer: the page offers "Another proxy" / "Use this PC" on the line.
                proxyDead: !!a.proxy && this.proxyDead(live.get(a.id)),
                proxy: maskProxy(a.proxy), // never the password
                signIn: this.signInInfo(a.id)
            }))
        };
    }

    // Pool keys for DR Dubber's jobs: ready accounts, when the router is switched on.
    keysForDubber() {
        if (!this.settings().useForDubbing || !this.envReady()) return [];
        if (this.updating) return []; // the library is being swapped: jobs use API keys meanwhile
        const gmailOnly = this.settings().gmailOnly === true;
        const canRefresh = (id) => !this.refreshFailed.has(id) && fs.existsSync(path.join(PROFILE_DIR, id));
        if (!this.proc && !this.external) this.ensureService().catch(() => {});
        else if (Date.now() - this.statusCache.at > 15000) this.call('/status').catch(() => {});
        // Before the service's first /status comes back (cold start), offer the enabled Gmails that
        // have saved cookies (or a Chrome profile to refresh from): generate() awaits ensureService()
        // so the first job waits for the Gmails instead of falling back to API keys.
        if (!this.statusCache.at) {
            return this.accounts()
                .filter(a => a.enabled && (fs.existsSync(path.join(COOKIE_DIR, `${a.id}.json`)) || (gmailOnly && canRefresh(a.id))))
                .map(a => KEY_PREFIX + a.id);
        }
        // Most credits left first, so the work spreads over the Gmails instead of draining the
        // first one in the list (a job's first lane takes the first key).
        const left = (a) => (a.quota && a.quota.total ? a.quota.remaining / a.quota.total : 1);
        // Gmails only: a Gmail Google just signed out (or reconnecting) stays in the list while its
        // Chrome profile signs it back in (seconds) - its requests wait and retry instead of going to API keys.
        const usable = (a) => a.state === 'ready' || (gmailOnly && (a.state === 'signed_out' || a.state === 'starting') && canRefresh(a.id));
        return this.statusCache.accounts.filter(a => a.enabled && usable(a))
            .sort((a, b) => (a.state === 'ready' ? 0 : 1) - (b.state === 'ready' ? 0 : 1) || left(b) - left(a))
            .map(a => KEY_PREFIX + a.id);
    }

    isKey(key) { return typeof key === 'string' && key.startsWith(KEY_PREFIX); }
    emailOf(key) { const a = this.accounts().find(x => KEY_PREFIX + x.id === key); return a ? a.email : key; }

    // executeGeminiGenerate-shaped answer for a "gweb:<id>" key.
    // noWait: a Gmail already working answers "busy" at once (the caller has an API key to use
    // instead) rather than queueing the request behind the one it is doing.
    // The "busy" answer for a Gmail already working on a request from this app, else null.
    busyResult(key) {
        const id = key.slice(KEY_PREFIX.length);
        if (!(this.inFlight.get(id) > 0)) return null;
        const msg = `Gemini Web (${this.emailOf(key)}) is busy with another request`;
        return { success: false, status: 502, code: 'GWEB_BUSY', error: msg, message: msg };
    }

    async generate(key, payload, signal, { timeoutMs = 10 * 60 * 1000, noWait = false, duringUpdate = false } = {}) {
        const id = key.slice(KEY_PREFIX.length);
        if (signal && signal.aborted) throw abortError(); // the job was stopped: nothing to send
        if (this.updating && !duringUpdate) {
            // A key handed out just before the update started: passed over like a busy Gmail.
            const msg = 'Gemini Web Router is updating its library';
            return { success: false, status: 502, code: 'GWEB_BUSY', error: msg, message: msg };
        }
        if (noWait) { const busy = this.busyResult(key); if (busy) return busy; }
        this.inFlight.set(id, (this.inFlight.get(id) || 0) + 1);
        try {
            await this.waitForAddressTurn(id, signal); // counted as busy while it waits
            return await this.generateOnce(key, id, payload, signal, timeoutMs, noWait);
        }
        finally { this.inFlight.set(id, Math.max(0, (this.inFlight.get(id) || 1) - 1)); }
    }

    // The outside address a Gmail reaches Google from: its proxy, or this PC.
    addressOf(acc) { return acc && acc.proxy ? this.proxyKey(acc.proxy) : 'pc'; }

    // Waits for this Gmail's turn on its address (see ADDRESS_GAP_MS). Turns are handed out in
    // order, one at a time. A Gmail alone on its address never waits: it sends one request at a time.
    async waitForAddressTurn(id, signal) {
        const list = this.accounts().filter(a => a.enabled);
        const acc = list.find(a => a.id === id);
        if (!acc) return;
        const addr = this.addressOf(acc);
        if (list.filter(a => this.addressOf(a) === addr).length < 2) return;
        const now = Date.now();
        const at = Math.max(now, this.nextStartAt.get(addr) || 0);
        this.nextStartAt.set(addr, at + this.addressGapMs + Math.floor(Math.random() * this.addressJitterMs));
        if (at > now) {
            await new Promise((resolve, reject) => {
                const done = () => { clearTimeout(t); if (signal) signal.removeEventListener('abort', onAbort); };
                const onAbort = () => { done(); reject(abortError()); };
                const t = setTimeout(() => { done(); resolve(); }, at - now);
                if (signal) signal.addEventListener('abort', onAbort, { once: true });
            });
        }
        // One line per request, so the log shows the spacing Google sees from this address.
        const sent = Date.now();
        const last = this.lastSentAt.get(addr);
        this.lastSentAt.set(addr, sent);
        const where = addr === 'pc' ? "this PC's address" : 'its proxy';
        console.log(`[GeminiWeb] ${acc.email}: request sent from ${where}${last ? `, ${((sent - last) / 1000).toFixed(1)} s after the last one` : ''}`);
    }

    async generateOnce(key, id, payload, signal, timeoutMs, noWait) {
        if (!(await this.ensureService())) {
            return { success: false, status: 403, error: 'INVALID_API_KEY', message: this.serviceError || 'Gemini Web Router is not running.' };
        }
        // Starting the service can take a while: the job may have been stopped meanwhile.
        if (signal && signal.aborted) throw abortError();
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gweb_'));
        try {
            const { prompt, files } = payloadToPrompt(payload, tmp);
            const set = this.settings();
            const requestId = crypto.randomBytes(8).toString('hex');
            const req = this.call('/generate', {
                account: id, prompt, files, timeoutSec: Math.round(timeoutMs / 1000),
                model: set.model || null, extendedThinking: set.thinking === 'extended', noWait: !!noWait, requestId
            }, timeoutMs + 30000);
            let onAbort = null;
            const aborted = signal ? new Promise((_, rej) => { onAbort = () => rej(abortError()); signal.addEventListener('abort', onAbort, { once: true }); }) : null;
            let r;
            try {
                r = await (aborted ? Promise.race([req, aborted]) : req);
            } catch (e) {
                if (e && e.name === 'AbortError') {
                    // Stop it in the service too. Before this, the Gmail stayed locked on the
                    // stopped request until Google answered or it timed out (up to 10 minutes),
                    // and its audio file was deleted while it might still be uploading.
                    await this.call('/cancel', { requestId }, CANCEL_SETTLE_MS).catch(() => {});
                    let settle = null;
                    await Promise.race([req.catch(() => {}), new Promise((res) => { settle = setTimeout(res, CANCEL_SETTLE_MS); })]);
                    clearTimeout(settle);
                    // An AbortError with the job's signal still open is call()'s own timer (the
                    // request waited past timeoutMs + 30 s, e.g. queued behind another job on
                    // this Gmail): a timeout, not a stop. Thrown as AbortError it skipped the key
                    // rotation and the clip came back empty - a silent hole in the transcript.
                    if (!(signal && signal.aborted)) {
                        const msg = `Gemini Web (${this.emailOf(key)}): no answer in time`;
                        return { success: false, status: 504, error: msg, message: msg };
                    }
                }
                throw e;
            } finally {
                if (onAbort) signal.removeEventListener('abort', onAbort);
            }
            this.call('/status').catch(() => {});
            if (r && r.ok) {
                const text = stripFences(r.text);
                return { success: true, text, finishReason: 'STOP', modelUsed: `gemini-web: ${r.model || 'auto'}`, fellBack: false, gweb: { email: r.email, ms: r.ms, model: r.model } };
            }
            const msg = `Gemini Web (${(r && r.email) || this.emailOf(key)}): ${(r && r.error) || 'no answer'}`;
            // Logged (once a minute per Gmail and kind): these used to fail silently, the job
            // just moving on to an API key - a whole series ran on API keys unnoticed.
            const code = (r && r.code) || 'ERROR';
            const fk = `${id}|${code}`;
            if (code !== 'BUSY' && code !== 'CANCELLED' && Date.now() - (this.failLogged.get(fk) || 0) > 60000) {
                this.failLogged.set(fk, Date.now());
                console.warn(`[GeminiWeb] ${code}: ${msg}`);
            }
            if (code === 'SIGNED_OUT' || code === 'NOT_READY') this.keepSessionsAlive().catch(() => {}); // sign it back in now
            switch (r && r.code) {
                // Busy with another job: a passing "server" failure, so the key rotation moves
                // straight on to the next key without parking this Gmail.
                case 'BUSY': return { success: false, status: 502, code: 'GWEB_BUSY', error: msg, message: msg };
                // Parked until Google says the credits come back (the service works it out).
                case 'QUOTA': return { success: false, status: 429, error: 'RATE_LIMIT_EXCEEDED', isDailyQuota: true, retryAfterMs: r.retryAfterSec > 0 ? r.retryAfterSec * 1000 : QUOTA_WAIT_DEFAULT_MS, message: msg };
                case 'CANCELLED': throw abortError();
                case 'BLOCKED': return { success: false, status: 429, error: 'RATE_LIMIT_EXCEEDED', retryAfterMs: 15 * 60 * 1000, message: msg };
                // Signed out by Google (or not back yet): a passing failure, not a bad key - it
                // was parked 10 min like a refused API key, its episodes going to API keys. The
                // keeper signs it back in from its Chrome profile meanwhile (started above).
                case 'SIGNED_OUT': case 'NOT_READY': return { success: false, status: 502, code: 'GWEB_SIGNED_OUT', error: msg, message: msg };
                case 'NO_ACCOUNT': return { success: false, status: 403, error: 'INVALID_API_KEY', message: msg };
                case 'TIMEOUT': return { success: false, status: 504, error: msg, message: msg };
                default: return { success: false, status: 502, error: msg, message: msg };
            }
        } catch (e) {
            if (e && e.name === 'AbortError') throw e;
            return { success: false, status: 502, error: `Gemini Web: ${e.message}`, message: `Gemini Web: ${e.message}` };
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    }

    // ---- Add Gmail: sign in in a hidden Chrome --------------------------------------------
    signInInfo(id) {
        const s = this.signIns.get(id);
        return s ? { state: s.state, message: s.message, detail: s.detail || null, visible: !!s.visible, proxyFailed: !!s.proxyFailed } : null;
    }

    cancelSignIn(id) {
        const s = this.signIns.get(id);
        if (!s) return;
        s.cancelled = true;
        this.closeChrome(s);
        this.signIns.delete(id);
    }

    async closeChrome(s) {
        try { if (s.session) await s.session.cdp.send('Browser.close'); } catch (e) { }
        try { if (s.session) s.session.close(); } catch (e) { }
        setTimeout(() => { try { if (s.chrome && s.chrome.exitCode === null) s.chrome.kill(); } catch (e) { } }, 3000);
        s.session = null;
    }

    // "Sign in again" on a Gmail's own line, with where Google should see it from:
    // keep: its proxy as it is; pc: no proxy (this PC's address); auto: another proxy no other
    // Gmail uses - one of your own before the sign-in, else from this PC and a proxy right after.
    // Saves the choice first, so a dead proxy is not tried again by the sign-in.
    async signInAgain(id, password, address = 'keep') {
        const acc = this.accounts().find(a => a.id === id);
        if (!acc) throw new Error('Unknown account.');
        if (!String(password || '')) throw new Error('Type the password.');
        // A free proxy is never kept through a sign-in: the sign-in Chrome cannot use it (it signs
        // in from this PC), so the Gmail would then work from another country and Google would
        // sign it out again (LOCATION_REJECTED). It goes as Auto: your own proxy, else this PC.
        if (address === 'keep' && acc.proxy && this.proxySourceOf(acc) === 'free') address = 'auto';
        if (address === 'pc' || address === 'auto') {
            this.saveAccounts(this.accounts().map(a => (a.id === id
                ? { ...a, proxy: null, autoProxy: address === 'auto', proxySource: null }
                : a)));
            this.proxyDeadSince.delete(id);
            if (address === 'auto') await this.prepareAutoProxyForSignIn(id);
        }
        return this.startSignIn(id, password);
    }

    async startSignIn(id, password) {
        const acc = this.accounts().find(a => a.id === id);
        if (!acc) throw new Error('Unknown account.');
        const chromePath = findChrome();
        if (!chromePath) throw new Error('Google Chrome (or Edge) is needed for the one-time sign-in.');
        this.cancelSignIn(id);
        const s = { state: 'working', message: 'Opening Google sign-in…', password: String(password || ''), email: acc.email, code: null };
        this.signIns.set(id, s);
        this.runSignIn(id, s, chromePath).catch((e) => {
            if (s.cancelled) return;
            s.state = 'failed';
            s.message = e.message;
            this.closeChrome(s);
        });
        return this.signInInfo(id);
    }

    submitCode(id, code) {
        const s = this.signIns.get(id);
        if (!s || s.state !== 'need_code') throw new Error('No code is being asked for.');
        s.code = String(code || '').trim();
        s.state = 'working';
        s.message = 'Sending the code…';
        return this.signInInfo(id);
    }

    async showSignInWindow(id) {
        const s = this.signIns.get(id);
        if (!s || !s.session) throw new Error('No sign-in window is open.');
        const { windowId } = await s.session.cdp.send('Browser.getWindowForTarget', { targetId: s.session.targetId });
        await s.session.cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
        await s.session.cdp.send('Browser.setWindowBounds', { windowId, bounds: { left: 80, top: 40, width: 1000, height: 900 } });
        s.visible = true;
        s.message = 'Finish the sign-in in the Chrome window. It closes by itself when Gemini opens.';
        return this.signInInfo(id);
    }

    async runSignIn(id, s, chromePath) {
        const profile = path.join(PROFILE_DIR, id);
        fs.mkdirSync(profile, { recursive: true });
        const port = await freePort();
        // Your own or a typed proxy: the sign-in goes through it too. A free one (or none yet):
        // the sign-in is from this PC, and an Auto Gmail gets its proxy once the cookies are saved.
        const acc = this.accounts().find(a => a.id === id) || {};
        const proxy = this.chromeProxyFor(acc);
        s.chrome = spawn(chromePath, [
            `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, '--no-first-run', '--no-default-browser-check',
            '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
            '--window-position=-32000,-32000', '--window-size=1000,900', '--lang=en-US',
            ...(proxy ? [`--proxy-server=${proxy.protocol.replace(/^socks5h$/, 'socks5')}://${proxy.host}:${proxy.port}`, '--proxy-bypass-list=<-loopback>'] : []),
            'about:blank'
        ], { windowsHide: false, stdio: 'ignore' });
        trackProcess(s.chrome);
        for (let i = 0; i < 40 && !s.session; i++) {
            await sleep(500);
            try { s.session = await new GeminiWebSession({ port, match: null }).connect(); } catch (e) { }
        }
        if (!s.session) throw new Error('Chrome did not start.');
        const page = s.session;
        if (proxy && (proxy.username || proxy.password)) {
            // Answer the proxy's password request; let every other request through untouched.
            page.cdp.listeners.add((msg) => {
                if (msg.sessionId !== page.sid) return;
                if (msg.method === 'Fetch.authRequired') {
                    const isProxy = msg.params.authChallenge && msg.params.authChallenge.source === 'Proxy';
                    page.cdp.send('Fetch.continueWithAuth', {
                        requestId: msg.params.requestId,
                        authChallengeResponse: isProxy ? { response: 'ProvideCredentials', username: proxy.username, password: proxy.password } : { response: 'Default' }
                    }, page.sid).catch(() => {});
                } else if (msg.method === 'Fetch.requestPaused') {
                    page.cdp.send('Fetch.continueRequest', { requestId: msg.params.requestId }, page.sid).catch(() => {});
                }
            });
            await page.cdp.send('Fetch.enable', { handleAuthRequests: true, patterns: [{ urlPattern: '*' }] }, page.sid);
        }
        s.message = proxy ? `Opening Google sign-in through ${proxy.host}…` : 'Opening Google sign-in…';
        await page.cdp.send('Page.navigate', { url: `https://accounts.google.com/ServiceLogin?hl=en&continue=${encodeURIComponent('https://gemini.google.com/app')}` }, page.sid);
        const typeInto = async (sel, text) => {
            await page.eval(`const el = $q(${JSON.stringify(sel)}); el.focus(); el.select && el.select(); return 1;`);
            await page.cdp.send('Input.insertText', { text }, page.sid);
            await sleep(300);
            for (const type of ['keyDown', 'keyUp']) {
                await page.cdp.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'keyDown' ? { text: '\r' } : {}) }, page.sid);
            }
        };
        const done = { email: false, password: false, code: null };
        const until = Date.now() + SIGNIN_TIMEOUT_MS;
        // A proxy that does not answer: Chrome shows its own error page (or never reaches Google).
        // Say so in about a minute instead of waiting out the 6 minutes.
        const openedAt = Date.now();
        let reachedGoogle = false;
        let proxyErrors = 0;
        const proxyFail = () => {
            s.proxyFailed = true;
            return new Error(`Its proxy (${proxy.host}) is not working, so Google's page did not open. Sign in from this PC's address or another proxy.`);
        };
        while (Date.now() < until) {
            if (s.cancelled) return;
            await sleep(700);
            let st;
            try {
                st = await page.eval(`
                    const vis = (sel) => { const e = $q(sel); return !!(e && e.offsetParent !== null); };
                    const codeSel = ['input[name=totpPin]', 'input#idvPin', 'input[name=Pin]', 'input[type=tel]', 'input[name=code]', 'input[autocomplete=one-time-code]'].find(vis) || null;
                    return {
                        url: location.href,
                        gemini: location.hostname === 'gemini.google.com' && !!editor(),
                        email: vis('input#identifierId') || vis('input[type=email]'),
                        password: vis('input[name=Passwd]') || vis('input[type=password]'),
                        codeSel,
                        heading: (($q('h1') || {}).innerText || '').trim(),
                        text: (document.body ? document.body.innerText : '').slice(0, 1500)
                    };`);
            } catch (e) {
                if (proxy && !reachedGoogle && Date.now() - openedAt > 90000) throw proxyFail();
                continue; // page in the middle of loading
            }
            if (st.gemini) break;
            const text = st.text || '';
            if (/(^|\.)google\.com$/.test((String(st.url || '').match(/^https?:\/\/([^/:]+)/) || [])[1] || '')) reachedGoogle = true;
            if (proxy && !reachedGoogle) {
                const broken = /^chrome-error:/.test(st.url || '') || /ERR_(PROXY|TUNNEL)_|ERR_TIMED_OUT|ERR_CONNECTION_(RESET|CLOSED|REFUSED|TIMED_OUT)|ERR_EMPTY_RESPONSE|ERR_NO_SUPPORTED_PROXIES/.test(text);
                if (broken && ++proxyErrors === 1) {
                    // One more try: a proxy can drop a single connection.
                    s.message = `The proxy ${proxy.host} did not answer. Trying once more…`;
                    await page.cdp.send('Page.navigate', { url: `https://accounts.google.com/ServiceLogin?hl=en&continue=${encodeURIComponent('https://gemini.google.com/app')}` }, page.sid).catch(() => {});
                    await sleep(3000);
                    continue;
                }
                if ((broken && proxyErrors > 1) || Date.now() - openedAt > 90000) throw proxyFail();
            }
            if (/couldn.t sign you in|browser or app may not be secure|this browser.*not be secure/i.test(text)) {
                s.state = 'need_window';
                s.message = 'Google did not allow the hidden sign-in. Click "Show window" and sign in there once.';
                continue;
            }
            if (/wrong password|password was changed/i.test(text) && done.password && !st.codeSel) {
                throw new Error('Google says the password is wrong.');
            }
            if (/couldn.t find your google account/i.test(text)) throw new Error('Google could not find that Gmail address.');
            if (st.email && !done.email) {
                s.message = 'Typing the Gmail address…';
                await typeInto(st.email ? 'input#identifierId, input[type=email]' : 'input[type=email]', s.email);
                done.email = true;
                continue;
            }
            if (st.password && !done.password) {
                if (!s.password) { s.state = 'need_window'; s.message = 'Type the password: click "Show window".'; continue; }
                s.message = 'Typing the password…';
                await typeInto('input[name=Passwd], input[type=password]', s.password);
                done.password = true;
                s.password = '';
                continue;
            }
            if (st.codeSel) {
                if (s.code && s.code !== done.code) {
                    s.message = 'Sending the code…';
                    await typeInto(st.codeSel, s.code);
                    done.code = s.code;
                    continue;
                }
                if (s.state !== 'need_code' || !s.code || s.code === done.code) {
                    s.state = 'need_code';
                    s.message = st.heading || 'Google asks for a code';
                    s.detail = text.split('\n').map(l => l.trim()).filter(l => l && l.length < 200).slice(0, 8).join('\n');
                    s.code = s.code === done.code ? null : s.code;
                }
                continue;
            }
            if (/challenge|signin\/v2|speedbump|signin\/rejected|recovery/i.test(st.url) && done.password && !s.visible) {
                s.state = 'need_action';
                s.message = st.heading || 'Google wants to confirm it is you';
                s.detail = text.split('\n').map(l => l.trim()).filter(l => l && l.length < 200).slice(0, 8).join('\n');
                continue;
            }
            if (s.state !== 'need_window' && s.state !== 'need_code') { s.state = 'working'; if (done.password) s.message = 'Signing in…'; }
        }
        if (s.cancelled) return;
        const ok = await page.eval(`return location.hostname === 'gemini.google.com' && !!editor();`).catch(() => false);
        if (!ok) throw new Error('Sign-in did not finish in 6 minutes.');
        s.message = 'Signed in. Saving…';
        await sleep(1500);
        const { cookies } = await page.cdp.send('Storage.getCookies');
        const jar = googleCookieJar(cookies);
        if (!jar['__Secure-1PSID']) throw new Error('Signed in, but Google gave no sign-in cookie. Try again.');
        writeJson(path.join(COOKIE_DIR, `${id}.json`), jar);
        await this.closeChrome(s);
        this.refreshFailed.delete(id);
        this.saveAccounts(this.accounts().map(a => (a.id === id ? { ...a, signedInAt: Date.now() } : a)));
        await this.startAfterSignIn(id, s);
        s.state = 'done';
        s.message = 'Signed in';
        setTimeout(() => { if (this.signIns.get(id) === s) this.signIns.delete(id); }, 60000);
    }

    // A Gmail just signed in starts from where it signed in: this PC, or (Auto) a proxy of your own.
    async startAfterSignIn(id, s) {
        const freshAcc = this.accounts().find(a => a.id === id);
        // Only one of your own: a free proxy right after the sign-in shows Google the new session
        // in another country minutes after it signed in here, and it refused it
        // (2026-12-18: "Google did not accept this Gmail through them", then LOCATION_REJECTED).
        if (freshAcc && freshAcc.autoProxy && !freshAcc.proxy && this.ownProxies().length) {
            s.message = 'Signed in. Giving it its own proxy address…';
            try {
                await this.assignAutoProxy(id, { ownOnly: true });
            } catch (e) {
                console.warn(`[GeminiWeb] ${freshAcc.email}: no proxy of your own after sign-in, it uses this PC's address: ${e.message}`);
                await this.reload();
            }
        } else {
            await this.reload();
        }
    }
}

let instance = null;
function getGeminiWebRouter() { return instance || (instance = new GeminiWebRouter()); }

module.exports = { getGeminiWebRouter, KEY_PREFIX, payloadToPrompt, stripFences, tidyLibDir, BUNDLED_PY, LIB_DIR };
