from __future__ import annotations

import asyncio
import base64
import codecs
import json
import logging
import os
import re
import time
import uuid
from collections.abc import AsyncIterable, AsyncIterator, Awaitable, Callable
from typing import Any

import aiohttp
import mlx_whisper
import numpy as np
from dotenv import load_dotenv
from livekit import rtc
from livekit.agents import (
    APIConnectOptions,
    Agent,
    AgentServer,
    AgentSession,
    JobContext,
    ModelSettings,
    cli,
    inference,
    llm,
    room_io,
    stt,
    tts,
    utils,
)
from livekit.agents.utils.audio import AudioByteStream
from livekit.plugins import silero
from livekit.agents.types import DEFAULT_API_CONNECT_OPTIONS, NOT_GIVEN, NotGivenOr
from livekit.agents.vad import VAD, VADEventType
from download_models import configured_whisper_model, resolve_whisper_model
from speaker_filter import SpeakerFilter

load_dotenv(".env.local")

LOGGER = logging.getLogger("moshi-livekit-voice")
AGENT_NAME = os.getenv("MOSHI_LIVEKIT_AGENT_NAME", "moshi-local-voice")
QWEN_URL = os.getenv("MOSHI_QWEN_URL", "http://127.0.0.1:8768").rstrip("/")
# The token of the Qwen server Moshi started; empty for one started by hand.
QWEN_TOKEN = os.getenv("MOSHI_QWEN_TOKEN", "")
WHISPER_MODEL = configured_whisper_model()
DEFAULT_VOICE = "vivian"
VALID_VOICES = {DEFAULT_VOICE, "serena", "ryan", "aiden"}
DEFAULT_RECOGNITION_TERMS = "Codex, Ollama, Claude, LiveKit, MLX, Qwen, PostgreSQL, Git, CI"


class NodeOnlyLLM(llm.LLM):
    """Marks the custom llm_node as available without adding a cloud provider."""

    @property
    def model(self) -> str:
        return "moshi-renderer-rpc"

    @property
    def provider(self) -> str:
        return "local"

    def chat(self, **_: Any) -> llm.LLMStream:
        raise RuntimeError("NodeOnlyLLM.chat must not be called; llm_node owns inference")


class NodeOnlyTTS(tts.TTS):
    """Marks the custom tts_node as available without adding a cloud provider."""

    def __init__(self) -> None:
        super().__init__(
            capabilities=tts.TTSCapabilities(streaming=False),
            sample_rate=24_000,
            num_channels=1,
        )

    @property
    def model(self) -> str:
        return "qwen3-tts-base"

    @property
    def provider(self) -> str:
        return "local"

    def synthesize(self, *_: Any, **__: Any) -> tts.ChunkedStream:
        raise RuntimeError("NodeOnlyTTS.synthesize must not be called; tts_node owns synthesis")


