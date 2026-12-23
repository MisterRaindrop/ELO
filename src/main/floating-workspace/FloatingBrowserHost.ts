// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { WebContentsView, session, type BrowserWindow, type Session, type WebPreferences } from "electron";
import { floatingBrowserUrl, floatingId, type FloatingWorkspaceEvent } from "../../shared/floating-workspace";
import { floatingShortcut } from "../../shared/floating-workspace-shortcuts";
import type { NetworkProxySettings } from "../../shared/network/network-proxy";
import type { SurfaceWebSyncItem } from "../../shared/surface-workbench";
import {
  applyElectronProxySettings,
  getProxySessionApplicationReadiness,
  type ProxyEnvInput,
} from "../network/proxy-settings";
import { hasLocalHtmlPreviewUrlFormat, staysOnPreview, WebGuestVisibility, webResources, type WebReclaimOptions } from "../surface-workbench/SurfaceWebHost";

export const floatingBrowserPreferences: WebPreferences = {
  partition: "persist:moshi-floating-browser-v1", sandbox: true, contextIsolation: true,
  nodeIntegration: false, nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false,
  webviewTag: false, webSecurity: true, allowRunningInsecureContent: false, navigateOnDragDrop: false,
  safeDialogs: true,
};
export interface FloatingBrowserRect extends Pick<SurfaceWebSyncItem, "reclaimPolicy"> {
  id: string;
  url: string;
  bounds: SurfaceWebSyncItem["bounds"];
}
interface BrowserOptions extends WebReclaimOptions {
  owner(): BrowserWindow | null;
  emit(event: FloatingWorkspaceEvent): void;
  createView?: () => WebContentsView;
  initialProxySettings?: NetworkProxySettings;
  resolveProxyEnv?: ProxyEnvInput;
}
interface Guest {
  view: WebContentsView;
  owner: BrowserWindow;
  url: string;
  title?: string;
  visibility: WebGuestVisibility;
  previewUrl?: string;
}
const denyDownload = (event: Electron.Event): void => event.preventDefault();

