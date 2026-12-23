import { describe, expect, it, vi } from "vitest";
const handlers = vi.hoisted(() => new Map<string, (event: unknown, value?: unknown) => unknown>());
vi.mock("electron", () => ({ ipcMain: { handle: (name: string, handler: (event: unknown, value: unknown) => unknown) => handlers.set(name, handler), removeHandler: (name: string) => handlers.delete(name) } }));
import { registerFloatingWorkspaceIpc } from "./register-floating-workspace-ipc";
import { floatingWorkspaceChannels as ch } from "../../shared/settings/floating-workspace-channels";
import type { FloatingWorkspaceStore } from "./FloatingWorkspaceStore";
import type { FloatingTerminalRuntime } from "./FloatingTerminalRuntime";
import type { FloatingBrowserHost } from "./FloatingBrowserHost";

describe("floating workspace desktop IPC", () => {
  it("makes detach idempotent after exit without accepting writes to a released connection", () => {
    const owned = new Set(["live"]);
    const runtime = {
      owns: (id: string) => owned.has(id),
      detachConnection: vi.fn((id: string) => { owned.delete(id); }),
      manager: { write: vi.fn() },
    };
    const dispose = registerFloatingWorkspaceIpc({ store: {} as FloatingWorkspaceStore, runtime: runtime as unknown as FloatingTerminalRuntime, browser: {} as FloatingBrowserHost, trustedSender: (event) => event.sender.id === 1 });
    const mainFrame = {}; const trusted = { sender: { id: 1, mainFrame }, senderFrame: mainFrame };
    try {
      handlers.get(ch.terminalDetach)!(trusted, { connectionId: "live" });
      expect(() => handlers.get(ch.terminalDetach)!(trusted, { connectionId: "live" })).not.toThrow();
      expect(() => handlers.get(ch.terminalDetach)!(trusted, { connectionId: "foreign" })).not.toThrow();
      expect(runtime.detachConnection).toHaveBeenCalledTimes(1);
      expect(runtime.detachConnection).toHaveBeenCalledWith("live");
      expect(() => handlers.get(ch.terminalWrite)!(trusted, { connectionId: "live", data: "x" })).toThrow("Unknown floating connection");
      expect(runtime.manager.write).not.toHaveBeenCalled();
      expect(() => handlers.get(ch.terminalDetach)!({ ...trusted, senderFrame: {} }, { connectionId: "live" })).toThrow("Untrusted");
    } finally { dispose(); }
  });
  it("rejects untrusted senders/subframes and gates browser surfaces by persisted tab ownership", async () => {
    const store = { get: vi.fn(async () => ({ settings: { enabled: true }, workspace: { tabs: [{ id: "web", kind: "browser", url: "https://example.test/" }] } })), pickDirectory: vi.fn(async () => ({})) };
    const browser = { sync: vi.fn(async () => undefined) };
    const dispose = registerFloatingWorkspaceIpc({ store: store as unknown as FloatingWorkspaceStore, runtime: {} as FloatingTerminalRuntime, browser: browser as unknown as FloatingBrowserHost, trustedSender: (event) => event.sender.id === 1 });
    const mainFrame = {}; const trusted = { sender: { id: 1, mainFrame }, senderFrame: mainFrame };
    expect(() => handlers.get(ch.get)!({ sender: { id: 2 }, senderFrame: {} })).toThrow("Untrusted");
    expect(() => handlers.get(ch.get)!({ ...trusted, senderFrame: {} })).toThrow("Untrusted");
    await handlers.get(ch.pickDirectory)!(trusted);
    expect(store.pickDirectory).toHaveBeenCalledTimes(1);
    await handlers.get(ch.browserSync)!(trusted, [{ id: "web", url: "file:///secret", bounds: { x: 0, y: 0, width: 300, height: 300 } }, { id: "unknown", bounds: {} }]);
    expect(browser.sync).toHaveBeenCalledWith([{ id: "web", url: "https://example.test/", bounds: { x: 0, y: 0, width: 300, height: 300 } }]);
    dispose(); expect(handlers.size).toBe(0);
  });
});
