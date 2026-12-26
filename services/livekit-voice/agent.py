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
from collections import deque
from collections.abc import AsyncIterable, AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass
from difflib import SequenceMatcher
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
PARTIAL_SAMPLES = 6 * 16_000
PCM_STREAM = "application/vnd.moshi.pcm16"
MAX_PCM_BYTES = 4 * 1024 * 1024


@dataclass
class _TurnTiming:
    reply_id: str
    vad_end: float | None = None
    stt_final: float | None = None
    first_sentence: float | None = None

    def sentence_ready(self) -> None:
        if self.first_sentence is None:
            self.first_sentence = time.monotonic()
            LOGGER.info("voice latency: turn=%s first_sentence", self.reply_id)

    def first_audio(self) -> None:
        now = time.monotonic()

        def ms(start: float | None, end: float | None) -> str:
            return f"{(end - start) * 1000:.1f}" if start is not None and end is not None else "n/a"

        LOGGER.info(
            "voice latency: turn=%s vad_end_to_stt_final_ms=%s stt_final_to_first_sentence_ms=%s "
            "first_sentence_to_tts_first_audio_ms=%s ttfa_ms=%s",
            self.reply_id, ms(self.vad_end, self.stt_final), ms(self.stt_final, self.first_sentence),
            ms(self.first_sentence, now), ms(self.vad_end, now),
        )


class _SpokenSection(str):
    """LiveKit forwards str chunks intact with tts_text_transforms disabled."""
    timing: _TurnTiming
    voice: str

    def __new__(cls, text: str, timing: _TurnTiming, voice: str) -> _SpokenSection:
        section = super().__new__(cls, text)
        section.timing = timing
        section.voice = voice
        return section


class _PendingSpeech:
    def __init__(self) -> None:
        self.segments: deque[dict[str, Any]] = deque()
        self.changed = asyncio.Event()
        self.sequence = 0
        self.final = False
        self.length = 0

    def accept(self, value: dict[str, Any]) -> bool:
        legacy = "sequence" not in value and "final" not in value
        sequence = 0 if legacy else value.get("sequence")
        final = True if legacy else value.get("final")
        if (self.final or type(sequence) is not int or sequence != self.sequence
                or type(final) is not bool or self.sequence >= 128):
            return False
        speech = value.get("speech")
        if (not isinstance(speech, str) or self.length + len(speech) > 3000
                or (not speech.strip() and (legacy or not final or self.sequence == 0))):
            raise ValueError("口头答复无效。")
        self.length += len(speech)
        self.sequence += 1
        self.final = final
        if speech.strip():
            self.segments.append(value)
        self.changed.set()
        return True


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
        self.last_final: tuple[str, _TurnTiming] | None = None
        self.language_code = language
        self._vad = vad
        self._finals: deque[tuple[np.ndarray, str | None, asyncio.Future[str]]] = deque()
        self._pending_partial: tuple[np.ndarray, str | None, asyncio.Future[str]] | None = None
        self._decoder: asyncio.Task[None] | None = None
        self._speaker_filter = speaker_filter
        self._correct_transcript = correct_transcript
        self._corrections: dict[str, asyncio.Task[str]] = {}
        self._correction_waiters: dict[asyncio.Task[str], int] = {}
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
        self, buffer: utils.AudioBuffer | np.ndarray, *, provisional: bool = False, language: str | None = None,
    ) -> str:
        pcm = buffer if isinstance(buffer, np.ndarray) else self._pcm(buffer)
        result = asyncio.get_running_loop().create_future()
        self.discard_pending_partial()
        job = (pcm, language, result)
        if provisional:
            self._pending_partial = job
        else:
            self._finals.append(job)
        if self._decoder is None or self._decoder.done():
            self._decoder = asyncio.create_task(self._decode())
        return await result

    def discard_pending_partial(self) -> None:
        if self._pending_partial is not None:
            result = self._pending_partial[2]
            if not result.done():
                result.set_result("")
            self._pending_partial = None

    async def _decode(self) -> None:
        # This task owns the MLX call independently of its waiter. Cancelling
        # an interim subtitle must never start a second concurrent MLX thread.
        while self._finals or self._pending_partial is not None:
            provisional = not self._finals
            if self._finals:
                pcm, language, result = self._finals.popleft()
            else:
                assert self._pending_partial is not None
                pcm, language, result = self._pending_partial
                self._pending_partial = None
            if result.done():
                continue
            try:
                value = await asyncio.to_thread(
                    mlx_whisper.transcribe,
                    pcm,
                    path_or_hf_repo=resolve_whisper_model(self._model),
                    language=language or self.language_code,
                    verbose=None,
                    temperature=0.0 if provisional else (0.0, 0.2, 0.4),
                    condition_on_previous_text=False,
                    initial_prompt=self._recognition_terms,
                )
                if not result.done():
                    result.set_result(str(value.get("text", "")).strip())
            except Exception as exc:
                if not result.done():
                    result.set_exception(exc)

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
            self._correction_waiters[task] = self._correction_waiters.get(task, 0) + 1
            try:
                done, _ = await asyncio.wait({task}, timeout=max_wait)
                if not done:
                    raise asyncio.TimeoutError
                return task.result().strip() or text
            finally:
                self._correction_waiters[task] -= 1
                if not self._correction_waiters[task]:
                    del self._correction_waiters[task]
                    if not task.done():
                        task.cancel()
                    if (task.cancelled() or not task.done()) and self._corrections.get(text) is task:
                        del self._corrections[text]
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


