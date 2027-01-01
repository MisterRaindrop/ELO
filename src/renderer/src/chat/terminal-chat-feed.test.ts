import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ipcChannels } from "../../../shared/contracts";
import type { ChatSnapshot } from "./chat-feed";
import { chatEvent, chatPollMs, createTerminalChatFeed } from "./terminal-chat-feed";

const source = { hostId: "h", sessionId: "s" };
const row = (id: string, kind: string, text: string, extra: Record<string, unknown> = {}) => ({ id, kind, text, offset: 0, ...extra });
const tail = (events: unknown[], extra: Record<string, unknown> = {}) => ({
  pane: true, agent: "claude", state: "idle", sequence: 3,
  record: { available: true, agent: "claude", identity: "rec-1", mode: "tail", start: 0, cursor: "c1", hasMore: false, events, ...extra },
});
const forward = (events: unknown[], state = "idle", sequence = 3, cursor = "c2") => ({
  pane: true, agent: "claude", state, sequence,
  record: { available: true, agent: "claude", identity: "rec-1", mode: "forward", cursor, hasMore: false, events },
});

/** A feed over a scripted main process: each read takes the next reply (the last one repeats). */
function harness(replies: unknown[], handlers: Record<string, (payload: unknown) => unknown> = {}) {
  const reads = [...replies];
  const invoke = vi.fn(async (channel: string, payload?: unknown) => {
    if (channel === ipcChannels.terminalChatRead) return reads.length > 1 ? reads.shift() : reads[0];
    const handler = handlers[channel];
    if (handler) return handler(payload);
    return undefined;
  });
  let visible = true;
  const visibility = new Set<() => void>();
  const feed = createTerminalChatFeed(source, {
    language: () => "zh-CN",
    invoke: invoke as never,
    pageVisible: () => visible,
    subscribePageVisibility: (listener) => { visibility.add(listener); return () => visibility.delete(listener); },
  });
  const snapshots: ChatSnapshot[] = [];
  const latest = () => snapshots.at(-1)!;
  const reads_ = () => invoke.mock.calls.filter(([channel]) => channel === ipcChannels.terminalChatRead);
  return {
    feed, invoke, snapshots, latest, reads: reads_,
    subscribe: () => feed.subscribe((snapshot) => snapshots.push(snapshot)),
    setVisible: (value: boolean) => { visible = value; for (const listener of visibility) listener(); },
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("terminal chat feed", () => {
  it("publishes usage-only changes, keeps metrics across legacy deltas and resets with the log", async () => {
    const update = forward([]);
    const initial = { usedTokens: 158000, maxTokens: 200000 };
    const h = harness([tail([], { model: "claude-opus", contextUsage: initial }), forward([]),
      { ...update, record: { ...update.record, contextUsage: { ...initial, usedTokens: 11100 } } },
      tail([], { identity: "new", reset: true })]);
    h.subscribe();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.latest()).toMatchObject({ model: "claude-opus", contextUsage: initial });
    await vi.advanceTimersByTimeAsync(chatPollMs.idle);
    expect(h.latest().contextUsage).toEqual(initial);
    await vi.advanceTimersByTimeAsync(chatPollMs.idle);
    expect(h.latest().contextUsage?.usedTokens).toBe(11100);
    await vi.advanceTimersByTimeAsync(chatPollMs.idle);
    expect(h.latest().contextUsage).toBeUndefined();
    expect(h.latest().model).toBeUndefined();
    h.feed.dispose();
  });

  it("keeps the launch agent before a read and resumes polling after switching away mid-read", async () => {
    let finish!: (response: unknown) => void;
    const next = forward([row("b", "assistant", "answer")]);
    const invoke = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue({ ...next, agent: "agy", record: { ...next.record, agent: "agy" } });
    const feed = createTerminalChatFeed({ ...source, agent: "antigravity" }, { language: () => "en", invoke });
    const listener = vi.fn();
    const leave = feed.subscribe(listener);
    expect(listener.mock.calls[0]![0].agent).toBe("antigravity");
    await vi.advanceTimersByTimeAsync(0);
    leave();
    const stop = feed.subscribe(listener);
    expect(invoke).toHaveBeenCalledTimes(1);
    finish({ ...tail([row("a", "user", "request")], { agent: "agy" }), agent: "agy" });
    await vi.advanceTimersByTimeAsync(1);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(feed.getSnapshot?.().agent).toBe("antigravity");
    expect(feed.getSnapshot?.().events.map(event => event.id)).toEqual(["a", "b"]);
    stop();
    feed.dispose();
  });

  it("reads the end of the record first, then only what is new from its cursor, without duplicating rows", async () => {
    const h = harness([
      tail([row("a", "user", "你好"), row("b", "assistant", "**好的**")]),
      forward([row("b", "assistant", "**好的**"), row("c", "tool", '{"command":"ls"}', { name: "Bash", callID: "t1" })], "working", 4),
    ]);
    h.subscribe();
    expect(h.latest().status).toBe("starting");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.latest()).toMatchObject({ status: "idle", agent: "claude", hasEarlier: false });
    expect(h.latest().events.map((event) => event.id)).toEqual(["a", "b"]);
    expect(h.reads()[0]![1]).toEqual(source);
    await vi.advanceTimersByTimeAsync(chatPollMs.idle);
    expect(h.reads()[1]![1]).toEqual({ ...source, cursor: "c1" });
    expect(h.latest().events.map((event) => event.id)).toEqual(["a", "b", "c"]);
    expect(h.latest()).toMatchObject({ status: "working", cannotSend: expect.stringContaining("正在工作") });
  });

  it("reads fast while a turn runs, slowly while idle, never two reads at once, and stops when unsubscribed or hidden", async () => {
    let release!: (value: unknown) => void;
    const h = harness([tail([]), forward([], "working", 4)]);
    const unsubscribe = h.subscribe();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.reads()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(chatPollMs.idle);
    expect(h.reads()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(chatPollMs.working);
    expect(h.reads()).toHaveLength(3);
    // A slow read: nothing else starts until it answers.
    h.invoke.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    await vi.advanceTimersByTimeAsync(chatPollMs.working);
    expect(h.reads()).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(chatPollMs.working * 5);
    expect(h.reads()).toHaveLength(4);
    release(forward([], "working", 4));
    await vi.advanceTimersByTimeAsync(chatPollMs.working);
    expect(h.reads()).toHaveLength(5);
    // The window hidden: no reads; shown again: one at once.
    h.setVisible(false);
    await vi.advanceTimersByTimeAsync(chatPollMs.idle * 3);
    expect(h.reads()).toHaveLength(5);
    h.setVisible(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.reads()).toHaveLength(6);
    unsubscribe();
    await vi.advanceTimersByTimeAsync(chatPollMs.idle * 3);
    expect(h.reads()).toHaveLength(6);
    // Subscribed again: it shows what it had at once, and reads again.
    const again = vi.fn();
    h.feed.subscribe(again);
    expect(again).toHaveBeenCalledWith(expect.objectContaining({ status: "working" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.reads()).toHaveLength(7);
    h.feed.dispose();
    await vi.advanceTimersByTimeAsync(chatPollMs.idle * 3);
    expect(h.reads()).toHaveLength(7);
  });

  it("replaces its rows when the record was replaced, and keeps them, stopped, when the Agent is gone", async () => {
    const h = harness([
      tail([row("a", "user", "old")]),
      { ...tail([row("x", "user", "new")], { identity: "rec-2", reset: true }) },
      { pane: false, reason: "此会话暂未识别到运行中的 Agent。终端仍可正常使用。" },
    ]);
    h.subscribe();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(chatPollMs.idle);
    expect(h.latest().events.map((event) => event.text)).toEqual(["new"]);
    await vi.advanceTimersByTimeAsync(chatPollMs.idle);
    expect(h.latest()).toMatchObject({ status: "stopped", reason: expect.stringContaining("暂未识别") });
    expect(h.latest().events.map((event) => event.text)).toEqual(["new"]);
    expect(h.latest().cannotSend).toBeTruthy();
  });

  it("says the Agent is starting at first, and that there is none once a new session had time to start one", async () => {
    const h = harness([{ pane: false, reason: "此会话暂未识别到运行中的 Agent。" }]);
    h.subscribe();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.latest().status).toBe("starting");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.latest()).toMatchObject({ status: "unavailable", reason: expect.stringContaining("暂未识别") });
  });

  it("sends into the turn and record it showed, shows the message as sending until the record has it, and holds sends while the turn starts", async () => {
    const sent: unknown[] = [];
    const h = harness([tail([row("a", "user", "一")]), forward([], "idle", 3), forward([row("b", "user", "第二条\n\n[moshi:0123456789ab]")], "working", 4)], {
      [ipcChannels.terminalChatSend]: (payload) => { sent.push(payload); return { sent: true }; },
    });
    h.subscribe();
    await vi.advanceTimersByTimeAsync(0);
    await h.feed.send("第二条\r\n");
    expect(sent).toEqual([{ ...source, text: "第二条", identity: "rec-1", sequence: 3 }]);
    expect(h.latest().events.at(-1)).toMatchObject({ kind: "user", text: "第二条", pending: true });
    expect(h.latest()).toMatchObject({ status: "working" });
    await expect(h.feed.send("又一条")).rejects.toThrow("正在工作");
    // The hooks have not moved on yet: the turn still shows as started.
    await vi.advanceTimersByTimeAsync(400);
    expect(h.latest().status).toBe("working");
    await vi.advanceTimersByTimeAsync(chatPollMs.working);
    // The record's copy (Codex marker removed) replaces the sending one.
    expect(h.latest().events.map((event) => [event.text, event.pending ?? false])).toEqual([["一", false], ["第二条", false]]);
  });

  it("keeps a message sending while only someone else's message reaches the record", async () => {
    const h = harness([tail([]), forward([row("t", "user", "typed in the terminal")], "working", 4), forward([row("m", "user", "mine")], "working", 5)], {
      [ipcChannels.terminalChatSend]: () => ({ sent: true }),
    });
    h.subscribe();
    await vi.advanceTimersByTimeAsync(0);
    await h.feed.send("mine");
    await vi.advanceTimersByTimeAsync(400);
    expect(h.latest().events.map((event) => [event.text, event.pending ?? false])).toEqual([["typed in the terminal", false], ["mine", true]]);
    await vi.advanceTimersByTimeAsync(chatPollMs.working);
    expect(h.latest().events.map((event) => [event.text, event.pending ?? false])).toEqual([["typed in the terminal", false], ["mine", false]]);
  });

  it("reads no prompt for a view let go of while its read was out", async () => {
    let release!: (value: unknown) => void;
    const h = harness([tail([])], { [ipcChannels.terminalChatPrompt]: () => ({ open: false }) });
    const unsubscribe = h.subscribe();
    await vi.advanceTimersByTimeAsync(0);
    h.invoke.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    await vi.advanceTimersByTimeAsync(chatPollMs.idle);
    unsubscribe();
    release(forward([], "waiting_permission", 8));
    await vi.advanceTimersByTimeAsync(chatPollMs.idle * 2);
    expect(h.invoke.mock.calls.filter(([channel]) => channel === ipcChannels.terminalChatPrompt)).toEqual([]);
  });

  it("takes a message back when it could not be sent, and asks before typing into a session a Bot drives", async () => {
    const h = harness([tail([])], { [ipcChannels.terminalChatSend]: () => { throw new Error("Error invoking remote method 'terminal-chat:send': Error: Agent 状态已变化或正在工作，请稍后再发送"); } });
    h.subscribe();
    await vi.advanceTimersByTimeAsync(0);
    await expect(h.feed.send("hi")).rejects.toThrow(/^Agent 状态已变化/u);
    expect(h.latest().events).toEqual([]);
    const refused = createTerminalChatFeed(source, { language: () => "zh-CN", invoke: (async () => tail([])) as never, confirmWrite: () => false, pageVisible: () => true, subscribePageVisibility: () => () => undefined });
    refused.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    await expect(refused.send("hi")).rejects.toThrow("Bot 正在推进");
    refused.dispose();
  });

  it("stages pasted images and sends their paths after the text", async () => {
    const sent: Array<{ text: string }> = [];
    const h = harness([tail([])], {
      [ipcChannels.terminalChatImage]: () => "/tmp/my image.png",
      [ipcChannels.terminalChatSend]: (payload) => { sent.push(payload as { text: string }); return { sent: true }; },
    });
    h.subscribe();
    await vi.advanceTimersByTimeAsync(0);
    await h.feed.send("看图", [{ name: "a.png", mimeType: "image/png", data: "iVBORw0KGgo=" }]);
    expect(h.invoke).toHaveBeenCalledWith(ipcChannels.terminalChatImage, { ...source, mimeType: "image/png", data: "iVBORw0KGgo=" });
    expect(sent[0]!.text).toBe("看图\n\n/tmp/my\\ image.png");
  });

  it("offers what the Agent waits on and answers it, and reads a quiet working Agent's screen for a menu", async () => {
    const answers: unknown[] = [];
    const prompts = [
      { open: true, kind: "permission", id: "permission:7", tool: "Bash", input: '{"command":"rm -rf build"}', screen: "", canAnswer: true },
      { open: true, kind: "question", id: "choice:working:9:abcdef0123456789", title: "先做哪个？", options: [{ id: "1", label: "修复" }, { id: "2", label: "测试" }], multiple: false },
    ];
    const h = harness([tail([]), forward([], "waiting_permission", 8), forward([], "working", 9)], {
      [ipcChannels.terminalChatPrompt]: () => prompts.shift() ?? { open: false },
      [ipcChannels.terminalChatAnswer]: (payload) => { answers.push(payload); return { sent: true }; },
    });
    h.subscribe();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(chatPollMs.idle);
    expect(h.latest()).toMatchObject({ status: "waiting", prompt: { id: "permission:7", kind: "permission", title: "Agent 请求使用 Bash",
      options: [{ id: "approve", label: "允许" }, { id: "deny", label: "拒绝" }] } });
    await h.feed.answer("permission:7", ["approve"]);
    expect(answers).toEqual([{ ...source, promptId: "permission:7", optionIds: ["approve"] }]);
    expect(h.latest().prompt).toBeUndefined();
    // Working and writing nothing for a while: it may be waiting on a menu.
    await vi.advanceTimersByTimeAsync(300);
    expect(h.latest().prompt).toBeUndefined();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(h.latest()).toMatchObject({ status: "waiting", prompt: { kind: "question", title: "先做哪个？", multiSelect: false } });
  });

  it("presses Esc for the turn it shows", async () => {
    const h = harness([tail([], {}), forward([], "working", 6)], { [ipcChannels.terminalChatInterrupt]: () => ({ sent: true }) });
    h.subscribe();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(chatPollMs.idle);
    await h.feed.stop();
    expect(h.invoke).toHaveBeenCalledWith(ipcChannels.terminalChatInterrupt, { ...source, sequence: 6 });
  });

  it("loads the page before its rows and puts it in front, dropping a page of a record replaced meanwhile", async () => {
    const h = harness([tail([row("c", "assistant", "最新")], { start: 900 })], {
      [ipcChannels.agentHistory]: (payload) => {
        expect(payload).toEqual({ ...source, end: 900, identity: "rec-1" });
        return { available: true, agent: "claude", identity: "rec-1", start: 0, events: [row("a", "user", "最早"), row("c", "assistant", "最新")] };
      },
    });
    h.subscribe();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.latest().hasEarlier).toBe(true);
    await h.feed.loadEarlier();
    expect(h.latest().events.map((event) => event.text)).toEqual(["最早", "最新"]);
    expect(h.latest().hasEarlier).toBe(false);
  });

  it("says an Agent without hooks can only be read", async () => {
    const h = harness([{ ...tail([]), state: "unknown" }]);
    h.subscribe();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.latest()).toMatchObject({ status: "idle", cannotSend: expect.stringContaining("ELO Hooks") });
    await expect(h.feed.send("hi")).rejects.toThrow("ELO Hooks");
  });

  it("auto-recovers from an invalid cursor reply or rejection by clearing cursor and re-reading tail", async () => {
    const h = harness([
      tail([row("a", "user", "hello")]),
      { pane: true, agent: "antigravity", state: "idle", sequence: 3, record: { available: false, reason: "记录游标无效" } },
      tail([row("a", "user", "hello"), row("b", "assistant", "recovered")]),
      tail([row("a", "user", "hello"), row("b", "assistant", "recovered-from-throw")]),
    ]);
    h.subscribe();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.latest().events.map((e) => e.id)).toEqual(["a"]);
    // Next forward poll gets "记录游标无效" in record.reason and schedules an immediate tail re-read without cursor.
    await vi.advanceTimersByTimeAsync(chatPollMs.idle);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.reads()).toHaveLength(3);
    expect(h.reads()[1]![1]).toEqual({ ...source, cursor: "c1" });
    expect(h.reads()[2]![1]).toEqual(source);
    expect(h.latest().status).toBe("idle");
    expect(h.latest().events.map((e) => e.id)).toEqual(["a", "b"]);

    // Also recover when the IPC call itself rejects with "记录游标无效".
    h.invoke.mockRejectedValueOnce(new Error("记录游标无效"));
    await vi.advanceTimersByTimeAsync(chatPollMs.idle);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.reads()).toHaveLength(5);
    expect(h.reads()[3]![1]).toEqual({ ...source, cursor: "c1" });
    expect(h.reads()[4]![1]).toEqual(source);
    expect(h.latest().status).toBe("idle");
    expect(h.latest().events[1]?.text).toBe("recovered-from-throw");
  });
});