class MLXWhisperSTT(stt.STT):
    def __init__(
        self, vad: VAD, model: str = WHISPER_MODEL,
        speaker_filter: SpeakerFilter | None = None, recognition_terms: str = "",
        correct_transcript: Callable[[str], Awaitable[str]] | None = None,
        language: str | None = None,
    ) -> None:
        super().__init__(
            capabilities=stt.STTCapabilities(streaming=True, interim_results=True)
        )
        self._model = model
        self.language_code = language
        self._vad = vad
        self._lock = asyncio.Lock()
        self._speaker_filter = speaker_filter
        self._correct_transcript = correct_transcript
        self._corrections: dict[str, asyncio.Task[str]] = {}
        self._recognition_terms = (
            f"{recognition_terms}, {DEFAULT_RECOGNITION_TERMS}" if recognition_terms
            else DEFAULT_RECOGNITION_TERMS
        )[:240]

    @property
    def model(self) -> str:
        return self._model

    @property
    def provider(self) -> str:
        return "mlx-whisper"

    async def _recognize_impl(
        self,
        buffer: utils.AudioBuffer,
        *,
        language: NotGivenOr[str] = NOT_GIVEN,
        conn_options: APIConnectOptions,
    ) -> stt.SpeechEvent:
        del conn_options
        requested_language = language if isinstance(language, str) else self.language_code
        text = await self._transcribe(buffer, language=requested_language)
        text = await self.correct(text, max_wait=0.3)
        return stt.SpeechEvent(
            type=stt.SpeechEventType.FINAL_TRANSCRIPT,
            request_id=str(uuid.uuid4()),
            alternatives=[stt.SpeechData(language=requested_language or "", text=text)],
        )

    @staticmethod
    def _pcm(buffer: utils.AudioBuffer) -> np.ndarray:
        frame = rtc.combine_audio_frames(buffer)
        if frame.sample_rate != 16_000:
            resampler = rtc.AudioResampler(
                input_rate=frame.sample_rate,
                output_rate=16_000,
                num_channels=frame.num_channels,
                quality=rtc.AudioResamplerQuality.HIGH,
            )
            frame = rtc.combine_audio_frames(resampler.push(frame) + resampler.flush())
        pcm = np.frombuffer(frame.data, dtype=np.int16).astype(np.float32)
        if frame.num_channels > 1:
            pcm = pcm.reshape(-1, frame.num_channels).mean(axis=1)
        pcm /= 32768.0
        return pcm

    async def _transcribe(
        self, buffer: utils.AudioBuffer, *, provisional: bool = False, language: str | None = None,
    ) -> str:
        pcm = self._pcm(buffer)
        async with self._lock:
            result = await asyncio.to_thread(
                mlx_whisper.transcribe,
                pcm,
                path_or_hf_repo=resolve_whisper_model(self._model),
                language=language or self.language_code,
                verbose=None,
                temperature=0.0 if provisional else (0.0, 0.2, 0.4),
                condition_on_previous_text=False,
                initial_prompt=self._recognition_terms,
            )
        return str(result.get("text", "")).strip()

    def reset_corrections(self) -> None:
        for task in self._corrections.values():
            if not task.done():
                task.cancel()
        self._corrections.clear()

    async def correct(self, text: str, *, max_wait: float = 3.0) -> str:
        if not text or self._correct_transcript is None:
            return text
        try:
            task = self._corrections.get(text)
            if task is None:
                task = asyncio.create_task(self._correct_transcript(text))
                # Observe late exceptions even when the subtitle deadline expires.
                task.add_done_callback(lambda done: done.exception() if not done.cancelled() else None)
                self._corrections[text] = task
                for old in list(self._corrections)[:-8]:
                    self._corrections.pop(old).cancel()
            corrected = (await asyncio.wait_for(asyncio.shield(task), max_wait)).strip()
            return corrected if corrected else text
        except asyncio.TimeoutError:
            LOGGER.info("voice latency: correction deadline %.2fs; keeping recognition", max_wait)
            return text
        except Exception:
            LOGGER.warning("transcript correction unavailable; using Whisper text", exc_info=True)
            return text

    def stream(
        self,
        *,
        language: NotGivenOr[str] = NOT_GIVEN,
        conn_options: APIConnectOptions = DEFAULT_API_CONNECT_OPTIONS,
    ) -> stt.RecognizeStream:
        del language
        return MLXWhisperStream(self, vad=self._vad, conn_options=conn_options)


