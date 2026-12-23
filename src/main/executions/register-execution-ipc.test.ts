import { tmpdir } from "node:os";
import { parse, resolve, sep } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  defaultCoreSettings,
  executionChannels,
  type AgentRuntimeEvent,
  type ApprovalRecord,
  type ExecutionRecord,
  type ExecutionReport,
} from "../../shared/execution-contracts";
import type { BotRepository } from "../bots/BotRepository";
import { registerBotIpc } from "../bots/register-bot-ipc";
import type { BotSupervisor } from "./BotSupervisor";
import type { ExecutionStore, StoredExecution } from "./ExecutionStore";
import { executionHandlers } from "./register-execution-ipc";

type IpcHandler = (event: Electron.IpcMainInvokeEvent, input: unknown) => unknown;
const registered = vi.hoisted(() => new Map<string, IpcHandler>());
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: IpcHandler) => registered.set(channel, handler),
    removeHandler: (channel: string) => registered.delete(channel),
  },
}));

const channels = executionChannels;
// taskLinks is added separately by main/index.ts.
const { taskLinks: _taskLinks, ...executionHandlerChannels } = channels;
const at = "2026-01-02T03:04:05.000Z";
const target = { hostId: "host", sessionId: "session" };
const createInput = { conversationId: "chat", clientMessageId: "msg", goal: "Inspect logs", targets: [target] };
const execution = {
  id: "run", botId: "bot", conversationId: "chat", hostId: "host", target: "session",
  goal: "Inspect logs", state: "queued", acceptance: [], rounds: 0, maxRounds: 3,
  createdAt: at, updatedAt: at, deadlineAt: at,
} satisfies ExecutionRecord;
const stored: StoredExecution = { ...execution, runtime: { queueOrder: 1, pendingInstruction: "internal" } };
const approval = { id: "approval", executionId: "run", command: "git status", risk: "low", requestedAt: at } satisfies ApprovalRecord;
const runtimeEvents: AgentRuntimeEvent[] = [{ id: "event", executionId: "run", source: "tmux", type: "turn_started", at }];
const events = [{ at, kind: "created", detail: { token: "fixture-only" } }];

let disposeIpc: (() => void) | undefined;
function dispose() {
  disposeIpc?.();
  disposeIpc = undefined;
}
afterEach(dispose);

function fixture() {
  const store = {
    list: vi.fn<ExecutionStore["list"]>().mockReturnValue([stored]),
    approvals: vi.fn<ExecutionStore["approvals"]>().mockReturnValue([{ ...approval, paneSeq: 5 }]),
    settings: vi.fn<ExecutionStore["settings"]>().mockReturnValue(defaultCoreSettings),
    saveSettings: vi.fn<ExecutionStore["saveSettings"]>().mockReturnValue(defaultCoreSettings),
    updateQueuedGoal: vi.fn<ExecutionStore["updateQueuedGoal"]>().mockImplementation((_id, goal) => ({ ...stored, goal })),
    moveQueued: vi.fn<ExecutionStore["moveQueued"]>().mockReturnValue(stored),
    runQueuedNext: vi.fn<ExecutionStore["runQueuedNext"]>().mockReturnValue(stored),
    get: vi.fn<ExecutionStore["get"]>().mockReturnValue(stored),
    events: vi.fn<ExecutionStore["events"]>().mockReturnValue(events),
    runtimeEvents: vi.fn<ExecutionStore["runtimeEvents"]>().mockReturnValue(runtimeEvents),
  };
  const supervisor = {
    createExecutions: vi.fn<BotSupervisor["createExecutions"]>().mockReturnValue([stored]),
    confirmPlan: vi.fn<BotSupervisor["confirmPlan"]>().mockResolvedValue(undefined),
    decideApproval: vi.fn<BotSupervisor["decideApproval"]>().mockResolvedValue(undefined),
    answerNativeQuestion: vi.fn<BotSupervisor["answerNativeQuestion"]>(),
    answerChoice: vi.fn<BotSupervisor["answerChoice"]>().mockResolvedValue(undefined),
    cancel: vi.fn<BotSupervisor["cancel"]>().mockResolvedValue(undefined),
    pause: vi.fn<BotSupervisor["pause"]>(),
    resume: vi.fn<BotSupervisor["resume"]>(),
  };
  const unsubscribeBots = vi.fn();
  const unsubscribeExecutions = vi.fn();
  const mainFrame = {};
  const trustedWebContents = { mainFrame };
  const trustedEvent = { sender: trustedWebContents, senderFrame: mainFrame } as Electron.IpcMainInvokeEvent;
  const extraHandlers = executionHandlers(store as unknown as ExecutionStore, supervisor as unknown as BotSupervisor);
  disposeIpc = registerBotIpc({ onChange: () => unsubscribeBots } as unknown as BotRepository, {
    extraHandlers,
    trustedSender: (event) => event.sender === trustedWebContents,
    subscribeChanges: () => unsubscribeExecutions,
  });

  function invoke(channel: string, input?: unknown, event = trustedEvent): unknown {
    const handler = registered.get(channel);
    if (!handler) throw new Error(`Missing IPC handler for ${channel}`);
    return handler(event, input);
  }
  return { invoke, store, supervisor, extraHandlers, trustedEvent, unsubscribeBots, unsubscribeExecutions };
}

