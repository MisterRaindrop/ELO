# RFC 0002 · Uplink Zero-Touch `up`, Auto-Discovery & Multi-Device Roster (v1.4 · Final Blueprint)

| Field | Value |
| --- | --- |
| Status | **Finalized Blueprint (v1.4)** — Post Codex R1/R2 + Claude Fable 5.2 R3 + Orca/T3 Code Research + RFC 0003 Alignment |
| Builds On | [RFC 0001 v2.3](0001-remote-host-relay.md) (Phase 1 — Implemented & Verified) |
| Continued By | [RFC 0003 v1.1](0003-ios-direct-uplink.md) (Phase 2 — iOS Direct Uplink & Standalone Mobile Experience) |
| Core Philosophy | **Zero-touch `tailscale up` ergonomics with minimum moving parts**: 0 changes to Phase 1 Noise IK wire format (102B/54B), 0 changes to 8-arg SSH lease contract, 0 changes to `hosts.json` v1, 0 remote `root` required |
| Delivery Phases | **Phase 1.5A** (Single-Mac Complete Zero-Touch `up` + Passwordless SSH) → **Phase 1.5B** (Multi-Device Extensible `DeviceRoster` + OOB Pairing + Recovery Kit) → **Phase 2** ([RFC 0003](0003-ios-direct-uplink.md) iOS Direct) |

---

## 1. Executive Summary

RFC 0002 v1.4 delivers a **`tailscale up --ssh`-grade experience** on top of Phase 1's self-hosted, zero-trust `moshi-relay` + `elo-uplink` foundation, while laying the exact extensible device-roster seam needed for Mac-independent iOS access in [RFC 0003 v1.1](0003-ios-direct-uplink.md):

1. **Phase 1.5A — Single-Mac Complete Closed Loop (Ready for Immediate Parallel Build)**:
   - **One-Command VPS Deployment**: `services/moshi-relay/deploy/setup-relay.sh` + `docker-compose.yml` reuses Phase 1's Alpine `Dockerfile` and `init-space` to boot a Relay on any VPS (public domain **or** self-signed IP) and interactively prints one `elo-uplink://v1?...` pairing link.
   - **Content-Addressed Tarball Cache**: Mac uploads the bundled, Apple-notarized `elo-uplink-linux-{x64,arm64}.tar.gz` from `ELO.app` to Relay by SHA-256 (`PUT /api/v2/artifacts/<sha256>`). Works identically on public HTTPS, enterprise CA, and self-signed VPS IPs—no version drift, no manual mirroring, no separate release-signing PKI. The ~250-char one-liner verifies `sha256sum` **before** extracting; `elo-uplink up` then connects to Relay with strict leaf `fingerprint` pinning.
   - **Immediate Passwordless SSH in 1.5A**: `elo-uplink up` writes Mac #1's `initial_client_pub` (Noise) + `initial_ssh_pub` (`~/.ssh/authorized_keys`, opt-out supported), registers with raw-bytes off-Relay HMAC attestation, starts the background service, auto-discovers on Mac #1 via `GET /api/v2/hosts/by-token/<hash>`, writes verified `ssh_host_keys` into default `known_hosts`, and creates a `hosts.json` v1 host (`authKind: "private-key"` + `privateKeyPath`)—**zero changes to Phase 1's 8-arg lease contract**, click Terminal and log in immediately!
2. **Phase 1.5B — Multi-Device Extensible `DeviceRoster`, OOB Pairing & Recovery Kit**:
   - Single-Mac users never see Owner keys or Recovery Kits until they click **"Add Another Device (Mac / iPhone)"**.
   - **Single Primary Owner Mac + Independent Personal Devices**: 2nd+ Macs and iPhones hold **only their own independent keys** (never receive `space_master_seed`).
   - **One Monotonic Owner-Signed `DeviceRoster`** (extensible schema, tolerates unknown fields): governs Noise tunnel authorization, allowed targets (`ssh` / `core`), optional SSH keys (`authorized_keys` written **only** for devices carrying `ssh_pub`), `mobile_scope`, and Owner-attested host records (`noise_pub_key`, `ssh_host_keys`).
   - **No OpenSSH CA / No 24h Travel Expiry**: Traveling Macs never expire after 24h; revoking a lost Mac or iPhone publishes roster version `N+1` without it, cutting off Noise tunnels (both `ssh` and `core`) and removing its managed SSH key simultaneously with **zero root-key rotation**.

