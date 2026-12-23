import type { ExecFileOptions } from "node:child_process";
import { homedir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentCliUpdateHostState, AgentCliUpdateRunResponse } from "../../shared/agent-cli-update";
import { MobileEnvDoctor, mobileCliUpdateBridge } from "./mobile-env-doctor";

type ExecCallback = (error: (NodeJS.ErrnoException & { killed?: boolean }) | null, stdout: string, stderr: string) => void;
const { execFile, statfs } = vi.hoisted(() => ({
  execFile: vi.fn<(command: string, args: string[], options: ExecFileOptions, callback: ExecCallback) => void>(),
  statfs: vi.fn(),
}));
vi.mock("node:child_process", () => ({
  execFile: (...args: Parameters<typeof execFile>) => {
    execFile(...args);
    return { stdin: null };
  },
}));
vi.mock("node:fs/promises", () => ({ statfs }));

const commandError = (fields: { code?: string; killed?: boolean }) => Object.assign(new Error("probe failed"), fields);

beforeEach(() => {
  execFile.mockReset().mockImplementation((command, _args, _options, callback) => {
    callback(null, `${command} v1.2.3\n`, "");
  });
  statfs.mockReset().mockResolvedValue({ bavail: 8_000_000, bsize: 1_000 });
});
afterEach(() => { vi.useRealTimers(); });

describe("CLI status and updates", () => {
  it("probes the four allowed commands in parallel with bounded execFile calls", async () => {
    execFile.mockImplementation((command, _args, _options, callback) => {
      if (command === "codex") callback(commandError({ code: "ENOENT" }), "", "private path");
      else if (command === "gemini") callback(commandError({ killed: true }), "", "");
      else callback(null, "", `${command} v1.2.3\n`);
    });
    const doctor = new MobileEnvDoctor({ now: () => 42 });
    await expect(doctor.cliStatus()).resolves.toEqual({ checkedAt: 42, tools: [
      { id: "claude", name: "Claude Code", installed: true, version: "1.2.3", updateAvailable: false },
      { id: "codex", name: "Codex", installed: false, error: "Executable was not found on the Mac.", updateAvailable: false },
      { id: "gemini", name: "Gemini CLI", installed: true, error: "The command timed out.", updateAvailable: false },
      { id: "opencode", name: "OpenCode", installed: true, version: "1.2.3", updateAvailable: false },
    ] });
    expect(execFile.mock.calls.map(([command]) => command)).toEqual(["claude", "codex", "gemini", "opencode"]);
    for (const [, args, options] of execFile.mock.calls) {
      expect(args).toContain("--version");
      expect(options).toMatchObject({ timeout: 4_000, killSignal: "SIGKILL", maxBuffer: 16 * 1024 });
      expect(options.shell).toBeUndefined();
    }
  });

  it("uses supplied status and update handlers, validates tool IDs, and reports update failures", async () => {
    const tools = [{ id: "claude", name: "Claude Code", installed: true, updateAvailable: true }];
    const checkCliStatus = vi.fn().mockResolvedValue(tools);
    const payload = { ok: true, toolId: "claude", previousVersion: "1.0.0", newVersion: "2.0.0", message: "Updated" };
    const updateCliTool = vi.fn().mockResolvedValue(payload);
    const doctor = new MobileEnvDoctor({ checkCliStatus, updateCliTool, now: () => 10 });
    await expect(doctor.cliStatus()).resolves.toEqual({ tools, checkedAt: 10 });
    expect(checkCliStatus).toHaveBeenCalledOnce();
    expect(execFile).not.toHaveBeenCalled();
    for (const value of [undefined, [], {}, { toolId: 7 }, { toolId: "Claude" }, { toolId: "opencode2" },
      { toolId: "codex; echo bad" }, { toolId: "__proto__" }, { toolId: "constructor" }]) {
      await expect(doctor.cliUpdate(value)).rejects.toThrow("Unsupported CLI tool");
    }
    expect(updateCliTool).not.toHaveBeenCalled();
    await expect(doctor.cliUpdate({ toolId: "claude" })).resolves.toEqual(payload);
    expect(updateCliTool).toHaveBeenCalledExactlyOnceWith("claude");
    updateCliTool.mockRejectedValueOnce(new Error("internal output"));
    await expect(doctor.cliUpdate({ toolId: "codex" })).resolves.toMatchObject({ ok: false, toolId: "codex", message: expect.stringContaining("Check the updater") });
    await expect(new MobileEnvDoctor().cliUpdate({ toolId: "gemini" })).resolves.toMatchObject({
      ok: false, toolId: "gemini", message: expect.stringContaining("package manager"),
    });
  });

  it("uses the local desktop candidate identity and reports the installed version after application", async () => {
    const host: AgentCliUpdateHostState = {
      hostId: "mac", hostName: "Mac", isLocal: true, checking: false, runs: {},
      updates: [{ hostId: "mac", agent: "codex", installedVersion: "1.0.0", latestVersion: "1.2.3",
        command: "desktop updater command", channel: "npm", runnable: true, installId: "opaque" }],
    };
    const snapshot = { hosts: [{ ...host, hostId: "remote", isLocal: false }, host] };
    const service = {
      getState: vi.fn(() => snapshot),
      check: vi.fn(async () => snapshot),
      runUpdate: vi.fn<() => Promise<AgentCliUpdateRunResponse>>().mockResolvedValue({ ok: true, outcome: "applied" }),
    };
    const doctor = new MobileEnvDoctor(mobileCliUpdateBridge(service));
    await expect(doctor.cliStatus()).resolves.toMatchObject({ tools: expect.arrayContaining([
      { id: "codex", name: "Codex", installed: true, version: "1.0.0", latestVersion: "1.2.3", updateAvailable: true },
      { id: "opencode", name: "OpenCode", installed: true, version: "1.2.3", updateAvailable: false },
    ]) });
    await expect(doctor.cliUpdate({ toolId: "codex" })).resolves.toMatchObject({
      ok: true, previousVersion: "1.0.0", newVersion: "1.2.3",
    });
    expect(service.check).toHaveBeenLastCalledWith({ hostId: "mac" });
    expect(service.runUpdate).toHaveBeenCalledExactlyOnceWith({ hostId: "mac", agentId: "codex", expectedInstallId: "opaque" });
    service.runUpdate.mockResolvedValueOnce({ ok: true, outcome: "pending-restart", message: "Restart the CLI." });
    await expect(doctor.cliUpdate({ toolId: "codex" })).resolves.toEqual({
      ok: true, toolId: "codex", previousVersion: "1.0.0", message: "Restart the CLI.",
    });
    service.runUpdate.mockClear();
    service.getState.mockReturnValue({ hosts: [snapshot.hosts[0]] });
    await expect(doctor.cliUpdate({ toolId: "codex" })).resolves.toMatchObject({
      ok: false, toolId: "codex", message: expect.stringContaining("Add This Mac"),
    });
    expect(service.runUpdate).not.toHaveBeenCalled();
  });
});

