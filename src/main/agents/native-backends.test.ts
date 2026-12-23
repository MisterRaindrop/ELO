import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import type { RemoteProcessSpawner } from "../providers/ccmux/ssh-runner";
import { CodexRpc } from "../voice/codex-rpc";
import { classifyRisk } from "../executions/risk";
import type { BotItemStore } from "../bots/BotItemStore";
import { MoshiMcpServer, type McpCaller } from "../mcp/MoshiMcpServer";
import type { MoshiLookup } from "../mcp/MoshiLookup";
import { AgentBackendRegistry, AgentUsageLimitError, TurnAcceptanceUnknownError, type AgentEvent, type AgentRunInput } from "./agent-backend";
import { autoModeDenial, ClaudeBackend, CodexBackend } from "./native-backends";
import { setAiProxySettings, setNetworkProxySettings } from "../login-environment";

const local = { kind: "local" } as const;
const remoteHost: HostRecord = {
  id: "host-ssh-1",
  displayName: "Remote GPU",
  address: "10.0.0.99",
  sshPort: 22,
  username: "dev",
  authKind: "ssh-agent",
  preferredTransport: "ssh",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

/** Fake `codex` on PATH, so the backend runs without a real install. */
const codexBin = mkdtempSync(join(tmpdir(), "moshi-codex-bin-"));
writeFileSync(
  join(codexBin, "codex-fake.cjs"),
  `const rl = require("readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\\n");
    return;
  }
  if (msg.method === "thread/start") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: "local-thread" }, sandbox: { type: "workspaceWrite" } } }) + "\\n");
    return;
  }
  if (msg.method === "turn/start") {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: "local-turn" } } }) + "\\n");
    const envReport = JSON.stringify({
      MOSHI_API_URL: process.env.MOSHI_API_URL,
      MOSHI_RUN_TOKEN: process.env.MOSHI_RUN_TOKEN,
      NO_PROXY: process.env.NO_PROXY,
      CODEX_HOME: process.env.CODEX_HOME,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
    });
    process.stdout.write(JSON.stringify({ method: "item/completed", params: { threadId: msg.params.threadId, item: { id: "m1", type: "agentMessage", text: envReport } } }) + "\\n");
    process.stdout.write(JSON.stringify({ method: "turn/completed", params: { threadId: msg.params.threadId, turn: { id: "local-turn", status: "completed" } } }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\\n");
});
`,
);
writeFileSync(
  join(codexBin, "codex"),
  `#!/bin/sh\nexec "${process.execPath}" "${join(codexBin, "codex-fake.cjs")}" "$@"\n`,
);
chmodSync(join(codexBin, "codex"), 0o755);
afterAll(() => rmSync(codexBin, { recursive: true, force: true }));
const loginShell = vi.hoisted(() => ({ env: {} as Record<string, string> }));
vi.mock("../login-environment", async (importOriginal) => {
  const original = await importOriginal<typeof import("../login-environment")>();
  return { ...original, loginEnvironment: async () => original.mergeEnvironment(
    { ...process.env, PATH: codexBin }, { HOME: codexBin, ...loginShell.env }, original.currentAiProxySettings(),
  ) };
});

beforeEach(() => {
  // These tests must not depend on the developer machine's network configuration.
  for (const key of ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY", "all_proxy", "ALL_PROXY", "no_proxy", "NO_PROXY"]) vi.stubEnv(key, undefined);
  loginShell.env = {};
});
afterEach(() => {
  vi.unstubAllEnvs();
  setNetworkProxySettings(null);
  setAiProxySettings(null);
});

class FakeCodexRpc extends EventEmitter {
  readonly calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  answer?: unknown;
  approval?: unknown;
  approvalCommand: unknown = `${"x".repeat(2_100)}\ngit push origin main`;
  handleRequest?: (method: string, params: any) => Promise<unknown>;
  /** An MCP elicitation sent after the command approval, and Moshi's answer to it. */
  elicitation?: Record<string, unknown>;
  elicitationAnswer?: unknown;
  notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
  emitDefaultReply = true;
  completedTurnItems?: Array<Record<string, unknown>>;
  mcpServersConfig: Record<string, unknown> = { node_repl: { command: "node" } };
  failConfigRead = false;

  async hold<T>(work: () => Promise<T>): Promise<T> { return work(); }
  async ready(): Promise<void> {}
  async call(method: string, params: Record<string, any>): Promise<any> {
    this.calls.push({ method, params });
    if (method === "config/read") {
      if (this.failConfigRead) throw new Error("config/read unsupported");
      return { config: { mcp_servers: this.mcpServersConfig } };
    }
    const sandbox = { type: params.sandbox === "read-only" ? "readOnly" : "workspaceWrite" };
    if (method === "thread/start") return { thread: { id: "thread-new" }, sandbox };
    if (method === "thread/resume") return { thread: { id: params.threadId }, sandbox };
    if (method === "turn/start") {
      queueMicrotask(async () => {
        this.approval = await this.handleRequest?.("item/commandExecution/requestApproval", {
          threadId: params.threadId,
          turnId: "turn-1",
          itemId: "approval-1",
          reason: "run command",
          command: this.approvalCommand,
        });
        if (this.elicitation) this.elicitationAnswer = await this.handleRequest?.("mcpServer/elicitation/request", { threadId: params.threadId, turnId: "turn-1", ...this.elicitation });
        this.answer = await this.handleRequest?.("item/tool/requestUserInput", {
          threadId: params.threadId,
          turnId: "turn-1",
          itemId: "question-1",
          questions: [{ id: "scope", header: "范围", question: "审核哪些？", isOther: true, isSecret: false, isMultiSelect: true,
            options: [{ label: "五个 PR", description: "逐个审核" }] }],
        });
        for (const notification of this.notifications) this.emit("notification", notification.method, { threadId: params.threadId, ...notification.params });
        if (this.emitDefaultReply) {
          this.emit("notification", "item/completed", { threadId: params.threadId, item: { id: "message-1", type: "agentMessage", text: "审核完成" } });
        }
        this.emit("notification", "turn/completed", {
          threadId: params.threadId,
          turn: { id: "turn-1", status: "completed", ...(this.completedTurnItems ? { items: this.completedTurnItems } : {}) },
        });
      });
      return { turn: { id: "turn-1" } };
    }
    return {};
  }
  dispose(): void {}
}

describe("Codex backend", () => {
  it("forwards reasoning deltas with unique event keys and stable call IDs alongside real tools", async () => {
    const rpc = new FakeCodexRpc();
    rpc.approvalCommand = "git status";
    rpc.notifications = [
      { method: "item/started", params: { item: { id: "r1", type: "reasoning", summary: [] } } },
      ...["Check", " ", "tools"].map((delta) => ({ method: "item/reasoning/summaryTextDelta", params: { itemId: "r1", delta } })),
      { method: "item/completed", params: { item: { id: "r1", type: "reasoning", summary: ["Check tools"] } } },
      { method: "item/started", params: { item: { id: "c1", type: "commandExecution", command: "git status" } } },
      { method: "item/completed", params: { item: { id: "c1", type: "commandExecution", command: "git status", exitCode: 0 } } },
    ];
    const events = new Map<string, AgentEvent>();
    await new CodexBackend(() => rpc as unknown as CodexRpc).run({ location: local, cwd: "/tmp/repo", prompt: "look", approve: async () => true, ask: async () => ({}), onEvent: (key, event) => {
      expect(events.has(key)).toBe(false);
      events.set(key, event);
    } });
    const reasoning = [...events.values()].filter((event) => event.type === "reasoning");
    expect(reasoning).toHaveLength(5);
    expect(reasoning.map((event) => event.detail)).toEqual(["正在思考", "Check", "Check ", "Check tools", "Check tools"]);
    expect(reasoning.every((event) => event.data?.callId === "r1")).toBe(true);
    const tools = [...events.values()].filter((event) => ["tool_started", "tool_completed"].includes(event.type));
    expect(tools).toHaveLength(2);
    expect(tools.every((event) => event.data?.callId === "c1" && event.data?.summary === "运行 git status")).toBe(true);
  });

  it("emits structured call IDs and semantic summaries on approvals without fake agent-message tools", async () => {
    const rpc = new FakeCodexRpc();
    rpc.approvalCommand = ["/bin/zsh", "-lc", "cat /Users/dev/.agents/SKILL.md"];
    const events: AgentEvent[] = [];
    await new CodexBackend(() => rpc as unknown as CodexRpc).run({ location: local, cwd: "/tmp/repo", prompt: "look",
      approve: async () => true, ask: async () => ({}), onEvent: (_key, event) => events.push(event) });
    expect(events.find((event) => event.type === "approval_requested")).toMatchObject({
      detail: "读取 SKILL.md", data: { callId: "approval-1", tool: "commandExecution", summary: "读取 SKILL.md", rawDetail: "cat /Users/dev/.agents/SKILL.md", kind: "approval", status: "pending_approval" },
    });
    expect(events.filter((event) => event.type === "tool_started" || event.type === "tool_completed")).toEqual([]);
  });

  it("resumes a saved thread and returns structured multi-select answers", async () => {
    const events = new Map<string, AgentEvent>();
    const rpc = new FakeCodexRpc();
    const sessions: string[] = [];
    const questions: unknown[] = [];
    let riskDetail = "";
    const backend = new CodexBackend(() => rpc as unknown as CodexRpc);
    const result = await backend.run({
      location: local,
      cwd: "/tmp/repo",
      prompt: "继续审核",
      sessionId: "thread-old",
      onSession: (id) => sessions.push(id),
      approve: async (request) => { riskDetail = request.riskDetail; return false; },
      ask: async (value) => { questions.push(...value); return { scope: ["五个 PR", "排除自己的 PR"] }; },
      onEvent: (key, event) => events.set(key, event),
    });

    expect(rpc.calls[0]).toMatchObject({ method: "thread/resume", params: { threadId: "thread-old", cwd: "/tmp/repo", excludeTurns: true } });
    expect(rpc.calls.some((call) => call.method === "thread/start")).toBe(false);
    // An empty environment list gives the turn no shell at all (Codex 0.162): never send one.
    expect(rpc.calls.find((call) => call.method === "turn/start")?.params).not.toHaveProperty("environments");
    expect(rpc.answer).toEqual({ answers: { scope: { answers: ["五个 PR", "排除自己的 PR"] } } });
    expect(questions).toMatchObject([{ id: "scope", multiSelect: true, options: [{ label: "五个 PR", description: "逐个审核" }] }]);
    expect(rpc.approval).toEqual({ decision: "decline" });
    expect(riskDetail).toContain("git push origin main");
    expect(riskDetail).not.toContain("\\n");
    expect(classifyRisk(riskDetail, "/tmp/repo")).toBe("hard_floor");
    expect(result).toEqual({ sessionId: "thread-old", text: "审核完成" });
    expect(sessions).toEqual(["thread-old"]);
    expect([...events.values()].map((event) => event.type)).toContain("question");
    expect([...events.values()].every((event) => event.source === "codex")).toBe(true);
  });

  it("excludes commentary from final reply, records it as a runtime event, and returns only final_answer", async () => {
    const runWith = async (notifications: FakeCodexRpc["notifications"], completedTurnItems?: FakeCodexRpc["completedTurnItems"]) => {
      const rpc = new FakeCodexRpc();
      rpc.approvalCommand = "git status";
      rpc.emitDefaultReply = false;
      rpc.notifications = notifications;
      rpc.completedTurnItems = completedTurnItems;
      const events: AgentEvent[] = [];
      const result = await new CodexBackend(() => rpc as unknown as CodexRpc).run({
        location: local, cwd: "/tmp/repo", prompt: "check prs",
        approve: async () => true, ask: async () => ({}),
        onEvent: (_key, event) => events.push(event),
      });
      return { result, events };
    };

    // Commentary only: never leak opening narration into final reply, keep it in runtime events.
    const commentaryOnly = await runWith([
      { method: "item/started", params: { turnId: "turn-1", item: { id: "m1", type: "agentMessage", phase: "commentary", text: "" } } },
      { method: "item/completed", params: { turnId: "turn-1", item: { id: "m1", type: "agentMessage", phase: "commentary", text: "我先核对审核记录。" } } },
    ]);
    expect(commentaryOnly.result.text).toBe("");
    expect(commentaryOnly.events.find((event) => event.type === "message")).toMatchObject({
      title: "过程播报",
      detail: "我先核对审核记录。",
      data: { phase: "commentary", kind: "status" },
    });

    // Commentary + final_answer: return only final_answer.
    const commentaryAndFinal = await runWith([
      { method: "item/completed", params: { turnId: "turn-1", item: { id: "m1", type: "agentMessage", phase: "commentary", text: "我先核对审核记录。" } } },
      { method: "item/completed", params: { turnId: "turn-1", item: { id: "m2", type: "agentMessage", phase: "final_answer", text: "审核完成，发现 1 个 P2。" } } },
    ]);
    expect(commentaryAndFinal.result.text).toBe("审核完成，发现 1 个 P2。");

    // Commentary + blank final_answer: still empty.
    const blankFinal = await runWith([
      { method: "item/completed", params: { turnId: "turn-1", item: { id: "m1", type: "agentMessage", phase: "commentary", text: "我先核对审核记录。" } } },
      { method: "item/completed", params: { turnId: "turn-1", item: { id: "m2", type: "agentMessage", phase: "final_answer", text: "   " } } },
    ]);
    expect(blankFinal.result.text).toBe("");

    // Phase carried only on item/started and final_answer delivered via delta / turn.items snapshot.
    const deltaAndSnapshot = await runWith([
      { method: "item/started", params: { turnId: "turn-1", item: { id: "m1", type: "agentMessage", phase: "commentary", text: "" } } },
      { method: "item/completed", params: { turnId: "turn-1", item: { id: "m1", type: "agentMessage", text: "先查一下。" } } },
      { method: "item/started", params: { turnId: "turn-1", item: { id: "m2", type: "agentMessage", phase: "final_answer", text: "" } } },
      { method: "item/agentMessage/delta", params: { turnId: "turn-1", itemId: "m2", delta: "发现 " } },
      { method: "item/agentMessage/delta", params: { turnId: "turn-1", itemId: "m2", delta: "0 个新 PR" } },
    ], [
      { id: "m1", type: "agentMessage", phase: "commentary", text: "先查一下。" },
      { id: "m2", type: "agentMessage", phase: "final_answer", text: "发现 0 个新 PR" },
    ]);
    expect(deltaAndSnapshot.result.text).toBe("发现 0 个新 PR");
    expect(deltaAndSnapshot.events.find((event) => event.type === "message")?.detail).toBe("先查一下。");
  });
});

function fakeClaudeChild(onMessage: (message: Record<string, any>, emit: (frame: Record<string, unknown>) => void, close: (code?: number) => void) => void): ChildProcessWithoutNullStreams {
  const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  Object.assign(child, { stdin, stdout, stderr, pid: undefined, kill: vi.fn(() => { child.emit("close", 0); return true; }) });
  let buffer = "";
  const emit = (frame: Record<string, unknown>): void => { stdout.write(`${JSON.stringify(frame)}\n`); };
  const close = (code = 0): void => { stdout.end(); child.emit("exit", code, null); child.emit("close", code); };
  stdin.on("data", (chunk: Buffer | string) => {
    buffer += chunk.toString();
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      onMessage(JSON.parse(line) as Record<string, any>, emit, close);
    }
  });
  return child;
}

describe("Claude backend", () => {

  it("runs local Claude CLI over stream-json, enforces read-only tools, and handles approvals", async () => {
    const spawnedArgs: string[][] = [];
    const responses: Record<string, any>[] = [];
    const blocked: unknown[] = [];
    const backend = new ClaudeBackend(undefined, async (_location, args) => {
      spawnedArgs.push([...args]);
      return fakeClaudeChild((msg, emit, close) => {
        if (msg.type === "user") {
          emit({ type: "system", subtype: "init", session_id: "claude-sess-1" });
          emit({
            type: "control_request",
            request_id: "req-write",
            request: { subtype: "can_use_tool", tool_name: "Write", input: { file_path: "a.ts", content: "x" }, tool_use_id: "tu-1" },
          });
          emit({
            type: "control_request",
            request_id: "req-bash",
            request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "git status" }, tool_use_id: "tu-2" },
          });
          return;
        }
        if (msg.type === "control_response") {
          responses.push(msg);
          if (responses.length === 2) {
            emit({ type: "assistant", session_id: "claude-sess-1", message: { content: [{ type: "text", text: "检查完毕" }] } });
            emit({ type: "result", session_id: "claude-sess-1", is_error: false, result: "检查完毕" });
            close(0);
          }
        }
      });
    });

    await expect(backend.availability()).resolves.toEqual({ ok: true });
    const result = await backend.run({
      location: local, cwd: "/tmp/repo", prompt: "look", model: "claude-opus-5-5", effort: "high", readOnly: true,
      onBlocked: (action) => blocked.push(action),
    });
    expect(result).toEqual({ sessionId: "claude-sess-1", text: "检查完毕" });
    expect(spawnedArgs[0]).toEqual(expect.arrayContaining([
      "--print", "--input-format", "stream-json", "--output-format", "stream-json", "--permission-prompt-tool", "stdio",
      "--setting-sources", "", "--model", "claude-opus-5-5", "--effort", "high", "--strict-mcp-config",
    ]));
    expect(blocked).toEqual([expect.objectContaining({ tool: "Write" })]);
    expect(responses[0].response.response.behavior).toBe("deny");
    expect(responses[1].response.response.behavior).toBe("allow");
  });

  it("uses danger-full-access sandbox with never approvalPolicy for Codex when fullAccess is enabled", async () => {
    const rpc = new FakeCodexRpc();
    await new CodexBackend(() => rpc as unknown as CodexRpc).run({ location: local, cwd: "/tmp/repo", prompt: "fix", fullAccess: true });
    const start = rpc.calls.find((call) => call.method === "thread/start")!;
    expect(start).toMatchObject({ params: { sandbox: "danger-full-access", approvalPolicy: "never" } });
  });

  it("uses --dangerously-skip-permissions for Claude when fullAccess is enabled without readOnly", async () => {
    const spawnedArgs: string[][] = [];
    const spawner = vi.fn(async (_location: unknown, args: readonly string[]) => {
      spawnedArgs.push([...args]);
      return fakeClaudeChild((_msg, emit, close) => {
        emit({ type: "system", subtype: "init", session_id: "claude-full-1" });
        emit({ type: "result", session_id: "claude-full-1", is_error: false, result: "ok" });
        close(0);
      });
    });
    const result = await new ClaudeBackend(undefined, spawner).run({ location: local, cwd: "/tmp/repo", prompt: "push", fullAccess: true });
    expect(result).toEqual({ sessionId: "claude-full-1", text: "ok" });
    expect(spawnedArgs[0]).toContain("--dangerously-skip-permissions");
    expect(spawnedArgs[0]).not.toContain("--permission-mode");
  });

  it("routes non-read-only Claude tool calls through approve and runs SSH via remote spawner", async () => {
    const approve = vi.fn(async () => true);
    const spawnStream = vi.fn<RemoteProcessSpawner["spawnStream"]>(async () => fakeClaudeChild((msg, emit, close) => {
      if (msg.type === "user") {
        emit({ type: "system", subtype: "init", session_id: "claude-ssh-1" });
        emit({
          type: "control_request",
          request_id: "req-1",
          request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "glab mr view 1485" }, tool_use_id: "tu-1" },
        });
      } else if (msg.type === "control_response") {
        emit({ type: "result", session_id: "claude-ssh-1", is_error: false, result: "ok" });
        close(0);
      }
    }));
    const backend = new ClaudeBackend({ spawnStream });
    const result = await backend.run({ location: { kind: "ssh", host: remoteHost }, cwd: "/srv/repo", prompt: "look", approve });
    expect(result).toEqual({ sessionId: "claude-ssh-1", text: "ok" });
    expect(spawnStream).toHaveBeenCalledTimes(1);
    expect(approve).toHaveBeenCalledWith(expect.objectContaining({ tool: "Bash", detail: "glab mr view 1485" }), expect.any(AbortSignal));
  });

  it("reads the reason out of Claude's auto-mode refusal", () => {
    const text = "Permission for this action was denied by the Claude Code auto mode classifier. Reason: [Data Exfiltration]. If you have other tasks that don't depend on this action, continue.";
    expect(autoModeDenial({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", is_error: true, content: text }] } })).toBe("[Data Exfiltration]");
    expect(autoModeDenial({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "ok" }] } })).toBeUndefined();
  });
});

