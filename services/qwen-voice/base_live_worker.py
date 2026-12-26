#!/usr/bin/env python3
"""Stream text into local Qwen Base or CustomVoice synthesis."""

import base64
import gc
import json
import os
import secrets
import subprocess
import sys
import threading
import time
import wave
from contextlib import contextmanager
from pathlib import Path

HERE = Path(__file__).resolve().parent
os.environ.setdefault("HF_HOME", str(HERE / "hf-cache"))

import numpy as np
from mlx_audio.tts.utils import load_model

from live_control import BUILTIN_SPEAKERS, read_custom_voices, write_event
from sentence_buffer import SentenceBuffer


BASE_MODEL = "mlx-community/Qwen3-TTS-12Hz-1.7B-Base-4bit"
CUSTOM_MODEL = "mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-4bit"
CUSTOM_MANIFEST = HERE / "output/base-live/custom-voices.json"
CUSTOM_DIR = HERE / "output/base-live/custom-voices"


OUTPUT_LOCK = threading.Lock()


def emit(kind, **fields):
    # Never let control messages interleave with a binary payload.
    with OUTPUT_LOCK:
        write_event(sys.__stdout__.buffer, {"type": kind, **fields})


class CancelledRun(Exception):
    """Internal control flow for a browser-requested interruption."""


@contextmanager
def recording(enabled, sample_rate):
    if not enabled:
        yield None, ""
        return
    # Never use the caller's request identifier as a file name.
    path = HERE / "output/base-live" / f"{secrets.token_hex(8)}.wav"
    path.parent.mkdir(parents=True, exist_ok=True)
    staging = path.with_suffix(".tmp")
    try:
        with wave.open(str(staging), "wb") as writer:
            writer.setparams((1, 2, sample_rate, 0, "NONE", "not compressed"))
            yield writer, f"/audio/{path.name}"
        staging.replace(path)
    finally:
        staging.unlink(missing_ok=True)


def turn_fields(request):
    return {"requestId": request["id"], "workerGeneration": request.get("workerGeneration")}


