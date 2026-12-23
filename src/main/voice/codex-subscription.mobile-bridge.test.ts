import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodexRpc } from "./codex-rpc";
import { CodexSubscription } from "./codex-subscription";

const threadId = "independent-voice-thread";
const offer = "v=0\r\no=offer\r\n";
const answer = "v=0\r\no=answer\r\n";
const roots: string[] = [];
const clients: CodexSubscription[] = [];

class FakeCodexRpc extends EventEmitter {
  account: unknown = { type: "chatgpt", planType: "plus" };
  sandbox = "readOnly";
  handleRequest?: (method: string, params: any) => Promise<unknown>;
  onCall?: (method: string, params: any) => Promise<unknown> | unknown;
  baselineNotifications = 0;
  baseListeners = 0;
  hold = async <T>(work: () => Promise<T>): Promise<T> => work();
  ready = vi.fn(async () => undefined);
  dispose = vi.fn(() => this.removeAllListeners());
  reset = vi.fn((_force = false) => { this.emit("disconnected", new Error("temporary connection released")); });
  call = vi.fn(async (method: string, params: any, _timeout?: number): Promise<any> => {
    if (this.onCall) {
      const result = await this.onCall(method, params);
      if (result !== undefined) return result;
    }
    if (method === "account/read") return { account: this.account };
    if (method === "config/read") return { config: { mcp_servers: { github: { enabled: true }, "custom.server": { enabled: true } } } };
    if (method === "model/list") return { data: [{ model: "available-model", isDefault: true, defaultReasoningEffort: "medium" }], nextCursor: null };
    if (method === "thread/start") return { thread: { id: threadId }, sandbox: { type: this.sandbox } };
    if (method === "turn/start") return { turn: { id: "turn-1" } };
    return {};
  });

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.emit("notification", method, { threadId, ...params });
  }
}

async function fixture(approve?: (request: { kind: string; detail: string }, signal?: AbortSignal) => Promise<boolean>) {
  const root = await mkdtemp(join(tmpdir(), "moshi-subscription-test-"));
  roots.push(root);
  const rpc = new FakeCodexRpc();
  const subscription = new CodexSubscription(root, rpc as unknown as CodexRpc, approve);
  rpc.baselineNotifications = rpc.listenerCount("notification");
  clients.push(subscription);
  const runTool = vi.fn(async (_name: string): Promise<Record<string, unknown>> => ({ path: "main.ts", text: "export const value = 1;" }));
  const input = {
    instructions: "Discuss this selected project with read-only tools.",
    tools: [{ name: "read_file", description: "Read a selected project file", parameters: { type: "object", properties: { path: { type: "string" } } } }],
    runTool,
  };
  return { root, rpc, subscription, input, runTool };
}

function completeChat(rpc: FakeCodexRpc, text = "入口位于 main.ts。") {
  rpc.notify("item/completed", { item: { id: "answer-1", type: "agentMessage", phase: "final_answer", text } });
  rpc.notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
}