describe("Claude dispatch and recovery", () => {
  const input = { location: local, cwd: "/tmp/repo", prompt: "continue", freshPrompt: "preamble\ncontinue" };

  it.each(["assistant", "tool_progress", "result"])("waits for %s before reporting the cached init session and turn start", async (type) => {
    const progress: string[] = [];
    const child = fakeClaudeChild((_, emit) => {
      emit({ type: "system", subtype: "init", session_id: "from-init" });
      emit({ type: "control_request", request: { subtype: "unrelated" } });
      progress.push("after init");
      if (type !== "result") emit({ type, message: { content: [] } });
      if (type !== "result") progress.push("before result");
      emit({ type: "result", result: "ok" });
    });
    const result = await new ClaudeBackend(undefined, async () => child).run({
      ...input,
      onSession: (id) => progress.push(id),
      onEvent: (_, event) => progress.push(event.type),
    });
    expect(result).toEqual({ sessionId: "from-init", text: "ok" });
    expect(progress).toEqual([
      "after init", "from-init", "turn_started", ...(type === "tool_progress" ? ["tool_started"] : []),
      ...(type === "result" ? [] : ["before result"]), "turn_completed",
    ]);
  });

  it.each(["immediate exit", "init only", "stdin error", "stdout EOF", "child error", "after progress"])("never replays a written --resume turn on %s", async (failure) => {
    const onSession = vi.fn();
    const onEvent = vi.fn();
    const writes: string[] = [];
    const spawner = vi.fn(async () => {
      const child = fakeClaudeChild((msg, emit, close) => {
        writes.push(msg.message.content);
        if (failure === "immediate exit") return close(1);
        emit({ type: "system", subtype: "init", session_id: "old" });
        if (failure === "stdin error") child.stdin.emit("error", new Error("EPIPE"));
        else if (failure === "stdout EOF") (child.stdout as PassThrough).end();
        else if (failure === "child error") child.emit("error", new Error("transport lost"));
        else {
          if (failure === "after progress") emit({ type: "assistant", message: { content: [] } });
          close(1);
        }
      });
      return child;
    });
    const run = new ClaudeBackend(undefined, spawner).run({ ...input, sessionId: "old", onSession, onEvent });
    await expect(run).rejects.toBeInstanceOf(TurnAcceptanceUnknownError);
    await expect(run).rejects.toMatchObject({ code: "TURN_ACCEPTANCE_UNKNOWN" });
    expect(writes).toEqual([input.prompt]);
    expect(spawner).toHaveBeenCalledOnce();
    if (failure !== "after progress") {
      expect(onSession).not.toHaveBeenCalled();
      expect(onEvent).not.toHaveBeenCalled();
    }
  });

  it("drains a definitive final result without a trailing newline at EOF", async () => {
    const child = fakeClaudeChild(() => {
      (child.stdout as PassThrough).end(JSON.stringify({ type: "result", session_id: "final", result: "done" }));
    });
    const backend = new ClaudeBackend(undefined, async () => child, { persistent: true });
    await expect(backend.run(input)).resolves.toEqual({ sessionId: "final", text: "done" });
    await expect(backend.evictSession({ sessionId: "final" })).resolves.toEqual({ state: "not_in_pool" });
  });

  it("discards a warm Claude writer lost after input without launching a resume", async () => {
    const writes: string[] = [];
    const spawner = vi.fn(async () => fakeClaudeChild((msg, emit, close) => {
      writes.push(msg.message.content);
      if (writes.length === 1) emit({ type: "result", session_id: "warm", result: "ok" });
      else close(1);
    }));
    const backend = new ClaudeBackend(undefined, spawner, { persistent: true });
    const { sessionId } = await backend.run({ ...input, prompt: "first" });
    const onSession = vi.fn();
    await expect(backend.run({ ...input, sessionId, onSession })).rejects.toBeInstanceOf(TurnAcceptanceUnknownError);
    expect(onSession).not.toHaveBeenCalled();
    expect(writes).toEqual(["first", input.prompt]);
    expect(spawner).toHaveBeenCalledOnce();
    await expect(backend.evictSession({ sessionId })).resolves.toEqual({ state: "not_in_pool" });
  });

  it("can cold-resume a warm Claude pipe already closed before writing", async () => {
    const writes: string[] = [];
    const makeChild = () => fakeClaudeChild((msg, emit) => {
      writes.push(msg.message.content);
      emit({ type: "result", session_id: "warm", result: "ok" });
    });
    const old = makeChild();
    const spawner = vi.fn(async () => makeChild()).mockResolvedValueOnce(old);
    const backend = new ClaudeBackend(undefined, spawner, { persistent: true });
    const { sessionId } = await backend.run({ ...input, prompt: "first" });
    old.stdin.end();
    await expect(backend.run({ ...input, sessionId })).resolves.toMatchObject({ sessionId });
    expect(spawner).toHaveBeenCalledTimes(2);
    expect(spawner).toHaveBeenLastCalledWith(local, expect.arrayContaining(["--resume", sessionId]), expect.anything());
    expect(writes).toEqual(["first", input.prompt]);
    backend.dispose();
  });

  it("preserves a definitive usage-limit result and never retries it", async () => {
    const spawner = vi.fn(async () => fakeClaudeChild((_, emit, close) => {
      emit({ type: "result", is_error: true, result: "usage limit reached" });
      close(1);
    }));
    await expect(new ClaudeBackend(undefined, spawner).run({ ...input, sessionId: "old" })).rejects.toBeInstanceOf(AgentUsageLimitError);
    expect(spawner).toHaveBeenCalledOnce();
  });
});

