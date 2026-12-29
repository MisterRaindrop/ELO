import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, describe, expect, it, vi } from "vitest";
import { AcpBackend, withLoopbackNoProxy, type AcpAgentSpec } from "./acp-backend";
import type { AgentEvent } from "./agent-backend";
import { CoreDatabase } from "../core/database";
import { ExecutionStore } from "../executions/ExecutionStore";

/** A fake `fake-acp` on PATH, so the backend finds an executable. */
const bin = mkdtempSync(join(tmpdir(), "moshi-acp-bin-"));
writeFileSync(join(bin, "fake-acp"), "#!/bin/sh\nexit 0\n");
chmodSync(join(bin, "fake-acp"), 0o755);
afterAll(() => rmSync(bin, { recursive: true, force: true }));
vi.mock("../login-environment", async (importOriginal) => ({ ...await importOriginal<typeof import("../login-environment")>(), loginEnvironment: async () => ({ PATH: bin, HOME: bin, NO_PROXY: "corp.example" }) }));

interface Script {
  resume?: boolean;
  rejectRestore?: boolean;
  models?: string[];
  afterModel?: unknown[];
  /** Tool permission asked during the prompt; the answer is recorded. */
  permission?: boolean;
  stopReason?: string;
  /** Never answers session/prompt, like a long turn. */
  hang?: boolean;
  toolCall?: Record<string, unknown>;
  permissionCall?: Record<string, unknown>;
  skipToolCall?: boolean;
  toolUpdates?: Array<Record<string, unknown>>;
  updates?: Array<Record<string, unknown>>;
}

/** An ACP Agent in-process: answers the client's requests on its stdio like `opencode acp` does. */
function fakeAgent(script: Script = {}) {
  const calls: Array<{ method: string; params: any }> = [];
  const spawned: Array<{ args: readonly string[]; env: Record<string, string>; cwd: string }> = [];
  const answers: unknown[] = [];
  let killed = false;
  const factory = (_executable: string, args: readonly string[], options: { cwd: string; env: Record<string, string> }) => {
    spawned.push({ args, ...options });
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      stdin, stdout, stderr, exitCode: null as number | null, signalCode: null as string | null,
      kill: () => { killed = true; child.signalCode = "SIGTERM"; child.emit("exit", null, "SIGTERM"); return true; },
    });
    const send = (message: Record<string, unknown>) => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    const pending = new Map<number, (value: unknown) => void>();
    let nextId = 1_000;
    const ask = (method: string, params: unknown) => new Promise((resolve) => { const id = ++nextId; pending.set(id, resolve); send({ id, method, params }); });
    let buffer = "";
    stdin.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const message = JSON.parse(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        if (message.method === undefined) { pending.get(message.id)?.(message.result); continue; }
        calls.push({ method: message.method, params: message.params });
        void respond(message);
      }
    });
    const modelOption = { id: "model", category: "model", currentValue: "opencode/big-pickle", options: (script.models ?? ["opencode/big-pickle", "deepseek/deepseek-v4-pro"]).map((value) => ({ value, name: value })) };
    const respond = async (message: { id?: number; method: string; params: any }) => {
      if (script.rejectRestore && (message.method === "session/resume" || message.method === "session/load")) {
        return send({ id: message.id, error: { code: -32000, message: "session not found" } });
      }
      switch (message.method) {
        case "initialize":
          return send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: script.resume === false ? {} : { resume: {} } } } });
        case "session/new":
          return send({ id: message.id, result: { sessionId: "ses-new", configOptions: [modelOption] } });
        case "session/resume":
          return send({ id: message.id, result: { configOptions: [{ ...modelOption, currentValue: "deepseek/deepseek-v4-pro" }] } });
        case "session/load":
          send({ method: "session/update", params: { sessionId: message.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "旧的回复" } } } });
          return send({ id: message.id, result: {} });
        case "session/set_config_option":
          return send({ id: message.id, result: { configOptions: message.params.configId === "model" ? script.afterModel : undefined } });
        case "session/cancel":
          return undefined;
        case "session/prompt": {
          const sessionId = message.params.sessionId;
          const update = (value: Record<string, unknown>) => send({ method: "session/update", params: { sessionId, update: value } });
          if (script.hang) return undefined;
          for (const value of script.updates ?? []) update(value);
          const toolCall = { toolCallId: "t1", title: "bash", kind: "execute", status: "pending", rawInput: { command: "npm test" }, ...script.toolCall };
          if (!script.skipToolCall) update({ ...toolCall, sessionUpdate: "tool_call" });
          if (script.permission) {
            answers.push(await ask("session/request_permission", { sessionId, toolCall: script.permissionCall ?? toolCall,
              options: [{ optionId: "always", kind: "allow_always", name: "Always" }, { optionId: "once", kind: "allow_once", name: "Allow" }, { optionId: "no", kind: "reject_once", name: "Reject" }] }));
          }
          for (const value of script.toolUpdates ?? [{ status: "completed" }]) update({ toolCallId: toolCall.toolCallId, ...value, sessionUpdate: "tool_call_update" });
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "测试" } });
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "通过了" } });
          return send({ id: message.id, result: { stopReason: script.stopReason ?? "end_turn" } });
        }
        default:
          return send({ id: message.id, error: { code: -32601, message: `unknown ${message.method}` } });
      }
    };
    return child as unknown as ChildProcessWithoutNullStreams;
  };
  return { factory, calls, spawned, answers, killed: () => killed };
}

