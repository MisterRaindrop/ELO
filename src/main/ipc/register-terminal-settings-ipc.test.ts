import { describe, expect, it, vi } from "vitest";
import { registerTerminalSettingsIpc } from "./register-terminal-settings-ipc";
import { terminalSettingsChannels as channels } from "../../shared/settings/terminal-channels";
import type { HostRecord, SessionRecord } from "../../shared/contracts";
import { DaemonManager } from "../daemon/daemon-manager";
import { DaemonBackend } from "../sessions/DaemonBackend";
const host = { id: "h", displayName: "Host" } as HostRecord;
const session = { id: "s", hostId: "h", provider: "tmux", remoteSessionId: "work" } as SessionRecord;
function harness(sessions = [session]) {
  const handlers = new Map<string, (event: never, value: unknown) => unknown>();
  const tmux = { listSessions: vi.fn().mockResolvedValue([{ name: "work" }]), killSession: vi.fn(), sessionName: vi.fn().mockResolvedValue("work"), serves: () => true };
  const moshi = { listSessions: vi.fn().mockResolvedValue([{ name: "work" }]), restartDaemon: vi.fn(), serves: () => true };
  const deps = {
    hostStore: { list: vi.fn().mockResolvedValue([host]) },
    sessionBackends: { get: vi.fn((id: string) => id === "tmux" ? tmux : moshi) },
    coordinator: { getSnapshot: () => ({ hosts: [{ host, sessions }] }) },
  };
  registerTerminalSettingsIpc((channel, listener) => { handlers.set(channel, listener); }, deps as never);
  return { tmux, moshi, call: (channel: string, value: unknown) => handlers.get(channel)!(undefined as never, value) };
}
describe("terminal management scope", () => {
  it("lists and ends only the selected host and backend after explicit confirmation", async () => {
    const h = harness();
    await h.call(channels.sessionsList, { hostId: "h", backend: "tmux" });
    expect(h.tmux.listSessions).toHaveBeenCalledWith(host);
    expect(h.moshi.listSessions).not.toHaveBeenCalled();
    await expect(h.call(channels.sessionsAction, { hostId: "h", backend: "tmux", action: "end-tmux", name: "work" })).rejects.toThrow();
    expect(h.tmux.killSession).not.toHaveBeenCalled();
    await h.call(channels.sessionsAction, { hostId: "h", backend: "tmux", action: "end-tmux", name: "work", confirmed: true });
    expect(h.tmux.killSession).toHaveBeenCalledExactlyOnceWith(host, "work");
    expect(h.moshi.restartDaemon).not.toHaveBeenCalled();
  });
  it("rejects cross-backend and missing-host requests; restart only reaches that host's Moshi daemon", async () => {
    const h = harness();
    for (const input of [
      { hostId: "elsewhere", backend: "tmux", action: "end-tmux", name: "work", confirmed: true },
      { hostId: "h", backend: "moshi", action: "end-tmux", name: "work", confirmed: true },
      { hostId: "h", backend: "tmux", action: "restart-daemon", confirmed: true },
      { hostId: "h", backend: "moshi", action: "restart-daemon", confirmed: false },
    ]) await expect(h.call(channels.sessionsAction, input)).rejects.toThrow();
    expect(h.tmux.killSession).not.toHaveBeenCalled();
    expect(h.moshi.restartDaemon).not.toHaveBeenCalled();
    await h.call(channels.sessionsAction, { hostId: "h", backend: "moshi", action: "restart-daemon", confirmed: true });
    expect(h.moshi.restartDaemon).toHaveBeenCalledExactlyOnceWith(host);
  });
});

it("maps an opened ccmux pane to its owning tmux session without opening a duplicate view", async () => {
  const h = harness([{ ...session, id: "ccmux-view", provider: "ccmux", remoteSessionId: "ccmux-record", tmuxPane: "%7" }]);
  await expect(h.call(channels.sessionsList, { hostId: "h", backend: "tmux" })).resolves.toEqual([{ hostId: "h", backend: "tmux", name: "work", sessionId: "ccmux-view" }]);
  expect(h.tmux.sessionName).toHaveBeenCalledWith(host, "%7");
});

it("queries diagnostics only for the local Moshi backend without starting or restarting it", async () => {
  const local = { ...host, address: "localhost", username: "me" };
  const remote = { ...local, id: "remote", sshPort: 2222 };
  const manager = new DaemonManager({ runtimeDir: "/unused", daemonVersion: "test", entryPath: "/unused" });
  const rows = [{ engine: "node" as const, daemonVersion: "test", pid: 42, protocolVersion: 1, terminals: 2, acceptingTerminals: true, isCurrentOwn: true, capabilities: [] }];
  const diagnostics = vi.spyOn(manager, "listDaemonDiagnostics").mockResolvedValue(rows);
  const start = vi.spyOn(manager, "start");
  const restart = vi.spyOn(manager, "restart");
  const backend = new DaemonBackend(manager, { localUser: "me" });
  const handlers = new Map<string, (event: never, value: unknown) => unknown>();
  registerTerminalSettingsIpc((channel, listener) => { handlers.set(channel, listener); }, {
    hostStore: { list: async () => [local, remote] },
    sessionBackends: { has: () => true, get: () => backend },
    coordinator: { getSnapshot: () => ({ hosts: [] }) },
  } as never);
  const query = handlers.get(channels.daemonDiagnostics)!;
  await expect(query(undefined as never, { hostId: local.id, backend: "moshi" })).resolves.toEqual(rows);
  await expect(query(undefined as never, { hostId: remote.id, backend: "moshi" })).resolves.toEqual([]);
  await expect(query(undefined as never, { hostId: local.id, backend: "tmux" })).resolves.toEqual([]);
  expect(diagnostics).toHaveBeenCalledOnce();
  expect(start).not.toHaveBeenCalled();
  expect(restart).not.toHaveBeenCalled();
});
