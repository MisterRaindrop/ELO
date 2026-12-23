# ELO Rust Workspace (`crates/`)

[Home](../README.md) · [Architecture](../docs/en/architecture.md) · [Contributing](../CONTRIBUTING.md)

The ELO Rust workspace contains **20 crates** implementing the native terminal daemon, the profile-scoped `elo-core` daemon, the `elo` / `moshi` CLI, encrypted remote uplink tunnels, and domain services shared across local and SSH workflows.

- **Edition:** Rust 2024 (`resolver = "3"`)
- **Pinned toolchain:** `1.100.1` (see [`../rust-toolchain.toml`](../rust-toolchain.toml))
- **Cross targets:** `aarch64-unknown-linux-musl`, `x86_64-unknown-linux-musl`
- **License:** Apache-2.0

## Workspace Architecture

All domain crates depend on [`elo-protocol`](elo-protocol/) for frozen protocol contracts, identifiers, and dependency-inversion traits, keeping domain modules decoupled from transport and storage details. [`elo-core`](elo-core/) serves as the composition root that assembles the runtime, SQLite store, and domain modules into a single profile-scoped daemon binary, while [`moshi-daemon`](moshi-daemon/), [`elo-cli`](elo-cli/), and [`elo-uplink`](elo-uplink/) compile as standalone executables.

## Crate Index

### 1. Terminal Daemon & Delivery

| Crate | Kind | Responsibility |
| --- | --- | --- |
| [`moshi-daemon`](moshi-daemon/) | Binary + Library | Native PTY and terminal backend for local macOS and opt-in static Linux/musl remote hosts; includes `alacritty_terminal` emulation, history persistence, diff helpers, ephemeral askpass, pane CLI, and remote MCP stdio/bridge commands. |
| [`elo-terminal-delivery`](elo-terminal-delivery/) | Library | Authority terminal screen (`alacritty_terminal`), credit-based renderer output scheduler, reconnect coordination, and terminal view delivery. |

### 2. Core Runtime, Infrastructure, Network & Storage

| Crate | Kind | Responsibility |
| --- | --- | --- |
| [`elo-core`](elo-core/) | Binary + Library | Profile-scoped composition root and daemon executable wiring runtime, database, and domain modules together. |
| [`elo-core-runtime`](elo-core-runtime/) | Library | Profile-scoped core process lifecycle, authenticated Unix socket and Windows endpoints, RPC router, shell services, and SQLite helpers. |
| [`elo-core-infra`](elo-core-infra/) | Library | Host registry (`HostStore`), local/remote command runners, OS process sandboxing (`SandboxManager`), device tracking, and snapshot publication. |
| [`elo-core-net`](elo-core-net/) | Library | Secret storage backends (macOS Keychain via `security`, file, and in-memory) and dual isolated HTTP/proxy client pools separating App and AI traffic. |
| [`elo-core-db`](elo-core-db/) | Library | Legacy-compatible SQLite persistence layer (`rusqlite` bundled), schema migrations, hibernated session state, and per-repository rule storage. |

### 3. Agents, Bots, Autopilot, Workspace, Knowledge & Connectors

| Crate | Kind | Responsibility |
| --- | --- | --- |
| [`elo-agents`](elo-agents/) | Library | Native agent harness for Codex app-server, ACP agents, built-in agent catalog, hibernation policy, and HTTP Daily Chat providers. |
| [`elo-agent-hub`](elo-agent-hub/) | Library | Agent Hub config editors, MCP server installation, local/remote MCP socket bridges, skills, and instruction provisioning. |
| [`elo-bots`](elo-bots/) | Library | Bot domain policies, durable task queue, risk/review state machine, schedules, worktree helpers, and host-independent supervision. |
| [`elo-autopilot`](elo-autopilot/) | Library | Durable Autopilot runs, Git worktree isolation, forge integration, verification runner, browser hooks, and run-scoped local HTTP control server (`axum`). |
| [`elo-workspace`](elo-workspace/) | Library | Multi-repository worktree management, checkpoints, PR review helpers, local/remote session search, CLI update supervision, and usage statistics. |
| [`elo-knowledge`](elo-knowledge/) | Library | Native SQLite/file storage, transcript parsers, rule-based PII redactor, PR distillation, and MCP service for the Knowledge domain. |
| [`elo-connectors-mcp`](elo-connectors-mcp/) | Library | MCP transport adapters, scoped lookups, external chat/forge connectors, and webhook ingress (`axum`). |

### 4. Mobile, Uplink, Relay Transport & Voice

| Crate | Kind | Responsibility |
| --- | --- | --- |
| [`elo-mobile`](elo-mobile/) | Library | Mobile companion protocol, authorization, pairing QR generation, guest links, firewall/Tailnet helpers, terminal streaming, and direct/relay listeners. |
| [`elo-relay-transport`](elo-relay-transport/) | Library | Shared Noise cryptography and multiplexing: Mobile v1 (`Noise NK` + `StreamMux`) and Uplink v2 (`Noise IK` one-pair-per-stream + UDS preamble). |
| [`elo-uplink`](elo-uplink/) | Binary | Remote host uplink daemon and CLI (`up`, `down`, `inspect`, `anchor-owner`) establishing encrypted outbound relay tunnels to SSH and `elo-core`. |
| [`elo-voice-control`](elo-voice-control/) | Library | Voice control plane (LiveKit tokens, Gemini Live, discussion runner, action/context brokers, process supervisor); audio capture and playback stay in the renderer. |

### 5. Protocol & CLI

| Crate | Kind | Responsibility |
| --- | --- | --- |
| [`elo-protocol`](elo-protocol/) | Library | Frozen shared protocol contracts (`ELO_CORE_PROTOCOL_VERSION = 1`), domain identifiers, `elo.yaml` project contract schemas (`schemars` / `ts-rs`), RPC envelopes, snapshots, and cross-crate traits. |
| [`elo-cli`](elo-cli/) | Binaries (`elo`, `moshi`) + Library | Native CLI for project contracts (`elo init`, `validate`, `doctor`, `diagnose`, `run --headless`), standalone service helpers, and Autopilot control commands. |

## Build, Lint & Test

Run all commands from the repository root with Rust `1.100.1` installed via `rustup`:

```sh
# Build the entire 20-crate workspace
cargo build --workspace --locked

# Run unit and integration tests across all crates
cargo test --workspace --locked

# Formatting and lint checks (CI-enforced)
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked
```

### Packaging Desktop & Remote Daemon Artifacts

```sh
# Build local macOS Rust daemon binary
npm run build:local-daemon

# Build all local Rust binaries used by the desktop app
npm run build:rust-binaries

# Cross-compile Linux x64 & arm64 remote daemon bundles (requires Docker + QEMU)
npm run build:remote-daemon -- --release --engine all
```

See [CONTRIBUTING.md](../CONTRIBUTING.md#multi-language-toolchain-matrix) for full multi-language toolchain setup.