export class FloatingBrowserHost {
  private readonly resources: ReturnType<typeof webResources>;
  private readonly cold = new Map<string, { url: string; title: string }>();
  private readonly guests = new Map<string, Guest>();
  private proxySession: Session | null = null;
  private latestProxySettings: NetworkProxySettings;
  private latestProxyEnv: ProxyEnvInput | undefined;
  constructor(private readonly options: BrowserOptions) {
    this.resources = webResources(options);
    this.latestProxySettings = options.initialProxySettings ?? {};
    this.latestProxyEnv = options.resolveProxyEnv;
  }
  getProxySession(): Session | null {
    return this.proxySession;
  }
  async setProxy(settings: NetworkProxySettings, env?: ProxyEnvInput): Promise<void> {
    this.latestProxySettings = settings;
    if (env !== undefined) {
      this.latestProxyEnv = env;
    }
    if (!this.proxySession) return;
    await applyElectronProxySettings(settings, { proxySession: this.proxySession, env: this.latestProxyEnv });
  }
  private create(): WebContentsView {
    if (this.options.createView) return this.options.createView();
    if (!this.proxySession) {
      const sess = session.fromPartition(floatingBrowserPreferences.partition!);
      this.proxySession = sess;
      sess.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
      sess.setPermissionCheckHandler(() => false); sess.setDevicePermissionHandler(() => false);
      if (!sess.listeners("will-download").includes(denyDownload)) sess.on("will-download", denyDownload);
      sess.webRequest.onBeforeRequest((details, callback) => {
        const url = details.url;
        if (!floatingBrowserUrl(url) && !/^(blob:|data:|wss?:)/u.test(url)) {
          callback({ cancel: true });
          return;
        }
        const readiness = getProxySessionApplicationReadiness(sess);
        const answer = (ready: boolean): void => callback(ready ? {} : { cancel: true });
        if (typeof readiness === "boolean") answer(readiness);
        else void readiness.then(answer);
      });
      void applyElectronProxySettings(this.latestProxySettings, {
        proxySession: sess,
        env: this.latestProxyEnv,
      }).catch(() => undefined);
    }
    return new WebContentsView({ webPreferences: { ...floatingBrowserPreferences } });
  }
  async sync(specs: FloatingBrowserRect[]): Promise<void> {
    const owner = this.options.owner(); if (!owner || owner.isDestroyed()) return;
    const visible = new Set<string>();
    for (const spec of specs.slice(0, 96)) {
      const url = floatingBrowserUrl(spec.url); const rect = spec.bounds;
      if (!floatingId(spec.id) || !url || !rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) || rect.width <= 0 || rect.height <= 0) continue;
      visible.add(spec.id);
      let guest = this.guests.get(spec.id);
      if (!guest) {
        const view = this.create();
        const slot = this.cold.get(spec.id);
        this.cold.delete(spec.id);
        const target = slot?.url ?? url;
        // The main-process caller assembles these specs. Regular floating tabs are stateful.
        const previewUrl = spec.reclaimPolicy === "ephemeral-preview" && hasLocalHtmlPreviewUrlFormat(url) ? url : undefined;
        const created = { view, owner, url: target, title: slot?.title, previewUrl, visibility: new WebGuestVisibility(view) };
        guest = created;
        this.guests.set(spec.id, guest);
        this.install(spec.id, guest); owner.contentView.addChildView(view);
        this.resources.activate("web", spec.id, () => {
          if (this.guests.get(spec.id) !== created || created.visibility.isVisible) return;
          const wc = view.webContents;
          this.cold.set(spec.id, { url: floatingBrowserUrl(wc.getURL()) ?? created.url, title: wc.getTitle() || created.title || "" });
          this.destroy(spec.id, created);
        });
        void view.webContents.loadURL(target).catch(() => this.metadata(spec.id, created, true));
      } else if (guest.owner !== owner) {
        guest.visibility.invalidate();
        if (!guest.owner.isDestroyed()) guest.owner.contentView.removeChildView(guest.view);
        owner.contentView.addChildView(guest.view);
        guest.owner = owner;
      }
      if (guest.previewUrl && (spec.reclaimPolicy !== "ephemeral-preview" || !staysOnPreview(guest.previewUrl, url))) {
        guest.visibility.invalidate();
        guest.previewUrl = undefined;
      }
      const zoom = owner.webContents.getZoomFactor(); const area = owner.getContentBounds();
      const x = Math.max(0, Math.min(area.width, Math.round(rect.x * zoom))); const y = Math.max(0, Math.min(area.height, Math.round(rect.y * zoom)));
      guest.view.setBounds({ x, y, width: Math.max(0, Math.min(area.width - x, Math.round(rect.width * zoom))), height: Math.max(0, Math.min(area.height - y, Math.round(rect.height * zoom))) });
      this.resources.activate("web", spec.id);
      guest.visibility.setVisible(true);
    }
    for (const [id, guest] of this.guests) if (!visible.has(id)) this.hideGuest(id, guest);
  }
  private install(id: string, guest: Guest): void {
    const wc = guest.view.webContents;
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    const navigate = (event: Electron.Event, url: string): void => { if (!floatingBrowserUrl(url)) event.preventDefault(); };
    wc.on("will-navigate", navigate); wc.on("will-redirect", navigate);
    wc.on("will-attach-webview", (event) => event.preventDefault());
    wc.on("select-bluetooth-device", (event, _devices, callback) => { event.preventDefault(); callback(""); });
    const navigated = (url: string): void => {
      if (this.guests.get(id) !== guest) return;
      guest.visibility.invalidate();
      if (guest.previewUrl && !staysOnPreview(guest.previewUrl, url)) guest.previewUrl = undefined;
      this.scheduleReclaim(id, guest);
    };
    wc.on("did-start-navigation", ({ isMainFrame, url }) => { if (isMainFrame) navigated(url); });
    wc.on("did-redirect-navigation", ({ isMainFrame, url }) => { if (isMainFrame) navigated(url); });
    wc.on("did-navigate", (_event, url) => { navigated(url); this.metadata(id, guest); });
    wc.on("did-navigate-in-page", (_event, url, isMainFrame) => {
      if (isMainFrame) navigated(url);
      this.metadata(id, guest);
    });
    wc.on("did-stop-loading", () => this.metadata(id, guest));
    wc.on("did-start-loading", () => this.metadata(id, guest));
    wc.on("page-title-updated", () => this.metadata(id, guest));
    wc.on("did-fail-load", (_event, code) => { if (code !== -3) this.metadata(id, guest, true); });
    wc.on("render-process-gone", () => this.metadata(id, guest, true));
    wc.once("destroyed", () => {
      if (this.guests.get(id) === guest) this.closeTab(id);
    });
    wc.on("focus", () => this.options.emit({ type: "focus", id }));
    wc.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown") return;
      const action = floatingShortcut({ code: input.code, key: input.key, metaKey: input.meta, ctrlKey: input.control, altKey: input.alt, shiftKey: input.shift, isComposing: input.isComposing }, { mac: process.platform === "darwin", inside: true, browser: true });
      if (!action) return;
      event.preventDefault(); if (!input.isAutoRepeat) this.options.emit({ type: "shortcut", id, action });
    });
  }
  private metadata(id: string, guest: Guest, failed = false): void {
    const wc = guest.view.webContents;
    if (this.guests.get(id) !== guest || wc.isDestroyed()) return;
    guest.url = floatingBrowserUrl(wc.getURL()) ?? guest.url;
    this.options.emit({ type: "browser-state", id, url: guest.url, title: wc.getTitle() || guest.title || "", back: wc.navigationHistory.canGoBack(), forward: wc.navigationHistory.canGoForward(), loading: wc.isLoading(), failed });
  }
  async action(id: string, action: string, input?: string): Promise<void> {
    const guest = this.guests.get(id);
    if (!guest) {
      if (this.cold.has(id) && action === "navigate") {
        const url = floatingBrowserUrl(input);
        if (!url) throw new Error("Invalid browser URL");
        this.cold.set(id, { url, title: "" });
      }
      return;
    }
    const wc = guest.view.webContents;
    if (wc.isDestroyed()) return;
    if (action === "navigate") {
      const url = floatingBrowserUrl(input);
      if (!url) throw new Error("Invalid browser URL");
      guest.visibility.invalidate();
      if (guest.previewUrl && !staysOnPreview(guest.previewUrl, url)) guest.previewUrl = undefined;
      guest.url = url;
      await wc.loadURL(url).catch(() => this.metadata(id, guest, true));
      this.scheduleReclaim(id, guest);
    } else if (action === "back" && wc.navigationHistory.canGoBack()) {
      guest.visibility.invalidate();
      wc.navigationHistory.goBack();
    } else if (action === "forward" && wc.navigationHistory.canGoForward()) {
      guest.visibility.invalidate();
      wc.navigationHistory.goForward();
    } else if (action === "reload") {
      guest.visibility.invalidate();
      wc.reload();
    } else if (action === "focus") {
      wc.focus();
    }
  }
  private scheduleReclaim(id: string, guest: Guest): void {
    const { owner, previewUrl } = guest;
    if (!previewUrl || this.guests.get(id) !== guest) return;
    guest.visibility.scheduleReclaim(
      previewUrl,
      () => this.guests.get(id) === guest && guest.previewUrl === previewUrl
        && guest.owner === owner && this.options.owner() === owner && !owner.isDestroyed(),
      () => this.closeTab(id),
    );
  }
  private hideGuest(id: string, guest: Guest): void {
    guest.visibility.setVisible(false);
    this.scheduleReclaim(id, guest);
    if (process.env.MOSHI_DISABLE_WEB_RECLAIM !== "1") this.resources.idle("web", id);
  }
  hide(): void {
    for (const [id, guest] of this.guests) this.hideGuest(id, guest);
  }
  closeTab(id: string): void {
    this.cold.delete(id);
    this.resources.forget("web", id);
    const guest = this.guests.get(id);
    if (guest) this.destroy(id, guest);
  }
  private destroy(id: string, guest: Guest): void {
    guest.visibility.invalidate();
    this.guests.delete(id);
    if (!this.guests.size) this.proxySession = null;
    if (!guest.owner.isDestroyed()) guest.owner.contentView.removeChildView(guest.view);
    if (!guest.view.webContents.isDestroyed()) guest.view.webContents.close({ waitForBeforeUnload: false });
  }
  detach(): void {
    for (const id of [...this.guests.keys()]) this.closeTab(id);
    this.cold.clear();
    this.resources.disposeAll();
  }
}
