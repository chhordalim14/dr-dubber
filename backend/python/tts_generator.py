#!/usr/bin/env python3
"""
High-Fidelity Neural TTS Generator with High-Speed Batching & Fast Duration Parsing
Supports Khmer (Piseth & Sreymom), English, Chinese, Thai, and 100+ voices via Edge-TTS.
"""

import sys
import os
import struct
import asyncio
import argparse
import json
import re
import shutil
import subprocess
import threading
import time
import contextvars
from array import array
import edge_tts

VOICE_PRESETS = {
    "km-KH-PisethNeural": {"name": "Khmer - Piseth (Male)", "gender": "Male", "lang": "km-KH"},
    "km-KH-SreymomNeural": {"name": "Khmer - Sreymom (Female)", "gender": "Female", "lang": "km-KH"},
    "en-US-GuyNeural": {"name": "English - Guy (Male)", "gender": "Male", "lang": "en-US"},
    "en-US-JennyNeural": {"name": "English - Jenny (Female)", "gender": "Female", "lang": "en-US"},
    "en-US-ChristopherNeural": {"name": "English - Christopher (Male Deep)", "gender": "Male", "lang": "en-US"},
    "en-US-AriaNeural": {"name": "English - Aria (Female Expressive)", "gender": "Female", "lang": "en-US"},
    "zh-CN-YunxiNeural": {"name": "Chinese - Yunxi (Male)", "gender": "Male", "lang": "zh-CN"},
    "zh-CN-XiaoxiaoNeural": {"name": "Chinese - Xiaoxiao (Female)", "gender": "Female", "lang": "zh-CN"},
    "th-TH-NiwatNeural": {"name": "Thai - Niwat (Male)", "gender": "Male", "lang": "th-TH"},
    "th-TH-PremwadeeNeural": {"name": "Thai - Premwadee (Female)", "gender": "Female", "lang": "th-TH"},
    "vi-VN-NamMinhNeural": {"name": "Vietnamese - Nam Minh (Male)", "gender": "Male", "lang": "vi-VN"},
    "vi-VN-HoaiMyNeural": {"name": "Vietnamese - Hoai My (Female)", "gender": "Female", "lang": "vi-VN"},
    "ja-JP-KeitaNeural": {"name": "Japanese - Keita (Male)", "gender": "Male", "lang": "ja-JP"},
    "ja-JP-NanamiNeural": {"name": "Japanese - Nanami (Female)", "gender": "Female", "lang": "ja-JP"},
    "ko-KR-InJoonNeural": {"name": "Korean - InJoon (Male)", "gender": "Male", "lang": "ko-KR"},
    "ko-KR-SunHiNeural": {"name": "Korean - SunHi (Female)", "gender": "Female", "lang": "ko-KR"}
}

# Bitrate lookup tables for MPEG Version 1, Layer III (MP3)
MPEG1_L3_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
MPEG2_L3_BITRATES = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0]
SAMPLERATES = {
    1: [44100, 48000, 32000],      # MPEG-1
    2: [22050, 24000, 16000],      # MPEG-2
    2.5: [11025, 12000, 8000]      # MPEG-2.5
}

def parse_mp3_duration_fast(file_path):
    """
    Blazing-fast in-process MP3 duration parser (<0.1ms).
    Parses ID3v2, Xing/Info header, or CBR frame headers directly from byte stream.
    """
    try:
        with open(file_path, 'rb') as f:
            data = f.read(16384) # Read first 16KB which covers ID3 and header frame
            file_size = os.path.getsize(file_path)

        if len(data) < 10:
            return None

        offset = 0
        # Check for ID3v2 tag
        if data[:3] == b'ID3':
            id3_size = ((data[6] & 0x7F) << 21) | ((data[7] & 0x7F) << 14) | ((data[8] & 0x7F) << 7) | (data[9] & 0x7F)
            offset = 10 + id3_size
            if offset >= len(data):
                # ID3 is larger than initial read; read further
                with open(file_path, 'rb') as f:
                    f.seek(offset)
                    data = f.read(8192)
                    offset = 0

        # Scan for MP3 sync word (11 bits set: 0xFF followed by 0xE0 or higher)
        header_idx = -1
        for i in range(offset, len(data) - 4):
            if data[i] == 0xFF and (data[i + 1] & 0xE0) == 0xE0:
                # Verify valid MPEG Layer III
                version_bits = (data[i + 1] >> 3) & 0x03
                layer_bits = (data[i + 1] >> 1) & 0x03
                if layer_bits == 1: # Layer III
                    header_idx = i
                    break

        if header_idx == -1:
            return None

        b1, b2, b3, b4 = data[header_idx], data[header_idx + 1], data[header_idx + 2], data[header_idx + 3]
        version_id = (b2 >> 3) & 0x03
        version = 1 if version_id == 3 else (2 if version_id == 2 else 2.5)
        layer = 4 - ((b2 >> 1) & 0x03)
        bitrate_idx = (b3 >> 4) & 0x0F
        sr_idx = (b3 >> 2) & 0x03
        padding = (b3 >> 1) & 0x01
        channel_mode = (b4 >> 6) & 0x03

        if sr_idx >= 3 or bitrate_idx == 0 or bitrate_idx == 15:
            return None

        sample_rate = SAMPLERATES[version][sr_idx]
        bitrate = (MPEG1_L3_BITRATES if version == 1 else MPEG2_L3_BITRATES)[bitrate_idx] * 1000

        # Look for Xing / Info header (VBR)
        # Side info size: 32 bytes (stereo MPEG-1), 17 bytes (mono MPEG-1), 17 bytes (stereo MPEG-2), 9 bytes (mono MPEG-2)
        if version == 1:
            side_info_len = 32 if channel_mode != 3 else 17
        else:
            side_info_len = 17 if channel_mode != 3 else 9

        xing_offset = header_idx + 4 + side_info_len
        if xing_offset + 12 <= len(data):
            tag = data[xing_offset:xing_offset + 4]
            if tag in (b'Xing', b'Info'):
                flags = struct.unpack('>I', data[xing_offset + 4:xing_offset + 8])[0]
                if flags & 0x0001: # Frames field is present
                    frames = struct.unpack('>I', data[xing_offset + 8:xing_offset + 12])[0]
                    samples_per_frame = 1152 if version == 1 else 576
                    duration = (frames * samples_per_frame) / float(sample_rate)
                    return round(duration, 3)

        # Fallback for CBR: estimate duration from file size and bitrate
        audio_bytes = max(0, file_size - offset)
        if bitrate > 0:
            duration = (audio_bytes * 8.0) / bitrate
            return round(duration, 3)

    except Exception:
        pass
    return None

