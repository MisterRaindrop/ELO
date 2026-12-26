#!/usr/bin/env python3
"""Loopback HTTP service for Moshi Hub managed Qwen speech output."""

import base64
import ctypes
import io
import json
import os
import re
import signal
import secrets
import sys
import threading
import time
import wave
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

from live_control import (
    BUILTIN_SPEAKERS, DEFAULT_VOICE, LiveController, read_custom_voices,
    PCM_STREAM, read_voice_manifest, valid_voice_reference, write_event,
)


HERE = Path(__file__).resolve().parent
OUTPUT = HERE / "output/base-live"
CUSTOM_DIR = OUTPUT / "custom-voices"
CUSTOM_MANIFEST = OUTPUT / "custom-voices.json"
CUSTOM_LOCK = threading.Lock()
LIVE = LiveController("base_live_worker.py", "base-live-worker.log")
# Set by Moshi Hub when it starts this server; other local programs do not have it. A server
# someone starts by hand has none and stays open to loopback callers, as before.
TOKEN = os.environ.get("MOSHI_QWEN_TOKEN", "")
IDLE_SECONDS = 300


def memory_pressure():
    """Darwin reports normal=1, warning=2 or critical=4. Unknown stays conservative."""
    if sys.platform != "darwin":
        return 0
    value = ctypes.c_int()
    size = ctypes.c_size_t(ctypes.sizeof(value))
    result = ctypes.CDLL(None).sysctlbyname(
        b"kern.memorystatus_vm_pressure_level", ctypes.byref(value), ctypes.byref(size), None, 0)
    return value.value if result == 0 else 0


def reclaim_idle():
    if LIVE.process is None or LIVE.health()["state"] in ("loading", "warming", "running", "evicting"):
        return False
    level = memory_pressure()
    idle = 0 if level == 4 else 30 if level == 2 else IDLE_SECONDS
    if time.monotonic() - LIVE.last_used < idle:
        return False
    if LIVE.release(idle):
        print(f"Qwen worker released (pressure={level}, idle_threshold_s={idle})", flush=True)
        return True
    return False


def watch_memory(stop):
    while not stop.wait(5):
        try:
            reclaim_idle()
        except RuntimeError:
            # The bounded dispatcher is busy. Check again after the next interval.
            continue


def custom_voices():
    return read_custom_voices(CUSTOM_MANIFEST, CUSTOM_DIR)


def request_id(data):
    value = data.get("requestId", data.get("id"))
    if not isinstance(value, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,80}", value):
        raise ValueError("语音请求编号无效")
    return value


