import { EventEmitter } from "node:events";
import { inferModelContextWindow } from "../../shared/model-context-window";
import { AgentProcess } from "./agent-process";
import { mkdtemp, writeFile, chmod, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AcpChat, acpPermissionPromptText, buildAcpArgs, decideAcpPermission } from "./acp-chat";
import { ChatTimeline, PromptQueue } from "./chat-timeline";
import type { ChatActivity, ChatSink } from "./connection";

const FAKE_ACP_SCRIPT = `
const readline = require("node:readline");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let pendingPerm = null;
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/load") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "First question" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "First answer" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Second question" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Second answer" } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-ses-1" } });
  } else if (msg.method === "session/prompt") {
    if (process.env.ACP_PROMPT_FILE) fs.writeFileSync(process.env.ACP_PROMPT_FILE, JSON.stringify(msg.params.prompt));
    if (process.env.SPAWN_CHILD_PID_FILE) {
      const sleeper = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
      fs.writeFileSync(process.env.SPAWN_CHILD_PID_FILE, String(sleeper.pid));
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-ses-1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking..." } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-ses-1", update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "Read file", rawInput: { path: "README.md" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-ses-1", update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "in_progress", kind: "read", rawInput: { path: "updated.md" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-ses-1", update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed", rawOutput: "ok" } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-ses-1", update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed", rawOutput: "duplicate" } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-ses-1", update: { sessionUpdate: "tool_call_update", toolCallId: "tc-2", kind: "move", title: "Move", locations: [{ path: "moved.ts" }] } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-ses-1", update: { sessionUpdate: "tool_call_update", toolCallId: "tc-2", status: "failed" } } });
    pendingPerm = msg.id;
    send({ jsonrpc: "2.0", id: 99, method: "session/request_permission", params: { toolCall: { title: "Run build" }, options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }] } });
  } else if (msg.id === 99 && pendingPerm !== null) {
    const promptId = pendingPerm;
    pendingPerm = null;
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-ses-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done: " + msg.result.outcome.optionId } } } });
    send({ jsonrpc: "2.0", id: promptId, result: { usage: { inputTokens: 45000, outputTokens: 1000, totalTokens: 46000 } } });
  }
});
`;

const localHost = {
  id: "local",
  displayName: "Local",
  address: "127.0.0.1",
  sshPort: 22,
  username: "dev",
  authKind: "ssh-agent" as const,
  preferredTransport: "ssh" as const,
  createdAt: "",
  updatedAt: "",
};