---

## 2. End-to-End Architecture & Phase 2 Seams

```text
[Self-Hosted Relay (Docker VPS)]    [Primary Mac (ELO.app, Notarized)]         [Remote Linux Host (No root)]
  moshi-relay (Alpine non-root)      1. Uploads bundled tarball by SHA256  ──► 2. Downloads tarball & verifies
  /var/lib/moshi-relay/relay.db         PUT /api/v2/artifacts/<sha256>            sha256sum BEFORE extract
  GET /dl/<sha256>                   3. Mints join_token + attest_secret       3. elo-uplink up --stdin:
  GET /healthz (capabilities[])         (attest_secret NEVER sent to Relay)       - pins Relay leaf fingerprint
  POST /api/v2/hosts/register        5. Polls by-token + verifies raw-bytes       - writes initial_client_pub
  GET /api/v2/hosts/by-token/<h>        HMAC-SHA256(attest_secret, ...)           - writes initial_ssh_pub
                                     6. Writes verified ssh_host_keys to            (~/.ssh/authorized_keys)
                                        default known_hosts + creates             - computes attest_mac
                                        HostRecord (private-key) + Binding     4. Registers & starts serve
                                     7. Reuses Phase 1 control-online ->          (online over 443/WSS)
                                        ssh-verified -> Terminal READY!
```

### Forward-Compatible Seams Reserved for Phase 2 iOS ([RFC 0003 v1.1](0003-ios-direct-uplink.md))
1. **Noise IK Encrypted Handshake Flag Registry** (`crates/elo-relay-transport/src/ik.rs`, 102B/54B wire format unchanged):
   - `0x00`: Raw SSH byte stream to `127.0.0.1:<ssh_loopback_port>` (Phase 1 & 1.5A/1.5B).
   - `0x01`: Reserved / unassigned.
   - `0x02`: `FLAG_MUX_CORE` — bridged to private `0700` `elo-core` mobile UDS ([RFC 0003](0003-ios-direct-uplink.md)). Phase 1/1.5 hosts pass `supported = 0x00`; Phase 2 clients enforce `selected == offered` before sending `Frame::Ready` so no silent downgrade to SSH can ever occur.
2. **Relay & Host Capability Hints**:
   - Relay `GET /healthz` carries `capabilities: string[]` (1.5A: `["artifacts_v1", "by_token_v1", "reattest_v1"]`; Phase 2 adds `"push_v1"`).
   - `hosts.meta_json` includes optional unauthenticated UI hint `capabilities?: string[]` (default `["ssh"]`; Phase 2 adds `"core"`). Authoritative enforcement ALWAYS happens in the encrypted Noise IK handshake.
3. **Extensible 1.5B `DeviceRoster`**: Versioned, tolerates unknown fields, carries `device_type` (`"macos" | "ios"`), immutable `grant_id`, optional `ssh_pub`, `allowed_targets`, and `mobile_scope`.

---

## 3. Phase 1.5A Specification (Frozen for Immediate Parallel Build)

### 3.1 One-Command Relay Deployment, `/healthz` Capabilities & Safe Startup Migration
- **Container & Host Entrypoint**:
  - Reuse existing [services/moshi-relay/Dockerfile](../../services/moshi-relay/Dockerfile) (Alpine 3.22 non-root, `/var/lib/moshi-relay`, `/etc/moshi-relay/moshi-relay.yaml`, `relay.db`, `instance.meta`).
  - Add `services/moshi-relay/deploy/docker-compose.yml` and host-side `services/moshi-relay/deploy/setup-relay.sh`:
    1. Checks Docker & volume state (refuses auto-init if an existing host config/volume indicates missing DB or marker — strict C5 fail-closed).
    2. Writes minimal hardened `moshi-relay.yaml` (`behind-proxy` with `trusted_proxy_cidrs` OR `self-signed` with auto-detected/specified `public_ips`).
    3. On verified empty `/var/lib/moshi-relay`, runs existing `moshi-relay init-space --name ...` (no duplicate `bootstrap-init` subcommand).
    4. Starts `docker compose up -d`, polls `/healthz`, reads self-signed leaf `fingerprint.txt` when applicable, and interactively displays the one-time `elo-uplink://v1?url=...&space=...&key=...[&fp=...]` URI.
