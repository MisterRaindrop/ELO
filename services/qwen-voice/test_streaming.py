"""Streaming tests exercise the real controller and a model-free stdio worker."""

import base64
from concurrent.futures import ThreadPoolExecutor
import importlib.util
import io
import json
from http.server import ThreadingHTTPServer
from pathlib import Path
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
import urllib.request
from unittest.mock import patch
import wave

sys.path.insert(0, str(Path(__file__).resolve().parent))
import live_control
import base_live_server
from sentence_buffer import SentenceBuffer


class SentenceBufferTest(unittest.TestCase):
    def test_first_english_sentence_is_ready_before_a_second_sentence_or_eof(self):
        buffer = SentenceBuffer()
        self.assertEqual(buffer.feed("Latency was 17."), [])
        self.assertEqual(buffer.feed("25 ms."), [])
        self.assertEqual(buffer.feed(" Next"), ["Latency was 17.25 ms."])
        self.assertEqual(buffer.feed("", final=True), [" Next"])


    def test_incremental_and_whole_input_have_the_same_boundaries(self):
        text = "好。请回答！" + "甲" * 65 + "，" + "乙" * 36 + "。" + "丙" * 80 + "：" + "尾声"
        expected = ["好。请回答！", "甲" * 65 + "，", "乙" * 36 + "。", "丙" * 80 + "：", "尾声"]
        for stride in (1, 7, 100, len(text)):
            with self.subTest(stride=stride):
                buffer = SentenceBuffer()
                chunks = []
                for i in range(0, len(text), stride):
                    chunks.extend(buffer.feed(text[i:i + stride]))
                chunks.extend(buffer.feed("", final=True))
                self.assertEqual(chunks, expected)
                self.assertEqual(buffer.emitted_count, len(expected))
                self.assertEqual(buffer.pending, "")
                self.assertEqual(buffer.feed("    ", final=True), [])

    def test_only_new_characters_are_counted_and_long_text_is_bounded(self):
        buffer = SentenceBuffer()
        for n in range(1, 101):
            self.assertEqual(buffer.feed("甲"), [])
            self.assertEqual(buffer._effective, n)
        self.assertEqual(buffer.feed("乙" * 121, final=True), ["甲" * 100, "乙" * 100, "乙" * 21])


WORKER = """
import json, sys

def emit(kind, **kw):
    print(json.dumps(dict(type=kind, **kw)), flush=True)

emit("ready")
for line in sys.stdin:
    request = json.loads(line)
    op = request["op"]
    generation = request["workerGeneration"]
    if op == "shutdown":
        break
    if op == "prepare":
        emit("prepared", target=request["target"], state="ready", ready=True, workerGeneration=generation)
    if op == "run":
        # Both stale events must be ignored by the reader.
        emit("done", requestId="unrelated", workerGeneration=generation)
        emit("done", requestId=request["id"], workerGeneration=generation - 1)
        for _ in range(12):
            emit("audio", requestId=request["id"], workerGeneration=generation)
        if request["text"] == "finish":
            emit("done", requestId=request["id"], workerGeneration=generation)
    if op == "cancel":
        emit("cancelled", requestId=request["id"], workerGeneration=generation)
"""


class ControllerTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        (root / "worker.py").write_text(WORKER)
        here = patch.object(live_control, "HERE", root)
        here.start()
        self.addCleanup(here.stop)
        self.controller = live_control.LiveController(worker_script="worker.py")
        self.addCleanup(self.controller.dispatcher.shutdown)
        self.addCleanup(self.controller.close)

    def run_turn(self, request_id, text="hold"):
        stream = self.controller.run(dict(id=request_id, text=text, mode="direct", target="vivian", steps=0))
        self.addCleanup(stream.close)
        return stream

    def test_suspended_sse_does_not_hold_lock_or_cancel_next_turn(self):
        first = self.run_turn("one")
        event = next(first)
        self.assertEqual(event["type"], "audio")
        generation = event["workerGeneration"]
        self.assertTrue(self.controller.lock.acquire(blocking=False))
        self.controller.lock.release()
        self.assertGreater(self.controller.active.output.maxsize, 0)
        self.assertFalse(self.controller.cancel(request_id="one", generation=generation - 1)["cancelled"])
        self.assertTrue(self.controller.cancel(request_id="one", generation=generation)["cancelled"])
        second = self.run_turn("two")
        self.assertEqual(next(second)["requestId"], "two")
        first.close()
        self.assertFalse(self.controller.cancel(request_id="one")["cancelled"])
        self.assertFalse(self.controller.active.cancelled.is_set())
        self.assertTrue(self.controller.cancel(request_id="two")["cancelled"])
        self.assertEqual([event["type"] for event in second], ["cancelled"])

    def test_disconnect_stops_old_worker_output_and_next_run_can_finish(self):
        first = self.run_turn("disconnect")
        next(first)
        first.close()
        events = list(self.run_turn("next", "finish"))
        self.assertEqual([event["type"] for event in events], ["audio"] * 12 + ["done"])
        self.assertTrue(all(event["requestId"] == "next" for event in events))

    def test_shutdown_cancels_queued_prepare_release_and_turn_before_killing_worker(self):
        controller = self.controller
        controller.prepare("vivian", 0)
        generation = controller.generation
        waiting = threading.Event()
        read_event = controller._next

        def blocked_prepare(*args, **kwargs):
            waiting.set()
            return read_event(*args, **kwargs)

        # No command reaches the worker, so the first prepare holds the model
        # lock waiting for a reply until close() interrupts its read.
        with ThreadPoolExecutor(max_workers=4) as callers, \
                patch.object(controller, "_send"), \
                patch.object(controller, "_next", side_effect=blocked_prepare):
            active = callers.submit(controller.prepare, "vivian", 0)
            self.assertTrue(waiting.wait(2))
            queued = callers.submit(controller.prepare, "ryan", 0)
            release = callers.submit(controller.release)
            turn = callers.submit(list, self.run_turn("queued"))
            deadline = time.monotonic() + 2
            while len(controller.jobs) < 4 and time.monotonic() < deadline:
                time.sleep(0.01)
            count = len(controller.jobs)
            controller.close(wait=False)
            self.assertEqual(count, 4)
            for job in (active, queued, release):
                with self.assertRaises(RuntimeError):
                    job.result(timeout=2)
            self.assertEqual([event["type"] for event in turn.result(timeout=2)], ["cancelled"])
        controller.dispatcher.shutdown()
        self.assertEqual(controller.turns, {})
        self.assertEqual(controller.jobs, set())
        self.assertIsNone(controller.process)
        self.assertEqual(controller.generation, generation)
        with self.assertRaises(RuntimeError):
            controller.prepare("vivian", 0)
        with self.assertRaises(RuntimeError):
            controller.release()
        with self.assertRaises(RuntimeError):
            next(self.run_turn("after-close"))

    def test_restartable_stop_rejects_previous_epoch_even_if_already_running(self):
        controller = self.controller
        started = threading.Event()
        original = controller._prepare

        def delayed(epoch, target, steps):
            started.set()
            return original(epoch, target, steps)

        with controller.lock:
            running = controller._submit(delayed, "ryan", 0)
            self.assertTrue(started.wait(2))
            queued = controller._submit(original, "serena", 0)
            controller.close(wait=False, restartable=True)
            self.assertTrue(queued.cancelled())
        with self.assertRaises(RuntimeError):
            running.result(timeout=2)
        self.assertEqual(controller.generation, 0)
        self.assertTrue(controller.prepare("vivian", 0)["ready"])
        self.assertEqual(controller.generation, 1)

    def test_http_cancel_is_scoped_to_tagged_or_legacy_caller(self):
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        server = ThreadingHTTPServer(("127.0.0.1", 0), base_live_server.Handler)
        self.addCleanup(server.server_close)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        root = f"http://127.0.0.1:{server.server_address[1]}"

        def post(endpoint, data=None):
            body = json.dumps(data).encode() if data is not None else b""
            return opener.open(root + endpoint, data=body, timeout=5)

        def cancel(data=None):
            with post("/api/cancel", data) as response:
                return json.load(response)["cancelled"]

        with patch.object(base_live_server, "LIVE", self.controller), patch.object(base_live_server, "TOKEN", ""):
            request = {"mode": "direct", "text": "hold", "target": "vivian"}
            with post("/api/run", dict(request, requestId="tagged")) as stream:
                event = json.loads(stream.readline().removeprefix(b"data: "))
                self.assertEqual(event["requestId"], "tagged")
                self.assertFalse(cancel())
                self.assertFalse(cancel({"requestId": "old"}))
                self.assertTrue(cancel({"requestId": "tagged", "workerGeneration": event["workerGeneration"]}))
                self.assertIn(b'"cancelled"', stream.read())
            with post("/api/run", request) as stream:
                self.assertIn(b'"audio"', stream.readline())
                self.assertTrue(cancel())
                self.assertIn(b'"cancelled"', stream.read())
            generation = self.controller.generation
            with post("/api/stop") as response:
                self.assertTrue(json.load(response)["stopped"])
            self.assertIsNone(self.controller.process)
            with post("/api/prepare", {"target": "vivian"}) as response:
                self.assertTrue(json.load(response)["ready"])
            self.assertGreater(self.controller.generation, generation)

    def test_timeout_replaces_worker_generation_and_old_queue(self):
        self.controller.prepare("vivian", 0)
        old_events = self.controller.events
        generation = self.controller.generation
        with self.assertRaises(TimeoutError):
            self.controller._next(timeout=0.01)
        self.assertIsNone(self.controller.current)
        self.assertIsNone(self.controller.process)
        stream = self.run_turn("restarted")
        self.assertGreater(next(stream)["workerGeneration"], generation)
        self.assertIsNot(self.controller.events, old_events)
        self.assertTrue(self.controller.cancel()["cancelled"])

    def test_revalidates_worker_even_if_cached_target_matches(self):
        self.controller.prepare("vivian", 0)
        self.assertTrue(self.controller.health()["ready"])
        with patch.object(self.controller, "_next", return_value={
                "type": "prepared", "target": "vivian", "state": "warming", "ready": False}):
            with self.assertRaisesRegex(RuntimeError, "预热未完成"):
                self.controller.prepare("vivian", 0)
        self.assertIsNone(self.controller.current)
        self.assertEqual(self.controller.health()["state"], "failed")

    def test_reclaim_preserves_active_turn_and_reloads_after_warning_or_critical_pressure(self):
        with patch.object(base_live_server, "LIVE", self.controller), \
                patch.object(base_live_server, "memory_pressure", return_value=4) as pressure:
            stream = self.run_turn("active")
            generation = next(stream)["workerGeneration"]
            self.assertEqual(self.controller.health()["state"], "running")
            self.assertFalse(base_live_server.reclaim_idle())
            self.assertTrue(self.controller.cancel(request_id="active")["cancelled"])
            self.assertTrue(base_live_server.reclaim_idle())
            self.assertIsNone(self.controller.process)
            self.assertEqual(self.controller.health()["state"], "unloaded")
            self.controller.prepare("vivian", 0)
            self.assertGreater(self.controller.generation, generation)
            pressure.return_value = 2
            self.assertFalse(base_live_server.reclaim_idle())
            self.controller.last_used = time.monotonic() - 31
            self.assertTrue(base_live_server.reclaim_idle())
            self.controller.prepare("vivian", 0)
            pressure.return_value = 1
            self.assertFalse(base_live_server.reclaim_idle())
            self.controller.last_used = time.monotonic() - 301
            self.assertTrue(base_live_server.reclaim_idle())

    def test_health_does_not_mark_a_dead_worker_ready(self):
        self.controller.prepare("vivian", 0)
        self.controller.process.terminate()
        self.controller.process.wait(timeout=3)
        self.assertFalse(self.controller.health()["ready"])
        self.assertEqual(self.controller.health()["state"], "failed")

    def test_binary_framing_is_length_delimited_and_detects_truncation(self):
        pcm = b'\x00\n\xff\n{}'
        event = dict(type="audio", audioFormat="pcm16", pcm=pcm)
        wire = io.BytesIO()
        live_control.write_event(wire, event)
        with self.assertRaises(EOFError):
            list(live_control.read_events(io.BytesIO(wire.getvalue()[:-1])))
        live_control.write_event(wire, {"type": "done"})
        wire.seek(0)
        self.assertEqual(list(live_control.read_events(wire)), [event, {"type": "done"}])
        for size in (0, -2, 3, live_control.MAX_PCM_BYTES + 2, True):
            header = dict(type="audio", audioFormat="pcm16", pcmBytes=size)
            with self.subTest(size=size), self.assertRaises(ValueError):
                list(live_control.read_events(io.BytesIO(json.dumps(header).encode())))


