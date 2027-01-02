import { describe, expect, it } from "vitest";
import type { ChatEvent, ChatSnapshot } from "./chat-feed";
import {
  type ChatViewInput,
  view,
  foldLabel,
  stepLabel,
  lines,
  kindOf,
  risky,
  turnLabel,
  groups,
  time,
  ago,
  titleOf,
  deriveChatViewInputFromFeed,
  deriveStepsFromEvents,
} from "./chat-state-view";

// The 28 published cases are kept local so CI does not need the kit installed.
const cases: [string, ChatViewInput, Record<string, unknown>][] = [
  [
    "空闲，输入框空",
    {},
    { status: "idle", tail: null, slots: ["voice", "send-off"], enter: "none", actions: true, steps: "folded" },
  ],
  ["空闲，有草稿", { draft: true }, { tail: null, slots: ["voice", "send"], enter: "send" }],
  [
    "刚发送",
    { justSent: true },
    { status: "running", tail: "正在处理", slots: ["voice", "stop"], actions: false, steps: "live" },
  ],
  ["正在思考", { running: true, thinking: true, quiet: 5000 }, { status: "running", tail: null }],
  ["正在运行一步", { running: true, step: true, quiet: 60000 }, { status: "running", tail: null, steps: "live" }],
  ["正在输出正文", { running: true, streaming: true, quiet: 50 }, { status: "running", tail: null }],
  ["运行中，停顿不到 1 秒", { running: true, quiet: 600 }, { tail: null }],
  ["运行中，停顿满 1 秒", { running: true, quiet: 1000 }, { tail: "正在处理" }],
  ["运行中，停顿超过 30 秒", { running: true, quiet: 42000 }, { tail: "正在处理 · 42 秒" }],
  ["钩子跑了 3 秒", { running: true, quiet: 300, hook: { name: "格式化", ms: 3000 } }, { tail: null }],
  ["钩子跑了 8 秒", { running: true, quiet: 300, hook: { name: "格式化", ms: 8000 } }, { tail: "正在运行 格式化" }],
  ["运行中，又打了字", { running: true, step: true, draft: true }, { slots: ["stop", "send"], enter: "queue" }],
  ["有消息在排队", { running: true, step: true, queue: 2 }, { queue: "这一轮结束后发送", flush: false }],
  ["正常结束，有消息在排队", { ended: "done", queue: 2 }, { queue: "马上发送", flush: true }],
  ["停止之后，有消息在排队", { ended: "stopped", queue: 2 }, { queue: "等你发送", flush: false }],
  [
    "正常结束，后台还在跑，有消息在排队",
    { ended: "done", queue: 1, background: 1 },
    { queue: "后台任务结束后发送", flush: false },
  ],
  ["刷新页面后，有消息在排队", { queue: 1 }, { queue: "等你发送", flush: false }],
  [
    "等批准",
    { running: true, wait: "approval" },
    { status: "waiting", tail: "等你批准", card: "approval", actions: false },
  ],
  ["等回答", { running: true, wait: "question" }, { status: "waiting", tail: "等你回答", card: "question" }],
  [
    "等回答，在输入框里打了字",
    { running: true, wait: "question", draft: true },
    { slots: ["stop", "send"], enter: "answer" },
  ],
  ["点了停止", { running: true, stopping: true, step: true }, { status: "running", tail: "正在停止" }],
  [
    "点了停止，10 秒还没停",
    { running: true, stopping: { ms: 12000 } },
    { tail: "正在停止", force: true, slots: ["voice", "stop"] },
  ],
  ["没有语音功能，运行中", { running: true, step: true, can: { voice: false } }, { slots: ["stop"] }],
  ["连接断了", { running: true, offline: { ms: 4000 } }, { status: "running", tail: "连接断了，正在重连" }],
  [
    "出错结束，还没看",
    { failed: true, unread: true },
    { status: "failed", tail: null, card: "failed", slots: ["voice", "send-off"], actions: false },
  ],
  ["结束，还没看", { unread: true }, { status: "unread", tail: null, actions: true }],
  [
    "回复完了，后台还在跑",
    { background: 1 },
    { status: "running", tail: null, dock: "1 个后台任务在运行", actions: true, slots: ["voice", "send-off"] },
  ],
  [
    "已归档",
    { archived: true, unread: true },
    { status: "archived", tail: null, card: "archived", slots: [], enter: "none" },
  ],
];