afterEach(async () => {
  for (const client of clients.splice(0)) client.dispose();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("Codex subscription discussion isolation", () => {
  it("keeps a native agent turn open while tool activity continues past ten minutes", async () => {
    const { root, rpc, subscription, input } = await fixture();
    rpc.sandbox = "workspaceWrite";
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    rpc.onCall = (method) => { if (method === "turn/start") markStarted(); };
    vi.useFakeTimers();
    try {
      const pending = subscription.chat({ ...input, text: "完成项目任务", nativeTools: true, cwd: root }, new AbortController().signal);
      await started;
      await vi.advanceTimersByTimeAsync(25 * 60_000);
      rpc.notify("item/started", { item: { id: "command-1", type: "commandExecution", command: "npm test" } });
      await vi.advanceTimersByTimeAsync(25 * 60_000);
      completeChat(rpc, "已完成项目任务。");
      await expect(pending).resolves.toBe("已完成项目任务。");
    } finally { vi.useRealTimers(); }
  });

  it("lists Codex models with their effort choices and starts the selected model", async () => {
    const { rpc, subscription, input } = await fixture();
    rpc.onCall = (method) => {
      if (method === "config/read") return { config: { model: "gpt-6-luna", mcp_servers: {} } };
      if (method === "model/list") return { data: [
        { model: "gpt-6-sol", displayName: "GPT-6 Sol", isDefault: true, defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }] },
        { model: "gpt-6-luna", displayName: "GPT-6 Luna", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }] },
      ], nextCursor: null };
      if (method === "turn/start") completeChat(rpc);
    };
    expect(await subscription.models()).toEqual({ currentModel: "gpt-6-luna", models: [
      { model: "gpt-6-sol", displayName: "GPT-6 Sol", isDefault: true, defaultReasoningEffort: "medium", supportedReasoningEfforts: ["medium", "high"] },
      { model: "gpt-6-luna", displayName: "GPT-6 Luna", isDefault: false, supportedReasoningEfforts: ["low", "medium"] },
    ] });
    await subscription.chat({ ...input, model: "gpt-6-luna", reasoningEffort: "low", text: "检查文件" }, new AbortController().signal);
    const start = rpc.call.mock.calls.find(([method]) => method === "thread/start")![1];
    expect(start.model).toBe("gpt-6-luna");
    expect(start.config.model_reasoning_effort).toBe("low");
    rpc.call.mockClear();
    await expect(subscription.chat({ ...input, model: "unknown-model", text: "检查文件" }, new AbortController().signal)).rejects.toThrow("不包含");
    expect(rpc.call.mock.calls.some(([method]) => method === "thread/start")).toBe(false);
  });

  it("replaces an unsupported configured model with the current account's reported default", async () => {
    const { rpc, subscription, input } = await fixture();
    rpc.onCall = (method) => {
      if (method === "config/read") return { config: { model: "gpt-6-sol", model_reasoning_effort: "ultra", mcp_servers: {} } };
      if (method === "model/list") return { data: [{ model: "account-default", isDefault: true, defaultReasoningEffort: "high" }], nextCursor: null };
      if (method === "turn/start") completeChat(rpc, "结论已整理。");
    };
    await expect(subscription.chat({ ...input, text: "整理结论" }, new AbortController().signal)).resolves.toBe("结论已整理。");
    const start = rpc.call.mock.calls.find(([method]) => method === "thread/start")![1];
    expect(start.model).toBe("account-default");
    expect(start.config.model_reasoning_effort).toBe("high");
  });

  it("uses the requested effort only when the chosen Codex model supports it", async () => {
    const { rpc, subscription, input } = await fixture();
    rpc.onCall = (method) => {
      if (method === "model/list") return { data: [{ model: "available-model", isDefault: true, defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] }], nextCursor: null };
      if (method === "turn/start") completeChat(rpc);
    };
    await subscription.chat({ ...input, text: "检查文件", reasoningEffort: "high" }, new AbortController().signal);
    expect(rpc.call.mock.calls.find(([method]) => method === "thread/start")![1].config.model_reasoning_effort).toBe("high");
    rpc.call.mockClear();
    await expect(subscription.chat({ ...input, text: "检查文件", reasoningEffort: "ultra" }, new AbortController().signal)).rejects.toThrow("不支持");
    expect(rpc.call.mock.calls.some(([method]) => method === "thread/start")).toBe(false);
  });

  it("finds a configured supported model on subsequent catalog pages and fails on an empty catalog", async () => {
    const { rpc, subscription, input } = await fixture();
    rpc.onCall = (method, params) => {
      if (method === "config/read") return { config: { model: "chosen", mcp_servers: {} } };
      if (method === "model/list") return params.cursor ? { data: [{ model: "chosen" }], nextCursor: null }
        : { data: [{ model: "default", isDefault: true }], nextCursor: "page2" };
      if (method === "turn/start") completeChat(rpc);
    };
    await subscription.chat({ ...input, text: "Hello" }, new AbortController().signal);
    expect(rpc.call.mock.calls.find(([method]) => method === "thread/start")![1].model).toBe("chosen");
    rpc.call.mockClear();
    rpc.onCall = (method) => method === "model/list" ? { data: [], nextCursor: null } : undefined;
    await expect(subscription.chat({ ...input, text: "Hello" }, new AbortController().signal)).rejects.toThrow("没有可用");
    expect(rpc.call.mock.calls.some(([method]) => method === "thread/start")).toBe(false);
  });

  it("disables every effective MCP server and creates a separate read-only thread", async () => {
    const { root, rpc, subscription, input } = await fixture();
    rpc.onCall = (method) => { if (method === "turn/start") completeChat(rpc); };
    await expect(subscription.chat({ ...input, text: "Explain this file" }, new AbortController().signal)).resolves.toBe("入口位于 main.ts。");
    expect(rpc.call).toHaveBeenCalledWith("config/read", { includeLayers: false, cwd: join(root, "voice-runtime") });
    const start = rpc.call.mock.calls.find(([method]) => method === "thread/start")?.[1];
    expect(start).toMatchObject({
      ephemeral: true, modelProvider: "openai", sandbox: "read-only", approvalPolicy: "never",
      environments: [], selectedCapabilityRoots: [], runtimeWorkspaceRoots: [],
      developerInstructions: input.instructions,
      dynamicTools: [{ type: "function", name: "read_file", inputSchema: input.tools[0].parameters }],
      config: {
        mcp_servers: { github: { enabled: false }, "custom.server": { enabled: false } },
        "features.apps": false, "features.plugins": false, "features.hooks": false,
        "features.shell_tool": false, "features.unified_exec": false,
        "features.multi_agent": false, "features.multi_agent_v2": false,
        "skills.include_instructions": false, web_search: "disabled",
      },
    });
    expect(rpc.call.mock.calls.some(([method]) => method === "thread/resume" || method === "thread/fork")).toBe(false);
    expect(rpc.call).toHaveBeenCalledWith("thread/unsubscribe", { threadId }, 5000);
  });

  it("uses native Codex tools in a local project and sends approval requests to the host", async () => {
    const approve = vi.fn(async () => true);
    const { root, rpc, subscription, input } = await fixture(approve);
    const decisions: unknown[] = [];
    rpc.sandbox = "workspaceWrite";
    rpc.onCall = async (method) => {
      if (method !== "turn/start") return;
      decisions.push(await rpc.handleRequest!("item/commandExecution/requestApproval", {
        threadId, itemId: "command-1", command: "git status --short", cwd: root, reason: "检查工作区", availableDecisions: ["accept", "decline"],
      }));
      decisions.push(await rpc.handleRequest!("item/fileChange/requestApproval", { threadId, itemId: "edit-1", reason: "修改文件" }));
      completeChat(rpc, "已完成项目检查。");
    };
    await expect(subscription.chat({ ...input, nativeTools: true, cwd: root, text: "检查项目" }, new AbortController().signal)).resolves.toBe("已完成项目检查。");
    const start = rpc.call.mock.calls.find(([method]) => method === "thread/start")![1];
    expect(start).toMatchObject({ cwd: root, sandbox: "workspace-write", approvalPolicy: "on-request", runtimeWorkspaceRoots: [root] });
    expect(start.config.mcp_servers).toEqual({ github: { enabled: false }, "custom.server": { enabled: false } });
    expect(start.config["features.shell_tool"]).toBeUndefined();
    expect(decisions).toEqual([{ decision: "accept" }, { decision: "accept" }]);
    expect(approve).toHaveBeenCalledTimes(2);
  });

  it("passes cancellation to a pending native approval and declines a late positive answer", async () => {
    const approve = vi.fn(async (_request: unknown, signal?: AbortSignal) => new Promise<boolean>((resolve) => {
      signal!.addEventListener("abort", () => resolve(true), { once: true });
    }));
    const { root, rpc, subscription, input } = await fixture(approve); rpc.sandbox = "workspaceWrite";
    const controller = new AbortController(); let decision!: Promise<unknown>;
    rpc.onCall = (method) => {
      if (method === "turn/start") decision = rpc.handleRequest!("item/commandExecution/requestApproval", { threadId, command: "fixture-only" });
    };
    const chat = subscription.chat({ ...input, nativeTools: true, cwd: root, text: "fixture" }, controller.signal);
    const failure = expect(chat).rejects.toThrow();
    await vi.waitFor(() => expect(approve).toHaveBeenCalled());
    expect(approve.mock.calls[0]![1]).toBe(controller.signal);
    controller.abort(); await failure;
    expect(await decision).toEqual({ decision: "decline" });
  });

  it("finishes when Codex reports a final answer followed by an idle thread", async () => {
    const { rpc, subscription, input } = await fixture();
    rpc.sandbox = "workspaceWrite";
    rpc.onCall = (method) => {
      if (method !== "turn/start") return;
      rpc.notify("turn/started", { turn: { id: "turn-1" } });
      rpc.notify("item/completed", { item: { id: "progress", type: "agentMessage", phase: "commentary", text: "正在读文件" } });
      rpc.notify("item/completed", { item: { id: "answer", type: "agentMessage", phase: "final_answer", text: "已读取项目文件。" } });
      rpc.notify("thread/status/changed", { status: { type: "idle" } });
    };
    await expect(subscription.chat({ ...input, nativeTools: true, cwd: tmpdir(), text: "读取项目" }, new AbortController().signal)).resolves.toBe("已读取项目文件。");
  });

  it("fails closed and releases the thread when read-only permissions were not applied", async () => {
    const { rpc, subscription, input } = await fixture();
    rpc.sandbox = "workspaceWrite";
    await expect(subscription.chat({ ...input, text: "Hello" }, new AbortController().signal)).rejects.toThrow("只读");
    expect(rpc.call).toHaveBeenCalledWith("thread/unsubscribe", { threadId }, 5000);
    expect(rpc.call.mock.calls.some(([method]) => method === "turn/start")).toBe(false);
  });

  it("does not start a thread if effective MCP configuration cannot be read", async () => {
    const { rpc, subscription, input } = await fixture();
    rpc.onCall = (method) => { if (method === "config/read") throw new Error("configuration unavailable"); };
    await expect(subscription.chat({ ...input, text: "Hello" }, new AbortController().signal)).rejects.toThrow("configuration unavailable");
    expect(rpc.call.mock.calls.some(([method]) => method === "thread/start")).toBe(false);
  });

  it.each([null, { type: "apiKey" }])("rejects a non-subscription account (%j)", async (account) => {
    const { rpc, subscription, input } = await fixture();
    rpc.account = account;
    await expect(subscription.chat({ ...input, text: "Hello" }, new AbortController().signal)).rejects.toThrow("登录 ChatGPT");
    expect(rpc.call.mock.calls.some(([method]) => method === "thread/start")).toBe(false);
  });

  it("routes project reads, refuses other tools, and collects only this thread's completed messages", async () => {
    const { rpc, subscription, input, runTool } = await fixture();
    const outputs: any[] = [];
    rpc.onCall = async (method) => {
      if (method !== "turn/start") return;
      outputs.push(await rpc.handleRequest!("item/tool/call", { threadId, tool: "read_file", arguments: { path: "main.ts" } }));
      outputs.push(await rpc.handleRequest!("item/tool/call", { threadId, tool: "exec_command", arguments: { cmd: "touch unwanted" } }));
      outputs.push(await rpc.handleRequest!("item/tool/call", { threadId, tool: "read_file", arguments: [] }));
      outputs.push(await rpc.handleRequest!("item/tool/call", { threadId: "another-thread", tool: "read_file", arguments: { path: "other.ts" } }));
      await expect(rpc.handleRequest!("item/commandExecution/requestApproval", { threadId })).rejects.toThrow("只读工具");
      rpc.notify("item/completed", { threadId: "another-thread", item: { id: "other", type: "agentMessage", text: "Unrelated answer" } });
      rpc.notify("item/completed", { item: { id: "draft", type: "agentMessage", phase: "commentary", text: "draft" } });
      completeChat(rpc);
    };
    await expect(subscription.chat({ ...input, text: "Explain main.ts" }, new AbortController().signal)).resolves.toBe("入口位于 main.ts。");
    expect(runTool).toHaveBeenCalledExactlyOnceWith("read_file", { path: "main.ts" });
    expect(outputs[0]).toEqual({ success: true, contentItems: [{ type: "inputText", text: JSON.stringify({ path: "main.ts", text: "export const value = 1;" }) }] });
    expect(outputs.slice(1).every((result) => result.success === false)).toBe(true);
    expect(rpc.listenerCount("notification")).toBe(rpc.baselineNotifications);
    await expect(rpc.handleRequest!("item/tool/call", { threadId, tool: "read_file", arguments: { path: "main.ts" } })).resolves.toMatchObject({ success: false });
  });

  it("interrupts and releases a cancelled text turn", async () => {
    const { rpc, subscription, input } = await fixture();
    const controller = new AbortController();
    const pending = subscription.chat({ ...input, text: "Explain main.ts" }, controller.signal);
    const assertion = expect(pending).rejects.toThrow("cancelled by user");
    await vi.waitFor(() => expect(rpc.call).toHaveBeenCalledWith("turn/start", expect.anything()));
    controller.abort(new Error("cancelled by user"));
    await assertion;
    expect(rpc.call).toHaveBeenCalledWith("turn/interrupt", { threadId, turnId: "turn-1" }, 5000);
    expect(rpc.call).toHaveBeenCalledWith("thread/unsubscribe", { threadId }, 5000);
    expect(rpc.listenerCount("notification")).toBe(rpc.baselineNotifications);
  });

  it("releases the thread after a failed text turn", async () => {
    const { rpc, subscription, input } = await fixture();
    rpc.onCall = (method) => { if (method === "turn/start") rpc.notify("turn/completed", { turn: { id: "turn-1", status: "failed", error: { message: "usage exhausted" } } }); };
    await expect(subscription.chat({ ...input, text: "Hello" }, new AbortController().signal)).rejects.toThrow("usage exhausted");
    expect(rpc.call).toHaveBeenCalledWith("thread/unsubscribe", { threadId }, 5000);
    expect(rpc.listenerCount("disconnected")).toBe(0);
  });
});

