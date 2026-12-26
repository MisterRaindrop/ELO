import asyncio
import base64
import json
from http.server import ThreadingHTTPServer
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import numpy as np
from livekit import rtc
from livekit.agents import stt
from livekit.agents.vad import VADEvent, VADEventType

from agent import (MLXWhisperSTT, MoshiVoiceAgent, PARTIAL_SAMPLES, PCM_STREAM, _RollingTranscript,
                   _speech_chunks, _speech_phrases, normalize_voice)


class VoiceSelectionTest(unittest.TestCase):
    def test_speech_chunks_hard_limit_including_punctuation(self):
        for count in (219, 220, 221, 440, 441):
            text = "甲" * count + "。"
            chunks = _speech_chunks(text)
            self.assertEqual("".join(chunks), text)
            self.assertTrue(all(0 < len(chunk) <= 220 for chunk in chunks))
        self.assertEqual(_speech_chunks("甲乙", 1), ["甲", "乙"])
        with self.assertRaises(ValueError):
            _speech_chunks("甲", 0)

    def test_overlapping_windows_revise_only_the_unconfirmed_tail(self):
        transcript = _RollingTranscript()
        self.assertEqual(transcript.update("今天我们去公", 0), "今天我们去公")
        self.assertEqual(transcript.update("今天我们去学校", 0), "今天我们去学校")
        self.assertEqual(transcript.stable, "今天我们去")
        self.assertEqual(transcript.update("我们去学校上课", 16000), "今天我们去学校上课")
        self.assertEqual(transcript.update("去学校上课。", 32000), "今天我们去学校上课。")

    def test_recognition_can_retract_a_repeated_prefix_inside_the_window(self):
        for previous, revised, agreed in [
            ("可以上线", "不可以上线，因为有风险", ""),
            ("这个个功能", "这个功能", "这个"),
            ("可以，上线", "可以上线。", "可以"),
            ("再试一次再试一次", "再试一次", "再试一次"),
        ]:
            with self.subTest(previous=previous):
                transcript = _RollingTranscript()
                transcript.update(previous, 0)
                transcript.update(previous, 0)
                self.assertEqual(transcript.update(revised, 0), revised)
                self.assertEqual(transcript.stable, agreed)
                self.assertEqual(transcript.update(revised, 0), revised)
                self.assertEqual(transcript.stable, revised)

    def test_revising_the_current_window_preserves_earlier_audio(self):
        for start in (16000, 32000):
            with self.subTest(start=start):
                transcript = _RollingTranscript()
                transcript.update("根据结果可以上线", 0)
                transcript.update("可以上线", 16000)
                self.assertEqual(transcript.update("不可以上线", start), "根据结果不可以上线")

    def test_normalizes_obsolete_presets_and_keeps_available_voices(self):
        self.assertEqual(normalize_voice("obsolete-preset"), "vivian")
        for voice in ("serena", "ryan", "aiden", "custom_0123456789abcdef"):
            with self.subTest(voice=voice):
                self.assertEqual(normalize_voice(voice), voice)


