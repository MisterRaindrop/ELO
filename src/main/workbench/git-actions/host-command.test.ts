import { existsSync, readdirSync } from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";
import { RemoteCommandError } from "../../remote";
import { fakeCommand, LocalHostRunner, makeScratch, testHost, testShells } from "./git-actions-test-support";
import { describeRunnerFailure, GitActionError, HostCommandRunner, outputExcerpt, parseHostCommandOutput, redactSecrets, succeededOrCut } from "./host-command";

describe("running a command on the host and reading how it ended", () => {
  const scratch = makeScratch("moshi-host-command-");
  // Count only this suite's mktemp directories, even with other host commands running in parallel.
  scratch.env.TMPDIR = scratch.home;
  const runner = new LocalHostRunner(scratch.env);
  const commands = new HostCommandRunner(runner, testShells);
  afterAll(() => scratch.cleanup());

  it("reports a non-zero exit with both outputs instead of losing them", async () => {
    const result = await commands.run(testHost, { cwd: scratch.root, argv: ["sh", "-c", "echo out; echo 'it broke' >&2; exit 3"] });
    expect(result).toEqual({ exitCode: 3, stdout: "out\n", stderr: "it broke\n", truncated: false });
  });

  it("passes every word as an argument, never as shell text, and gives stdin only when asked", async () => {
    const tricky = "$(touch pwned); `id` 'quoted' \"double\" \\ * ;";
    const echo = await commands.run(testHost, { cwd: scratch.root, argv: ["printf", "%s|", tricky, "--", "-n"] });
    expect(echo.stdout).toBe(`${tricky}|--|-n|`);
    expect(existsSync(`${scratch.root}/pwned`)).toBe(false);
    const piped = await commands.run(testHost, { cwd: scratch.root, argv: ["cat"], stdin: "提交信息\n$(rm -rf /)\n" });
    expect(piped.stdout).toBe("提交信息\n$(rm -rf /)\n");
    // Without stdin the command reads /dev/null instead of waiting forever.
    const empty = await commands.run(testHost, { cwd: scratch.root, argv: ["cat"], timeoutMs: 5_000 });
    expect(empty).toMatchObject({ exitCode: 0, stdout: "" });
  });

  it("cuts stdout on the host, from the start or from the end, and calls the SIGPIPE of the cut truncation", async () => {
    const head = await commands.run(testHost, { cwd: scratch.root, argv: ["sh", "-c", "seq 1 100000"], outputLimitBytes: 12 });
    expect(head.stdout).toBe("1\n2\n3\n4\n5\n6\n");
    expect(head.truncated).toBe(true);
    expect(succeededOrCut(head)).toBe(true);
    const tail = await commands.run(testHost, { cwd: scratch.root, argv: ["sh", "-c", "seq 1 1000"], outputLimitBytes: 9, tail: true });
    expect(tail).toMatchObject({ exitCode: 0, stdout: "998\n999\n1000\n".slice(-9), truncated: true });
    const errors = await commands.run(testHost, { cwd: scratch.root, argv: ["sh", "-c", "seq 1 1000 >&2; exit 1"], errorLimitBytes: 5 });
    expect(errors.stderr).toBe("1000\n");
  });

  it("says when the command or the directory is missing, and leaves no temporary files behind", async () => {
    const before = readdirSync(scratch.env.TMPDIR!).filter((name) => name.startsWith("tmp.")).length;
    const missing = await commands.run(testHost, { cwd: scratch.root, argv: ["moshi-no-such-command"] });
    expect(missing.exitCode).toBe(127);
    await expect(commands.run(testHost, { cwd: `${scratch.root}/gone`, argv: ["true"] })).rejects.toThrow("仓库目录在主机上不存在");
    await expect(commands.run(testHost, { cwd: "relative/path", argv: ["true"] })).rejects.toThrow("仓库路径无效");
    expect(readdirSync(scratch.env.TMPDIR!).filter((name) => name.startsWith("tmp.")).length).toBeLessThanOrEqual(before);
  });

  it("finds a login shell's CLI before the usual install directories and reads only the last result marker", async () => {
    fakeCommand(scratch, "moshi-fake-cli", "echo from-fake");
    const result = await commands.run(testHost, { cwd: scratch.root, argv: ["moshi-fake-cli"], login: true });
    expect(result.stdout).toBe("from-fake\n");
    // A login profile that prints first does not confuse the result.
    const polluted = parseHostCommandOutput(`Welcome!\nMOSHI_RESULT\tbogus\n\nMOSHI_RESULT\t0\t2\t${Buffer.from("ok").toString("base64")}\t\n`, 100);
    expect(polluted).toEqual({ exitCode: 0, stdout: "ok", stderr: "", truncated: false });
    expect(() => parseHostCommandOutput("no marker", 100)).toThrow(GitActionError);
  });

  it("explains ssh failures in Chinese and keeps tokens out of what it shows", async () => {
    const failing = new HostCommandRunner({ run: vi.fn().mockRejectedValue(new RemoteCommandError("SSH command timed out after 60 seconds")) }, testShells);
    await expect(failing.run(testHost, { cwd: "/srv", argv: ["git", "push"], timeoutMs: 60_000 })).rejects.toThrow("主机上的命令在 60 秒内没有完成。");
    expect(describeRunnerFailure(new Error("SSH authentication failed"), 1_000)).toContain("SSH 登录主机失败");
    const leaked = `remote: token ghp_${"test".repeat(9)}1 and https://user:s3cret@github.com/o/r.git and sk-ant-${"test".repeat(8)}2`;
    expect(redactSecrets(leaked)).toBe("remote: token *** and https://user:***@github.com/o/r.git and ***");
    expect(outputExcerpt({ stdout: "", stderr: `hint:\nerror: failed to push some refs to 'https://x:ghp_${"test".repeat(9)}1@github.com/o/r'\n` }))
      .toBe("error: failed to push some refs to 'https://x:***@github.com/o/r'");
  });
});
