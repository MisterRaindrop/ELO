import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { HOOK_RELATIVE_PATH, HOOK_SCRIPT } from "../hooks/hook-script";
import { HookStateService } from "../hooks/HookStateService";
import { paneForTarget } from "../hooks/pane-state";
import type { RemoteCommandOptions, RemoteCommandResult, RemoteCommandRunner } from "../remote";
import { TmuxAgentTerminal } from "../sessions/TmuxAgentTerminal";
import { shellWord } from "../sessions/agent-launch";
import { RemoteHostCheckRunner } from "./HostCheckRunner";
import { MobileSessionChat } from "../mobile/mobile-session-chat";
import type { AppSnapshot } from "../../shared/contracts";

const hasTmux = spawnSync("tmux", ["-V"]).status === 0;
const host = { id: "local" } as HostRecord;

/**
 * Runs the real remote scripts locally against a private tmux server: the
 * same argv the SSH runner would send, with HOME and TMUX pointing at it.
 */
class LocalRunner implements RemoteCommandRunner {
  constructor(private readonly env: NodeJS.ProcessEnv) {}
  run(_host: HostRecord, argv: readonly string[], options: RemoteCommandOptions = {}): Promise<RemoteCommandResult> {
    return new Promise((resolve, reject) => {
      const child = execFile(argv[0], argv.slice(1), { env: this.env, encoding: "utf8", timeout: options.timeoutMs ?? 20_000 }, (error, stdout, stderr) => {
        if (error) reject(new Error(`${error.message}\n${stderr}`));
        else resolve({ stdout, stderr, exitCode: 0 });
      });
      child.stdin?.on("error", () => undefined);
      if (options.stdin !== undefined) child.stdin?.end(options.stdin);
    });
  }
}

