import { describe, expect, it, vi } from "vitest";
import { MobileSessionChat } from "./mobile-session-chat";
import { permissionOptions, questionKeys, submitAnswersKey, type AgentQuestion, type AgentTerminal } from "../executions/AgentTerminal";
import type { AppSnapshot } from "../../shared/contracts";
import { paneForTarget } from "../hooks/pane-state";
import { isTmuxPaneId, tmuxStateKey } from "../sessions/tmux-ids";

/** How a tmux session finds its pane, as MobileSessionChat asks its terminal. */
const tmuxRules = { stateKey: tmuxStateKey, resolveTarget: paneForTarget, isTerminalId: isTmuxPaneId };

// Screens captured from Claude Code 2.1.326 in a 100-column tmux pane (blank lines kept).
const rule = "─".repeat(100);
const scratchPath = "/private/tmp/claude-501/-Users-dev-projects-example-repo/00000000-0000-4000-8000-000000000001/scratchpad/probe";
const allowAccess = `Yes, and always allow access to ${scratchPath} from this project`;
const wrappedAccess = `   2. ${allowAccess}`;
const claudeBash = [
  rule, " Bash command", "", " Tip: auto mode handles these prompts for you — choose \"switch to auto mode\" below", "",
  " Create empty file b.txt", "", " touch b.txt", "", " Do you want to proceed?",
  " ❯ 1. Yes",
  wrappedAccess.slice(0, 100),
  `      ${wrappedAccess.slice(100)}`,
  "   3. Yes, and switch to auto mode · auto mode handles these prompts for you",
  "   4. No", "", " Esc to cancel · Tab to amend",
].join("\n");
const codexRun = "Would you like to run the following command?\n  $ make test\n› 1. Yes, proceed (y)\n  2. Yes, and don't ask again for this command (a)\n  3. No, and tell Codex what to do differently (esc)\n\n  Press enter to confirm or esc to cancel";

/** Claude's question sheet: the questions in turn, then the review with "Submit answers". */
function questionScreen(questions: AgentQuestion[], step: number, ticks: Set<string>, cursor = 0): string {
  if (step >= questions.length) {
    return [rule, "←  ☒ 颜色  ☒ 大小  ✔ Submit  →", "", "Review your answers", "", "Ready to submit your answers?", "",
      "❯ 1. Submit answers", "  2. Cancel"].join("\n");
  }
  const q = questions[step];
  const rows = q.options.flatMap((o, i) => [
    `${i === cursor ? "❯" : " "} ${i + 1}. ${q.multiSelect ? (ticks.has(o.label) ? "[✔] " : "[ ] ") : ""}${o.label}`, `     ${o.description}`]);
  const n = q.options.length;
  return [rule, `←  ☐ ${q.header}  ✔ Submit  →`, "", q.question, "", ...rows,
    `  ${n + 1}. ${q.multiSelect ? "[ ] " : ""}Type something.`, rule, `  ${n + 2}. Chat about this`, "",
    "Enter to select · ↑/↓ to navigate · Esc to cancel"].join("\n");
}

/** A fake Claude that reacts to keys like the real one did in tmux. */
function claude(questions: AgentQuestion[], options: { ticked?: string[]; breakAfter?: number } = {}) {
  let step = 0, done = false, pressedCount = 0;
  const ticks = new Set(options.ticked ?? []);
  const keys: string[] = [];
  const pane = { paneId: "%1", panePid: 42, agent: "claude", state: "waiting_permission", seq: 9, permissionSeq: 7,
    currentCommand: "claude", sessionName: "s", active: true, windowActive: true, detail: "AskUserQuestion" };
  const capture = vi.fn(async () => done ? "❯ " : questionScreen(questions, step, ticks));
  const sendApprovalKey = vi.fn(async (_h: unknown, _p: string, key: string) => {
    if (done || (options.breakAfter !== undefined && pressedCount >= options.breakAfter)) return "stale";
    keys.push(key); pressedCount += 1;
    if (step >= questions.length) { if (key === "1") done = true; return "sent"; }
    const q = questions[step];
    if (key === "Right") { step += 1; return "sent"; }
    const option = q.options[Number(key) - 1];
    if (!option) return "sent";
    if (q.multiSelect) { if (ticks.has(option.label)) ticks.delete(option.label); else ticks.add(option.label); return "sent"; }
    step += 1;
    if (questions.length === 1) done = true;
    return "sent";
  });
  const terminal = { panes: async () => [pane], capture, sendApprovalKey, markIdle: vi.fn(), markState: vi.fn(),
    readPayload: async () => ({ tool_name: "AskUserQuestion", tool_input: { questions } }), ...tmuxRules } as unknown as AgentTerminal;
  const snapshot = () => ({ hosts: [{ host: { id: "h" }, sessions: [{ id: "s", provider: "tmux", remoteSessionId: "s" }] }] }) as unknown as AppSnapshot;
  const chat = new MobileSessionChat(snapshot, terminal, { run: async () => ({ stdout: "" }) } as never, { promptGoneConfirmMs: 1, keyGapMs: 0 });
  return { chat, keys, sendApprovalKey };
}
const target = { hostId: "h", sessionId: "s", permissionSeq: 7, approve: true };
const order: AgentQuestion = { question: "先做哪个？", header: "优先级", multiSelect: false,
  options: [{ label: "先修登录", description: "先修登录" }, { label: "先补测试", description: "先补测试" }, { label: "先整理设置页", description: "先整理设置页" }] };
