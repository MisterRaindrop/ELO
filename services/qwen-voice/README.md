# ELO local Qwen speech

On Apple Silicon Macs, open ELO's voice settings to deploy the managed Qwen service or connect to a Qwen service you already run. The managed service binds to `127.0.0.1:8768` and runs while ELO is open. Switching to an existing service stops the managed process.

ELO installs a private Python 3.10.20 environment, pinned `mlx-audio` dependencies, and two Qwen3-TTS 1.7B 4-bit models in the app's data directory. The models require several gigabytes. Interrupted downloads resume from the Hugging Face cache. Deployment progress and server errors appear in voice settings and the local log.

Vivian is the default Qwen CustomVoice preset. You can also select Serena, Ryan, or Aiden, or import a WAV recording as a custom voice. For microphone calls, set up the [LiveKit server, voice agent, and MLX Whisper](../livekit-voice/README.md).

`GET /api/voices` returns the presets and playable imports on the running instance, with `defaultVoice` set to `vivian`. Managed and standalone instances maintain their own imported recordings. LiveKit uses the catalog from the Qwen service it connects to.

The server accepts `POST /api/run` with `target`, `mode` (`direct` or `reply`) and `text` (1–220 characters). It prepares the voice if needed. Clients can still warm a voice in advance through `POST /api/prepare`.

- Send a unique `requestId` per run. To interrupt it, post the same `requestId` to `/api/cancel` and include `workerGeneration` from the stream when available. An empty cancellation POST applies only to an untagged legacy run.
- SSE audio defaults to Base64 float32. Set `audioFormat` to `pcm16` for little-endian signed 16-bit samples. Check each event's format when connecting to older services.
- Live runs return an empty `recording` string by default. Pass `record: true` to write a WAV as audio arrives and receive its local URL on completion.

## Binary stream

Send `Accept: application/vnd.moshi.pcm16` to `POST /api/run`. Check the response's content type because earlier deployments may return SSE. The worker pipe and HTTP response use the same framing. Each event starts with one UTF-8 JSON line terminated by LF. An `audio` header includes `pcmBytes`, `samples`, `sample_rate`, `audioFormat: "pcm16"`, `requestId` and `workerGeneration`. Read exactly `pcmBytes` bytes of raw mono little-endian signed PCM16 before reading the next JSON line. Audio may contain LF. The byte count is positive, even, at most 4 MiB and twice the sample count. Other events carry no binary body. Expect a terminal `done`, `error` or `cancelled` event.

## Model readiness and release

`GET /` identifies the HTTP service. Use authenticated `GET /api/health` for the latest model state and worker generation. Possible states are `unloaded`, `loading`, `warming`, `ready`, `running`, `evicting` and `failed`. Each prepare or run rechecks the worker, model kind, voice and imported reference version. A fresh warmup must finish successfully and produce finite, non-silent audio. A failed switch clears the old target. Preparation reports `model_load_ms`, `warmup_ms`, `warmup_first_chunk_ms`, `prepare_ms` and `reused`. Time to the first warmup chunk includes lazy compilation and inference. MLX does not expose a separate compilation timer here.

The server checks every five seconds and retires an idle worker after five minutes. macOS memory pressure shortens that interval to 30 seconds at warning level and zero at critical level. Active synthesis completes before eviction. `POST /api/release` also queues a release behind current work. The next prepare or run starts a new worker and revalidates the voice. Managed endpoints other than `/` require `X-Moshi-Token`.

Packagers use `scripts/prepare-local-voice-runtime.cjs` to stage the voice runtime. On a native Apple Silicon Mac, provide `uv` and `livekit-server` on `PATH` or set `MOSHI_UV_BINARY` and `MOSHI_LIVEKIT_BINARY` to their executable paths. Run the script with `--help` for license and cross-target staging options.
