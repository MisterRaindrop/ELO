import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CoreDatabase } from "../../core/database";
import { evaluatePreflight, inspectGitWorkspaceState, type GitWorkspaceState } from "./preflight-runner";
import { ScheduleBreakerStore, type BreakerThresholds } from "./schedule-breaker-store";
import {
  DEFAULT_BACKEND_CAPABILITIES, computeModelSwitch, decideSessionTransition, evaluateQueuedFollow,
  formatRestartBackgroundNote, type QueuedFollowItem, type SessionConfig, type SessionRequest,
  type SessionSelectionCapabilities,
} from "./session-transition-policy";

const { codex, claude, acp } = DEFAULT_BACKEND_CAPABILITIES;
const session: SessionConfig = {
  provider: "codex", model: "first", effort: "auto", readOnly: false, principalId: "owner",
  sessionSlot: "workspace", hostId: "mac", cwd: "/repo", accountId: "personal", mcpGrantEpoch: 1,
};

function decide(change: Partial<SessionRequest>, capabilities: SessionSelectionCapabilities = codex) {
  return decideSessionTransition(session, { ...session, ...change }, capabilities);
}

describe("session transition policy", () => {
  it("retains the native fingerprint until a per-turn override is probed", () => {
    for (const backend of [codex, claude]) {
      expect(backend).toMatchObject({
        modelChange: "restart_resume", effortChange: "restart_resume", resume: "supported",
        enforcesReadOnly: true, images: true, warmPool: true, reportsContextUsage: false,
      });
    }
    expect(acp).toMatchObject({
      modelChange: "session_control", effortChange: "session_control", resume: "negotiated",
      enforcesReadOnly: false, images: false, warmPool: false, reportsContextUsage: false,
    });
  });

  it("isolates the initial turn, reuses a matching session and surfaces preamble deltas", () => {
    expect(decideSessionTransition(null, session, codex)).toEqual({ action: "evict_and_isolated_fresh", reasonCode: "NEW_SESSION" });
    expect(decide({})).toEqual({ action: "reuse", reasonCode: "UNCHANGED" });
    expect(decide({ effort: undefined, preambleRevision: "2" })).toEqual({ action: "reuse", reasonCode: "PREAMBLE_CHANGED" });
  });

  it("blocks terminal handoff and uncertain acceptance before selecting any new thread", () => {
    expect(decideSessionTransition({ ...session, inTerminal: true }, session, codex))
      .toEqual({ action: "reject", reasonCode: "SESSION_IN_TERMINAL" });
    expect(decideSessionTransition({ ...session, acceptanceState: "sent_unknown" }, { ...session, provider: "claude" }, claude))
      .toEqual({ action: "reconcile_required", reasonCode: "TURN_ACCEPTANCE_UNKNOWN" });
  });

  it.each([{ principalId: "other" }, { sessionSlot: "ext:other" }])("never hands off private history for %o", change => {
    expect(decide({ ...change, provider: "claude", cwd: "/other" }, claude))
      .toEqual({ action: "evict_and_isolated_fresh", reasonCode: "SECURITY_SCOPE_CHANGED" });
  });

  it.each([
    { provider: "claude" }, { hostId: "server" }, { accountId: "work" }, { cwd: "/elsewhere" },
    { continuationKey: "different" }, { location: "ssh" as const },
  ])("hands off within the same scope on %o", change => {
    expect(decide(change)).toEqual({ action: "evict_and_fresh_with_handoff", reasonCode: "CONTINUATION_CHANGED" });
  });

  it.each([
    { readOnly: true }, { autoMode: true }, { fullAccess: true }, { mcpGrantEpoch: 2 },
    { envVersion: 2 }, { returnFromTerminal: true },
  ])("requires cold resume on %o even with per-turn model selection", change => {
    expect(decide({ ...change, model: "second" }, { ...codex, modelChange: "per_turn" }))
      .toEqual({ action: "evict_and_resume", reasonCode: "RUNTIME_CHANGED" });
  });

  it("rejects unavailable targets, unenforceable read-only, unseen images and unsupported effort", () => {
    for (const result of [
      decide({ available: false }), decide({ readOnly: true }, acp), decide({ hasImages: true }, acp),
      decide({ hasImages: true, location: "ssh" }), decide({ effort: "high" }, { ...acp, effortChange: "unsupported" }),
      decide({ model: "second", effort: "high", supportedEfforts: ["low"] }),
      decideSessionTransition(null, { ...session, hasImages: true }, acp),
      decideSessionTransition(null, session, { ...codex, modelChange: "unsupported" }),
    ]) expect(result).toEqual({ action: "reject", reasonCode: "BACKEND_CAPABILITY_UNSUPPORTED" });
    expect(decide({ hasImages: true }, claude).action).toBe("reuse");
  });

  it.each([
    ["per_turn", "apply_on_next_turn"], ["session_control", "switch_model_in_session"],
    ["restart_resume", "evict_and_resume"], ["unsupported", "reject"],
  ] as const)("negotiates both model and effort for %s", (mode, action) => {
    expect(decide({ model: "second" }, { ...codex, modelChange: mode }).action).toBe(action);
    expect(decide({ effort: "high" }, { ...claude, effortChange: mode }).action).toBe(action);
    expect(decideSessionTransition({ ...session, effort: "high" }, session, { ...codex, effortChange: mode }).action).toBe(action);
  });

  it("uses the most restrictive requirement of simultaneous changes", () => {
    const both = { model: "second", effort: "high" } as const;
    expect(decide(both, { ...codex, modelChange: "session_control", effortChange: "per_turn" }).action).toBe("switch_model_in_session");
    expect(decide(both, { ...codex, modelChange: "per_turn" }).action).toBe("evict_and_resume");
    expect(decide({ ...both, fullAccess: true }, acp).action).toBe("evict_and_resume");
    expect(decide({ effort: "high" }, acp).action).toBe("switch_model_in_session");
    expect(decide({ model: "second" }, acp).action).toBe("switch_model_in_session");
    expect(decide(both, { ...codex, resume: "unsupported" }))
      .toEqual({ action: "evict_and_fresh_with_handoff", reasonCode: "RESUME_UNSUPPORTED" });
  });
});

