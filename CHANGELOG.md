# Changelog

This file records notable changes to Moshi Hub. The format follows
[Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/) and version
numbers follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Deleting a worktree no longer blocks the window. The deletion runs in the background, its row shows the progress, and a notice appears if it fails or keeps a branch. Deletions in one repository run one at a time.
- New sessions, chats, Bot turns and Autopilot runs are refused in a worktree that is being deleted, and a worktree in which one is starting or an Autopilot run is active cannot be deleted.
- If the app closes or the SSH connection drops during a deletion, ELO checks what is left and reports the result. It never repeats the deletion.
- **Settings › Worktree cleanup** now has a choice of how worktrees are deleted: wait until the files are gone, delete in the background (default), or fast (experimental). Fast moves a worktree ELO made on this computer out of the way first and deletes its files afterwards. Every option makes the same checks first.
- Deleting a worktree from the phone, the `elo` CLI, the Bot cleanup list or an Autopilot run now makes the same checks as the desktop. A forced deletion gives up uncommitted files only. It is refused when the worktree holds another repository, a mounted directory, a running session, a locked state, or commits that exist nowhere else, including those in its submodules.
- New worktrees on Linux now get a copy-on-write clone of shared directories such as `node_modules` on Btrfs and XFS, as on APFS. On other file systems they are still linked. Autopilot also clones large ignored files where the disk supports it.
- The iOS app now waits long enough for a large worktree to be deleted instead of reporting a timeout after 30 seconds.
- The Knowledge Base now runs on the Rust engine. It uses the same data as before, so entries, drafts, documents and collected conversations stay where they are. If the engine cannot start, the previous one takes over, and **Settings** can still switch back to it.

### Fixed

- A worktree with read-only directories, such as a Go module cache, is now deleted completely. Git used to stop half-way and drop its record, which left the directory behind. A worktree with files that belong to another user is refused before anything is deleted.
- Autopilot no longer reports a run as merged, or opens a pull request, without the commits made after a setup script or the Agent left the run's branch. It refuses and says where those commits are.
- An Autopilot run whose branch was merged is now marked as merged even if its worktree cannot be deleted, and the result says why the worktree was kept.
- A failed Autopilot run no longer deletes other repositories or unpushed submodule commits inside its worktree when it is rolled back.
- Deleting a worktree on Linux no longer empties a directory that is bind-mounted into it from the same file system. The deletion is refused, as for other mounts.
- Worktree cleanup no longer deletes a file that was saved while it was scanning a worktree whose changes were confirmed for deletion.
- Autopilot no longer drops Git's records of other worktrees whose directories are temporarily missing when it deletes one of its own.
- Worktree cleanup now names submodules that were deinitialized but still have a repository in the worktree's Git directory, so their unpushed commits are confirmed before deletion.
- Worktree cleanup refuses to delete a detached checkout when the last branch or tag holding its commits is removed after confirmation.
- Checkpoints can no longer be restored over a different worktree that was later created at the same path.
- The Rust engine keeps commits made during a failed Autopilot setup, no longer mistakes an existing worktree in a very large directory for a missing one, and refuses multi-repository removal when it cannot check for active sessions.
- Source Control shows what the Knowledge Base knows about the changed files again. The engine refused the request with default settings.
- The device panel works with default settings, and its simulator screenshots work with Xcode 26.4.
- A read-only Bot uses the gateway address and key from `~/.claude/settings.json` instead of reporting "Not logged in". Permission rules in that file are still ignored.
- The phone reconnects to a terminal after the Mac briefly loses the host, and its keyboard stays open when the desktop app restarts.
- Removing the hooks now works on hosts that have Codex but no Python 3.11, such as stock macOS and Ubuntu 22.04.

## [0.28.5] - 2027-01-01

Version 0.28.4 was tagged but not published. This release includes its changes.

### Added