def get_audio_duration(file_path):
    """Get accurate audio duration with fast in-process parser, falling back to ffprobe."""
    fast_dur = parse_mp3_duration_fast(file_path)
    if fast_dur is not None and fast_dur > 0:
        return fast_dur

    try:
        cmd = [
            "ffprobe", "-v", "error", "-show_entries", "format=duration",
            "-of", "default=noprint_wrappers=1:nokey=1", file_path
        ]
        res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, check=True)
        return round(float(res.stdout.strip()), 3)
    except Exception:
        return 0.0

# ── Silence trimming ──
# Edge pads every clip with ~0.25s of silence before the voice and ~0.8s after it
# (measured on km-KH Piseth and Sreymom). The app treats the whole file as the voice,
# so the voice started ~0.25s after its subtitle, and the extra ~1s made short lines
# look "rushed": they got sped up, or sent to Gemini to be shortened, when they already
# fit. Edge can also leave a pause of a second or more at a mid-line '?' or '។'.
TRIM_THRESHOLD_DB = -45.0   # quieter than this is silence (Edge's pads are digital silence)
TRIM_MIN_SILENCE = 0.05     # quiet stretches shorter than this are part of a word (stops, breaths)
TRIM_KEEP_LEAD = 0.01       # kept before the first sound (10ms) so consonant onsets start instantly with no video delay
TRIM_KEEP_TAIL = 0.08       # kept after the last sound so word releases fade out naturally
TRIM_LONG_PAUSE = 0.5       # interior pauses longer than this...
TRIM_PAUSE_KEEP = 0.3       # ...are shortened to this
TRIM_MIN_SPEECH = 0.15      # below this the "speech" is probably a click: keep the clip as Edge made it
TRIM_MIN_SAVING = 0.02      # not worth a re-encode (a second MP3 generation) for less than this
TRIM_WINDOW = 0.005         # analysis resolution
# Edge sends 48k mono 24 kHz. Trimming decodes and re-encodes it (a second MP3 generation), and
# the clip is mixed and encoded once more on export, so 64k keeps that extra pass from adding
# audible artefacts. It costs ~120 kB more per minute of voice, and the trimmed clips are shorter anyway.
TRIM_BITRATE = "64k"

def log_stderr(message):
    # stdout carries the JSON result the server parses, so diagnostics go to stderr.
    try:
        print(message, file=sys.stderr, flush=True)
    except Exception:
        pass

def find_ffmpeg():
    """The app's FFmpeg: the path the server passes, then backend/bin next to this script, then PATH."""
    env_path = os.environ.get("DR_FFMPEG_PATH", "")
    if env_path and os.path.isfile(env_path):
        return env_path
    exe = "ffmpeg.exe" if os.name == "nt" else "ffmpeg"
    bundled = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "bin", exe)
    if os.path.isfile(bundled):
        return os.path.abspath(bundled)
    return shutil.which("ffmpeg")

def _run_quiet(cmd, **kwargs):
    # Its own empty stdin: --serve is always waiting on ours for the next line, and on Windows a
    # program that is given that same pipe can hang until something is written to it.
    if "input" not in kwargs:
        kwargs["stdin"] = subprocess.DEVNULL
    # CREATE_NO_WINDOW: no console window flashing up for every voice line on Windows.
    return subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60,
                          creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), **kwargs)

# Two FFmpeg starts per line (decode, encode) cost ~0.2 s on a quiet PC but 2.3 s while exports and
# Isolate BGM ran beside it, with Microsoft's own answer still 0.8 s (2026-12-26): a series' voices
# came at 50 a minute instead of 105. libsndfile does both inside this process in ~0.02 s. Without
# it (an older python_env), or for a clip it can't read, FFmpeg does it as before.
_soundfile = None
_soundfile_lock = threading.Lock()