class _RollingTranscript:
    """Align only overlapping windows. The full final decode supersedes all interim text."""

    def __init__(self) -> None:
        self.stable = ""
        self.previous = ""
        self.offset = 0
        self.start = 0

    def update(self, text: str, start: int) -> str:
        if start > self.start and self.previous:
            # Match inside the overlap, tolerating a clipped first word and
            # a revised tail. Never commit a guessed suffix without agreement.
            tail = self.previous[self.offset:]
            match = SequenceMatcher(None, tail, text, autojunk=False).find_longest_match()
            if match.size >= 2:
                # An inserted prefix cannot move the window back into audio
                # that was already clipped from our previous decode.
                self.offset += max(0, match.a - match.b)
            else:
                self.offset = len(self.stable)
        self.start = start
        candidate = self.previous[:self.offset] + text
        # Even previously repeated words can be revised while in the window.
        # Only the part before the aligned window is no longer observable.
        agreed = os.path.commonprefix([self.previous[self.offset:], text])
        self.stable = self.previous[:self.offset] + agreed
        self.previous = candidate
        return candidate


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
        window: deque[np.ndarray] = deque()
        transcript = _RollingTranscript()
        window_size = 0
        samples = 0
        speaking = False
        generation = 0
        last_partial_at = 0.0
        last_interim = ""
        partial_tasks: set[asyncio.Task[None]] = set()
        verifying = False
        correction_task: asyncio.Task[None] | None = None
        correction_tasks: set[asyncio.Task[None]] = set()

        def emit_interim(text: str) -> None:
            self._event_ch.send_nowait(stt.SpeechEvent(
                type=stt.SpeechEventType.INTERIM_TRANSCRIPT,
                request_id=str(uuid.uuid4()),
                alternatives=[stt.SpeechData(language=self._recognizer.language_code or "", text=text)],
            ))

        def append_audio(frames: list[rtc.AudioFrame]) -> None:
            nonlocal samples, window_size
            if not frames:
                return
            pcm = self._recognizer._pcm(frames)
            window.append(pcm)
            window_size += pcm.size
            samples += pcm.size
            while window_size > PARTIAL_SAMPLES:
                excess = window_size - PARTIAL_SAMPLES
                if window[0].size <= excess:
                    window_size -= window.popleft().size
                else:
                    window[0] = window[0][excess:]
                    window_size -= excess

        async def correct_partial(text: str, turn: int) -> None:
            corrected = await self._recognizer.correct(text)
            if speaking and turn == generation and text == last_interim and corrected != text:
                emit_interim(corrected)

        async def forward_input() -> None:
            async for item in self._input_ch:
                if isinstance(item, self._FlushSentinel):
                    vad_stream.flush()
                else:
                    vad_stream.push_frame(item)
            vad_stream.end_input()

        async def partial(pcm: np.ndarray, start: int, turn: int) -> None:
            nonlocal last_interim, correction_task, verifying
            try:
                if not speaking or turn != generation:
                    return
                # Every window reaching Whisper must independently pass the
                # speaker gate. Enrollment and final verification use the full utterance.
                gate = self._recognizer._speaker_filter
                if gate is not None:
                    if gate.enrolling:
                        return
                    if gate.enabled:
                        verifying = True
                        try:
                            if not await gate.accept(pcm) or not speaking or turn != generation:
                                return
                        finally:
                            verifying = False
                text = await self._recognizer._transcribe(pcm, provisional=True)
                if not speaking or turn != generation or not text:
                    return
                text = transcript.update(text, start)
                if text != last_interim:
                    last_interim = text
                    emit_interim(text)
                    if correction_task is not None:
                        correction_task.cancel()
                    if self._recognizer._correct_transcript is not None:
                        correction_task = asyncio.create_task(correct_partial(text, turn))
                        correction_tasks.add(correction_task)
                        correction_task.add_done_callback(correction_tasks.discard)
            except Exception:
                LOGGER.warning("provisional Whisper transcription failed", exc_info=True)

        async def recognize() -> None:
            nonlocal speaking, generation, transcript, correction_task
            nonlocal last_partial_at, last_interim, samples, window_size
            async for event in vad_stream:
                if event.type == VADEventType.START_OF_SPEECH:
                    if correction_task is not None:
                        correction_task.cancel()
                        correction_task = None
                    speaking = True
                    generation += 1
                    self._recognizer.reset_corrections()
                    window.clear()
                    window_size = samples = 0
                    transcript = _RollingTranscript()
                    append_audio(event.frames)
                    last_partial_at = time.monotonic()
                    last_interim = ""
                    self._event_ch.send_nowait(stt.SpeechEvent(stt.SpeechEventType.START_OF_SPEECH))
                elif event.type == VADEventType.INFERENCE_DONE and speaking:
                    append_audio(event.frames)
                    elapsed = time.monotonic() - last_partial_at
                    duration = samples / 16_000
                    if duration >= 1.0 and elapsed >= 0.65 and not verifying:
                        last_partial_at = time.monotonic()
                        partial_task = asyncio.create_task(
                            partial(np.concatenate(window), samples - window_size, generation)
                        )
                        partial_tasks.add(partial_task)
                        partial_task.add_done_callback(partial_tasks.discard)
                elif event.type == VADEventType.END_OF_SPEECH:
                    started = time.monotonic()
                    timing = _TurnTiming(str(uuid.uuid4()), started)
                    LOGGER.info("voice latency: turn=%s vad_end", timing.reply_id)
                    self._recognizer.last_final = None
                    speaking = False
                    self._event_ch.send_nowait(stt.SpeechEvent(
                        type=stt.SpeechEventType.END_OF_SPEECH,
                        speech_end_time=time.time() - event.silence_duration,
                    ))
                    self._recognizer.discard_pending_partial()
                    window.clear()
                    pcm = self._recognizer._pcm(event.frames)
                    gate = self._recognizer._speaker_filter
                    # speaking=False suppresses old subtitles. Keep the waiter
                    # alive through final decoding so correct() can share its RPC.
                    try:
                        if gate is not None and not await gate.accept(
                            pcm, speech_seconds=event.speech_duration
                        ):
                            continue
                        text = await self._recognizer._transcribe(pcm)
                        recognized_at = time.monotonic()
                        if correction_task is not None and text != last_interim:
                            correction_task.cancel()
                            correction_task = None
                        text = await self._recognizer.correct(text, max_wait=0.3)
                    finally:
                        if correction_task is not None:
                            correction_task.cancel()
                            correction_task = None
                    timing.stt_final = time.monotonic()
                    LOGGER.info("voice latency: turn=%s final recognition %.3fs, correction %.3fs",
                                timing.reply_id, recognized_at - started, timing.stt_final - recognized_at)
                    if text:
                        self._recognizer.last_final = (text, timing)
                        LOGGER.info("voice latency: turn=%s stt_final", timing.reply_id)
                        self._event_ch.send_nowait(stt.SpeechEvent(
                            type=stt.SpeechEventType.FINAL_TRANSCRIPT,
                            request_id=timing.reply_id,
                            alternatives=[stt.SpeechData(language=self._recognizer.language_code or "", text=text)],
                        ))

        tasks = [asyncio.create_task(forward_input()), asyncio.create_task(recognize())]
        try:
            await asyncio.gather(*tasks)
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            for task in partial_tasks | correction_tasks:
                task.cancel()
            await asyncio.gather(*partial_tasks, *correction_tasks, return_exceptions=True)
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
    if limit < 1:
        raise ValueError("Speech chunk limit must be positive")
    spoken = re.sub(r"```[\s\S]*?(?:```|$)", "代码示例请看屏幕。", text)
    spoken = re.sub(r"~~[^~]+~~|[\U0001F000-\U0001FBFF\u2600-\u27BF\uFE0F\u200D]", "", spoken)
    spoken = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", spoken)
    spoken = re.sub(r"(?m)^\s{0,3}(?:#{1,6}\s+|[-*+]\s+|\d+\.\s+|>\s+)", "", spoken)
    spoken = re.sub(r"[*_`]+", "", spoken)
    spoken = re.sub(r"\s+", " ", spoken).strip()
    chunks: list[str] = []
    start = 0
    while start + limit < len(spoken):
        end = start + limit
        cut = max(spoken.rfind(mark, start, end) + 1 for mark in "。！？；，、.!?;, ")
        if cut <= start or cut - start < limit // 2:
            cut = end
        chunks.append(spoken[start:cut].rstrip())
        start = cut
        while start < len(spoken) and spoken[start].isspace():
            start += 1
    if start < len(spoken):
        chunks.append(spoken[start:])
    return chunks


