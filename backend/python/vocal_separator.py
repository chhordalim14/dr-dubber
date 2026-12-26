#!/usr/bin/env python3
"""
Audio Vocal & Background Music (BGM) Separator
Built-in MDX-Net (onnx_separator.py), Demucs & Spleeter (ML-based) stem isolation.
"""

import sys
import os
import os.path
import subprocess
import argparse
import contextlib
import json
import re
import tempfile
import time

# The bundled embeddable Python reads its path from python311._pth, which
# leaves this script's folder off sys.path: add it so onnx_separator imports.
_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

def ensure_ffmpeg_in_path():
    if os.name != "nt":
        extra_mac = [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            os.path.expanduser("~/homebrew/bin"),
        ]
        current_path = os.environ.get("PATH", "")
        prepend = [p for p in extra_mac if os.path.isdir(p) and p not in current_path]
        if prepend:
            os.environ["PATH"] = os.pathsep.join(prepend + ([current_path] if current_path else []))
        return
    extra_paths = []
    py_dir = os.path.dirname(os.path.abspath(__file__))
    bundled_bin = os.path.abspath(os.path.join(py_dir, "..", "bin"))
    if "app.asar" in bundled_bin.lower() and "app.asar.unpacked" not in bundled_bin.lower():
        bundled_bin = bundled_bin.replace("app.asar", "app.asar.unpacked")
    if os.path.isdir(bundled_bin):
        extra_paths.append(bundled_bin)

    local_app_data = os.environ.get("LOCALAPPDATA", "")
    if local_app_data:
        extra_paths.append(os.path.join(local_app_data, "Programs", "DR Dubber Pro", "resources", "app.asar.unpacked", "backend", "bin"))
        extra_paths.append(os.path.join(local_app_data, "Microsoft", "WinGet", "Links"))
        extra_paths.append(os.path.join(local_app_data, "Programs"))
        winget_pkgs = os.path.join(local_app_data, "Microsoft", "WinGet", "Packages")
        if os.path.isdir(winget_pkgs):
            try:
                for entry in os.listdir(winget_pkgs):
                    if "ffmpeg" in entry.lower():
                        base = os.path.join(winget_pkgs, entry)
                        extra_paths.append(base)
                        for sub in os.listdir(base):
                            sub_path = os.path.join(base, sub)
                            if os.path.isdir(sub_path):
                                extra_paths.append(os.path.join(sub_path, "bin"))
                                extra_paths.append(sub_path)
            except Exception:
                pass
    # Folders above are the app's own and go first on PATH. The guesses below
    # include drive-root folders any Windows user can create (C:\\ffmpeg), so
    # they go last and can never shadow python or a system tool.
    bundled_count = len(extra_paths)
    prog_files = os.environ.get("ProgramFiles", "C:\\Program Files")
    prog_files_x86 = os.environ.get("ProgramFiles(x86)", "C:\\Program Files (x86)")
    extra_paths.extend([
        "C:\\ffmpeg\\bin", "C:\\ffmpeg",
        os.path.join(prog_files, "ffmpeg", "bin"), os.path.join(prog_files, "ffmpeg"),
        os.path.join(prog_files_x86, "ffmpeg", "bin"),
        "C:\\tools\\ffmpeg\\bin",
        "C:\\ProgramData\\chocolatey\\bin"
    ])
    user_profile = os.environ.get("USERPROFILE", "")
    if user_profile:
        extra_paths.append(os.path.join(user_profile, "scoop", "shims"))

    current_path = os.environ.get("PATH", "")
    current_set = {os.path.abspath(p).lower() for p in current_path.split(os.pathsep) if p}
    def usable(p):
        return (os.path.isdir(p)
                and ("app.asar" not in p.lower() or "app.asar.unpacked" in p.lower())
                and os.path.abspath(p).lower() not in current_set)
    prepend = [p for p in extra_paths[:bundled_count] if usable(p)]
    append = [p for p in extra_paths[bundled_count:] if usable(p)]
    if prepend or append:
        os.environ["PATH"] = os.pathsep.join(prepend + ([current_path] if current_path else []) + append)

ensure_ffmpeg_in_path()

