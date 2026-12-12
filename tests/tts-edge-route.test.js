// tts_generator.py: Microsoft's voices answer on two servers (speech.platform.bing.com through
// Microsoft's edge, api.msedgeservices.com through Akamai), each with its own limit. Measured
// 2026-11-29, 40 Khmer lines 20 at a time, twice each: all to the usual server 7 and 5 refused,
// all to the other 7 and 8 turned away (429), split over both 1 and 1. So lines are shared
// between them: each goes to the server with fewer lines at it, a line one turns away is tried on
// the other at once, and a server that refuses the connection gets no lines for 10 minutes (kept
// for the next session). 429 is busy, not refusing.
// Runs the app's Python with a stand-in edge_tts; skipped when python_env isn't there (git-ignored).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const repo = path.join(__dirname, '..');
const roots = [repo, path.join(repo, '..', '..', '..'), 'C:\\dr-dubber'];
const PY = roots.map((r) => path.join(r, 'backend', 'python_env', process.platform === 'win32' ? 'python.exe' : path.join('bin', 'python')))
    .find((p) => fs.existsSync(p)) || process.env.PYTHON;
const SCRIPT = path.join(repo, 'backend', 'python', 'tts_generator.py');
const CLASSIC = 'wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=TOKEN';
const ALT = 'wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1?Ocp-Apim-Subscription-Key=TOKEN';
const skip = !PY && 'app python_env not found';

// refuse(server, text, n) -> None to voice the line, or the error the stand-in raises (n: tries of
// this line so far). The stand-in reads the address as edge_tts does - f"{WSS_URL}&..." - after a
// pause, so other lines run in between.
function runPy(refuse, body, { routeFile = null } = {}) {
    const code = `
import sys, types, asyncio, json, importlib.util, tempfile, os, time
${routeFile ? `os.environ["DR_EDGE_ROUTE_FILE"] = ${JSON.stringify(routeFile)}` : ''}
fake = types.ModuleType("edge_tts")
comm = types.ModuleType("edge_tts.communicate")
consts = types.ModuleType("edge_tts.constants")
comm.WSS_URL = ${JSON.stringify(CLASSIC)}
consts.TRUSTED_CLIENT_TOKEN = "TOKEN"
fake.communicate, fake.constants = comm, consts
sys.modules.update({"edge_tts": fake, "edge_tts.communicate": comm, "edge_tts.constants": consts})
spec = importlib.util.spec_from_file_location("tts", ${JSON.stringify(SCRIPT)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
m.trim_silence = lambda p: {"duration": 1.0}
m.BUSY_WAIT_SECONDS = 0.05
class WSServerHandshakeError(Exception):
    def __init__(self, status):
        super().__init__(f"{status}, message='Invalid response status', url='wss://...'")
        self.status = status
NO_AUDIO = lambda: Exception("No audio was received. Please verify that your parameters are correct.")
class ConnectionClosedBeforeAudio(Exception): pass
CLOSED = lambda: ConnectionClosedBeforeAudio("The service closed the connection before sending any audio (close code 1006, received: turn.start, response). This is usually a temporary problem with the voice on the service side, or rate limiting or blocking of your IP address; try again later, or use a different voice or network. See https://github.com/rany2/edge-tts")
state = {"tries": [], "now": {"classic": 0, "alt": 0}, "peak": {"classic": 0, "alt": 0}}
def refuse(server, text, n):
    return ${refuse}
class Communicate:
    def __init__(self, text, voice=None, rate=None, pitch=None, volume=None, max_retries=2):
        self.text = text
        state.setdefault("max_retries", []).append(max_retries)
    async def save(self, path):
        await asyncio.sleep(0.02)
        url = f"{comm.WSS_URL}&ConnectionId=x"
        server = "alt" if url.startswith(${JSON.stringify(ALT)}) else "classic"
        assert url.startswith(${JSON.stringify(ALT)} if server == "alt" else ${JSON.stringify(CLASSIC)}), url
        n = sum(1 for t, _ in state["tries"] if t == self.text)
        state["tries"].append([self.text, server])
        state["now"][server] += 1
        state["peak"][server] = max(state["peak"][server], state["now"][server])
        try:
            await asyncio.sleep(0.05)
            err = refuse(server, self.text, n)
            if err:
                raise err
            open(path, "wb").write(b"x")
        finally:
            state["now"][server] -= 1
fake.Communicate = Communicate
def line(text, d, sem=None):
    return m.generate_single_item(text, "km-KH-PisethNeural", "+0%", "+0Hz", "+0%", os.path.join(d, text + ".mp3"), sem)
def servers_of(text):
    return [s for t, s in state["tries"] if t == text]
${body}
`;
    const r = spawnSync(PY, ['-I', '-c', code], { encoding: 'utf8', timeout: 60000 });
    assert.equal(r.status, 0, r.stderr);
    return { ...JSON.parse(r.stdout.trim().split('\n').pop()), stderr: r.stderr };
}
function routeFile(content) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-route-'));
    const file = path.join(dir, 'edge_tts_route.json');
    if (content !== undefined) fs.writeFileSync(file, content);
    return file;
}
const many = (n, extra = '') => `
async def main():
    d = tempfile.mkdtemp()
    names = [f"l{i}" for i in range(${n})]
    t = time.monotonic()
    res = await asyncio.gather(*(line(x, d) for x in names))
    ${extra}
    return {"ok": sum(1 for r in res if r.get("success")), "seconds": time.monotonic() - t, "tries": state["tries"], "peak": state["peak"],
            "first": {x: servers_of(x)[0] for x in names}}
print(json.dumps(asyncio.run(main())))
`;