class MLXWhisperStream(stt.RecognizeStream):
    """Decode rolling speech for provisional text, then replace it with a final turn."""

    def __init__(
        self, recognizer: MLXWhisperSTT, *, vad: VAD, conn_options: APIConnectOptions
    ) -> None:
        super().__init__(stt=recognizer, conn_options=conn_options, sample_rate=16_000)
        self._recognizer = recognizer
        self._vad = vad

    async def _run(self) -> None:
        vad_stream = self._vad.stream()
        frames: list[rtc.AudioFrame] = []
        samples = 0
        speaking = False
        generation = 0
        last_partial_at = 0.0
        last_interim = ""
        partial_task: asyncio.Task[None] | None = None
        correction_task: asyncio.Task[None] | None = None
        correction_tasks: set[asyncio.Task[None]] = set()

        def emit_interim(text: str) -> None:
            self._event_ch.send_nowait(stt.SpeechEvent(
                type=stt.SpeechEventType.INTERIM_TRANSCRIPT,
                request_id=str(uuid.uuid4()),
                alternatives=[stt.SpeechData(language=self._recognizer.language_code or "", text=text)],
            ))

        def schedule_correction(text: str, turn: int) -> None:
            nonlocal correction_task
            if self._recognizer._correct_transcript is None:
                return
            correction_task = asyncio.create_task(correct_partial(text, turn))
            correction_tasks.add(correction_task)
            correction_task.add_done_callback(correction_tasks.discard)

        async def correct_partial(text: str, turn: int) -> None:
            nonlocal correction_task
            try:
                corrected = await self._recognizer.correct(text)
                # A correction may finish after Whisper has produced newer text.
                # Never let that older snapshot replace the latest subtitle.
                if speaking and turn == generation and text == last_interim and corrected != text:
                    emit_interim(corrected)
            finally:
                if correction_task is asyncio.current_task():
                    correction_task = None
                    if speaking and turn == generation and last_interim != text:
                        schedule_correction(last_interim, turn)

        async def forward_input() -> None:
            async for item in self._input_ch:
                if isinstance(item, self._FlushSentinel):
                    vad_stream.flush()
                else:
                    vad_stream.push_frame(item)
            vad_stream.end_input()

        async def partial(buffer: rtc.AudioFrame, turn: int) -> None:
            nonlocal last_interim
            try:
                # Verify each available prefix before exposing provisional text.
                # Enrollment still consumes only complete utterances.
                gate = self._recognizer._speaker_filter
                if gate is not None:
                    if gate.enrolling:
                        return
                    if gate.enabled and not await gate.accept(self._recognizer._pcm(buffer)):
                        return
                text = await self._recognizer._transcribe(buffer, provisional=True)
                if speaking and turn == generation and text and text != last_interim:
                    last_interim = text
                    emit_interim(text)
                    if correction_task is None:
                        schedule_correction(text, turn)
            except Exception:
                LOGGER.warning("provisional Whisper transcription failed", exc_info=True)

        async def recognize() -> None:
            nonlocal speaking, generation, frames, partial_task, correction_task
            nonlocal last_partial_at, last_interim, samples
            async for event in vad_stream:
                if event.type == VADEventType.START_OF_SPEECH:
                    if correction_task is not None:
                        correction_task.cancel()
                        correction_task = None
                    speaking = True
                    generation += 1
                    self._recognizer.reset_corrections()
                    frames = list(event.frames)
                    samples = sum(frame.samples_per_channel for frame in frames)
                    last_partial_at = time.monotonic()
                    last_interim = ""
                    self._event_ch.send_nowait(stt.SpeechEvent(stt.SpeechEventType.START_OF_SPEECH))
                elif event.type == VADEventType.INFERENCE_DONE and speaking:
                    frames.extend(event.frames)
                    samples += sum(frame.samples_per_channel for frame in event.frames)
                    elapsed = time.monotonic() - last_partial_at
                    duration = samples / 16_000
                    if duration >= 1.0 and elapsed >= 0.65 and (partial_task is None or partial_task.done()):
                        last_partial_at = time.monotonic()
                        partial_task = asyncio.create_task(
                            partial(rtc.combine_audio_frames(frames), generation)
                        )
                elif event.type == VADEventType.END_OF_SPEECH:
                    started = time.monotonic()
                    speaking = False
                    self._event_ch.send_nowait(stt.SpeechEvent(
                        type=stt.SpeechEventType.END_OF_SPEECH,
                        speech_end_time=time.time() - event.silence_duration,
                    ))
                    if partial_task is not None:
                        await partial_task
                        partial_task = None
                    gate = self._recognizer._speaker_filter
                    if gate is not None and not await gate.accept(
                        self._recognizer._pcm(event.frames), speech_seconds=event.speech_duration
                    ):
                        frames = []
                        samples = 0
                        continue
                    text = await self._recognizer._transcribe(event.frames)
                    recognized_at = time.monotonic()
                    text = await self._recognizer.correct(text, max_wait=0.3)
                    LOGGER.info("voice latency: final recognition %.3fs, correction %.3fs",
                                recognized_at - started, time.monotonic() - recognized_at)
                    if text:
                        self._event_ch.send_nowait(stt.SpeechEvent(
                            type=stt.SpeechEventType.FINAL_TRANSCRIPT,
                            request_id=str(uuid.uuid4()),
                            alternatives=[stt.SpeechData(language=self._recognizer.language_code or "", text=text)],
                        ))
                    frames = []
                    samples = 0

        tasks = [asyncio.create_task(forward_input()), asyncio.create_task(recognize())]
        try:
            await asyncio.gather(*tasks)
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            if partial_task is not None:
                partial_task.cancel()
                await asyncio.gather(partial_task, return_exceptions=True)
            for task in correction_tasks:
                task.cancel()
            await asyncio.gather(*correction_tasks, return_exceptions=True)
            self._recognizer.reset_corrections()
            await vad_stream.aclose()


