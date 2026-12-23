import {
  BrowserWindow,
  WebContentsView,
  session,
  type Session,
  type WebPreferences,
} from "electron";
import {
  browserProfilePartition,
  DEFAULT_BROWSER_PROFILE_ID,
  isValidBrowserProfileId,
  normalizeBrowserProfileId,
  type BrowserBoundingBox,
  type BrowserConsoleLevel,
  type BrowserDiagnosticsSnapshot,
  type BrowserElementCapture,
  type BrowserImportCookiesRequest,
  type BrowserImportCookiesResult,
  type BrowserProfileInfo,
  type BrowserScreenshotResult,
} from "../../shared/browser-agent-loop";
import type { NetworkProxySettings } from "../../shared/network/network-proxy";
import {
  isValidSurfaceId,
  normalizeSurfaceHttpUrl,
  type SurfaceWebSyncItem,
  type SurfaceWorkbenchEvent,
} from "../../shared/surface-workbench";
import {
  applyElectronProxySettings,
  getProxySessionApplicationReadiness,
  type ProxyEnvInput,
} from "../network/proxy-settings";
import { ResourceManager } from "../runtime/resource-manager";
import type { CodeSurfaceReference } from "./EmbeddedCodeServerManager";
import {
  BrowserAgentBridge,
  type SurfaceBrowserController,
  type SurfaceBrowserTabInfo,
} from "./BrowserAgentBridge";

const surfaceWebPreferences: WebPreferences = {
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  nodeIntegrationInSubFrames: false,
  nodeIntegrationInWorker: false,
  webviewTag: false,
  webSecurity: true,
  allowRunningInsecureContent: false,
  navigateOnDragDrop: false,
  safeDialogs: true,
};

export const hiddenPreviewReclaimMs = 30_000;

/** LocalHtmlPreviewServer issues a loopback URL with a token and a per-preview lease ID. */
export function hasLocalHtmlPreviewUrlFormat(url: string): boolean {
  return /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/[^/?#]+\.html?$/iu.test(url);
}

function isPreviewAssetUrl(url: string): boolean {
  return /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\//iu.test(url);
}

export function staysOnPreview(previewUrl: string, url: string): boolean {
  return url.split("#", 1)[0] === previewUrl;
}

function isWithinPreviewLease(url: string, preview: URL): boolean {
  try {
    const target = new URL(url);
    const leasePath = `${preview.pathname.split("/", 3).join("/")}/`;
    return target.protocol === "http:" && target.origin === preview.origin && target.pathname.startsWith(leasePath);
  } catch {
    return false;
  }
}

export class WebGuestVisibility {
  private visible?: boolean;
  private visibilityGeneration = 0;
  private reclaimTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly view: WebContentsView) {}

  get isVisible(): boolean {
    return this.visible === true;
  }

  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.invalidate();
    this.visible = visible;
    if (!visible) this.view.webContents.setBackgroundThrottling(true);
    this.view.setVisible(visible);
  }

  invalidate(): void {
    this.visibilityGeneration += 1;
    clearTimeout(this.reclaimTimer);
    this.reclaimTimer = undefined;
  }

  scheduleReclaim(previewUrl: string, isCurrentOwner: () => boolean, reclaim: () => void): void {
    if (process.env.MOSHI_DISABLE_WEB_RECLAIM === "1") return;
    if (this.visible !== false || this.reclaimTimer) return;
    const generation = this.visibilityGeneration;
    this.reclaimTimer = setTimeout(() => {
      if (generation !== this.visibilityGeneration) return;
      this.reclaimTimer = undefined;
      const wc = this.view.webContents;
      if (this.visible === false && isCurrentOwner() && !wc.isDestroyed() && staysOnPreview(previewUrl, wc.getURL())) reclaim();
    }, hiddenPreviewReclaimMs);
    this.reclaimTimer.unref?.();
  }
}

export interface SurfaceWebTabSummary {
  id: string;
  url: string;
  title: string;
  loading: boolean;
  visible: boolean;
  poppedOut: boolean;
  isPreview: boolean;
}

export interface SurfaceWebDiagnostics {
  available: boolean;
  id?: string;
  url?: string;
  title?: string;
  loading?: boolean;
  canGoBack?: boolean;
  canGoForward?: boolean;
  consoleMessages: Array<{
    level: string;
    message: string;
    sourceId?: string;
    lineNumber?: number;
    timestamp: string;
  }>;
  networkErrors?: BrowserDiagnosticsSnapshot["networkErrors"];
  failedLoads: Array<{
    url: string;
    errorCode: number;
    errorDescription: string;
    timestamp: string;
  }>;
  message?: string;
}

