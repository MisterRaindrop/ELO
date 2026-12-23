import type { IPty } from "node-pty";
import { expect, it, vi } from "vitest";
import type { SpawnPty } from "../session/session";
import { TerminalHost } from "./terminal-host";
import { createNoopDaemonLog } from "../shared/daemon-log";
import type { AgentResumeStore } from "./agent-resume-store";

it("injects a restored Agent's private environment into its shell without exposing it in terminal info", () => {
  const spawnPty = vi.fn<SpawnPty>(() => ({ pid: 9001, onData: vi.fn(), onExit: vi.fn(), write: vi.fn(), kill: vi.fn() }) as unknown as IPty);
  const host = new TerminalHost({ spawnPty, daemonSocketPath: "/unused", history: null, log: createNoopDaemonLog(), onCreated: vi.fn(), onClosed: vi.fn(), agentResume: { launchEnvironment: () => ({ MOSHI_AGENT_ENV_API_KEY: "private-api-key" }), status: () => ({}) } as unknown as AgentResumeStore });
  try {
    host.create({ id: "d0123456789", name: "restored", cols: 80, rows: 24 }, { cwd: process.cwd(), cols: 80, rows: 24, snapshotAnsi: "", scrollbackAnsi: "", rehydrateSequences: "", modes: { bracketedPaste: false, mouseTracking: false, applicationCursor: false, alternateScreen: false }, scrollbackLines: 0 });
    expect(spawnPty.mock.calls[0][2].env.MOSHI_AGENT_ENV_API_KEY).toBe("private-api-key");
    expect(JSON.stringify(host.list())).not.toContain("private-api-key");
  } finally { host.disposeAll(); }
});