describe("execution IPC registration", () => {
  it("registers all composed execution channels and removes their handlers and subscriptions on disposal", () => {
    const { extraHandlers, unsubscribeBots, unsubscribeExecutions } = fixture();
    expect(Object.keys(extraHandlers).sort()).toEqual(Object.values(executionHandlerChannels).sort());
    for (const channel of Object.values(executionHandlerChannels)) expect(registered.has(channel)).toBe(true);

    dispose();
    expect(registered.size).toBe(0);
    expect(unsubscribeBots).toHaveBeenCalledTimes(1);
    expect(unsubscribeExecutions).toHaveBeenCalledTimes(1);
  });

  it("blocks a subframe and a foreign main frame before dispatching to the store or supervisor", () => {
    const { invoke, store, supervisor, trustedEvent } = fixture();
    const foreignFrame = {};
    const foreignEvent = { sender: { mainFrame: foreignFrame }, senderFrame: foreignFrame } as Electron.IpcMainInvokeEvent;
    const subframe = { ...trustedEvent, senderFrame: {} } as Electron.IpcMainInvokeEvent;
    for (const event of [foreignEvent, subframe]) {
      expect(() => invoke(channels.create, createInput, event)).toThrow("Untrusted Bot request");
      expect(() => invoke(channels.list, { conversationId: "chat" }, event)).toThrow("Untrusted Bot request");
    }
    expect(supervisor.createExecutions).not.toHaveBeenCalled();
    expect(store.list).not.toHaveBeenCalled();
  });

  it("preserves synchronous and asynchronous service errors", async () => {
    const { invoke, store, supervisor } = fixture();
    const storeError = new Error("queue changed");
    const supervisorError = new Error("plan no longer pending");
    store.updateQueuedGoal.mockImplementationOnce(() => { throw storeError; });
    supervisor.confirmPlan.mockRejectedValueOnce(supervisorError);

    await expect(Promise.resolve().then(() => invoke(channels.queueUpdate, { id: "run", goal: "Review" }))).rejects.toBe(storeError);
    await expect(invoke(channels.confirmPlan, "run")).rejects.toBe(supervisorError);
  });
});