const tasks: AgentQuestion = { question: "要做哪些？", header: "任务", multiSelect: true,
  options: [{ label: "登录", description: "登录" }, { label: "测试", description: "测试" }, { label: "设置页", description: "设置页" }] };
const color: AgentQuestion = { question: "颜色？", header: "颜色", multiSelect: false, options: [{ label: "红", description: "红" }, { label: "蓝", description: "蓝" }] };
const size: AgentQuestion = { question: "大小？", header: "大小", multiSelect: false, options: [{ label: "大", description: "大" }, { label: "小", description: "小" }] };

describe("every choice of a permission prompt", () => {
  it("reads Claude's four choices, joins a wrapped one, and keys them by number", () => {
    expect(permissionOptions(claudeBash, "claude")).toEqual([
      { id: "1", label: "Yes", key: "1", deny: false },
      { id: "2", label: allowAccess, key: "2", deny: false },
      { id: "3", label: "Yes, and switch to auto mode · auto mode handles these prompts for you", key: "3", deny: false },
      { id: "4", label: "No", key: "4", deny: true },
    ]);
  });
  it("keys Codex's choices by the letter it prints, and marks the esc choice as a denial", () => {
    expect(permissionOptions(codexRun, "codex")).toEqual([
      { id: "1", label: "Yes, proceed", key: "y", deny: false },
      { id: "2", label: "Yes, and don't ask again for this command", key: "a", deny: false },
      { id: "3", label: "No, and tell Codex what to do differently", key: "Escape", deny: true },
    ]);
  });
  it("reads nothing from a question or from prose", () => {
    expect(permissionOptions(questionScreen([order], 0, new Set()), "claude")).toBeUndefined();
    expect(permissionOptions("Do you want to know more?\n1. Yes\n2. No", "claude")).toBeUndefined();
  });

  function service(screen: string) {
    const pane = { paneId: "%1", panePid: 42, agent: "claude", state: "waiting_permission", seq: 9, permissionSeq: 7,
      currentCommand: "claude", sessionName: "s", active: true, windowActive: true, detail: "Bash" };
    const sendApprovalKey = vi.fn(async () => "sent");
    const terminal = { panes: async () => [pane], capture: async () => screen, sendApprovalKey, markIdle: vi.fn(), markState: vi.fn(),
      readPayload: async () => ({ tool_name: "Bash", tool_input: { command: "touch b.txt" } }), ...tmuxRules } as unknown as AgentTerminal;
    const snapshot = () => ({ hosts: [{ host: { id: "h" }, sessions: [{ id: "s", provider: "tmux", remoteSessionId: "s" }] }] }) as unknown as AppSnapshot;
    return { chat: new MobileSessionChat(snapshot, terminal, { run: async () => ({ stdout: "" }) } as never, { promptGoneConfirmMs: 1 }), sendApprovalKey };
  }
  it("sends the choices to the phone and presses the one picked, only while its words are unchanged", async () => {
    const { chat, sendApprovalKey } = service(claudeBash);
    const approval = await chat.approval({ hostId: "h", sessionId: "s" });
    expect(approval).toMatchObject({ canAnswer: true, options: [{ id: "1", label: "Yes", deny: false }, { id: "2" }, { id: "3" }, { id: "4", deny: true }] });
    expect(approval).not.toHaveProperty("questions");
    const label = (approval as { options: Array<{ label: string }> }).options[2].label;
    await expect(chat.decide({ ...target, option: "3", label: "something else" })).rejects.toThrow("选项已经变化");
    await expect(chat.decide({ ...target, option: "4", label: "No" })).rejects.toThrow("选项已经变化");
    expect(sendApprovalKey).not.toHaveBeenCalled();
    expect(await chat.decide({ ...target, option: "3", label })).toEqual({ sent: true });
    expect(sendApprovalKey).toHaveBeenCalledWith({ id: "h" }, "%1", "3", "7");
  });
});

