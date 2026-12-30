# elo-uplink

One executable implements the Linux and macOS remote service and the macOS
desktop helper. Each tunnel gets a new WebSocket pair and a new Noise IK session.
By default the host forwards only to the configured loopback SSH port.

## Remote account

Run `elo-uplink inspect` over an already trusted SSH connection. Feed one JSON
object to `elo-uplink init` on stdin and close stdin. The object has these fields.

| Field | Meaning |
| --- | --- |
| `relay_url` | HTTPS or WSS origin. Local development also accepts direct HTTP on loopback. |
| `space_id` | Relay Space identifier |
| `join_token` | One-time registration ticket. Optional when reusing a registered instance. |
| `ssh_loopback_port` | TCP port on 127.0.0.1, from 1 through 65535 |
| `initial_client_pub` | X25519 public key supplied over trusted SSH, standard Base64 |
| `fingerprint` | Optional SHA-256 digest of the exact leaf DER certificate, in hex |
| `ca_cert_path` | Optional PEM trust bundle on the remote host. The global `--ca-cert` option takes precedence. |
| `proxy_url` | Optional HTTP CONNECT or SOCKS5 proxy URL with percent-encoded user information |

Save the returned `host_id`, `host_pub` and `ssh_loopback_port` in the desktop
binding. The local files in `~/.config/elo-uplink` contain the installation
identity, host bearer secret, connection settings and grants. Before an owner
is pinned, the grant file `authorized_clients.json`
maps a Base64 client public key to a random grant ID. Use `authorize <key>`
and `revoke <key>` to manage grants. Reauthorization creates a new grant so
an old session stays revoked. `reset-identity` clears all local grants and
credentials. Run `init` again to register a fresh identity. The relay record
for the original machine remains intact.

`service install` stages this version, starts it and waits up to 15 seconds
for control readiness before promoting it. `service restart` starts the
current version. `service status` reports persistence, process state and the
last control status. `serve` runs in the foreground.

`up` and `service install` prefer a Linux systemd user manager and try to
enable lingering so the service can run after logout. On macOS with a logged-in
GUI session, they install a per-user launchd agent without requiring ELO.app.
The agent starts at login and logs to `~/.config/elo-uplink/launchd.log`.
`down` unloads the agent and removes its plist. If neither manager is
available, including on an SSH-only Mac with no GUI login, the process runs
detached and reports `ephemeral-nohup`. It will not start automatically after
a reboot.

For permanent authentication failures, identity conflicts or an uninitialized
host, foreground `serve` exits with code 78. The systemd unit suppresses
retries for this code. Under launchd, the agent logs the same diagnostic and
exits with code 0 to stop retries. Other failures still trigger a restart
with a two-second throttle.

## Owner-managed hosts

On an existing host, run `elo-uplink anchor-owner --stdin` through a trusted
connection. Supply one JSON object with `space_id`, `owner_pub` (the owner's
32-byte Ed25519 public key in standard Base64) and `root_epoch` (at least 1).
Repeating the same request succeeds. Changing the owner or decreasing the
epoch requires `--force`. The Space must always match. New `up --stdin`
tickets can include both owner fields. A later ticket cannot replace the pin.

`serve` reloads the pin without a restart. It stops accepting legacy grants
and fetches the signed device roster on startup, reconnect and
`roster_updated`. During initial migration, existing tunnels can finish the
anchor command before the first signed roster retires those sessions.
Subsequent updates close tunnels that lose their grant, host or target access.
A `core` grant alone cannot open SSH.

The host verifies the signature and version before saving `roster.json`.
`inspect` reports the cached roster version and number of clients in scope.
The managed block in `~/.ssh/authorized_keys` replaces the Space's initial
key and contains only eligible Mac keys. `down --remove-ssh-keys` removes
both formats for this Space. Revocation prevents future logins with a
removed managed key. Existing direct LAN SSH sessions remain open.

## Optional elo-core access

Register the host with `elo-uplink up --stdin --with-core` before starting
Core. On an initialized host, run `elo-uplink up --with-core`. Core reads the
registered `host_id` at startup. If the identity changes, restart Core to
pick up the new ID. You can also pass `--host-id <registered-id>` to
`elo serve service install` or `elo-core serve`. Update any explicit ID when
you re-register the host.

On first use, `--with-core` saves the absolute path to
`$XDG_RUNTIME_DIR/elo-core/mobile.sock` if the variable is nonempty, or
`~/.moshi/run/mobile.sock` otherwise. Later starts reuse that path even if
the service manager has a different environment. Use
`--with-core --core-uds <path>` to change it. The socket path can be up to
103 bytes on macOS or 107 bytes on Linux.

