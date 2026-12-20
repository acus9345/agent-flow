"""Agent Flow's dictation worker: local Whisper (faster-whisper) for the editor's composer.

The editor's server starts it as `python -u dictate.py` with DICTATE_KEY in the
environment and stdin/stdout piped, reads the one line {"port": N} it prints, and
forwards the page's recordings (PCM s16le, mono, 16 kHz) to POST /transcribe on
127.0.0.1:N. The model loads once in the background (the GPU when its kernels run,
else the CPU) and stays loaded. The worker leaves when its server goes (it watches
DICTATE_PARENT_PID) or after 10 minutes without a request.

  python dictate.py              serve, as above
  python dictate.py --download   download the model into ~/.agent-flow/dictation/models
  python dictate.py --selftest   load the model, transcribe 1 s of silence, print the result
  python dictate.py --check      whether the model is downloaded (no download)

Standard library, numpy and faster_whisper only. DICTATE_FAKE=1 imports neither and
answers "fake <seconds>s <final|interim>", for testing the plumbing.
"""
import gc
import hmac
import json
import os
import socketserver
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlsplit

FAKE = os.environ.get("DICTATE_FAKE") == "1"
KEY = os.environ.get("DICTATE_KEY", "")
HOME = os.path.join(os.path.expanduser("~"), ".agent-flow", "dictation")
MODELS_DIR = os.path.join(HOME, "models")
CONFIG_FILE = os.path.join(HOME, "config.json")
RATE = 16000
MAX_BODY = 20_000_000
IDLE_EXIT_S = 600
LOAD_WAIT_S = 110
SETUP_HINT = "Dictation isn't set up yet. Run: af dictation setup"


