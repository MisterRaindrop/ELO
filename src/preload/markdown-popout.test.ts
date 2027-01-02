import { afterEach, expect, it, vi } from "vitest";
import { markdownPopoutChannels as md, type MarkdownPopoutBridge } from "../shared/markdown-popout";
import { surfaceWorkbenchInvokeChannels } from "../shared/surface-workbench";

const mocks = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(), invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn(),
}));
vi.mock("electron", () => ({ contextBridge: mocks, ipcRenderer: mocks }));

const route = "file:///app/index.html#surface-popout=" + encodeURIComponent(JSON.stringify({ kind: "markdown", windowId: "opaque" }));
async function load(href = route, main = true) {
  const frame = {};
  Object.assign(frame, { top: frame });
  vi.stubGlobal("window", frame);
  vi.stubGlobal("location", { href });
  vi.stubGlobal("process", Object.assign(Object.create(process), {
    isMainFrame: main, argv: ["--moshi-markdown-entry=" + encodeURIComponent(route)],
  }));
  await import("./markdown-popout");
}
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); vi.resetModules(); });

it("only exposes named, document-bound operations and strips untrusted routing arguments", async () => {
  await load();
  expect(mocks.exposeInMainWorld).toHaveBeenCalledOnce();
  const [name, api] = mocks.exposeInMainWorld.mock.calls[0];
  expect(name).toBe("moshiMarkdownPopout");
  expect(Object.keys(api).sort()).toEqual([
    "getState", "ready", "returnToSidebar", "readDocument", "saveDocument", "readAsset",
    "watchStart", "watchStop", "openExternal", "confirmClose", "onEvent",
  ].sort());
  expect(api.invoke).toBeUndefined();
  for (const channel of Object.values(md)) expect(surfaceWorkbenchInvokeChannels).not.toContain(channel);
  const spoof = { hostId: "another", filePath: "/secret", documentPath: "/secret", workspaceRoot: "/", subscriberId: "other" };
  api.readDocument(spoof);
  expect(mocks.invoke).toHaveBeenLastCalledWith(md.readDocument);
  api.saveDocument({ ...spoof, content: "draft", expectedDiskVersion: "v", forceOverwrite: false });
  expect(mocks.invoke).toHaveBeenLastCalledWith(md.saveDocument, { content: "draft", expectedDiskVersion: "v", forceOverwrite: false });
  api.readAsset({ ...spoof, src: "a.png", allowRemote: true });
  expect(mocks.invoke).toHaveBeenLastCalledWith(md.readAsset, { src: "a.png", allowRemote: true });
  api.watchStart(spoof);
  expect(mocks.invoke).toHaveBeenLastCalledWith(md.watchStart);
  api.watchStop(spoof);
  expect(mocks.invoke).toHaveBeenLastCalledWith(md.watchStop);
  api.ready({ restored: true, ...spoof });
  expect(mocks.invoke).toHaveBeenLastCalledWith(md.ready, { restored: true });
  api.confirmClose({ requestId: "id", close: false, ...spoof });
  expect(mocks.invoke).toHaveBeenLastCalledWith(md.confirmClose, { requestId: "id", close: false });
  const transfer = { draft: "abc", dirty: true, diskVersion: "v", mode: "live", cursor: { head: 1, anchor: 1 },
    topSourceLine: 1, scrollTop: 0, outlineVisible: true };
  api.returnToSidebar({ ...spoof, transfer: { ...transfer, ...spoof } });
  expect(mocks.invoke).toHaveBeenLastCalledWith(md.returnToSidebar, { transfer });
  expect(() => api.returnToSidebar({ transfer: { ...transfer, mode: "invalid" } })).toThrow();
});

it("forwards just the event value and removes the precise listener", async () => {
  await load();
  const api: MarkdownPopoutBridge = mocks.exposeInMainWorld.mock.calls[0][1];
  const listener = vi.fn();
  const unsubscribe = api.onEvent(listener);
  const [channel, receive] = mocks.on.mock.calls[0];
  expect(channel).toBe(md.event);
  receive({ sender: "privileged" }, { type: "close-request" });
  expect(listener).toHaveBeenCalledExactlyOnceWith({ type: "close-request" });
  unsubscribe();
  expect(mocks.removeListener).toHaveBeenCalledWith(md.event, receive);
});

it.each([[route, false], [route + "x", true], ["https://example.invalid/", true]] as const)(
  "does not expose a bridge outside its exact top frame (%s, %s)", async (url, main) => {
    await load(url, main);
    expect(mocks.exposeInMainWorld).not.toHaveBeenCalled();
  },
);
