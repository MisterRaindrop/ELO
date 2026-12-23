import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { GroupOrchestrator, validateGroupPlan, type GroupPlanState } from "./group-orchestrator";
import {
  classifyLegacyTmuxMigration, deriveExecutionRunKind, planBatchMigration, projectLegacyExecutionMetadata,
  type LegacyTmuxMigrationInput,
} from "./legacy-session-migrator";

const members = { memberBotIds: ["author", "reviewer"] };
const node = (id: string, dependsOn: string[] = [], toBotId = "author") => ({
  id, toBotId, title: id, goal: `Deliver ${id}`, dependsOn,
});
const plan = {
  planId: "p", conversationId: "room", leadBotId: "lead", originalUserRequest: "  实现功能\n请保留原始需求。  ",
  nodes: [node("finish", ["review", "build"]), node("review", ["spec"], "reviewer"), node("build", ["spec"]), node("spec")],
};
const states = (state: GroupPlanState) => Object.fromEntries(state.nodes.map(n => [n.id, n.state]));

describe("validateGroupPlan", () => {
  it("orders forward references and independent siblings consistently across declarations", () => {
    const expected = { ok: true, topologicalOrder: ["spec", "build", "review", "finish"] };
    expect(validateGroupPlan(plan, members)).toEqual(expected);
    expect(validateGroupPlan({ ...plan, nodes: [...plan.nodes].reverse() }, members)).toEqual(expected);
    expect(validateGroupPlan({ ...plan, nodes: [node("a", ["z", "z"]), node("z"), node("b")] }, members))
      .toEqual({ ok: true, topologicalOrder: ["b", "z", "a"] });
  });

  it.each([
    { path: ["a", "a"] },
    { path: ["a", "b", "a"] },
    { path: ["a", "b", "c", "a"] },
  ])("reports the closed dependency path $path without blocked descendants", ({ path }) => {
    const cycle = path.slice(0, -1).map((id, index) => node(id, [path[index + 1]]));
    const nodes = [node("0-tail", ["root", "a"]), node("root"), ...cycle.reverse()];
    expect(validateGroupPlan({ ...plan, nodes }, members)).toMatchObject({ ok: false, cyclePath: path });
  });

  it.each([
    { nodes: [], error: /at least one node/ },
    { nodes: [node(" ")], error: /node id/ },
    { nodes: [node("a"), node("a")], error: /Duplicate node id: a/ },
    { nodes: [node("a", ["other"])], error: /Unknown dependency other for a/ },
    { nodes: [node("a", [], "outsider")], error: /toBotId/ },
    { nodes: [node("a", [], " ")], error: /toBotId/ },
    { nodes: [{ ...node("a"), goal: "" }], error: /goal/ },
  ])("rejects an invalid dispatch with $error", ({ nodes, error }) => {
    const input = { ...plan, nodes };
    expect(validateGroupPlan(input, members)).toMatchObject({ ok: false, error: expect.stringMatching(error) });
    expect(() => new GroupOrchestrator().createPlan(input, members)).toThrow(error);
  });

  it("rejects lost or blank user instructions even when a bot has supplied a goal", () => {
    for (const originalUserRequest of ["", " \n\t", undefined]) {
      const input = JSON.parse(JSON.stringify({ ...plan, originalUserRequest }));
      expect(validateGroupPlan(input, members)).toMatchObject({ ok: false, error: expect.stringContaining("originalUserRequest") });
    }
  });
});