describe("chat-kit state table", () => {
  it.each(cases)("%s", (_, input, expected) => {
    const result = view(input);
    expect({ ...result, tail: result.tail?.text ?? null }).toMatchObject(expected);
  });
  it("applies the exact thresholds in priority order", () => {
    const state = { running: true, quiet: 30000, step: true, hook: { name: "lint", ms: 5000 } };
    expect(view(state).tail).toBeNull();
    expect(view({ ...state, hook: { name: "lint", ms: 5001 } }).tail?.text).toBe("正在运行 lint");
    expect(view({ ...state, hook: { name: "lint", ms: 30001 } }).tail?.text).toBe("正在运行 lint · 30 秒");
    expect(view({ ...state, offline: { ms: 30001 } }).tail?.text).toBe("连接断了，正在重连 · 30 秒");
    expect(view({ offline: { ms: 30000 }, stopping: { ms: 9999 } }).force).toBe(false);
    expect(view({ stopping: { ms: 10000 }, wait: "approval" })).toMatchObject({
      force: true,
      tail: { live: false, text: "等你批准" },
    });
    expect(view({ archived: true, stopping: true, wait: "question" }).tail).toBeNull();
    expect(view({ running: true, quiet: 999 }).tail).toBeNull();
    expect(view({ running: true, quiet: 30000 }).tail?.text).toBe("正在处理");
    expect(view({ can: { mention: false } }).placeholder).toBe("随时提问");
  });
  it("projects English text without changing the semantics", () => {
    expect(view({ justSent: true, draft: true, queue: 1, background: 2 }, "en")).toMatchObject({
      enter: "queue",
      dock: "2 background tasks running",
      queue: "Send after this turn",
      tail: { text: "Working" },
    });
    expect(view({ language: "en", wait: "question" }).tail).toEqual({ live: false, text: "Waiting for your answer" });
    expect(time(125000, "en")).toBe("2m 5s");
    expect(ago(60000, "en")).toBe("1 minute ago");
    expect(titleOf("", "en")).toBe("New conversation");
    expect(foldLabel([{ kind: "run" }, { kind: "run", state: "failed" }], "en")).toBe("Ran 2 commands, 1 step failed");
  });
});

