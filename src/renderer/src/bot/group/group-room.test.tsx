// @vitest-environment jsdom
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotMessageRecord, BotRecord } from "../../../../shared/bot-contracts";
import type { ApprovalRecord, ExecutionRecord } from "../../../../shared/execution-contracts";
import { BotWorkspace } from "../BotWorkspace";
import { localBotClient } from "../local-bot-client.test-support";
import { GroupApprovalDock } from "./GroupApprovalDock";
import { dockEntries, quickReplies, roomIds, roomWork } from "./group-room";

configure({ asyncUtilTimeout: 5_000 });

const bot = (id: string, name: string): BotRecord => ({ id, name, avatar: "🤖", avatarKind: "emoji", responsibility: name, environment: "本机", createdAt: "", updatedAt: "" });

function execution(id: string, botId: string, conversationId: string, patch: Partial<ExecutionRecord> = {}): ExecutionRecord {
  return {
    id, botId, conversationId, hostId: "moshi-core", target: `target-${id}`, sessionId: "s", goal: "g", state: "waiting_approval",
    acceptance: [], rounds: 0, maxRounds: 2, deadlineAt: "", createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z", ...patch,
  };
}

const approval = (id: string, executionId: string, at: string, command = `cmd-${id}`): ApprovalRecord => ({ id, executionId, command, risk: "low", requestedAt: at });

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
    clear: () => store.clear(),
  });
  vi.spyOn(window, "confirm").mockReturnValue(true);
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("group room helpers", () => {
  it("puts each member's oldest pending approval in the dock, only for the room and its threads", () => {
    const bots = [bot("a", "甲"), bot("b", "乙")];
    const executions = [execution("e1", "a", "g"), execution("e2", "b", "thread-1"), execution("e3", "a", "other"), execution("e4", "b", "g", { state: "running" })];
    const approvals = [approval("p2", "e1", "2026-11-01T00:02:00Z"), approval("p1", "e1", "2026-11-01T00:01:00Z"), approval("p3", "e2", "2026-11-01T00:03:00Z"),
      approval("p4", "e3", "2026-11-01T00:00:00Z"), approval("p5", "e4", "2026-11-01T00:00:00Z"), { ...approval("p6", "e2", "2026-11-01T00:00:00Z"), decision: "approved" as const }];
    const entries = dockEntries(["g", "thread-1"], executions, approvals, bots);
    expect(entries.map((entry) => [entry.botId, entry.approval.id, entry.more])).toEqual([["a", "p1", 1], ["b", "p3", 0]]);
  });

  it("spans a room's threads and counts what runs there", () => {
    expect(roomIds("g", [{ id: "t1" }])).toEqual(["g", "t1"]);
    expect(roomIds("", [{ id: "t1" }])).toEqual([]);
    const executions = [execution("e1", "a", "t1", { state: "running" }), execution("e2", "b", "x", { state: "running" }), execution("e3", "b", "g", { state: "done" })];
    expect(roomWork(["g", "t1"], executions, [{ conversationId: "g", botId: "b" }])).toEqual({ count: 2, botIds: ["a", "b"] });
  });

  it("offers quick replies only while their own card waits", () => {
    const plan = { id: "m1", conversationId: "g", sender: "bot", text: "方案", createdAt: "", meta: { kind: "plan", executionId: "e1" } } as BotMessageRecord;
    expect(quickReplies(plan, execution("e1", "a", "g", { state: "waiting_user", waitingFor: "plan" }))).toEqual([{ kind: "confirm_plan", label: "确认执行", executionId: "e1" }]);
    expect(quickReplies(plan, execution("e1", "a", "g", { state: "running" }))).toEqual([]);
    expect(quickReplies(plan, execution("e2", "a", "g", { state: "waiting_user", waitingFor: "plan" }))).toEqual([]);
    const question = { ...plan, id: "m2", meta: { kind: "question", executionId: "e1", native: [{ id: "q", header: "选哪个", question: "选哪个", options: [{ label: "A" }, { label: "B" }] }] } } as BotMessageRecord;
    expect(quickReplies(question, execution("e1", "a", "g", { state: "waiting_user", waitingFor: "question" })).map((reply) => reply.label)).toEqual(["A", "B"]);
    const choice = { ...plan, id: "m3", meta: { kind: "choice", executionId: "e1", choiceId: "c", multiple: false, options: [{ id: "1", label: "Yes" }] } } as BotMessageRecord;
    expect(quickReplies(choice, execution("e1", "a", "g", { state: "waiting_user", waitingFor: "choice" }))).toEqual([{ kind: "choice", label: "Yes", executionId: "e1", choiceId: "c", optionId: "1" }]);
  });
});

