// Remove music from BGM on a PC whose Demucs came with DAI Dubber Pro (2026-11-28): it failed twice
// before any audio was read.
//  1. torch 2.6+ refuses a pickled Demucs checkpoint by default ("Weights only load failed").
//     music_remover.load_checkpoint checks the file's sha256, then loads it as Demucs always did.
//  2. A torch in the user's own packages (%APPDATA%\Python\Python310) replaced the bundle's torch
//     and its torchaudio failed to load. vocal_separator.demucs_env runs that Python without the
//     user's packages when it works without them.
// Runs the app's Python with stand-ins; skipped when python_env isn't there (git-ignored).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const repo = path.join(__dirname, '..');
const roots = [repo, path.join(repo, '..', '..', '..'), 'C:\\dr-dubber'];
const PY = roots.map((r) => path.join(r, 'backend', 'python_env', process.platform === 'win32' ? 'python.exe' : path.join('bin', 'python')))
    .find((p) => fs.existsSync(p)) || process.env.PYTHON;
const PYDIR = path.join(repo, 'backend', 'python');

function runPy(code) {
    const r = spawnSync(PY, ['-I', '-c', `import sys; sys.path.insert(0, ${JSON.stringify(PYDIR)})\n${code}`], { encoding: 'utf8', timeout: 60000 });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim().split('\n').pop());
}

test('the music model is loaded whole (weights_only=False) only after its checksum matches', { skip: !PY && 'app python_env not found' }, () => {
    const out = runPy(`
import json, os, sys, tempfile, types
calls = []
torch = types.SimpleNamespace(load=lambda p, map_location=None, **kw: calls.append(kw) or {"klass": "x"})
sys.modules["torch"] = torch  # ensure_model imports it
import music_remover as m
d = tempfile.mkdtemp()
path = os.path.join(d, m.MODEL_NAME)
open(path, "wb").write(b"model")
m.sha256_of = lambda p: m.MODEL_SHA256_PREFIX + "rest"
pkg = m.load_checkpoint(torch, d)
print(json.dumps({"pkg": pkg, "calls": calls}))
`);
    assert.deepEqual(out.pkg, { klass: 'x' });
    assert.deepEqual(out.calls, [{ weights_only: false }]);
});

test('a music model file that does not match its checksum is downloaded again, never loaded', { skip: !PY && 'app python_env not found' }, () => {
    const out = runPy(`
import json, os, tempfile, types
import music_remover as m
d = tempfile.mkdtemp()
path = os.path.join(d, m.MODEL_NAME)
open(path, "wb").write(b"damaged")
downloads = []
def fake_ensure(model_dir):
    if not os.path.isfile(path):
        downloads.append(1)
        open(path, "wb").write(b"fresh")
    return path
m.ensure_model = fake_ensure
m.sha256_of = lambda p: (m.MODEL_SHA256_PREFIX if open(p, "rb").read() == b"fresh" else "00000000") + "x"
loaded = []
torch = types.SimpleNamespace(load=lambda p, map_location=None, **kw: loaded.append(open(p, "rb").read().decode()) or {})
m.load_checkpoint(torch, d)
print(json.dumps({"downloads": len(downloads), "loaded": loaded}))
`);
    assert.equal(out.downloads, 1);
    assert.deepEqual(out.loaded, ['fresh']);
});

test("the Demucs Python runs without the user's own packages when it works without them", { skip: !PY && 'app python_env not found' }, () => {
    const out = runPy(`
import json
import vocal_separator as v
class R:
    def __init__(self, code): self.returncode = code
# "bundle" works only isolated (its own torch); "user" needs the user's packages (its Demucs is there).
def fake_run(cmd, env=None, **kw):
    isolated = (env or {}).get("PYTHONNOUSERSITE") == "1"
    return R(0 if (cmd[0] == "bundle" and isolated) else 1)
v.subprocess.run = fake_run
print(json.dumps({
    "bundle": v.demucs_env("bundle", 4).get("PYTHONNOUSERSITE"),
    "user": v.demucs_env("user", 4).get("PYTHONNOUSERSITE"),
    "threads": v.demucs_env("bundle", 4).get("OMP_NUM_THREADS"),
}))
`);
    assert.equal(out.bundle, '1');
    assert.equal(out.user, null, 'runs as before');
    assert.equal(out.threads, '4', 'still limited to its share of the CPU');
});

test('every way the Demucs Python is started uses demucs_env', () => {
    const src = fs.readFileSync(path.join(PYDIR, 'vocal_separator.py'), 'utf8');
    assert.equal((src.match(/env=demucs_env\(demucs_python, threads\)/g) || []).length, 3); // Demucs, Remove music, its model made for the GPU
    assert.doesNotMatch(src, /demucs_python[^\n]*env=thread_env\(/);
});

test('the Demucs folder field shows while Remove music is on, whatever the engine', () => {
    const js = fs.readFileSync(path.join(repo, 'frontend', 'js', 'studio-main.js'), 'utf8');
    assert.equal((js.match(/=== "demucs" \|\| removeMusicOn\(\)/g) || []).length, 3, 'engine change, settings open, settings load');
    assert.match(js, /const show = removeMusicToggle\.checked \|\| vocalEngineSetting\(\) === "demucs";/);
});
