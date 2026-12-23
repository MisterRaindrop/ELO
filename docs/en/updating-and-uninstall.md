# Updating and uninstalling ELO

[Home](../../README.md) · [&#31616;&#20307;&#20013;&#25991;](../zh-CN/updating-and-uninstall.md)

## Update the desktop app

In **Settings → Updates**, choose **Check for updates**. A packaged release installed in a writable application directory checks the GitHub Releases feed. The public repository feed is accessed anonymously. If you previously saved a private-repository token, use **Clear** to remove it from Keychain and return to public mode.

Downloads can start automatically in the background. **Pause** stops the transfer and keeps the last progress visible. **Resume download** starts a new full transfer from byte zero. **Stop** cancels and clears progress, while keeping the release available for another download. A completed package is checked before installation. Choose **Restart & update** when ready. The app may ask for confirmation if Bot work is active. Quitting by itself does not install the update.

If the updater is unavailable, download a fresh official DMG from [Releases](https://github.com/MisterRaindrop/ELO/releases), verify it as described in [Getting started](getting-started.md), quit ELO, and replace the app in **Applications**.

## Back up and restore

ELO keeps the release profile at `~/Library/Application Support/moshi-hub/` for compatibility with earlier installations. It holds `moshi-core.sqlite`, `moshi-autopilot.sqlite`, settings, and other files listed in [Privacy and security](privacy-and-security.md). Development and preview builds have separate profiles.

1. Save work in active sessions. For a consistent full-profile snapshot, quit the desktop app and stop any local daemon still writing history. If you only need the app databases, quit the desktop app before copying them.
2. Copy the entire profile to a protected location. Keep any SQLite `-wal` and `-shm` files with their matching database if they are present. Copy repositories, uncommitted worktrees, and remote data separately if they live outside the profile.
3. New versions run SQLite schema migrations when opening the profile. Keep the pre-upgrade snapshot before launching a new version. To roll back, quit the app and restore the matching snapshot with the older build. Restore the snapshot as a unit after moving the current profile aside. A profile copy does not move Keychain items or logins to another Mac. Re-enter credentials and pair the phone again if needed.

## Remove the app and keep your data

1. If this Mac should stop serving a phone, use **Settings → Phone → Revoke all phones**, then turn off the bridge. Remove the Mac connection from the phone as well. Turning off the bridge alone leaves pairing records in place.
2. Turn off the app's login item in macOS if enabled. Quit ELO with **Command–Q**. Closing the window can leave the app running. Quitting shuts down app-owned services such as Bot scheduling, the phone bridge, SSH connections, plugin workers, and managed voice processes. Local and remote terminal keepers can outlive the app. Finish their work before stopping them.
3. To stop a local daemon, quit all desktop instances using that profile. Identify the process by checking its PID record under the profile's `daemon/` directory against the live process command and runtime directory. Send that verified process `SIGTERM` and wait for it to exit. This ends its live terminal processes and gives the daemon time to flush history.
4. Move **ELO.app** (or **Moshi Hub.app** on older installs) to Trash. Keep the profile and its Keychain items for a later reinstall.

## Remove data and credentials

- If you only want to reclaim voice storage, stop managed voice and quit the app. Remove its `local-voice-stack/` and `qwen-voice/` directories for the downloaded environments and models. Separately remove `local-voice/` if you also want to erase the speaker profile and local voice assets. Preserve external services and shared model caches you still use.
- For a full cleanup, revoke phone access while the bridge is running, disconnect connectors, and clear saved credentials in Settings where available. Revoke external tokens at their issuer if they are being retired. In **Keychain Access**, locate the release profile's service `com.moshihub.credentials` and delete the items for this app. Review app-managed AI account profiles before deleting them. Shared SSH keys, Internet accounts, and provider CLI credentials may be used by other tools.
- After quitting the app and stopping the profile's daemon, move the release profile to Trash. Check `worktrees/` and back up any work you want before removing the profile. Emptying Trash makes the data harder to recover.
- For remote cleanup, switch the saved host to tmux or remove its entry and disconnect all clients using the managed daemon. Finish remote daemon sessions and back up any needed history. Log in as the SSH user and check the live daemon against the corresponding PID record and runtime path under `~/.moshi/daemon/run/`. Send `SIGTERM` to the verified process and wait for it to exit. Remove that profile's runtime directory. Remove the entire `~/.moshi/daemon` tree only after all ELO profiles using it have stopped and you no longer need their shared binaries or history. The tmux server, agent transcripts, and other directories under `~/.moshi/` are separate.
