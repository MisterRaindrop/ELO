# ELO local Qwen speech

On Apple Silicon Macs, open ELO's voice settings to deploy the managed Qwen service or connect to a Qwen service you already run. The managed service binds to `127.0.0.1:8768` and runs while ELO is open. Switching to an existing service stops the managed process.

ELO installs a private Python 3.10.20 environment, pinned `mlx-audio` dependencies, and two Qwen3-TTS 1.7B 4-bit models in the app's data directory. The models require several gigabytes. Interrupted downloads resume from the Hugging Face cache. Deployment progress and server errors appear in voice settings and the local log.

Vivian is the default Qwen CustomVoice preset. You can also select Serena, Ryan, or Aiden, or import a WAV recording as a custom voice. For microphone calls, set up the [LiveKit server, voice agent, and MLX Whisper](../livekit-voice/README.md).

`GET /api/voices` returns the presets and playable imports on the running instance, with `defaultVoice` set to `vivian`. Managed and standalone instances maintain their own imported recordings. LiveKit uses the catalog from the Qwen service it connects to.

Packagers use `scripts/prepare-local-voice-runtime.cjs` to stage the voice runtime. On a native Apple Silicon Mac, provide `uv` and `livekit-server` on `PATH` or set `MOSHI_UV_BINARY` and `MOSHI_LIVEKIT_BINARY` to their executable paths. Run the script with `--help` for license and cross-target staging options.
