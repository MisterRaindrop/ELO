# ELO local LiveKit voice

This sidecar keeps the full call path on the Mac:

1. Electron publishes microphone audio to a local LiveKit server.
2. LiveKit Agents uses Silero VAD, the local `v1-mini` turn detector, and MLX Whisper.
3. The recognized turn is sent back to ELO over LiveKit RPC so the selected Ollama, Codex, or Claude backend can answer.
4. The agent streams the answer through the local Qwen speech service at `127.0.0.1:8768` and publishes the synthesized speech as a LiveKit audio track. The default voice is Vivian.

Each call gets a fresh LiveKit room and Agent job while its discussion history stays intact. MLX Whisper starts provisional decoding after one second of speech, then schedules updates at least 650 ms apart whenever the previous decode has completed. It replaces them with a final transcript at the end of the turn. This is rolling recognition, not a guarantee of one character per audio frame. The local worker prewarms the default Whisper model before accepting a call; a custom model loads on first use. Room connection and Qwen preparation overlap, with the microphone enabled only after preparation succeeds. During local calls that use Ollama for replies or correction, the sidebar prewarms the selected model and refreshes its one-hour residency every four minutes.

Voice settings enable transcript correction by default. During speech, each provisional Whisper snapshot is shown immediately and then corrected asynchronously with the configured local model. Only the newest snapshot's correction may update the subtitle. Final recognition reuses correction results or in-flight work for identical text, with at most 300 ms of extra waiting; otherwise the original recognition is sent to the reply backend. The correction request itself has a three-second budget and uses local Ollama with thinking disabled. Corrections preserve numbers and negation. A slow correction falls back to the original text without disabling later attempts. Connection failures disable correction for that call. The switch takes effect on the next call.

For local voice output, Ollama and Codex text backends can deliver the completed `<spoken_reply>` section before finishing the full screen answer. The current desktop renderer sends this section once. The agent prioritizes a complete opening sentence of 15–40 characters when available, then splits remaining speech into requests of at most 220 characters. It cannot begin before the renderer supplies speech. Older clients retain the final-response fallback. Native Codex subscription voice is unchanged.

The agent advertises `speechSegments: true` in `moshi.generate_reply`. A streaming sender can invoke `moshi.reply_speech` once per complete spoken sentence while the screen answer continues. Send `{replyId, sequence, speech, final, voice}` with a zero-based contiguous sequence and only the new spoken text. Keep conditions and negations in the first sentence. Wait for `accepted: true` before advancing. The last segment sets `final: true` and may contain empty text after a nonempty segment. The receiver limits each turn to 128 segments and 3,000 characters, checks caller identity and ignores replayed, out-of-order and late messages. A legacy `{replyId, speech, voice}` closes the stream in one call. The full reply cannot replay speech already delivered.