test('lines at the same moment are shared between the two servers', { skip }, () => {
    const out = runPy('None', many(6));
    assert.equal(out.ok, 6);
    const firsts = Object.values(out.first);
    assert.equal(firsts.filter((s) => s === 'classic').length, 3);
    assert.equal(firsts.filter((s) => s === 'alt').length, 3);
    assert.deepEqual(out.peak, { classic: 3, alt: 3 }, 'each line kept its own server while the others ran');
});

test('a line one server turns away ("No audio was received") is tried on the other at once', { skip }, () => {
    const out = runPy('NO_AUDIO() if server == "classic" and n == 0 else None', `
async def main():
    t = time.monotonic()
    r = await line("a", tempfile.mkdtemp())
    return {"ok": r.get("success"), "servers": servers_of("a"), "seconds": time.monotonic() - t}
print(json.dumps(asyncio.run(main())))
`);
    assert.equal(out.ok, true);
    assert.deepEqual(out.servers, ['classic', 'alt']);
    assert.ok(out.seconds < 0.3, `no wait before the other server (${out.seconds.toFixed(2)} s)`);
});

test('edge_tts 7.4 "closed the connection before sending any audio" is busy: the other server at once, no retries of its own', { skip }, () => {
    const out = runPy('CLOSED() if n < 3 else None', `
async def main():
    t = time.monotonic()
    r = await line("a", tempfile.mkdtemp())
    return {"ok": r.get("success"), "servers": servers_of("a"), "seconds": time.monotonic() - t, "max_retries": state["max_retries"]}
print(json.dumps(asyncio.run(main())))
`);
    assert.equal(out.ok, true, 'voiced within the busy tries (5), not given up after 3');
    assert.deepEqual(out.servers, ['classic', 'alt', 'classic', 'alt']);
    assert.ok(out.max_retries.every((x) => x === 0), 'edge_tts asked not to retry on the same server itself');
    assert.doesNotMatch(out.stderr, /refused the voice request/);
});

test('429 from the other server is busy, not refusing: it keeps getting lines', { skip }, () => {
    const out = runPy('WSServerHandshakeError(429) if server == "alt" and text == "l1" and n == 0 else None', many(4));
    assert.equal(out.ok, 4);
    assert.deepEqual(out.tries.filter(([t]) => t === 'l1').map(([, s]) => s), ['alt', 'classic'], 'tried on the other server');
    assert.ok(Object.values(out.first).includes('alt') && out.tries.filter(([, s]) => s === 'alt').length >= 2, 'alt still used');
    assert.doesNotMatch(out.stderr, /refused the voice request/);
});

test('a server that refuses the connection (403) gets no lines; it is kept for the next session', { skip }, () => {
    const file = routeFile();
    const refuse403 = 'WSServerHandshakeError(403) if server == "classic" else None';
    const first = runPy(refuse403, `
async def main():
    d = tempfile.mkdtemp()
    a = await line("a", d)
    rest = await asyncio.gather(*(line(x, d) for x in ["b", "c", "d"]))
    return {"ok": sum(1 for r in [a, *rest] if r.get("success")), "tries": state["tries"]}
print(json.dumps(asyncio.run(main())))
`, { routeFile: file });
    assert.equal(first.ok, 4);
    assert.deepEqual(first.tries.slice(0, 2), [['a', 'classic'], ['a', 'alt']]);
    assert.deepEqual(first.tries.slice(2).map(([, s]) => s), ['alt', 'alt', 'alt'], 'every later line to the other server');
    assert.match(first.stderr, /\[Edge-TTS\] speech\.platform\.bing\.com refused the voice request; voice lines go to api\.msedgeservices\.com for the next 10 minutes/);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).avoid, 'classic');

    const next = runPy(refuse403, many(3), { routeFile: file });
    assert.equal(next.ok, 3);
    assert.deepEqual(next.tries.map(([, s]) => s), ['alt', 'alt', 'alt'], 'no refused try at the start of the next session');
});

test('the route file of v1.22.0-1 ({"server": "alt"}) still keeps the refusing server away', { skip }, () => {
    const out = runPy('None', many(2), { routeFile: routeFile(JSON.stringify({ server: 'alt' })) });
    assert.deepEqual(out.tries.map(([, s]) => s), ['alt', 'alt']);
});

test('after its 10 minutes, a server that works again shares the lines again and the file says so', { skip }, () => {
    const file = routeFile(JSON.stringify({ avoid: 'classic' }));
    const out = runPy('None', `
m.EDGE_ROUTE_HOLD_SECONDS = 0
${many(2).trim()}`, { routeFile: file });
    assert.deepEqual(Object.values(out.first).sort(), ['alt', 'classic']);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).avoid, null);
    assert.match(out.stderr, /speech\.platform\.bing\.com works again; voice lines are shared between both servers/);
});