class Handler(BaseHTTPRequestHandler):
    def send_bytes(self, data, content_type, status=200):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def send_json(self, data, status=200):
        self.send_bytes(json.dumps(data, ensure_ascii=False).encode(),
                        "application/json; charset=utf-8", status)

    def read_json(self, limit=4096):
        size = int(self.headers.get("Content-Length", "0"))
        if size <= 0 or size > limit:
            raise ValueError("请求大小错误")
        value = json.loads(self.rfile.read(size))
        if not isinstance(value, dict):
            raise ValueError("请求参数无效")
        return value

    def trusted_request(self):
        port = self.server.server_address[1]
        hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}
        origin = self.headers.get("Origin")
        if (self.headers.get("Host") not in hosts or
                (origin is not None and origin not in {f"http://{host}" for host in hosts})):
            self.send_json({"error": "请求来源无效"}, 403)
            return False
        # "/" only names the service, so Moshi can still find a server an earlier run left behind.
        if TOKEN and urlsplit(self.path).path != "/" and not secrets.compare_digest(
                self.headers.get("X-Moshi-Token", ""), TOKEN):
            self.send_json({"error": "缺少 Moshi 访问令牌"}, 401)
            return False
        return True

    def do_GET(self):
        if not self.trusted_request():
            return
        path = urlsplit(self.path).path
        if path == "/":
            self.send_json({"service": "moshi-qwen-voice", "status": "ready"})
        elif path == "/api/health":
            self.send_json(LIVE.health())
        elif path == "/api/voices":
            voices = {**BUILTIN_SPEAKERS, **{key: voice["label"] for key, voice in custom_voices().items()}}
            self.send_json({"defaultVoice": DEFAULT_VOICE,
                            "voices": [{"id": key, "label": label} for key, label in voices.items()]})
        elif path.startswith("/audio/"):
            token = path.removeprefix("/audio/")
            job_id = token.removesuffix(".wav")
            if token != f"{job_id}.wav" or len(job_id) != 16 or any(
                    char not in "0123456789abcdef" for char in job_id):
                self.send_json({"error": "找不到录音"}, 404)
                return
            recording = OUTPUT / token
            if not recording.is_file():
                self.send_json({"error": "录音尚未生成"}, 404)
                return
            self.send_bytes(recording.read_bytes(), "audio/wav")
        else:
            self.send_json({"error": "找不到页面"}, 404)

    def do_POST(self):
        if not self.trusted_request():
            return
        path = urlsplit(self.path).path
        if path not in {"/api/prepare", "/api/run", "/api/cancel", "/api/stop", "/api/release", "/api/import-voice"}:
            self.send_json({"error": "找不到接口"}, 404)
            return
        try:
            if path == "/api/stop":
                LIVE.close(restartable=True)
                self.send_json({"stopped": True})
                return
            if path == "/api/release":
                self.send_json({"released": LIVE.release()})
                return
            if path == "/api/cancel":
                if int(self.headers.get("Content-Length", "0")) == 0:
                    # An old client's empty POST cannot target a newer tagged turn.
                    self.send_json(LIVE.cancel(legacy_only=True))
                else:
                    data = self.read_json()
                    self.send_json(LIVE.cancel(request_id=request_id(data),
                                               generation=data.get("workerGeneration")))
                return
            data = self.read_json(28 * 1024 * 1024 if path == "/api/import-voice" else 4096)
            if path == "/api/import-voice":
                label = str(data.get("label", "")).strip()
                source_text = str(data.get("source_text", "")).strip()
                if not label or len(label) > 30 or not source_text or len(source_text) > 300:
                    raise ValueError("请填写音色名称和录音对应的文字")
                audio = base64.b64decode(str(data.get("audio", "")), validate=True)
                if not audio or len(audio) > 20 * 1024 * 1024:
                    raise ValueError("WAV 录音大小应在 20 MB 以内")
                with wave.open(io.BytesIO(audio), "rb") as sound:
                    if not valid_voice_reference(sound) or not sound.readframes(1):
                        raise ValueError("请选择 30 秒以内的 16-bit PCM WAV 录音")
                voice_id = f"custom_{secrets.token_hex(8)}"
                with CUSTOM_LOCK:
                    CUSTOM_DIR.mkdir(parents=True, exist_ok=True)
                    (CUSTOM_DIR / f"{voice_id}.wav").write_bytes(audio)
                    voices = read_voice_manifest(CUSTOM_MANIFEST)
                    voices[voice_id] = {"label": label, "source_text": source_text}
                    staging = CUSTOM_MANIFEST.with_suffix(".tmp")
                    staging.write_text(json.dumps(voices, ensure_ascii=False, indent=2))
                    staging.replace(CUSTOM_MANIFEST)
                self.send_json({"id": voice_id, "label": label})
                return
            target = str(data.get("target", ""))
            if target not in BUILTIN_SPEAKERS and target not in custom_voices():
                target = DEFAULT_VOICE
            if path == "/api/prepare":
                self.send_json(LIVE.prepare(target, 0))
                return
            text = str(data.get("text", "")).strip()
            mode = str(data.get("mode", ""))
            if not text or len(text) > 220 or mode not in {"direct", "reply"}:
                raise ValueError("请输入 1–220 字，并选择有效的输入方式")
            legacy = "requestId" not in data and "id" not in data
            job_id = secrets.token_hex(8) if legacy else request_id(data)
            binary = self.headers.get("Accept") == PCM_STREAM
            request = {"id": job_id, "target": target, "text": text, "mode": mode, "steps": 0,
                       "legacy": legacy, "record": data.get("record") is True,
                       "binary": binary,
                       "audioFormat": "pcm16" if binary or data.get("audioFormat") == "pcm16" else "float32"}
            self.send_response(200)
            self.send_header("Content-Type", PCM_STREAM if binary else "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True
            # Bound a stalled socket write as well as the in-memory audio queue.
            self.connection.settimeout(10)

            def send_event(event):
                if binary:
                    write_event(self.wfile, event)
                else:
                    self.wfile.write(("data: " + json.dumps(event, ensure_ascii=False) + "\n\n").encode())
                    self.wfile.flush()

            try:
                with closing(LIVE.run(request)) as stream:
                    for event in stream:
                        send_event(event)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, TimeoutError):
                return
            except Exception as exc:
                try:
                    send_event({"type": "error", "message": str(exc), "requestId": job_id})
                except OSError:
                    pass
        except (ValueError, RuntimeError, TimeoutError, EOFError, wave.Error) as exc:
            self.send_json({"error": str(exc)}, 400)
        except OSError as exc:
            # The worker could not start (a missing interpreter or file): answer, don't drop the connection.
            self.send_json({"error": f"语音服务内部错误：{exc}"}, 500)


def watch_parent(server, parent):
    """Exit when the app that started this server is gone (a crash or force quit), so no
    orphan keeps the port. A dead parent leaves this process re-parented to launchd."""
    def loop():
        while True:
            time.sleep(1)
            if os.getppid() != parent:
                server.shutdown()
                return
    threading.Thread(target=loop, daemon=True).start()


if __name__ == "__main__":
    OUTPUT.mkdir(parents=True, exist_ok=True)
    port = int(os.environ.get("MOSHI_QWEN_PORT", "8768"))
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    def stop(_signal, _frame):
        threading.Thread(target=server.shutdown, daemon=True).start()
    signal.signal(signal.SIGTERM, stop)
    parent = int(os.environ.get("MOSHI_PARENT_PID", "0") or 0)
    if parent > 1:
        watch_parent(server, parent)
    stop_memory_watch = threading.Event()
    threading.Thread(target=watch_memory, args=(stop_memory_watch,), daemon=True).start()
    print(f"http://127.0.0.1:{port}/", flush=True)
    try:
        server.serve_forever()
    finally:
        stop_memory_watch.set()
        # Free the port first; a model still warming up must not hold it.
        server.server_close()
        LIVE.close(wait=False)