To persist the socket-only Core service, use the same socket path for both
commands. Core service installation requires a user systemd manager or a
macOS GUI login. Use a private socket directory (mode `0700`). Run these
commands from an existing workspace after registration and repeat `--root`
for additional workspaces.

```sh
elo-uplink up --with-core --core-uds "$HOME/.moshi/run/mobile.sock"
elo serve service install --uplink-uds "$HOME/.moshi/run/mobile.sock" --root "$PWD"
```

Registration advertises the enabled targets for discovery. Core requires
an owner-signed device grant covering this host and the `core` target.
Legacy grants only authorize SSH. After Noise IK selects Core and verifies
Ready, the host checks the Unix peer's effective UID, sends the signed
grant identity and scope in one binary preamble, then forwards bytes.
Changing the mobile scope closes existing Core connections for that grant.

## Desktop integration

Run the helper as a child of Main with a private socket path per profile.

```sh
elo-uplink daemon --profile production --config-dir "$USER_DATA" --socket "$SOCKET"
```

Main owns the checksummed `host-uplinks.json` in the profile's user data
directory. The helper reads its Space and bindings. The local binding is
the source of the pinned host key. The events stream only reports presence.

The enrollment owner provisions a macOS Keychain generic password with
service `elo-uplink` and account `<profile>:<spaceId>:<clientId>`. Its UTF-8
JSON value contains `relay_url`, `client_private` (32 bytes in Base64) and
`client_token`. The helper reads this item with interaction disabled.
`CredentialLocked`, `CredentialMissing` and `InteractionRequired` are
distinct failures. Enrollment and recovery stay with Main.

Each UDS connection accepts one UTF-8 JSON line up to 64 KiB. Requests use
`method`, optional `id` and `params`. Replies echo `id` and include `helperEpoch`,
`ok` and either `result` or `error`. Send the last observed `helperEpoch` to
reject a request after a helper restart. Poll `health` to check liveness.

```json
{"id":1,"method":"health"}
{"id":2,"method":"version"}
{"id":3,"method":"set_proxy_config","params":{"candidates":["PROXY proxy.example:3128","DIRECT"],"bypassSystemProxy":false}}
{"id":4,"method":"list_hosts"}
{"id":5,"method":"host_status","params":{"localHostId":"dev"}}
{"id":6,"method":"resolve_uplink_lease","params":{"localHostId":"dev","bindingRevision":1,"deadlineMs":30000}}
{"id":7,"method":"open_tunnel","params":{"host":"host_0123456789abcdef","deadline_ms":30000}}
```

After a successful `open_tunnel` reply the same connection carries raw bytes.
The `proxy --socket <path> --host <uplinkHostId> [--deadline-ms <ms>]`
command consumes that reply and forwards stdin and stdout. Only tunnel setup
uses the deadline. The default is 30 seconds with a 45 second maximum.

Both HTTPS and WSS use the same connector, system trust roots, optional
PEM bundle, optional certificate pin and proxy selection. PAC candidates may
also be URLs with credentials. The desktop keeps pushed proxy settings in
memory. HTTP Basic and SOCKS5 username/password are supported. Hosts without
native CA roots need an explicit CA or a trusted fingerprint.

## Tests

The TLS test uses the `openssl` executable to create a short-lived fixture.
The relay test uses in-memory WebSockets, a Unix socket pair and a loopback
listener. If sandbox policy denies binding, the SSH endpoint uses a bounded
Tokio duplex stream. Core tests use a Unix listener, falling back to a real
Unix socket pair when the sandbox denies binding. CLI tests run in temporary homes.

The two Linux release targets were built on Apple Silicon with the installed
Rust musl standard libraries, Clang's freestanding headers, LLVM ar and
rust-lld. The extra C flags apply only to ring's cross compilation.

```sh
export PATH="$HOME/.cargo/bin:$PATH"
export CC_aarch64_unknown_linux_musl=clang CC_x86_64_unknown_linux_musl=clang
export AR_aarch64_unknown_linux_musl=/opt/homebrew/opt/llvm/bin/llvm-ar
export AR_x86_64_unknown_linux_musl=/opt/homebrew/opt/llvm/bin/llvm-ar
export CFLAGS_aarch64_unknown_linux_musl="-ffreestanding -U__musl__"
export CFLAGS_x86_64_unknown_linux_musl="-ffreestanding -U__musl__ -nostdlibinc -DRING_CORE_NOSTDLIBINC=1"
export CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
export CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
cargo build --release --locked -p elo-uplink --target aarch64-unknown-linux-musl --target x86_64-unknown-linux-musl
```