@unittest.skipUnless(importlib.util.find_spec("numpy"), "numpy required to exercise the synthesis worker")
class WorkerTest(unittest.TestCase):
    def setUp(self):
        import numpy as np
        with patch.dict(sys.modules, {"mlx_audio.tts.utils": SimpleNamespace(load_model=None)}):
            import base_live_worker
        self.worker = base_live_worker
        self.events = []
        emit = patch.object(self.worker, "emit", side_effect=lambda kind, **kw: self.events.append((kind, kw)))
        emit.start()
        self.addCleanup(emit.stop)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        here = patch.object(self.worker, "HERE", self.root)
        here.start()
        self.addCleanup(here.stop)
        self.pipeline = self.worker.Pipeline()
        self.pipeline.target = "vivian"
        result = SimpleNamespace(audio=np.linspace(-1, 1, 240, dtype=np.float32))
        self.pipeline.model = SimpleNamespace(sample_rate=24000, generate_custom_voice=lambda **_: [result, result])
        self.request = dict(target="vivian", mode="direct", text="你好", steps=0, id="hello", workerGeneration=5)

    def test_failed_switch_evicts_old_target_and_requires_actual_reload(self):
        model = self.pipeline.model
        pipeline = self.worker.Pipeline()
        self.assertFalse(self.events[-1][1]["ready"])
        self.assertNotIn("model_load_s", self.events[-1][1])
        imported = "custom_1234567890abcdef"
        (self.root / f"{imported}.wav").write_bytes(b"stub")
        with patch.object(self.worker, "CUSTOM_DIR", self.root), \
                patch.object(self.worker, "read_custom_voices", return_value={imported: {"source_text": "你好"}}), \
                patch.object(self.worker, "load_model", side_effect=[model, RuntimeError("load failed"), model]) as load:
            pipeline.prepare("vivian", 0, 7)
            self.assertEqual([fields["state"] for kind, fields in self.events if kind == "model_state"],
                             ["loading", "warming"])
            prepared = self.events[-1][1]
            self.assertTrue(prepared["ready"])
            self.assertLessEqual(prepared["warmup_first_chunk_ms"], prepared["warmup_ms"])
            self.assertLessEqual(prepared["model_load_ms"], prepared["prepare_ms"])
            pipeline.prepare("vivian", 0, 7)
            self.assertTrue(self.events[-1][1]["reused"])
            with self.assertRaisesRegex(RuntimeError, "load failed"):
                pipeline.prepare(imported, 0, 7)
            self.assertEqual(pipeline.state, "failed")
            self.assertIsNone(pipeline.model)
            self.assertIsNone(pipeline.target)
            self.assertIsNone(pipeline.model_kind)
            pipeline.prepare("vivian", 0, 7)
            self.assertFalse(self.events[-1][1]["reused"])
            self.assertEqual(load.call_count, 3)

    def test_empty_silent_and_nonfinite_warmup_cannot_become_ready(self):
        for audio in (None, [], [0.0], [float("nan")]):
            chunks = [SimpleNamespace(audio=audio)] if audio is not None else []
            model = SimpleNamespace(sample_rate=24000, generate_custom_voice=lambda **_: chunks)
            with self.subTest(audio=audio), patch.object(self.worker, "load_model", return_value=model):
                with self.assertRaisesRegex(RuntimeError, "预热"):
                    self.pipeline.prepare("vivian", 0)
                self.assertEqual(self.pipeline.state, "failed")
                self.assertIsNone(self.pipeline.model)
                self.assertIsNone(self.pipeline.target)

    def test_binary_synthesis_never_base64_encodes(self):
        with patch("base64.b64encode", side_effect=AssertionError("binary path")):
            self.pipeline.run(dict(self.request, binary=True, audioFormat="pcm16"), threading.Event())
        audio = [event for kind, event in self.events if kind == "audio"]
        self.assertEqual(len(audio[0]["pcm"]), 480)
        self.assertIsInstance(audio[0]["pcm"], bytes)

    def test_default_never_writes_or_joins_audio_and_keeps_float32(self):
        with patch("numpy.concatenate", side_effect=AssertionError("must not concatenate")):
            result = self.pipeline.run(self.request, threading.Event())
        self.assertEqual(result["recording"], "")
        self.assertEqual(result["audio_duration_s"], 0.02)
        self.assertEqual(result["blocks"], 2)
        self.assertEqual(list(self.root.iterdir()), [])
        audio = [event for kind, event in self.events if kind == "audio"]
        self.assertEqual(len(base64.b64decode(audio[0]["pcm"])), 240 * 4)
        self.assertEqual(audio[0]["requestId"], "hello")
        self.assertEqual(audio[0]["workerGeneration"], 5)

    def test_recording_is_opt_in_and_matches_pcm16_stream(self):
        result = self.pipeline.run(dict(self.request, record=True, audioFormat="pcm16"), threading.Event())
        path = self.root / "output/base-live" / Path(result["recording"]).name
        pcm = b"".join(base64.b64decode(event["pcm"]) for kind, event in self.events if kind == "audio")
        with wave.open(str(path), "rb") as recording:
            self.assertEqual(recording.getnframes(), 480)
            self.assertEqual(recording.readframes(480), pcm)
        self.assertEqual(len(pcm), 480 * 2)

    def test_worker_rejects_wrong_generation_and_cleans_cancelled_recording(self):
        self.pipeline.active_id = "hello"
        self.pipeline.active_generation = 5
        self.pipeline.cancel_event = threading.Event()
        self.assertFalse(self.pipeline.cancel("hello", 4))
        self.assertFalse(self.pipeline.cancel("wrong", 5))
        self.assertTrue(self.pipeline.cancel("hello", 5))
        with self.assertRaises(self.worker.CancelledRun):
            self.pipeline.run(dict(self.request, record=True), self.pipeline.cancel_event)
        self.assertEqual(list((self.root / "output/base-live").iterdir()), [])