def read_config():
    try:
        with open(CONFIG_FILE, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


CONFIG = read_config()
MODEL = os.environ.get("DICTATE_MODEL") or CONFIG.get("model") or "large-v3-turbo"
# "cpu" when setup was told --cpu, or the GPU self-test crashed the process.
DEVICE = os.environ.get("DICTATE_DEVICE") or CONFIG.get("device") or "auto"


class SetupNeeded(Exception):
    pass


def short(err):
    text = str(err).strip().splitlines()
    first = text[0] if text else ""
    return (f"{type(err).__name__}: {first}" if first else type(err).__name__)[:300]


_dll_dirs = []


def add_cuda_dll_dirs():
    """Windows: the pip CUDA wheels keep their DLLs in site-packages/nvidia/*/bin."""
    if os.name != "nt":
        return
    import site
    import sysconfig

    roots = []
    paths = sysconfig.get_paths()
    for root in [paths.get("purelib"), paths.get("platlib"), *getattr(site, "getsitepackages", lambda: [])()]:
        if root and root not in roots:
            roots.append(root)
    found = []
    for root in roots:
        for lib in ("cublas", "cudnn", "cuda_nvrtc"):
            folder = os.path.join(root, "nvidia", lib, "bin")
            if os.path.isdir(folder) and folder not in found:
                found.append(folder)
    for folder in found:
        try:
            _dll_dirs.append(os.add_dll_directory(folder))  # kept: closing it removes the folder
        except OSError:
            pass
    if found:
        os.environ["PATH"] = os.pathsep.join(found + [os.environ.get("PATH", "")])


def model_path():
    """The downloaded model's folder; SetupNeeded when it or the packages are missing."""
    try:
        from faster_whisper import download_model
    except ImportError as err:
        raise SetupNeeded(f"{SETUP_HINT} ({short(err)})") from err
    try:
        return download_model(MODEL, local_files_only=True, cache_dir=MODELS_DIR)
    except Exception as err:
        raise SetupNeeded(f"The {MODEL} model isn't downloaded. Run: af dictation setup") from err


# ------------------------------------------------------------------ the model

_state = {"state": "idle", "device": None, "error": None, "setup": False}
_model = None
_state_lock = threading.Lock()
_loaded = threading.Event()
_run_lock = threading.Lock()  # one model call at a time; interim and final requests overlap


def _build():
    """(model, device, why the GPU wasn't used)."""
    if FAKE:
        return None, "fake", None
    add_cuda_dll_dirs()
    path = model_path()
    try:
        import numpy as np
        from faster_whisper import WhisperModel
    except ImportError as err:
        raise SetupNeeded(f"{SETUP_HINT} ({short(err)})") from err
    gpu_error = None
    if DEVICE != "cpu":
        model = None
        try:
            model = WhisperModel(path, device="cuda", compute_type="float16")
            # Loading can work on a GPU the wheel has no kernels for: prove they run.
            segments, _ = model.transcribe(np.zeros(RATE, np.float32), beam_size=1, language="en", vad_filter=False, without_timestamps=True)
            list(segments)
            return model, "cuda", None
        except Exception as err:
            gpu_error = f"GPU not used: {short(err)}"
            model = None
            gc.collect()
    threads = min(8, max(4, (os.cpu_count() or 8) // 2))
    return WhisperModel(path, device="cpu", compute_type="int8", cpu_threads=threads), "cpu", gpu_error


def _load():
    global _model, _failed_at
    try:
        model, device, note = _build()
        with _state_lock:
            _model = model
            _state.update(state="ready", device=device, error=note, setup=False)
    except SetupNeeded as err:
        with _state_lock:
            _state.update(state="error", device=None, error=str(err), setup=True)
    except Exception as err:
        with _state_lock:
            _state.update(state="error", device=None, error=short(err), setup=False)
    finally:
        if _state["state"] == "error":
            _failed_at = time.monotonic()
        _loaded.set()
    if _model is not None:
        _warm_final()


def _warm_final():
    """The first final pass loads the voice detector and the 5-beam search, about 5 s:
    do that now rather than while someone waits for their words. Meanwhile in-between
    passes say busy and a final waits for the lock."""
    try:
        import numpy as np

        quiet = np.zeros(RATE, np.float32)
        with _run_lock:
            list(_model.transcribe(quiet, beam_size=5, language="en", vad_filter=True)[0])
            list(_model.transcribe(quiet, beam_size=5, language="en", without_timestamps=True)[0])
    except Exception:
        pass


_failed_at = 0.0
RETRY_LOAD_S = 30


def setup_missing():
    """Why the install is incomplete, found without importing anything heavy; None when complete."""
    if FAKE:
        return None
    import importlib.util

    if importlib.util.find_spec("faster_whisper") is None:
        return SETUP_HINT
    # Any downloaded model counts here; a missing one for this MODEL still fails the load, as setup.
    found = os.path.isdir(MODELS_DIR) and any(
        os.path.isfile(os.path.join(root, "model.bin")) for root, _dirs, _files in os.walk(MODELS_DIR)
    )
    return None if found or os.path.isdir(MODEL) else f"The {MODEL} model isn't downloaded. Run: af dictation setup"


def ensure_loading():
    """Starts loading in the background unless it is loading or loaded. A failed load is
    tried again, but not more often than every RETRY_LOAD_S, so requests don't each start one."""
    with _state_lock:
        if _state["state"] in ("loading", "ready"):
            return
        if _state["state"] == "error" and time.monotonic() - _failed_at < RETRY_LOAD_S:
            return
        _state.update(state="loading", error=None, setup=False)
        _loaded.clear()
    threading.Thread(target=_load, daemon=True).start()


def status():
    with _state_lock:
        return {"state": _state["state"], "device": _state["device"], "error": _state["error"], "setup": _state["setup"], "model": MODEL}


def transcribe(body, final, lang, prompt, words):
    if FAKE:
        seconds = (len(body) // 2) / RATE
        # The decoded prompt and words come back too, so tests can follow them through.
        return {"text": f"fake {seconds:.1f}s {'final' if final else 'interim'}", "lang": "en", "prob": 1.0, "device": "fake", "prompt": prompt, "words": words}
    import numpy as np

    device = _state["device"]
    audio = np.frombuffer(body[: len(body) // 2 * 2], dtype="<i2").astype(np.float32) / 32768.0
    if audio.size < RATE * 0.2:
        return {"text": "", "lang": lang or None, "prob": 0.0, "device": device}
    opts = {
        "language": lang or None,
        "initial_prompt": prompt[-800:] or None,
        "hotwords": words or None,
        "condition_on_previous_text": False,
    }
    if final:
        opts.update(beam_size=5, vad_filter=True, vad_parameters={"min_silence_duration_ms": 500})
    else:
        opts.update(beam_size=1, vad_filter=False, without_timestamps=True)
    # An in-between pass never queues: if the model is busy (a final, or the last
    # in-between pass), it says so and the page keeps the words it has.
    if not final and not _run_lock.acquire(blocking=False):
        return {"text": None, "busy": True, "lang": lang or None, "prob": 0.0, "device": device}
    if final:
        _run_lock.acquire()
    try:
        segments, info = _model.transcribe(audio, **opts)
        # The language is detected before any segment decodes: an unsure guess costs one pass.
        if not lang and info.language_probability < 0.5:
            opts["language"] = "en"
            segments, info = _model.transcribe(audio, **opts)
        text = " ".join(s.text for s in segments)
    finally:
        _run_lock.release()
    return {"text": " ".join(text.split()), "lang": info.language, "prob": round(float(info.language_probability), 2), "device": device}


# ------------------------------------------------------------------ lifetime

_active = 0
_last = time.monotonic()
_activity = threading.Lock()


def touch(delta):
    global _active, _last
    with _activity:
        _active += delta
        _last = time.monotonic()


def idle_watch():
    while True:
        time.sleep(15)
        with _activity:
            if _active == 0 and time.monotonic() - _last > IDLE_EXIT_S:
                os._exit(0)


def parent_watch():
    """Leaves when the server that started us has gone.

    Not by reading stdin to its end: on Windows a thread blocked reading a pipe stalls
    every other call on that handle, and the model's imports ask stdin whether it is a
    terminal, so the first transcription never came back. The server passes its process
    id; a venv's python.exe is a launcher, so our own parent can outlive the server.
    """
    try:
        parent = int(os.environ.get("DICTATE_PARENT_PID") or 0) or os.getppid()
    except ValueError:
        parent = os.getppid()
    if os.name == "nt":
        import ctypes

        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(0x00100000, False, parent)  # SYNCHRONIZE
        if not handle:
            os._exit(0)
        kernel32.WaitForSingleObject(handle, 0xFFFFFFFF)  # until it exits
        os._exit(0)
    while True:
        time.sleep(2)
        try:
            os.kill(parent, 0)
        except OSError:
            os._exit(0)


# ------------------------------------------------------------------ HTTP


def header_text(value, limit, keep_end=False):
    text = unquote(value or "", errors="replace")
    return text[-limit:] if keep_end else text[:limit]


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"  # one request per connection
    server_version = "agent-flow-dictate"

    def log_message(self, *args):
        pass

    def reply(self, code, value):
        data = json.dumps(value).encode("utf-8")
        self.send_response(code)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def allowed(self):
        given = (self.headers.get("x-dictate-key") or "").encode("latin-1", "replace")
        return bool(KEY) and hmac.compare_digest(given, KEY.encode("latin-1", "replace"))

    def do_GET(self):
        if not self.allowed():
            return self.reply(403, {"ok": False, "error": "bad key"})
        if urlsplit(self.path).path != "/status":
            return self.reply(404, {"ok": False, "error": "not found"})
        self.reply(200, {**status(), "pid": os.getpid()})

    def do_POST(self):
        if not self.allowed():
            return self.reply(403, {"ok": False, "error": "bad key"})
        url = urlsplit(self.path)
        if url.path != "/transcribe":
            return self.reply(404, {"ok": False, "error": "not found"})
        try:
            length = int(self.headers.get("content-length") or 0)
        except ValueError:
            length = -1
        if length < 0 or length > MAX_BODY:
            return self.reply(413, {"ok": False, "error": "too large"})
        touch(1)
        try:
            body = self.rfile.read(length) if length else b""
            self.answer(parse_qs(url.query), body)
        except Exception as err:
            try:
                self.reply(500, {"ok": False, "error": short(err)})
            except Exception:
                pass
        finally:
            touch(-1)

    def answer(self, query, body):
        first = lambda name: (query.get(name) or [""])[0]
        missing = setup_missing()
        if missing:
            return self.reply(503, {"ok": False, "setup": True, "error": missing})
        ensure_loading()
        if first("warm") == "1":
            st = status()
            if st["state"] == "error":
                return self.failed(st)
            return self.reply(200, {"ok": True, "state": st["state"], "device": st["device"], "pid": os.getpid()})
        if not _loaded.wait(LOAD_WAIT_S):
            return self.reply(500, {"ok": False, "error": "The dictation model is still loading. Try again in a moment."})
        st = status()
        if st["state"] != "ready":
            return self.failed(st)
        lang = "".join(c for c in first("lang") if c.isalnum() or c == "-")[:12].lower()
        prompt = header_text(self.headers.get("x-prompt"), 2000, keep_end=True)
        words = header_text(self.headers.get("x-words"), 1000)
        started = time.monotonic()
        result = transcribe(body, first("final") != "0", lang, prompt, words)
        result.update(ok=True, ms=int((time.monotonic() - started) * 1000), pid=os.getpid())
        self.reply(200, result)

    def failed(self, st):
        if st["setup"]:
            return self.reply(503, {"ok": False, "setup": True, "error": st["error"] or SETUP_HINT})
        self.reply(500, {"ok": False, "error": st["error"] or "The dictation model didn't load"})


class Server(ThreadingHTTPServer):
    daemon_threads = True

    def server_bind(self):
        # HTTPServer.server_bind looks the host name up, which can stall on Windows.
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = "127.0.0.1", self.server_address[1]


def serve():
    if not FAKE and os.path.isdir(HOME):
        try:
            sys.stderr = open(os.path.join(HOME, "worker.log"), "w", encoding="utf-8", buffering=1)
        except OSError:
            pass
    server = Server(("127.0.0.1", 0), Handler)
    threading.Thread(target=parent_watch, daemon=True).start()
    threading.Thread(target=idle_watch, daemon=True).start()
    sys.stdout.write(json.dumps({"port": server.server_address[1]}) + "\n")
    sys.stdout.flush()
    server.serve_forever()


def main():
    args = sys.argv[1:]
    if "--download" in args:
        from faster_whisper import download_model

        print(download_model(MODEL, cache_dir=MODELS_DIR), flush=True)
        return 0
    if "--check" in args:
        try:
            print(json.dumps({"model": MODEL, "cached": True, "path": model_path()}))
        except SetupNeeded as err:
            print(json.dumps({"model": MODEL, "cached": False, "error": str(err)}))
        return 0
    if "--selftest" in args:
        ensure_loading()
        _loaded.wait()
        st = status()
        if st["state"] != "ready":
            print(json.dumps({"ok": False, "device": None, "model": MODEL, "setup": st["setup"], "error": st["error"]}), flush=True)
            return 1
        started = time.monotonic()
        transcribe(b"\0" * (RATE * 2), True, "en", "", "")
        print(json.dumps({"device": st["device"], "ok": True, "model": MODEL, "ms": int((time.monotonic() - started) * 1000), "note": st["error"]}), flush=True)
        return 0
    serve()
    return 0


if __name__ == "__main__":
    sys.exit(main())
