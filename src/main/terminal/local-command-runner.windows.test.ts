import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { LocalCommandRunner } from "../remote/local-runner";
import { killProcessTree } from "./process-tree";
import { buildWindowsCommand, resolveWindowsExecutable } from "./windows-command";

const host = { id: "local" } as HostRecord;
const homeDirectory = "C:\\Users\\Test User";
const comspec = "C:\\Windows\\System32\\cmd.exe";

function fakeChild() {
  return Object.assign(new EventEmitter(), {
    pid: 1234,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => true),
  });
}

describe("Windows command resolution", () => {
  it("uses a case-insensitive environment and resolves PATHEXT in PATH order", () => {
    const shim = "D:\\CLI Shims\\typescript-language-server.cmd";
    const env = { Path: '"D:\\CLI Shims";C:\\Tools', pathext: ".CMD;.EXE" };
    const isFile = (file: string) => [shim, "C:\\Tools\\typescript-language-server.exe"].some((item) => item.toLowerCase() === file.toLowerCase());
    expect(resolveWindowsExecutable("typescript-language-server", { cwd: homeDirectory, env, isFile })).toBe(shim.replace(".cmd", ".CMD"));
    expect(resolveWindowsExecutable(shim, { cwd: homeDirectory, env, isFile })).toBe(shim);
    expect(resolveWindowsExecutable("C:\\Tools\\missing", { cwd: homeDirectory, env, isFile })).toBeUndefined();
  });

  it("resolves a sibling Git shell from a custom installation before the WSL launcher", () => {
    const args = ["-lc", "printf '%s' \"$1\"", "elo", "line one\nline two"];
    const paths = ["D:\\Apps\\Git\\cmd\\git.exe", "D:\\Apps\\Git\\bin\\bash.exe", "C:\\Windows\\System32\\bash.exe"];
    const env = { Path: "C:\\Windows\\System32;D:\\Apps\\Git\\cmd", SystemRoot: "C:\\Windows" };
    expect(buildWindowsCommand("bash", args, { cwd: homeDirectory, env, isFile: (path) => paths.includes(path) }))
      .toEqual({ file: paths[1], args });
    expect(() => buildWindowsCommand("bash", args, {
      cwd: homeDirectory, env, isFile: (path) => path === paths[2],
    })).toThrow("Install Git for Windows");
  });

  it("quotes a batch shim under ComSpec and rejects words cmd would reinterpret", () => {
    const shim = "C:\\Tools & CLI\\typescript-language-server.cmd";
    const options = { cwd: homeDirectory, env: { ComSpec: comspec }, isFile: (path: string) => path === shim };
    expect(buildWindowsCommand(shim, ["--stdio", "a & b", "C:\\with space\\"], options)).toEqual({
      file: comspec,
      args: ["/d", "/v:off", "/s", "/c", '""C:\\Tools & CLI\\typescript-language-server.cmd" "--stdio" "a & b" "C:\\with space\\\\""'],
      windowsVerbatimArguments: true,
    });
    for (const argument of ["%PATH%", 'a"b', "a\nb"]) {
      expect(() => buildWindowsCommand(shim, [argument], options)).toThrow("Windows batch commands");
    }
  });

  it("passes explicit cmd script text through and leaves native PowerShell argv intact", () => {
    const options = { cwd: homeDirectory, env: {}, isFile: () => false };
    const cmdArgs = ["/d", "/s", "/c", 'echo "a b"'];
    expect(buildWindowsCommand("cmd", cmdArgs, options)).toEqual({
      file: "cmd.exe", args: cmdArgs, windowsVerbatimArguments: true,
    });
    const psArgs = ["-NoProfile", "-Command", "Write-Output 'a b'"];
    expect(buildWindowsCommand("powershell.exe", psArgs, options)).toEqual({ file: "powershell.exe", args: psArgs });
  });
});

