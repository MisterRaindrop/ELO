# iOS UI Test Audio Fixture

`voice-sample.wav` is a clean synthetic test fixture (16 kHz, 16-bit mono PCM WAV, 5.15 s) generated programmatically with Python's standard `wave` module under the Apache-2.0 license for automated iOS Simulator audio-pipeline tests (`RemoteBotUITests.swift`). It contains a gentle multi-tone cadence and no human voice recordings, macOS system TTS voices, or third-party copyrighted audio.

To regenerate locally with Python 3:

```bash
python3 - <<'PY'
import math, struct, wave

sr = 16000
total_frames = int(sr * 5.15)  # 82,400 frames (5.15 s)
# Gentle multi-tone cadence (start_s, dur_s, fundamental_hz, amp)
phrases = [
    (0.15, 0.42, 261.63, 0.24),
    (0.65, 0.36, 329.63, 0.22),
    (1.10, 0.50, 392.00, 0.25),
    (1.85, 0.40, 349.23, 0.22),
    (2.35, 0.45, 293.66, 0.24),
    (2.90, 0.55, 440.00, 0.23),
    (3.70, 0.42, 329.63, 0.22),
    (4.22, 0.68, 261.63, 0.24),
]

samples = [0.0] * total_frames
for start, dur, freq, amp in phrases:
    i0 = int(start * sr)
    n = int(dur * sr)
    fade = max(1, int(0.03 * sr))
    for k in range(n):
        idx = i0 + k
        if idx >= total_frames:
            break
        t = k / sr
        env = 1.0
        if k < fade:
            env = 0.5 * (1.0 - math.cos(math.pi * k / fade))
        elif k > n - fade:
            env = 0.5 * (1.0 - math.cos(math.pi * (n - k) / fade))
        # Subtle speech-like amplitude modulation plus soft 2nd/3rd harmonics
        mod = 0.85 + 0.15 * math.sin(2.0 * math.pi * 4.5 * t)
        val = (
            0.70 * math.sin(2.0 * math.pi * freq * t)
            + 0.20 * math.sin(2.0 * math.pi * (2.0 * freq) * t)
            + 0.10 * math.sin(2.0 * math.pi * (3.0 * freq) * t)
        )
        samples[idx] += amp * env * mod * val

with wave.open("ios/MoshiUITests/Audio/voice-sample.wav", "wb") as wav:
    wav.setnchannels(1)
    wav.setsampwidth(2)
    wav.setframerate(sr)
    pcm = bytearray()
    for s in samples:
        clamped = max(-1.0, min(1.0, s))
        pcm += struct.pack("<h", int(round(clamped * 32767)))
    wav.writeframes(pcm)
PY
```