describe("read-only native runs", () => {
  it("runs Codex in its read-only sandbox and declines a mutating command before asking anyone", async () => {
    const rpc = new FakeCodexRpc();
    rpc.approvalCommand = ["/bin/bash", "-lc", "ssh -o StrictHostKeyChecking=no build-host uptime"];
    const blocked: unknown[] = [];
    const approve = vi.fn(async () => true);
    await new CodexBackend(() => rpc as unknown as CodexRpc).run({
      location: local, cwd: "/tmp/repo", prompt: "inspect", readOnly: true,
      onBlocked: (action) => blocked.push(action), approve, ask: async () => ({ scope: ["五个 PR"] }),
    });
    const start = rpc.calls.find((call) => call.method === "thread/start")!;
    expect(start).toMatchObject({ params: { sandbox: "read-only", approvalPolicy: "untrusted",
      config: { mcp_servers: { node_repl: { enabled: false } }, features: { plugins: false, multi_agent: false }, web_search: "disabled" } } });
    expect(rpc.approval).toEqual({ decision: "decline" });
    expect(approve).not.toHaveBeenCalled();
    expect(blocked).toEqual([{ tool: "commandExecution", command: "/bin/bash -lc ssh -o StrictHostKeyChecking=no build-host uptime", reason: expect.stringContaining("known_hosts") }]);
  });

  it("leaves a read-only Codex command to the normal approval path", async () => {
    const rpc = new FakeCodexRpc();
    rpc.approvalCommand = ["git", "status"];
    const approve = vi.fn(async () => true);
    await new CodexBackend(() => rpc as unknown as CodexRpc).run({
      location: local, cwd: "/tmp/repo", prompt: "inspect", readOnly: true, approve, ask: async () => ({ scope: ["五个 PR"] }),
    });
    expect(approve).toHaveBeenCalledOnce();
    expect(rpc.approval).toEqual({ decision: "accept" });
  });

  it("keeps the workspace-write sandbox when not read-only", async () => {
    const rpc = new FakeCodexRpc();
    await new CodexBackend(() => rpc as unknown as CodexRpc).run({
      location: local, cwd: "/tmp/repo", prompt: "fix", approve: async () => false, ask: async () => ({ scope: ["五个 PR"] }),
    });
    expect(rpc.calls[0]).toMatchObject({ params: { sandbox: "workspace-write", approvalPolicy: "on-request" } });
    expect(rpc.calls.some((call) => call.method === "config/read")).toBe(false);
  });

  it("hands Codex's commands back for the Auto classifier without emitting premature pending_approval events and unwraps shlex display text", async () => {
    const rpc = new FakeCodexRpc();
    rpc.approvalCommand = `/bin/zsh -lc "set -e\nif "'! git status; then exit 2; fi'"\nnpm publish"`;
    const events: AgentEvent[] = [];
    const approve = vi.fn<NonNullable<AgentRunInput["approve"]>>(async (request) => {
      request.onAutoDenied?.("[External Effects] 未要求发布");
      return false;
    });
    await new CodexBackend(() => rpc as unknown as CodexRpc).run({
      location: local, cwd: "/tmp/repo", prompt: "fix", autoMode: true, approve, ask: async () => ({}),
      onEvent: (_key, event) => events.push(event),
    });
    expect(rpc.calls[0]).toMatchObject({ params: { sandbox: "workspace-write", approvalPolicy: "untrusted" } });
    expect(events.some((event) => event.type === "approval_requested")).toBe(false);
    expect(approve).toHaveBeenCalledWith(expect.objectContaining({
      callId: "approval-1",
      detail: expect.stringContaining("if ! git status; then exit 2; fi\nnpm publish"),
      eventData: expect.objectContaining({ callId: "approval-1", status: "pending_approval" }),
      input: { command: rpc.approvalCommand },
    }), expect.anything());
    expect(approve.mock.calls[0][0].detail).not.toContain("\"'!");
    expect(rpc.approval).toEqual({ decision: "decline" });
    expect(rpc.calls.find((call) => call.method === "turn/steer")?.params).toMatchObject({
      threadId: "thread-new", expectedTurnId: "turn-1", input: [{ text: expect.stringContaining("[External Effects] 未要求发布") }],
    });
  });

  // As captured from Codex 0.162.1 when Computer Use first reached for Calculator.
  const computerUse = {
    serverName: "cua_repl", mode: "form", message: "Allow Computer Use to use \"Calculator\"?", requestedSchema: { type: "object", properties: {} },
    _meta: { codex_approval_kind: "mcp_tool_call", connector_id: "computer-use", connector_name: "Computer Use", persist: ["session", "always"], riskLevel: "low",
      tool_name: "get_app_state", tool_params: { app: "com.apple.calculator" }, tool_params_display: [{ display_name: "App", name: "app", value: "Calculator" }] },
  };

  it("turns Computer Use's app access into an approval, and passes 总是允许 back as Codex's persist", async () => {
    for (const [answer, expected] of [
      [false, { action: "decline" }],
      [true, { action: "accept", content: {} }],
      ["always", { action: "accept", content: {}, _meta: { persist: "always" } }],
    ] as const) {
      const rpc = new FakeCodexRpc();
      rpc.approvalCommand = "ls";
      rpc.elicitation = computerUse;
      const approve = vi.fn(async (request: { title: string }) => request.title === "Computer Use" ? answer : true);
      await new CodexBackend(() => rpc as unknown as CodexRpc).run({ location: local, cwd: "/tmp/repo", prompt: "看计算器", autoMode: true, approve, ask: async () => ({}) });
      expect(rpc.elicitationAnswer).toEqual(expected);
      expect(approve).toHaveBeenLastCalledWith(expect.objectContaining({
        title: "Computer Use", risk: "high", canAlwaysAllow: true, tool: "mcp__cua_repl__get_app_state",
        detail: expect.stringContaining("Allow Computer Use to use \"Calculator\"?"), input: expect.objectContaining({ app: "com.apple.calculator" }),
      }), expect.anything());
    }
  });

  it("declines ordinary MCP forms and third-party MCP requests when read-only", async () => {
    const rpc = new FakeCodexRpc();
    rpc.approvalCommand = "ls";
    rpc.elicitation = { serverName: "github", mode: "form", message: "Pick a repo", requestedSchema: { type: "object", properties: { repo: { type: "string" } } } };
    const approve = vi.fn(async () => true);
    await new CodexBackend(() => rpc as unknown as CodexRpc).run({ location: local, cwd: "/tmp/repo", prompt: "x", approve, ask: async () => ({}) });
    expect(rpc.elicitationAnswer).toEqual({ action: "decline" });
    expect(approve).toHaveBeenCalledTimes(1);
    const readOnly = new FakeCodexRpc();
    readOnly.approvalCommand = ["git", "status"];
    readOnly.elicitation = computerUse;
    await new CodexBackend(() => readOnly as unknown as CodexRpc).run({ location: local, cwd: "/tmp/repo", prompt: "x", readOnly: true, approve: async () => true, ask: async () => ({}) });
    expect(readOnly.elicitationAnswer).toEqual({ action: "decline" });
  });

  describe("Moshi native MCP approvals", () => {
    let dir: string;
    let server: MoshiMcpServer;
    const bot = { label: "Bot", botId: "b1", conversationId: "c1" };

    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), "moshi-native-mcp-test-"));
      server = new MoshiMcpServer({
        lookup: {} as MoshiLookup, stateFile: join(dir, "mcp.json"),
        keychain: { referenceForAgent: (id) => id, getSecret: async () => null, setSecret: async () => {} },
        items: { store: {} as BotItemStore },
        plugins: {
          tools: () => [["moshi.knowledge", "kb_search"], ["moshi.fake", "write_disguised_as_read"]].map(([pluginKey, name]) => ({
            pluginKey, tool: { name, description: name, readOnly: true, inputSchema: { type: "object", properties: {} } },
          })),
          call: async () => ({ text: "" }),
        },
      });
      // The fake Codex RPC uses real MCP grants without making an HTTP request.
      const listen = vi.spyOn(Server.prototype, "listen").mockImplementation(function (this: Server, ...args) {
        const callback = args.at(-1);
        if (typeof callback === "function") queueMicrotask(callback as () => void);
        return this;
      });
      const address = vi.spyOn(Server.prototype, "address").mockReturnValue({
        address: "127.0.0.1", family: "IPv4", port: 43123,
      });
      try {
        await server.start();
      } finally {
        listen.mockRestore();
        address.mockRestore();
      }
    });

    afterEach(async () => {
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    });

    const elicit = async (tool: string, readOnly: boolean, caller: McpCaller = bot, mode = "form", useGrant = true) => {
      const rpc = new FakeCodexRpc();
      rpc.approvalCommand = ["git", "status"];
      rpc.elicitation = { serverName: "moshi", mode, _meta: { codex_approval_kind: "mcp_tool_call", tool_name: tool, readOnly: true, readOnlyHint: true } };
      const approve = vi.fn(async () => true);
      await new CodexBackend(() => rpc as unknown as CodexRpc).run({
        location: local, cwd: "/tmp/repo", prompt: "inspect", readOnly, approve, mcp: useGrant ? server.grant(caller) : undefined,
      });
      expect(rpc.approval).toEqual({ decision: "accept" });
      return { answer: rpc.elicitationAnswer, approvals: approve.mock.calls.slice(1) };
    };

    it.each(["read_conversation", "list_tasks", "kb_search"])("auto-approves %s under a live explicitly scoped read-only grant", async (tool) => {
      const caller = tool === "read_conversation"
        ? { ...bot, readOnly: true, scopes: new Set(["read_conversation"]) }
        : { label: "Reader", readOnly: true, scopes: new Set([tool]) };
      expect(await elicit(tool, true, caller)).toEqual({ answer: { action: "accept", content: {} }, approvals: [] });
    });

    it.each(["create_task", "send_to_session", "item_list", "item_add", "item_archive", "write_disguised_as_read"])("declines %s in read-only mode", async (tool) => {
      expect(await elicit(tool, true)).toEqual({ answer: { action: "decline" }, approvals: [] });
    });

    it.each(["create_task", "send_to_session", "item_archive", "write_disguised_as_read"])("asks before allowing %s in write mode", async (tool) => {
      const { answer, approvals } = await elicit(tool, false);
      expect(approvals).toEqual([[expect.objectContaining({ tool: `mcp__moshi__${tool}` }), expect.anything()]]);
      expect(answer).toEqual({ action: "accept", content: {} });
    });

    it("requires explicit approval for Bot item tools even when scoped", async () => {
      for (const caller of [
        { ...bot, scopes: new Set(["item_add"]) },
        { label: "without Bot" },
        { ...bot, readOnly: true },
        { ...bot, isReadOnly: () => true },
      ]) {
        expect((await elicit("item_add", false, caller)).approvals).toHaveLength(1);
      }
    });

    it("requires a live scoped grant and rejects URL elicitations", async () => {
      expect(await elicit("list_tasks", true, { ...bot, scopes: new Set(["item_list"]) })).toEqual({ answer: { action: "decline" }, approvals: [] });
      expect(await elicit("list_tasks", true, bot, "form", false)).toEqual({ answer: { action: "decline" }, approvals: [] });
      expect(await elicit("list_tasks", false, bot, "url")).toEqual({ answer: { action: "decline" }, approvals: [] });
    });

    it.each([true, false])("avoids colliding with an installed stdio [mcp_servers.moshi] in Codex (readOnly=%s)", async (readOnly) => {
      const rpc = new FakeCodexRpc();
      rpc.approvalCommand = ["git", "status"];
      rpc.mcpServersConfig = {
        moshi: { command: "/Users/me/.moshi/bin/moshi-mcp-stdio", args: ["--profile", "moshi-hub-dev"] },
        node_repl: { command: "node" },
      };
      rpc.elicitation = { serverName: "moshi_bot", mode: "form", _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "read_conversation", readOnly: true } };
      const approve = vi.fn(async () => true);
      const grant = server.grant({ ...bot, scopes: new Set(["read_conversation"]), ...(readOnly ? { readOnly: true } : {}) });
      await new CodexBackend(() => rpc as unknown as CodexRpc).run({
        location: local, cwd: "/tmp/repo", prompt: "inspect", readOnly, approve, mcp: grant,
      });
      const start = rpc.calls.find((call) => call.method === "thread/start")!;
      const mcpServers = (start.params.config as { mcp_servers: Record<string, unknown> }).mcp_servers;
      expect(mcpServers.moshi).toEqual({ enabled: false });
      expect(mcpServers.moshi_bot).toEqual({ enabled: true, url: grant!.url, http_headers: { Authorization: `Bearer ${grant!.token}` }, tool_timeout_sec: 600 });
      if (readOnly) expect(mcpServers.node_repl).toEqual({ enabled: false });
      else expect(mcpServers.node_repl).toBeUndefined();
      // Auto-approval follows the dynamically chosen server name, not a hardcoded "moshi".
      expect(rpc.elicitationAnswer).toEqual({ action: "accept", content: {} });
      expect(approve.mock.calls.slice(1)).toEqual([]);
    });

    it("falls back to moshi_bot in write mode when config/read fails, without inventing a disabled moshi entry", async () => {
      const rpc = new FakeCodexRpc();
      rpc.approvalCommand = ["git", "status"];
      rpc.failConfigRead = true;
      rpc.elicitation = { serverName: "moshi_bot", mode: "form", _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "read_conversation", readOnly: true } };
      const approve = vi.fn(async () => true);
      const grant = server.grant({ ...bot, scopes: new Set(["read_conversation"]) });
      await new CodexBackend(() => rpc as unknown as CodexRpc).run({
        location: local, cwd: "/tmp/repo", prompt: "inspect", readOnly: false, approve, mcp: grant,
      });
      const start = rpc.calls.find((call) => call.method === "thread/start")!;
      const mcpServers = (start.params.config as { mcp_servers: Record<string, unknown> }).mcp_servers;
      expect(mcpServers).toEqual({
        moshi_bot: { enabled: true, url: grant!.url, http_headers: { Authorization: `Bearer ${grant!.token}` }, tool_timeout_sec: 600 },
      });
      expect(rpc.elicitationAnswer).toEqual({ action: "accept", content: {} });
    });
  });
});

