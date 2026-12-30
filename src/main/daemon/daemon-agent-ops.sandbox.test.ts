import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { probeSeatbeltAsync } from "../sandbox/SeatbeltSandbox";
import { noteLaunch, startAgent, type DaemonOpsClient } from "./daemon-agent-ops";

vi.mock("../sandbox/SeatbeltSandbox", async (importOriginal) => ({
  ...await importOriginal<typeof import("../sandbox/SeatbeltSandbox")>(),
  probeSeatbeltAsync: vi.fn(),
}));

describe("daemon launch registration", () => {
  const launchId = "0123456789abcdef";
  const cloud = { agent: "codex" as const, args: [], env: {}, command: ["/usr/bin/false", "elo-cloud-session"] };

  it("checks for agy and notes its Antigravity recipe before writing the matching command", async () => {
    const request = vi.fn().mockResolvedValueOnce({ noted: true }).mockResolvedValueOnce({ result: "sent" });
    await expect(startAgent({ request, findByOption: vi.fn() }, "d123", "antigravity", "gemini-4-neon")).resolves.toBe("started");
    const id = request.mock.calls[0][1].launchId;
    expect(id).toMatch(/^[0-9a-f]{16}$/u);
    expect(request).toHaveBeenNthCalledWith(1, "noteAgentLaunch", {
      id: "d123", launchId: id, launch: { agent: "antigravity", args: ["--model", "gemini-4-neon"], env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" } },
    });
    const write = request.mock.calls[1][1];
    expect(write.expect.command.name).toBe("agy");
    expect(write.steps).toContainEqual({ literal: `env MOSHI_LAUNCH_ID=${id} AGY_CLI_DISABLE_AUTO_UPDATE=true agy --model gemini-4-neon` });
  });

  it("forwards a command override and masked environment variables together", async () => {
    const request = vi.fn().mockResolvedValue({ noted: true });
    const recipe = {
      agent: "codex" as const, args: ["--model", "example"], env: { CODEX_HOME: "/tmp/managed" },
      unset: ["CODEX_ACCESS_TOKEN"], command: ["mise", "exec", "--", "codex"],
    };
    await noteLaunch({ request, findByOption: vi.fn() }, "d123", { ...recipe, launchId });
    expect(request).toHaveBeenCalledWith("noteAgentLaunch", { id: "d123", launchId, launch: recipe });
  });

  it("forwards the cloud placeholder even when an older daemon rejects registration", async () => {
    const request = vi.fn().mockRejectedValue(new Error("Unknown request noteAgentLaunch"));
    const client = { request, findByOption: vi.fn() };
    await expect(noteLaunch(client, "d123", { ...cloud, launchId })).resolves.toBeUndefined();
    expect(request).toHaveBeenCalledWith("noteAgentLaunch", { id: "d123", launchId, launch: cloud });
    await expect(noteLaunch(client, "d123", { ...cloud, launchId, command: ["/usr/bin/false", "elo-required-os-sandbox"] }))
      .rejects.toThrow("cannot record a safe recovery command");
  });
});

describe("daemon OS sandbox start", () => {
  const sandboxSettingsStore = {
    get: async () => ({ mode: "read-only", networkAccess: "loopback", autoApplyProjectContract: false }) as const,
  };

  it("refuses a remote daemon before publishing a recovery recipe or typing anything", async () => {
    const request = vi.fn();
    await expect(startAgent({ request, findByOption: vi.fn() }, "d123", "claude", undefined, { sandboxSettingsStore, local: false }))
      .rejects.toThrow("Required OS sandbox is unavailable");
    expect(request).not.toHaveBeenCalled();
  });

  it("types only the sandbox launcher and stores a recovery command that cannot launch a bare CLI", async () => {
    vi.mocked(probeSeatbeltAsync).mockResolvedValueOnce(true);
    let script: string | undefined;
    const request = vi.fn(async (type: string, payload: { steps?: Array<{ literal?: string }> }) => {
      if (type === "processInfo") return { cwd: process.cwd() };
      if (type === "noteAgentLaunch") return { noted: true };
      const line = payload.steps?.find((step) => step.literal)?.literal;
      script = line?.replace(/^\/bin\/sh /u, "");
      expect(script && readFileSync(script, "utf8")).toContain("/usr/bin/sandbox-exec");
      return { result: "busy" };
    });
    const client = { request, findByOption: vi.fn() } as unknown as DaemonOpsClient;
    await expect(startAgent(client, "d123", "claude", "sonnet", { sandboxSettingsStore, local: true })).resolves.toBe("busy");
    expect(request).toHaveBeenNthCalledWith(2, "noteAgentLaunch", {
      id: "d123", launchId: expect.any(String),
      launch: { agent: "claude", args: [], env: {}, command: ["/usr/bin/false", "elo-required-os-sandbox"] },
    });
    expect(script && existsSync(script)).toBe(false);
  });

  it("refuses the launch when the daemon cannot adopt the recovery command", async () => {
    vi.mocked(probeSeatbeltAsync).mockResolvedValueOnce(true);
    const request = vi.fn(async (type: string) => type === "processInfo" ? { cwd: process.cwd() } : { noted: false });
    const client = { request, findByOption: vi.fn() } as unknown as DaemonOpsClient;
    await expect(startAgent(client, "d123", "codex", undefined, { sandboxSettingsStore, local: true }))
      .rejects.toThrow("cannot record a safe recovery command");
    expect(request.mock.calls.map(([type]) => type)).toEqual(["processInfo", "noteAgentLaunch", "noteAgentLaunch"]);
  });
});