def _get_soundfile():
    """The soundfile module when it can read and write MP3, else None. DR_TTS_TRIM=ffmpeg: never."""
    global _soundfile
    # Lines are trimmed in several threads: the others wait for the first one's answer.
    with _soundfile_lock:
        if _soundfile is None:
            found = False
            if os.environ.get("DR_TTS_TRIM", "") != "ffmpeg":
                try:
                    import numpy  # noqa: F401 - soundfile only fails without it at the first read
                    import soundfile
                    if "MP3" in soundfile.available_formats():
                        found = soundfile
                except Exception:
                    pass
            _soundfile = found
    return _soundfile or None

def _decode_in_process(sf, path):
    """(samples, sample_rate) of a mono clip, or None: FFmpeg reads it then."""
    try:
        data, sample_rate = sf.read(path, dtype="int16")
        if data.ndim != 1 or not len(data):
            return None
        samples = array("h")
        samples.frombytes(data.tobytes())
        return samples, int(sample_rate)
    except Exception:
        return None

def _encode_in_process(sf, samples, ranges, sample_rate, out_path):
    """Writes the kept ranges as MP3. False: FFmpeg writes it then."""
    try:
        import numpy as np
        pcm = np.frombuffer(samples, dtype=np.int16)
        sf.write(out_path, np.concatenate([pcm[start:end] for start, end in ranges]), sample_rate,
                 format="MP3", subtype="MPEG_LAYER_III")
        return os.path.getsize(out_path) > 0
    except Exception:
        return False

def find_speech_spans(samples, sample_rate):
    """[(start, end)] sample ranges that are louder than the threshold, joined across gaps shorter than TRIM_MIN_SILENCE."""
    threshold = max(1, int(round(32768 * (10 ** (TRIM_THRESHOLD_DB / 20.0)))))
    win = max(1, int(sample_rate * TRIM_WINDOW))
    min_gap = int(sample_rate * TRIM_MIN_SILENCE)
    spans = []
    span_start = None
    span_end = None
    for i in range(0, len(samples), win):
        chunk = samples[i:i + win]
        if max(chunk) < threshold and -min(chunk) < threshold:
            continue
        # Sample-exact edges inside the loud window, so the kept padding is what we asked for.
        loud = [j for j, s in enumerate(chunk) if s >= threshold or -s >= threshold]
        first, last = i + loud[0], i + loud[-1] + 1
        if span_start is None:
            span_start, span_end = first, last
        elif first - span_end >= min_gap:
            spans.append((span_start, span_end))
            span_start, span_end = first, last
        else:
            span_end = last
    if span_start is not None:
        spans.append((span_start, span_end))
    return spans

def plan_keep_ranges(spans, total, sample_rate):
    """Sample ranges to keep: the speech plus short lead/tail pads, with long interior pauses shortened."""
    lead = int(sample_rate * TRIM_KEEP_LEAD)
    tail = int(sample_rate * TRIM_KEEP_TAIL)
    long_pause = int(sample_rate * TRIM_LONG_PAUSE)
    # Keep half of the shortened pause on each side, so the cut lands in the middle of the silence.
    half_pause = int(sample_rate * TRIM_PAUSE_KEEP / 2)
    ranges = []
    cur_start = max(0, spans[0][0] - lead)
    cur_end = spans[0][1]
    for start, end in spans[1:]:
        if start - cur_end > long_pause:
            ranges.append((cur_start, cur_end + half_pause))
            cur_start = start - half_pause
        cur_end = end
    ranges.append((cur_start, min(total, cur_end + tail)))
    return ranges

