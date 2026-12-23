# RFC 0003 · iOS Direct Uplink & Standalone Mobile Experience (v1.1 · Final Long-Term Blueprint)

| Field | Value |
| --- | --- |
| Status | **Finalized Long-Term Blueprint (v1.1)** — Absorbing Codex 6.3 Astra `xhigh` + Claude Fable 5.2 `xhigh` Dual Audit + Orca & T3 Code Architecture Research |
| Builds On | [RFC 0001 v2.3](0001-remote-host-relay.md) (Phase 1) + [RFC 0002 v1.4](0002-uplink-zero-touch-up.md) (Phase 1.5A/1.5B) |
| Locked Direction | **Single Unified `/v1` Protocol (No Bare SSH / No `swift-nio-ssh`)** · **Pure-Swift `NoiseIK` (Zero iOS VPN Conflict)** · **Connection-Level Binary UDS Preamble (No HTTP Header Injection)** · **Tiered Linux `elo-core` (`T → F → A`)** |

---

## 1. Executive Summary & Industry Convergence

Both our dual architecture audit (Codex `gpt-6.3-astra` `xhigh` + Claude Fable 5.2 `xhigh`) and direct source research of **Orca** (`orcad` + E2EE Relay) and **T3 Code** (`t3 server` + multi-route mobile runtime) converge on the exact same long-term mobile architecture:

1. **Single `/v1` Application Protocol on iOS — Drop Bare SSH (`swift-nio-ssh`)**:
   - Neither Orca nor T3 Code maintains a separate bare-SSH client on iOS. Bare SSH dies on iOS background suspension (30s), lacks session/scrollback restoration without manual `tmux`, cannot evolve cleanly to Files/Git/Agents, and forces iPhone SSH keys into every Linux `authorized_keys`.
   - Instead, **every Linux host that iOS connects to directly runs our lightweight headless Rust backend (`elo-core`)** behind `elo-uplink`, speaking the **exact same `/v1` protocol** that [ios/Moshi](../../ios/README.md) already speaks to Mac—with native **Ghostty** rendering, `moshi-daemon`/`tmux` session persistence, and automatic reconnect!
   - A "minimal Linux host" is simply a node advertising **Tier T** capabilities (terminal/tmux only), hiding heavier surfaces automatically via existing `capabilities` flags.
2. **In-App 443/WSS Pure-Swift `NoiseIK` (Zero iOS VPN Conflict)**:
   - iOS allows only ONE active `NEPacketTunnelProvider` VPN at a time. By running pure-Swift `NoiseIK.swift` (`CryptoKit`) over `RelayWebSocketClient` (`NWConnection` TLS 1.3 + leaf SHA-256 pinning), ELO iOS works smoothly **alongside** Clash, Shadowrocket, Surge, and corporate VPNs—with **zero Rust `XCFramework` build pipeline**.
3. **Clean Process Boundary: Connection-Level Binary UDS Preamble (No HTTP Header Injection)**:
   - `elo-uplink serve` does **zero HTTP parsing and zero `StreamMux`**—it remains a pure byte-stream forwarder (`tunnel::bridge`).
   - When `FLAG_MUX_CORE (0x02)` is strictly negotiated (`selected == offered`), `elo-uplink serve` connects to `elo-core`'s private `0700` UNIX socket, writes one fixed-length binary preamble (`magic || version || space_id || host_id || client_pub || grant_id || mobile_scope`), and streams raw Noise `Frame::Data` bytes verbatim. `elo-core` verifies `SO_PEERCRED` UID, reads the preamble once per connection, and runs the existing `StreamMux` responder + `MuxListener` + `axum Extension(RelayOwner)`.
4. **Honest Linux `elo-core` Scope & State Ownership Rule**:
   - **State Ownership Rule**: Linux headless `elo-core` **never** owns cross-device hub state (no isolated empty Tasks/Bots/Boards/Knowledge databases per Linux box). It exposes **host-native discoverable state only**, delivered in three crisp tiers: **Tier T** (Terminal/`tmux`/`moshi-daemon`) → **Tier F** (Files & Git Diff) → **Tier A** (Host-local Agent Chat & Approvals).
5. **Battle-Tested Mobile UX Absorbed from T3 Code & Orca**:
   - **Dual-Race Foreground Wakeup** (T3 Code): On iOS resume, probe the existing socket concurrently with opening a fresh `NoiseIK` tunnel; whichever answers first wins.
   - **`alwaysOn` Node Awareness** (T3 Code): Offline laptops (`alwaysOn: false`) never block startup or throw false error banners when an online Linux server is available.
   - **Protocol Version Compatibility Gate** (Orca): Explicit version check on handshake so App Store 24–48h review lag surfaces clear upgrade prompts instead of silent breakage.

---