describe.skipIf(!hasTmux)("Agent terminal operations against real tmux", () => {
  const home = mkdtempSync(join(tmpdir(), "moshi-term-"));
  const socket = `moshi-term-${process.pid}`;
  // The suite can run inside a Moshi terminal. Hooks here only belong to the private tmux server.
  const childEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith("MOSHI_") && key !== "TMUX" && key !== "TMUX_PANE"));
  const tmux = (...args: string[]): string => execFileSync("tmux", ["-L", socket, ...args], { env: childEnv, encoding: "utf8" });
  let env: NodeJS.ProcessEnv;
  let terminal: TmuxAgentTerminal;
  let hookStates: HookStateService;
  let checks: RemoteHostCheckRunner;
  const hook = join(home, HOOK_RELATIVE_PATH);

  beforeAll(() => {
    mkdirSync(join(home, ".moshi/hooks"), { recursive: true });
    writeFileSync(hook, HOOK_SCRIPT);
    chmodSync(hook, 0o700);
    // An "agent" pane running cat, so pasted text lands somewhere observable.
    tmux("-f", "/dev/null", "new-session", "-d", "-s", "agent", "-x", "120", "-y", "30", "cat");
    tmux("new-session", "-d", "-s", "shell", "-x", "120", "-y", "30", "sh");
    const socketPath = tmux("display-message", "-p", "#{socket_path}").trim();
    const pid = tmux("display-message", "-p", "#{pid}").trim();
    env = { ...childEnv, HOME: home, TMUX: `${socketPath},${pid},0` };
    const runner = new LocalRunner(env);
    hookStates = new HookStateService(runner);
    terminal = new TmuxAgentTerminal(runner, hookStates);
    checks = new RemoteHostCheckRunner(runner);
  });

  afterAll(() => {
    spawnSync("tmux", ["-L", socket, "kill-server"], { env: childEnv });
    rmSync(home, { recursive: true, force: true });
  });

  const paneOf = async (name: string) => paneForTarget(await terminal.panes(host), name)!;
  const fire = (paneId: string, event: string, payload: object): Promise<void> => new Promise((resolve) => {
    // These tests fire hooks from outside the pane; the ownership check is tested on its own below.
    const child = spawn(hook, ["codex", event], { env: { ...env, TMUX_PANE: paneId, MOSHI_HOOK_ANY_PROCESS: "1" } });
    child.on("close", () => resolve());
    child.stdin.on("error", () => undefined);
    child.stdin.end(JSON.stringify(payload));
  });

  it("ignores events from a process outside the pane, such as a shared Agent daemon started there", async () => {
    const pane = await paneOf("shell");
    const before = pane.seq;
    await new Promise<void>((resolve) => {
      const child = spawn(hook, ["codex", "Stop"], { env: { ...env, TMUX_PANE: pane.paneId } });
      child.on("close", () => resolve());
      child.stdin.on("error", () => undefined);
      child.stdin.end("{}");
    });
    expect((await paneOf("shell")).seq).toBe(before);
    // The same hook run by a process inside the pane counts.
    tmux("send-keys", "-t", pane.paneId, `echo '{}' | HOME='${home}' ${hook} codex Stop; tmux wait-for -S moshi-hook-done`, "Enter");
    execFileSync("tmux", ["-L", socket, "wait-for", "moshi-hook-done"], { timeout: 10_000 });
    expect(await paneOf("shell")).toMatchObject({ seq: before + 1, state: "idle", event: "Stop" });
    // Run through a process that looks like a shared server ("… app-server") inside the same pane: dropped.
    const wrapper = join(home, "server-wrapper.sh");
    writeFileSync(wrapper, `#!/bin/sh\necho '{}' | HOME='${home}' ${hook} codex Stop\n`);
    chmodSync(wrapper, 0o700);
    tmux("send-keys", "-t", pane.paneId, `sh ${wrapper} app-server; tmux wait-for -S moshi-hook-done`, "Enter");
    execFileSync("tmux", ["-L", socket, "wait-for", "moshi-hook-done"], { timeout: 10_000 });
    expect((await paneOf("shell")).seq).toBe(before + 1);
  });

  it("routes a daemon-served Codex session to the pane its Moshi marker named", async () => {
    // A shared server outside every pane, started without TMUX_PANE (Codex's app-server daemon).
    const server = join(home, "daemon-server.sh");
    writeFileSync(server, `#!/bin/sh\n'${hook}' codex "$1"\ntrue\n`);
    chmodSync(server, 0o700);
    const { TMUX_PANE: _ignored, ...daemonEnv } = env;
    const fromDaemon = (event: string, payload: object): Promise<void> => new Promise((resolve) => {
      const child = spawn("sh", [server, event, "app-server"], { env: daemonEnv });
      child.on("close", () => resolve());
      child.stdin.on("error", () => undefined);
      child.stdin.end(JSON.stringify(payload));
    });

    tmux("new-session", "-d", "-s", "daemoncodex", "-x", "120", "-y", "30", "cat");
    const pane = await paneOf("daemoncodex");
    expect(await terminal.sendText(host, pane.paneId, "report please", pane.seq, { mark: true })).toBe("sent");
    const mark = tmux("display-message", "-p", "-t", pane.paneId, "#{@moshi_bind}").trim();
    expect(mark).toMatch(/^[0-9a-f]{12}$/u);
    expect(await terminal.capture(host, pane.paneId)).toContain(`[moshi:${mark}]`);

    // Before any marker arrives, the session belongs to no pane.
    await fromDaemon("SessionStart", { session_id: "thread-1" });
    expect((await paneOf("daemoncodex")).seq).toBe(pane.seq);
    // The prompt carrying the marker binds the session; later events follow it.
    await fromDaemon("UserPromptSubmit", { session_id: "thread-1", prompt: `report please\n\n[moshi:${mark}]` });
    expect(await paneOf("daemoncodex")).toMatchObject({ state: "working", agent: "codex", seq: pane.seq + 1 });
    await fromDaemon("Stop", { session_id: "thread-1", last_assistant_message: "进展如下" });
    expect(await paneOf("daemoncodex")).toMatchObject({ state: "idle", event: "Stop", seq: pane.seq + 2 });
    expect(await terminal.readPayload(host, pane.paneId, "stop")).toMatchObject({ last_assistant_message: "进展如下" });
    // The pane keeps its marker for the next instruction.
    expect(await terminal.sendText(host, pane.paneId, "next", pane.seq + 2, { mark: true })).toBe("sent");
    expect(tmux("display-message", "-p", "-t", pane.paneId, "#{@moshi_bind}").trim()).toBe(mark);
    // Another session of the same daemon, and an unknown marker, never touch the pane.
    await fromDaemon("UserPromptSubmit", { session_id: "thread-2", prompt: "[moshi:000000000000]" });
    await fromDaemon("Stop", { session_id: "thread-2" });
    expect((await paneOf("daemoncodex")).seq).toBe(pane.seq + 2);
    // A prompt without the marker (typed by hand, or the session resumed in another pane) marks the
    // pane busy but ends the binding: its later events wait for Moshi's next marked instruction.
    await fromDaemon("UserPromptSubmit", { session_id: "thread-1", prompt: "typed by hand" });
    expect(await paneOf("daemoncodex")).toMatchObject({ state: "working", seq: pane.seq + 3 });
    await fromDaemon("Stop", { session_id: "thread-1" });
    expect((await paneOf("daemoncodex")).seq).toBe(pane.seq + 3);
    await fromDaemon("UserPromptSubmit", { session_id: "thread-1", prompt: `next\n\n[moshi:${mark}]` });
    await fromDaemon("Stop", { session_id: "thread-1" });
    expect(await paneOf("daemoncodex")).toMatchObject({ state: "idle", seq: pane.seq + 5 });
    // The session starting again (resumed, maybe in another pane) ends the binding; its event is not the pane's.
    await fromDaemon("UserPromptSubmit", { session_id: "thread-1", prompt: `again\n\n[moshi:${mark}]` });
    await fromDaemon("Stop", { session_id: "thread-1" });
    expect((await paneOf("daemoncodex")).seq).toBe(pane.seq + 7);
    await fromDaemon("SessionStart", { session_id: "thread-1", source: "resume" });
    await fromDaemon("Stop", { session_id: "thread-1" });
    expect((await paneOf("daemoncodex")).seq).toBe(pane.seq + 7);
    // A marked prompt whose pane cannot be found ends the old binding instead of falling back to it.
    await fromDaemon("UserPromptSubmit", { session_id: "thread-1", prompt: `rebind\n\n[moshi:${mark}]` });
    expect((await paneOf("daemoncodex")).seq).toBe(pane.seq + 8);
    await fromDaemon("UserPromptSubmit", { session_id: "thread-1", prompt: "[moshi:fedcba987654]" });
    await fromDaemon("Stop", { session_id: "thread-1" });
    expect((await paneOf("daemoncodex")).seq).toBe(pane.seq + 8);
    // A binding whose pane pid no longer matches (pane closed, id reused) counts for nothing.
    writeFileSync(join(home, ".moshi/state/session-thread-3"), `${pane.paneId} 1\n`);
    await fromDaemon("Stop", { session_id: "thread-3" });
    expect((await paneOf("daemoncodex")).seq).toBe(pane.seq + 8);
    tmux("kill-session", "-t", "daemoncodex");
  });

  it("never loses a sequence number when many hooks run at once", async () => {
    const pane = await paneOf("agent");
    const before = pane.seq;
    // A realistic burst of parallel tool events; the lock wait stays under Codex's 2 s hook timeout.
    await Promise.all(Array.from({ length: 15 }, () => fire(pane.paneId, "PostToolUse", { tool_input: { command: "ls" } })));
    expect((await paneOf("agent")).seq).toBe(before + 15);
  }, 30_000);

  it("breaks a lock left by a killed hook instead of freezing the pane", async () => {
    const pane = await paneOf("agent");
    const lock = join(home, ".moshi/state", `pane-${pane.paneId.slice(1)}.lock`);
    symlinkSync("999999", lock);
    const before = pane.seq;
    const started = Date.now();
    await fire(pane.paneId, "PostToolUse", { tool_input: { command: "ls" } });
    expect(Date.now() - started).toBeLessThan(1_500);
    expect((await paneOf("agent")).seq).toBe(before + 1);
    expect(spawnSync("test", ["-L", lock]).status).not.toBe(0);
  });

  it("keeps exact counts when many hooks race to break the same dead lock", async () => {
    const pane = await paneOf("agent");
    const lock = join(home, ".moshi/state", `pane-${pane.paneId.slice(1)}.lock`);
    for (let round = 0; round < 3; round += 1) {
      symlinkSync("999998", lock);
      const before = (await paneOf("agent")).seq;
      await Promise.all(Array.from({ length: 20 }, () => fire(pane.paneId, "PostToolUse", { tool_input: { command: "ls" } })));
      expect((await paneOf("agent")).seq).toBe(before + 20);
      expect(spawnSync("test", ["-L", lock]).status).not.toBe(0);
    }
  }, 60_000);

  it("keeps a permission request open across another tool's events", async () => {
    const pane = await paneOf("agent");
    await fire(pane.paneId, "PermissionRequest", { tool_input: { command: "make;" } });
    const waiting = await paneOf("agent");
    expect(waiting).toMatchObject({ state: "waiting_permission", detail: "make;" });
    expect(waiting.permissionSeq).toBe(waiting.seq);
    await fire(pane.paneId, "PostToolUse", { tool_input: { command: "ls -la" } });
    expect(await paneOf("agent")).toMatchObject({ state: "waiting_permission", permissionSeq: waiting.seq });
    await fire(pane.paneId, "PostToolUse", { tool_input: { command: "make;" } });
    const done = await paneOf("agent");
    expect(done.state).toBe("working");
    expect(done.permissionSeq).toBeUndefined();
  });

  it("presses an approval key only for the request still open", async () => {
    const pane = await paneOf("agent");
    await fire(pane.paneId, "PermissionRequest", { tool_input: { command: "rm x" } });
    const open = await paneOf("agent");
    expect(await terminal.sendApprovalKey(host, pane.paneId, "y", String(open.seq - 1))).toBe("stale");
    tmux("copy-mode", "-t", pane.paneId);
    expect(await terminal.sendApprovalKey(host, pane.paneId, "y", String(open.seq))).toBe("copy_mode");
    tmux("send-keys", "-t", pane.paneId, "-X", "cancel");
    expect(await terminal.sendApprovalKey(host, pane.paneId, "y", String(open.seq))).toBe("sent");
    await fire(pane.paneId, "Stop", {});
    expect(await terminal.sendApprovalKey(host, pane.paneId, "y", String(open.seq))).toBe("stale");
  });

  it("presses a tool-owned choice only while the same working event is open", async () => {
    const pane = await paneOf("agent");
    await fire(pane.paneId, "PreToolUse", { tool_name: "mcp__cua_repl__js" });
    const open = await paneOf("agent");
    expect(open.state).toBe("working");
    expect(await terminal.sendApprovalKey(host, pane.paneId, "Enter", "", open.seq - 1)).toBe("stale");
    expect(await terminal.sendApprovalKey(host, pane.paneId, "Enter", "", open.seq)).toBe("sent");
    await fire(pane.paneId, "PostToolUse", { tool_name: "mcp__cua_repl__js" });
    expect(await terminal.sendApprovalKey(host, pane.paneId, "Enter", "", open.seq)).toBe("stale");
  });

  it("sends menu navigation only while the same Agent event is open", async () => {
    const pane = await paneOf("agent");
    await fire(pane.paneId, "PreToolUse", { tool_name: "request_user_input" });
    const open = await paneOf("agent");
    expect(await terminal.sendChoiceKeys(host, pane.paneId, ["Down", "Space", "Enter"], "working", open.seq - 1)).toBe("stale");
    tmux("copy-mode", "-t", pane.paneId);
    expect(await terminal.sendChoiceKeys(host, pane.paneId, ["Enter"], "working", open.seq)).toBe("copy_mode");
    tmux("send-keys", "-t", pane.paneId, "-X", "cancel");
    expect(await terminal.sendChoiceKeys(host, pane.paneId, ["Enter"], "working", open.seq)).toBe("sent");
    await fire(pane.paneId, "PostToolUse", { tool_name: "request_user_input" });
    expect(await terminal.sendChoiceKeys(host, pane.paneId, ["Enter"], "working", open.seq)).toBe("stale");
  });

  it("pastes only when the Agent is idle at the expected sequence and never into a shell", async () => {
    const pane = await paneOf("agent");
    await fire(pane.paneId, "Stop", {});
    const idle = await paneOf("agent");
    expect(await terminal.sendText(host, pane.paneId, "hello agent", idle.seq - 1)).toBe("busy");
    await fire(pane.paneId, "UserPromptSubmit", {});
    const busy = await paneOf("agent");
    expect(await terminal.sendText(host, pane.paneId, "hello agent", busy.seq)).toBe("busy");
    await fire(pane.paneId, "Stop", {});
    const ready = await paneOf("agent");
    tmux("copy-mode", "-t", pane.paneId);
    expect(await terminal.sendText(host, pane.paneId, "hello agent", ready.seq)).toBe("copy_mode");
    tmux("send-keys", "-t", pane.paneId, "-X", "cancel");
    expect(await terminal.sendText(host, pane.paneId, "hello agent", ready.seq)).toBe("sent");
    expect(await terminal.capture(host, pane.paneId)).toContain("hello agent");
    const shell = await paneOf("shell");
    expect(await terminal.sendText(host, shell.paneId, "echo nope", shell.seq)).toBe("shell");
  });

  it("types a new session's first command into its shell as one quoted line, and nowhere else", async () => {
    const screenOf = async (paneId: string, done: (text: string) => boolean): Promise<string> => {
      for (let attempt = 0; ; attempt += 1) {
        const text = await terminal.capture(host, paneId);
        if (done(text) || attempt > 50) return text;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };
    // Interactive zsh (or bash on Linux) draws its prompt and asks for bracketed paste, so the quoted newline stays text.
    const interactiveShell = existsSync("/bin/zsh") ? "/bin/zsh -f -i" : "/bin/bash --norc --noprofile -i";
    tmux("new-session", "-d", "-s", "fresh-zsh", "-x", "120", "-y", "30", `env PS1='zz> ' ${interactiveShell}`);
    const zsh = await paneOf("fresh-zsh");
    await screenOf(zsh.paneId, (text) => text.includes("zz>"));
    const prompt = "line one\nline two! it's $HOME";
    expect(await terminal.typeCommand(host, zsh.paneId, `printf '<%s>\\n' ${shellWord(prompt)}`)).toBe("sent");
    const shown = await screenOf(zsh.paneId, (text) => text.includes("$HOME>"));
    expect(shown).toContain("<line one\nline two! it's $HOME>");
    // A plain sh takes the paste as typed: the open quote carries on to the next line.
    const sh = await paneOf("shell");
    expect(await terminal.typeCommand(host, sh.paneId, "printf '<%s>\\n' 'a\nb'")).toBe("sent");
    expect(await screenOf(sh.paneId, (text) => text.includes("b>"))).toContain("<a\nb>");
    // Not a shell (an Agent, an editor): nothing is typed.
    const agent = await paneOf("agent");
    expect(await terminal.typeCommand(host, agent.paneId, "echo never-typed")).toBe("busy");
    tmux("copy-mode", "-t", zsh.paneId);
    expect(await terminal.typeCommand(host, zsh.paneId, "echo never-typed")).toBe("copy_mode");
    tmux("send-keys", "-t", zsh.paneId, "-X", "cancel");
    expect(await terminal.capture(host, agent.paneId)).not.toContain("never-typed");
    expect(await terminal.capture(host, zsh.paneId)).not.toContain("never-typed");
  });

  it("marks a stalled turn idle only if no hook event arrived meanwhile", async () => {
    const pane = await paneOf("agent");
    await fire(pane.paneId, "UserPromptSubmit", {});
    const working = await paneOf("agent");
    expect(await terminal.markIdle(host, pane.paneId, "MoshiStalled", working.seq - 1)).toBe(false);
    expect(await terminal.markIdle(host, pane.paneId, "MoshiStalled", working.seq)).toBe(true);
    expect(await paneOf("agent")).toMatchObject({ state: "idle", event: "MoshiStalled", seq: working.seq + 1 });
  });

  it("puts a pane whose prompt left the screen back to working, clearing the open request", async () => {
    const pane = await paneOf("agent");
    await fire(pane.paneId, "PermissionRequest", { tool_name: "AskUserQuestion", tool_input: { questions: [] } });
    const waiting = await paneOf("agent");
    expect(waiting.state).toBe("waiting_permission");
    expect(await terminal.markState(host, pane.paneId, "working", "MoshiPromptGone", waiting.seq)).toBe(true);
    const after = await paneOf("agent");
    expect(after).toMatchObject({ state: "working", event: "MoshiPromptGone", seq: waiting.seq + 1 });
    expect(after.permissionSeq).toBeUndefined();
  });

  it("ends a Claude question cancelled with Esc, which fires no hook, once the phone sees the screen moved on", async () => {
    tmux("new-session", "-d", "-s", "asker", "-x", "120", "-y", "30", "cat");
    const pane = await paneOf("asker");
    const claude = (event: string, payload: object): Promise<void> => new Promise((resolve) => {
      const child = spawn(hook, ["claude", event], { env: { ...env, TMUX_PANE: pane.paneId, MOSHI_HOOK_ANY_PROCESS: "1" } });
      child.on("close", () => resolve());
      child.stdin.on("error", () => undefined);
      child.stdin.end(JSON.stringify(payload));
    });
    await claude("PermissionRequest", { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "先做哪个？", options: [{ label: "A" }, { label: "B" }] }] } });
    // Esc in the terminal: no hook. Claude goes on, and its next tool keeps the request "open".
    tmux("send-keys", "-t", pane.paneId, "-l", "✻ Thinking… (esc to interrupt)");
    await claude("PreToolUse", { tool_name: "Bash", tool_input: { command: "ls" } });
    const stuck = await paneOf("asker");
    expect(stuck.state).toBe("waiting_permission");
    const snapshot = () => ({ hosts: [{ host, sessions: [{ id: "s", provider: "tmux", remoteSessionId: "asker" }] }] }) as unknown as AppSnapshot;
    const chat = new MobileSessionChat(snapshot, terminal, new LocalRunner(env), { promptGoneConfirmMs: 50 });
    expect(await chat.approval({ hostId: host.id, sessionId: "s" })).toEqual({ open: false });
    expect(await paneOf("asker")).toMatchObject({ state: "working", event: "MoshiPromptGone", seq: stuck.seq + 1 });
  });

  it("shows a literal border label and restores the original options", async () => {
    const pane = await paneOf("agent");
    const backup = await terminal.setBorder(host, pane.paneId, " Bot 接管中 · 100%#(x) ");
    expect(backup).toMatchObject({ windowStatus: "", paneFormat: "" });
    expect(backup.windowId).toMatch(/^@\d+$/u);
    expect(tmux("show-options", "-p", "-v", "-t", pane.paneId, "pane-border-format").replace(/\n$/u, "")).toBe(" Bot 接管中 · 100%%##(x) ");
    expect(tmux("display-message", "-p", "-t", pane.paneId, "#{T:pane-border-format}").replace(/\n$/u, "")).toBe(" Bot 接管中 · 100%#(x) ");
    await terminal.restoreBorder(host, pane.paneId, backup, { keepWindow: true });
    expect(tmux("show-options", "-w", "-v", "-t", pane.paneId, "pane-border-status").trim()).toBe("top");
    await terminal.restoreBorder(host, pane.paneId, backup);
    expect(tmux("show-options", "-w", "-v", "-t", pane.paneId, "pane-border-status").trim()).toBe("");
    expect(tmux("show-options", "-p", "-v", "-t", pane.paneId, "pane-border-format").trim()).toBe("");
  });

  it("reports acceptance exit codes, keeps only the output tail, and stops commands on timeout", async () => {
    expect(await checks.runCheck(host, home, "echo ok; exit 3", 10_000)).toEqual({ exitCode: 3, output: "ok" });
    expect((await checks.runCheck(host, home, "printf upstream-failed; false | true", 10_000)).exitCode).not.toBe(0);
    const long = await checks.runCheck(host, home, "yes x | head -c 50000; true", 10_000);
    expect(long.exitCode).toBe(0);
    expect(long.output.length).toBeLessThanOrEqual(20_000);
    expect((await checks.runCheck(host, "/nonexistent-dir", "true", 10_000)).exitCode).toBe(97);
    // coreutils `timeout` on Linux; perl's alarm on macOS.
    const canStop = spawnSync("sh", ["-c", "command -v timeout || command -v perl"]).status === 0;
    if (canStop) {
      const started = Date.now();
      const slow = await checks.runCheck(host, home, `sleep 30; touch ${home}/should-not-exist`, 6_000);
      expect(slow.exitCode).toBe(124);
      expect(Date.now() - started).toBeLessThan(20_000);
      expect(spawnSync("test", ["-e", `${home}/should-not-exist`]).status).not.toBe(0);
    }
  }, 40_000);

  it("stops the whole check, including the processes it started, at the deadline", async () => {
    const canStop = spawnSync("sh", ["-c", "command -v timeout || command -v perl"]).status === 0;
    if (!canStop) return;
    const marker = join(home, "child-finished");
    const result = await checks.runCheck(host, home, `sh -c "sleep 9; touch ${marker}"; echo done`, 5_000);
    expect(result.exitCode).toBe(124);
    await new Promise((resolve) => setTimeout(resolve, 6_000));
    expect(spawnSync("test", ["-e", marker]).status).not.toBe(0);
  }, 30_000);
});