def trim_silence(path, ffmpeg=None):
    """
    Trim the silence Edge puts around a clip and shorten long interior pauses, in place.
    Never loses a voice: on any failure, or when there's too little speech to trust, the
    original file stays untouched. Returns {"trimmed": bool, "duration": seconds or None,
    "original_duration": seconds or None, "reason": str}; duration is None when the file
    wasn't changed (measure it the usual way).
    """
    result = {"trimmed": False, "duration": None, "original_duration": None, "reason": ""}
    tmp_path = path + ".trim.tmp"
    try:
        sf = _get_soundfile()
        decoded = _decode_in_process(sf, path) if sf else None
        if decoded:
            samples, sample_rate = decoded
        else:
            sf = None
            ffmpeg = ffmpeg or find_ffmpeg()
            if not ffmpeg:
                result["reason"] = "ffmpeg not found"
                log_stderr(f"[TTS trim] kept original (ffmpeg not found): {path}")
                return result

            # Decode to 16-bit mono PCM at the clip's own sample rate; the rate comes from the stream header.
            dec = _run_quiet([ffmpeg, "-hide_banner", "-nostdin", "-i", path, "-vn", "-ac", "1", "-f", "s16le", "-acodec", "pcm_s16le", "pipe:1"])
            header = dec.stderr.decode("utf-8", "replace")
            rate_match = re.search(r"Audio:.*?(\d+) Hz", header)
            if dec.returncode != 0 or not dec.stdout or not rate_match:
                raise RuntimeError(f"decode failed (exit {dec.returncode})")
            sample_rate = int(rate_match.group(1))
            samples = array("h")
            pcm = dec.stdout[:len(dec.stdout) - (len(dec.stdout) % 2)]
            samples.frombytes(pcm)
            if sys.byteorder == "big":
                samples.byteswap()
        total = len(samples)
        result["original_duration"] = round(total / float(sample_rate), 3)

        spans = find_speech_spans(samples, sample_rate)
        if not spans or (spans[-1][1] - spans[0][0]) < TRIM_MIN_SPEECH * sample_rate:
            result["reason"] = "too little speech detected"
            log_stderr(f"[TTS trim] kept original (too little speech detected): {path}")
            return result

        ranges = plan_keep_ranges(spans, total, sample_rate)
        kept = sum(end - start for start, end in ranges)
        if total - kept < TRIM_MIN_SAVING * sample_rate:
            result["reason"] = "nothing to trim"
            return result

        if not (sf and _encode_in_process(sf, samples, ranges, sample_rate, tmp_path)):
            ffmpeg = ffmpeg or find_ffmpeg()
            if not ffmpeg:
                raise RuntimeError("ffmpeg not found")
            trimmed_pcm = b"".join(samples[start:end].tobytes() if sys.byteorder == "little" else _swapped(samples[start:end]) for start, end in ranges)
            enc = _run_quiet([ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
                              "-f", "s16le", "-ar", str(sample_rate), "-ac", "1", "-i", "pipe:0",
                              "-c:a", "libmp3lame", "-b:a", TRIM_BITRATE, "-ar", str(sample_rate), "-ac", "1",
                              "-f", "mp3", tmp_path], input=trimmed_pcm)
            if enc.returncode != 0 or not os.path.isfile(tmp_path) or os.path.getsize(tmp_path) == 0:
                raise RuntimeError(f"encode failed (exit {enc.returncode}): {enc.stderr.decode('utf-8', 'replace').strip()[:300]}")
        # Atomic swap: a reader never sees a half-written clip, and a failed swap leaves the original.
        os.replace(tmp_path, path)
        result["trimmed"] = True
        # The encoder's LAME header records its delay/padding, so players and ffprobe
        # decode exactly the samples we wrote.
        result["duration"] = round(kept / float(sample_rate), 3)
        return result
    except Exception as e:
        result["reason"] = str(e)
        log_stderr(f"[TTS trim] kept original ({e}): {path}")
        return result
    finally:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except Exception:
                pass

def _swapped(part):
    part = array("h", part)
    part.byteswap()
    return part.tobytes()

def sanitize_prosody(rate: str, pitch: str, volume: str):
    rate_str = rate if rate.startswith(("+", "-")) else f"+{rate}"
    if not rate_str.endswith("%"):
        rate_str += "%"
        
    pitch_str = pitch if pitch.startswith(("+", "-")) else f"+{pitch}"
    if not pitch_str.endswith("Hz"):
        pitch_str += "Hz"
        
    vol_str = volume if volume.startswith(("+", "-")) else f"+{volume}"
    if not vol_str.endswith("%"):
        vol_str += "%"

    return rate_str, pitch_str, vol_str

async def generate_single_item(text: str, voice: str, rate: str, pitch: str, volume: str, output_path: str, sem: asyncio.Semaphore = None):
    """Generate a single speech audio file using Edge-TTS. sem limits the lines at Microsoft at
    once, and a line keeps its place while it is tried again: when Microsoft refuses, fewer new
    requests go out, as in v1.19.3. (v1.20.0 let a waiting line give its place away, so 5
    requests stayed at Microsoft all the time while it was refusing.)"""
    if sem:
        async with sem:
            return await _generate_speech_core(text, voice, rate, pitch, volume, output_path)
    return await _generate_speech_core(text, voice, rate, pitch, volume, output_path)

TTS_TIMEOUT_SECONDS = 30
# Rounds for a line Microsoft keeps turning away ("No audio was received"): ~9 s of waits. A round
# tries the line once on each server that takes lines (one, or both - see EDGE_SERVERS), so each
# server sees the line as often, and with the same waits, as the one server did in v1.21.1.
BUSY_ATTEMPTS = 5
BUSY_WAIT_SECONDS = 1.0  # wait before the next round of a refused line: 1.0, 2.0, then 3.0 s

def _is_busy_error(message: str) -> bool:
    """Microsoft turning a line away for a few seconds. edge_tts up to 7.3 says "No audio was
    received"; 7.4 says "The service closed the connection before sending any audio (close code
    1006, ...)" (ConnectionClosedBeforeAudio) for the same thing."""
    message = (message or "").lower()
    return "no audio was received" in message or "closed the connection before sending any audio" in message


def _is_busy(error: BaseException) -> bool:
    """Microsoft busy, not refusing: "No audio was received" (speech.platform.bing.com), or 429
    Too Many Requests at the handshake (api.msedgeservices.com's way of saying the same)."""
    return (type(error).__name__ == "ConnectionClosedBeforeAudio" or _is_busy_error(str(error))
            or getattr(error, "status", None) == 429 or str(error).startswith("429,"))


def _edge_communicate_options():
    """edge_tts 7.4 tries a line Microsoft turns away twice more itself, on the same server, after
    1 s and 2 s. Here a turned-away line goes to the other server at once instead, so it is asked
    not to (an older edge_tts has no such option)."""
    global _edge_options
    if _edge_options is None:
        _edge_options = {}
        try:
            import inspect
            if "max_retries" in inspect.signature(edge_tts.Communicate.__init__).parameters:
                _edge_options = {"max_retries": 0}
        except Exception:
            pass
    return _edge_options


_edge_options = None