describe("local command execution with an injected Windows platform", () => {
  it("uses native argv and Windows spawn options while keeping stdin and both output streams", async () => {
    const child = fakeChild();
    const start = vi.fn(() => child as unknown as ChildProcessWithoutNullStreams);
    const runner = new LocalCommandRunner({ platform: "win32", spawn: start, homeDirectory, env: {}, isFile: () => false });
    const running = runner.run(host, ["git.exe", "status", "--", "a & b"], { stdin: "input" });
    expect(start).toHaveBeenCalledWith("git.exe", ["status", "--", "a & b"], { cwd: homeDirectory, env: {}, windowsHide: true });
    expect(child.stdin.read().toString()).toBe("input");
    child.stdout.write(Buffer.from("out"));
    child.stderr.write(Buffer.from("err"));
    child.emit("close", 0);
    await expect(running).resolves.toEqual({ stdout: "out", stderr: "err", exitCode: 0 });
  });

  it("hands POSIX scripts to Git sh as an argv and cleans up the tree once on timeout", async () => {
    const child = fakeChild();
    const start = vi.fn(() => child as unknown as ChildProcessWithoutNullStreams);
    const killTree = vi.fn(async () => undefined);
    const shell = "C:\\Program Files\\Git\\bin\\sh.exe";
    const env = { ProgramFiles: "C:\\Program Files" };
    const runner = new LocalCommandRunner({
      platform: "win32", spawn: start, homeDirectory, env, isFile: (file) => file === shell, killTree,
    });
    const argv = ["sh", "-c", "printf '%s' \"$1\"", "elo", "a & b"];
    await expect(runner.run(host, argv, { timeoutMs: 1 })).rejects.toThrow("timed out");
    expect(start).toHaveBeenCalledWith(shell, argv.slice(1), { cwd: homeDirectory, env, windowsHide: true });
    expect(killTree).toHaveBeenCalledExactlyOnceWith(child, "SIGKILL", { platform: "win32" });
  });

  it.runIf(process.platform === "win32")("launches a real batch shim with spaces from PATH", async () => {
    const directory = await mkdtemp(join(tmpdir(), "elo shim "));
    try {
      await writeFile(join(directory, "elo-test-shim.cmd"), "@echo [%~1]\r\n");
      const env = { ...process.env };
      const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "Path";
      env[pathKey] = [directory, env[pathKey]].join(";");
      const result = await new LocalCommandRunner({ env }).run(host, ["elo-test-shim", "--stdio"]);
      expect(result.stdout.trim()).toBe("[--stdio]");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("process-tree termination", () => {
  it("asks taskkill to terminate the Windows child and its descendants before falling back", async () => {
    const child = fakeChild();
    const execFile = vi.fn((_file, _args, _options, done: (error: Error | null) => void) => done(null));
    await killProcessTree(child, "SIGKILL", { platform: "win32", execFile });
    expect(execFile).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/(?:^|\\)taskkill\.exe$/iu), ["/PID", "1234", "/T", "/F"],
      { windowsHide: true, timeout: 5_000 }, expect.any(Function),
    );
    expect(child.kill).not.toHaveBeenCalled();
    execFile.mockImplementation((_file, _args, _options, done) => done(new Error("taskkill failed")));
    await killProcessTree(child, "SIGKILL", { platform: "win32", execFile });
    expect(child.kill).toHaveBeenCalledExactlyOnceWith();
  });

  it("kills the entire POSIX group and falls back to the child if the group is gone", async () => {
    const child = fakeChild();
    const kill = vi.fn(() => true);
    await killProcessTree(child, "SIGTERM", { platform: "linux", kill });
    expect(kill).toHaveBeenCalledExactlyOnceWith(-1234, "SIGTERM");
    expect(child.kill).not.toHaveBeenCalled();
    kill.mockImplementation(() => { throw new Error("ESRCH"); });
    await killProcessTree(child, "SIGKILL", { platform: "darwin", kill });
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
  });

  it("cancels a real local process tree with a descendant holding stdout", async () => {
    const controller = new AbortController();
    const scratch = await mkdtemp(join(tmpdir(), "elo process tree "));
    const heartbeat = join(scratch, "heartbeat");
    const descendant = [
      "const fd = require('node:fs').openSync(process.argv[1], 'a');",
      "const beat = () => require('node:fs').writeSync(fd, '.');",
      "beat(); console.log('ready'); setInterval(beat, 20); setTimeout(() => process.exit(12), 8_000);",
    ].join(" ");
    const parent = "require('node:child_process').spawn(process.execPath, ['-e', ...process.argv.slice(1)], { stdio: 'inherit' });";
    function start(file: string, args: string[], options: SpawnOptionsWithoutStdio): ChildProcessWithoutNullStreams {
      const child = spawn(file, args, options);
      child.stdout.once("data", () => controller.abort());
      return child;
    }
    try {
      await expect(new LocalCommandRunner({ spawn: start }).run(host, [process.execPath, "-e", parent, descendant, heartbeat], {
        signal: controller.signal, timeoutMs: 4_000,
      })).rejects.toThrow("canceled");
      await delay(100);
      const stoppedAt = await readFile(heartbeat, "utf8");
      expect(stoppedAt.length).toBeGreaterThan(0);
      await delay(200);
      expect(await readFile(heartbeat, "utf8")).toBe(stoppedAt);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });
});
