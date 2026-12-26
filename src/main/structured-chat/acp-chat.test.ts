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
    if (process.env.SPAWN_CHILD_PID_FILE) {
      const sleeper = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
      fs.writeFileSync(process.env.SPAWN_CHILD_PID_FILE, String(sleeper.pid));
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-ses-1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking..." } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-ses-1", update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "Read file", rawInput: { path: "README.md" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-ses-1", update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed", rawOutput: "ok" } } });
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
      expect(timeline.events.some((e) => e.kind === "tool" && e.name === "Read file")).toBe(true);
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
});