# Microsoft's voices answer on two servers, through different networks (Microsoft's own edge for
# speech.platform.bing.com, Akamai for api.msedgeservices.com), each with its own limit. Measured
# 2026-11-29, 40 Khmer lines 20 at a time, twice each: all to the usual server 7 and 5 refused
# ("No audio was received"), all to the other 7 and 8 turned away (429), split over both 1 and 1.
# (No third free one: Azure's regional speech servers answer 401 without a paid key.)
# So each line goes to the server with fewer lines at it, and a line one turns away is tried on
# the other at once. A server that refuses the connection (403, no DNS...) gets no lines for
# EDGE_ROUTE_HOLD_SECONDS; DR_EDGE_ROUTE_FILE (the server passes it) keeps that, so the next
# session doesn't start by asking it again.
EDGE_ROUTE_HOLD_SECONDS = 600
# A server that lets EDGE_SLOW_TIMEOUTS tries in a row run out of time (TTS_TIMEOUT_SECONDS, none
# voiced in between) hangs rather than refusing: no new lines for EDGE_SLOW_HOLD_SECONDS, so lines
# don't each lose 30 s there. Only for this session (a network stall passes); not in the route file.
EDGE_SLOW_TIMEOUTS = 2
EDGE_SLOW_HOLD_SECONDS = 120
EDGE_SERVERS = ("classic", "alt")
EDGE_ROUTE_HOSTS = {"classic": "speech.platform.bing.com", "alt": "api.msedgeservices.com"}
_EDGE_FAULT_RE = re.compile(
    r"WSServerHandshakeError|Invalid response status|ClientConnector(DNS)?Error\b|getaddrinfo"
    r"|Name or service not known|nodename nor servname", re.I)
_edge_urls = {}
# inflight: lines at each server now. blocked_until: time.monotonic() before which a server that
# refused the connection gets no lines. avoided: the server the route file names (None: none).
# timeouts: tries in a row at each server that ran out of time.
_edge = {"inflight": {"classic": 0, "alt": 0}, "blocked_until": {"classic": 0.0, "alt": 0.0}, "avoided": None, "loaded": False,
         "timeouts": {"classic": 0, "alt": 0}}
# The server picked for the line being said in this asyncio task (each line has its own task).
_edge_line_server = contextvars.ContextVar("edge_line_server", default=None)


class _LineServerUrl(str):
    """edge_tts.communicate.WSS_URL while lines are shared between the servers. edge_tts writes
    it into the address with an f-string when it connects (f"{WSS_URL}&ConnectionId=..."), which
    asks it to format itself: it gives the address of the server picked for the line being said
    in this task, so lines at the same moment go to different servers. Used any other way it is
    the usual server's address, as before."""

    def __format__(self, spec):
        return format(_edge_urls.get(_edge_line_server.get()) or str.__str__(self), spec)


def _other_server(name):
    return "alt" if name == "classic" else "classic"


def _save_avoided(name):
    """Keeps which server refused the connection (None: neither) for the next session."""
    path = os.environ.get("DR_EDGE_ROUTE_FILE", "")
    if not path:
        return
    tmp = f"{path}.{os.getpid()}.tmp"
    try:
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"avoid": name, "host": EDGE_ROUTE_HOSTS.get(name),
                       "savedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}, f)
        os.replace(tmp, path)  # a reader never sees half a file
    except Exception as e:
        log_stderr(f"[Edge-TTS] Could not keep which voice server refused the connection ({e}).")
        try:
            os.remove(tmp)
        except Exception:
            pass


def _load_edge_state():
    """Once: a server the route file says refused the connection gets no lines for the first
    EDGE_ROUTE_HOLD_SECONDS of this session. A missing, unreadable or damaged file (e.g. zeroed
    by a crash) means both servers. v1.22.0-1 wrote the server that worked ({"server": ...}):
    the other one is the one to avoid."""
    if _edge["loaded"]:
        return
    _edge["loaded"] = True
    path = os.environ.get("DR_EDGE_ROUTE_FILE", "")
    if not path:
        return
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        return
    avoid = data.get("avoid") if "avoid" in data else (
        _other_server(data["server"]) if data.get("server") in EDGE_ROUTE_HOSTS else None)
    if avoid in EDGE_ROUTE_HOSTS:
        _edge["avoided"] = avoid
        _edge["blocked_until"][avoid] = time.monotonic() + EDGE_ROUTE_HOLD_SECONDS


def _edge_comm():
    """edge_tts's connection module, set up to send each line to its own server; None if this
    edge_tts has no server address to change (then lines go where edge_tts sends them)."""
    try:
        import edge_tts.communicate as comm
        import edge_tts.constants as consts
    except Exception:
        return None
    if not isinstance(getattr(comm, "WSS_URL", None), str):
        return None
    if not _edge_urls:
        token = getattr(consts, "TRUSTED_CLIENT_TOKEN", "6A5AA1D4EAFF4E9FB37E23D68491D6F4")
        _edge_urls["classic"] = str.__str__(comm.WSS_URL)
        _edge_urls["alt"] = f"wss://{EDGE_ROUTE_HOSTS['alt']}/tts/cognitiveservices/websocket/v1?Ocp-Apim-Subscription-Key={token}"
    if not isinstance(comm.WSS_URL, _LineServerUrl):
        comm.WSS_URL = _LineServerUrl(_edge_urls["classic"])
    return comm