## 2. End-to-End Unified Topology (Mac + iOS + Linux)

```text
                       ┌──────────────────────────────────────────┐
                       │    moshi-relay (Single Self-Hosted VPS)  │
                       │  443/WSS · Zero-Trust E2EE Relay         │
                       │  • v1 (/ws?v=1): Legacy Mac ↔ iPhone     │
                       │  • v2 (/ws/v2/*): Space Uplink           │
                       │  • POST /api/v2/hosts/push-wake (APNs)   │
                       └────────────────────┬─────────────────────┘
                                            │ All In-App 443/WSS (Zero iOS VPN)
          ┌─────────────────────────────────┼─────────────────────────────────┐
          │ Noise IK (0x00 SSH)             │ Noise IK (0x02 Core, parallel)  │ Noise IK Responder
          ▼                                 ▼                                 ▼
┌───────────────────┐            ┌───────────────────────┐        ┌──────────────────────────────────┐
│   Mac (ELO App)   │            │   iPhone (Moshi iOS)  │        │   Remote Linux Host              │
│  Primary Owner    │            │   Pure-Swift NoiseIK  │        │   elo-uplink serve (pure stream) │
│  • SSH / Terminal │            │   + Abstracted Mux    │        │   ├─ 0x00 → 127.0.0.1:<ssh_port> │
│  • Generates QR   │            │   + Dual-Race Resume  │        │   └─ 0x02 → 0700 UDS + binary    │
│    for iPhone     │            │   + alwaysOn Aware    │        │             preamble             │
│  • Optional Hub   │            │   + Node Switcher     │        │             ▼                    │
└───────────────────┘            │   + Ghostty / SwiftUI │        │   elo-core serve --uplink-uds    │
                                 └───────────────────────┘        │   • SO_PEERCRED UID check        │
                                                                  │   • Existing MuxListener + Axum  │
                                                                  │   • Tier T → F → A host-native   │
                                                                  └──────────────────────────────────┘
```

---

## 3. Core Technical Contracts

### 3.1 Strict Target Negotiation (`FLAG_MUX_CORE = 0x02`) & Parallel Tunnels
- **Zero Silent Downgrade**:
  - Noise IK msg1 (`102B`) and msg2 (`54B`) wire formats are unchanged (`crates/elo-relay-transport/src/ik.rs`).
  - `FLAG_MUX_CORE = 0x02` is a **target-selection constraint**, not an optional hint:
    - When iOS dials a `core` tunnel, it sets `offered = 0x02`.
    - Before sending `Frame::Ready`, the initiator MUST assert **`selected == offered`**. Against an old Phase 1/1.5 host (`supported = 0x00`, yielding `selected = 0x00`), the initiator immediately aborts with `core_unsupported`—it NEVER silently falls back to SSH!
    - On a Phase 2 host where `elo-core` is disabled or down, the host accepts `selected = 0x02` and replies `Frame::ReadyAck { ok: 0, err: "core_not_enabled" | "core_unavailable" }`.
- **Avoiding Single-Tunnel Head-of-Line Blocking**:
  - Because `moshi-relay` caps per-pair queue memory at `256 KiB` (`services/moshi-relay/config.go:92`), iOS MAY open parallel `0x02` Noise IK pairs by traffic class (e.g., `interactive` for RPC/terminal + `bulk` for file transfers), matching v1's isolation without any wire-protocol change.

### 3.2 Connection-Level Binary UDS Preamble (Process & Trust Boundary)
Eliminates HTTP header stripping/injection completely:
- **Socket Path & Permissions**:
  - `elo-core serve --uplink-uds <path>` binds ONLY the UDS (does **NOT** open TCP `127.0.0.1:7420`!).
  - Default path: `$XDG_RUNTIME_DIR/elo-core/mobile.sock`, falling back to `~/.moshi/run/mobile.sock` (validated `< 108` bytes for `sockaddr_un.sun_path` and non-NFS local FS; parent dir `0700`, socket `0600`).
  - Both sides verify peer UID via Linux `SO_PEERCRED` (`crates/elo-core-runtime/src/endpoint.rs:365–391`) == current `geteuid()`.
- **Fixed Binary Preamble (Written Once Per Noise Tunnel Before Any StreamMux Bytes)**:
  ```text
  magic ("ELOU", 4B) || version (0x01, 1B) || flags (1B) || payload_len (u16be, <= 2048B)
  || lp(space_id) || lp(host_id) || client_pub (32B) || lp(grant_id) || lp(mobile_scope)
  ```
