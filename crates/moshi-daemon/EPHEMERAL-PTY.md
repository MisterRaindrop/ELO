# Ephemeral PTY protocol

A normal daemon advertises `ephemeral.pty.v1` in the control hello. The six RPCs use the existing NDJSON request and response envelopes. They require one authenticated control socket.

## Launch and reconciliation

`ephemeral_create` accepts `executable`, `args`, `cwd`, `cols`, `rows`, `request_id`, and optional `env` and `askpass_secret`. The cwd must exist and dimensions range from 1 to 32767. The daemon passes the arguments to the executable as supplied and overlays `env` on its inherited environment. It defaults `TERM` to `xterm-256color`.

The successful RPC envelope has one of these payloads.

```json
{"status":"Spawned","id":"ephemeral-1","pid":1234,"active":true}
{"status":"SpawnFailedNotStarted","reason":"Could not start the PTY executable","os_code":2}
```

`SpawnFailedNotStarted` means the requested program never ran. The OS code is nullable. A process that starts and immediately exits still returns `Spawned` and produces an exit event. After a request timeout or transport failure, retry with the original `clientId` and `request_id` against the same daemon launch nonce. A retry returns the first outcome, even if the supplied executable or arguments change. `EINPROGRESS` means the original attempt is still resolving. Use a new request ID for a deliberate fallback launch.

`active` indicates whether the requesting control connection still owns the PTY. Reconnecting revokes the old lease. A replay can identify the old process, and its events are never replayed to the new connection. A daemon restart clears the ledger. Request IDs are 1–128 bytes. The daemon admits up to 64 concurrent launches and retains up to 65,536 outcomes for the life of the daemon. Saturation returns `EBUSY` or `ENOSPC` before spawning.

## Input, output, and teardown

| Method | Payload | Successful reply |
| --- | --- | --- |
| `ephemeral_write` | `{id, data, encoding?}` | `{accepted}` contains the byte count queued |
| `ephemeral_resize` | `{id, cols, rows}` | `{resized: true}` |
| `ephemeral_pause` | `{id}` | `{paused: true}` |
| `ephemeral_resume` | `{id}` | `{paused: false}` |
| `ephemeral_kill` | `{id}` | `{killed: true}` acknowledges teardown |

Input defaults to `utf8` and accepts `base64` for arbitrary bytes. Each request may submit up to 256 KiB. An input queue that cannot accept the write returns `EPTYINPUT`.

The owner reads events on the same socket as replies. Data may interleave with replies after the initial create response. A paused terminal stops reading output at the PTY, with at most one already-read frame in flight. The client should continue reading the control socket while paused. Kill and lease loss lift the pause so draining can finish. On Unix, a child that exits while paused releases its slot and sends an exit event, discarding unread output.

```json
{"type":"event","event":"ephemeral_data","sessionId":"ephemeral-1","encoding":"base64","data":"aGVsbG8="}
{"type":"event","event":"ephemeral_exit","sessionId":"ephemeral-1","code":23,"signal":null}
```

Exit follows the last output frame. `code` is nullable and `signal` is the Unix signal number when applicable. A Unix peer can half-close its sending direction and continue reading through the exit event. The daemon also tears down the process when the peer closes both directions.

## Askpass

When `askpass_secret` is present, the daemon puts a private endpoint address in `MOSHI_EPHEMERAL_ASKPASS_SOCK`. It serves one reader and expires after two minutes or when the terminal is torn down. The legacy `MOSHI_HUB_ASKPASS_SECRET` environment variable and caller-provided endpoint variables are filtered out.

On Unix the endpoint serves raw bytes until EOF. The daemon configures OpenSSH to invoke its bundled askpass helper, which reads the endpoint and prints the response followed by a newline. The socket and helper symlink live in a private temporary directory. On Windows the endpoint is a local user-restricted named pipe. It sends a little-endian four-byte length followed by the secret and waits for a one-byte acknowledgement. A Windows askpass executable can consume the pipe directly or delegate to `moshi-daemon ephemeral-askpass`. The daemon preserves the caller's Windows `SSH_ASKPASS` configuration.

Ephemeral sessions have no history, checkpoints, resume records, or hook registrations.
