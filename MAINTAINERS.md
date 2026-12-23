# ELO Maintainers

This file lists the active maintainers of ELO and their areas of responsibility. See [GOVERNANCE.md](GOVERNANCE.md) for how decisions are made and how contributors become maintainers.

## Active Maintainers

| Name / Handle | GitHub | Role | Areas of Ownership |
| --- | --- | --- | --- |
| MisterRaindrop | [@MisterRaindrop](https://github.com/MisterRaindrop) | Lead Maintainer (BDFL) | Architecture, Desktop App (Electron/React), Rust Daemon & Uplink, Go Relay, iOS Companion, Local Voice, Security, Releases |

## Subsystem Ownership Map

As additional maintainers join the project, ownership will be delegated across the following subsystems:

| Subsystem | Paths | Maintainers |
| --- | --- | --- |
| Desktop App & CLI | [`src/main/`](src/main/), [`src/renderer/`](src/renderer/), [`src/preload/`](src/preload/), [`src/cli/`](src/cli/) | `@MisterRaindrop` |
| Terminal Daemons & Uplink | [`src/daemon/`](src/daemon/), [`crates/moshi-daemon/`](crates/moshi-daemon/) | `@MisterRaindrop` |
| Self-Hosted Relay | [`services/moshi-relay/`](services/moshi-relay/) | `@MisterRaindrop` |
| iOS Companion | [`ios/`](ios/) | `@MisterRaindrop` |
| Local Voice Services | [`services/qwen-voice/`](services/qwen-voice/), [`services/livekit-voice/`](services/livekit-voice/) | `@MisterRaindrop` |
| Plugins & SDK | [`plugins/`](plugins/), [`packages/`](packages/) | `@MisterRaindrop` |
| Packaging, CI & Releases | [`packaging/`](packaging/), [`.github/workflows/`](.github/workflows/), [`scripts/`](scripts/) | `@MisterRaindrop` |

## Contact

- General questions and ideas: [GitHub Discussions](https://github.com/MisterRaindrop/ELO/discussions)
- Bug reports and feature requests: [GitHub Issues](https://github.com/MisterRaindrop/ELO/issues)
- Security vulnerabilities: [SECURITY.md](SECURITY.md)
- Code of Conduct reports: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)

## Emeritus Maintainers

*No emeritus maintainers yet.*