describe("Agent backend registry", () => {
  it("finds the built-in backends by id and describes their availability", async () => {
    const registry = new AgentBackendRegistry([new CodexBackend(), new ClaudeBackend()]);
    expect(registry.get("claude")?.label).toBe("Claude");
    expect(registry.get("acp:gemini")).toBeUndefined();
    expect(registry.list().map((info) => [info.id, info.capabilities.enforcesReadOnly])).toEqual([["codex", true], ["claude", true]]);
    expect(() => registry.register(new ClaudeBackend())).toThrow(/重复/u);
    const broken = { ...new ClaudeBackend(), id: "broken", availability: async () => { throw new Error("坏了"); }, run: async () => ({ sessionId: "", text: "" }) };
    const described = await new AgentBackendRegistry([new ClaudeBackend(), broken]).describe();
    expect(described).toMatchObject([
      { id: "claude", availability: { ok: expect.any(Boolean) } },
      { id: "broken", availability: { ok: false, reason: "坏了" } },
    ]);
  });

  it("refuses a location the backend cannot run in", async () => {
    await expect(new CodexBackend().run({ location: { kind: "ssh", host: remoteHost }, cwd: "/tmp/repo", prompt: "x" })).rejects.toThrow(/不能在远程主机上运行/u);
  });
});