describe("execution IPC dispatch", () => {
  it("filters the list and maps stored executions to public records", () => {
    const { invoke, store } = fixture();
    expect(invoke(channels.list, { conversationId: "chat" })).toEqual([execution]);
    expect(invoke(channels.list, { conversationId: 9 })).toEqual([execution]);
    expect(invoke(channels.list)).toEqual([execution]);
    expect(store.list.mock.calls).toEqual([[{ conversationId: "chat" }], [{ conversationId: undefined }], [{ conversationId: undefined }]]);
  });

  it("normalizes native targets and attachments while preserving both tmux request shapes", () => {
    const { invoke, supervisor } = fixture();
    const cwd = resolve(tmpdir(), "execution-ipc-project");
    const native = { ...target, sessionId: "native", transport: "native", provider: "codex", worktree: true };
    const file = { kind: "file", id: "notes", context: "  indented\n" };
    const tmux = { ...target, sessionId: "explicit-tmux", transport: "tmux" };
    const input = {
      ...createInput, botId: "bot", mode: "supervised", taskIds: ["task"],
      targets: [target, tmux, { ...native, cwd: [cwd, "src", ".."].join(sep), label: `  ${"x".repeat(210)}  ` }],
      attachments: [{ ...file, label: " Notes " }],
    };

    expect(invoke(channels.create, input)).toEqual([execution]);
    expect(supervisor.createExecutions).toHaveBeenCalledExactlyOnceWith({
      ...input, targets: [target, tmux, { ...native, cwd, label: "x".repeat(200) }],
      attachments: [{ ...file, label: "Notes" }],
    });
  });

  it("accepts a legacy create request and omits unset or non-array optional fields", () => {
    const { invoke, supervisor } = fixture();
    expect(invoke(channels.create, { ...createInput, taskIds: null })).toEqual([execution]);
    expect(supervisor.createExecutions).toHaveBeenCalledExactlyOnceWith(createInput);
  });

  it.each(["confirmPlan", "cancel", "pause", "resume"] as const)("dispatches %s with the execution ID", async (action) => {
    const { invoke, supervisor } = fixture();
    expect(await invoke(channels[action], "run")).toBeUndefined();
    expect(supervisor[action]).toHaveBeenCalledExactlyOnceWith("run");
  });

  it("forwards an explicit approval preference, with a one-time decision as the default", async () => {
    const { invoke, supervisor } = fixture();
    await invoke(channels.decideApproval, { approvalId: "approval", approve: true, always: true });
    await invoke(channels.decideApproval, { approvalId: "approval", approve: false, always: "true" });
    expect(supervisor.decideApproval.mock.calls).toEqual([
      ["approval", true, "user", undefined, true], ["approval", false, "user", undefined, false],
    ]);
  });

  it("forwards native question responses and ordered choice IDs", async () => {
    const { invoke, supervisor } = fixture();
    const answers = { question: ["first", "second"], skipped: [] };
    invoke(channels.answerNativeQuestion, { executionId: "run", answers });
    await invoke(channels.answerChoice, { executionId: "run", choiceId: "choice", optionIds: ["b", "a"] });
    expect(supervisor.answerNativeQuestion).toHaveBeenCalledExactlyOnceWith("run", answers);
    expect(supervisor.answerChoice).toHaveBeenCalledExactlyOnceWith("run", "choice", ["b", "a"]);
  });

  it("exposes approval records, runtime events, and Bot settings through the same registrar", () => {
    const { invoke, store } = fixture();
    expect(invoke(channels.approvals, "run")).toEqual([approval]);
    expect(invoke(channels.runtimeEvents, "run")).toEqual(runtimeEvents);
    expect(invoke(channels.settingsGet)).toBe(defaultCoreSettings);
    const settings = { preventSleep: false };
    expect(invoke(channels.settingsSave, settings)).toBe(defaultCoreSettings);
    expect(store.approvals).toHaveBeenCalledExactlyOnceWith("run");
    expect(store.runtimeEvents).toHaveBeenCalledExactlyOnceWith("run");
    expect(store.settings).toHaveBeenCalledExactlyOnceWith();
    expect(store.saveSettings).toHaveBeenCalledExactlyOnceWith(settings);
  });

  it("updates, reorders, and promotes queued executions without exposing internal runtime fields", () => {
    const { invoke, store } = fixture();
    expect(invoke(channels.queueUpdate, { id: "run", goal: "New goal" })).toEqual({ ...execution, goal: "New goal" });
    expect(invoke(channels.queueMove, { id: "run", beforeId: "next" })).toEqual(execution);
    expect(invoke(channels.queueMove, { id: "run", beforeId: null })).toEqual(execution);
    expect(invoke(channels.queueMove, { id: "run" })).toEqual(execution);
    expect(invoke(channels.queueRunNext, "run")).toEqual(execution);
    expect(store.updateQueuedGoal).toHaveBeenCalledExactlyOnceWith("run", "New goal");
    expect(store.moveQueued.mock.calls).toEqual([["run", "next"], ["run", undefined], ["run", undefined]]);
    expect(store.runQueuedNext).toHaveBeenCalledExactlyOnceWith("run");
  });

  it("exports redacted audit data as JSON and Markdown", () => {
    const { invoke, store } = fixture();
    const json = invoke(channels.exportReport, { id: "run", format: "json" }) as ExecutionReport;
    expect(json).toMatchObject({ filename: "moshi-run-2026-01-02.json", mimeType: "application/json" });
    expect(JSON.parse(json.content)).toEqual({
      execution, approvals: [approval], runtimeEvents,
      events: [{ at, kind: "created", detail: { token: "[REDACTED]" } }],
    });
    const markdown = invoke(channels.exportReport, { id: "run", format: "markdown" }) as ExecutionReport;
    expect(markdown).toMatchObject({ filename: "moshi-run-2026-01-02.md", mimeType: "text/markdown" });
    expect(markdown.content).toContain("git status");
    expect(markdown.content).toContain("turn_started");
    expect(markdown.content).not.toContain("fixture-only");
    expect(store.events.mock.calls).toEqual([["run"], ["run"]]);
    expect(store.runtimeEvents.mock.calls).toEqual([["run", 2_000], ["run", 2_000]]);
  });
});

