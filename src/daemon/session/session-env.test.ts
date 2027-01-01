import type { IPty } from "node-pty";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSessionEnv, Session } from "./session";

describe("a daemon terminal's environment", () => {
  const saved = { ...process.env };
  afterEach(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });

  it("does not hand down the session of an agent that happened to start Moshi", () => {
    // Moshi opened from inside Claude Code, Codex, or Antigravity: its daemon carries that
    // session's markers and non-interactive NO_COLOR/CLICOLOR flags, which caused Claude to take
    // itself for a child session and CLIs honoring NO_COLOR (such as agy) to lose all colors.
    Object.assign(process.env, {
      NO_COLOR: "1",
      CLICOLOR: "0",
      AI_AGENT: "claude-code_2-1-330_agent",
      CLAUDECODE: "1",
      CLAUDE_CODE_CHILD_SESSION: "1",
      CLAUDE_CODE_SESSION_ID: "parent",
      CLAUDE_CODE_ENTRYPOINT: "cli",
      CLAUDE_PID: "123",
      CLAUDE_EFFORT: "medium",
      CODEX_THREAD_ID: "thread",
      CODEX_SANDBOX_NETWORK_DISABLED: "1",
      ANTIGRAVITY_AGENT: "1",
      ANTIGRAVITY_CONVERSATION_ID: "conv-1",
      HOME: "/Users/someone",
      PATH: "/usr/bin:/bin",
    });

    const env = buildSessionEnv("d0123456789", "/tmp/s.sock", undefined);

    for (const key of [
      "NO_COLOR",
      "CLICOLOR",
      "AI_AGENT",
      "CLAUDECODE",
      "CLAUDE_CODE_CHILD_SESSION",
      "CLAUDE_CODE_SESSION_ID",
      "CLAUDE_CODE_ENTRYPOINT",
      "CLAUDE_PID",
      "CLAUDE_EFFORT",
      "CODEX_THREAD_ID",
      "CODEX_SANDBOX_NETWORK_DISABLED",
      "ANTIGRAVITY_AGENT",
      "ANTIGRAVITY_CONVERSATION_ID",
    ]) {
      expect(env[key], key).toBeUndefined();
    }
    expect(env.HOME).toBe("/Users/someone");
    expect(env.PATH).toBe("/usr/bin:/bin");
    expect(env.TERM).toBe("xterm-256color");
    expect(env.COLORTERM).toBe("truecolor");
    expect(env.MOSHI_PANE).toBe("d0123456789");
  });

  it("keeps an explicit per-session NO_COLOR override when requested", () => {
    process.env.NO_COLOR = "1";
    const env = buildSessionEnv("d0123456789", "/tmp/s.sock", { NO_COLOR: "1" });
    expect(env.NO_COLOR).toBe("1");
  });

  it("isolates the launch ID of the Agent that started the daemon from new terminals", () => {
    process.env.MOSHI_LAUNCH_ID = "0123456789abcdef";
    expect(buildSessionEnv("d0123456789", "/tmp/s.sock", undefined).MOSHI_LAUNCH_ID).toBeUndefined();
    const extra = { MOSHI_LAUNCH_ID: "fedcba9876543210" };
    expect(buildSessionEnv("d0123456789", "/tmp/s.sock", extra).MOSHI_LAUNCH_ID).toBe(extra.MOSHI_LAUNCH_ID);
  });
});

it("launches a Windows command through ComSpec and closes the PTY without a signal", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const shell = "C:\\Windows\\System32\\cmd.exe";
  const pty = { onData: vi.fn(), onExit: vi.fn(), kill: vi.fn() };
  const spawnPty = vi.fn(() => pty as unknown as IPty);
  vi.stubEnv("ComSpec", shell);
  Object.defineProperty(process, "platform", { value: "win32" });
  let session: Session | undefined;
  try {
    const command = 'echo "folder with spaces"';
    session = new Session({
      id: "d0123456789", name: "test", cwd: process.cwd(), rows: 24, cols: 80, command,
      daemonSocketPath: "\\\\.\\pipe\\moshi-hub-test", spawnPty,
    });
    expect(spawnPty).toHaveBeenCalledWith(shell, ["/d", "/s", "/c", command], expect.objectContaining({
      windowsCommandLine: `/d /s /c "${command}"`,
    }));
    session.kill();
    session.forceKill();
    expect(pty.kill).toHaveBeenCalledExactlyOnceWith();
  } finally {
    session?.dispose();
    Object.defineProperty(process, "platform", platform);
    vi.unstubAllEnvs();
  }
});
