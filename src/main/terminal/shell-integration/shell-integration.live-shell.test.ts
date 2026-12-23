import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ShellIntegrationInstaller, shellIntegrationFiles, shellIntegrationVersion } from ".";
import { LocalCommandRunner } from "../../remote/local-runner";
import { buildWindowsCommand } from "../windows-command";
import type { HostRecord } from "../../../shared/contracts";

/** Runs the launcher in a real pty (Python's), types the lines, and returns everything printed. */
function runInPty(shell: string, home: string, lines: string[], env: Record<string, string> = {}): string {
  const driver = String.raw`
import os, pty, sys, time, select
lines = sys.argv[2:]
pid, fd = pty.fork()
if pid == 0:
    os.execvp("sh", ["sh", sys.argv[1]])
out = b""
def drain(seconds):
    global out
    end = time.time() + seconds
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.05)
        if r:
            try:
                chunk = os.read(fd, 65536)
            except OSError:
                return
            if not chunk:
                return
            out += chunk
def prompts():
    return out.count(b"\x1b]133;A\x07") + out.count(b"\x1b\x1b]133;A\x07")
def wait_for_prompt(count, seconds=8):
    end = time.time() + seconds
    while prompts() < count and time.time() < end:
        drain(0.05)
    drain(0.2)
wait_for_prompt(1)
for index, line in enumerate(lines):
    os.write(fd, (line + "\r").encode())
    wait_for_prompt(index + 2)
os.write(fd, b"exit\r")
drain(1.0)
sys.stdout.buffer.write(out)
`;
  return execFileSync("python3", ["-c", driver, join(home, ".moshi-shell", "start"), ...lines], {
    env: { PATH: "/usr/bin:/bin", HOME: home, SHELL: shell, TERM: "xterm-256color", LANG: "en_US.UTF-8", ...env },
    cwd: home,
    encoding: "latin1",
    timeout: 20_000,
  });
}

const marks = (output: string): string[] =>
  [...output.matchAll(/\x1b\](133;[A-Z](?:;\d+)?|7;file:\/\/[^\x07]*)\x07/gu)].map((match) => match[1].replace(/^7;file:\/\/[^/]*/u, "7:"));

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "moshi-shell-"));
  for (const [path, content] of Object.entries(shellIntegrationFiles)) {
    await mkdir(join(home, ".moshi-shell", path, ".."), { recursive: true });
    await writeFile(join(home, ".moshi-shell", path), content);
  }
  await mkdir(join(home, "sub dir"));
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

describe.skipIf(!existsSync("/bin/zsh"))("zsh with Moshi's prompt marks", () => {
  it("runs the user's own startup files and marks prompts, commands, exit codes and the directory", async () => {
    await writeFile(join(home, ".zshrc"), 'PS1="user-prompt> "\nprecmd() { :; }\nalias hello="echo from-user-rc"\n');
    await writeFile(join(home, ".zshenv"), "export FROM_ZSHENV=yes\n");
    const output = runInPty("/bin/zsh", home, ["hello", "echo $FROM_ZSHENV $ZDOTDIR", "false", 'cd "sub dir"']);
    expect(output).toContain("from-user-rc");
    expect(output).toContain("user-prompt> ");
    // ZDOTDIR is back to the user's (unset: their home), not Moshi's directory.
    expect(output).toMatch(/yes\s*\r?\n/u);
    expect(output).not.toContain(".moshi-shell/zsh");
    const real = execFileSync("sh", ["-c", `cd "${home}" && pwd -P`], { encoding: "utf8" }).trim();
    expect(marks(output)).toEqual([
      `7:${real}`, "133;A",
      "133;C", `7:${real}`, "133;D;0", "133;A",
      "133;C", `7:${real}`, "133;D;0", "133;A",
      "133;C", `7:${real}`, "133;D;1", "133;A",
      "133;C", `7:${real}/sub%20dir`, "133;D;0", "133;A",
      "133;C",
    ]);
  });

  it("wraps the marks for tmux to pass through when inside tmux", () => {
    const output = runInPty("/bin/zsh", home, ["true"], { TMUX: "/tmp/fake,1,0" });
    expect(output).toContain("\x1bPtmux;\x1b\x1b]133;A\x07\x1b\\");
  });
});

describe.skipIf(!existsSync("/bin/bash"))("bash with Moshi's prompt marks", () => {
  it("reads the login files and marks prompts and exit codes", async () => {
    await writeFile(join(home, ".bash_profile"), 'PS1="bash-user> "\nalias hello="echo from-profile"\n');
    const output = runInPty("/bin/bash", home, ["shopt -s expand_aliases; hello", "false"]);
    expect(output).toContain("from-profile");
    expect(output).toContain("bash-user> ");
    const flat = marks(output).filter((mark) => mark.startsWith("133"));
    // Bash 3.2 has no PS0, so no start marks (133;C); Bash 4.4+ emits 133;C before each command.
    expect(flat.filter((mark) => mark !== "133;C")).toEqual(["133;A", "133;D;0", "133;A", "133;D;1", "133;A"]);
  });
});

const host = { id: "h", address: "127.0.0.1", username: "u" } as HostRecord;

function hasHostShell(): boolean {
  if (process.platform !== "win32") return true;
  try {
    buildWindowsCommand("sh", [], { cwd: homedir(), env: process.env });
    return true;
  } catch {
    return false;
  }
}

describe("installing the shell integration on a host", () => {
  it.skipIf(!hasHostShell())("writes every file under the version directory once, through the host's shell", async () => {
    const { readFile } = await import("node:fs/promises");
    const runner = new LocalCommandRunner({
      homeDirectory: home,
      env: { ...process.env, HOME: process.platform === "win32" ? home.replaceAll("\\", "/") : home },
    });
    const run = vi.spyOn(runner, "run");
    const installer = new ShellIntegrationInstaller(runner);
    expect(await installer.ensure(host)).toBe(true);
    expect(await installer.ensure(host)).toBe(true);
    expect(run).toHaveBeenCalledOnce();
    for (const [path, content] of Object.entries(shellIntegrationFiles)) {
      expect(await readFile(join(home, ".moshi", "shell", shellIntegrationVersion, path), "utf8")).toBe(content);
    }
    // Another Moshi finding the directory there keeps it.
    expect(await new ShellIntegrationInstaller(runner).ensure(host)).toBe(true);
  });

  it("lets shells start as before when the host refuses", async () => {
    const installer = new ShellIntegrationInstaller({ run: async () => { throw new Error("read-only home"); } });
    expect(await installer.ensure(host)).toBe(false);
  });
});