class QwenVoiceCatalogTest(unittest.IsolatedAsyncioTestCase):
    async def test_preparation_rejects_unready_or_malformed_worker_responses_without_caching(self):
        agent = object.__new__(MoshiVoiceAgent)
        catalog, preparation = MagicMock(), MagicMock()
        catalog.__aenter__.return_value = SimpleNamespace(
            raise_for_status=MagicMock(),
            json=AsyncMock(return_value={"defaultVoice": "vivian", "voices": [{"id": "vivian"}, {"id": "aiden"}]}),
        )
        result = AsyncMock(side_effect=[
            {}, {"target": "vivian", "ready": False}, {"target": "vivian", "state": "loading"},
            {"target": "aiden", "state": "ready", "ready": True},
            {"target": "vivian", "state": "ready", "ready": True},
        ])
        preparation.__aenter__.return_value = SimpleNamespace(status=200, json=result)
        agent._session = MagicMock(return_value=SimpleNamespace(
            get=MagicMock(return_value=catalog), post=MagicMock(return_value=preparation)))
        for _ in range(4):
            with self.assertRaisesRegex(RuntimeError, "预热未完成"):
                await agent._prepare_voice("vivian")
            self.assertIsNone(agent._prepared_voice)
        self.assertEqual(await agent._prepare_voice("vivian"), "vivian")

    async def test_prepares_the_active_services_default_for_an_unavailable_voice(self):
        agent = object.__new__(MoshiVoiceAgent)
        catalog = MagicMock()
        catalog.__aenter__.return_value = SimpleNamespace(
            raise_for_status=MagicMock(),
            json=AsyncMock(return_value={"defaultVoice": "vivian", "voices": [{"id": "vivian"}]}),
        )
        preparation = MagicMock()
        preparation.__aenter__.return_value = SimpleNamespace(
            status=200, json=AsyncMock(return_value={"target": "vivian"}),
        )
        session = SimpleNamespace(get=MagicMock(return_value=catalog), post=MagicMock(return_value=preparation))
        agent._session = MagicMock(return_value=session)
        self.assertEqual(await agent._prepare_voice("custom_0123456789abcdef"), "vivian")
        self.assertEqual(session.post.call_args.kwargs["json"], {"target": "vivian"})
        self.assertEqual(await agent._prepare_voice("custom_0123456789abcdef"), "vivian")
        session.get.assert_called_once()
        session.post.assert_called_once()
        await agent._prepare_voice("aiden")
        self.assertEqual(session.post.call_count, 2)

    async def test_prewarms_in_parallel_and_deduplicates_the_first_phrase(self):
        agent = object.__new__(MoshiVoiceAgent)
        agent._voice = "vivian"
        agent._http = None
        agent._load_voice = AsyncMock(return_value="vivian")
        await agent.on_enter()
        self.assertEqual(await agent._prepare_voice("vivian"), "vivian")
        await agent._prewarm_task
        agent._load_voice.assert_awaited_once_with("vivian")
        await agent.on_exit()

    async def test_pcm16_stream_uses_targeted_cancel_after_first_frame(self):
        agent = object.__new__(MoshiVoiceAgent)
        agent._ctx = SimpleNamespace(room=SimpleNamespace(local_participant=SimpleNamespace(set_attributes=AsyncMock())))
        agent._voice = "vivian"
        agent._prepare_voice = AsyncMock(return_value="vivian")
        samples = np.arange(480, dtype="<i2").tobytes()
        session = MagicMock()
        agent._session = MagicMock(return_value=session)

        async def events(_size):
            event = {"type": "audio", "workerGeneration": 17, "audioFormat": "pcm16", "sample_rate": 24000,
                     "pcm": base64.b64encode(samples).decode()}
            event["requestId"] = session.post.call_args.kwargs["json"]["requestId"]
            yield f"data: {json.dumps(event)}\n\n".encode()

        session.post.return_value.__aenter__.return_value = SimpleNamespace(
            status=200, content=SimpleNamespace(iter_chunked=events), read=AsyncMock())

        async def source():
            yield "测试。"

        stream = agent.tts_node(source(), None)
        frame = await stream.__anext__()
        self.assertEqual(bytes(frame.data), samples)
        request = session.post.call_args.kwargs["json"]
        self.assertFalse(request["record"])
        await stream.aclose()
        self.assertTrue(session.post.call_args.args[0].endswith("/api/cancel"))
        self.assertEqual(session.post.call_args.kwargs["json"],
                         {"requestId": request["requestId"], "workerGeneration": 17})


class FakeVADStream:
    def __init__(self) -> None:
        self.events: asyncio.Queue[VADEvent | None] = asyncio.Queue()
        self.frames: list[rtc.AudioFrame] = []
        self.ended = False

    def push_frame(self, frame: rtc.AudioFrame) -> None:
        self.frames.append(frame)
        event_type = VADEventType.START_OF_SPEECH if len(self.frames) == 1 else VADEventType.INFERENCE_DONE
        self.events.put_nowait(self.event(event_type, [frame]))

    def flush(self) -> None:
        if not self.ended:
            self.ended = True
            self.events.put_nowait(self.event(VADEventType.END_OF_SPEECH, self.frames))

    def end_input(self) -> None:
        self.flush()
        self.events.put_nowait(None)

    async def aclose(self) -> None:
        pass

    def event(self, kind: VADEventType, frames: list[rtc.AudioFrame]) -> VADEvent:
        return VADEvent(
            type=kind,
            samples_index=sum(frame.samples_per_channel for frame in self.frames),
            timestamp=0,
            speech_duration=2,
            silence_duration=0,
            frames=frames,
        )

    def __aiter__(self):
        return self

    async def __anext__(self) -> VADEvent:
        event = await self.events.get()
        if event is None:
            raise StopAsyncIteration
        return event


class FakeVAD:
    def stream(self) -> FakeVADStream:
        return FakeVADStream()


