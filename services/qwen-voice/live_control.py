"""Keep the Qwen worker warm between local voice turns."""

import json
import os
import queue
import re
import subprocess
import sys
import threading
import time
import wave
from concurrent.futures import CancelledError, ThreadPoolExecutor
from pathlib import Path


HERE = Path(__file__).resolve().parent
DEFAULT_VOICE = "vivian"
BUILTIN_SPEAKERS = {DEFAULT_VOICE: "Vivian", "serena": "Serena", "ryan": "Ryan", "aiden": "Aiden"}
PCM_STREAM = "application/vnd.moshi.pcm16"
MAX_PCM_BYTES = 4 * 1024 * 1024


def write_event(stream, event):
    """One UTF-8 JSON line and, for binary audio only, exactly pcmBytes bytes."""
    pcm = event.get("pcm")
    if isinstance(pcm, bytes):
        if not 0 < len(pcm) <= MAX_PCM_BYTES or len(pcm) % 2:
            raise ValueError("PCM16 音频帧长度无效")
        event = dict(event, pcmBytes=len(pcm))
        del event["pcm"]
    stream.write((json.dumps(event, ensure_ascii=False, separators=(",", ":")) + "\n").encode())
    if isinstance(pcm, bytes):
        stream.write(pcm)
    stream.flush()


def read_events(stream):
    for line in stream:
        try:
            event = json.loads(line)
        except (json.JSONDecodeError, UnicodeDecodeError):
            continue  # tolerate diagnostics from third-party libraries
        if not isinstance(event, dict) or "type" not in event:
            continue
        if "pcmBytes" in event:
            size = event.pop("pcmBytes")
            if (event["type"] != "audio" or event.get("audioFormat") != "pcm16"
                    or type(size) is not int or not 0 < size <= MAX_PCM_BYTES or size % 2):
                raise ValueError("PCM16 音频帧长度无效")
            event["pcm"] = stream.read(size)
            if len(event["pcm"]) != size:
                raise EOFError("PCM16 音频帧未传输完整")
        yield event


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


class _Turn:
    def __init__(self, request):
        self.request = request
        # About 0.96 s of Qwen's 320 ms audio blocks, less when controls
        # share the queue. A slow or disconnected client cannot fill memory.
        self.output = queue.Queue(maxsize=3)
        self.cancelled = threading.Event()
        self.done = threading.Event()
        self.generation = None

    def publish(self, event):
        while not self.cancelled.is_set():
            try:
                self.output.put(event, timeout=0.1)
                return
            except queue.Full:
                continue


