import { terminalAgents } from "../../shared/agent-catalog";
import { describe, expect, it, vi } from "vitest";
import { lookAroundDueAt, lookAroundNextAt, normalizeLookAround, patchLookAround, LOOK_AROUND_DEFAULTS } from "../../shared/bot-look-around";
import type { BotItem } from "../../shared/bot-items";
import type { SessionRecord } from "../../shared/contracts";
import { CoreDatabase } from "../core/database";
import { lookAroundChanges, lookAroundFacts, sessionLookState, type LookInput } from "./bot-look-around-check";
import { BotLookAroundRunner, lookAroundNote } from "./bot-look-around-runner";
import { BotLookAroundStore } from "./bot-look-around-store";

/** Local wall-clock time on a given day: the schedule is the Mac's own clock. */
function local(year: number, month: number, day: number, hour: number, minute = 0): number {
  return new Date(year, month - 1, day, hour, minute).getTime();
}

const MONDAY = (hour: number, minute = 0) => local(2026, 11, 23, hour, minute);
const SATURDAY = (hour: number) => local(2026, 11, 21, hour);

function item(overrides: Partial<BotItem> = {}): BotItem {
  return {
    uid: "u1", number: 3, owner: { botId: "b1", name: "小助手" }, title: "发布 2.0", description: null, doneMeans: null, status: "working",
    chat: { id: "c1", kind: "direct", title: "小助手" }, madeBy: null, question: null, closeNote: null, wait: null, links: [], version: 1,
    lastEventId: "e1", othersLastEventId: "e1", snoozedUntil: null, lastActivityAt: MONDAY(7), createdAt: MONDAY(7), updatedAt: MONDAY(7), closedAt: null,
    ...overrides,
  };
}

function session(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return { id: "s1", provider: "tmux", hostId: "h1", remoteSessionId: "dev", runtimeState: "working", ...overrides };
}

describe("look around schedule", () => {
  const on = { ...LOOK_AROUND_DEFAULTS, on: true };

  it("is due at the latest hour slot of today that it has not looked at, and never while off", () => {
    expect(lookAroundDueAt(on, 0, MONDAY(7, 59))).toBeNull();
    expect(lookAroundDueAt(on, 0, MONDAY(13, 5))).toBe(MONDAY(12));
    expect(lookAroundDueAt(on, MONDAY(12), MONDAY(13, 5))).toBeNull();
    expect(lookAroundDueAt({ ...on, on: false }, 0, MONDAY(13))).toBeNull();
    // A slot from before it was turned on is never caught up.
    expect(lookAroundDueAt({ ...on, since: MONDAY(12, 30) }, 0, MONDAY(13))).toBeNull();
    // Weekdays only: nothing on a Saturday, unless asked for every day.
    expect(lookAroundDueAt(on, 0, SATURDAY(13))).toBeNull();
    expect(lookAroundDueAt({ ...on, weekdaysOnly: false }, 0, SATURDAY(13))).toBe(SATURDAY(12));
  });

  it("says when the next look is: the next slot, skipping the weekend", () => {
    expect(lookAroundNextAt(on, MONDAY(12), MONDAY(13))).toBe(MONDAY(16));
    expect(lookAroundNextAt(on, MONDAY(20), MONDAY(21))).toBe(local(2026, 11, 24, 8));
    expect(lookAroundNextAt({ ...on, every: "mornings" }, local(2026, 11, 27, 8), local(2026, 11, 27, 9))).toBe(local(2026, 11, 30, 8));
    expect(lookAroundNextAt(on, 0, MONDAY(13))).toBe(MONDAY(13));
    expect(lookAroundNextAt(LOOK_AROUND_DEFAULTS, 0, MONDAY(13))).toBeUndefined();
  });

  it("reads a saved setting forgivingly, and stamps when it was turned on", () => {
    expect(normalizeLookAround({ on: true, every: "hourly", focus: "  CI  ", weekdaysOnly: false })).toEqual({ on: true, every: "every-4h", weekdaysOnly: false, focus: "CI" });
    expect(normalizeLookAround(null)).toEqual(LOOK_AROUND_DEFAULTS);
    expect(patchLookAround(LOOK_AROUND_DEFAULTS, { on: true }, 500)).toMatchObject({ on: true, since: 500 });
    expect(patchLookAround({ ...on, since: 1 }, { focus: "PR" }, 500)).toMatchObject({ since: 1, focus: "PR" });
  });
});

