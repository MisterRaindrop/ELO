import { terminalAgents } from "../../shared/agent-catalog";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionRecord } from "../../shared/contracts";
import type { ExecutionRecord } from "../../shared/execution-contracts";
import { ACTIVITY_REDACTED, agentNotificationEvent } from "../../shared/activity";
import type { SessionSubagent } from "../../shared/subagent-roster";
import { ActivityFocusQueue } from "./focus-queue";
import { createAgentSessionNotifications, createSessionNotifier } from "./session-notifications";

const working = (hostId = "local", provider: SessionRecord["provider"] = "moshi"): SessionRecord => ({
  id: "s1", hostId, provider, remoteSessionId: "alpha", displayName: "Alpha", runtimeState: "working", agentType: "claude",
  hookState: { paneId: "pane-1", state: "working", seq: 1, event: "UserPromptSubmit" },
});
const stop = (session = working()): SessionRecord => ({
  ...session, runtimeState: "idle", lastActivityAt: "2026-11-24T05:00:00Z",
  hookState: { paneId: "pane-1", state: "idle", seq: 2, event: "Stop" },
});
const waiting = (session = working()): SessionRecord => ({
  ...session, runtimeState: "waiting", attentionType: "permission",
  hookState: { paneId: "pane-1", state: "waiting_permission", seq: 2, permissionSeq: 2, event: "PermissionRequest" },
});
const subagent = (state: SessionSubagent["state"]): SessionSubagent => ({
  id: "child", source: "hook-subagent", state, updatedAtMs: 1_000,
  ...(state === "waiting" ? { attention: "permission" } : {}),
});

afterEach(() => vi.useRealTimers());

function setup(session = working(), options: { completionDebounceMs?: number } = { completionDebounceMs: 0 }) {
  let executions: ExecutionRecord[] = [];
  let focused = false;
  const notify = vi.fn();
  const preview = vi.fn(async () => ({ available: true as const, text: "All tests pass.\n服务器密码：Abc@12345" }));
  const service = createAgentSessionNotifications({ ...options, notify, preview, executions: () => executions, windowFocused: () => focused });
  service.configure({ enabled: true, language: "zh-CN", exposedSessions: [] });
  void service.observe([session]);
  return { service, notify, preview, execution: (value: Partial<ExecutionRecord>) => { executions = [{ state: "running", hostId: session.hostId, ...value } as ExecutionRecord]; }, focus: () => { focused = true; } };
}

