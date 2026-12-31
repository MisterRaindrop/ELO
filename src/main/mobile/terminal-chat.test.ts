import { afterEach, describe, expect, it, vi } from "vitest";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { MobileSessionChat } from "./mobile-session-chat";
import type { AppSnapshot } from "../../shared/contracts";
import type { AgentTerminal } from "../executions/AgentTerminal";
import { paneForTarget } from "../hooks/pane-state";
import { isTmuxPaneId, tmuxStateKey } from "../sessions/tmux-ids";

// The desktop chat view's side of MobileSessionChat: reads that keep their place, the message
// typed in, prompts and their answers, and Esc. The phone's methods are tested beside it.

const execute = promisify(execFile);
const tmuxRules = { stateKey: tmuxStateKey, resolveTarget: paneForTarget, isTerminalId: isTmuxPaneId };
const snapshot = () => ({ hosts: [{ host: { id: "h" }, sessions: [{ id: "s", provider: "tmux", remoteSessionId: "s" }] }] }) as unknown as AppSnapshot;
const target = { hostId: "h", sessionId: "s" };
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((p) => rm(p, { recursive: true, force: true }))); });

const pane = (overrides: Record<string, unknown> = {}) => ({
  paneId: "%1", panePid: 42, agent: "claude", state: "idle", seq: 3, currentCommand: "claude", sessionName: "s", active: true, windowActive: true, ...overrides,
});

/** A hooked pane whose record the real reader reads, through a runner that runs it here. */
async function recorded(agent: "claude" | "antigravity" = "claude") {
  const root = await mkdtemp(join(tmpdir(), "moshi-chat-view-")); roots.push(root);
  const sid = "765e20c8-286c-40a0-960f-6c062dd1cd91";
  const isAntigravity = agent === "antigravity";
  const logs = isAntigravity ? join(root, ".gemini/antigravity-cli/brain", sid, ".system_generated/logs") : join(root, ".claude/projects/example");
  await mkdir(logs, { recursive: true }); await mkdir(join(root, ".moshi/state"), { recursive: true });
  const path = join(logs, isAntigravity ? "transcript_full.jsonl" : `${sid}.jsonl`);
  await writeFile(join(root, ".moshi/state/pane-1.transcript.json"), JSON.stringify({
    panePid: 42, agent, payload: isAntigravity ? { conversationId: sid, transcriptPath: path } : { session_id: sid, transcript_path: path },
  }));
  const run = vi.fn(async (_host: unknown, argv: string[]) => {
    const { stdout } = await execute(argv[0]!, argv.slice(1), {
      env: { ...process.env, HOME: root, CLAUDE_CONFIG_DIR: join(root, ".claude"), ANTIGRAVITY_HOME: "", GEMINI_CLI_HOME: "" }, maxBuffer: 4_000_000,
    });
    return { stdout, stderr: "", exitCode: 0 };
  });
  const current = pane({ agent, currentCommand: isAntigravity ? "agy" : "claude" });
  const sendText = vi.fn(async () => "sent");
  const terminal = { panes: async () => [current], sendText, ...tmuxRules } as unknown as AgentTerminal;
  return { root, path, run, pane: current, sendText, chat: new MobileSessionChat(snapshot, terminal, { run } as never) };
}
const user = (text: string) => JSON.stringify({ type: "user", message: { content: text } }) + "\n";
const texts = (read: Awaited<ReturnType<MobileSessionChat["chatRead"]>>) =>
  read.pane && read.record.available ? read.record.events.map((event) => event.text) : undefined;

