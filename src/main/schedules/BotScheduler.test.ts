import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotRepository } from "../bots/BotRepository";
import { BotRuntimeSwitchKey, BotRuntimeSwitches } from "../bots/runtime/runtime-switches";
import { CoreDatabase } from "../core/database";
import { coreHostId } from "../../shared/execution-contracts";
import type { StoredExecution } from "../executions/ExecutionStore";
import { BotScheduleStore } from "./BotScheduleStore";
import { BotScheduler } from "./BotScheduler";

describe("BotScheduler", () => {
  let core: CoreDatabase;
  let bots: BotRepository;
  let store: BotScheduleStore;
  let conversationId: string;
  let now: Date;
  const clock = () => now;

  beforeEach(() => {
    now = new Date("2026-10-20T01:01:00.000Z");
    core = new CoreDatabase(":memory:");
    bots = new BotRepository(core, clock);
    store = new BotScheduleStore(core, clock);
    conversationId = bots.createBot({
      name: "Reviewer", avatar: "R", avatarKind: "monogram", responsibility: "审核", environment: "本机",
    }).conversation.id;
  });

  afterEach(() => core.close());

  function trip(id: string): void {
    for (let i = 0; i < 3; i++) store.breakerStore().recordRunOutcome(id, { kind: "run_failed", reason: "构建失败" });
  }

  it("keeps tmux receipts pending during startup and re-reads targets before dispatching once", async () => {
    const target = { hostId: "remote", sessionId: "shell", transport: "tmux" };
    bots.setConversationOptions(conversationId, { linkedTargets: [target] });
    const { id } = store.save({ conversationId, name: "审核", prompt: "检查", kind: "daily", localTime: "09:00", retryLimit: 1 });
    store.claim(id, "pending");
    store.claim(id, "cancelled");
    store.claim(id, "retry");
    const retry = store.run(id, "retry")!;
    store.startRun(retry.id);
    store.failRun(retry.id, "启动失败");
    now = new Date(now.getTime() + 60_000);
    const probing = new Set(["remote"]);
    const createExecutions = vi.fn(() => [{ id: "exec" } as StoredExecution]);
    const scheduler = new BotScheduler(store, bots, { createExecutions }, clock, undefined, undefined,
      { probing: (hostId) => probing.has(hostId) });
    scheduler.start();
    try {
      await scheduler.tick();
      expect(createExecutions).not.toHaveBeenCalled();
      expect(store.run(id, "pending")).toMatchObject({ state: "pending", attempt: 0 });
      expect(store.run(id, "retry")).toMatchObject({ state: "retry_wait", attempt: 1 });
      expect(store.run(id, "2026-10-20")).toMatchObject({ state: "pending", attempt: 0 });
      expect(store.breakerStore().get(id).consecutiveRunFailures).toBe(0);

      const updated = { ...target, sessionId: "updated" };
      bots.setConversationOptions(conversationId, { linkedTargets: [updated] });
      store.completeRun(store.run(id, "cancelled")!.id, "skipped", "已取消");
      const due = vi.spyOn(store, "due");
      probing.clear();
      scheduler.hostReady("remote");
      scheduler.hostReady("remote");
      await vi.waitFor(() => expect(createExecutions).toHaveBeenCalledTimes(3));
      expect(createExecutions).toHaveBeenCalledWith(expect.objectContaining({ targets: [updated] }));
      expect(store.run(id, "retry")).toMatchObject({ state: "dispatched", attempt: 2 });
      expect(store.run(id, "cancelled")).toMatchObject({ state: "skipped", attempt: 0 });
      expect(due).not.toHaveBeenCalled();
    } finally {
      scheduler.stop();
    }
  });

  it.each(["hostReady", "tick"])("rechecks grace on %s without skipping manual runs or retries", async (resume) => {
    now = new Date("2026-10-20T01:00:59.000Z");
    bots.setConversationOptions(conversationId, { linkedTargets: [{ hostId: "remote", sessionId: "shell", transport: "tmux" }] });
    const { id } = store.save({ conversationId, name: "审核", prompt: "检查", kind: "daily", localTime: "09:00",
      timeZone: "Asia/Shanghai", misfirePolicy: "skip", misfireGraceMinutes: 1, retryLimit: 1 });
    let probing = true;
    const createExecutions = vi.fn(() => [{ id: "exec" } as StoredExecution]);
    const scheduler = new BotScheduler(store, bots, { createExecutions }, clock, undefined, undefined, { probing: () => probing });
    scheduler.start();
    try {
      await scheduler.tick();
      expect(store.run(id, "2026-10-20")).toMatchObject({ state: "pending", attempt: 0 });
      await scheduler.runNow(id);
      store.claim(id, "retry");
      const retry = store.run(id, "retry")!;
      store.startRun(retry.id);
      store.failRun(retry.id, "启动失败");
      now = new Date("2026-10-20T01:02:02.000Z");
      probing = false;
      if (resume === "hostReady") scheduler.hostReady("remote");
      await scheduler.tick();
      expect(store.run(id, "2026-10-20")).toMatchObject({ state: "skipped", attempt: 0 });
      expect(store.runs({ scheduleId: id }).find((run) => run.trigger === "manual")?.state).toBe("dispatched");
      await scheduler.tick();
      expect(store.run(id, "retry")).toMatchObject({ state: "dispatched", attempt: 2 });
      expect(createExecutions).toHaveBeenCalledTimes(2);
    } finally {
      scheduler.stop();
    }
  });

  it("runs local work while probing and handles the host becoming ready during an active tick", async () => {
    bots.setConversationOptions(conversationId, { linkedTargets: [{ hostId: "remote", sessionId: "shell", transport: "tmux" }] });
    const remote = store.save({ conversationId, name: "审核", prompt: "检查", kind: "daily", localTime: "09:00" });
    const local = bots.createBot({
      name: "Local", avatar: "L", avatarKind: "monogram", responsibility: "整理", environment: "本机",
    }).conversation;
    store.save({ conversationId: local.id, name: "整理", prompt: "整理", kind: "daily", localTime: "09:00" });
    let release!: (items: StoredExecution[]) => void;
    const createWorkspaceExecutions = vi.fn(() => new Promise<StoredExecution[]>((resolve) => { release = resolve; }));
    const createExecutions = vi.fn(() => [{ id: "exec" } as StoredExecution]);
    const probing = new Set(["remote"]);
    const scheduler = new BotScheduler(store, bots, { createExecutions, createWorkspaceExecutions }, clock, undefined, undefined,
      { probing: (hostId) => probing.has(hostId) });
    scheduler.start();
    try {
      await vi.waitFor(() => expect(createWorkspaceExecutions).toHaveBeenCalledTimes(1));
      expect(store.run(remote.id, "2026-10-20")).toMatchObject({ state: "pending", attempt: 0 });
      const tick = scheduler.tick();
      probing.clear();
      scheduler.hostReady("remote");
      release([{ id: "local" } as StoredExecution]);
      await tick;
      await vi.waitFor(() => expect(createExecutions).toHaveBeenCalledTimes(1));
      expect(createWorkspaceExecutions).toHaveBeenCalledTimes(1);
      expect(store.run(remote.id, "2026-10-20")).toMatchObject({ state: "dispatched", attempt: 1 });
    } finally {
      scheduler.stop();
    }
  });

  it("ignores late probe completions after stop and resumes pending work on restart", async () => {
    bots.setConversationOptions(conversationId, { linkedTargets: [{ hostId: "remote", sessionId: "shell", transport: "tmux" }] });
    store.save({ conversationId, name: "审核", prompt: "检查", kind: "daily", localTime: "09:00" });
    const probing = new Set(["remote"]);
    const createExecutions = vi.fn(() => [{ id: "exec" } as StoredExecution]);
    const scheduler = new BotScheduler(store, bots, { createExecutions }, clock, undefined, undefined,
      { probing: (hostId) => probing.has(hostId) });
    scheduler.start();
    try {
      await scheduler.tick();
      scheduler.stop();
      probing.clear();
      scheduler.hostReady("remote");
      await Promise.resolve();
      expect(createExecutions).not.toHaveBeenCalled();
      scheduler.start();
      await scheduler.tick();
      expect(createExecutions).toHaveBeenCalledTimes(1);
    } finally {
      scheduler.stop();
    }
  });

  it("blocks pending, retry and due work without claiming it, then closes after one half-open probe", async () => {
    const { id } = store.save({ conversationId, name: "构建", prompt: "检查", kind: "daily", localTime: "09:00", retryLimit: 1 });
    store.claim(id, "pending");
    store.claim(id, "retry");
    const retry = store.run(id, "retry")!;
    store.startRun(retry.id);
    store.failRun(retry.id, "启动失败");
    trip(id);
    now = new Date(now.getTime() + 60_000);
    const createWorkspaceExecutions = vi.fn(async () => [{ id: "probe" } as StoredExecution]);
    let state: StoredExecution["state"] = "running";
    const scheduler = new BotScheduler(store, bots, { createExecutions: vi.fn(), createWorkspaceExecutions }, clock,
      { get: () => ({ state } as StoredExecution) });

    await scheduler.tick();
    await scheduler.tick();
    expect(createWorkspaceExecutions).not.toHaveBeenCalled();
    expect(store.run(id, "pending")).toMatchObject({ state: "pending", attempt: 0 });
    expect(store.run(id, "retry")).toMatchObject({ state: "retry_wait", attempt: 1 });
    expect(store.run(id, "2026-10-20")).toBeUndefined();
    expect(bots.messages(conversationId).filter((m) => m.text.includes("熔断"))).toHaveLength(1);
    expect(store.resetBreaker(id)).toMatchObject({ breakerState: "half_open", breakerEpoch: 1 });
    await scheduler.tick();
    await scheduler.tick();
    expect(createWorkspaceExecutions).toHaveBeenCalledTimes(1);
    expect(store.get(id)?.breakerState).toBe("half_open");
    state = "done";
    await scheduler.tick();
    expect(store.breakerStore().get(id)).toMatchObject({ breakerState: "closed", consecutiveRunFailures: 0, breakerReason: null });
    expect(store.get(id)?.breakerReason).toBeUndefined();
    expect(createWorkspaceExecutions).toHaveBeenCalledTimes(3);
  });

  it("reopens on a failed manual probe and alerts once per epoch even with ordinary failure messages disabled", async () => {
    const { id } = store.save({ conversationId, name: "构建", prompt: "检查", kind: "daily", localTime: "09:00",
      retryLimit: 0, notifyOnFailure: false });
    const createWorkspaceExecutions = vi.fn(async () => { throw new Error("启动失败"); });
    const scheduler = new BotScheduler(store, bots, { createExecutions: vi.fn(), createWorkspaceExecutions }, clock);
    for (let day = 0; day < 3; day++) {
      now = new Date(Date.UTC(2026, 9, 20 + day, 1, 1));
      await scheduler.tick();
    }
    expect(bots.findMessageByClientId(conversationId, `breaker:${id}:1`)).toMatchObject({ sender: "system" });
    const reset = vi.spyOn(store, "resetBreaker");
    await scheduler.runNow(id);
    expect(reset).toHaveBeenCalledExactlyOnceWith(id);
    expect(store.get(id)).toMatchObject({ breakerState: "open", breakerEpoch: 2, breakerReason: "启动失败" });
    expect(bots.findMessageByClientId(conversationId, `breaker:${id}:2`)).toMatchObject({ sender: "system" });
    now = new Date("2026-10-23T01:01:00.000Z");
    await scheduler.tick();
    expect(createWorkspaceExecutions).toHaveBeenCalledTimes(4);
    expect(bots.messages(conversationId).filter((m) => m.text.includes("熔断"))).toHaveLength(2);
  });

  it("keeps a half-open probe exclusive during retry backoff, including after a scheduler restart", async () => {
    const { id } = store.save({ conversationId, name: "构建", prompt: "检查", kind: "daily", localTime: "09:00", retryLimit: 1 });
    trip(id);
    const createWorkspaceExecutions = vi.fn().mockRejectedValueOnce(new Error("启动失败")).mockResolvedValue([{ id: "probe" }]);
    const supervisor = { createExecutions: vi.fn(), createWorkspaceExecutions };
    await new BotScheduler(store, bots, supervisor, clock).runNow(id);
    const key = `manual:${now.toISOString()}`;
    expect(store.run(id, key)).toMatchObject({ state: "retry_wait" });
    const scheduler = new BotScheduler(store, bots, supervisor, clock);
    await scheduler.tick();
    expect(createWorkspaceExecutions).toHaveBeenCalledTimes(1);
    now = new Date(now.getTime() + 60_000);
    await scheduler.tick();
    expect(createWorkspaceExecutions).toHaveBeenCalledTimes(2);
    expect(store.run(id, key)).toMatchObject({ state: "dispatched", attempt: 2 });
    expect(store.get(id)?.breakerState).toBe("half_open");
    expect(store.run(id, "2026-10-20")).toBeUndefined();
  });

  it("recovers an unwritten alert before the next due date and rolls back the claim on message failure", async () => {
    const { id } = store.save({ conversationId, name: "构建", prompt: "检查", kind: "daily", localTime: "23:00" });
    trip(id);
    expect(store.due()).toEqual([]);
    const append = vi.spyOn(bots, "appendMessage").mockImplementationOnce(() => { throw new Error("write failed"); });
    const scheduler = new BotScheduler(store, bots, { createExecutions: vi.fn() }, clock);
    await expect(scheduler.tick()).rejects.toThrow("write failed");
    expect(store.breakerStore().get(id).breakerAlertedEpoch).toBe(0);
    const restarted = new BotScheduler(new BotScheduleStore(core, clock), bots, { createExecutions: vi.fn() }, clock);
    await restarted.tick();
    await restarted.tick();
    expect(append).toHaveBeenCalledTimes(2);
    expect(bots.findMessageByClientId(conversationId, `breaker:${id}:1`)?.text).toContain("连续 3 次运行失败");
  });

  it("excludes misfires, user cancellations, usage limits and global pauses without clearing a prior failure", async () => {
    const { id } = store.save({ conversationId, name: "检查", prompt: "检查", kind: "daily", localTime: "08:00",
      misfirePolicy: "skip", misfireGraceMinutes: 5, retryLimit: 0 });
    const breaker = store.breakerStore();
    breaker.recordRunOutcome(id, { kind: "run_failed" });
    const record = vi.spyOn(breaker, "recordRunOutcome");
    const supervisor = { pausedAll: false, createExecutions: vi.fn(), createWorkspaceExecutions: vi.fn(async () => [{ id: "exec" } as StoredExecution]) };
    let execution = { state: "cancelled", failure: "用户取消" } as StoredExecution;
    const scheduler = new BotScheduler(store, bots, supervisor, clock, { get: () => execution });
    await scheduler.tick();
    expect(store.run(id, "2026-10-20")?.state).toBe("skipped");
    await scheduler.runNow(id);
    await scheduler.tick();
    expect(store.runs({ scheduleId: id })[0]).toMatchObject({ state: "skipped", error: "用户取消" });
    now = new Date(now.getTime() + 60_000);
    execution = { state: "failed", failure: "usage_limited" } as StoredExecution;
    await scheduler.runNow(id);
    await scheduler.tick();
    now = new Date(now.getTime() + 60_000);
    await scheduler.runNow(id);
    supervisor.pausedAll = true;
    execution = { state: "failed", failure: "全部 Bot 已暂停。" } as StoredExecution;
    await scheduler.tick();
    supervisor.pausedAll = false;
    await scheduler.tick();
    expect(record.mock.calls.map(([, outcome]) => outcome.kind)).toEqual(["excluded", "excluded", "excluded", "excluded"]);
    expect(breaker.get(id)).toMatchObject({ breakerState: "closed", consecutiveRunFailures: 1 });
  });

  it.each([
    [new Error("usage_limited"), "usage_limited"],
    [new Error("The daemon restarted and could not restore the agent"), "restart"],
    [Object.assign(new Error("interrupted"), { code: "PROCESS_RESTART" }), "restart"],
    [new Error("pausedAll"), "paused_all"],
    [Object.assign(new Error("checkout is busy"), { code: "WORKSPACE_WRITER_BUSY" }), "writer_busy"],
    [Object.assign(new Error("connect failed"), { code: "ENETUNREACH" }), "network_unreachable"],
    [new Error("主机长时间无法连接，已停止推进。"), "network_unreachable"],
  ] as const)("excludes a dispatch failure %s as %s", async (error, reason) => {
    const { id } = store.save({ conversationId, name: "检查", prompt: "检查", kind: "daily", localTime: "09:00", retryLimit: 0 });
    const record = vi.spyOn(store.breakerStore(), "recordRunOutcome");
    const scheduler = new BotScheduler(store, bots, { createExecutions: vi.fn(), createWorkspaceExecutions: vi.fn().mockRejectedValue(error) }, clock);
    await scheduler.tick();
    expect(record).toHaveBeenCalledExactlyOnceWith(id, { kind: "excluded", reason });
    expect(store.breakerStore().get(id).consecutiveRunFailures).toBe(0);
  });

  it("dispatches linked targets in chat mode with an isolated native session and a stable idempotency key", async () => {
    const native = {
      hostId: "local", sessionId: "review", transport: "native", provider: "codex", cwd: "/workspace/review", label: "Review",
    };
    const tmux = { hostId: "remote", sessionId: "shell", transport: "tmux" };
    const linkedTargets = [native, tmux];
    bots.setConversationOptions(conversationId, { linkedTargets });
    const schedule = store.save({ conversationId, name: "晨间审核", prompt: "审核五个 PR", kind: "daily", localTime: "09:00" });
    const createExecutions = vi.fn(() => [{ id: "exec-linked" } as StoredExecution]);
    const createWorkspaceExecutions = vi.fn();
    const scheduler = new BotScheduler(store, bots, { createExecutions, createWorkspaceExecutions }, clock);

    await scheduler.tick();
    await scheduler.tick();

    const run = store.run(schedule.id, "2026-10-20")!;
    expect(createExecutions).toHaveBeenCalledExactlyOnceWith({
      conversationId,
      clientMessageId: `schedule:${schedule.id}:2026-10-20`,
      goal: schedule.prompt,
      mode: "chat",
      targets: [{ ...native, sessionId: `review:schedule-run:${run.id}` }, tmux],
    });
    expect(createWorkspaceExecutions).not.toHaveBeenCalled();
    expect(bots.getConversation(conversationId)?.linkedTargets).toEqual(linkedTargets);
    expect(run).toMatchObject({ state: "dispatched", executionIds: ["exec-linked"] });
    expect(store.get(schedule.id)?.lastExecutionIds).toEqual(["exec-linked"]);
    expect(store.get(schedule.id)?.lastError).toBeUndefined();
  });

  it("dispatches each workspace occurrence in chat mode with its own session ID", async () => {
    const schedule = store.save({ conversationId, name: "整理", prompt: "整理日志", kind: "daily", localTime: "09:00" });
    const createExecutions = vi.fn();
    const createWorkspaceExecutions = vi.fn()
      .mockResolvedValueOnce([{ id: "exec-ws-1" }])
      .mockResolvedValueOnce([{ id: "exec-ws-2" }]);
    const scheduler = new BotScheduler(store, bots, { createExecutions, createWorkspaceExecutions }, clock);

    await scheduler.tick();
    now = new Date("2026-10-21T01:01:00.000Z");
    await scheduler.tick();

    expect(createExecutions).not.toHaveBeenCalled();
    expect(createWorkspaceExecutions).toHaveBeenCalledTimes(2);
    for (const [index, runKey] of ["2026-10-20", "2026-10-21"].entries()) {
      const run = store.run(schedule.id, runKey)!;
      expect(createWorkspaceExecutions).toHaveBeenNthCalledWith(index + 1, {
        conversationId,
        clientMessageId: `schedule:${schedule.id}:${runKey}`,
        goal: schedule.prompt,
        mode: "chat",
        sessionId: `schedule-run:${run.id}`,
      });
      expect(run).toMatchObject({ state: "dispatched", executionIds: [`exec-ws-${index + 1}`] });
    }
  });

  it("dispatches a daily skip-policy schedule within grace after the spring-forward gap", async () => {
    now = new Date("2026-03-08T06:59:30Z");
    const schedule = store.save({ conversationId, name: "检查", prompt: "检查", kind: "daily",
      localTime: "02:30", timeZone: "America/New_York", misfirePolicy: "skip", misfireGraceMinutes: 5 });
    const createWorkspaceExecutions = vi.fn(async () => [{ id: "exec" } as StoredExecution]);
    const scheduler = new BotScheduler(store, bots, { createExecutions: vi.fn(), createWorkspaceExecutions }, clock);

    await scheduler.tick();
    expect(createWorkspaceExecutions).not.toHaveBeenCalled();
    now = new Date("2026-03-08T07:04:30Z");
    await scheduler.tick();
    await scheduler.tick();

    expect(createWorkspaceExecutions).toHaveBeenCalledTimes(1);
    expect(store.run(schedule.id, "2026-03-08")).toMatchObject({
      state: "dispatched", scheduledAt: "2026-03-08T07:00:00.000Z", executionIds: ["exec"],
    });
  });

  it.each([
    { scenario: "all execution records are missing", executionIds: ["deleted", "lost"] },
    { scenario: "the receipt has no execution IDs", executionIds: [] },
  ])("fails a dispatched receipt when $scenario", async ({ executionIds }) => {
    const schedule = store.save({ conversationId, name: "审核", prompt: "检查", kind: "daily", localTime: "09:00" });
    const runKey = "2026-10-20";
    store.claim(schedule.id, runKey);
    const { id } = store.run(schedule.id, runKey)!;
    store.startRun(id);
    store.dispatchRun(id, executionIds);
    const get = vi.fn<(id: string) => undefined>();
    const createExecutions = vi.fn();
    const createWorkspaceExecutions = vi.fn();
    const scheduler = new BotScheduler(store, bots, { createExecutions, createWorkspaceExecutions }, clock, { get });
    const listener = vi.fn();
    scheduler.onChange(listener);

    now = new Date("2026-10-20T01:02:00.000Z");
    await scheduler.tick();

    expect(store.run(schedule.id, runKey)).toMatchObject({
      state: "failed", attempt: 1, error: "关联的执行记录已不存在", finishedAt: now.toISOString(), executionIds,
    });
    expect(get.mock.calls).toEqual(executionIds.map((executionId) => [executionId]));
    now = new Date("2026-10-20T01:10:00.000Z");
    await scheduler.tick();
    expect(listener).toHaveBeenCalledExactlyOnceWith(conversationId);
    expect(createExecutions).not.toHaveBeenCalled();
    expect(createWorkspaceExecutions).not.toHaveBeenCalled();
  });

  it.each(["done", "failed", "cancelled"] as const)("reconciles a partially missing receipt after its remaining execution is %s", async (finalState) => {
    const schedule = store.save({ conversationId, name: "审核", prompt: "检查", kind: "daily", localTime: "09:00", retryLimit: 1 });
    const runKey = "2026-10-20";
    const executionIds = ["deleted", "remaining"];
    const createWorkspaceExecutions = vi.fn()
      .mockResolvedValueOnce(executionIds.map((id) => ({ id })))
      .mockResolvedValueOnce([{ id: "retry" }]);
    let state: StoredExecution["state"] = "running";
    const get = (id: string) => id === "remaining" ? { state, failure: "执行结束" } as StoredExecution : undefined;
    const scheduler = new BotScheduler(store, bots, { createExecutions: vi.fn(), createWorkspaceExecutions }, clock, { get });

    await scheduler.tick();
    await scheduler.tick();
    expect(store.run(schedule.id, runKey)).toMatchObject({ state: "dispatched", attempt: 1, executionIds });
    expect(createWorkspaceExecutions).toHaveBeenCalledTimes(1);

    state = finalState;
    await scheduler.tick();
    if (finalState === "cancelled") {
      expect(store.run(schedule.id, runKey)).toMatchObject({ state: "skipped", error: "执行结束", finishedAt: now.toISOString() });
      now = new Date("2026-10-20T01:02:00.000Z");
      await scheduler.tick();
      expect(createWorkspaceExecutions).toHaveBeenCalledTimes(1);
    } else {
      expect(store.run(schedule.id, runKey)).toMatchObject({
        state: "retry_wait", error: "部分关联的执行记录已不存在", nextAttemptAt: "2026-10-20T01:02:00.000Z",
      });
      now = new Date("2026-10-20T01:02:00.000Z");
      await scheduler.tick();
      expect(store.run(schedule.id, runKey)).toMatchObject({ state: "dispatched", attempt: 2, trigger: "retry", executionIds: ["retry"] });
      expect(createWorkspaceExecutions).toHaveBeenCalledTimes(2);
    }
  });

  it("runs git preflight for reusable_clean_reset schedules, trips breaker on dirty checkouts, and resets clean behind checkouts", async () => {
    const root = mkdtempSync(join(tmpdir(), "moshi-sched-preflight-"));
    const bare = join(root, "origin.git");
    const dir = join(root, "work");
    const other = join(root, "other");
    try {
      const git = (args: string[], cwd = root) => execFileSync("git", args, { cwd, encoding: "utf8" });
      git(["init", "--bare", bare]);
      git(["clone", bare, dir]);
      git(["checkout", "-b", "main"], dir);
      git(["config", "user.email", "bot@example.com"], dir);
      git(["config", "user.name", "Bot"], dir);
      writeFileSync(join(dir, "app.txt"), "v1\n");
      git(["add", "app.txt"], dir);
      git(["commit", "-m", "v1"], dir);
      git(["push", "-u", "origin", "main"], dir);

      // Advance origin/main to v2 via a second clone and fetch it in dir so dir is behind upstream.
      git(["clone", "-b", "main", bare, other]);
      git(["config", "user.email", "bot@example.com"], other);
      git(["config", "user.name", "Bot"], other);
      writeFileSync(join(other, "app.txt"), "v2\n");
      git(["add", "app.txt"], other);
      git(["commit", "-m", "v2"], other);
      git(["push", "origin", "main"], other);
      git(["fetch", "origin"], dir);

      bots.setConversationOptions(conversationId, { approvalLevel: "auto" });
      bots.updateWorkspace(conversationId, bots.getConversation(conversationId)?.workspace, {
        kind: "project",
        hostId: coreHostId,
        path: dir,
      });

      const schedule = store.save({
        conversationId,
        name: "每日预检构建",
        prompt: "跑构建",
        kind: "daily",
        localTime: "09:00",
        retryLimit: 0,
        resetPolicy: "reusable_clean_reset",
      });
      const createWorkspaceExecutions = vi.fn(async () => [{ id: "exec-clean" } as StoredExecution]);
      const switches = new BotRuntimeSwitches(core);
      const scheduler = new BotScheduler(
        store, bots, { createExecutions: vi.fn(), createWorkspaceExecutions }, clock, undefined, undefined, { switches },
      );

      // Dirty checkout -> preflight fails twice -> trips breaker as preflight_failed and keeps dirty file intact.
      writeFileSync(join(dir, "app.txt"), "dirty-local-edit\n");
      await scheduler.tick();
      expect(createWorkspaceExecutions).not.toHaveBeenCalled();
      expect(store.breakerStore().get(schedule.id)).toMatchObject({ consecutivePreflightFailures: 1, breakerState: "closed" });

      now = new Date("2026-10-21T01:01:00.000Z");
      await scheduler.tick();
      expect(createWorkspaceExecutions).not.toHaveBeenCalled();
      expect(store.breakerStore().get(schedule.id)).toMatchObject({ consecutivePreflightFailures: 2, breakerState: "open" });
      expect(readFileSync(join(dir, "app.txt"), "utf8")).toBe("dirty-local-edit\n");

      // Turning ScheduleBreaker switch OFF bypasses breaker gate, and cleaning the checkout lets preflight reset to v2 and dispatch.
      git(["checkout", "--", "app.txt"], dir);
      switches.set(BotRuntimeSwitchKey.ScheduleBreaker, false);
      now = new Date("2026-10-22T01:01:00.000Z");
      await scheduler.tick();
      expect(createWorkspaceExecutions).toHaveBeenCalledTimes(1);
      expect(readFileSync(join(dir, "app.txt"), "utf8")).toBe("v2\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps a dispatched schedule run open while armed waits exist for that run", async () => {
    const schedule = store.save({ conversationId, name: "等待 CI", prompt: "盯住 CI", kind: "daily", localTime: "09:00" });
    const createWorkspaceExecutions = vi.fn(async () => [{ id: "exec-wait" } as StoredExecution]);
    let armed = true;
    const waitEngine = { hasArmedWaitsForScheduleRun: vi.fn(() => armed) };
    const scheduler = new BotScheduler(
      store, bots, { createExecutions: vi.fn(), createWorkspaceExecutions }, clock,
      { get: () => ({ state: "done" } as StoredExecution) },
      undefined,
      { waitEngine },
    );

    await scheduler.tick();
    await scheduler.tick();
    expect(store.run(schedule.id, "2026-10-20")?.state).toBe("dispatched");
    expect(waitEngine.hasArmedWaitsForScheduleRun).toHaveBeenCalled();

    armed = false;
    await scheduler.tick();
    expect(store.run(schedule.id, "2026-10-20")?.state).toBe("succeeded");
  });
});
