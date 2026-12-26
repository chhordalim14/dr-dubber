#!/usr/bin/env python3
"""
Remove music on the Windows GPU (Intel, AMD or NVIDIA, through DirectML).

music_remover.py runs its model with torch, which on Windows only knows NVIDIA's
GPU: on any other PC it took the CPU, ~2.8 s for each 8.7 s of sound (Core Ultra 9,
6 threads), and was the longest step of a Dub Whole Series part. Here the same model,
turned into an ONNX file once (music_remover.py --export-onnx, in the Demucs Python),
runs on onnxruntime-directml in the app's own Python: 0.6 s on that PC's Arc 140T,
the same effects stem (over 100 dB apart).

Only the network is in the ONNX file. The STFT before it and the inverse after it are
done here with numpy, as Demucs does them (htdemucs.py _spec / _ispec).

Anything wrong - no DirectX 12 GPU, a driver fault, a GPU whose answer is not the one
torch gave when the file was made - raises, and vocal_separator.py then runs
music_remover.py as before.
"""

import hashlib
import math
import os
import sys
import wave
from concurrent.futures import ThreadPoolExecutor

import numpy as np

import onnx_separator

# "v1": change it when what --export-onnx writes changes, so old files are made again.
ONNX_NAME = "cdx23-dbb4db15-v1.onnx"
N_FFT = 4096
HOP = N_FFT // 4
# The same as music_remover.OVERLAP (tests/music-onnx.test.js checks it).
OVERLAP = 0.25
# A right GPU answers the check segment over 100 dB from torch; a wrong one (DirectML's
# graph fusion on this model) gave no likeness at all.
MIN_CHECK_DB = 60.0
# The model takes 5.2 GB on the GPU (an Intel or AMD chip's is the PC's own RAM), 1.9 GB on the
# CPU: with less than this free, the CPU does it.
MIN_FREE_BYTES = 7e9


def onnx_paths(model_dir):
    path = os.path.join(model_dir, ONNX_NAME)
    return path, path + ".check.npz"


def sha256_of(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def load_check(model_dir):
    """What --export-onnx saved beside the model (its settings, one segment and torch's
    answer to it), or None when either file is missing, half-written or damaged."""
    path, check_path = onnx_paths(model_dir)
    try:
        with np.load(check_path, allow_pickle=False) as z:
            check = {k: z[k] for k in z.files}
        if sha256_of(path) != str(check["sha256"]):
            return None
        return check
    except Exception:
        return None


def has_gpu():
    if sys.platform != "win32":
        return False
    try:
        import onnxruntime as ort
        return "DmlExecutionProvider" in ort.get_available_providers()
    except Exception:
        return False


def free_ram():
    """Free RAM in bytes, or None when Windows doesn't say."""
    import ctypes

    class Status(ctypes.Structure):
        _fields_ = [("size", ctypes.c_ulong), ("load", ctypes.c_ulong)] + [
            (n, ctypes.c_ulonglong) for n in ("total", "free", "a", "b", "c", "d", "e")]
    try:
        s = Status(size=ctypes.sizeof(Status))
        return s.free if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(s)) else None
    except Exception:
        return None


_WINDOW = onnx_separator.hann(N_FFT)
_SCALE = np.float32(math.sqrt(N_FFT))  # torch's normalized=True