test('both busy: the other server at once, then a wait before going back', { skip }, () => {
    const out = runPy('NO_AUDIO() if n < 2 else None', `
async def main():
    t = time.monotonic()
    r = await line("a", tempfile.mkdtemp())
    return {"ok": r.get("success"), "servers": servers_of("a"), "seconds": time.monotonic() - t}
print(json.dumps(asyncio.run(main())))
`);
    assert.equal(out.ok, true);
    assert.deepEqual(out.servers, ['classic', 'alt', 'classic']);
    assert.ok(out.seconds >= 0.1, `waited before going back (${out.seconds.toFixed(2)} s)`);
});

test('both refusing: the line goes back to the app with Microsoft\'s answer', { skip }, () => {
    const out = runPy('WSServerHandshakeError(403)', `
async def main():
    r = await line("a", tempfile.mkdtemp())
    return {"ok": r.get("success"), "error": r.get("error"), "servers": servers_of("a")}
print(json.dumps(asyncio.run(main())))
`);
    assert.equal(out.ok, false);
    assert.match(out.error, /^403, message='Invalid response status'/);
    // 3 rounds, each server once a round (a refusal renews its hold, so the other one's ends
    // first): each sees the line 3 times, as the one server did in v1.21.1.
    assert.deepEqual(out.servers, ['classic', 'alt', 'classic', 'alt', 'classic', 'alt']);
});

test('both busy: each server gets the line once a round, with the same 1/2/3/3 s waits as v1.21.1 (not 5 s)', { skip }, () => {
    const out = runPy('NO_AUDIO()', `
m.BUSY_WAIT_SECONDS = 1.0
waits = []
real_sleep = asyncio.sleep
async def fake_sleep(s):
    if s >= 0.5:  # the generator's waits; the stand-in's own short pauses still run
        waits.append(s)
        return
    await real_sleep(s)
m.asyncio.sleep = fake_sleep
async def main():
    r = await line("a", tempfile.mkdtemp())
    return {"ok": r.get("success"), "servers": servers_of("a"), "waits": waits}
print(json.dumps(asyncio.run(main())))
`);
    assert.equal(out.ok, false);
    assert.deepEqual(out.servers, ['classic', 'alt', 'classic', 'alt', 'classic', 'alt', 'classic', 'alt', 'classic', 'alt']);
    assert.deepEqual(out.waits, [1, 2, 3, 3]);
});

test('a server that keeps hanging gets no new lines for a while; the other one voices them', { skip }, () => {
    const out = runPy('None', `
m.TTS_TIMEOUT_SECONDS = 0.3
answering_save = Communicate.save
async def save(self, path):
    if m._edge_line_server.get() == "alt":
        state["tries"].append([self.text, "alt"])
        await asyncio.sleep(5)  # alt never answers
    return await answering_save(self, path)
Communicate.save = save
async def main():
    d = tempfile.mkdtemp()
    first = await asyncio.gather(line("a", d), line("b", d))  # one at each server; alt's hangs
    second = await asyncio.gather(line("c", d), line("d", d))  # alt hangs again: held
    later = await asyncio.gather(*(line(t, d) for t in ["e", "f", "g", "h"]))
    return {"ok": sum(1 for r in first + second + later if r.get("success")),
            "later": [s for t, s in state["tries"] if t in "efgh"]}
print(json.dumps(asyncio.run(main())))
`);
    assert.equal(out.ok, 8, 'every line voiced, a hung one on the other server');
    assert.deepEqual([...new Set(out.later)], ['classic'], 'no new lines to the hanging server');
});

test('a damaged route file (e.g. zeroed by a crash) means both servers', { skip }, () => {
    const out = runPy('None', many(2), { routeFile: routeFile(Buffer.alloc(64)) });
    assert.deepEqual(Object.values(out.first).sort(), ['alt', 'classic']);
});

test('nothing is written while neither server refuses', { skip }, () => {
    const file = routeFile();
    runPy('NO_AUDIO() if server == "classic" and n == 0 else None', many(4), { routeFile: file });
    assert.equal(fs.existsSync(file), false);
});

test('the server tells the generator where the route file is, in both ways it starts it', () => {
    const server = fs.readFileSync(path.join(repo, 'backend', 'server.js'), 'utf8');
    assert.equal((server.match(/DR_EDGE_ROUTE_FILE: EDGE_ROUTE_FILE/g) || []).length, 2);
    assert.match(fs.readFileSync(path.join(repo, 'backend', 'lib', 'paths.js'), 'utf8'), /EDGE_ROUTE_FILE = path\.join\(SHARED_DIR, 'edge_tts_route\.json'\)/);
});

test('the app console shows the server notes', () => {
    const server = fs.readFileSync(path.join(repo, 'backend', 'server.js'), 'utf8');
    assert.match(server, /if \(line\.startsWith\('\[Edge-TTS\]'\)\) return console\.log\(line\);/);
});