describe("Codex subscription realtime bridge", () => {
  it("lets an active voice thread read its linked terminal and project, while refusing unrelated tools", async () => {
    const { rpc, subscription, input, runTool } = await fixture();
    const onEvent = vi.fn();
    const onProgress = vi.fn();
    runTool.mockImplementation(async (name: string) => name === "read_terminal"
      ? { available: true, terminalSnapshot: "tests passed", sessionRuntimeState: "completed" }
      : { path: "main.ts", text: "export const value = 1;" });
    rpc.onCall = (method) => { if (method === "thread/realtime/start") rpc.notify("thread/realtime/sdp", { sdp: answer }); };
    await subscription.live({ ...input, tools: [...input.tools, { name: "read_terminal", description: "Read the linked terminal", parameters: { type: "object", properties: {} } }], sdp: offer, initialItems: [], onEvent, onProgress }, new AbortController().signal);
    const terminal = await rpc.handleRequest!("item/tool/call", { threadId, tool: "read_terminal", arguments: {} });
    expect(terminal).toEqual({ success: true, contentItems: [{ type: "inputText", text: JSON.stringify({ available: true, terminalSnapshot: "tests passed", sessionRuntimeState: "completed" }) }] });
    expect(runTool).toHaveBeenCalledWith("read_terminal", {});
    expect(onProgress).toHaveBeenCalledWith("正在读取终端最新输出");
    await expect(rpc.handleRequest!("item/tool/call", { threadId, tool: "read_file", arguments: { path: "main.ts" } })).resolves.toMatchObject({ success: true });
    await expect(rpc.handleRequest!("item/tool/call", { threadId, tool: "exec_command", arguments: { cmd: "touch unwanted" } })).resolves.toMatchObject({ success: false });
    await subscription.stop(threadId);
    await expect(rpc.handleRequest!("item/tool/call", { threadId, tool: "read_terminal", arguments: {} })).resolves.toMatchObject({ success: false });
  });

  it("shows both sides from the flat events emitted by Codex 0.154 and replaces final text", async () => {
    const { rpc, subscription, input } = await fixture();
    const onEvent = vi.fn();
    rpc.onCall = (method) => { if (method === "thread/realtime/start") rpc.notify("thread/realtime/sdp", { sdp: answer }); };
    await subscription.live({ ...input, sdp: offer, voice: "juniper", initialItems: [], onEvent }, new AbortController().signal);
    const start = rpc.call.mock.calls.find(([method]) => method === "thread/realtime/start")?.[1];
    expect(start.voice).toBe("juniper");
    rpc.notify("thread/realtime/transcript/delta", { role: "user", delta: "你好" });
    rpc.notify("thread/realtime/transcript/delta", { role: "user", delta: ",测试字幕" });
    rpc.notify("thread/realtime/transcript/delta", { role: "assistant", delta: "字幕连接" });
    rpc.notify("thread/realtime/transcript/done", { role: "user", text: "你好，测试字幕。" });
    rpc.notify("thread/realtime/transcript/delta", { role: "assistant", delta: "正常。" });
    rpc.notify("thread/realtime/transcript/done", { role: "assistant", text: "字幕连接正常。" });
    // Canonical mirrors must not produce a second copy of the same exchange.
    rpc.notify("thread/realtime/item/completed", { item: { id: "mirror", type: "transcriptSegment", role: "assistant", text: "字幕连接正常。" } });
    rpc.notify("thread/realtime/transcript/delta", { threadId: "another-thread", role: "assistant", delta: "unrelated" });
    rpc.notify("thread/realtime/transcript/delta", { role: "user", delta: "下一句" });
    const events = onEvent.mock.calls.map(([event]) => event).filter((event) => event.type === "transcript");
    expect(events.map((event) => event.text)).toEqual(["你好", "你好,测试字幕", "字幕连接", "你好，测试字幕。", "字幕连接正常。", "字幕连接正常。", "下一句"]);
    expect(events[0].itemId).toBe(events[3].itemId);
    expect(events[2].itemId).toBe(events[5].itemId);
    expect(events[6].itemId).not.toBe(events[0].itemId);
    const renderedById = new Map(events.map((event) => [event.itemId, event.text]));
    expect([...renderedById.values()]).toEqual(["你好，测试字幕。", "字幕连接正常。", "下一句"]);
    await subscription.stop(threadId);
  });

  it("accepts completed-only flat transcripts and ignores malformed roles", async () => {
    const { rpc, subscription, input } = await fixture();
    const onEvent = vi.fn();
    rpc.onCall = (method) => { if (method === "thread/realtime/start") rpc.notify("thread/realtime/sdp", { sdp: answer }); };
    await subscription.live({ ...input, sdp: offer, initialItems: [], onEvent }, new AbortController().signal);
    rpc.notify("thread/realtime/transcript/delta", { role: "tool", delta: "not dialogue" });
    rpc.notify("thread/realtime/transcript/done", { role: "user", text: "问题" });
    rpc.notify("thread/realtime/transcript/done", { role: "assistant", text: "回答" });
    expect(onEvent.mock.calls.map(([event]) => event).filter((event) => event.type === "transcript")).toEqual([
      { type: "transcript", itemId: expect.any(String), role: "user", text: "问题" },
      { type: "transcript", itemId: expect.any(String), role: "assistant", text: "回答" },
    ]);
    await subscription.stop(threadId);
  });

  it("uses the V1 voice catalog for V3 and rejects an invalid catalog default", async () => {
    const { rpc, subscription } = await fixture();
    rpc.onCall = (method) => method === "thread/realtime/listVoices" ? { voices: { v1: ["cove", "juniper", null], v2: ["marin"], defaultV1: "cove", defaultV2: "marin" } } : undefined;
    await expect(subscription.voices()).resolves.toEqual({ options: ["cove", "juniper"], defaultVoice: "cove" });
    rpc.onCall = (method) => method === "thread/realtime/listVoices" ? { voices: { v1: ["cove"], defaultV1: "not-present" } } : undefined;
    await expect(subscription.voices()).rejects.toThrow("音色");
  });

  it("uses V3 automatic handoffs without a model override and replaces canonical transcript items", async () => {
    const { rpc, subscription, input } = await fixture();
    const onEvent = vi.fn();
    rpc.onCall = (method) => {
      if (method === "thread/realtime/start") {
        // The server can notify before acknowledging the start RPC.
        rpc.notify("thread/realtime/started", { version: "v3" });
        rpc.notify("thread/realtime/sdp", { sdp: answer });
      }
    };
    const initialItems = [{ role: "user", text: "Explain my current session" }];
    await expect(subscription.live({ ...input, sdp: offer, initialItems, onEvent }, new AbortController().signal)).resolves.toEqual({ threadId, sdp: answer });
    const start = rpc.call.mock.calls.find(([method]) => method === "thread/realtime/start")?.[1];
    expect(start).toMatchObject({ threadId, version: "v3", outputModality: "audio", transport: { type: "webrtc", sdp: offer }, includeStartupContext: false, clientManagedHandoffs: false, initialItems });
    expect(start).not.toHaveProperty("model");
    expect(onEvent).toHaveBeenCalledWith({ type: "started" });
    rpc.notify("thread/realtime/item/started", { item: { type: "transcriptSegment", id: "speech-1", realtimeSessionId: "live-1", role: "assistant", text: "" } });
    rpc.notify("thread/realtime/item/transcript/delta", { itemId: "speech-1", delta: "你好" });
    rpc.notify("thread/realtime/item/transcript/delta", { itemId: "speech-1", delta: "，看这里。" });
    rpc.notify("thread/realtime/item/completed", { item: { type: "transcriptSegment", id: "speech-1", realtimeSessionId: "live-1", role: "assistant", text: "你好，看这里。" } });
    rpc.notify("thread/realtime/transcript/delta", { role: "assistant", delta: "你好，看这里。" });
    rpc.notify("thread/realtime/item/transcript/delta", { threadId: "another-thread", itemId: "speech-1", delta: "foreign text" });
    const transcriptEvents = onEvent.mock.calls.map(([event]) => event).filter((event) => event.type === "transcript");
    expect(transcriptEvents.map((event) => event.text)).toEqual(["", "你好", "你好，看这里。", "你好，看这里。"]);
    expect(new Set(transcriptEvents.map((event) => event.itemId))).toEqual(new Set(["speech-1"]));
    const renderedById = new Map(transcriptEvents.map((event) => [event.itemId, event.text]));
    expect([...renderedById.values()]).toEqual(["你好，看这里。"]);
    await subscription.text(threadId, "继续解释");
    expect(rpc.call).toHaveBeenCalledWith("turn/start", { threadId, environments: [], input: [{ type: "text", text: "继续解释", text_elements: [] }] }, 90_000);
    expect(rpc.call.mock.calls.some(([method]) => method === "thread/realtime/appendText")).toBe(false);
    rpc.notify("turn/started", { turn: { id: "active-research" } });
    expect(onEvent).toHaveBeenCalledWith({ type: "turn-started" });
    await subscription.text(threadId, "再看看负数");
    expect(rpc.call).toHaveBeenCalledWith("turn/steer", { threadId, expectedTurnId: "active-research", input: [{ type: "text", text: "再看看负数", text_elements: [] }] }, 90_000);
    rpc.notify("turn/completed", { turn: { id: "active-research", status: "completed" } });
    expect(onEvent).toHaveBeenCalledWith({ type: "turn-completed" });
    await subscription.speak(threadId, "你好，我们一起聊聊这个项目吧。");
    expect(rpc.call).toHaveBeenCalledWith("thread/realtime/appendSpeech", { threadId, text: "你好，我们一起聊聊这个项目吧。" });
    await subscription.stop(threadId);
    expect(rpc.call).toHaveBeenCalledWith("thread/realtime/stop", { threadId }, 5000);
    expect(rpc.call).toHaveBeenCalledWith("thread/unsubscribe", { threadId }, 5000);
    expect(rpc.listenerCount("notification")).toBe(rpc.baselineNotifications);
    await expect(subscription.text(threadId, "结束后发送")).rejects.toThrow("已结束");
    await expect(subscription.speak(threadId, "结束后朗读")).rejects.toThrow("已结束");
  });

  it.each(["abort", "error", "invalid-sdp"])("stops and releases a realtime handshake after %s", async (failure) => {
    const { rpc, subscription, input } = await fixture();
    const controller = new AbortController();
    const onEvent = vi.fn();
    const pending = subscription.live({ ...input, sdp: offer, initialItems: [], onEvent }, controller.signal);
    const assertion = expect(pending).rejects.toThrow();
    await vi.waitFor(() => expect(rpc.call).toHaveBeenCalledWith("thread/realtime/start", expect.anything(), 50000));
    if (failure === "abort") controller.abort(new Error("cancelled"));
    else if (failure === "error") rpc.notify("thread/realtime/error", { message: "subscription voice is unavailable" });
    else rpc.notify("thread/realtime/sdp", { sdp: "not an SDP answer" });
    await assertion;
    expect(rpc.call).toHaveBeenCalledWith("thread/realtime/stop", { threadId }, 5000);
    expect(rpc.call).toHaveBeenCalledWith("thread/unsubscribe", { threadId }, 5000);
    expect(rpc.listenerCount("notification")).toBe(rpc.baselineNotifications);
    expect(rpc.listenerCount("disconnected")).toBe(0);
  });

  it("interrupts automatic project research before releasing a stopped voice thread", async () => {
    const { rpc, subscription, input } = await fixture();
    rpc.onCall = (method) => { if (method === "thread/realtime/start") rpc.notify("thread/realtime/sdp", { sdp: answer }); };
    await subscription.live({ ...input, sdp: offer, initialItems: [], onEvent: vi.fn() }, new AbortController().signal);
    rpc.notify("turn/started", { turn: { id: "research-turn" } });
    await subscription.stop(threadId);
    expect(rpc.call).toHaveBeenCalledWith("turn/interrupt", { threadId, turnId: "research-turn" }, 5000);
    expect(rpc.call).toHaveBeenCalledWith("thread/unsubscribe", { threadId }, 5000);
    expect(rpc.reset).toHaveBeenCalled();
    expect(rpc.listenerCount("notification")).toBe(rpc.baselineNotifications);
  });

  it("forces its owned process to stop when the remote voice stop fails", async () => {
    const { rpc, subscription, input } = await fixture();
    rpc.onCall = (method) => { if (method === "thread/realtime/start") rpc.notify("thread/realtime/sdp", { sdp: answer }); };
    const onEvent = vi.fn();
    await subscription.live({ ...input, sdp: offer, initialItems: [], onEvent }, new AbortController().signal);
    rpc.onCall = (method) => { if (method === "thread/realtime/stop") throw new Error("stop request timed out"); };
    await expect(subscription.stop(threadId)).rejects.toThrow("stop request timed out");
    expect(rpc.reset).toHaveBeenCalledWith(true);
    expect(rpc.call).toHaveBeenCalledWith("thread/unsubscribe", { threadId }, 5000);
    expect(rpc.listenerCount("notification")).toBe(rpc.baselineNotifications);
    expect(rpc.listenerCount("disconnected")).toBe(0);
    await expect(subscription.text(threadId, "late text")).rejects.toThrow("已结束");
  });
});
