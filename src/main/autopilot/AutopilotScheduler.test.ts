import { describe, expect, it, vi } from "vitest";
import type {
  AutopilotLoop,
  AutopilotProject,
  CreateRunInput,
  ForgeInstanceConfig,
} from "../../shared/autopilot-contracts";
import {
  AutopilotScheduler,
  computeCommandFailureFingerprint,
  parseDailyTime,
  type AutopilotSchedulerDeps,
  type MarkLoopTriggeredUpdate,
} from "./AutopilotScheduler";

const baseProject: AutopilotProject = {
  id: "proj-1",
  name: "Example Repo",
  location: { kind: "local" },
  path: "/tmp/example-repo",
  forge: {
    forgeId: "forge-gl",
    kind: "gitlab",
    repoPath: "example-org/example-repo",
    baseUrl: "https://gitlab.example.com",
  },
  isolation: "worktree",
  defaultBackend: "claude",
  verifyCommands: ["npm test"],
  symlinks: [],
  copyIgnored: [],
  setupCommands: [],
  crossReviewEnabled: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const baseForge: ForgeInstanceConfig = {
  id: "forge-gl",
  kind: "gitlab",
  name: "Internal GitLab",
  baseUrl: "https://gitlab.example.com",
  authMode: "token",
  hasToken: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function makeLoop(overrides: Partial<AutopilotLoop>): AutopilotLoop {
  return {
    id: "loop-1",
    projectId: baseProject.id,
    name: "Test Loop",
    runKind: "audit",
    triggerKind: "schedule",
    enabled: true,
    prompt: "Audit the repository",
    readOnly: true,
    intervalMinutes: 15,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function createHarness(initialLoops: AutopilotLoop[], initialNow: Date) {
  let currentNow = new Date(initialNow.getTime());
  const loops = initialLoops.map((l) => ({ ...l }));
  const activeLoopIds = new Set<string>();
  const seenFingerprints = new Set<string>();
  const enqueued: CreateRunInput[] = [];
  const marks: Array<{ loopId: string; update: MarkLoopTriggeredUpdate }> = [];
  let runSeq = 0;

  const forge = {
    listPullRequests: vi.fn().mockResolvedValue([]),
    listFailedChecks: vi.fn().mockResolvedValue([]),
    listIssues: vi.fn().mockResolvedValue([]),
  };

  const runShellCheck = vi.fn().mockResolvedValue({ exitCode: 0, output: "ok" });

  const deps: AutopilotSchedulerDeps = {
    listLoops: () => loops,
    getProject: (id) => (id === baseProject.id ? baseProject : undefined),
    getForge: (id) => (id === baseForge.id ? baseForge : undefined),
    getForgeToken: () => "test-gitlab-secret",
    hasActiveLoopRun: (loopId) => activeLoopIds.has(loopId),
    hasRecentFingerprint: (loopId, fp) => seenFingerprints.has(`${loopId}::${fp}`),
    markLoopTriggered: (loopId, update) => {
      marks.push({ loopId, update });
      const loop = loops.find((l) => l.id === loopId);
      if (loop) {
        if (update.triggeredAt !== undefined) loop.lastTriggeredAt = update.triggeredAt;
        if (update.fingerprint !== undefined) loop.lastFingerprint = update.fingerprint;
        if (update.error !== undefined) loop.lastError = update.error ?? undefined;
      }
    },
    enqueueRun: (input) => {
      runSeq += 1;
      const id = `run-${runSeq}`;
      enqueued.push(input);
      if (input.loopId && input.fingerprint) {
        seenFingerprints.add(`${input.loopId}::${input.fingerprint}`);
      }
      return { id };
    },
    runShellCheck,
    forge,
    now: () => new Date(currentNow.getTime()),
  };

  return {
    deps,
    loops,
    activeLoopIds,
    seenFingerprints,
    enqueued,
    marks,
    forge,
    runShellCheck,
    setNow(d: Date) {
      currentNow = new Date(d.getTime());
    },
    advanceMinutes(mins: number) {
      currentNow = new Date(currentNow.getTime() + mins * 60_000);
    },
  };
}

describe("AutopilotScheduler", () => {
  it("parses dailyTime HH:MM values", () => {
    expect(parseDailyTime("09:30")).toEqual({ hour: 9, minute: 30 });
    expect(parseDailyTime("00:00")).toEqual({ hour: 0, minute: 0 });
    expect(parseDailyTime("23:59")).toEqual({ hour: 23, minute: 59 });
    expect(parseDailyTime("24:00")).toBeUndefined();
    expect(parseDailyTime("12:60")).toBeUndefined();
    expect(parseDailyTime("bad")).toBeUndefined();
  });

  it.each(["0:05", "01:2", "25:90", "24:00", "00:60", " 03:05 ", "12:30:00"])(
    "rejects invalid daily time %j on the first tick and on demand",
    async (dailyTime) => {
      expect(parseDailyTime(dailyTime)).toBeUndefined();
      const harness = createHarness([makeLoop({ dailyTime })], new Date());
      const scheduler = new AutopilotScheduler(harness.deps);
      expect((await scheduler.tick()).errors).toEqual([
        { loopId: "loop-1", message: expect.stringContaining("HH:MM") },
      ]);
      expect(await scheduler.runNow("loop-1")).toMatchObject({ ok: false, error: expect.stringContaining("dailyTime") });
      expect(harness.enqueued).toEqual([]);
    },
  );

  it.each([0, -1, 1.5, NaN, Infinity])("rejects interval %s before any dispatch or probe", async (intervalMinutes) => {
    const harness = createHarness([
      makeLoop({ id: "schedule", intervalMinutes }),
      makeLoop({ id: "daily", intervalMinutes, dailyTime: "00:00" }),
      makeLoop({ id: "continuous", intervalMinutes, triggerKind: "continuous" }),
      makeLoop({ id: "watcher", intervalMinutes, triggerKind: "watcher", watcher: { kind: "command", command: "probe" } }),
    ], new Date());
    const scheduler = new AutopilotScheduler(harness.deps);
    expect((await scheduler.tick()).errors).toEqual(harness.loops.map(({ id }) => ({
      loopId: id, message: expect.stringContaining("intervalMinutes"),
    })));
    expect(await scheduler.runNow("watcher")).toMatchObject({ ok: false, error: expect.stringContaining("intervalMinutes") });
    expect(harness.runShellCheck).not.toHaveBeenCalled();
    expect(harness.enqueued).toEqual([]);
  });

  it("checks timing again if a manual run's loop changes before dispatch", async () => {
    const harness = createHarness([makeLoop({ enabled: false })], new Date());
    harness.deps.listLoops = vi.fn().mockReturnValueOnce(harness.loops)
      .mockReturnValue([makeLoop({ enabled: false, dailyTime: "25:90" })]);
    const scheduler = new AutopilotScheduler(harness.deps);
    expect(await scheduler.runNow("loop-1")).toMatchObject({ ok: false, error: expect.stringContaining("dailyTime") });
    expect(harness.enqueued).toEqual([]);
  });

  it("handles interval-based schedule loops without overlapping active runs", async () => {
    const h = createHarness(
      [makeLoop({ id: "sched-1", triggerKind: "schedule", intervalMinutes: 30 })],
      new Date("2026-11-25T10:00:00.000Z"),
    );
    const scheduler = new AutopilotScheduler(h.deps);

    // First tick triggers immediately
    const r1 = await scheduler.tick();
    expect(r1.triggeredRunIds).toEqual(["run-1"]);
    expect(h.enqueued[0].trigger).toBe("schedule");

    // 15 minutes later -> not due yet
    h.advanceMinutes(15);
    expect((await scheduler.tick()).triggeredRunIds).toEqual([]);

    // 15 more minutes -> due, but active run blocks overlap
    h.advanceMinutes(15);
    h.activeLoopIds.add("sched-1");
    expect((await scheduler.tick()).triggeredRunIds).toEqual([]);

    // Active run finishes -> now triggers
    h.activeLoopIds.delete("sched-1");
    expect((await scheduler.tick()).triggeredRunIds).toEqual(["run-2"]);
  });

  it("handles daily HH:MM schedule loops once per local day", async () => {
    // Use local-time constructor so tests are timezone-independent
    const beforeTime = new Date(2026, 10, 25, 8, 59, 0, 0);
    const h = createHarness(
      [makeLoop({ id: "daily-1", triggerKind: "schedule", dailyTime: "09:00" })],
      beforeTime,
    );
    const scheduler = new AutopilotScheduler(h.deps);

    expect((await scheduler.tick()).triggeredRunIds).toEqual([]);

    // At 09:00 local -> triggers once
    h.setNow(new Date(2026, 10, 25, 9, 0, 0, 0));
    expect((await scheduler.tick()).triggeredRunIds).toEqual(["run-1"]);

    // At 18:00 same day -> does not re-trigger
    h.setNow(new Date(2026, 10, 25, 18, 0, 0, 0));
    expect((await scheduler.tick()).triggeredRunIds).toEqual([]);

    // Next day at 09:05 -> triggers again
    h.setNow(new Date(2026, 10, 26, 9, 5, 0, 0));
    expect((await scheduler.tick()).triggeredRunIds).toEqual(["run-2"]);
  });

  it("enforces continuous loop cooldown after previous run finishes and never overlaps", async () => {
    const h = createHarness(
      [makeLoop({ id: "cont-1", triggerKind: "continuous", intervalMinutes: 10 })],
      new Date("2026-11-25T10:00:00.000Z"),
    );
    const scheduler = new AutopilotScheduler(h.deps);

    // T+0: triggers run-1, which becomes active
    expect((await scheduler.tick()).triggeredRunIds).toEqual(["run-1"]);
    h.activeLoopIds.add("cont-1");

    // T+25m: still active -> never overlaps
    h.advanceMinutes(25);
    expect((await scheduler.tick()).triggeredRunIds).toEqual([]);

    // T+30m: run finishes! Cooldown (10m) begins NOW, not at T+0.
    h.advanceMinutes(5);
    h.activeLoopIds.delete("cont-1");
    expect((await scheduler.tick()).triggeredRunIds).toEqual([]);

    // T+39m (9m after finish): still cooling down
    h.advanceMinutes(9);
    expect((await scheduler.tick()).triggeredRunIds).toEqual([]);

    // T+40m (10m after finish): cooldown elapsed -> triggers run-2
    h.advanceMinutes(1);
    expect((await scheduler.tick()).triggeredRunIds).toEqual(["run-2"]);
  });

  it("polls command watcher and triggers ONLY on non-zero exit with changed error fingerprint", async () => {
    const h = createHarness(
      [
        makeLoop({
          id: "watch-cmd",
          triggerKind: "watcher",
          runKind: "fix_experiment",
          readOnly: false,
          intervalMinutes: 5,
          watcher: { kind: "command", command: "pytest tests/gpu_smoke.py" },
        }),
      ],
      new Date("2026-11-25T10:00:00.000Z"),
    );
    const scheduler = new AutopilotScheduler(h.deps);

    // 1. Passing command (exit 0) -> no trigger
    h.runShellCheck.mockResolvedValueOnce({ exitCode: 0, output: "1 passed" });
    expect((await scheduler.tick()).triggeredRunIds).toEqual([]);

    // 2. Within poll interval (2m < 5m) -> doesn't even poll again
    h.advanceMinutes(2);
    expect((await scheduler.tick()).triggeredRunIds).toEqual([]);
    expect(h.runShellCheck).toHaveBeenCalledTimes(1);

    // 3. After 5m, command fails -> triggers with deterministic fingerprint
    h.advanceMinutes(3);
    h.runShellCheck.mockResolvedValueOnce({ exitCode: 1, output: "AssertionError: loss=NaN" });
    const rFail1 = await scheduler.tick();
    expect(rFail1.triggeredRunIds).toEqual(["run-1"]);
    const expectedFp = computeCommandFailureFingerprint(
      "pytest tests/gpu_smoke.py",
      1,
      "AssertionError: loss=NaN",
    );
    expect(h.enqueued[0].fingerprint).toBe(expectedFp);
    expect(h.enqueued[0].goal).toContain("loss=NaN");

    // 4. After 5m, SAME failure -> deduplicated, no new run!
    h.advanceMinutes(5);
    h.runShellCheck.mockResolvedValueOnce({ exitCode: 1, output: "AssertionError: loss=NaN\n" });
    expect((await scheduler.tick()).triggeredRunIds).toEqual([]);

    // 5. After 5m, DIFFERENT error -> new fingerprint -> triggers run-2!
    h.advanceMinutes(5);
    h.runShellCheck.mockResolvedValueOnce({ exitCode: 2, output: "CUDA out of memory" });
    const rFail2 = await scheduler.tick();
    expect(rFail2.triggeredRunIds).toEqual(["run-2"]);
    expect(h.enqueued[1].goal).toContain("CUDA out of memory");
  });

  it("polls forge_prs watcher and deduplicates by number:headSha", async () => {
    const h = createHarness(
      [
        makeLoop({
          id: "watch-prs",
          triggerKind: "watcher",
          runKind: "audit",
          intervalMinutes: 5,
          watcher: { kind: "forge_prs", states: ["open"], onlyUnreviewed: true },
        }),
      ],
      new Date("2026-11-25T10:00:00.000Z"),
    );
    const scheduler = new AutopilotScheduler(h.deps);

    h.forge.listPullRequests.mockResolvedValue([
      {
        id: "101",
        number: 42,
        title: "Refactor parser",
        url: "https://gitlab.example.com/example-org/example-repo/-/merge_requests/42",
        author: "alice",
        sourceBranch: "feat/parser",
        targetBranch: "main",
        headSha: "sha-v1",
        state: "open",
        draft: false,
        updatedAt: "2026-11-25T09:50:00Z",
      },
    ]);

    expect((await scheduler.tick()).triggeredRunIds).toEqual(["run-1"]);
    expect(h.enqueued[0].fingerprint).toBe("42:sha-v1");

    // Same SHA on next poll -> skipped
    h.advanceMinutes(5);
    expect((await scheduler.tick()).triggeredRunIds).toEqual([]);

    // New commit pushed (sha-v2) -> triggers again!
    h.advanceMinutes(5);
    h.forge.listPullRequests.mockResolvedValue([
      {
        id: "101",
        number: 42,
        title: "Refactor parser",
        url: "https://gitlab.example.com/example-org/example-repo/-/merge_requests/42",
        author: "alice",
        sourceBranch: "feat/parser",
        targetBranch: "main",
        headSha: "sha-v2",
        state: "open",
        draft: false,
        updatedAt: "2026-11-25T10:10:00Z",
      },
    ]);
    expect((await scheduler.tick()).triggeredRunIds).toEqual(["run-2"]);
    expect(h.enqueued[1].fingerprint).toBe("42:sha-v2");
  });

  it("polls forge_ci_failed watcher and deduplicates by id:commitSha", async () => {
    const h = createHarness(
      [
        makeLoop({
          id: "watch-ci",
          triggerKind: "watcher",
          runKind: "fix_ci",
          readOnly: false,
          intervalMinutes: 5,
          watcher: { kind: "forge_ci_failed", branch: "main" },
        }),
      ],
      new Date("2026-11-25T10:00:00.000Z"),
    );
    const scheduler = new AutopilotScheduler(h.deps);

    h.forge.listFailedChecks.mockResolvedValue([
      {
        id: "pipe-700",
        name: "main / build",
        url: "https://gitlab.example.com/example-org/example-repo/-/pipelines/700",
        branch: "main",
        commitSha: "commit-aaa",
        status: "failed",
        logExcerpt: "[job: build]\nerror TS2345: Argument mismatch",
        updatedAt: "2026-11-25T09:55:00Z",
      },
    ]);

    expect((await scheduler.tick()).triggeredRunIds).toEqual(["run-1"]);
    expect(h.enqueued[0].fingerprint).toBe("pipe-700:commit-aaa");
    expect(h.enqueued[0].goal).toContain("TS2345");

    // Duplicate poll -> no new trigger
    h.advanceMinutes(5);
    expect((await scheduler.tick()).triggeredRunIds).toEqual([]);
  });

  it("polls forge_issues watcher and deduplicates by number:updatedAt", async () => {
    const h = createHarness(
      [
        makeLoop({
          id: "watch-issues",
          triggerKind: "watcher",
          runKind: "general",
          intervalMinutes: 5,
          watcher: { kind: "forge_issues", labels: ["autopilot"] },
        }),
      ],
      new Date("2026-11-25T10:00:00.000Z"),
    );
    const scheduler = new AutopilotScheduler(h.deps);

    h.forge.listIssues.mockResolvedValue([
      {
        id: "50",
        number: 19,
        title: "Crash on empty config",
        body: "Steps to reproduce...",
        url: "https://gitlab.example.com/example-org/example-repo/-/issues/19",
        labels: ["autopilot", "bug"],
        updatedAt: "2026-11-25T09:40:00Z",
      },
    ]);

    expect((await scheduler.tick()).triggeredRunIds).toEqual(["run-1"]);
    expect(h.enqueued[0].fingerprint).toBe("19:2026-11-25T09:40:00Z");
    expect(h.forge.listIssues).toHaveBeenCalledWith(baseForge, "example-org/example-repo", {
      token: "test-gitlab-secret",
      state: "open",
      labels: ["autopilot"],
    });

    h.advanceMinutes(5);
    expect((await scheduler.tick()).triggeredRunIds).toEqual([]);
  });

  it("supports runNow, start/stop lifecycle, disabled loops, and isolates per-loop errors", async () => {
    const h = createHarness(
      [
        makeLoop({ id: "broken", projectId: "missing-proj", triggerKind: "schedule", enabled: true }),
        makeLoop({ id: "disabled", triggerKind: "schedule", enabled: false }),
        makeLoop({ id: "healthy", triggerKind: "schedule", enabled: true }),
      ],
      new Date("2026-11-25T10:00:00.000Z"),
    );
    const scheduler = new AutopilotScheduler({ ...h.deps, tickIntervalMs: 60_000 });

    expect(scheduler.isRunning()).toBe(false);
    scheduler.start();
    expect(scheduler.isRunning()).toBe(true);
    scheduler.stop();
    expect(scheduler.isRunning()).toBe(false);

    const tickRes = await scheduler.tick();
    expect(tickRes.evaluatedLoops).toBe(2);
    expect(tickRes.errors).toHaveLength(1);
    expect(tickRes.errors[0].loopId).toBe("broken");
    expect(tickRes.triggeredRunIds).toEqual(["run-1"]);

    // runNow works even on a disabled loop
    const nowRes = await scheduler.runNow("disabled");
    expect(nowRes).toEqual({
      ok: true,
      loopId: "disabled",
      triggeredRunIds: ["run-2"],
      checked: true,
    });

    // runNow returns structured error for unknown loopId
    const missingRes = await scheduler.runNow("does-not-exist");
    expect(missingRes.ok).toBe(false);
    expect(missingRes.error).toContain("Loop not found");
  });

  it("prevents duplicate enqueues on concurrent runNow / tick calls via per-loop in-flight lock", async () => {
    const loop = makeLoop({
      id: "cont-race",
      triggerKind: "continuous",
      intervalMinutes: 10,
    });
    const h = createHarness([loop], new Date("2026-11-25T10:00:00.000Z"));

    // Simulate async delay during enqueueRun so concurrent calls overlap in flight
    const originalEnqueue = h.deps.enqueueRun;
    h.deps.enqueueRun = async (input) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return originalEnqueue(input);
    };

    const scheduler = new AutopilotScheduler(h.deps);

    const [r1, r2] = await Promise.all([
      scheduler.runNow(loop.id),
      scheduler.runNow(loop.id),
    ]);

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(h.enqueued).toHaveLength(1);
    expect([...r1.triggeredRunIds, ...r2.triggeredRunIds]).toEqual(["run-1"]);

    // Also guard concurrent tick() + runNow() on the same loop
    h.advanceMinutes(15);
    const [tickRes, nowRes] = await Promise.all([
      scheduler.tick(),
      scheduler.runNow(loop.id),
    ]);
    expect(nowRes.ok).toBe(true);
    expect(h.enqueued).toHaveLength(2);
    expect([...tickRes.triggeredRunIds, ...nowRes.triggeredRunIds]).toEqual(["run-2"]);

    // Verify in-flight lock is released in finally if an error is thrown
    let shouldFail = true;
    h.deps.enqueueRun = async (input) => {
      if (shouldFail) {
        shouldFail = false;
        throw new Error("transient enqueue error");
      }
      return originalEnqueue(input);
    };
    const failed = await scheduler.runNow(loop.id);
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain("transient enqueue error");

    const recovered = await scheduler.runNow(loop.id);
    expect(recovered.ok).toBe(true);
    expect(recovered.triggeredRunIds).toEqual(["run-3"]);
  });

  it("drops stale watcher dispatch when the loop is disabled or switched to readOnly while checking", async () => {
    const loop = makeLoop({
      id: "watch-race",
      triggerKind: "watcher",
      runKind: "fix_ci",
      readOnly: false,
      enabled: true,
      watcher: { kind: "command", command: "npm test" },
    });
    const h = createHarness([loop], new Date("2026-11-25T10:00:00.000Z"));
    h.deps.runShellCheck = async () => {
      // Simulate user disabling and switching loop to readOnly while the shell check is in flight.
      h.loops[0].enabled = false;
      h.loops[0].readOnly = true;
      return { exitCode: 1, stdout: "", stderr: "test failed" };
    };

    const scheduler = new AutopilotScheduler(h.deps);
    const res = await scheduler.tick();
    expect(res.triggeredRunIds).toEqual([]);
    expect(h.enqueued).toHaveLength(0);
  });
});
