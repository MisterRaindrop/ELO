# Troubleshooting ELO

[Home](../../README.md) · [&#31616;&#20307;&#20013;&#25991;](../zh-CN/troubleshooting.md)

## SSH host key or connection errors

- Try the same host, user, port, and key in your system SSH client. For a new host, verify the presented fingerprint with its administrator before accepting it. ELO's SSH runner can accept new keys and rejects changed known keys.
- If the fingerprint changed, verify the replacement independently. After confirming the change, update the matching entry in your SSH client's known-hosts file and retest in **Settings → SSH hosts**. Keep host-key verification enabled.
- If SSH connects but the session fails, check the selected keeper. For tmux, verify that `tmux -V` runs in the remote login environment. For either managed daemon, check CPU architecture, available space, and write and execute permissions on the install location. For the default Node.js bundle, also check glibc and `libstdc++`. If the host lacks those libraries, use tmux or opt in to the bundled Rust/musl engine. Check whether the host stops user processes on logout. See [Platforms](platforms.md).

## Credential or Keychain errors

- Unlock your macOS login keychain and retry. Review the app identity in any macOS access prompt before allowing it. If the item is missing, edit the host or connector and save its credential again.
- If a private key or an SSH agent is in use, check the selected key path, file permissions, and that the agent has the required identity. A saved passphrase and the private key file are separate.
- If a provider CLI works in your shell but fails in the app, check which account and runtime environment ELO is using. Run detection or sign in again from the relevant settings. Local and remote CLI logins are managed on the machine where they run.

## Update errors

- Launch the installed app from a writable application directory. If you opened it from a disk image, quit and open the copy in **Applications**.
- Check GitHub reachability and the configured proxy. Clear any obsolete private-repository token for the public feed.
- Retry the update after an interrupted transfer. Resuming downloads the package from the beginning. If the download or verification keeps failing, get a fresh official DMG and verify it before replacing the app. See [Updating and uninstalling](updating-and-uninstall.md).

## Voice setup and model downloads

- Check the failed step and log directory in **Settings → Voice**. Allow room for both downloads and extracted environments. Check access to the package and model hosts. Use **Resume setup** after correcting the issue so finished steps can be reused.
- If Ollama or the optional reply model is the blocker, check whether a suitable local Ollama instance is already running. You can skip the default reply model and choose a different reply backend. For custom Whisper models, use a compatible local model directory or a model already in the inference cache.
- If the stack is ready but a call fails, check macOS microphone permission. For a manual stack, verify the Qwen endpoint, the running LiveKit worker, and the matching LiveKit URL and credentials. See [Getting started](getting-started.md).

## iPhone appears offline

- Open **Settings → Phone** on the Mac. Confirm the bridge is running, ELO is open, and the Mac is awake. For Tailscale direct, check that both devices are on the same Tailscale network. For self-hosted relay, use **Test connection** to verify the relay URL, certificate fingerprint, and Server Secret. Confirm the phone can reach the relay too. [Relay setup](../../services/moshi-relay/README.md).
- Try reconnecting from the phone with its existing pairing. A temporary disconnect can recover when the Mac and network become reachable again.
- If the pairing code expired, the device authorization expired or was revoked, or certificate replacement invalidated the old pairing, generate a fresh code on the Mac and pair again. Copy or scan the code only on a trusted device. Each code is single-use and expires after 10 minutes.

When sharing an error, prepare a [redacted diagnostic excerpt](privacy-and-security.md#share-a-redacted-diagnostic-excerpt).
