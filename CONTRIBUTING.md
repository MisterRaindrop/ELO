# Contributing to ELO

Read the [Code of Conduct](CODE_OF_CONDUCT.md) before participating. Report security vulnerabilities through the [private reporting process](SECURITY.md#reporting-a-vulnerability).

## Multi-Language Toolchain Matrix

Run the commands from the repository root unless the row specifies a different directory.

| Component | Toolchain | Build and test commands |
| --- | --- | --- |
| Desktop app and CLI | Node.js 24+, npm 10+, and Git. On Apple Silicon macOS, install the Xcode Command Line Tools and Python 3 for native npm modules. | `npm ci`, `npm run build`, `npm test`, `npm run check:docs` |
| [Rust daemon for local and remote sessions](crates/moshi-daemon/) | Rust 1.100.1 via rustup and [the workspace toolchain file](rust-toolchain.toml). Docker with `linux/amd64` and `linux/arm64` support is required for Linux bundles. Use QEMU for non-native targets. | `cargo build --workspace --locked`, `cargo fmt --all --check`, `rustup component add clippy`, `cargo clippy --workspace --all-targets --locked`, `cargo test --workspace --locked`. Bundle with `npm run build:local-daemon` on macOS or `npm run build:remote-daemon -- --release` for Linux SSH hosts. |
| [Self-hosted relay](services/moshi-relay/README.md) | Go 1.26 or Docker to build the service image. | From `services/moshi-relay`, run `go build ./...`, `go vet ./...`, and `go test ./...`. |
| [Qwen voice](services/qwen-voice/README.md) and [LiveKit voice](services/livekit-voice/README.md) | Python 3.11+ for contributor syntax checks. Full macOS packaging and local voice setup also use `uv` and `livekit-server`. The managed voice runtime pins Python 3.10 separately. | Syntax check with `find services/qwen-voice services/livekit-voice -name '*.py' -type f -exec python3 -m py_compile {} +`. Test Qwen with `python3 -m unittest discover -s services/qwen-voice` and LiveKit with `uv run --locked --directory services/livekit-voice python -m unittest discover`. |
| [iPhone companion](ios/README.md) | Xcode 16+ provides the Swift 6 toolchain. Use Xcode 26+ for the current app project, with XcodeGen, Python 3, and an iOS 18+ simulator runtime. | From `ios`, run `python3 scripts/prepare-ghostty.py`, `swift test --package-path Packages/MoshiCore`, and `xcodegen generate`. Use the simulator command below to build and test the app. |

Run the iPhone tests from `ios` with an installed simulator as the destination.

```sh
xcodebuild -project Moshi.xcodeproj -scheme Moshi \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro' \
  -only-testing:MoshiTests test
```

## Development environment

With nvm, run `nvm install` and `nvm use` to select the version in [`.nvmrc`](.nvmrc). For SSH integration, use a test host with OpenSSH and a POSIX shell. Install `tmux` there when testing tmux sessions.

From the repository root, install the locked dependencies, configure the commit hook, and start the desktop app.

```sh
npm ci
npm run hooks:install
npm run dev
```

The development app uses a separate profile. See [the environment example](.env.example) for optional voice, updater, and diagnostic settings.

## Testing

Run type checking, tests, the app build, and the documentation check before opening a pull request.

```sh
npm run typecheck
npm test
npm run build:app
npm run check:docs
```

Use `npm test -- path/to/file.test.ts` for a focused test run. For changes to the desktop UI, SSH, terminal, or voice, include relevant manual verification in the pull request. Note any checks you skipped and why.

## Branches and pull requests

1. Start from the current `main` on a topic branch. Use a fork if you lack write access to the repository.
2. Keep each pull request focused on one change. Submit it against `main` and link the relevant issue if there is one.
3. Write both the PR title and body entirely in English. Use Conventional Commits format for the title, with a maximum of 100 characters. In the body, describe the problem, the change, and the checks you ran. Include sanitized screenshots for visible UI changes when they help reviewers verify the result.
4. Address review feedback and make sure all required checks pass before asking for a merge.

## Commit messages

All contributor-authored commit messages must be entirely in English and follow [Conventional Commits 1.0.0](https://www.conventionalcommits.org/en/v1.0.0/). The subject must be 100 characters or fewer. Write any body and footers in English as well. Keep the local hook enabled. CI checks commit messages, PR titles, and PR descriptions.

```text
feat(terminal): restore the selected split on reconnect
fix(updater): keep download errors visible
docs(voice): document standalone LiveKit setup
```

## Release workflow

The [release workflow](.github/workflows/release.yml) signs and publishes builds from a protected version tag pointing to a commit on the default branch. In GitHub, configure a tag ruleset for `v*` that restricts who may create, update, and delete release tags. Configure the `release` environment with required reviewers and a matching tag restriction. Move the signing and notarization credentials into the environment and disable the legacy **Release macOS (arm64)** workflow. A manual run also uses the protected version tag as its ref.

Publishing defaults to the repository running the workflow. For an authorized mirror, set the Actions variable `MOSHI_RELEASE_REPO` to `owner/repo` and provide the environment's `RELEASE_GH_TOKEN` with access to that repository.

## Documentation and credentials

- Update the English and Simplified Chinese user documentation in the same PR when behavior or setup changes. Keep `README.md` and `README.zh-CN.md` in sync, along with corresponding pages under `docs/en/` and `docs/zh-CN/`.
- Write entries in `CHANGELOG.md` and `docs/releases/` in English. Put notable changes under `Unreleased` until the release is cut.
- Never commit passwords, tokens, private keys, signing certificates, local environment files, database exports, or private logs. Review staged changes and scrub fixtures, screenshots, and examples of secrets and private identifiers. Use obvious placeholders in examples.
- If you exposed a credential, revoke or rotate it promptly and contact the maintainers through the private reporting process.
