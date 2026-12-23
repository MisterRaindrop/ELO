"""Keep the Qwen worker warm between local voice turns."""

import json
import os
import queue
import re
import subprocess
import sys
import threading
import wave
from pathlib import Path


HERE = Path(__file__).resolve().parent
DEFAULT_VOICE = "vivian"
BUILTIN_SPEAKERS = {DEFAULT_VOICE: "Vivian", "serena": "Serena", "ryan": "Ryan", "aiden": "Aiden"}


def read_voice_manifest(manifest):
    try:
        voices = json.loads(manifest.read_text())
    except (FileNotFoundError, ValueError):
        return {}
    return voices if isinstance(voices, dict) else {}


def valid_voice_reference(sound):
    return (sound.getnchannels() in (1, 2) and sound.getsampwidth() == 2
            and sound.getframerate() >= 8000 and 0 < sound.getnframes() <= 30 * sound.getframerate())


def has_voice_reference(path):
    try:
        with wave.open(str(path), "rb") as sound:
            return valid_voice_reference(sound) and bool(sound.readframes(1))
    except (OSError, EOFError, wave.Error):
        return False


def read_custom_voices(manifest, recordings):
    return {
        voice_id: voice for voice_id, voice in read_voice_manifest(manifest).items()
        if re.fullmatch(r"custom_[0-9a-f]{16}", voice_id)
        and isinstance(voice, dict)
        and isinstance(voice.get("label"), str) and voice["label"].strip()
        and isinstance(voice.get("source_text"), str) and voice["source_text"].strip()
        and has_voice_reference(recordings / f"{voice_id}.wav")
    }


class LiveController:
    def __init__(self, worker_script="base_live_worker.py", log_name="base-live-worker.log"):
        self.lock = threading.Lock()
        self.write_lock = threading.Lock()
        self.active_lock = threading.Lock()
        self.active_done = threading.Event()
        self.active_done.set()
        self.active_request_id = None
        self.process = None
        self.events = None
        self.current = None
        self.log_file = None
        self.worker_script = worker_script
        self.log_name = log_name

    def _read_output(self, process, events):
        for line in process.stdout:
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(event, dict) and "type" in event:
                events.put(event)
        events.put({"type": "error", "message": "实时模型进程已退出"})

    def _next(self, timeout=180):
        try:
            return self.events.get(timeout=timeout)
        except queue.Empty:
            raise TimeoutError("等待实时模型超时")

    def _send(self, payload):
        # Cancellation is sent from a second HTTP handler while run() owns the
        # main controller lock, so stdin writes need their own small lock.
        with self.write_lock:
            if not self.process or self.process.poll() is not None:
                raise RuntimeError("实时模型未运行")
            self.process.stdin.write(json.dumps(payload, ensure_ascii=False) + "\n")
            self.process.stdin.flush()

    def _ensure_started(self):
        if self.process and self.process.poll() is None:
            return
        if self.log_file:
            self.log_file.close()
            self.log_file = None
        self.current = None
        env = os.environ.copy()
        env["HF_HOME"] = os.environ.get("HF_HOME", str(HERE / "hf-cache"))
        env["HF_HUB_OFFLINE"] = "1"
        env["PYTORCH_ENABLE_MPS_FALLBACK"] = "1"
        self.events = queue.Queue()
        (HERE / "output").mkdir(parents=True, exist_ok=True)
        self.log_file = open(HERE / "output" / self.log_name, "a")
        self.process = subprocess.Popen(
            # The interpreter running this server: its venv may live outside this directory.
            [sys.executable, str(HERE / self.worker_script)],
            cwd=HERE, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=self.log_file, text=True, bufsize=1,
        )
        threading.Thread(target=self._read_output,
                         args=(self.process, self.events), daemon=True).start()
        while True:
            event = self._next(timeout=120)
            if event["type"] == "ready":
                return
            if event["type"] == "error":
                raise RuntimeError(event["message"])

    def prepare(self, target, steps):
        with self.lock:
            self._ensure_started()
            self.current = None
            self._send({"op": "prepare", "target": target, "steps": steps})
            while True:
                event = self._next(timeout=180)
                if event["type"] == "prepared":
                    self.current = (target, steps)
                    return event
                if event["type"] == "error":
                    raise RuntimeError(event["message"])

    def run(self, request):
        with self.lock:
            if self.current != (request["target"], request["steps"]):
                raise RuntimeError("请先预热所选音色和步数")
            with self.active_lock:
                self.active_request_id = request["id"]
                self.active_done.clear()
            try:
                self._send({"op": "run", **request})
                while True:
                    event = self._next(timeout=180)
                    yield event
                    if event["type"] in ("done", "error", "cancelled"):
                        break
            finally:
                with self.active_lock:
                    if self.active_request_id == request["id"]:
                        self.active_request_id = None
                    self.active_done.set()

    def cancel(self, wait_timeout=10):
        """Cancel the active turn without unloading the warmed model."""
        with self.active_lock:
            request_id = self.active_request_id
        if not request_id:
            return {"cancelled": False, "active": False}
        try:
            self._send({"op": "cancel", "id": request_id})
        except RuntimeError:
            return {"cancelled": False, "active": False}
        finished = self.active_done.wait(timeout=wait_timeout)
        return {"cancelled": finished, "active": not finished,
                "request_id": request_id}

    def close(self, wait=True):
        """Stop the worker. With wait=False (the server is shutting down) never wait for a
        prepare or run that holds the controller lock: the worker is terminated instead."""
        self.cancel(wait_timeout=10 if wait else 0)
        if not self.lock.acquire(timeout=10 if wait else 0.5):
            process = self.process
            if process and process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
            return
        try:
            if self.process and self.process.poll() is None:
                try:
                    self._send({"op": "shutdown"})
                    self.process.wait(timeout=10 if wait else 2)
                except (BrokenPipeError, OSError, RuntimeError, subprocess.TimeoutExpired):
                    self.process.terminate()
            self.process = None
            self.current = None
            if self.log_file:
                self.log_file.close()
                self.log_file = None
        finally:
            self.lock.release()