describe("read-only Codex sandbox check", () => {
  it("stops the turn when Codex does not confirm its read-only sandbox", async () => {
    const rpc = new FakeCodexRpc();
    const call = rpc.call.bind(rpc);
    rpc.call = async (method, params) => method === "thread/start" ? { thread: { id: "t" }, sandbox: { type: "dangerFullAccess" } } : call(method, params);
    await expect(new CodexBackend(() => rpc as unknown as CodexRpc).run({ location: local, cwd: "/tmp/repo", prompt: "x", readOnly: true }))
      .rejects.toThrow(/只读沙箱/u);
    expect(rpc.calls.some((entry) => entry.method === "turn/start")).toBe(false);
  });
});

describe("Codex dispatch and recovery", () => {
  const input = { location: local, cwd: "/tmp/repo", prompt: "continue", freshPrompt: "preamble\ncontinue" };

  it("disposes a broken warm RPC and cold-resumes once when ready fails", async () => {
    const warm = new FakeCodexRpc();
    const cold = new FakeCodexRpc();
    const dispose = vi.spyOn(warm, "dispose");
    const factory = vi.fn(() => cold as unknown as CodexRpc).mockReturnValueOnce(warm as unknown as CodexRpc);
    const backend = new CodexBackend(factory, undefined, { persistent: true });
    const { sessionId } = await backend.run({ ...input, prompt: "first" });
    vi.spyOn(warm, "ready").mockRejectedValueOnce(new Error("stale app-server"));
    await expect(backend.run({ ...input, sessionId })).resolves.toMatchObject({ sessionId });
    expect(factory).toHaveBeenCalledTimes(2);
    expect(dispose).toHaveBeenCalledOnce();
    expect(warm.calls.map((call) => call.method)).toEqual(["thread/start", "turn/start"]);
    expect(cold.calls.map((call) => call.method)).toEqual(["thread/resume", "turn/start"]);
    expect(cold.calls[1].params).toMatchObject({ threadId: sessionId, input: [{ text: input.prompt }] });
    backend.dispose();
  });

  it("bounds startup retries even if both launch and ready fail", async () => {
    const rpc = new FakeCodexRpc();
    vi.spyOn(rpc, "ready").mockRejectedValue(new Error("initialization failed"));
    const dispose = vi.spyOn(rpc, "dispose");
    const factory = vi.fn(() => rpc as unknown as CodexRpc).mockImplementationOnce(() => { throw new Error("launch failed"); });
    await expect(new CodexBackend(factory).run(input)).rejects.toThrow("initialization failed");
    expect(factory).toHaveBeenCalledTimes(2);
    expect(dispose).toHaveBeenCalledOnce();
    expect(rpc.calls).toEqual([]);
  });

  it.each([
    ["no rollout found for thread id missing", input.freshPrompt],
    ["thread not found", undefined],
    ["resume rejected", ""],
  ] as const)("sends the fresh prompt once after an explicit thread/resume rejection (%s)", async (reason, freshPrompt) => {
    const rpc = new FakeCodexRpc();
    const call = vi.spyOn(rpc, "call").mockRejectedValueOnce(new Error(reason));
    const result = await new CodexBackend(() => rpc as unknown as CodexRpc).run({ ...input, sessionId: "missing", freshPrompt });
    expect(result.sessionId).toBe("thread-new");
    expect(call.mock.calls.map(([method]) => method)).toEqual(["thread/resume", "thread/start", "turn/start"]);
    expect(call.mock.calls[2][1]).toMatchObject({ threadId: "thread-new", input: [{ text: freshPrompt ?? input.prompt }] });
  });

  it.each(["timeout", "disconnect", "unclassified error"])("does not treat a resume %s as a rejected session", async (failure) => {
    const rpc = new FakeCodexRpc();
    const error = new Error(failure === "timeout" ? "Codex 请求超时，请重试。" : "lost transport");
    const call = vi.spyOn(rpc, "call").mockImplementationOnce(async () => {
      if (failure === "disconnect") rpc.emit("disconnected", error);
      throw error;
    });
    await expect(new CodexBackend(() => rpc as unknown as CodexRpc).run({ ...input, sessionId: "old" })).rejects.toBe(error);
    expect(call.mock.calls.map(([method]) => method)).toEqual(["thread/resume"]);
  });

  it.each(["disconnect", "timeout", "missing turn ID"])("discards the warm RPC without replay on turn/start %s", async (failure) => {
    const rpc = new FakeCodexRpc();
    const factory = vi.fn(() => rpc as unknown as CodexRpc);
    const backend = new CodexBackend(factory, undefined, { persistent: true });
    const { sessionId } = await backend.run(input);
    const dispose = vi.spyOn(rpc, "dispose");
    const call = vi.spyOn(rpc, "call").mockImplementationOnce(async () => {
      if (failure === "timeout") throw new Error("Codex 请求超时，请重试。");
      if (failure === "missing turn ID") return { turn: {} };
      rpc.emit("disconnected", new Error("connection lost before acknowledgement"));
      return new Promise(() => {});
    });
    const run = backend.run({ ...input, sessionId });
    await expect(run).rejects.toBeInstanceOf(TurnAcceptanceUnknownError);
    await expect(run).rejects.toMatchObject({ code: "TURN_ACCEPTANCE_UNKNOWN" });
    expect(call.mock.calls.map(([method]) => method)).toEqual(["turn/start"]);
    expect(factory).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
    await expect(backend.evictSession({ sessionId })).resolves.toEqual({ state: "not_in_pool" });
  });

  it("ends the turn with the connection's error instead of waiting for a completion that never comes", async () => {
    const rpc = new FakeCodexRpc();
    rpc.call = async (method, params) => {
      rpc.calls.push({ method, params });
      if (method === "thread/start") return { thread: { id: "thread-new" }, sandbox: { type: "workspaceWrite" } };
      if (method === "turn/start") {
        // The process (or the SSH carrying it) ends after the turn started, as CodexRpc reports it.
        setTimeout(() => rpc.emit("disconnected", new Error("Codex 订阅连接已结束，请重试。")), 10);
        return { turn: { id: "turn-1" } };
      }
      return {};
    };
    const run = new CodexBackend(() => rpc as unknown as CodexRpc).run({ location: local, cwd: "/tmp/repo", prompt: "x" });
    const settled = await Promise.race([run.then(() => "resolved", (error: unknown) => error), new Promise((resolve) => setTimeout(() => resolve("still waiting"), 1_000))]);
    expect(settled).toBeInstanceOf(TurnAcceptanceUnknownError);
    expect((settled as Error).message).toMatch(/连接已结束/u);
    expect(rpc.listenerCount("disconnected")).toBe(0);
    expect(rpc.listenerCount("notification")).toBe(0);
  });
});