# Demucs runs in its own venv (backend/demucs-env) rather than the main
# backend env because it pulls in a specific torch/torchaudio pin that would
# otherwise fight with the rest of the app's Python dependencies. A user can
# instead point --demucs-folder at their own portable Demucs install (the
# "Demucs Folder Path" setting in the UI); that folder's own python is used
# in preference to the bundled venv when present.
def is_working_python(py_path):
    if not py_path or not os.path.isfile(py_path):
        return False
    try:
        res = subprocess.run(
            [py_path, "-c", "import sys; sys.exit(0)"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=3
        )
        return res.returncode == 0
    except Exception:
        return False

def is_working_module_python(py_path, module_name):
    if not py_path or not os.path.isfile(py_path):
        return False
    try:
        res = subprocess.run(
            [py_path, "-c", f"import sys, {module_name}; sys.exit(0)"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=5
        )
        return res.returncode == 0
    except Exception:
        return False

def is_spleeter_python(py_path):
    return is_working_module_python(py_path, "spleeter")

def is_demucs_python(py_path):
    return is_working_module_python(py_path, "demucs")

def get_ffmpeg_executable():
    import shutil
    bin_path = shutil.which("ffmpeg")
    if bin_path and os.path.isfile(bin_path):
        return bin_path
    mac_candidates = [
        "/opt/homebrew/bin/ffmpeg",
        "/usr/local/bin/ffmpeg",
        os.path.expanduser("~/homebrew/bin/ffmpeg"),
    ]
    for c in mac_candidates:
        if os.path.isfile(c):
            return os.path.abspath(c)
    py_dir = os.path.dirname(os.path.abspath(__file__))
    candidates = [
        os.path.join(py_dir, "..", "bin", "ffmpeg.exe" if os.name == "nt" else "ffmpeg"),
        os.path.join(py_dir, "..", "..", "backend", "bin", "ffmpeg.exe" if os.name == "nt" else "ffmpeg"),
    ]
    local_app_data = os.environ.get("LOCALAPPDATA", "")
    if local_app_data:
        candidates.append(os.path.join(local_app_data, "Programs", "DR Dubber Pro", "resources", "app.asar.unpacked", "backend", "bin", "ffmpeg.exe"))
        candidates.append(os.path.join(local_app_data, "Microsoft", "WinGet", "Links", "ffmpeg.exe"))
    for c in candidates:
        if os.path.isfile(c):
            return os.path.abspath(c)
    return "ffmpeg"

def get_media_duration(file_path):
    try:
        ffmpeg_bin = get_ffmpeg_executable()
        ffprobe_bin = "ffprobe"
        if ffmpeg_bin:
            if "ffmpeg.exe" in ffmpeg_bin.lower():
                probe_cand = ffmpeg_bin.lower().replace("ffmpeg.exe", "ffprobe.exe")
            else:
                probe_cand = ffmpeg_bin.replace("ffmpeg", "ffprobe")
            if os.path.isfile(probe_cand):
                ffprobe_bin = probe_cand
        import shutil
        if not os.path.isfile(ffprobe_bin):
            which_probe = shutil.which("ffprobe")
            if which_probe:
                ffprobe_bin = which_probe
            else:
                for p in ["/opt/homebrew/bin/ffprobe", "/usr/local/bin/ffprobe", os.path.expanduser("~/homebrew/bin/ffprobe")]:
                    if os.path.isfile(p):
                        ffprobe_bin = p
                        break
        res = subprocess.run(
            [ffprobe_bin, "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", file_path],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=10
        )
        if res.returncode == 0 and res.stdout.strip():
            return float(res.stdout.strip())
    except Exception:
        pass
    return None

def get_demucs_python_default():
    py_dir = os.path.dirname(os.path.abspath(__file__))
    if "app.asar" in py_dir and "app.asar.unpacked" not in py_dir:
        py_dir = py_dir.replace("app.asar", "app.asar.unpacked")
    candidates = [
        os.path.join(py_dir, "..", "demucs-env", "Scripts" if os.name == "nt" else "bin", "python.exe" if os.name == "nt" else "python"),
        os.path.join(py_dir, "..", "..", "backend", "demucs-env", "Scripts" if os.name == "nt" else "bin", "python.exe" if os.name == "nt" else "python"),
    ]
    if os.name == "nt":
        prog_files = os.environ.get("ProgramFiles", "C:\\Program Files")
        for ver in ["Python310", "Python311", "Python39", "Python312"]:
            candidates.append(os.path.join(prog_files, ver, "python.exe"))
        local_app_data = os.environ.get("LOCALAPPDATA", "")
        if local_app_data:
            for ver in ["Python310", "Python311", "Python39", "Python312"]:
                candidates.append(os.path.join(local_app_data, "Programs", "Python", ver, "python.exe"))
    for c in candidates:
        if is_demucs_python(c):
            return os.path.abspath(c)
    if is_demucs_python(sys.executable):
        return os.path.abspath(sys.executable)
    return None

DEMUCS_PYTHON_DEFAULT = get_demucs_python_default()
DEMUCS_MODEL = os.environ.get("DEMUCS_MODEL") or "htdemucs"

# Why each engine failed, in plain words. The server shows these to the user
# (e.g. "Tab 3: Demucs could not run (...)") instead of quietly handing back a
# phase-cancel result with almost no music in it.
ENGINE_ERRORS = {}

def error_tail(text, limit=300):
    """Last meaningful lines of a tool's stderr (progress bars dropped)."""
    if not text:
        return ""
    lines = [l.strip() for l in re.split(r"[\r\n]+", text) if l.strip()]
    lines = [l for l in lines if "%|" not in l and not l.lower().startswith("warning")]
    tail = " | ".join(lines[-2:])
    if len(tail) > limit and lines:
        tail = lines[-1]  # the last line usually holds the actual error
    return tail if len(tail) <= limit else "..." + tail[-limit:]

def note_error(engine, message):
    ENGINE_ERRORS[engine] = message or "unknown error"
    sys.stderr.write(f"[{engine}] {ENGINE_ERRORS[engine]}\n")

def get_spleeter_python_default():
    py_dir = os.path.dirname(os.path.abspath(__file__))
    if "app.asar" in py_dir and "app.asar.unpacked" not in py_dir:
        py_dir = py_dir.replace("app.asar", "app.asar.unpacked")
    candidates = [
        # Dedicated Spleeter virtual environments first
        os.path.join(py_dir, "..", "spleeter-env", "Scripts" if os.name == "nt" else "bin", "python.exe" if os.name == "nt" else "python"),
        os.path.join(py_dir, "..", "..", "backend", "spleeter-env", "Scripts" if os.name == "nt" else "bin", "python.exe" if os.name == "nt" else "python"),
        os.path.join(py_dir, "..", "..", "spleeter-env", "Scripts" if os.name == "nt" else "bin", "python.exe" if os.name == "nt" else "python"),
    ]
    if os.name == "nt":
        prog_files = os.environ.get("ProgramFiles", "C:\\Program Files")
        prog_files_x86 = os.environ.get("ProgramFiles(x86)", "C:\\Program Files (x86)")
        for pf in [prog_files, prog_files_x86]:
            for ver in ["Python310", "Python39", "Python311", "Python38", "Python312"]:
                candidates.append(os.path.join(pf, ver, "python.exe"))
        local_app_data = os.environ.get("LOCALAPPDATA", "")
        if local_app_data:
            for ver in ["Python310", "Python39", "Python311", "Python38", "Python312"]:
                candidates.append(os.path.join(local_app_data, "Programs", "Python", ver, "python.exe"))
            candidates.append(os.path.join(
                local_app_data, "Programs", "DR Dubber Pro", "resources", "app.asar.unpacked", "backend", "spleeter-env",
                "Scripts", "python.exe"
            ))
            candidates.append(os.path.join(
                local_app_data, "Programs", "DR Dubber Pro", "resources", "app.asar.unpacked", "backend", "python_env",
                "python.exe"
            ))

    # General python_env candidates last
    candidates.extend([
        os.path.join(py_dir, "..", "python_env", "python.exe" if os.name == "nt" else "python"),
        os.path.join(py_dir, "..", "..", "backend", "python_env", "python.exe" if os.name == "nt" else "python"),
    ])

    for c in candidates:
        if is_spleeter_python(c):
            return os.path.abspath(c)

    if is_spleeter_python(sys.executable):
        return os.path.abspath(sys.executable)

    for cmd in (["py", "-3.10"], ["py", "-3"], ["python"], ["python3"]):
        try:
            res = subprocess.run(
                cmd + ["-c", "import sys, spleeter; print(sys.executable)"],
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                text=True,
                timeout=5
            )
            if res.returncode == 0 and res.stdout.strip():
                py_found = res.stdout.strip().splitlines()[-1]
                if is_spleeter_python(py_found):
                    return os.path.abspath(py_found)
        except Exception:
            pass

    return None

SPLEETER_PYTHON_DEFAULT = get_spleeter_python_default()

def find_python_in_folder(folder, module_name=None):
    if not folder:
        return None
    candidates = [
        os.path.join(folder, "python-embed", "python.exe"),
        os.path.join(folder, "python-embed", "python"),
        os.path.join(folder, "Scripts", "python.exe"),
        os.path.join(folder, "bin", "python"),
        os.path.join(folder, "python.exe"),
        os.path.join(folder, "python"),
    ]
    for c in candidates:
        if module_name:
            if is_working_module_python(c, module_name):
                return c
        elif is_working_python(c):
            return c
    return None

def find_demucs_python(demucs_folder=None):
    return (
        find_python_in_folder(demucs_folder, "demucs")
        or (os.environ.get("DEMUCS_PYTHON") if is_demucs_python(os.environ.get("DEMUCS_PYTHON")) else None)
        or (DEMUCS_PYTHON_DEFAULT if is_working_python(DEMUCS_PYTHON_DEFAULT) else None)
        or (sys.executable if is_demucs_python(sys.executable) else None)
    )

def thread_env(threads):
    # torch otherwise starts one thread per core in every process, so two
    # tabs separating at once would each grab all 16 and slow each other
    # down. The server passes this process's share of the CPU.
    env = os.environ.copy()
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUTF8"] = "1"
    if threads:
        for var in ("OMP_NUM_THREADS", "MKL_NUM_THREADS", "OPENBLAS_NUM_THREADS", "NUMEXPR_NUM_THREADS"):
            env[var] = str(threads)
    return env


_isolated_ok = {}  # Demucs Python -> works without the user's own packages


def demucs_env(py_path, threads):
    """thread_env for running the Demucs Python, without the user's own packages
    (%APPDATA%\\Python\\PythonXY\\site-packages) when it works without them.

    Python reads that folder before an install's own packages, so a torch put there by
    something else replaces the one the Demucs install came with. On 2026-11-28 a torch 2.14
    there replaced the Demucs bundle's torch 2.5.1, and the bundle's torchaudio 2.5.1 then
    failed to load ("Could not load this library: ...libtorchaudio.pyd"): Remove music and
    Demucs could not run at all. A Python that needs that folder (its Demucs is installed
    there) runs as before."""
    env = thread_env(threads)
    if py_path not in _isolated_ok:
        try:
            res = subprocess.run(
                [py_path, "-c", "import demucs.apply, torchaudio"],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120,
                env={**env, "PYTHONNOUSERSITE": "1"},
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            _isolated_ok[py_path] = res.returncode == 0
        except Exception:
            _isolated_ok[py_path] = False
    if _isolated_ok[py_path]:
        env["PYTHONNOUSERSITE"] = "1"
    return env

def separate_demucs(input_audio, output_dir, demucs_folder=None, segment=None, device=None, threads=None):
    """
    High-fidelity ML-based separation via Demucs (htdemucs model). Produces a
    genuine isolated vocal stem and a clean instrumental/BGM stem.
    """
    demucs_python = find_demucs_python(demucs_folder)
    if not demucs_python:
        note_error("Demucs", "no Python with Demucs installed was found (backend/demucs-env is missing or broken)")
        return None
    try:
        output_dir = os.path.abspath(output_dir)
        # Job-specific output root avoids two concurrent separations of a
        # same-named input colliding on demucs's fixed
        # "<out>/<model>/<track_name>/" output layout.
        job_suffix = f"{os.getpid()}_{int(time.time() * 1000)}"
        job_dir = os.path.join(output_dir, f"demucs_{job_suffix}")
        os.makedirs(job_dir, exist_ok=True)

        cmd = [
            demucs_python, "-m", "demucs",
            "--two-stems=vocals",
            "-n", DEMUCS_MODEL,
            "-o", job_dir,
        ]
        # Only force a device when the caller explicitly wants CPU (Safe Mode).
        # Otherwise let demucs auto-detect (its own default: cuda if available,
        # else cpu) -- forcing "cuda" here would hard-fail on a torch build/
        # machine without working CUDA instead of gracefully using the CPU.
        if device == "cpu":
            cmd += ["-d", "cpu"]
        if segment:
            cmd += ["--segment", str(segment)]
        cmd.append(input_audio)

        res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="replace", env=demucs_env(demucs_python, threads))

        base_name = os.path.splitext(os.path.basename(input_audio))[0]
        stem_dir = os.path.join(job_dir, DEMUCS_MODEL, base_name)
        vocal_path = os.path.join(stem_dir, "vocals.wav")
        bgm_path = os.path.join(stem_dir, "no_vocals.wav")

        if os.path.exists(bgm_path) and os.path.exists(vocal_path):
            return {
                "success": True,
                "method": "demucs",
                "vocal": os.path.abspath(vocal_path),
                "bgm": os.path.abspath(bgm_path)
            }
        note_error("Demucs", error_tail(res.stderr) or f"exit code {res.returncode}, no stems written")
        return None
    except Exception as e:
        note_error("Demucs", str(e))
        return None

@contextlib.contextmanager
def one_at_a_time(name, waiting_note=""):
    """
    A lock shared by every separator process on this PC: one holder at a time, the
    others wait their turn. Spleeter runs the whole tab through TensorFlow in one go
    (a 7-minute tab peaked at 6.4 GB), and Isolate BGM All runs two tabs at once:
    two of those filled a 16 GB Mac. The OS drops the lock when the holder ends,
    also when Stop kills it.
    """
    f = open(os.path.join(tempfile.gettempdir(), f"dr_dubber_{name}.lock"), "a+b")
    try:
        if os.name == "nt":
            import msvcrt
            f.seek(0)
            noted = False
            while True:
                try:
                    msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
                    break
                except OSError:
                    if waiting_note and not noted:
                        sys.stderr.write(waiting_note + "\n")
                        sys.stderr.flush()
                        noted = True
                    time.sleep(0.5)
            try:
                yield
            finally:
                f.seek(0)
                try:
                    msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)
                except OSError:
                    pass
        else:
            import fcntl
            try:
                fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                if waiting_note:
                    sys.stderr.write(waiting_note + "\n")
                    sys.stderr.flush()
                fcntl.flock(f.fileno(), fcntl.LOCK_EX)
            yield
    finally:
        f.close()

def separate_spleeter(input_audio, output_dir, spleeter_folder=None, spleeter_python_override=None):
    """
    ML-based separation via Spleeter's 2stems (vocals/accompaniment) model.
    """
    spleeter_python = (
        (spleeter_python_override if is_spleeter_python(spleeter_python_override) else None)
        or find_python_in_folder(spleeter_folder, "spleeter")
        or (os.environ.get("SPLEETER_PYTHON") if is_spleeter_python(os.environ.get("SPLEETER_PYTHON")) else None)
        or get_spleeter_python_default()
        or (sys.executable if is_spleeter_python(sys.executable) else None)
    )
    if not spleeter_python:
        note_error("Spleeter", "no Python with Spleeter installed was found (backend/spleeter-env is missing or broken)")
        return None
    try:
        output_dir = os.path.abspath(output_dir)
        # Job-specific output root avoids two concurrent separations of a
        # same-named input colliding on spleeter's fixed "<out>/<track_name>/"
        # output layout.
        job_suffix = f"{os.getpid()}_{int(time.time() * 1000)}"
        job_dir = os.path.join(output_dir, f"spleeter_{job_suffix}")
        os.makedirs(job_dir, exist_ok=True)

        cmd = [
            spleeter_python, "-m", "spleeter", "separate",
            "-p", "spleeter:2stems",
            "-o", job_dir,
        ]
        media_dur = get_media_duration(input_audio)
        if media_dur and media_dur > 600.0:
            cmd.extend(["-d", str(int(media_dur) + 10)])
        cmd.append(input_audio)

        env = os.environ.copy()
        env["PYTHONIOENCODING"] = "utf-8"
        env["PYTHONUTF8"] = "1"
        env["TF_CPP_MIN_LOG_LEVEL"] = "2"

        py_dir = os.path.dirname(os.path.abspath(__file__))
        if "app.asar" in py_dir and "app.asar.unpacked" not in py_dir:
            py_dir = py_dir.replace("app.asar", "app.asar.unpacked")
        candidates_model = [
            os.path.abspath(os.path.join(py_dir, "..", "pretrained_models")),
            os.path.abspath(os.path.join(py_dir, "..", "..", "pretrained_models")),
            os.path.abspath(os.path.join(py_dir, "pretrained_models")),
        ]
        local_app_data = os.environ.get("LOCALAPPDATA", "")
        if local_app_data:
            candidates_model.append(
                os.path.join(local_app_data, "Programs", "DR Dubber Pro", "resources", "app.asar.unpacked", "backend", "pretrained_models")
            )
        for cand in candidates_model:
            if os.path.isdir(os.path.join(cand, "2stems")):
                env["MODEL_PATH"] = cand
                break

        with one_at_a_time("spleeter", "[Spleeter] waiting for another tab's Spleeter to finish (one at a time: each needs ~6 GB of RAM)"):
            res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="replace", env=env)

        base_name = os.path.splitext(os.path.basename(input_audio))[0]
        stem_dir = os.path.join(job_dir, base_name)
        vocal_path = os.path.join(stem_dir, "vocals.wav")
        bgm_path = os.path.join(stem_dir, "accompaniment.wav")

        if not (os.path.exists(bgm_path) and os.path.exists(vocal_path)):
            for root, dirs, files in os.walk(job_dir):
                if "accompaniment.wav" in files and "vocals.wav" in files:
                    vocal_path = os.path.join(root, "vocals.wav")
                    bgm_path = os.path.join(root, "accompaniment.wav")
                    break

        if os.path.exists(bgm_path) and os.path.exists(vocal_path):
            return {
                "success": True,
                "method": "spleeter",
                "vocal": os.path.abspath(vocal_path),
                "bgm": os.path.abspath(bgm_path)
            }
        note_error("Spleeter", error_tail(res.stderr) or f"exit code {res.returncode}, no stems written")
        return None
    except Exception as e:
        note_error("Spleeter", str(e))
        return None

