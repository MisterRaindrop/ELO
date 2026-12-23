import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { probeSeatbeltAsync } from "../sandbox/SeatbeltSandbox";
import { startAgent, type DaemonOpsClient } from "./daemon-agent-ops";

vi.mock("../sandbox/SeatbeltSandbox", async (importOriginal) => ({
  ...await importOriginal<typeof import("../sandbox/SeatbeltSandbox")>(),
  probeSeatbeltAsync: vi.fn(),
}));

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
