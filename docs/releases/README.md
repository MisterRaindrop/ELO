# Release Notes

Browse the notes for each version or see the full [changelog](../../CHANGELOG.md).

| Version | Highlights |
| --- | --- |
| [v0.28.4](v0.28.4.md) | Desktop v0.28.4 + iOS 0.11.2 (build 29) bring a model context ring with `/compact`, Daily Chat attachments, a customizable iOS Work board, and a fix for long chats opening on old content |
| [v0.28.3](v0.28.3.md) | Desktop v0.28.3 + iOS 0.11.1 (build 28) bring multi-host Relay Space, persistent remote chat, VPN-free Mac window control, and live Markdown editing |
| [v0.28.2](v0.28.2.md) | Automatic cold recovery for Antigravity CLI (`agy`) terminal sessions and unified file/folder attachments with a redesigned composer `+` menu |
| [v0.28.1](v0.28.1.md) | Codex and Antigravity cloud projects, headless macOS hosts, smoother terminal switching, automatic worktree dependency sharing, simpler sidebar controls and clearer chat recovery details |
| [v0.28.0](v0.28.0.md) | Unified model-family & thinking-effort architecture across CLI/ACP/Bot/iOS (Desktop v0.28.0 + iOS 0.11.0 build 27), Antigravity Desktop visual & motion parity, unified interaction docks, Workspace Board single-task cards, Winter Wonderland idle composer, instant terminal tab switching, worktree delete fixes, and relay failover hardening |
| [v0.26.0](v0.26.0.md) | Full-stack performance & native iOS/macOS polish (Desktop v0.26.0 + iOS 0.9.0 build 25): sharded Rust daemon, 10x-1,352x backend/SQL/IPC/SSH optimizations, 95.7% smaller Settings chunk, outward-expanding right surface workbench, dual-world iOS 120Hz runtime, hold-to-talk voice, and 92 review-hardening fixes |
| [v0.25.0](v0.25.0.md) | Initial public Apache-2.0 open-source release under `MisterRaindrop/ELO`, migrating repository, updater, relay module, and packaging identities while preserving user profile and Keychain compatibility |
| [v0.24.1](v0.24.1.md) | Align terminal/chat switching with Orca, speed up tab and handoff switches, and align ACP/Codex Auto mode with Claude Auto |
| [v0.24.0](v0.24.0.md) | Upgrade structured chat with Claude Agent SDK, RFC 0005 isolated agent relay, and Bot-aligned composer, and fix blank Settings screen |
| [v0.23.0](v0.23.0.md) | Structured Chat overhaul (Claude Agent SDK integration, RFC 0005 isolated Rust Agent Relay, Bot-aligned full-width composer, ToolRun collapsing, ACP JSONL restart persistence, `/clear` context epoch, dual rewind, hardened MCP Apps bridge, voice dictation), RFC 0004 Bot runtime redesign (`moshi-lease`, single-owner fencing, mirrored v43-v44 migrations, strict FIFO queue, zero-Electron runtime core, native GitHub/GitLab `connector_offer`), full Claude Auto mode parity, and iOS performance & offline-queue hardening |
| [v0.22.2](v0.22.2.md) | Route-aware Uplink daemon timeouts and activity-checked health probes (preventing slow background RPCs from tearing down healthy Uplink terminals), typed terminal disconnect reasons, connected terminal owner reuse, lossless route policy updates, and direct bottom jump on desktop/iOS session switch |
| [v0.22.1](v0.22.1.md) | Reliable automatic VPN-disconnect Uplink failover and stalled remote daemon tunnel reconstruction, non-blocking async direct recovery probing, macOS VPN/network change observer, recoverable terminal discovery, and redesigned one-click Uplink Space & pairing UI |
| [v0.22.0](v0.22.0.md) | Self-hosted Uplink relay v2-v4, zero-touch `elo-uplink up` one-liner SSH failover, Owner-signed `DeviceRoster` and OOB QR pairing, direct iOS-to-Linux `elo-core --uplink-uds` (Tier T/F/A + zero-plaintext APNs wake), remote terminal image paste, and guarded Bot schedule setup |
| [v0.21.3](v0.21.3.md) | fix(agent-hub): auto-fallback legacy daemons to independent MCP relay; fix(ios): unify worktree creation, preserve daemon sessions, and stop toolbar menu flicker; feat(bot): expose ELO knowledge base and guarded notebook MCP tools to Bots |
| [v0.21.2](v0.21.2.md) | Eliminated `moshi-daemon` `processInfo` head-of-line typing/switching freezes via async workers and native macOS `libproc`, cut daemon idle wakeups by 95.5%, added High Performance Mode (opaque window, GPU memory -59%), unified idle resource reclamation, `SnapshotCoordinator` structural sharing (-98%), ChatView virtualization, Monaco model LRU, and custom chat idle auto-stop |
| [v0.21.1](v0.21.1.md) | Scope-based Global Instructions editor with per-(host, CLI) overrides and Save & Apply sync, live ACP chat permission switching and context usage ring, Pure Black terminal theme preset, remote instruction refresh fix, OAuth MCP layout polish, and Inbox session title locking |
| [v0.21.0](v0.21.0.md) | 18-crate Rust `elo-core` headless gateway and Web Remote PWA, Desktop Shadow Checkpoints, Agent-Loop Browser and rich viewers, PR Review Suite and Knowledge Flywheel, zero-leakage `request_secret`, 24h Guest Links and `elo://` Prompt Links across Desktop/Web/iOS, sandboxed MCP Apps, unified iOS/Android Device Controller, Cloud VM/DevContainer and Agent Hibernation, Lark/Telegram/Jira connectors, MCP OAuth 2.1, Window SnapShots, and renderer startup optimization |
| [v0.20.0](v0.20.0.md) | 100x Mobile Bridge and 120 Hz iOS chat engine, Wave A-D mobile coding closed loop (inline thumbnails, diff line review, Git shadow checkpoints, remote file editing, global search, handoff & `#thread` links, project scripts & AppIntents, Issue/PR threads, artifacts & notes, saved views, CLI doctor, adaptive iPad/landscape split cockpit), redesigned Live Activities, and security hardening |
| [v0.19.0](v0.19.0.md) | Inbox Card View with per-field display switches, unified rightmost settings menu, configurable Inbox AI Summary (DeepSeek/OpenAI/compatible), Antigravity transcript previews, and Codex MCP collision fixes |
| [v0.18.0](v0.18.0.md) | ELO rebrand, Agent Hub with Knowledge Base closed loop and MCP/skills provisioning, Gemini Live voice architecture, and iOS usage sync, Inbox parity, Bot retry, and terminal resync fixes |
| [v0.17.0](v0.17.0.md) | Unified Agent CLI auto-detection and updater (local + SSH), desktop update delay and Install-on-Quit controls, safe automatic Bot skill updates, and Mobile Daily Chat with Git Graph/Diff |
| [v0.16.0](v0.16.0.md) | T3 Code-style Inbox with Working and Settled shelves, explicit settle and 24-hour auto-settle, built-in MCP schedule tools, and Bot schedule isolation fixes |
| [v0.15.0](v0.15.0.md) | Self-hosted encrypted Mac and iOS relay, H.264 simulator streaming with Picture-in-Picture, iOS client monorepo integration, and AI-generated Daily Chat titles |
| [v0.14.0](v0.14.0.md) | Native Rust `moshi-daemon`, binary stream v2, mirror-free screen source, ~44% smaller macOS bundle, and 120 Hz terminal pipeline optimizations |
| [v0.13.0](v0.13.0.md) | Dual-pane sidebar, multi-provider Daily Chat, Workspace Board, and macOS packaged `node-pty` PTY leak fix |
| [v0.12.6](v0.12.6.md) | Bot read-only enforcement fixes, mid-flight settings propagation, security hardening, and three-OS CI and packaging |
| [v0.12.5](v0.12.5.md) | Standalone Code popout window drag, session isolation, and lifecycle fixes |
| [v0.12.4](v0.12.4.md) | Parallel release builds and a single macOS publishing step |
| [v0.12.3](v0.12.3.md) | Antigravity Bot compatibility |
| [v0.12.2](v0.12.2.md) | Remote terminal daemon reuse during upgrades |
| [v0.12.1](v0.12.1.md) | Local terminal daemon reuse and duplicate-session prevention |
| [v0.12.0](v0.12.0.md) | Terminal selection, Bot automation, and GitLab CI review |
| [v0.11.2](v0.11.2.md) | Terminal selection, session-scoped previews, and live Agent status |
| [v0.11.1](v0.11.1.md) | Low-latency mobile simulator streaming and input |
| [v0.11.0](v0.11.0.md) | Code Workbench, inline review, and voice input plugin |
| [v0.10.1](v0.10.1.md) | Antigravity status hooks and separate app and AI proxies |
| [v0.10.0](v0.10.0.md) | Workspace Board, ACP chat, and provider account isolation |
| [v0.9.6](v0.9.6.md) | Standalone macOS terminal daemon and update channel repair |
| [v0.9.5](v0.9.5.md) | Updater token storage and install error reporting |
| [v0.9.4](v0.9.4.md) | Signed macOS updates, Autopilot, and Agent quotas |
| [v0.9.3](v0.9.3.md) | Sidebar session deletion ends the underlying session |
| [v0.9.2](v0.9.2.md) | Clean environment for terminal subprocesses |
| [v0.9.1](v0.9.1.md) | Historical record without a public tag. Settings, webhooks, and Agent status improvements. |