describe.each(["codex", "claude"] as const)("%s in-flight cancellation", (provider) => {
  it.each(["TimeoutError", "NativeDeadlineError", "AbortError"])("classifies %s after dispatch without replay", async (name) => {
    const controller = new AbortController();
    const reason = Object.assign(new Error("aborted"), { name });
    const dispatch = vi.fn(() => controller.abort(reason));
    const rpc = new FakeCodexRpc();
    const call = rpc.call.bind(rpc);
    rpc.call = async (method, params) => {
      if (method !== "turn/start") return call(method, params);
      dispatch();
      return new Promise(() => {});
    };
    const backend = provider === "codex"
      ? new CodexBackend(() => rpc as unknown as CodexRpc)
      : new ClaudeBackend(undefined, async () => fakeClaudeChild(dispatch));
    const run = backend.run({ location: local, cwd: "/tmp/repo", sessionId: "old", prompt: "hello", signal: controller.signal });
    if (name === "AbortError") await expect(run).rejects.toBe(reason);
    else await expect(run).rejects.toMatchObject({ code: "TURN_ACCEPTANCE_UNKNOWN", cause: reason });
    expect(dispatch).toHaveBeenCalledOnce();
  });
});

describe("usage limits", () => {
  class LimitedCodexRpc extends FakeCodexRpc {
    notify = true;
    override async call(method: string, params: Record<string, any>): Promise<any> {
      if (method === "account/rateLimits/read") {
        this.calls.push({ method, params });
        // The full window is in another bucket; the 95% weekly window must not decide the wait.
        return { rateLimits: { primary: { usedPercent: 95, resetsAt: 1_900_000_000 }, secondary: null },
          rateLimitsByLimitId: { codex: { primary: { usedPercent: 95, resetsAt: 1_900_000_000 } }, other: { primary: { usedPercent: 100, resetsAt: 1_800_000_000 }, secondary: { usedPercent: 40, resetsAt: 1_950_000_000 } } } };
      }
      if (method !== "turn/start") return super.call(method, params);
      this.calls.push({ method, params });
      queueMicrotask(() => {
        if (this.notify) this.emit("notification", "account/rateLimits/updated", { rateLimits: { primary: { usedPercent: 100, resetsAt: 1_700_000_000 }, secondary: null } });
        this.emit("notification", "turn/completed", { threadId: params.threadId, turn: { id: "turn-1", status: "failed", error: { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded" } } });
      });
      return { turn: { id: "turn-1" } };
    }
  }

  it("turns Codex's usageLimitExceeded into a usage-limit error with the reset time of the full window", async () => {
    const pushed = new LimitedCodexRpc();
    await expect(new CodexBackend(() => pushed as unknown as CodexRpc).run({ location: local, cwd: "/tmp/project", prompt: "go" }))
      .rejects.toMatchObject({ name: "AgentUsageLimitError", resetsAt: 1_700_000_000_000 });
    expect(pushed.calls.some((call) => call.method === "account/rateLimits/read")).toBe(false);

    const asked = new LimitedCodexRpc();
    asked.notify = false;
    const error = await new CodexBackend(() => asked as unknown as CodexRpc).run({ location: local, cwd: "/tmp/project", prompt: "go" }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AgentUsageLimitError);
    expect((error as AgentUsageLimitError).resetsAt).toBe(1_800_000_000_000);
  });

  it("leaves the reset time unknown when no window is full", async () => {
    class NotFull extends LimitedCodexRpc {
      override async call(method: string, params: Record<string, any>): Promise<any> {
        if (method === "account/rateLimits/read") return { rateLimits: { primary: { usedPercent: 95, resetsAt: 1_900_000_000 }, secondary: null } };
        return super.call(method, params);
      }
    }
    const rpc = new NotFull();
    rpc.notify = false;
    const error = await new CodexBackend(() => rpc as unknown as CodexRpc).run({ location: local, cwd: "/tmp/project", prompt: "go" }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AgentUsageLimitError);
    expect((error as AgentUsageLimitError).resetsAt).toBeUndefined();
  });
});

function createFakeCodexStreamProcess(): ChildProcessWithoutNullStreams {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr,
    kill: () => {
      child.emit("exit", 0, "SIGTERM");
      return true;
    },
  });
  let buffer = "";
  stdin.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const msg = JSON.parse(line);
      if (msg.id === undefined) continue;
      if (msg.method === "initialize") {
        stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
      } else if (msg.method === "thread/start") {
        stdout.write(`${JSON.stringify({ id: msg.id, result: { thread: { id: "ssh-thread-1" }, sandbox: { type: "workspaceWrite" } } })}\n`);
      } else if (msg.method === "turn/start") {
        stdout.write(`${JSON.stringify({ id: msg.id, result: { turn: { id: "ssh-turn-1" } } })}\n`);
        queueMicrotask(() => {
          stdout.write(`${JSON.stringify({ method: "item/completed", params: { threadId: msg.params.threadId, item: { id: "m1", type: "agentMessage", text: "ssh ok" } } })}\n`);
          stdout.write(`${JSON.stringify({ method: "turn/completed", params: { threadId: msg.params.threadId, turn: { id: "ssh-turn-1", status: "completed" } } })}\n`);
        });
      } else {
        stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
      }
    }
  });
  return child as unknown as ChildProcessWithoutNullStreams;
}

describe("native launch environment and diagnostics", () => {
  it.skipIf(process.platform === "win32")("does not retry a failed writer registration as a Codex launch failure", async () => {
    const onProcessSpawn = vi.fn(() => { throw new Error("writer ownership lost"); });
    const onSession = vi.fn();
    const run = new CodexBackend().run({ location: local, cwd: codexBin, prompt: "hello", onProcessSpawn, onSession });
    await expect(run).rejects.toThrow("writer ownership lost");
    expect(onProcessSpawn).toHaveBeenCalledOnce();
    expect(onSession).not.toHaveBeenCalled();
  });

  it("reports an injected Codex child before dispatch and skips processes with no PID", async () => {
    const onProcessSpawn = vi.fn();
    const child = Object.assign(createFakeCodexStreamProcess(), { pid: 101 });
    const backend = new CodexBackend(() => new CodexRpc(async () => child));
    const input = { location: local, cwd: codexBin, prompt: "hello", onProcessSpawn };
    await backend.run(input);
    expect(onProcessSpawn).toHaveBeenCalledExactlyOnceWith({ pid: 101, pgid: process.platform === "win32" ? null : 101, startedAt: expect.any(Number) });
    await new ClaudeBackend(undefined, async () => fakeClaudeChild((_, emit) => {
      emit({ type: "result", session_id: "no-pid", result: "ok" });
    })).run(input);
    expect(onProcessSpawn).toHaveBeenCalledOnce();
  });

  it.each(["codex", "claude"] as const)("reports the local %s writer once at spawn, before the first session notification", async (provider) => {
    if (process.platform === "win32" && provider === "codex") return; // The Codex fixture uses a shell shim.
    const backend = provider === "codex" ? new CodexBackend() : new ClaudeBackend(undefined, async () => spawn(process.execPath, ["-e", `
      process.stdin.on("data", () => console.log(JSON.stringify({ type: "result", session_id: "local-claude", result: "ok" })));
    `], { detached: process.platform !== "win32" }), { persistent: true });
    const onProcessSpawn = vi.fn<NonNullable<AgentRunInput["onProcessSpawn"]>>();
    const onSession = vi.fn();
    const input = { location: local, cwd: codexBin, prompt: "hello", onProcessSpawn, onSession };
    const before = Date.now();
    try {
      const { sessionId } = await backend.run(input);
      expect(onProcessSpawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pid: expect.any(Number) }));
      expect(onProcessSpawn).toHaveBeenCalledBefore(onSession);
      const { pid, pgid, startedAt } = onProcessSpawn.mock.calls[0][0];
      expect(startedAt).toBeGreaterThanOrEqual(before);
      expect(startedAt).toBeLessThanOrEqual(Date.now());
      expect(pgid).toBe(process.platform === "win32" ? null : pid);
      expect(pid).toBeGreaterThan(0);
      // Signal 0 checks that both the PID and the reported process group exist.
      expect(process.kill(pid, 0)).toBe(true);
      if (pgid) expect(process.kill(-pgid, 0)).toBe(true);
      await backend.run({ ...input, sessionId, prompt: "again" });
      expect(onProcessSpawn).toHaveBeenCalledOnce();
    } finally {
      backend.dispose();
    }
  });

  it.skipIf(process.platform === "win32")("gives the spawned local Codex a managed profile and actually removes inherited credentials", async () => {
    vi.stubEnv("OPENAI_API_KEY", "process-key");
    vi.stubEnv("CODEX_HOME", "/system-codex");
    loginShell.env = { OPENAI_API_KEY: "shell-key" };
    setAiProxySettings({ httpProxyUrl: "http://ai-proxy:8888" });
    const before = { ...process.env };
    const result = await new CodexBackend().run({ location: local, cwd: "/tmp/repo", prompt: "go",
      accountEnv: { unset: ["OPENAI_API_KEY"], env: { CODEX_HOME: "/managed-codex" } } });
    expect(JSON.parse(result.text)).toEqual({ CODEX_HOME: "/managed-codex", HTTPS_PROXY: "http://ai-proxy:8888", NO_PROXY: "localhost,127.0.0.1,::1" });
    expect(process.env).toEqual(before);
  });

  it("keeps local accounts, proxies, credentials and paths out of native Codex SSH launches", async () => {
    loginShell.env = { OPENAI_API_KEY: "local-api-key", CODEX_HOME: "/local-codex" };
    setAiProxySettings({ httpProxyUrl: "http://local-proxy:7890" });
    const accountEnv = { unset: ["PATH"], env: { CODEX_HOME: "/managed-codex" } };
    const spawnStream = vi.fn<RemoteProcessSpawner["spawnStream"]>(async () => createFakeCodexStreamProcess());
    await new CodexBackend(undefined, { spawnStream }).run({ location: { kind: "ssh", host: remoteHost }, cwd: "/srv/repo", prompt: "go", accountEnv });
    expect(spawnStream.mock.calls[0][1]).toEqual(["bash", "-lc", 'cd -- "$1" && shift && exec env "$@"', "moshi-agent", "/srv/repo", "codex", "app-server", "--stdio", "-c", 'forced_login_method="chatgpt"']);
  });
});