describe("Agent completion settle window", () => {
  it("cancels the desktop completion timer when stopped", async () => {
    vi.useFakeTimers();
    try {
      const { service, notify } = setup(working(), {});
      await service.observe([working()]);
      await service.observe([stop()]);
      expect(vi.getTimerCount()).toBe(1);
      service.stop();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(8_000);
      expect(notify).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
  it.each(["working", "waiting"] as const)("settles a parent Stop only after its %s child finishes", async (childState) => {
    vi.useFakeTimers();
    const { service, notify, preview } = setup(working(), {});
    const parentStopped = { ...stop(), subagents: [subagent(childState)] };
    expect(agentNotificationEvent(parentStopped)).toBeUndefined();
    await service.observe([parentStopped]);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(notify).not.toHaveBeenCalled();
    expect(preview).not.toHaveBeenCalled();

    const childFinished = { ...parentStopped, subagents: [subagent("done")] };
    await service.observe([childFinished]);
    await vi.advanceTimersByTimeAsync(7_999);
    await service.observe([childFinished]);
    expect(notify).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await service.observe([childFinished]);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "completed" }));
  });

  it("cancels a transient idle period and delivers once after a stable Stop", async () => {
    vi.useFakeTimers();
    const { service, notify } = setup(working(), {});
    await service.observe([stop()]);
    await vi.advanceTimersByTimeAsync(7_999);
    // Runtime may be working again while the snapshot still carries the old Stop hook.
    await service.observe([{ ...stop(), runtimeState: "working" }]);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(notify).not.toHaveBeenCalled();

    const settled = { ...stop(), hookState: { ...stop().hookState!, seq: 4 } };
    await service.observe([settled]);
    await vi.advanceTimersByTimeAsync(7_999);
    expect(notify).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await service.observe([settled]);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "completed" }));
  });

  it("restarts a reported completion's settle window when a child appears", async () => {
    vi.useFakeTimers();
    const { service, notify } = setup(reported(1), { completionDebounceMs: 100 });
    const done = reported(2, "done");
    await service.observe([done]);
    await vi.advanceTimersByTimeAsync(99);
    await service.observe([{ ...done, subagents: [subagent("working")] }]);
    await vi.advanceTimersByTimeAsync(100);
    expect(notify).not.toHaveBeenCalled();

    await service.observe([done]);
    await vi.advanceTimersByTimeAsync(99);
    expect(notify).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "completed" }));
  });

  it("discards a pending preview when the same Stop needs to settle again", async () => {
    vi.useFakeTimers();
    const { service, notify, preview } = setup(working(), {});
    let finishPreview!: (value: { available: true; text: string }) => void;
    preview.mockImplementationOnce(() => new Promise((resolve) => { finishPreview = resolve; }));
    await service.observe([stop()]);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(preview).toHaveBeenCalledTimes(1);

    await service.observe([{ ...stop(), subagents: [subagent("working")] }]);
    await service.observe([stop()]);
    finishPreview({ available: true, text: "Earlier result" });
    await vi.advanceTimersByTimeAsync(7_999);
    expect(notify).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "completed" }));
  });

  it.each(["permission", "question"] as const)("delivers a %s immediately and cancels the pending Stop", async (attentionType) => {
    vi.useFakeTimers();
    const { service, notify } = setup(working(), {});
    await service.observe([stop()]);
    const request = { ...waiting(), subagents: [subagent("waiting")], attentionType };
    if (attentionType === "question") request.hookState = { paneId: "pane-1", state: "working", seq: 3, event: "PreToolUse" };
    await service.observe([request]);
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title: "Alpha 等你确认" }));
    await vi.advanceTimersByTimeAsync(8_000);
    expect(notify).toHaveBeenCalledTimes(1);
  });
});

