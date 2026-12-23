# ELO architecture and trust boundaries

[Home](../../README.md) · [&#31616;&#20307;&#20013;&#25991;](../zh-CN/architecture.md)

## Desktop processes

| Component | Responsibility |
| --- | --- |
| [Electron main process](../../src/main/) | Owns window lifecycle, SQLite, SSH, Keychain, daemon connections, Bot execution, plugins, mobile bridge, updates, and voice process supervision. |
| [React renderer](../../src/renderer/) | Provides the workspace and terminal UI. The main window enables Electron sandboxing and context isolation and disables Node integration. |
| [Preload](../../src/preload/) | Exposes the application IPC surface to the renderer. Main-process handlers restrict trusted senders and validate inputs for privileged operations. |
| [Node.js terminal daemon](../../src/daemon/) | Owns PTYs, session state, and terminal history. The desktop connects over an authenticated Unix socket. |
| [Rust terminal daemon](../../crates/moshi-daemon/) | Native PTY and terminal backend for the local Mac and opt-in static Linux remote sessions. It also serves remote MCP relay connections when the Rust bundle is available. |

The desktop can reconnect to a compatible daemon after a restart. Each desktop profile has its own local runtime, with versioned daemon endpoints. Remote hosts can use their existing SSH/tmux sessions, or run a versioned ELO daemon under the SSH user's account. The managed Linux daemon listens on a Unix socket. The Mac reaches it through SSH Unix-socket forwarding or a socket-to-stdio bridge over SSH. Closing the client disconnects the transport while the remote process and its sessions can continue running.

## Agent Hub, CLI, Bots, and connectors

- [Agent Hub](../../src/main/agent-hub/) provisions MCP access, skills, and instructions for compatible agents on the Mac and connected SSH hosts. The [agent catalog](../../src/shared/agent-catalog.ts) defines terminal launch recipes and ACP adapters. Agent processes run in the selected workspace under the local or SSH account.

- The [`moshi` CLI](../../src/cli/) can inspect the current Autopilot run, request decisions, and work with governed workers and verification. Run commands use a run-scoped bearer token against the local or SSH-forwarded control server.
- Bot Core runs on the desktop. It coordinates scheduled and user-initiated work, persists execution and approval state, and delegates work to agents. The configured Bot approval level and connector permissions determine when users are asked to approve work and which external users or events can reach a Bot.
- The webhook listener is off until enabled. Its default bind is loopback. **LAN** mode binds plain HTTP on all IPv4 interfaces and disables credentials in URL paths. Generic hooks use a shared secret, and provider hooks use the appropriate signature or token. Enable LAN only on a trusted network. Where a sender needs access across networks, use a trusted HTTPS ingress with restricted access rather than publishing the listener directly.

## Mobile, voice, and plugins

- The [native iPhone companion](../../ios/) reaches the mobile bridge through TLS over Tailscale or through the [self-hosted Go relay](../../services/moshi-relay/README.md). The relay uses TLS 1.3 for its WebSocket connections. The iPhone and Mac establish a separate end-to-end Noise NK session through the relay.
- The Mac generates single-use pairing codes and issues device tokens to paired phones. Bridge requests go through the desktop's mobile command handlers. A paired device can access workspace data and perform supported actions, including terminal input.
- The managed local voice stack runs LiveKit, a Python worker for recognition, and Qwen speech synthesis as separate processes. It uses local endpoints for media and local inference. Reply text can leave the Mac if the configured reply backend uses an external service.
- The bundled [first-party plugins](../../plugins/) and installed third-party plugins under `third-party-plugins/` declare capabilities in their manifests. Enabling a plugin grants its declared capabilities through the host API, which mediates access to files, SSH, secrets, and MCP. Plugin panels run in sandboxed renderer guests. Bundled Node workers are trusted application code with the user's process privileges, whereas third-party plugin workers require an installation consent record (`.install-consent.json`) and run inside a mandatory OS sandbox with their package directory mounted read-only. Knowledge base can read selected conversation paths, use a configured model, and expose tools via MCP. Custom appearance adds Skin Studio.

## macOS entitlements

The hardened-runtime app and its helper processes use the [app entitlement file](../../build/entitlements.mac.plist) and the [inherited entitlement file](../../build/entitlements.mac.inherit.plist).

| Entitlement | Purpose |
| --- | --- |
| `com.apple.security.cs.allow-jit` | Allows Electron's V8 engine to generate executable code. |
| `com.apple.security.cs.allow-unsigned-executable-memory` | Relaxes executable-memory restrictions for Electron and its helpers. |
| `com.apple.security.cs.disable-library-validation` | Allows native libraries and modules such as the PTY module to load without the same-Team-ID constraint. |
| `com.apple.security.device.audio-input` | Enables microphone access for voice discussions, subject to macOS consent. |

See [Privacy and security](privacy-and-security.md) for storage, access, and sharing controls.