describe("GroupOrchestrator", () => {
  const group = new GroupOrchestrator(() => 100);
  const ready = (state: GroupPlanState, limit?: number) => group.claimNextReadyNodes(state, limit).map(n => n.id);
  const finish = (state: GroupPlanState, id: string) => group.markNodeCompleted(group.markNodeRunning(state, id), id, `${id} done`);

  it("unlocks parallel work, counts occupied slots and waits for both parents before dispatching the join", () => {
    const start = group.createPlan(plan, members);
    expect(states(start)).toEqual({ spec: "ready", build: "pending", review: "pending", finish: "pending" });
    expect(ready(start)).toEqual(["spec"]);
    const fork = finish(start, "spec");
    expect(ready(fork, 0)).toEqual([]);
    expect(ready(fork, 1)).toEqual(["build"]);
    expect(ready(fork)).toEqual(["build", "review"]);
    let state = group.markNodeRunning(fork, "review");
    expect(ready(state, 1)).toEqual([]);
    expect(ready(state, 2)).toEqual(["build"]);
    state = finish(state, "build");
    expect(ready(state)).toEqual([]);
    state = group.markNodeCompleted(state, "review", "approved");
    expect(ready(state)).toEqual(["finish"]);
    state = finish(state, "finish");
    expect(state.nodes.every(n => n.state === "completed")).toBe(true);
    expect(state.version).toBe(start.version + 8);
    expect(ready(start)).toEqual(["spec"]);
    expect(ready(fork)).toEqual(["build", "review"]);
  });

  it("rejects out-of-order, duplicate and late transitions", () => {
    const start = group.createPlan(plan, members);
    expect(() => group.markNodeRunning(start, "missing")).toThrow(/Unknown/);
    expect(() => group.markNodeRunning(start, "review")).toThrow(/pending/);
    expect(() => group.markNodeCompleted(start, "spec", "early")).toThrow(/ready/);
    const running = group.markNodeRunning(start, "spec");
    expect(() => group.markNodeRunning(running, "spec")).toThrow(/running/);
    expect(() => group.markNodeFailed(finish(start, "spec"), "spec", "late")).toThrow(/completed/);
    expect(() => group.markNodeCompleted(group.cancelPlan(running), "spec", "late")).toThrow(/cancelled/);
  });

  it("skips transitive dependents while leaving the independent branch executable", () => {
    const start = group.createPlan({ ...plan, nodes: [node("publish", ["finish"]), ...plan.nodes] }, members);
    const fork = finish(start, "spec");
    const failed = group.markNodeFailed(group.markNodeRunning(fork, "build"), "build", "compile failed");
    expect(states(failed)).toEqual({ spec: "completed", build: "failed", review: "ready", finish: "skipped", publish: "skipped" });
    expect(ready(finish(failed, "review"))).toEqual([]);
    const blocked = group.markNodeFailed(fork, "build", "dispatch failed", { cascadeSkipDependents: false });
    expect(states(finish(blocked, "review"))).toMatchObject({ finish: "pending", publish: "pending" });
  });

  it("cancels all unfinished work once and preserves terminal outcomes", () => {
    const start = group.createPlan({ ...plan, nodes: [...plan.nodes, node("extra"), node("after", ["extra"])] }, members);
    const failed = group.markNodeFailed(finish(start, "spec"), "review", "rejected");
    const cancelled = group.cancelPlan(group.markNodeRunning(failed, "build"));
    expect(states(cancelled)).toEqual({
      spec: "completed", build: "cancelled", review: "failed", finish: "skipped", extra: "cancelled", after: "cancelled",
    });
    expect(ready(cancelled)).toEqual([]);
    expect(group.cancelPlan(cancelled)).toBe(cancelled);
  });

  it("resumes only eligible work from a versioned lead summary with the verbatim request and outcomes", () => {
    const start = group.createPlan({ ...plan, nodes: [...plan.nodes, node("audit")] }, members);
    const state = group.markNodeRunning(group.markNodeFailed(finish(start, "spec"), "audit", "offline"), "build");
    const serialized = group.serializeSummary(state);
    const snapshot: GroupPlanState = JSON.parse(serialized);
    expect(snapshot.originalUserRequest).toBe(plan.originalUserRequest);
    expect(snapshot.nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "spec", summary: "spec done" }),
      expect.objectContaining({ id: "audit", error: "offline" }),
      expect.objectContaining({ id: "finish", state: "pending" }),
    ]));
    const restarted = new GroupOrchestrator(() => 200);
    const restored = restarted.deserializeSummary(serialized, members);
    expect(restored).toStrictEqual(state);
    expect(restarted.claimNextReadyNodes(restored).map(n => n.id)).toEqual(["review"]);
    const next = restarted.markNodeCompleted(restored, "build", "ok");
    expect(next).toMatchObject({ version: state.version + 1, createdAt: 100, updatedAt: 200 });
    expect(ready(finish(next, "review"))).toEqual(["finish"]);
    expect(() => restarted.deserializeSummary(serialized, { memberBotIds: ["author"] })).toThrow(/toBotId/);
    snapshot.nodes.find(n => n.id === "finish")!.state = "ready";
    expect(() => restarted.deserializeSummary(JSON.stringify(snapshot), members)).toThrow(/persisted state/);
  });

  it("bounds persisted results without shortening the original request", () => {
    const text = "x".repeat(12_001);
    const start = group.createPlan({ ...plan, originalUserRequest: text }, members);
    const fork = group.markNodeCompleted(group.markNodeRunning(start, "spec"), "spec", text);
    const failed = group.markNodeFailed(fork, "build", text);
    const restored = group.deserializeSummary(group.serializeSummary(failed), members);
    expect(restored.originalUserRequest).toBe(text);
    expect(restored.nodes.find(n => n.id === "spec")?.summary).toHaveLength(12_000);
    expect(restored.nodes.find(n => n.id === "build")?.error).toHaveLength(1_000);
  });
});