def spec(x):
    """HTDemucs._spec + _magnitude: [2, n] -> [1, 4, 2048, frames] as (L re, L im, R re, R im)."""
    n = x.shape[1]
    frames = math.ceil(n / HOP)
    pad = HOP // 2 * 3
    xp = np.pad(x, ((0, 0), (pad, pad + frames * HOP - n)), mode="reflect")
    # torch.stft(center=True) pads again; Demucs then drops the 2 frames at each end.
    xp = np.pad(xp, ((0, 0), (N_FFT // 2, N_FFT // 2)), mode="reflect")
    windows = np.lib.stride_tricks.sliding_window_view(xp, N_FFT, axis=1)[:, ::HOP][:, 2:2 + frames]
    z = np.fft.rfft(windows * _WINDOW, axis=-1)[:, :, :-1].transpose(0, 2, 1) / _SCALE
    return np.stack([z.real, z.imag], axis=1).reshape(1, 4, N_FFT // 2, frames).astype(np.float32)


def ispec(s, n):
    """HTDemucs._ispec: [4, 2048, frames] -> [2, n]."""
    frames = s.shape[-1]
    s = s.reshape(2, 2, N_FFT // 2, frames)
    full = np.zeros((2, frames + 4, N_FFT // 2 + 1), dtype=np.complex64)
    full[:, 2:2 + frames, :-1] = (s[:, 0] + 1j * s[:, 1]).transpose(0, 2, 1)
    parts = np.fft.irfft(full * _SCALE, n=N_FFT, axis=-1).astype(np.float32) * _WINDOW
    y = np.zeros((2, N_FFT + HOP * (frames + 3)), dtype=np.float32)
    w = np.zeros(y.shape[1], dtype=np.float32)
    for t in range(frames + 4):
        y[:, t * HOP:t * HOP + N_FFT] += parts[:, t]
        w[t * HOP:t * HOP + N_FFT] += _WINDOW ** 2
    start = N_FFT // 2 + HOP // 2 * 3
    return y[:, start:start + n] / w[start:start + n]


def padded(x, offset, length, target):
    """apply.TensorChunk.padded: the segment in the middle of `target` samples, with the
    sound around it on both sides and silence past the ends."""
    start = offset - (target - length) // 2
    end = start + target
    a, b = max(0, start), min(x.shape[1], end)
    out = np.zeros((2, target), dtype=np.float32)
    out[:, a - start:b - start] = x[:, a:b]
    return out


def pipelined(items, prepare, infer, finish):
    """finish(infer(prepare(item))) of each item, in order. The GPU does one infer after
    another: the next item is prepared, and the last one finished, on the CPU meanwhile."""
    items = list(items)
    with ThreadPoolExecutor(2) as pool:
        ready = pool.submit(prepare, items[0]) if items else None
        last = None
        for k in range(len(items)):
            inputs = ready.result()
            if k + 1 < len(items):
                ready = pool.submit(prepare, items[k + 1])
            raw = infer(inputs)
            if last:
                yield last.result()
            last = pool.submit(finish, raw)
        if last:
            yield last.result()


def write_stem(steps, x, seg, output_path, progress=None):
    """
    music_remover.separate_stem without torch: the same segments, weights and sums.
    steps = (prepare, infer, finish): together they turn one segment, [2, seg], into its
    kept stem. Each stretch is written once no later segment reaches it.
    """
    prepare, infer, finish = steps
    n = x.shape[1]
    stride = int((1 - OVERLAP) * seg)
    offsets = range(0, n, stride)
    weight = np.concatenate([np.arange(1, seg // 2 + 1), np.arange(seg - seg // 2, 0, -1)]).astype(np.float32)
    weight /= weight.max()
    outputs = pipelined(offsets, lambda offset: prepare(padded(x, offset, min(seg, n - offset), seg)), infer, finish)
    acc = np.zeros((2, seg), dtype=np.float32)
    acc_w = np.zeros(seg, dtype=np.float32)
    base = 0
    with wave.open(output_path, "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(onnx_separator.SAMPLE_RATE)
        for k, (offset, out) in enumerate(zip(offsets, outputs)):
            length = min(seg, n - offset)
            trim = (seg - length) // 2
            out = out[:, trim:trim + length]
            i = offset - base
            acc[:, i:i + length] += weight[:length] * out
            acc_w[i:i + length] += weight[:length]
            done = min(offset + stride, n) if k + 1 < len(offsets) else n
            m = done - base
            w.writeframes(onnx_separator.to_pcm16(acc[:, :m] / acc_w[:m]))
            acc[:, :seg - m] = acc[:, m:].copy()
            acc[:, seg - m:] = 0
            acc_w[:seg - m] = acc_w[m:].copy()
            acc_w[seg - m:] = 0
            base = done
            if progress:
                progress(k + 1, len(offsets))


def open_session(path, threads=None):
    import onnxruntime as ort

    opts = ort.SessionOptions()
    opts.log_severity_level = 4
    if threads:
        opts.intra_op_num_threads = int(threads)
    # "Basic": "extended" ran a segment 7% faster but took 5 s longer to load, more than
    # it saves on a tab.
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_BASIC
    # Without this DirectML joins this model's steps into one and the sound comes out wrong.
    opts.add_session_config_entry("ep.dml.disable_graph_fusion", "1")
    # DirectML can't use memory patterns or run nodes in parallel.
    opts.enable_mem_pattern = False
    opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    dml = {"performance_preference": "high_performance", "device_filter": "gpu"}
    session = ort.InferenceSession(path, opts, providers=[("DmlExecutionProvider", dml), "CPUExecutionProvider"])
    if "DmlExecutionProvider" not in session.get_providers():
        raise RuntimeError("no GPU that DirectML can use")
    return session


def match_db(ref, got):
    """How close got is to ref, in dB (higher is closer)."""
    diff = float(((ref - got).astype(np.float64) ** 2).sum())
    return 10 * math.log10(max(float((ref.astype(np.float64) ** 2).sum()), 1e-20) / max(diff, 1e-20))


def remove_music(input_path, output_path, model_dir, ffmpeg="ffmpeg", threads=None, keep="sfx", session=None):
    """Writes the kept stem of input_path to output_path. Raises when the GPU can't."""
    check = load_check(model_dir)
    if check is None:
        raise RuntimeError("the music model's GPU file is missing or damaged")
    stem = [str(s) for s in check["sources"]].index(keep)
    session = session or open_session(onnx_paths(model_dir)[0], threads)

    def prepare(seg_audio):
        return {"mix": seg_audio[None], "mag": spec(seg_audio)}

    def infer(inputs):
        s, w = session.run(None, inputs)
        return s[0, stem], w[0, stem]

    def finish(raw):
        out = ispec(raw[0], raw[1].shape[1]) + raw[1]
        if not np.isfinite(out).all():
            raise FloatingPointError("the GPU gave back invalid numbers")
        return out

    # One segment whose answer is known, before the tab is trusted to this GPU and driver.
    db = match_db(check[f"ref_{keep}"], finish(infer(prepare(check["x"]))))
    if db < MIN_CHECK_DB:
        raise RuntimeError(f"the GPU's answer is wrong ({db:.0f} dB from the right one)")

    def progress(k, total):
        sys.stderr.write(f"[music] {k}/{total}\n")
        sys.stderr.flush()

    x = onnx_separator.read_audio(input_path, ffmpeg)
    write_stem((prepare, infer, finish), x, check["x"].shape[1], output_path, progress)
