# ELO Roadmap

This roadmap tracks ELO's priorities following the **v0.25.0** open-source launch on [`MisterRaindrop/ELO`](https://github.com/MisterRaindrop/ELO). Timelines reflect engineering milestones rather than fixed dates; architectural changes that affect public contracts or trust boundaries go through the [RFC process](docs/rfcs/README.md).

## Current Baseline (v0.25.0)

- **macOS Apple Silicon GA:** Developer ID-signed and Apple-notarized `arm64` DMG/ZIP builds for macOS 13+, with local Rust/Node persistent daemons, Git worktree review, Bots, Autopilot, Agent Hub (44+ agents, 21+ ACP), bundled plugins, and Apple Silicon local voice.
- **Linux SSH Remote Hosts GA:** Persistent remote sessions on Linux `x64` and `arm64` via `SSH + tmux`, the default managed Node.js daemon, or the opt-in static Rust/musl daemon (`MOSHI_REMOTE_DAEMON_ENGINE=rust`).
- **Open-Source Foundation:** Version 1 [`elo.yaml`](docs/en/project-contract.md) project contract and headless CLI (`elo init`, `validate`, `doctor`, `diagnose`, `run --headless`), `@elo/plugin-sdk` v0.1.0, and the 20-crate Rust workspace ([`crates/README.md`](crates/README.md)).

## Near-Term

- **Windows & Linux Desktop General Availability**
  - Bring Windows `x64` (NSIS) and Linux `x64`/`arm64` (AppImage, `.deb`) desktop builds out of Experimental and resume official installer publishing once installer, auto-update, ConPTY/PTY daemon, and worktree parity checks pass end to end in CI.
- **Web Remote PWA Hardening**
  - Harden [`apps/web-remote/`](apps/web-remote/) session authentication, reconnect recovery, responsive terminal streaming, and mobile browser ergonomics against the `elo-core` headless gateway.
- **Electron Fuses & Release Supply-Chain Attestations**
  - Enable the five ready release fuses (`EnableCookieEncryption`, `EnableNodeOptionsEnvironmentVariable`, `EnableNodeCliInspectArguments`, `OnlyLoadAppFromAsar`, `EnableEmbeddedAsarIntegrityValidation`) and migrate remaining `RunAsNode` helpers as detailed in the [Electron Fuses assessment](docs/en/electron-fuses-assessment.md).
  - Publish CycloneDX/SPDX SBOMs and signed GitHub build provenance attestations alongside release checksums.
- **OS Sandboxing Promotion**
  - Promote macOS Seatbelt and Linux `bwrap` workspace isolation ([OS sandboxing](docs/en/os-sandboxing.md)) from Beta to default-ready with automated boundary regression tests and enforced `elo.yaml` sandbox policies.

## Mid-Term

- **Official Package Manager Channels**
  - Graduate the templates under [`packaging/`](packaging/README.md) into maintained Homebrew Cask tap, Nix flake/nixpkgs, AUR, and WinGet channels with automated release digest updates and clean-room install/upgrade tests.
- **`@elo/plugin-sdk` Public npm Release & Third-Party Plugin Discovery**
  - Publish `@elo/plugin-sdk` to npm under semantic versioning, add user-consented third-party plugin discovery, move desktop-owned workers onto Electron `utilityProcess.fork()`, and pair third-party workers with OS sandboxing.
- **Rust Core & Native CLI Convergence**
  - Complete migration of remaining Electron main-process domain services into [`elo-core`](crates/elo-core/) and expand native [`elo-cli`](crates/elo-cli/) workflows for CI and headless agent orchestration.
- **Shared i18n Catalogs & Contributor Ergonomics**
  - Consolidate remaining user-facing strings into ICU-formatted English and Simplified Chinese catalogs with strict CI parity checks.

## Proposing Changes

Have a feature request or architectural proposal? Start a thread in [GitHub Discussions](https://github.com/MisterRaindrop/ELO/discussions) or submit a proposal following [docs/rfcs/README.md](docs/rfcs/README.md) and [GOVERNANCE.md](GOVERNANCE.md).