- **Relay Capability Advertisement**:
  - `GET /healthz` returns:
    ```json
    { "ok": true, "uplink_v": 2, "capabilities": ["artifacts_v1", "by_token_v1", "reattest_v1"] }
    ```
  - Desktop checks `capabilities` before generating `up` commands; against older Phase 1 Relays lacking these flags, UI surfaces a clear Relay upgrade message instead of failing with `400` on the remote host.
- **SQLite Startup Auto-Migration (v1 → v2)**:
  - **Only** on live Relay server startup (holding exclusive `instance.meta` flock in [uplink.go:44–46](../../services/moshi-relay/uplink.go#L44-L46)): if `schema_migrations` is `1`, automatically writes a consistent backup copy `relay.db.v1.bak` (`0600`) and transactionally applies v2:
    - Adds 3 nullable columns to `hosts`: `meta_json TEXT`, `attest_token_hash TEXT`, `host_key_revision INTEGER`.
    - Adds `CREATE INDEX hosts_by_token ON hosts(attest_token_hash) WHERE attest_token_hash IS NOT NULL;`.
    - Updates `schema_migrations` to `2` (`verify()` accepts `2`, refuses unknown/newer versions).
  - Admin, read-only, and `backup` CLI commands **never** auto-migrate. V2 storage failures continue to keep v1 mobile relay online (`TestV2UnavailableLeavesV1Online`).

### 3.2 Content-Addressed Artifact Cache & Unified One-Liner
- **Relay Endpoints**:
  - `HEAD /api/v2/artifacts/<sha256>` & `PUT /api/v2/artifacts/<sha256>` (authenticated by `client_token`):
    - Accepts `elo-uplink-linux-{x64,arm64}.tar.gz` up to 32 MiB; streams to temp file, verifies actual SHA-256 equals `<sha256>` before atomic rename into `/var/lib/moshi-relay/artifacts/<sha256>` (`0644`).
    - Bounded LRU cache: max **8 artifacts / 128 MiB total** (evicts oldest by `mtime`).
  - `GET /dl/<sha256>` (unauthenticated, 64-hex only):
    - Isolated download IP rate limiter + max 8 concurrent downloads + 120s streaming write deadline (isolated from 10s control JSON `WriteTimeout`).
- **Mac Upload & Unified ~250-Char One-Liner**:
  1. Mac reads `uplink-manifest.json` from its notarized `ELO.app` bundle (`uplink-bootstrap.ts:551–564`), checks `HEAD /api/v2/artifacts/<sha256>` for `x64` & `arm64`, and uploads any missing tarball once (~0.5s).
  2. Mac generates a dedicated ELO SSH Ed25519 keypair once per profile (`<profile>/uplink-ssh/id_ed25519`, `0600`, no passphrase).
  3. Mac calls new `issueUpJoinToken()` (leaving Phase 1 `issueJoinToken()` untouched for `uplink-bootstrap.ts:625–627` compat) → `{ joinToken, spaceId, expiresAt }`.
  4. Mac generates 32-byte `attest_secret` (never sent to Relay) and builds compact `up_ticket`:
     ```json
     {
       "v": 1,
       "space_id": "spc_...",
       "relay_url": "https://relay.example.com",
       "join_token": "<64hex>",
       "attest_secret": "<b64url-32B>",
       "initial_client_pub": "<b64-x25519>",
       "initial_ssh_pub": "ssh-ed25519 AAAAC3...",
       "fingerprint": "<optional-64hex-leaf-sha256>",
       "auto_ssh_key": true
     }
     ```
  5. Mac produces ONE unified command working on Public CA, Enterprise CA (`--cacert`), and Self-Signed VPS IP alike:
     - On self-signed VPS IP, `curl -fsSLk` is used **solely** to download the hash-addressed tarball; the snippet immediately verifies `sha256sum` (fallback `shasum -a 256`) against the **Mac-pinned `x64`/`arm64` SHA-256** BEFORE extracting, then pipes `<up_ticket>` via stdin into `<staged>/elo-uplink up --stdin` (which enforces strict TLS leaf `fingerprint` pinning via `crates/elo-uplink/src/tls.rs:59–81`!).
     - Prints the absolute path `~/.moshi/uplink/current/elo-uplink` if `~/.local/bin` is not in `PATH`.

### 3.3 Unified Pairing URI Parser
- `src/shared/uplink/pairing-uri.ts`:
  - Accepts `elo-uplink://v1?url=...&space=...&key=...[&fp=...][&name=...]` and legacy `elo-uplink://?url=...&space=...&key=...[&fp=...]`.
  - Requires `https://` (`http://127.0.0.1` in tests only) and non-empty `space`.
  - Strict field mapping: URI `fp` ↔ `up_ticket.fingerprint` ↔ `HostConfig.fingerprint` ↔ `UplinkSpaceConfig.fingerprint` (64-hex leaf SHA-256).

### 3.4 Convergent, Re-Entrant `elo-uplink up` & `down`
- **Global Lock Order (Matches [service.rs:354–355](../../crates/elo-uplink/src/service.rs#L354-L355))**:
  ```text
  .up.lock  →  .lock  →  .service.lock
  ```
  `.lock` is NEVER held across network I/O or across `start_for_up()`.
- **`up_tx.json` Checkpoint & Re-Entry Matrix**:
  - `up_tx.json`: `{ tx_id, space_id, relay_url, token_hash, stage: "prepared" | "registered" | "started", started_at }`. A fresh `up --stdin` cleanly replaces any stale incomplete checkpoint.
  - **Re-Entry Convergence**:
    | Existing Remote State | Same `space_id` | Different `space_id` |
    | --- | --- | --- |
    | Uninitialized | Generate identity + register + start | N/A |
    | `staging` or `active` | Reuse existing `identity` & `host_secret`, refresh `initial_client_pub` & `initial_ssh_pub`, call `POST /api/v2/hosts/register` to **re-attest** with new `join_token` + `attest_mac`, ensure service running | Refuse with actionable message unless `--force-reset` |
    | `revoked` (Relay 401/409 for old `host_id`) | Automatically reset stale host identity, generate fresh identity, register cleanly | Refuse unless `--force-reset` |
  - **Relay Re-Attestation**: In [storage.go:379–384](../../services/moshi-relay/storage.go#L379-L384), when a non-revoked `active` host retries `POST /api/v2/hosts/register` with a fresh `join_token` AND **matching `noise_pub_key` AND matching `secret_hash`**, Relay consumes the token, updates `meta_json` & `attest_token_hash`, and returns `200 OK` with the existing `host_id` (zero zombie records).
- **Raw-Bytes HMAC Attestation (Zero JCS Complexity)**:
  - Length-prefixed binary encoding (`lp(s) = uint32_be(len(s)) || utf8(s)`):
    ```text
    attest_input = "elo-uplink-attest/v1\0"
      || lp(space_id) || lp(token_hash) || lp(noise_pub_key)
      || lp(initial_client_pub) || lp(initial_ssh_pub_or_empty)
      || lp(ssh_user) || uint16_be(ssh_loopback_port)
      || uint32_be(len(sorted_ssh_host_keys)) || lp(k_0) || ... || lp(k_n)
    attest_mac = HMAC-SHA256(attest_secret, attest_input)
    ```
  - `meta_json` (≤ 4 KiB; Relay raises register `MaxBytesReader` to 12 KiB while preserving `DisallowUnknownFields()` and Phase 1 compat) stores `{ ssh_user, ssh_loopback_port, ssh_host_keys, auto_ssh_key_applied, attest_token_hash, attest_mac, arch, hostname, capabilities: ["ssh"] }`.
  - SSH port probe order: `--ssh-port` override → `$SSH_CONNECTION` 4th field → `sshd -T 2>/dev/null` → fallback `22`.
  - `~/.ssh/authorized_keys` managed line (under `~/.ssh/.elo-uplink-ak.lock`, `0600`, opt-out via `auto_ssh_key: false`):
    ```text
    ssh-ed25519 <initial_ssh_pub> elo-uplink:<space_id>:<initial_client_pub_fp12>
    ```
- **Staged `RemoteServiceManager::start_for_up()`**:
  - Stages verified binary into `~/.moshi/uplink/versions/<ver>/elo-uplink` (`0700`), launches staged binary BEFORE publishing `current` + `~/.local/bin/elo-uplink`.
  - On **first install** (`old.is_none()`): separates process liveness (`.serve.lock` held) from `status.json == "online"`. If alive & connecting after 15s (weak network), keeps process running, commits `current`, exits 0 with `{ processState: "running", controlState: "connecting" }`. If `systemd --user` first-install launch fails, runs `systemctl --user disable` (no restart loop) and does NOT publish `current`.
  - Companion `elo-uplink down [--remove-ssh-keys]`: stops service cleanly and optionally removes only `# elo-uplink:<space_id>:` lines.

### 3.5 Ticket Discovery, Default `known_hosts` & Complete End-to-End Loop
- **Ticket-Scoped Discovery (Zero Pagination, Zero WS Eviction)**:
  - Relay adds `GET /api/v2/hosts/by-token/<token_hash>` (authenticated by `client_token`, returns `{ found, host?, meta? }` ONLY if the token was issued by the calling `client_id`).
  - Raise Electron Main RPC `maxLine` (`src/main/bootstrap/uplink-bootstrap.ts:54`) from `64 KiB` to `1 MiB` (matching Rust `relay.rs:171–175`). Keep `hosts_snapshot` untouched.
  - Persist active `PendingUpTicket`s in `<profile>/pending-up-tickets.json` (`0600`) **until matched or explicitly cancelled by user**.
- **Complete "Discovered → Ready to Open Terminal" Path**:
  1. While a `PendingUpTicket` is active, Main watches `host_online` / polls `GET /api/v2/hosts/by-token/<token_hash>` (2s→5s backoff).
  2. Verifies raw-bytes `attest_mac` in constant time.
  3. Resolves effective default `known_hosts` (via `ssh -G` / `~/.ssh/known_hosts`) and atomically appends/updates verified host keys for `<uplinkHostId>.uplink.elo.invalid` (or `[<host>]:<port>` when `port != 22`)—**zero changes to `UplinkLease` or `StrictHostKeyChecking=yes`!**
  4. Creates `HostRecord` in `hosts.json` v1:
     - `address = "<uplinkHostId>.uplink.elo.invalid"`, `sshPort = meta.ssh_loopback_port`, `username = meta.ssh_user`
     - `authKind = meta.auto_ssh_key_applied ? "private-key" : "ssh-agent"`
     - `privateKeyPath = "<profile>/uplink-ssh/id_ed25519"` (when `auto_ssh_key_applied`)
     - `preferredTransport = "ssh"`
  5. Commits `HostBinding` (`routePolicy = "uplink-only"`) in `host-uplinks.json` (zero schema breaking changes).
  6. Feeds directly into Phase 1 `UplinkOnboarding`'s `control-online → ssh-verified → committed` stages + `UplinkCapabilityReport` for honest UI progression (`等待远端执行 → 已发现并验证 → 中继在线 → SSH 就绪 → 完全可用 / 部分可用`).
  7. **Synthetic Host Guardrails**: `HostDialog` locks `address` and `sshPort` for `*.uplink.elo.invalid` hosts (preventing accidental unbind); Decommission runs `DELETE /api/v2/hosts/:id` (causing remote `elo-uplink serve` to exit permanently with code `78`) and cleans up local state.
  8. Wires `executePendingOp` & `reconcilePendingOp` production callbacks in `uplink-bootstrap.ts`.

---

## 4. Phase 1.5B Specification (Multi-Device Extensible `DeviceRoster` & Recovery Kit)

*(Deferred cleanly until 1.5A is shipped and verified; single-Mac users never see Owner keys or Recovery Kits.)*

1. **Lazy Single-Owner Root & 1.5A Host Anchor Migration**:
   - Triggered ONLY when clicking **"Add Another Device (Mac / iPhone)"**:
     - Primary Owner Mac generates 32-byte `space_master_seed`, exports **Recovery Kit** (`ELO-RK1-...` Crockford Base32 + CRC16-CCITT-FALSE + `space_id` + `relay_url` + `owner_pub` digest + TLS trust + `root_epoch = 1`), derives ONE Ed25519 `OwnerAuthKey` via HKDF-SHA256 (`salt = UTF-8(space_id) || 0x00 || u64be(root_epoch)`), and anchors `owner_pub` once via one-time bootstrap token (`POST /api/v2/space/owner-anchor`).
   - **Migrating existing 1.5A Hosts to `owner-managed`**: Primary Owner Mac pushes `owner_pub` to each existing 1.5A host over its already-authenticated SSH/Uplink tunnel (`elo-uplink anchor-owner --stdin`), atomically persisting `owner_pub` & `root_epoch` in `~/.config/elo-uplink/config.json`. New hosts enrolled after anchoring embed `owner_pub` directly in `up_ticket`.
2. **Extensible Owner-Signed `DeviceRoster` (Platform-Agnostic for Mac + iOS)**:
   - Raw-bytes Ed25519 signature over length-prefixed versioned payload (`v: 1`, **parsers MUST ignore unknown trailing/optional fields** so Phase 2 additions never force a breaking roster v2!):
     - Header: `v`, `space_id`, `root_epoch`, `version` (CAS `prev + 1`, initialized at `0`), `issued_at`.
     - `devices[]`: `{ client_id, grant_id, name, device_type: "macos" | "ios", client_pub, ssh_pub?: string, allowed_targets: ("ssh" | "core")[], mobile_scope: "full-control" | "read-only" | ..., host_scope?: string[] }`.
     - `hosts[]`: `{ host_id, noise_pub_key, ssh_user, ssh_loopback_port, ssh_host_keys, host_key_revision, always_on?: boolean }`.
   - Remote `elo-uplink serve` verifies `OwnerAuthKey` signature & `version > persisted_version`, persists `roster.json`, and **atomically updates BOTH**:
     - Noise IK authorization table (keyed by full `client_pub` + immutable `grant_id` + `allowed_targets` — immediately terminating any live tunnel whose `(client_pub, grant_id)` was removed!), AND
     - Its managed `# elo-uplink-roster:<space_id>` block in `~/.ssh/authorized_keys` — writing lines **only** for devices where `ssh_pub` is present AND `"ssh"` is in `allowed_targets` (so iOS devices never write unnecessary SSH keys!).
   - **Honest 5-State Revocation Semantics**: UI distinguishes (1) Relay revoked (`DELETE /api/v2/clients/:id`), (2) Host verified new roster version, (3) Host applied Noise + SSH key removal, (4) Uplink active tunnels terminated, (5) Direct LAN SSH sessions (explicitly noted as outside Uplink's live-kill boundary; future logins blocked once step 3 applies).
3. **Streamlined OOB Pairing (Paste Link for Mac, App-Internal QR Scan for iPhone)**:
   - Primary Mac generates a single-use 10-min `client_enroll_token` (NOT long-lived `space_key`) + 16-byte off-Relay `pairing_secret` and displays both a pasteable link and an in-app QR payload (iOS scans strictly **inside the ELO app**—never relying on an OS-level custom URL scheme that another app could hijack!).
   - New device receives authentic `owner_pub` out-of-band, enrolls with `client_enroll_token`, submits raw-bytes `proof_mac = HMAC-SHA256(pairing_secret, ...)`. Primary Mac verifies automatically and publishes `DeviceRoster` version `N+1` (zero second click!).
4. **Recovery, Root Rotation & LAN Upgrade (`attachDirectAddress`)**:
   - **Lost 2nd Mac / iPhone**: 1-click revoke → `DeviceRoster` `N+1` + Relay `DELETE` → **zero root-key rotation**.
   - **Broken Primary Mac**: Replacement Mac uses Recovery Kit + `POST /api/v2/space/recover-owner` (signed challenge proving `OwnerAuthKey`), promotes itself to Primary Owner, publishes `DeviceRoster` `N+1` removing old Mac.
   - **Stolen Primary Mac / Leaked Recovery Kit**: `moshi-relay space emergency-lockdown` + local re-anchor with fresh `root_epoch`.
   - **`attachDirectAddress` & `upgradeViaUplink`**: Adds optional LAN IP to `*.uplink.elo.invalid` hosts to enable `auto` dual-path switching (since SSH already uses standard `privateKeyPath`, direct LAN SSH works automatically with zero lease changes).

---

## 5. Phase 1.5A Parallel Execution Plan (4 Disjoint Tracks)

| Track | Owner | Exact File Ownership | Core Deliverables |
| --- | --- | --- | --- |
| **1.5A-W1 · Go Relay & Docker** | Codex `gpt-6.3-astra` `xhigh` | `services/moshi-relay/{deploy/docker-compose.yml,deploy/setup-relay.sh,artifacts.go,storage.go,uplink.go,channels.go,hub.go,*_test.go}` | `setup-relay.sh` + `docker-compose.yml`, `/healthz` capabilities, startup auto-backup + SQLite v1→v2 (3 nullable cols on `hosts`), `HEAD/PUT /api/v2/artifacts/<sha256>` + `GET /dl/<sha256>` (128 MiB LRU + isolated limiter/timeout), `register` `meta` + active re-attestation, `GET /api/v2/hosts/by-token/<hash>` |
| **1.5A-W2 · Rust `elo-uplink` `up`/`down`** | Codex `gpt-6.3-astra` `xhigh` | `crates/elo-uplink/src/{main,up,service,store,host}.rs` + `crates/elo-uplink/tests/*` | Lock-safe `up`/`down` (`.up.lock → .lock → .service.lock`), `up_tx.json` + re-entry matrix, `start_for_up()` (staged launch + liveness vs online + systemd fail disable), raw-bytes HMAC `attest_mac`, `~/.ssh/authorized_keys` managed line, SSH port probe (`$SSH_CONNECTION` / `sshd -T` / `22`) |
| **1.5A-W3 · Electron Main & Shared Contracts** | Codex `gpt-6.3-astra` `xhigh` | `src/shared/uplink/{pairing-uri.ts,contracts.ts,channels.ts}`, `src/preload/index.ts`, `src/main/{bootstrap/uplink-bootstrap.ts,hosts/pending-up-tickets.ts,hosts/known-hosts-writer.ts,hosts/uplink-orchestrator.ts,ipc/uplink-ipc.ts}` | `elo-uplink://v1` parser, profile SSH Ed25519 key generator, tarball upload + ~250-char one-liner generator, `issueUpJoinToken()`, persisted `PendingUpTicket` + `by-token` watcher + raw-bytes `attest_mac` verification, default `known_hosts` writer, synthetic `HostRecord` (`private-key`) + `HostBinding` auto-commit, `maxLine = 1 MiB`, `executePendingOp`/`reconcilePendingOp` wiring, synthetic host decommission |
| **1.5A-UI · Zero-Touch UI** | Antigravity (AGY) | `src/renderer/src/forms/{UplinkSpaceSettingsCard,UplinkAddHostModal,SshHostsPage,HostDialog}.tsx` + tests | Pairing URI paste flow, "Add Linux Host via `up`" modal (one-click copy + live 6-stage verification progress), synthetic host address/port lock in `HostDialog`, old-Relay capability notice |
| **1.5A-E2E · Real Docker Verification** | Codex `gpt-6.3-astra` `xhigh` | `scripts/uplink/e2e-docker.mjs` | Self-signed `moshi-relay` + Ubuntu `sshd` container (non-root): artifact upload → ~250-char one-liner → `attest_mac` → `known_hosts` → real passwordless SSH exec & PTY over Noise IK → re-run `up` convergence → `DELETE` exit code `78` |