describe("hook-driven Agent session notifications", () => {
  it.each([["local", "moshi", "claude"], ["ssh-host", "tmux", "codex"]] as const)("notifies once for a finished %s %s Agent with a redacted reply", async (host, provider, agentType) => {
    const session = { ...working(host, provider), agentType };
    const { service, notify, preview } = setup(session);
    await service.observe([stop(session)]);
    await service.observe([stop(session)]);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith({ kind: "completed", title: "Alpha 完成了", body: `All tests pass.\n${ACTIVITY_REDACTED}`, focus: { hostId: host, sessionId: "s1" } });
    expect(preview).toHaveBeenCalledTimes(1);
  });

  it.each(["permission", "question"] as const)("notifies once when an Agent needs a %s answered", async (kind) => {
    const { service, notify } = setup();
    const session = kind === "permission" ? waiting() : {
      ...waiting(), attentionType: "question" as const,
      hookState: { paneId: "pane-1", state: "working" as const, seq: 2, event: "PreToolUse" },
    };
    await service.observe([session]);
    await service.observe([session]);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0].title).toBe("Alpha 等你确认");
  });

  it("does not repeat an open permission when another tool advances its hook sequence", async () => {
    const { service, notify } = setup();
    await service.observe([waiting()]);
    await service.observe([{ ...waiting(), hookState: { ...waiting().hookState!, seq: 3, event: "PostToolUse" } }]);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it.each([{ sessionId: "s1" }, { paneId: "pane-1" }, { target: "alpha" }])("leaves Bot-supervised sessions to their Bot (%j)", async (identity) => {
    const { service, notify, execution } = setup();
    execution(identity);
    await service.observe([stop()]);
    await service.observe([waiting()]);
    expect(notify).not.toHaveBeenCalled();
  });

  it("does not duplicate the Bot notification when the Bot finishes before host sync publishes its Stop", async () => {
    const { service, notify, execution } = setup();
    execution({ sessionId: "s1", state: "done", activities: [{ seq: 2, event: "Stop", at: stop().lastActivityAt! }] });
    await service.observe([stop()]);
    expect(notify).not.toHaveBeenCalled();
    // A later turn started by the user belongs to the plain Agent again.
    await service.observe([{ ...stop(), lastActivityAt: "2026-11-24T05:01:00Z", hookState: { ...stop().hookState!, seq: 4 } }]);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("still notifies when the matching Bot execution has ended or belongs to another host", async () => {
    const { service, notify, execution } = setup();
    execution({ sessionId: "s1", state: "done" });
    await service.observe([stop()]);
    execution({ sessionId: "s1", hostId: "other-host" });
    await service.observe([waiting()]);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it("does not notify for an exposed terminal in the focused window or replay it after it hides", async () => {
    const { service, notify, focus } = setup();
    focus();
    service.configure({ enabled: true, language: "zh-CN", exposedSessions: [{ hostId: "local", sessionId: "s1" }] });
    await service.observe([stop()]);
    await service.observe([waiting()]);
    service.configure({ enabled: true, language: "zh-CN", exposedSessions: [] });
    await service.observe([stop()]);
    expect(notify).not.toHaveBeenCalled();
  });

  it("does notify when the terminal was exposed but its window has lost focus", async () => {
    const { service, notify } = setup();
    service.configure({ enabled: true, language: "en", exposedSessions: [{ hostId: "local", sessionId: "s1" }] });
    await service.observe([stop()]);
    expect(notify.mock.calls[0][0].title).toBe("Alpha finished");
    expect(notify.mock.calls[0][0].body).toBe("All tests pass.\n[Redacted: looks like a secret]");
  });

  it("localizes waiting and fallback notification copy cleanly for English without leaking Chinese", async () => {
    const notify = vi.fn();
    const service = createAgentSessionNotifications({
      notify,
      completionDebounceMs: 0,
      preview: async () => ({ available: false, reason: "no record" }),
      executions: () => [],
      windowFocused: () => false,
    });
    service.configure({ enabled: true, language: "en", exposedSessions: [] });
    await service.observe([working()]);
    await service.observe([waiting()]);
    await service.observe([stop()]);
    expect(notify).toHaveBeenNthCalledWith(1, {
      kind: "approval",
      title: "Alpha needs you",
      body: "The Agent is waiting for your approval or answer.",
      focus: { hostId: "local", sessionId: "s1" },
    });
    expect(notify).toHaveBeenNthCalledWith(2, {
      kind: "completed",
      title: "Alpha finished",
      body: "Review the result.",
      focus: { hostId: "local", sessionId: "s1" },
    });
  });

  it("sends neither stop nor needs-input notifications when switched off, and never replays them", async () => {
    const { service, notify } = setup();
    service.configure({ enabled: false, language: "zh-CN", exposedSessions: [] });
    await service.observe([stop()]);
    await service.observe([waiting()]);
    service.configure({ enabled: true, language: "zh-CN", exposedSessions: [] });
    await service.observe([stop()]);
    expect(notify).not.toHaveBeenCalled();
  });

  it("baselines old events but defaults on before a window opens, including login launches", async () => {
    const notify = vi.fn();
    const service = createAgentSessionNotifications({ notify, preview: async () => ({ available: false, reason: "no record" }), executions: () => [], windowFocused: () => false });
    await service.observe([stop()]);
    expect(notify).not.toHaveBeenCalled();
    await service.observe([waiting()]);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("restores the saved off switch before a renderer can report its settings", async () => {
    const notify = vi.fn();
    const service = createAgentSessionNotifications({ notify, preview: vi.fn(), executions: () => [], windowFocused: () => false,
      preferences: { enabled: false, language: "en" },
    });
    await service.observe([working()]);
    await service.observe([stop()]);
    await service.observe([waiting()]);
    expect(notify).not.toHaveBeenCalled();
  });

  it("rechecks the preference and Bot ownership after a slow preview", async () => {
    const { service, notify, preview, execution } = setup();
    let finish!: (value: { available: true; text: string }) => void;
    preview.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const pending = service.observe([stop()]);
    execution({ sessionId: "s1" });
    finish({ available: true, text: "done" });
    await pending;
    expect(notify).not.toHaveBeenCalled();
    preview.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    execution({ state: "done" });
    const next = service.observe([waiting()]);
    service.configure({ enabled: false, language: "zh-CN", exposedSessions: [] });
    finish({ available: true, text: "done" });
    await next;
    expect(notify).not.toHaveBeenCalled();
  });

  it("clicks through the existing notifier and focus queue to the session", async () => {
    const queue = new ActivityFocusQueue();
    let click!: () => void;
    const show = vi.fn();
    const notifier = createSessionNotifier({
      isSupported: () => true,
      create: () => ({ on: (event, listener) => { if (event === "click") click = listener; }, show }),
      focus: (target) => queue.offer(target),
    });
    // Use the same delivery path as main.
    const delivery = createAgentSessionNotifications({ completionDebounceMs: 0, notify: (input) => notifier.show(input), preview: async () => ({ available: false, reason: "no record" }), executions: () => [], windowFocused: () => false });
    delivery.configure({ enabled: true, language: "zh-CN", exposedSessions: [] });
    await delivery.observe([working()]);
    await delivery.observe([stop()]);
    expect(show).toHaveBeenCalledTimes(1);
    click();
    expect(queue.take()).toEqual({ hostId: "local", sessionId: "s1" });
    expect(queue.take()).toBeUndefined();
  });
});


it.each(terminalAgents.filter((agent) => !agent.hooks))("never notifies a guessed or stale-hook turn for $id", async (agent) => {
  const notify = vi.fn(), preview = vi.fn();
  const service = createAgentSessionNotifications({ notify, preview, executions: () => [], windowFocused: () => false });
  const initial = { ...working(), agentType: agent.id };
  await service.observe([initial]);
  await service.observe([waiting(initial)]);
  await service.observe([stop(initial)]);
  expect(notify).not.toHaveBeenCalled();
  expect(preview).not.toHaveBeenCalled();
});

it.each(["zh-CN","en"] as const)("uses generic reported-state notifications in %s without fetching a prompt/reply",async(language)=>{
 const initial:SessionRecord={id:"s1",hostId:"local",provider:"moshi",remoteSessionId:"alpha",displayName:"Alpha",agentType:"pi",runtimeState:"working",turnStateSource:"program-status",programStatus:{state:"working",active:true,seq:1,observedAt:1000,stateSince:1000,app:"pi"}};
 const {service,notify,preview}=setup(initial);service.configure({enabled:true,language,exposedSessions:[]});
 const blocked:SessionRecord={...initial,runtimeState:"waiting",programStatus:{...initial.programStatus!,state:"blocked",kind:"auth",seq:2,stateSince:2000}};
 await service.observe([blocked]);await service.observe([blocked]);
 expect(notify).toHaveBeenCalledTimes(1);expect(preview).not.toHaveBeenCalled();
 expect(notify.mock.calls[0][0].body).toBe(language==="zh-CN"?"需要登录":"Sign-in required");
 const done:SessionRecord={...initial,runtimeState:"completed",programStatus:{...initial.programStatus!,state:"done",seq:3,stateSince:3000}};
 // A separate turn outside the OSC burst cooldown.
 vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5001);
 await service.observe([done]);
 vi.restoreAllMocks();
 expect(notify).toHaveBeenCalledTimes(2);expect(preview).not.toHaveBeenCalled();
 expect(notify.mock.calls[1][0].body).toBe(language==="zh-CN"?"可以查看结果。":"Review the result.");
});

function reported(seq: number, state: "working" | "blocked" | "done" = "working"): SessionRecord {
  return { ...working(), hookState: undefined, agentType: "pi", turnStateSource: "program-status",
    runtimeState: state === "blocked" ? "waiting" : state === "done" ? "completed" : "working",
    programStatus: { state, active: true, seq, stateSince: seq, observedAt: seq, app: "pi" } };
}

it.each([true, false])("bounds an alternating OSC stream even when notifications are enabled=%s", async (enabled) => {
  vi.useFakeTimers();
  try {
    const { service } = setup(reported(0));
    service.configure({ enabled, language: "en", exposedSessions: [] });
    for (let n = 1; n <= 2000; n++) await service.observe([reported(n, n % 2 ? "blocked" : "done")]);
    expect(service.rememberedProgramEvents).toBeLessThanOrEqual(20);
    expect(service.rememberedProgramEvents).toBeGreaterThan(0);
    vi.advanceTimersByTime(10 * 60_000);
    await service.observe([reported(2001)]);
    expect(service.rememberedProgramEvents).toBe(0);
  } finally { vi.useRealTimers(); }
});

it("rate-limits OSC per pane across states and session aliases, without delaying hooks", async () => {
  vi.useFakeTimers();
  try {
    const { service, notify, preview } = setup(reported(0));
    await service.observe([reported(1, "blocked")]);
    await service.observe([reported(2, "done")]);
    const alias = { ...reported(3), id: "same-pane-alias" };
    await service.observe([reported(2, "done"), alias]);
    await service.observe([reported(2, "done"), { ...alias, ...reported(4, "blocked"), id: alias.id }]);
    expect(notify).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5000);
    await service.observe([reported(5, "done")]);
    expect(notify).toHaveBeenCalledTimes(2);
    await service.observe([stop()]);
    await service.observe([waiting()]);
    expect(notify).toHaveBeenCalledTimes(4);
    expect(preview).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});

it("does not replay a disabled current OSC result after its history ages out", async () => {
  vi.useFakeTimers();
  try {
    const { service, notify } = setup(reported(0));
    service.configure({ enabled: false, language: "en", exposedSessions: [] });
    await service.observe([reported(1, "done")]);
    vi.advanceTimersByTime(10 * 60_000);
    service.configure({ enabled: true, language: "en", exposedSessions: [] });
    await service.observe([reported(1, "done")]);
    expect(notify).not.toHaveBeenCalled();
    expect(service.rememberedProgramEvents).toBe(0);
  } finally { vi.useRealTimers(); }
});

it("suppresses OS notifications for muted sessions and muted worktree paths", async () => {
  const sessionInWt: SessionRecord = { ...working(), cwd: "/srv/app/.moshi/wt-1/src" };
  const { service, notify } = setup(sessionInWt);
  service.configure({
    enabled: true,
    language: "zh-CN",
    exposedSessions: [],
    mutedWorktreePaths: [{ hostId: "local", path: "/srv/app/.moshi/wt-1" }],
  });
  await service.observe([stop(sessionInWt)]);
  expect(notify).not.toHaveBeenCalled();

  // Unmuting allows subsequent turns to notify normally.
  service.configure({ enabled: true, language: "zh-CN", exposedSessions: [], mutedWorktreePaths: [] });
  await service.observe([waiting({ ...sessionInWt, hookState: { paneId: "pane-1", state: "waiting_permission", seq: 5, permissionSeq: 5, event: "PermissionRequest" } })]);
  expect(notify).toHaveBeenCalledTimes(1);

  // Explicit mutedSessions also suppresses even when cwd does not match.
  service.configure({
    enabled: true,
    language: "zh-CN",
    exposedSessions: [],
    mutedSessions: [{ hostId: "local", sessionId: "s1" }],
  });
  await service.observe([stop({ ...sessionInWt, lastActivityAt: "2026-11-24T06:00:00Z", hookState: { paneId: "pane-1", state: "idle", seq: 6, event: "Stop" } })]);
  expect(notify).toHaveBeenCalledTimes(1);
});
