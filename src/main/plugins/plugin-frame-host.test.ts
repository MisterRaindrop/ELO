import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WebContents } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pluginFramePartition, pluginFrameUrl, PLUGIN_FRAME_SCHEME } from "../../shared/plugins/plugin-frames";
import { PluginFrameHost, pluginFrameKey, registerPluginFrameScheme } from "./plugin-frame-host";
import { PLUGIN_GUEST_CSP } from "./plugin-panel-shell";

const electron = vi.hoisted(() => ({
  protocol: { registerSchemesAsPrivileged: vi.fn() },
  session: { fromPartition: vi.fn() },
  webContents: { getAllWebContents: vi.fn() },
}));
const net = vi.hoisted(() => ({ createServer: vi.fn() }));
vi.mock("electron", () => electron);
vi.mock("node:net", () => net);

function fakeSession() {
  return Object.assign(new EventEmitter(), {
    setProxy: vi.fn().mockResolvedValue(undefined),
    webRequest: { onBeforeRequest: vi.fn() },
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    setDevicePermissionHandler: vi.fn(),
    setSpellCheckerEnabled: vi.fn(),
    protocol: { isProtocolHandled: vi.fn().mockReturnValue(false), handle: vi.fn() },
  });
}

function fakeGuest(session: unknown, type = "webview", destroyed = false) {
  return Object.assign(new EventEmitter(), {
    session,
    close: vi.fn(),
    getType: () => type,
    isDestroyed: () => destroyed,
    setWebRTCIPHandlingPolicy: vi.fn(),
    setWindowOpenHandler: vi.fn(),
  });
}

const pluginKey = "moshi.knowledge";
const frameKey = pluginFrameKey(pluginKey);
const partition = pluginFramePartition(frameKey);
const otherKey = pluginFrameKey("moshi.other");
const url = (path: string) => pluginFrameUrl(frameKey, path);
const guestPreload = "/app/plugin-frame-guest.cjs";

