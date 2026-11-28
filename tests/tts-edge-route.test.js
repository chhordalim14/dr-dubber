// tts_generator.py: Microsoft's voices answer on two servers (speech.platform.bing.com and
// api.msedgeservices.com; DAI Dubber Pro uses both). When the one lines go to refuses the
// connection or can't be reached, every line moves to the other, so a day when Microsoft blocks
// one server doesn't stop Generate. "No audio was received" (Microsoft busy) never moves them.
// Runs the app's Python with a stand-in edge_tts; skipped when python_env isn't there (git-ignored).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const repo = path.join(__dirname, '..');
const roots = [repo, path.join(repo, '..', '..', '..'), 'C:\\dr-dubber'];
const PY = roots.map((r) => path.join(r, 'backend', 'python_env', process.platform === 'win32' ? 'python.exe' : path.join('bin', 'python')))
    .find((p) => fs.existsSync(p)) || process.env.PYTHON;
const SCRIPT = path.join(repo, 'backend', 'python', 'tts_generator.py');
const CLASSIC = 'wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=TOKEN';

// refuse(server, text) -> None to voice the line, or the error the stand-in raises. server is
// "classic" or "alt", read from the address edge_tts would connect to, as the real one does.
function runPy(refuse, body) {
    const code = `
import sys, types, asyncio, json, importlib.util, tempfile, os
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
m.BUSY_WAIT_SECONDS = 0.01
class WSServerHandshakeError(Exception):
    pass
NO_AUDIO = Exception("No audio was received. Please verify that your parameters are correct.")
HANDSHAKE = WSServerHandshakeError("403, message='Invalid response status', url='wss://...'")
state = {"tries": []}
def refuse(server, text):
    return ${refuse}
class Communicate:
    def __init__(self, text, **kw): self.text = text
    async def save(self, path):
        await asyncio.sleep(0.01)
        url = comm.WSS_URL
        server = "alt" if "api.msedgeservices.com" in url else "classic"
        if server == "alt":
            assert url == "wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1?Ocp-Apim-Subscription-Key=TOKEN", url
        else:
            assert url == ${JSON.stringify(CLASSIC)}, url
        state["tries"].append([self.text, server])
        err = refuse(server, self.text)
        if err:
            raise err
        open(path, "wb").write(b"x")
fake.Communicate = Communicate
def line(text, d):
    return m.generate_single_item(text, "km-KH-PisethNeural", "+0%", "+0Hz", "+0%", os.path.join(d, text + ".mp3"))
${body}
`;
    const r = spawnSync(PY, ['-I', '-c', code], { encoding: 'utf8', timeout: 60000 });
    assert.equal(r.status, 0, r.stderr);
    return { ...JSON.parse(r.stdout.trim().split('\n').pop()), stderr: r.stderr };
}

test('when the usual server refuses, lines move to the other one and are voiced', { skip: !PY && 'app python_env not found' }, () => {
    const out = runPy('HANDSHAKE if server == "classic" else None', `
async def main():
    d = tempfile.mkdtemp()
    first = await line("a", d)
    rest = await asyncio.gather(*(line(n, d) for n in ["b", "c", "d"]))
    return {"ok": sum(1 for r in [first, *rest] if r.get("success")), "tries": state["tries"]}
print(json.dumps(asyncio.run(main())))
`);
    assert.equal(out.ok, 4, 'every line voiced');
    assert.deepEqual(out.tries.slice(0, 2), [['a', 'classic'], ['a', 'alt']], 'the refused line is tried again on the other server');
    assert.deepEqual(out.tries.slice(2).sort(), [['b', 'alt'], ['c', 'alt'], ['d', 'alt']],
        'every later line goes straight to the other server');
    assert.match(out.stderr, /\[Edge-TTS\] speech\.platform\.bing\.com refused .*api\.msedgeservices\.com/);
});

test('when both servers refuse, the line goes back to the app without bouncing between them', { skip: !PY && 'app python_env not found' }, () => {
    const out = runPy('HANDSHAKE', `
async def main():
    r = await line("a", tempfile.mkdtemp())
    return {"success": r.get("success"), "error": r.get("error"), "tries": state["tries"]}
print(json.dumps(asyncio.run(main())))
`);
    assert.equal(out.success, false);
    assert.match(out.error, /Invalid response status/);
    assert.deepEqual(out.tries.map((t) => t[1]), ['classic', 'alt', 'alt'], 'a server that just failed is not gone back to');
});