def _pick_edge_server(avoid=None):
    """The server for a line's next try: of those not refusing connections, the one with fewer
    lines at it now (the usual one on a tie); `avoid` (the one that just turned this line away)
    only when no other is left. Both refusing: the one whose hold ends first."""
    _load_edge_state()
    now = time.monotonic()
    usable = [s for s in EDGE_SERVERS if _edge["blocked_until"][s] <= now]
    if not usable:
        usable = [min(EDGE_SERVERS, key=lambda s: _edge["blocked_until"][s])]
    choices = [s for s in usable if s != avoid] or usable
    return min(choices, key=lambda s: (_edge["inflight"][s], EDGE_SERVERS.index(s)))


def _is_server_fault(error: BaseException) -> bool:
    return not _is_busy(error) and bool(_EDGE_FAULT_RE.search(f"{type(error).__name__}: {error}"))


def _edge_server_refused(name):
    """`name` refused the connection or could not be reached: no lines for it for
    EDGE_ROUTE_HOLD_SECONDS, kept for the next session."""
    now = time.monotonic()
    was_blocked = _edge["blocked_until"][name] > now
    _edge["blocked_until"][name] = now + EDGE_ROUTE_HOLD_SECONDS
    if was_blocked:
        return
    log_stderr(f"[Edge-TTS] {EDGE_ROUTE_HOSTS[name]} refused the voice request; voice lines go to "
               f"{EDGE_ROUTE_HOSTS[_other_server(name)]} for the next {EDGE_ROUTE_HOLD_SECONDS // 60} minutes.")
    if _edge["avoided"] != name:
        _edge["avoided"] = name
        _save_avoided(name)


def _edge_server_timed_out(name):
    """A try at `name` ran out of time. EDGE_SLOW_TIMEOUTS in a row: no new lines for it for
    EDGE_SLOW_HOLD_SECONDS (unless it is held longer already, e.g. for refusing)."""
    _edge["timeouts"][name] += 1
    if _edge["timeouts"][name] < EDGE_SLOW_TIMEOUTS:
        return
    _edge["timeouts"][name] = 0
    now = time.monotonic()
    if _edge["blocked_until"][name] > now:
        return
    _edge["blocked_until"][name] = now + EDGE_SLOW_HOLD_SECONDS
    log_stderr(f"[Edge-TTS] {EDGE_ROUTE_HOSTS[name]} is not answering; voice lines go to "
               f"{EDGE_ROUTE_HOSTS[_other_server(name)]} for the next {EDGE_SLOW_HOLD_SECONDS // 60} minutes.")


def _edge_server_worked(name):
    """A line was voiced on `name`: it isn't refusing or hanging (any more)."""
    _edge["timeouts"][name] = 0
    _edge["blocked_until"][name] = 0.0
    if _edge["avoided"] == name:
        _edge["avoided"] = None
        _save_avoided(None)
        log_stderr(f"[Edge-TTS] {EDGE_ROUTE_HOSTS[name]} works again; voice lines are shared between both servers.")


async def _edge_save(communicate, output_path: str):
    """One request to Microsoft, with its own time limit."""
    await asyncio.wait_for(communicate.save(output_path), timeout=TTS_TIMEOUT_SECONDS)

