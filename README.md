<p align="center">
  <img src="docs/assets/elo-hero.svg" alt="ELO — Agentic Development Environment" width="100%" />
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="License: Apache-2.0" /></a>
  <a href="https://github.com/MisterRaindrop/ELO/releases"><img src="https://img.shields.io/github/v/release/MisterRaindrop/ELO" alt="Latest Release" /></a>
  <a href="ROADMAP.md"><img src="https://img.shields.io/badge/status-public%20beta-orange" alt="Status: Public Beta" /></a>
  <a href="https://github.com/MisterRaindrop/ELO/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/MisterRaindrop/ELO/ci.yml?branch=main&amp;label=CI" alt="CI" /></a>
  <a href="docs/en/platforms.md"><img src="https://img.shields.io/badge/macOS-Apple%20Silicon-000000" alt="Platform: macOS Apple Silicon" /></a>
  <a href="CONTRIBUTING.md"><img src="https://img.shields.io/badge/PRs-welcome-brightgreen" alt="PRs Welcome" /></a>
  <a href="https://github.com/MisterRaindrop/ELO/discussions"><img src="https://img.shields.io/github/discussions/MisterRaindrop/ELO" alt="GitHub Discussions" /></a>
</p>

<p align="center">
  <strong>English</strong> | <a href="README.zh-CN.md">&#31616;&#20307;&#20013;&#25991;</a>
</p>

<p align="center">
  <a href="https://github.com/MisterRaindrop/ELO/releases">Releases</a> &middot;
  <a href="CHANGELOG.md">Changelog</a> &middot;
  <a href="docs/en/">Docs</a> &middot;
  <a href="docs/en/architecture.md">Architecture</a> &middot;
  <a href="ROADMAP.md">Roadmap</a> &middot;
  <a href="https://github.com/MisterRaindrop/ELO/discussions">Discussions</a> &middot;
  <a href="SECURITY.md">Security</a>
</p>

---

**ELO** is an open-source **Agentic Development Environment (ADE)** for running, isolating, and reviewing AI coding agents alongside your code — locally on macOS and persistently over SSH.