export interface WebReclaimOptions {
  idleTimeoutMs?: number;
  maxHiddenViews?: number;
}

export function webResources(options: WebReclaimOptions): ResourceManager {
  return new ResourceManager({ web: { idleTimeoutMs: options.idleTimeoutMs ?? 300_000, maxWarm: options.maxHiddenViews ?? 4 } });
}

interface SurfaceGuest {
  code?: CodeSurfaceReference;
  title?: string;
  kind: SurfaceWebSyncItem["kind"];
  id: string;
  view: WebContentsView;
  owner: BrowserWindow;
  url: string;
  profileId: string;
  visibility: WebGuestVisibility;
  previewUrl?: string;
  preserveState?: boolean;
  popoutWindow?: BrowserWindow;
  failedLoads: SurfaceWebDiagnostics["failedLoads"];
}

export class SurfaceWebHost {
  private readonly resources: ResourceManager;
  private readonly cold = new Map<string, Pick<SurfaceGuest, "url" | "profileId" | "previewUrl" | "kind" | "code"> & { title: string }>();
  private readonly guests = new Map<string, SurfaceGuest>();
  private readonly previewUrls = new Map<string, string>();
  private readonly interactiveSessions = new Map<string, Session>();
  readonly bridge: BrowserAgentBridge;
  private latestProxySettings: NetworkProxySettings;
  private latestProxyEnv: ProxyEnvInput | undefined;

  constructor(
    private readonly options: WebReclaimOptions & {
      bindCodeSurface?(url: string): CodeSurfaceReference | undefined;
      owner(): BrowserWindow | null;
      emit(event: SurfaceWorkbenchEvent): void;
      initialProxySettings?: NetworkProxySettings;
      resolveProxyEnv?: ProxyEnvInput;
    },
  ) {
    this.resources = webResources(options);
    this.latestProxySettings = options.initialProxySettings ?? {};
    this.latestProxyEnv = options.resolveProxyEnv;
    this.bridge = new BrowserAgentBridge(options.emit);
  }

  getProxySession(): Session | null {
    return this.interactiveSessions.values().next().value ?? null;
  }

  async setProxy(settings: NetworkProxySettings, env?: ProxyEnvInput): Promise<void> {
    this.latestProxySettings = settings;
    if (env !== undefined) this.latestProxyEnv = env;
    await Promise.all([...this.interactiveSessions.values()].map((proxySession) => applyElectronProxySettings(settings, {
      proxySession,
      env: this.latestProxyEnv,
    })));
  }

  private createView(_id: string, previewUrl?: string, profileId = DEFAULT_BROWSER_PROFILE_ID): WebContentsView {
    if (previewUrl) {
      const url = new URL(previewUrl);
      const partition = `moshi-html-preview-${url.port}-${url.pathname.split("/")[2]}`;
      const sess = session.fromPartition(partition, { cache: false });
      sess.setPermissionCheckHandler(() => false);
      sess.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
      sess.webRequest.onBeforeRequest(({ url: target }, callback) => {
        const allowed = isWithinPreviewLease(target, url) || /^(blob:|data:)/u.test(target);
        callback(allowed ? {} : { cancel: true });
      });
      this.bridge.attachSession(sess);
      const view = new WebContentsView({ webPreferences: { ...surfaceWebPreferences, partition } });
      view.webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
      return view;
    }
    const normalizedProfile = normalizeBrowserProfileId(profileId);
    const partition = browserProfilePartition(normalizedProfile);
    this.bridge.registerProfile(normalizedProfile);
    if (!this.interactiveSessions.has(partition)) {
      const sess = session.fromPartition(partition);
      this.interactiveSessions.set(partition, sess);
      sess.setPermissionCheckHandler((_contents, permission) => permission === "clipboard-sanitized-write");
      sess.setPermissionRequestHandler((_contents, permission, callback) => {
        callback(permission === "clipboard-sanitized-write");
      });
      sess.webRequest.onBeforeRequest((details, callback) => {
        const url = details.url;
        if (isPreviewAssetUrl(url) || (!normalizeSurfaceHttpUrl(url) && !/^(blob:|data:|wss?:|vscode-remote-resource:)/u.test(url))) {
          callback({ cancel: true });
          return;
        }
        const readiness = getProxySessionApplicationReadiness(sess);
        const answer = (ready: boolean): void => callback(ready ? {} : { cancel: true });
        if (typeof readiness === "boolean") answer(readiness);
        else void readiness.then(answer);
      });
      this.bridge.attachSession(sess);
      void applyElectronProxySettings(this.latestProxySettings, {
        proxySession: sess,
        env: this.latestProxyEnv,
      }).catch(() => undefined);
    }
    return new WebContentsView({ webPreferences: { ...surfaceWebPreferences, partition } });
  }