- **Clean Separation of Responsibilities**:
  - **`elo-uplink serve`**: Authorizes `(client_pub, grant_id, allowed_targets)` against `DeviceRoster` in `IkResponder::respond`, dials `mobile.sock`, writes the binary preamble once, then runs existing `tunnel::bridge` transparently (2-byte length-framed `StreamMux` frames travel inside `Frame::Data`—zero `65,480` truncation hacks, zero HTTP awareness!). On `DeviceRoster` revocation of `(client_pub, grant_id)`, `elo-uplink serve` immediately closes the UDS, tearing down all streams/WS subscriptions inside `elo-core`.
  - **`elo-core serve`**: Reads & validates the preamble, constructs a typed `RelayOwner` (`AuthenticatedPrincipal` bound to full `client_pub`, `grant_id`, `mobile_scope`), runs `elo_relay_transport::mux` over the UDS connection, and passes the resulting existing `MuxListener` (`crates/elo-mobile/src/relay/client/bridge.rs:240`) directly into `axum::serve(listener, server.relay_router(owner))` with `Extension(owner)`!

### 3.3 Honest Linux `elo-core` Architecture: State Ownership & Tiered Capabilities
Source audit of [crates/elo-core/src/ports/mobile.rs](../../crates/elo-core/src/ports/mobile.rs#L771-L868) confirmed that headless Rust `CoreMobileWorkspace` currently implements 23 of ~180 mobile commands (Electron's TS `MobileServer` serves the rest). Phase 2 therefore scopes Linux `elo-core` rigorously:

- **Golden Rule (State Ownership)**:
  - Linux headless `elo-core` **does NOT own cross-device hub state** (Tasks, Bots, Boards, Knowledge, Inbox). Those remain owned by your Mac Hub (or a future dedicated hub) and are automatically hidden on Linux nodes via the existing snapshot `capabilities` list (`crates/elo-mobile/src/server.rs:424–466`).
  - Linux `elo-core` exposes **host-native discoverable state only**, so sessions opened from Mac SSH (`moshi-daemon` / `tmux`) and sessions opened from iPhone see the **exact same live sessions**!
- **Pre-Work (Linux Build & Transport Plumbing)**:
  - Add `elo-core` Linux `x86_64` / `aarch64` musl builds to CI (`.github/workflows/ci.yml`) and versioned deployment (`elo-uplink up --with-core` installs into `~/.moshi/core/versions/<ver>/elo-core` alongside `elo-uplink`).
  - Implement `--uplink-uds`, `SO_PEERCRED` check, binary preamble reader, `MuxListener`, and node identity keyed by `host_id` (not `macFingerprint`).
- **Three Crisp Capability Tiers**:
  | Tier | Host-Native Capabilities | User Value on iOS |
  | --- | --- | --- |
  | **Tier T (Terminal MVP)** | Enumerate host `moshi-daemon` & `tmux` sessions + `/v1/terminal/open`, `/poll`, `/stream`, resize/input/close | **Mac powered off → iPhone opens live Ghostty terminal on Linux with full background disconnect/reattach survival** |
  | **Tier F (Files & Git)** | `remote-directory:list`, `remote-file:read/write`, `remote-git-diff:read`, `remote-git:*`, scoped `/v1/files/*` | Browse workspace files, review Git diffs, stage & commit from iPhone |
  | **Tier A (Agent & Approvals)** | Read host-local Agent CLI transcripts (`mobile:session-chat`, `mobile:session-chat-send`) + live approval cards | Chat with running Claude/Codex sessions on Linux and approve tool actions from iPhone |

### 3.4 Pure-Swift `NoiseIK`, Transport Abstraction & Mobile UX (`ios/MoshiCore`)
- **Clean Transport Abstraction** (explicitly addressing `RelayWebSocketClient.swift` & `StreamMux.swift` coupling):
  - Extract a lightweight `protocol NoiseFrameTransport: Sendable` implemented by both existing `NoiseNK` (v1 Mac Hub) and new pure-Swift `NoiseIK.swift` (`CryptoKit`, verified by shared Rust+Swift golden vectors).
  - Parameterize `RelayWebSocketClient` auth headers (`X-Moshi-Access` for v1 vs `Authorization: Bearer` for v2) and post-handshake `Ready`/`ReadyAck` step.
  - Refactor `StreamMuxSession` (`StreamMux.swift:145`) to accept `NoiseFrameTransport` instead of concrete `NoiseTransport`.
- **iOS Onboarding & Account-Style Multi-Node Switcher**:
  - **In-App QR Scan Only**: iPhone scans the OOB pairing QR strictly **inside the ELO app** (never relying on an OS custom URL scheme hijackable by third-party apps).
  - **Multi-Node Switcher**: Evolve Keychain single entry `paired-mac` (`MacClient.swift:173`) into a keyed node catalog (`SpaceAccount` + `[PairedNode]`, preserving legacy v1 `PairedMac` migration seamlessly). Switching nodes switches the active `WorkspaceStore` context cleanly (cross-node merged views deferred to later).
  - **No Linux Direct LAN DualPath in Phase 2**: Mac Hub keeps its existing `DualPathController` (LAN/Tailscale/Relay); Linux UDS-only `elo-core` nodes route purely over Relay v2 (zero plaintext TCP or Linux HTTPS cert management).
- **Resilience Patterns Absorbed from T3 Code & Orca**:
  - **Dual-Race Foreground Wakeup**: On `scenePhase == .active`, probe the existing `NoiseIK` session **concurrently** with opening a fresh replacement tunnel; whichever responds first becomes active and cancels the loser. Cached UI renders immediately (`< 50ms`), live stream restores in `~1–2s` on cellular.
  - **`alwaysOn` Node Awareness**: Nodes advertise `alwaysOn: bool` (Linux VPS = `true`, laptop = `false`); iOS never blocks launch or displays red failure banners for a sleeping `alwaysOn: false` Mac when an online Linux node is active.
  - **Protocol Version Gate**: Handshake exchanges `(protocolVersion, minCompatibleVersion)` so App Store 24–48h lag shows an actionable update screen rather than silent misbehavior.
- **Keychain Policy Consistency**:
  - iPhone Noise private key stored with `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` (no biometric ACL on the raw key, keeping background/extension access viable); interactive app lock delegated to existing `BiometricSecurityManager`.

### 3.5 Zero-Plaintext APNs Push Wake (Single Self-Hosted Mode in Phase 2)
- **Dedicated Host Endpoint (Not `/ws/v2/host/control`)**:
  - Because `/ws/v2/host/control` is server-push-only (`services/moshi-relay/channels.go:227–233`), hosts trigger wake notifications via **`POST /api/v2/hosts/push-wake`** authenticated with `Authorization: Bearer <host_secret>` (gated by `/healthz` `capabilities: ["push_v1"]`).
  - iOS registers its APNs token via `PUT /api/v2/clients/:self/push-token` (deleted atomically on client revoke).
- **Single Mode for Phase 2**:
  - For personal self-signed Xcode builds (`ios/project.yml`, custom bundle prefix), self-hosted `moshi-relay` holds the user's own `.p8` APNs key (same model as existing `MOSHI_APNS_KEY_PATH`).
  - Future official App Store / TestFlight distribution will introduce a separate RFC for a stateless publisher-operated push gateway (matching Orca `cloud/apps/push`, ntfy, Home Assistant, and Mattermost).
- **Zero-Plaintext Guarantee**:
  - APNs alerts and Live Activity payloads carry ONLY coarse event categories (`approval_needed` | `agent_completed` | `agent_error`) + `host_id`—zero prompts, code, file names, or terminal output ever traverse Relay or Apple. Rich notification decryption via an iOS Notification Service Extension (`mutable-content`) is an optional follow-up.

---

## 4. Complete Long-Term Delivery Sequence (Zero Rework Across Phases)

| Milestone | Scope | User-Visible Outcome |
| --- | --- | --- |
| **Phase 1.5A** ([RFC 0002 §3](0002-uplink-zero-touch-up.md)) | VPS Docker setup + Mac content-addressed upload + Linux `elo-uplink up/down` + `by-token` auto-discovery + default `known_hosts` + passwordless SSH | **VPS 1 command + Mac 1 paste + Linux 1 command (~250 chars) → Mac opens passwordless terminal immediately** |
| **Phase 1.5B** ([RFC 0002 §4](0002-uplink-zero-touch-up.md)) | Extensible Owner-signed `DeviceRoster` (`device_type`, `grant_id`, optional `ssh_pub`, `allowed_targets`, `mobile_scope`) + OOB link/QR pairing + Recovery Kit + `attachDirectAddress` | **2nd Mac & future iPhone identity/QR/revocation foundation complete; 2nd Mac joins in 1 step with zero 24h expiry** |
| **Phase 2.1 (iOS Core & Tier T)** | `elo-core` Linux musl CI + `--uplink-uds` + binary preamble + `elo-uplink` `0x02` (`selected == offered`) + Tier T (`/v1/terminal/*` + `tmux`/`moshi-daemon`) + Swift `NoiseIK` + Node Switcher + Dual-Race Resume + `alwaysOn` | **Mac powered off → iPhone connects directly to Linux over 443/WSS (alongside Clash/VPN) with full Ghostty terminal & background session survival** |
| **Phase 2.2 (Tier F + Tier A)** | Linux `elo-core` Files/Git handlers + Host-local Agent CLI transcript chat & approvals | **Complete Mac-independent iOS workflow (Terminal + Files + Git Diff + Agent Chat & Approvals)** |
| **Phase 2.3 (APNs Push Wake)** | `POST /api/v2/hosts/push-wake` + self-hosted `.p8` APNs delivery | **Background wake notifications on iPhone when Linux agents finish or need approval** |
