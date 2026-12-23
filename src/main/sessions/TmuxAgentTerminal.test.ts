import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { probeSeatbeltAsync } from "../sandbox/SeatbeltSandbox";
import { TmuxAgentTerminal } from "./TmuxAgentTerminal";

vi.mock("../sandbox/SeatbeltSandbox", async (importOriginal) => ({
  ...await importOriginal<typeof import("../sandbox/SeatbeltSandbox")>(),
  probeSeatbeltAsync: vi.fn(),
}));

describe("tmux OS sandbox start", () => {
  const host = { id: "host" } as HostRecord;
  const sandboxSettingsStore = {
    get: async () => ({ mode: "read-only", networkAccess: "loopback", autoApplyProjectContract: false }) as const,
  };

  it("fails on a remote host before sending a command", async () => {
    const run = vi.fn();
    const terminal = new TmuxAgentTerminal({ run }, {} as never, { sandboxSettingsStore, isLocal: () => false });
    await expect(terminal.startAgent(host, "%7", "codex")).rejects.toThrow("Required OS sandbox is unavailable");
    expect(run).not.toHaveBeenCalled();
  });

  it("pins the pane's workspace and sends the staged launcher instead of the CLI", async () => {
    vi.mocked(probeSeatbeltAsync).mockResolvedValueOnce(true);
    let script: string | undefined;
    const run = vi.fn(async (_host: HostRecord, args: string[]) => {
      if (args[2].includes("#{pane_current_path}")) return { stdout: `${process.cwd()}\n`, stderr: "", exitCode: 0 };
      script = args.at(-1)?.replace(/^\/bin\/sh /u, "");
      expect(script && readFileSync(script, "utf8")).toContain("/usr/bin/sandbox-exec");
      return { stdout: "MOSHI_BUSY\n", stderr: "", exitCode: 0 };
    });
    const terminal = new TmuxAgentTerminal({ run }, {} as never, { sandboxSettingsStore, isLocal: () => true });
    await expect(terminal.startAgent(host, "%7", "codex", "gpt-5")).resolves.toBe("busy");
    expect(run).toHaveBeenCalledTimes(2);
    expect(script && existsSync(script)).toBe(false);
  });
});