  async sync(specs: SurfaceWebSyncItem[]): Promise<void> {
    const owner = this.options.owner();
    if (!owner || owner.isDestroyed()) return;
    const visible = new Set<string>();

    for (const spec of specs.slice(0, 24)) {
      const url = normalizeSurfaceHttpUrl(spec.url);
      const rect = spec.bounds;
      if (
        !isValidSurfaceId(spec.id) ||
        !url ||
        !rect ||
        ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) ||
        rect.width <= 0 ||
        rect.height <= 0 ||
        (spec.profileId !== undefined && spec.profileId !== "" && !isValidBrowserProfileId(spec.profileId))
      ) {
        continue;
      }
      const profileId = spec.profileId ? normalizeBrowserProfileId(spec.profileId) : DEFAULT_BROWSER_PROFILE_ID;
      visible.add(spec.id);
      let guest = this.guests.get(spec.id);
      if (!guest) {
        const saved = this.cold.get(spec.id);
        const slot = saved?.kind === spec.kind && saved.profileId === profileId ? saved : undefined;
        const previewUrl = this.previewUrls.get(spec.id) ?? slot?.previewUrl ?? (isPreviewAssetUrl(url) ? url : undefined);
        const target = slot?.url ?? previewUrl ?? url;
        const view = this.createView(spec.id, previewUrl, profileId);
        guest = {
          id: spec.id,
          view,
          owner,
          url: target,
          title: slot?.title,
          kind: spec.kind,
          code: slot?.code ?? (spec.kind === "code" ? this.options.bindCodeSurface?.(target) : undefined),
          profileId,
          previewUrl,
          visibility: new WebGuestVisibility(view),
          failedLoads: [],
        };
        this.cold.delete(spec.id);
        this.guests.set(spec.id, guest);
        this.install(guest);
        owner.contentView.addChildView(view);
        const created = guest;
        this.resources.activate("web", spec.id, () => this.reclaim(created));
        if (slot?.code) this.restoreCode(created, slot.code);
        else void view.webContents.loadURL(target).catch(() => {
          if (created.view === view) this.emitMetadata(created, true);
        });
      } else if (!guest.visibility.isVisible && guest.code?.needsRestore?.(guest.url)) {
        // A server may expire before its guest when timeouts are customized.
        this.restoreCode(guest, guest.code);
      } else if (!guest.previewUrl && guest.profileId !== profileId) {
        this.replaceView(guest, undefined, profileId);
        const swapped = guest.view;
        void swapped.webContents.loadURL(guest.url).catch(() => {
          if (guest && guest.view === swapped) this.emitMetadata(guest, true);
        });
      }
      this.resources.activate("web", spec.id);
      guest.code?.show();
      guest.preserveState = spec.kind === "code" || spec.reclaimPolicy === "stateful-interactive";
      // Popped-out window owns this view's bounds.
      if (guest.popoutWindow && !guest.popoutWindow.isDestroyed()) continue;
      if (guest.owner !== owner) {
        guest.visibility.invalidate();
        try { guest.owner.contentView.removeChildView(guest.view); } catch { /* ignore */ }
        guest.owner = owner;
        owner.contentView.addChildView(guest.view);
      }

      const zoom = owner.webContents.getZoomFactor();
      const area = owner.getContentBounds();
      const x = Math.max(0, Math.min(area.width, Math.round(rect.x * zoom)));
      const y = Math.max(0, Math.min(area.height, Math.round(rect.y * zoom)));
      const width = Math.max(0, Math.min(area.width - x, Math.round(rect.width * zoom)));
      const height = Math.max(0, Math.min(area.height - y, Math.round(rect.height * zoom)));
      guest.view.setBounds({ x, y, width, height });
      guest.visibility.setVisible(true);
    }

