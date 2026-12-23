/*
 * The isolation of panel guests follows Orca (https://github.com/stablyai/orca) 0f25432f:
 * src/main/plugins/panels/guest-isolation/plugin-frame-scheme.ts (privileged scheme before ready),
 * plugin-frame-session-policies.ts (no network but the plugin's origin, every permission denied),
 * plugin-frame-guest-sessions.ts (a refusing loopback proxy pinned before any guest loads),
 * plugin-frame-guest-policies.ts (per-guest fences), plugin-frame-protocol.ts (serving only the
 * plugin's own files) and the attach gate of src/main/window/security/main-window-webview-security.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { extname } from "node:path";
import { protocol, session as electronSession, webContents as allWebContents, type Session, type WebContents } from "electron";
import {
  isAllowedPluginFrameNavigation,
  isAllowedPluginFrameRequestUrl,
  isPluginFrameOriginUrl,
  parsePluginFrameUrl,
  pluginFramePartition,
  PLUGIN_FRAME_SCHEME,
  readPluginFramePartitionKey,
} from "../../shared/plugins/plugin-frames";
import { containedFile } from "./plugin-discovery";
import { buildPluginGuestHtml, PLUGIN_GUEST_CSP } from "./plugin-panel-shell";

/** Declared before app ready (Electron freezes privileged schemes then). */
export function registerPluginFrameScheme(): void {
  protocol.registerSchemesAsPrivileged([{ scheme: PLUGIN_FRAME_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);
}

/** First 16 hex characters of sha256(`<publisher>.<id>`): the same plugin keeps its partition across versions. */
export function pluginFrameKey(pluginKey: string): string {
  return createHash("sha256").update(pluginKey).digest("hex").slice(0, 16);
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf",
  ".wasm": "application/wasm", ".txt": "text/plain; charset=utf-8", ".map": "application/json; charset=utf-8",
};
const MAX_IN_FLIGHT = 32;

/** Everything a pinned guest may keep from what the renderer's markup asked for (Electron derives zoom from the embedder). */
const INHERITED_PREFERENCES: ReadonlySet<string> = new Set(["zoomFactor"]);

/** Renderer markup is a request: drop every preference not pinned here, then pin the safe set. */
export function hardenPluginGuestPreferences(webPreferences: Record<string, unknown>, preload: string, partition: string): void {
  for (const key of Object.keys(webPreferences)) {
    if (!INHERITED_PREFERENCES.has(key)) Reflect.deleteProperty(webPreferences, key);
  }
  Object.assign(webPreferences, {
    partition,
    preload,
    // Blink resolves rel=dns-prefetch on the system resolver, past the session's proxy.
    additionalArguments: ["--blink-settings=dnsPrefetchingEnabled=false"],
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    javascript: true,
    plugins: false,
    navigateOnDragDrop: false,
    spellcheck: false,
    disablePopups: true,
    disableDialogs: true,
    enableBlinkFeatures: "",
    disableBlinkFeatures: "",
  });
}

export interface PluginFrameHostOptions {
  /** The enabled plugin whose frame key this is, with its folder; undefined refuses everything. */
  resolve(frameKey: string): { pluginKey: string; root: string } | undefined;
  /** Absolute path of the guest preload (plugin-frame-guest.cjs). */
  guestPreload: string;
}

export class PluginFrameHost {
  private readonly ready = new Map<string, Promise<Session>>();
  private readonly sessions = new Map<string, Session>();
  private proxyPort?: Promise<number>;
  private proxy?: Server;
  private inFlight = 0;

  constructor(private readonly options: PluginFrameHostOptions) {}

  /** The partition and the session behind it, ready before any guest of the plugin may attach. */
  async prepare(pluginKey: string): Promise<{ frameKey: string; partition: string }> {
    const frameKey = pluginFrameKey(pluginKey);
    let ready = this.ready.get(frameKey);
    if (!ready) {
      ready = this.configureSession(frameKey);
      this.ready.set(frameKey, ready);
      ready.catch(() => this.ready.delete(frameKey));
    }
    await ready;
    return { frameKey, partition: pluginFramePartition(frameKey) };
  }

  /** `will-attach-webview` on Moshi's window: only a prepared plugin partition loading its own origin. */
  installAttachGate(host: WebContents): void {
    host.on("will-attach-webview", (event, webPreferences, params) => {
      const partition = typeof webPreferences.partition === "string" ? webPreferences.partition : "";
      const src = typeof params.src === "string" ? params.src : "";
      const frameKey = readPluginFramePartitionKey(partition);
      // Moshi has no other webviews: anything that is not a plugin panel never attaches.
      if (!frameKey || !this.sessions.has(frameKey) || !isPluginFrameOriginUrl(src, frameKey) || !this.options.resolve(frameKey)) {
        event.preventDefault();
        return;
      }
      hardenPluginGuestPreferences(webPreferences as Record<string, unknown>, this.options.guestPreload, partition);
      const loose = params as Record<string, unknown>;
      delete loose.preload;
      delete loose.allowpopups;
    });
    host.on("did-attach-webview", (_event, guest) => {
      // The guest's session tells which plugin it belongs to (Electron gives no partition name).
      const frameKey = [...this.sessions].find(([, sess]) => sess === guest.session)?.[0];
      if (!frameKey) { guest.close(); return; }
      installGuestPolicies(guest, frameKey);
    });
  }

  /** Closes every open guest of a plugin (disabled or its worker reset); the renderer shows its own state. */
  closeGuests(pluginKey: string): void {
    const partition = pluginFramePartition(pluginFrameKey(pluginKey));
    const target = electronSession.fromPartition(partition);
    for (const contents of allWebContents.getAllWebContents()) {
      if (contents.session === target && !contents.isDestroyed() && contents.getType() === "webview") contents.close({ waitForBeforeUnload: false });
    }
  }

  dispose(): void {
    this.proxy?.close();
  }

  private async configureSession(frameKey: string): Promise<Session> {
    const sess = electronSession.fromPartition(pluginFramePartition(frameKey));
    const port = await this.refusingProxy();
    // `<-loopback>`: Chromium bypasses proxies for loopback by default.
    await sess.setProxy({ mode: "fixed_servers", proxyRules: `127.0.0.1:${port}`, proxyBypassRules: "<-loopback>" });
    sess.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !isAllowedPluginFrameRequestUrl(details.url, frameKey) }));
    sess.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    sess.setPermissionCheckHandler(() => false);
    sess.setDevicePermissionHandler(() => false);
    sess.on("select-hid-device", (event, _details, callback) => { event.preventDefault(); callback(); });
    sess.on("select-serial-port", (event, _ports, _contents, callback) => { event.preventDefault(); callback(""); });
    sess.on("select-usb-device", (event, _details, callback) => { event.preventDefault(); callback(); });
    sess.on("will-download", (event) => event.preventDefault());
    sess.setSpellCheckerEnabled(false);
    if (!sess.protocol.isProtocolHandled(PLUGIN_FRAME_SCHEME)) {
      sess.protocol.handle(PLUGIN_FRAME_SCHEME, (request) => this.serve(request, frameKey));
    }
    this.sessions.set(frameKey, sess);
    return sess;
  }

  private async serve(request: Request, frameKey: string): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
    const target = parsePluginFrameUrl(request.url);
    const plugin = target && target.frameKey === frameKey ? this.options.resolve(frameKey) : undefined;
    if (!target || !plugin) return new Response(null, { status: 404 });
    if (this.inFlight >= MAX_IN_FLIGHT) return new Response(null, { status: 503 });
    this.inFlight += 1;
    try {
      const path = await containedFile(plugin.root, target.segments.join("/"));
      if (!path) return new Response(null, { status: 404 });
      const extension = extname(path).toLowerCase();
      const type = CONTENT_TYPES[extension] ?? "application/octet-stream";
      const headers = { "content-type": type, "content-security-policy": PLUGIN_GUEST_CSP, "x-content-type-options": "nosniff", "cache-control": "no-store" };
      const bytes = await readFile(path);
      if (extension === ".html" || extension === ".htm") return new Response(buildPluginGuestHtml(bytes.toString("utf8")), { headers });
      return new Response(bytes, { headers });
    } catch {
      return new Response(null, { status: 500 });
    } finally {
      this.inFlight -= 1;
    }
  }

  /** A loopback listener that drops every connection: the proxy for traffic webRequest cannot see. */
  private refusingProxy(): Promise<number> {
    this.proxyPort ??= new Promise<number>((resolve, reject) => {
      const server = createServer((socket: Socket) => socket.destroy());
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") { reject(new Error("refusing proxy has no port")); return; }
        server.unref();
        this.proxy = server;
        resolve(address.port);
      });
    });
    this.proxyPort.catch(() => { this.proxyPort = undefined; });
    return this.proxyPort;
  }
}

/** Per-guest fences the session cannot express. */
function installGuestPolicies(guest: WebContents, frameKey: string): void {
  guest.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  guest.setWindowOpenHandler(() => ({ action: "deny" }));
  guest.on("will-frame-navigate", (event) => {
    if (!isAllowedPluginFrameNavigation(event.url, frameKey, event.isMainFrame)) event.preventDefault();
  });
  guest.on("will-redirect", (event) => {
    if (!isAllowedPluginFrameNavigation(event.url, frameKey, event.isMainFrame)) event.preventDefault();
  });
  guest.on("will-attach-webview", (event) => event.preventDefault());
  guest.on("select-bluetooth-device", (event, _devices, callback) => { event.preventDefault(); callback(""); });
}
