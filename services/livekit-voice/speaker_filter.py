"""Optional, fully local speaker gate for the LiveKit speech recognizer.

The saved profile contains an embedding, not the enrollment recording. It is a
noise/other-speaker filter, never an authentication decision.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
from pathlib import Path

import numpy as np
import sherpa_onnx

BASE_DIR = Path(__file__).resolve().parent
SPEAKER_DATA_DIR = Path.home() / "Library/Application Support/moshi-hub/local-voice"
MODEL_PATH = Path(os.getenv(
    "MOSHI_SPEAKER_MODEL", SPEAKER_DATA_DIR / "models/wespeaker_zh_cnceleb_resnet34.onnx"
))
PROFILE_PATH = Path(os.getenv(
    "MOSHI_SPEAKER_PROFILE", SPEAKER_DATA_DIR / "speaker-data/profile.json"
))
MIN_ENROLL_SECONDS = 2.0
MIN_VERIFY_SECONDS = 0.7
ENROLL_SAMPLES = 3
SIMILARITY_THRESHOLD = 0.60
LOGGER = logging.getLogger("moshi-speaker-filter")


def _unit(vector: np.ndarray) -> np.ndarray:
    norm = float(np.linalg.norm(vector))
    if not np.isfinite(norm) or norm < 1e-8:
        raise ValueError("声纹样本无效，请在安静环境里重新说话。")
    return vector / norm


class SpeakerFilter:
    def __init__(self, model_path: Path = MODEL_PATH, profile_path: Path = PROFILE_PATH):
        self.model_path = model_path
        self.profile_path = profile_path
        self._extractor: sherpa_onnx.SpeakerEmbeddingExtractor | None = None
        self._profile: np.ndarray | None = None
        self.enabled = False
        self.enrolling = False
        self.error = ""
        self._samples: list[np.ndarray] = []
        self._lock = asyncio.Lock()
        if profile_path.is_file():
            try:
                data = json.loads(profile_path.read_text(encoding="utf-8"))
                vector = np.asarray(data["embedding"], dtype=np.float32)
                if vector.ndim != 1 or vector.size < 64:
                    raise ValueError("Invalid speaker embedding")
                self._profile = _unit(vector)
                self.enabled = bool(data.get("enabled", True))
            except (OSError, ValueError, KeyError, TypeError):
                # Never accidentally enable a malformed profile.
                self._profile = None
                self.enabled = False

    def status(self) -> dict[str, object]:
        return {
            "available": self.model_path.is_file(),
            "enrolled": self._profile is not None,
            "enabled": self.enabled and self._profile is not None,
            "enrolling": self.enrolling,
            "samples": len(self._samples),
            "requiredSamples": ENROLL_SAMPLES,
            "error": self.error,
        }

    def start_enrollment(self) -> dict[str, object]:
        if not self.model_path.is_file():
            raise RuntimeError("本地声纹模型尚未安装。")
        self.enrolling = True
        self.error = ""
        self._samples = []
        return self.status()

    def cancel_enrollment(self) -> dict[str, object]:
        self.enrolling = False
        self._samples = []
        return self.status()

    def set_enabled(self, enabled: bool) -> dict[str, object]:
        if enabled and self._profile is None:
            raise RuntimeError("请先录制你的声纹。")
        self.enabled = enabled
        if self._profile is not None:
            self._save()
        return self.status()

    def delete(self) -> dict[str, object]:
        self.enrolling = False
        self._samples = []
        self._profile = None
        self.enabled = False
        self.profile_path.unlink(missing_ok=True)
        return self.status()

    def _save(self) -> None:
        assert self._profile is not None
        self.profile_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        temporary = self.profile_path.with_suffix(".tmp")
        with temporary.open("w", encoding="utf-8") as handle:
            os.chmod(temporary, 0o600)
            json.dump({"version": 1, "enabled": self.enabled,
                       "embedding": self._profile.tolist()}, handle)
        temporary.replace(self.profile_path)

    def _embedding(self, samples: np.ndarray) -> np.ndarray:
        if self._extractor is None:
            config = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
                model=str(self.model_path), num_threads=1, provider="cpu"
            )
            self._extractor = sherpa_onnx.SpeakerEmbeddingExtractor(config)
        stream = self._extractor.create_stream()
        stream.accept_waveform(sample_rate=16_000, waveform=samples)
        stream.input_finished()
        if not self._extractor.is_ready(stream):
            raise ValueError("声纹样本太短，请至少说两秒。")
        return _unit(np.asarray(self._extractor.compute(stream), dtype=np.float32))

    async def accept(self, samples: np.ndarray, speech_seconds: float | None = None) -> bool:
        """Return whether this turn may reach Whisper and the answer model."""
        if not self.enrolling and (not self.enabled or self._profile is None):
            return True
        async with self._lock:
            minimum = MIN_ENROLL_SECONDS if self.enrolling else MIN_VERIFY_SECONDS
            # Very short clips do not contain enough speaker information.
            duration = speech_seconds if speech_seconds is not None else samples.size / 16_000
            if duration < minimum:
                return False
            try:
                embedding = await asyncio.to_thread(self._embedding, samples)
                self.error = ""
            except Exception as exc:
                self.error = str(exc)
                LOGGER.exception("speaker embedding failed")
                return False
            if self.enrolling:
                self._samples.append(embedding)
                if len(self._samples) >= ENROLL_SAMPLES:
                    self._profile = _unit(np.mean(self._samples, axis=0))
                    self.enabled = True
                    self.enrolling = False
                    self._samples = []
                    self._save()
                return False
            assert self._profile is not None
            return float(np.dot(embedding, self._profile)) >= SIMILARITY_THRESHOLD