class WhisperStreamTest(unittest.IsolatedAsyncioTestCase):
    async def _end_during_correction(self, recognizer, started):
        clock = SimpleNamespace(monotonic=MagicMock(side_effect=range(100)), time=time.time)
        with patch("agent.time", clock):
            stream = recognizer.stream()
            self.addAsyncCleanup(stream.aclose)
            frame = rtc.AudioFrame(data=bytes(32_000), sample_rate=16_000,
                                   num_channels=1, samples_per_channel=16_000)
            stream.push_frame(frame)
            stream.push_frame(frame)
            await asyncio.wait_for(started.wait(), 1)
            stream.end_input()
            return [event async for event in stream]

    async def test_vad_end_reuses_matching_inflight_correction_without_emitting_late_interim(self):
        started = asyncio.Event()
        decoding_final = asyncio.Event()

        async def correct(text):
            started.set()
            await decoding_final.wait()
            return "DataFusion 的架构"

        async def decode(pcm, *, provisional=False):
            if not provisional:
                decoding_final.set()
                await asyncio.sleep(0)  # Let a cancelled interim waiter release its RPC.
            return "DataFuse 的架构"

        correction = AsyncMock(side_effect=correct)
        recognizer = MLXWhisperSTT(FakeVAD(), correct_transcript=correction)
        recognizer._transcribe = decode
        events = await self._end_during_correction(recognizer, started)
        self.assertEqual(correction.await_count, 1)
        self.assertEqual([(e.type, e.alternatives[0].text) for e in events if e.alternatives], [
            (stt.SpeechEventType.INTERIM_TRANSCRIPT, "DataFuse 的架构"),
            (stt.SpeechEventType.FINAL_TRANSCRIPT, "DataFusion 的架构"),
        ])
        self.assertEqual(recognizer._correction_waiters, {})

    async def test_vad_end_cancels_outdated_correction_when_full_decode_changes(self):
        started = asyncio.Event()
        cancelled = asyncio.Event()

        async def correct(text):
            if text == "临时":
                started.set()
                try:
                    await asyncio.Future()
                finally:
                    cancelled.set()
            # A serial correction backend cannot start the new request while
            # the obsolete one is still running.
            await cancelled.wait()
            return "最终纠错"

        recognizer = MLXWhisperSTT(FakeVAD(), correct_transcript=correct)
        recognizer._transcribe = AsyncMock(side_effect=["临时", "终稿"])
        events = await self._end_during_correction(recognizer, started)
        self.assertTrue(cancelled.is_set())
        self.assertEqual(events[-1].alternatives[0].text, "最终纠错")

    async def test_rolling_pcm_is_bounded_but_the_final_is_complete_and_shared_with_gate(self):
        gate = SimpleNamespace(enabled=True, enrolling=False, accept=AsyncMock(return_value=True))
        recognizer = MLXWhisperSTT(FakeVAD(), speaker_filter=gate)
        decoded = asyncio.Event()
        inputs = []

        async def decode(pcm, *, provisional=False):
            inputs.append((pcm, provisional))
            decoded.set()
            return "临时字幕" if provisional else "完整终稿"

        recognizer._transcribe = decode
        clock = SimpleNamespace(monotonic=MagicMock(side_effect=range(1000)), time=time.time)
        with patch("agent.time", clock):
            stream = recognizer.stream()
            for index in range(30):
                data = np.full(16_000, index, dtype=np.int16)
                stream.push_frame(rtc.AudioFrame(data=data.tobytes(), sample_rate=16_000,
                                                  num_channels=1, samples_per_channel=16_000))
                if index:
                    await asyncio.wait_for(decoded.wait(), timeout=1)
                    decoded.clear()
            stream.end_input()
            events = [event async for event in stream]
            await stream.aclose()
        self.assertEqual(events[-1].alternatives[0].text, "完整终稿")
        self.assertEqual(len(inputs), 30)
        self.assertTrue(all(partial and pcm.size <= PARTIAL_SAMPLES for pcm, partial in inputs[:-1]))
        self.assertEqual(inputs[-2][0][0], 24 / 32768)
        self.assertFalse(inputs[-1][1])
        self.assertEqual(inputs[-1][0].size, 30 * 16_000)
        for index, (pcm, _) in enumerate(inputs):
            self.assertIs(pcm, gate.accept.await_args_list[index].args[0])

    async def test_final_discards_pending_partial_and_does_not_overlap_running_mlx(self):
        recognizer = MLXWhisperSTT(FakeVAD())
        started, release = threading.Event(), threading.Event()
        calls = []

        def decode(pcm, **kwargs):
            calls.append(pcm.size)
            if pcm.size == 1:
                started.set()
                release.wait(timeout=2)
            return {"text": str(pcm.size)}

        with patch("agent.resolve_whisper_model", return_value="model"), patch("agent.mlx_whisper.transcribe", decode):
            running = asyncio.create_task(recognizer._transcribe(np.zeros(1), provisional=True))
            self.assertTrue(await asyncio.to_thread(started.wait, 1))
            old = asyncio.create_task(recognizer._transcribe(np.zeros(2), provisional=True))
            pending = asyncio.create_task(recognizer._transcribe(np.zeros(3), provisional=True))
            self.assertEqual(await old, "")
            running.cancel()
            await asyncio.gather(running, return_exceptions=True)
            final = asyncio.create_task(recognizer._transcribe(np.zeros(4)))
            self.assertEqual(await pending, "")
            self.assertEqual(calls, [1])
            release.set()
            self.assertEqual(await asyncio.wait_for(final, 1), "4")
        self.assertEqual(calls, [1, 4])

    async def test_correction_timeout_cancels_expired_rpc_and_removes_cache_entry(self):
        cancelled = asyncio.Event()

        async def correction(text):
            try:
                await asyncio.Event().wait()
            finally:
                cancelled.set()

        recognizer = MLXWhisperSTT(FakeVAD(), correct_transcript=correction)
        self.assertEqual(await recognizer.correct("原文", max_wait=0.01), "原文")
        await asyncio.wait_for(cancelled.wait(), 0.2)
        self.assertEqual(recognizer._corrections, {})

    async def test_slow_correction_does_not_block_final_and_reuses_inflight_work(self) -> None:
        release = asyncio.Event()
        async def correction(text):
            await release.wait()
            return "DataFusion 的架构"
        correct = AsyncMock(side_effect=correction)
        recognizer = MLXWhisperSTT(FakeVAD(), correct_transcript=correct)
        partial = asyncio.create_task(recognizer.correct("DataFuse 的架构"))
        await asyncio.sleep(0)
        final = await asyncio.wait_for(recognizer.correct("DataFuse 的架构", max_wait=0.03), 0.2)
        self.assertEqual(final, "DataFuse 的架构")
        self.assertEqual(correct.await_count, 1)
        release.set()
        self.assertEqual(await partial, "DataFusion 的架构")
        self.assertEqual(await recognizer.correct("DataFuse 的架构", max_wait=0.03), "DataFusion 的架构")
        self.assertEqual(correct.await_count, 1)
        recognizer.reset_corrections()

    async def test_verified_speaker_gets_interim_subtitles_before_end(self) -> None:
        gate = SimpleNamespace(enabled=True, enrolling=False, accept=AsyncMock(return_value=True))
        recognizer = MLXWhisperSTT(FakeVAD(), speaker_filter=gate)
        recognizer._transcribe = AsyncMock(side_effect=["正在说话", "完整一句"])
        frame = rtc.AudioFrame(data=np.zeros(16_000, dtype=np.int16).tobytes(), sample_rate=16_000,
                               num_channels=1, samples_per_channel=16_000)
        stream = recognizer.stream()
        stream.push_frame(frame)
        await asyncio.sleep(0.7)
        stream.push_frame(frame)
        await asyncio.sleep(0.05)
        stream.end_input()
        events = [event async for event in stream]
        await stream.aclose()
        self.assertEqual([event.alternatives[0].text for event in events if event.type == stt.SpeechEventType.INTERIM_TRANSCRIPT], ["正在说话"])
        self.assertEqual(gate.accept.await_count, 2)

    async def test_early_speech_is_available_before_full_answer_and_not_repeated(self) -> None:
        release = asyncio.Event()
        agent = object.__new__(MoshiVoiceAgent)
        async def rpc(**request):
            reply_id = json.loads(request["payload"])["replyId"]
            await agent.receive_speech(SimpleNamespace(caller_identity="renderer", payload=json.dumps({
                "replyId": reply_id, "speech": "先讲结论。", "voice": "vivian",
            })))
            await release.wait()
            return json.dumps({"text": "完整的屏幕结果", "speech": "先讲结论。"})
        agent._ctx = SimpleNamespace(room=SimpleNamespace(
            remote_participants={"renderer": SimpleNamespace(identity="renderer")},
            local_participant=SimpleNamespace(perform_rpc=rpc)))
        agent._voice = "vivian"
        agent._pending_speech = {}
        chat = MagicMock()
        chat.messages.return_value = []
        chunks = agent.llm_node(chat, [], None)
        self.assertEqual(await asyncio.wait_for(chunks.__anext__(), 0.2), "先讲结论。")
        release.set()
        self.assertEqual([item async for item in chunks], [])
        self.assertEqual(agent._pending_speech, {})

    async def test_tts_does_not_wait_for_end_of_backend_stream(self) -> None:
        release = asyncio.Event()
        async def source():
            yield "先讲结论。"
            await release.wait()
        phrases = _speech_phrases(source())
        self.assertEqual(await asyncio.wait_for(phrases.__anext__(), 0.2), "先讲结论。")
        release.set()
        self.assertEqual([item async for item in phrases], [])

    async def test_cancelled_turn_rejects_late_speech(self) -> None:
        agent = object.__new__(MoshiVoiceAgent)
        agent._ctx = SimpleNamespace(room=SimpleNamespace(
            remote_participants={"renderer": SimpleNamespace(identity="renderer")},
            local_participant=SimpleNamespace(perform_rpc=AsyncMock(side_effect=lambda **_: asyncio.sleep(10)))))
        # An absent turn ID is rejected, including after cancellation cleanup.
        agent._pending_speech = {}
        request = SimpleNamespace(caller_identity="renderer", payload=json.dumps({"replyId": "old", "speech": "旧回答"}))
        self.assertFalse(json.loads(await agent.receive_speech(request))["accepted"])
        request.caller_identity = "another-caller"
        with self.assertRaises(RuntimeError):
            await agent.receive_speech(request)

    async def test_only_spoken_reply_enters_tts_not_the_full_report(self) -> None:
        renderer = SimpleNamespace(identity="renderer")
        agent = object.__new__(MoshiVoiceAgent)
        agent._ctx = SimpleNamespace(room=SimpleNamespace(
            remote_participants={"renderer": renderer},
            local_participant=SimpleNamespace(perform_rpc=AsyncMock(return_value=json.dumps({
                "text": "## 完整架构\n" + "详细代码说明。" * 100,
                "speech": "主要分为两层，我先讲它们如何协作。",
            }))),
        ))
        agent._voice = "vivian"
        agent._pending_speech = {}
        chat_ctx = MagicMock()
        chat_ctx.messages.return_value = []
        self.assertEqual([part async for part in agent.llm_node(chat_ctx, [], None)], ["主要分为两层，我先讲它们如何协作。"])

    async def test_long_reply_is_not_truncated_before_livekit_transcription(self) -> None:
        answer = "# DataFusion 架构\n\n" + "规划与执行分别负责不同阶段。" * 30
        renderer = SimpleNamespace(identity="renderer")
        agent = object.__new__(MoshiVoiceAgent)
        agent._ctx = SimpleNamespace(room=SimpleNamespace(
            remote_participants={"renderer": renderer},
            local_participant=SimpleNamespace(perform_rpc=AsyncMock(return_value=json.dumps({"text": answer}))),
        ))
        agent._voice = "vivian"
        agent._pending_speech = {}
        chat_ctx = MagicMock()
        chat_ctx.messages.return_value = []
        self.assertEqual([part async for part in agent.llm_node(chat_ctx, [], None)], [answer])

    async def test_long_reply_is_split_for_qwen_without_cutting_off_the_end(self) -> None:
        answer = "第一部分。" * 100 + "最后一句完整保留。"
        chunks = _speech_chunks(answer)
        self.assertGreater(len(chunks), 1)
        self.assertTrue(all(0 < len(part) <= 220 for part in chunks))
        self.assertEqual("".join(chunks), answer)

    async def test_tts_reports_when_qwen_finishes_without_audio(self) -> None:
        agent = object.__new__(MoshiVoiceAgent)
        set_attributes = AsyncMock()
        agent._ctx = SimpleNamespace(room=SimpleNamespace(local_participant=SimpleNamespace(set_attributes=set_attributes)))
        agent._voice = "vivian"
        agent._pending_speech = {}
        agent._prepare_voice = AsyncMock(return_value="vivian")
        agent._cancel_qwen = AsyncMock()

        async def events(_size):
            yield b'data: {"type":"done"}\n\n'

        response = SimpleNamespace(status=200, content=SimpleNamespace(iter_chunked=events))
        request = MagicMock()
        request.__aenter__ = AsyncMock(return_value=response)
        request.__aexit__ = AsyncMock(return_value=None)
        session = SimpleNamespace(post=MagicMock(return_value=request))
        agent._session = MagicMock(return_value=session)

        async def spoken_text():
            yield "你好。"

        with self.assertRaisesRegex(RuntimeError, "没有生成任何语音帧"):
            [frame async for frame in agent.tts_node(spoken_text(), None)]
        self.assertEqual(set_attributes.await_args_list[-1].args[0]["moshi.tts.status"], "error")

    async def test_interim_text_arrives_before_final_turn(self) -> None:
        correct = AsyncMock(return_value="正在说话，完整的一句，DataFusion")
        recognizer = MLXWhisperSTT(FakeVAD(), correct_transcript=correct)  # type: ignore[arg-type]
        recognizer._transcribe = AsyncMock(side_effect=["正在说话", "正在说话，完整的一句"])  # type: ignore[method-assign]
        frame = rtc.AudioFrame(
            data=np.zeros(16_000, dtype=np.int16).tobytes(),
            sample_rate=16_000,
            num_channels=1,
            samples_per_channel=16_000,
        )
        stream = recognizer.stream()
        stream.push_frame(frame)
        await asyncio.sleep(1.05)
        stream.push_frame(frame)
        await asyncio.sleep(0.05)
        stream.end_input()
        events = [event async for event in stream]
        await stream.aclose()
        transcripts = [event for event in events if event.type in (
            stt.SpeechEventType.INTERIM_TRANSCRIPT,
            stt.SpeechEventType.FINAL_TRANSCRIPT,
        )]
        self.assertEqual(
            [(event.type, event.alternatives[0].text) for event in transcripts],
            [
                (stt.SpeechEventType.INTERIM_TRANSCRIPT, "正在说话"),
                (stt.SpeechEventType.INTERIM_TRANSCRIPT, "正在说话，完整的一句，DataFusion"),
                (stt.SpeechEventType.FINAL_TRANSCRIPT, "正在说话，完整的一句，DataFusion"),
            ],
        )
        self.assertEqual([call.args[0] for call in correct.await_args_list], ["正在说话", "正在说话，完整的一句"])

    async def test_older_provisional_correction_cannot_replace_newer_text(self) -> None:
        first_started = asyncio.Event()
        release_first = asyncio.Event()

        async def correct(text: str) -> str:
            if text == "第一段原文":
                first_started.set()
                await release_first.wait()
                return "第一段旧纠错"
            return f"{text}，已纠错"

        recognizer = MLXWhisperSTT(FakeVAD(), correct_transcript=correct)  # type: ignore[arg-type]
        recognizer._transcribe = AsyncMock(side_effect=["第一段原文", "第二段原文", "完整句子"])  # type: ignore[method-assign]
        frame = rtc.AudioFrame(
            data=np.zeros(16_000, dtype=np.int16).tobytes(),
            sample_rate=16_000, num_channels=1, samples_per_channel=16_000,
        )
        stream = recognizer.stream()
        stream.push_frame(frame)
        await asyncio.sleep(1.05)
        stream.push_frame(frame)
        await asyncio.wait_for(first_started.wait(), 1)
        await asyncio.sleep(1.05)
        stream.push_frame(frame)
        await asyncio.sleep(0.05)
        release_first.set()
        await asyncio.sleep(0.05)
        stream.end_input()
        events = [event async for event in stream]
        await stream.aclose()
        texts = [event.alternatives[0].text for event in events if event.type in (
            stt.SpeechEventType.INTERIM_TRANSCRIPT, stt.SpeechEventType.FINAL_TRANSCRIPT,
        )]
        self.assertNotIn("第一段旧纠错", texts)
        self.assertEqual(texts, ["第一段原文", "第二段原文", "第二段原文，已纠错", "完整句子，已纠错"])

    async def test_correction_failure_keeps_original_recognition(self) -> None:
        correct = AsyncMock(side_effect=TimeoutError("local model unavailable"))
        recognizer = MLXWhisperSTT(FakeVAD(), correct_transcript=correct)  # type: ignore[arg-type]
        self.assertEqual(await recognizer.correct("原始识别结果"), "原始识别结果")

    async def test_unmatched_speaker_never_reaches_whisper(self) -> None:
        gate = type("Gate", (), {
            "enabled": True,
            "enrolling": False,
            "accept": AsyncMock(return_value=False),
        })()
        recognizer = MLXWhisperSTT(FakeVAD(), speaker_filter=gate)  # type: ignore[arg-type]
        recognizer._transcribe = AsyncMock(return_value="别人的声音")  # type: ignore[method-assign]
        frame = rtc.AudioFrame(
            data=np.zeros(16_000, dtype=np.int16).tobytes(),
            sample_rate=16_000,
            num_channels=1,
            samples_per_channel=16_000,
        )
        stream = recognizer.stream()
        stream.push_frame(frame)
        stream.end_input()
        events = [event async for event in stream]
        await stream.aclose()
        self.assertFalse(any(event.type in (
            stt.SpeechEventType.INTERIM_TRANSCRIPT,
            stt.SpeechEventType.FINAL_TRANSCRIPT,
        ) for event in events))
        recognizer._transcribe.assert_not_called()
        gate.accept.assert_awaited_once()


class SpeechProtocolTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.agent = object.__new__(MoshiVoiceAgent)
        self.agent._pending_speech = {}
        self.agent._voice = "vivian"
        self.agent._http = None
        self.agent._ctx = SimpleNamespace(room=SimpleNamespace(
            remote_participants={"renderer": SimpleNamespace(identity="renderer")},
            local_participant=SimpleNamespace(set_attributes=AsyncMock())))
        self.chat = MagicMock()
        self.chat.messages.return_value = [SimpleNamespace(role="user", text_content="测试口播")]
        self.first = "这份报告的结论只适用于当前运行的版本。"
        self.second = "第二句补充详细的解释。"

    async def send(self, reply_id, sequence, speech, final=False):
        payload = dict(replyId=reply_id, sequence=sequence, speech=speech, final=final)
        result = await self.agent.receive_speech(SimpleNamespace(
            caller_identity="renderer", payload=json.dumps(payload)))
        return json.loads(result)["accepted"]

    async def test_in_order_incremental_segments_reject_replays_gaps_and_late_data(self):
        release = asyncio.Event()

        async def rpc(**request):
            value = json.loads(request["payload"])
            self.assertTrue(value["speechSegments"])
            reply = value["replyId"]
            self.assertFalse(await self.send(reply, 1, self.second))
            self.assertFalse(await self.send(reply, False, self.first))
            self.assertTrue(await self.send(reply, 0, self.first))
            self.assertFalse(await self.send(reply, 0, self.first))
            await release.wait()
            self.assertTrue(await self.send(reply, 1, self.second))
            self.assertTrue(await self.send(reply, 2, "", final=True))
            self.assertFalse(await self.send(reply, 3, "不应读出。"))
            return json.dumps({"text": "屏幕内容", "speech": self.first + self.second})

        self.agent._ctx.room.local_participant.perform_rpc = rpc
        stream = self.agent.llm_node(self.chat, [], None)
        self.assertEqual(await asyncio.wait_for(anext(stream), 1), self.first)
        release.set()
        self.assertEqual([part async for part in stream], [self.second])
        self.assertEqual(self.agent._pending_speech, {})

    async def test_partial_delivery_recovers_only_exact_missing_suffix(self):
        async def rpc(**request):
            reply = json.loads(request["payload"])["replyId"]
            await self.send(reply, 0, self.first)
            return json.dumps({"text": "屏幕内容", "speech": self.first + self.second})
        self.agent._ctx.room.local_participant.perform_rpc = rpc
        chunks = self.agent.llm_node(self.chat, [], None)
        self.assertEqual([part async for part in chunks], [self.first, self.second])

    async def test_cancelled_stream_stops_rpc_and_closes_its_reply_id(self):
        cancelled = asyncio.Event()

        async def rpc(**request):
            self.reply = json.loads(request["payload"])["replyId"]
            await self.send(self.reply, 0, self.first)
            try:
                await asyncio.Event().wait()
            finally:
                cancelled.set()

        self.agent._ctx.room.local_participant.perform_rpc = rpc
        stream = self.agent.llm_node(self.chat, [], None)
        self.assertEqual(await anext(stream), self.first)
        await stream.aclose()
        self.assertTrue(cancelled.is_set())
        self.assertFalse(await self.send(self.reply, 1, self.second))

    async def test_legacy_sections_prioritize_a_complete_opening_sentence(self):
        async def source(text):
            yield text
        for count in (15, 40):
            first = "甲" * (count - 1) + "。"
            stream = _speech_phrases(source(first + self.second))
            self.assertEqual([phrase async for phrase in stream], [first, self.second])
        # A comma or decimal point alone cannot finish a condition.
        text = "只有设备升级到系统版本 23.4 后，才可以开启此功能。"
        self.assertEqual([p async for p in _speech_phrases(source(text))], [text])

    async def test_binary_stream_rejects_bad_lengths_and_truncated_payloads(self):
        for length in (3, 16_777_216, 4):
            content = asyncio.StreamReader()
            content.feed_data(json.dumps(dict(type="audio", audioFormat="pcm16", samples=length // 2,
                                              pcmBytes=length)).encode() + b"\n\x00\x00")
            content.feed_eof()
            response = SimpleNamespace(content=content, content_type=PCM_STREAM)
            with self.subTest(length=length), self.assertRaises(
                    asyncio.IncompleteReadError if length == 4 else RuntimeError):
                await anext(self.agent._qwen_events(response))

    async def test_legacy_float_sse_ignores_stale_turns_and_flushes_short_tail(self):
        session = MagicMock()
        self.agent._session = MagicMock(return_value=session)
        self.agent._prepare_voice = AsyncMock(return_value="vivian")

        async def events(_size):
            request = session.post.call_args.kwargs
            self.assertEqual(request["headers"]["Accept"], PCM_STREAM)
            reply = request["json"]["requestId"]
            audio = dict(type="audio", sample_rate=24000, requestId=reply, workerGeneration=4,
                         pcm=base64.b64encode(np.array([0.5, -0.5], dtype="<f4").tobytes()).decode())
            for event in (dict(audio, requestId="old"), audio, dict(audio, workerGeneration=2),
                          dict(type="done", requestId=reply, workerGeneration=4)):
                wire = f"data: {json.dumps(event)}\n\n".encode()
                yield wire[:7]
                yield wire[7:]

        session.post.return_value.__aenter__.return_value = SimpleNamespace(
            status=200, content=SimpleNamespace(iter_chunked=events), content_type="text/event-stream")

        async def source():
            yield self.first

        frames = [frame async for frame in self.agent.tts_node(source(), None)]
        self.assertEqual(len(frames), 1)
        self.assertEqual(bytes(frames[0].data), np.array([16383, -16383], dtype="<i2").tobytes())

    async def test_vad_to_first_frame_precedes_backend_completion_over_real_binary_http(self):
        # Real stdio worker, controller, HTTP and LiveKit frames. Only MLX
        # inference, the VAD source and the renderer are deterministic stubs.
        qwen = Path(__file__).resolve().parents[1] / "qwen-voice"
        with patch.object(sys, "path", [str(qwen), *sys.path]):
            import base_live_server
            import live_control

        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        (root / "worker.py").write_text(f"""
import sys
from types import SimpleNamespace
sys.path.insert(0, {str(qwen)!r})
result = SimpleNamespace(audio=[0.5] * 480)
model = SimpleNamespace(sample_rate=24000, generate_custom_voice=lambda **_: [result])
sys.modules["mlx_audio.tts.utils"] = SimpleNamespace(load_model=lambda _: model)
import base_live_worker
base_live_worker.main()
""")
        controller = live_control.LiveController(worker_script="worker.py")
        self.addCleanup(controller.dispatcher.shutdown)
        self.addCleanup(controller.close)
        server = ThreadingHTTPServer(("127.0.0.1", 0), base_live_server.Handler)
        self.addCleanup(server.server_close)
        threading.Thread(target=server.serve_forever, args=(0.02,), daemon=True).start()
        self.addCleanup(server.shutdown)
        url = f"http://127.0.0.1:{server.server_address[1]}"
        self.addAsyncCleanup(self.agent.on_exit)
        release = asyncio.Event()

        async def rpc(**request):
            reply = json.loads(request["payload"])["replyId"]
            self.assertEqual(reply, final.request_id)
            await self.send(reply, 0, self.first)
            await release.wait()
            await self.send(reply, 1, self.second, final=True)
            return json.dumps({"text": "屏幕内容", "speech": self.first + self.second})

        self.agent._ctx.room.local_participant.perform_rpc = rpc
        recognizer = self.agent._stt = MLXWhisperSTT(FakeVAD())
        recognizer._transcribe = AsyncMock(return_value="测试口播")
        stream = recognizer.stream()
        stream.push_frame(rtc.AudioFrame(data=b"\0\0" * 16000, sample_rate=16000,
                                         num_channels=1, samples_per_channel=16000))
        stream.end_input()
        final = [event async for event in stream][-1]
        await stream.aclose()

        with patch.object(live_control, "HERE", root), patch.object(base_live_server, "LIVE", controller), \
                patch.object(base_live_server, "TOKEN", "secret"), patch("agent.QWEN_TOKEN", "secret"), \
                patch("agent.QWEN_URL", url), patch("agent.base64.b64decode", side_effect=AssertionError("binary")), \
                self.assertLogs("moshi-livekit-voice", level="INFO") as logs:
            speech = self.agent.llm_node(self.chat, [], None)
            frames = self.agent.tts_node(speech, None)
            frame = await asyncio.wait_for(anext(frames), 10)
            self.assertEqual(bytes(frame.data), np.full(480, 16383, dtype="<i2").tobytes())
            self.assertFalse(release.is_set())
            release.set()
            self.assertEqual(len([frame async for frame in frames]), 1)
            async with self.agent._session().get(url + "/api/health") as response:
                self.assertTrue((await response.json())["ready"])
            async with self.agent._session().post(url + "/api/release") as response:
                self.assertTrue((await response.json())["released"])
            self.assertFalse(controller.health()["ready"])

        timings = [line for line in logs.output if "ttfa_ms=" in line]
        self.assertEqual(len(timings), 1)
        self.assertIn(final.request_id, timings[0])
        self.assertNotIn("n/a", timings[0])
        for stage in ("vad_end_to_stt_final_ms", "stt_final_to_first_sentence_ms", "first_sentence_to_tts_first_audio_ms"):
            self.assertIn(stage, timings[0])


if __name__ == "__main__":
    unittest.main()