async def _generate_speech_core(text: str, voice: str, rate: str, pitch: str, volume: str, output_path: str):
    try:
        os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
        rate_str, pitch_str, vol_str = sanitize_prosody(rate, pitch, volume)

        # Clean up zero-width and invisible control characters, except the hidden word break
        # (\u200b) that khmer-speech.js puts before ម្ចាស់, so the voice does not swallow its ម
        # (ព្រះអង្គម្ចាស់ heard as ព្រះអង្គចាស់, "old").
        clean_text = re.sub('\u200b(?!ម្ចាស់)', '', text).replace('\u200c', '').replace('\u200d', '').replace('\ufeff', '').strip()
        # Strip leading punctuation/dashes/ellipses that cause Edge TTS to delay speech onset
        clean_text = re.sub(r'^[-\u2010-\u2015\u2212\s,.;:!?។៕…·•]+', '', clean_text).strip()
        if not clean_text:
            return {"success": False, "error": "Empty text after sanitization"}

        max_attempts = 3
        last_error = ""
        attempt = 0  # rounds: a round tries the line once on each server that takes lines, then waits
        shared = _edge_comm() is not None  # lines shared between Microsoft's two servers
        next_server = None  # set: the other server takes the line in this round, at once
        turned_away = set()  # servers that turned this line away in this round

        while True:
            if next_server is None:
                attempt += 1
            # Clean up any partial or 0-byte file from previous failed attempt
            if os.path.exists(output_path):
                try:
                    os.remove(output_path)
                except Exception:
                    pass

            server = (next_server or _pick_edge_server()) if shared else None
            next_server = None
            if server:
                _edge["inflight"][server] += 1  # in the same step as the pick: the next line sees it
                _edge_line_server.set(server)
            busy = False
            try:
                communicate = edge_tts.Communicate(
                    text=clean_text,
                    voice=voice,
                    rate=rate_str,
                    pitch=pitch_str,
                    volume=vol_str,
                    **_edge_communicate_options()
                )

                # Guard against hanging coroutine on network stall / throttling
                await _edge_save(communicate, output_path)

                if os.path.exists(output_path) and os.path.getsize(output_path) > 0:
                    if server:
                        _edge["inflight"][server] -= 1
                        server_done = server
                        server = None  # counted out here, not again in finally
                        _edge_server_worked(server_done)
                    # Trim before measuring, so the duration the app plans with is the voice
                    # itself. FFmpeg runs in a worker thread so batch lines keep streaming.
                    trim = await asyncio.get_running_loop().run_in_executor(None, trim_silence, output_path)
                    duration = trim.get("duration") or get_audio_duration(output_path)
                    return {
                        "success": True,
                        "file": output_path,
                        "size": os.path.getsize(output_path),
                        "duration": duration,
                        "trimmed": bool(trim.get("trimmed")),
                        "untrimmedDuration": trim.get("original_duration")
                    }
                else:
                    last_error = "Generated audio file is empty"
            except asyncio.TimeoutError:
                last_error = f"TTS request timed out after {TTS_TIMEOUT_SECONDS}s"
                if server:
                    _edge_server_timed_out(server)
            except Exception as e:
                last_error = str(e)
                busy = _is_busy(e)
                if server and _is_server_fault(e):
                    _edge_server_refused(server)
            finally:
                if server:
                    _edge["inflight"][server] -= 1
            timed_out = last_error.startswith("TTS request timed out")

            # "No audio was received" is Microsoft turning lines away for a few seconds when
            # many arrive at once (2026-11-09: 228 of ~1800 series lines; the app's own retry
            # 1.5 s later got through on the first try for 210 of them, and 0.4/0.8 s here
            # was too soon). Wait long enough here, so the line does not go back to the app.
            # No gate that holds every other line back while one is refused: one (EdgeGate,
            # 2026-11-17/18: down to 2 at once, then no line for 30-60 s) made 150 lines take
            # 500-1427 s instead of ~220 s and lines ran past the server's time limit, so the app
            # retried them anyway. Measured 2026-11-19 on 300 real lines each: this way, all
            # voiced, no time-outs; 13 lines went back to the app at 6 tries, 1 at 10.
            busy = busy or _is_busy_error(last_error)
            if server:
                # The other server takes the line at once, in the same round. Back to a server
                # that already turned it away (both busy, or the other held) only after the wait,
                # so each server gets the same pauses as the one server did in v1.21.1. (Counting
                # each switch as a try gave a busy line 5 s of waits instead of 9 s.)
                turned_away.add(server)
                next_server = _pick_edge_server(avoid=server if (busy or timed_out) else None)
                if next_server not in turned_away:
                    continue
                next_server = None  # picked again after the wait
            # Worst case, both servers hanging: 3 rounds x 2 tries x 30 s = 180 s, inside the
            # worker's 240 s (server.js); EDGE_SLOW_TIMEOUTS holds a hanging server off sooner.
            if attempt >= (BUSY_ATTEMPTS if busy else max_attempts):
                break
            await asyncio.sleep(BUSY_WAIT_SECONDS * min(attempt, 3) if busy else 0.4 * attempt)
            turned_away.clear()

        # Ensure no corrupt 0-byte file lingers on disk
        if os.path.exists(output_path) and os.path.getsize(output_path) == 0:
            try:
                os.remove(output_path)
            except Exception:
                pass

        return {"success": False, "error": last_error or "Generated audio file is empty"}

    except Exception as e:
        if os.path.exists(output_path) and os.path.getsize(output_path) == 0:
            try:
                os.remove(output_path)
            except Exception:
                pass
        return {"success": False, "error": str(e)}

async def generate_speech(text: str, voice: str, rate: str, pitch: str, volume: str, output_path: str):
    result = await generate_single_item(text, voice, rate, pitch, volume, output_path)
    print(json.dumps(result))
    return result.get("success", False)

async def generate_batch(batch_items, max_concurrency=6):
    """
    Process a list of TTS tasks in parallel with an async semaphore.
    Drastically faster than launching separate Python processes.
    """
    sem = asyncio.Semaphore(max_concurrency)
    tasks = []

    async def worker(item):
        item_id = item.get("id") or item.get("index")
        text = item.get("text", "")
        voice = item.get("voice", "km-KH-PisethNeural")
        rate = item.get("rate", "+0%")
        pitch = item.get("pitch", "+0Hz")
        volume = item.get("volume", "+0%")
        output_path = item.get("output") or item.get("output_path")

        if not text or not output_path:
            return {
                "id": item_id,
                "success": False,
                "error": "Missing text or output path"
            }

        res = await generate_single_item(text, voice, rate, pitch, volume, output_path, sem)
        res["id"] = item_id
        return res

    item_ids = [item.get("id") or item.get("index") for item in batch_items]
    for item in batch_items:
        tasks.append(worker(item))

    # return_exceptions=True: previously one worker raising unhandled turned
    # the whole batch into a single failure via asyncio.gather, discarding
    # every other subtitle line's already-completed (or independently
    # failing) result instead of returning partial success per item.
    raw_results = await asyncio.gather(*tasks, return_exceptions=True)
    results = []
    for item_id, r in zip(item_ids, raw_results):
        if isinstance(r, Exception):
            results.append({"id": item_id, "success": False, "error": str(r)})
        else:
            results.append(r)

    print(json.dumps({
        "success": True,
        "count": len(results),
        "results": results
    }))