def separate_mdx(input_audio, output_dir, threads=None, model_dir=None):
    """
    Built-in separation: UVR MDX-Net vocal model run with onnxruntime in this
    same Python (onnx_separator.py). The Windows installer ships the model in
    backend/models; anywhere else it is downloaded into model_dir the first time.
    """
    # "is not installed" in these three: the app treats them like a missing
    # Spleeter/Demucs (keeps the FFmpeg BGM) rather than a separator that broke.
    try:
        import onnx_separator
    except Exception as e:
        note_error("MDX-Net", f"the separator is not installed correctly ({e})")
        return None
    try:
        import onnxruntime  # noqa: F401
    except Exception as e:
        note_error("MDX-Net", f"onnxruntime is not installed in this Python ({e})")
        return None
    model_path = onnx_separator.find_model(model_dir=model_dir)
    if not model_path and model_dir:
        sys.stderr.write("[MDX-Net] downloading the model (~64 MB, only this once)\n")
        sys.stderr.flush()
        try:
            model_path = onnx_separator.download_model(model_dir)
        except Exception as e:
            note_error("MDX-Net", f"the model {onnx_separator.DEFAULT_MODEL} is not installed in backend/models and could not be downloaded ({e})")
            return None
    if not model_path:
        note_error("MDX-Net", f"the model {onnx_separator.DEFAULT_MODEL} is not installed in backend/models")
        return None
    try:
        job_suffix = f"{os.getpid()}_{int(time.time() * 1000)}"
        job_dir = os.path.join(os.path.abspath(output_dir), f"mdx_{job_suffix}")
        os.makedirs(job_dir, exist_ok=True)

        def progress(done, total):
            sys.stderr.write(f"[progress] {done}/{total}\n")
            sys.stderr.flush()

        info = {}
        vocal_path, bgm_path = onnx_separator.separate_file(
            input_audio, job_dir, model_path, ffmpeg=get_ffmpeg_executable(), threads=threads, progress=progress, info=info)
        result = {
            "success": True,
            "method": "mdx",
            "vocal": os.path.abspath(vocal_path),
            "bgm": os.path.abspath(bgm_path),
            "device": info.get("device", "cpu"),
        }
        if info.get("gpu_error"):
            result["gpuError"] = info["gpu_error"]
        return result
    except MemoryError:
        note_error("MDX-Net", "not enough free memory for this audio")
        return None
    except Exception as e:
        note_error("MDX-Net", str(e))
        return None