describe("PluginFrameHost", () => {
  let directory: string;
  let root: string;
  let host: PluginFrameHost;
  let session: ReturnType<typeof fakeSession>;
  let proxy: EventEmitter & { listen: ReturnType<typeof vi.fn>; unref: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
  let enabled: boolean;

  beforeEach(async () => {
    vi.resetAllMocks();
    directory = await realpath(await mkdtemp(join(tmpdir(), "moshi-plugin-frame-")));
    root = join(directory, "plugin");
    await mkdir(root);
    enabled = true;
    session = fakeSession();
    electron.session.fromPartition.mockReturnValue(session);
    proxy = Object.assign(new EventEmitter(), {
      listen: vi.fn((_port: number, _host: string, ready: () => void) => queueMicrotask(ready)),
      address: () => ({ port: 41926 }),
      unref: vi.fn(),
      close: vi.fn(),
    });
    net.createServer.mockReturnValue(proxy);
    host = new PluginFrameHost({ guestPreload, resolve: (key) => enabled && key === frameKey ? { pluginKey, root } : undefined });
  });

  afterEach(async () => {
    host.dispose();
    await rm(directory, { recursive: true, force: true });
  });

  function request(path: string, method?: string): Promise<Response> {
    const serve = session.protocol.handle.mock.calls[0][1] as (request: Request) => Promise<Response>;
    return serve(new Request(path, { method }));
  }

  it("prepares a partition once and pins request, permission, download and proxy policies", async () => {
    registerPluginFrameScheme();
    expect(electron.protocol.registerSchemesAsPrivileged).toHaveBeenCalledWith([{
      scheme: PLUGIN_FRAME_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
    }]);
    await expect(Promise.all([host.prepare(pluginKey), host.prepare(pluginKey)])).resolves.toEqual([
      { frameKey, partition }, { frameKey, partition },
    ]);
    expect(electron.session.fromPartition).toHaveBeenCalledExactlyOnceWith(partition);
    expect(proxy.listen).toHaveBeenCalledExactlyOnceWith(0, "127.0.0.1", expect.any(Function));
    expect(proxy.unref).toHaveBeenCalledOnce();
    const socket = { destroy: vi.fn() };
    net.createServer.mock.calls[0][0](socket);
    expect(socket.destroy).toHaveBeenCalledOnce();
    expect(session.setProxy).toHaveBeenCalledExactlyOnceWith({
      mode: "fixed_servers", proxyRules: "127.0.0.1:41926", proxyBypassRules: "<-loopback>",
    });
    const beforeRequest = session.webRequest.onBeforeRequest.mock.calls[0][0];
    const respond = vi.fn();
    for (const [requested, cancel] of [[url("app.js"), false], [pluginFrameUrl(otherKey, "app.js"), true], ["https://example.test", true]]) {
      beforeRequest({ url: requested }, respond);
      expect(respond).toHaveBeenLastCalledWith({ cancel });
    }
    const permit = vi.fn();
    session.setPermissionRequestHandler.mock.calls[0][0](undefined, "media", permit);
    expect(permit).toHaveBeenCalledExactlyOnceWith(false);
    expect(session.setPermissionCheckHandler.mock.calls[0][0]()).toBe(false);
    expect(session.setDevicePermissionHandler.mock.calls[0][0]()).toBe(false);
    for (const [event, args, reply] of [
      ["select-hid-device", [{}], []], ["select-serial-port", [[], {}], [""]], ["select-usb-device", [{}], []],
    ] as const) {
      const preventDefault = vi.fn();
      const choose = vi.fn();
      session.emit(event, { preventDefault }, ...args, choose);
      expect(preventDefault).toHaveBeenCalledOnce();
      expect(choose).toHaveBeenCalledExactlyOnceWith(...reply);
    }
    const preventDefault = vi.fn();
    session.emit("will-download", { preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(session.setSpellCheckerEnabled).toHaveBeenCalledExactlyOnceWith(false);
    expect(session.protocol.handle).toHaveBeenCalledExactlyOnceWith(PLUGIN_FRAME_SCHEME, expect.any(Function));
    host.dispose();
    expect(proxy.close).toHaveBeenCalledOnce();
  });

  it("retries failed session preparation and preserves an installed protocol handler", async () => {
    session.setProxy.mockRejectedValueOnce(new Error("proxy configuration rejected"));
    session.protocol.isProtocolHandled.mockReturnValue(true);
    await expect(host.prepare(pluginKey)).rejects.toThrow("proxy configuration rejected");
    expect(session.protocol.handle).not.toHaveBeenCalled();
    await expect(host.prepare(pluginKey)).resolves.toEqual({ frameKey, partition });
    expect(session.setProxy).toHaveBeenCalledTimes(2);
    expect(session.protocol.handle).not.toHaveBeenCalled();
    expect(net.createServer).toHaveBeenCalledOnce();
  });

  it("serves contained assets with shell and CSP, and refuses disabled or foreign resources", async () => {
    const outside = join(directory, "outside");
    await mkdir(outside);
    await Promise.all([
      writeFile(join(root, "index.html"), '<html><head><script src="app.js"></script></head><body>Panel</body></html>'),
      writeFile(join(root, "app.js"), "console.log('panel');"),
      writeFile(join(root, "raw.bin"), Uint8Array.of(0, 2, 255)),
      writeFile(join(outside, "outside.txt"), "outside the plugin"),
    ]);
    await symlink(outside, join(root, "linked"), "junction");
    await host.prepare(pluginKey);
    const page = await request(url("index.html"));
    expect(page.status).toBe(200);
    const headers = {
      "content-type": "text/html; charset=utf-8", "content-security-policy": PLUGIN_GUEST_CSP,
      "x-content-type-options": "nosniff", "cache-control": "no-store",
    };
    for (const [name, value] of Object.entries(headers)) expect(page.headers.get(name)).toBe(value);
    const html = await page.text();
    expect(html).toMatch(/<head><script>\(/u);
    expect(html).toContain('<script src="app.js"></script>');
    const script = await request(url("app.js"), "HEAD");
    expect(script.status).toBe(200);
    expect(script.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    const file = await request(url("raw.bin"));
    expect(file.headers.get("content-type")).toBe("application/octet-stream");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(Uint8Array.of(0, 2, 255));
    expect((await request(url("index.html"), "POST")).status).toBe(405);
    for (const target of [url("missing.html"), url("linked/outside.txt"), pluginFrameUrl(otherKey, "index.html"), "https://example.test/index.html"]) {
      expect((await request(target)).status, target).toBe(404);
    }
    enabled = false;
    expect((await request(url("index.html"))).status).toBe(404);
  });

  it("limits simultaneous requests and releases capacity when work completes", async () => {
    await writeFile(join(root, "index.html"), "<p>Panel</p>");
    await host.prepare(pluginKey);
    const accepted = Array.from({ length: 32 }, () => request(url("missing.html")));
    expect((await request(url("index.html"))).status).toBe(503);
    expect((await Promise.all(accepted)).every((response) => response.status === 404)).toBe(true);
    expect((await request(url("index.html"))).status).toBe(200);
  });

  it("gates attachment and installs navigation fences on the prepared guest", async () => {
    const window = new EventEmitter();
    host.installAttachGate(window as unknown as WebContents);
    const preventDefault = vi.fn();
    const prefs = { partition, nodeIntegration: true, preload: "/untrusted", zoomFactor: 1.2 };
    const params = { src: url("index.html"), preload: "/untrusted", allowpopups: "yes" };
    window.emit("will-attach-webview", { preventDefault }, prefs, params);
    expect(preventDefault).toHaveBeenCalledOnce();
    await host.prepare(pluginKey);
    for (const [preferences, requestParams] of [[{}, params], [prefs, {}], [prefs, { src: pluginFrameUrl(otherKey, "index.html") }]]) {
      preventDefault.mockClear();
      window.emit("will-attach-webview", { preventDefault }, preferences, requestParams);
      expect(preventDefault).toHaveBeenCalledOnce();
    }
    preventDefault.mockClear();
    window.emit("will-attach-webview", { preventDefault }, prefs, params);
    expect(preventDefault).not.toHaveBeenCalled();
    expect(prefs).toMatchObject({ partition, preload: guestPreload, zoomFactor: 1.2, sandbox: true, nodeIntegration: false });
    expect(params).toEqual({ src: url("index.html") });

    const foreign = fakeGuest(fakeSession());
    window.emit("did-attach-webview", {}, foreign);
    expect(foreign.close).toHaveBeenCalledOnce();
    const guest = fakeGuest(session);
    window.emit("did-attach-webview", {}, guest);
    expect(guest.close).not.toHaveBeenCalled();
    expect(guest.setWebRTCIPHandlingPolicy).toHaveBeenCalledExactlyOnceWith("disable_non_proxied_udp");
    expect(guest.setWindowOpenHandler.mock.calls[0][0]()).toEqual({ action: "deny" });
    for (const event of ["will-frame-navigate", "will-redirect"]) {
      const veto = vi.fn();
      guest.emit(event, { url: url("index.html"), isMainFrame: true, preventDefault: veto });
      expect(veto).not.toHaveBeenCalled();
      guest.emit(event, { url: "https://example.test/", isMainFrame: true, preventDefault: veto });
      expect(veto).toHaveBeenCalledOnce();
    }
    guest.emit("will-attach-webview", { preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
    const choose = vi.fn();
    guest.emit("select-bluetooth-device", { preventDefault }, [], choose);
    expect(preventDefault).toHaveBeenCalledTimes(2);
    expect(choose).toHaveBeenCalledExactlyOnceWith("");
    enabled = false;
    window.emit("will-attach-webview", { preventDefault }, prefs, params);
    expect(preventDefault).toHaveBeenCalledTimes(3);
  });

  it("closes live webviews from the requested partition only", () => {
    const panel = fakeGuest(session);
    const destroyed = fakeGuest(session, "webview", true);
    const browser = fakeGuest(session, "window");
    const other = fakeGuest(fakeSession());
    electron.webContents.getAllWebContents.mockReturnValue([panel, destroyed, browser, other]);
    host.closeGuests(pluginKey);
    expect(electron.session.fromPartition).toHaveBeenCalledExactlyOnceWith(partition);
    expect(panel.close).toHaveBeenCalledExactlyOnceWith({ waitForBeforeUnload: false });
    for (const excluded of [destroyed, browser, other]) expect(excluded.close).not.toHaveBeenCalled();
  });
});
