// The Agent operations on daemon terminals against a real daemon server in this process, with real
// PTYs: the tmux safety tests of AgentTerminal.tmux.test.ts and AgentTerminal.paste.test.ts, ported.
// Stand-in Agents are a tiny compiled program that reads its input, under the names the kernel
// reports as the foreground program (macOS kills copied system binaries; a symlink keeps the
// target's name). Hook events go in as moshi-pane sends them (hookEvent); the tool itself is tested
// end to end in moshi-pane.integration.test.ts.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DaemonServer } from "../../daemon/server/daemon-server";
import { DaemonClient } from "./daemon-client";
import { daemonEndpointPaths } from "../../daemon/daemon-paths";
import type { SpawnPty } from "../../daemon/session/session";
import type { HookEventRequest } from "../../daemon/protocol/daemon-protocol";
import {
  daemonStateKey,
  guardedApprovalKey,
  guardedChoiceKeys,
  guardedPaste,
  guardedSendText,
  markIdle,
  markState,
  readPayload,
  startAgent,
  typeCommand,
  type DaemonOpsClient,
} from "./daemon-agent-ops";

const pty = createRequire(import.meta.url)("node-pty") as typeof import("node-pty");
const spawnPty: SpawnPty = (file, args, options) => pty.spawn(file, args, options);
const hasCc = (() => {
  try { execFileSync("cc", ["--version"], { stdio: "ignore" }); return true; } catch { return false; }
})();