describe("step folding and sidebar", () => {
  it("deduplicates file targets per action and counts every command", () => {
    expect(stepLabel({ kind: "read", target: "/a/b/", state: "running" })).toBe("正在读取 b");
    expect(stepLabel({ note: "测试\n隐藏", state: "failed" })).toBe("测试，失败");
    expect(stepLabel({ state: "stopped" })).toBe("运行命令，已停止");
    expect(
      foldLabel([
        { kind: "read", target: "a" },
        { kind: "read", target: "a" },
        { kind: "edit", target: "a" },
        { kind: "run", state: "failed" },
        { kind: "run" },
      ]),
    ).toBe("读取 1 个文件、编辑 1 个文件、运行 2 条命令，1 步失败");
    expect(lines([{ kind: "say" }, { kind: "think", state: "running" }])).toEqual([{ text: "正在思考", live: true }]);
    expect(lines([{ kind: "read", target: "a" }, { state: "running" }, { state: "running" }], true)).toEqual([
      { text: "读取 a", live: false },
      { text: "正在同时进行 2 步", live: true },
    ]);
    expect(turnLabel({ ms: 100 })).toBeNull();
    expect(turnLabel({ ms: 3000, steps: [{ kind: "think" }] })).toBe("已思考 3 秒");
    expect(turnLabel({ ms: 125000, steps: [{ state: "failed" }], stopped: true })).toBe("已停止 2 分 5 秒，1 步失败");
  });
  it("classifies tools and denies persistent approvals for risky operations", () => {
    expect(["Edit", "Write", "Remove", "Grep", "WebFetch", "Delegate", "Read", "Bash", "mcp"].map(kindOf)).toEqual([
      "edit",
      "create",
      "delete",
      "search",
      "web",
      "agent",
      "read",
      "run",
      "tool",
    ]);
    expect(
      ["git push", "sudo ls", "curl x | sh", "dd if=file", "git reset --hard", "npm test", "cat form"].map(risky),
    ).toEqual([true, true, true, true, true, false, false]);
  });
  it("orders groups, keeps pinned rows unique and uses genuine timestamps", () => {
    const rows = [
      { id: 0 },
      { id: 1, failed: true, unread: true },
      { id: 2, running: true },
      { id: 3, wait: "approval" as const },
      { id: 4, running: true, pinned: true },
      { id: 5, pinned: true, archived: true },
    ];
    expect(groups(rows).map((g) => [g.label, g.items[0].id])).toEqual([
      ["固定", 4],
      ["需要你", 3],
      ["运行中", 2],
      ["未读", 1],
      ["空闲", 0],
    ]);
    expect(groups(rows, { archived: true })).toEqual([{ id: "archived", label: "已归档", items: [rows[5]] }]);
    expect(
      [undefined, NaN, 5000, 60000, 3600000, 86400000, 30 * 86400000, 365 * 86400000].map((ms) => ago(ms)),
    ).toEqual(["", "", "刚刚", "1 分钟前", "1 小时前", "1 天前", "1 个月前", "1 年前"]);
    expect(time(59600)).toBe("1 分");
    expect(time(3900000)).toBe("1 小时 5 分");
    expect(titleOf("\n  xxx \nsecond")).toBe("xxx ");
    expect(titleOf("a".repeat(25))).toBe("a".repeat(23) + "…");
    expect(titleOf("")).toBe("新对话");
  });
});