describe("the chat view's reads", () => {
  it("reads a hooked Antigravity pane's state and correlates tool output on each chat surface", async () => {
    const f = await recorded("antigravity");
    const created_at = "2026-12-05T11:40:52Z";
    const log = (record: object) => JSON.stringify({ created_at, ...record }) + "\n";
    const output = (content: string, id?: string) => log({ type: "GENERIC", content, ...(id ? { call_id: id } : {}) });
    await writeFile(f.path, output("orphan at page start")
      + log({ type: "USER_INPUT", content: "<USER_REQUEST>hello</USER_REQUEST>" })
      + log({ type: "PLANNER_RESPONSE", thinking: "hidden", model: "gemini-4-neon-high", tool_calls: [
        { name: "read_file" }, { name: "search", id: "search" }, { name: "verify", id: "verify" },
      ] })
      + output("explicit result", "search") + output("first sequential result") + output("second sequential result") + output("unpaired dump"));
    f.pane.state = "working";
    const first = await f.chat.chatRead(target);
    expect(first).toMatchObject({ pane: true, agent: "antigravity", state: "working", sequence: 3, record: { available: true, agent: "antigravity", mode: "tail" } });
    if (!first.pane || !first.record.available) throw new Error("missing Antigravity record");
    const events = first.record.events;
    const generatedID = events[2].id;
    expect(generatedID).toMatch(/:tool:0$/u);
    expect(events).toMatchObject([
      { kind: "user", text: "hello", at: created_at },
      { kind: "thinking", text: "hidden", at: created_at },
      { kind: "tool", name: "read_file", callID: generatedID },
      { kind: "tool", name: "search", callID: "search" },
      { kind: "tool", name: "verify", callID: "verify" },
      { kind: "metadata", text: "", model: "gemini-4-neon-high" },
      { kind: "result", text: "explicit result", callID: "search" },
      { kind: "result", text: "first sequential result", callID: generatedID, at: created_at },
      { kind: "result", text: "second sequential result", callID: "verify" },
    ]);
    expect(await f.chat.tail(target)).toMatchObject({ available: true, events });
    expect(await f.chat.read(target)).toMatchObject({ available: true, events: events.map(({ offset: _offset, ...event }) => event) });

    const timestamp = "2026-12-05T11:41:52Z";
    await appendFile(f.path, output("orphan on forward page")
      + log({ type: "PLANNER_RESPONSE", content: "done", timestamp, tool_calls: [{ name: "read_file" }] })
      + log({ type: "USER_INPUT", content: "next prompt" }) + output("orphan after a new prompt"));
    f.pane.state = "waiting_permission";
    const next = await f.chat.chatRead({ ...target, cursor: first.record.cursor });
    expect(next).toMatchObject({ state: "waiting_permission", record: { mode: "forward", events: [
      { kind: "assistant", text: "done", at: timestamp }, { kind: "tool" }, { kind: "user", text: "next prompt" },
    ] } });
    f.pane.state = "idle";
    expect(await f.chat.chatRead(target)).toMatchObject({ pane: true, agent: "antigravity", state: "idle" });
  });

  it("reads only the cursor before a review is pasted, including bytes of any partial old line", async () => {
    const f = await recorded();
    const earlier = user("old text") + '{"type":"user","message":{"content":"partial';
    await writeFile(f.path, earlier);
    const cursor = await f.chat.chatRead({ ...target, positionOnly: true });
    if (!cursor.pane || !cursor.record.available) throw new Error("missing cursor");
    expect(cursor.record.events).toEqual([]);
    expect(JSON.parse(cursor.record.cursor)).toEqual({ identity: cursor.record.identity, offset: Buffer.byteLength(earlier) });
    await appendFile(f.path, '"}}\n' + user("new review"));
    const after = await f.chat.chatRead(target);
    if (!after.pane || !after.record.available) throw new Error("missing transcript");
    const { offset } = JSON.parse(cursor.record.cursor);
    expect(after.record.events.filter(row => row.offset >= offset).map(row => row.text)).toEqual(["new review"]);
  });

  it("starts at the end of the record and then reads only what was written since, with the same row ids", async () => {
    const f = await recorded();
    await writeFile(f.path, user("一") + user("二") + '{"type":"user","message":{"content":"写到一');
    const first = await f.chat.chatRead(target);
    expect(first).toMatchObject({ pane: true, agent: "claude", state: "idle", sequence: 3, record: { available: true, mode: "tail", start: 0, hasMore: false } });
    expect(texts(first)).toEqual(["一", "二"]);
    if (!first.pane || !first.record.available) throw new Error("unreachable");
    // The half-written line is read once it is whole, and nothing before it again.
    await appendFile(f.path, '半"}}\n' + user("三"));
    const next = await f.chat.chatRead({ ...target, cursor: first.record.cursor });
    expect(next).toMatchObject({ record: { mode: "forward" } });
    expect(texts(next)).toEqual(["写到一半", "三"]);
    if (!next.pane || !next.record.available) throw new Error("unreachable");
    expect(texts(await f.chat.chatRead({ ...target, cursor: next.record.cursor }))).toEqual([]);
    // Read from the end again, the same rows keep their ids.
    const again = await f.chat.chatRead(target);
    if (!again.pane || !again.record.available) throw new Error("unreachable");
    expect(again.record.events.map((event) => event.id)).toEqual([...first.record.events, ...next.record.events].map((event) => event.id));
  });

  it("reads a replaced record from its end again and says the old rows are gone", async () => {
    const f = await recorded();
    await writeFile(f.path, user("old"));
    const first = await f.chat.chatRead(target);
    if (!first.pane || !first.record.available) throw new Error("unreachable");
    await writeFile(f.path, user("new one") + user("new two"));
    const replaced = await f.chat.chatRead({ ...target, cursor: first.record.cursor });
    expect(replaced).toMatchObject({ record: { available: true, mode: "tail", reset: true } });
    expect(texts(replaced)).toEqual(["new one", "new two"]);
  });

  it("says why when the pane runs no Agent, and keeps the pane's state when the record cannot be read", async () => {
    const atShell = new MobileSessionChat(snapshot, { panes: async () => [pane({ currentCommand: "zsh" })], ...tmuxRules } as unknown as AgentTerminal, { run: vi.fn() } as never);
    expect(await atShell.chatRead(target)).toMatchObject({ pane: false, reason: expect.stringContaining("暂未识别") });
    const fresh = new MobileSessionChat(snapshot, { panes: async () => [pane({ state: "working", seq: 5 })], ...tmuxRules } as unknown as AgentTerminal,
      { run: async () => ({ stdout: JSON.stringify({ available: false, reason: "Agent 尚未提供可识别的会话记录" }), stderr: "", exitCode: 0 }) } as never);
    expect(await fresh.chatRead(target)).toEqual({ pane: true, agent: "claude", state: "working", sequence: 5, record: { available: false, reason: "Agent 尚未提供可识别的会话记录" } });
    const offline = new MobileSessionChat(snapshot, { panes: async () => [pane()], ...tmuxRules } as unknown as AgentTerminal,
      { run: async () => { throw new Error("python3: not found"); } } as never);
    expect(await offline.chatRead(target)).toMatchObject({ pane: true, state: "idle", record: { available: false, reason: "python3: not found" } });
    await expect(offline.chatRead({ ...target, cursor: 7 })).rejects.toThrow("游标无效");
  });

  it("reads an Agent without hooks, whose state it cannot know", async () => {
    const page = { available: true, agent: "codex", identity: "i", agentSessionID: "sid", byProcess: true, start: 0, end: 10, size: 10, records: [] };
    const chat = new MobileSessionChat(snapshot, { panes: async () => [pane({ agent: undefined, state: undefined, currentCommand: "codex" })], ...tmuxRules } as unknown as AgentTerminal,
      { run: async () => ({ stdout: JSON.stringify(page), stderr: "", exitCode: 0 }) } as never);
    expect(await chat.chatRead(target)).toMatchObject({ pane: true, state: "unknown", record: { available: true, agent: "codex", byProcess: true, cursor: '{"identity":"i","offset":10}' } });
  });

  it("keeps resumed or forked Claude turns in the same transcript file even when their sessionId changes", async () => {
    const f = await recorded("claude");
    const firstTurn = JSON.stringify({ type: "user", sessionId: "765e20c8-286c-40a0-960f-6c062dd1cd91", message: { content: "原方案" } }) + "\n";
    const resumedTurn = JSON.stringify({ type: "user", sessionId: "99999999-9999-4999-8999-999999999999", message: { content: "还要测 decimal 和 NULL" } }) + "\n";
    await writeFile(f.path, firstTurn + resumedTurn);
    const read = await f.chat.chatRead(target);
    expect(texts(read)).toEqual(["原方案", "还要测 decimal 和 NULL"]);
  });

  it("reads the focused tmux pane when it runs an unhooked Agent instead of an inactive window's hooked Agent", async () => {
    const inactive = pane({ paneId: "%1", panePid: 10, windowIndex: 0, windowActive: false, active: true, agent: "claude", state: "idle" });
    const focused = pane({ paneId: "%2", panePid: 20, windowIndex: 1, windowActive: true, active: true, agent: undefined, state: undefined, currentCommand: "node" });
    const run = vi.fn(async () => ({
      stdout: JSON.stringify({ available: true, agent: "claude", identity: "focused", agentSessionID: "sid-2", byProcess: true, start: 0, end: 10, size: 10, records: [] }),
      stderr: "", exitCode: 0,
    }));
    const chat = new MobileSessionChat(snapshot, { panes: async () => [inactive, focused], ...tmuxRules } as unknown as AgentTerminal, { run } as never);
    const read = await chat.chatRead(target);
    expect(read).toMatchObject({ pane: true, state: "unknown", record: { available: true, identity: "focused" } });
    expect(run).toHaveBeenCalledWith(expect.anything(), expect.arrayContaining(["pane-2", "20"]), expect.anything());
  });
});