def separate_ffmpeg(input_audio, output_dir):
    """
    Zero-dependency stem separation using FFmpeg stereo phase cancellation.
    Extracts out-of-phase audio as background music (accompaniment/BGM) and
    center/in-phase audio as vocal stem.
    """
    try:
        output_dir = os.path.abspath(output_dir)
        job_suffix = f"{os.getpid()}_{int(time.time() * 1000)}"
        job_dir = os.path.join(output_dir, f"ffmpeg_{job_suffix}")
        os.makedirs(job_dir, exist_ok=True)

        vocal_path = os.path.join(job_dir, "vocals.wav")
        bgm_path = os.path.join(job_dir, "accompaniment.wav")

        filter_graph = (
            "[0:a]aformat=channel_layouts=stereo,asplit=2[a_bgm_in][a_voc_in];"
            "[a_bgm_in]stereotools=mode=lr>l-r,volume=2.5[bgm];"
            "[a_voc_in]stereotools=mode=lr>l+r,highpass=f=200,lowpass=f=3500,volume=1.5[vocal]"
        )

        ffmpeg_bin = get_ffmpeg_executable()
        cmd = [
            ffmpeg_bin, "-y", "-i", input_audio,
            "-filter_complex", filter_graph,
            "-map", "[bgm]", bgm_path,
            "-map", "[vocal]", vocal_path
        ]

        res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="replace")

        if os.path.exists(bgm_path) and os.path.exists(vocal_path):
            return {
                "success": True,
                "method": "ffmpeg",
                "vocal": os.path.abspath(vocal_path),
                "bgm": os.path.abspath(bgm_path)
            }
        if res.returncode != 0:
            sys.stderr.write(f"[FFmpeg] exit code {res.returncode}: {res.stderr}\n")
        return None
    except Exception as e:
        sys.stderr.write(f"[FFmpeg] exception: {e}\n")
        return None