LiveKit requests the [binary PCM16 stream](../qwen-voice/README.md#binary-stream) and reads Base64 SSE from older services. A `voice latency:` log entry correlates VAD end, corrected STT final, first spoken sentence and the first audio frame handed to LiveKit by turn ID. `ttfa_ms` measures the interval from the VAD end event to that first frame, including voice preparation. It excludes VAD silence detection and client playout. Missing STT timing is reported as `n/a`.

Automatic reasoning for voice replies on the default local Ollama endpoint uses `think: false` and `keep_alive: "1h"`. Explicit reasoning levels, text discussions, and other OpenAI-compatible endpoints retain their selected behavior. Qwen CustomVoice presets now stream audio like Base clones instead of waiting for the whole utterance. Logs prefixed `voice latency:` report final recognition, correction, spoken-section readiness, complete-answer time and Qwen first-audio time separately; these measurements are not interchangeable with microphone-to-speaker latency.

No OpenAI API key is used. Voice settings accept an absolute path to a local MLX Whisper model directory or an already cached Hugging Face MLX Whisper repository ID. Setup downloads the [pinned MLX Whisper snapshot](https://huggingface.co/mlx-community/whisper-large-v3-turbo/tree/ed1ebfc04f2b537b24133b8e09d361ee4388eab7) into the LiveKit agent's cache. To download a different repository with `download_models.py`, set `MOSHI_WHISPER_MODEL` and `MOSHI_WHISPER_REVISION` to its repository ID and full commit SHA. Use the same settings when starting the worker. The worker opens cached snapshots offline. Changing the model in Voice settings takes effect on the next call.

For optional speaker filtering, run `npm run voice:speaker:setup` once from the repository root. This downloads the official 25 MB Chinese WeSpeaker ONNX model into the app profile's `local-voice/models` and verifies its SHA-256 checksum. Each profile keeps its own files in its data directory: the release build in `~/Library/Application Support/moshi-hub/local-voice`, `npm run dev` in `moshi-hub-dev/local-voice` (the scripts' default), `dev:local-voice:stack` in `moshi-hub-local-voice/local-voice`; set `MOSHI_SPEAKER_DIR` to point the scripts elsewhere. The Python environment pins `sherpa-onnx==1.12.26` and `onnxruntime==1.23.2` for the existing Python 3.10 worker; `run-local-livekit.sh` repairs the macOS wheel's missing native library link before launch. The profile is stored locally in that directory's `speaker-data/profile.json` as an embedding only; no enrollment recording is saved. The startup script copies an existing repository-local profile and model on first run, leaving the originals untouched.

Open **Voice settings → Only my voice** during a call, then record three separate utterances of at least two seconds each. The next utterance is accepted only after its speaker embedding matches the profile. This is an optional filter for nearby speakers, not a security or authentication feature. It can reject short or noisy utterances and it cannot separate overlapping speakers. With filtering enabled, each provisional audio prefix is verified before recognition; the complete utterance is verified again. Enrollment still consumes only complete utterances and emits no provisional text.

ELO generates a fresh API key and secret for each managed LiveKit server start. The app passes them to the server and the agent at runtime. For a standalone development stack, generate credentials in your shell before launching the existing script:

```bash
export LIVEKIT_URL=ws://127.0.0.1:7880
export LIVEKIT_API_KEY="moshi_$(openssl rand -hex 16)"
export LIVEKIT_API_SECRET="$(openssl rand -hex 32)"
export LIVEKIT_KEYS="$LIVEKIT_API_KEY: $LIVEKIT_API_SECRET"
npm run dev:local-voice:stack
```

To run only the LiveKit server and agent, export the same variables and run:

```bash
npm run voice:livekit
```

Launch ELO with the same `LIVEKIT_URL`, `LIVEKIT_API_KEY`, and `LIVEKIT_API_SECRET` when connecting to a standalone server. The server must already have the ELO voice agent running.

`livekit.local.yaml` binds the media server to loopback, disables TURN and public STUN discovery, and exposes only the local development ports `7880`–`7882`.

## Local latency sample (2026-10-09)

These are isolated component measurements on the development Mac, not an installed-app or microphone-to-speaker acceptance test. No audio was played, and no new models were downloaded.

| Component | Fixed sample | Observed time |
| --- | --- | --- |
| MLX Whisper large-v3-turbo, warm | Existing 2 / 5 / 8 second WAV excerpts | 0.332 / 0.336 / 0.478 s |
| Ollama Qwen3.8 27B, automatic voice (`think: false`) | Same short architecture/performance question, 3 trials | Spoken section ready: 3.269 / 3.693 / 2.438 s |
| Same Ollama requests | Full screen answer, 286–359 characters | 15.548 / 16.464 / 11.586 s |
| Qwen CustomVoice 4-bit, warm Vivian | Same short sentence, temperature 0, 2 trials | First audio: 1.218–1.521 s without streaming; 0.116–0.176 s with streaming |

The CustomVoice sample produced 5.6 seconds of audio in both modes. Base cloning already streamed before this change; do not attribute the CustomVoice first-audio reduction to Base clones. The new early spoken-section handoff benefits both local output types.

Separate Ollama `low` reasoning trials took 19.150–50.525 seconds to produce the spoken section and 30.405–56.415 seconds for the complete answer. Those use a different reasoning policy from automatic voice, so this is not solely a streaming-speed comparison. Explicit reasoning selections are preserved.

Measured one-time initialization was 9.908 s for Ollama, 3.204 s for Whisper, and 3.067 s for CustomVoice model loading (excluding its synthesis warmup). Prewarming and residency reduce repeated waits but do not make a genuinely cold start instantaneous. Tool-heavy Codex/Claude work and noisy microphone input still need real-call validation.