describe("sending from the chat view", () => {
  it("types the message only while the Agent is idle at the turn shown and its record is the one shown", async () => {
    const f = await recorded();
    await writeFile(f.path, user("一"));
    const read = await f.chat.chatRead(target);
    if (!read.pane || !read.record.available) throw new Error("unreachable");
    const identity = read.record.identity;
    await expect(f.chat.chatSend({ ...target, text: "下一步", identity, sequence: 2 })).rejects.toThrow("状态已变化");
    await expect(f.chat.chatSend({ ...target, text: "下一步", identity: "another", sequence: 3 })).rejects.toThrow("记录已变化");
    await expect(f.chat.chatSend({ ...target, text: "下一步", identity: "", sequence: 3 })).rejects.toThrow("记录已变化");
    await expect(f.chat.chatSend({ ...target, text: "bad\u0007", identity, sequence: 3 })).rejects.toThrow("普通文本");
    expect(f.sendText).not.toHaveBeenCalled();
    await f.chat.chatSend({ ...target, text: "下一步\n第二行", identity, sequence: 3 });
    expect(f.sendText).toHaveBeenCalledWith({ id: "h" }, "%1", "下一步\n第二行", 3, { mark: false });
    f.pane.state = "working";
    await expect(f.chat.chatSend({ ...target, text: "再一条", identity, sequence: 3 })).rejects.toThrow("正在工作");
  });

  it("takes the first message of an Agent that has written no record yet", async () => {
    const sendText = vi.fn(async () => "sent");
    const chat = new MobileSessionChat(snapshot, { panes: async () => [pane({ agent: "codex", currentCommand: "codex" })], sendText, ...tmuxRules } as unknown as AgentTerminal,
      { run: async () => ({ stdout: JSON.stringify({ available: false, reason: "尚未找到" }), stderr: "", exitCode: 0 }) } as never);
    await chat.chatSend({ ...target, text: "开始", identity: "", sequence: 3 });
    expect(sendText).toHaveBeenCalledWith({ id: "h" }, "%1", "开始", 3, { mark: true });
    await expect(chat.chatSend({ ...target, text: "开始", identity: "seen-before", sequence: 3 })).rejects.toThrow("记录已变化");
  });

  it("needs the hooks to send", async () => {
    const sendText = vi.fn();
    const chat = new MobileSessionChat(snapshot, { panes: async () => [pane({ agent: undefined, state: undefined })], sendText, ...tmuxRules } as unknown as AgentTerminal, { run: vi.fn() } as never);
    await expect(chat.chatSend({ ...target, text: "hi", identity: "", sequence: 3 })).rejects.toThrow("暂未识别");
    expect(sendText).not.toHaveBeenCalled();
  });
});

