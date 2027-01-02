// The hook script's MOSHI_PANE path end to end: the real daemon bundle and its moshi-pane tool
// (built here from vite.daemon.config.ts) launched by Moshi's launcher in a private runtime
// directory with a temporary HOME, the real hook script installed there, and hooks fired from
// inside a daemon terminal, from outside it, and from a stand-in for Codex's shared app-server.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DaemonManager } from "../daemon/daemon-manager";
import { daemonEndpointPaths } from "../../daemon/daemon-paths";
import { processIsGone } from "../../daemon/endpoint/daemon-pid-file";
import { daemonStateKey, guardedApprovalKey, guardedSendText, readPayload } from "../daemon/daemon-agent-ops";
import { HOOK_RELATIVE_PATH, HOOK_SCRIPT } from "./hook-script";
import { hookRegistryPath } from "../../daemon/daemon-hook-registry";

async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  for (;;) {
    try {
      last = await read();
      if (done(last)) return last;
    } catch {
      // Not ready yet.
    }
    if (Date.now() > deadline) throw new Error(`Timed out; last value: ${JSON.stringify(last)}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
}

describe("moshi-hook in a Moshi daemon terminal", { timeout: 60_000 }, () => {
  let root: string;
  let home: string;
  let bundle: string;
  let runtimeDir: string;
  let moshi: DaemonManager;
  let hook: string;
  /** A private tmux server (never the user's): its socket, and $TMUX pointing the hook's tmux at it. */
  let tmuxSocket: string;
  let tmuxEnv: string;
  const tmux = (...args: string[]): string => execFileSync("tmux", ["-S", tmuxSocket, ...args], { encoding: "utf8" });
  const shellId = "d0123456789";
  const catId = "d00000000aa";
  const registryName = () => hookRegistryPath(home, daemonEndpointPaths(runtimeDir, "0.0.1").name, runtimeDir).split("/").pop()!;
  const stateFile = (id: string, kind: string) => join(home, ".moshi/state", `${daemonStateKey(id)}.${kind}.json`);
  const options = (id: string) => moshi.request("getOptions", { id });
  const screen = async (id: string) => (await moshi.request("capture", { id, historyLines: 200 })).text;
  let done = 0;
  /** A stand-in for Codex's shared app-server: its command line holds " app-server". */
  function appServer(): string {
    const server = join(root, "codex");
    writeFileSync(server, `#!/bin/sh\n'${hook}' codex "$1"\ntrue\n`);
    chmodSync(server, 0o700);
    return server;
  }
  /** Runs the hook from the terminal's own shell, as an Agent in it would. */
  async function fireInside(agent: string, event: string, payload: object): Promise<void> {
    const marker = `hook-done-${(done += 1)}`;
    writeFileSync(join(root, "payload.json"), JSON.stringify(payload));
    await moshi.request("sendText", { id: shellId, text: `"$HOME/${HOOK_RELATIVE_PATH}" ${agent} ${event} < '${join(root, "payload.json")}'; echo ${marker}\r` });
    await until(() => screen(shellId), (text) => new RegExp(`^${marker}$`, "mu").test(text));
  }
  /** Runs the hook from a process outside every terminal, with a terminal's variables. */
  function fireOutside(argv: string[], payload: object, extra: NodeJS.ProcessEnv = {}): Promise<void> {
    const paths = daemonEndpointPaths(runtimeDir, "0.0.1");
    return new Promise((resolveRun) => {
      const child = spawn(argv[0], argv.slice(1), {
        env: {
          ...process.env,
          HOME: home,
          // A daemon terminal has no $TMUX; here it points the hook's tmux at the private server.
          TMUX: tmuxEnv,
          TMUX_PANE: "",
          MOSHI_PANE: shellId,
          MOSHI_DAEMON: paths.socketPath,
          MOSHI_DAEMON_TOKEN_FILE: paths.tokenPath,
          MOSHI_NODE: process.execPath,
          MOSHI_PANE_TOOL: join(bundle, "moshi-pane.js"),
          ...extra,
        },
      });
      child.on("close", () => resolveRun());
      child.stdin.on("error", () => undefined);
      child.stdin.end(JSON.stringify(payload));
    });
  }

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "zzp-")));
    home = join(root, "home");
    mkdirSync(join(home, ".moshi/hooks"), { recursive: true });
    hook = join(home, HOOK_RELATIVE_PATH);
    writeFileSync(hook, HOOK_SCRIPT);
    chmodSync(hook, 0o700);
    // The bundle loads node-pty from a node_modules above it, as it does in app.asar.unpacked.
    symlinkSync(resolve("node_modules"), join(root, "node_modules"));
    bundle = join(root, "bundle");
    await build({ configFile: resolve("vite.daemon.config.ts"), logLevel: "silent", build: { outDir: bundle, emptyOutDir: true } });
    expect(existsSync(join(bundle, "moshi-pane.js"))).toBe(true);
    tmuxSocket = join(root, "tm");
    tmux("-f", "/dev/null", "new-session", "-d", "-s", "hooktest", "-x", "80", "-y", "20");
    tmuxEnv = `${tmuxSocket},${tmux("display-message", "-p", "#{pid}").trim()},0`;
    runtimeDir = join(root, "rt");
    moshi = new DaemonManager({
      runtimeDir,
      daemonVersion: "0.0.1",
      entryPath: join(bundle, "daemon-entry.js"),
      execPath: process.execPath,
      env: { ...process.env, HOME: home },
      extraArgs: ["--shell", "/bin/sh", "--no-restore"],
      reconnectDelaysMs: [50, 200],
    });
    await moshi.start();
    await moshi.createTerminal({ id: shellId, cols: 120, rows: 40, cwd: home, env: { HOME: home, PS1: "$ " } });
    await moshi.createTerminal({ id: catId, cols: 120, rows: 40, cwd: home, env: { HOME: home }, command: "exec cat" });
  });

  afterAll(async () => {
    const pids = readdirSync(runtimeDir)
      .filter((name) => name.endsWith(".pid"))
      .map((name) => Number(JSON.parse(readFileSync(join(runtimeDir, name), "utf8")).pid));
    if (tmuxSocket) spawnSync("tmux", ["-S", tmuxSocket, "kill-server"]);
    await moshi?.shutdownDaemons({ killTerminals: true });
    moshi?.stop();
    await until(() => pids.every(processIsGone), Boolean);
    unlinkSync(join(root, "node_modules"));
    rmSync(root, { recursive: true, force: true });
  });

  it("gives every terminal what the hook needs to find moshi-pane and the daemon", async () => {
    await moshi.request("sendText", { id: shellId, text: "echo \"tool=$MOSHI_PANE_TOOL\"; echo \"node=$MOSHI_NODE\"; echo \"token=$MOSHI_DAEMON_TOKEN_FILE\"\r" });
    const text = await until(() => screen(shellId), (value) => /^token=\//mu.test(value));
    expect(text).toContain(`tool=${join(bundle, "moshi-pane.js")}`);
    expect(text).toContain(`node=${process.execPath}`);
    expect(text).toContain(`token=${daemonEndpointPaths(runtimeDir, "0.0.1").tokenPath}`);
  });

  it("records state, sequence, payload files and the transcript identity from inside the terminal", async () => {
    const { pid } = await moshi.request("info", { id: shellId });
    await fireInside("claude", "SessionStart", { session_id: "s1" });
    expect(await options(shellId)).toMatchObject({ "@moshi_state": "idle", "@moshi_agent": "claude", "@moshi_event": "SessionStart", "@moshi_seq": "1" });
    expect(JSON.parse(readFileSync(stateFile(shellId, "start"), "utf8"))).toEqual({ session_id: "s1" });
    expect(JSON.parse(readFileSync(stateFile(shellId, "transcript"), "utf8"))).toEqual({ panePid: pid, agent: "claude", payload: { session_id: "s1" } });

    await fireInside("claude", "PermissionRequest", { tool_name: "Bash", tool_input: { command: "rm -rf build" } });
    const waiting = await options(shellId);
    expect(waiting).toMatchObject({ "@moshi_state": "waiting_permission", "@moshi_detail": "rm -rf build", "@moshi_seq": "2", "@moshi_permseq": "2" });
    expect(Number(waiting["@moshi_ts"])).toBeGreaterThan(1_700_000_000);
    expect(await readPayload(moshi, shellId, "permission")).toMatchObject({ tool_input: { command: "rm -rf build" } });
    expect(await guardedApprovalKey(moshi, shellId, "y", "1")).toBe("stale");

    await fireInside("claude", "Stop", { last_assistant_message: "完成了" });
    expect(await options(shellId)).toMatchObject({ "@moshi_state": "idle", "@moshi_event": "Stop", "@moshi_seq": "3", "@moshi_permseq": "" });
    expect(JSON.parse(readFileSync(stateFile(shellId, "stop"), "utf8"))).toEqual({ last_assistant_message: "完成了" });
    expect(await readPayload(moshi, shellId, "stop")).toEqual({ last_assistant_message: "完成了" });
    // The shell is still the foreground program: a fill is refused, whatever the hook state says.
    expect(await guardedSendText(moshi, shellId, "echo NEVER-RAN", 3)).toBe("shell");
    await new Promise((resolveWait) => setTimeout(resolveWait, 300));
    expect(await screen(shellId)).not.toContain("NEVER-RAN\n");

    await fireInside("claude", "SessionEnd", {});
    expect((await options(shellId))["@moshi_state"]).toBe("ended");
    // Unknown events change nothing.
    await fireInside("codex", "Notification", {});
    expect((await options(shellId))["@moshi_seq"]).toBe("4");
  });

  it("keeps the record a resume needs: the Agent the terminal's shell runs, its conversation, until it exits", async () => {
    const { pid: shellPid } = await moshi.request("info", { id: shellId });
    // A stand-in for Claude Code started at the shell: it runs the hook, then keeps running.
    const agent = join(root, "agent.sh");
    writeFileSync(agent, `#!/bin/sh\n'${hook}' claude "$1" < "$2"\necho "$3"\nexec sleep 30\n`);
    chmodSync(agent, 0o700);
    const sessionId = "0f0e0d0c-0b0a-4908-8706-050403020100";
    writeFileSync(join(root, "start.json"), JSON.stringify({ session_id: sessionId, transcript_path: join(home, "t.jsonl"), cwd: home, effort: { level: "high" }, permission_mode: "plan", source: "startup" }));
    await moshi.request("sendText", { id: shellId, text: `'${agent}' SessionStart '${join(root, "start.json")}' agent-reported &\r` });
    // Printed after the background job's prompt; the command line itself ends with " &".
    await until(() => screen(shellId), (text) => /agent-reported$/mu.test(text));
    const record = () => JSON.parse(readFileSync(stateFile(shellId, "resume"), "utf8")) as { pid: number; running: boolean; agent: string; session: Record<string, string> };
    const seen = await until(record, (value) => value.running);
    expect(seen).toMatchObject({ agent: "claude", running: true, session: { id: sessionId, cwd: home, effort: "high" } });
    // What the payload claims about permissions is never kept: it cannot raise a resume's privileges.
    expect(seen.session).not.toHaveProperty("permissionMode");
    // The Agent's own process, started by the terminal's shell, not the shell or the hook.
    expect(seen.pid).not.toBe(shellPid);
    expect(Number(execFileSync("ps", ["-o", "ppid=", "-p", String(seen.pid)], { encoding: "utf8" }).trim())).toBe(shellPid);
    // It exits on its own while the daemon runs: no longer one to resume.
    process.kill(seen.pid, "SIGKILL");
    await until(record, (value) => !value.running, 10_000);
  });

  it("keeps the conversation of the terminal's Agent when an Agent it started through its tools reports and exits", async () => {
    const { pid: shellPid } = await moshi.request("info", { id: shellId });
    const parentId = "1a1a1a1a-0000-4000-8000-00000000000a";
    const nestedId = "2b2b2b2b-0000-4000-8000-00000000000b";
    const payload = (name: string, body: object) => {
      writeFileSync(join(root, name), JSON.stringify(body));
      return join(root, name);
    };
    const parentStart = payload("p-start.json", { session_id: parentId, transcript_path: join(home, "p.jsonl"), cwd: home, source: "startup" });
    const nestedStart = payload("n-start.json", { session_id: nestedId, transcript_path: join(home, "n.jsonl"), cwd: home, source: "startup" });
    const nestedEnd = payload("n-end.json", { session_id: nestedId, reason: "prompt_input_exit" });
    // Stand-ins named like the Agent: the terminal's Claude, and a `claude -p` it starts and that exits.
    mkdirSync(join(root, "outer"), { recursive: true });
    mkdirSync(join(root, "inner"), { recursive: true });
    const inner = join(root, "inner", "claude");
    writeFileSync(inner, `#!/bin/sh\n'${hook}' claude SessionStart < '${nestedStart}'\n'${hook}' claude SessionEnd < '${nestedEnd}'\n`);
    chmodSync(inner, 0o700);
    const outer = join(root, "outer", "claude");
    // Only the script can emit the completion marker. A partial PTY echo of
    // the submitted command can otherwise match it before the first hook runs.
    writeFileSync(outer, `#!/bin/sh\n'${hook}' claude SessionStart < '${parentStart}'\n'${inner}'\necho nested-done\nexec sleep 30\n`);
    chmodSync(outer, 0o700);
    await moshi.request("sendText", { id: shellId, text: `'${outer}' &\r` });
    await until(() => screen(shellId), (text) => /nested-done$/mu.test(text));
    const record = JSON.parse(readFileSync(stateFile(shellId, "resume"), "utf8")) as { pid: number; running: boolean; session: { id: string } };
    expect(record).toMatchObject({ running: true, session: { id: parentId } });
    expect(Number(execFileSync("ps", ["-o", "ppid=", "-p", String(record.pid)], { encoding: "utf8" }).trim())).toBe(shellPid);
    process.kill(record.pid, "SIGKILL");
    await until(() => JSON.parse(readFileSync(stateFile(shellId, "resume"), "utf8")) as { running: boolean }, (value) => !value.running, 10_000);
  });

  it("gives the flags Moshi noted only to the Agent started with that launch's id in its environment", async () => {
    const launchId = "5e5e5e5e5e5e5e5e";
    const recipe = { agent: "claude" as const, args: ["--dangerously-skip-permissions"], env: {} };
    const sessionId = "5f5f5f5f-0000-4000-8000-00000000000f";
    writeFileSync(join(root, "l-start.json"), JSON.stringify({ session_id: sessionId, transcript_path: join(home, "l.jsonl"), cwd: home, source: "startup" }));
    // A stand-in Agent: runs the hook, then keeps running until killed.
    const agent = join(root, "launched-claude");
    mkdirSync(agent, { recursive: true });
    writeFileSync(join(agent, "claude"), `#!/bin/sh\n'${hook}' claude SessionStart < '${join(root, "l-start.json")}'\necho "$1"\nexec sleep 30\n`);
    chmodSync(join(agent, "claude"), 0o700);
    const record = () => JSON.parse(readFileSync(stateFile(shellId, "resume"), "utf8")) as { pid: number; running: boolean; launch?: unknown };
    const waitGone = async () => {
      if (!existsSync(stateFile(shellId, "resume"))) return;
      const { pid, running } = record();
      if (!running) return;
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
      await until(record, (value) => !value.running, 10_000);
    };
    await waitGone();
    await moshi.request("noteAgentLaunch", { id: shellId, launch: recipe, launchId });
    // Started by hand, without the launch's id: no recipe.
    await moshi.request("sendText", { id: shellId, text: `'${join(agent, "claude")}' by-hand &\r` });
    await until(() => screen(shellId), (text) => /by-hand$/mu.test(text));
    await until(record, (value) => value.running);
    expect(record()).not.toHaveProperty("launch");
    await waitGone();
    // Started with it (as Moshi types it): the recipe.
    await moshi.request("sendText", { id: shellId, text: `env MOSHI_LAUNCH_ID=${launchId} '${join(agent, "claude")}' by-moshi &\r` });
    await until(() => screen(shellId), (text) => /by-moshi$/mu.test(text));
    await until(record, (value) => value.running);
    expect(record()).toMatchObject({ running: true, launch: recipe });
    await waitGone();
  });

  it("ignores a hook run outside the terminal with the terminal's variables", async () => {
    const before = (await options(shellId))["@moshi_seq"];
    await fireOutside([hook, "codex", "Stop"], {});
    expect((await options(shellId))["@moshi_seq"]).toBe(before);
    // With the test override every process counts (as the tmux tests fire hooks).
    await fireOutside([hook, "codex", "Stop"], {}, { MOSHI_HOOK_ANY_PROCESS: "1" });
    expect((await options(shellId))["@moshi_seq"]).toBe(String(Number(before) + 1));
  });

  it("routes a daemon-served Codex session to the terminal its Moshi marker named", async () => {
    const server = appServer();
    const fromServer = (event: string, payload: object) => fireOutside(["sh", server, event, "app-server"], payload);

    expect(await guardedSendText(moshi, catId, "report please", 0, { mark: true })).toBe("sent");
    const mark = (await options(catId))["@moshi_bind"];
    expect(mark).toMatch(/^[0-9a-f]{12}$/u);
    const seq = () => options(catId).then((values) => Number(values["@moshi_seq"] ?? 0));

    // Before any marker arrives, the session belongs to no terminal (not even the one in MOSHI_PANE).
    const shellSeq = (await options(shellId))["@moshi_seq"];
    await fromServer("SessionStart", { session_id: "thread-1" });
    expect(await seq()).toBe(0);
    await fromServer("UserPromptSubmit", { session_id: "thread-1", prompt: `report please\n\n[moshi:${mark}]` });
    expect(await options(catId)).toMatchObject({ "@moshi_state": "working", "@moshi_agent": "codex", "@moshi_seq": "1" });
    expect(readFileSync(join(runtimeDir, "hook-bindings/session-thread-1"), "utf8")).toBe(`moshi ${registryName()} ${catId} ${(await moshi.request("info", { id: catId })).pid}\n`);
    await fromServer("Stop", { session_id: "thread-1", last_assistant_message: "进展如下" });
    expect(await options(catId)).toMatchObject({ "@moshi_state": "idle", "@moshi_event": "Stop", "@moshi_seq": "2" });
    expect(await readPayload(moshi, catId, "stop")).toMatchObject({ last_assistant_message: "进展如下" });
    // Another session and an unknown marker never touch the terminal.
    await fromServer("UserPromptSubmit", { session_id: "thread-2", prompt: "[moshi:000000000000]" });
    await fromServer("Stop", { session_id: "thread-2" });
    expect(await seq()).toBe(2);
    // A prompt without the marker marks the terminal busy but ends the binding.
    await fromServer("UserPromptSubmit", { session_id: "thread-1", prompt: "typed by hand" });
    expect(await options(catId)).toMatchObject({ "@moshi_state": "working", "@moshi_seq": "3" });
    await fromServer("Stop", { session_id: "thread-1" });
    expect(await seq()).toBe(3);
    // The session starting again ends a binding at once.
    await fromServer("UserPromptSubmit", { session_id: "thread-1", prompt: `next\n\n[moshi:${mark}]` });
    await fromServer("SessionStart", { session_id: "thread-1", source: "resume" });
    await fromServer("Stop", { session_id: "thread-1" });
    expect(await seq()).toBe(4);
    // A binding whose root pid no longer matches counts for nothing.
    writeFileSync(join(runtimeDir, "hook-bindings/session-thread-3"), `moshi ${registryName()} ${catId} 1\n`);
    await fromServer("Stop", { session_id: "thread-3" });
    expect(await seq()).toBe(4);
    expect((await options(shellId))["@moshi_seq"]).toBe(shellSeq);
  });
  it("names this daemon's moshi-pane in ~/.moshi/daemons for hooks run outside its terminals", () => {
    const entry = hookRegistryPath(home, daemonEndpointPaths(runtimeDir, "0.0.1").name, runtimeDir);
    const paths = daemonEndpointPaths(runtimeDir, "0.0.1");
    expect(readFileSync(entry, "utf8")).toBe(`${process.execPath}\n${join(bundle, "moshi-pane.js")}\n${paths.socketPath}\n${paths.tokenPath}\n`);
  });

  it("binds a session that an app-server started in a daemon terminal serves in a tmux pane", async () => {
    const server = appServer();
    const fromServer = (event: string, payload: object) => fireOutside(["sh", server, event, "app-server"], payload);
    const pane = tmux("display-message", "-p", "-t", "hooktest", "#{pane_id}").trim();
    const panePid = tmux("display-message", "-p", "-t", "hooktest", "#{pane_pid}").trim();
    tmux("set-option", "-p", "-t", pane, "@moshi_bind", "0a0b0c0d0e0f");
    const paneOptions = () => tmux("display-message", "-p", "-t", pane, "#{@moshi_state}|#{@moshi_agent}|#{@moshi_seq}");
    const shellSeq = (await options(shellId))["@moshi_seq"];

    await fromServer("SessionStart", { session_id: "thread-tmux" });
    await fromServer("UserPromptSubmit", { session_id: "thread-tmux", prompt: "go\n\n[moshi:0a0b0c0d0e0f]" });
    expect(readFileSync(join(runtimeDir, "hook-bindings/session-thread-tmux"), "utf8")).toBe(`${pane} ${panePid}\n`);
    expect(paneOptions().trim()).toBe("working|codex|1");
    await fromServer("Stop", { session_id: "thread-tmux", last_assistant_message: "done in tmux" });
    expect(paneOptions().trim()).toBe("idle|codex|2");
    expect(JSON.parse(readFileSync(join(home, `.moshi/state/pane-${pane.slice(1)}.stop.json`), "utf8"))).toEqual({ session_id: "thread-tmux", last_assistant_message: "done in tmux" });
    // The daemon terminal whose variables the app-server has is left alone.
    expect((await options(shellId))["@moshi_seq"]).toBe(shellSeq);
  });

  it("binds a session that an app-server started in a tmux pane serves in a daemon terminal", async () => {
    const server = appServer();
    const pane = tmux("display-message", "-p", "-t", "hooktest", "#{pane_id}").trim();
    const noDaemon = { MOSHI_PANE: "", MOSHI_DAEMON: "", MOSHI_DAEMON_TOKEN_FILE: "", MOSHI_NODE: "", MOSHI_PANE_TOOL: "", TMUX_PANE: pane };
    const fromServer = (event: string, payload: object) => fireOutside(["sh", server, event, "app-server"], payload, noDaemon);
    await moshi.request("setOptions", { id: catId, set: { "@moshi_bind": "feedfacecafe" } });
    const seq = () => options(catId).then((values) => Number(values["@moshi_seq"] ?? 0));
    const before = await seq();
    const paneSeq = tmux("display-message", "-p", "-t", pane, "#{@moshi_seq}").trim();

    await fromServer("UserPromptSubmit", { session_id: "thread-moshi", prompt: "go\n\n[moshi:feedfacecafe]" });
    const { pid } = await moshi.request("info", { id: catId });
    expect(readFileSync(join(home, ".moshi/state/session-thread-moshi"), "utf8")).toBe(`moshi ${registryName()} ${catId} ${pid}\n`);
    expect(await options(catId)).toMatchObject({ "@moshi_state": "working", "@moshi_agent": "codex", "@moshi_seq": String(before + 1) });
    await fromServer("Stop", { session_id: "thread-moshi", last_assistant_message: "done in the daemon" });
    expect(await options(catId)).toMatchObject({ "@moshi_state": "idle", "@moshi_seq": String(before + 2) });
    expect(await readPayload(moshi, catId, "stop")).toMatchObject({ last_assistant_message: "done in the daemon" });
    // The pane the app-server runs in is left alone.
    expect(tmux("display-message", "-p", "-t", pane, "#{@moshi_seq}").trim()).toBe(paneSeq);
  });
});
