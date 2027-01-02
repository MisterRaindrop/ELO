---
name: elo-nightly
description: Run ELO's whole test suite on this Mac, or read and explain the last nightly result. Use when asked to "run all tests", "how did last night go", "set up the nightly tests", or 「跑一遍测试」「昨晚怎么样」「夜间测试」「装上定时任务」.
---

# ELO nightly tests

The script decides what passed, not you. Run it, read its report, and explain it in the language of the person.

| They want | Run from the repository |
| --- | --- |
| Last night's result | `node scripts/autotest/nightly/nightly.mjs status` |
| Test the code in front of you | `node scripts/autotest/nightly/nightly.mjs run --here` |
| Only some suites | add `--only unit,gui`. `nightly.mjs` without a command lists them |
| Test the newest `main` as at night | `node scripts/autotest/nightly/nightly.mjs run` |
| Start or stop the timer | `install --dry-run`, then `install` or `uninstall` |

Rules:

- A whole run takes 20 minutes or more, and the GUI suite opens windows. Start it in the background and say so.
- `--here` rebuilds `out/` in this checkout. If ELO runs from it in development mode, use `run` without `--here`, or ask first.
- Quote the first line of the report as it is. "没跑成" is not a pass. Never call a run green when a suite did not run.
- `真问题` failed alone three times out of three. `多半是误报` passed alone three times: usually the Mac was busy. Look closer when the report says that it came back several times.
- Failures listed as `只告诉你，没有公开` may be security holes. Tell the person. Do not copy them into an issue, a pull request or a commit.
- Ask before you run `install`, `uninstall` or anything with `--act`. `--act` opens pull requests and issues in a public repository.
- Never merge. Never loosen the rules in `scripts/autotest` to make a run pass.

`scripts/autotest/nightly/README.md` explains how it works.