describe("stopping a turn from the chat view", () => {
  const working = "● Reading files…\n✻ Thinking… (esc to interrupt)";
  const stopped = "⎿ Interrupted · What should Claude do instead?\n─────\n❯ \n─────";
  /** `screens`: what the terminal shows before the press, then after it. */
  function service(overrides: Record<string, unknown> = {}, pressed = "sent", screens: string[] = [working, stopped]) {
    const current = pane({ state: "working", seq: 8, ...overrides });
    const sendApprovalKey = vi.fn(async () => pressed);
    const markIdle = vi.fn(async () => true);
    const queue = [...screens];
    const capture = vi.fn(async () => queue.length > 1 ? queue.shift()! : queue[0]!);
    const terminal = { panes: async () => [current], sendApprovalKey, markIdle, capture, ...tmuxRules } as unknown as AgentTerminal;
    return { chat: new MobileSessionChat(snapshot, terminal, { run: vi.fn() } as never, { promptGoneConfirmMs: 1 }), sendApprovalKey, markIdle, pane: current };
  }

  it("presses Esc once, only in the working turn shown, and records Claude's stop once its input is back", async () => {
    const s = service();
    await expect(s.chat.chatInterrupt({ ...target, sequence: 7 })).rejects.toThrow("状态已变化");
    await s.chat.chatInterrupt({ ...target, sequence: 8 });
    expect(s.sendApprovalKey).toHaveBeenCalledWith({ id: "h" }, "%1", "Escape", "", 8);
    expect(s.markIdle).toHaveBeenCalledWith({ id: "h" }, "%1", "Interrupt", 8);
    // A second Esc in Claude Code opens its rewind menu.
    await expect(s.chat.chatInterrupt({ ...target, sequence: 8 })).rejects.toThrow("已经按过");
    expect(s.sendApprovalKey).toHaveBeenCalledTimes(1);
  });

  it("leaves the state alone while the screen does not plainly show the Agent back at its input, and for Codex", async () => {
    const busy = service({}, "sent", [working]);
    await busy.chat.chatInterrupt(target);
    expect(busy.markIdle).not.toHaveBeenCalled();
    const codex = service({ agent: "codex", currentCommand: "codex" }, "sent", ["• Working (3s • esc to interrupt)", "› "]);
    await codex.chat.chatInterrupt(target);
    expect(codex.markIdle).not.toHaveBeenCalled();
  });

  it("never presses Esc for an Agent whose screen shows it stopped, even when the hooks still say working", async () => {
    // Stopped by an Esc in the terminal (no hook fires): another Esc could open Claude Code's rewind menu.
    const s = service({}, "sent", [stopped]);
    await expect(s.chat.chatInterrupt({ ...target, sequence: 8 })).rejects.toThrow("看不到 Agent 在工作");
    expect(s.sendApprovalKey).not.toHaveBeenCalled();
    // The chat's own Esc stopped it, but the screen check missed it: a later Stop in the same turn presses nothing.
    const again = service({}, "sent", [working, "something Moshi does not read", stopped]);
    await again.chat.chatInterrupt({ ...target, sequence: 8 });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 60_000);
      await expect(again.chat.chatInterrupt({ ...target, sequence: 8 })).rejects.toThrow("看不到 Agent 在工作");
    } finally { vi.useRealTimers(); }
    expect(again.sendApprovalKey).toHaveBeenCalledTimes(1);
  });

  it("presses nothing for an idle Agent, and may try again after a press that did not land", async () => {
    const idle = service({ state: "idle" });
    await expect(idle.chat.chatInterrupt(target)).rejects.toThrow("没有在工作");
    expect(idle.sendApprovalKey).not.toHaveBeenCalled();
    const scrolled = service({}, "copy_mode", [working]);
    await expect(scrolled.chat.chatInterrupt(target)).rejects.toThrow("复制模式");
    await expect(scrolled.chat.chatInterrupt(target)).rejects.toThrow("复制模式");
    expect(scrolled.sendApprovalKey).toHaveBeenCalledTimes(2);
  });
});