def torch_has_nvidia(demucs_python):
    """Whether the Demucs Python's torch can use an NVIDIA GPU on this PC, told by its files:
    starting torch to ask takes seconds on every tab."""
    env_dir = os.path.dirname(os.path.abspath(demucs_python))
    if os.path.basename(env_dir).lower() == "scripts":
        env_dir = os.path.dirname(env_dir)
    cuda_torch = os.path.isfile(os.path.join(env_dir, "Lib", "site-packages", "torch", "lib", "torch_cuda.dll"))
    driver = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "nvcuda.dll")
    return cuda_torch and os.path.isfile(driver)


def remove_music_directml(demucs_python, bgm_path, output_path, model_dir, threads, keep):
    """
    Remove music on the GPU of a Windows PC whose torch can't use it (Intel, AMD): the same
    model through DirectML, in this process (music_onnx.py). The first time, the Demucs
    Python turns the model into the file it needs. Returns (result, None), or (None, why):
    why is None when there was no such GPU to try.
    """
    try:
        import music_onnx
        if not music_onnx.has_gpu() or torch_has_nvidia(demucs_python):
            return None, None
        free = music_onnx.free_ram()
        if free is not None and free < music_onnx.MIN_FREE_BYTES:
            raise RuntimeError(f"only {free / 1e9:.1f} GB of RAM free, the GPU needs {music_onnx.MIN_FREE_BYTES / 1e9:.0f}")
        if music_onnx.load_check(model_dir) is None:
            sys.stderr.write("[Remove music] preparing the music model for the GPU (only the first time)\n")
            sys.stderr.flush()
            res = subprocess.run(
                [demucs_python, os.path.join(_SCRIPT_DIR, "music_remover.py"), "--export-onnx", "--model-dir", model_dir],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="replace",
                env=demucs_env(demucs_python, threads), timeout=900)
            lines = [l for l in res.stdout.splitlines() if l.startswith("{")]
            made = json.loads(lines[-1]) if lines else {"error": error_tail(res.stderr)}
            if not made.get("success"):
                raise RuntimeError(f"the music model could not be prepared for the GPU: {made.get('error')}")
        music_onnx.remove_music(bgm_path, output_path, model_dir, get_ffmpeg_executable(), threads, keep)
        return {"success": True, "bgm": os.path.abspath(output_path), "device": "dml", "keep": keep}, None
    except Exception as e:
        why = str(e) or type(e).__name__
        sys.stderr.write(f"[Remove music] not on the GPU ({why}): running with Demucs' torch\n")
        sys.stderr.flush()
        return None, why