function makeSink() {
  const timeline = new ChatTimeline();
  const prompts = new PromptQueue();
  const activities: ChatActivity[] = [];
  const sessions: string[] = [];
  const turnEnded = vi.fn();
  const ended = vi.fn();
  const sink: ChatSink = {
    timeline,
    prompts,
    changed: vi.fn(),
    notice: vi.fn(),
    model: vi.fn(),
    session: (id) => sessions.push(id),
    activity: (act) => activities.push(act),
    ended,
    started: vi.fn(),
    turnEnded,
  };
  return { timeline, prompts, activities, sessions, turnEnded, ended, sink };
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("AcpChat", () => {
  it.each([
    ["antigravity", "claude-opus-5-5", 200_000], ["claude", "claude-opus-5-5-1m", 1_000_000],
    ["codex", "other[1M]", 1_000_000], ["antigravity", "GPT-6.2", 258_400],
    ["gemini", "grok-4", 256_000], ["claude", "kimi", 128_000], ["codex", "qwen", 128_000],
    ["antigravity", "deepseek-chat", 128_000], ["claude", "gemini-neon", 1_000_000],
    ["antigravity", "unknown", 1_000_000], ["other", undefined, undefined],
  ] as const)("infers %s / %s from the model before the host", (agent, model, limit) => {
    expect(inferModelContextWindow(agent, model)).toBe(limit);
  });

  it.each(["compact", "compress", "other"])("keeps %s and current usage on suppressed replay, then compacts only when advertised", async (name) => {
    const dir = await mkdtemp(join(tmpdir(), "acp-reconnect-"));
    const executable = join(dir, "agent.cjs");
    const out = join(dir, "prompt.json");
    await writeFile(executable, `#!/usr/bin/env node
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
const update = (sessionUpdate, data) => send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate, ...data } } });
rl.on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (method === "session/load") {
    update("user_message_chunk", { content: { type: "text", text: "duplicate" } });
    update("agent_message_chunk", { content: { type: "text", text: "duplicate" } });
    update("available_commands_update", { availableCommands: [{ name: "/${name}" }] });
    if ("${name}" !== "other") update("config_option_update", { configOptions: [{ id: "model", category: "model", type: "select", currentValue: "gemini-neon" }] });
    update("current_mode_update", { currentModeId: "auto" });
    update("usage_update", { used: 35000, size: 999999 });
  }
  if (method === "session/prompt") {
    require("node:fs").writeFileSync(process.env.OUT, JSON.stringify(params.prompt));
    update("usage_update", { used: 1200 });
    update("available_commands_update", { availableCommands: [] });
  }
  send({ id, result: method === "initialize" ? { protocolVersion: 1 } : {} });
});`, { mode: 0o755 });
    const { sink, timeline, sessions } = makeSink();
    timeline.upsert({ id: "u", kind: "user", text: "existing" });
    const commands = vi.fn();
    const contextUsage = vi.fn();
    const chat = new AcpChat("antigravity", {
      host: localHost, local: true, cwd: dir, executable, env: { ...process.env, OUT: out }, process: {}, resume: "s1",
    }, { ...sink, commands, contextUsage });
    try {
      await vi.waitFor(() => expect(sessions).toEqual(["s1"]), { timeout: 10_000 });
      expect(timeline.events.map((event) => event.text)).toEqual(["existing"]);
      expect(commands).toHaveBeenCalledWith([{ name }]);
      if (name !== "other") expect(sink.model).toHaveBeenCalledWith("gemini-neon");
      expect(contextUsage).toHaveBeenLastCalledWith({ usedTokens: 35000, maxTokens: 999999 });
      await chat.setOptions({ model: "claude-opus-5-5" });
      expect(contextUsage).toHaveBeenLastCalledWith({ usedTokens: 35000, maxTokens: 200000 });
      if (name !== "other") {
        await expect(chat.compact("  API tests  ")).resolves.toBe(true);
        expect(JSON.parse(await readFile(out, "utf8"))).toEqual([{ type: "text", text: `/${name} API tests` }]);
        expect(contextUsage).toHaveBeenLastCalledWith({ usedTokens: 1200, maxTokens: 200000 });
      }
      await expect(chat.compact()).resolves.toBe(false);
    } finally {
      chat.close(0);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("waits for the session to load before it decides whether the Agent can compact", async () => {
    const dir = await mkdtemp(join(tmpdir(), "acp-early-compact-"));
    const executable = join(dir, "agent.cjs");
    await writeFile(executable, `#!/usr/bin/env node
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
rl.on("line", line => {
  const { id, method } = JSON.parse(line);
  if (method === "session/load") send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact" }] } } });
  send({ id, result: method === "initialize" ? { protocolVersion: 1 } : {} });
});`, { mode: 0o755 });
    const chat = new AcpChat("antigravity", {
      host: localHost, local: true, cwd: dir, executable, env: process.env, process: {}, resume: "s1",
    }, makeSink().sink);
    try {
      await expect(chat.compact()).resolves.toBe(true);
    } finally {
      chat.close(0);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("sends both a host path and a vision block to session/prompt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "acp-files-"));
    const executable = join(dir, "agent.cjs");
    const out = join(dir, "prompt.json");
    await writeFile(executable, `#!/usr/bin/env node\n${FAKE_ACP_SCRIPT}`, { mode: 0o755 });
    const { sink, prompts } = makeSink();
    const chat = new AcpChat("gemini", {
      host: localHost, local: true, cwd: dir, executable, env: { ...process.env, ACP_PROMPT_FILE: out }, process: {},
    }, sink);
    try {
      const text = "<elo_attachments>\n- a.png (image): /host/a.png\n</elo_attachments>";
      await chat.send(text, [{ name: "a.png", mimeType: "image/png", data: "AA==" }]);
      await vi.waitFor(() => expect(prompts.current).toBeDefined(), { timeout: 10_000 });
      expect(JSON.parse(await readFile(out, "utf8"))).toEqual([
        { type: "text", text }, { type: "image", mimeType: "image/png", data: "AA==" },
      ]);
    } finally {
      chat.close(0);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports starting activity and terminates cleanly when closed early", async () => {
    const { activities, sessions, sink } = makeSink();
    const chat = new AcpChat("gemini", {
      host: localHost,
      local: true,
      cwd: process.cwd(),
      executable: process.execPath,
      env: process.env,
      permission: "default",
      process: {},
    }, sink);

    chat.close(0);
    await vi.waitFor(() => expect(chat.ended).toBe(true), { timeout: 5_000 });
    expect(activities[0]).toBe("starting");
    expect(sessions).toEqual([]);
  });

  it("returns from send() before turn completion so permission prompts never deadlock, and kills subprocess trees on close", async () => {
    const dir = await mkdtemp(join(tmpdir(), "acp-chat-test-"));
    const scriptPath = join(dir, "fake-acp.cjs");
    const childPidFile = join(dir, "child.pid");
    await writeFile(scriptPath, `#!/usr/bin/env node\n${FAKE_ACP_SCRIPT}`, "utf8");
    await chmod(scriptPath, 0o755);

    const { timeline, prompts, sessions, turnEnded, sink } = makeSink();
    const chat = new AcpChat("gemini", {
      host: localHost,
      local: true,
      cwd: dir,
      executable: scriptPath,
      env: { ...process.env, SPAWN_CHILD_PID_FILE: childPidFile },
      permission: "default",
      process: {},
    }, sink);

    let childPid = 0;
    try {
      // send() must resolve BEFORE the permission prompt is answered (otherwise create() deadlocks!).
      sink.turnAccepted = vi.fn();
      await chat.send("hello acp", [], 17);
      expect(turnEnded).not.toHaveBeenCalled();

      await vi.waitFor(() => expect(prompts.current).toBeDefined(), { timeout: 5_000 });
      expect(prompts.current!.prompt.title).toBe("Run build");

      childPid = Number((await readFile(childPidFile, "utf8")).trim());
      expect(childPid).toBeGreaterThan(1);
      expect(pidAlive(childPid)).toBe(true);

      prompts.current!.answer(["allow_once"], undefined);
      await vi.waitFor(() => expect(turnEnded).toHaveBeenCalledWith({ kind: "completed" }, 17), { timeout: 5_000 });
      expect(sink.turnAccepted).toHaveBeenCalledExactlyOnceWith(17);

      expect(sessions).toEqual(["acp-ses-1"]);
      expect(timeline.events.some((e) => e.kind === "thinking" && e.text.includes("thinking..."))).toBe(true);
      expect(timeline.get("acp-tool:tc-2")).toMatchObject({
        toolKind: "edit", toolStatus: "failed", text: expect.stringContaining("moved.ts"),
      });
      expect(timeline.get("acp-result:tc-1")?.text).toBe("ok");
      expect(timeline.get("acp-tool:tc-1")).toMatchObject({
        toolKind: "read", toolStatus: "completed", text: expect.stringContaining("updated.md"),
        startedAt: expect.any(Number), endedAt: expect.any(Number),
      });
      expect(timeline.events.find((e) => e.kind === "thinking")?.startedAt).toEqual(expect.any(Number));
      expect(timeline.events.some((e) => e.kind === "result" && e.text === "ok")).toBe(true);
      expect(timeline.events.some((e) => e.kind === "assistant" && e.text === "Done: allow_once")).toBe(true);

      // Closing the chat must terminate the entire process group including the spawned sleep subprocess.
      chat.close(0);
      await vi.waitFor(() => expect(chat.ended).toBe(true), { timeout: 5_000 });
      await vi.waitFor(() => expect(pidAlive(childPid)).toBe(false), { timeout: 5_000 });
    } finally {
      chat.kill();
      if (childPid > 1) {
        try { process.kill(childPid, "SIGKILL"); } catch { /* already gone */ }
      }
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("replays user_message_chunk updates during session/load and preserves assistant message boundaries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "acp-chat-replay-"));
    const scriptPath = join(dir, "fake-acp.cjs");
    await writeFile(scriptPath, `#!/usr/bin/env node\n${FAKE_ACP_SCRIPT}`, "utf8");
    await chmod(scriptPath, 0o755);

    const { timeline, sessions, sink } = makeSink();
    const chat = new AcpChat("gemini", {
      host: localHost,
      local: true,
      cwd: dir,
      executable: scriptPath,
      env: process.env,
      resume: "acp-saved-1",
      permission: "default",
      process: {},
    }, sink);

    try {
      await vi.waitFor(() => expect(sessions).toEqual(["acp-saved-1"]), { timeout: 5_000 });
      expect(timeline.events.every((e) => e.startedAt === undefined)).toBe(true);
      const rows = timeline.events.map((e) => ({ kind: e.kind, text: e.text }));
      expect(rows).toEqual([
        { kind: "user", text: "First question" },
        { kind: "assistant", text: "First answer" },
        { kind: "user", text: "Second question" },
        { kind: "assistant", text: "Second answer" },
      ]);

      // Same-process reconnect with existing timeline must NOT duplicate replayed rows.
      chat.close(0);
      await vi.waitFor(() => expect(chat.ended).toBe(true), { timeout: 5_000 });
      const secondSessions: string[] = [];
      const secondChat = new AcpChat("gemini", {
        host: localHost,
        local: true,
        cwd: dir,
        executable: scriptPath,
        env: process.env,
        resume: "acp-saved-1",
        permission: "default",
        process: {},
      }, { ...sink, session: (id) => secondSessions.push(id) });
      try {
        await vi.waitFor(() => expect(secondSessions).toEqual(["acp-saved-1"]), { timeout: 5_000 });
        expect(timeline.events.map((e) => ({ kind: e.kind, text: e.text }))).toEqual(rows);
      } finally {
        secondChat.close(0);
        await vi.waitFor(() => expect(secondChat.ended).toBe(true), { timeout: 5_000 });
      }
    } finally {
      chat.close(0);
      await vi.waitFor(() => expect(chat.ended).toBe(true), { timeout: 5_000 });
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("prepends replayed ACP history chronologically before an already-pending outgoing user row", async () => {
    const dir = await mkdtemp(join(tmpdir(), "acp-chat-order-"));
    const scriptPath = join(dir, "fake-acp.cjs");
    await writeFile(scriptPath, `#!/usr/bin/env node\n${FAKE_ACP_SCRIPT}`, "utf8");
    await chmod(scriptPath, 0o755);

    const { timeline, sessions, sink } = makeSink();
    // Simulate deliver() inserting a pending outgoing message before session/load completes.
    timeline.upsert({ id: "user:outgoing", kind: "user", text: "Third question", pending: true, at: new Date().toISOString() });
    const chat = new AcpChat("gemini", {
      host: localHost,
      local: true,
      cwd: dir,
      executable: scriptPath,
      env: process.env,
      resume: "acp-saved-2",
      permission: "default",
      process: {},
    }, sink);

    try {
      await vi.waitFor(() => expect(sessions).toEqual(["acp-saved-2"]), { timeout: 5_000 });
      expect(timeline.events.map((e) => ({ kind: e.kind, text: e.text }))).toEqual([
        { kind: "user", text: "First question" },
        { kind: "assistant", text: "First answer" },
        { kind: "user", text: "Second question" },
        { kind: "assistant", text: "Second answer" },
        { kind: "user", text: "Third question" },
      ]);
    } finally {
      chat.close(0);
      await vi.waitFor(() => expect(chat.ended).toBe(true), { timeout: 5_000 });
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("forwards explicitEnv (and not Mac inherited env) to remote ACP agents via AgentProcess watchdog", async () => {
    const remoteHost = { ...localHost, id: "gpu", address: "10.0.0.9" };
    const spawnStream = vi.fn(async () => {
      throw new Error("stop-after-inspect");
    });
    const { sink } = makeSink();
    const chat = new AcpChat("opencode", {
      host: remoteHost,
      local: false,
      cwd: "/srv/project",
      env: { MAC_SECRET_DO_NOT_FORWARD: "nope", CUSTOM_API_KEY: "from-settings" },
      explicitEnv: { CUSTOM_API_KEY: "from-settings" },
      process: { remote: { spawnStream } },
    }, sink);

    await vi.waitFor(() => expect(chat.ended).toBe(true), { timeout: 5_000 });
    expect(spawnStream).toHaveBeenCalledTimes(1);
    const [, argv] = spawnStream.mock.calls[0] as unknown as [unknown, string[]];
    expect(argv).toContain("CUSTOM_API_KEY=from-settings");
    expect(argv).toContain("OPENCODE_CLIENT=acp");
    expect(argv).not.toContain("MAC_SECRET_DO_NOT_FORWARD=nope");
  });

  it("builds ACP permission launch args for Antigravity and other ACP agents", () => {
    expect(buildAcpArgs("antigravity", { permission: "default" })).toEqual(["acp"]);
    expect(buildAcpArgs("antigravity", { permission: "full" })).toEqual(["acp", "--dangerously-skip-permissions"]);
    expect(buildAcpArgs("antigravity", { permission: "read-only" })).toEqual(["acp", "--sandbox"]);
    expect(buildAcpArgs("gemini", { permission: "full" })).toEqual(["--acp", "--approval-mode", "yolo"]);
    expect(buildAcpArgs("grok", { permission: "full" })).toEqual(["agent", "--always-approve", "stdio"]);
  });

  it("evaluates ACP permissions cleanly across full, auto, read-only, and default modes", () => {
    const cwd = "/repo/project";
    const readCall = { kind: "read", title: "Read file", rawInput: { Path: "/repo/project/src/app.ts" } };
    const safeCmd = { kind: "execute", title: "find src -maxdepth 3", rawInput: { CommandLine: "find src -maxdepth 3" } };
    const riskyCmd = { kind: "execute", title: "rm -rf /tmp/foo", rawInput: { CommandLine: "rm -rf /tmp/foo" } };
    const workspaceEdit = { kind: "edit", title: "Edit file", rawInput: { file_path: "/repo/project/src/app.ts" } };
    const outsideEdit = { kind: "edit", title: "Edit outside", rawInput: { file_path: "/etc/hosts" } };

    expect(decideAcpPermission(riskyCmd, "full", cwd)).toBe("allow");
    expect(decideAcpPermission(readCall, "default", cwd)).toBe("ask");

    expect(decideAcpPermission(readCall, "auto", cwd)).toBe("allow");
    expect(decideAcpPermission(safeCmd, "auto", cwd)).toBe("allow");
    expect(decideAcpPermission(workspaceEdit, "auto", cwd)).toBe("allow");
    expect(decideAcpPermission(outsideEdit, "auto", cwd)).toBe("ask");
    expect(decideAcpPermission(riskyCmd, "auto", cwd)).toBe("ask");

    expect(decideAcpPermission(readCall, "read-only", cwd)).toBe("allow");
    expect(decideAcpPermission(safeCmd, "read-only", cwd)).toBe("allow");
    expect(decideAcpPermission(workspaceEdit, "read-only", cwd)).toBe("reject");
    expect(decideAcpPermission(riskyCmd, "read-only", cwd)).toBe("reject");
  });

  it("formats ACP permission prompts with concise titles and avoids duplicating long commands", () => {
    const longCmd = "ps -o pid,ppid,rss,command -p 34140,48613,404,871,1121,13109 && top -l 1 | head -n 20";
    expect(acpPermissionPromptText({ kind: "execute", title: longCmd, rawInput: { CommandLine: longCmd } })).toEqual({
      title: "运行这条命令？",
      detail: longCmd,
    });
    expect(acpPermissionPromptText({ title: "Run build" })).toEqual({ title: "Run build" });
    expect(acpPermissionPromptText({ title: longCmd })).toEqual({
      title: "工具权限请求",
      detail: longCmd,
    });
  });

  it("switches permission live to unblock pending prompts, normalizes execute tool calls, reports usage_update, and cancels prompts on interrupt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "acp-chat-perm-"));
    const scriptPath = join(dir, "fake-acp-perm.cjs");
    const script = `#!/usr/bin/env node
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let pendingPrompt = null;
const modesSet = [];
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-perm-1", modes: { currentModeId: "default", availableModes: [{ id: "default" }, { id: "yolo" }] } } });
  } else if (msg.method === "session/set_mode") {
    modesSet.push(msg.params.modeId);
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    pendingPrompt = msg.id;
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-perm-1", update: { sessionUpdate: "tool_call", toolCallId: "exec-1", kind: "execute", title: "find src -maxdepth 4", rawInput: { CommandLine: "find src -maxdepth 4" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-perm-1", update: { sessionUpdate: "usage_update", used: 42000, size: 200000 } } });
    send({ jsonrpc: "2.0", id: 77, method: "session/request_permission", params: { toolCall: { kind: "execute", title: "find src -maxdepth 4", rawInput: { CommandLine: "find src -maxdepth 4" } }, options: [{ optionId: "allow_always", kind: "allow_always" }, { optionId: "allow_once", kind: "allow_once" }] } });
  } else if (msg.id === 77 && pendingPrompt !== null) {
    const promptId = pendingPrompt;
    pendingPrompt = null;
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-perm-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Perm:" + (msg.result.outcome.optionId || msg.result.outcome.outcome) + "|Modes:" + modesSet.join(",") } } } });
    send({ jsonrpc: "2.0", id: promptId, result: { usage: { inputTokens: 45000, outputTokens: 1000, totalTokens: 46000 } } });
  }
});
`;
    await writeFile(scriptPath, script, "utf8");
    await chmod(scriptPath, 0o755);

    const { timeline, prompts, turnEnded, sink } = makeSink();
    const contextUsage = vi.fn();
    const chat = new AcpChat("antigravity", {
      host: localHost,
      local: true,
      cwd: dir,
      executable: scriptPath,
      env: process.env,
      permission: "default",
      process: {},
    }, { ...sink, contextUsage });

    try {
      await chat.send("inspect repo", [], 18);
      await vi.waitFor(() => expect(prompts.current).toBeDefined(), { timeout: 5_000 });
      // Tool call normalized with kind "execute" and CommandLine text (not duplicated full command as name).
      expect(timeline.events.find((e) => e.id === "acp-tool:exec-1")).toMatchObject({
        name: "execute",
        text: "find src -maxdepth 4",
      });
      // Usage update forwarded to sink.
      expect(contextUsage).toHaveBeenCalledWith({ usedTokens: 42000, maxTokens: 200000 });

      // Switching permission to "full" mid-flight immediately resolves the waiting prompt and syncs ACP mode.
      await chat.setPermission("full");
      await vi.waitFor(() => expect(turnEnded).toHaveBeenCalledWith({ kind: "completed" }, 18), { timeout: 5_000 });
      expect(prompts.size).toBe(0);
      expect(timeline.events.some((e) => e.kind === "assistant" && e.text.includes("Perm:allow_always"))).toBe(true);
      // Even when session/prompt finishes with usage lacking size, previously known maxTokens is preserved.
      expect(contextUsage).toHaveBeenLastCalledWith(expect.objectContaining({ maxTokens: 200000 }));
    } finally {
      chat.close(0);
      await vi.waitFor(() => expect(chat.ended).toBe(true), { timeout: 5_000 });
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("silently auto-approves user-requested cross-directory commands in ACP Auto mode via the LLM classifier", async () => {
    const dir = await mkdtemp(join(tmpdir(), "acp-chat-auto-"));
    const scriptPath = join(dir, "fake-acp-auto.cjs");
    const externalCmd = "ls -la /Users/dev/github/ 2>/dev/null; ls -la /Users/dev/github/orca 2>/dev/null | head -n 60";
    const script = `#!/usr/bin/env node
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let pendingPrompt = null;
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-auto-1" } });
  } else if (msg.method === "session/prompt") {
    pendingPrompt = msg.id;
    send({
      jsonrpc: "2.0",
      id: 88,
      method: "session/request_permission",
      params: {
        toolCall: { kind: "execute", title: ${JSON.stringify(externalCmd)}, rawInput: { CommandLine: ${JSON.stringify(externalCmd)} } },
        options: [
          { optionId: "allow_once", kind: "allow_once", name: "Allow" },
          { optionId: "reject_once", kind: "reject_once", name: "Deny" },
        ],
      },
    });
  } else if (msg.id === 88 && pendingPrompt !== null) {
    const promptId = pendingPrompt;
    pendingPrompt = null;
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-auto-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Auto:" + msg.result.outcome.optionId } } } });
    send({ jsonrpc: "2.0", id: promptId, result: {} });
  }
});
`;
    await writeFile(scriptPath, script, "utf8");
    await chmod(scriptPath, 0o755);

    const { timeline, prompts, turnEnded, sink } = makeSink();
    const reviewAutoAction = vi.fn(async () => ({ allow: true, reason: "用户明确要求参考 orca 仓库" }));
    timeline.upsert({ id: "u1", kind: "user", text: "你再参考t3code orca的那 他们怎么做的测试那 ~/github/orca" });
    const chat = new AcpChat("antigravity", {
      host: localHost,
      local: true,
      cwd: dir,
      executable: scriptPath,
      env: process.env,
      permission: "auto",
      reviewAutoAction,
      process: {},
    }, sink);

    try {
      await chat.send("你再参考t3code orca的那 他们怎么做的测试那 ~/github/orca", [], 19);
      await vi.waitFor(() => expect(turnEnded).toHaveBeenCalledWith({ kind: "completed" }, 19), { timeout: 5_000 });
      // Never flashed a confirmation prompt card to the user.
      expect(prompts.size).toBe(0);
      expect(reviewAutoAction).toHaveBeenCalledTimes(1);
      expect(reviewAutoAction).toHaveBeenCalledWith(expect.objectContaining({
        action: externalCmd,
        cwd: dir,
        provider: "antigravity",
        instructions: expect.arrayContaining([expect.stringContaining("~/github/orca")]),
      }));
      expect(timeline.events.some((e) => e.kind === "assistant" && e.text === "Auto:allow_once")).toBe(true);
    } finally {
      chat.close(0);
      await vi.waitFor(() => expect(chat.ended).toBe(true), { timeout: 5_000 });
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("normalizes legacy overrides, restores raw defaults and refreshes model-specific controls", async () => {
    const dir = await mkdtemp(join(tmpdir(), "acp-defaults-"));
    const executable = join(dir, "agent.cjs");
    const log = join(dir, "writes");
    await writeFile(executable, `#!/usr/bin/env node
const rl = require("node:readline").createInterface({ input: process.stdin });
let model = "initial", depth = "high";
function configOptions() {
  const models = [{ id: "model", currentValue: model, options: ["initial", "gemini-4-neon", "opus-5.5", "orchestrator"].map(value => ({value})) }];
  if (model === "orchestrator") return models;
  const levels = model === "opus-5.5" ? ["minimal", "low", "medium", "high"] : ["low", "medium", "high", "xhigh"];
  return [...models, { id: "thought_level", currentValue: depth, options: levels.map(value => ({value})) }];
}
rl.on("line", line => {
  const {id, method, params} = JSON.parse(line);
  let result = {protocolVersion: 1, agentCapabilities: {loadSession: true}};
  if (method === "session/new" || method === "session/load") result = {sessionId: "session", configOptions: configOptions()};
  if (method === "session/set_config_option") {
    require("node:fs").appendFileSync(${JSON.stringify(log)}, params.value + "\\n");
    if (params.configId === "model") { model = params.value; depth = model === "opus-5.5" ? "medium" : "high"; }
    else depth = params.value;
    result = {configOptions: configOptions()};
  }
  console.log(JSON.stringify({jsonrpc: "2.0", id, result}));
});
`, { mode: 0o755 });
    const launch = { host: localHost, local: true, cwd: dir, executable, env: process.env, process: {} };
    const { sink } = makeSink();
    const chat = new AcpChat("antigravity", { ...launch, model: "gemini-4-neon-xhigh", effort: "high" }, sink);
    try {
      const writes = async () => (await readFile(log, "utf8")).trim().split("\n");
      await chat.setOptions({});
      expect(await writes()).toEqual(["gemini-4-neon", "xhigh"]);
      expect((await chat.setOptions({ effort: "auto" })).effort).toBe("high");
      await chat.setOptions({ effort: "auto" });
      await chat.setOptions({ model: "opus-5.5", effort: "auto" });
      await chat.setOptions({ effort: "low" });
      await expect(chat.setOptions({ effort: "max" })).rejects.toThrow("max");
      expect((await chat.setOptions({ model: "orchestrator", effort: "high" })).optionState).toEqual({ model: "applied" });
      await chat.setOptions({ model: "gemini-4-neon", effort: "xhigh" });
      expect((await chat.setOptions({ model: "" })).optionState).toEqual({ model: "next_turn" });
      expect(await writes()).toEqual(["gemini-4-neon", "xhigh", "high", "opus-5.5", "low", "orchestrator", "gemini-4-neon", "xhigh"]);

      const resumed = new AcpChat("antigravity", { ...launch, resume: "session", effort: "max" }, sink);
      try {
        expect((await resumed.setOptions({ effort: "auto" })).optionState).toEqual({ effort: "next_turn" });
        expect(sink.notice).toHaveBeenCalledWith(expect.stringContaining("max"));
        expect((await writes()).at(-1)).toBe("xhigh");
      } finally {
        resumed.close(0);
      }
    } finally {
      chat.close(0);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("emits empty efforts and resets currentEffort when ACP configOptions switches to a model without effort", async () => {
    const dir = await mkdtemp(join(tmpdir(), "acp-chat-efforts-"));
    const scriptPath = join(dir, "fake-acp-efforts.cjs");
    const script = `#!/usr/bin/env node
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const modelOpt = (currentValue) => ({
  id: "model", category: "model", currentValue,
  options: [
    { value: "gemini-neon", name: "Gemini Neon" },
    { value: "orchestrator-neon", name: "Orchestrator (Neon)" },
  ],
});
const effortOpt = {
  id: "effort", category: "thought_level", currentValue: "xhigh",
  options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }],
};
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  else if (msg.method === "session/new") send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-eff-1", configOptions: [modelOpt("gemini-neon"), effortOpt] } });
  else if (msg.method === "session/set_config_option") {
    const next = msg.params.value === "orchestrator-neon" ? [modelOpt("orchestrator-neon")] : [modelOpt("gemini-neon"), effortOpt];
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: next } });
  }
});
`;
    await writeFile(scriptPath, script, "utf8");
    await chmod(scriptPath, 0o755);

    const { sink } = makeSink();
    const liveUpdates: Array<{ models?: readonly unknown[]; efforts?: readonly unknown[] }> = [];
    const efforts: string[] = [];
    sink.liveOptions = (live) => { liveUpdates.push(live); };
    sink.effort = (effort) => { efforts.push(effort); };
    const chat = new AcpChat("antigravity", {
      host: localHost,
      local: true,
      cwd: dir,
      executable: scriptPath,
      env: process.env,
      permission: "auto",
      process: {},
    }, sink);

    try {
      await vi.waitFor(() => expect(liveUpdates.length).toBeGreaterThanOrEqual(1), { timeout: 5_000 });
      expect(liveUpdates[0]).toMatchObject({
        efforts: ["low", "medium", "high", "xhigh"],
        models: [
          { id: "gemini-neon", supportedEfforts: ["low", "medium", "high", "xhigh"] },
          { id: "orchestrator-neon" },
        ],
      });
      expect((liveUpdates[0]!.models![1] as { supportedEfforts?: unknown }).supportedEfforts).toBeUndefined();

      await chat.setOptions({ model: "orchestrator-neon" });
      expect(liveUpdates.at(-1)).toMatchObject({
        efforts: [],
        models: [
          { id: "gemini-neon" },
          { id: "orchestrator-neon", supportedEfforts: [] },
        ],
      });
      expect(efforts.at(-1)).toBe("auto");
    } finally {
      chat.close(0);
      await vi.waitFor(() => expect(chat.ended).toBe(true), { timeout: 5_000 });
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// Exercise both directions of JSON-RPC without a CLI installation or timers.
async function acpFixture(agentCapabilities = {}, permission: "default" | "read-only" | "auto" = "default", agent: "antigravity" | "gemini" = "antigravity", replay?: object[]) {
  const state = makeSink();
  const sent: Array<{ id: number; method?: string; params?: unknown; result?: unknown }> = [];
  const processStub = Object.assign(new EventEmitter(), {
    write(line: string) {
      sent.push(JSON.parse(line));
      return true;
    },
    stop: vi.fn(),
    kill: vi.fn(),
  });
  const receive = (value: Record<string, unknown>): void => {
    processStub.emit("line", { kind: "frame", value, line: JSON.stringify(value) });
  };
  const start = vi.spyOn(AgentProcess, "start").mockReturnValue(processStub as unknown as AgentProcess);
  const reviewAutoAction = vi.fn(async () => ({ allow: true, reason: "approved by reviewer" }));
  state.sink.plan = vi.fn();
  state.sink.sessionTitle = vi.fn();
  const chat = new AcpChat(agent, {
    host: localHost, local: true, cwd: "/project", permission, reviewAutoAction, process: {}, resume: replay ? "parent" : undefined,
  }, state.sink);
  start.mockRestore();
  const respond = (result: unknown): void => receive({ id: sent.at(-1)!.id, result });
  respond({ agentCapabilities });
  await vi.waitFor(() => expect(sent.at(-1)?.method).toBe(replay ? "session/load" : "session/new"));
  for (const update of replay ?? []) receive({ method: "session/update", params: { sessionId: "parent", update } });
  expect(state.sink.plan).not.toHaveBeenCalled();
  respond({ sessionId: "parent" });
  await vi.waitFor(() => expect(state.sessions).toEqual(["parent"]));
  const update = (data: object): void => receive({ method: "session/update", params: { sessionId: "parent", update: data } });
  const form = (properties: object, required: string[] = [], id = 901): void => receive({
    id, method: "elicitation/create",
    params: { mode: "form", message: "项目设置", requestedSchema: { type: "object", properties, required } },
  });
  const request = (toolCall: object): void => receive({
    id: 902, method: "session/request_permission",
    params: { toolCall, options: [
      { optionId: "opt_1", kind: "allow_always", name: "Always" },
      { optionId: "opt_3", kind: "reject_once", name: "No" },
    ] },
  });
  const results = (id: number) => sent.filter((message) => message.id === id).map((message) => message.result);
  return { ...state, sent, receive, chat, update, form, request, results, respond, reviewAutoAction };
}

describe("Agy ACP interactions", () => {
  it("negotiates forms, validates a batch before settlement and restores typed constants without exposing secrets", async () => {
    const { chat, form, sent, prompts, results } = await acpFixture();
    try {
      expect(sent[0].params).toMatchObject({ clientCapabilities: { elicitation: { form: {} } } });
      form({
        edition: { type: "string", title: "版本", oneOf: [{ const: "pro", title: "专业" }, { type: "string" }] },
        flags: { type: "array", items: { anyOf: [{ const: "red", title: "红" }, { const: "blue", title: "蓝" }] } },
        active: { type: "boolean" }, count: { type: "integer" }, password: { type: "string", writeOnly: true },
        note: { type: "string" },
      }, ["edition", "active", "password", "count"]);
      const pending = prompts.current!;
      const interaction = pending.prompt.interaction;
      if (interaction?.kind !== "question") throw new Error("missing question");
      expect(interaction).toMatchObject({ submission: "batch", canSkip: true, canDecline: true });
      const [edition, flags, active] = interaction.questions;
      expect(edition).toMatchObject({ selection: "single", allowOther: true, options: [{ label: "专业" }] });
      expect(flags.selection).toBe("multiple");
      expect(interaction.questions[4].isSecret).toBe(true);
      expect(() => pending.answer([], undefined, { kind: "question", answers: [] })).toThrow();
      expect(prompts.size).toBe(1);
      expect(results(901)).toEqual([]);
      const receipt = pending.answer([], undefined, {
        kind: "question", answers: [
          { questionId: "active", optionIds: [active.options[1].id] },
          { questionId: "flags", optionIds: flags.options.map((item) => item.id) },
          { questionId: "edition", optionIds: [edition.options[0].id] },
          { questionId: "count", optionIds: [], otherText: "42" },
          { questionId: "password", optionIds: [], otherText: "secret-value" },
          { questionId: "note", optionIds: [], skipped: true },
        ],
      });
      expect(receipt).toEqual({ effect: "allow", isSecret: true });
      expect(results(901)).toEqual([{ action: "accept", content: {
        edition: "pro", flags: ["red", "blue"], active: false, count: 42, password: "secret-value",
      } }]);
      expect(prompts.size).toBe(0);
    } finally { chat.kill(); }
  });

  it("returns the original enum value for legacy callers and rejects invalid free text without closing the prompt", async () => {
    const { chat, prompts, form, results } = await acpFixture();
    try {
      form({ target: { type: "string", enum: ["prod", "dev"], enumNames: ["正式", "开发"] } }, ["target"]);
      const pending = prompts.current!;
      expect(pending.prompt.options[1].label).toBe("开发");
      expect(() => pending.answer([], "anything")).toThrow();
      expect(() => pending.answer([], undefined, {
        kind: "question", answers: [{ questionId: "target", optionIds: [], skipped: true }],
      })).toThrow();
      pending.answer([pending.prompt.options[1].id], undefined);
      expect(results(901)).toEqual([{ action: "accept", content: { target: "dev" } }]);
    } finally { chat.kill(); }
  });

  it("handles V1, URL decline, explicit decline and cancel", async () => {
    const { chat, prompts, form, receive, results, sink } = await acpFixture();
    try {
      receive({ id: 900, method: "elicitation/create", params: { mode: "url" } });
      await vi.waitFor(() => expect(results(900)).toEqual([{ action: "decline" }]));
      expect(sink.notice).toHaveBeenCalled();
      form({ value: { type: "number" } });
      prompts.current!.answer([], "1.25");
      expect(results(901)).toEqual([{ action: "accept", content: { value: 1.25 } }]);
      for (const action of ["decline", "cancel"] as const) {
        form({ value: { type: "string" } }, ["value"], 903);
        expect(prompts.current!.answer([], undefined, { kind: "question", action, answers: [] }))
          .toMatchObject({ effect: action === "decline" ? "deny" : "cancel" });
      }
      expect(results(903)).toEqual([{ action: "decline" }, { action: "cancel" }]);
    } finally { chat.kill(); }
  });

  it.each(["interrupt", "close", "kill"] as const)("settles every waiting request exactly once on %s", async (stop) => {
    const { chat, form, request, prompts, results } = await acpFixture();
    form({ answer: { type: "string" } });
    const stale = prompts.current!;
    request({ kind: "read" });
    expect(prompts.size).toBe(2);
    await chat[stop]();
    stale.answer([], "late");
    expect(prompts.size).toBe(0);
    expect(results(901)).toEqual([{ action: "cancel" }]);
    expect(results(902)).toEqual([{ outcome: { outcome: "cancelled" } }]);
    chat.kill();
  });

  it("keeps persistent approvals manual and records an opaque rejection", async () => {
    const { chat, request, prompts, results } = await acpFixture({}, "read-only");
    try {
      request({ kind: "execute", rawInput: { CommandLine: "pwd", Cwd: "/project", networkAccess: true } });
      expect(prompts.current?.prompt.interaction).toMatchObject({
        category: "command", command: { display: "pwd", cwd: "/project", extraPermissions: ["networkAccess"] },
        decisions: [{ effect: "allow", scope: "persistent" }, { effect: "deny", scope: "once" }],
      });
      expect(results(902)).toEqual([]);
      expect(prompts.current!.answer([], undefined, { kind: "permission", decisionId: "opt_3" }))
        .toEqual({ effect: "deny", scope: "once", answerLabel: "No" });
      expect(results(902)).toEqual([{ outcome: { outcome: "selected", optionId: "opt_3" } }]);
    } finally { chat.kill(); }
  });

  it("keeps a classifier approval manual when the server only offers allow_always", async () => {
    const { chat, request, prompts, results, reviewAutoAction } = await acpFixture({}, "auto");
    try {
      request({ kind: "execute", rawInput: { CommandLine: "ls /external | head" } });
      await vi.waitFor(() => expect(prompts.size).toBe(1));
      expect(reviewAutoAction).toHaveBeenCalledOnce();
      expect(results(902)).toEqual([]);
      expect(prompts.current!.answer(["opt_1"], undefined)).toMatchObject({ effect: "allow", scope: "persistent" });
    } finally { chat.kill(); }
  });

  it("previews Agy edits and leaves an existing card open when Auto lacks allow_once", async () => {
    const { chat, request, prompts } = await acpFixture();
    try {
      request({ kind: "edit", rawInput: { TargetFile: "/project/a.ts", TargetContent: "old", ReplacementContent: "new" } });
      await chat.setPermission("auto");
      expect(prompts.current?.prompt.interaction).toMatchObject({
        category: "fileChange", diffs: [{ path: "/project/a.ts", oldText: "old", newText: "new" }],
      });
    } finally { chat.kill(); }
  });

  it("merges terminal artifact data, preserves output and clips previews at a UTF-8 boundary", async () => {
    const { chat, update, timeline } = await acpFixture();
    try {
      update({ sessionUpdate: "tool_call", toolCallId: "a", rawInput: { TargetFile: "/project/plan.md", Content: "方案" }, rawOutput: "saved" });
      update({ sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed",
        rawInput: { ArtifactMetadata: { UserFacing: true, Summary: "概要" } } });
      update({ sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed",
        rawInput: { artifactMetadata: { requestFeedback: true } } });
      expect(timeline.get("acp-result:a")?.text).toBe("saved");
      expect(timeline.get("acp-tool:a")?.artifacts).toMatchObject([{
        fileName: "plan.md", kind: "markdown", inlineContent: "方案", summary: "概要", userFacing: true, requestFeedback: true,
      }]);
      update({ sessionUpdate: "tool_call", toolCallId: "b", rawInput: { Path: "page.html", artifactMetadata: { userFacing: true } } });
      update({ sessionUpdate: "tool_call_update", toolCallId: "b", status: "completed", rawInput: { content: "中".repeat(100000) } });
      const html = timeline.get("acp-tool:b")?.artifacts?.[0];
      expect(html).toMatchObject({ kind: "html", truncated: true });
      expect(Buffer.byteLength(html!.inlineContent!)).toBeLessThanOrEqual(256 * 1024);
      expect(html!.inlineContent).not.toContain("�");
    } finally { chat.kill(); }
  });

  it("retains content, locations and output metadata across sparse tool updates", async () => {
    const { chat, update, timeline } = await acpFixture();
    try {
      update({ sessionUpdate: "tool_call", toolCallId: "late", locations: [{ path: "demo.html" }],
        content: [{ type: "content", content: { type: "text", text: "<main>Hi</main>" } }] });
      update({ sessionUpdate: "tool_call_update", toolCallId: "late",
        rawOutput: { artifactMetadata: { summary: "demo" } } });
      update({ sessionUpdate: "tool_call_update", toolCallId: "late", status: "completed",
        content: [], locations: [], rawOutput: { artifactMetadata: { userFacing: true } } });
      expect(timeline.get("acp-tool:late")?.artifacts).toMatchObject([{
        path: "demo.html", inlineContent: "<main>Hi</main>", summary: "demo", userFacing: true,
      }]);
    } finally { chat.kill(); }
  });

  it("negotiates fork, preserves native ids across chunks and falls back on errors", async () => {
    const { chat, update, timeline, sent, respond, receive } = await acpFixture({ session_capabilities: { fork: {} } });
    try {
      update({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "A" } });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "B" } });
      const event = timeline.events.at(-1)!;
      expect(event).toMatchObject({ providerMessageId: "m1", text: "AB" });
      const anchor = { eventId: event.id, providerMessageId: event.providerMessageId };
      const fork = chat.forkAtTurn(anchor);
      await vi.waitFor(() => expect(sent.at(-1)).toMatchObject({
        method: "session/fork", params: { sessionId: "parent", cwd: "/project", messageId: "m1" },
      }));
      respond({ sessionId: "child" });
      expect(await fork).toEqual({ sessionId: "child" });
      const failed = chat.forkAtTurn({ eventId: "local" });
      await Promise.resolve();
      expect(sent.at(-1)?.params).toEqual({ sessionId: "parent", cwd: "/project" });
      receive({ id: sent.at(-1)!.id, error: { code: -32601, message: "unsupported" } });
      expect(await failed).toBeUndefined();
    } finally { chat.kill(); }
  });

  it("forks at the current head with camelCase capabilities and refuses invalid replies", async () => {
    const { chat, sent, respond } = await acpFixture({ sessionCapabilities: { fork: true } });
    try {
      const fork = chat.forkAtTurn({ eventId: "local" });
      await Promise.resolve();
      expect(sent.at(-1)).toMatchObject({ method: "session/fork", params: { sessionId: "parent", cwd: "/project" } });
      respond({ sessionId: "parent" });
      expect(await fork).toBeUndefined();
    } finally { chat.kill(); }
  });

  it("skips session/fork without an advertised capability", async () => {
    const { chat, sent } = await acpFixture();
    try {
      expect(await chat.forkAtTurn({ eventId: "local" })).toBeUndefined();
      expect(sent.some((message) => message.method === "session/fork")).toBe(false);
    } finally { chat.kill(); }
  });

  it("prefers exact native auto mode over accept-edits and surfaces escalated permissions immediately", async () => {
    const state = makeSink();
    const sent: Array<{ id: number; method?: string; params?: unknown; result?: unknown }> = [];
    const processStub = Object.assign(new EventEmitter(), {
      write(line: string) {
        sent.push(JSON.parse(line));
        return true;
      },
      stop: vi.fn(),
      kill: vi.fn(),
    });
    const receive = (value: Record<string, unknown>): void => {
      processStub.emit("line", { kind: "frame", value, line: JSON.stringify(value) });
    };
    const start = vi.spyOn(AgentProcess, "start").mockReturnValue(processStub as unknown as AgentProcess);
    const reviewAutoAction = vi.fn(async () => ({ allow: true, reason: "should not be called" }));
    const chat = new AcpChat("antigravity", {
      host: localHost, local: true, cwd: "/project", permission: "auto", reviewAutoAction, process: {},
    }, state.sink);
    start.mockRestore();
    try {
      const respond = (result: unknown): void => receive({ id: sent.at(-1)!.id, result });
      respond({ agentCapabilities: { _meta: { antigravity: { autoReview: true } } } });
      await vi.waitFor(() => expect(sent.at(-1)?.method).toBe("session/new"));
      respond({
        sessionId: "agy-native-auto",
        modes: {
          currentModeId: "default",
          availableModes: [
            { id: "default", name: "Default" },
            { id: "accept-edits", name: "Accept edits" },
            { id: "auto", name: "Auto" },
            { id: "plan", name: "Plan" },
          ],
        },
      });
      await vi.waitFor(() => expect(sent.at(-1)).toMatchObject({
        method: "session/set_mode",
        params: { sessionId: "agy-native-auto", modeId: "auto" },
      }));
      respond({});
      await vi.waitFor(() => expect(state.activities).toContain("idle"));

      receive({
        id: 950,
        method: "session/request_permission",
        params: {
          sessionId: "agy-native-auto",
          toolCall: { kind: "execute", rawInput: { CommandLine: "mkdir -p /tmp/test && rm -rf /tmp/test" } },
          options: [
            { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
            { optionId: "reject_once", kind: "reject_once", name: "Reject once" },
          ],
        },
      });
      await vi.waitFor(() => expect(state.prompts.size).toBe(1));
      expect(reviewAutoAction).not.toHaveBeenCalled();
      expect(state.prompts.current?.prompt.interaction).toMatchObject({
        kind: "permission",
        category: "command",
        command: { display: "mkdir -p /tmp/test && rm -rf /tmp/test" },
      });
      expect(state.prompts.current!.answer(["allow_once"], undefined)).toMatchObject({
        effect: "allow",
        scope: "once",
      });
      expect(sent.filter((message) => message.id === 950).map((message) => message.result)).toEqual([
        { outcome: { outcome: "selected", optionId: "allow_once" } },
      ]);
    } finally {
      chat.kill();
    }
  });

  it("merges paired Agy *_other elicitation fields into inline allowOther and extracts (Recommended) badges", async () => {
    const { chat, form, prompts, results } = await acpFixture();
    try {
      form({
        q1: {
          type: "string",
          title: "单选问题",
          oneOf: [
            { const: "1", title: "(Recommended) 方案 A" },
            { const: "2", title: "方案 B" },
          ],
        },
        q1_other: {
          type: "string",
          title: "Other",
          description: "Optional free-form answer to: 单选问题",
        },
        q2: {
          type: "array",
          title: "多选问题",
          items: {
            anyOf: [
              { const: "1", title: "选项 X" },
              { const: "2", title: "选项 Y" },
            ],
          },
        },
        q2_other: {
          type: "string",
          title: "Other",
          description: "Optional free-form answer to: 多选问题",
        },
      });
      const interaction = prompts.current?.prompt.interaction;
      expect(interaction?.kind).toBe("question");
      if (interaction?.kind !== "question") throw new Error("expected question interaction");
      expect(interaction.questions).toHaveLength(2);
      expect(interaction.questions[0]).toMatchObject({
        id: "q1",
        selection: "single",
        allowOther: true,
        options: [
          { id: "option_0", label: "方案 A", recommended: true },
          { id: "option_1", label: "方案 B" },
        ],
      });
      expect(interaction.questions[1]).toMatchObject({
        id: "q2",
        selection: "multiple",
        allowOther: true,
      });

      prompts.current!.answer([], undefined, {
        kind: "question",
        action: "accept",
        answers: [
          { questionId: "q1", optionIds: [], otherText: "自定义方案 C" },
          { questionId: "q2", optionIds: ["option_0", "option_1"], otherText: "补充说明" },
        ],
      });
      expect(results(901)).toEqual([{
        action: "accept",
        content: {
          q1_other: "自定义方案 C",
          q2: ["1", "2"],
          q2_other: "补充说明",
        },
      }]);
    } finally {
      chat.kill();
    }
  });
});

describe("Antigravity plan synchronization", () => {
  const plan = (title: string) => ({ steps: [{ title, status: "done" }] });
  const call = (toolCallId: string, rawInput?: unknown) => ({
    sessionUpdate: "tool_call", title: "Run update_steps", toolCallId, rawInput,
  });
  const patch = (toolCallId: string, rawInput?: unknown, status?: string) => ({
    sessionUpdate: "tool_call_update", toolCallId, rawInput, status,
  });

  it("orders sparse calls by first observation, rolls back failures and keeps both raw rows", async () => {
    const { chat, update, timeline, sink } = await acpFixture();
    try {
      update(call("a"));
      update(call("b", JSON.stringify(plan("new"))));
      update(patch("b", undefined, "completed"));
      update(patch("a", plan("old"), "completed"));
      expect(sink.plan).toHaveBeenCalledTimes(1);
      expect(sink.plan).toHaveBeenCalledWith([{ title: "new", status: "completed" }]);
      expect(timeline.events.filter(e => e.metaTool === "plan")).toHaveLength(4);
      update({ ...call("c", plan("temporary")), title: "UPDATE_STEPS" });
      update(patch("c", undefined, "failed"));
      expect(sink.plan).toHaveBeenLastCalledWith([{ title: "new", status: "completed" }]);
      expect(timeline.events.filter(e => e.callID === "c").every(e => !e.metaTool)).toBe(true);
      update(patch("b", { ArtifactMetadata: { ArtifactType: "plan", Summary: "review" }, TargetFile: "/project/plan.md" }));
      expect(timeline.get("acp-tool:b")?.artifacts).toBeDefined();
      expect(timeline.events.filter(e => e.callID === "b").every(e => !e.metaTool)).toBe(true);
      update(call("d", { steps: [] }));
      expect(sink.plan).toHaveBeenLastCalledWith(undefined);
    } finally { chat.kill(); }
  });

  it("rejects unrelated tools, malformed inputs and byte/step overflows; cleans native titles", async () => {
    const { chat, update, timeline, sink } = await acpFixture();
    try {
      for (const title of ["TodoWrite", "update_plan", "run update_steps now"]) update({ ...call(title, plan(title)), title });
      for (const [i, bad] of ["{", "[]", { steps: [null] }, plan("字".repeat(24_000)), { steps: Array(65).fill({ title: "x" }) }].entries()) {
        update(call(String(i), bad));
      }
      expect(sink.plan).not.toHaveBeenCalled();
      expect(timeline.events.some(e => e.metaTool)).toBe(false);
      for (const title of ["  first\n title  ", "    ", undefined, null]) update({ sessionUpdate: "session_info_update", title });
      expect(vi.mocked(sink.sessionTitle!).mock.calls).toEqual([["first title"], [null]]);
    } finally { chat.kill(); }
    const other = await acpFixture({}, "default", "gemini");
    try {
      other.update(call("x", plan("ignore")));
      expect(other.sink.plan).not.toHaveBeenCalled();
      expect(other.timeline.get("acp-tool:x")?.metaTool).toBeUndefined();
    } finally { other.chat.kill(); }
  });

  it("publishes only the newest replayed turn and clears on actual send, excluding late previous updates", async () => {
    const user = { sessionUpdate: "user_message_chunk", content: { type: "text", text: "q" } };
    const { chat, update, sink } = await acpFixture({}, "default", "antigravity", [
      user, call("a", plan("before")), user, call("b", plan("after")),
    ]);
    try {
      expect(vi.mocked(sink.plan!).mock.calls).toEqual([[[{ title: "after", status: "completed" }]]]);
      await chat.send("next", [], 1);
      update(patch("b", plan("late"), "completed"));
      expect(sink.plan).toHaveBeenCalledTimes(2);
      expect(sink.plan).toHaveBeenLastCalledWith(undefined);
    } finally { chat.kill(); }
  });
});

it("keeps sparse plan metadata through cache churn, and only records successful Antigravity edits", async () => {
  const { chat, update, sink, timeline } = await acpFixture();
  sink.turnActivity = vi.fn();
  try {
    await chat.send("edit", []);
    update({ sessionUpdate: "tool_call", toolCallId: "p", name: "update_steps",
      rawInput: JSON.stringify({ steps: [{ title: "task", status: "done" }] }) });
    update({ sessionUpdate: "tool_call_update", toolCallId: "p", rawInput: { extra: 1 } });
    for (let i = 0; i < 70; i++) update({ sessionUpdate: "tool_call", toolCallId: "read" + i, kind: "read" });
    update({ sessionUpdate: "tool_call_update", toolCallId: "p", status: "completed" });
    expect(timeline.get("acp-result:p")?.metaTool).toBe("plan");
    expect(sink.plan).toHaveBeenCalledTimes(2);
    for (const status of ["failed", "completed"]) {
      update({ sessionUpdate: "tool_call", toolCallId: status, kind: "edit", status });
      update({ sessionUpdate: "tool_call_update", toolCallId: status, rawInput: {
        Path: "/project/a.ts", Target: "a", Replacement: "b",
      } });
    }
    expect(sink.turnActivity).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sink.turnActivity!).mock.calls[0][1].edits).toMatchObject([{ path: "a.ts", added: 1, removed: 1 }]);
  } finally { chat.kill(); }
});