describe("prompts in the chat view", () => {
  const claudePrompt = "Bash command\n  rm -rf build\nDo you want to proceed?\n❯ 1. Yes\n  2. Yes, and don't ask again\n  3. No, and tell Claude what to do differently (esc)";
  const question = "先做哪个？\n❯ 1. 先修登录\n  2. 先补测试\nEnter to select · ↑/↓ to navigate · Esc to cancel";
  const codexSheet = "Allow the tool?\nAllow Codex to use \"browser\"?\n› 1. Allow\n  2. Allow for this session\n  3. Always allow\n  4. Cancel\nenter to submit | esc to cancel";
  function service(overrides: Record<string, unknown>, screens: string[]) {
    const current = pane({ state: "waiting_permission", seq: 9, permissionSeq: 7, detail: "Bash", ...overrides });
    const queue = [...screens];
    const capture = vi.fn(async () => queue.length > 1 ? queue.shift()! : queue[0]!);
    const sendApprovalKey = vi.fn(async () => "sent");
    const sendChoiceKeys = vi.fn(async () => "sent");
    const terminal = { panes: async () => [current], capture, sendApprovalKey, sendChoiceKeys, markIdle: vi.fn(async () => true), markState: vi.fn(async () => true),
      readPayload: async () => ({ tool_name: "Bash", tool_input: { command: "rm -rf build" } }), ...tmuxRules } as unknown as AgentTerminal;
    return { chat: new MobileSessionChat(snapshot, terminal, { run: vi.fn() } as never, { promptGoneConfirmMs: 1 }), pane: current, sendApprovalKey, sendChoiceKeys };
  }

  it("offers a permission Moshi can answer, and answers it with the verified key", async () => {
    const s = service({}, [claudePrompt]);
    const prompt = await s.chat.chatPrompt(target);
    expect(prompt).toMatchObject({ open: true, kind: "permission", id: "permission:7", tool: "Bash", input: '{"command":"rm -rf build"}', canAnswer: true });
    await s.chat.chatAnswer({ ...target, promptId: "permission:7", optionIds: ["approve"] });
    expect(s.sendApprovalKey).toHaveBeenCalledWith({ id: "h" }, "%1", "1", "7");
    await expect(s.chat.chatAnswer({ ...target, promptId: "permission:7", optionIds: ["maybe"] })).rejects.toThrow("回答无效");
  });

  it("turns a menu at the bottom of the screen into a question and answers it with the keys for the choice", async () => {
    const s = service({}, [question]);
    const prompt = await s.chat.chatPrompt(target);
    expect(prompt).toMatchObject({ open: true, kind: "question", title: "先做哪个？", multiple: false,
      options: [{ id: "1", label: "先修登录" }, { id: "2", label: "先补测试" }] });
    if (!prompt.open) throw new Error("unreachable");
    expect(prompt.id).toMatch(/^choice:waiting_permission:9:[0-9a-f]{16}$/u);
    await s.chat.chatAnswer({ ...target, promptId: prompt.id, optionIds: ["2"] });
    expect(s.sendChoiceKeys).toHaveBeenCalledWith({ id: "h" }, "%1", ["Down", "Enter"], "waiting_permission", 9);
  });

  it("presses nothing when the menu changed or the turn moved on", async () => {
    // The prompt reads the screen twice (the permission check, then the menu); the answer once more.
    const s = service({}, [question, question, question.replace("先补测试", "先写文档")]);
    const prompt = await s.chat.chatPrompt(target);
    if (!prompt.open) throw new Error("unreachable");
    await expect(s.chat.chatAnswer({ ...target, promptId: prompt.id, optionIds: ["1"] })).rejects.toThrow("提示已经变化");
    const moved = service({}, [question]);
    const asked = await moved.chat.chatPrompt(target);
    if (!asked.open) throw new Error("unreachable");
    moved.pane.seq = 10;
    await expect(moved.chat.chatAnswer({ ...target, promptId: asked.id, optionIds: ["1"] })).rejects.toThrow("提示已经变化");
    expect([...s.sendChoiceKeys.mock.calls, ...moved.sendChoiceKeys.mock.calls]).toEqual([]);
  });

  it("offers Codex's own approval sheet while working, and a prompt it cannot read only to the terminal", async () => {
    const sheet = service({ agent: "codex", state: "working", seq: 4, currentCommand: "codex" }, [codexSheet, "• Working (9s)\n" + codexSheet]);
    const offered = await sheet.chat.chatPrompt(target);
    expect(offered).toMatchObject({ open: true, kind: "permission", id: expect.stringMatching(/^screen:4:[0-9a-f]{16}$/u), canAnswer: true });
    if (!offered.open) throw new Error("unreachable");
    // The same sheet, redrawn with a status line above it: still the one answered.
    await sheet.chat.chatAnswer({ ...target, promptId: offered.id, optionIds: ["deny"] });
    expect(sheet.sendApprovalKey).toHaveBeenCalledWith({ id: "h" }, "%1", "Escape", "", 4);
    // Another sheet in the same turn is not answered by the first one's card.
    const next = service({ agent: "codex", state: "working", seq: 4, currentCommand: "codex" }, [codexSheet, codexSheet.replace("\"browser\"", "\"shell\"")]);
    const first = await next.chat.chatPrompt(target);
    if (!first.open) throw new Error("unreachable");
    await expect(next.chat.chatAnswer({ ...target, promptId: first.id, optionIds: ["approve"] })).rejects.toThrow("提示已经变化");
    expect(next.sendApprovalKey).not.toHaveBeenCalled();
    const unknown = service({}, ["Something Moshi cannot read\n(y/n)"]);
    expect(await unknown.chat.chatPrompt(target)).toMatchObject({ open: true, kind: "permission", canAnswer: false, screen: expect.stringContaining("(y/n)") });
    expect(await service({ state: "working" }, ["✻ Thinking… (esc to interrupt)"]).chat.chatPrompt(target)).toEqual({ open: false });
    expect(await service({ state: "idle" }, [question]).chat.chatPrompt(target)).toEqual({ open: false });
  });

  it("mobilePrompt discovers working-state choice menus, Codex sheets, and Antigravity pending ask_question fallback", async () => {
    const agyMenu = "你当前在 iOS 上看不到批准卡片的是哪个聊天页面？\n❯ 1. 终端会话聊天（Session Chat）\n  2. 日常聊天\nEnter to select · Esc to cancel";
    const agyChoice = service({ agent: "antigravity", state: "working", seq: 11, event: "PreToolUse", detail: "ask_question" }, [agyMenu, agyMenu]);
    const offered = await agyChoice.chat.mobilePrompt(target);
    expect(offered).toMatchObject({
      open: true,
      kind: "question",
      agent: "antigravity",
      canAnswer: true,
      multiple: false,
      options: [
        { id: "1", label: "终端会话聊天（Session Chat）" },
        { id: "2", label: "日常聊天" },
      ],
    });
    expect(offered).toMatchObject({ interaction: { kind: "question", submission: "batch", canSkip: false,
      questions: [{ selection: "single", allowOther: false, required: true, isSecret: false }] } });
    if (!offered.open) throw new Error("unreachable");
    await expect(agyChoice.chat.mobileAnswer({ ...target, promptId: offered.id, text: "unlisted" })).rejects.toThrow();
    await agyChoice.chat.mobileAnswer({ ...target, promptId: offered.id, structured: {
      kind: "question", answers: [{ questionId: offered.id, optionIds: ["2"] }],
    } });
    expect(agyChoice.sendChoiceKeys).toHaveBeenCalledOnce();
    await agyChoice.chat.mobileAnswer({ ...target, promptId: offered.id, optionIds: ["2"] });
    expect(agyChoice.sendChoiceKeys).toHaveBeenCalledWith({ id: "h" }, "%1", ["Down", "Enter"], "working", 11);

    // When Antigravity ask_question is open without a parseable choice menu on screen,
    // mobilePrompt still surfaces a terminal-only fallback card instead of { open: false }.
    const agyFallback = service(
      { agent: "antigravity", state: "working", seq: 12, event: "PreToolUse", detail: "ask_question" },
      ["Custom Antigravity TUI without numbered cursor"],
    );
    expect(await agyFallback.chat.mobilePrompt(target)).toMatchObject({
      open: true,
      kind: "question",
      agent: "antigravity",
      canAnswer: false,
      tool: "ask_question",
      interaction: { kind: "handoff", target: "terminal" },
    });

    // Working-state screen-only approval sheet is also surfaced and answerable.
    const codexSheet = "Allow tool to use \"browser\"?\n› 1. Allow\n  2. Allow always\n  3. Deny\n  4. Cancel\nenter to submit | esc to cancel";
    const sheet = service({ agent: "codex", state: "working", seq: 13 }, [codexSheet, codexSheet]);
    const sheetPrompt = await sheet.chat.mobilePrompt(target);
    expect(sheetPrompt).toMatchObject({ open: true, kind: "permission", canAnswer: true });
    if (!sheetPrompt.open) throw new Error("unreachable");
    await sheet.chat.mobileAnswer({ ...target, promptId: sheetPrompt.id, optionIds: ["approve"] });
    expect(sheet.sendApprovalKey).toHaveBeenCalledWith({ id: "h" }, "%1", "Enter", "", 13);
  });
});