def remove_music(bgm_path, output_dir, model_dir, demucs_folder=None, device=None, threads=None, keep="sfx"):
    """
    Second pass for "Remove music from BGM": music_remover.py takes the music
    out of a finished BGM stem and keeps the sound effects (keep="music": keeps
    only the music instead). It needs torch, so it runs in the Demucs Python;
    its "[music] n/N" progress is passed on. On a Windows GPU that torch can't use
    it runs in this process instead (remove_music_directml).
    """
    demucs_python = find_demucs_python(demucs_folder)
    if not demucs_python:
        return {"success": False, "error": "Remove music needs Demucs, and no Python with Demucs installed was found. Set the Demucs folder in Settings"}
    job_dir = os.path.join(os.path.abspath(output_dir), f"nomusic_{os.getpid()}_{int(time.time() * 1000)}")
    os.makedirs(job_dir, exist_ok=True)
    cmd = [
        demucs_python, os.path.join(_SCRIPT_DIR, "music_remover.py"),
        "--input", bgm_path,
        "--output", os.path.join(job_dir, "accompaniment.wav"),
        "--model-dir", model_dir,
        "--ffmpeg", get_ffmpeg_executable(),
        "--keep", keep,
    ]
    if device == "cpu":
        cmd += ["--device", "cpu"]
    if threads:
        cmd += ["--threads", str(threads)]
    # One at a time on this PC: Demucs took 3.7 GB a tab on Apple's GPU (1.9 GB on the CPU),
    # and Isolate BGM All runs two tabs at once - two of them together filled a 16 GB Mac.
    with one_at_a_time("music", "[Remove music] waiting for another tab's Remove music to finish (one at a time: each needs several GB of RAM)"):
        gpu_error = None
        if device != "cpu":
            done, gpu_error = remove_music_directml(demucs_python, bgm_path, os.path.join(job_dir, "accompaniment.wav"), model_dir, threads, keep)
            if done:
                return done
        try:
            proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="replace", env=demucs_env(demucs_python, threads))
        except Exception as e:
            return {"success": False, "error": f"Remove music could not start ({e})"}
        other = []
        for line in proc.stderr:
            if line.startswith("[music] "):
                sys.stderr.write(line)
                sys.stderr.flush()
            else:
                other.append(line)
        out = proc.stdout.read()
        proc.wait()
    lines = [l.strip() for l in out.splitlines() if l.strip().startswith("{")]
    try:
        result = json.loads(lines[-1])
    except Exception:
        result = {"success": False, "error": error_tail("".join(other)) or f"exit code {proc.returncode}, no result"}
    if not result.get("success"):
        result["error"] = f"Remove music could not run ({result.get('error') or 'unknown error'})"
    elif gpu_error and result.get("device") == "cpu":
        result.setdefault("gpuError", gpu_error)  # the server logs why the CPU did the work
    return result