> [!NOTE]
> **Public Beta (`0.x`):** ELO is under active development. Core macOS workspace, persistent SSH daemon, and multi-agent workflows are ready for daily use, while several features, settings, and cross-platform targets are still evolving. Feedback and bug reports are very welcome in [Issues](https://github.com/MisterRaindrop/ELO/issues) and [Discussions](https://github.com/MisterRaindrop/ELO/discussions).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/preview-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/preview-light.png" />
    <img src="docs/assets/preview-dark.png" alt="ELO Desktop Workspace — Multi-Host Agent Launcher" width="100%" />
  </picture>
</p>

<details>
  <summary><strong>Watch interactive UI walkthrough (GIF)</strong></summary>
  <p align="center">
    <img src="docs/assets/demo.gif" alt="ELO Interactive Walkthrough — Multi-Host Launcher, Command Palette, and Dark/Light Themes" width="100%" />
  </p>
</details>

## Why ELO?

1. **Persistent Local & SSH Daemons** — Terminal PTYs and scrollback live in a managed local daemon (authenticated Unix sockets) or on remote Linux hosts (`SSH + tmux`, managed Node bundle, or zero-dependency static Rust/musl daemon). Close the app, switch networks, or upgrade — your agents keep running and reattach without losing state.
2. **Parallel Isolation by Default** — Every task gets its own Git worktree and branch, inline diff viewer, explicit command approval gates, and OS-level process sandboxing (macOS Seatbelt and Linux `bwrap`) so parallel agents never collide on a shared working tree.
3. **Multi-Agent Compatible** — Work seamlessly across **Claude Code, Codex, Gemini CLI**, and dozens of other built-in CLI and **Agent Client Protocol (ACP)** agents, or register your own CLI, ACP, or OpenAI-compatible runtime. Provision MCP servers, skills, and project instructions consistently across machines through Agent Hub.
4. **Local-First & Zero-Trust E2EE** — Workspace state stays on your machine in SQLite and OS Keychain with zero telemetry. Pair an iPhone companion directly over Tailscale TLS or through a self-hosted Go relay using end-to-end encrypted `Noise NK` tunnels, and optionally run an on-device Apple Silicon voice stack (LiveKit, MLX Whisper, Qwen).

## 5-Minute Quickstart

### Install the official macOS release

**Option 1 — Homebrew (Apple Silicon, macOS 13+):**

```sh
brew install --cask misterraindrop/tap/elo
```

**Option 2 — Direct DMG download:**

Download the Developer ID-signed and Apple-notarized Apple Silicon (`arm64`) DMG from [GitHub Releases](https://github.com/MisterRaindrop/ELO/releases), open it, and drag **ELO** into **Applications**.

For Gatekeeper and `codesign` signature verification commands, see [Getting started](docs/en/getting-started.md).

### Build and run from source

Requires an Apple Silicon Mac with Git, Node.js 24 (see [`.nvmrc`](.nvmrc)), npm 10+, and the Xcode Command Line Tools:

```sh
git clone https://github.com/MisterRaindrop/ELO.git && cd ELO
npm ci
npm run dev
```

Run `npm run build` to type-check and build the desktop app, or `npm test` to run the test suite. For Rust daemon, Go relay, Docker/QEMU cross-builds, Python voice, and Swift iOS toolchains, see the [Multi-Language Toolchain Matrix](CONTRIBUTING.md#multi-language-toolchain-matrix).

### Distribution templates & remote terminals

- **Package managers & templates:** macOS installs are published via [`MisterRaindrop/homebrew-tap`](https://github.com/MisterRaindrop/homebrew-tap) (`packaging/homebrew/elo.rb`). Community templates for Nix, AUR, and WinGet live in [`packaging/`](packaging/) — see [`packaging/README.md`](packaging/README.md). The Nix flake also exposes a contributor dev shell (`nix develop path:./packaging/nix --no-write-lock-file`).
- **Remote Linux SSH hosts:** Connect via **SSH + tmux**, the default **managed Linux Node.js daemon** (`glibc >= 2.28`), or opt in to the static **Rust/musl daemon** (`MOSHI_REMOTE_DAEMON_ENGINE=rust`, zero host glibc or Node.js dependency). See [Platform requirements](docs/en/platforms.md).

## Capabilities & Maturity

| Area | Capabilities | Status |
| --- | --- | --- |
| **Multi-agent workspace & Agent Hub** | Built-in multi-agent CLI & ACP compatibility (Claude Code, Codex, Gemini CLI, and more), custom agent registry, live session switching, and unified MCP / skills / instructions provisioning | `Beta` |
| **Persistent local & SSH terminals** | Reconnectable PTY sessions and scrollback via local Rust/Node daemon, SSH + tmux, managed Linux Node bundle, and opt-in static Rust/musl daemon | `Beta` |
| **Git worktrees, diff review & sandboxing** | Dedicated branch/worktree per task, inline diff review, approval gates, and OS process isolation (macOS Seatbelt / Linux `bwrap`) | `Beta` |
| **Bots, Autopilot & Plugin SDK** | Scheduled/on-demand Bots, governed Autopilot workers, webhooks/connectors, bundled plugins (Knowledge Base, Skin Studio), and `@elo/plugin-sdk` | `Beta` |
| **Companion surfaces & local voice** | Native SwiftUI iPhone companion source (`ios/`), self-hosted Go Noise NK relay (`services/moshi-relay/`), Apple Silicon voice stack, and Web Remote PWA (`apps/web-remote/`) | `Beta` (iOS, relay, voice) · `Experimental` (Web Remote) |
| **Desktop platform targets** | Signed/notarized Apple Silicon macOS builds; Windows x64 and Linux x64/arm64 desktop builds tested in CI (official installers paused) | `Beta` (macOS arm64) · `Experimental` (Windows & Linux) |

## Architecture

<p align="center">
  <img src="docs/assets/architecture.svg" alt="ELO Layered System Architecture" width="100%" />
</p>

ELO separates UI rendering, privileged control, and long-lived agent execution across four trust boundaries:

- **Desktop UI & Control Plane (`src/main/`, `src/renderer/`, `src/preload/`):** The React renderer runs with Electron sandboxing and context isolation enabled and Node integration disabled, communicating through a typed preload bridge to the main process (SQLite, OS Keychain, SSH, mobile bridge, updates).
- **Persistent Daemon Runtime (`crates/moshi-daemon/`, `src/daemon/`):** PTYs and scrollback live out-of-process over authenticated Unix sockets (locally) or SSH Unix-socket forwarding / stdio bridges (remotely), with optional Seatbelt / `bwrap` OS sandboxing.
- **Rust Core & Agent Orchestration (`crates/`):** A 20-crate Rust workspace implements the `elo-core` profile daemon, `elo-agents` / `elo-agent-hub`, `elo-bots`, `elo-autopilot`, `elo-workspace`, `elo-knowledge`, and `elo-cli`.
- **Companion Surfaces (`ios/`, `apps/web-remote/`, `services/`):** Mobile and remote uplink clients connect over direct Tailscale TLS or the self-hosted Go relay (`TLS 1.3` + end-to-end `Noise NK` / `Noise IK`), while local voice runs isolated LiveKit, MLX Whisper, and Qwen processes on Apple Silicon.

Read [Architecture and trust boundaries](docs/en/architecture.md) and the [Rust Workspace Index](crates/README.md) for full details.

## Security & Privacy at a Glance

- **Local-first storage & OS Keychain:** Workspace, Bot, and Autopilot databases stay locally in SQLite; saved SSH passwords, API keys, and sensitive environment variables are stored in macOS Keychain. See [Privacy and security](docs/en/privacy-and-security.md).
- **Zero telemetry:** ELO collects no analytics or usage telemetry. Outbound network connections target only the SSH hosts, Git remotes, MCP servers, and model providers you configure.
- **Third-party quota polling disabled by default (opt-in):** Background provider usage checks are opt-in and never expose raw credentials to the renderer or companion devices.
- **Zero-trust Noise NK E2EE relay:** Traffic routed through the self-hosted Go relay is encrypted end-to-end between paired devices inside `TLS 1.3` WebSockets — the relay only forwards ciphertext.
- **Signed, notarized releases & private disclosure:** Official macOS builds ship with Developer ID signing, Apple notarization, and SHA-256 checksums. Report vulnerabilities privately via [SECURITY.md](SECURITY.md).

## Extensibility (`elo.yaml` & Plugin SDK)

Commit an [`elo.yaml`](docs/en/project-contract.md) contract at your repository root to share workspace setup, agent defaults, verification checks, sandbox policies, and MCP servers with teammates and CI:

```yaml
version: 1
name: example-service
workspace:
  defaultBranch: main
  setupCommands: [npm ci]
agents:
  default: codex
  allowed: [codex, claude]
verify:
  commands: [npm run typecheck, npm test]
sandbox:
  mode: workspace-write
  network: loopback
```

Validate or run contracts headlessly from the CLI with `elo init`, `elo validate`, `elo doctor`, and `elo run --headless` ([Project contract guide](docs/en/project-contract.md)).

- **Plugin SDK (`@elo/plugin-sdk`):** Build capability-scoped worker and panel extensions with `definePlugin`, `defineMcpTool`, and in-memory testing via `createMockPluginHost`. Workers run with an allowlisted environment and manifest-enforced host RPCs. See [Plugin SDK guide](docs/en/plugin-sdk.md) and [`packages/plugin-sdk/README.md`](packages/plugin-sdk/README.md).
- **MCP, Skills & Custom Agents:** Provision MCP tools, skills, and instructions per host with Agent Hub, or declare custom CLI, ACP, and OpenAI-compatible agents in `custom-agents.json`.

## Repository Layout

| Path | Contents |
| --- | --- |
| [`src/main/`](src/main/) | Electron main process, Agent Hub, SSH, Bots, connectors, plugins, mobile bridge, voice, and updates |
| [`src/renderer/`](src/renderer/) & [`src/preload/`](src/preload/) | React workspace UI and typed context-isolated IPC bridge |
| [`src/daemon/`](src/daemon/) & [`src/cli/`](src/cli/) | Node.js terminal daemon and workspace CLI |
| [`crates/`](crates/) ([index](crates/README.md)) | 20-crate Rust workspace (`elo-core`, `moshi-daemon`, `elo-cli`, `elo-uplink`, agents, bots, autopilot, mobile, relay transport) |
| [`apps/web-remote/`](apps/web-remote/) | Lightweight responsive Web Remote PWA for the ELO headless core gateway *(experimental)* |
| [`packages/plugin-sdk/`](packages/plugin-sdk/) | `@elo/plugin-sdk` manifest, worker, panel, and mock testing SDK |
| [`plugins/`](plugins/) | Bundled first-party plugins (Knowledge Base and Custom Appearance / Skin Studio) |
| [`services/`](services/) | Self-hosted Go relay ([`moshi-relay`](services/moshi-relay/README.md)) and Apple Silicon local voice services ([`livekit-voice`](services/livekit-voice/README.md), [`qwen-voice`](services/qwen-voice/README.md)) |
| [`ios/`](ios/) | Native SwiftUI iPhone companion and terminal client ([`ios/README.md`](ios/README.md)) |
| [`packaging/`](packaging/) | Distribution templates for Homebrew Cask, Nix flake/dev shell, AUR, and WinGet ([`packaging/README.md`](packaging/README.md)) |
| [`scripts/`](scripts/) | Build, remote-daemon cross-compilation, release, audit, and documentation verification scripts |

## Documentation, Governance & Community

### Guides & Technical Docs

- [Getting started](docs/en/getting-started.md) — installation, signature verification, SSH & local voice setup
- [Architecture and trust boundaries](docs/en/architecture.md) · [Rust Workspace Index](crates/README.md)
- [Project contract (`elo.yaml`)](docs/en/project-contract.md) · [Plugin SDK (`@elo/plugin-sdk`)](docs/en/plugin-sdk.md)
- [OS sandboxing (Seatbelt & `bwrap`)](docs/en/os-sandboxing.md) · [Electron fuses assessment](docs/en/electron-fuses-assessment.md)
- [Platforms](docs/en/platforms.md) · [Themes](docs/en/themes.md) · [Updating and uninstalling](docs/en/updating-and-uninstall.md)
- [Privacy and security](docs/en/privacy-and-security.md) · [Troubleshooting](docs/en/troubleshooting.md) · [RFC process](docs/rfcs/README.md)

### Project Governance & Community

- [Roadmap](ROADMAP.md) · [Changelog](CHANGELOG.md) · [GitHub Discussions](https://github.com/MisterRaindrop/ELO/discussions)
- [Contributing](CONTRIBUTING.md) · [Governance](GOVERNANCE.md) · [Maintainers](MAINTAINERS.md)
- [Support](SUPPORT.md) · [Security Policy](SECURITY.md) · [Code of Conduct](CODE_OF_CONDUCT.md)

## Acknowledgments & License

Special thanks to the [Orca project](https://github.com/stablyai/orca) (MIT License) for the open-source code and architectural patterns that ELO adapts for the floating workspace, terminal resume, plugin architecture, and structured chat experience.

ELO is licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for attribution notices and third-party dependency licenses.
