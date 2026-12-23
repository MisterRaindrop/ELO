import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostRecord } from "../../shared/contracts";
import { serializeRemoteArgv } from "../providers/ccmux/ssh-runner";
import { AgentProcess, describeAgentExit, KEEPALIVE_LINE, REMOTE_AGENT_WATCHDOG, remoteAgentArgv, type AgentExit } from "./agent-process";
import type { FramedLine } from "./json-lines";
import { FakeChild, until } from "./structured-chat-test-support";

const HOST = { id: "box", displayName: "Box", address: "10.0.0.2", sshPort: 22, username: "dev" } as HostRecord;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

describe("the remote Agent's argv", () => {
  it("passes every value as its own word, never inside the script", () => {
    const cwd = "/srv/it's here; rm -rf / #";
    const argv = remoteAgentArgv(cwd, "claude", ["--resume=abc", "--model", "x$(id)"], { CLAUDE_CODE_ENTRYPOINT: "sdk-ts", ODD: "a'b\"c" }, 90);
    expect(argv.slice(0, 2)).toEqual(["bash", "-lc"]);
    expect(argv[2]).not.toContain("rm -rf");
    expect(argv.slice(3)).toEqual(["moshi-agent", cwd, "90", REMOTE_AGENT_WATCHDOG, "env", "CLAUDE_CODE_ENTRYPOINT=sdk-ts", "ODD=a'b\"c", "claude", "--resume=abc", "--model", "x$(id)"]);
    // What ssh sends: each word single-quoted (KeychainSshRunner's serializeRemoteArgv).
    const line = serializeRemoteArgv(argv);
    expect(line).toContain(`'/srv/it'"'"'s here; rm -rf / #'`);
    expect(line).toContain(`'x$(id)'`);
  });

  it("refuses what it cannot pass safely", () => {
    expect(() => remoteAgentArgv("relative/dir", "claude", [])).toThrow();
    expect(() => remoteAgentArgv("/srv", "claude; id", [])).toThrow();
    expect(() => remoteAgentArgv("/srv", "claude", [], { "BAD NAME": "x" })).toThrow();
    expect(() => remoteAgentArgv("/srv\nx", "claude", [])).toThrow();
  });
});

describe("an Agent process on a host", () => {
  function remoteProcess(options: { keepaliveMs?: number } = {}) {
    const children: FakeChild[] = [];
    const calls: Array<{ host: HostRecord; argv: readonly string[] }> = [];
    const remote = {
      spawnStream: async (host: HostRecord, argv: readonly string[]) => {
        calls.push({ host, argv });
        const child = new FakeChild("ssh", argv);
        children.push(child);
        return child.asChild();
      },
    };
    const process = AgentProcess.start({ where: "remote", host: HOST, cwd: "/srv/app", command: "codex", args: ["app-server"], env: {} }, { remote, keepaliveMs: options.keepaliveMs ?? 20 });
    cleanups.push(() => process.stop(0));
    const lines: FramedLine[] = [];
    process.on("line", (line: FramedLine) => lines.push(line));
    return { process, calls, children, lines };
  }

  it("goes through the ssh runner with the host and the argv above", async () => {
    const { calls, children } = remoteProcess();
    await until(() => children.length === 1);
    expect(calls[0].host).toBe(HOST);
    expect(calls[0].argv).toEqual(remoteAgentArgv("/srv/app", "codex", ["app-server"], {}, 90));
  });

  it("sends keepalives only once the watchdog is there, and only between lines", async () => {
    const { process, children, lines } = remoteProcess();
    await until(() => children.length === 1);
    const child = children[0];
    // A login shell that prints a JSON-looking line, and one that ends without a newline.
    child.stdout.write('Welcome to the box!\n{"motd":true}\nno newline here');
    process.write('{"id":1,');
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(child.received).toEqual([]);
    child.stdout.write('{"type":"moshi_chat_watchdog","version":1}\n');
    await new Promise((resolve) => setTimeout(resolve, 60));
    // Half a frame is out: nothing may be put in the middle of it.
    expect(child.received).toEqual([]);
    process.write('"method":"x"}\n');
    await until(() => child.received.some((frame) => frame.type === "moshi_keepalive"));
    expect(child.received[0]).toEqual({ id: 1, method: "x" });
    // The login shell's banner and the watchdog's own line are not the Agent's output.
    expect(lines).toEqual([]);
    expect(process.stderrTail()).toContain("Welcome to the box!");
    expect(process.stderrTail()).toContain('{"motd":true}');
    // After the watchdog's line, everything is the Agent's.
    child.send({ jsonrpc: "2.0", id: 1, result: {} });
    await until(() => lines.length === 1);
    expect(lines[0]).toMatchObject({ kind: "frame", value: { id: 1, result: {} } });
  });

  it("closes by ending stdin, then ends the ssh client when the session lingers", async () => {
    const { process, children } = remoteProcess();
    await until(() => children.length === 1);
    let exit: AgentExit | undefined;
    process.once("exit", (value: AgentExit) => { exit = value; });
    process.stop(30);
    await until(() => children[0].stdinEnded);
    await until(() => exit !== undefined);
    expect(children[0].signals).toEqual(["SIGTERM"]);
  });

  it("reports an ssh that could not start", async () => {
    const process = AgentProcess.start({ where: "remote", host: HOST, cwd: "/srv", command: "claude", args: [], env: {} },
      { remote: { spawnStream: () => Promise.reject(new Error("SSH authentication failed")) } });
    let exit: AgentExit | undefined;
    process.once("exit", (value: AgentExit) => { exit = value; });
    await until(() => exit !== undefined);
    expect(describeAgentExit("claude", exit!, true)).toContain("SSH authentication failed");
  });

  it("names a missing Agent or directory", () => {
    expect(describeAgentExit("codex", { code: 127, signal: null, stderr: "env: 'codex': No such file or directory" }, true)).toContain("找不到 Codex");
    expect(describeAgentExit("claude", { code: 66, signal: null, stderr: "" }, true)).toBe("主机上没有这个目录");
  });
});