def ml_failure(engines):
    reasons = "; ".join(f"{name} could not run ({ENGINE_ERRORS.get(name, 'unknown error')})" for name in engines)
    return {"success": False, "error": reasons}

def separate(input_audio, output_dir, engine="mdx", demucs_folder=None, segment=None, device=None, spleeter_folder=None, spleeter_python=None, threads=None, model_dir=None):
    """
    Runs the chosen engine and, if it fails, the other ML engines (the
    built-in MDX-Net first, as it is always there). There is no phase-cancel
    fallback in here: when every ML engine fails the error says why, and the
    server decides what to do (and tells the user).
    """
    if engine == "ffmpeg":
        res = separate_ffmpeg(input_audio, output_dir)
        if res:
            return res
        return {"success": False, "error": "FFmpeg audio separation failed."}

    run_mdx = lambda: separate_mdx(input_audio, output_dir, threads, model_dir)
    run_demucs = lambda: separate_demucs(input_audio, output_dir, demucs_folder, segment, device, threads)
    run_spleeter = lambda: separate_spleeter(input_audio, output_dir, spleeter_folder=spleeter_folder, spleeter_python_override=spleeter_python)
    if engine in ("demucs", "auto"):
        order = [("Demucs", run_demucs), ("MDX-Net", run_mdx), ("Spleeter", run_spleeter)]
    elif engine == "spleeter":
        order = [("Spleeter", run_spleeter), ("MDX-Net", run_mdx), ("Demucs", run_demucs)]
    else:  # "mdx" or anything unknown: the built-in engine
        order = [("MDX-Net", run_mdx), ("Demucs", run_demucs), ("Spleeter", run_spleeter)]

    first_name = order[0][0]
    for name, run in order:
        result = run()
        if result:
            if name != first_name:
                # Still real ML stems, but not the engine the user picked - say so.
                result["fallbackReason"] = f"{first_name} could not run ({ENGINE_ERRORS.get(first_name, 'unknown error')}); used {name} instead"
            return result
    return ml_failure([name for name, _ in order])