describe("queued delivery", () => {
  const queued = { enqueuedConfig: session };
  const next: SessionConfig = { ...session, model: "second", effort: "high", readOnly: true };

  it("follows default model and effort and tightens access without modifying the FIFO snapshot", () => {
    expect(evaluateQueuedFollow(queued, next, codex)).toEqual({ action: "follow", config: next });
    expect(queued.enqueuedConfig).toMatchObject({ model: "first", effort: "auto", readOnly: false });
    expect(evaluateQueuedFollow({ ...queued, text: "/modeling" }, next, codex).action).toBe("follow");
  });

  it.each([
    { text: "/new" }, { text: "  /model second" }, { controlKind: "slash_new" }, { controlKind: "slash_model" },
    { controlKind: "approval_reply" }, { controlKind: "answer" }, { replyToExecutionId: "answer" },
    { attachments: [{ kind: "task" }] }, { attachments: [{ kind: "stage" }] },
  ] satisfies Partial<QueuedFollowItem>[])("preserves selection and applies a read-only downgrade to %o", item => {
    expect(evaluateQueuedFollow({ ...queued, ...item }, next, codex))
      .toMatchObject({ action: "preserve", config: { model: "first", effort: "auto", readOnly: true } });
  });

  it("preserves explicit provider, model, effort and read-only pins", () => {
    const explicitPin = { provider: "claude", model: "pinned", effort: "medium", readOnly: true } as const;
    expect(evaluateQueuedFollow({ ...queued, explicitPin }, { ...next, readOnly: false }, claude))
      .toMatchObject({ action: "preserve", config: explicitPin });
    expect(evaluateQueuedFollow({ ...queued, explicitPin: { readOnly: false } }, next, codex))
      .toMatchObject({ action: "preserve", config: { readOnly: true } });
  });

  it.each([
    [{ hostId: "server" }, "HOST_CHANGED"], [{ accountId: "work" }, "ACCOUNT_CHANGED"], [{ cwd: "/other" }, "CWD_CHANGED"],
    [{ principalId: "other" }, "SECURITY_SCOPE_CHANGED"], [{ sessionSlot: "other" }, "SECURITY_SCOPE_CHANGED"],
    [{ autoMode: true }, "PERMISSION_EXPANDED"], [{ fullAccess: true }, "PERMISSION_EXPANDED"], [{ mcpGrantEpoch: 2 }, "GRANT_CHANGED"],
    [{ continuationKey: "another-account-fingerprint" }, "CONTINUATION_CHANGED"], [{ envVersion: 3 }, "ENVIRONMENT_CHANGED"],
  ] as const)("pauses even pinned control items on %o", (patch, reason) => {
    const item = { ...queued, explicitPin: { model: "first" }, text: "/new" };
    expect(evaluateQueuedFollow(item, { ...session, ...patch }, codex)).toEqual({ action: "pause", reason });
  });

  it("never escalates read-only to writable or silently switches a default provider", () => {
    expect(evaluateQueuedFollow({ enqueuedConfig: next }, session, codex)).toEqual({ action: "pause", reason: "PERMISSION_EXPANDED" });
    expect(evaluateQueuedFollow(queued, { ...session, provider: "claude" }, claude)).toEqual({ action: "pause", reason: "PROVIDER_CHANGED" });
  });

  it("pauses undeliverable images, unknown delivery and unsupported selections", () => {
    const image: QueuedFollowItem = { ...queued, attachments: [{ kind: "image" }] };
    expect(evaluateQueuedFollow({ ...image, attachmentDeliveryState: "unknown" }, session, codex))
      .toEqual({ action: "pause", reason: "DELIVERY_UNCONFIRMED" });
    for (const decision of [
      evaluateQueuedFollow(image, session, acp),
      evaluateQueuedFollow({ ...queued, explicitPin: { readOnly: true } }, session, acp),
      evaluateQueuedFollow(queued, { ...session, effort: "high" }, { ...acp, effortChange: "unsupported" }),
      evaluateQueuedFollow(queued, next, { ...codex, modelChange: "unsupported" }),
      evaluateQueuedFollow({ ...image, enqueuedConfig: { ...session, location: "ssh" } }, { ...session, location: "ssh" }, codex),
    ]) expect(decision).toEqual({ action: "pause", reason: "BACKEND_CAPABILITY_UNSUPPORTED" });
  });
});