def _metadata(ctx: JobContext) -> dict[str, Any]:
    try:
        value = json.loads(ctx.job.metadata or "{}")
        return value if isinstance(value, dict) else {}
    except json.JSONDecodeError:
        return {}


def _chat_messages(chat_ctx: llm.ChatContext) -> list[dict[str, str]]:
    messages: list[dict[str, str]] = []
    for message in chat_ctx.messages()[-24:]:
        if message.role not in ("user", "assistant"):
            continue
        text = (message.text_content or "").strip()
        if text:
            messages.append({"role": message.role, "text": text[:4_000]})
    return messages


def _speech_chunks(text: str, limit: int = 220) -> list[str]:
    """Keep the full answer on screen while sending Qwen speech-sized pieces."""
    spoken = re.sub(r"```[\s\S]*?```", "代码示例请看屏幕。", text)
    spoken = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", spoken)
    spoken = re.sub(r"(?m)^\s{0,3}(?:#{1,6}\s+|[-*+]\s+|\d+\.\s+|>\s+)", "", spoken)
    spoken = re.sub(r"[*_`]+", "", spoken)
    spoken = re.sub(r"\s+", " ", spoken).strip()
    chunks: list[str] = []
    while len(spoken) > limit:
        cut = max(spoken.rfind(mark, 0, limit + 1) + 1 for mark in "。！？；，、.!?;, ")
        if cut < limit // 2:
            cut = limit
        chunks.append(spoken[:cut].strip())
        spoken = spoken[cut:].strip()
    if spoken:
        chunks.append(spoken)
    return chunks


async def _speech_phrases(text: AsyncIterable[str]) -> AsyncIterator[str]:
    # llm_node yields a complete conversational section. Start synthesizing it
    # immediately, while the backend continues writing the screen answer.
    async for section in text:
        for phrase in _speech_chunks(section):
            yield phrase


def normalize_voice(value: object) -> str:
    if isinstance(value, str) and (value in VALID_VOICES or re.fullmatch(r"custom_[0-9a-f]{16}", value)):
        return value
    return DEFAULT_VOICE