def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    except Exception:
        pass
    try:
        parser = argparse.ArgumentParser(description="Stem & Vocal Separator")
        parser.add_argument("--input", required=True, help="Input audio or video file (with --remove-music: the BGM stem)")
        parser.add_argument("--output", required=True, help="Output directory")
        parser.add_argument("--engine", default="mdx", help="Separation engine (mdx, spleeter, demucs, or ffmpeg)")
        parser.add_argument("--demucs-folder", default=None, help="Optional portable Demucs install to use instead of the bundled one")
        parser.add_argument("--segment", default=None, help="Demucs chunk size (lower = less RAM)")
        parser.add_argument("--device", default=None, help="Demucs device override; omit to let demucs auto-detect")
        parser.add_argument("--spleeter-folder", default=None, help="Optional portable Spleeter install to use instead of the bundled one")
        parser.add_argument("--spleeter-python", default=None, help="Optional direct path to Spleeter Python binary")
        parser.add_argument("--threads", default=None, type=int, help="CPU threads the separator may use (its share when several tabs separate at once)")
        parser.add_argument("--remove-music", action="store_true", help="Take the music out of the BGM stem given as --input, keep the sound effects")
        parser.add_argument("--keep", default="sfx", choices=("sfx", "music"), help="With --remove-music: sfx keeps the sound effects (default), music keeps only the music")
        parser.add_argument("--model-dir", default=None, help="Where downloaded models are kept: the music model, and MDX-Net's when backend/models has none (downloaded there the first time)")

        args = parser.parse_args()
        if args.remove_music:
            model_dir = args.model_dir or os.path.join(_SCRIPT_DIR, "..", "models")
            print(json.dumps(remove_music(args.input, args.output, model_dir, args.demucs_folder, args.device, args.threads, args.keep)))
            return
        result = separate(
            args.input,
            args.output,
            engine=args.engine,
            demucs_folder=args.demucs_folder,
            segment=args.segment,
            device=args.device,
            spleeter_folder=args.spleeter_folder,
            spleeter_python=args.spleeter_python,
            threads=args.threads,
            model_dir=args.model_dir
        )
        print(json.dumps(result))
    except Exception as exc:
        print(json.dumps({"success": False, "error": str(exc)}))

if __name__ == "__main__":
    main()

