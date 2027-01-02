# Nightly tests

[简体中文](README.zh-CN.md)

Runs every test of ELO on a Mac at night: unit, Rust, flows, the relay, the voice service and the iPhone
core library, and then real Linux hosts, an iPhone simulator, the desktop app and a virtual Mac. CI cannot run
the last four.

```bash
node scripts/autotest/nightly/nightly.mjs run --here          # test this checkout now
node scripts/autotest/nightly/nightly.mjs run --here --only unit,gui
node scripts/autotest/nightly/nightly.mjs status              # the last report
node scripts/autotest/nightly/nightly.mjs install --dry-run   # show the timer
node scripts/autotest/nightly/nightly.mjs install             # every night at 3, only test and report
node scripts/autotest/nightly/nightly.mjs install --act       # also open pull requests and issues
node scripts/autotest/nightly/nightly.mjs uninstall
```

`--here` rebuilds the checkout, so do not use it while ELO runs from there in development mode.

In Claude Code, Codex or Agy, ask "how did last night go?". The skill `elo-nightly` runs the same script.

## What happens at night

1. A copy of the repository in `~/Library/elo-nightly/checkout` moves to the newest `main` and is built. Your own
   checkout and the ELO app you use are not touched.
2. The suites run. What needs the same resources runs one after another.
3. Each failed file runs again three times, alone. Failing every time is a problem. Passing every time
   mostly means that the Mac was busy. The report lists it and says how often it came back.
4. With `--act`, Claude Code tries to repair each problem. It can read and edit files but run nothing.
5. At 9 a notification tells the result. A night that did not run says so.

## When a pull request is opened

The script checks all of this. The AI cannot overrule it, and a change to `scripts/autotest` is refused.

1. The test fails every time without the change.
2. It passes every time with it.
3. No test, fixture, snapshot or test setting changed, and the product does not check whether a test runs.
4. Every suite passes with the change.
5. Codex read the change and agrees.

Otherwise it becomes an issue that says which rule failed. At most 2 pull requests and 5 issues a night, and
nothing twice. A failure that may be a security hole is never published: it stays in the report on the Mac.
Only the owner merges.

## Needs

- A Mac that is plugged in, open and logged in. The timer keeps it awake while it works. To wake a
  sleeping Mac, set `sudo pmset repeat wakeorpoweron MTWRFSU 02:58:00`.
- What [the test lab](../../../tests/lab/README.md) needs: Docker, Xcode, XcodeGen, Rust, Go, and Claude Code
  and Codex.
- The timer keeps the proxy settings of the shell that runs `install`. If they change, run `install` again.
- For `--act`: `gh`, `claude` and `codex`, all logged in.

Results stay in `~/Library/elo-nightly/runs` for 30 runs: `report.md`, `run.json` and the logs.
