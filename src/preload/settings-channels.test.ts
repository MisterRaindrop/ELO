import { afterEach, expect, it, vi } from "vitest";
import { settingsInvokeChannels } from "../shared/settings/settings-channels";

const bridge = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn((key: string, value: unknown) => {
    (globalThis as unknown as { window: Record<string, unknown> }).window[key] = value;
  }),
  invoke: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
  send: vi.fn(),
}));
vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: bridge.exposeInMainWorld },
  ipcRenderer: {
    invoke: bridge.invoke,
    on: bridge.on,
    removeListener: bridge.removeListener,
    send: bridge.send,
  },
  webUtils: {},
}));
const originalArgv = process.argv;
afterEach(() => {
  process.argv = originalArgv;
  vi.unstubAllGlobals();
  bridge.exposeInMainWorld.mockClear();
  bridge.invoke.mockClear();
  bridge.on.mockClear();
  bridge.removeListener.mockClear();
  bridge.send.mockClear();
  vi.resetModules();
});

it("allows domain-owned settings channels through the trusted document's bridge", async () => {
  const window = {} as { top?: unknown; moshi?: { invoke(channel: string, value?: unknown): unknown } };
  window.top = window;
  vi.stubGlobal("window", window);
  vi.stubGlobal("location", new URL("file:///moshi/renderer/index.html"));
  process.argv = [...originalArgv, `--moshi-renderer-entry=${encodeURIComponent("file:///moshi/renderer/index.html")}`];
  await import("./index");
  const api = window.moshi!;
  expect(() => api.invoke("bot:mcp-setup")).toThrow("Unsupported IPC channel");
  expect(new Set(settingsInvokeChannels).size).toBe(settingsInvokeChannels.length);
  for (const channel of settingsInvokeChannels) {
    api.invoke(channel, {});
    expect(bridge.invoke).toHaveBeenLastCalledWith(channel, {});
    expect(() => api.invoke(`${channel}:unknown`)).toThrow("Unsupported IPC channel");
  }
});