class Pipeline:
    def __init__(self):
        self.state = "unloaded"
        self.model = None
        self.model_kind = None
        self.target = None
        self.reference = None
        self.reference_text = None
        self.reference_version = None
        self.state_lock = threading.Lock()
        self.run_thread = None
        self.cancel_event = None
        self.active_id = None
        self.active_generation = None
        self.active_reply_process = None
        emit("ready", state=self.state, ready=False)  # Transport only.

    def _reset(self, state):
        self.target = self.reference = self.reference_text = self.reference_version = None
        self.model = self.model_kind = None
        self.state = state
        gc.collect()
        if "mlx.core" in sys.modules:
            sys.modules["mlx.core"].clear_cache()

    def _usable(self, kind, target, version):
        method = "generate_custom_voice" if kind == "custom" else "generate"
        return (self.state == "ready" and self.target == target and self.model_kind == kind
                and self.model is not None and callable(getattr(self.model, method, None))
                and getattr(self.model, "sample_rate", 0) > 0 and self.reference_version == version)

    def prepare(self, target, steps, generation=None):
        with self.state_lock:
            if self.run_thread and self.run_thread.is_alive():
                raise RuntimeError("请先打断当前回答")
        try:
            self._prepare(target, steps, generation)
        except Exception:
            self._reset("failed")
            raise

    def _prepare(self, target, steps, generation):
        started = time.perf_counter()

        def transition(state):
            self.state = state
            emit("model_state", state=state, target=target, workerGeneration=generation)

        kind = "custom" if target in BUILTIN_SPEAKERS else "base"
        reference = reference_text = version = None
        if steps != 0:
            raise ValueError("请选择有效音色")
        if kind == "base":
            custom = read_custom_voices(CUSTOM_MANIFEST, CUSTOM_DIR)
            if target not in custom:
                raise ValueError("请选择有效音色")
            reference = CUSTOM_DIR / f"{target}.wav"
            reference_text = custom[target]["source_text"]
            stat = reference.stat()
            version = (stat.st_ino, stat.st_mtime_ns, stat.st_size, reference_text)

        reused = self._usable(kind, target, version)
        load_ms = warmup_ms = first_chunk_ms = 0
        if not reused:
            self.target = None
            if kind != self.model_kind or self.model is None:
                if self.model is not None:
                    transition("evicting")
                    self._reset("unloaded")
                transition("loading")
                load_start = time.perf_counter()
                self.model = load_model(CUSTOM_MODEL if kind == "custom" else BASE_MODEL)
                load_ms = round((time.perf_counter() - load_start) * 1000, 2)
                self.model_kind = kind
            transition("warming")
            if getattr(self.model, "sample_rate", 0) <= 0:
                raise RuntimeError("Qwen 模型采样率无效")
            warm_start = time.perf_counter()
            options = dict(text="你好。", max_tokens=160, stream=True, streaming_interval=0.32)
            results = (self.model.generate_custom_voice(
                speaker=BUILTIN_SPEAKERS[target], language="auto", **options)
                if kind == "custom" else self.model.generate(
                    lang_code="auto", ref_audio=str(reference), ref_text=reference_text, **options))
            first_chunk_ms = None
            for result in results:
                # Materialize lazy MLX output. A generator returning no samples
                # or only silence does not demonstrate a usable model.
                chunk = np.asarray(result.audio, dtype=np.float32)
                if chunk.size and not np.isfinite(chunk).all():
                    raise RuntimeError("Qwen 预热产生无效音频")
                if first_chunk_ms is None and np.any(chunk):
                    first_chunk_ms = round((time.perf_counter() - warm_start) * 1000, 2)
            if first_chunk_ms is None:
                raise RuntimeError("Qwen 预热未产生有效音频")
            warmup_ms = round((time.perf_counter() - warm_start) * 1000, 2)
            self.target = target
            self.reference = reference
            self.reference_text = reference_text
            self.reference_version = version
            self.state = "ready"

        emit("prepared", state=self.state, ready=True, target=target, modelKind=kind,
             steps=0, reused=reused, model_load_ms=load_ms, warmup_ms=warmup_ms,
             warmup_s=round(warmup_ms / 1000, 3), warmup_first_chunk_ms=first_chunk_ms,
             prepare_ms=round((time.perf_counter() - started) * 1000, 2),
             workerGeneration=generation)

    def start(self, request):
        with self.state_lock:
            if self.run_thread and self.run_thread.is_alive():
                raise RuntimeError("已有回答正在生成")
            kind = "custom" if request["target"] in BUILTIN_SPEAKERS else "base"
            if not self._usable(kind, request["target"], self.reference_version):
                raise RuntimeError("请先预热所选音色")
            self.state = "running"
            cancel_event = threading.Event()
            self.cancel_event = cancel_event
            self.active_id = request["id"]
            self.active_generation = request.get("workerGeneration")
            self.run_thread = threading.Thread(
                target=self._run_guarded, args=(request, cancel_event), daemon=True)
            self.run_thread.start()

    def _run_guarded(self, request, cancel_event):
        terminal = None
        try:
            terminal = ("done", self.run(request, cancel_event))
        except CancelledRun:
            terminal = ("cancelled", {"id": request["id"]})
        except Exception as exc:
            if cancel_event.is_set():
                terminal = ("cancelled", {"id": request["id"]})
            else:
                terminal = ("error", {"message": f"{type(exc).__name__}: {exc}"})
        finally:
            if terminal and terminal[0] == "error":
                self._reset("failed")
            else:
                self.state = "ready"
            with self.state_lock:
                if self.active_id == request["id"]:
                    self.active_id = None
                    self.active_generation = None
                    self.cancel_event = None
                    self.active_reply_process = None
                    self.run_thread = None
        # A terminal event is emitted only after the worker has marked the turn
        # inactive, so the browser can safely begin the next turn immediately.
        emit(terminal[0], **turn_fields(request), **terminal[1])

    def cancel(self, request_id=None, generation=None):
        with self.state_lock:
            if (not self.cancel_event or
                    (request_id is not None and request_id != self.active_id) or
                    (generation is not None and generation != self.active_generation)):
                return False
            self.cancel_event.set()
            reply_process = self.active_reply_process
        # The Ollama stream is isolated so a cold request that has not yielded
        # its first byte can still be terminated immediately.
        if reply_process and reply_process.poll() is None:
            try:
                reply_process.terminate()
            except ProcessLookupError:
                pass
        return True

    def _reply_fragments(self, question, cancel_event):
        process = subprocess.Popen(
            [sys.executable, str(HERE / "ollama_reply_worker.py")],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, bufsize=1,
        )
        with self.state_lock:
            self.active_reply_process = process
            cancelled = cancel_event.is_set()
        if cancelled:
            process.terminate()
        try:
            process.stdin.write(json.dumps({"question": question}, ensure_ascii=False) + "\n")
            process.stdin.close()
            for line in process.stdout:
                self._check_cancelled(cancel_event)
                item = json.loads(line)
                if item.get("delta"):
                    yield item["delta"]
                if item.get("error"):
                    raise RuntimeError(item["error"])
            self._check_cancelled(cancel_event)
            return_code = process.wait(timeout=2)
            if return_code:
                detail = process.stderr.read().strip()[-300:]
                raise RuntimeError(detail or "本地文字模型请求失败")
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    process.kill()
            with self.state_lock:
                if self.active_reply_process is process:
                    self.active_reply_process = None

    @staticmethod
    def _check_cancelled(cancel_event):
        if cancel_event.is_set():
            raise CancelledRun()

    def run(self, request, cancel_event):
        if request["target"] != self.target or request["steps"] != 0:
            raise RuntimeError("请先预热所选音色")
        with recording(request.get("record") is True, self.model.sample_rate) as (writer, url):
            result = self._synthesize(request, cancel_event, writer)
            return {**result, "recording": url}

    def _synthesize(self, request, cancel_event, writer):
        started = time.perf_counter()
        first_sentence_s = None
        first_audio_s = None
        full_text = ""
        samples = blocks = 0
        pcm16 = request.get("audioFormat") == "pcm16"
        fields = turn_fields(request)
        sentence_count = 0

        def speak(sentence):
            nonlocal first_sentence_s, first_audio_s, sentence_count, samples, blocks
            self._check_cancelled(cancel_event)
            sentence_count += 1
            if first_sentence_s is None:
                first_sentence_s = round(time.perf_counter() - started, 3)
            emit("sentence", text=sentence, **fields)
            results = (self.model.generate_custom_voice(
                text=sentence, speaker=BUILTIN_SPEAKERS[request["target"]],
                language="auto", max_tokens=2048, stream=True, streaming_interval=0.32)
                if request["target"] in BUILTIN_SPEAKERS else self.model.generate(
                    text=sentence, lang_code="auto",
                    ref_audio=str(self.reference), ref_text=self.reference_text,
                    max_tokens=2048, stream=True, streaming_interval=0.32))
            for result in results:
                self._check_cancelled(cancel_event)
                chunk = np.asarray(result.audio, dtype=np.float32).reshape(-1)
                if not len(chunk) or not np.isfinite(chunk).all():
                    continue
                if first_audio_s is None:
                    first_audio_s = round(time.perf_counter() - started, 3)
                samples += len(chunk)
                blocks += 1
                if pcm16 or writer is not None:
                    encoded = (np.clip(chunk, -1, 1) * 32767).astype("<i2").tobytes()
                    if writer is not None:
                        writer.writeframesraw(encoded)
                if not pcm16:
                    encoded = chunk.astype("<f4", copy=False).tobytes()
                emit("audio", pcm=encoded if request.get("binary") and pcm16 else base64.b64encode(encoded).decode(),
                     audioFormat="pcm16" if pcm16 else "float32",
                     samples=len(chunk), sample_rate=self.model.sample_rate, **fields)

        if request["mode"] == "direct":
            self._check_cancelled(cancel_event)
            full_text = request["text"]
            emit("text", delta=full_text, **fields)
            speak(full_text)
        else:
            buffer = SentenceBuffer()
            fragments = self._reply_fragments(request["text"], cancel_event)
            try:
                for delta in fragments:
                    self._check_cancelled(cancel_event)
                    full_text += delta
                    emit("text", delta=delta, **fields)
                    for sentence in buffer.feed(delta):
                        speak(sentence)
            finally:
                fragments.close()
            for sentence in buffer.feed("", final=True):
                speak(sentence)

        self._check_cancelled(cancel_event)
        if not samples:
            raise RuntimeError("Qwen Base 没有生成音频")
        return {"text": full_text, "first_sentence_s": first_sentence_s,
                "first_tts_chunk_s": first_audio_s,
                "audio_duration_s": round(samples / self.model.sample_rate, 3),
                "total_wall_s": round(time.perf_counter() - started, 3),
                "sentences": sentence_count, "blocks": blocks}


def main():
    # Reserve stdout for framed events, including during model loading.
    sys.stdout = sys.stderr
    pipeline = Pipeline()
    for line in sys.stdin:
        message = {}
        try:
            message = json.loads(line)
            if message["op"] == "prepare":
                pipeline.prepare(message["target"], message["steps"], message.get("workerGeneration"))
            elif message["op"] == "run":
                pipeline.start(message)
            elif message["op"] == "cancel":
                pipeline.cancel(message.get("id"), message.get("workerGeneration"))
            elif message["op"] == "shutdown":
                pipeline.cancel()
                break
        except Exception as exc:
            emit("error", message=f"{type(exc).__name__}: {exc}",
                 requestId=message.get("id"), workerGeneration=message.get("workerGeneration"))


if __name__ == "__main__":
    main()