async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`Timed out; last value: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

describe.skipIf(!hasCc || process.platform === "win32")("Agent operations on POSIX daemon terminals", { timeout: 30_000 }, () => {
  let root: string;
  let home: string;
  let bin: string;
  let server: DaemonServer;
  let client: DaemonClient;
  let ops: DaemonOpsClient;
  let counter = 0;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "zzo-"));
    home = join(root, "home");
    bin = join(root, "bin");
    mkdirSync(home);
    mkdirSync(bin);
    writeFileSync(join(bin, "reader.c"), "#include <unistd.h>\nint main(void){char b[4096];while(read(0,b,sizeof b)>0){}return 0;}\n");
    for (const name of ["claude", "codex", "node", "2.1.7"]) execFileSync("cc", ["-o", join(bin, name), join(bin, "reader.c")]);
    writeFileSync(join(home, "inputrc"), "set enable-bracketed-paste off\n");
    const paths = daemonEndpointPaths(join(root, "rt"), "test");
    server = new DaemonServer({ socketPath: paths.socketPath, tokenPath: paths.tokenPath, spawnPty, shell: "/bin/sh", homeDir: home });
    await server.start();
    client = new DaemonClient({ socketPath: paths.socketPath, tokenPath: paths.tokenPath });
    await client.connect();
    ops = {
      request: ((type: string, payload: unknown) => client.request(type as never, payload as never)) as DaemonOpsClient["request"],
      findByOption: (key, value) => client.request("findByOption", { key, value }),
    };
  });

  afterAll(async () => {
    client?.disconnect();
    await server?.stop("shutdown", true);
    rmSync(root, { recursive: true, force: true });
  });

  /** A terminal running `command` in place of its shell; waits until it is the foreground program. */
  async function terminal(command: string, foreground: string): Promise<string> {
    const id = `t${(counter += 1)}`;
    await client.request("create", { id, cols: 120, rows: 30, cwd: home, env: { HOME: home }, command: `exec ${command}` });
    await until(() => client.request("processInfo", { id }), (info) => info.foreground === foreground);
    return id;
  }
  const bash = () => terminal(`env INPUTRC=${join(home, "inputrc")} PS1='zz$ ' /bin/bash --norc --noprofile`, "bash");
  const screen = async (id: string): Promise<string> => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    return (await client.request("capture", { id, historyLines: 100 })).text;
  };
  const hook = (id: string, event: string, rest: Partial<HookEventRequest> = {}) =>
    client.request("hookEvent", { id, agent: "codex", event, detail: "", ...rest });
  const options = (id: string) => client.request("getOptions", { id });
  const seqOf = async (id: string) => Number((await options(id))["@moshi_seq"] ?? 0);

  it("refuses to fill a shell, where each line would run, and types nothing", async () => {
    const id = await bash();
    // Even hook state a killed Agent left behind ("idle") does not make the shell a target.
    await hook(id, "Stop");
    expect(await guardedSendText(ops, id, "echo FILL-RAN\necho FILL-RAN", await seqOf(id))).toBe("shell");
    expect(await guardedPaste(ops, id, "echo PASTE-RAN\necho PASTE-RAN")).toBe("not_agent");
    const text = await screen(id);
    expect(text).not.toContain("FILL-RAN");
    expect(text).not.toContain("PASTE-RAN");
  });

  it("fences approval and choice keys by the terminal generation, beyond a reused hook sequence", async () => {
    const id = await terminal(join(bin, "codex"), "codex");
    await hook(id, "PermissionRequest");
    const identity = (await client.request("info", { id })).daemon!;
    const stale = { lineageId: identity.lineageId, generation: identity.generation + 1 };
    const seq = await seqOf(id);
    const permission = (await options(id))["@moshi_permseq"];
    expect(await guardedApprovalKey(ops, id, "y", permission, undefined, stale)).toBe("stale");
    expect(await guardedChoiceKeys(ops, id, ["Enter"], "waiting_permission", seq, stale)).toBe("stale");
    expect(await guardedApprovalKey(ops, id, "y", permission, undefined, identity)).toBe("sent");
  });

  it("fills only when the Agent is idle at the expected sequence", async () => {
    const id = await terminal("cat", "cat");
    // No hook state yet: like tmux's `${seq:-0}` and an empty state, that counts as idle at 0.
    expect(await guardedSendText(ops, id, "first fill", 0)).toBe("sent");
    expect(await screen(id)).toContain("first fill");
    await hook(id, "Stop");
    const idle = await seqOf(id);
    expect(await guardedSendText(ops, id, "stale seq", idle - 1)).toBe("busy");
    await hook(id, "UserPromptSubmit");
    expect(await guardedSendText(ops, id, "while busy", await seqOf(id))).toBe("busy");
    await hook(id, "PermissionRequest", { detail: "rm x" });
    expect(await guardedSendText(ops, id, "into a prompt", await seqOf(id))).toBe("busy");
    await hook(id, "Stop");
    expect(await guardedSendText(ops, id, "hello agent", await seqOf(id))).toBe("sent");
    const text = await screen(id);
    expect(text).toContain("hello agent");
    expect(text).not.toContain("stale seq");
    expect(text).not.toContain("while busy");
    expect(text).not.toContain("into a prompt");
  });

  it("ends a marked fill with the terminal's own 12-hex marker and keeps it", async () => {
    const id = await terminal("cat", "cat");
    expect(await guardedSendText(ops, id, "report please", 0, { mark: true })).toBe("sent");
    const mark = (await options(id))["@moshi_bind"];
    expect(mark).toMatch(/^[0-9a-f]{12}$/u);
    expect(await client.request("findByOption", { key: "@moshi_bind", value: mark })).toEqual([id]);
    expect(await screen(id)).toContain(`[moshi:${mark}]`);
    expect(await guardedSendText(ops, id, "next", 0, { mark: true })).toBe("sent");
    expect((await options(id))["@moshi_bind"]).toBe(mark);
  });

  it("pastes into Claude Code, Codex and Claude's native build, without Enter", async () => {
    for (const [name, foreground] of [["claude", "claude"], ["codex", "codex"], ["2.1.7", "2.1.7"]]) {
      const id = await terminal(join(bin, name), foreground);
      expect(await guardedPaste(ops, id, "first line\nsecond\x07 line")).toBe("sent");
      expect(await screen(id)).toContain("first line");
    }
  });

  it("knows a node-run Agent by its process, not by hook state a killed Agent left behind", async () => {
    const agent = await terminal(`${join(bin, "node")} ${join(root, "claude-cli.js")}`, "node");
    expect(await guardedPaste(ops, agent, "node-run claude")).toBe("sent");
    expect(await screen(agent)).toContain("node-run claude");
    // A REPL after an Agent killed without its end hook: the state still says idle claude.
    const repl = await terminal(join(bin, "node"), "node");
    await hook(repl, "Stop", { agent: "claude" });
    expect(await options(repl)).toMatchObject({ "@moshi_state": "idle", "@moshi_agent": "claude" });
    expect(await guardedPaste(ops, repl, "line-one\nline-two")).toBe("not_agent");
    expect(await screen(repl)).not.toContain("line-one");
    // A path that merely contains claude is no Agent.
    const pathOnly = await terminal(`${join(bin, "node")} /tmp/claude-501/notes.txt`, "node");
    expect(await guardedPaste(ops, pathOnly, "x")).toBe("not_agent");
  });

  it("presses an approval key only for the request still open", async () => {
    const id = await terminal(join(bin, "codex"), "codex");
    await hook(id, "PermissionRequest", { detail: "rm x" });
    const open = await seqOf(id);
    expect((await options(id))["@moshi_permseq"]).toBe(String(open));
    expect(await guardedApprovalKey(ops, id, "y", String(open - 1))).toBe("stale");
    expect(await guardedApprovalKey(ops, id, "y", String(open))).toBe("sent");
    await hook(id, "Stop");
    expect(await guardedApprovalKey(ops, id, "y", String(open))).toBe("stale");
    await expect(guardedApprovalKey(ops, id, "C-c", String(open))).rejects.toThrow("Unsupported key");
    // → moves on from a multiple-choice question the phone answered; it is still checked against the open request.
    await expect(guardedApprovalKey(ops, id, "Right", String(open))).resolves.toBe("stale");
  });

  it("presses a tool-owned choice and menu keys only while the same working event is open", async () => {
    const id = await terminal("cat -v", "cat");
    await hook(id, "PreToolUse", { detail: "mcp__cua_repl__js" });
    const open = await seqOf(id);
    expect(await guardedApprovalKey(ops, id, "Enter", "", open - 1)).toBe("stale");
    expect(await guardedChoiceKeys(ops, id, ["Down", "Space", "Enter"], "working", open - 1)).toBe("stale");
    expect(await guardedChoiceKeys(ops, id, ["Down"], "idle", open)).toBe("stale");
    expect(await guardedChoiceKeys(ops, id, ["Down"], "working", open)).toBe("sent");
    expect(await screen(id)).toContain("^[[B");
    expect(await guardedApprovalKey(ops, id, "Enter", "", open)).toBe("sent");
    await hook(id, "PostToolUse", { detail: "mcp__cua_repl__js" });
    expect(await guardedChoiceKeys(ops, id, ["Enter"], "working", open)).toBe("stale");
  });

  it("keeps a permission request open across another tool's events", async () => {
    const id = await terminal("cat", "cat");
    await hook(id, "PermissionRequest", { detail: "make;" });
    const waiting = await options(id);
    expect(waiting).toMatchObject({ "@moshi_state": "waiting_permission", "@moshi_detail": "make;" });
    expect(waiting["@moshi_permseq"]).toBe(waiting["@moshi_seq"]);
    await hook(id, "PostToolUse", { detail: "ls -la" });
    expect(await options(id)).toMatchObject({ "@moshi_state": "waiting_permission", "@moshi_permseq": waiting["@moshi_seq"], "@moshi_detail": "make;" });
    await hook(id, "PostToolUse", { detail: "make;" });
    expect(await options(id)).toMatchObject({ "@moshi_state": "working", "@moshi_permseq": "" });
  });

  it("never loses a sequence number when many hook events arrive at once", async () => {
    const id = await terminal("cat", "cat");
    const before = await seqOf(id);
    await Promise.all(Array.from({ length: 30 }, () => hook(id, "PostToolUse", { detail: "ls" })));
    expect(await seqOf(id)).toBe(before + 30);
  });

  it("marks a state only if no hook event arrived meanwhile, clearing the open request", async () => {
    const id = await terminal("cat", "cat");
    await hook(id, "UserPromptSubmit");
    const working = await seqOf(id);
    expect(await markIdle(ops, id, "MoshiStalled", working - 1)).toBe(false);
    expect(await markIdle(ops, id, "MoshiStalled", working)).toBe(true);
    expect(await options(id)).toMatchObject({ "@moshi_state": "idle", "@moshi_event": "MoshiStalled", "@moshi_seq": String(working + 1) });
    await hook(id, "PermissionRequest", { detail: "AskUserQuestion" });
    const waiting = await seqOf(id);
    expect(await markState(ops, id, "working", "MoshiPromptGone", waiting)).toBe(true);
    expect(await options(id)).toMatchObject({ "@moshi_state": "working", "@moshi_event": "MoshiPromptGone", "@moshi_permseq": "", "@moshi_detail": "" });
    expect(await markIdle(ops, "no-such-terminal", "MoshiStalled", 0)).toBe(false);
  });

  it("reads the last payload the hook sent, else the hook's file", async () => {
    const id = await terminal("cat", "cat");
    expect(await readPayload(ops, id, "stop")).toBeUndefined();
    await hook(id, "Stop", { payload: JSON.stringify({ last_assistant_message: "进展如下" }) });
    expect(await readPayload(ops, id, "stop")).toEqual({ last_assistant_message: "进展如下" });
    // Too large to send: the daemon reads ~/.moshi/state/moshi-<id>.permission.json instead.
    mkdirSync(join(home, ".moshi/state"), { recursive: true });
    writeFileSync(join(home, ".moshi/state", `${daemonStateKey(id)}.permission.json`), JSON.stringify({ tool_input: { command: "make" } }));
    await hook(id, "PermissionRequest", { detail: "make" });
    expect(await readPayload(ops, id, "permission")).toEqual({ tool_input: { command: "make" } });
  });

  it("starts an Agent only at a shell and only if the host has it", async () => {
    // A running program is not a shell: nothing is typed.
    const busy = await terminal("cat", "cat");
    expect(await startAgent(ops, busy, "codex")).toBe("busy");
    await expect(startAgent(ops, busy, "codex", "bad model;")).rejects.toThrow("无效的模型名称");
    // The daemon's own check, with a PATH that has a stand-in command (startAgent passes the
    // host's standard PATH; a real claude/codex there would really start).
    const tool = join(root, "fake-path");
    mkdirSync(tool);
    writeFileSync(join(tool, "zz-agent"), "#!/bin/sh\n");
    chmodSync(join(tool, "zz-agent"), 0o755);
    const id = await bash();
    const write = (name: string) => client.request("guardedWrite", {
      id,
      expect: { foreground: "shell", command: { name, path: tool } },
      steps: [{ keys: ["C-c"] }, { delayMs: 100 }, { literal: `echo started-${name}` }, { keys: ["Enter"] }],
    });
    expect(await write("zz-missing")).toMatchObject({ result: "unavailable" });
    expect(await write("zz-agent")).toMatchObject({ result: "sent" });
    const text = await until(() => screen(id), (value) => /^started-zz-agent$/mu.test(value));
    expect(text).not.toContain("started-zz-missing");
  });

  it("brackets a fill only when the program asked for bracketed paste", async () => {
    const id = await terminal("sh -c \"printf '\\033[?2004h'; exec cat -v\"", "cat");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await guardedSendText(ops, id, "a\nb", 0)).toBe("sent");
    const text = await until(() => screen(id), (value) => value.includes("^[[201~"));
    expect(text).toContain("^[[200~a");
    const plain = await terminal("cat -v", "cat");
    expect(await guardedSendText(ops, plain, "c\nd", 0)).toBe("sent");
    expect(await screen(plain)).not.toContain("^[[200~");
  });

  it("types a new session's first command into its shell as one quoted line, and nowhere else", async () => {
    // bash without readline's bracketed paste takes the paste as typed: the open quote carries on.
    const id = await bash();
    await until(() => screen(id), (value) => value.includes("zz$"));
    expect(await typeCommand(ops, id, "printf '<%s>\\n' 'first line\nsecond line it'\\''s'")).toBe("sent");
    expect(await until(() => screen(id), (value) => value.includes("it's>"))).toContain("<first line\nsecond line it's>");
    // A running program is not a shell: nothing is typed.
    const busy = await terminal("cat", "cat");
    expect(await typeCommand(ops, busy, "echo never-typed")).toBe("busy");
    expect(await screen(busy)).not.toContain("never-typed");
    await expect(typeCommand(ops, "nope", "echo x")).rejects.toThrow("后台进程会话已经结束");
  });

  it("keeps the flags Moshi typed an Agent with for its resume, and withdraws them when nothing was typed", async () => {
    const flags = { agent: "claude" as const, args: ["--model", "opus", "--permission-mode", "plan"], env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9" } };
    const recipe = { ...flags, launchId: "0a1b2c3d4e5f6a7b" };
    const sessionId = "6a6b6c6d-0000-4000-8000-00000000abcd";
    const resumeRecord = (id: string) => JSON.parse(readFileSync(join(home, ".moshi/state", `${daemonStateKey(id)}.resume.json`), "utf8")) as Record<string, unknown>;
    const killPid = (pid: number | undefined): void => {
      if (!pid) return;
      try { process.kill(pid, "SIGKILL"); } catch { /* already exited */ }
    };
    const spawnInBash = async (id: string, tag: string): Promise<number> => {
      await client.request("sendText", { id, text: `sleep 30 & echo ${tag}=$!\r` });
      const text = await until(() => screen(id), (value) => new RegExp(`^${tag}=(\\d+)$`, "mu").test(value));
      return Number(new RegExp(`^${tag}=(\\d+)$`, "mu").exec(text)![1]);
    };
    let agentPid: number | undefined;
    let launchedPid: number | undefined;
    let otherPid: number | undefined;
    try {
      const id = await bash();
      await until(() => screen(id), (value) => value.includes("zz$"));
      expect(await typeCommand(ops, id, "echo launched", recipe)).toBe("sent");
      // A process inside the terminal standing in for the Agent the typed line started.
      agentPid = await spawnInBash(id, "AGENT1");
      // An Agent of another launch, or one started by hand (no launch id): not these flags.
      await hook(id, "SessionStart", { agent: "claude", agentPid, session: { sessionId, cwd: home } });
      expect(resumeRecord(id)).not.toHaveProperty("launch");
      killPid(agentPid);
      await until(() => resumeRecord(id), (value) => value.running === false, 10_000);
      // The Agent of that launch (its hook carries MOSHI_LAUNCH_ID): these flags.
      launchedPid = await spawnInBash(id, "AGENT2");
      await hook(id, "SessionStart", { agent: "claude", agentPid: launchedPid, launchId: recipe.launchId, session: { sessionId, cwd: home } });
      expect(resumeRecord(id)).toMatchObject({ agent: "claude", pid: launchedPid, running: true, launch: flags, session: { id: sessionId } });
      // Refused at a busy terminal: an Agent reporting there later was not started with these flags.
      const busy = await bash();
      await until(() => screen(busy), (value) => value.includes("zz$"));
      otherPid = await spawnInBash(busy, "AGENT3");
      await client.request("sendText", { id: busy, text: "cat\r" });
      await until(() => client.request("processInfo", { id: busy }), (info) => info.foreground === "cat");
      expect(await typeCommand(ops, busy, "echo never-typed", recipe)).toBe("busy");
      await hook(busy, "SessionStart", { agent: "claude", agentPid: otherPid, launchId: recipe.launchId, session: { sessionId, cwd: home } });
      expect(resumeRecord(busy)).toMatchObject({ agent: "claude", running: true });
      expect(resumeRecord(busy)).not.toHaveProperty("launch");
    } finally {
      killPid(agentPid);
      killPid(launchedPid);
      killPid(otherPid);
    }
  });

  it("answers gone for a terminal that is not there", async () => {
    expect(await client.request("guardedWrite", { id: "nope", expect: {}, steps: [{ literal: "x" }] })).toMatchObject({ result: "gone" });
    await expect(guardedSendText(ops, "nope", "x", 0)).rejects.toThrow("发送指令失败");
    expect(await guardedApprovalKey(ops, "nope", "y", "1")).toBe("stale");
  });
});

describe("Agent launches noted for a resume", () => {
  function fakeOps(result: string): { ops: DaemonOpsClient; calls: Array<[string, unknown]> } {
    const calls: Array<[string, unknown]> = [];
    const request = vi.fn(async (type: string, payload: unknown) => {
      calls.push([type, payload]);
      return type === "guardedWrite" ? { result, options: {} } : { noted: true };
    });
    return { ops: { request: request as unknown as DaemonOpsClient["request"], findByOption: async () => [] }, calls };
  }

  it("notes the Bot's Agent start with its model, and withdraws it when the Agent was not started", async () => {
    const started = fakeOps("sent");
    expect(await startAgent(started.ops, "d0123456789", "codex", "gpt-6.1-sol")).toBe("started");
    expect(started.calls.map(([type]) => type)).toEqual(["noteAgentLaunch", "guardedWrite"]);
    const noted = started.calls[0][1] as { launchId: string };
    expect(noted).toEqual({ id: "d0123456789", launch: { agent: "codex", args: ["--model", "gpt-6.1-sol"], env: {} }, launchId: expect.stringMatching(/^[0-9a-f]{16}$/u) });
    // The typed line carries that launch's id into the Agent's environment.
    expect(JSON.stringify(started.calls[1][1])).toContain(`env MOSHI_LAUNCH_ID=${noted.launchId} codex --model gpt-6.1-sol`);
    const refused = fakeOps("busy");
    expect(await startAgent(refused.ops, "d0123456789", "claude")).toBe("busy");
    expect(refused.calls.map(([type, payload]) => [type, (payload as { launch?: unknown }).launch ?? null])).toEqual([
      ["noteAgentLaunch", { agent: "claude", args: [], env: {} }],
      ["guardedWrite", null],
      ["noteAgentLaunch", null],
    ]);
  });

  it("still types the command when the daemon keeps no launches (an older daemon)", async () => {
    const calls: string[] = [];
    const ops = {
      request: (async (type: string) => {
        calls.push(type);
        if (type === "noteAgentLaunch") throw new Error("Unknown request noteAgentLaunch");
        return { result: "sent", options: {} };
      }) as unknown as DaemonOpsClient["request"],
      findByOption: async () => [],
    };
    expect(await typeCommand(ops, "d0123456789", "claude", { agent: "claude", args: [], env: {}, launchId: "0a1b2c3d4e5f6a7b" })).toBe("sent");
    expect(calls).toEqual(["noteAgentLaunch", "guardedWrite"]);
  });
});