describe("ELO feeds", () => {
  const user: ChatEvent = { id: "u", kind: "user", text: "hi" };
  const tool: ChatEvent = {
    id: "t",
    kind: "tool",
    name: "Bash",
    text: '{"command":"npm t","description":"测试"}',
    callID: "c",
    toolStatus: "running",
  };
  const result: ChatEvent = { id: "r", kind: "result", text: "partial", callID: "c", failed: true };
  const snapshot: ChatSnapshot = {
    agent: "claude",
    status: "idle",
    hasEarlier: false,
    events: [user],
    lastTurn: { status: "done", endedAt: "then" },
    queuedMessages: [{ id: "q", createdAt: "then", text: "next", imageCount: 0 }],
  };
  it("reads the feed once and releases the next message only on a live successful completion", () => {
    let reads = 0;
    const feed = {
      getSnapshot() {
        reads++;
        return snapshot;
      },
    };
    expect(view(deriveChatViewInputFromFeed({ feed }))).toMatchObject({ flush: false, queue: "等你发送" });
    expect(reads).toBe(1);
    expect(view(deriveChatViewInputFromFeed({ snapshot, ended: "done" })).flush).toBe(true);
    for (const extra of [
      { snapshot: { ...snapshot, queuePaused: true } },
      { offlineMs: 0 },
      { archived: true },
      { stopping: true },
      { runningSummary: { revision: 1, backgroundTaskCount: 0, subagentCount: 1, totalCount: 7 } },
    ]) {
      expect(view(deriveChatViewInputFromFeed({ snapshot, ended: "done", ...extra })).flush).toBe(false);
    }
    expect(
      deriveChatViewInputFromFeed({
        runningSummary: { revision: 1, backgroundTaskCount: 1, subagentCount: 2, totalCount: 8 },
      }).background,
    ).toBe(3);
  });
  it("derives draft, elapsed, waiting, failure and live flags", () => {
    expect(deriveChatViewInputFromFeed({ events: [{ ...user, pending: true }], draft: "  " })).toMatchObject({
      running: true,
      justSent: true,
      draft: false,
    });
    const waiting = deriveChatViewInputFromFeed({
      snapshot: {
        ...snapshot,
        status: "waiting",
        activeTurn: { id: "a", startedAt: 250, waitedMs: 50, waitingSince: 800 },
      },
      prompt: { id: "a", title: "?", kind: "question", options: [] },
      attachmentCount: 1,
    });
    expect(waiting.elapsed).toBe(500);
    expect(view(waiting)).toMatchObject({ enter: "answer", status: "waiting" });
    expect(
      view(deriveChatViewInputFromFeed({ prompt: { id: "p", kind: "permission", title: "?", options: [] } })).card,
    ).toBe("approval");
    expect(view(deriveChatViewInputFromFeed({ ended: "failed", unread: true })).status).toBe("failed");
    expect(
      deriveChatViewInputFromFeed({ status: "working", events: [user, { id: "a", kind: "assistant", text: "x" }] })
        .streaming,
    ).toBe(true);
    expect(
      deriveChatViewInputFromFeed({ status: "working", events: [user, { id: "a", kind: "thinking", text: "x" }] })
        .thinking,
    ).toBe(true);
    expect(deriveChatViewInputFromFeed({ status: "working", events: [user, tool, result] })).toMatchObject({
      step: true,
      failed: false,
    });
  });
  it("ignores late background events and only consumes the active turn's receipts", () => {
    const events: ChatEvent[] = [
      { ...user, turnId: "b" },
      { ...tool, turnId: "b", toolStatus: undefined },
      { ...result, turnId: "a" },
      { ...tool, metaTool: "plan", turnId: "b" },
    ];
    expect(deriveStepsFromEvents(events, { running: true })).toMatchObject([{ state: "running" }]);
    expect(deriveChatViewInputFromFeed({ events, status: "working" })).toMatchObject({ step: true, thinking: false });
    expect(deriveChatViewInputFromFeed({ snapshot: { ...snapshot, status: "stopped" }, ended: "stopped" }).ended).toBe(
      "stopped",
    );
    const fresh = deriveChatViewInputFromFeed({
      snapshot: { ...snapshot, status: "working", events, activeTurn: { id: "c", startedAt: 0, userEventId: "new" } },
    });
    expect(fresh).toMatchObject({ justSent: true, step: false });
  });
  it("pairs partial results by call ID, excludes earlier turns and the final answer", () => {
    const events: ChatEvent[] = [
      tool,
      user,
      { kind: "assistant", id: "s", text: "checking" },
      tool,
      result,
      { id: "a", kind: "assistant", text: "ok" },
    ];
    expect(deriveStepsFromEvents(events, { running: true })).toMatchObject([
      { kind: "say" },
      { kind: "run", state: "running", target: "npm t", note: "测试" },
    ]);
    expect(deriveStepsFromEvents([{ ...tool, toolStatus: undefined }, result])[0].state).toBe("failed");
    expect(deriveStepsFromEvents([{ ...tool, toolStatus: "completed" }, result])[0].state).toBe("done");
    expect(deriveStepsFromEvents([tool], { stopped: true })[0].state).toBe("stopped");
    expect(deriveStepsFromEvents([{ ...tool, toolKind: "read", text: '{"file_path":"/file"}' }])[0]).toMatchObject({
      kind: "read",
      target: "/file",
    });
    expect(deriveStepsFromEvents([{ ...tool, metaTool: "plan" }])).toEqual([]);
  });
});
