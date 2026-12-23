# ELO platform support

[Home](../../README.md) · [&#31616;&#20307;&#20013;&#25991;](../zh-CN/platforms.md)

## Desktop

| Platform | Release scope |
| --- | --- |
| macOS | Official signed and notarized arm64 DMG and ZIP for Apple Silicon on macOS 13 or later. Includes the local daemon, macOS Keychain integration, managed MLX voice, and the mobile bridge. |
| Linux | Experimental desktop support is tested in CI. Official desktop installer publishing is paused. Linux x64 and arm64 are supported as remote hosts. |
| Windows | Experimental desktop support is tested in CI. Official desktop installer publishing is paused. Native Windows remote hosts and WSL are outside the supported remote scope. |

Optional features can require additional tools or hardware.

## Remote hosts

| Connection | Requirements |
| --- | --- |
| SSH + tmux | OpenSSH, a POSIX shell, and tmux on a compatible host. Use tmux 3.0 or later for hooks. This path also works on a remote Mac with Remote Login enabled and tmux installed. |
| Managed Linux daemon (default) | Linux x64 or arm64 with glibc 2.28 or later and a `libstdc++` providing `GLIBCXX_3.4.25` or later. The bundle includes Node.js and the native PTY module. |
| Managed Linux daemon (opt-in Rust/musl) | Linux x64 or arm64. Launch ELO with `MOSHI_REMOTE_DAEMON_ENGINE=rust` to use the static Rust binary when bundled. This path does not require glibc, `libstdc++`, or Node.js on the host. |

For either managed engine, ELO deploys over SSH as the login user into a writable, executable location under `~/.moshi/daemon` by default. The installer uses standard tools such as `tar`, `gzip`, a SHA-256 checksum tool, and `setsid` or `nohup`. A host configured to terminate user processes on logout can interrupt persistence. The separate remote MCP relay prefers the Rust daemon when bundled. Mosh is optional for compatible SSH/tmux terminal connections and needs a client and a server on their respective hosts.

## Mobile

| Feature | Requirements |
| --- | --- |
| ELO iPhone companion | A compatible iPhone client on iOS 18 or later and a running, awake Mac. Pair in **Settings → Phone**. Use a shared Tailscale network for a direct connection or deploy a [self-hosted relay](../../services/moshi-relay/README.md) reachable by both devices. |
| iOS Simulator preview | Runs on the Mac with Xcode, a booted iOS Simulator, and compatible preview helpers. It uses a separate flow from iPhone pairing. |
| Android | No supported companion or pairing workflow. |

See [Getting started](getting-started.md) for setup and [Troubleshooting](troubleshooting.md) for connection recovery.
