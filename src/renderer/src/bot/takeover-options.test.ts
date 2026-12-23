import { describe, expect, it, vi } from "vitest";
import type { HostSnapshot, SessionRecord } from "../../../shared/contracts";
import { takeoverOptions } from "./ExecutionViews";
import { resolveTargets } from "./live-tmux";

const session = (overrides: Partial<SessionRecord>): SessionRecord => ({
  id: "s1", provider: "tmux", hostId: "mac", remoteSessionId: "work", tmuxPane: "work", runtimeState: "ready", ...overrides,
});
const mac = (sessions: SessionRecord[]): HostSnapshot => ({
  host: { id: "mac", displayName: "本机", address: "127.0.0.1", sshPort: 22, username: "me", authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "" },
  runtimeState: "online",
  sessions,
});

describe("Bot takeover over daemon sessions", () => {
  it("offers added daemon sessions and daemon sessions not added yet, apart from tmux ones of the same name", () => {
    const options = takeoverOptions([mac([session({ id: "t", provider: "tmux" }), session({ id: "m", provider: "moshi", remoteSessionId: "other", tmuxPane: "other" })])], [], {
      mac: [
        { name: "work", windows: 1, attachedClients: 0, backend: "tmux" },
        { name: "work", windows: 1, attachedClients: 0, backend: "moshi" },
        { name: "other", windows: 1, attachedClients: 0, backend: "moshi" },
      ],
    });
    expect(options.map((option) => [option.sessionId, option.add?.kind])).toEqual([["t", undefined], ["m", undefined], ["moshi:work", "moshi"]]);
  });

  it("names a session's catalog Agent by its product name, and Claude's and Codex's as their hooks do", () => {
    const options = takeoverOptions([mac([
      session({ id: "g", agentType: "qwen-code", cwd: "/srv/app" }),
      session({ id: "c", remoteSessionId: "c", tmuxPane: "c", agentType: "claude", hookState: { paneId: "%1", state: "idle", seq: 1 }, runtimeState: "idle" }),
    ])], []);
    expect(options.find((option) => option.sessionId === "g")?.detail).toBe("Qwen Code · /srv/app");
    expect(options.find((option) => option.sessionId === "c")?.detail).toMatch(/^claude · /u);
  });

  it("adds a picked daemon session as a moshi connection", async () => {
    const invoke = vi.fn(async () => ({ hosts: [mac([session({ id: "new", provider: "moshi" })])] }));
    const targets = await resolveTargets([{ hostId: "mac", sessionId: "moshi:work", add: { hostId: "mac", name: "work", kind: "moshi" } }], invoke as never);
    expect(invoke).toHaveBeenCalledWith("session:create", { hostId: "mac", kind: "moshi", name: "work", tmuxTarget: "work" });
    expect(targets).toEqual([{ hostId: "mac", sessionId: "new" }]);
  });
});
