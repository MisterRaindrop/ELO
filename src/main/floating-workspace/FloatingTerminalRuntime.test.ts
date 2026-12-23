import { describe, expect, it, vi } from "vitest";
import { FloatingTerminalRuntime } from "./FloatingTerminalRuntime";
import type { FloatingWorkspaceStore } from "./FloatingWorkspaceStore";
import type { DaemonManager } from "../daemon/daemon-manager";

describe("floating workspace local terminal lifecycle", () => {
  it.each(["failure", "detach"])("handles a supplemental cwd lookup %s after the PTY was opened", async (action) => {
    let finish!: (value: never[]) => void;
    const daemon = {
      listTerminals: vi.fn().mockResolvedValueOnce([]).mockImplementationOnce(() => action === "failure" ? Promise.reject(new Error("lookup unavailable")) : new Promise((resolve) => { finish = resolve; })),
      createTerminal: vi.fn(async () => ({ id: "d0123456789", name: "moshi-floating-one" })),
    };
    const pty = { kill: vi.fn(), write: vi.fn(), resize: vi.fn(), onData: () => ({ dispose() {} }), onExit: () => ({ dispose() {} }) };
    const store = { get: async () => ({ settings: { enabled: true }, workspace: { tabs: [{ id: "one", kind: "terminal" }] } }), resolveTerminalDirectory: async () => "/approved" };
    const runtime = new FloatingTerminalRuntime(store as unknown as FloatingWorkspaceStore, daemon as unknown as DaemonManager, async () => pty);
    const pending = runtime.open("one", 80, 24);
    if (action === "detach") {
      await vi.waitFor(() => expect(daemon.listTerminals).toHaveBeenCalledTimes(2));
      runtime.detach(); finish([]);
      await expect(pending).rejects.toThrow("detached");
      expect(pty.kill).toHaveBeenCalledOnce();
    } else {
      const result = await pending;
      expect(result.cwd).toBe("/approved");
      expect(runtime.owns(result.connectionId)).toBe(true);
      runtime.detach();
    }
  });
  it("creates locally in the approved directory, reuses on hide/reload, and only kills on close", async () => {
    const existing: Array<{ id: string; name: string }> = [];
    const daemon = { listTerminals: vi.fn(async () => existing), createTerminal: vi.fn(async (input: { name: string }) => { const item = { id: "d0123456789", name: input.name }; existing.push(item); return item; }), request: vi.fn(async () => undefined) };
    const pty = { kill: vi.fn(), write: vi.fn(), resize: vi.fn(), onData: () => ({ dispose() {} }), onExit: () => ({ dispose() {} }) };
    const openPty = vi.fn(async () => pty);
    const store = { get: async () => ({ settings: { enabled: true }, workspace: { tabs: [{ id: "one", kind: "terminal" }] } }), resolveTerminalDirectory: async () => "/approved" };
    const runtime = new FloatingTerminalRuntime(store as unknown as FloatingWorkspaceStore, daemon as unknown as DaemonManager, openPty);
    const first = await runtime.open("one", 80, 24);
    expect(daemon.createTerminal).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/approved", name: "moshi-floating-one" }));
    expect(await runtime.open("one", 90, 30)).toEqual(first);
    runtime.detach();
    expect(daemon.request).not.toHaveBeenCalledWith("kill", expect.anything());
    const restored = await runtime.open("one", 80, 24);
    expect(restored.connectionId).not.toBe(first.connectionId);
    expect(daemon.createTerminal).toHaveBeenCalledTimes(1);
    await runtime.closeTab("one");
    expect(daemon.request).toHaveBeenCalledWith("kill", { id: "d0123456789" });
    await expect(runtime.open("unknown", 80, 24)).rejects.toThrow();
  });
});