describe("timeline and restart context", () => {
  const previous = {
    turnId: "t1", effectiveProvider: "codex", effectiveModel: "first", effectiveEffort: "auto", acceptanceState: "completed",
  } as const;

  it("only projects effective values into the divider and skips unchanged, pending and repeated turns", () => {
    expect(computeModelSwitch(undefined, session)).toBeUndefined();
    expect(computeModelSwitch(previous, session)).toBeUndefined();
    expect(computeModelSwitch(previous, { ...previous, effectiveModel: "other" })).toBeUndefined();
    for (const acceptanceState of ["not_sent", "sent_unknown"] as const) {
      expect(computeModelSwitch(previous, { ...session, model: "other", acceptanceState })).toBeUndefined();
      expect(computeModelSwitch({ ...previous, acceptanceState }, { ...session, model: "other" })).toBeUndefined();
    }
    for (const change of [{ provider: "claude" }, { model: "second" }, { effort: "high" }] as const) {
      const from = { provider: "codex", model: "first", effort: "auto" };
      expect(computeModelSwitch(previous, { ...session, ...change, turnId: "t2" })).toStrictEqual({ from, to: { ...from, ...change } });
    }
  });

  it.each([
    ["confirmed_stopped", "已确认停止"], ["still_running", "仍在运行"], ["disconnected", "已失联"],
    ["unknown", "状态未知"], ["confirmed_completed", "已确认完成"], ["partial_external_side_effect", "外部副作用"],
  ] as const)("describes %s without inventing an exit", (status, description) => {
    const note = formatRestartBackgroundNote([{ label: "job-1", status }]);
    expect(note).toContain("job-1");
    expect(note).toContain(description);
    if (status !== "confirmed_stopped") expect(note).not.toContain("停止");
    expect(formatRestartBackgroundNote([])).toBe("");
  });
});

const dirs: string[] = [];
const databases: CoreDatabase[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "moshi-preflight-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(path = ":memory:", thresholds?: BreakerThresholds) {
  const core = new CoreDatabase(path);
  databases.push(core);
  core.db.exec(`
    INSERT OR IGNORE INTO conversations (id, kind, name, created_at, updated_at) VALUES ('c', 'direct', 'test', '0', '0');
    INSERT OR IGNORE INTO bot_schedules (id, conversation_id, name, kind, prompt, created_at, updated_at)
      VALUES ('s', 'c', 'test', 'daily', 'check', '0', '0'), ('other', 'c', 'another', 'daily', 'check', '0', '0');
  `);
  return { core, store: new ScheduleBreakerStore(core, thresholds) };
}