describe("GroupApprovalDock", () => {
  it("shows one member's request at a time, with a picker when several wait, and answers it", () => {
    const bots = [bot("a", "甲"), bot("b", "乙")];
    const entries = dockEntries(["g"], [execution("e1", "a", "g"), execution("e2", "b", "g")],
      [approval("p1", "e1", "2026-11-01T00:01:00Z", "rm -rf build"), approval("p2", "e2", "2026-11-01T00:02:00Z", "npm publish")], bots);
    const onDecide = vi.fn();
    render(<GroupApprovalDock entries={entries} busy={new Set()} onDecide={onDecide} />);
    const dock = screen.getByRole("region", { name: "等你批准" });
    expect(within(dock).getByText("rm -rf build")).toBeTruthy();
    fireEvent.change(within(dock).getByLabelText("等你批准的成员"), { target: { value: "b" } });
    expect(within(dock).getByText("npm publish")).toBeTruthy();
    fireEvent.click(within(dock).getByRole("button", { name: "拒绝" }));
    expect(onDecide).toHaveBeenCalledWith(expect.objectContaining({ id: "p2" }), false);
  });

  it("shows nothing when no one waits", () => {
    const { container } = render(<GroupApprovalDock entries={[]} busy={new Set()} onDecide={vi.fn()} />);
    expect(container.innerHTML).toBe("");
  });
});