class MoshiVoiceAgent(Agent):
    def __init__(self, ctx: JobContext, selected_voice: str, recognition_terms: str = "", auto_correction: bool = True,
                 recognition_model: str = WHISPER_MODEL, language: str | None = None) -> None:
        speaker_filter = SpeakerFilter()
        vad = silero.VAD.load(
            min_speech_duration=0.25,
            min_silence_duration=0.55,
            activation_threshold=0.6,
        )
        super().__init__(
            instructions="Moshi Hub 本地语音讨论助手。回答由桌面端选择的本地或登录后端生成。",
            stt=MLXWhisperSTT(vad, model=recognition_model, speaker_filter=speaker_filter, recognition_terms=recognition_terms, language=language,
                             correct_transcript=self._correct_transcript if auto_correction else None),
            llm=NodeOnlyLLM(),
            tts=NodeOnlyTTS(),
            vad=vad,
            turn_handling={
                "turn_detection": inference.TurnDetector(
                    version="v1-mini", local_fallback=True
                ),
                "endpointing": {"min_delay": 0.35, "max_delay": 2.2},
                "interruption": {
                    "enabled": True,
                    "mode": "vad",
                    "min_duration": 0.22,
                    "min_words": 0,
                    "resume_false_interruption": True,
                    "false_interruption_timeout": 1.0,
                },
            },
        )
        self._ctx = ctx
        self.speaker_filter = speaker_filter
        self._voice = normalize_voice(selected_voice)
        self._http: aiohttp.ClientSession | None = None
        self._pending_speech: dict[str, asyncio.Future[dict[str, Any]]] = {}

    async def receive_speech(self, data: rtc.RpcInvocationData) -> str:
        participants = list(self._ctx.room.remote_participants.values())
        if not participants or data.caller_identity != participants[0].identity:
            raise RuntimeError("只有当前通话可以发送口头答复。")
        value = json.loads(data.payload)
        future = self._pending_speech.get(value.get("replyId"))
        if future is None or future.done():
            return json.dumps({"accepted": False})
        speech = value.get("speech")
        if not isinstance(speech, str) or not speech.strip() or len(speech) > 3000:
            raise ValueError("口头答复无效。")
        future.set_result(value)
        return json.dumps({"accepted": True})

    def _select_voice(self, value: dict[str, Any]) -> None:
        requested = value.get("voice")
        if isinstance(requested, str):
            self._voice = normalize_voice(requested)

    async def _correct_transcript(self, text: str) -> str:
        participants = list(self._ctx.room.remote_participants.values())
        if not participants:
            return text
        response = await self._ctx.room.local_participant.perform_rpc(
            destination_identity=participants[0].identity,
            method="moshi.correct_transcript",
            payload=json.dumps({"text": text}, ensure_ascii=False),
            response_timeout=10.0,
        )
        value = json.loads(response)
        corrected = value.get("text") if isinstance(value, dict) else None
        return corrected if isinstance(corrected, str) and corrected.strip() else text

    async def on_exit(self) -> None:
        if self._http and not self._http.closed:
            await self._http.close()

    async def llm_node(
        self,
        chat_ctx: llm.ChatContext,
        tools: list[llm.Tool],
        model_settings: ModelSettings,
    ) -> AsyncIterator[str]:
        del tools, model_settings
        participants = list(self._ctx.room.remote_participants.values())
        if not participants:
            raise RuntimeError("Moshi Hub 客户端尚未进入 LiveKit 房间。")
        started = time.monotonic()
        reply_id = str(uuid.uuid4())
        early: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._pending_speech[reply_id] = early
        request = asyncio.create_task(self._ctx.room.local_participant.perform_rpc(
            destination_identity=participants[0].identity,
            method="moshi.generate_reply",
            payload=json.dumps(
                {"replyId": reply_id, "messages": _chat_messages(chat_ctx)}, ensure_ascii=False
            ),
            response_timeout=90.0,
        ))
        try:
            await asyncio.wait([early, request], return_when=asyncio.FIRST_COMPLETED)
            spoken = early.done() and not early.cancelled()
            if spoken:
                value = early.result()
                self._select_voice(value)
                LOGGER.info("voice latency: spoken reply ready %.3fs", time.monotonic() - started)
                yield value["speech"].strip()
            value = json.loads(await request)
            text = str(value.get("text", "")).strip()
            if not text:
                raise RuntimeError("Moshi Hub 回答后端没有返回文本。")
            LOGGER.info("voice latency: complete backend reply %.3fs", time.monotonic() - started)
            if not spoken:
                self._select_voice(value)
                speech = value.get("speech")
                yield speech.strip() if isinstance(speech, str) and speech.strip() else text
        finally:
            self._pending_speech.pop(reply_id, None)
            early.cancel()
            request.cancel()
            await asyncio.gather(request, return_exceptions=True)

    async def tts_node(
        self, text: AsyncIterable[str], model_settings: ModelSettings
    ) -> AsyncIterator[rtc.AudioFrame]:
        del model_settings
        await self._ctx.room.local_participant.set_attributes({"moshi.tts.status": "generating", "moshi.tts.error": ""})
        completed = False
        prepared_voice = None
        requested_voice = None
        try:
            session = self._session()
            async for phrase in _speech_phrases(text):
                if requested_voice != self._voice:
                    requested_voice = self._voice
                    prepared_voice = await self._prepare_voice(requested_voice)
                completed = False
                phrase_started = time.monotonic()
                audio_frames = 0
                byte_stream: AudioByteStream | None = None
                async with session.post(
                    f"{QWEN_URL}/api/run",
                    json={"target": prepared_voice, "text": phrase, "mode": "direct"},
                ) as response:
                    if response.status >= 400:
                        raise RuntimeError(
                            f"Qwen 本地语音服务返回 {response.status}：{(await response.text())[:300]}"
                        )
                    decoder = codecs.getincrementaldecoder("utf-8")()
                    pending = ""
                    async for chunk in response.content.iter_chunked(64 * 1024):
                        pending += decoder.decode(chunk)
                        while "\n\n" in pending:
                            block, pending = pending.split("\n\n", 1)
                            event = self._sse_event(block)
                            if not event:
                                continue
                            if event.get("type") == "error":
                                raise RuntimeError(str(event.get("message", "Qwen 语音生成失败。")))
                            if event.get("type") == "cancelled":
                                return
                            if event.get("type") == "done":
                                completed = True
                            if event.get("type") != "audio":
                                continue
                            sample_rate = int(event["sample_rate"])
                            if byte_stream is None:
                                byte_stream = AudioByteStream(
                                    sample_rate=sample_rate,
                                    num_channels=1,
                                    samples_per_channel=sample_rate // 50,
                                )
                            floats = np.frombuffer(
                                base64.b64decode(str(event["pcm"])), dtype="<f4"
                            )
                            pcm16 = (
                                np.clip(np.nan_to_num(floats), -1.0, 1.0) * 32767.0
                            ).astype("<i2")
                            for frame in byte_stream.push(pcm16.tobytes()):
                                audio_frames += 1
                                if audio_frames == 1:
                                    LOGGER.info("voice latency: first Qwen audio %.3fs", time.monotonic() - phrase_started)
                                    await self._ctx.room.local_participant.set_attributes({"moshi.tts.status": "playing"})
                                yield frame
                    if byte_stream is not None:
                        for frame in byte_stream.flush():
                            audio_frames += 1
                            if audio_frames == 1:
                                await self._ctx.room.local_participant.set_attributes({"moshi.tts.status": "playing"})
                            yield frame
                    if not audio_frames:
                        raise RuntimeError("Qwen 已返回文字，但本轮没有生成任何语音帧。")
                    if not completed:
                        raise RuntimeError("Qwen 语音流在播放完成前中断。")
            await self._ctx.room.local_participant.set_attributes({"moshi.tts.status": "ready"})
        except Exception as error:
            LOGGER.exception("local voice playback failed")
            try:
                await self._ctx.room.local_participant.set_attributes({"moshi.tts.status": "error", "moshi.tts.error": str(error)[:200]})
            except Exception:
                pass
            raise
        finally:
            if not completed:
                await self._cancel_qwen()

    def _session(self) -> aiohttp.ClientSession:
        if self._http is None or self._http.closed:
            self._http = aiohttp.ClientSession(
                timeout=aiohttp.ClientTimeout(total=None, connect=5, sock_read=180),
                headers={"X-Moshi-Token": QWEN_TOKEN} if QWEN_TOKEN else None,
            )
        return self._http

    async def _prepare_voice(self, requested: str) -> str:
        async with self._session().get(f"{QWEN_URL}/api/voices") as response:
            response.raise_for_status()
            catalog = await response.json()
        if not isinstance(catalog, dict) or not isinstance(catalog.get("voices"), list):
            raise RuntimeError("Qwen returned an invalid voice catalog")
        advertised = {
            voice["id"] for voice in catalog["voices"]
            if isinstance(voice, dict) and isinstance(voice.get("id"), str)
            and normalize_voice(voice["id"]) == voice["id"]
        }
        # Older Qwen releases only listed imported voices. An explicit default
        # identifies the full catalog, even when the server only offers Vivian.
        if "defaultVoice" not in catalog and advertised.isdisjoint(VALID_VOICES):
            advertised.update(VALID_VOICES)
        if requested in advertised:
            target = requested
        elif DEFAULT_VOICE in advertised:
            target = DEFAULT_VOICE
        elif isinstance(catalog.get("defaultVoice"), str) and catalog["defaultVoice"] in advertised:
            target = catalog["defaultVoice"]
        else:
            raise RuntimeError("Qwen did not advertise a compatible default voice")
        async with self._session().post(
            f"{QWEN_URL}/api/prepare", json={"target": target}
        ) as response:
            if response.status >= 400:
                raise RuntimeError(
                    f"Qwen 本地语音预热失败 {response.status}：{(await response.text())[:300]}"
                )
            return normalize_voice((await response.json()).get("target", target))

    async def _cancel_qwen(self) -> None:
        try:
            async with self._session().post(f"{QWEN_URL}/api/cancel") as response:
                await response.read()
        except Exception:
            LOGGER.debug("Qwen cancel failed", exc_info=True)

    @staticmethod
    def _sse_event(block: str) -> dict[str, Any] | None:
        for line in block.splitlines():
            if line.startswith("data: "):
                value = json.loads(line[6:])
                return value if isinstance(value, dict) else None
        return None