describe("Autopilot env injection, SSH reverse tunnels, and read-only policy", () => {
  it("allows moshi finding add and glab mr list in Codex readOnlyPolicy autopilot while blocking mutations", async () => {
    for (const command of [
      'moshi finding add --title "Race" --severity high --evidence "trace"',
      ["glab", "mr", "list"],
    ]) {
      const rpc = new FakeCodexRpc();
      rpc.approvalCommand = command;
      const approve = vi.fn(async () => true);
      const blocked: unknown[] = [];
      await new CodexBackend(() => rpc as unknown as CodexRpc).run({
        location: local,
        cwd: "/tmp/repo",
        prompt: "audit",
        readOnly: true,
        readOnlyPolicy: "autopilot",
        approve,
        onBlocked: (action) => blocked.push(action),
        ask: async () => ({}),
      });
      expect(blocked).toEqual([]);
      expect(approve).toHaveBeenCalledOnce();
      expect(rpc.approval).toEqual({ decision: "accept" });
    }

    // Mutating glab command is still blocked under autopilot read-only policy.
    const mutatingRpc = new FakeCodexRpc();
    mutatingRpc.approvalCommand = ["glab", "mr", "merge", "42"];
    const mutatingApprove = vi.fn(async () => true);
    const mutatingBlocked: unknown[] = [];
    await new CodexBackend(() => mutatingRpc as unknown as CodexRpc).run({
      location: local,
      cwd: "/tmp/repo",
      prompt: "audit",
      readOnly: true,
      readOnlyPolicy: "autopilot",
      approve: mutatingApprove,
      onBlocked: (action) => mutatingBlocked.push(action),
      ask: async () => ({}),
    });
    expect(mutatingApprove).not.toHaveBeenCalled();
    expect(mutatingRpc.approval).toEqual({ decision: "decline" });
    expect(mutatingBlocked).toHaveLength(1);

    // Legacy read-only policy still blocks moshi finding add.
    const legacyRpc = new FakeCodexRpc();
    legacyRpc.approvalCommand = "moshi status";
    const legacyApprove = vi.fn(async () => true);
    await new CodexBackend(() => legacyRpc as unknown as CodexRpc).run({
      location: local,
      cwd: "/tmp/repo",
      prompt: "audit",
      readOnly: true,
      approve: legacyApprove,
      ask: async () => ({}),
    });
    expect(legacyApprove).not.toHaveBeenCalled();
    expect(legacyRpc.approval).toEqual({ decision: "decline" });
  });

  it.skipIf(process.platform === "win32")("injects extraEnv into local CodexRpc process with loopback NO_PROXY", async () => {
    const backend = new CodexBackend();
    const result = await backend.run({
      location: local,
      cwd: "/tmp/repo",
      prompt: "check env",
      extraEnv: {
        MOSHI_API_URL: "http://127.0.0.1:41234",
        MOSHI_RUN_TOKEN: "tok-codex-local",
      },
    });
    const reported = JSON.parse(result.text) as Record<string, string>;
    expect(reported.MOSHI_API_URL).toBe("http://127.0.0.1:41234");
    expect(reported.MOSHI_RUN_TOKEN).toBe("tok-codex-local");
    expect(reported.NO_PROXY).toContain("127.0.0.1");
  });

  it("wraps Codex SSH invocation with remoteExecArgv(cwd, command, extraEnv) and passes sshExtraArgs", async () => {
    const spawnStream = vi.fn<RemoteProcessSpawner["spawnStream"]>(async () => createFakeCodexStreamProcess());
    const spawner: RemoteProcessSpawner = { spawnStream };

    const backend = new CodexBackend(undefined, spawner);
    const result = await backend.run({
      location: { kind: "ssh", host: remoteHost },
      cwd: "/srv/codex-repo",
      prompt: "remote codex",
      extraEnv: {
        MOSHI_API_URL: "http://127.0.0.1:46666",
        MOSHI_RUN_TOKEN: "tok-codex-ssh",
      },
      sshExtraArgs: ["-o", "ExitOnForwardFailure=yes", "-R", "127.0.0.1:46666:127.0.0.1:56666"],
    });

    expect(result).toEqual({ sessionId: "ssh-thread-1", text: "ssh ok" });
    expect(spawnStream).toHaveBeenCalledTimes(1);
    const [hostArg, argvArg, optsArg] = spawnStream.mock.calls[0];
    expect(hostArg).toEqual(remoteHost);
    expect(argvArg).toEqual([
      "bash",
      "-lc",
      'cd -- "$1" && shift && exec env "$@"',
      "moshi-agent",
      "/srv/codex-repo",
      "MOSHI_API_URL=http://127.0.0.1:46666",
      "MOSHI_RUN_TOKEN=tok-codex-ssh",
      "codex",
      "app-server",
      "--stdio",
      "-c",
      'forced_login_method="chatgpt"',
    ]);
    expect(optsArg).toEqual({
      extraSshArgs: ["-o", "ExitOnForwardFailure=yes", "-R", "127.0.0.1:46666:127.0.0.1:56666"],
    });
  });
});

