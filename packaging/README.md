# ELO distribution templates

The Homebrew Cask (`packaging/homebrew/elo.rb`) is published for ELO `v0.25.0` at [`MisterRaindrop/homebrew-tap`](https://github.com/MisterRaindrop/homebrew-tap) (`brew install --cask misterraindrop/tap/elo`). The Linux AppImage and Windows installer templates remain placeholders pending published desktop artifacts for those platforms.

| Definition | Target | Release artifact | Status |
| --- | --- | --- | --- |
| [Homebrew Cask](homebrew/elo.rb) | Apple Silicon, macOS 13+ | ELO-0.25.0-arm64.dmg | Live (`misterraindrop/tap/elo`) |
| [Nix](nix/flake.nix) | x86_64 Linux package | ELO-0.25.0-x64.AppImage | Template |
| [AUR](aur/PKGBUILD) | Arch Linux x86_64 | ELO-0.25.0-x64.AppImage | Template |
| [WinGet](winget/ELO.yaml) | Windows x64 | ELO-0.25.0-x64.exe | Template |

For each supported platform, check the asset name and URL against the release. Update the version and replace the SHA-256 at each REPLACE_ON_RELEASE marker with the digest of that exact asset. Compare it with the release checksum and exercise installation, launch, and uninstall on the target system before publishing to a registry.

For Homebrew, place the Cask in a tap and run `brew audit --cask elo`. For AUR, run `makepkg --verifysource`, build and install the package locally, then generate `.SRCINFO` with `makepkg --printsrcinfo`. For WinGet, run `winget validate --manifest ELO.yaml` on Windows. The Nix package uses `lib.fakeHash` pending a release digest, which can be set to the SRI SHA-256 of the published AppImage. [Homebrew Cask Cookbook](https://docs.brew.sh/Cask-Cookbook) · [Arch PKGBUILD reference](https://man.archlinux.org/man/core/pacman/PKGBUILD.5.en) · [WinGet manifest guide](https://learn.microsoft.com/en-us/windows/package-manager/package/manifest)

The Nix flake also provides a dev shell independent of the release assets. Run `nix develop path:./packaging/nix --no-write-lock-file` from the repository root with flakes enabled. The shell provides Node 24, Rust via rustup and the repository toolchain file, Go 1.26, and Python 3.12 on macOS and Linux. The [contributor Dev Container](../.devcontainer/devcontainer.json) provides the same language toolchains in a Linux environment.
