import { describe, expect, it } from "vitest";
import type { SessionRecord } from "../../../shared/contracts";
import { nextDaemonTerminalName, nextShellDisplayName, sessionDisplayName } from "./labels";

function session(id: string, remoteSessionId: string, cwd: string): SessionRecord {
  return {
    id,
    provider: "ccmux",
    hostId: "host-1",
    remoteSessionId,
    cwd,
    runtimeState: "idle",
  };
}

describe("sessionDisplayName", () => {
  it("uses the project directory for a friendly name", () => {
    expect(sessionDisplayName(session("one", "claude_pane2", "/srv/database"))).toBe(
      "database",
    );
  });

  it("adds the remote id only when friendly names collide on one host", () => {
    const first = session("one", "codex_pane3", "/root");
    const second = session("two", "codex_pane5", "/root");
    expect(sessionDisplayName(first, [first, second])).toBe("root · codex_pane3");
    expect(sessionDisplayName(second, [first, second])).toBe("root · codex_pane5");
  });
});

describe("nextShellDisplayName", () => {
  it("allocates a new host-scoped shell name every time", () => {
    const first: SessionRecord = {
      id: "shell-1",
      provider: "shell",
      hostId: "host-1",
      remoteSessionId: "shell:a",
      displayName: "moshi-1",
      runtimeState: "ready",
    };
    const third: SessionRecord = {
      ...first,
      id: "shell-3",
      remoteSessionId: "shell:c",
      displayName: "moshi-3",
    };

    expect(nextShellDisplayName([first, third], "host-1")).toBe("moshi-2");
    expect(nextShellDisplayName([first], "host-2")).toBe("moshi-1");
  });
});

describe("nextDaemonTerminalName", () => {
  it("skips names tmux or the daemon keeps on the host, and kept connections there", () => {
    const kept = (provider: SessionRecord["provider"], name: string, hostId = "h"): SessionRecord =>
      ({ id: `${provider}:${name}`, provider, hostId, remoteSessionId: name, tmuxPane: name, runtimeState: "ready" });
    // A tmux session "moshi-1" on the host: the daemon terminal must not take its name.
    expect(nextDaemonTerminalName([{ name: "moshi-1" }], [], "h")).toBe("moshi-2");
    expect(nextDaemonTerminalName([], [kept("tmux", "moshi-1"), kept("moshi", "moshi-2"), kept("tmux", "moshi-3", "other")], "h")).toBe("moshi-3");
    expect(nextDaemonTerminalName([], [{ ...kept("moshi", "d0123456789"), displayName: "moshi-1" }], "h")).toBe("moshi-2");
  });
});
