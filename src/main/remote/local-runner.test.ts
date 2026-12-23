import { homedir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { RemoteCommandError } from "./index";
import { commandsRunHere, hostRoutedRunner, LocalCommandRunner } from "./local-runner";

const mac = { id: "mac", address: "127.0.0.1", sshPort: 22, username: "me" } as HostRecord;

describe("commands for this Mac without ssh", () => {
  it("run here only for this Mac keeping daemon sessions, or still holding some", () => {
    expect(commandsRunHere({ ...mac, sessionKeeper: "daemon" }, "me", false)).toBe(true);
    expect(commandsRunHere(mac, "me", true)).toBe(true);
    // A Mac on tmux alone goes over ssh, as before.
    expect(commandsRunHere(mac, "me", false)).toBe(false);
    expect(commandsRunHere({ ...mac, sessionKeeper: "tmux" }, "me", false)).toBe(false);
    // A port forward or another account is a remote host whatever it holds.
    expect(commandsRunHere({ ...mac, sshPort: 2222, sessionKeeper: "daemon" }, "me", true)).toBe(false);
    expect(commandsRunHere({ ...mac, username: "root", sessionKeeper: "daemon" }, "me", true)).toBe(false);
  });

  it("routes each host's commands to its runner", async () => {
    const local = { run: vi.fn(async () => ({ stdout: "local", stderr: "", exitCode: 0 })) };
    const remote = { run: vi.fn(async () => ({ stdout: "ssh", stderr: "", exitCode: 0 })) };
    const runner = hostRoutedRunner(remote, local, (host) => host.id === "mac");
    expect((await runner.run(mac, ["true"], { timeoutMs: 5 })).stdout).toBe("local");
    expect(local.run).toHaveBeenCalledWith(mac, ["true"], { timeoutMs: 5 });
    expect((await runner.run({ ...mac, id: "devbox" }, ["true"])).stdout).toBe("ssh");
  });

  it("runs an argv from the home directory with stdin and exit status kept", async () => {
    const runner = new LocalCommandRunner();
    const result = await runner.run(mac, [process.execPath, "-e", `
      console.log(process.cwd());
      console.log(process.env.PATH);
      process.stdin.pipe(process.stdout);
    `], { stdin: "in put" });
    const [cwd, path, input] = result.stdout.trimEnd().split(/\r?\n/u);
    expect(cwd).toBe(homedir());
    if (process.platform !== "win32") expect(path.startsWith("/opt/homebrew/bin:/usr/local/bin:")).toBe(true);
    expect(input).toBe("in put");
    const failing = runner.run(mac, [process.execPath, "-e", "process.exit(3)"]);
    await expect(failing).rejects.toBeInstanceOf(RemoteCommandError);
    await expect(failing).rejects.toHaveProperty("exitCode", 3);
  });
});
