import { expect, it, vi } from "vitest";
import { DaemonManager } from "./daemon-manager";
it("waits for the selected manager's daemons to disconnect before starting replacements", async () => {
  const calls: string[] = [];
  const manager = new DaemonManager({ runtimeDir: "/unused", daemonVersion: "test", entryPath: "/unused" });
  let disconnected: (() => void) | undefined;
  const client = { connected: true,
    request: vi.fn(async (type: string, value: unknown) => {
      expect(type).toBe("shutdown"); expect(value).toEqual({ killTerminals: false });
      calls.push("shutdown"); queueMicrotask(() => { calls.push("disconnected"); client.connected = false; disconnected?.(); });
    }),
    onDisconnected: (listener: () => void) => { disconnected = listener; return () => undefined; },
    disconnect: vi.fn(),
  };
  const state = manager as unknown as { ready: () => Promise<unknown>; start: () => Promise<void>; daemons: Map<string, unknown> };
  state.ready = vi.fn().mockResolvedValue({ client });
  state.start = vi.fn(async () => { calls.push("start"); });
  state.daemons.set("own", { client });
  await manager.restart();
  expect(calls).toEqual(["shutdown", "disconnected", "start"]);
});
it("reopens the manager when a shutdown request fails so later actions can recover", async () => {
  const manager = new DaemonManager({ runtimeDir: "/unused", daemonVersion: "test", entryPath: "/unused" });
  const state = manager as unknown as { ready: () => Promise<void>; start: () => Promise<void>; daemons: Map<string, unknown> };
  state.ready = vi.fn().mockResolvedValue(undefined); state.start = vi.fn().mockResolvedValue(undefined);
  state.daemons.set("own", { client: { connected: true, request: vi.fn().mockRejectedValue(new Error("shutdown rejected")), onDisconnected: () => () => undefined, disconnect: vi.fn() } });
  await expect(manager.restart()).rejects.toThrow("shutdown rejected");
  expect(state.start).toHaveBeenCalledOnce();
});
