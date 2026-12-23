# Privacy and security

[Home](../../README.md) · [&#31616;&#20307;&#20013;&#25991;](../zh-CN/privacy-and-security.md)

This policy applies to ELO open-source releases that have passed the privacy release gate. Earlier builds and development snapshots may use legacy provider integrations.

## Data on disk

ELO stores workspace data locally on the Mac and on the SSH hosts you connect. The official macOS release uses `~/Library/Application Support/moshi-hub/`, the Keychain service `com.moshihub.credentials`, and the remote path `~/.moshi/daemon` for compatibility with existing installations. Development and preview builds use separate profiles. Fork builds get a separate local profile and Keychain service, including forks whose only change is the configured update repository.

| Data | Location |
| --- | --- |
| Workspace and automation | `moshi-core.sqlite` and `moshi-autopilot.sqlite` hold workspace, task, Bot, connector, and automation records. Host metadata is in `hosts.json`. |
| Preferences and local assets | JSON files and Electron storage hold settings and window or UI state. The profile also holds `worktrees/`, Bot attachments and skills, and transfer caches. |
| Sessions and search | Local daemon state and terminal history are under `daemon/`. Session-search indexes are stored on the computer they index, in the profile locally or in `~/.moshi/search/` remotely. Agent CLIs may keep their own transcript files. |
| Plugins | Plugin data is under `plugins/<id>/`, with settings and state tracked in the profile. Knowledge base keeps the collected raw layer and a separate Git repository for the curated knowledge layer. |
| Voice | `voice-discussions.json` holds discussion data. Managed environments and model caches are under `local-voice-stack/` and `qwen-voice/`. Optional local assets and the speaker embedding are under `local-voice/`. |
| Mobile | The `mobile/` directory stores settings, TLS certificate material, and paired-device names, expiry times, and token hashes. `mobile-push.json` stores APNs registrations, including device tokens. |
| Credentials | ELO stores saved SSH passwords and key passphrases, connector credentials, app-managed API keys, and sensitive Agent launch environment values in macOS Keychain. This includes connection settings such as `DATABASE_URL` and URLs with embedded credentials under other variable names. ELO migrates existing plaintext values when it can save them to Keychain. Private key files and some provider CLI login data are managed by the SSH client or the provider. App-managed provider profile files are under `provider-accounts/`. |
| Managed remote daemon | The SSH user's `~/.moshi/daemon/` holds binaries, Unix socket credentials, logs, and terminal history. |

## Provider accounts and outbound connections

Install and sign in through the agent's own tools. For Claude integration, ELO includes the `@anthropic-ai/claude-agent-sdk` JavaScript protocol wrapper under Anthropic Commercial Terms; platform-specific native binaries are excluded from the package, and the Claude CLI is supplied separately by the user. Account lists and model catalogs use cached account status for both system and managed profiles. An explicit account status refresh can check local credential files and the presence of a Claude login item in macOS Keychain. Local usage summaries can read agent logs for the hosts you select.

Third-party credential-reading quota polling (Claude, Cursor, OpenCode Go, and Antigravity) is **disabled by default (opt-in)**. On a cold start and during background polling, ELO performs zero third-party macOS Keychain reads and zero private usage API calls unless you explicitly enable polling for that provider in Settings (or in `provider-accounts.json`). When enabled, the status bar checks quotas at startup, every five minutes, and when proxy settings change, and you can also refresh manually. Quota checks use each provider's own login. Credentials stay out of the usage data sent to the desktop and phone.

| Feature | When it contacts another service |
| --- | --- |
| SSH, Git, MCP, and agents | ELO connects to hosts, repositories, and tool servers you select or configure. Agents you launch can contact their own providers using their own login. |
| Claude quota | **Disabled by default (opt-in).** Only when explicitly enabled in Settings or `provider-accounts.json` (`claudeUsagePolling: true`), ELO reads the active profile's OAuth token from the environment, macOS Keychain, or `.credentials.json` to request usage from Anthropic. |
| Codex quota | ELO requests rate limits through the local `codex app-server` and falls back to local session logs. |
| Cursor quota | **Disabled by default (opt-in).** Only when explicitly enabled in Settings or `provider-accounts.json` (`cursorUsagePolling: true`), ELO uses the Cursor login in macOS Keychain, the CLI auth file, or the desktop database to request current billing period usage from Cursor. |
| OpenCode Go quota | **Disabled by default (opt-in).** Only when explicitly enabled in Settings or `provider-accounts.json` (`opencodeUsagePolling: true`), ELO checks the Go key in `OPENCODE_AUTH_CONTENT`, `auth.json`, the OpenCode database, or `OPENCODE_API_KEY` and queries OpenCode Go. |
| Antigravity quota | **Disabled by default (opt-in).** Only when explicitly enabled in Settings or `provider-accounts.json` (`antigravityUsagePolling: true`), ELO runs `agy -p /usage --output-format json` with a supported CLI. |
| Updates | The packaged app checks its configured GitHub Releases feed and can download updates in the background according to updater settings. |
| Bots and connectors | After you configure and enable a connector or schedule work, it can connect to the selected forge, chat, or webhook service and send data allowed by its settings. |
| Voice | Optional local voice setup downloads dependencies and models from package and model hosts. Selecting an external reply or speech service sends the inputs needed for that feature to the configured endpoint. |
| Phone | Direct pairing uses Tailscale. Relay mode connects both devices to a relay you configure, with end-to-end encryption between the phone and Mac. The relay can observe connection metadata such as addresses and traffic timing. APNs is described below. |

### Configure opt-in background quota polling

All third-party credential-reading quota polling defaults to `false` (off). To opt in or change individual providers, use **Settings** or edit `provider-accounts.json` while ELO is quit. For the official macOS release, the path is `~/Library/Application Support/moshi-hub/provider-accounts.json`.

In the existing `preferences` object, set any provider you want to poll to `true` (or back to `false` to disable it), keeping all other settings and accounts intact. This example shows the default off state for all four opt-in providers:

```json
{
  "version": 1,
  "preferences": {
    "claudeUsagePolling": false,
    "cursorUsagePolling": false,
    "opencodeUsagePolling": false,
    "antigravityUsagePolling": false
  }
}
```

Save the file and reopen ELO. With all four toggles unset or set to `false`, cold start and background polling perform no third-party Keychain reads and no private usage API requests. You can still trigger an explicit manual refresh when needed.

## Knowledge base

Choose which computers the Knowledge base plugin can collect from in **Settings → Knowledge base**. It redacts collected conversation text before writing the raw layer. Email addresses and private IP addresses are masked by default. The **Always redact** and **Never redact** lists let you adjust matching. Review material before sharing it, since redaction is rule-based and terminal history and provider transcripts have their own storage paths.

The **Knowledge Git repository** setting controls Git push. Leave it empty to keep the knowledge repository local. With a remote set, new knowledge-layer commits can push to it. Clearing the setting stops future pushes and leaves previously published copies on the remote. The collected raw layer lives outside that repository. A configured model may receive redacted text for summarization.

## Phone pairing and notifications

Use only a trusted phone for pairing. A paired phone can read workspace data and interact with supported sessions over the encrypted bridge. Revoke paired phones in **Settings → Phone** if access is no longer needed.

If the desktop has APNs configured and a compatible phone registers, the Mac sends notifications directly to Apple. The recipient's APNs device token and app topic accompany delivery. Payload fields depend on the notification type.

- Session alerts can include the session display name and a status message, plus session and host IDs and the Mac certificate fingerprint.
- **Needs you** alerts can include the Bot name or title, the card detail, badge count, notification category, and reference IDs for the card, approval, conversation, execution, task, host, or session.
- Live Activity updates carry status, state, timestamps, and a staleness hint. Background updates can carry badge counts, resolved card keys, and the Mac fingerprint.

Review what you put in session names and approval details if notifications may be displayed on a lock screen.

## Share a redacted diagnostic excerpt

Copy the relevant error, app version, macOS version, and reproduction steps into a text file. Some paths, including updater and agent launch errors, sanitize their messages. Review every excerpt or screenshot before sharing. Remove tokens, pairing links, private URLs and addresses, email addresses, usernames, project paths, and transcript or terminal content. Share only the lines needed to explain the problem.

For a suspected vulnerability, follow the private reporting process in the [security policy](../../SECURITY.md).