const idle = {
  botId: "bot", sessionId: "idle", transport: "tmux", provider: "codex", fallbackNativeProvider: "claude",
  hasActiveExecution: false, hasRunningProcess: false, tmuxSessionExists: true, worktreeDirty: false,
  leaseOwnership: "owned", availableNativeProviders: ["claude", "codex"],
} as const satisfies LegacyTmuxMigrationInput;

describe("Bot tmux migration", () => {
  it("requires a Bot binding and leaves native transport alone", () => {
    expect(() => classifyLegacyTmuxMigration({ ...idle, botId: " " })).toThrow(/Bot-managed/);
    expect(classifyLegacyTmuxMigration({ botId: "bot", sessionId: "n", transport: "native" }).outcome).toBe("already_native");
  });

  it("prefers the same provider and starts fresh only on a configured available fallback", () => {
    expect(classifyLegacyTmuxMigration({ ...idle, transport: undefined, leaseOwnership: "none" })).toMatchObject({
      outcome: "rebind_native_same_provider", targetProvider: "codex",
    });
    expect(classifyLegacyTmuxMigration({ ...idle, availableNativeProviders: ["claude"] })).toMatchObject({
      outcome: "switch_provider_clean_start", targetProvider: "claude",
    });
    expect(classifyLegacyTmuxMigration({ ...idle, availableNativeProviders: ["other"] })).toMatchObject({
      outcome: "archive_orphan_tmux", reason: "unsupported_provider",
    });
  });

  it.each([
    { hasActiveExecution: true, conversationArchived: true, worktreeDirty: true },
    { hasRunningProcess: true, tmuxSessionExists: false },
    { tmuxSessionExists: null },
    { availableNativeProviders: null },
  ])("preserves active or unconfirmed sessions %j", (overrides) => {
    const decision = classifyLegacyTmuxMigration(Object.freeze({ ...idle, ...overrides }));
    expect(decision.outcome).toBe("preserve_active_until_idle");
    expect(decision).not.toHaveProperty("targetProvider");
  });

  it.each([
    { worktreeDirty: true, tmuxSessionExists: false },
    { worktreeDirty: null },
    { leaseOwnership: "unknown" as const },
    { leaseOwnership: "conflict" as const, conversationArchived: true },
  ])("quarantines uncertain workspaces before migration or cleanup %j", (overrides) => {
    expect(classifyLegacyTmuxMigration({ ...idle, ...overrides })).toMatchObject({
      outcome: "quarantine_dirty_worktree", requiresUserDecision: true,
    });
  });

  it("archives an idle missing session or an archived conversation", () => {
    expect(classifyLegacyTmuxMigration({ ...idle, tmuxSessionExists: false }).outcome).toBe("archive_orphan_tmux");
    expect(classifyLegacyTmuxMigration({ ...idle, conversationArchived: true }).outcome).toBe("archive_orphan_tmux");
  });

  it("groups each session once and counts only safe automatic migrations", () => {
    const { groups, summary } = planBatchMigration([
      { botId: "bot", sessionId: "n", transport: "native" }, idle,
      { ...idle, sessionId: "switch", availableNativeProviders: ["claude"] },
      { ...idle, sessionId: "busy", hasRunningProcess: true },
      { ...idle, sessionId: "dirty", worktreeDirty: true },
      { ...idle, sessionId: "gone", tmuxSessionExists: false },
    ]);
    expect(summary).toEqual({ total: 6, alreadyNative: 1, readyToMigrate: 2, preserved: 1, requiresUserDecision: 1, archiveOnly: 1 });
    expect(Object.keys(groups)).toHaveLength(6);
    for (const [outcome, decisions] of Object.entries(groups)) {
      expect(decisions).toEqual([expect.objectContaining({ outcome })]);
    }
    expect(groups.quarantine_dirty_worktree[0].sessionId).toBe("dirty");
    expect(Object.values(planBatchMigration([]).groups).flat()).toEqual([]);
  });
});