describe("look around facts", () => {
  const input = (overrides: Partial<LookInput> = {}): LookInput => ({ items: [], tasks: [], sessions: [], now: MONDAY(12), ...overrides });

  it("words only what the Bot would not hear about otherwise", () => {
    const before = lookAroundFacts(input({
      items: [item({ snoozedUntil: MONDAY(11), links: [{ kind: "execution", ref: "x1", title: "跑测试", state: "working" }] })],
      tasks: [{ id: "t1", title: "登录页", stage: "doing", stageName: "进行中", completed: false }, { id: "t2", title: "旧任务", stage: "plan", stageName: "计划", completed: false }],
      sessions: [{ hostId: "h1", sessionId: "s1", label: "dev", session: session(), hostOnline: true }],
      now: MONDAY(10),
    }));
    const after = lookAroundFacts(input({
      items: [item({ snoozedUntil: MONDAY(11), links: [{ kind: "execution", ref: "x1", title: "跑测试", state: "failed" }] })],
      tasks: [{ id: "t1", title: "登录页", stage: "done", stageName: "完成", completed: true }],
      sessions: [{ hostId: "h1", sessionId: "s1", label: "dev", session: session({ hookState: { paneId: "%1", state: "waiting_permission", seq: 2 } }), hostOnline: true }],
      now: MONDAY(12),
    }));
    expect(lookAroundChanges(before, after)).toEqual([
      "事项 #3「发布 2.0」 到了提醒时间，回到列表里了",
      "事项 #3「发布 2.0」 关联的 Agent 执行「跑测试」失败了",
      "看板任务「登录页」 已勾选完成",
      "看板任务「登录页」 从「进行中」移到了「完成」",
      "会话「dev」在等你批准或回答",
      "看板任务「旧任务」 已从看板删除",
    ]);
    // Nothing changed: nothing to say. A fact seen for the first time is not a change.
    expect(lookAroundChanges(after, after)).toEqual([]);
    expect(lookAroundChanges({}, after)).toEqual([]);
  });

  it("notices an item gone quiet, but not a closed one, and a session that stopped or went away", () => {
    const quiet = item({ lastActivityAt: MONDAY(12) - 6 * 24 * 60 * 60_000 });
    const sessions = (state: SessionRecord | undefined) => [{ hostId: "h1", sessionId: "s1", label: "dev", session: state, hostOnline: true }];
    const before = lookAroundFacts(input({ items: [{ ...quiet, lastActivityAt: MONDAY(10) }], sessions: sessions(session()) }));
    expect(lookAroundChanges(before, lookAroundFacts(input({ items: [quiet], sessions: sessions(session({ runtimeState: "idle" })) })))).toEqual([
      "事项 #3「发布 2.0」 已经 5 天以上没有动静",
      "会话「dev」的 Agent 停下来了，现在空闲",
    ]);
    expect(lookAroundChanges(before, lookAroundFacts(input({ items: [{ ...quiet, status: "done" }], sessions: sessions(undefined) })))).toEqual(["会话「dev」已不在了"]);
    expect(sessionLookState(session(), false)).toBe("offline");
    expect(sessionLookState(session({ runtimeState: "waiting" }), true)).toBe("waiting");
  });
});

