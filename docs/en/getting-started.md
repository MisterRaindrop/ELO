# Getting started with ELO

[Home](../../README.md) · [&#31616;&#20307;&#20013;&#25991;](../zh-CN/getting-started.md)

## Install and verify the official release

On an Apple Silicon Mac running macOS 13 or later, install with Homebrew:

```sh
brew install --cask misterraindrop/tap/elo
```

Or install manually from GitHub Releases:

1. Download the arm64 DMG from [GitHub Releases](https://github.com/MisterRaindrop/ELO/releases).
2. Open the DMG, drag **ELO** to **Applications**, then eject the disk image.
3. To inspect the installed app, run the following commands in Terminal. Check that Gatekeeper accepts the app as Notarized Developer ID and that the displayed signing authority is Developer ID Application. If verification fails, download a fresh copy from the official release page before opening it.

```sh
app_path="/Applications/ELO.app"
codesign --verify --deep --strict --verbose=2 "$app_path"
spctl --assess --type execute --verbose=4 "$app_path"
codesign --display --verbose=4 "$app_path"
```

## Start a session

- **On this Mac.** Open **New Session**, choose the local Mac, choose a project directory, and start a terminal. Install and sign in to your preferred coding agent on the machine where it will run. You can also start a plain shell. The local **Background process** keeper preserves sessions independently of the desktop app.
- **Over SSH with tmux.** In **Settings → SSH hosts**, add or import a host and test the connection. Verify its SSH host key first. Install `tmux` on the remote host, select **tmux** as the keeper, then choose the host and directory in **New Session**. You can also attach an existing tmux session. Use tmux 3.0 or later if you enable ELO's tmux hooks.
- **Over SSH with a managed Linux daemon.** Select **Background process** for a compatible Linux host or for a new session on that host. On first use, ELO uploads and verifies the matching bundle under `~/.moshi/daemon`, starts it as the SSH user, and opens the session. The default Node.js bundle can require an initial transfer of about 45 MB, plus space for extraction and history. To opt in to the static Rust/musl daemon, launch ELO with `MOSHI_REMOTE_DAEMON_ENGINE=rust`. The [platform guide](platforms.md) lists the requirements for each engine.

## Pair an iPhone

Open **Settings → Phone** on your Mac. For **Tailscale direct**, connect both devices to the same Tailscale network. For **Self-hosted relay**, deploy the [Go relay](../../services/moshi-relay/README.md) and save its settings on the Mac. Select **Pair an iPhone…** and scan the QR code with a compatible iPhone companion.

## Deploy local voice

On Apple Silicon, open **Settings → Voice → Deploy with ELO** and select **Set up local voice**. The Mac app ships the LiveKit server, voice worker source, and `uv`. Setup uses the network to provision private Python environments, pinned dependencies, and model weights. In the voice panel, select a local call engine and a reply backend, then grant microphone access when macOS asks.

| Download or component | Approximate size |
| --- | --- |
| Qwen speech output, including its setup files | 5 GB |
| Speech recognition environment | 1.4 GB |
| MLX Whisper model | 1.6 GB |
| Ollama download, if a local server is unavailable | 181 MB |
| Optional default Ollama reply model | 18 GB |

Leave headroom for caches and extracted files. Skip the optional reply model in setup if you already have a suitable model or intend to use a different reply backend. The selected backend determines where reply text is processed. For a manual setup, select **Connect to existing service** for the local Qwen endpoint and run a separate LiveKit server with the ELO voice worker for microphone calls. Launch the worker and desktop with the same `LIVEKIT_URL`, `LIVEKIT_API_KEY`, and `LIVEKIT_API_SECRET`. Configure the server with that key pair. The standalone script passes it to the server through `LIVEKIT_KEYS`. See the [standalone voice setup](../../services/livekit-voice/README.md) for its Python environment and launch scripts.

## Run or build from source

Use an Apple Silicon Mac, Git, Node.js 24, npm 10 or later, and the Xcode Command Line Tools. From the checkout, run `npm ci` followed by `npm run dev`. The development app uses a separate profile. Use `npm run build` for type-checking and compiling and `npm test` to run the test suite.

- **Terminal daemon artifacts.** Install Rust 1.100.1 using [`rust-toolchain.toml`](../../rust-toolchain.toml) for `npm run build:local-daemon` on macOS. For Linux bundles, start Docker with support for `linux/amd64` and `linux/arm64` (native or through QEMU), then run `npm run build:remote-daemon -- --release --engine all` to build both engines.
- **Self-hosted mobile relay.** Use Go 1.26 or later for a native build or build the provided Docker image. [Relay deployment](../../services/moshi-relay/README.md).
- **Full macOS packaging.** In addition to Docker and the build toolchain, provide Python 3, `uv`, and `livekit-server`. The packaging scripts also prepare the Swift QR helper and optional simulator preview assets. Official signing and notarization use the [release workflow](../../.github/workflows/release.yml).