describe("legacy execution projections", () => {
  it("distinguishes legacy defaults, chat, tasks, workers and explicit run kinds", () => {
    expect(deriveExecutionRunKind({})).toBe("legacy_supervised");
    expect(deriveExecutionRunKind({ mode: "supervised" })).toBe("legacy_supervised");
    expect(deriveExecutionRunKind({ mode: "chat" })).toBe("turn");
    expect(deriveExecutionRunKind({ mode: "supervised", hasTaskRun: true })).toBe("task");
    expect(deriveExecutionRunKind({ mode: "chat", hasWorkerJob: true })).toBe("worker");
    expect(deriveExecutionRunKind({ mode: "chat", explicitRunKind: "task" })).toBe("task");
  });

  it("only adds metadata for legacy modes and human decisions", () => {
    expect(projectLegacyExecutionMetadata({ mode: "chat", state: "done" })).toStrictEqual({ runKind: "turn" });
    expect(projectLegacyExecutionMetadata({ mode: "supervised", workerJobId: "j" })).toStrictEqual({ runKind: "worker" });
    expect(projectLegacyExecutionMetadata({ mode: "supervised", state: "waiting_user", waiting_for: "plan" })).toStrictEqual({
      runKind: "legacy_supervised", pauseReason: "plan", requiresUserDecision: true,
    });
    expect(projectLegacyExecutionMetadata({ state: "waiting_user", waitingFor: "paused" })).toStrictEqual({
      runKind: "legacy_supervised", pauseReason: "paused", requiresUserDecision: false,
    });
    expect(projectLegacyExecutionMetadata({ runKind: "worker", state: "waiting_approval" })).toStrictEqual({
      runKind: "worker", pauseReason: "approval", requiresUserDecision: true,
    });
  });

  it("uses TaskRun decisions without overwriting any legacy enum", () => {
    const execution = Object.freeze({ mode: "supervised", state: "waiting_user", waiting_for: "paused" } as const);
    expect(projectLegacyExecutionMetadata(execution, { state: "waiting_user", pauseReason: "checkpoint" })).toStrictEqual({
      runKind: "task", pauseReason: "checkpoint", requiresUserDecision: true,
    });
    expect(projectLegacyExecutionMetadata(execution, { state: "waiting_usage_limit" })).toStrictEqual({
      runKind: "task", pauseReason: "usage_limit", requiresUserDecision: false,
    });
    const metadata = projectLegacyExecutionMetadata(execution, { state: "settling" });
    expect(metadata).toStrictEqual({ runKind: "task", requiresUserDecision: false });
    expect({ ...execution, ...metadata }).toMatchObject(execution);
  });

  it("keeps a stored human decision visible through a generic paused projection", () => {
    const metadata = { runKind: "task", pauseReason: "needs_you", requiresUserDecision: true } as const;
    expect(projectLegacyExecutionMetadata({ ...metadata, mode: "supervised", state: "waiting_user", waitingFor: "paused" }))
      .toStrictEqual(metadata);
  });
});

it.each(["group-orchestrator.ts", "legacy-session-migrator.ts"])("%s has no desktop imports", (file) => {
  const forbidden = /\b(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)["'`]electron(?:\/|["'`])/u;
  expect(readFileSync(new URL(file, import.meta.url), "utf8")).not.toMatch(forbidden);
});
