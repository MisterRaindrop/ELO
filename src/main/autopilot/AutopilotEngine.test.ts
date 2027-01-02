import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  defaultAutopilotSettings,
  type AutopilotApprovalRecord,
  type AutopilotFinding,
  type AutopilotProject,
  type AutopilotRun,
  type AutopilotSettings,
  type AutopilotTimelineEvent,
  type DecisionGateRecord,
  type DesignModeCapture,
  type ForgeInstanceConfig,
  type InlineReviewComment,
  type RunCrossReviewRecord,
  type RunVerificationRecord,
  type RunWorktreeInfo,
  type SubWorkerRecord,
} from "../../shared/autopilot-contracts";
import {
  AgentBackendRegistry,
  AgentUsageLimitError,
  type AgentBackend,
  type AgentRunInput,
} from "../agents/agent-backend";
import type { ManagedRunWorktree } from "./WorktreeRuntime";
import { AutopilotBrowserHost } from "./AutopilotBrowserHost";
import { deletingWorktree, heldWorktrees } from "../worktrees/worktree-guard-fixture";
import {
  AutopilotEngine,
  RATE_LIMIT_SAFETY_MARGIN_MS,
  classifyAutopilotApproval,
  type AutopilotControlGrant,
  type AutopilotControlPort,
  type AutopilotEngineDeps,
  type AutopilotForgePort,
  type AutopilotNotificationEvent,
  type AutopilotStorePort,
  type AutopilotTaskPort,
  type AutopilotVerifierPort,
  type AutopilotWorktreePort,
} from "./AutopilotEngine";

class InMemoryAutopilotStore implements AutopilotStorePort {
  settings: AutopilotSettings = { ...defaultAutopilotSettings };
  projects = new Map<string, AutopilotProject>();
  forges = new Map<string, ForgeInstanceConfig>();
  runs = new Map<string, AutopilotRun>();
  events: AutopilotTimelineEvent[] = [];
  findings: AutopilotFinding[] = [];
  decisions = new Map<string, DecisionGateRecord>();
  approvals = new Map<string, AutopilotApprovalRecord>();
  comments = new Map<string, InlineReviewComment>();
  subWorkers = new Map<string, SubWorkerRecord>();

  getSettings(): AutopilotSettings {
    return { ...this.settings };
  }
  getProject(projectId: string): AutopilotProject | undefined {
    return this.projects.get(projectId);
  }
  listQueuedRunIds(limit: number, blocked: readonly string[]): string[] {
    return this.listRuns().filter((r) => r.state === "queued" && !blocked.includes(r.id))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt)).slice(0, limit).map((r) => r.id);
  }
  listDirectLockCandidates() { return this.listRuns(); }
  listRecoverableRuns() { return this.listRuns(); }
  listRuns(): AutopilotRun[] {
    return [...this.runs.values()];
  }
  getRun(runId: string): AutopilotRun | undefined {
    return this.runs.get(runId);
  }
  createRun(run: AutopilotRun): AutopilotRun {
    this.runs.set(run.id, { ...run });
    return { ...run };
  }
  updateRun(runId: string, patch: Partial<AutopilotRun>): AutopilotRun {
    const existing = this.runs.get(runId);
    if (!existing) throw new Error(`Missing run ${runId}`);
    const next = { ...existing, ...patch };
    this.runs.set(runId, next);
    return { ...next };
  }
  appendEvent(event: AutopilotTimelineEvent): void {
    this.events.push(event);
  }
  listEvents(runId: string): AutopilotTimelineEvent[] {
    return this.events.filter((e) => e.runId === runId);
  }
  listFindings(runId: string): AutopilotFinding[] {
    return this.findings.filter((f) => f.runId === runId);
  }
  addFinding(finding: AutopilotFinding): AutopilotFinding {
    this.findings.push(finding);
    return finding;
  }
  createDecision(decision: DecisionGateRecord): DecisionGateRecord {
    this.decisions.set(decision.id, { ...decision });
    return { ...decision };
  }
  getDecision(decisionId: string): DecisionGateRecord | undefined {
    return this.decisions.get(decisionId);
  }
  updateDecision(decisionId: string, patch: Partial<DecisionGateRecord>): DecisionGateRecord {
    const existing = this.decisions.get(decisionId);
    if (!existing) throw new Error(`Missing decision ${decisionId}`);
    const next = { ...existing, ...patch };
    this.decisions.set(decisionId, next);
    return { ...next };
  }
  listDecisions(runId?: string): DecisionGateRecord[] {
    const all = [...this.decisions.values()];
    return runId ? all.filter((d) => d.runId === runId) : all;
  }
  createApproval(approval: AutopilotApprovalRecord): AutopilotApprovalRecord {
    this.approvals.set(approval.id, { ...approval });
    return { ...approval };
  }
  getApproval(approvalId: string): AutopilotApprovalRecord | undefined {
    return this.approvals.get(approvalId);
  }
  updateApproval(
    approvalId: string,
    patch: Partial<AutopilotApprovalRecord>,
  ): AutopilotApprovalRecord {
    const existing = this.approvals.get(approvalId);
    if (!existing) throw new Error(`Missing approval ${approvalId}`);
    const next = { ...existing, ...patch };
    this.approvals.set(approvalId, next);
    return { ...next };
  }
  listApprovals(runId?: string): AutopilotApprovalRecord[] {
    const all = [...this.approvals.values()];
    return runId ? all.filter((a) => a.runId === runId) : all;
  }
  listComments(runId: string): InlineReviewComment[] {
    return [...this.comments.values()].filter((c) => c.runId === runId);
  }
  updateComment(commentId: string, patch: Partial<InlineReviewComment>): InlineReviewComment {
    const existing = this.comments.get(commentId);
    if (!existing) throw new Error(`Missing comment ${commentId}`);
    const next = { ...existing, ...patch };
    this.comments.set(commentId, next);
    return { ...next };
  }
  createSubWorker(worker: SubWorkerRecord): SubWorkerRecord {
    this.subWorkers.set(worker.id, { ...worker });
    return { ...worker };
  }
  getSubWorker(workerId: string): SubWorkerRecord | undefined {
    return this.subWorkers.get(workerId);
  }
  updateSubWorker(workerId: string, patch: Partial<SubWorkerRecord>): SubWorkerRecord {
    const existing = this.subWorkers.get(workerId);
    if (!existing) throw new Error(`Missing sub-worker ${workerId}`);
    const next = { ...existing, ...patch };
    this.subWorkers.set(workerId, next);
    return { ...next };
  }
  listSubWorkers(parentRunId: string): SubWorkerRecord[] {
    return [...this.subWorkers.values()].filter((w) => w.parentRunId === parentRunId);
  }
  getForge(forgeId: string): ForgeInstanceConfig | undefined {
    return this.forges.get(forgeId);
  }
}

function makeProject(overrides: Partial<AutopilotProject> = {}): AutopilotProject {
  return {
    id: "proj-1",
    name: "Moshi App",
    location: { kind: "local" },
    path: "/workspace/repo",
    isolation: "worktree",
    baseBranch: "main",
    defaultBackend: "codex",
    verifyCommands: ["npm test"],
    symlinks: ["node_modules"],
    copyIgnored: [],
    setupCommands: [],
    crossReviewEnabled: false,
    createdAt: "2026-11-25T00:00:00.000Z",
    updatedAt: "2026-11-25T00:00:00.000Z",
    ...overrides,
  };
}

function makeWorktreeStub(overrides: Partial<AutopilotWorktreePort> = {}): AutopilotWorktreePort {
  return {
    prepare: vi.fn(async (project, runId) => ({
      mode: project.isolation,
      location: project.location,
      repoPath: project.path,
      workPath: `/tmp/worktrees/${runId}`,
      branch: `moshi/ap-${runId.slice(0, 8)}`,
      ownerRef: `refs/moshi/autopilot/${runId}`,
      rootPath: `/tmp/worktrees/${runId}`,
      baseCommit: "deadbeef",
    })),
    releaseLock: vi.fn(),
    cleanup: vi.fn(async () => undefined),
    rollback: vi.fn(async () => ({ status: "removed" as const })),
    hasChanges: vi.fn(async () => true),
    commitAll: vi.fn(async () => ({ commitSha: "abc1234567890" })),
    pushBranch: vi.fn(async (_project, wt) => ({ branch: wt.branch ?? "moshi/ap-1" })),
    mergeToBase: vi.fn(async (_project, _wt, target) => ({
      commitSha: "feedface1234",
      targetBranch: target ?? "main",
    })),
    ...overrides,
  };
}

