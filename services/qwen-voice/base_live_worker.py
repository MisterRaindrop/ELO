#!/usr/bin/env python3
"""Stream text into local Qwen Base or CustomVoice synthesis."""

import base64
import gc
import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
os.environ.setdefault("HF_HOME", str(HERE / "hf-cache"))

import numpy as np
from scipy.io import wavfile
from mlx_audio.tts.utils import load_model

from live_control import BUILTIN_SPEAKERS, read_custom_voices
from sentence_buffer import SentenceBuffer


BASE_MODEL = "mlx-community/Qwen3-TTS-12Hz-1.7B-Base-4bit"
CUSTOM_MODEL = "mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-4bit"
CUSTOM_MANIFEST = HERE / "output/base-live/custom-voices.json"
CUSTOM_DIR = HERE / "output/base-live/custom-voices"


def emit(kind, **fields):
    print(json.dumps({"type": kind, **fields}, ensure_ascii=False,
                     separators=(",", ":")), flush=True)


class CancelledRun(Exception):
    """Internal control flow for a browser-requested interruption."""


class Pipeline:
    def __init__(self):
        started = time.perf_counter()
        self.model = None
        self.model_kind = None
        self.target = None
        self.reference = None
        self.reference_text = None
        self.state_lock = threading.Lock()
        self.run_thread = None
        self.cancel_event = None
        self.active_id = None
        self.active_reply_process = None
        emit("ready", model_load_s=round(time.perf_counter() - started, 3))

    def prepare(self, target, steps):
        with self.state_lock:
            if self.run_thread and self.run_thread.is_alive():
                raise RuntimeError("请先打断当前回答")
        custom = read_custom_voices(CUSTOM_MANIFEST, CUSTOM_DIR)
        if (target not in BUILTIN_SPEAKERS and target not in custom) or steps != 0:
            raise ValueError("请选择有效音色")
        if self.target == target:
            emit("prepared", target=target, steps=0, reused=True, warmup_s=0)
            return
        kind = "custom" if target in BUILTIN_SPEAKERS else "base"
        if kind != self.model_kind:
            self.model = None
            gc.collect()
            self.model = load_model(CUSTOM_MODEL if kind == "custom" else BASE_MODEL)
            self.model_kind = kind
        started = time.perf_counter()
        if kind == "custom":
            reference = None
            reference_text = None
            for _ in self.model.generate_custom_voice(text="你好。", speaker=BUILTIN_SPEAKERS[target],
                                                       language="auto", max_tokens=160,
                                                       stream=True, streaming_interval=0.32):
                pass
        else:
            reference = CUSTOM_DIR / f"{target}.wav"
            if not reference.is_file():
                raise RuntimeError("参考声音文件缺失")
            reference_text = custom[target]["source_text"]
            for _ in self.model.generate(text="你好。", lang_code="auto",
                                         ref_audio=str(reference), ref_text=reference_text,
                                         max_tokens=160, stream=True, streaming_interval=0.32):
                pass
        self.target = target
        self.reference = reference
        self.reference_text = reference_text
        emit("prepared", target=target, steps=0, reused=False,
             warmup_s=round(time.perf_counter() - started, 3))

    def start(self, request):
        with self.state_lock:
            if self.run_thread and self.run_thread.is_alive():
                raise RuntimeError("已有回答正在生成")
            cancel_event = threading.Event()
            self.cancel_event = cancel_event
            self.active_id = request["id"]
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
            with self.state_lock:
                if self.active_id == request["id"]:
                    self.active_id = None
                    self.cancel_event = None
                    self.active_reply_process = None
                    self.run_thread = None
        # A terminal event is emitted only after the worker has marked the turn
        # inactive, so the browser can safely begin the next turn immediately.
        emit(terminal[0], **terminal[1])

    def cancel(self, request_id=None):
        with self.state_lock:
            if (not self.cancel_event or
                    (request_id and request_id != self.active_id)):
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
        started = time.perf_counter()
        first_sentence_s = None
        first_audio_s = None
        full_text = ""
        audio_chunks = []
        sentence_count = 0

        def speak(sentence):
            nonlocal first_sentence_s, first_audio_s, sentence_count
            self._check_cancelled(cancel_event)
            sentence_count += 1
            if first_sentence_s is None:
                first_sentence_s = round(time.perf_counter() - started, 3)
            emit("sentence", text=sentence)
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
                audio_chunks.append(chunk)
                emit("audio", pcm=base64.b64encode(chunk.astype("<f4").tobytes()).decode(),
                     samples=len(chunk), sample_rate=self.model.sample_rate)

        if request["mode"] == "direct":
            self._check_cancelled(cancel_event)
            full_text = request["text"]
            emit("text", delta=full_text)
            speak(full_text)
        else:
            buffer = SentenceBuffer()
            fragments = self._reply_fragments(request["text"], cancel_event)
            try:
                for delta in fragments:
                    self._check_cancelled(cancel_event)
                    full_text += delta
                    emit("text", delta=delta)
                    for sentence in buffer.feed(delta):
                        speak(sentence)
            finally:
                fragments.close()
            for sentence in buffer.feed("", final=True):
                speak(sentence)

        self._check_cancelled(cancel_event)
        if not audio_chunks:
            raise RuntimeError("Qwen Base 没有生成音频")
        audio = np.concatenate(audio_chunks)
        recording = HERE / "output/base-live" / f"{request['id']}.wav"
        recording.parent.mkdir(parents=True, exist_ok=True)
        wavfile.write(recording, self.model.sample_rate,
                      np.int16(np.clip(audio, -1, 1) * 32767))
        return {"text": full_text, "first_sentence_s": first_sentence_s,
                "first_tts_chunk_s": first_audio_s,
                "audio_duration_s": round(len(audio) / self.model.sample_rate, 3),
                "total_wall_s": round(time.perf_counter() - started, 3),
                "sentences": sentence_count, "blocks": len(audio_chunks),
                "recording": f"/audio/{request['id']}.wav"}


def main():
    pipeline = Pipeline()
    for line in sys.stdin:
        try:
            message = json.loads(line)
            if message["op"] == "prepare":
                pipeline.prepare(message["target"], message["steps"])
            elif message["op"] == "run":
                pipeline.start(message)
            elif message["op"] == "cancel":
                pipeline.cancel(message.get("id"))
            elif message["op"] == "shutdown":
                pipeline.cancel()
                break
        except Exception as exc:
            emit("error", message=f"{type(exc).__name__}: {exc}")


if __name__ == "__main__":
    main()