describe("group room in the Bot window", () => {
  function groupClient(decorate?: Parameters<typeof localBotClient>[2], handlers: Record<string, (payload: unknown) => unknown> = {}) {
    const client = localBotClient(undefined, handlers, decorate);
    client.repository.initialize(null);
    const helper = client.repository.createBot({ name: "代码审核", avatar: "🔎", avatarKind: "emoji", responsibility: "审代码", environment: "本机" }).bot;
    const tester = client.repository.createBot({ name: "测试", avatar: "🧪", avatarKind: "emoji", responsibility: "跑测试", environment: "本机" }).bot;
    const group = client.repository.createGroup({ name: "发布小组", memberIds: ["personal-assistant", helper.id] });
    window.localStorage.setItem("moshi-hub.bot-active-conversation", group.id);
    return { client, helper, tester, group };
  }

  async function show(client: ReturnType<typeof localBotClient>): Promise<void> {
    // Finish the conversation-change effects that run after the group header first renders.
    await act(async () => {
      render(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} />);
    });
    expect(screen.getByText(/主管：我/u)).toBeTruthy();
  }

  async function chooseConversationAction(name: RegExp): Promise<void> {
    fireEvent.click(screen.getByRole("button", { name: "更多对话操作", expanded: false }));
    fireEvent.click(await screen.findByRole("menuitem", { name }));
  }

  it("replies to a member's message with its quote, then jumps back to it from the sent reply", async () => {
    const { client, helper, group } = groupClient();
    const said = client.repository.appendMessage({ conversationId: group.id, sender: "bot", senderBotId: helper.id, text: "登录模块有两处 token 没校验" }).message;
    await show(client);
    fireEvent.click(await screen.findByRole("button", { name: "回复 代码审核" }));
    const mark = screen.getByRole("button", { name: /回复 代码审核：登录模块有两处 token 没校验。查看原消息/u });
    fireEvent.change(screen.getByRole("textbox", { name: /消息/u }), { target: { value: "先修第一处" } });
    fireEvent.keyDown(screen.getByRole("textbox", { name: /消息/u }), { key: "Enter" });
    await waitFor(() => expect(client.repository.messages(group.id).at(-1)).toMatchObject({ text: "先修第一处", replyTo: { messageId: said.id, botId: helper.id } }));
    await waitFor(() => expect(mark.isConnected).toBe(false));
    const quotes = await screen.findAllByRole("button", { name: /回复 代码审核：登录模块/u });
    fireEvent.click(quotes.at(-1)!);
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
    expect(document.querySelector(`[data-message-id="${said.id}"]`)?.classList.contains("bot-message--flash")).toBe(true);
  });

  it("adds a member and makes it the lead from the members dialog", async () => {
    const { client, helper, tester, group } = groupClient();
    await show(client);
    await chooseConversationAction(/管理成员和主管/u);
    const dialog = await screen.findByRole("dialog", { name: "管理成员" });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /测试/u }));
    fireEvent.change(within(dialog).getByLabelText("主管"), { target: { value: tester.id } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(client.repository.getConversation(group.id)).toMatchObject({ memberIds: ["personal-assistant", helper.id, tester.id], leadBotId: tester.id, leadLevel: "auto" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "管理成员" })).toBeNull());
    // The room's line, and the sidebar row's preview of it.
    expect((await screen.findAllByText("测试 加入了群聊；主管换成了 测试。")).length).toBeGreaterThan(0);
  });

  it("refuses a group of one in the members dialog", async () => {
    const { client, helper } = groupClient();
    await show(client);
    await chooseConversationAction(/管理成员和主管/u);
    const dialog = await screen.findByRole("dialog", { name: "管理成员" });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: new RegExp(helperName(helper.name), "u") }));
    expect(within(dialog).getByText("至少选两个 Bot")).toBeTruthy();
    expect((within(dialog).getByRole("button", { name: "保存" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("opens a new thread with the same members", async () => {
    const { client, group } = groupClient();
    await show(client);
    await chooseConversationAction(/新话题/u);
    expect(await screen.findByText(/从「发布小组」开的新话题/u)).toBeTruthy();
    const fresh = client.repository.snapshot().conversations.find((conversation) => conversation.name === "发布小组 · 新话题");
    expect(fresh?.memberIds).toEqual(client.repository.getConversation(group.id)?.memberIds);
  });

  it("shows a peer answer as one line that goes back to the request", async () => {
    const { client, helper, group } = groupClient();
    const request = client.repository.appendMessage({ conversationId: group.id, sender: "bot", senderBotId: "personal-assistant", text: "@代码审核 看一下登录" }).message;
    client.repository.appendMessage({ conversationId: group.id, sender: "system", text: "代码审核 回复了 个人助手：有两处问题",
      meta: { kind: "peer_answer", handoffId: "h1", answererBotId: helper.id, askerBotId: "personal-assistant", requestMessageId: request.id } });
    await show(client);
    expect(await screen.findByText("代码审核 回复了 个人助手")).toBeTruthy();
    expect(screen.getByText("有两处问题")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "查看请求" }));
    expect(document.querySelector(`[data-message-id="${request.id}"]`)?.classList.contains("bot-message--flash")).toBe(true);
  });

  it("brings a task thread's approvals and work into the room's dock and Stop", async () => {
    let threadId = "";
    const stops: unknown[] = [];
    const { client, group } = groupClient((snapshot) => ({ ...snapshot,
      executions: threadId ? [execution("t-e1", "personal-assistant", threadId, { state: "waiting_approval", target: "thread-repo" })] : [],
      pendingApprovals: threadId ? [approval("t-p1", "t-e1", "2026-11-01T00:00:00Z", "make release")] : [] }), {
      "bot:group-stop": (payload) => { stops.push(payload); return { stopped: 1, skipped: 0, failed: [] }; },
    });
    threadId = client.repository.createThread(group.id, { id: "task-1", title: "发布 1.0" }).thread.id;
    await show(client);
    const dock = await screen.findByRole("region", { name: "等你批准" });
    expect(within(dock).getByText("make release")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /全部停止/u }));
    await waitFor(() => expect(stops).toEqual([{ conversationId: group.id }]));
  });

  it("stops everyone's work, and answers a member's approval from the dock", async () => {
    let groupId = "";
    const stops: unknown[] = [];
    const decisions: unknown[] = [];
    const running = (): ExecutionRecord[] => [execution("e1", "personal-assistant", groupId, { state: "waiting_approval", target: "repo" })];
    const { client, group } = groupClient((snapshot) => ({ ...snapshot, executions: running(), pendingApprovals: [approval("p1", "e1", "2026-11-01T00:00:00Z", "git push")] }), {
      "bot:group-stop": (payload) => { stops.push(payload); return { stopped: 1, skipped: 0, failed: [] }; },
      "execution:decide-approval": (payload) => { decisions.push(payload); },
    });
    groupId = group.id;
    await show(client);
    const dock = await screen.findByRole("region", { name: "等你批准" });
    expect(within(dock).getByText("个人助手 · 等你批准")).toBeTruthy();
    fireEvent.click(within(dock).getByRole("button", { name: "允许" }));
    await waitFor(() => expect(decisions).toEqual([{ approvalId: "p1", approve: true }]));
    fireEvent.click(screen.getByRole("button", { name: /全部停止/u }));
    await waitFor(() => expect(stops).toEqual([{ conversationId: group.id }]));
  });
});

function helperName(name: string): string {
  return name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