async def serve(max_concurrency=6):
    """
    Long-running worker for the server: one JSON request per stdin line
    ({"id", "text", "voice", "rate", "pitch", "volume", "output"}, or {"cancel": id}),
    one JSON result per stdout line ({"id", ...}). Saves starting Python and importing
    edge_tts for every voice line (measured: 12 lines took 10.3s as separate processes,
    1.7s here). Ends when stdin closes.
    """
    loop = asyncio.get_running_loop()
    sem = asyncio.Semaphore(max_concurrency)
    tasks = {}
    lines = asyncio.Queue()

    def reader():
        for raw in sys.stdin:
            loop.call_soon_threadsafe(lines.put_nowait, raw)
        loop.call_soon_threadsafe(lines.put_nowait, None)

    def reply(obj):
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()

    async def run(item_id, item):
        try:
            res = await generate_single_item(
                item.get("text", ""), item.get("voice", "km-KH-PisethNeural"),
                item.get("rate", "+0%"), item.get("pitch", "+0Hz"), item.get("volume", "+0%"),
                item.get("output", ""), sem)
        except asyncio.CancelledError:
            res = {"success": False, "error": "cancelled", "cancelled": True}
        except Exception as e:
            res = {"success": False, "error": str(e)}
        tasks.pop(item_id, None)
        res["id"] = item_id
        reply(res)

    # Before the reader starts: on Windows, importing numpy while another thread waits on stdin
    # hangs until the next line arrives. In v1.30.0 every line at work then waited out the
    # server's 240 s limit (4 minutes of a 43-minute series, 2026-12-26).
    _get_soundfile()
    threading.Thread(target=reader, daemon=True).start()
    while True:
        raw = await lines.get()
        if raw is None:
            break
        try:
            item = json.loads(raw)
        except Exception:
            continue
        if "cancel" in item:
            task = tasks.get(item["cancel"])
            if task:
                task.cancel()
            continue
        item_id = item.get("id")
        if not item.get("text") or not item.get("output"):
            reply({"id": item_id, "success": False, "error": "Missing text or output path"})
            continue
        tasks[item_id] = asyncio.ensure_future(run(item_id, item))
    if tasks:
        await asyncio.gather(*tasks.values(), return_exceptions=True)

async def list_voices():
    try:
        voices = await edge_tts.list_voices()
        result = []
        for v in voices:
            result.append({
                "shortName": v["ShortName"],
                "friendlyName": v["FriendlyName"],
                "gender": v["Gender"],
                "locale": v["Locale"]
            })
        print(json.dumps(result))
    except Exception as e:
        print(json.dumps({"error": str(e)}))

def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    except Exception:
        pass
    parser = argparse.ArgumentParser(description="High-Speed Neural TTS Engine")
    parser.add_argument("--text", type=str, help="Text to speak")
    parser.add_argument("--voice", type=str, default="km-KH-PisethNeural", help="Voice ShortName")
    parser.add_argument("--rate", type=str, default="+0%", help="Speed / rate adjustment e.g. +15pct")
    parser.add_argument("--pitch", type=str, default="+0Hz", help="Pitch e.g. -5Hz")
    parser.add_argument("--volume", type=str, default="+0%", help="Volume adjustment e.g. +10pct")
    parser.add_argument("--output", type=str, help="Output MP3 file path")
    parser.add_argument("--batch", type=str, help="Path to JSON batch file or JSON string")
    parser.add_argument("--concurrency", type=int, default=6, help="Max concurrent TTS streams")
    parser.add_argument("--list-voices", action="store_true", help="List all available voices")
    parser.add_argument("--presets", action="store_true", help="List preset voices")
    parser.add_argument("--trim-only", type=str, help="Only trim the silence around an existing MP3 clip (in place)")
    parser.add_argument("--serve", action="store_true", help="Stay running: JSON requests on stdin, JSON results on stdout")

    args = parser.parse_args()

    if args.serve:
        try:
            sys.stdin.reconfigure(encoding="utf-8")
        except Exception:
            pass
        asyncio.run(serve(max_concurrency=args.concurrency))
        return

    if args.trim_only:
        if not os.path.isfile(args.trim_only):
            print(json.dumps({"success": False, "error": "File not found"}))
            sys.exit(1)
        trim = trim_silence(args.trim_only)
        trim["success"] = True
        trim["duration"] = trim.get("duration") or get_audio_duration(args.trim_only)
        print(json.dumps(trim))
        return

    if args.presets:
        print(json.dumps(VOICE_PRESETS))
        return

    if args.list_voices:
        asyncio.run(list_voices())
        return

    if args.batch:
        try:
            if os.path.exists(args.batch):
                with open(args.batch, "r", encoding="utf-8") as f:
                    batch_data = json.load(f)
            else:
                batch_data = json.loads(args.batch)
            asyncio.run(generate_batch(batch_data, max_concurrency=args.concurrency))
            return
        except Exception as e:
            print(json.dumps({"success": False, "error": f"Batch parse error: {e}"}))
            sys.exit(1)

    if not args.text or not args.output:
        print(json.dumps({"success": False, "error": "Both --text and --output are required"}))
        sys.exit(1)

    asyncio.run(generate_speech(args.text, args.voice, args.rate, args.pitch, args.volume, args.output))

if __name__ == "__main__":
    main()