describe("environment doctor", () => {
  it("reports installed versions, authentication, bridge health and disk availability", async () => {
    const doctor = new MobileEnvDoctor({
      now: () => 11, getBridgeHealth: () => ({ directEndpoints: 2, relayConnected: true, activeSessions: 4 }),
    });
    await expect(doctor.doctor()).resolves.toEqual({ checkedAt: 11, checks: [
      { id: "git", category: "tools", title: "Git", status: "ok", summary: "Installed · 1.2.3" },
      { id: "gh", category: "tools", title: "GitHub CLI", status: "ok", summary: "Installed · 1.2.3", detail: "Authenticated" },
      { id: "node", category: "tools", title: "Node.js", status: "ok", summary: "Installed · 1.2.3" },
      { id: "npm", category: "tools", title: "npm", status: "ok", summary: "Installed · 1.2.3" },
      { id: "bridge", category: "network", title: "Mobile bridge", status: "ok", summary: "Mobile bridge is reachable",
        detail: "Tailscale/LAN endpoints: 2 · Relay: connected · Active sessions: 4" },
      { id: "disk", category: "storage", title: "Free disk space", status: "ok", summary: "8.0 GB available in the home directory" },
    ] });
    expect(statfs).toHaveBeenCalledExactlyOnceWith(homedir());
    expect(execFile).toHaveBeenCalledWith("gh", ["auth", "status"], expect.objectContaining({ timeout: 4_000 }), expect.any(Function));
  });

  it("reports command failures, disconnected bridge and low disk space without returning raw output", async () => {
    execFile.mockImplementation((command, args, _options, callback) => {
      if (command === "git") callback(commandError({ code: "ENOENT" }), "", "");
      else if (command === "npm") callback(commandError({ killed: true }), "", "");
      else if (args[0] === "auth") callback(commandError({ code: "1" }), "", "sensitive auth output");
      else callback(null, "v1.2.3", "");
    });
    statfs.mockResolvedValue({ bavail: 4_000_000, bsize: 1_000 });
    const { checks } = await new MobileEnvDoctor({ getBridgeHealth: () => ({ directEndpoints: 0, relayConnected: false }) }).doctor();
    expect(checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "git", status: "error" }),
      expect.objectContaining({ id: "gh", status: "warn", detail: expect.stringContaining("gh auth login") }),
      expect.objectContaining({ id: "npm", status: "warn", summary: "The command timed out." }),
      expect.objectContaining({ id: "bridge", status: "warn" }),
      expect.objectContaining({ id: "disk", status: "warn", summary: expect.stringContaining("4.0 GB") }),
    ]));
    expect(JSON.stringify(checks)).not.toContain("sensitive auth output");
    statfs.mockResolvedValue({ bavail: 5_000_000, bsize: 1_000 });
    expect((await new MobileEnvDoctor().doctor()).checks.find(({ id }) => id === "disk")?.status).toBe("ok");
  });

  it("bounds hung health and disk checks alongside the command probes", async () => {
    vi.useFakeTimers();
    const never = () => new Promise<never>(() => {});
    statfs.mockImplementation(never);
    const pending = new MobileEnvDoctor({ getBridgeHealth: never }).doctor();
    expect(execFile).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(4_000);
    await expect(pending).resolves.toMatchObject({ checks: expect.arrayContaining([
      expect.objectContaining({ id: "bridge", status: "warn" }),
      expect.objectContaining({ id: "disk", status: "warn" }),
    ]) });
  });
});