describe("schedule breaker", () => {
  it("counts completed runs across lease changes and excludes all transient outcomes without interrupting the streak", () => {
    const { store } = fixture();
    expect(store.shouldDispatch("s")).toEqual({ allowed: true });
    expect(store.claimBreakerAlert("s")).toBeUndefined();
    const first = store.recordRunOutcome("s", { kind: "run_failed" });
    expect(first).toMatchObject({ breakerState: "closed", consecutiveRunFailures: 1 });
    for (const reason of ["usage_limited", "restart", "paused_all", "writer_busy", "network_unreachable", "misfire"] as const) {
      expect(store.recordRunOutcome("s", { kind: "excluded", reason })).toEqual(first);
    }
    const workspace = { resetPolicy: "ephemeral_fresh", activeLeaseId: "lease-2", overflowLeaseCount: 1 } as const;
    store.setWorkspace("s", workspace);
    expect(store.recordRunOutcome("s", { kind: "run_failed" })).toMatchObject({ ...workspace, breakerState: "closed", consecutiveRunFailures: 2 });
    const opened = store.recordRunOutcome("s", { kind: "run_failed", reason: "compile failed" });
    expect(opened).toMatchObject({ ...workspace, breakerState: "open", breakerEpoch: 1, consecutiveRunFailures: 3, breakerAlertedEpoch: 0 });
    expect(store.shouldDispatch("s")).toEqual({ allowed: false, code: "CIRCUIT_BREAKER_OPEN", reason: "compile failed" });
    expect(store.shouldDispatch("other")).toEqual({ allowed: true });
    expect(store.recordRunOutcome("s", { kind: "excluded", reason: "paused_all" })).toEqual(opened);
    expect(store.recordRunOutcome("s", { kind: "succeeded" })).toEqual(opened);
    expect(store.recordRunOutcome("s", { kind: "run_failed" })).toEqual(opened);
    expect(() => store.setWorkspace("s", { ...workspace, overflowLeaseCount: 2 })).toThrow(RangeError);
  });

  it("breaks streaks on a different result and closes only after a successful half-open probe", () => {
    const { store } = fixture();
    expect(store.resetManually("s").breakerState).toBe("closed");
    store.recordRunOutcome("s", { kind: "preflight_failed" });
    expect(store.recordRunOutcome("s", { kind: "run_failed" })).toMatchObject({ consecutiveRunFailures: 1, consecutivePreflightFailures: 0 });
    expect(store.recordRunOutcome("s", { kind: "preflight_failed" })).toMatchObject({ consecutiveRunFailures: 0, consecutivePreflightFailures: 1 });
    expect(store.recordRunOutcome("s", { kind: "preflight_failed" }))
      .toMatchObject({ breakerState: "open", breakerEpoch: 1, consecutivePreflightFailures: 2, breakerReason: "preflight_failed" });
    expect(store.resetManually("s").breakerState).toBe("half_open");
    expect(store.shouldDispatch("s")).toEqual({ allowed: true });
    expect(store.recordRunOutcome("s", { kind: "excluded", reason: "misfire" }).breakerState).toBe("half_open");
    expect(store.recordRunOutcome("s", { kind: "succeeded" })).toMatchObject({
      breakerState: "closed", breakerEpoch: 1, consecutiveRunFailures: 0, consecutivePreflightFailures: 0, breakerReason: null,
    });
    expect(store.claimBreakerAlert("s")).toBeUndefined();
  });

  it.each(["run_failed", "preflight_failed"] as const)("persists across restart and reopens for one %s after reset", kind => {
    const path = join(tempDir(), "runtime.sqlite");
    const first = fixture(path);
    first.store.recordRunOutcome("s", { kind: "run_failed" });
    first.store.recordRunOutcome("s", { kind: "run_failed" });
    first.core.close();
    const second = fixture(path);
    expect(second.store.recordRunOutcome("s", { kind: "run_failed" }).breakerState).toBe("open");
    expect(second.store.claimBreakerAlert("s")).toBe("breaker:s:1");
    expect(second.store.claimBreakerAlert("s")).toBeUndefined();
    second.core.close();
    const { store } = fixture(path);
    expect(store.shouldDispatch("s").allowed).toBe(false);
    expect(store.claimBreakerAlert("s")).toBeUndefined();
    expect(store.resetManually("s").breakerState).toBe("half_open");
    expect(store.recordRunOutcome("s", { kind })).toMatchObject({ breakerState: "open", breakerEpoch: 2, breakerAlertedEpoch: 1 });
    expect(store.claimBreakerAlert("s")).toBe("breaker:s:2");
    expect(store.get("s").breakerAlertedEpoch).toBe(2);
  });

  it("honors custom thresholds and rolls back an alert claim with its outbox transaction", () => {
    const { core, store } = fixture(":memory:", { maxRunFailures: 1, maxPreflightFailures: 1 });
    expect(store.recordRunOutcome("s", { kind: "run_failed" }).breakerState).toBe("open");
    expect(store.recordRunOutcome("other", { kind: "preflight_failed" }).breakerState).toBe("open");
    expect(() => core.transaction(() => {
      expect(store.claimBreakerAlert("s")).toBe("breaker:s:1");
      throw new Error("outbox failed");
    })).toThrow("outbox failed");
    expect(store.claimBreakerAlert("s")).toBe("breaker:s:1");
    expect(store.claimBreakerAlert("other")).toBe("breaker:other:1");
    expect(() => new ScheduleBreakerStore(core, { maxRunFailures: 0 })).toThrow(RangeError);
    expect(() => store.shouldDispatch("absent")).toThrow("Unknown schedule");
  });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd, encoding: "utf8", stdio: "pipe",
    env: {
      ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: devNull, GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.org", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.org",
    },
  }).trim();
}