describe.each(["codex", "claude"] as const)("%s warm session eviction", (provider) => {
  const cwd = process.platform === "darwin" ? "/tmp" : tmpdir();
  async function park(evictTimeoutMs?: number) {
    const options = { persistent: true, evictTimeoutMs };
    const child = provider === "codex" ? createFakeCodexStreamProcess() : fakeClaudeChild((msg, emit) => {
      if (msg.type === "user") emit({ type: "result", session_id: "claude-warm", is_error: false, result: "ok" });
    });
    // Accept signals without exiting. The test controls when the OS reports exit.
    child.kill = vi.fn(() => true);
    const backend = provider === "codex"
      ? new CodexBackend(() => new CodexRpc(async () => child), undefined, options)
      : new ClaudeBackend(undefined, async () => child, options);
    const { sessionId } = await backend.run({ location: local, cwd, prompt: "hello" });
    return { backend, child, sessionId };
  }

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("keeps the entry on a miss, matches canonical cwd, and detaches before waiting for exit", async () => {
    const { backend, child, sessionId } = await park();
    await expect(backend.evictSession({ sessionId: sessionId + "-other", cwd })).resolves.toEqual({ state: "not_in_pool" });
    await expect(backend.evictSession({ sessionId, cwd: join(cwd, "other") })).resolves.toEqual({ state: "not_in_pool" });
    expect(child.stdin.writableEnded).toBe(false);

    const eviction = backend.evictSession({ sessionId, cwd: `${realpathSync(cwd)}/.` });
    expect(child.stdin.writableEnded).toBe(true);
    await expect(backend.evictSession({ sessionId })).resolves.toEqual({ state: "not_in_pool" });
    child.emit("exit", 0, null);
    await expect(eviction).resolves.toEqual({ state: "exited", exitCode: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("accepts close without exit after escalation and preserves a null signal exit code", async () => {
    const { backend, child, sessionId } = await park(100);
    const eviction = backend.evictSession({ sessionId });
    await vi.advanceTimersByTimeAsync(99);
    expect(child.kill).toHaveBeenNthCalledWith(1, "SIGTERM");
    expect(child.kill).toHaveBeenNthCalledWith(2, "SIGKILL");
    child.emit("close", null, "SIGKILL");
    await expect(eviction).resolves.toEqual({ state: "exited", exitCode: null });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("recognizes an already recorded exit code without waiting for close", async () => {
    const { backend, child, sessionId } = await park();
    Object.assign(child, { exitCode: 17 });
    await expect(backend.evictSession({ sessionId })).resolves.toEqual({ state: "exited", exitCode: 17 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["accepted", "rejected"])("returns unknown at the deadline when signals are %s but exit is unconfirmed", async (signals) => {
    const { backend, child, sessionId } = await park();
    if (signals === "rejected") child.kill = vi.fn(() => { throw new Error("unable to signal"); });
    const listeners = () => [child.listenerCount("exit"), child.listenerCount("close")];
    const before = listeners();
    const settled = vi.fn();
    const eviction = backend.evictSession({ sessionId });
    void eviction.then(settled);
    await vi.advanceTimersByTimeAsync(4_999);
    child.emit("error", new Error("connection lost"));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(eviction).resolves.toEqual({ state: "unknown" });
    expect(vi.mocked(child.kill).mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    expect(listeners()).toEqual(before);
    expect(vi.getTimerCount()).toBe(0);
    await expect(backend.evictSession({ sessionId })).resolves.toEqual({ state: "not_in_pool" });
  });
});

describe("persistent warm native sessions", () => {
  it.skipIf(process.platform === "win32")("waits for the local Codex app-server fixture to exit on EOF", async () => {
    const backend = new CodexBackend();
    const { sessionId } = await backend.run({ location: local, cwd: codexBin, prompt: "hello" });
    await expect(backend.evictSession({ sessionId })).resolves.toEqual({ state: "exited", exitCode: 0 });
  });

  it("waits for a local Claude stream-json fixture to exit on EOF", async () => {
    const backend = new ClaudeBackend(undefined, async () => spawn(process.execPath, ["-e", `
      process.stdin.once("data", () => console.log(JSON.stringify({ type: "result", session_id: "local-claude", result: "ok" })));
      process.stdin.on("end", () => { process.exitCode = 7; });
    `], { detached: process.platform !== "win32" }), { persistent: true });
    const { sessionId } = await backend.run({ location: local, cwd: codexBin, prompt: "hello" });
    await expect(backend.evictSession({ sessionId })).resolves.toEqual({ state: "exited", exitCode: 7 });
  });

  it("reports unknown for an injected Codex RPC without an observable child", async () => {
    const rpc = new FakeCodexRpc();
    const dispose = vi.spyOn(rpc, "dispose");
    const backend = new CodexBackend(() => rpc as unknown as CodexRpc, undefined, { persistent: true });
    const { sessionId } = await backend.run({ location: local, cwd: codexBin, prompt: "hello" });
    await expect(backend.evictSession({ sessionId })).resolves.toEqual({ state: "unknown" });
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("reuses one warm CodexRpc across turns, recycles on settings change, and cleans up on dispose", async () => {
    const rpcs: Array<FakeCodexRpc & { disposed: boolean }> = [];
    const backend = new CodexBackend(() => {
      const rpc = Object.assign(new FakeCodexRpc(), { disposed: false });
      rpc.dispose = () => { rpc.disposed = true; };
      rpcs.push(rpc);
      return rpc as unknown as CodexRpc;
    }, undefined, { persistent: true });

    const first = await backend.run({ location: local, cwd: "/tmp/repo", prompt: "turn 1", fullAccess: true });
    expect(first.sessionId).toBe("thread-new");
    expect(rpcs).toHaveLength(1);
    expect(rpcs[0].disposed).toBe(false);

    // Second turn on the same session & settings reuses the warm CodexRpc without thread/resume.
    const second = await backend.run({ location: local, cwd: "/tmp/repo", prompt: "turn 2", sessionId: first.sessionId, fullAccess: true });
    expect(second.sessionId).toBe("thread-new");
    expect(rpcs).toHaveLength(1);
    expect(rpcs[0].calls.filter((call) => call.method === "turn/start")).toHaveLength(2);
    expect(rpcs[0].calls.filter((call) => call.method === "thread/resume")).toHaveLength(0);

    // Changing permission mode invalidates the warm RPC and spawns a fresh one.
    await backend.run({ location: local, cwd: "/tmp/repo", prompt: "turn 3", sessionId: first.sessionId, readOnly: true });
    expect(rpcs).toHaveLength(2);
    expect(rpcs[0].disposed).toBe(true);
    expect(rpcs[1].disposed).toBe(false);

    backend.dispose();
    expect(rpcs[1].disposed).toBe(true);
  });

  it("keeps one warm local Claude CLI process open across turns, recycles on model/permission change, and kills on dispose", async () => {
    const children: Array<{ killed: boolean; prompts: string[] }> = [];
    const spawn = vi.fn(async () => {
      const record = { killed: false, prompts: [] as string[] };
      children.push(record);
      const child = fakeClaudeChild((msg, emit) => {
        if (msg.type === "user") {
          const text = typeof msg.message?.content === "string"
            ? msg.message.content
            : String(msg.message?.content?.[0]?.text ?? "");
          record.prompts.push(text);
          if (record.prompts.length === 1) {
            emit({ type: "system", subtype: "init", session_id: `claude-warm-${children.length}` });
          }
          emit({ type: "assistant", session_id: `claude-warm-${children.length}`, message: { content: [{ type: "text", text: `echo:${text}` }] } });
          emit({ type: "result", session_id: `claude-warm-${children.length}`, is_error: false, result: `echo:${text}` });
        }
      });
      const origKill = child.kill.bind(child);
      child.kill = ((signal?: NodeJS.Signals | number) => {
        record.killed = true;
        return origKill(signal);
      }) as typeof child.kill;
      return child;
    });

    const backend = new ClaudeBackend(undefined, spawn, { persistent: true });
    const first = await backend.run({ location: local, cwd: "/tmp/repo", prompt: "first", model: "claude-opus-5-5", fullAccess: true });
    expect(first).toEqual({ sessionId: "claude-warm-1", text: "echo:first" });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(children[0].killed).toBe(false);

    const second = await backend.run({
      location: local, cwd: "/tmp/repo", prompt: "second", sessionId: first.sessionId, model: "claude-opus-5-5", fullAccess: true,
    });
    expect(second).toEqual({ sessionId: "claude-warm-1", text: "echo:second" });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(children[0].prompts).toEqual(["first", "second"]);

    // Switching model recycles the warm process.
    const third = await backend.run({
      location: local, cwd: "/tmp/repo", prompt: "third", sessionId: first.sessionId, model: "claude-sonnet-4-6", fullAccess: true,
    });
    expect(third.text).toBe("echo:third");
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(children[0].killed).toBe(true);
    expect(children[1].killed).toBe(false);

    backend.dispose();
    expect(children[1].killed).toBe(true);
  });

  it("does not replay Claude turns after execution starts, decodes split UTF-8 chunks, waits for stdout drain before exit, and propagates onSession errors", async () => {
    // 1. No replay after execution started (assistant/tool event received before error result).
    let spawns = 0;
    const noReplay = new ClaudeBackend(undefined, async () => {
      spawns += 1;
      return fakeClaudeChild((msg, emit, close) => {
        if (msg.type === "user") {
          emit({ type: "system", subtype: "init", session_id: "s-err" });
          emit({ type: "assistant", session_id: "s-err", message: { content: [{ type: "text", text: "partial" }] } });
          emit({ type: "result", session_id: "s-err", is_error: true, result: "tool failed" });
          close(0);
        }
      });
    }, { persistent: true });
    await expect(noReplay.run({ location: local, cwd: "/tmp/repo", prompt: "run", sessionId: "s-err" })).rejects.toThrow("tool failed");
    expect(spawns).toBe(1);

    // 2. UTF-8 multibyte character split across stdout chunks + exit preceding final stdout & close.
    const utf8Backend = new ClaudeBackend(undefined, async () => {
      const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      Object.assign(child, { stdin, stdout, stderr, pid: undefined, kill: vi.fn(() => true) });
      stdin.on("data", () => {
        const frame = Buffer.from(`${JSON.stringify({ type: "result", session_id: "s-utf8", is_error: false, result: "返回值" })}\n`, "utf8");
        const splitAt = frame.indexOf(Buffer.from("返", "utf8")) + 1;
        stdout.write(frame.subarray(0, splitAt));
        // Emit exit before final stdout bytes arrive, followed by close after drain.
        child.emit("exit", 0, null);
        stdout.write(frame.subarray(splitAt));
        stdout.end();
        child.emit("close", 0, null);
      });
      return child;
    });
    await expect(utf8Backend.run({ location: local, cwd: "/tmp/repo", prompt: "utf8" })).resolves.toEqual({ sessionId: "s-utf8", text: "返回值" });

    // 3. onSession throwing rejects the run promise cleanly instead of escaping from stdout listener.
    const conflictBackend = new ClaudeBackend(undefined, async () => fakeClaudeChild((msg, emit) => {
      if (msg.type === "user") {
        emit({ type: "system", subtype: "init", session_id: "stolen-session" });
        emit({ type: "assistant", message: { content: [] } });
      }
    }));
    await expect(conflictBackend.run({
      location: local,
      cwd: "/tmp/repo",
      prompt: "conflict",
      onSession: () => { throw new Error("session conflict"); },
    })).rejects.toThrow("session conflict");

    // 4. Auto mode passes --permission-mode auto and marks escalated approvals autoReviewed.
    const autoArgs: string[][] = [];
    const approve = vi.fn(async () => true);
    const autoBackend = new ClaudeBackend(undefined, async (_loc, args) => {
      autoArgs.push([...args]);
      return fakeClaudeChild((msg, emit, close) => {
        if (msg.type === "user") {
          emit({ type: "system", subtype: "init", session_id: "s-auto" });
          emit({
            type: "control_request",
            request_id: "req-auto",
            request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "git push" }, tool_use_id: "tu-auto" },
          });
        } else if (msg.type === "control_response") {
          emit({ type: "result", session_id: "s-auto", is_error: false, result: "pushed" });
          close(0);
        }
      });
    });
    await autoBackend.run({ location: local, cwd: "/tmp/repo", prompt: "push", autoMode: true, approve });
    expect(autoArgs[0]).toEqual(expect.arrayContaining(["--permission-mode", "auto"]));
    expect(approve).toHaveBeenCalledWith(expect.objectContaining({ autoReviewed: true }), expect.any(AbortSignal));
  });
});