const spec = (extra: Partial<AcpAgentSpec> = {}): AcpAgentSpec => ({
  id: "deepseek", label: "DeepSeek（OpenCode）", command: "fake-acp", args: ["acp"], model: "deepseek/deepseek-v4-pro",
  environment: async () => ({ DEEPSEEK_API_KEY: "sk-test" }), ...extra,
});
const local = { kind: "local" } as const;

describe("ACP backend", () => {
  it("persists distinct reasoning for resumed turns while retaining each thought's callId", async () => {
    const core = new CoreDatabase(":memory:");
    try {
      const store = new ExecutionStore(core);
      const execution = store.create({ botId: "bot", conversationId: "conversation", hostId: "moshi-core", target: "project", goal: "inspect" });
      const agent = fakeAgent({ updates: [
        { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "先读取" } },
        { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "文件" } },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "继续" } },
        { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "再检查" } },
      ] });
      const backend = new AcpBackend(spec(), agent.factory);
      for (let turn = 0; turn < 2; turn += 1) await backend.run({ location: local, cwd: "/tmp/project", prompt: "inspect", sessionId: "same-session",
        onEvent: (id, event) => { if (event.type === "reasoning") store.appendRuntimeEvent({ ...event, id, executionId: execution.id }); },
      });
      const events = store.runtimeEvents(execution.id);
      expect(events).toHaveLength(6);
      expect(new Set(events.map((event) => event.id)).size).toBe(6);
      const calls = events.map((event) => event.data?.callId);
      expect(calls[0]).toBe(calls[1]);
      expect(calls[3]).toBe(calls[4]);
      expect(new Set(calls).size).toBe(4);
      const activities = store.get(execution.id)?.activities;
      expect(activities).toHaveLength(4);
      expect(new Set(activities?.map((activity) => activity.callId)).size).toBe(4);
      expect(activities?.map((activity) => activity.detail)).toEqual(["先读取文件", "再检查", "先读取文件", "再检查"]);
    } finally { core.close(); }
  });

  it("retains call IDs, names, and semantic summaries through partial updates and permission requests", async () => {
    const command = "/bin/zsh -lc 'cat /Users/dev/.agents/SKILL.md'";
    const agent = fakeAgent({ permission: true, toolCall: { toolCallId: "read-1", rawInput: { command } }, permissionCall: { toolCallId: "read-1" },
      toolUpdates: [{ status: "in_progress" }, { status: "completed", rawOutput: "contents ".repeat(200) }] });
    const events: AgentEvent[] = [];
    await new AcpBackend(spec(), agent.factory).run({ location: local, cwd: "/tmp/repo", prompt: "look", approve: async () => true, onEvent: (_key, event) => events.push(event) });
    expect(events.map((event) => event.type)).toEqual(["tool_started", "approval_requested", "tool_started", "tool_completed"]);
    for (const event of events) expect(event).toMatchObject({ detail: "读取 SKILL.md", data: {
      callId: "read-1", tool: "bash", summary: "读取 SKILL.md", rawDetail: "cat /Users/dev/.agents/SKILL.md",
    } });
    expect(events.map((event) => event.data?.kind)).toEqual(["tool", "approval", "tool", "tool"]);
    expect(events.map((event) => event.data?.status)).toEqual(["running", "pending_approval", "running", "done"]);
    expect(String(events[3].data?.output)).toHaveLength(1_000);
  });

  it("carries standalone permission metadata into a later result without a tool_call notification", async () => {
    const agent = fakeAgent({ permission: true, skipToolCall: true, toolCall: { toolCallId: "permission-first", rawInput: { command: "bash -lc 'npm test'" } } });
    const events: AgentEvent[] = [];
    await new AcpBackend(spec(), agent.factory).run({ location: local, cwd: "/tmp/repo", prompt: "test", approve: async () => false, onEvent: (_key, event) => events.push(event) });
    expect(events.map((event) => event.type)).toEqual(["approval_requested", "tool_completed"]);
    for (const event of events) expect(event.data).toMatchObject({ callId: "permission-first", tool: "bash", summary: "运行 npm test", rawDetail: "npm test" });
  });

  it("keeps repeated-status updates and interleaved calls distinct in the append-only event stream", async () => {
    const agent = fakeAgent({ updates: [
      { sessionUpdate: "tool_call", toolCallId: "read", title: "Read", kind: "read", rawInput: { path: "/tmp/SKILL.md" } },
      { sessionUpdate: "tool_call", toolCallId: "edit", title: "Edit", kind: "edit", locations: [{ path: "src/app.ts" }] },
      { sessionUpdate: "tool_call_update", toolCallId: "edit", status: "completed" },
      { sessionUpdate: "tool_call_update", toolCallId: "read", status: "completed" },
    ], toolUpdates: [{ status: "in_progress" }, { status: "in_progress", rawInput: { command: "npm run typecheck" } }, { status: "completed" }] });
    const events = new Map<string, AgentEvent>();
    await new AcpBackend(spec(), agent.factory).run({ location: local, cwd: "/tmp/repo", prompt: "test", onEvent: (key, event) => {
      expect(events.has(key)).toBe(false);
      events.set(key, event);
    } });
    expect([...events.values()].filter((event) => event.data?.callId === "t1").map((event) => event.data?.summary)).toEqual(["运行 npm test", "运行 npm test", "运行 npm run typecheck", "运行 npm run typecheck"]);
    expect([...events.values()].find((event) => event.type === "tool_completed" && event.data?.callId === "read")?.data).toMatchObject({ tool: "Read", summary: "读取 SKILL.md" });
    expect([...events.values()].find((event) => event.type === "tool_completed" && event.data?.callId === "edit")?.data).toMatchObject({ tool: "Edit", summary: "编辑 app.ts" });
  });

  it("keeps failed updates as paired tool completions and accepts metadata arriving late", async () => {
    const agent = fakeAgent({ toolCall: { toolCallId: "edit-1", title: "Edit source", kind: "edit", rawInput: {} },
      toolUpdates: [{ rawInput: { file_path: "src/BotWorkspace.tsx" }, status: "in_progress" }, { status: "failed", content: [{ type: "content", content: { type: "text", text: "permission denied" } }] }] });
    const events: AgentEvent[] = [];
    await new AcpBackend(spec(), agent.factory).run({ location: local, cwd: "/tmp/repo", prompt: "edit", onEvent: (_key, event) => events.push(event) });
    expect(events.at(-1)).toMatchObject({ type: "tool_completed", data: { callId: "edit-1", tool: "Edit source", summary: "编辑 BotWorkspace.tsx", kind: "tool", status: "failed", output: "permission denied" } });
    expect(events.some((event) => event.type === "error")).toBe(false);
  });

  it("accumulates visible thought chunks as reasoning and keeps them out of the reply", async () => {
    const agent = fakeAgent({ updates: [
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "先读取" } },
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "文件" } },
      { sessionUpdate: "agent_thought_chunk", content: { type: "image", data: "redacted" } },
      { sessionUpdate: "agent_thought_chunk", content: null },
    ] });
    const events: AgentEvent[] = [];
    const keys = new Set<string>();
    const result = await new AcpBackend(spec(), agent.factory).run({ location: local, cwd: "/tmp/repo", prompt: "look", onEvent: (key, event) => {
      expect(keys.has(key)).toBe(false);
      keys.add(key);
      events.push(event);
    } });
    const reasoning = events.filter((event) => event.type === "reasoning");
    expect(reasoning).toHaveLength(2);
    expect(reasoning[1]).toMatchObject({ title: "思考摘要", detail: "先读取文件", data: { kind: "reasoning", status: "running" } });
    expect(reasoning[0].data?.callId).toBe(reasoning[1].data?.callId);
    expect(result.text).toBe("测试通过了");
    expect(JSON.stringify(events)).not.toContain("redacted");
  });

  it("applies managed account unset/env only to the local child before explicit overrides", async () => {
    const agent = fakeAgent();
    const before = { ...process.env };
    await new AcpBackend(spec(), agent.factory).run({ location: local, cwd: "/tmp/project", prompt: "go",
      accountEnv: { unset: ["HOME", "NO_PROXY", "XDG_DATA_HOME"], env: { XDG_DATA_HOME: "/managed-data", ACCOUNT_ONLY: "yes" } },
      extraEnv: { ACCOUNT_ONLY: "explicit" } });
    expect(agent.spawned[0].env).toMatchObject({ XDG_DATA_HOME: "/managed-data", ACCOUNT_ONLY: "explicit", DEEPSEEK_API_KEY: "sk-test", NO_PROXY: "127.0.0.1,localhost,::1" });
    expect(agent.spawned[0].env).not.toHaveProperty("HOME");
    expect(process.env).toEqual(before);
  });

  it.each([
    ["gemini-4-neon-xhigh", "high", "gemini-4-neon", "xhigh"],
    ["gemini-4-neon", "low", "gemini-4-neon", "low"],
    ["gemini-4-neon", "max", "gemini-4-neon", undefined],
    ["orchestrator", "high", "orchestrator", undefined],
  ] as const)("selects %s and %s using refreshed ACP controls", async (model, effort, selected, expected) => {
    const agent = fakeAgent({ models: [selected], afterModel: selected === "orchestrator" ? [] : [
      { id: "thought_level", currentValue: "high", options: ["minimal", "low", "high", "xhigh"].map((value) => ({ value })) },
    ] });
    const onSelection = vi.fn();
    const onEvent = vi.fn();
    await new AcpBackend(spec({ id: "antigravity" }), agent.factory).run({ location: local, cwd: "/tmp/project", prompt: "go", model, effort, onEvent, onSelection });
    expect(onSelection).toHaveBeenCalledWith(selected, expected ?? (selected === "orchestrator" ? "auto" : "high"));
    expect(agent.calls.filter((entry) => entry.method === "session/set_config_option").map((entry) => entry.params.value))
      .toEqual(expected ? [selected, expected] : [selected]);
    expect(agent.calls.at(-1)?.method).toBe("session/prompt");
    if (!expected) expect(onEvent).toHaveBeenCalledWith("acp-effort", expect.anything());
  });

  it("uses an advertised raw variant when the base model is absent", async () => {
    const model = "gemini-4-neon-xhigh";
    const agent = fakeAgent({ models: [model] });
    const onEvent = vi.fn();
    await new AcpBackend(spec({ id: "antigravity" }), agent.factory)
      .run({ location: local, cwd: "/tmp/project", prompt: "go", model, effort: "high", onEvent });
    expect(agent.calls.filter((entry) => entry.method === "session/set_config_option").map((entry) => entry.params.value)).toEqual([model]);
    expect(agent.calls.at(-1)?.method).toBe("session/prompt");
  });

  it("opens a session, selects the model, returns this turn's text, and passes the key only through the environment", async () => {
    const agent = fakeAgent();
    const events: string[] = [];
    const sessions: string[] = [];
    const result = await new AcpBackend(spec(), agent.factory).run({ location: local, cwd: "/tmp/project", prompt: "跑测试",
      onSession: (id) => sessions.push(id), onEvent: (_key, event) => events.push(`${event.type}:${event.title}`) });
    expect(result).toEqual({ sessionId: "ses-new", text: "测试通过了" });
    expect(sessions).toEqual(["ses-new"]);
    expect(agent.calls.map((call) => call.method)).toEqual(["initialize", "session/new", "session/set_config_option", "session/prompt"]);
    expect(agent.calls[0]?.params.clientInfo).toMatchObject({ name: "ELO", title: "ELO" });
    expect(agent.calls[2].params).toEqual({ sessionId: "ses-new", configId: "model", value: "deepseek/deepseek-v4-pro" });
    expect(agent.calls[0].params.clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
    expect(agent.spawned[0]).toMatchObject({ args: ["acp"], cwd: "/tmp/project", env: { DEEPSEEK_API_KEY: "sk-test", NO_PROXY: "corp.example,127.0.0.1,localhost,::1" } });
    expect(JSON.stringify(agent.calls)).not.toContain("sk-test");
    expect(events).toEqual(["tool_started:bash", "tool_completed:bash"]);
    expect(agent.killed()).toBe(true);
  });

  it.each([
    { path: "first session", sessionId: undefined, resume: true, restore: undefined },
    { path: "rejected resume", sessionId: "ses-old", resume: true, restore: "session/resume" },
    { path: "rejected load", sessionId: "ses-old", resume: false, restore: "session/load" },
  ])("includes the preamble and image notice once for a $path", async ({ sessionId, resume, restore }) => {
    const agent = fakeAgent({ resume, rejectRestore: true });
    const result = await new AcpBackend(spec(), agent.factory).run({
      location: local, cwd: "/tmp/project", sessionId, prompt: "继续", freshPrompt: "Bot Preamble\n继续", images: ["one.png"],
    });
    expect(result.sessionId).toBe("ses-new");
    expect(agent.calls.map((call) => call.method)).toEqual([
      "initialize", ...(restore ? [restore] : []), "session/new", "session/set_config_option", "session/prompt",
    ]);
    expect(agent.calls.at(-1)?.params).toEqual({
      sessionId: "ses-new", prompt: [{ type: "text", text: expect.stringMatching(/^Bot Preamble\n继续\n\n.*1 张图片/u) }],
    });
  });

  it("resumes a saved session, or loads it without taking the replayed history as the reply", async () => {
    const input = { location: local, cwd: "/tmp/project", prompt: "继续", freshPrompt: "Bot Preamble\n继续", sessionId: "ses-old" };
    const resumed = fakeAgent();
    const one = await new AcpBackend(spec(), resumed.factory).run(input);
    expect(one).toEqual({ sessionId: "ses-old", text: "测试通过了" });
    expect(resumed.calls.map((call) => call.method)).toEqual(["initialize", "session/resume", "session/prompt"]);
    expect(resumed.calls.at(-1)?.params.prompt).toEqual([{ type: "text", text: "继续" }]);

    const loaded = fakeAgent({ resume: false });
    const two = await new AcpBackend(spec(), loaded.factory).run(input);
    expect(two.text).toBe("测试通过了");
    expect(loaded.calls.map((call) => call.method)).toEqual(["initialize", "session/load", "session/set_config_option", "session/prompt"]);
    expect(loaded.calls.at(-1)?.params.prompt).toEqual([{ type: "text", text: "继续" }]);
  });

  it.each([
    ["gemini", "gemini-2.5-flash"],
    ["opencode", "opencode/selected-model"],
    ["deepseek", "deepseek/selected-model"],
  ] as const)("selects the per-run %s model before prompting, including on resumed sessions", async (id, model) => {
    for (const sessionId of [undefined, "ses-old"]) {
      const agent = fakeAgent({ models: [model] });
      await new AcpBackend(spec({ id, model: id === "gemini" ? undefined : "unavailable-default" }), agent.factory)
        .run({ location: local, cwd: "/tmp/project", prompt: "go", model: `  ${model}  `, sessionId });
      const selection = agent.calls.find((call) => call.method === "session/set_config_option");
      expect(selection?.params).toEqual({ sessionId: sessionId ?? "ses-new", configId: "model", value: model });
      expect(agent.calls.indexOf(selection!)).toBeLessThan(agent.calls.findIndex((call) => call.method === "session/prompt"));
    }
  });

  it.each([undefined, "", "  \t "])("uses the configured model when the per-run model is %j", async (model) => {
    const agent = fakeAgent();
    await new AcpBackend(spec(), agent.factory).run({ location: local, cwd: "/tmp/project", prompt: "go", model });
    expect(agent.calls.find((call) => call.method === "session/set_config_option")?.params.value).toBe("deepseek/deepseek-v4-pro");
  });

  it("rejects an unavailable per-run model instead of silently selecting the configured default", async () => {
    const agent = fakeAgent();
    await expect(new AcpBackend(spec(), agent.factory).run({ location: local, cwd: "/tmp/project", prompt: "go", model: "missing-model" }))
      .rejects.toThrow("没有可用的模型 deepseek/missing-model");
    expect(agent.calls.some((call) => call.method === "session/prompt")).toBe(false);
  });

  it("asks Moshi for each tool permission and only ever answers once-only options", async () => {
    for (const allowed of [true, false]) {
      const agent = fakeAgent({ permission: true });
      const requests: Array<{ title: string; riskDetail: string }> = [];
      await new AcpBackend(spec(), agent.factory).run({ location: local, cwd: "/tmp/project", prompt: "go",
        approve: async (request) => { requests.push(request); return allowed; } });
      expect(requests[0]).toMatchObject({ title: "bash", riskDetail: expect.stringContaining("npm test") });
      expect(agent.answers).toEqual([{ outcome: { outcome: "selected", optionId: allowed ? "once" : "no" } }]);
    }
  });

  it("refuses read-only work, a missing model, and a missing key", async () => {
    const backend = new AcpBackend(spec(), fakeAgent().factory);
    expect(backend.capabilities.enforcesReadOnly).toBe(false);
    await expect(backend.run({ location: local, cwd: "/tmp/project", prompt: "go", readOnly: true })).rejects.toThrow("不能保证只读");
    await expect(new AcpBackend(spec(), fakeAgent({ models: ["opencode/big-pickle"] }).factory).run({ location: local, cwd: "/tmp/project", prompt: "go" }))
      .rejects.toThrow("没有可用的模型 deepseek/deepseek-v4-pro");
    const keyless = new AcpBackend(spec({ missing: async () => "还没有设置 DeepSeek API 密钥" }), fakeAgent().factory);
    expect(await keyless.availability()).toEqual({ ok: false, reason: "还没有设置 DeepSeek API 密钥" });
    await expect(keyless.run({ location: local, cwd: "/tmp/project", prompt: "go" })).rejects.toThrow("还没有设置 DeepSeek API 密钥");
  });

  it("cancels the session and stops the process when the turn is aborted", async () => {
    const agent = fakeAgent({ hang: true });
    const controller = new AbortController();
    const running = new AcpBackend(spec(), agent.factory).run({ location: local, cwd: "/tmp/project", prompt: "go", signal: controller.signal });
    await vi.waitFor(() => expect(agent.calls.some((call) => call.method === "session/prompt")).toBe(true));
    controller.abort(new Error("用户取消"));
    await expect(running).rejects.toThrow();
    await vi.waitFor(() => expect(agent.calls.some((call) => call.method === "session/cancel")).toBe(true));
    await vi.waitFor(() => expect(agent.killed()).toBe(true), { timeout: 4_000 });
  });

  it("runs a catalog Agent on another host over ssh, through its login shell, with no key from this Mac", async () => {
    const agent = fakeAgent();
    const host = { id: "gpu", displayName: "GPU 机", address: "10.0.0.9", sshPort: 22, username: "dev", authKind: "ssh-agent" as const, preferredTransport: "ssh" as const, createdAt: "", updatedAt: "" };
    const spawnStream = vi.fn(async (_host: typeof host, _argv: readonly string[]) => agent.factory("ssh", [], { cwd: "", env: {} }));
    const gemini = new AcpBackend({ id: "gemini", label: "Gemini", command: "gemini", args: ["--experimental-acp"] }, agent.factory, { spawnStream });
    expect(gemini.capabilities.locations).toEqual(["local", "ssh"]);
    const result = await gemini.run({ location: { kind: "ssh", host }, cwd: "/home/dev/.moshi/bot-workspaces/chat-1", prompt: "看看日志",
      accountEnv: { unset: ["PATH"], env: { GEMINI_CLI_HOME: "/local-profile", GEMINI_API_KEY: "local-secret", HTTPS_PROXY: "http://local-proxy:7890" } } });
    expect(result).toEqual({ sessionId: "ses-new", text: "测试通过了" });
    // The command and the folder go as separate words; the ssh runner quotes each one.
    expect(spawnStream).toHaveBeenCalledWith(host, ["bash", "-lc", 'cd -- "$1" && shift && exec env "$@"', "moshi-agent", "/home/dev/.moshi/bot-workspaces/chat-1", "gemini", "--experimental-acp"]);
    expect(agent.calls[1]).toMatchObject({ method: "session/new", params: { cwd: "/home/dev/.moshi/bot-workspaces/chat-1", mcpServers: [] } });
    // An Agent that takes its key from this Mac's Keychain stays on this Mac.
    const keyed = new AcpBackend(spec(), agent.factory, { spawnStream });
    expect(keyed.capabilities.locations).toEqual(["local"]);
    await expect(keyed.run({ location: { kind: "ssh", host }, cwd: "/tmp", prompt: "go" })).rejects.toThrow("不能在远程主机上运行");
    expect(new AcpBackend({ id: "gemini", label: "Gemini", command: "gemini", args: [] }).capabilities.locations).toEqual(["local"]);
  });

  it("qualifies DeepSeek API model IDs to OpenCode deepseek/<id> format before ACP selection", async () => {
    const agent = fakeAgent({ models: ["deepseek/deepseek-v4-pro", "deepseek/deepseek-chat"] });
    await new AcpBackend(spec(), agent.factory).run({ location: local, cwd: "/tmp/project", prompt: "go", model: "deepseek-chat" });
    expect(agent.calls.find((call) => call.method === "session/set_config_option")?.params).toEqual({
      sessionId: "ses-new",
      configId: "model",
      value: "deepseek/deepseek-chat",
    });
  });

  it("adds loopback addresses to NO_PROXY without dropping existing entries", () => {
    expect(withLoopbackNoProxy({ NO_PROXY: "a.example, 127.0.0.1" })).toMatchObject({ NO_PROXY: "a.example,127.0.0.1,localhost,::1", no_proxy: "a.example,127.0.0.1,localhost,::1" });
    expect(withLoopbackNoProxy({})).toMatchObject({ NO_PROXY: "127.0.0.1,localhost,::1" });
  });
});