describe("BotLookAroundRunner", () => {
  function world(start = MONDAY(13, 1)) {
    const core = new CoreDatabase(":memory:");
    const clock = { now: start };
    const store = new BotLookAroundStore(core, () => clock.now);
    const facts: { current: ReturnType<typeof lookAroundFacts> } = { current: {} };
    const post = vi.fn((_botId: string, _lines: readonly string[], _focus: string): string | undefined => "c1");
    const runner = new BotLookAroundRunner({ store, botExists: (id) => id === "b1", facts: () => facts.current, post, now: () => clock.now });
    const task = (stage: string, stageName: string) => lookAroundFacts({ items: [], tasks: [{ id: "t1", title: "登录页", stage, stageName, completed: false }], sessions: [], now: clock.now });
    return { core, clock, store, facts, post, runner, task };
  }

  it("looks once per hour slot while on, posts only when something changed, and keeps every look", () => {
    const w = world(MONDAY(11));
    w.store.saveSetting("b1", { on: true, focus: "看板" });
    w.clock.now = MONDAY(13, 2);
    w.facts.current = w.task("doing", "进行中");
    w.runner.tick();
    // The first look only notes how things stand.
    expect(w.post).not.toHaveBeenCalled();
    w.runner.tick();
    expect(w.store.runs("b1")).toHaveLength(1);
    expect(w.store.runs("b1")[0]).toMatchObject({ trigger: "schedule", baseline: true, changes: 0, posted: false });

    w.clock.now = MONDAY(16, 1);
    w.runner.tick();
    expect(w.post).not.toHaveBeenCalled();
    expect(w.store.runs("b1")[0]).toMatchObject({ changes: 0, posted: false });

    w.clock.now = MONDAY(20, 3);
    w.facts.current = w.task("done", "完成");
    w.runner.tick();
    expect(w.post).toHaveBeenCalledWith("b1", ["看板任务「登录页」 从「进行中」移到了「完成」"], "看板", undefined);
    expect(w.store.runs("b1")[0]).toMatchObject({ changes: 1, posted: true, conversationId: "c1" });
    expect(w.store.view("b1", false)).toMatchObject({ lastLookedAt: MONDAY(20, 3), nextAt: local(2026, 11, 24, 8), running: false });
  });

  it("looks now on request, even while off, standing in for the hour just past", () => {
    const w = world();
    w.facts.current = w.task("doing", "进行中");
    expect(w.runner.lookNow("b1")).toEqual({ started: true, changes: 0, posted: false });
    w.facts.current = w.task("review", "审核");
    expect(w.runner.lookNow("b1")).toEqual({ started: true, changes: 1, posted: true });
    expect(w.runner.lookNow("nobody")).toEqual({ refused: "not_found" });
    expect(w.store.runs("b1").map((run) => run.trigger)).toEqual(["manual", "manual"]);
    // Turned on now, the 12:00 slot was stood in for, and the next is 16:00.
    w.store.saveSetting("b1", { on: true });
    w.runner.tick();
    expect(w.store.runs("b1")).toHaveLength(2);
  });

  it("tells a change again next time when the Bot had nowhere to hear it, and records a failed read", () => {
    const w = world();
    w.facts.current = w.task("doing", "进行中");
    w.runner.lookNow("b1");
    w.facts.current = w.task("done", "完成");
    w.post.mockReturnValueOnce(undefined);
    w.runner.lookNow("b1");
    expect(w.store.runs("b1")[0]).toMatchObject({ changes: 1, posted: false, error: "这个 Bot 没有可以发言的对话" });
    w.runner.lookNow("b1");
    expect(w.post).toHaveBeenCalledTimes(2);
    w.facts.current = undefined as never;
    const failing = new BotLookAroundRunner({ store: w.store, botExists: () => true, facts: () => { throw new Error("读不到看板"); }, post: w.post, now: () => w.clock.now });
    failing.lookNow("b1");
    expect(w.store.runs("b1")[0]).toMatchObject({ error: "读不到看板", posted: false });
  });

  it("ends a look a quit cut off, and keeps fifty looks per Bot", () => {
    const w = world();
    w.store.beginRun("b1", "schedule");
    w.facts.current = {};
    w.runner.lookNow("b1");
    expect(w.store.runs("b1")[1]).toMatchObject({ error: "Moshi 关闭时这次查看还没有完成" });
    for (let index = 0; index < 60; index += 1) {
      w.clock.now += 1;
      w.runner.lookNow("b1");
    }
    expect(w.store.runs("b1", 100)).toHaveLength(50);
  });

  it("words the note with the changes, the focus, and the tools to search for first", () => {
    const note = lookAroundNote(["看板任务「登录页」 已勾选完成"], "CI", "今天 12:00");
    expect(note).toContain("自今天 12:00以来有这些变化：\n- 看板任务「登录页」 已勾选完成");
    expect(note).toContain("用户希望你特别留意：CI");
    expect(note).toContain("tool_search");
  });
});


it.each(terminalAgents.filter((agent) => !agent.hooks))("does not wake the Bot for guessed turn changes from $id", (agent) => {
  const states = ["working", "waiting", "completed", "failed", "idle"] as const;
  for (const runtimeState of states) {
    const old = session({ agentType: agent.id, runtimeState, attentionType: "permission", hookState: { paneId: "%1", state: "waiting_permission", event: "PermissionRequest", seq: 4 } });
    expect(sessionLookState(old, true)).toBe("unknown");
    expect(sessionLookState(old, false)).toBe("offline");
  }
  const fact = (runtimeState: SessionRecord["runtimeState"]) => ({ s: { kind: "session" as const, label: "Kiro", state: sessionLookState(session({ agentType: agent.id, runtimeState }), true) } });
  expect(lookAroundChanges(fact("working"), fact("waiting"))).toEqual([]);
  expect(lookAroundChanges(fact("working"), fact("idle"))).toEqual([]);
});

it("reads existing look-around facts and settings, and records unknown without an upgrade wake-up", () => {
  const core = new CoreDatabase(":memory:");
  try {
    const store = new BotLookAroundStore(core, () => MONDAY(13));
    const setting = store.saveSetting("b1", { on: true });
    const previous = { s: { kind: "session" as const, label: "Kiro", state: "working" as const } };
    store.recordLook("b1", previous, MONDAY(8), MONDAY(8));
    expect(store.state("b1").seen).toEqual(previous);
    const next = { s: { ...previous.s, state: sessionLookState(session({ agentType: "kiro", runtimeState: "idle" }), true) } };
    expect(lookAroundChanges(store.state("b1").seen!, next)).toEqual([]);
    store.recordLook("b1", next, MONDAY(13));
    expect(store.state("b1").seen).toEqual({ s: { kind: "session", label: "Kiro", state: "unknown" } });
    expect(store.setting("b1")).toEqual(setting);
  } finally { core.close(); }
});