    for (const [id, guest] of this.guests) {
      if (guest.popoutWindow && !guest.popoutWindow.isDestroyed()) continue;
      if (!visible.has(id)) this.hide(guest);
    }
  }

  private restoreCode(guest: SurfaceGuest, code: CodeSurfaceReference): void {
    const { id, url, view } = guest;
    void code.restore().then((address) => {
      if (this.guests.get(id) !== guest || guest.view !== view || guest.url !== url || guest.code !== code) return;
      guest.url = address;
      return view.webContents.loadURL(address);
    }).catch(() => {
      if (guest.view === view) this.emitMetadata(guest, true);
    });
  }

  private bindNavigation(guest: SurfaceGuest, address: string): void {
    if (guest.kind !== "code" || !normalizeSurfaceHttpUrl(address)) return;
    guest.code?.hide();
    guest.code = this.options.bindCodeSurface?.(address);
    if (guest.visibility.isVisible) guest.code?.show();
  }

  async action(id: string, action: string, inputUrl?: string): Promise<void> {
    const guest = this.guests.get(id);
    if (action === "navigate" || action === "navigate-preview") {
      const url = normalizeSurfaceHttpUrl(inputUrl);
      const previewUrl = url && isPreviewAssetUrl(url) ? url : undefined;
      if (!url || (action === "navigate-preview" && (!isValidSurfaceId(id) || !hasLocalHtmlPreviewUrlFormat(url)))) {
        if (guest || action === "navigate-preview") throw new Error("Invalid URL");
        return;
      }
      // The trusted HTML-preview creation path declares the exact URL before the first geometry sync.
      if (action === "navigate-preview" && previewUrl) this.previewUrls.set(id, previewUrl);
      else this.previewUrls.delete(id);
      if (!guest || guest.view.webContents.isDestroyed()) {
        const slot = this.cold.get(id);
        if (slot) this.cold.set(id, { ...slot, url, previewUrl, title: "",
          code: slot.kind === "code" ? this.options.bindCodeSurface?.(url) : undefined });
        return;
      }
      guest.visibility.invalidate();
      if (guest.previewUrl !== previewUrl) this.replaceView(guest, previewUrl);
      this.bindNavigation(guest, url);
      guest.url = url;
      const view = guest.view;
      await view.webContents.loadURL(url).catch(() => {
        if (guest.view === view) this.emitMetadata(guest, true);
      });
      this.scheduleReclaim(guest);
      return;
    }
    if (!guest) return;
    const wc = guest.view.webContents;
    if (wc.isDestroyed()) return;
    if (action === "back" && wc.navigationHistory.canGoBack()) {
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

  private replaceView(guest: SurfaceGuest, previewUrl?: string, profileId = guest.profileId): void {
    const previous = guest.view;
    this.bridge.detachWebContents(previous.webContents);
    const previousPartition = !guest.previewUrl ? browserProfilePartition(guest.profileId) : undefined;
    const view = this.createView(guest.id, previewUrl, profileId);
    if (previousPartition && (previewUrl || browserProfilePartition(profileId) !== previousPartition)) {
      const stillInUse = [...this.guests.values()].some((other) => other.id !== guest.id && !other.previewUrl && browserProfilePartition(other.profileId) === previousPartition);
      if (!stillInUse) this.interactiveSessions.delete(previousPartition);
    }
    const visible = guest.visibility.isVisible;
    guest.view = view;
    guest.previewUrl = previewUrl;
    guest.profileId = profileId;
    guest.visibility = new WebGuestVisibility(view);
    this.install(guest);
    view.setBounds(previous.getBounds());
    guest.visibility.setVisible(visible);
    guest.owner.contentView.removeChildView(previous);
    guest.owner.contentView.addChildView(view);
    previous.webContents.close({ waitForBeforeUnload: false });
  }

  popout(id: string, title?: string): boolean {
    const guest = this.guests.get(id);
    if (!guest || guest.view.webContents.isDestroyed()) return false;
    if (guest.popoutWindow && !guest.popoutWindow.isDestroyed()) {
      guest.popoutWindow.focus();
      return true;
    }

    guest.visibility.invalidate();
    try { guest.owner.contentView.removeChildView(guest.view); } catch { /* ignore */ }

    this.resources.activate("web", id);
    guest.code?.show();
    const popup = new BrowserWindow({
      width: 1080,
      height: 760,
      minWidth: 500,
      minHeight: 380,
      title: title?.trim() || "ELO Surface",
      backgroundColor: "#1b1b1d",
      autoHideMenuBar: true,
    });
    guest.popoutWindow = popup;
    guest.owner = popup;
    popup.contentView.addChildView(guest.view);

    const fitPopup = (): void => {
      if (guest.popoutWindow !== popup || popup.isDestroyed() || guest.view.webContents.isDestroyed()) return;
      const bounds = popup.getContentBounds();
      guest.view.setBounds({ x: 0, y: 0, width: bounds.width, height: bounds.height });
      guest.visibility.setVisible(true);
    };
    fitPopup();
    popup.on("resize", fitPopup);
    popup.on("closed", () => {
      if (this.guests.get(id) !== guest || guest.popoutWindow !== popup) return;
      guest.popoutWindow = undefined;
      this.restoreDockedGuest(guest);
      this.options.emit({ type: "popout-changed", id, poppedOut: false });
    });

    this.options.emit({ type: "popout-changed", id, poppedOut: true });
    return true;
  }

  dock(id: string): void {
    const guest = this.guests.get(id);
    if (!guest?.popoutWindow) return;
    const popup = guest.popoutWindow;
    guest.popoutWindow = undefined;
    try { popup.contentView.removeChildView(guest.view); } catch { /* ignore */ }
    if (!popup.isDestroyed()) popup.close();
    this.restoreDockedGuest(guest);
    this.options.emit({ type: "popout-changed", id, poppedOut: false });
  }

  private restoreDockedGuest(guest: SurfaceGuest): void {
    guest.visibility.invalidate();
    const owner = this.options.owner();
    if (owner && !owner.isDestroyed() && !guest.view.webContents.isDestroyed()) {
      guest.owner = owner;
      try { owner.contentView.addChildView(guest.view); } catch { /* ignore */ }
      this.hide(guest);
    }
  }

  private hide(guest: SurfaceGuest): void {
    guest.visibility.setVisible(false);
    guest.code?.hide();
    this.scheduleReclaim(guest);
    if (process.env.MOSHI_DISABLE_WEB_RECLAIM !== "1") this.resources.idle("web", guest.id);
  }

  private reclaim(guest: SurfaceGuest): void {
    if (this.guests.get(guest.id) !== guest || guest.visibility.isVisible || guest.popoutWindow) return;
    const { id, profileId, kind, previewUrl, code } = guest;
    const wc = guest.view.webContents;
    this.cold.set(id, {
      url: normalizeSurfaceHttpUrl(wc.getURL()) ?? guest.url,
      title: wc.getTitle() || guest.title || "", profileId, kind, previewUrl, code,
    });
    this.destroy(guest);
  }

  private scheduleReclaim(guest: SurfaceGuest): void {
    const { id, owner, previewUrl } = guest;
    if (!previewUrl || this.previewUrls.get(id) !== previewUrl || guest.preserveState || guest.popoutWindow || this.guests.get(id) !== guest) return;
    guest.visibility.scheduleReclaim(
      previewUrl,
      () => this.guests.get(id) === guest && this.previewUrls.get(id) === previewUrl && !guest.preserveState
        && !guest.popoutWindow && guest.owner === owner && this.options.owner() === owner && !owner.isDestroyed(),
      () => this.destroy(guest),
    );
  }

  close(id: string): void {
    this.previewUrls.delete(id);
    this.cold.delete(id);
    this.resources.forget("web", id);
    const guest = this.guests.get(id);
    if (guest) this.destroy(guest);
  }

  private destroy(guest: SurfaceGuest): void {
    guest.code?.hide();
    if (!this.cold.has(guest.id)) this.resources.forget("web", guest.id);
    guest.visibility.invalidate();
    this.guests.delete(guest.id);
    this.bridge.detachTab(guest.id, guest.view.webContents);
    if (!guest.previewUrl) {
      const partition = browserProfilePartition(guest.profileId);
      const stillInUse = [...this.guests.values()].some((other) => !other.previewUrl && browserProfilePartition(other.profileId) === partition);
      if (!stillInUse) this.interactiveSessions.delete(partition);
    }
    if (guest.popoutWindow && !guest.popoutWindow.isDestroyed()) {
      const popup = guest.popoutWindow;
      guest.popoutWindow = undefined;
      try { popup.contentView.removeChildView(guest.view); } catch { /* ignore */ }
      popup.close();
    } else if (!guest.owner.isDestroyed()) {
      try { guest.owner.contentView.removeChildView(guest.view); } catch { /* ignore */ }
    }
    if (!guest.view.webContents.isDestroyed()) {
      guest.view.webContents.close({ waitForBeforeUnload: false });
    }
  }

  detach(): void {
    this.previewUrls.clear();
    this.cold.clear();
    for (const id of [...this.guests.keys()]) {
      this.close(id);
    }
    this.resources.disposeAll();
    this.bridge.dispose();
  }

  listTabs(): SurfaceBrowserTabInfo[] {
    const tabs: SurfaceBrowserTabInfo[] = [];
    for (const guest of this.guests.values()) {
      const wc = guest.view.webContents;
      if (wc.isDestroyed()) continue;
      const counts = this.bridge.getDiagnosticsCounts(guest.id);
      tabs.push({
        id: guest.id,
        url: normalizeSurfaceHttpUrl(wc.getURL()) ?? guest.url,
        title: wc.getTitle() || guest.title || "",
        loading: wc.isLoading(),
        profileId: guest.profileId,
        isPreview: Boolean(guest.previewUrl),
        consoleErrorCount: counts.consoleErrorCount,
        networkErrorCount: counts.networkErrorCount,
      });
    }
    for (const [id, slot] of this.cold) {
      tabs.push({ id, url: slot.url, title: slot.title, loading: false, profileId: slot.profileId,
        isPreview: Boolean(slot.previewUrl), consoleErrorCount: 0, networkErrorCount: 0 });
    }
    return tabs;
  }

  resolveTabId(id?: string): string | null {
    if (id) {
      const guest = this.guests.get(id);
      return guest && !guest.view.webContents.isDestroyed() ? guest.id : null;
    }
    let fallback: string | null = null;
    for (const guest of this.guests.values()) {
      if (guest.view.webContents.isDestroyed()) continue;
      if (guest.visibility.isVisible && !guest.previewUrl) return guest.id;
      if (guest.visibility.isVisible && !fallback) fallback = guest.id;
      if (!fallback) fallback = guest.id;
    }
    return fallback;
  }

  captureScreenshot(id?: string, rect?: BrowserBoundingBox): Promise<BrowserScreenshotResult> {
    const resolved = this.resolveTabId(id);
    if (!resolved) {
      return Promise.reject(new Error(id ? `Browser tab not found: ${id}` : "No open browser tab"));
    }
    return this.bridge.captureScreenshot(resolved, rect);
  }

  setInspectMode(id: string, enabled: boolean): Promise<{ enabled: boolean }> {
    return this.bridge.setInspectMode(id, enabled);
  }

  toggleDevTools(id: string): { open: boolean } {
    return this.bridge.toggleDevTools(id);
  }

  getDiagnostics(
    id?: string,
    options?: { levels?: BrowserConsoleLevel[]; limit?: number },
  ): BrowserDiagnosticsSnapshot | null {
    const resolved = this.resolveTabId(id);
    if (!resolved) return null;
    return this.bridge.getDiagnostics(resolved, options);
  }

  clearDiagnostics(id: string): void {
    this.bridge.clearDiagnostics(id);
  }

  listProfiles(): BrowserProfileInfo[] {
    return this.bridge.listProfiles();
  }

  importCookies(request: BrowserImportCookiesRequest): Promise<BrowserImportCookiesResult> {
    return this.bridge.importCookies(request);
  }

  clearProfileCookies(profileId?: string): Promise<{ cleared: number }> {
    return this.bridge.clearProfileCookies(profileId);
  }

  getLastCapture(id?: string): BrowserElementCapture | null {
    return this.bridge.getLastCapture(id);
  }

  createBrowserController(): SurfaceBrowserController {
    return {
      listTabs: () => this.listTabs(),
      openUrl: async (url, options) => {
        const normalized = normalizeSurfaceHttpUrl(url);
        if (!normalized) throw new Error("Invalid URL: only http:// and https:// are supported");
        const targetId = this.resolveTabId(options?.id);
        if (!targetId) {
          throw new Error("No open workbench browser tab. Open a Browser tab in the right workbench first.");
        }
        await this.action(targetId, "navigate", normalized);
        return { id: targetId, url: normalized };
      },
      navigate: async (id, url) => {
        const normalized = normalizeSurfaceHttpUrl(url);
        if (!normalized) throw new Error("Invalid URL: only http:// and https:// are supported");
        const targetId = this.resolveTabId(id);
        if (!targetId) throw new Error(`Browser tab not found: ${id}`);
        await this.action(targetId, "navigate", normalized);
        return { id: targetId, url: normalized };
      },
      getDiagnostics: (id, options) => this.getDiagnostics(id, options),
      captureScreenshot: (id, rect) => this.captureScreenshot(id, rect),
      getLastCapture: (id) => this.getLastCapture(id),
      setInspectMode: (id, enabled) => this.setInspectMode(id, enabled),
    };
  }

  listTabSummaries(): SurfaceWebTabSummary[] {
    const tabs: SurfaceWebTabSummary[] = [];
    for (const guest of this.guests.values()) {
      const wc = guest.view.webContents;
      if (wc.isDestroyed()) continue;
      tabs.push({
        id: guest.id,
        url: normalizeSurfaceHttpUrl(wc.getURL()) ?? guest.url,
        title: wc.getTitle() || guest.title || "",
        loading: wc.isLoading(),
        visible: guest.visibility.isVisible,
        poppedOut: Boolean(guest.popoutWindow && !guest.popoutWindow.isDestroyed()),
        isPreview: Boolean(guest.previewUrl),
      });
    }
    for (const [id, slot] of this.cold) {
      tabs.push({ id, url: slot.url, title: slot.title, loading: false, visible: false, poppedOut: false, isPreview: Boolean(slot.previewUrl) });
    }
    return tabs;
  }

  private resolveGuest(id?: string): SurfaceGuest | undefined {
    if (id) {
      const exact = this.guests.get(id);
      return exact && !exact.view.webContents.isDestroyed() ? exact : undefined;
    }
    let firstAlive: SurfaceGuest | undefined;
    for (const guest of this.guests.values()) {
      if (guest.view.webContents.isDestroyed()) continue;
      if (guest.visibility.isVisible) return guest;
      firstAlive ??= guest;
    }
    return firstAlive;
  }

  async openUrl(inputUrl: string, id?: string): Promise<{ available: boolean; id?: string; url: string; message?: string }> {
    const url = normalizeSurfaceHttpUrl(inputUrl);
    if (!url) throw new Error("Invalid browser URL: only http:// and https:// URLs are allowed.");
    const guest = this.resolveGuest(id);
    if (!guest) {
      return {
        available: false,
        url,
        message: "No open embedded browser tab in ELO desktop. Open a Web Surface tab in the workbench first.",
      };
    }
    await this.action(guest.id, "navigate", url);
    return { available: true, id: guest.id, url };
  }

  async captureDesktopScreenshot(id?: string): Promise<{
    available: boolean;
    id?: string;
    url?: string;
    title?: string;
    mimeType?: string;
    dataUrl?: string;
    width?: number;
    height?: number;
    message?: string;
  }> {
    const guest = this.resolveGuest(id);
    if (!guest) {
      return { available: false, message: "No open embedded browser tab in ELO desktop." };
    }
    const wc = guest.view.webContents;
    const shot = await this.bridge.captureScreenshot(guest.id);
    return {
      available: true,
      id: guest.id,
      url: shot.url || normalizeSurfaceHttpUrl(wc.getURL()) || guest.url,
      title: wc.getTitle() || guest.title || "",
      mimeType: "image/png",
      dataUrl: shot.dataUrl,
      width: shot.width,
      height: shot.height,
    };
  }

  async inspectTab(id?: string): Promise<Record<string, unknown>> {
    const guest = this.resolveGuest(id);
    if (!guest) {
      return { available: false, message: "No open embedded browser tab in ELO desktop." };
    }
    const wc = guest.view.webContents;
    let domSummary: unknown;
    try {
      domSummary = await wc.executeJavaScript(
        `(() => ({
          title: document.title,
          url: location.href,
          readyState: document.readyState,
          viewport: { width: window.innerWidth, height: window.innerHeight },
          headings: Array.from(document.querySelectorAll("h1,h2,h3")).slice(0, 20).map((el) => ({
            tag: el.tagName.toLowerCase(),
            text: (el.textContent || "").trim().slice(0, 120),
          })),
          linksCount: document.querySelectorAll("a[href]").length,
          formsCount: document.querySelectorAll("form").length,
          buttonsCount: document.querySelectorAll("button,[role=button]").length,
        }))()`,
        true,
      );
    } catch {
      domSummary = undefined;
    }
    const lastCapture = this.bridge.getLastCapture(guest.id);
    return {
      available: true,
      id: guest.id,
      url: normalizeSurfaceHttpUrl(wc.getURL()) ?? guest.url,
      title: wc.getTitle() || guest.title || "",
      loading: wc.isLoading(),
      ...(domSummary ? { dom: domSummary } : {}),
      ...(lastCapture ? { lastCapture } : {}),
    };
  }

  getDesktopDiagnostics(id?: string): SurfaceWebDiagnostics {
    const guest = this.resolveGuest(id);
    if (!guest) {
      return {
        available: false,
        consoleMessages: [],
        networkErrors: [],
        failedLoads: [],
        message: "No open embedded browser tab in ELO desktop.",
      };
    }
    const wc = guest.view.webContents;
    const snap = this.bridge.getDiagnostics(guest.id);
    return {
      available: true,
      id: guest.id,
      url: normalizeSurfaceHttpUrl(wc.getURL()) ?? guest.url,
      title: wc.getTitle() || guest.title || "",
      loading: wc.isLoading(),
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
      consoleMessages: (snap?.consoleEntries ?? []).map((entry) => ({
        level: entry.level,
        message: entry.message,
        ...(entry.sourceId ? { sourceId: entry.sourceId } : {}),
        ...(entry.lineNumber !== undefined ? { lineNumber: entry.lineNumber } : {}),
        timestamp: new Date(entry.timestamp).toISOString(),
      })),
      networkErrors: snap?.networkErrors ?? [],
      failedLoads: [...guest.failedLoads],
    };
  }

  private install(guest: SurfaceGuest): void {
    const { id } = guest;
    const wc = guest.view.webContents;
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    const guard = (event: Electron.Event, url: string): void => {
      const allowed = guest.previewUrl
        ? isWithinPreviewLease(url, new URL(guest.previewUrl))
        : normalizeSurfaceHttpUrl(url) && !isPreviewAssetUrl(url);
      if (!allowed) event.preventDefault();
    };
    wc.on("will-navigate", guard);
    wc.on("will-redirect", guard);
    wc.on("will-attach-webview", (event) => event.preventDefault());
    const isCurrent = (): boolean => this.guests.get(id) === guest && guest.view.webContents === wc;
    const navigated = (url?: string): void => {
      if (!isCurrent()) return;
      guest.visibility.invalidate();
      if (url && guest.previewUrl && !staysOnPreview(guest.previewUrl, url)) this.previewUrls.delete(id);
      this.scheduleReclaim(guest);
    };
    const report = (failed = false): void => { if (isCurrent()) this.emitMetadata(guest, failed); };
    wc.on("did-start-navigation", ({ isMainFrame, url }) => { if (isMainFrame) navigated(url); });
    wc.on("did-redirect-navigation", ({ isMainFrame, url }) => { if (isMainFrame) navigated(url); });
    wc.on("did-navigate", (_event, url) => {
      if (isCurrent()) this.bindNavigation(guest, url);
      navigated(url);
      report();
    });
    wc.on("did-navigate-in-page", (_event, url, isMainFrame) => {
      if (isMainFrame) navigated(url);
      report();
    });
    wc.on("did-start-loading", () => report());
    wc.on("did-stop-loading", () => report());
    wc.on("page-title-updated", () => report());
    wc.on("did-fail-load", (_event, code, errorDescription, validatedURL) => {
      if (code !== -3) {
        guest.failedLoads.push({
          url: validatedURL || guest.url,
          errorCode: code,
          errorDescription: String(errorDescription ?? ""),
          timestamp: new Date().toISOString(),
        });
        if (guest.failedLoads.length > 20) guest.failedLoads.shift();
        report(true);
      }
    });
    wc.on("render-process-gone", () => report(true));
    wc.once("destroyed", () => {
      if (isCurrent()) this.destroy(guest);
    });
    this.bridge.attachGuest(id, wc, () => guest.url);
  }

  private emitMetadata(guest: SurfaceGuest, failed = false): void {
    const { id } = guest;
    const wc = guest.view.webContents;
    if (this.guests.get(id) !== guest || wc.isDestroyed()) return;
    guest.url = normalizeSurfaceHttpUrl(wc.getURL()) ?? guest.url;
    this.options.emit({
      type: "web-state",
      id,
      url: guest.url,
      title: wc.getTitle() || guest.title || "",
      back: wc.navigationHistory.canGoBack(),
      forward: wc.navigationHistory.canGoForward(),
      loading: wc.isLoading(),
      failed,
    });
  }
}