class LiveController:
    def __init__(self, worker_script="base_live_worker.py", log_name="base-live-worker.log"):
        self.lock = threading.Lock()
        self.write_lock = threading.Lock()
        # Future callbacks may run inline when a queued job is cancelled.
        self.active_lock = threading.RLock()
        self.close_lock = threading.Lock()
        self.stopping = False
        self.epoch = 0
        self.active = None
        self.turns = {}
        self.dispatcher = ThreadPoolExecutor(max_workers=1, thread_name_prefix="qwen-model")
        self.jobs = set()
        self.process = None
        self.events = None
        self.generation = 0
        self.model_status = {"state": "unloaded"}
        self.last_used = time.monotonic()
        self.log_file = None
        self.worker_script = worker_script
        self.log_name = log_name

    def _submit(self, fn, *args):
        with self.active_lock:
            if self.stopping:
                raise RuntimeError("实时模型已停止")
            if len(self.jobs) >= 8:
                raise RuntimeError("实时模型请求过多")
            epoch = self.epoch
            future = self.dispatcher.submit(fn, epoch, *args)
            self.jobs.add(future)

            def finished(job):
                with self.active_lock:
                    self.jobs.remove(job)
                    if epoch != self.epoch:
                        self.model_status = {"state": "unloaded"}

            future.add_done_callback(finished)
            return future

    def _wait(self, fn, *args):
        try:
            return self._submit(fn, *args).result()
        except CancelledError:
            raise RuntimeError("实时模型已停止") from None

    def _read_output(self, process, events):
        # Use a fresh queue for each worker, including after a timeout.
        def put(event):
            while self.events is events:
                try:
                    events.put(event, timeout=0.1)
                    return
                except queue.Full:
                    continue

        try:
            for event in read_events(process.stdout):
                put(event)
        except (OSError, ValueError, EOFError) as exc:
            put({"type": "error", "message": str(exc), "streamFailed": True})
        finally:
            put({"type": "error", "message": "实时模型进程已退出", "streamFailed": True})

    def _next(self, timeout=180, request_id=None):
        deadline = time.monotonic() + timeout
        events = self.events
        while True:
            if events is None or events is not self.events:
                raise RuntimeError("实时模型进程已退出")
            try:
                event = events.get(timeout=max(0, deadline - time.monotonic()))
            except queue.Empty:
                self._retire_worker()
                raise TimeoutError("等待实时模型超时") from None
            if event.get("streamFailed"):
                self._retire_worker()
                raise RuntimeError(event["message"])
            if (event.get("workerGeneration", self.generation) == self.generation
                    and event.get("requestId", request_id) == request_id):
                if event["type"] == "model_state":
                    self.model_status = {"state": event["state"], "target": event.get("target")}
                    continue
                return event

    def _send(self, payload):
        with self.write_lock:
            if not self.process or self.process.poll() is not None:
                raise RuntimeError("实时模型未运行")
            payload = {**payload, "workerGeneration": self.generation}
            self.process.stdin.write((json.dumps(payload, ensure_ascii=False) + "\n").encode())
            self.process.stdin.flush()

    def _retire_worker(self):
        with self.write_lock:
            process, self.process = self.process, None
            events, self.events = self.events, None
            self.model_status = {"state": "unloaded"}
            if events is not None:
                try:
                    events.put_nowait({"type": "error", "message": "实时模型进程已退出"})
                except queue.Full:
                    pass
            if process and process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
            if process:
                process.stdin.close()
                process.stdout.close()
            if self.log_file:
                self.log_file.close()
                self.log_file = None

    def _start_worker(self):
        self._retire_worker()
        self.generation += 1
        env = os.environ.copy()
        env["HF_HOME"] = os.environ.get("HF_HOME", str(HERE / "hf-cache"))
        env["HF_HUB_OFFLINE"] = "1"
        env["PYTORCH_ENABLE_MPS_FALLBACK"] = "1"
        self.events = queue.Queue(maxsize=1)
        (HERE / "output").mkdir(parents=True, exist_ok=True)
        self.log_file = open(HERE / "output" / self.log_name, "a")
        self.process = subprocess.Popen(
            [sys.executable, str(HERE / self.worker_script)],
            cwd=HERE, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=self.log_file,
        )
        threading.Thread(target=self._read_output,
                         args=(self.process, self.events), daemon=True).start()

    def _ensure_started(self, epoch):
        # Publish the process under the same lock that closes admission, but
        # don't hold it while waiting for model initialization.
        with self.active_lock:
            if self.stopping or epoch != self.epoch:
                raise RuntimeError("实时模型已停止")
            if self.process and self.process.poll() is None:
                return
            self._start_worker()
        while True:
            event = self._next(timeout=120)
            if event["type"] == "ready":
                return
            if event["type"] == "error":
                raise RuntimeError(event["message"])

    def prepare(self, target, steps):
        return self._wait(self._prepare, target, steps)

    def _prepare(self, epoch, target, steps):
        with self.lock:
            try:
                self._ensure_started(epoch)
                # A cached target in this process cannot attest to MLX readiness.
                self._send({"op": "prepare", "target": target, "steps": steps})
                event = self._next()
                if (event["type"] != "prepared" or event.get("target") != target
                        or event.get("ready") is not True or event.get("state") != "ready"):
                    raise RuntimeError(event.get("message", "模型预热未完成"))
                self.model_status = event
                if not event.get("reused", True):
                    print(f"Qwen voice ready (target={target}, generation={self.generation}, "
                          f"model_load_ms={event.get('model_load_ms')}, warmup_ms={event.get('warmup_ms')}, "
                          f"warmup_first_chunk_ms={event.get('warmup_first_chunk_ms')})", flush=True)
                return event
            except Exception:
                self.model_status = {"state": "failed"}
                raise
            finally:
                self.last_used = time.monotonic()

    def health(self):
        process = self.process
        status = self.model_status
        if process is not None and process.poll() is not None:
            status = {"state": "failed"}
        return {**status, "workerGeneration": self.generation,
                "ready": status["state"] == "ready" and process is not None}

    @property
    def current(self):
        status = self.health()
        return (status["target"], status.get("steps", 0)) if status["ready"] else None

    def release(self, idle_seconds=0):
        # Serialize eviction with all prepares and runs, including those already
        # in the queue. Retiring the worker also returns MLX's allocator cache.
        def evict(epoch):
            with self.lock:
                if (epoch != self.epoch or self.process is None
                        or time.monotonic() - self.last_used < idle_seconds):
                    return False
                self.model_status = {"state": "evicting"}
                self._retire_worker()
                return True
        return self._wait(evict)

    def _generate(self, epoch, turn):
        request = turn.request
        request_id = request["id"]
        try:
            if turn.cancelled.is_set():
                return
            self._prepare(epoch, request["target"], request["steps"])
            with self.active_lock:
                if turn.cancelled.is_set():
                    return
                self.active = turn
                turn.generation = self.generation
                prepared = self.model_status
                self.model_status = {**prepared, "state": "running", "ready": False}
                self._send({"op": "run", **request})
            while True:
                event = self._next(request_id=request_id)
                if event["type"] in ("done", "cancelled"):
                    self.model_status = prepared
                elif event["type"] == "error":
                    self.model_status = {"state": "failed"}
                turn.publish({**event, "requestId": request_id, "workerGeneration": turn.generation})
                if event["type"] in ("done", "error", "cancelled"):
                    break
        except Exception as exc:
            self.model_status = {"state": "failed"}
            turn.publish({"type": "error", "message": str(exc), "requestId": request_id,
                          "workerGeneration": turn.generation or self.generation})
        finally:
            self.last_used = time.monotonic()
            with self.active_lock:
                self.active = None
                self.turns.pop(request_id, None)
                turn.done.set()

    def run(self, request):
        turn = _Turn(request)
        with self.active_lock:
            if request["id"] in self.turns:
                raise RuntimeError("实时模型请求编号重复")
            turn.future = self._submit(self._generate, turn)
            self.turns[request["id"]] = turn
        try:
            while not turn.cancelled.is_set():
                try:
                    event = turn.output.get(timeout=0.1)
                except queue.Empty:
                    continue
                if turn.cancelled.is_set():
                    break
                yield event
                if event["type"] in ("done", "error", "cancelled"):
                    return
            yield {"type": "cancelled", "id": request["id"], "requestId": request["id"],
                   "workerGeneration": turn.generation}
        finally:
            # A generator may be closed after the next turn has already begun.
            with self.active_lock:
                if not turn.done.is_set():
                    self._cancel_turn(turn)

    def _cancel_turn(self, turn):
        if turn.cancelled.is_set():
            return
        turn.cancelled.set()
        if self.active is turn and turn.generation == self.generation:
            try:
                self._send({"op": "cancel", "id": turn.request["id"]})
            except (OSError, RuntimeError):
                pass

    def cancel(self, wait_timeout=10, *, request_id=None, generation=None, legacy_only=False):
        with self.active_lock:
            turn = self.turns.get(request_id) if request_id is not None else self.active
            if (turn is None or (generation is not None and generation != turn.generation)
                    or (legacy_only and not turn.request.get("legacy"))):
                return {"cancelled": False, "active": False}
            self._cancel_turn(turn)
        finished = turn.done.wait(timeout=wait_timeout)
        return {"cancelled": finished, "active": not finished, "request_id": turn.request["id"],
                "workerGeneration": turn.generation}

    def close(self, wait=True, *, restartable=False):
        """Stop active and queued work without waiting for a model load on app shutdown."""
        with self.close_lock:
            with self.active_lock:
                if self.stopping:
                    return
                self.stopping = True
                self.epoch += 1
                turns = list(self.turns.values())
                for turn in turns:
                    self._cancel_turn(turn)
                    if turn.future.cancel():
                        # A queued generation will never run its finally block.
                        self.turns.pop(turn.request["id"], None)
                        turn.done.set()
                for job in list(self.jobs):
                    job.cancel()
            if not restartable:
                self.dispatcher.shutdown(wait=False, cancel_futures=True)
            self._stop_worker(turns, wait)
            if restartable:
                with self.active_lock:
                    self.stopping = False

    def _stop_worker(self, turns, wait):
        if wait:
            # Queued turns are already done. Only the executor's current
            # turn can still be draining the worker's cancellation reply.
            for turn in turns:
                turn.done.wait(timeout=10)
        if not self.lock.acquire(timeout=10 if wait else 0.5):
            self._retire_worker()
            return
        try:
            if self.process and self.process.poll() is None:
                try:
                    self._send({"op": "shutdown"})
                    self.process.wait(timeout=10 if wait else 2)
                except (OSError, RuntimeError, subprocess.TimeoutExpired):
                    pass
            self._retire_worker()
        finally:
            self.lock.release()