function makeControlStub(): AutopilotControlPort {
  return {
    issueGrant: vi.fn((runId, depth) => ({
      runId,
      token: `tok-${runId}-${depth}`,
      apiUrl: "http://127.0.0.1:43210",
      depth,
      cliPath: "/usr/local/bin/moshi",
    })),
    revokeGrant: vi.fn(),
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("AutopilotEngine", () => {
  it("keeps a deletion out of its directories while a run is going, and starts none that waited in one being deleted", async () => {
    const store = new InMemoryAutopilotStore();
    store.projects.set("proj-1", makeProject({ path: "/w/project", verifyCommands: [] }));
    const finish: Array<() => void> = [];
    const run = vi.fn(async () => { await new Promise<void>((resolve) => { finish.push(resolve); }); return { sessionId: "s", text: "" }; });
    const agent = { id: "codex", label: "Codex", capabilities: { enforcesReadOnly: true, resume: true, approvals: true, questions: true, locations: ["local"] }, availability: async () => ({ ok: true }), run } as unknown as AgentBackend;
    const worktrees = makeWorktreeStub({
      prepare: vi.fn(async (_project, id, _readOnly, checkpoint) => {
        const root = id === store.listRuns()[0]?.id ? "/w/run" : "/w/sub";
        const worktree = { mode: "worktree" as const, location: { kind: "local" as const }, repoPath: "/w/project", workPath: `${root}/app`, rootPath: root, ownerRef: "refs/moshi/autopilot/x", branch: "moshi/ap-1", baseCommit: "a".repeat(40) };
        checkpoint?.(worktree);
        duringSetup.push(held.includes(root));
        return worktree;
      }),
    });
    const engine = new AutopilotEngine({
      store, worktrees, backends: new AgentBackendRegistry([agent]), verifier: { runSuite: vi.fn(async () => ({ passed: true, results: [] })), runCrossReview: vi.fn() } as never, control: makeControlStub(),
    });
    const held = heldWorktrees();
    const duringSetup: boolean[] = [];
    engine.start();
    const first = engine.enqueue({ projectId: "proj-1", goal: "First" });
    await waitFor(() => finish.length === 1);
    expect([...held].sort()).toEqual(["/w/project", "/w/run", "/w/run/app"]);
    const worker = await engine.spawnSubWorker(first.id, 0, { prompt: "Aside", worktree: true });
    await waitFor(() => finish.length === 2);
    expect(held).toContain("/w/sub");
    expect(duringSetup).toEqual([true, true]);
    finish[1]!();
    await engine.waitSubWorker(worker.id, 5_000);
    expect(held).not.toContain("/w/sub");
    finish[0]!();
    await waitFor(() => held.length === 0);

    // Queued before the deletion was asked for, taken up after.
    await engine.stop();
    const waiting = engine.enqueue({ projectId: "proj-1", goal: "Second" });
    deletingWorktree("/w/project");
    engine.start();
    await waitFor(() => store.getRun(waiting.id)?.state === "failed");
    expect(store.getRun(waiting.id)?.failure).toMatch(/正在删除|being deleted/u);
    expect(run).toHaveBeenCalledTimes(2);
    expect(worktrees.prepare).toHaveBeenCalledTimes(2);
    await engine.stop();
  });

  it("does not roll back a worktree that is being deleted already", async () => {
    const store = new InMemoryAutopilotStore();
    store.projects.set("proj-1", makeProject({ path: "/w/project", verifyCommands: [] }));
    const worktrees = makeWorktreeStub({ rollback: vi.fn(async () => ({ status: "removed" as const })) });
    const engine = new AutopilotEngine({
      store, worktrees, backends: new AgentBackendRegistry(), verifier: { runSuite: vi.fn(), runCrossReview: vi.fn() }, control: makeControlStub(),
    });
    const run = engine.enqueue({ projectId: "proj-1", goal: "First" });
    store.updateRun(run.id, { worktree: { mode: "worktree", location: { kind: "local" }, repoPath: "/w/project", workPath: "/w/run", rootPath: "/w/run", ownerRef: "refs/moshi/autopilot/x", branch: "moshi/ap-1", baseCommit: "a".repeat(40) } as never });
    deletingWorktree("/w/run");
    engine.start();
    await waitFor(() => store.getRun(run.id)?.state === "failed");
    await engine.stop();
    expect(worktrees.rollback).not.toHaveBeenCalled();
  });

  it("queues nothing in a worktree that is being deleted: a run that failed later would remove it itself", () => {
    const store = new InMemoryAutopilotStore();
    store.projects.set("proj-1", makeProject({ path: "/w/project" }));
    const worktrees = makeWorktreeStub();
    const engine = new AutopilotEngine({
      store, worktrees, backends: new AgentBackendRegistry(), verifier: { runSuite: vi.fn(), runCrossReview: vi.fn() }, control: makeControlStub(),
    });
    const run = engine.enqueue({ projectId: "proj-1", goal: "First" });
    const worktree = { mode: "worktree" as const, location: { kind: "local" as const }, repoPath: "/w/project", workPath: "/w/run", branch: "moshi/ap-1" };
    store.updateRun(run.id, { state: "paused", worktree });

    deletingWorktree("/w/run");
    expect(() => engine.resume(run.id)).toThrow(/正在删除|being deleted/u);
    store.updateRun(run.id, { state: "inbox_ready" });
    expect(() => engine.followUp(run.id, "More")).toThrow(/正在删除|being deleted/u);
    expect(store.getRun(run.id)?.state).toBe("inbox_ready");
    // Its own worktree is gone already: the next run makes another.
    store.updateRun(run.id, { worktree: { ...worktree, cleaned: true } });
    expect(engine.followUp(run.id, "More").state).toBe("queued");

    deletingWorktree("/w/project");
    expect(() => engine.enqueue({ projectId: "proj-1", goal: "Second" })).toThrow(/正在删除|being deleted/u);
    expect(store.listRuns()).toHaveLength(1);
    expect(worktrees.cleanup).not.toHaveBeenCalled();
  });

  it("scopes project model and effort to the default backend", () => {
    const store = new InMemoryAutopilotStore();
    store.projects.set("proj-1", makeProject({ defaultModel: "gpt", defaultEffort: "high" }));
    const engine = new AutopilotEngine({
      store, backends: new AgentBackendRegistry([]), worktrees: makeWorktreeStub(), control: makeControlStub(),
      verifier: { runSuite: vi.fn(), runCrossReview: vi.fn() },
    });
    const input = { projectId: "proj-1", goal: "check" };
    expect(engine.enqueue(input)).toMatchObject({ model: "gpt", effort: "high" });
    const override = { ...input, backend: "claude" as const };
    const run = engine.enqueue(override);
    expect(run.model).toBeUndefined();
    expect(run.effort).toBeUndefined();
    expect(engine.enqueue({ ...override, model: "opus" }).model).toBe("opus");
  });

  it.each(["unavailable", "probe failed"] as const)("reports a %s backend before preparing the workspace", async (problem) => {
    const store = new InMemoryAutopilotStore();
    store.projects.set("proj-1", makeProject());
    const availability = vi.fn<AgentBackend["availability"]>();
    if (problem === "unavailable") availability.mockResolvedValue({ ok: false, reason: "Disabled in this build." });
    else availability.mockRejectedValue(new Error("Could not start the backend probe."));
    const runAgent = vi.fn<AgentBackend["run"]>();
    const claude: AgentBackend = {
      id: "claude", label: "Claude",
      capabilities: { enforcesReadOnly: true, resume: true, approvals: true, questions: true, locations: ["local"] },
      availability, run: runAgent,
    };
    const worktrees = makeWorktreeStub();
    const control = makeControlStub();
    const engine = new AutopilotEngine({
      store, backends: new AgentBackendRegistry([claude]), worktrees, control,
      verifier: { runSuite: vi.fn(), runCrossReview: vi.fn() },
    });
    try {
      engine.start();
      const run = engine.enqueue({ projectId: "proj-1", goal: "Finish the task", backend: "claude" });
      await waitFor(() => store.getRun(run.id)?.state === "failed");
      expect(store.getRun(run.id)?.failure).toContain('Backend "Claude" is unavailable.');
      expect(store.getRun(run.id)?.failure).toContain(problem === "unavailable" ? "Disabled in this build." : "Could not start the backend probe.");
      expect(store.getRun(run.id)?.failure).toContain("Choose an available Autopilot backend");
      expect(store.getRun(run.id)?.worktree).toBeUndefined();
      expect(availability).toHaveBeenCalledOnce();
      expect(worktrees.prepare).not.toHaveBeenCalled();
      expect(control.issueGrant).not.toHaveBeenCalled();
      expect(runAgent).not.toHaveBeenCalled();
    } finally {
      await engine.stop();
    }
  });

  it("runs verify-and-retry loop feeding failing output back into the same native session", async () => {
    const store = new InMemoryAutopilotStore();
    store.projects.set("proj-1", makeProject({ verifyCommands: ["npm test"] }));

    const calls: AgentRunInput[] = [];
    const codex: AgentBackend = {
      id: "codex",
      label: "Codex",
      capabilities: {
        enforcesReadOnly: true,
        resume: true,
        approvals: true,
        questions: true,
        locations: ["local", "ssh"],
      },
      availability: async () => ({ ok: true }),
      run: async (input) => {
        calls.push(input);
        input.onSession?.("sess-codex-1");
        return {
          sessionId: "sess-codex-1",
          text: calls.length === 1 ? "Initial fix applied." : "Fixed failing test.",
        };
      },
    };

    let verifyAttempt = 0;
    const verifier: AutopilotVerifierPort = {
      runSuite: vi.fn(async (_loc, _cwd, _cmds, opts): Promise<RunVerificationRecord> => {
        verifyAttempt += 1;
        if (verifyAttempt === 1) {
          return {
            passed: false,
            attempt: opts?.attempt ?? 1,
            at: new Date().toISOString(),
            checks: [
              {
                command: "npm test",
                exitCode: 1,
                output: "AssertionError: expected 42 to equal 43",
                durationMs: 120,
              },
            ],
          };
        }
        return {
          passed: true,
          attempt: opts?.attempt ?? 2,
          at: new Date().toISOString(),
          checks: [{ command: "npm test", exitCode: 0, output: "All passed", durationMs: 80 }],
        };
      }),
      runCrossReview: vi.fn(async () => undefined),
    };

    const notifications: AutopilotNotificationEvent[] = [];
    const engine = new AutopilotEngine({
      store,
      backends: new AgentBackendRegistry([codex]),
      worktrees: makeWorktreeStub(),
      verifier,
      control: makeControlStub(),
      notifier: { notify: (ev) => notifications.push(ev) },
    });

    engine.start();
    const run = engine.enqueue({ projectId: "proj-1", goal: "Fix calculator bug" });

    await waitFor(() => store.getRun(run.id)?.state === "inbox_ready");
    await engine.stop();

    const finalRun = store.getRun(run.id)!;
    expect(finalRun.rounds).toBe(2);
    expect(finalRun.verifyRetries).toBe(1);
    expect(finalRun.sessionId).toBe("sess-codex-1");
    expect(finalRun.unread).toBe(true);
    expect(finalRun.lastVerification?.passed).toBe(true);

    // First turn injects moshi CLI env vars via extraEnv (never printing raw token in prompt)
    // and sets readOnlyPolicy: "autopilot"; second turn resumes same session with failing output.
    const firstCall = calls[0] as AgentRunInput & {
      extraEnv?: Record<string, string>;
      readOnlyPolicy?: string;
    };
    expect(firstCall.extraEnv).toEqual({
      MOSHI_API_URL: "http://127.0.0.1:43210",
      MOSHI_RUN_TOKEN: `tok-${run.id}-0`,
      MOSHI_RUN_ID: run.id,
      MOSHI_CLI_COMMAND: "/usr/local/bin/moshi",
    });
    expect(firstCall.readOnlyPolicy).toBe("autopilot");
    expect(firstCall.prompt).not.toContain(`tok-${run.id}-0`);
    expect(firstCall.prompt).toContain("MOSHI_API_URL");
    expect(firstCall.prompt).toContain("MOSHI_RUN_TOKEN");
    expect(calls[1].sessionId).toBe("sess-codex-1");
    expect(calls[1].prompt).toContain("npm test");
    expect(calls[1].prompt).toContain("Exit Code: 1");
    expect(calls[1].prompt).toContain("AssertionError: expected 42 to equal 43");
    expect(notifications.some((n) => n.kind === "inbox_ready" && n.runId === run.id)).toBe(true);
  });

  it("bounces back to writer session on cross-model review changes_requested and re-verifies", async () => {
    const store = new InMemoryAutopilotStore();
    store.projects.set(
      "proj-1",
      makeProject({ verifyCommands: ["npm test"], crossReviewEnabled: true }),
    );

    const prompts: string[] = [];
    const sessionIds: Array<string | undefined> = [];
    const codex: AgentBackend = {
      id: "codex",
      label: "Codex",
      capabilities: {
        enforcesReadOnly: true,
        resume: true,
        approvals: true,
        questions: true,
        locations: ["local"],
      },
      availability: async () => ({ ok: true }),
      run: async (input) => {
        prompts.push(input.prompt);
        sessionIds.push(input.sessionId);
        return { sessionId: "writer-sess-1", text: `Done turn ${prompts.length}` };
      },
    };

    let reviewCalls = 0;
    const verifier: AutopilotVerifierPort = {
      runSuite: vi.fn(async (_l, _c, _cmds, opts): Promise<RunVerificationRecord> => ({
        passed: true,
        attempt: opts?.attempt ?? 1,
        at: new Date().toISOString(),
        checks: [{ command: "npm test", exitCode: 0, output: "ok", durationMs: 25 }],
      })),
      runCrossReview: vi.fn(async (req): Promise<RunCrossReviewRecord> => {
        reviewCalls += 1;
        if (reviewCalls === 1) {
          return {
            backend: "claude",
            verdict: "changes_requested",
            findings: "P0: Missing bounds check in parser.ts:44",
            attempt: req.attempt,
            at: new Date().toISOString(),
          };
        }
        return {
          backend: "claude",
          verdict: "approve",
          findings: "Bounds check verified.",
          attempt: req.attempt,
          at: new Date().toISOString(),
        };
      }),
    };

    const engine = new AutopilotEngine({
      store,
      backends: new AgentBackendRegistry([codex]),
      worktrees: makeWorktreeStub(),
      verifier,
      control: makeControlStub(),
    });

    engine.start();
    const run = engine.enqueue({ projectId: "proj-1", goal: "Implement parser" });
    await waitFor(() => store.getRun(run.id)?.state === "inbox_ready");
    await engine.stop();

    const finalRun = store.getRun(run.id)!;
    expect(finalRun.rounds).toBe(2);
    expect(finalRun.reviewRetries).toBe(1);
    expect(finalRun.lastCrossReview?.verdict).toBe("approve");
    expect(verifier.runSuite).toHaveBeenCalledTimes(2);
    expect(sessionIds[1]).toBe("writer-sess-1");
    expect(prompts[1]).toContain("Missing bounds check in parser.ts:44");
  });

  it("filters clean audits to silent_done without notifying, but surfaces audits with findings", async () => {
    const store = new InMemoryAutopilotStore();
    store.projects.set("proj-1", makeProject({ verifyCommands: ["npm test"] }));

    const codex: AgentBackend = {
      id: "codex",
      label: "Codex",
      capabilities: {
        enforcesReadOnly: true,
        resume: true,
        approvals: true,
        questions: true,
        locations: ["local"],
      },
      availability: async () => ({ ok: true }),
      run: async () => ({ sessionId: "audit-sess", text: "No issues found." }),
    };

    const verifier: AutopilotVerifierPort = {
      runSuite: vi.fn(),
      runCrossReview: vi.fn(),
    };
    const notifications: AutopilotNotificationEvent[] = [];

    const engine = new AutopilotEngine({
      store,
      backends: new AgentBackendRegistry([codex]),
      worktrees: makeWorktreeStub({ hasChanges: vi.fn(async () => false) }),
      verifier,
      control: makeControlStub(),
      notifier: { notify: (ev) => notifications.push(ev) },
    });

    engine.start();

    // Clean audit -> silent_done, no notification
    const cleanAudit = engine.enqueue({
      projectId: "proj-1",
      goal: "Nightly security audit",
      kind: "audit",
    });
    await waitFor(() => store.getRun(cleanAudit.id)?.state === "silent_done");

    expect(store.getRun(cleanAudit.id)?.unread).toBe(false);
    expect(verifier.runSuite).not.toHaveBeenCalled();
    expect(notifications).toHaveLength(0);

    // Audit with a finding -> inbox_ready + notification
    let findingRunId = "";
    const findingBackend: AgentBackend = {
      ...codex,
      id: "claude",
      run: async () => {
        store.addFinding({
          id: "f-1",
          runId: findingRunId,
          severity: "high",
          title: "SQL injection in search endpoint",
          file: "src/search.ts",
          line: 88,
          evidence: "Unparameterized query",
          reproduced: true,
          createdAt: new Date().toISOString(),
        });
        return { sessionId: "audit-sess-2", text: "Found 1 high-severity issue." };
      },
    };

    const engine2 = new AutopilotEngine({
      store,
      backends: new AgentBackendRegistry([findingBackend]),
      worktrees: makeWorktreeStub({ hasChanges: vi.fn(async () => false) }),
      verifier,
      control: makeControlStub(),
      notifier: { notify: (ev) => notifications.push(ev) },
    });

    engine2.start();
    const findingAudit = engine2.enqueue({
      projectId: "proj-1",
      goal: "Audit endpoints",
      kind: "audit",
      backend: "claude",
    });
    findingRunId = findingAudit.id;

    await waitFor(() => store.getRun(findingAudit.id)?.state === "inbox_ready");
    expect(store.getRun(findingAudit.id)?.unread).toBe(true);
    expect(notifications.some((n) => n.kind === "inbox_ready" && n.runId === findingAudit.id)).toBe(
      true,
    );

    await engine.stop();
    await engine2.stop();
  });

  it("auto-approves low-risk work inside workPath and pauses for hard-floor and out-of-bounds actions", async () => {
    expect(
      classifyAutopilotApproval(
        { title: "Run tests", detail: "npm test", riskDetail: "npm test", tool: "Bash" },
        "/tmp/wt",
      ),
    ).toEqual({ action: "auto_approve" });

    expect(
      classifyAutopilotApproval(
        {
          title: "Edit outside",
          detail: "Edit /etc/hosts",
          riskDetail: "Edit /etc/hosts",
          tool: "Edit",
          input: { file_path: "/etc/hosts" },
        },
        "/tmp/wt",
      ),
    ).toMatchObject({ action: "require_approval", risk: "high" });

    expect(
      classifyAutopilotApproval(
        {
          title: "Push branch",
          detail: "git push origin main",
          riskDetail: "git push origin main",
          tool: "Bash",
        },
        "/tmp/wt",
      ),
    ).toMatchObject({ action: "require_approval", risk: "hard_floor" });

    const store = new InMemoryAutopilotStore();
    store.projects.set("proj-1", makeProject({ verifyCommands: [] }));

    const approvalResults: Array<boolean | "always"> = [];
    const codex: AgentBackend = {
      id: "codex",
      label: "Codex",
      capabilities: {
        enforcesReadOnly: true,
        resume: true,
        approvals: true,
        questions: true,
        locations: ["local"],
      },
      availability: async () => ({ ok: true }),
      run: async (input) => {
        const lowOk = await input.approve!(
          {
            title: "Edit file",
            detail: "src/index.ts",
            riskDetail: "src/index.ts",
            tool: "Edit",
            input: { file_path: `${input.cwd}/src/index.ts` },
          },
          input.signal!,
        );
        approvalResults.push(lowOk);

        const pushOk = await input.approve!(
          {
            title: "Push to remote",
            detail: "git push origin main",
            riskDetail: "git push origin main",
            tool: "Bash",
          },
          input.signal!,
        );
        approvalResults.push(pushOk);

        return { sessionId: "s-1", text: "Finished after approval decision." };
      },
    };

    const notifications: AutopilotNotificationEvent[] = [];
    const engine = new AutopilotEngine({
      store,
      backends: new AgentBackendRegistry([codex]),
      worktrees: makeWorktreeStub(),
      verifier: { runSuite: vi.fn(), runCrossReview: vi.fn() },
      control: makeControlStub(),
      notifier: { notify: (ev) => notifications.push(ev) },
    });

    engine.start();
    const run = engine.enqueue({ projectId: "proj-1", goal: "Update code" });

    await waitFor(() => store.getRun(run.id)?.state === "waiting_approval");
    const openApprovals = store.listApprovals(run.id);
    expect(openApprovals).toHaveLength(1);
    expect(openApprovals[0].risk).toBe("hard_floor");
    expect(notifications.some((n) => n.kind === "waiting_approval")).toBe(true);

    engine.decideApproval(openApprovals[0].id, "denied", "mobile");

    await waitFor(() => store.getRun(run.id)?.state === "inbox_ready");
    await engine.stop();

    expect(approvalResults).toEqual([true, false]);
    expect(store.getApproval(openApprovals[0].id)?.decidedBy).toBe("mobile");
  });

  it("blocks on Decision Gate (provider ask and moshi ask) and unblocks with user answer", async () => {
    const store = new InMemoryAutopilotStore();
    store.projects.set("proj-1", makeProject({ verifyCommands: [] }));

    let capturedAnswer: Record<string, string[]> | undefined;
    const codex: AgentBackend = {
      id: "codex",
      label: "Codex",
      capabilities: {
        enforcesReadOnly: true,
        resume: true,
        approvals: true,
        questions: true,
        locations: ["local"],
      },
      availability: async () => ({ ok: true }),
      run: async (input) => {
        capturedAnswer = await input.ask!(
          [
            {
              id: "q-auth",
              header: "Auth Strategy",
              question: "Use OAuth2 or API key?",
              options: [{ label: "OAuth2" }, { label: "API Key" }],
            },
          ],
          input.signal!,
        );
        return { sessionId: "sess-ask", text: "Implemented chosen auth strategy." };
      },
    };

    const notifications: AutopilotNotificationEvent[] = [];
    const engine = new AutopilotEngine({
      store,
      backends: new AgentBackendRegistry([codex]),
      worktrees: makeWorktreeStub(),
      verifier: { runSuite: vi.fn(), runCrossReview: vi.fn() },
      control: makeControlStub(),
      notifier: { notify: (ev) => notifications.push(ev) },
    });

    engine.start();
    const run = engine.enqueue({ projectId: "proj-1", goal: "Add authentication" });

    await waitFor(() => store.getRun(run.id)?.state === "waiting_decision");
    const decisions = store.listDecisions(run.id);
    expect(decisions).toHaveLength(1);
    expect(decisions[0].options).toEqual(["OAuth2", "API Key"]);
    expect(notifications.some((n) => n.kind === "waiting_decision")).toBe(true);

    engine.answerDecision(decisions[0].id, "OAuth2", "mobile");

    await waitFor(() => store.getRun(run.id)?.state === "inbox_ready");
    await engine.stop();

    expect(capturedAnswer).toEqual({ "q-auth": ["OAuth2"] });
    expect(store.getDecision(decisions[0].id)?.answeredBy).toBe("mobile");
  });

  it("batches draft inline comments and supports followUp with DesignModeCapture in same session", async () => {
    const store = new InMemoryAutopilotStore();
    store.projects.set("proj-1", makeProject({ verifyCommands: [] }));

    const receivedInputs: AgentRunInput[] = [];
    const codex: AgentBackend = {
      id: "codex",
      label: "Codex",
      capabilities: {
        enforcesReadOnly: true,
        resume: true,
        approvals: true,
        questions: true,
        locations: ["local"],
      },
      availability: async () => ({ ok: true }),
      run: async (input) => {
        receivedInputs.push(input);
        return { sessionId: "persisted-sess", text: `Turn ${receivedInputs.length} complete` };
      },
    };

    const worktrees = makeWorktreeStub();
    const browser = new AutopilotBrowserHost();
    const engine = new AutopilotEngine({
      store,
      backends: new AgentBackendRegistry([codex]),
      worktrees,
      verifier: { runSuite: vi.fn(), runCrossReview: vi.fn() },
      control: makeControlStub(),
      browser,
    });

    engine.start();
    const run = engine.enqueue({ projectId: "proj-1", goal: "Build settings page" });
    await waitFor(() => store.getRun(run.id)?.state === "inbox_ready");

    // Add draft inline comments and batch send
    store.comments.set("c-1", {
      id: "c-1",
      runId: run.id,
      filePath: "src/b.ts",
      line: 20,
      side: "new",
      body: "Validate empty string",
      status: "draft",
      createdAt: "2026-11-25T10:00:00.000Z",
    });
    store.comments.set("c-2", {
      id: "c-2",
      runId: run.id,
      filePath: "src/a.ts",
      line: 5,
      side: "old",
      body: "Keep legacy export",
      status: "draft",
      createdAt: "2026-11-25T10:01:00.000Z",
    });

    expect(engine.sendInlineComments(run.id)).toMatchObject({ state: "queued" });
    expect(store.comments.get("c-1")?.status).toBe("sent");
    expect(store.comments.get("c-2")?.status).toBe("sent");
    const followUpEvents = store.listEvents(run.id).filter((event) =>
      event.kind === "comment_batch" || event.title === "Follow-up queued",
    );
    expect(followUpEvents).toMatchObject([
      { kind: "comment_batch", title: "Sent 2 inline review comment(s) to Agent" },
      { kind: "state", title: "Follow-up queued" },
    ]);

    await waitFor(() => receivedInputs.length === 2 && store.getRun(run.id)?.state === "inbox_ready");

    expect(receivedInputs[1].sessionId).toBe("persisted-sess");
    expect(receivedInputs[1].prompt).toContain("### `src/a.ts`");
    expect(receivedInputs[1].prompt).toContain("Line 5 (old): Keep legacy export");
    expect(receivedInputs[1].prompt).toContain("Line 20 (new): Validate empty string");
    // Worktree was prepared once and reused
    expect(worktrees.prepare).toHaveBeenCalledTimes(1);

    // Follow up with DesignModeCapture
    const capture: DesignModeCapture = {
      url: "http://127.0.0.1:5173/settings",
      selector: ".save-btn",
      tagName: "BUTTON",
      textSnippet: "Save",
      outerHtml: '<button class="save-btn">Save</button>',
      computedStyles: { color: "red" },
      boundingBox: { x: 10, y: 20, width: 80, height: 32 },
      capturedAt: "2026-11-25T10:05:00.000Z",
    };
    engine.followUp(run.id, "Change button color to blue", [capture]);
    await waitFor(() => receivedInputs.length === 3 && store.getRun(run.id)?.state === "inbox_ready");
    await engine.stop();

    expect(browser.getCaptures(run.id)).toHaveLength(1);
    expect(receivedInputs[2].sessionId).toBe("persisted-sess");
    expect(receivedInputs[2].prompt).toContain("`.save-btn`");
    expect(receivedInputs[2].prompt).toContain("Change button color to blue");
  });

  it("handles AgentUsageLimitError with resetsAt + 60s auto-resume and unknown exponential backoff", async () => {
    vi.useFakeTimers();
    try {
      const baseNow = Date.parse("2026-11-25T12:00:00.000Z");
      vi.setSystemTime(baseNow);

      const store = new InMemoryAutopilotStore();
      store.projects.set("proj-1", makeProject({ verifyCommands: [] }));

      let turn = 0;
      const sessions: Array<string | undefined> = [];
      const codex: AgentBackend = {
        id: "codex",
        label: "Codex",
        capabilities: {
          enforcesReadOnly: true,
          resume: true,
          approvals: true,
          questions: true,
          locations: ["local"],
        },
        availability: async () => ({ ok: true }),
        run: async (input) => {
          turn += 1;
          sessions.push(input.sessionId);
          input.onSession?.("rl-session-1");
          if (turn === 1) {
            throw new AgentUsageLimitError("5-hour limit hit", Date.now() + 120_000);
          }
          return { sessionId: "rl-session-1", text: "Resumed and completed." };
        },
      };

      const engine = new AutopilotEngine({
        store,
        backends: new AgentBackendRegistry([codex]),
        worktrees: makeWorktreeStub(),
        verifier: { runSuite: vi.fn(), runCrossReview: vi.fn() },
        control: makeControlStub(),
        now: () => Date.now(),
      });

      engine.start();
      const run = engine.enqueue({ projectId: "proj-1", goal: "Long refactor" });

      await vi.advanceTimersByTimeAsync(10);
      const limitedRun = store.getRun(run.id)!;
      expect(limitedRun.state).toBe("rate_limited");
      expect(Date.parse(limitedRun.rateLimitResetsAt!)).toBe(
        baseNow + 120_000 + RATE_LIMIT_SAFETY_MARGIN_MS,
      );

      // Advance past resetsAt + 60s safety margin
      await vi.advanceTimersByTimeAsync(120_000 + RATE_LIMIT_SAFETY_MARGIN_MS + 50);

      expect(store.getRun(run.id)?.state).toBe("inbox_ready");
      expect(sessions).toEqual([undefined, "rl-session-1"]);

      // Test unknown resetsAt exponential backoff: 30m -> 60m -> 120m -> 240m
      const backoffExpectedMinutes = [30, 60, 120, 240, 240];
      const alwaysLimited: AgentBackend = {
        ...codex,
        id: "claude",
        run: async () => {
          throw new AgentUsageLimitError("Quota exceeded");
        },
      };
      const engine2 = new AutopilotEngine({
        store,
        backends: new AgentBackendRegistry([alwaysLimited]),
        worktrees: makeWorktreeStub(),
        verifier: { runSuite: vi.fn(), runCrossReview: vi.fn() },
        control: makeControlStub(),
        now: () => Date.now(),
      });
      engine2.start();
      const run2 = engine2.enqueue({
        projectId: "proj-1",
        goal: "Test backoff",
        backend: "claude",
      });

      for (const expectedMin of backoffExpectedMinutes) {
        const before = Date.now();
        await vi.advanceTimersByTimeAsync(10);
        const cur = store.getRun(run2.id)!;
        expect(cur.state).toBe("rate_limited");
        const deltaMin = Math.round((Date.parse(cur.rateLimitResetsAt!) - before) / 60_000);
        expect(deltaMin).toBe(expectedMin);
        await vi.advanceTimersByTimeAsync(expectedMin * 60_000);
      }

      await engine.stop();
      await engine2.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("enforces sub-worker depth limit, read-only inheritance, and waitSubWorker resolution", async () => {
    const store = new InMemoryAutopilotStore();
    store.settings.maxSubWorkerDepth = 2;
    store.projects.set("proj-1", makeProject({ verifyCommands: [] }));

    const capturedReadOnly: boolean[] = [];
    let releaseParent: (() => void) | undefined;
    const codex: AgentBackend = {
      id: "codex",
      label: "Codex",
      capabilities: {
        enforcesReadOnly: true,
        resume: true,
        approvals: true,
        questions: true,
        locations: ["local"],
      },
      availability: async () => ({ ok: true }),
      run: async (input) => {
        if (input.prompt.includes("Audit parent")) {
          await new Promise<void>((resolve) => {
            releaseParent = resolve;
          });
          return { sessionId: "parent-sess", text: "Parent done." };
        }
        capturedReadOnly.push(Boolean(input.readOnly));
        await new Promise((r) => setTimeout(r, 20));
        return { sessionId: "sub-sess", text: "Sub-worker analysis done." };
      },
    };

    const engine = new AutopilotEngine({
      store,
      backends: new AgentBackendRegistry([codex]),
      worktrees: makeWorktreeStub(),
      verifier: { runSuite: vi.fn(), runCrossReview: vi.fn() },
      control: makeControlStub(),
    });

    engine.start();
    const parentRun = engine.enqueue({
      projectId: "proj-1",
      goal: "Audit parent",
      kind: "audit",
      readOnly: true,
    });
    await waitFor(() => releaseParent !== undefined);

    // Depth limit enforced
    await expect(
      engine.spawnSubWorker(parentRun.id, 2, { prompt: "Too deep" }),
    ).rejects.toThrow(/depth limit exceeded/i);

    // Valid spawn at depth 0 inherits readOnly=true even when req.readOnly=false
    const spawned = await engine.spawnSubWorker(parentRun.id, 0, {
      prompt: "Inspect auth module",
      readOnly: false,
    });
    expect(spawned.readOnly).toBe(true);
    expect(spawned.state).toBe("running");

    const finished = await engine.waitSubWorker(spawned.id, 5_000);
    expect(finished.state).toBe("completed");
    expect(finished.result).toBe("Sub-worker analysis done.");
    expect(capturedReadOnly).toEqual([true]);

    releaseParent!();
    await waitFor(() => store.getRun(parentRun.id)?.state === "silent_done");
    await engine.stop();
  });

  it("executes human-confirmed ship actions (commit, create_pr, merge, discard) and completes linked tasks", async () => {
    const store = new InMemoryAutopilotStore();
    store.projects.set("proj-1", makeProject({ baseBranch: "main" }));

    const worktrees = makeWorktreeStub();
    const forge: AutopilotForgePort = {
      createPullRequest: vi.fn(async () => ({
        url: "https://github.com/org/repo/pull/99",
        number: 99,
      })),
    };
    const tasks: AutopilotTaskPort = {
      completeTask: vi.fn(),
    };

    const engine = new AutopilotEngine({
      store,
      backends: new AgentBackendRegistry(),
      worktrees,
      verifier: { runSuite: vi.fn(), runCrossReview: vi.fn() },
      forge,
      control: makeControlStub(),
      tasks,
    });

    const makeReadyRun = (taskId?: string): AutopilotRun => {
      const r = engine.enqueue({ projectId: "proj-1", goal: "Ship feature", taskId });
      return store.updateRun(r.id, {
        state: "inbox_ready",
        summary: "Implemented feature cleanly.",
        worktree: {
          mode: "worktree",
          location: { kind: "local" },
          repoPath: "/workspace/repo",
          workPath: `/tmp/wt/${r.id}`,
          branch: `moshi/ap-${r.id.slice(0, 6)}`,
          baseCommit: "1111111",
        },
      });
    };

    // 1. commit
    const rCommit = makeReadyRun();
    const commitRes = await engine.ship({
      runId: rCommit.id,
      action: "commit",
      commitMessage: "feat: add autopilot",
    });
    expect(commitRes.ok).toBe(true);
    expect(commitRes.commitSha).toBe("abc1234567890");

    // 2. create_pr (commits dirty, pushes, opens PR, completes linked task)
    const rPr = makeReadyRun("task-42");
    const prRes = await engine.ship({
      runId: rPr.id,
      action: "create_pr",
      prTitle: "Add Autopilot",
    });
    expect(prRes.ok).toBe(true);
    expect(prRes.url).toBe("https://github.com/org/repo/pull/99");
    expect(store.getRun(rPr.id)?.state).toBe("pr_opened");
    expect(store.getRun(rPr.id)?.shipUrl).toBe("https://github.com/org/repo/pull/99");
    expect(worktrees.pushBranch).toHaveBeenCalledTimes(1);
    expect(tasks.completeTask).toHaveBeenCalledWith("task-42");

    // 3. merge + cleanWorktree + completes linked task
    const rMerge = makeReadyRun("task-43");
    const mergeRes = await engine.ship({
      runId: rMerge.id,
      action: "merge",
      cleanWorktree: true,
    });
    expect(mergeRes.ok).toBe(true);
    expect(store.getRun(rMerge.id)?.state).toBe("merged");
    expect(store.getRun(rMerge.id)?.worktree?.cleaned).toBe(true);
    expect(worktrees.cleanup).toHaveBeenCalledTimes(1);
    expect(tasks.completeTask).toHaveBeenCalledWith("task-43");

    // Merged is merged, also when the worktree has to stay.
    const rKept = makeReadyRun("task-44");
    vi.mocked(worktrees.cleanup).mockRejectedValueOnce(new Error("it holds another repository"));
    expect(await engine.ship({ runId: rKept.id, action: "merge", cleanWorktree: true }))
      .toMatchObject({ ok: true, message: expect.stringContaining("The worktree was kept: it holds another repository") });
    expect(store.getRun(rKept.id)).toMatchObject({ state: "merged", worktree: expect.not.objectContaining({ cleaned: true }) });
    expect(tasks.completeTask).toHaveBeenCalledWith("task-44");
    vi.mocked(worktrees.cleanup).mockClear();

    // 4. discard
    const rDiscard = makeReadyRun();
    const discardRes = await engine.ship({ runId: rDiscard.id, action: "discard" });
    expect(discardRes.ok).toBe(true);
    expect(store.getRun(rDiscard.id)?.state).toBe("discarded");
    expect(worktrees.cleanup).toHaveBeenCalledTimes(1);
  });

  it("builds safe terminalResumeCommand and enforces maxConcurrentRuns + startup recovery", async () => {
    const store = new InMemoryAutopilotStore();
    store.settings.maxConcurrentRuns = 1;
    store.projects.set(
      "proj-ssh",
      makeProject({
        id: "proj-ssh",
        location: { kind: "ssh", hostId: "gpu-1" },
        path: "/srv/ml",
        verifyCommands: [],
      }),
    );
    store.projects.set("proj-local", makeProject({ id: "proj-local", verifyCommands: [] }));

    let runningNow = 0;
    let maxObservedConcurrency = 0;
    const codex: AgentBackend = {
      id: "codex",
      label: "Codex",
      capabilities: {
        enforcesReadOnly: true,
        resume: true,
        approvals: true,
        questions: true,
        locations: ["local", "ssh"],
      },
      availability: async () => ({ ok: true }),
      run: async () => {
        runningNow += 1;
        maxObservedConcurrency = Math.max(maxObservedConcurrency, runningNow);
        await new Promise((r) => setTimeout(r, 30));
        runningNow -= 1;
        return { sessionId: "sess_abc;rm -rf /", text: "ok" };
      },
    };

    const engine = new AutopilotEngine({
      store,
      backends: new AgentBackendRegistry([codex]),
      worktrees: makeWorktreeStub(),
      verifier: { runSuite: vi.fn(), runCrossReview: vi.fn() },
      control: makeControlStub(),
    });

    // Simulate an interrupted run before engine.start()
    const interrupted = engine.enqueue({ projectId: "proj-local", goal: "Interrupted job" });
    store.updateRun(interrupted.id, { state: "running" });
    const second = engine.enqueue({ projectId: "proj-local", goal: "Second job" });

    engine.start();
    await waitFor(
      () =>
        store.getRun(interrupted.id)?.state === "inbox_ready" &&
        store.getRun(second.id)?.state === "inbox_ready",
    );
    await engine.stop();

    expect(maxObservedConcurrency).toBe(1);

    // Terminal resume command safely POSIX-quotes suspicious sessionId
    const resumeInfo = engine.terminalResumeCommand(interrupted.id);
    expect(resumeInfo.command).toBe("codex resume 'sess_abc;rm -rf /'");
    expect(resumeInfo.cwd).toBe(`/tmp/worktrees/${interrupted.id}`);
    expect(resumeInfo.hostId).toBeUndefined();

    const sshRun = engine.enqueue({
      projectId: "proj-ssh",
      goal: "Remote run",
      backend: "claude",
    });
    store.updateRun(sshRun.id, { sessionId: "claude-123" });
    const sshResume = engine.terminalResumeCommand(sshRun.id);
    expect(sshResume).toEqual({
      command: "claude --resume claude-123",
      cwd: "/srv/ml",
      hostId: "gpu-1",
    });
  });

  it("fails the run cleanly when maxVerifyRetries is exhausted", async () => {
    const store = new InMemoryAutopilotStore();
    store.settings.defaultMaxVerifyRetries = 1;
    store.projects.set("proj-1", makeProject({ verifyCommands: ["npm test"] }));

    const codex: AgentBackend = {
      id: "codex",
      label: "Codex",
      capabilities: {
        enforcesReadOnly: true,
        resume: true,
        approvals: true,
        questions: true,
        locations: ["local"],
      },
      availability: async () => ({ ok: true }),
      run: async () => ({ sessionId: "s-fail", text: "Attempted fix" }),
    };

    const verifier: AutopilotVerifierPort = {
      runSuite: vi.fn(async (_l, _c, _cmds, opts): Promise<RunVerificationRecord> => ({
        passed: false,
        attempt: opts?.attempt ?? 1,
        at: new Date().toISOString(),
        checks: [{ command: "npm test", exitCode: 1, output: "still broken", durationMs: 10 }],
      })),
      runCrossReview: vi.fn(),
    };

    const notifications: AutopilotNotificationEvent[] = [];
    const engine = new AutopilotEngine({
      store,
      backends: new AgentBackendRegistry([codex]),
      worktrees: makeWorktreeStub(),
      verifier,
      control: makeControlStub(),
      notifier: { notify: (ev) => notifications.push(ev) },
    });

    engine.start();
    const run = engine.enqueue({ projectId: "proj-1", goal: "Unfixable test" });
    await waitFor(() => store.getRun(run.id)?.state === "failed");
    await engine.stop();

    const finalRun = store.getRun(run.id)!;
    expect(finalRun.rounds).toBe(2); // initial + 1 retry
    expect(finalRun.verifyRetries).toBe(1);
    expect(finalRun.failure).toContain("npm test");
    expect(notifications.some((n) => n.kind === "failed" && n.runId === run.id)).toBe(true);
  });

  it("supports pause, resume, cancel, and direct raiseDecisionGate calls", async () => {
    const store = new InMemoryAutopilotStore();
    store.projects.set("proj-1", makeProject({ verifyCommands: [] }));

    let turnCount = 0;
    const codex: AgentBackend = {
      id: "codex",
      label: "Codex",
      capabilities: {
        enforcesReadOnly: true,
        resume: true,
        approvals: true,
        questions: true,
        locations: ["local"],
      },
      availability: async () => ({ ok: true }),
      run: async (input) => {
        turnCount += 1;
        if (turnCount === 1) {
          await new Promise<void>((resolve, reject) => {
            input.signal?.addEventListener("abort", () => reject(new Error("Aborted")), {
              once: true,
            });
            setTimeout(resolve, 10_000);
          });
        }
        return { sessionId: "s-pr", text: "Completed after resume" };
      },
    };

    const engine = new AutopilotEngine({
      store,
      backends: new AgentBackendRegistry([codex]),
      worktrees: makeWorktreeStub(),
      verifier: { runSuite: vi.fn(), runCrossReview: vi.fn() },
      control: makeControlStub(),
    });

    engine.start();
    const run = engine.enqueue({ projectId: "proj-1", goal: "Pausable job" });
    await waitFor(() => store.getRun(run.id)?.state === "running");

    engine.pause(run.id);
    expect(store.getRun(run.id)?.state).toBe("paused");
    await new Promise((r) => setTimeout(r, 20));
    expect(store.getRun(run.id)?.state).toBe("paused");

    // Direct raiseDecisionGate (as invoked by `moshi ask`)
    const gatePromise = engine.raiseDecisionGate(run.id, {
      title: "DB migration",
      question: "Drop legacy column?",
      options: ["Yes", "No"],
    });
    expect(store.getRun(run.id)?.state).toBe("waiting_decision");
    const openGate = store.listDecisions(run.id).find((d) => d.status === "open")!;
    engine.answerDecision(openGate.id, "No", "desktop");
    await expect(gatePromise).resolves.toBe("No");

    // Pause again and resume to finish
    engine.pause(run.id);
    engine.resume(run.id);
    await waitFor(() => store.getRun(run.id)?.state === "inbox_ready");

    // Cancel a queued run
    const toCancel = engine.enqueue({ projectId: "proj-1", goal: "Cancel me" });
    engine.cancel(toCancel.id);
    expect(store.getRun(toCancel.id)?.state).toBe("cancelled");

    await engine.stop();
  });

  it("issues independent per-worker grants, passes extraEnv/sshExtraArgs/readOnlyPolicy, and uses unique workerId for sub-worker worktrees (Fixes #2, #4, #12)", async () => {
    const store = new InMemoryAutopilotStore();
    store.projects.set("proj-1", makeProject({ verifyCommands: [] }));

    const capturedInputs: Array<
      AgentRunInput & {
        extraEnv?: Record<string, string>;
        readOnlyPolicy?: string;
        sshExtraArgs?: readonly string[];
      }
    > = [];
    let releaseParent: (() => void) | undefined;
    const codex: AgentBackend = {
      id: "codex",
      label: "Codex",
      capabilities: {
        enforcesReadOnly: true,
        resume: true,
        approvals: true,
        questions: true,
        locations: ["local", "ssh"],
      },
      availability: async () => ({ ok: true }),
      run: async (input) => {
        if (input.prompt.includes("Implement feature")) {
          await new Promise<void>((resolve) => {
            releaseParent = resolve;
          });
          return { sessionId: "parent-sess", text: "Parent done" };
        }
        capturedInputs.push(input as (typeof capturedInputs)[number]);
        return { sessionId: "sw-sess", text: "Sub-worker done" };
      },
    };

    const childRevoke = vi.fn();
    const control: AutopilotControlPort = {
      issueGrant: vi.fn((runId, depth, options) => ({
        runId,
        token: `tok-${runId}-${depth}-${options?.workerId ?? "main"}`,
        apiUrl: "http://127.0.0.1:43210",
        depth,
        cliPath: "/usr/local/bin/moshi",
        extraEnv: {
          MOSHI_API_URL: "http://127.0.0.1:49999",
          MOSHI_RUN_TOKEN: `tok-${runId}-${depth}-${options?.workerId ?? "main"}`,
          MOSHI_RUN_ID: runId,
        },
        sshExtraArgs: ["-R", "127.0.0.1:49999:127.0.0.1:43210"],
        revoke: childRevoke,
      })),
      revokeGrant: vi.fn(),
      revokeWorker: vi.fn(),
    };

    const worktrees = makeWorktreeStub();
    const engine = new AutopilotEngine({
      store,
      backends: new AgentBackendRegistry([codex]),
      worktrees,
      verifier: { runSuite: vi.fn(), runCrossReview: vi.fn() },
      control,
    });

    // Writable parent run
    engine.start();
    const parentRun = engine.enqueue({
      projectId: "proj-1",
      goal: "Implement feature",
      readOnly: false,
    });
    await waitFor(() => releaseParent !== undefined);

    // 1. Read-only sub-worker under writable parent receives readOnly: true in issueGrant
    const roWorker = await engine.spawnSubWorker(parentRun.id, 0, {
      prompt: "Audit diff",
      readOnly: true,
    });
    const roFinished = await engine.waitSubWorker(roWorker.id, 5_000);
    expect(roFinished.state).toBe("completed");

    expect(control.issueGrant).toHaveBeenCalledWith(parentRun.id, 1, {
      readOnly: true,
      workerId: roWorker.id,
      location: { kind: "local" },
    });
    expect(childRevoke).toHaveBeenCalledTimes(1);
    expect(control.revokeWorker).toHaveBeenCalledWith(roWorker.id);
    // Parent run's grant must NOT be revoked when a sub-worker exits.
    expect(control.revokeGrant).not.toHaveBeenCalled();

    expect(capturedInputs[0].readOnlyPolicy).toBe("autopilot");
    expect(capturedInputs[0].extraEnv).toEqual({
      MOSHI_API_URL: "http://127.0.0.1:49999",
      MOSHI_RUN_TOKEN: `tok-${parentRun.id}-1-${roWorker.id}`,
      MOSHI_RUN_ID: parentRun.id,
    });
    expect(capturedInputs[0].sshExtraArgs).toEqual(["-R", "127.0.0.1:49999:127.0.0.1:43210"]);
    expect(capturedInputs[0].prompt).not.toContain(`tok-${parentRun.id}-1-${roWorker.id}`);

    // 2. Writable sub-worker with worktree=true passes unique workerId (NOT parentRunId-sw-...) to prepare()
    const wtWorker = await engine.spawnSubWorker(parentRun.id, 0, {
      prompt: "Parallel fix",
      readOnly: false,
      worktree: true,
    });
    await engine.waitSubWorker(wtWorker.id, 5_000);
    expect(worktrees.prepare).toHaveBeenCalledWith(
      store.getProject("proj-1"),
      wtWorker.id,
      false,
      expect.any(Function),
    );
    expect(wtWorker.id).not.toContain(parentRun.id);

    releaseParent!();
    await waitFor(() => store.getRun(parentRun.id)?.state === "inbox_ready");
    await engine.stop();
  });

  it("uses autopilotClassifyRisk in classifyAutopilotApproval for GitLab hard-floor and prod/deploy actions (Fix #3)", () => {
    expect(
      classifyAutopilotApproval(
        {
          title: "Merge MR",
          detail: "glab mr merge 15",
          riskDetail: "glab mr merge 15",
          tool: "Bash",
        },
        "/tmp/wt",
      ),
    ).toMatchObject({ action: "require_approval", risk: "hard_floor" });

    expect(
      classifyAutopilotApproval(
        {
          title: "Create release",
          detail: "glab release create v1.0.0",
          riskDetail: "glab release create v1.0.0",
          tool: "Bash",
        },
        "/tmp/wt",
      ),
    ).toMatchObject({ action: "require_approval", risk: "hard_floor" });

    expect(
      classifyAutopilotApproval(
        {
          title: "Deploy prod",
          detail: "scripts/deploy.sh --env production",
          riskDetail: "scripts/deploy.sh --env production",
          tool: "Bash",
        },
        "/tmp/wt",
      ),
    ).toMatchObject({ action: "require_approval", risk: "hard_floor" });

    expect(
      classifyAutopilotApproval(
        {
          title: "List MRs",
          detail: "glab mr list",
          riskDetail: "glab mr list",
          tool: "Bash",
        },
        "/tmp/wt",
      ),
    ).toEqual({ action: "auto_approve" });
  });

  it("always re-acquires direct_lock on followUp/recovery and re-queues cleanly on DirectLockBusyError (Fix #5)", async () => {
    const store = new InMemoryAutopilotStore();
    store.projects.set(
      "proj-direct",
      makeProject({ id: "proj-direct", isolation: "direct_lock", verifyCommands: [] }),
    );

    let lockHolder: string | undefined;
    const acquireLock = vi.fn((projectId: string, runId: string) => {
      if (lockHolder && lockHolder !== runId) {
        const err = new Error(
          `Project "${projectId}" direct_lock is already held by run "${lockHolder}"`,
        );
        err.name = "DirectLockBusyError";
        throw err;
      }
      lockHolder = runId;
    });
    const releaseLock = vi.fn((_projectId: string, runId: string) => {
      if (lockHolder === runId) lockHolder = undefined;
    });

    const codex: AgentBackend = {
      id: "codex",
      label: "Codex",
      capabilities: {
        enforcesReadOnly: true,
        resume: true,
        approvals: true,
        questions: true,
        locations: ["local"],
      },
      availability: async () => ({ ok: true }),
      run: async () => ({ sessionId: "s-direct", text: "Done" }),
    };

    const engine = new AutopilotEngine({
      store,
      backends: new AgentBackendRegistry([codex]),
      worktrees: makeWorktreeStub({ acquireLock, releaseLock }),
      verifier: { runSuite: vi.fn(), runCrossReview: vi.fn() },
      control: makeControlStub(),
    });

    // Simulate a recovered run that already has run.worktree set, while another run holds direct_lock.
    lockHolder = "other-active-run";
    const run = engine.enqueue({ projectId: "proj-direct", goal: "Recovered edit" });
    store.updateRun(run.id, {
      worktree: {
        mode: "direct_lock",
        location: { kind: "local" },
        repoPath: "/workspace/repo",
        workPath: "/workspace/repo",
      },
    });

    engine.start();
    await waitFor(() => acquireLock.mock.calls.length >= 1);
    await new Promise((r) => setTimeout(r, 30));

    // Must remain queued (not failed!) and MUST NOT release the other run's lock.
    expect(store.getRun(run.id)?.state).toBe("queued");
    expect(lockHolder).toBe("other-active-run");
    expect(store.listEvents(run.id).some((e) => /direct_lock/i.test(e.title))).toBe(true);

    // Once the other run releases the lock and retry occurs, the run acquires the lock and finishes.
    lockHolder = undefined;
    engine.resume(run.id);
    // resume() on queued returns early; let's force a followUp or wait for backoff timer (1s)
    await waitFor(() => store.getRun(run.id)?.state === "inbox_ready", 3_000);
    expect(lockHolder).toBe(run.id);

    await engine.stop();
  });

  it("binds sub-worker lifecycle to parent run: waits before verify/inbox and aborts children on pause/cancel (Fix #6)", async () => {
    const store = new InMemoryAutopilotStore();
    store.projects.set("proj-1", makeProject({ verifyCommands: ["npm test"] }));

    const timeline: string[] = [];
    let engineRef: AutopilotEngine | undefined;
    let activeParentRunId = "";

    const codex: AgentBackend = {
      id: "codex",
      label: "Codex",
      capabilities: {
        enforcesReadOnly: true,
        resume: true,
        approvals: true,
        questions: true,
        locations: ["local"],
      },
      availability: async () => ({ ok: true }),
      run: async (input) => {
        if (input.prompt.includes("CHILD_WAIT_BEFORE_VERIFY")) {
          await new Promise((r) => setTimeout(r, 60));
          timeline.push("subworker_done");
          return { sessionId: "child-1", text: "child done" };
        }
        if (input.prompt.includes("CHILD_ABORT_ON_PAUSE")) {
          await new Promise<void>((resolve, reject) => {
            input.signal?.addEventListener(
              "abort",
              () => {
                timeline.push("child_aborted");
                reject(new Error("Child aborted"));
              },
              { once: true },
            );
            setTimeout(resolve, 10_000);
          });
          return { sessionId: "child-2", text: "never" };
        }
        if (input.prompt.includes("PARENT_WITH_CHILD_VERIFY")) {
          await engineRef!.spawnSubWorker(activeParentRunId, 0, {
            prompt: "CHILD_WAIT_BEFORE_VERIFY",
            readOnly: true,
          });
          timeline.push("parent_turn_done");
          return { sessionId: "parent-1", text: "parent done" };
        }
        // PARENT_ABORT_TEST: spawn a long-running child then wait until aborted
        await engineRef!.spawnSubWorker(activeParentRunId, 0, {
          prompt: "CHILD_ABORT_ON_PAUSE",
          readOnly: true,
        });
        await new Promise<void>((resolve, reject) => {
          input.signal?.addEventListener("abort", () => reject(new Error("Parent aborted")), {
            once: true,
          });
          setTimeout(resolve, 10_000);
        });
        return { sessionId: "parent-2", text: "never" };
      },
    };

    const verifier: AutopilotVerifierPort = {
      runSuite: vi.fn(async (_l, _c, _cmds, opts): Promise<RunVerificationRecord> => {
        timeline.push("verify_started");
        return {
          passed: true,
          attempt: opts?.attempt ?? 1,
          at: new Date().toISOString(),
          checks: [{ command: "npm test", exitCode: 0, output: "ok", durationMs: 5 }],
        };
      }),
      runCrossReview: vi.fn(async () => undefined),
    };

    const engine = new AutopilotEngine({
      store,
      backends: new AgentBackendRegistry([codex]),
      worktrees: makeWorktreeStub(),
      verifier,
      control: makeControlStub(),
    });
    engineRef = engine;
    engine.start();

    // Case 1: parent turn finishes while sub-worker is still running; verify MUST wait for sub-worker.
    const r1 = engine.enqueue({ projectId: "proj-1", goal: "PARENT_WITH_CHILD_VERIFY" });
    activeParentRunId = r1.id;
    await waitFor(() => store.getRun(r1.id)?.state === "inbox_ready");
    expect(timeline).toEqual(["parent_turn_done", "subworker_done", "verify_started"]);

    // Case 2: pausing parent immediately aborts linked sub-worker.
    timeline.length = 0;
    const r2 = engine.enqueue({ projectId: "proj-1", goal: "PARENT_ABORT_TEST" });
    activeParentRunId = r2.id;
    await waitFor(() => store.listSubWorkers(r2.id).length === 1);
    engine.pause(r2.id);
    await waitFor(() => store.listSubWorkers(r2.id)[0].state === "cancelled");
    expect(timeline).toContain("child_aborted");

    await engine.stop();
  });

  it("enforces ship() mutex, active-state gate, hasUncommittedChanges check, and discard settlement before cleanup (Fixes #7, #13)", async () => {
    const store = new InMemoryAutopilotStore();
    store.projects.set("proj-1", makeProject({ verifyCommands: [] }));

    let releaseCommit: (() => void) | undefined;
    const commitAll = vi.fn(
      () =>
        new Promise<{ commitSha: string }>((resolve) => {
          releaseCommit = () => resolve({ commitSha: "aaa111222" });
        }),
    );
    const hasUncommittedChanges = vi.fn(async () => false);
    const hasChanges = vi.fn(async () => true);
    const cleanup = vi.fn(async (_project: AutopilotProject, _worktree: RunWorktreeInfo) => undefined);

    const forge: AutopilotForgePort = {
      createPullRequest: vi.fn(async () => ({ url: "https://github.com/org/repo/pull/7" })),
    };

    let parentSettled = false;
    let childSettled = false;
    let engineRef: AutopilotEngine | undefined;
    let activeDiscardRunId = "";

    const codex: AgentBackend = {
      id: "codex",
      label: "Codex",
      capabilities: {
        enforcesReadOnly: true,
        resume: true,
        approvals: true,
        questions: true,
        locations: ["local"],
      },
      availability: async () => ({ ok: true }),
      run: async (input) => {
        if (input.prompt.includes("DISCARD_CHILD")) {
          await new Promise<void>((resolve) => {
            input.signal?.addEventListener(
              "abort",
              () => {
                setTimeout(() => {
                  childSettled = true;
                  resolve();
                }, 40);
              },
              { once: true },
            );
          });
          return { sessionId: "c", text: "" };
        }
        await engineRef!.spawnSubWorker(activeDiscardRunId, 0, {
          prompt: "DISCARD_CHILD",
          readOnly: true,
        });
        await new Promise<void>((resolve) => {
          input.signal?.addEventListener(
            "abort",
            () => {
              setTimeout(() => {
                parentSettled = true;
                resolve();
              }, 30);
            },
            { once: true },
          );
        });
        return { sessionId: "p", text: "" };
      },
    };

    const worktrees = makeWorktreeStub({
      commitAll,
      hasChanges,
      hasUncommittedChanges,
      cleanup: vi.fn(async (p, wt) => {
        // Both parent and child MUST have settled before cleanup runs!
        expect(parentSettled).toBe(true);
        expect(childSettled).toBe(true);
        await cleanup(p, wt);
      }),
    });

    const engine = new AutopilotEngine({
      store,
      backends: new AgentBackendRegistry([codex]),
      worktrees,
      verifier: { runSuite: vi.fn(), runCrossReview: vi.fn() },
      forge,
      control: makeControlStub(),
    });
    engineRef = engine;

    // 1. State gate rejects commit/create_pr/merge on active/queued runs.
    const queuedRun = engine.enqueue({ projectId: "proj-1", goal: "Still queued" });
    store.updateRun(queuedRun.id, {
      worktree: { mode: "worktree", location: { kind: "local" }, repoPath: "/workspace/repo", workPath: "/wt/1", branch: "b1" },
    });
    await expect(engine.ship({ runId: queuedRun.id, action: "commit" })).rejects.toThrow(
      /while run .* is active/i,
    );
    await expect(engine.ship({ runId: queuedRun.id, action: "create_pr" })).rejects.toThrow(
      /while run .* is active/i,
    );
    await expect(engine.ship({ runId: queuedRun.id, action: "merge" })).rejects.toThrow(
      /while run .* is active/i,
    );

    // 2. Mutex rejects concurrent ship() calls on the same run.
    store.updateRun(queuedRun.id, { state: "inbox_ready" });
    const firstShip = engine.ship({ runId: queuedRun.id, action: "commit" });
    await waitFor(() => releaseCommit !== undefined);
    await expect(engine.ship({ runId: queuedRun.id, action: "create_pr" })).rejects.toThrow(
      "该任务正在执行交付操作，请稍候",
    );
    releaseCommit!();
    await firstShip;

    // 3. Fix #13: create_pr & merge skip commitAll when hasUncommittedChanges() is false (even when hasChanges() is true).
    commitAll.mockClear();
    const prResult = await engine.ship({ runId: queuedRun.id, action: "create_pr" });
    expect(prResult.ok).toBe(true);
    expect(hasUncommittedChanges).toHaveBeenCalledTimes(1);
    expect(commitAll).not.toHaveBeenCalled();

    const mergeResult = await engine.ship({ runId: queuedRun.id, action: "merge" });
    expect(mergeResult.ok).toBe(true);
    expect(hasUncommittedChanges).toHaveBeenCalledTimes(2);
    expect(commitAll).not.toHaveBeenCalled();

    // 4. Discard awaits BOTH parent run and sub-worker termination before calling cleanup().
    engine.start();
    const activeRun = engine.enqueue({ projectId: "proj-1", goal: "DISCARD_PARENT" });
    activeDiscardRunId = activeRun.id;
    await waitFor(() => store.listSubWorkers(activeRun.id).length === 1);

    const discardRes = await engine.ship({ runId: activeRun.id, action: "discard" });
    expect(discardRes.ok).toBe(true);
    expect(parentSettled).toBe(true);
    expect(childSettled).toBe(true);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(store.getRun(activeRun.id)?.state).toBe("discarded");

    await engine.stop();
  });

  it("preserves per-run verifyCommands & crossReviewEnabled across engine restarts (Fix #8)", async () => {
    const store = new InMemoryAutopilotStore();
    store.projects.set(
      "proj-1",
      makeProject({ verifyCommands: ["project-default-cmd"], crossReviewEnabled: false }),
    );

    const codex: AgentBackend = {
      id: "codex",
      label: "Codex",
      capabilities: {
        enforcesReadOnly: true,
        resume: true,
        approvals: true,
        questions: true,
        locations: ["local"],
      },
      availability: async () => ({ ok: true }),
      run: async () => ({ sessionId: "s-restart", text: "Done" }),
    };

    const verifier1: AutopilotVerifierPort = {
      runSuite: vi.fn(),
      runCrossReview: vi.fn(),
    };
    // Engine 1 enqueues with custom overrides, then stops before running.
    const engine1 = new AutopilotEngine({
      store,
      backends: new AgentBackendRegistry([codex]),
      worktrees: makeWorktreeStub(),
      verifier: verifier1,
      control: makeControlStub(),
    });
    const run = engine1.enqueue({
      projectId: "proj-1",
      goal: "Custom verify & review",
      verifyCommands: ["custom-verify-cmd"],
      crossReviewEnabled: true,
    });
    expect(run.verifyCommands).toEqual(["custom-verify-cmd"]);
    expect(run.crossReviewEnabled).toBe(true);
    await engine1.stop();

    // Fresh Engine 2 instance (simulated app restart) picks up persisted run overrides.
    const verifier2: AutopilotVerifierPort = {
      runSuite: vi.fn(async (_l, _c, cmds: readonly string[], opts): Promise<RunVerificationRecord> => ({
        passed: true,
        attempt: opts?.attempt ?? 1,
        at: new Date().toISOString(),
        checks: cmds.map((command) => ({ command, exitCode: 0, output: "ok", durationMs: 5 })),
      })),
      runCrossReview: vi.fn(async (req): Promise<RunCrossReviewRecord> => ({
        backend: "claude",
        verdict: "approve",
        findings: "Looks good",
        attempt: req.attempt,
        at: new Date().toISOString(),
      })),
    };

    const engine2 = new AutopilotEngine({
      store,
      backends: new AgentBackendRegistry([codex]),
      worktrees: makeWorktreeStub(),
      verifier: verifier2,
      control: makeControlStub(),
    });
    engine2.start();
    await waitFor(() => store.getRun(run.id)?.state === "inbox_ready");
    await engine2.stop();

    expect(verifier2.runSuite).toHaveBeenCalledWith(
      { kind: "local" },
      expect.any(String),
      ["custom-verify-cmd"],
      expect.any(Object),
    );
    expect(verifier2.runCrossReview).toHaveBeenCalledTimes(1);
  });

  it("aborts in-flight run and child sub-workers when maxDurationMinutes deadline timer expires (Fix #22)", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryAutopilotStore();
      store.settings.maxDurationMinutes = 1;
      store.projects.set("proj-1", makeProject({ verifyCommands: [] }));

      let backendAborted = false;
      let childAborted = false;
      let engineRef: AutopilotEngine | undefined;
      let runIdRef = "";

      const codex: AgentBackend = {
        id: "codex",
        label: "Codex",
        capabilities: {
          enforcesReadOnly: true,
          resume: true,
          approvals: true,
          questions: true,
          locations: ["local"],
        },
        availability: async () => ({ ok: true }),
        run: async (input) => {
          if (input.prompt.includes("DEADLINE_CHILD")) {
            await new Promise<void>((_resolve, reject) => {
              input.signal?.addEventListener(
                "abort",
                () => {
                  childAborted = true;
                  reject(new Error("Child deadline abort"));
                },
                { once: true },
              );
            });
            return { sessionId: "c", text: "" };
          }
          await engineRef!.spawnSubWorker(runIdRef, 0, {
            prompt: "DEADLINE_CHILD",
            readOnly: true,
          });
          await new Promise<void>((_resolve, reject) => {
            input.signal?.addEventListener(
              "abort",
              () => {
                backendAborted = true;
                reject(new Error("Hung backend aborted"));
              },
              { once: true },
            );
          });
          return { sessionId: "s-hung", text: "" };
        },
      };

      const engine = new AutopilotEngine({
        store,
        backends: new AgentBackendRegistry([codex]),
        worktrees: makeWorktreeStub(),
        verifier: { runSuite: vi.fn(), runCrossReview: vi.fn() },
        control: makeControlStub(),
        now: () => Date.now(),
      });
      engineRef = engine;

      engine.start();
      const run = engine.enqueue({ projectId: "proj-1", goal: "Hung job" });
      runIdRef = run.id;

      await vi.advanceTimersByTimeAsync(10);
      expect(store.getRun(run.id)?.state).toBe("running");

      // Advance past 1-minute maxDurationMinutes deadline -> timer aborts parent & child.
      await vi.advanceTimersByTimeAsync(60_000 + 50);

      expect(backendAborted).toBe(true);
      expect(childAborted).toBe(true);
      const finalRun = store.getRun(run.id)!;
      expect(finalRun.state).toBe("failed");
      expect(finalRun.failure).toContain("Exceeded maximum duration budget (1m)");

      await engine.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains direct_lock across inbox_ready and recovers it after restart, blocking new runs until shipped/discarded (Round-2 P1 #4)", async () => {
    const store = new InMemoryAutopilotStore();
    store.projects.set(
      "proj-direct",
      makeProject({ id: "proj-direct", isolation: "direct_lock", verifyCommands: [] }),
    );

    const makeLockState = () => {
      let holder: string | undefined;
      const acquireLock = vi.fn((projectId: string, runId: string) => {
        if (holder && holder !== runId) {
          const err = new Error(
            `Project "${projectId}" direct_lock is already held by run "${holder}"`,
          );
          err.name = "DirectLockBusyError";
          throw err;
        }
        holder = runId;
      });
      const releaseLock = vi.fn((_projectId: string, runId: string) => {
        if (holder === runId) holder = undefined;
      });
      const prepare = vi.fn(async (project: AutopilotProject, runId: string, readOnly: boolean): Promise<RunWorktreeInfo> => {
        if (project.isolation === "direct_lock" && !readOnly) {
          acquireLock(project.id, runId);
        }
        return {
          mode: "direct_lock",
          repoPath: project.path,
          workPath: project.path,
          branch: "main",
        };
      });
      return {
        getHolder: () => holder,
        acquireLock,
        releaseLock,
        prepare,
      };
    };

    const executedGoals: string[] = [];
    const codex: AgentBackend = {
      id: "codex",
      label: "Codex",
      capabilities: {
        enforcesReadOnly: true,
        resume: true,
        approvals: true,
        questions: true,
        locations: ["local"],
      },
      availability: async () => ({ ok: true }),
      run: async (input) => {
        executedGoals.push(input.prompt);
        return { sessionId: "s-direct", text: "Completed edit" };
      },
    };

    // 1. Engine 1 runs run1 to inbox_ready -> direct_lock MUST remain held.
    const lock1 = makeLockState();
    const engine1 = new AutopilotEngine({
      store,
      backends: new AgentBackendRegistry([codex]),
      worktrees: makeWorktreeStub({
        prepare: lock1.prepare,
        acquireLock: lock1.acquireLock,
        releaseLock: lock1.releaseLock,
      }),
      verifier: { runSuite: vi.fn(), runCrossReview: vi.fn() },
      control: makeControlStub(),
    });
    engine1.start();
    const run1 = engine1.enqueue({ projectId: "proj-direct", goal: "First direct edit" });
    await waitFor(() => store.getRun(run1.id)?.state === "inbox_ready");
    expect(lock1.getHolder()).toBe(run1.id);
    expect(lock1.releaseLock).not.toHaveBeenCalled();
    await engine1.stop();

    // 2. Simulate restart: fresh lock state (empty in-memory map), same store with run1 in inbox_ready.
    const lock2 = makeLockState();
    const forge: AutopilotForgePort = {
      createPullRequest: vi.fn(async () => ({ url: "https://github.com/org/repo/pull/101" })),
    };
    const engine2 = new AutopilotEngine({
      store,
      backends: new AgentBackendRegistry([codex]),
      worktrees: makeWorktreeStub({
        prepare: lock2.prepare,
        acquireLock: lock2.acquireLock,
        releaseLock: lock2.releaseLock,
        hasUncommittedChanges: vi.fn(async () => false),
      }),
      verifier: { runSuite: vi.fn(), runCrossReview: vi.fn() },
      forge,
      control: makeControlStub(),
    });

    const run2 = engine2.enqueue({ projectId: "proj-direct", goal: "Second competing edit" });
    engine2.start();

    // Recovery MUST re-acquire lock for run1 BEFORE pumping run2.
    expect(lock2.getHolder()).toBe(run1.id);
    await new Promise((r) => setTimeout(r, 40));

    // run2 MUST be blocked on direct_lock and NOT have entered backend.run yet.
    expect(store.getRun(run2.id)?.state).toBe("queued");
    expect(executedGoals).toHaveLength(1);
    expect(lock2.getHolder()).toBe(run1.id);

    // 3. Shipping run1 via create_pr releases direct_lock and wakes run2 to execute.
    const prRes = await engine2.ship({ runId: run1.id, action: "create_pr" });
    expect(prRes.ok).toBe(true);
    expect(lock2.releaseLock).toHaveBeenCalledWith("proj-direct", run1.id);

    await waitFor(() => store.getRun(run2.id)?.state === "inbox_ready");
    expect(executedGoals).toHaveLength(2);
    expect(lock2.getHolder()).toBe(run2.id);

    // 4. Discarding run2 releases direct_lock cleanly.
    await engine2.ship({ runId: run2.id, action: "discard" });
    expect(lock2.getHolder()).toBeUndefined();

    await engine2.stop();
  });

  it("registers sub-workers synchronously before async issueGrant so discard aborts and settles them before cleanup (Round-2 P1 #5)", async () => {
    const store = new InMemoryAutopilotStore();
    store.projects.set("proj-1", makeProject({ verifyCommands: [] }));

    let releaseChildGrant: (() => void) | undefined;
    let grantResolvedAfterAbort = false;
    const childGrantRevoke = vi.fn();
    let childBackendRunCalled = false;
    let cleanupCalled = false;
    let engineRef: AutopilotEngine | undefined;
    let parentRunId = "";

    const control: AutopilotControlPort = {
      issueGrant: vi.fn((runId, depth, options): AutopilotControlGrant | Promise<AutopilotControlGrant> => {
        if (options?.workerId) {
          return new Promise<AutopilotControlGrant>((resolve) => {
            releaseChildGrant = () => {
              grantResolvedAfterAbort = true;
              resolve({
                runId,
                token: `tok-child-${options.workerId}`,
                apiUrl: "http://127.0.0.1:43210",
                depth,
                revoke: childGrantRevoke,
              });
            };
          });
        }
        return {
          runId,
          token: `tok-main-${runId}`,
          apiUrl: "http://127.0.0.1:43210",
          depth,
        };
      }),
      revokeGrant: vi.fn(),
      revokeWorker: vi.fn(),
    };

    const codex: AgentBackend = {
      id: "codex",
      label: "Codex",
      capabilities: {
        enforcesReadOnly: true,
        resume: true,
        approvals: true,
        questions: true,
        locations: ["local"],
      },
      availability: async () => ({ ok: true }),
      run: async (input) => {
        if (input.prompt.includes("SLOW_GRANT_CHILD")) {
          childBackendRunCalled = true;
          return { sessionId: "child", text: "should never run" };
        }
        // Spawn child whose issueGrant() is still pending, then wait to be aborted.
        await engineRef!.spawnSubWorker(parentRunId, 0, {
          prompt: "SLOW_GRANT_CHILD",
          readOnly: true,
        });
        await new Promise<void>((_resolve, reject) => {
          input.signal?.addEventListener("abort", () => reject(new Error("Parent aborted")), {
            once: true,
          });
        });
        return { sessionId: "parent", text: "never" };
      },
    };

    const worktrees = makeWorktreeStub({
      cleanup: vi.fn(async () => {
        // Cleanup MUST NOT run until the bootstrapping sub-worker has settled!
        expect(grantResolvedAfterAbort).toBe(true);
        cleanupCalled = true;
      }),
    });

    const engine = new AutopilotEngine({
      store,
      backends: new AgentBackendRegistry([codex]),
      worktrees,
      verifier: { runSuite: vi.fn(), runCrossReview: vi.fn() },
      control,
    });
    engineRef = engine;

    // Non-active parent run cannot spawn sub-workers.
    const inactiveRun = engine.enqueue({ projectId: "proj-1", goal: "Not started yet" });
    await expect(
      engine.spawnSubWorker(inactiveRun.id, 0, { prompt: "Should reject" }),
    ).rejects.toThrow(/no longer active/i);
    engine.cancel(inactiveRun.id);

    engine.start();
    const run = engine.enqueue({ projectId: "proj-1", goal: "SLOW_GRANT_PARENT" });
    parentRunId = run.id;

    await waitFor(() => releaseChildGrant !== undefined);
    const workers = store.listSubWorkers(run.id);
    expect(workers).toHaveLength(1);

    // Trigger discard while child's issueGrant() is still pending.
    const discardPromise = engine.ship({ runId: run.id, action: "discard" });
    await new Promise((r) => setTimeout(r, 30));

    // Cleanup MUST be waiting on the bootstrapping sub-worker before running!
    expect(cleanupCalled).toBe(false);

    // Now unblock issueGrant() -> sub-worker must detect abort, revoke grant, skip backend.run, and settle.
    releaseChildGrant!();
    const res = await discardPromise;

    expect(res.ok).toBe(true);
    expect(cleanupCalled).toBe(true);
    expect(childBackendRunCalled).toBe(false);
    expect(childGrantRevoke).toHaveBeenCalledTimes(1);
    expect(control.revokeWorker).toHaveBeenCalledWith(workers[0].id);
    expect(store.getSubWorker(workers[0].id)?.state).toBe("cancelled");

    await engine.stop();
  });

  it("tracks runCliVerification under parent lifecycle, aborts on cancel/discard, and awaits settlement before cleanup (Round-2 P1 #6)", async () => {
    const store = new InMemoryAutopilotStore();
    store.projects.set("proj-1", makeProject({ verifyCommands: ["npm test"] }));

    let receivedSignal: AbortSignal | undefined;
    let verifySettled = false;
    let cleanupRan = false;
    let engineRef: AutopilotEngine | undefined;
    let activeRunId = "";
    let cliVerifyPromise: Promise<RunVerificationRecord> | undefined;

    const verifier: AutopilotVerifierPort = {
      runSuite: vi.fn(async (_loc, _cwd, _cmds, opts): Promise<RunVerificationRecord> => {
        receivedSignal = opts?.signal;
        await new Promise<void>((_resolve, reject) => {
          opts?.signal?.addEventListener(
            "abort",
            () => {
              setTimeout(() => {
                verifySettled = true;
                reject(new Error("CLI verification aborted"));
              }, 35);
            },
            { once: true },
          );
        });
        return {
          passed: true,
          attempt: opts?.attempt ?? 1,
          at: new Date().toISOString(),
          checks: [],
        };
      }),
      runCrossReview: vi.fn(async () => undefined),
    };

    const codex: AgentBackend = {
      id: "codex",
      label: "Codex",
      capabilities: {
        enforcesReadOnly: true,
        resume: true,
        approvals: true,
        questions: true,
        locations: ["local"],
      },
      availability: async () => ({ ok: true }),
      run: async (input) => {
        // Trigger CLI verification from inside the active run.
        cliVerifyPromise = engineRef!.runCliVerification(activeRunId, ["npm test"], false);
        await new Promise<void>((_resolve, reject) => {
          input.signal?.addEventListener("abort", () => reject(new Error("Run aborted")), {
            once: true,
          });
        });
        return { sessionId: "s-cli", text: "" };
      },
    };

    const worktrees = makeWorktreeStub({
      cleanup: vi.fn(async () => {
        // Cleanup MUST NOT run until the CLI verification promise has settled!
        expect(verifySettled).toBe(true);
        cleanupRan = true;
      }),
    });

    const engine = new AutopilotEngine({
      store,
      backends: new AgentBackendRegistry([codex]),
      worktrees,
      verifier,
      control: makeControlStub(),
    });
    engineRef = engine;

    engine.start();
    const run = engine.enqueue({ projectId: "proj-1", goal: "Run CLI verify" });
    activeRunId = run.id;

    await waitFor(() => receivedSignal !== undefined);
    expect(receivedSignal?.aborted).toBe(false);

    // Discarding the run must abort the CLI verification signal AND await it before cleanup().
    const discardRes = await engine.ship({ runId: run.id, action: "discard" });
    expect(discardRes.ok).toBe(true);
    expect(receivedSignal?.aborted).toBe(true);
    expect(verifySettled).toBe(true);
    expect(cleanupRan).toBe(true);
    await expect(cliVerifyPromise!).rejects.toThrow(/aborted/i);

    await engine.stop();
  });

  it("blocks followUp, resume, sendInlineComments, and pump while ship() is in progress (Round-2 P1 #8)", async () => {
    const store = new InMemoryAutopilotStore();
    store.projects.set("proj-1", makeProject({ verifyCommands: [] }));

    let releaseCommit: (() => void) | undefined;
    let releaseMerge: (() => void) | undefined;

    const worktrees = makeWorktreeStub({
      hasUncommittedChanges: vi.fn(async () => false),
      commitAll: vi.fn(
        () =>
          new Promise<{ commitSha: string }>((resolve) => {
            releaseCommit = () => resolve({ commitSha: "commit123456" });
          }),
      ),
      mergeToBase: vi.fn(
        () =>
          new Promise<{ commitSha?: string; targetBranch: string }>((resolve) => {
            releaseMerge = () => resolve({ commitSha: "merge123456", targetBranch: "main" });
          }),
      ),
    });

    const engine = new AutopilotEngine({
      store,
      backends: new AgentBackendRegistry(),
      worktrees,
      verifier: { runSuite: vi.fn(), runCrossReview: vi.fn() },
      control: makeControlStub(),
    });

    const run = engine.enqueue({ projectId: "proj-1", goal: "Ship mutex test" });
    store.updateRun(run.id, {
      state: "inbox_ready",
      worktree: {
        mode: "worktree",
        location: { kind: "local" },
        repoPath: "/workspace/repo",
        workPath: `/tmp/wt/${run.id}`,
        branch: "moshi/ap-mutex",
      },
    });
    store.comments.set("c-draft", {
      id: "c-draft",
      runId: run.id,
      filePath: "src/app.ts",
      line: 10,
      side: "new",
      body: "Fix typo",
      status: "draft",
      createdAt: "2026-11-25T12:00:00.000Z",
    });

    // 1. During ship("commit"), followUp, sendInlineComments, and resume MUST throw.
    const commitShip = engine.ship({ runId: run.id, action: "commit", commitMessage: "wip" });
    await waitFor(() => releaseCommit !== undefined);

    expect(() => engine.followUp(run.id, "More changes")).toThrow(
      "该任务正在执行交付操作，请稍候再追问",
    );
    expect(() => engine.sendInlineComments(run.id)).toThrow(
      "该任务正在执行交付操作，请稍候再追问",
    );
    // Draft comment must remain untouched because sendInlineComments failed fast.
    expect(store.comments.get("c-draft")?.status).toBe("draft");
    expect(() => engine.resume(run.id)).toThrow("该任务正在执行交付操作，请稍候");

    releaseCommit!();
    await commitShip;

    // 2. During ship("merge"), followUp and resume MUST also throw.
    const mergeShip = engine.ship({ runId: run.id, action: "merge" });
    await waitFor(() => releaseMerge !== undefined);

    expect(() => engine.followUp(run.id, "Another tweak")).toThrow(
      "该任务正在执行交付操作，请稍候再追问",
    );
    expect(() => engine.resume(run.id)).toThrow("该任务正在执行交付操作，请稍候");

    releaseMerge!();
    await mergeShip;
    expect(store.getRun(run.id)?.state).toBe("merged");

    await engine.stop();
  });

  it("passes self-hosted GitLab Forge hostname via allowedReadOnlyDomains to both main and sub-worker backend.run calls (Round-2 P2 #9)", async () => {
    const store = new InMemoryAutopilotStore();
    store.forges.set("forge-gl", {
      id: "forge-gl",
      kind: "gitlab",
      name: "Internal GitLab",
      baseUrl: "https://gitlab.example.com:8443/prefix",
      authMode: "token",
      hasToken: true,
      createdAt: "2026-11-25T00:00:00.000Z",
      updatedAt: "2026-11-25T00:00:00.000Z",
    });
    store.projects.set(
      "proj-gl",
      makeProject({
        id: "proj-gl",
        verifyCommands: [],
        forge: {
          forgeId: "forge-gl",
          kind: "gitlab",
          repoPath: "team/service",
        },
      }),
    );

    const observedDomains: Array<{ role: "main" | "sub"; domains?: readonly string[] }> = [];
    let engineRef: AutopilotEngine | undefined;
    let activeRunId = "";

    const codex: AgentBackend = {
      id: "codex",
      label: "Codex",
      capabilities: {
        enforcesReadOnly: true,
        resume: true,
        approvals: true,
        questions: true,
        locations: ["local"],
      },
      availability: async () => ({ ok: true }),
      run: async (input) => {
        if (input.prompt.includes("SUB_FORGE_CHECK")) {
          observedDomains.push({ role: "sub", domains: input.allowedReadOnlyDomains });
          return { sessionId: "sub-gl", text: "Sub ok" };
        }
        observedDomains.push({ role: "main", domains: input.allowedReadOnlyDomains });
        const worker = await engineRef!.spawnSubWorker(activeRunId, 0, {
          prompt: "SUB_FORGE_CHECK",
          readOnly: true,
        });
        await engineRef!.waitSubWorker(worker.id, 5_000);
        return { sessionId: "main-gl", text: "Main ok" };
      },
    };

    const engine = new AutopilotEngine({
      store,
      backends: new AgentBackendRegistry([codex]),
      worktrees: makeWorktreeStub(),
      verifier: { runSuite: vi.fn(), runCrossReview: vi.fn() },
      control: makeControlStub(),
    });
    engineRef = engine;

    engine.start();
    const run = engine.enqueue({
      projectId: "proj-gl",
      goal: "Audit internal GitLab MRs",
      kind: "audit",
      readOnly: true,
    });
    activeRunId = run.id;

    await waitFor(() => store.getRun(run.id)?.state === "silent_done");
    await engine.stop();

    expect(observedDomains).toEqual([
      { role: "main", domains: ["gitlab.example.com"] },
      { role: "sub", domains: ["gitlab.example.com"] },
    ]);
  });
});

describe("Autopilot recovery and safety boundaries", () => {
  const now = "2026-11-30T12:00:00.000Z";
  let engines: AutopilotEngine[];

  beforeEach(() => {
    engines = [];
    vi.useFakeTimers({ now: new Date(now), toFake: ["setTimeout", "clearTimeout", "Date"] });
  });

  afterEach(async () => {
    try {
      const stopping = Promise.all(engines.map((engine) => engine.stop(1)));
      await vi.advanceTimersByTimeAsync(1);
      await stopping;
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  function backend(
    id = "codex",
    overrides: Partial<AgentBackend["capabilities"]> = {},
    run: AgentBackend["run"] = async () => ({ sessionId: "fixture-session", text: "Completed the requested work." }),
  ): AgentBackend {
    return {
      id, label: id, run: vi.fn(run),
      availability: async () => ({ ok: true }),
      capabilities: { enforcesReadOnly: true, resume: true, approvals: true, questions: true, locations: ["local"], ...overrides },
    };
  }

  function fixture(options: Partial<AutopilotEngineDeps> = {}, project = makeProject({ verifyCommands: [] })) {
    const store = new InMemoryAutopilotStore();
    store.projects.set(project.id, project);
    const agent = backend();
    const deps = {
      store, backends: new AgentBackendRegistry([agent]), worktrees: makeWorktreeStub(),
      verifier: { runSuite: vi.fn<AutopilotVerifierPort["runSuite"]>(), runCrossReview: vi.fn<AutopilotVerifierPort["runCrossReview"]>() },
      control: makeControlStub(), ...options,
    } satisfies AutopilotEngineDeps;
    const engine = new AutopilotEngine(deps);
    engines.push(engine);
    const enqueue = (goal: string, input: Partial<Parameters<AutopilotEngine["enqueue"]>[0]> = {}) =>
      engine.enqueue({ projectId: project.id, goal, ...input });
    return { engine, store, agent, enqueue, deps };
  }

  it("rolls back after verification retries are exhausted and retains failure evidence", async () => {
    const { engine, store, deps, enqueue } = fixture({}, makeProject({ verifyCommands: ["npm test"] }));
    vi.mocked(deps.verifier.runSuite).mockResolvedValue({
      passed: false, attempt: 1, at: now,
      checks: [{ command: "npm test", exitCode: 1, output: "assertion failed", durationMs: 4 }],
    });
    const run = enqueue("Fix failing build");
    store.updateRun(run.id, { maxVerifyRetries: 0 });
    engine.start();

    await vi.waitFor(() => expect(store.getRun(run.id)?.worktree?.cleaned === true).toBe(true));
    expect(store.getRun(run.id)).toMatchObject({
      state: "failed", failure: expect.stringContaining("npm test"), lastVerification: { passed: false },
    });
    expect(store.getRun(run.id)?.sessionId).toBeUndefined();
    expect(deps.worktrees.rollback).toHaveBeenCalledTimes(1);
    expect(store.listEvents(run.id)).toContainEqual(expect.objectContaining({ title: "Rolled back failed worktree" }));
  });

  it("preserves a successful workspace even when a later follow-up fails", async () => {
    const { engine, store, deps, enqueue, agent } = fixture();
    const run = enqueue("Produce a deliverable");
    engine.start();
    await vi.waitFor(() => expect(store.getRun(run.id)?.state === "inbox_ready").toBe(true));
    await vi.waitFor(() => expect(!engine["activeRuns"].has(run.id)).toBe(true));
    expect(store.getRun(run.id)?.worktree).toMatchObject({ preserveOnFailure: true });
    expect(deps.worktrees.rollback).not.toHaveBeenCalled();

    vi.mocked(agent.run).mockRejectedValueOnce(new Error("follow-up failed"));
    engine.followUp(run.id, "Try an alternative");
    await vi.waitFor(() => expect(!engine["activeRuns"].has(run.id)).toBe(true));
    expect(store.getRun(run.id)).toMatchObject({ state: "failed", failure: "follow-up failed" });
    expect(deps.worktrees.rollback).not.toHaveBeenCalled();
  });

  it("waits for a cancelled backend to settle before removing its worktree", async () => {
    const { engine, store, deps, enqueue, agent } = fixture();
    let settle!: () => void;
    vi.mocked(agent.run).mockImplementationOnce(() => new Promise((resolve) => {
      settle = () => resolve({ sessionId: "cancelled-session", text: "aborted" });
    }));
    const run = enqueue("Cancel this run");
    engine.start();
    await vi.waitFor(() => expect(Boolean(settle)).toBe(true));
    engine.cancel(run.id);
    expect(deps.worktrees.rollback).not.toHaveBeenCalled();

    settle();
    await vi.waitFor(() => expect(store.getRun(run.id)?.worktree?.cleaned === true).toBe(true));
    expect(store.getRun(run.id)?.state).toBe("cancelled");
    expect(deps.worktrees.rollback).toHaveBeenCalledTimes(1);
  });

  it("records rollback errors without replacing the backend failure", async () => {
    const { engine, store, deps, enqueue, agent } = fixture();
    vi.mocked(agent.run).mockRejectedValueOnce(new Error("backend crashed"));
    vi.mocked(deps.worktrees.rollback).mockRejectedValueOnce(new Error("worktree unavailable"));
    const run = enqueue("Fix issue");
    engine.start();
    await vi.waitFor(() => expect(Boolean((store.getRun(run.id)?.worktree as ManagedRunWorktree)?.rollbackAttempted)).toBe(true));
    expect(store.getRun(run.id)).toMatchObject({ state: "failed", failure: "backend crashed", worktree: { cleaned: false } });
    expect(store.listEvents(run.id)).toContainEqual(expect.objectContaining({
      title: "Worktree rollback failed", detail: "worktree unavailable",
    }));
  });

  it.each(["en", "zh-CN"] as const)("localizes agent and verification repair prompts in %s", async (language) => {
    const { engine, store, deps, enqueue, agent } = fixture({ language }, makeProject({ verifyCommands: ["npm test"] }));
    const failed = {
      passed: false, attempt: 1, at: now,
      checks: [{ command: "npm test", exitCode: 1, output: "assertion failed", durationMs: 4 }],
    };
    vi.mocked(deps.verifier.runSuite)
      .mockResolvedValueOnce(failed)
      .mockResolvedValueOnce({ ...failed, passed: true, attempt: 2, checks: [] });
    const run = enqueue("Fix the build");
    engine.start();

    await vi.waitFor(() => expect(store.getRun(run.id)?.state).toBe("inbox_ready"));
    const [initial, repair] = vi.mocked(agent.run).mock.calls.map(([input]) => input.prompt);
    const status = store.listEvents(run.id).at(-1)?.title;
    if (language === "en") {
      expect(initial).toContain("Respond in English.");
      expect(repair).toContain("Independent verification failed");
      expect(status).toBe("Ready for review in Inbox");
      expect(initial + repair + status).not.toMatch(/\p{Script=Han}/u);
    } else {
      expect(initial).toContain("任务目标：\nFix the build");
      expect(initial).toContain("请使用简体中文回复。");
      expect(repair).toContain("独立验证失败");
      expect(status).toBe("任务已进入待审核列表");
    }
  });

  function pendingDecision(runId: string, id: string): DecisionGateRecord {
    return { id, runId, title: "Target branch", question: "Which branch?", options: ["stable"], allowCustom: false, status: "open", createdAt: now };
  }

  function pendingApproval(runId: string, id: string): AutopilotApprovalRecord {
    return { id, runId, title: "Edit shared file", detail: "Outside allocated workspace", risk: "high", status: "open", createdAt: now };
  }

  const outsideWorkspace = {
    title: "Edit shared file", detail: "Edit shared settings", riskDetail: "Edit shared settings", tool: "Edit",
    input: { locations: [{ path: " /shared/settings.json " }] },
  };

  function abortError(signal: AbortSignal): Promise<never> {
    return new Promise((_resolve, reject) => {
      const fail = () => reject(new Error("Fixture backend aborted"));
      if (signal.aborted) fail();
      else signal.addEventListener("abort", fail, { once: true });
    });
  }

  it("requires approval for any out-of-workspace location in a multi-file request", () => {
    expect(classifyAutopilotApproval({
      ...outsideWorkspace, input: { locations: [null, { path: "  " }, { path: "src/index.ts" }, ...outsideWorkspace.input.locations] },
    }, "/fixture/worktree")).toEqual({
      action: "require_approval", risk: "high", reason: "Out-of-bounds path outside workspace: /shared/settings.json",
    });
    expect(classifyAutopilotApproval({
      ...outsideWorkspace, input: { locations: [{ path: "src/index.ts" }, { path: "/dev/null" }] },
    }, "/fixture/worktree")).toEqual({ action: "auto_approve" });
  });

  it("requeues expired or missing rate-limit windows and waits for a future recorded window", async () => {
    const { engine, store, enqueue, agent } = fixture();
    store.settings.autoResumeRateLimits = true;
    const expired = enqueue("Previously rate limited");
    const unknown = enqueue("Recorded without a reset time");
    const future = enqueue("Still cooling down");
    store.updateRun(expired.id, { state: "rate_limited", rateLimitResetsAt: "2026-11-30T11:59:59.000Z" });
    store.updateRun(unknown.id, { state: "rate_limited" });
    store.updateRun(future.id, { state: "rate_limited", rateLimitResetsAt: "2026-11-30T12:01:00.000Z" });

    engine.start();
    await vi.waitFor(() => expect([expired, unknown].map(({ id }) => store.getRun(id)!.state)).toEqual(["inbox_ready", "inbox_ready"]));
    expect(store.getRun(expired.id)?.rateLimitResetsAt).toBeUndefined();
    expect(store.listEvents(expired.id)).toContainEqual(expect.objectContaining({ title: "Rate-limit window elapsed; re-queued run" }));
    expect(store.getRun(future.id)?.state).toBe("rate_limited");
    expect(agent.run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(store.getRun(future.id)).toMatchObject({ state: "inbox_ready", rateLimitResetsAt: undefined });
    expect(agent.run).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("resumes persisted decisions and approvals after restart and leaves denied runs paused", async () => {
    const { engine, store, enqueue, agent } = fixture();
    const asked = enqueue("Needs branch");
    const allowed = enqueue("Needs permission");
    const denied = enqueue("Must pause");
    store.updateRun(asked.id, { state: "waiting_decision", sessionId: "native-thread" });
    store.updateRun(allowed.id, { state: "waiting_approval" });
    store.updateRun(denied.id, { state: "waiting_approval" });
    store.createDecision(pendingDecision(asked.id, "decision"));
    store.createApproval(pendingApproval(allowed.id, "allow"));
    store.createApproval(pendingApproval(denied.id, "deny"));

    engine.start();
    expect(agent.run).not.toHaveBeenCalled();
    expect(() => engine.answerDecision("missing", "stable")).toThrow("Decision gate not found");
    expect(() => engine.decideApproval("missing", "approved")).toThrow("Approval record not found");
    expect(engine.answerDecision("decision", "stable", "mobile")).toMatchObject({ status: "answered", answeredBy: "mobile", answeredAt: now });
    expect(engine.decideApproval("allow", "approved")).toMatchObject({ status: "approved", decidedAt: now });
    expect(engine.decideApproval("deny", "denied", "mobile")).toMatchObject({ status: "denied", decidedBy: "mobile" });
    expect(() => engine.answerDecision("decision", "other")).toThrow("already answered");
    expect(() => engine.decideApproval("allow", "denied")).toThrow("already approved");
    await vi.waitFor(() => expect([asked, allowed].map(({ id }) => store.getRun(id)!.state)).toEqual(["inbox_ready", "inbox_ready"]));
    expect(agent.run).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: "native-thread", prompt: expect.stringContaining('Decision Gate "Target branch" answered by user (mobile):\nstable'),
    }));
    expect(agent.run).toHaveBeenCalledTimes(2);
    expect(store.getRun(denied.id)?.state).toBe("paused");
  });

  it("aborts open gates on pause and keeps multi-question and provider event evidence in the timeline", async () => {
    const codex = backend("codex", {}, async (input) => {
      const signal = input.signal!;
      const event = { source: "codex", type: "tool_started" as const, title: "Index files", detail: "fixture index" };
      input.onEvent?.("provider-1", event);
      input.onEvent?.("provider-1", event);
      input.onEvent?.("provider-2", { source: "codex", type: "error", detail: "recoverable provider warning" });
      input.onBlocked?.({ tool: "Write", reason: "read-only" });
      const approval = input.approve!(outsideWorkspace, signal);
      const decision = input.ask!([
        { id: "branch", header: "Branch", question: "Which branch?", options: [{ label: "stable" }] },
        { id: "review", header: "", question: "Which reviewer?", options: [{ label: "team" }] },
      ], signal);
      await Promise.all([approval, decision]);
      return { sessionId: "fixture-session", text: "should not complete" };
    });
    const { engine, store, enqueue, deps } = fixture({ backends: new AgentBackendRegistry([codex]) });
    engine.start();
    const run = enqueue("Review options");
    await vi.waitFor(() => expect(store.listDecisions(run.id)).toHaveLength(1));
    expect(store.listDecisions(run.id)[0]).toMatchObject({
      title: "Branch", question: "1. [Branch] Which branch?\n2. Which reviewer?", options: ["stable"],
    });
    expect(() => engine.followUp(run.id, "new prompt")).toThrow("currently executing");
    engine.pause(run.id);
    expect(store.getRun(run.id)?.state).toBe("paused");
    expect(store.listApprovals(run.id)[0]).toMatchObject({ status: "denied", decidedAt: expect.any(String) });
    expect(store.listDecisions(run.id)[0]).toMatchObject({ status: "cancelled", answeredAt: expect.any(String) });
    const events = store.listEvents(run.id);
    expect(events.filter((event) => event.title === "Index files")).toHaveLength(1);
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "error", title: "error", detail: "recoverable provider warning" }),
      expect.objectContaining({ kind: "tool", title: "Read-only blocked Write", detail: "read-only" }),
    ]));
    await vi.waitFor(() => expect(deps.control.revokeGrant).toHaveBeenCalledWith(run.id));
    const aborted = AbortSignal.abort();
    await expect(engine.raiseDecisionGate(run.id, { title: "Blocked", question: "Already aborted?" }, aborted))
      .rejects.toThrow("Decision gate aborted");
    expect(store.listDecisions(run.id)).toHaveLength(1);
  });

  it("cancels persisted gates and releases an idle direct lock", async () => {
    const { engine, enqueue, store, deps } = fixture({}, makeProject({ isolation: "direct_lock", verifyCommands: [] }));
    const run = enqueue("Cancel after restart");
    const project = store.getProject(run.projectId)!;
    const worktree = await deps.worktrees.prepare(project, run.id, false);
    store.updateRun(run.id, { state: "waiting_decision", worktree });
    store.createDecision(pendingDecision(run.id, "decision"));
    store.createApproval(pendingApproval(run.id, "approval"));
    expect(engine.cancel(run.id)).toMatchObject({ state: "cancelled", finishedAt: now });
    expect(store.getDecision("decision")).toMatchObject({ status: "cancelled", answeredAt: now });
    expect(store.getApproval("approval")).toMatchObject({ status: "denied", decidedAt: now });
    expect(deps.worktrees.releaseLock).toHaveBeenCalledWith(run.projectId, run.id);
    expect(() => engine.resume(run.id)).toThrow("Cannot resume a cancelled run");
    expect(engine.pause(run.id).state).toBe("cancelled");
  });

  it("settles blocked gates, sub-workers, and CLI checks when the engine stops", async () => {
    let approval: ReturnType<NonNullable<AgentRunInput["approve"]>> | undefined;
    let question: ReturnType<NonNullable<AgentRunInput["ask"]>> | undefined;
    let workerSignal: AbortSignal | undefined;
    let verificationSignal: AbortSignal | undefined;
    const primary = backend("codex", {}, async (input) => {
      approval = input.approve!(outsideWorkspace, input.signal!);
      question = input.ask!([{ id: "q", header: "", question: "Continue?", options: [] }], input.signal!);
      await Promise.all([approval, question]);
      return { sessionId: "fixture-session", text: "should not complete" };
    });
    const worker = backend("claude", {}, async (input) => {
      workerSignal = input.signal;
      return abortError(input.signal!);
    });
    const verifier = {
      runSuite: vi.fn<AutopilotVerifierPort["runSuite"]>(async (_loc, _cwd, _commands, options) => {
        verificationSignal = options?.signal;
        return abortError(verificationSignal!);
      }),
      runCrossReview: vi.fn<AutopilotVerifierPort["runCrossReview"]>(),
    };
    const { engine, store, enqueue, deps } = fixture({ backends: new AgentBackendRegistry([primary, worker]), verifier });
    engine.start();
    const run = enqueue("Stop during decisions");
    await vi.waitFor(() => expect(question).toBeDefined());
    const child = await engine.spawnSubWorker(run.id, 0, { backend: "claude", prompt: "Review", worktree: true });
    const result = engine.runCliVerification(run.id, ["git status"]);
    const rejected = expect(result).rejects.toThrow("Fixture backend aborted");
    await vi.waitFor(() => expect(workerSignal).toBeDefined());
    await engine.stop(1);
    await rejected;
    await expect(approval).rejects.toThrow("Autopilot engine stopping");
    await expect(question).rejects.toThrow("Autopilot engine stopping");
    expect(workerSignal?.aborted).toBe(true);
    expect(verificationSignal?.aborted).toBe(true);
    expect(store.getSubWorker(child.id)?.state).toBe("cancelled");
    expect(deps.worktrees.rollback).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ workPath: `/tmp/worktrees/${child.id}` }));
    expect(deps.control.revokeGrant).toHaveBeenCalledWith(run.id);
    expect(store.getRun(run.id)?.lastVerification).toBeUndefined();
    await expect(engine.runCliVerification(run.id, ["git status"])).rejects.toThrow("no longer active");
  });

  it("rejects dangerous or mutating CLI checks and stores normalized verification evidence", async () => {
    const verification: RunVerificationRecord = {
      passed: false, attempt: 2, at: now,
      checks: [{ command: "git status", exitCode: 1, output: "fixture failure", durationMs: 12 }],
    };
    const verifier = { runSuite: vi.fn().mockResolvedValue(verification), runCrossReview: vi.fn() };
    const { engine, store, enqueue } = fixture({ verifier });
    const run = enqueue("Verify build");
    store.updateRun(run.id, { state: "paused", verifyRetries: 1 });
    await expect(engine.runCliVerification(run.id, ["scripts/deploy.sh --env production"])).rejects.toThrow("硬底线拦截");
    await expect(engine.runCliVerification(run.id, ["touch report.txt"], true)).rejects.toThrow("只读模式禁止");
    await expect(engine.runCliVerification(run.id, ["  "])).resolves.toEqual({ passed: true, attempt: 2, at: now, checks: [] });
    expect(verifier.runSuite).not.toHaveBeenCalled();
    await expect(engine.runCliVerification(run.id, [" git status ", "  "], true)).resolves.toBe(verification);
    expect(verifier.runSuite).toHaveBeenCalledWith({ kind: "local" }, "/workspace/repo", ["git status"], {
      attempt: 2, signal: expect.any(AbortSignal),
    });
    expect(store.getRun(run.id)?.lastVerification).toEqual(verification);
    expect(store.listEvents(run.id)).toContainEqual(expect.objectContaining({
      kind: "verify", title: "独立验证未通过（CLI 触发）", detail: "$ git status -> exit 1",
    }));
  });

  it("protects legacy and relocated workspaces while allowing cleanup at their original binding", async () => {
    const { engine, deps, store, enqueue } = fixture();
    const run = enqueue("Saved workspace");
    const project = store.getProject(run.projectId)!;
    const worktree = await deps.worktrees.prepare(project, run.id, false);
    store.updateRun(run.id, { state: "inbox_ready", worktree: { ...worktree, location: undefined }, sessionId: "native-session" });
    expect(() => engine.terminalResumeCommand(run.id)).toThrow("no recorded host binding");
    await expect(engine.ship({ runId: run.id, action: "discard" })).rejects.toThrow("cannot safely clean up");
    expect(deps.worktrees.cleanup).not.toHaveBeenCalled();

    store.updateRun(run.id, { worktree });
    store.projects.set(project.id, { ...project, path: "/workspace/other" });
    expect(() => engine.terminalResumeCommand(run.id)).toThrow("Project path changed");
    store.projects.set(project.id, { ...project, location: { kind: "ssh", hostId: "another-host" } });
    await expect(engine.ship({ runId: run.id, action: "commit" })).rejects.toThrow("Project location changed");
    expect(deps.worktrees.commitAll).not.toHaveBeenCalled();
    await expect(engine.ship({ runId: run.id, action: "discard" })).resolves.toMatchObject({ ok: true });
    expect(deps.worktrees.cleanup).toHaveBeenCalledWith(project, worktree);
    expect(store.getRun(run.id)?.worktree?.cleaned).toBe(true);
    expect(() => engine.followUp(run.id, "another edit")).toThrow("Cannot follow up on a discarded run");
  });

  it("discards a legacy direct lock without deleting an unbound directory", async () => {
    const { engine, store, enqueue, deps } = fixture();
    const run = enqueue("Legacy shared checkout");
    const worktree = { mode: "direct_lock" as const, repoPath: "/workspace/repo", workPath: "/workspace/repo" };
    store.updateRun(run.id, { state: "inbox_ready", worktree });
    await expect(engine.ship({ runId: run.id, action: "discard" })).resolves.toMatchObject({ ok: true });
    expect(deps.worktrees.cleanup).not.toHaveBeenCalled();
    expect(deps.worktrees.releaseLock).toHaveBeenCalledWith(run.projectId, run.id);
    expect(store.getRun(run.id)).toMatchObject({ state: "discarded", worktree: { ...worktree, cleaned: true } });
  });

  it.each(["discarded", "merged"] as const)("keeps draft inline comments when a %s run rejects follow-up", (state) => {
    const { engine, store, enqueue } = fixture();
    const run = enqueue("Review settings");
    store.updateRun(run.id, { state });
    const draft: InlineReviewComment = {
      id: "draft-comment",
      runId: run.id,
      filePath: "src/settings.ts",
      line: 10,
      side: "new",
      body: "Validate empty string",
      status: "draft",
      createdAt: now,
    };
    store.comments.set(draft.id, { ...draft });
    const events = store.listEvents(run.id);

    expect(() => engine.sendInlineComments(run.id)).toThrow(`Cannot follow up on a ${state} run`);

    expect(store.listComments(run.id)).toEqual([draft]);
    expect(store.listEvents(run.id)).toEqual(events);
  });

  it("rolls back draft inline comments when store persistence fails during sendInlineComments", () => {
    const { engine, store, enqueue } = fixture();
    const run = enqueue("Persist inline comments atomically");
    store.updateRun(run.id, { state: "waiting_decision" });
    const draft1: InlineReviewComment = {
      id: "draft-1", runId: run.id, filePath: "src/a.ts", line: 1, side: "new",
      body: "First comment", status: "draft", createdAt: now,
    };
    const draft2: InlineReviewComment = {
      id: "draft-2", runId: run.id, filePath: "src/b.ts", line: 2, side: "new",
      body: "Second comment", status: "draft", createdAt: now,
    };
    store.comments.set(draft1.id, { ...draft1 });
    store.comments.set(draft2.id, { ...draft2 });
    const events = store.listEvents(run.id);

    const origUpdateRun = store.updateRun.bind(store);
    vi.spyOn(store, "updateRun").mockImplementationOnce(() => {
      throw new Error("SQLITE_BUSY");
    });

    expect(() => engine.sendInlineComments(run.id)).toThrow("SQLITE_BUSY");
    expect(store.getRun(run.id)?.state).toBe("waiting_decision");
    expect(store.listComments(run.id)).toEqual([draft1, draft2]);
    expect(store.listEvents(run.id)).toEqual(events);

    vi.spyOn(store, "updateRun").mockImplementation(origUpdateRun);
    expect(engine.sendInlineComments(run.id)).toMatchObject({ state: "queued" });
    expect(store.listComments(run.id).every((c) => c.status === "sent")).toBe(true);
  });

  it("does not perform delivery actions without a workspace and refuses PR creation without a forge", async () => {
    const { engine, deps, store, enqueue } = fixture();
    const run = enqueue("No prepared workspace");
    expect(() => engine.enqueue({ projectId: "deleted", goal: "missing" })).toThrow("Autopilot project not found");
    expect(() => engine.terminalResumeCommand("missing")).toThrow("Autopilot run not found");
    expect(() => engine.followUp(run.id, "  ")).toThrow("Follow-up prompt cannot be empty");
    expect(() => engine.sendInlineComments(run.id)).toThrow("No draft inline comments");
    store.updateRun(run.id, { state: "inbox_ready" });
    for (const action of ["commit", "create_pr", "merge"] as const) {
      await expect(engine.ship({ runId: run.id, action })).rejects.toThrow("has no prepared workspace");
    }
    const worktree = await deps.worktrees.prepare(store.getProject(run.projectId)!, run.id, false);
    store.updateRun(run.id, { state: "inbox_ready", worktree });
    await expect(engine.ship({ runId: run.id, action: "create_pr" })).rejects.toThrow("Forge provider is not configured");
    expect(deps.worktrees.pushBranch).not.toHaveBeenCalled();
    expect(deps.worktrees.commitAll).not.toHaveBeenCalled();
    store.projects.delete(run.projectId);
    expect(() => engine.terminalResumeCommand(run.id)).toThrow("Autopilot project not found");
  });

  it("uses backend-specific resume commands and carries the selected SSH host", () => {
    const { engine, store, enqueue } = fixture({}, makeProject({ location: { kind: "ssh", hostId: "remote" }, verifyCommands: [] }));
    const deepseek = enqueue("Review", { backend: "deepseek" });
    const other = enqueue("Review again", { backend: "gemini" });
    store.updateRun(deepseek.id, { sessionId: "session name" });
    store.updateRun(other.id, { sessionId: "session name" });
    expect(engine.terminalResumeCommand(deepseek.id)).toEqual({
      command: "opencode --session 'session name'", hostId: "remote", cwd: "/workspace/repo",
    });
    expect(engine.terminalResumeCommand(other.id)).toEqual({
      command: "gemini --resume 'session name'", hostId: "remote", cwd: "/workspace/repo",
    });
  });

  it("validates worker capability before launch and lets a timed-out waiter rejoin the same worker", async () => {
    const parent = backend("codex", {}, async (input) => abortError(input.signal!));
    const writable = backend("writable", { enforcesReadOnly: false });
    const remoteOnly = backend("remote-only", { locations: ["ssh"] });
    let finishWorker!: (value: Awaited<ReturnType<AgentBackend["run"]>>) => void;
    const workerResult = new Promise<Awaited<ReturnType<AgentBackend["run"]>>>((resolve) => { finishWorker = resolve; });
    const worker = backend("claude", {}, async () => workerResult);
    const { engine, store, enqueue } = fixture({
      backends: new AgentBackendRegistry([parent, writable, remoteOnly, worker]),
    });
    engine.start();
    const run = enqueue("Check worker permissions", { readOnly: true });
    try {
      await vi.waitFor(() => expect(parent.run).toHaveBeenCalledOnce());
      for (const [id, error] of [
        ["missing", "Sub-worker backend not registered"],
        ["writable", "cannot enforce read-only mode"],
        ["remote-only", 'does not support location "local"'],
      ]) {
        await expect(engine.spawnSubWorker(run.id, 0, { backend: id, prompt: "Inspect" })).rejects.toThrow(error);
      }
      expect(writable.run).not.toHaveBeenCalled();
      expect(remoteOnly.run).not.toHaveBeenCalled();
      expect(store.listSubWorkers(run.id)).toEqual([]);
      await expect(engine.waitSubWorker("missing")).rejects.toThrow("Sub-worker not found");

      const child = await engine.spawnSubWorker(run.id, 0, { backend: "claude", prompt: "Inspect" });
      const timeout = expect(engine.waitSubWorker(child.id, 25)).rejects.toThrow("Timed out waiting for sub-worker");
      await vi.advanceTimersByTimeAsync(25);
      await timeout;
      expect(store.getSubWorker(child.id)?.state).toBe("running");
      expect(worker.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ readOnly: true, signal: expect.any(AbortSignal) }));
      const result = engine.waitSubWorker(child.id, 50);
      finishWorker({ sessionId: "fixture-worker", text: "Inspection complete" });
      await expect(result).resolves.toMatchObject({ state: "completed", result: "Inspection complete" });
      await expect(engine.waitSubWorker(child.id)).resolves.toMatchObject({ state: "completed", result: "Inspection complete" });
    } finally {
      finishWorker({ sessionId: "fixture-worker", text: "Fixture finalized" });
      engine.cancel(run.id);
    }
  });


  it("includes verification and reviewer evidence in delivery and releases a merged direct lock", async () => {
    const forge: AutopilotForgePort = {
      createPullRequest: vi.fn().mockResolvedValue({ url: "https://git.example.test/app/pull/42" }),
    };
    const worktrees = makeWorktreeStub({ hasUncommittedChanges: vi.fn().mockResolvedValue(false) });
    const project = makeProject({ isolation: "direct_lock", verifyCommands: [] });
    const { engine, enqueue, store } = fixture({ forge, worktrees }, project);
    const run = enqueue("Document release");
    const worktree = await worktrees.prepare(project, run.id, false);
    store.updateRun(run.id, {
      state: "inbox_ready", worktree, summary: "Updated project documentation",
      lastVerification: { passed: true, attempt: 2, at: now,
        checks: [{ command: "npm test", exitCode: 0, output: "all passed", durationMs: 12 }] },
      lastCrossReview: { backend: "claude", verdict: "approve", findings: "Links verified", attempt: 1, at: now },
    });
    await expect(engine.ship({ runId: run.id, action: "create_pr" })).resolves.toMatchObject({ ok: true });
    const body = vi.mocked(forge.createPullRequest).mock.calls[0]![0].body;
    expect(body).toContain("## Summary\nUpdated project documentation");
    expect(body).toContain("## Verification\n- Status: Passed (attempt 2)\n- `npm test` -> exit 0 (12ms)");
    expect(body).toContain("## Cross-Model Review\n- Reviewer: `claude` — **approve**\n- Findings: Links verified");
    expect(worktrees.commitAll).not.toHaveBeenCalled();

    vi.mocked(worktrees.releaseLock!).mockClear();
    await expect(engine.ship({ runId: run.id, action: "merge", targetBranch: "stable" })).resolves.toMatchObject({
      ok: true, message: "Merged into stable",
    });
    expect(worktrees.mergeToBase).toHaveBeenCalledWith(project, worktree, "stable");
    expect(worktrees.releaseLock).toHaveBeenCalledWith(run.projectId, run.id);
    expect(store.getRun(run.id)).toMatchObject({ state: "merged" });
  });

});