- Added a model context ring to the Desktop and iOS composers, native `/compact` with a local summary fallback, and grouped slash commands shared by structured and terminal chats. (#93)
- Added file, folder, image, video, audio, and PDF attachments to Desktop Daily Chat and Floating Chat. Antigravity in Daily Chat now runs over ACP with local tool access and session resume. (#92)
- Added a customizable Work board on iOS with editable columns, a session picker, and leading swipe to archive. (#89)
- Added photo attachments to New Work Terminal mode on iOS. (#91)

### Changed

- Bumped Desktop to v0.28.5 and iOS to 0.11.2 (build 29).
- Model lists and agent detection now load from a persistent cache and refresh in the background, so slow CLI discovery no longer blocks model pickers. (#88)

### Fixed

- Fixed missing working indicators for Antigravity background tasks, nested agents, and subagents, including in tmux panes. (#90)
- Fixed invalid branch errors when creating worktrees from iOS New Work, and kept Terminal and Chat model selections in sync. (#91)
- Fixed the macOS release script failing under Bash 3.2 when optional arguments are empty. (#86)
- Fixed the macOS release workflow failing because of the runner's default Xcode and missing Rust toolchain. (#96)
- Fixed long structured chats rebuilding their message list on every frame and opening on old content instead of the latest reply. (#94)
- Structured chats in the sidebar are now dated by when their last run or background task finished, and show an unread dot when they finish out of sight. (#94)

## [0.28.3] - 2026-12-31

### Added

- Added multi-host Relay Space federation on iOS with a unified Work Inbox, per-host routing, and connection diagnostics. Primary Owners can back up and restore owner kits with iCloud Keychain. (#84)
- Added persistent remote structured chat through the self-hosted, headless `elo-chat-host` service on Node.js 22.5 or later. (#84)
- Added a remote AI summarizer and bidirectional `HostSessionMetaV1` sync for titles, summaries, progress, and inbox state. (#84)
- Added high-frame-rate WebRTC streaming and remote control of individual Mac windows from mobile without a VPN. (#58)
- Added Typora-style live Markdown previews, independent editor windows, and a docking toggle. (#80)

### Changed

- Bumped Desktop to v0.28.3 and iOS to 0.11.1 (build 28). Bundled MiSans for iOS chat, tightened turn rail previews, and rounded message action icons. (#84)
- Aligned the chat flow with Antigravity Desktop and added background task tracking across desktop, mobile, Work, and Daily Chat. (#81, #82)
- Simplified the iOS terminal menu to four workspace tools and a Session Actions submenu. Replaced the directory picker controls with one editable path bar, debounced completion, `~` home abbreviation, and dotfile filtering. (#83)
- Gave the iOS composer a full-width input and cached model lists separately for each Mac. (#61)
- Refined desktop icons, panel transitions, streaming replies, and native macOS window chrome. (#60)
- Migrated to Vite 8, electron-vite 6, and TypeScript 7 and updated dependencies to resolve npm security advisories. (#78, #79)
- Shortened CI and macOS release builds with targeted Rust tests, cached binaries, and parallel asset uploads. (#59)

### Fixed

- Unified session title precedence across Desktop and iOS (`custom > native > llm > rule`) so AI summaries no longer override user or agent titles. (#84)
- Fixed disconnected Codex Cloud sessions staying offline by reconnecting silently on focus. (#62)
- Fixed iOS Work Inbox flicker and swipe conflicts when archiving or restoring rows. Prevented duplicate session names and lost worktree selections in New Work. (#61)

## [0.28.2] - 2026-12-30

### Added

- Added cold recovery for Antigravity CLI (`agy`) terminal sessions across both Rust and Node daemons, parsing camelCase Antigravity hook fields, isolating subagent conversations (`conversationId != rootConversationId`), recording launch recipes with `MOSHI_LAUNCH_ID`, and registering `/usr/bin/false` do-not-resume placeholders for AGY Cloud and OS-sandboxed launches. (#56)
- Added unified file and folder attachments across New Session, Chat, and Terminal with compact thumbnails, drag-and-drop overlays, native pickers, clipboard paste, zero-copy local staging, and streaming remote uploads. (#55)

### Changed

- Redesigned the composer `+` menu around Files and Folders with a nested Attach existing session submenu and propagated structured attachment metadata through chat ledgers, queues, transcripts, and activity previews. (#55)

## [0.28.1] - 2026-12-30

### Added

- Added Codex Cloud and Antigravity Cloud projects and session launch support on desktop and iOS. (#48)
- Added headless remote hosts on Apple silicon and Intel Macs with native daemon and Uplink services managed by launchd. (#48)
- Added automatic sharing of existing Git-ignored `node_modules` in new worktrees when no directories are specified, with a per-repository opt-out. (#52)

### Changed

- Replaced Gemini with Antigravity in AI provider accounts and added local CLI sign-in detection. (#50)
- Simplified host headers, kept custom folder counts and made project host labels optional in Sidebar view settings. (#52)
- Distinguished recovered chat steps from unresolved failures and interrupted turns in process summaries. (#52)

### Fixed

- Prevented scroll drift and flashing during terminal redraws, session switches and resizes. Standard mode keeps hidden views ready for up to 24 hours. (#46, #47)
- Improved shell readiness detection with Powerlevel10k prompts. (#48)
- Fixed Uplink clipboard actions, preserved existing local executables and corrected host verification, connection and offline status reporting. (#49)
- Kept earlier failed chat steps visible on expansion and counted collapsed tools and thoughts separately, including failure indicators for overflow. (#51)
- Restored recent activity sorting across projects in Status and ungrouped views, with working conversations first. (#52)

## [0.28.0] - 2026-12-29

### Added

- **agents**: unified model-family and thinking-effort architecture across terminal, headless CLI, ACP Structured Chat, Bot Supervisor, Daily Chat, Autopilot, Rust crates, and iOS, grouping Antigravity variants into canonical families with per-model effort tiers, Codex `max` effort, per-agent v2 New Session preferences, and cross-agent handoff/Autopilot isolation
- **chat-ui**: achieved Antigravity Desktop visual, typography, and motion parity with bundled offline SIL OFL Google Sans Flex (`ELO Sans`) and Google Sans Code variable fonts (reversible to Inter or System), obsidian recessed inset canvas (`#08080a` inside `#111114`), borderless `20px` glass bubbles and composer, out-of-flow hover/focus user actions, single per-turn assistant footer, `75cqh - 50px` latest-turn viewport reservation with 400ms GPU FLIP glide, compact `6px` pearl Time Travel rail, and decoupled Winter Wonderland composer idle animations
- **sidebar**: added open/closed folder icons on project headers, tighter folder spacing, `34px` alignment spine, compact relative timestamps, worktree visibility toggle, and permanent first-turn session/chat title locking across transcript growth and restarts
- **workspace-board**: added single-task cards, unified add menu, swipe archive, and board drag-and-drop cleanup
- **interactions**: shipped unified ACP (Antigravity), Claude, and Codex permission, question wizard, plan, and artifact review docks
- **ios**: bumped to iOS 0.11.0 (build 27) with semantic session titles, inbox title refreshes, iPad prefetch, placeholder rejection, session chat approval/choice prompts, and per-model variant/effort contract parity
- **ci**: accelerated GitHub CI, local test suites, and macOS release builds under 5 minutes and aligned Release workflow dependency auditing with production checks

### Fixed

- **agents**: eliminated Antigravity `--model` / `--effort` conflict warnings and headless RC=1 failures, prevented ACP silent effort downgrades and startup races, fixed real `Auto` resets and disconnected Codex resume, raised `agy models` discovery timeout to 25s with loopback `NO_PROXY` fallback, and hid the redundant inline model-ID input for Antigravity
- **terminal**: eliminated switch replay scroll via extended warm-view parking retention, native scrollbar width sync, and deduplicated resize IPCs
- **worktree**: deleted worktrees cleanly even when holding the sole remaining session or chat
- **settings**: eagerly loaded sidebar bot avatar styles and hardened `BotAgentSettings` fallback label construction
- **relay-discovery**: resolved 8 post-merge failover, routing, and rebind bugs across Mac and iOS
- **chat**: fixed ACP native `auto` escalation, paired inline option merging, `(Recommended)` badge extraction, Codex `default` sandbox/approval overrides, Electron clipboard IPC fallback, and GFM CJK autolink truncation

## [0.26.0] - 2026-12-26

### Added

- **engine**: sharded Rust `moshi-daemon` VT parsing off global lock, added viewport-bounded snapshots, non-blocking cold restore, 16 MiB paste backpressure, 3-query `elo-bots` batching, `304` versioned mobile snapshots, 100x `elo-agent-hub` ledger sharing, Go relay control/data budget isolation, 1,352x push-auth index, and rolling-window Whisper + streaming PCM16 local voice
- **backend**: batched `BotSupervisor` liveness checks (376x), incremental `StructuredChatLedger` queue with attachment dedupe (68.5x), decoupled streaming `ActivityInbox`, atomic 40 ms `ExecutionStore` batching, `SnapshotCoordinator` domain deltas (-95.6% to -99.8%), `MessagePortMain` terminal delivery, `os.scandir()` SSH directory listing and streaming folder downloads, and local/remote startup decoupling
- **renderer**: shrank `SettingsWindow` chunk by 95.7% and `App` by 36.4%, fixed Command Palette `O(N^2)` (270x), froze hidden `ChatView` virtual windows, added `TerminalFrameScheduler` and `MessageChannel` delivery, restored macOS vibrancy and unified focus ownership, added semantic session titles/recency sorting/overflow folding, and expanded the right surface panel outward with a 2-icon header
- **ios**: bumped to iOS 0.9.0 (build 25) with dual-world Chat/Work UI, live screen capture, 3-bucket Work inbox, WeChat-style hold-to-talk voice composer, async `WorkspacePersistence` actor, lightweight keyboard viewport tail tracking, `ConversationScope` isolation, virtualized Markdown tables, Dynamic Type, 44pt targets, and 120fps runtime hardening

### Fixed

- **review-hardening**: resolved 92 adversarial review findings across iOS, macOS frontend, Electron/Node backend, Rust crates, Go relay, local voice, and Web Remote
- **mobile-backend**: hardened mobile protocol security, firewall enforcement, and write-receipt eviction
- **worktree**: reconciled active tabs and composer targets cleanly after worktree deletion
- **ui**: resolved 95 Computer Use E2E visual, regression, and boundary defects and eliminated quota popover flicker

## [0.25.0] - 2026-12-23

### Added

- **open-source**: published the initial public Apache-2.0 open-source release of ELO under `github.com/MisterRaindrop/ELO`

### Changed

- **updater**: migrated official repository metadata and auto-updater feed identity from `MisterRaindrop/moshihub` to `MisterRaindrop/ELO` while preserving existing user data directories (`moshi-hub`), bundle app ID (`com.misterraindrop.moshihub`), and Keychain service (`com.moshihub.credentials`) for seamless upgrades
- **relay**: updated the `services/moshi-relay` Go module path to `github.com/MisterRaindrop/ELO/services/moshi-relay`
- **packaging**: updated Homebrew, Nix, AUR, and WinGet distribution templates to target `https://github.com/MisterRaindrop/ELO` v0.25.0

## [0.24.1] - 2026-12-23

### Added

- **chat**: keep chat panes mounted, cache composer lookups, and speed up handoff switches
- **chat**: match Orca pane-corner switch controls and in-place handoff lifecycle
- **chat**: align ACP and Codex structured-chat Auto mode with Claude/Bot Auto classifier
- **chat**: align terminal/chat switching with Orca model

### Fixed

- **chat,bot**: resolve post-merge audit P0/P1/P2 findings
- **chat**: return ACP handoff immediately and replace superseded sidebar item 1-to-1
- **daemon**: ignore proven-dead local daemon leftovers during empty terminal discovery
- **core**: do not emit false disconnected lifecycle while elo-core is dormant
- **chat**: harden bidirectional terminal/chat switching and antigravity handoff
- **chat**: raise transcript cursor limit and unify terminal-chat composer with Bot
- **bot**: fold expired approval cards immediately and extend Codex MCP confirmation timeout

## [0.24.0] - 2026-12-22

### Added

- **chat**: upgrade structured chat with Claude SDK, RFC 0005 agent relay, and Bot-aligned composer
- **bot**: redesign Bot runtime per RFC 0004 and align Auto mode with Claude Auto
- **rust**: shrink daemon locks, isolate slow consumers, and prep knowledge outside tx
- **main**: parallelize host and daemon probes and index session lookups
- **renderer**: lazy-split workspaces and coalesce hidden refresh work
- **ios**: harden offline caches and upload queues
- **ios**: isolate home navigation refresh boundaries
- **ios**: smooth daily chat and bot feeds
- **ios**: tail-load long agent chats
- **ios**: optimize preview settings voice and shared layers
- **ios**: optimize workspace transport and relay core
- **ios-terminal**: coalesce frames and preserve warm grids
- **mobile**: index sessions during mobile task snapshot projection
- **rust**: index summary deletes and mobile reads, avoid redundant terminal updates
- **main**: batch bot queries and index chat, session and mobile snapshot reads
- **renderer**: reuse streamed Markdown blocks and share structured chat IPC
- **core,renderer,daemon**: apply Wave 1 audit optimizations and dead-code cleanup

### Fixed

- **settings**: make bridgeInvoke async and add Settings error boundaries
- **chat**: address post-merge audit P1/P2 findings
- **renderer**: stabilize fallback bridgeInvoke to prevent settings render loops
- **bot**: close permission downgrade, schedule TOCTOU, and long-running wait/preflight loops
- **ios,mobile**: address Codex review findings on links, previews, and PTY writes
- **ios,mobile**: repair document links, HTML relay preview, terminal links, and PTY refresh
- **relay**: resolve remaining P2 review items across Mac, Go, and iOS
- **relay**: address review findings on 4504 retry, 4401 revocation, and lock-free logs
- **bot**: make Auto review silent/concurrent and align Full Access approvals
- **relay**: add diagnostics and transient retry for 4504 timeouts
- **mobile**: preserve Antigravity orphan filtering and replay call pairing
- **mobile**: repair transcript pagination and offline queues
- **bot**: keep Runtime Center refreshes live while BotWorkspace is hidden
- **native**: preserve core status, update handoff, window recovery, and Cmd+K scope
- **arch,security**: align autopilot dispatch, install Linux Rust bins, and extract safe-file helper
- **ios**: regenerate Xcode project and fix W03 BotScrollState test after 10-way merge
- **ios**: stabilize simulator UI flows and add W10 benchmarks
- **ios**: complete W09 MoshiCore coverage sprint
- **ios**: optimize heavy feature pages and git trackers
- **core**: assert coreSchemaVersion in real-binary launcher E2E
- **native**: preserve editor drafts and recover terminals and notification targets
- **search**: share the Python script, adapt Rust results and trim packaged files

## [0.23.0] - 2026-12-22

### Added

- **structured-chat**: integrated `@anthropic-ai/claude-agent-sdk` (local/SSH `claude` CLI with platform binary subpackages excluded), added the RFC 0005 isolated Rust `moshi-daemon` `agent_relay` endpoint with SQLite ledger v2, local ACP JSONL restart persistence, ToolRun collapsing with cwd-relative paths, inline diffs and Plan Dock, `Cmd+F` search, `/` slash menu with `/clear` context epoch, `@` file mentions, dual rewind (workspace checkpoint + conversation truncation), hardened read-only MCP Apps main-process IPC bridge, composer voice dictation, and a Bot-aligned full-width composer with live model/effort/permission controls and cross-agent Commit-on-Send.
- **bot-runtime (RFC 0004)**: redesigned the Bot runtime around atomic `moshi-lease` worktree ownership (tolerating branch switches, rebases, and detached HEADs with one-click legacy worktree claim), single-owner `RuntimeOwner` fencing, checkout write mutexes, mirrored TypeScript/Rust SQLite v43–v44 migrations with WAL pre-migration backups, strict head-of-line FIFO queues, persistent schedule circuit breakers with UI reset, model-switch timeline dividers, and a zero-Electron runtime core (`BudgetStore`, `TaskRunEngine`, `ChannelGateway`, `WaitEngine`, `WorkerDispatcher`, `BotRuntimeLoop`, `RemoteWorkerCoordinator`, `BotMessageSearch`, `GroupOrchestrator`, and legacy tmux migration classification).
- **connectors & ui**: added native in-chat Forge onboarding (`connector_offer` for GitHub and self-hosted GitLab with first-time host trust confirmation, local CLI adoption, and direct Keychain PAT entry), dedicated external-thread conversation isolation, Feishu WebSocket long-connection adapter, MCP runtime tools (`connector_offer`, `worker_start`), `Task`/`Worker`/`pauseReason` Runtime Center badges, and the Bot Runtime switches & sanitized diagnostics settings panel.

### Changed

- **auto-mode**: aligned Moshi Hub Auto mode with Claude Code native Auto (v2.1.348) by routing `hard_floor` actions and out-of-workspace reads through the live `claude auto-mode config` classifier in Auto mode, skipping redundant `work_offer` confirmation on Owner direct Auto chats while keeping external wakes strictly gated, and feeding classifier refusal reasons back to native agents.
- **ios & mobile**: completed the 10-way iOS performance and reliability sprint across transcript pagination, offline caches and upload queues, home navigation refresh boundaries, terminal frame coalescing, long agent chat tail-loading, and `MoshiCore` test coverage.

## [0.22.2] - 2026-12-18

### Fixed

- **daemon & uplink**: prevented slow background `list` RPCs over Uplink from tearing down healthy remote daemon terminals by adding route-aware timeouts (30s for Uplink `list`, 6s for direct), explicit timeout policies (`request-only`, `verify-transport`, `disconnect`), control/stream activity tracking, and deduplicated two-probe health verification on Uplink.
- **terminal**: propagated typed disconnect reasons (`process-exit`, `daemon-disconnected`, `route-changed`, `rpc-timeout`) to `TerminalView` so link interruptions and route switches render accurate reconnecting status instead of a false `[Terminal session ended]`.
- **sessions & uplink**: preferred already-connected terminal owners before issuing redundant remote censuses, enabled OpenSSH compression (`Compression=yes`) for Uplink-routed SSH tunnels and standalone PTYs to cut relay egress traffic on narrow VPS links, applied route policy changes (`auto` / `uplink-only`) without bumping `bindingRevision` or destroying active PTYs, and added redacted diagnostic logging for RPC timeouts and forward invalidations.
- **scroll**: jumped directly to the bottom on session switch across desktop and iOS, and tightened bot scroll tracking tests.
- **build**: fixed `tar@8` archive entry reading compatibility in `scripts/uplink/build-uplink.mjs` and `scripts/audit-package.cjs`.

## [0.22.1] - 2026-12-18

### Fixed

- **uplink**: fixed automatic VPN-disconnect failover when `routePolicy` is `auto`: direct SSH transport failures now immediately retire stale direct ControlMasters, switch subsequent operations to Uplink, and retry explicitly safe read-only commands and Unix socket forwards once through Uplink without replaying mutating commands.
- **remote-daemon**: detected stalled daemon RPCs and blackholed direct forwards, automatically tearing down wedged channels, reconstructing forwards over Uplink with aligned 30-second Uplink handshake budgets, and triggering immediate sidebar refreshes on reconnect.
- **uplink**: switched post-hold direct recovery probing to an asynchronous 60s/120s/300s backoff schedule with a 12-second positive reachability cache so foreground Uplink operations no longer stall on repeated synchronous direct probes, and added a debounced macOS network/VPN interface change observer.
- **terminal & sessions**: distinguished transient daemon discovery failures from confirmed ended terminals so live remote sessions stay recoverable across VPN drops, propagated cancellation signals into host snapshots, and isolated optional tmux polling to a non-fatal 1.5-second budget.
- **ui**: redesigned the Uplink Space settings card (leading with one-click `elo-uplink://v1?...` import, collapsible manual fields, and native macOS switch rows), multi-device pairing modal, `up` onboarding sheet, and per-host Uplink panel.

## [0.22.0] - 2026-12-18

### Added

- **uplink**: added self-hosted `moshi-relay` v2-v4 Uplink control plane and Noise IK end-to-end encrypted tunneling (`elo-uplink` standalone Rust daemon and desktop proxy helper) with automatic direct-to-relay SSH failover when VPNs or proxies are unavailable.
- **uplink**: added zero-touch `elo-uplink up` one-liner onboarding with `sha256sum`-verified static Linux artifacts, automatic host discovery (`/api/v2/hosts/by-token`), raw-bytes `attest_mac` verification, verified `known_hosts` provisioning, and Tailscale host import.
- **uplink**: added Space Owner Ed25519 identity anchoring, Recovery Kit export/restore, owner-signed `DeviceRoster` synchronization, out-of-band QR device pairing (`elo-uplink://pair/v1`) with HMAC `proof_mac`, and immediate live tunnel revocation across desktop and remote hosts.
- **ios & elo-core**: added direct iPhone-to-Linux `always_on` connectivity over Noise IK `0x02` + `StreamMux` into private `0600` `elo-core serve --uplink-uds` sockets (zero exposed TCP ports), covering Tier T interactive PTYs, Tier F workspace-jailed files and Git inspect/diff/commit, Tier A agent transcripts and approvals, and zero-plaintext APNs push wake.
- **bot**: allowed guarded in-chat schedule setup and refined automation UI controls.

### Fixed

- **terminal**: uploaded pasted images on remote daemon hosts with native clipboard fallback, raw TIFF decoding, early clipboard snapshotting, and takeover guard checks before upload.
- **bot**: tightened schedule auto-approve rules, draft merge handling, and portal menu focus.
- **inbox**: pinned the selected thread to the top of the shelf.

## [0.21.3] - 2026-12-17

### Added

- **bot**: expose ELO knowledge base and guarded notebook MCP tools to Bots
- **bot**: align Bot runtime with Orca direct-agent architecture and fix Bot UI issues
- **agent-hub**: add Antigravity, third-party MCP catalog, and Skills Hub

### Fixed

- **agent-hub**: auto-fallback legacy daemons to independent MCP relay
- **ios**: unify worktree creation, preserve daemon sessions, and stop toolbar menu flicker
- **bot**: address Codex review P1 and P2 findings
- **release**: add one-click macOS signed release and publish script

## [0.21.2] - 2026-12-16

### Added

- Added **High Performance Mode** in Appearance settings to disable macOS window transparency/vibrancy, backdrop blur, and ambient skin particles while tightening GPU and hidden terminal parking budgets, persisted across restarts.
- Added custom idle auto-stop duration support (default `0` / disabled, up to `525,600` minutes with 32-bit timer overflow protection) in Chat settings.
- Added unified main-process `ResourceManager` idle lifecycle reclamation for hidden `WebContentsView` tabs (max 4 live, 5 min idle reclaim), `EmbeddedCodeServer` (10 min idle stop), and idle local voice/Qwen runtimes (5 min unload with transparent on-demand cold start).
- Added Rust `moshi-daemon` `terminal.pause-output.v1` capability for zero background output traffic while paused, variable-height `ChatView` virtualization, Monaco hidden-model byte-budget LRU eviction, `FloatingWorkspace` terminal parking, and lazy code-splitting for heavy non-startup panels (`App.js` -26.1%).

### Fixed

- Eliminated multi-second typing stutter and session-switch freezes caused by `moshi-daemon` `processInfo` head-of-line blocking on the serial control socket: moved `processInfo` onto a bounded background worker pool and replaced per-terminal `ps`/`lsof` spawns on macOS with native `libproc` and shared single-flight snapshots (18-terminal `write` P99 `2,304.7 ms -> 0.47 ms`, `attach` P99 `2,304.7 ms -> 0.66 ms`, 0 `ps`/`lsof` spawns).
- Reduced Rust `moshi-daemon` idle wakeups by 95.5% (`832 -> 37.8 /s`) and idle CPU by 87%, moved journal serialization/fsync outside the global server mutex, and cut `SnapshotCoordinator` refresh cost by 98% (`238.7 ms -> 4.8 ms`) with structural sharing and suppressed no-op broadcasts.
- Fixed whole-document `MutationObserver` storms, `useGlide` forced reflows, sidebar drag re-renders (locked 120 FPS), streaming Markdown cache thrashing, Monaco `onDidChangeContent` listener leaks, workbench `documentStates` leaks, and post-merge chat virtualization, workbench close race, GPU budget, and rate-limit/updater edge cases.

## [0.21.1] - 2026-12-16

### Added

- Redesigned Agent Hub Global Instructions with a fixed-layout scope selector (Global, This Mac, or any remote host), per-CLI (`All CLIs` / `Claude Code` / `Codex`) tabs, per-(host, CLI) `byHostClient` overrides, and one-click `Save & Apply` scope syncing (`agent-hub:instructions-sync-scope`) across both TypeScript and Rust `elo-agent-hub`.
- Added live ACP permission switching (`structured-chat:set-permission`) with a Composer permission picker, context window usage ring with account quota popover, working/waiting red Stop button with elapsed timer, and Antigravity terminal working/idle detection with `Esc` interrupt fallback.
- Added the `Pure Black` terminal theme preset.

### Fixed

- Fixed remote host global instruction target statuses staying stuck on stale `empty_source` cache entries after saving instructions; saving now immediately refreshes inspected remote host instruction statuses.
- Fixed card padding, long URL wrapping, and header badge alignment in the Outside Agents (OAuth 2.1 MCP) settings section.
- Locked initial session titles across working/waiting states on desktop and mobile, improved Inbox AI summary transcript reading (head + tail), pre-warming, and caching, and fixed structured chat tool row truncation, duplicate ACP command display, and permission card overflow.

## [0.21.0] - 2026-12-14

### Added

- Added the 18-crate Rust `elo-core` engine with headless `elo serve` HTTP/WS gateway, `elo serve service` (LaunchAgent/systemd), standalone Web Remote PWA (`apps/web-remote/`), and Rust `elo` desktop CLI commands.
- Added Desktop Shadow Checkpoints (`Edit from here` rewind with pre-restore safety backups), Handoff Compaction, `/side` & `/btw` forked side chats, Message Queue/Steer, Prompt Stash (`Cmd+S`), Message Citations, Cross-Account Auto-Failover, and inline sandboxed HTML Visual Replies.
- Added the Workspace Agent-Loop Browser with persistent profiles, DevTools toggle, console/network diagnostics, native element picker, and `ScreenshotAnnotator`, plus rich viewers for PDF, editable CSV/TSV, and 4-mode Image Diff.
- Added the PR Review Suite (AI line-level attribution gutter, Review Guide cache, PR Watch automation) and Knowledge Base x PR Review distillation and auto-recall flywheel (`knowledge.pr-distill` and `knowledge.recall`).
- Added zero-transcript-leakage `request_secret` (`0600` temp file with overwrite-before-unlink and Keychain reuse) across desktop, Web Remote, and native iOS.
- Added 24-hour Guest Links with owner approval gate (desktop, Web Remote `/guest/<token>`, and iOS), safe `elo://` Prompt Links with invisible/bidi/tag Unicode stripping, sandboxed MCP Apps (`ext-apps`) with fail-closed approvals, and unified iOS Simulator & Android ADB Device Controller (`DevicePanel` with letterbox DPI calibration and default-off agent control).
- Added BYO Cloud VM / DevContainer lifecycle (`elo.yaml`), Idle Agent Auto-Hibernation, Multi-Repo Worktrees, Third-Party `@elo/plugin-sdk` installer with SHA-256 and capability consent, Lark/Telegram/Jira connectors, MCP OAuth 2.1 S256 PKCE, and macOS Window SnapShots with global shortcut capture and privacy deep-links.

### Fixed

- Hardened Node/Rust single-writer persistence for checkpoints and PR review stores, added automated Rust and TypeScript security redline regression suites, and added a real-process `elo-core serve` E2E integration suite and cross-machine smoke runner.
- Split renderer vendor chunks and lazy-loaded heavy surfaces and viewers to cut cold-start bundle size and improve runtime responsiveness.
- Integrated mobile bot controls, git defaults, knowledge/plugin management, Face ID, data saver, and Wave 1/2 runtime bugfixes and transport/memory/terminal performance improvements.

## [0.20.0] - 2026-12-12

### Added

- Added Mobile Bridge performance upgrades: HTTP gzip compression, conditional ETag/304 workspace sync, LAN and Tailscale dual-path direct upgrade, `/v1/events` NDJSON push stream, 14-byte binary `/v1/terminal/stream`, Mosh-style predictive echo, bounded Go Relay backpressure, and a 120 Hz UIKit chat feed engine with warm session prewarming.
- Added Mobile Code & Session Closed Loop (Wave A): inline session image thumbnails with pinch-to-zoom viewer, in-chat diff line-level review and quick actions, turn-level Git shadow checkpoints in an isolated Git object store with pre-restore safety backups, and SHA-256 conflict-checked remote file quick editing.
- Added Mobile Multi-Session & Workflow Automation (Wave B): global cross-session search and `⌘K` palette, long-session Handoff Compaction and `#thread` context linking, dynamic workflow templates (`{{branch}}`, `{{changed_files}}`, `{{last_error}}`) with project script auto-discovery and Siri/Shortcuts AppIntents, and one-tap GitHub Issue/PR dedicated thread launching.
- Added Mobile Artifacts, Governance & Cockpit (Wave C & D): session Artifacts drawer and persistent Project Notes, customizable Saved Views, remote Mac Agent CLI update and Environment Doctor diagnostics, adaptive Landscape/iPad dual-pane cockpit (`⌘J`, `⌘1-4`), and redesigned Liquid Frosted Lock Screen Live Activities and Dynamic Island with official AI agent icons.
- Added ELO open-source readiness, security hardening, and ADE Phase 2 desktop improvements.

### Fixed

- Fixed terminal attachment recovery on expired attachments, cached failed open receipts, stale connecting pills, reconnect backoff resets, and transient snapshot pruning.
- Hardened mobile authorization so all write commands are rejected for read-only devices, unscoped commands and `/v1/events` are blocked for project-scoped devices, mobile history resume/fork honors desktop sandbox policy, MCP toggles update Claude Code per-project settings with redacted endpoint origins, and offline caches stay isolated by pairing identity.

## [0.19.0] - 2026-12-12

### Added

- Added an Inbox Card View with a unified rightmost sliders settings menu to switch between compact rows and vertical task cards, plus independent per-field display switches (semantic title, summary/progress, status, directory/branch, agent/model, machine, and completion details).
- Added Antigravity transcript preview support alongside Claude Code and Codex, with local rule-based semantic title, summary, model label, and checklist/tool progress extraction.
- Added configurable Inbox AI Summary settings in Settings → Models (`Follow default model`, `DeepSeek`, `OpenAI`, or `OpenAI-compatible` with optional model override) and a quick toggle inside the Inbox settings menu, featuring credential redaction, per-conversation turn caching, and silent fallback to local rules.

### Fixed

- Fixed Codex MCP server name collisions and preserved MCP config load errors.
- Hardened Inbox AI Summary request handling by revalidating provider destinations after queue waits, gating AI calls to finished turns, scoping carry-forward summaries to transcript conversation identity, filtering injected Codex context messages, loading card previews lazily as cards scroll into view, and keeping transient fallbacks retryable.

## [0.18.0] - 2026-12-10

### Added

- Rebranded the user-facing desktop application name, installers, and icons to ELO with upgrade, install, and migration safeguards.
- Added Agent Hub and the Knowledge Base closed loop, including the pending review dashboard, CLI fallback, batch review, search, source redaction, local and remote MCP relay sharing, remote skills, instructions, and provisioning UI.
- Added the modular Voice architecture with Gemini Live UI, action approvals, runtime bundle installer, plugin voice settings, engine switches, and configurable Qwen ports.
- Added Mac Hub `mobile:usage`, `mobile:account-switch`, and structured Codex Reset Credit balances for iOS usage and account sync.
- Added shared `ActivityInboxService` (`mobile:inbox` and `mobile:inbox-action`) to sync desktop Inbox / Working / Settled state, priority sorting, read/archive actions, and badges with iOS.
- Separated Tailscale direct and self-hosted relay modes with explicit save confirmation in phone connection settings.

### Fixed

- Fixed iOS Bot `Connection reset by peer` disruptions by bounding client keep-alive lifetimes, retrying safe read requests on transient resets, coalescing concurrent `BotMonitor` polls, and refining inline sync error UX.
- Fixed iOS terminal 1-second reconnect loops by bounding initial attach snapshots, adding in-place snapshot resync when poll cursors fall behind, and fixing `LiveTerminalModel` baseline tracking and status indicators.
- Moved Chat vs. CLI mode switching exclusively into iOS Settings by removing the terminal toolbar toggle and stale per-session overrides.
- Hardened worktree reuse and cleanup guards, macOS Keychain plugin reads, and Agent CLI remote shell environment loading.

## [0.17.0] - 2026-12-08

### Added

- Added unified Agent CLI update detection and one-click / bulk updates across the local Mac and remote SSH hosts for 11 supported CLIs (`claude`, `codex`, `opencode`, `opencode2`, `gemini`, `cursor`, `kimi`, `qwen-code`, `copilot`, `grok`, and `codebuddy`), with an isolated remote update supervisor, shared installation locking, redacted failure diagnostics, status bar popover, inline Settings controls, and startup update-prompt suppression.
- Enhanced the Moshi Hub desktop app updater with configurable update delay (`0`, `3`, `7` days, or `never`), exponential backoff across background and focus checks, Install on Quit with unified active-work protection (Bot runs, structured chats, Daily Chats, and running CLI updates), and a deduplicated status bar update indicator.
- Added safe automatic updates for bundled Bot template skills with `.moshi-origin.json` provenance tracking, SHA-256 baseline verification, symlink rejection, atomic swap protection with backup-before-update conflict resolution, and optimistic concurrency checks in the skill editor.
- Added Mobile Daily Chat tab with composer, streaming feed, and promote-to-workspace sheet, enhanced mobile Git Graph and Diff views, rich chat link previews, and live agent status indicators.

### Fixed

- Hardened CLI update execution, cross-host/remote alias locking, graceful CLI updater teardown before SSH shutdown, Install-on-Quit asynchronous error and timeout fallbacks, and Bot skill swap recovery against concurrent external edits or deletions.

## [0.16.0] - 2026-12-08

### Added

- Redesigned the sidebar activity view into a T3 Code-style Inbox with three shelves (`Inbox`, collapsible `Working`, and bottom collapsed `Settled`), explicit one-click settle/unsettle actions, `Settle read` bulk triage, 24-hour read-inactivity auto-settlement, Inbox icon toggle, and full lifecycle tracking for running/completed structured chats and terminals.
- Added built-in MCP schedule management tools and execution blocker diagnostics for bots.
- Added support for custom worktree names in `MOSHI_HUB_DEV_SLOT`.

### Fixed

- Ran Bot schedules in isolated chat sessions and prevented paused chat deadlocks.
- Repaired schedule dialog styling and instant sidebar worktree grouping.
- Guarded provisional sidebar worktree hints against stale, aliased, and failed scans.

## [0.15.0] - 2026-12-08

### Added

- Added a self-hosted Go relay in `services/moshi-relay/` that runs on a public IPv4 address without a domain name and uses TLS 1.3 with SHA-256 pinning for its self-signed certificate.
- Added Mac and iOS relay transport with `Noise_NK_25519_ChaChaPoly_SHA256` end-to-end encryption and `StreamMux` for pairing, API, and streaming traffic. Added `moshi-relay://` quick import in Mac phone settings.
- Added Phase 3 H.264 simulator streaming over the relay. The Mac drops AVCC frames before encryption when the send queue backs up, and iOS supports native Picture-in-Picture (PiP).
- Integrated the iOS client into the monorepo under `ios/`.
- Added AI-generated Daily Chat titles for API providers and isolated CLI chats, plus Antigravity transcript support for terminal chats.

### Changed

- Moved terminal chat mode controls into Settings and matched chat to the active terminal transcript.

### Fixed

- Kept disconnect and QR rescan available on iOS while a stale connection refresh is pending.
- Fixed macOS `node-pty` packaging by stripping debug paths from rebuilt native binaries in the `after-pack` hook before the package audit.

## [0.14.0] - 2026-12-05

### Added

- Added the native Rust `moshi-daemon` (`alacritty_terminal 0.26.0`) as the default local macOS terminal daemon with Hardened Runtime inner signing, atomic materialized host binaries, automatic Node fallback on launch failure, and seamless live-PTY survival across app upgrades.
- Added binary stream v2 (`stream.binary.v2` with `ATTACH_BARRIER` and `CREDIT_ACK` frames) and per-connection `TerminalScreenSource` to drop redundant Main-process headless xterm mirrors on capable daemons.
- Added schema 2 remote-daemon bundles with static Linux musl `moshi-daemon` binaries (x64 and arm64, ~1.5 MiB each), immutable `installId` hashing, per-endpoint `BridgeSpec`, half-close SSH bridging, and dual-engine rollout (`MOSHI_REMOTE_DAEMON_ENGINE=rust|node`).
- Added Windows Rust daemon support with Named Pipe minimal-privilege DACL and owner-SID verification, deadlock-free ConPTY I/O with Job Object lifecycle management, PE CUI verification probes, and separated x64/arm64 release channels.
- Added WP-00 package, memory (`vmmap`/`proc_pid_rusage`), and Chromium 120 Hz `PipelineReporter` benchmarking tools, plus cross-engine daemon diagnostics in Settings.

### Changed

- Reduced macOS `.app` bundle size by ~44% (~919 MiB to ~511 MiB) and `app.asar` by ~69% by excluding unused platform Claude binaries, moving 12 renderer-only packages to `devDependencies`, removing unused `@xterm/addon-web-links`, and hardening `after-pack` dependency probes.
- Upgraded terminal delivery and rendering fluency with a controlled small-packet fast path, synchronous `useLayoutEffect` activation fit, targeted per-subscriber terminal IPC with `min(acked)` flow control, layered viewport ANSI cold restore with paged DOM history, WebGL hidden-surface pixel budgets, and lazy-loaded Monaco chunks.
- Added cooperative 120-second idle exit, single-transaction SQLite cursor persistence, and streaming multi-member gzip processing to the Knowledge worker.

### Fixed

- Fixed xterm viewport teardown crashes after hidden-tab parking unmount, scheduler credit starvation and stuck recovery draining on silent subscribers, high-throughput restore livelocks, Rust authoritative screen spacing/truncation, oversized OSC 7 stream disconnects, and local macOS/Windows packaging script gaps.

## [0.13.0] - 2026-12-05

### Added

- Added a dual-pane sidebar with a collapsible Activity Rail and a dedicated Daily Chat section above Bot and Projects.
- Added the Daily Chat workspace with independent transcript storage, support for Codex, Claude, Gemini CLI, Antigravity (`agy`), OpenCode, DeepSeek, OpenAI, Gemini API, and Custom APIs, an inline reasoning effort slider, mid-conversation model and effort switching, and previewed handoff into project workspaces.
- Added an opt-in Workspace Board view and stale empty worktree folding.
- Added local nightly, upgrade/downgrade, pipeline, and GUI autotest suites and expanded V8 test coverage.

### Changed

- Unified sidebar collapse controls, compact titlebar search, section header styling, and ChatGPT-style Daily Chat headers and composers.
- Defaulted newly created plain terminal sessions to the current directory.

### Fixed

- Retained the patched macOS `node-pty` native build in packaged apps and enforced packaged PTY leak verification in `after-pack` to eliminate `/dev/ptmx` descriptor exhaustion.
- Fixed terminal wrapped links, OSC 8 routing, IME composition layout, snapshot grid preservation, WebGL font atlas rebuilds, unknown-state deadlocks, and sidebar refresh races.

## [0.12.6] - 2026-12-03

### Added

- Added unified three-OS (macOS, Linux, Windows) packaging, CI gates, package audits, and dependency checks.
- Added contribution guidelines, a security policy, a code of conduct, an example environment file, and bilingual user guides.

### Changed

- Rewrote the changelog and moved release notes into an English-language [release notes archive](docs/releases/README.md).
- Hardened runtime security and cross-platform support across worktree management, local HTML previews, path normalization, and packaged artifacts (excluding third-party tests, source maps, and local `node-pty` builds).
- Propagated mid-flight Bot settings changes and Autopilot worktree bindings cleanly across active runs and queued follow-ups.

### Fixed

- Fixed Bot read-only enforcement and false error markers on read-only `gh` commands under Claude Code by correcting double-quoted regex `$` anchors, enforcing GET-only `gh api` flags, filtering Claude read-only sandbox `cwd-*` stderr noise, and blocking read-only MCP and legacy tmux writes.
- Preserved optimistic BotMemory snapshots and fixed schedule enable, `retryLimit`, and cancelled-state reconciliation.
- Resolved macOS, Ubuntu, and Windows CI test failures and configured `.gitleaks.toml` for synthetic secret test fixtures.

## [0.12.5] - 2026-12-02

### Fixed

- Restored dragging the Code panel out into a standalone system window from docked and floating states by prioritizing outside-window release over edge snapping.
- Scoped standalone Code popout windows per session (`ownerScopeKey`) to prevent cross-session Monaco editor unmounting and restore the original dock side on return.
- Hardened standalone window placement within display work areas, lifecycle cleanup on load failure, and draggable titlebar bounds.

## [0.12.4] - 2026-12-02

### Changed

- Parallelized Linux daemon builds, macOS type checks, and unit tests. Cached toolchain and Electron downloads while retaining compatibility, startup, and checksum checks.

### Fixed

- Published macOS packages and update metadata in a single step to prevent duplicate GitHub release drafts.

## [0.12.3] - 2026-12-02

### Fixed

- Restored Antigravity Bot runs by using streaming JSON over standard input. Reported the actual exit code when the CLI exits before reading the request.

## [0.12.2] - 2026-12-01

### Changed

- Reused compatible remote terminal daemons across app upgrades while they own active sessions. The new daemon takes over when the old one is idle and a new terminal starts.

## [0.12.1] - 2026-12-01

### Changed

- Reused the active, protocol-compatible local terminal daemon during upgrades. Kept unattached sessions on one sidebar row each.

### Fixed

- Prevented duplicate terminals and Agent resumes by verifying daemon exit and session ownership before restoring sessions.

## [0.12.0] - 2026-12-01

### Added

- Added a keyboard-accessible terminal context menu and synchronized full-screen output for history replay.
- Added a unified Bot model catalog, durable message queues, a template gallery, a combined automation view, and live subagent status.
- Added GitLab merge request and failed CI log review in the Workbench, plus verified edit, PR, and CI evidence on chat turns.
- Added update download pause, resume, and stop controls and provider cache hit statistics.

### Changed

- Saved drafts, pasted images, and failed sends independently for each session.

### Fixed

- Preserved terminal selection through mouse tracking, link drags, and redraws. Corrected stale chat search results and message navigation.

## [0.11.2] - 2026-11-30

### Added

- Opened terminal links and local or remote HTML and Markdown previews in the session sidebar.
- Added new-session draft restoration, independent sidebar ordering, stacked commit review, and a shared tooltip layer.

### Changed

- Refreshed Agent status from daemon events and scheduled fallback polling per host.

### Fixed

- Aligned wide characters and selections across terminal renderers, isolated previews by session, and corrected stale Agent status and missing icons.

### Security

- Protected loopback HTML previews with scoped tokens, symlink safeguards, and resource limits.

## [0.11.1] - 2026-11-28

### Added

- Added direct binary iOS Simulator streaming and low-latency touch input for compatible mobile clients. Kept the earlier preview endpoints for existing clients.

### Fixed

- Raised the macOS release build heap limit for the Monaco bundle.

## [0.11.0] - 2026-11-28

### Added

- Added the Monaco-based Code Workbench for local and SSH projects with language servers, Git Graph, hunk-level Git operations, docking, and inline AI edits.
- Added persistent inline review comments in source and diffs, a PR panel, and direct navigation from Activity to the session diff.
- Made voice input available as a configurable plugin.

### Fixed

- Corrected diff baselines for partially staged files, trailing-line comment placement, and detached window delivery acknowledgments.

### Security

- Denied embedded clipboard reads by default, checked source before applying AI edits, and scoped review comments to their host and repository.

## [0.10.1] - 2026-11-27

### Added

- Added live Antigravity terminal status through local and remote lifecycle hooks.

### Changed

- Separated app network proxy settings from AI proxy settings. The AI proxy falls back to the app proxy when unset.

### Fixed

- Avoided private GitHub update stalls by using a full download in that mode.

## [0.10.0] - 2026-11-27

### Added

- Introduced Workspace Board with column layout controls, session status, and worktree lifecycle actions.
- Expanded structured ACP chat to 23 Agents and added separate managed provider accounts, app-wide proxy settings, and live quota and usage views.
- Added GitLab CLI detection, dedicated Bot settings, and new terminal and editor appearance options.

### Changed

- Moved Skin Studio into the built-in plugin catalog and preserved managed accounts across session recovery and terminal continuation.

### Fixed

- Prevented first-message ACP permission deadlocks and improved process cleanup and ordered history replay on reconnect.

## [0.9.6] - 2026-11-26

### Changed

- Ran the macOS terminal daemon from its own signed host to keep it independent of desktop app replacement.
- Reduced bundled Electron locales to English, Simplified Chinese, and Traditional Chinese.

### Fixed

- Corrected private GitHub update channel handling and prevented the installer from mistaking the daemon for the GUI process.

## [0.9.5] - 2026-11-26

### Fixed

- Corrected the Keychain reference used for private GitHub update tokens and kept installation errors visible until the app quits.

## [0.9.4] - 2026-11-26

### Added

- Added signed and notarized macOS automatic updates with stable and beta channels and active-task checks before installation.
- Introduced Autopilot IDE worktree isolation, forge integrations, CLI controls, and execution guardrails.
- Added multi-Agent status and quotas, native folder selection, and image paste when creating a session.

### Fixed

- Prevented text loss caused by shared WebGL atlas resets and resolved session removal and startup races.

### Security

- Stored private GitHub update tokens in macOS Keychain.

## [0.9.4-beta.1] - 2026-11-25

### Changed

- The beta tag points to the v0.9.3 commit and contains the same session deletion change.

## [0.9.3] - 2026-11-25

### Changed

- Made sidebar deletion end the underlying session after confirmation and clean up related connections, task links, and terminal tabs.

## [0.9.2] - 2026-11-25

### Fixed

- Filtered inherited Agent and color environment variables when launching terminals. Kept explicit session and login shell settings.

## [0.9.1] - 2026-11-25

Historical record without a public tag. This comparison uses the v0.9.1 commit.

### Added

- Reorganized settings for Agent defaults, model selection, Bots, and connectors. Expanded floating workspaces with terminal, browser, and Markdown tabs and splits.
- Added daemon Agent status reports and configurable Activity and Dock notifications.

### Changed

- Set the default repository polling interval to five minutes and kept access requests visible until resolved.

### Fixed

- Preserved packaged PTY helper paths and verified terminal launches during packaging. Improved daemon recovery and ended-session handling.

### Security

- Moved MCP tokens to Keychain with read-only access by default, added provider-specific webhook verification, and tightened Codex hook ownership checks.

## [0.9.0] - 2026-11-23

### Added

- Added a project-oriented sidebar, session tabs, a new-session page, and full-window settings.
- Added structured Claude Code and Codex chats on local and SSH hosts, with a chat view for supported terminal sessions.
- Added cross-host conversation search, session usage statistics, Git actions, and worktree cleanup with a preview of data at risk.
- Added remote Linux terminal daemon deployment over SSH, plugin support, and a Knowledge Base with transcript redaction and a review queue.

## [0.8.7] - 2026-11-01

### Added

- Sent images to Bots from mobile and linked multiple board tasks to a Bot in separate threads.

### Fixed

- Limited fallback Agent transcript reads to records reliably matched to the active Agent and paged by complete records.
- Improved image memory use, Bot workspace relocation, and feedback when launching an Agent stalls.

## [0.8.6] - 2026-11-01

### Added

- Detected supported Agents already running before hook installation so Bots and mobile clients could read their conversation history.

## [0.8.5] - 2026-11-01

### Added

- Let Bots read linked Claude Code and Codex conversation records and showed a clear explanation for shell sessions without an Agent transcript.

## [0.8.4] - 2026-11-01

### Fixed

- Resized oversized pasted images to fit terminal and Bot chat limits and retained JPEG encoding when possible.

## [0.8.3] - 2026-10-31

### Added

- Enabled Bot management and responses to Bot cards from mobile.

### Fixed

- Returned from task threads to the correct Bot conversation.

## [0.8.2] - 2026-10-31

### Changed

- Consolidated the terminal skin setting in Skin Studio.

### Fixed

- Improved sidebar alignment and narrow board layout. Standardized swipe behavior on Bot rows.

## [0.8.1] - 2026-10-31

### Added

- Added a sidebar task list, custom Bot avatars, and swipe or context menu actions for Bots.
- Extended back and forward navigation to Bot conversations and switches between Bots and terminals.

## [0.8.0] - 2026-10-31

### Added

- Added one-step deployment and app supervision for the local voice stack, including Qwen, LiveKit, Whisper, and Ollama.
- Added Bot notebooks, dispatch rules, parallel worktree attempts, and a Run Center for finding and managing active runs.
- Added WebGL rendering for foreground terminals with a DOM fallback.

### Changed

- Reduced default terminal scrollback to 10,000 lines and improved full-screen terminal rendering and long Bot conversation performance.

### Fixed

- Isolated voiceprints by app profile and stopped supervised voice processes when the app exits.

## [0.7.0] - 2026-10-17

### Added

- Added local Bot mode with conversations, queued messages, executions, and approvals persisted in SQLite.
- Linked local or remote tmux Agent sessions to chats and displayed live execution and tool status.
- Added Bot and group management, task and board column assignment, model and reasoning selections, access modes, and Agent hooks.
- Added takeover recovery, independent review, run limits, and sleep protection.

## [0.5.7] - 2026-10-16

### Added

- Added clipboard image forwarding to remote terminal sessions.

### Fixed

- Stopped macOS PTY leaks and repeated terminal restart attempts.

## [0.5.6] - 2026-10-16

### Added

- Kept previously displayed full-screen pages available for history review and copying during the current connection.

### Fixed

- Kept multi-click selection local, restored wheel navigation in full-screen Codex, and supported copying selections across pages.

## [0.5.5] - 2026-10-14

### Fixed

- Bundled missing LiveKit runtime dependencies and verified the SDK loads from the packaged app.

## [0.5.4] - 2026-10-14

### Changed

- Opened Markdown files in preview by default, including restored Workbench tabs, with an option to view source.
- Improved voice discussions that read terminal state, open files, or run commands.

### Fixed

- Restored branch selection in the remote Git sidebar.
- Fixed sends after switching between voice and text, stuck queue entries, and seasonal particles clustering around the pointer.

## [0.5.3] - 2026-10-09

### Fixed

- Exposed linked terminal state to subscription voice and tracked the active tmux project directory during a discussion.

## [0.5.2] - 2026-10-09

### Fixed

- Refreshed linked terminal context before sending voice discussion requests.

## [0.5.1] - 2026-10-05

### Added

- Added Codex subscription voice selection to the discussion sidebar.

### Fixed

- Corrected timeouts for queued voice messages and bound each discussion to its session.

## [0.5.0] - 2026-10-02

### Added

- Added a discussion sidebar with shared voice and text history, queued sends, and Ollama, Codex, and Claude backends.
- Added Codex subscription voice, model and reasoning settings, and support for project context and confirmed Agent actions.
- Added local LiveKit calls, Whisper transcription, Qwen speech, customizable voice settings, and optional voiceprint filtering. The call stack runs as a separate local service.

### Changed

- Standardized voiceprint storage and retained the previous app bundle during installation.

## [0.4.1] - 2026-10-02

### Added

- Made Workbench paths selectable and added a double-click action to copy the full path.

### Fixed

- Kept the selected task card legible in focus mode when a skin is active.

## [0.4.0] - 2026-10-01

### Added

- Added Skin Studio with original scenes, seasonal particles, local images, cropping, accent colors, and live previews.
- Added size-limited GIF, animated WebP, and APNG backgrounds with pause, reduced-motion, and visibility controls.
- Added versioned, data-only skin import and export and an optional terminal setting that applies the skin while preserving terminal fonts and ANSI colors.
- Added a standalone appearance preview and a sample terminal preview within Skin Studio.

### Changed

- Coalesced terminal resizes and suppressed duplicate size updates on activation and appearance changes.
- Prompted for a full development app restart when the running background process lacks support for a newly previewed effect.

### Fixed

- Hid collapsed delete controls on translucent host and session cards.
- Preserved dark shell background transparency while retaining terminal selections, cursor visibility, and full-screen content.

## [0.3.4] - 2026-10-01

### Added

- Added a collapsible task board toolbar and focus mode for the selected task.

## [0.3.3] - 2026-10-01

### Fixed

- Parsed tmux session lists correctly when SSH login output was mixed into the response.

## [0.3.2] - 2026-09-24

### Fixed

- Kept terminal text selected when mouse tracking was enabled and copied multiline selections to the local clipboard.
- Reused existing macOS icons to avoid redundant conversion failures during packaging.

## [0.3.1] - 2026-09-23

### Added

- Added hover controls to jump up or down the session sidebar and direct terminal drag selection in tmux mouse mode.

### Fixed

- Prevented unsupported wheel events from replaying shell input. Kept normal terminal scrollback and applications with mouse support working.
- Restored executable permissions on the development PTY helper before launch.

## [0.3.0] - 2026-09-22

### Added

- Added a host-scoped Workbench with a remote Explorer, streaming SSH transfers, Markdown viewing, and VS Code Remote - SSH integration.
- Added read-only Git views for branches, changes, diffs, graphs, and commit details.
- Added editor splits, document stacks, and persistent per-host tool sidebar layouts.

### Security

- Used temporary files for transfers, rejected symlinks, prevented overwrites, and kept credentials in macOS Keychain.

## [0.2.6] - 2026-09-22

### Added

- Added terminal themes with live previews and independent font family and size controls. Missing fonts fall back to the system monospace font.

### Fixed

- Kept terminal and input composition backgrounds in sync and preserved PTY helper execution permissions in packaged builds.

## [0.2.5] - 2026-09-17

### Added

- Added host context menu actions for connecting, disconnecting, and editing. Persisted manual disconnects and retained Keychain credentials when editing host settings.

### Changed

- Reorganized task cards and the task details panel.

## [0.2.4] - 2026-09-15

### Added

- Added persistent task ordering, a draggable terminal scrollbar, and support for opening or copying wrapped HTTP and HTTPS links.

### Changed

- Accepted Unicode letters in tmux session names while rejecting unsafe target delimiters.

### Fixed

- Enabled linked tasks in custom stages to open their terminals and corrected board scrolling and layout after switching displays.

## [0.2.3] - 2026-09-11

### Added

- Added inline subtasks and navigation between task cards and sessions.

### Fixed

- Stopped repeated reconnects after invalid SSH keys or missing tmux sessions and allowed manual retry.

## [0.2.2] - 2026-09-11

### Added

- Added host and session ordering, stage renaming, and manual task completion with completed tasks moving to the bottom of their stage.

### Changed

- Moved language settings into Settings and improved light mode, scrolling, and long task text layouts.

## [0.2.1] - 2026-09-10

### Added

- Added system, light, and dark appearances, isolated development data, safe HTTP and HTTPS links, and task-to-terminal navigation history.

### Fixed

- Corrected terminal restore, scrollback, long input, and duplicate input method submissions. Improved connection timeouts, Keychain fallback, Mosh reconnection, and tmux discovery.

## [0.2.0] - 2026-09-10

### Added

- Added a synchronized horizontal board scrollbar with keyboard and pointer controls and automatic scrolling during edge drags.

## [0.1.0] - 2026-09-10

### Added

- Released the initial Apple Silicon macOS app with multiple hosts, tmux routing, an integrated terminal, a task board, and completion notifications.

[Unreleased]: https://github.com/MisterRaindrop/ELO/compare/v0.25.0...HEAD
[0.25.0]: https://github.com/MisterRaindrop/ELO/compare/v0.24.1...v0.25.0
[0.24.1]: https://github.com/MisterRaindrop/ELO/compare/v0.24.0...v0.24.1
[0.24.0]: https://github.com/MisterRaindrop/ELO/compare/v0.23.0...v0.24.0
[0.23.0]: https://github.com/MisterRaindrop/ELO/compare/v0.22.2...v0.23.0
[0.22.2]: https://github.com/MisterRaindrop/ELO/compare/v0.22.1...v0.22.2
[0.22.1]: https://github.com/MisterRaindrop/ELO/compare/v0.22.0...v0.22.1
[0.22.0]: https://github.com/MisterRaindrop/ELO/compare/v0.21.3...v0.22.0
[0.21.3]: https://github.com/MisterRaindrop/ELO/compare/v0.21.2...v0.21.3
[0.21.2]: https://github.com/MisterRaindrop/ELO/compare/v0.21.1...v0.21.2
[0.21.1]: https://github.com/MisterRaindrop/ELO/compare/v0.21.0...v0.21.1
[0.21.0]: https://github.com/MisterRaindrop/ELO/compare/v0.20.0...v0.21.0
[0.20.0]: https://github.com/MisterRaindrop/ELO/compare/v0.19.0...v0.20.0
[0.19.0]: https://github.com/MisterRaindrop/ELO/compare/v0.18.0...v0.19.0
[0.18.0]: https://github.com/MisterRaindrop/ELO/compare/v0.17.0...v0.18.0
[0.17.0]: https://github.com/MisterRaindrop/ELO/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/MisterRaindrop/ELO/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/MisterRaindrop/ELO/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/MisterRaindrop/ELO/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/MisterRaindrop/ELO/compare/v0.12.6...v0.13.0
[0.12.6]: https://github.com/MisterRaindrop/ELO/compare/v0.12.5...v0.12.6
[0.12.5]: https://github.com/MisterRaindrop/ELO/compare/v0.12.4...v0.12.5
[0.12.4]: https://github.com/MisterRaindrop/ELO/compare/v0.12.3...v0.12.4
[0.12.3]: https://github.com/MisterRaindrop/ELO/compare/v0.12.2...v0.12.3
[0.12.2]: https://github.com/MisterRaindrop/ELO/compare/v0.12.1...v0.12.2
[0.12.1]: https://github.com/MisterRaindrop/ELO/compare/v0.12.0...v0.12.1
[0.12.0]: https://github.com/MisterRaindrop/ELO/compare/v0.11.2...v0.12.0
[0.11.2]: https://github.com/MisterRaindrop/ELO/compare/v0.11.1...v0.11.2
[0.11.1]: https://github.com/MisterRaindrop/ELO/compare/v0.11.0...v0.11.1
[0.11.0]: https://github.com/MisterRaindrop/ELO/compare/v0.10.1...v0.11.0
[0.10.1]: https://github.com/MisterRaindrop/ELO/compare/v0.10.0...v0.10.1
[0.10.0]: https://github.com/MisterRaindrop/ELO/compare/v0.9.6...v0.10.0
[0.9.6]: https://github.com/MisterRaindrop/ELO/compare/v0.9.5...v0.9.6
[0.9.5]: https://github.com/MisterRaindrop/ELO/compare/v0.9.4...v0.9.5
[0.9.4]: https://github.com/MisterRaindrop/ELO/compare/v0.9.3...v0.9.4
[0.9.4-beta.1]: https://github.com/MisterRaindrop/ELO/compare/v0.9.2...v0.9.4-beta.1
[0.9.3]: https://github.com/MisterRaindrop/ELO/compare/v0.9.2...v0.9.3
[0.9.2]: https://github.com/MisterRaindrop/ELO/compare/744914b6c454bdaea93bfee0e08c63c587c57980...v0.9.2
[0.9.1]: https://github.com/MisterRaindrop/ELO/compare/v0.9.0...744914b6c454bdaea93bfee0e08c63c587c57980
[0.9.0]: https://github.com/MisterRaindrop/ELO/compare/v0.8.7...v0.9.0
[0.8.7]: https://github.com/MisterRaindrop/ELO/compare/v0.8.6...v0.8.7
[0.8.6]: https://github.com/MisterRaindrop/ELO/compare/v0.8.5...v0.8.6
[0.8.5]: https://github.com/MisterRaindrop/ELO/compare/v0.8.4...v0.8.5
[0.8.4]: https://github.com/MisterRaindrop/ELO/compare/v0.8.3...v0.8.4
[0.8.3]: https://github.com/MisterRaindrop/ELO/compare/v0.8.2...v0.8.3
[0.8.2]: https://github.com/MisterRaindrop/ELO/compare/v0.8.1...v0.8.2
[0.8.1]: https://github.com/MisterRaindrop/ELO/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/MisterRaindrop/ELO/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/MisterRaindrop/ELO/compare/v0.5.7...v0.7.0
[0.5.7]: https://github.com/MisterRaindrop/ELO/compare/v0.5.6...v0.5.7
[0.5.6]: https://github.com/MisterRaindrop/ELO/compare/v0.5.5...v0.5.6
[0.5.5]: https://github.com/MisterRaindrop/ELO/compare/v0.5.4...v0.5.5
[0.5.4]: https://github.com/MisterRaindrop/ELO/compare/v0.5.3...v0.5.4
[0.5.3]: https://github.com/MisterRaindrop/ELO/compare/v0.5.2...v0.5.3
[0.5.2]: https://github.com/MisterRaindrop/ELO/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/MisterRaindrop/ELO/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/MisterRaindrop/ELO/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/MisterRaindrop/ELO/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/MisterRaindrop/ELO/compare/v0.3.4...v0.4.0
[0.3.4]: https://github.com/MisterRaindrop/ELO/compare/v0.3.3...v0.3.4
[0.3.3]: https://github.com/MisterRaindrop/ELO/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/MisterRaindrop/ELO/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/MisterRaindrop/ELO/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/MisterRaindrop/ELO/compare/v0.2.6...v0.3.0
[0.2.6]: https://github.com/MisterRaindrop/ELO/compare/v0.2.5...v0.2.6
[0.2.5]: https://github.com/MisterRaindrop/ELO/compare/v0.2.4...v0.2.5
[0.2.4]: https://github.com/MisterRaindrop/ELO/compare/v0.2.3...v0.2.4
[0.2.3]: https://github.com/MisterRaindrop/ELO/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/MisterRaindrop/ELO/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/MisterRaindrop/ELO/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/MisterRaindrop/ELO/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/MisterRaindrop/ELO/releases/tag/v0.1.0
