---
name: moshi-cli
description: Control the active Moshi Autopilot IDE run through the standalone `moshi` CLI (`--json`) — inspect run status, spawn/wait governed sub-workers, raise blocking Decision Gates (`moshi ask`), run independent verification (`moshi verify`), record evidence-backed audit findings (`moshi finding add`), and drive the Embedded Browser (`moshi browser`).
---

# Moshi CLI (`moshi-cli`)

Use the `moshi` CLI whenever you are running inside a Moshi Autopilot run and need to coordinate with Moshi Core. Core injects your run-scoped credentials automatically via environment variables:

- `MOSHI_API_URL` — localhost HTTP control endpoint (or SSH reverse-tunnel endpoint for remote runs)
- `MOSHI_RUN_TOKEN` — per-run scoped bearer token (revoked when the run finishes)
- `MOSHI_RUN_ID` — active run ID
- `MOSHI_CLI_COMMAND` — command path to invoke the CLI (if `moshi` is not on `PATH`, run `$MOSHI_CLI_COMMAND`)

## Global Conventions

- Pass `--json` on any command when parsing output programmatically.
  - Success returns exit code `0` and stdout JSON: `{"ok":true,"result":...}`
  - Failure returns exit code `1` and stdout JSON: `{"ok":false,"error":"..."}`
- Without `--json`, commands print concise human-readable text to stdout and errors to stderr.
- Run `moshi --help` for full syntax or `moshi skills get moshi-cli` to print this guide.

## Commands

### 1. Inspect Run Status

```bash
moshi status --json
```

Use at the start of complex tasks or before spawning sub-workers to inspect your current run state, project path, worktree branch, remaining round/depth budgets, and active sub-workers.

### 2. Orchestrate Governed Sub-Workers

```bash
# Spawn a sub-worker (inherits governance, depth limits, and read-only rules)
moshi worker spawn \
  --prompt "Audit src/auth for token validation bugs and report exact file:line evidence" \
  --backend claude \
  --read-only \
  --json

# Spawn an isolated write-capable sub-worker in its own worktree
moshi worker spawn \
  --prompt "Implement unit tests for ForgeProvider" \
  --backend codex \
  --worktree \
  --json

# Block until the sub-worker finishes (optional timeout in seconds)
moshi worker wait <workerId> --timeout 300 --json
```

**When to use:**
- Parallelizing independent research, cross-checking with a different model backend (`--backend codex|claude|deepseek`), or delegating bounded subtasks.
- If your own run is read-only, you **must** pass `--read-only` (write-capable sub-workers are refused with HTTP 403).
- Always call `moshi worker wait <workerId>` to collect the sub-worker's structured result before concluding.

### 3. Raise a Blocking Decision Gate (`moshi ask`)

```bash
moshi ask \
  --title "Database migration strategy" \
  --question "Existing rows have nullable email. Should we backfill placeholder emails or keep the column nullable?" \
  --option "Keep nullable and validate only on new writes" \
  --option "Backfill placeholder emails in migration" \
  --json
```

Flags:
- `--title <text>` (required) — short notification title shown on Desktop and iPhone
- `--question <text>` (required) — concrete question with enough context to decide quickly
- `--option <text>` (repeatable) — recommended choices for one-tap answers
- `--no-custom` — disallow free-text answers (custom answers are allowed by default)

**When to use:**
- ONLY when genuinely blocked by an ambiguous product requirement, an irreversible tradeoff, or missing credentials/external access that you cannot safely decide on your own.
- Do **not** use `moshi ask` for routine implementation details, file edits, running tests, or plan-confirmation ceremony inside your isolated worktree — proceed autonomously for low-risk work.
- Never attempt hard-floor actions (`git push`, `git merge`, branch delete, release/deploy, production changes); Moshi's human-confirmed Ship Bar handles shipping after you finish.

### 4. Run Independent Verification (`moshi verify`)

```bash
# Run the project's configured verifyCommands (from .moshi/workspace.yaml / project settings)
moshi verify --json

# Or run specific verification commands through Core's referee runner
moshi verify --command "npm run typecheck" --command "npx vitest run" --json
```

**When to use:**
- Before finishing any code change, so you see the exact exit codes, durations, and logs from Core's independent verification runner.
- If a check fails, read the structured failure output, fix the root cause, and re-run `moshi verify --json` until `passed: true`.

### 5. Record Structured Findings (`moshi finding add`)

```bash
moshi finding add \
  --title "Constant-time comparison skipped for empty bearer token" \
  --severity high \
  --file "src/main/autopilot/ControlServer.ts" \
  --line 142 \
  --evidence "Passing 'Authorization: Bearer ' fell through to fallback lookup; reproduced with curl returning 200." \
  --reproduced \
  --json
```

Flags:
- `--title <text>` (required) — concise finding headline
- `--severity <high|medium|low>` (required)
- `--evidence <text>` (required) — concrete proof (command output, stack trace, code reference, or test case)
- `--file <path>` (optional) — repository-relative file path
- `--line <n>` (optional) — positive 1-based line number
- `--reproduced` (optional) — set **only** when you actually reproduced the issue via test, command, or runtime observation

**When to use:**
- During audit, code review, CI investigation, or patrol runs whenever you uncover a real, evidence-backed defect.
- Do **not** record speculative nits or unverified guesses: Moshi's Strict Evidence Gate uses recorded findings to decide whether an audit enters the Review Inbox or finishes quietly as `silent_done`.

### 6. Drive the Embedded Browser (`moshi browser`)

```bash
# Navigate the task's Embedded Browser to a local/forwarded preview URL
moshi browser open http://127.0.0.1:5173 --json

# Fetch captured DOM / computed CSS / Design Mode element context
moshi browser inspect --json

# Capture a screenshot of the current Embedded Browser view
moshi browser screenshot --json
```

**When to use:**
- Verifying UI changes visually, inspecting layout/computed styles, or retrieving a DOM element captured by the user in Design Mode.

## Quick Checklist Before Completing a Run

1. For write runs: ensure changes are minimal, clean, and `moshi verify --json` passes.
2. For audit/investigation runs: record every verified issue via `moshi finding add` with concrete `--evidence` and accurate `--reproduced` status.
3. For delegated work: ensure every spawned sub-worker was awaited via `moshi worker wait`.
4. Leave git commits, pushes, PRs, and merges to the user's Ship Bar unless explicitly instructed otherwise.