test('Microsoft being busy ("No audio was received") does not move lines to the other server', { skip: !PY && 'app python_env not found' }, () => {
    const out = runPy('NO_AUDIO if len(state["tries"]) < 2 else None', `
async def main():
    r = await line("a", tempfile.mkdtemp())
    return {"success": r.get("success"), "tries": state["tries"]}
print(json.dumps(asyncio.run(main())))
`);
    assert.equal(out.success, true);
    assert.deepEqual(out.tries.map((t) => t[1]), ['classic', 'classic'], 'tried again on the same server');
    assert.doesNotMatch(out.stderr, /\[Edge-TTS\]/);
});

// The server that worked is kept in DR_EDGE_ROUTE_FILE, so the next session starts there.
const os = require('node:os');
function routeFile(content) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-route-'));
    const file = path.join(dir, 'edge_tts_route.json');
    if (content !== undefined) fs.writeFileSync(file, content);
    return file;
}
const session = (file, lines) => `
os.environ["DR_EDGE_ROUTE_FILE"] = ${JSON.stringify(file)}
async def main():
    d = tempfile.mkdtemp()
    res = [await line(n, d) for n in ${JSON.stringify(lines)}]
    return {"ok": sum(1 for r in res if r.get("success")), "tries": state["tries"]}
print(json.dumps(asyncio.run(main())))
`;

test('the next session starts on the server that worked last time', { skip: !PY && 'app python_env not found' }, () => {
    const file = routeFile();
    const first = runPy('HANDSHAKE if server == "classic" else None', session(file, ['a', 'b']));
    assert.equal(first.ok, 2);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).server, 'alt');
    assert.match(first.stderr, /\[Edge-TTS\] Remembered api\.msedgeservices\.com/);
    assert.equal((first.stderr.match(/Remembered/g) || []).length, 1, 'written once, not per line');

    const next = runPy('HANDSHAKE if server == "classic" else None', session(file, ['c', 'd']));
    assert.equal(next.ok, 2);
    assert.deepEqual(next.tries, [['c', 'alt'], ['d', 'alt']], 'no refused try on the blocked server first');
});

test('when the remembered server fails, lines move back and the file follows', { skip: !PY && 'app python_env not found' }, () => {
    const file = routeFile(JSON.stringify({ server: 'alt' }));
    const out = runPy('HANDSHAKE if server == "alt" else None', session(file, ['a', 'b']));
    assert.equal(out.ok, 2);
    assert.deepEqual(out.tries, [['a', 'alt'], ['a', 'classic'], ['b', 'classic']]);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).server, 'classic');
});

test('a damaged route file (e.g. zeroed by a crash) just means the usual server', { skip: !PY && 'app python_env not found' }, () => {
    const file = routeFile(Buffer.alloc(64));
    const out = runPy('None', session(file, ['a']));
    assert.equal(out.ok, 1);
    assert.deepEqual(out.tries, [['a', 'classic']]);
});

test('nothing is written while the usual server works', { skip: !PY && 'app python_env not found' }, () => {
    const file = routeFile();
    const out = runPy('None', session(file, ['a', 'b']));
    assert.equal(out.ok, 2);
    assert.equal(fs.existsSync(file), false);
});

test('the server tells the generator where the route file is, in both ways it starts it', () => {
    const server = fs.readFileSync(path.join(repo, 'backend', 'server.js'), 'utf8');
    assert.equal((server.match(/DR_EDGE_ROUTE_FILE: EDGE_ROUTE_FILE/g) || []).length, 2);
    assert.match(fs.readFileSync(path.join(repo, 'backend', 'lib', 'paths.js'), 'utf8'), /EDGE_ROUTE_FILE = path\.join\(SHARED_DIR, 'edge_tts_route\.json'\)/);
});

test('the app console shows when lines move to the other server', () => {
    const server = fs.readFileSync(path.join(repo, 'backend', 'server.js'), 'utf8');
    assert.match(server, /if \(line\.startsWith\('\[Edge-TTS\]'\)\) return console\.log\(line\);/);
});
