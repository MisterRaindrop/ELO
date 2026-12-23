import asyncio
import json
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import numpy as np
from livekit import rtc
from livekit.agents import stt
from livekit.agents.vad import VADEvent, VADEventType

from agent import MLXWhisperSTT, MoshiVoiceAgent, _speech_chunks, _speech_phrases, normalize_voice


class VoiceSelectionTest(unittest.TestCase):
    def test_normalizes_obsolete_presets_and_keeps_available_voices(self):
        self.assertEqual(normalize_voice("obsolete-preset"), "vivian")
        for voice in ("serena", "ryan", "aiden", "custom_0123456789abcdef"):
            with self.subTest(voice=voice):
                self.assertEqual(normalize_voice(voice), voice)


class QwenVoiceCatalogTest(unittest.IsolatedAsyncioTestCase):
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


if __name__ == "__main__":
    unittest.main()