describe("answering Claude's questions from the phone", () => {
  it("reads the number of each choice off the screen", () => {
    const keys = questionKeys(questionScreen([tasks], 0, new Set(["测试"])), tasks)!;
    expect([...keys]).toEqual([["登录", { key: "1", checked: false }], ["测试", { key: "2", checked: true }], ["设置页", { key: "3", checked: false }]]);
    expect(questionKeys(questionScreen([order], 0, new Set()), tasks)).toBeUndefined();
    expect(submitAnswersKey(questionScreen([color, size], 2, new Set()))).toBe("1");
    // As captured in a shorter pane: the "Ready to submit" line is cut off.
    expect(submitAnswersKey("←  ☒ 任务  ☒ 颜色  ✔ Submit  →\nReview your answers\n ● 要做哪些？\n   → 登录, 设置页\n ● 颜色？\n   → 蓝\n❯ 1. Submit answers\n  2. Cancel")).toBe("1");
    expect(submitAnswersKey("❯ 1. Submit answers\n  2. Cancel")).toBeUndefined();
  });
  it("offers the questions while the first one waits untouched", async () => {
    const { chat } = claude([order]);
    expect(await chat.approval({ hostId: "h", sessionId: "s" })).toMatchObject({ canAnswer: false, tool: "AskUserQuestion", questions: [order] });
  });
  it("submits structured answers in question order and validates text against displayed labels", async () => {
    const { chat, keys } = claude([order, tasks]);
    const prompt = await chat.mobilePrompt(target);
    expect(prompt).toMatchObject({ questions: [order, tasks], interaction: {
      kind: "question", questions: [{ id: "q-0", selection: "single" }, { id: "q-1", selection: "multiple" }],
    } });
    const input = { ...target, promptId: "permission:7" };
    await expect(chat.mobileAnswer({ ...input, structured: { kind: "question", answers: [] } })).rejects.toThrow();
    await chat.mobileAnswer({ ...input, structured: { kind: "question", answers: [
      { questionId: "q-1", optionIds: ["option-0", "option-2"] }, { questionId: "q-0", optionIds: ["option-1"] },
    ] } });
    expect(keys).toEqual(["2", "1", "3", "Right", "1"]);
    const single = claude([order]);
    await single.chat.mobileAnswer({ ...input, text: "先补测试" });
    expect(single.keys).toEqual(["2"]);
  });
  it("answers one single-choice question with its number", async () => {
    const { chat, keys } = claude([order]);
    expect(await chat.decide({ ...target, answers: [["先补测试"]] })).toEqual({ sent: true });
    expect(keys).toEqual(["2"]);
    await expect(chat.decide({ ...target, answers: [["先补测试"]] })).rejects.toThrow("已经回答过");
  });
  it("ticks a multiple-choice question, unticks what was ticked before, then moves on and submits", async () => {
    const { chat, keys } = claude([tasks], { ticked: ["测试"] });
    expect(await chat.decide({ ...target, answers: [["登录", "设置页"]] })).toEqual({ sent: true });
    expect(keys).toEqual(["1", "3", "2", "Right", "1"]);
  });
  it("answers several questions in turn and submits them", async () => {
    const { chat, keys } = claude([color, size]);
    expect(await chat.decide({ ...target, answers: [["蓝"], ["大"]] })).toEqual({ sent: true });
    expect(keys).toEqual(["2", "1", "1"]);
  });
  it("refuses answers that do not fit the questions, without pressing anything", async () => {
    for (const answers of [[["蓝", "红"], ["大"]], [["绿"], ["大"]], [["蓝"]], [[], ["大"]]]) {
      const { chat, sendApprovalKey } = claude([color, size]);
      await expect(chat.decide({ ...target, answers })).rejects.toThrow();
      expect(sendApprovalKey).not.toHaveBeenCalled();
    }
  });
  it("stops and says so when the screen changes part way", async () => {
    const { chat, keys } = claude([color, size], { breakAfter: 1 });
    await expect(chat.decide({ ...target, answers: [["蓝"], ["大"]] })).rejects.toThrow("回答途中变化");
    expect(keys).toEqual(["2"]);
  });
  it("cancels a question with Esc", async () => {
    const { chat, sendApprovalKey } = claude([order]);
    expect(await chat.decide({ ...target, approve: false })).toEqual({ sent: true });
    expect(sendApprovalKey).toHaveBeenCalledWith({ id: "h" }, "%1", "Escape", "7");
  });
});
