# Test lab

End-to-end tests on real machines: several Linux hosts, a virtual Mac, an iPhone simulator, the real
relay and the real desktop app. Every connection between them can be cut, so the tests check what
people see when a network or a machine goes away.

These tests need Docker and Xcode, so they do not run in `npm test` or in CI. The
[nightly tests](../../scripts/autotest/nightly/README.md) run them on a Mac.

| Part        | What it really is                                                                                                                           |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux hosts | Containers with their own sshd: Ubuntu 24.04, AlmaLinux 8 (oldest supported glibc), Alpine (no glibc, no Python)                            |
| Mac host    | A macOS virtual machine, cloned for each run. Apple allows two running at once, and macOS cannot run in a Docker container on Apple silicon |
| Phone       | The ELO app in an iPhone simulator that only the lab uses                                                                                   |
| Relay       | The Go relay from this repository                                                                                                           |
| Desktop     | The built Electron app in a throwaway profile                                                                                               |
| Agent       | The Claude Code CLI installed on this Mac. Only the model behind it is scripted (`tests/harness/stand-in-model.ts`): no account, no cost    |
| Links       | `link.ts`, a TCP proxy that can cut a connection, swallow it silently or drop one direction                                                 |

## Run it

```bash
npm run lab:build          # remote daemon, desktop app, pairing helper
npm run lab:build-phone    # the iPhone app and its UI tests; needs XcodeGen and Python 3
npm run test:lab           # everything

npm run test:lab:hosts     # only the hosts, about a minute
npm run test:lab:phone     # only phone -> relay -> desktop -> host
```

The virtual Mac is optional. `npm run lab:mac` downloads macOS (about 19 GB) and prepares it once:

```bash
npm run lab:mac
npm run lab:build-mac-app  # the packaged app, signed ad hoc
npm run test:lab:mac       # a Mac as remote host, and the packaged app on a clean Mac
```

| Variable                                      | Effect                                     |
| --------------------------------------------- | ------------------------------------------ |
| `ELO_LAB_HOSTS=ubuntu,mac`                    | Only these hosts; the phone uses the first |
| `ELO_LAB_ARTIFACTS=dir`                       | Test another build of the remote daemon    |
| `ELO_LAB_KEEP=1`                              | Leave the simulator running after the test |
| `ELO_TEST_CLAUDE=path`, `ELO_TEST_CODEX=path` | Use this CLI instead of the one on `PATH`  |

What people do in the desktop app itself is tested without the lab, in `tests/nightly/L3-gui`: chat,
approvals, questions, queue, worktrees, commits and restarts (`agent-work`), and Bots that answer and
run scheduled tasks (`bot-work`). `tests/harness/shop.ts` opens the app for both. They need the built
app, Claude Code and Codex:

```bash
npm run build:app
npm run test:nightly:gui
```

## When something fails

- Phone: `.lab/phone/<test>/` has `xcodebuild.log` and `result.xcresult` with a screen recording.
  Look at the recording first. The log lists taps even when they hit nothing.
- Desktop: `test-results/gui/<profile>/` has a screenshot and `diagnostics.json`.
- A failed run prints the relay's log for that test.

## Add a test

- Hosts: add a case to `remote-hosts.ts`. It then runs on every kind of host and both daemon engines.
- Phone: add a method to `ios/MoshiUITests/LabJourneyUITests.swift` and a case to `journey.lab.test.ts`.
  Keep the Swift method synchronous: `continueAfterFailure = false` does not stop an `async` test, so
  it would keep tapping after the first failure.
- Check the effect on the host (a file, a process), not only the text on a screen.