describe("execution IPC validation", () => {
  const native = { ...target, transport: "native", provider: "codex", cwd: resolve(tmpdir(), "execution-ipc-project") };
  it.each([
    ["invalid request", null, "无效的请求"],
    ["invalid goal", { ...createInput, goal: 1 }, "无效的目标"],
    ["oversized goal", { ...createInput, goal: "g".repeat(20_001) }, "无效的目标"],
    ["missing targets", { ...createInput, targets: [] }, "请选择 1 到 50 个会话"],
    ["too many targets", { ...createInput, targets: Array(51).fill(target) }, "请选择 1 到 50 个会话"],
    ["invalid session ID", { ...createInput, targets: [{ ...target, sessionId: "" }] }, "无效的 ID"],
    ["oversized task ID", { ...createInput, taskIds: ["x".repeat(301)] }, "无效的 ID"],
    ["invalid transport", { ...createInput, targets: [{ ...target, transport: "ssh" }] }, "无效的 Agent 连接方式"],
    ["invalid native provider", { ...createInput, targets: [{ ...native, provider: "invalid provider" }] }, "无效的原生 Agent 提供方"],
    ["relative directory", { ...createInput, targets: [{ ...native, cwd: "relative" }] }, "无效的原生 Agent 工作目录"],
    ["root directory", { ...createInput, targets: [{ ...native, cwd: parse(native.cwd).root }] }, "不能把磁盘根目录交给 Agent"],
    ["invalid attachment", { ...createInput, attachments: [{}] }, "无效的关联内容"],
    ["invalid mode", { ...createInput, mode: "invalid" }, "无效的执行模式"],
  ])("rejects %s before creating an execution", (_name, input, error) => {
    const { invoke, supervisor } = fixture();
    expect(() => invoke(channels.create, input)).toThrow(error);
    expect(supervisor.createExecutions).not.toHaveBeenCalled();
  });

  it("rejects malformed approvals, answers, choices, and queue edits before dispatch", () => {
    const { invoke, store, supervisor } = fixture();
    expect(() => invoke(channels.decideApproval, { approvalId: "approval", approve: "yes" })).toThrow("无效的审批结果");
    expect(() => invoke(channels.answerNativeQuestion, { executionId: "run", answers: [] })).toThrow("无效的请求");
    for (const answer of ["plain text", Array(21).fill("answer"), [1], ["x".repeat(2_001)]]) {
      expect(() => invoke(channels.answerNativeQuestion, { executionId: "run", answers: { question: answer } })).toThrow("无效的问题答案");
    }
    for (const optionIds of ["plain text", Array(21).fill("option")]) {
      expect(() => invoke(channels.answerChoice, { executionId: "run", choiceId: "choice", optionIds })).toThrow("无效的选项");
    }
    expect(() => invoke(channels.answerChoice, { executionId: "run", choiceId: "choice", optionIds: [7] })).toThrow("无效的 ID");
    expect(() => invoke(channels.queueUpdate, { id: "run", goal: null })).toThrow("无效的任务内容");
    expect(() => invoke(channels.queueMove, { id: "run", beforeId: "" })).toThrow("无效的 ID");
    expect(supervisor.decideApproval).not.toHaveBeenCalled();
    expect(supervisor.answerNativeQuestion).not.toHaveBeenCalled();
    expect(supervisor.answerChoice).not.toHaveBeenCalled();
    expect(store.updateQueuedGoal).not.toHaveBeenCalled();
    expect(store.moveQueued).not.toHaveBeenCalled();
  });

  it("rejects exports with a missing execution or unsupported format before reading audit data", () => {
    const { invoke, store } = fixture();
    store.get.mockReturnValueOnce(undefined);
    expect(() => invoke(channels.exportReport, { id: "missing", format: "json" })).toThrow("执行记录不存在");
    expect(() => invoke(channels.exportReport, { id: "run", format: "text" })).toThrow("无效的导出格式");
    expect(store.events).not.toHaveBeenCalled();
    expect(store.runtimeEvents).not.toHaveBeenCalled();
    expect(store.approvals).not.toHaveBeenCalled();
  });
});