def warm_whisper_model(model: str) -> None:
    started = time.monotonic()
    mlx_whisper.transcribe(
        np.zeros(16_000, dtype=np.float32),
        path_or_hf_repo=resolve_whisper_model(model),
        language="en",
        verbose=None,
        temperature=0.0,
        condition_on_previous_text=False,
    )
    LOGGER.info("Whisper model %s loaded in %.2fs", model, time.monotonic() - started)


def prewarm_whisper(_: Any) -> None:
    """Load and compile the default local recognizer before a call."""
    warm_whisper_model(WHISPER_MODEL)


server = AgentServer(
    num_idle_processes=1,
    initialize_process_timeout=120.0,
    setup_fnc=prewarm_whisper,
)


@server.rtc_session(agent_name=AGENT_NAME)
async def entrypoint(ctx: JobContext) -> None:
    meta = _metadata(ctx)
    voice = str(meta.get("voice", DEFAULT_VOICE))
    recognition_terms = str(meta.get("recognitionTerms", ""))[:240]
    recognition_model = str(meta.get("recognitionModel") or WHISPER_MODEL).strip()
    if len(recognition_model) > 256 or not (
        recognition_model.startswith("/") or re.fullmatch(r"[\w.-]+/[\w.-]+", recognition_model)
    ):
        raise ValueError("识别模型须为本地绝对路径或已缓存的 Hugging Face 模型 ID。")
    ctx.room.on(
        "participant_disconnected",
        lambda participant: ctx.shutdown("Moshi Hub voice caller left"),
    )
    language = {"zh-CN": "zh", "en": "en"}.get(str(meta.get("language")))
    agent = MoshiVoiceAgent(ctx, voice, recognition_terms, meta.get("autoCorrection") is not False,
                            recognition_model, language)
    await ctx.connect()
    await ctx.room.local_participant.set_attributes({"moshi.asr.status": "loading"})
    if recognition_model != WHISPER_MODEL:
        try:
            await asyncio.to_thread(warm_whisper_model, recognition_model)
        except Exception as exc:
            LOGGER.exception("selected recognition model failed to load: %s", recognition_model)
            await ctx.room.local_participant.set_attributes({
                "moshi.asr.status": "error",
                "moshi.asr.error": f"识别模型加载失败：{str(exc)[:250]}",
            })
            return

    async def speaker_control(data: rtc.RpcInvocationData) -> str:
        participants = list(ctx.room.remote_participants.values())
        if not participants or data.caller_identity != participants[0].identity:
            raise RuntimeError("声纹操作只能由当前通话发起。")
        action = json.loads(data.payload or "{}").get("action")
        gate = agent.speaker_filter
        if action == "status":
            result = gate.status()
        elif action == "enroll":
            result = gate.start_enrollment()
        elif action == "cancel":
            result = gate.cancel_enrollment()
        elif action == "enable":
            result = gate.set_enabled(True)
        elif action == "disable":
            result = gate.set_enabled(False)
        elif action == "delete":
            result = gate.delete()
        else:
            raise ValueError("无效的声纹操作。")
        return json.dumps(result)

    ctx.room.local_participant.register_rpc_method("moshi.speaker_control", speaker_control)
    ctx.room.local_participant.register_rpc_method("moshi.reply_speech", agent.receive_speech)
    session = AgentSession(user_away_timeout=None)
    await session.start(
        agent=agent,
        room=ctx.room,
        room_options=room_io.RoomOptions(
            delete_room_on_close=True,
            text_input=False,
            audio_input=room_io.AudioInputOptions(
                sample_rate=16_000,
                num_channels=1,
                frame_size_ms=50,
                auto_gain_control=False,
            ),
            audio_output=room_io.AudioOutputOptions(
                sample_rate=24_000,
                num_channels=1,
                track_name="moshi-qwen-voice",
            ),
            text_output=room_io.TextOutputOptions(sync_transcription=False),
        ),
    )
    await ctx.room.local_participant.set_attributes({"moshi.asr.status": "ready"})

    async def interrupt_reply(data: rtc.RpcInvocationData) -> str:
        participants = list(ctx.room.remote_participants.values())
        if not participants or data.caller_identity != participants[0].identity:
            raise RuntimeError("只有当前通话可以打断语音。")
        await session.interrupt(force=True)
        return "{}"

    ctx.room.local_participant.register_rpc_method("moshi.interrupt", interrupt_reply)


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    cli.run_app(server)