function commit(repo: string, text: string): string {
  writeFileSync(join(repo, "file.txt"), text + "\n");
  git(repo, "add", "file.txt");
  git(repo, "commit", "-qm", text);
  return git(repo, "rev-parse", "HEAD");
}

function repository(): string {
  const repo = tempDir();
  git(repo, "init", "--template=", "-q", "-b", "main");
  commit(repo, "initial");
  return repo;
}

function gitPath(repo: string, name: string): string {
  return resolve(repo, git(repo, "rev-parse", "--git-path", name));
}

const sticky = { resetPolicy: "sticky_branch" } as const;
const reusable = { resetPolicy: "reusable_clean_reset" } as const;

describe("read-only Git preflight", () => {
  it("finds both per-worktree and shared locks, preserving their contents and the index", async () => {
    const repo = repository();
    const linked = join(tempDir(), "linked checkout");
    git(repo, "worktree", "add", "-q", "-b", "linked", linked);
    const index = gitPath(linked, "index");
    const original = readFileSync(index);
    const names = ["index.lock", "HEAD.lock", "packed-refs.lock", "config.lock", "gc.pid", "refs/heads/nested/feature.lock"];
    for (const name of names) {
      const path = gitPath(linked, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "owned by another process");
    }
    const state = await inspectGitWorkspaceState(linked);
    expect(state.locks.sort()).toEqual(names.sort());
    for (const resetPolicy of ["sticky_branch", "conversation", "ephemeral_fresh", "reusable_clean_reset"] as const) {
      expect(evaluatePreflight(state, { resetPolicy })).toMatchObject({ ok: false, code: "WORKSPACE_WRITER_BUSY", allowBackupRefs: false });
    }
    for (const name of names) expect(readFileSync(gitPath(linked, name), "utf8")).toBe("owned by another process");
    expect(readFileSync(index)).toEqual(original);
    const main = await inspectGitWorkspaceState(repo);
    expect(main.locks).toContain("packed-refs.lock");
    expect(main.locks).not.toContain("index.lock");
  });

  it.each(["merge", "rebase"])("detects an interrupted real %s and leaves the conflict in place", async operation => {
    const repo = repository();
    git(repo, "checkout", "-qb", "side");
    commit(repo, "side");
    git(repo, "checkout", "-q", "main");
    commit(repo, "main");
    expect(() => git(repo, operation, "side")).toThrow();
    const state = await inspectGitWorkspaceState(repo);
    expect(state.intermediateStates).toContain(operation === "merge" ? "MERGE_HEAD" : "rebase-merge");
    expect(state.unmergedPaths).toEqual(["file.txt"]);
    expect(evaluatePreflight(state, sticky)).toMatchObject({ ok: false, code: "WORKSPACE_MID_REBASE" });
    expect(git(repo, "diff", "--name-only", "--diff-filter=U")).toBe("file.txt");
    if (operation === "merge") {
      git(repo, "merge", "--quit");
      const onlyIndex = await inspectGitWorkspaceState(repo);
      expect(onlyIndex.intermediateStates).toEqual([]);
      expect(evaluatePreflight(onlyIndex, sticky)).toMatchObject({ ok: false, code: "WORKSPACE_MID_REBASE" });
    }
  });

  it("detects all remaining in-progress markers and gives an unknown writer priority", async () => {
    const repo = repository();
    for (const name of ["sequencer", "rebase-apply"]) mkdirSync(gitPath(repo, name));
    for (const name of ["CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG"]) writeFileSync(gitPath(repo, name), "test");
    const state = await inspectGitWorkspaceState(repo);
    expect(state.intermediateStates.sort()).toEqual(["sequencer", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG"].sort());
    expect(evaluatePreflight(state, sticky)).toMatchObject({ ok: false, code: "WORKSPACE_MID_REBASE" });
    expect(evaluatePreflight({ ...state, locks: ["gc.pid"] }, sticky)).toMatchObject({ ok: false, code: "WORKSPACE_WRITER_BUSY" });
  });

  it("recognizes boolean mirror settings on any remote and disables automatic backup refs", async () => {
    const repo = repository();
    git(repo, "config", "remote.origin.mirror", "false");
    expect(evaluatePreflight(await inspectGitWorkspaceState(repo), sticky))
      .toMatchObject({ ok: true, mirrorPushDetected: false, allowBackupRefs: true });
    git(repo, "config", "remote.internal.backup.mirror", "yes");
    const state = await inspectGitWorkspaceState(repo);
    expect(state.mirrorPushDetected).toBe(true);
    expect(evaluatePreflight(state, sticky)).toMatchObject({ ok: true, mirrorPushDetected: true, allowBackupRefs: false });
    expect(git(repo, "for-each-ref", "refs/moshi/backup/")).toBe("");
  });

  it("preserves staged, unstaged and untracked work under both interactive policies", async () => {
    const repo = repository();
    git(repo, "branch", "base");
    git(repo, "branch", "--set-upstream-to=base");
    writeFileSync(join(repo, "file.txt"), "staged");
    git(repo, "add", "file.txt");
    writeFileSync(join(repo, "file.txt"), "unsaved");
    writeFileSync(join(repo, "new file"), "untracked");
    const state = await inspectGitWorkspaceState(repo);
    expect(state).toMatchObject({ dirty: true, staged: true, untracked: true, ahead: 0, behind: 0 });
    for (const resetPolicy of ["conversation", "sticky_branch"] as const) {
      expect(evaluatePreflight(state, { resetPolicy })).toMatchObject({ ok: true, action: "preserve" });
    }
    expect(evaluatePreflight(state, { ...reusable, resolvedBaseOid: state.headOid })).toMatchObject({ ok: false, code: "WORKSPACE_DIVERGED" });
    expect(readFileSync(join(repo, "file.txt"), "utf8")).toBe("unsaved");
    expect(git(repo, "show", ":file.txt")).toBe("staged");
    expect(readFileSync(join(repo, "new file"), "utf8")).toBe("untracked");
  });

  it("distinguishes behind, diverged and ahead and only plans a pinned clean fast-forward", async () => {
    const repo = repository();
    git(repo, "checkout", "-qb", "base");
    const resolvedBaseOid = commit(repo, "upstream");
    git(repo, "checkout", "-q", "main");
    git(repo, "branch", "--set-upstream-to=base");
    const behind = await inspectGitWorkspaceState(repo);
    expect(behind).toMatchObject({ ahead: 0, behind: 1, diverged: false, upstream: "base", upstreamOid: resolvedBaseOid });
    const policy = { ...reusable, resolvedBaseOid };
    expect(evaluatePreflight(behind, policy)).toMatchObject({ ok: true, action: "reset_to_base", resolvedBaseOid });
    expect(evaluatePreflight(behind, { ...policy, resolvedBaseOid: behind.headOid })).toMatchObject({ ok: false, code: "WORKSPACE_CORRUPTED" });
    expect(evaluatePreflight(behind, { ...policy, readOnly: true }).ok).toBe(false);
    expect(git(repo, "rev-parse", "HEAD")).toBe(behind.headOid);

    commit(repo, "local");
    const diverged = await inspectGitWorkspaceState(repo);
    expect(diverged).toMatchObject({ ahead: 1, behind: 1, diverged: true });
    expect(evaluatePreflight(diverged, policy)).toMatchObject({ ok: false, code: "WORKSPACE_DIVERGED" });
    git(repo, "branch", "-f", "base", "main~1");
    const ahead = await inspectGitWorkspaceState(repo);
    expect(ahead).toMatchObject({ ahead: 1, behind: 0, diverged: false });
    expect(evaluatePreflight(ahead, { ...reusable, resolvedBaseOid: ahead.upstreamOid })).toMatchObject({ ok: false, code: "WORKSPACE_DIVERGED" });
  });

  it("probes initialized submodules for changes and intermediate operations even with a clean gitlink", async () => {
    const repo = repository();
    const child = repository();
    git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", child, "child with space");
    git(repo, "commit", "-qm", "add submodule");
    const path = join(repo, "child with space");
    const clean = await inspectGitWorkspaceState(repo);
    expect(clean.inspectionError).toBeUndefined();
    expect(clean.submoduleStatus).toHaveLength(1);
    expect(clean.dirty).toBe(false);
    writeFileSync(gitPath(path, "BISECT_LOG"), "bisect");
    writeFileSync(join(path, "file.txt"), "edited");
    const state = await inspectGitWorkspaceState(repo);
    expect(state.dirty).toBe(true);
    expect(state.intermediateStates).toContain("child with space/BISECT_LOG");
    expect(evaluatePreflight(state, sticky)).toMatchObject({ ok: false, code: "WORKSPACE_MID_REBASE" });
  });

  it("fails closed on failed inspection and missing, unpinned or shallow reusable baselines", async () => {
    const missing = await inspectGitWorkspaceState(tempDir());
    expect(missing.inspectionError).toBeTruthy();
    expect(evaluatePreflight(missing, sticky)).toMatchObject({ ok: false, code: "WORKSPACE_CORRUPTED", allowBackupRefs: false });
    const state = await inspectGitWorkspaceState(repository());
    const policy = { ...reusable, resolvedBaseOid: state.headOid };
    expect(evaluatePreflight(state, policy)).toMatchObject({ ok: false, code: "WORKSPACE_CORRUPTED" });
    const clean: GitWorkspaceState = { ...state, upstream: "origin/main", upstreamOid: state.headOid };
    expect(evaluatePreflight(clean, policy)).toMatchObject({ ok: true, action: "preserve" });
    for (const patch of [{ headOid: undefined }, { shallow: true }, { upstreamOid: undefined }]) {
      expect(evaluatePreflight({ ...clean, ...patch }, policy)).toMatchObject({ ok: false, code: "WORKSPACE_CORRUPTED" });
    }
    for (const patch of [{ dirty: true }, { staged: true }, { untracked: true }]) {
      expect(evaluatePreflight({ ...clean, ...patch }, policy)).toMatchObject({ ok: false, code: "WORKSPACE_DIVERGED" });
    }
  });

  it("plans a fresh checkout for each pinned occurrence, including detached read-only work", async () => {
    const repo = repository();
    const state = await inspectGitWorkspaceState(repo);
    const policy = { resetPolicy: "ephemeral_fresh", scheduleId: "nightly", runKey: "run-1", resolvedBaseOid: state.headOid } as const;
    for (const patch of [{ scheduleId: "" }, { runKey: "" }, { resolvedBaseOid: undefined }, { resolvedBaseOid: "main" }, { resolvedBaseOid: "0".repeat(40) }]) {
      expect(evaluatePreflight(state, { ...policy, ...patch })).toMatchObject({ ok: false, code: "WORKSPACE_CORRUPTED" });
    }
    expect(evaluatePreflight(state, policy)).toMatchObject({
      ok: true, action: "create_fresh", resolvedBaseOid: state.headOid, runKey: "run-1", branch: "moshi/job-nightly-run-1", detached: false,
    });
    const second = evaluatePreflight(state, { ...policy, runKey: "interval:2026-12-19T12:00:00.000Z" });
    if (!second.ok || second.action !== "create_fresh" || !second.branch) throw new Error("Missing fresh branch");
    expect(second.branch).not.toBe("moshi/job-nightly-run-1");
    expect(git(repo, "check-ref-format", "--branch", second.branch)).toBe(second.branch);
    const detached = evaluatePreflight(state, { ...policy, readOnly: true });
    expect(detached).toMatchObject({ ok: true, action: "create_fresh", detached: true, allowBackupRefs: false });
    expect(detached).not.toHaveProperty("branch");
    expect(git(repo, "branch", "--list")).toBe("* main");
  });
});
