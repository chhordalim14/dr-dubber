// Remove music on a Windows GPU (backend/python/music_onnx.py): torch's maths done with numpy must
// be torch's, the pieces must join to the samples music_remover.separate_stem writes, and anything
// wrong on the GPU must end in the CPU version. No GPU or model needed: the network is swapped.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PY = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const PY_DIR = path.join(__dirname, '..', 'backend', 'python');
const works = (py, mods) => spawnSync(py, ['-c', `import ${mods}`], { windowsHide: true }).status === 0;
const DEMUCS_PY = [path.join(__dirname, '..', 'backend', 'demucs-env', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'), PY]
    .find((p) => works(p, 'torch, demucs'));
const noNumpy = !works(PY, 'numpy') && 'no Python with numpy';

function runPy(py, code) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monnx-'));
    try {
        const res = spawnSync(py, ['-c', `import sys, json, os, numpy as np\nsys.path.insert(0, ${JSON.stringify(PY_DIR)})\nDIR = ${JSON.stringify(dir)}\n${code}`],
            { encoding: 'utf8', windowsHide: true });
        assert.equal(res.status, 0, res.stderr);
        return { ...JSON.parse(res.stdout.trim().split('\n').pop()), stderr: res.stderr };
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('the spectrogram, its inverse and the joined pieces are what torch and Demucs give', { skip: !DEMUCS_PY && 'no Python with torch + demucs' }, () => {
    const r = runPy(DEMUCS_PY, `
import torch, wave
from demucs.htdemucs import HTDemucs
import music_onnx as m, music_remover as mr, onnx_separator
class H: nfft, hop_length, cac = m.N_FFT, m.HOP, True
h = H(); torch.manual_seed(0)
n = 50000
x = torch.randn(1, 2, n) * 0.3
z = HTDemucs._spec(h, x)
ours = m.spec(x[0].numpy())
back = HTDemucs._ispec(h, z, n)[0].numpy()
class Stand(torch.nn.Module):
    samplerate, segment, sources = 44100, 0.37, ["music", "sfx", "speech"]
    def __init__(self):
        super().__init__(); self.conv = torch.nn.Conv1d(2, 6, 31, padding=15)
    def valid_length(self, k): return seg  # as HTDemucs: short pieces are padded with the sound around them
    def forward(self, x): return torch.tanh(self.conv(x) * 3).view(x.shape[0], 3, 2, -1)
net = Stand().eval(); seg = int(44100 * 0.37); stride = int(0.75 * seg); worst = 0; sizes = []
def infer(a):
    with torch.no_grad(): return net(torch.from_numpy(a[None]))[0, 1].numpy()
for k in (5, seg - 1, seg, seg + 1, stride * 4, 44100 * 2 + 123):
    a = torch.randn(1, 2, k) * 0.4
    mr.separate_stem(net, a, "cpu", DIR + "/t.wav", 1)
    m.write_stem((lambda s: s, infer, lambda s: s), a[0].numpy(), seg, DIR + "/n.wav")
    p = [np.frombuffer(wave.open(DIR + f).readframes(10**9), "<i2").astype(int) for f in ("/t.wav", "/n.wav")]
    sizes.append(len(p[0]) == len(p[1]) == 2 * k)
    worst = max(worst, int(abs(p[0] - p[1]).max()))
print(json.dumps({"spec": float(abs(ours - HTDemucs._magnitude(h, z).numpy()).max()), "ispec": float(abs(m.ispec(ours[0], n) - back).max()),
                  "worst": worst, "sizes": sizes, "overlap": m.OVERLAP == mr.OVERLAP}))
`);
    assert.ok(r.spec < 1e-4, `spectrogram off by ${r.spec}`);
    assert.ok(r.ispec < 1e-4, `inverse off by ${r.ispec}`);
    assert.ok(r.worst <= 1, `samples off by ${r.worst} (1 is rounding)`);
    assert.ok(r.sizes.every(Boolean));
    assert.equal(r.overlap, true);
});

test('pieces come out in order, and an error on the GPU or in the maths is raised', { skip: noNumpy }, () => {
    const r = runPy(PY, `
import music_onnx as m
order = list(m.pipelined(range(20), lambda a: a, lambda a: a * 2, lambda a: a + 1))
errors = []
for steps in ((lambda a: 1 / (a - 3), lambda a: a, lambda a: a), (lambda a: a, lambda a: 1 / (a - 3), lambda a: a), (lambda a: a, lambda a: a, lambda a: 1 / (a - 3))):
    try: list(m.pipelined(range(6), *steps)); errors.append(False)
    except ZeroDivisionError: errors.append(True)
print(json.dumps({"order": order, "none": list(m.pipelined([], None, None, None)), "errors": errors}))
`);
    assert.deepEqual(r.order, Array.from({ length: 20 }, (_, i) => i * 2 + 1));
    assert.deepEqual(r.none, []);
    assert.deepEqual(r.errors, [true, true, true]);
});

// music_onnx.remove_music with a stand-in session: GAIN is what this "GPU" gets wrong.
const SESSION = `
import music_onnx as m, onnx_separator, hashlib
n = 44100
x = (np.random.default_rng(0).standard_normal((2, n)) * 0.2).astype(np.float32)
path, check = m.onnx_paths(DIR)
open(path, "wb").write(b"model")
np.savez(open(check, "wb"), sha256=m.sha256_of(path), sources=np.array(["music", "sfx", "speech"]), x=x, ref_sfx=x, ref_music=x)
onnx_separator.read_audio = lambda p, f="ffmpeg": x
class Session:
    def __init__(self, gain): self.gain = gain
    def run(self, _, i): return np.zeros((1, 3, 4, 2048, i["mag"].shape[-1]), np.float32), np.stack([i["mix"][0] * self.gain] * 3)[None]
def attempt(gain):
    try: m.remove_music("in.wav", DIR + "/out.wav", DIR, session=Session(gain)); return "ok"
    except Exception as e: return type(e).__name__ + ": " + str(e)
`;
test('a GPU that answers wrong or with NaN is refused; a damaged model file too', { skip: noNumpy }, () => {
    const r = runPy(PY, `${SESSION}
good, wrong, nan = attempt(1.0), attempt(0.9), attempt(float("nan"))
open(path, "ab").write(b"x")
print(json.dumps({"good": good, "wrong": wrong, "nan": nan, "damaged": attempt(1.0)}))
`);
    assert.equal(r.good, 'ok');
    assert.match(r.wrong, /the GPU's answer is wrong \(20 dB/);
    assert.match(r.nan, /FloatingPointError/);
    assert.match(r.damaged, /missing or damaged/);
});

test('vocal_separator: the GPU when it can, else the Demucs Python as before, saying why', { skip: noNumpy }, () => {
    const r = runPy(PY, `
import types, subprocess, vocal_separator as v, music_onnx as m
v.find_demucs_python = lambda f: "demucs-python"; v.demucs_env = lambda p, t: {}; v.get_ffmpeg_executable = lambda: "ffmpeg"
import contextlib; v.one_at_a_time = lambda *a: contextlib.nullcontext()
started = []
class Proc:
    returncode = 0
    def __init__(self, cmd, **k): started.append(cmd); self.stderr = []; self.stdout = types.SimpleNamespace(read=lambda: '{"success": true, "device": "cpu"}')
    def wait(self): pass
v.subprocess = types.SimpleNamespace(Popen=Proc, PIPE=None, run=subprocess.run)
def case(gpu=True, nvidia=False, free=20e9, fail=None, device=None):
    started.clear()
    m.has_gpu = lambda: gpu; v.torch_has_nvidia = lambda p: nvidia; m.free_ram = lambda: free; m.load_check = lambda d: {}
    def run(*a, **k):
        if fail: raise RuntimeError(fail)
    m.remove_music = run
    r = v.remove_music("b.wav", DIR, DIR, device=device)
    return [r.get("device"), r.get("gpuError"), len(started)]
print(json.dumps({"gpu": case(), "none": case(gpu=False), "nvidia": case(nvidia=True), "cpu": case(device="cpu"), "ram": case(free=3e9), "fail": case(fail="driver")}))
`);
    assert.deepEqual(r.gpu, ['dml', null, 0]);
    assert.deepEqual(r.none, ['cpu', null, 1]);
    assert.deepEqual(r.nvidia, ['cpu', null, 1], "torch uses NVIDIA's own way there");
    assert.deepEqual(r.cpu, ['cpu', null, 1]);
    assert.deepEqual(r.ram, ['cpu', 'only 3.0 GB of RAM free, the GPU needs 7', 1]);
    assert.deepEqual(r.fail, ['cpu', 'driver', 1]);
});

test("DirectML's graph fusion stays off: with it this model's sound comes out wrong", () => {
    const src = fs.readFileSync(path.join(PY_DIR, 'music_onnx.py'), 'utf8');
    assert.match(src, /add_session_config_entry\("ep\.dml\.disable_graph_fusion", "1"\)/);
});