async def _speech_phrases(text: AsyncIterable[str]) -> AsyncIterator[str]:
    # New senders deliver complete, self-contained phrases. Prioritize a short
    # opening sentence even when a legacy sender returns an entire paragraph.
    first = True
    async for section in text:
        for phrase in _speech_chunks(section):
            parts = [phrase]
            if first:
                first = False
                for match in re.finditer(r'(?:[。！？!?；;]+|\.(?=\s|$))[”’」』）"]*', phrase):
                    if match.end() > 40:
                        break
                    if match.end() >= 15 and phrase[match.end():].strip():
                        parts = [phrase[:match.end()], phrase[match.end():].lstrip()]
                        break
            for part in parts:
                if isinstance(section, _SpokenSection):
                    yield _SpokenSection(part, section.timing, section.voice)
                else:
                    yield part


def normalize_voice(value: object) -> str:
    if isinstance(value, str) and (value in VALID_VOICES or re.fullmatch(r"custom_[0-9a-f]{16}", value)):
        return value
    return DEFAULT_VOICE


class MoshiVoiceAgent(Agent):
    _prepared_voice: tuple[str, str] | None = None
    _prepare_lock: asyncio.Lock | None = None
    _prewarm_task: asyncio.Task[None] | None = None
    _active_speech_id: str | None = None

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
        self._pending_speech: dict[str, _PendingSpeech] = {}

    async def receive_speech(self, data: rtc.RpcInvocationData) -> str:
        participants = list(self._ctx.room.remote_participants.values())
        if not participants or data.caller_identity != participants[0].identity:
            raise RuntimeError("只有当前通话可以发送口头答复。")
        value = json.loads(data.payload)
        if not isinstance(value, dict) or not isinstance(value.get("replyId"), str):
            return json.dumps({"accepted": False})
        pending = self._pending_speech.get(value["replyId"])
        return json.dumps({"accepted": pending is not None and pending.accept(value)})

    def _select_voice(self, value: dict[str, Any]) -> None:
        requested = value.get("voice")
        if isinstance(requested, str):
            self._voice = normalize_voice(requested)

    async def on_enter(self) -> None:
        async def prewarm() -> None:
            try:
                await self._prepare_voice(self._voice)
            except Exception:
                LOGGER.warning("Qwen prewarm failed; will retry at playback", exc_info=True)

        self._prewarm_task = asyncio.create_task(prewarm())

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
        if self._prewarm_task is not None:
            self._prewarm_task.cancel()
            await asyncio.gather(self._prewarm_task, return_exceptions=True)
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
        messages = _chat_messages(chat_ctx)
        timing = _TurnTiming(str(uuid.uuid4()))
        # LiveKit may combine final transcripts into one user turn. Only claim
        # the last VAD endpoint when it belongs to this request.
        recognizer = getattr(self, "stt", None)
        if isinstance(recognizer, MLXWhisperSTT) and recognizer.last_final:
            transcript, last_timing = recognizer.last_final
            if messages and messages[-1]["role"] == "user" and messages[-1]["text"].endswith(transcript):
                timing = last_timing
                recognizer.last_final = None
        reply_id = timing.reply_id
        pending = _PendingSpeech()
        self._pending_speech[reply_id] = pending
        request = asyncio.create_task(self._ctx.room.local_participant.perform_rpc(
            destination_identity=participants[0].identity,
            method="moshi.generate_reply",
            payload=json.dumps(
                {"replyId": reply_id, "messages": messages, "speechSegments": True}, ensure_ascii=False
            ),
            response_timeout=90.0,
        ))
        request.add_done_callback(lambda _: pending.changed.set())
        spoken = ""
        try:
            while True:
                while pending.segments:
                    value = pending.segments.popleft()
                    self._select_voice(value)
                    spoken += value["speech"]
                    timing.sentence_ready()
                    yield _SpokenSection(value["speech"].strip(), timing, self._voice)
                if request.done() or pending.final:
                    break
                pending.changed.clear()
                await pending.changed.wait()
            value = json.loads(await request)
            text = str(value.get("text", "")).strip()
            if not text:
                raise RuntimeError("Moshi Hub 回答后端没有返回文本。")
            LOGGER.info("voice latency: turn=%s complete backend reply %.3fs", reply_id, time.monotonic() - started)
            speech = value.get("speech")
            if not spoken:
                remaining = speech.strip() if isinstance(speech, str) and speech.strip() else text
            elif not pending.final and isinstance(speech, str) and speech.startswith(spoken):
                # Recover a dropped final segment without replaying the prefix.
                remaining = speech[len(spoken):].strip()
            else:
                remaining = ""
            if remaining:
                self._select_voice(value)
                timing.sentence_ready()
                yield _SpokenSection(remaining, timing, self._voice)
        finally:
            self._pending_speech.pop(reply_id, None)
            request.cancel()
            await asyncio.gather(request, return_exceptions=True)

    async def _qwen_events(self, response: aiohttp.ClientResponse) -> AsyncIterator[dict[str, Any]]:
        if getattr(response, "content_type", None) == PCM_STREAM:
            while line := await response.content.readline():
                event = json.loads(line)
                if not isinstance(event, dict):
                    raise RuntimeError("Qwen 音频帧头无效。")
                if event.get("type") == "audio":
                    size = event.get("pcmBytes")
                    if (type(size) is not int or not 0 < size <= MAX_PCM_BYTES or size % 2
                            or event.get("audioFormat") != "pcm16" or event.get("samples") != size // 2):
                        raise RuntimeError("Qwen PCM16 音频帧长度无效。")
                    event["pcm"] = await response.content.readexactly(size)
                elif "pcmBytes" in event:
                    raise RuntimeError("Qwen 音频帧类型无效。")
                yield event
            return

        # Legacy servers ignore Accept and stream Base64 SSE instead.
        decoder = codecs.getincrementaldecoder("utf-8")()
        pending = ""
        async for chunk in response.content.iter_chunked(64 * 1024):
            pending += decoder.decode(chunk)
            while "\n\n" in pending:
                block, pending = pending.split("\n\n", 1)
                event = self._sse_event(block)
                if event:
                    yield event

    async def tts_node(
        self, text: AsyncIterable[str], model_settings: ModelSettings
    ) -> AsyncIterator[rtc.AudioFrame]:
        del model_settings
        await self._ctx.room.local_participant.set_attributes({"moshi.tts.status": "generating", "moshi.tts.error": ""})
        request_id = None
        generation = None
        first_audio = True
        try:
            async for phrase in _speech_phrases(text):
                voice = phrase.voice if isinstance(phrase, _SpokenSection) else self._voice
                request_id = uuid.uuid4().hex
                generation = None
                audio_frames = 0
                byte_stream: AudioByteStream | None = None
                async with self._run_phrase(voice, phrase, request_id) as response:
                    async for event in self._qwen_events(response):
                        if event.get("requestId", request_id) != request_id:
                            continue
                        if generation is None:
                            generation = event.get("workerGeneration")
                        elif event.get("workerGeneration", generation) != generation:
                            continue
                        kind = event.get("type")
                        if kind == "error":
                            raise RuntimeError(str(event.get("message", "Qwen 语音生成失败。")))
                        if kind == "cancelled":
                            request_id = None
                            return
                        if kind == "done":
                            request_id = None
                            frames = byte_stream.flush() if byte_stream is not None else []
                        elif kind == "audio":
                            sample_rate = int(event["sample_rate"])
                            if not 8000 <= sample_rate <= 192000:
                                raise RuntimeError("Qwen 音频采样率无效。")
                            if byte_stream is None:
                                byte_stream = AudioByteStream(
                                    sample_rate=sample_rate,
                                    num_channels=1,
                                    samples_per_channel=sample_rate // 50,
                                )
                            pcm = event["pcm"]
                            if not isinstance(pcm, bytes):
                                pcm = base64.b64decode(pcm, validate=True)
                            if event.get("audioFormat") != "pcm16":
                                floats = np.frombuffer(pcm, dtype="<f4")
                                pcm = (np.clip(np.nan_to_num(floats), -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
                            frames = byte_stream.push(pcm)
                        else:
                            continue
                        for frame in frames:
                            audio_frames += 1
                            if first_audio:
                                first_audio = False
                                await self._ctx.room.local_participant.set_attributes({"moshi.tts.status": "playing"})
                                if isinstance(phrase, _SpokenSection):
                                    phrase.timing.first_audio()
                            yield frame
                        if kind == "done":
                            break
                    if request_id is not None:
                        raise RuntimeError("Qwen 语音流在播放完成前中断。")
                    if not audio_frames:
                        raise RuntimeError("Qwen 已返回文字，但本轮没有生成任何语音帧。")
            await self._ctx.room.local_participant.set_attributes({"moshi.tts.status": "ready"})
        except Exception as error:
            self._prepared_voice = None
            LOGGER.exception("local voice playback failed")
            try:
                await self._ctx.room.local_participant.set_attributes({"moshi.tts.status": "error", "moshi.tts.error": str(error)[:200]})
            except Exception:
                pass
            raise
        finally:
            # Older Qwen deployments ignore the cancellation body. Avoid
            # sending their global cancel after a subsequent request began.
            if request_id is not None and (generation is not None or self._active_speech_id == request_id):
                await self._cancel_qwen(request_id, generation)

    @asynccontextmanager
    async def _run_phrase(
        self, voice: str, phrase: str, request_id: str,
    ) -> AsyncIterator[aiohttp.ClientResponse]:
        for attempt in range(2):
            target = await self._prepare_voice(voice)
            self._active_speech_id = request_id
            async with self._session().post(
                f"{QWEN_URL}/api/run", headers={"Accept": PCM_STREAM},
                json={"target": target, "text": phrase, "mode": "direct", "requestId": request_id,
                      "record": False, "audioFormat": "pcm16"},
            ) as response:
                if response.status < 400:
                    yield response
                    return
                message = (await response.text())[:300]
                # Older servers reject a cold worker before opening the SSE stream.
                if attempt == 0 and response.status == 400 and "预热" in message:
                    self._prepared_voice = None
                    continue
                raise RuntimeError(f"Qwen 本地语音服务返回 {response.status}：{message}")

    def _session(self) -> aiohttp.ClientSession:
        if self._http is None or self._http.closed:
            self._http = aiohttp.ClientSession(
                timeout=aiohttp.ClientTimeout(total=None, connect=5, sock_read=180),
                headers={"X-Moshi-Token": QWEN_TOKEN} if QWEN_TOKEN else None,
            )
        return self._http

    async def _prepare_voice(self, requested: str) -> str:
        if self._prepare_lock is None:
            self._prepare_lock = asyncio.Lock()
        async with self._prepare_lock:
            if self._prepared_voice is None or self._prepared_voice[0] != requested:
                self._prepared_voice = None
                self._prepared_voice = (requested, await self._load_voice(requested))
            return self._prepared_voice[1]

    async def _load_voice(self, requested: str) -> str:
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
            prepared = await response.json()
            if (not isinstance(prepared, dict) or not isinstance(prepared.get("target"), str)
                    or prepared["target"] != target
                    or prepared.get("ready", True) is not True or prepared.get("state", "ready") != "ready"
                    or prepared.get("type", "prepared") != "prepared"):
                raise RuntimeError("Qwen 模型预热未完成。")
            return prepared["target"]

    async def _cancel_qwen(self, request_id: str, generation: int | None) -> None:
        try:
            async with self._session().post(
                f"{QWEN_URL}/api/cancel",
                json={"requestId": request_id, "workerGeneration": generation},
                timeout=aiohttp.ClientTimeout(total=3),
            ) as response:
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
    # The SDK's default streaming Markdown filter buffers trailing punctuation.
    # _speech_chunks handles cleanup locally and preserves phrase boundaries.
    session = AgentSession(user_away_timeout=None, tts_text_transforms=None)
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