describe("the remote watchdog (real python3 and processes)", () => {
  /** A stand-in Agent: echoes its stdin lines, and leaves a child of its own running. */
  /** Its child ignores SIGTERM, as a stubborn tool might. */
  const AGENT = String.raw`
import os,subprocess,sys
child=subprocess.Popen([sys.executable,"-c","import signal,time\nsignal.signal(signal.SIGTERM,signal.SIG_IGN)\ntime.sleep(300)"])
sys.stdout.write("child %d\n"%child.pid); sys.stdout.flush()
for line in sys.stdin:
    sys.stdout.write("got "+line); sys.stdout.flush()
    if line.strip()=="quit": sys.exit(7)
`;

  async function watchdog(idleSeconds: number) {
    const dir = await mkdtemp(join(tmpdir(), "moshi-watchdog-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const child = spawn("python3", ["-c", REMOTE_AGENT_WATCHDOG, String(idleSeconds), "python3", "-c", AGENT], { cwd: dir, stdio: "pipe" }) as ChildProcessWithoutNullStreams;
    cleanups.push(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    await until(() => /child (\d+)/u.test(output), 5_000);
    const grandchild = Number(/child (\d+)/u.exec(output)![1]);
    cleanups.push(() => { try { process.kill(grandchild, "SIGKILL"); } catch { /* gone */ } });
    return { child, exited, grandchild, output: () => output };
  }

  it("announces itself, passes lines through and keeps the keepalives to itself", async () => {
    const run = await watchdog(0);
    expect(run.output().split("\n").slice(0, 2)).toEqual(["", '{"type":"moshi_chat_watchdog","version":1}']);
    run.child.stdin.write(`${KEEPALIVE_LINE}\nhello\n`);
    await until(() => run.output().includes("got hello"), 5_000);
    expect(run.output()).not.toContain("moshi_keepalive");
    run.child.stdin.write("quit\n");
    expect(await run.exited).toBe(7);
  });

  it("kills what the Agent left running when it exits on its own", async () => {
    const run = await watchdog(0);
    run.child.stdin.write("quit\n");
    expect(await run.exited).toBe(7);
    await until(() => !alive(run.grandchild), 8_000);
  }, 15_000);

  it("ends the Agent and what it started when its stdin ends (Moshi closed, or ssh dropped)", async () => {
    const run = await watchdog(0);
    expect(alive(run.grandchild)).toBe(true);
    run.child.stdin.end();
    await run.exited;
    await until(() => !alive(run.grandchild), 8_000);
  }, 15_000);

  it("ends the Agent when Moshi has not been heard from for the idle time", async () => {
    const run = await watchdog(1);
    await run.exited;
    await until(() => !alive(run.grandchild), 8_000);
  }, 15_000);
});

describe("the remote launch script, run here with bash -c instead of over ssh (real processes)", () => {
  async function launch(cwd: string, command: string[]) {
    const argv = remoteAgentArgv(cwd, command[0], command.slice(1), { MOSHI_TEST: "it's set" }, 0);
    const child = spawn("bash", ["-c", ...argv.slice(2)], { stdio: "pipe", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmpdir() } });
    cleanups.push(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
    let output = "";
    let errors = "";
    child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { errors += chunk.toString(); });
    child.stdin.end();
    const code = await new Promise<number | null>((resolve) => child.once("exit", (value) => resolve(value)));
    return { code, output, errors };
  }

  it("runs the Agent in the directory, with its variables, under the watchdog", async () => {
    const dir = await mkdtemp(join(tmpdir(), "moshi launch '$(dir)'-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const run = await launch(dir, ["sh", "-c", 'printf "%s|%s\\n" "$(pwd -P)" "$MOSHI_TEST"']);
    expect(run.output.split("\n").slice(0, 2)).toEqual(["", '{"type":"moshi_chat_watchdog","version":1}']);
    expect(run.output).toContain(`|it's set`);
    expect(run.code).toBe(0);
  });

  it("imports nothing of the project it runs in, and writes no bytecode there", async () => {
    const dir = await mkdtemp(join(tmpdir(), "moshi-launch-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    // The watchdog imports queue, signal, subprocess…: a project's own files of those names must not take their place.
    for (const name of ["queue", "signal", "subprocess", "threading"]) await writeFile(join(dir, `${name}.py`), "open(__file__ + '.ran', 'w').close()\nraise SystemExit(9)\n");
    const run = await launch(dir, ["sh", "-c", "echo ok"]);
    expect(run.code).toBe(0);
    expect(run.output).toContain("ok");
    expect((await readdir(dir)).sort()).toEqual(["queue.py", "signal.py", "subprocess.py", "threading.py"]);
  });

  it("exits 66 for a directory the host does not have, and 127 for an Agent it does not have", async () => {
    expect((await launch("/nonexistent/moshi-dir", ["sh", "-c", "true"])).code).toBe(66);
    expect((await launch(tmpdir(), ["moshi-no-such-agent"])).code).toBe(127);
  });

  it("inherits interactive bashrc proxy exports without leaking stdout banners and preserves explicit env precedence", async () => {
    const dir = await mkdtemp(join(tmpdir(), "moshi-rc-home-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, ".bash_profile"), '[ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"\n');
    await writeFile(join(dir, ".bashrc"), [
      '[ -z "$PS1" ] && return',
      'echo "NOISY_RC_BANNER"',
      'export HTTPS_PROXY="http://198.51.100.10:1080"',
      'export MOSHI_TEST="from-bashrc"',
    ].join("\n") + "\n");
    const argv = remoteAgentArgv(dir, "sh", ["-c", 'printf "%s|%s\\n" "$HTTPS_PROXY" "$MOSHI_TEST"'], { MOSHI_TEST: "explicit-wins" }, 0);
    const child = spawn("bash", ["-c", ...argv.slice(2)], {
      stdio: "pipe",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, SHELL: "/bin/bash" },
    });
    cleanups.push(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    child.stdin.end();
    const code = await new Promise<number | null>((resolve) => child.once("exit", (value) => resolve(value)));
    expect(code).toBe(0);
    expect(output).toContain("http://198.51.100.10:1080|explicit-wins");
    expect(output).not.toContain("NOISY_RC_BANNER");
  });
});

describe("an Agent process on this Mac (real processes)", () => {
  it("leads its own process group, and closing it ends the commands it started", async () => {
    const dir = await mkdtemp(join(tmpdir(), "moshi-agent-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const process_ = AgentProcess.start({ where: "local", cwd: dir, command: "/bin/sh", args: ["-c", "sleep 300 & echo \"{\\\"pid\\\":$!}\"; wait"], env: { PATH: "/usr/bin:/bin" } });
    const lines: FramedLine[] = [];
    process_.on("line", (line: FramedLine) => lines.push(line));
    let exit: AgentExit | undefined;
    process_.once("exit", (value: AgentExit) => { exit = value; });
    await until(() => lines.length === 1, 5_000);
    const sleeper = (lines[0] as Extract<FramedLine, { kind: "frame" }>).value.pid as number;
    cleanups.push(() => { try { process.kill(sleeper, "SIGKILL"); } catch { /* gone */ } });
    expect(alive(sleeper)).toBe(true);
    process_.stop(0);
    await until(() => exit !== undefined, 5_000);
    await until(() => !alive(sleeper), 5_000);
  }, 15_000);

  it("kills what the Agent left running when it exits on its own", async () => {
    const dir = await mkdtemp(join(tmpdir(), "moshi-agent-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const stubborn = "import signal,time\nsignal.signal(signal.SIGTERM,signal.SIG_IGN)\ntime.sleep(300)";
    const script = `import subprocess,sys\nchild=subprocess.Popen([sys.executable,"-c",${JSON.stringify(stubborn)}])\nprint('{"pid":%d}'%child.pid,flush=True)`;
    const process_ = AgentProcess.start({ where: "local", cwd: dir, command: "/usr/bin/env", args: ["python3", "-c", script], env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
    const lines: FramedLine[] = [];
    process_.on("line", (line: FramedLine) => lines.push(line));
    await until(() => lines.length === 1, 5_000);
    const leftover = (lines[0] as Extract<FramedLine, { kind: "frame" }>).value.pid as number;
    cleanups.push(() => { try { process.kill(leftover, "SIGKILL"); } catch { /* gone */ } });
    await until(() => process_.exited !== undefined, 5_000);
    await until(() => !alive(leftover), 6_000);
  }, 15_000);

  it("reports a command that is not there", async () => {
    const process_ = AgentProcess.start({ where: "local", cwd: tmpdir(), command: "/nonexistent/claude", args: [], env: {} });
    let exit: AgentExit | undefined;
    process_.once("exit", (value: AgentExit) => { exit = value; });
    await until(() => exit !== undefined, 5_000);
    expect(describeAgentExit("claude", exit!, false)).toBe("本机找不到 Claude Code（claude）");
  });
});
