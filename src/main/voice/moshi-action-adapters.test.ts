import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppSnapshot, HostRecord } from "../../shared/contracts";
import type { PaneHookState } from "../../shared/hook-contracts";
import { BotRepository } from "../bots/BotRepository";
import { CoreDatabase } from "../core/database";
import type { AgentTerminal } from "../executions/AgentTerminal";
import { BotMessageQueue } from "../executions/BotMessageQueue";
import { BotSupervisor } from "../executions/BotSupervisor";
import { ExecutionStore } from "../executions/ExecutionStore";
import { CodexCloudInputBlockedError, type GuardTerminalAction } from "../sessions/codex-cloud-auto-reconnect";
import { BoardStageStore } from "../tasks/BoardStageStore";
import { TaskStore } from "../tasks/TaskStore";
import { ActionBroker, type ActionIntent, type ActionProposal } from "./action-broker";
import { createMoshiActionAdapters, MoshiActionApprovals } from "./moshi-action-adapters";

const origin = { sessionId: "discussion-1", sourceAttribution: [{ source: "agent-chat", tainted: true }] };
const create: ActionIntent = { action: "create_task", target: { kind: "board", id: "board" }, params: { title: "Read the report" } };
const send: ActionIntent = { action: "send_to_session", target: { kind: "session", id: "session-1" }, params: { text: "Review the requirements" } };
const at = "2026-12-01T08:00:00.000Z";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function answer(proposal: ActionProposal, actorId = "phone") {
  return { allowed: true, actorId, proposalId: proposal.id, paramsHash: proposal.paramsHash };
}