describe("record rows as the chat shows them", () => {
  it("drops what the Agent put in the user's turn, shows slash commands as typed and takes Codex's marker off", () => {
    expect(chatEvent(row("1", "user", "<environment_context>\n  <cwd>/srv</cwd>\n</environment_context>") as never, "zh-CN")).toBeUndefined();
    expect(chatEvent(row("2", "user", "Caveat: The messages below were generated by the user while running local commands.") as never, "zh-CN")).toBeUndefined();
    expect(chatEvent(row("3", "user", "<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>") as never, "zh-CN"))
      .toMatchObject({ kind: "user", text: "/model opus" });
    expect(chatEvent(row("4", "user", "<local-command-stdout>Set model to opus</local-command-stdout>") as never, "zh-CN")).toMatchObject({ kind: "notice", text: "Set model to opus" });
    expect(chatEvent(row("5", "user", "修一下\n\n[moshi:0123456789ab]") as never, "zh-CN")).toMatchObject({ text: "修一下" });
    expect(chatEvent(row("6", "user", "[Request interrupted by user]") as never, "zh-CN")).toMatchObject({ kind: "notice", text: "已中断" });
    expect(chatEvent(row("7", "metadata", "", { model: "gpt" }) as never, "zh-CN")).toBeUndefined();
    expect(chatEvent(row("8", "result", "boom", { callID: "c", failed: true }) as never, "zh-CN")).toMatchObject({ kind: "result", failed: true, callID: "c" });
  });
});