async function fixture(guardTerminalAction?: GuardTerminalAction) {
  const dir = await mkdtemp(join(tmpdir(), "moshi-action-test-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const core = new CoreDatabase(":memory:");
  cleanups.push(() => core.close());
  const bots = new BotRepository(core);
  bots.initialize(null);
  const [conversation] = bots.snapshot().conversations;
  const messageQueue = new BotMessageQueue(core);
  const executions = new ExecutionStore(core);
  const host: HostRecord = {
    id: "host", displayName: "Local host", address: "127.0.0.1", username: "tester",
    authKind: "ssh-agent", preferredTransport: "ssh", sshPort: 22, createdAt: at, updatedAt: at,
  };
  const snapshot: AppSnapshot = { tasks: [], stages: [], language: "zh-CN", hosts: [{ host, runtimeState: "online", sessions: [{
    hostId: host.id, id: send.target.id, provider: "tmux", remoteSessionId: "main", tmuxPane: "%1", runtimeState: "idle",
  }] }] };
  const pane: PaneHookState = { paneId: "%1", sessionName: "main", windowIndex: 0, paneIndex: 0, active: true,
    windowActive: true, currentCommand: "codex", currentPath: "/work", agent: "codex", state: "idle", panePid: 42, seq: 12 };
  const terminal = {
    panes: vi.fn(async () => [{ ...pane }]),
    resolveTarget: vi.fn<AgentTerminal["resolveTarget"]>((panes, target) => panes.find(({ paneId }) => paneId === target)),
    sendText: vi.fn<AgentTerminal["sendText"]>(async () => "sent"),
  };
  const supervisor = new BotSupervisor({ bots, store: executions, messageQueue, terminal: terminal as unknown as AgentTerminal,
    checks: { runCheck: vi.fn() }, hosts: { host: () => host, session: () => snapshot.hosts[0].sessions[0] },
    brain: { proposePlan: vi.fn(), decide: vi.fn(), chat: vi.fn(), leadReply: vi.fn(), directReply: vi.fn(),
      assignSessions: vi.fn(), judgeResult: vi.fn(), reviewAction: vi.fn() } });
  const routeAnswer = vi.spyOn(supervisor, "onUserMessage").mockImplementation(() => {});
  const tasks = new TaskStore({ dataDirectory: dir, now: () => new Date(at) });
  const stages = new BoardStageStore({ dataDirectory: dir });
  const reloadTasks = vi.fn(async () => tasks.list());
  const devices = new Set(["phone", "other-phone"]);
  const bridge = new MoshiActionApprovals({
    isDeviceAuthorized: (id) => devices.has(id),
    canApprove: (source, actorId) => source === "mobile" ? actorId === "phone" : actorId === "window",
  });
  cleanups.push(() => bridge.close());
  const canAccessTarget = vi.fn((sessionId: string) => sessionId === origin.sessionId);
  const adapters = createMoshiActionAdapters({ boardId: "board", snapshot: () => snapshot, tasks, stages, reloadTasks,
    bots, executions, supervisor, terminal, guardTerminalAction, canAccessTarget, verifyApproval: bridge.verifyApproval });
  const broker = new ActionBroker({ database: core.db, ...adapters, verifyApproval: bridge.verifyApproval,
    enabledL3Actions: ["send_to_session", "send_to_bot", "reply_bot_question"] });
  const desktop = (proposal: ActionProposal) => bridge.request(broker, proposal, {
    actorId: "window", confirm: async (shown) => answer(shown, "window"),
  });
  const begin = () => executions.create({ botId: conversation.memberIds[0], conversationId: conversation.id, hostId: host.id,
    target: "main", sessionId: send.target.id, agent: "codex", mode: "chat", goal: "Original request" });
  const ask = () => {
    const { id } = begin();
    executions.transition(id, "waiting_user", { question: "What branch?", waitingFor: "question" });
    executions.event(id, "question", { kind: "agent", text: "What branch?" });
    const reply: ActionIntent = { action: "reply_bot_question", target: { kind: "bot_question", id }, params: { text: "release" } };
    return { id, reply };
  };
  return { adapters, bots, broker, bridge, conversation, devices, desktop, executions, stages, tasks, terminal, pane,
    snapshot, canAccessTarget, messageQueue, routeAnswer, reloadTasks, begin, ask };
}

describe("Moshi ActionBroker adapters", () => {
  it("uses the real task stores for approved L2 creation and stage changes", async () => {
    const f = await fixture();
    const proposal = await f.broker.propose(origin, create);
    expect(await f.tasks.list()).toEqual([]);
    const first = await f.desktop(proposal);
    expect(first).toMatchObject({ status: "executed", resultRef: expect.any(String) });
    const [task] = await f.tasks.list();
    expect(task).toMatchObject({ title: create.params.title, stage: "plan", id: first?.resultRef });
    const move = await f.broker.propose(origin, { action: "update_task_stage", target: { kind: "task", id: task.id }, params: { stage: "develop" } });
    expect(await f.desktop(move)).toMatchObject({ status: "executed", resultRef: task.id });
    expect(await f.tasks.list()).toEqual([expect.objectContaining({ ...task, stage: "develop" })]);
    expect(f.reloadTasks).toHaveBeenCalledTimes(2);
    await expect(f.desktop(proposal)).rejects.toMatchObject({ code: "replayed" });
    expect(await f.tasks.list()).toHaveLength(1);
  });

  it("rejects arbitrary boards, stages and principals and detects stage and task changes", async () => {
    const f = await fixture();
    await expect(f.broker.propose(origin, { ...create, target: { kind: "board", id: "other" } })).rejects.toMatchObject({ code: "target_changed" });
    await expect(f.broker.propose(origin, { ...create, params: { ...create.params, stage: "bad" } })).rejects.toMatchObject({ code: "target_changed" });
    await expect(f.broker.propose({ ...origin, sessionId: "other" }, create)).rejects.toMatchObject({ code: "target_changed" });

    const stage = await f.stages.create("Incoming");
    const newStage = await f.broker.propose(origin, { ...create, params: { ...create.params, stage: stage.id } });
    await f.stages.rename(stage.id, "Changed", "zh-CN");
    expect(await f.desktop(newStage)).toMatchObject({ status: "rejected", reason: "target_changed" });
    const task = await f.tasks.create({ title: "Initial" });
    const move = await f.broker.propose(origin, { action: "update_task_stage", target: { kind: "task", id: task.id }, params: { stage: "done" } });
    await f.tasks.update(task.id, { title: "Edited with the same clock" });
    expect(await f.desktop(move)).toMatchObject({ status: "rejected", reason: "target_changed" });
    expect(await f.tasks.list()).toEqual([expect.objectContaining({ stage: "plan", title: "Edited with the same clock" })]);
  });

  it("rejects terminal controls; exposes busy status and uses guarded send for the approved idle pane", async () => {
    const f = await fixture();
    await expect(f.broker.propose(origin, { ...send, params: { text: "\x1b[A" } })).rejects.toMatchObject({ code: "target_changed" });
    f.pane.state = "working";
    expect(await f.adapters.preview(send, origin.sessionId)).toMatchObject({ busy: true, queueHint: expect.stringContaining("空闲") });
    const busy = await f.broker.propose(origin, send);
    expect(await f.desktop(busy)).toMatchObject({ status: "rejected", reason: "execution_rejected" });
    expect(f.terminal.sendText).not.toHaveBeenCalled();

    f.pane.state = "idle";
    const valid = await f.broker.propose(origin, send);
    expect(valid.targetAgentMode).toMatch(/Codex.*tmux/u);
    expect(await f.desktop(valid)).toMatchObject({ status: "executed", resultRef: send.target.id });
    expect(f.terminal.sendText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "host" }), "%1", send.params.text, 12, { mark: true });
  });

  it("reports a blocked voice send as rejected before dispatching terminal input", async () => {
    const guard = vi.fn(async () => { throw new CodexCloudInputBlockedError("reconnecting"); });
    const f = await fixture(guard);
    const proposal = await f.broker.propose(origin, send);
    expect(await f.desktop(proposal)).toMatchObject({ status: "rejected", reason: "execution_rejected" });
    expect(guard).toHaveBeenCalledExactlyOnceWith(send.target.id, expect.any(Function), { submitted: expect.any(Function) });
    expect(f.terminal.sendText).not.toHaveBeenCalled();
  });

  it.each(["sent", "copy_mode"] as const)("counts a voice submission only after successful delivery (%s)", async (outcome) => {
    const checked = vi.fn();
    const f = await fixture(async (id, write, options) => {
      const result = await write();
      checked(id, options?.submitted?.(result));
      return result;
    });
    f.terminal.sendText.mockResolvedValueOnce(outcome);
    const proposal = await f.broker.propose(origin, send);
    await f.desktop(proposal);
    expect(checked).toHaveBeenCalledExactlyOnceWith(send.target.id, outcome === "sent");
  });

  it("checks device revocation and app target substitution after the Broker has claimed approval", async () => {
    const f = await fixture();
    const proposal = await f.broker.propose(origin, send);
    f.terminal.panes.mockImplementationOnce(async () => [{ ...f.pane }]).mockImplementationOnce(async () => {
      f.devices.delete("phone");
      return [{ ...f.pane }];
    });
    const pending = f.bridge.request(f.broker, proposal);
    f.bridge.resolveMobile("phone", { id: f.bridge.listMobile("phone")[0].id, ...answer(proposal) });
    expect(await pending).toMatchObject({ status: "rejected", reason: "permission_revoked" });
    expect(f.terminal.sendText).not.toHaveBeenCalled();

    const next = await f.broker.propose(origin, send);
    f.terminal.panes.mockImplementationOnce(async () => [{ ...f.pane }]).mockImplementationOnce(async () => {
      f.snapshot.hosts[0].sessions[0].tmuxPane = "%9";
      return [{ ...f.pane }];
    });
    expect(await f.desktop(next)).toMatchObject({ status: "rejected", reason: "target_changed" });
    expect(f.terminal.sendText).not.toHaveBeenCalled();
  });

  it("uses the Bot's durable queue and refuses generic sends while a question is waiting", async () => {
    const f = await fixture();
    const intent: ActionIntent = { action: "send_to_bot", target: { kind: "bot", id: f.conversation.id }, params: { text: "Continue the work afterwards" } };
    const existing = f.bots.messages(f.conversation.id);
    const { id } = f.begin();
    f.executions.transition(id, "running", { agent: "codex", pendingInstruction: "current turn" });
    expect(await f.adapters.preview(intent, origin.sessionId)).toMatchObject({ busy: true, queueHint: expect.stringContaining("队列") });
    const proposal = await f.broker.propose(origin, intent);
    const receipt = await f.desktop(proposal);
    expect(receipt).toMatchObject({ status: "executed", resultRef: expect.stringMatching(/^bot-queue:/u) });
    expect(f.messageQueue.list(f.conversation.id)).toEqual([expect.objectContaining({
      text: intent.params.text, targetExecutionId: id, clientMessageId: proposal.idempotencyKey, state: "queued",
    })]);
    expect(f.bots.messages(f.conversation.id)).toEqual(existing);

    f.executions.transition(id, "waiting_user", { waitingFor: "question", question: "Which branch?" });
    const blocked = await f.broker.propose(origin, intent);
    expect(await f.desktop(blocked)).toMatchObject({ status: "rejected", reason: "execution_rejected" });
    expect(f.bots.messages(f.conversation.id)).toEqual(existing);
  });

  it("binds replies to the specific pending question, rejects replacement and secret questions", async () => {
    const f = await fixture();
    const { id, reply } = f.ask();
    const first = await f.broker.propose(origin, reply);
    f.executions.event(id, "question", { kind: "agent", text: "A replacement question at the same execution ID" });
    expect(await f.desktop(first)).toMatchObject({ status: "rejected", reason: "target_changed" });
    expect(f.routeAnswer).not.toHaveBeenCalled();
    const second = await f.broker.propose(origin, reply);
    expect(await f.desktop(second)).toMatchObject({ status: "executed" });
    expect(f.routeAnswer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: "release", conversationId: f.conversation.id }), id);

    const secret = f.ask();
    f.executions.event(secret.id, "native_question", { questions: [{ id: "password", secret: true }] });
    await expect(f.broker.propose(origin, secret.reply)).rejects.toMatchObject({ code: "target_changed" });
  });

  it("rejects forged or revoked confirmations, and accepts exactly one trusted surface", async () => {
    const f = await fixture();
    const proposal = await f.broker.propose(origin, create);
    await expect(f.broker.approveAndExecute({ ...answer(proposal), sessionId: proposal.sessionId, decision: "approve_once",
      source: "mobile", confirmationId: "model-forged" })).rejects.toMatchObject({ code: "untrusted_approval" });
    let desktopSignal: AbortSignal | undefined;
    const waiting = f.bridge.request(f.broker, proposal, {
      actorId: "window", confirm: (_, signal) => {
        desktopSignal = signal;
        return new Promise((resolve) => signal.addEventListener("abort", () => resolve(answer(proposal, "window")), { once: true }));
      },
    });
    await vi.waitFor(() => expect(desktopSignal).toBeDefined());
    expect(f.bridge.listMobile("other-phone")).toEqual([]);
    const [card] = f.bridge.listMobile("phone");
    expect(card.proposal).toEqual(proposal);
    const input = { id: card.id, ...answer(proposal) };
    for (const [device, payload] of [
      ["other-phone", input], ["phone", { ...input, actorId: "window" }], ["phone", { ...input, proposalId: "elsewhere" }],
      ["phone", { ...input, paramsHash: "a".repeat(64) }], ["phone", { ...input, id: "legacy-approval" }],
    ] as const) expect(() => f.bridge.resolveMobile(device, payload)).toThrow("可信");
    f.devices.delete("phone");
    expect(() => f.bridge.resolveMobile("phone", input)).toThrow("可信");
    expect(await f.tasks.list()).toEqual([]);
    f.devices.add("phone");
    expect(f.bridge.resolveMobile("phone", input)).toEqual({ resolved: true });
    expect(desktopSignal?.aborted).toBe(true);
    expect(() => f.bridge.resolveMobile("phone", input)).toThrow("可信");
    expect(await waiting).toMatchObject({ status: "executed" });
    expect(await f.tasks.list()).toHaveLength(1);
  });
});
