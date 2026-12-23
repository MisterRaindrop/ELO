import { createHash, randomUUID } from "node:crypto";
import type { NetworkProxySettings } from "../../shared/network/network-proxy";
import { CoreRpcError, type ShellBrowserRequestParams } from "./core-launcher";

export const EPHEMERAL_PREVIEW_PARTITION_PREFIX = "elo-preview-ephemeral:";
export const PERSISTENT_SURFACE_PARTITION_PREFIX = "persist:elo-surface-";
export const PERSISTENT_FLOATING_PARTITION = "persist:elo-floating-browser-v1";

export type WebHostTrustZone = "preview-ephemeral" | "surface-persistent" | "floating-persistent" | "plugin-frame";

export interface WebBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WebPreferencesSpec {
  partition: string;
  sandbox: true;
  contextIsolation: true;
  nodeIntegration: false;
  nodeIntegrationInSubFrames: false;
  nodeIntegrationInWorker: false;
  webviewTag: false;
  webSecurity: true;
  allowRunningInsecureContent: false;
  navigateOnDragDrop: false;
  safeDialogs: true;
}

export const HARDENED_WEB_PREFERENCES: Omit<WebPreferencesSpec, "partition"> = {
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

export interface WebSessionLike {
  setPermissionCheckHandler(handler: (webContents: unknown, permission: string) => boolean): void;
  setPermissionRequestHandler(
    handler: (webContents: unknown, permission: string, callback: (allowed: boolean) => void) => void,
  ): void;
  setDevicePermissionHandler?(handler: () => boolean): void;
  on?(event: "will-download", listener: (event: { preventDefault(): void }) => void): void;
  clearStorageData?(options?: Record<string, unknown>): Promise<void> | void;
  webRequest: {
    onBeforeRequest(
      listener: (details: { url: string }, callback: (response: { cancel?: boolean }) => void) => void,
    ): void;
  };
}

export interface WebContentsLike {
  isDestroyed(): boolean;
  loadURL(url: string): Promise<void>;
  getURL(): string;
  getTitle(): string;
  isLoading(): boolean;
  reload(): void;
  focus(): void;
  close(opts?: { waitForBeforeUnload?: boolean }): void;
  setWindowOpenHandler(handler: () => { action: "deny" }): void;
  setWebRTCIPHandlingPolicy(policy: "disable_non_proxied_udp"): void;
  capturePage?(): Promise<{ toDataURL(): string } | string>;
  executeJavaScript?(code: string, userGesture?: boolean): Promise<unknown>;
  navigationHistory: {
    canGoBack(): boolean;
    canGoForward(): boolean;
    goBack(): void;
    goForward(): void;
  };
  on(event: string, listener: (...args: any[]) => void): void;
  once(event: string, listener: (...args: any[]) => void): void;
}

export interface WebViewLike {
  readonly webContents: WebContentsLike;
  readonly partition: string;
  setBounds(bounds: WebBounds): void;
  getBounds(): WebBounds;
  setVisible(visible: boolean): void;
}

export interface WebOwnerWindowLike {
  isDestroyed(): boolean;
  getContentBounds(): { width: number; height: number };
  webContents: {
    getZoomFactor(): number;
  };
  contentView: {
    addChildView(view: WebViewLike): void;
    removeChildView(view: WebViewLike): void;
  };
}

export interface PluginFrameHostLike {
  prepare(pluginKey: string): Promise<{ frameKey: string; partition: string }>;
  installAttachGate(host: unknown): void;
  closeGuests(pluginKey: string): void;
  dispose(): void;
}

export interface WebHostRuntimeDeps {
  fromPartition(partition: string, options?: { cache?: boolean }): WebSessionLike;
  createWebView(preferences: WebPreferencesSpec): WebViewLike;
  applyProxy?(session: WebSessionLike, settings: NetworkProxySettings): Promise<void>;
  getProxyReadiness?(session: WebSessionLike): boolean | Promise<boolean>;
}

/**
 * LocalHtmlPreviewServer issues loopback lease URLs of the form:
 * `http://127.0.0.1:<port>/<64-hex-token>/<uuid>/<asset>`
 */
export function isWorkspaceHtmlPreviewUrl(url: string): boolean {
  return /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\//iu.test(url);
}

export function isWithinPreviewLease(targetUrl: string, previewUrl: string): boolean {
  try {
    const preview = new URL(previewUrl);
    const target = new URL(targetUrl);
    const leasePrefix = `${preview.pathname.split("/", 3).join("/")}/`;
    return (
      target.protocol === "http:" &&
      target.origin === preview.origin &&
      target.pathname.startsWith(leasePrefix)
    );
  } catch {
    return false;
  }
}

export function normalizeHttpUrl(input: string | undefined): string | null {
  if (!input || typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Generates an ephemeral, non-persistent session partition dedicated to one untrusted HTML preview.
 * Includes a fresh `randomUUID()` nonce on every call and NEVER uses the `persist:` prefix so
 * cookies, localStorage, IndexedDB, and HTTP cache are never written to disk, reused across
 * reopens of the same preview URL, or shared with persistent browsing / embedded-editor sessions.
 */
export function createEphemeralPreviewPartition(previewId: string): string {
  const nonce = randomUUID();
  const digest = createHash("sha256").update(`${previewId}:${nonce}`, "utf8").digest("hex").slice(0, 24);
  return `${EPHEMERAL_PREVIEW_PARTITION_PREFIX}${digest}-${nonce}`;
}

export function createPersistentSurfacePartition(surfaceId: string): string {
  const digest = createHash("sha256").update(surfaceId, "utf8").digest("hex").slice(0, 32);
  return `${PERSISTENT_SURFACE_PARTITION_PREFIX}${digest}`;
}

export function isEphemeralPreviewPartition(partition: string): boolean {
  return partition.startsWith(EPHEMERAL_PREVIEW_PARTITION_PREFIX) && !partition.startsWith("persist:");
}

export function assertIsolatedPreviewPartition(
  partition: string,
  persistentPartitions?: ReadonlySet<string>,
): void {
  if (partition.startsWith("persist:")) {
    throw new CoreRpcError(
      "FORBIDDEN",
      `untrusted HTML preview MUST NOT use a persistent session partition: ${partition}`,
    );
  }
  if (!isEphemeralPreviewPartition(partition)) {
    throw new CoreRpcError(
      "FORBIDDEN",
      `untrusted HTML preview must use an ${EPHEMERAL_PREVIEW_PARTITION_PREFIX} partition (got ${partition})`,
    );
  }
  if (persistentPartitions?.has(partition) || partition === PERSISTENT_FLOATING_PARTITION) {
    throw new CoreRpcError("FORBIDDEN", `preview partition collides with persistent session: ${partition}`);
  }
}

export function classifyTrustZone(spec: {
  kind: "surface" | "floating";
  url: string;
  reclaimPolicy?: string;
}): WebHostTrustZone {
  if (spec.reclaimPolicy === "ephemeral-preview" || isWorkspaceHtmlPreviewUrl(spec.url)) {
    return "preview-ephemeral";
  }
  return spec.kind === "surface" ? "surface-persistent" : "floating-persistent";
}

export interface HostedWebSpec {
  id: string;
  url: string;
  bounds: WebBounds;
  reclaimPolicy?: "persistent" | "ephemeral-preview";
}

interface ManagedGuest {
  id: string;
  kind: "surface" | "floating";
  trustZone: WebHostTrustZone;
  partition: string;
  url: string;
  previewLeaseUrl?: string;
  view: WebViewLike;
  owner: WebOwnerWindowLike;
  visible: boolean;
}

export interface WebHostStateEvent {
  kind: "surface" | "floating";
  id: string;
  url: string;
  title: string;
  trustZone: WebHostTrustZone;
  partition: string;
  back: boolean;
  forward: boolean;
  loading: boolean;
  failed: boolean;
}

export interface AutopilotBrowserContext {
  runId: string | null;
  guestId: string;
  url: string;
  webContents: WebContentsLike;
  bounds: WebBounds;
  params: Record<string, unknown>;
}

export interface WebHostFacadeOptions {
  owner(): WebOwnerWindowLike | null;
  deps: WebHostRuntimeDeps;
  pluginFrames?: PluginFrameHostLike;
  initialProxySettings?: NetworkProxySettings;
  onEvent?: (event: WebHostStateEvent) => void;
  onAutopilotInspect?: (context: AutopilotBrowserContext, signal: AbortSignal) => Promise<unknown>;
  onAutopilotScreenshot?: (context: AutopilotBrowserContext, signal: AbortSignal) => Promise<unknown>;
}

/**
 * Unified thin Electron shell facade organizing SurfaceWebHost, FloatingBrowserHost, and
 * PluginFrameHost lifecycles with strict ephemeral session partition isolation for untrusted
 * workspace HTML previews.
 */
export class WebHostFacade {
  private readonly surfaceGuests = new Map<string, ManagedGuest>();
  private readonly floatingGuests = new Map<string, ManagedGuest>();
  private readonly persistentSessions = new Map<string, WebSessionLike>();
  private readonly previewSessions = new Map<string, WebSessionLike>();
  private latestProxySettings: NetworkProxySettings;

  constructor(private readonly options: WebHostFacadeOptions) {
    this.latestProxySettings = options.initialProxySettings ?? {};
  }

  get persistentSessionPartitions(): string[] {
    return [...this.persistentSessions.keys()];
  }

  get ephemeralPreviewPartitions(): string[] {
    return [...this.previewSessions.keys()];
  }

  getGuestInfo(kind: "surface" | "floating", id: string): {
    partition: string;
    trustZone: WebHostTrustZone;
    url: string;
    visible: boolean;
  } | null {
    const guest = this.guestMap(kind).get(id);
    if (!guest) return null;
    return {
      partition: guest.partition,
      trustZone: guest.trustZone,
      url: guest.url,
      visible: guest.visible,
    };
  }

  /**
   * Propagates proxy settings ONLY to persistent interactive/floating sessions.
   * Ephemeral HTML preview sessions and plugin frame sessions keep their strict network isolation.
   */
  async setProxy(settings: NetworkProxySettings): Promise<void> {
    this.latestProxySettings = settings;
    if (!this.options.deps.applyProxy) return;
    await Promise.all(
      [...this.persistentSessions.values()].map((sess) => this.options.deps.applyProxy!(sess, settings)),
    );
  }

  async syncSurface(specs: readonly HostedWebSpec[]): Promise<void> {
    await this.syncKind("surface", specs.slice(0, 24));
  }

  async syncFloating(specs: readonly HostedWebSpec[]): Promise<void> {
    await this.syncKind("floating", specs.slice(0, 96));
  }

  async action(
    kind: "surface" | "floating",
    id: string,
    action: "navigate" | "navigate-preview" | "back" | "forward" | "reload" | "focus",
    inputUrl?: string,
  ): Promise<void> {
    const map = this.guestMap(kind);
    const guest = map.get(id);
    if (!guest) return;
    if (guest.view.webContents.isDestroyed()) {
      this.close(kind, id);
      return;
    }

    if (action === "navigate" || action === "navigate-preview") {
      const normalized = normalizeHttpUrl(inputUrl);
      if (!normalized) {
        throw new CoreRpcError("INVALID_ARGUMENT", "invalid web host URL");
      }
      if (action === "navigate-preview" && !isWorkspaceHtmlPreviewUrl(normalized)) {
        throw new CoreRpcError("INVALID_ARGUMENT", "navigate-preview requires a local HTML preview lease URL");
      }

      const nextZone = classifyTrustZone({
        kind,
        url: normalized,
        reclaimPolicy: action === "navigate-preview" ? "ephemeral-preview" : undefined,
      });

      // Crossing trust boundaries (persistent <-> ephemeral preview, or switching preview lease)
      // MUST replace the view with a freshly isolated session partition.
      const leaseChanged =
        nextZone === "preview-ephemeral" &&
        guest.previewLeaseUrl !== undefined &&
        !isWithinPreviewLease(normalized, guest.previewLeaseUrl);

      if (guest.trustZone !== nextZone || leaseChanged) {
        this.replaceGuestView(guest, nextZone, normalized);
      }
      guest.url = normalized;
      await guest.view.webContents.loadURL(normalized).catch(() => {
        this.emitState(guest, true);
      });
      return;
    }

    const wc = guest.view.webContents;
    if (action === "back" && wc.navigationHistory.canGoBack()) {
      wc.navigationHistory.goBack();
    } else if (action === "forward" && wc.navigationHistory.canGoForward()) {
      wc.navigationHistory.goForward();
    } else if (action === "reload") {
      wc.reload();
    } else if (action === "focus") {
      wc.focus();
    }
  }

  hide(kind: "surface" | "floating", id?: string): void {
    const map = this.guestMap(kind);
    if (id !== undefined) {
      const guest = map.get(id);
      if (guest) {
        guest.visible = false;
        guest.view.setVisible(false);
      }
      return;
    }
    for (const guest of map.values()) {
      guest.visible = false;
      guest.view.setVisible(false);
    }
  }

  close(kind: "surface" | "floating", id: string): void {
    const map = this.guestMap(kind);
    const guest = map.get(id);
    if (!guest) return;
    map.delete(id);
    if (guest.trustZone === "preview-ephemeral") {
      this.releaseEphemeralPreviewSession(guest.partition);
    }
    if (!guest.owner.isDestroyed()) {
      try {
        guest.owner.contentView.removeChildView(guest.view);
      } catch {
        // Ignore teardown race.
      }
    }
    if (!guest.view.webContents.isDestroyed()) {
      guest.view.webContents.close({ waitForBeforeUnload: false });
    }
  }

  async preparePluginFrame(pluginKey: string): Promise<{ frameKey: string; partition: string }> {
    if (!this.options.pluginFrames) {
      throw new CoreRpcError("UNAVAILABLE", "PluginFrameHost is not configured");
    }
    return await this.options.pluginFrames.prepare(pluginKey);
  }

  installPluginFrameAttachGate(hostWebContents: unknown): void {
    this.options.pluginFrames?.installAttachGate(hostWebContents);
  }

  closePluginFrames(pluginKey: string): void {
    this.options.pluginFrames?.closeGuests(pluginKey);
  }

  /**
   * Handles reverse-RPC `shell.browserRequest` / `shell-services.v1.request-ui-browser-action` calls.
   */
  async handleBrowserRequest(params: ShellBrowserRequestParams, signal: AbortSignal): Promise<unknown> {
    if (signal.aborted) {
      throw new CoreRpcError("CANCELLED", "browser request aborted");
    }
    const payload = (params.params && typeof params.params === "object" ? params.params : {}) as Record<
      string,
      unknown
    >;

    switch (params.action) {
      case "open":
        return await this.handleAutopilotOpen(payload, signal);
      case "inspect":
        return await this.handleAutopilotInspect(payload, signal);
      case "screenshot":
        return await this.handleAutopilotScreenshot(payload, signal);
      case "close":
        return this.handleAutopilotClose(payload);
      case "surface.sync":
        await this.syncSurface((Array.isArray(payload.specs) ? payload.specs : []) as HostedWebSpec[]);
        return { ok: true };
      case "surface.action":
        await this.action(
          "surface",
          String(payload.id ?? ""),
          payload.command as "navigate" | "navigate-preview" | "back" | "forward" | "reload" | "focus",
          typeof payload.url === "string" ? payload.url : undefined,
        );
        return { ok: true };
      case "surface.close":
        this.close("surface", String(payload.id ?? ""));
        return { ok: true };
      case "floating.sync":
        await this.syncFloating((Array.isArray(payload.specs) ? payload.specs : []) as HostedWebSpec[]);
        return { ok: true };
      case "floating.action":
        await this.action(
          "floating",
          String(payload.id ?? ""),
          payload.command as "navigate" | "navigate-preview" | "back" | "forward" | "reload" | "focus",
          typeof payload.url === "string" ? payload.url : undefined,
        );
        return { ok: true };
      case "floating.hide":
        this.hide("floating", typeof payload.id === "string" ? payload.id : undefined);
        return { ok: true };
      case "floating.close":
        this.close("floating", String(payload.id ?? ""));
        return { ok: true };
      case "plugin-frame.prepare":
        return await this.preparePluginFrame(String(payload.pluginKey ?? ""));
      case "plugin-frame.close":
        this.closePluginFrames(String(payload.pluginKey ?? ""));
        return { ok: true };
      default:
        throw new CoreRpcError("NOT_FOUND", `unsupported browserRequest action: ${params.action}`);
    }
  }

  private resolveAutopilotGuestId(payload: Record<string, unknown>): { runId: string | null; guestId: string } {
    const rawRunId = typeof payload.runId === "string" && payload.runId.trim() ? payload.runId.trim() : null;
    if (rawRunId) {
      return { runId: rawRunId, guestId: `autopilot:${rawRunId}` };
    }
    const rawId = typeof payload.id === "string" && payload.id.trim() ? payload.id.trim() : null;
    return { runId: null, guestId: rawId ?? "autopilot:default" };
  }

  private resolveAutopilotBounds(owner: WebOwnerWindowLike, payload: Record<string, unknown>): WebBounds {
    const candidate = payload.bounds as Partial<WebBounds> | undefined;
    if (
      candidate &&
      typeof candidate === "object" &&
      [candidate.x, candidate.y, candidate.width, candidate.height].every(
        (v) => typeof v === "number" && Number.isFinite(v),
      ) &&
      candidate.width! > 0 &&
      candidate.height! > 0
    ) {
      return {
        x: Math.round(candidate.x!),
        y: Math.round(candidate.y!),
        width: Math.round(candidate.width!),
        height: Math.round(candidate.height!),
      };
    }
    const area = owner.getContentBounds();
    return {
      x: 0,
      y: 0,
      width: Math.max(1, Math.round(area.width)),
      height: Math.max(1, Math.round(area.height)),
    };
  }

  private async openOrUpdateAutopilotGuest(
    guestId: string,
    url: string,
    payload: Record<string, unknown>,
  ): Promise<ManagedGuest> {
    const owner = this.options.owner();
    if (!owner || owner.isDestroyed()) {
      throw new CoreRpcError("UNAVAILABLE", "ui_offline", true);
    }

    const bounds = this.resolveAutopilotBounds(owner, payload);
    const trustZone = classifyTrustZone({ kind: "floating", url });
    let guest = this.floatingGuests.get(guestId);

    if (!guest || guest.view.webContents.isDestroyed()) {
      if (guest) {
        this.close("floating", guestId);
      }
      guest = this.createGuest("floating", guestId, trustZone, url, owner);
      this.floatingGuests.set(guestId, guest);
      owner.contentView.addChildView(guest.view);
      guest.view.setBounds(bounds);
      guest.visible = true;
      guest.view.setVisible(true);
      await guest.view.webContents.loadURL(url);
      return guest;
    }

    const leaseChanged =
      trustZone === "preview-ephemeral" &&
      guest.previewLeaseUrl !== undefined &&
      !isWithinPreviewLease(url, guest.previewLeaseUrl);
    if (guest.trustZone !== trustZone || leaseChanged) {
      this.replaceGuestView(guest, trustZone, url);
    }
    guest.url = url;
    guest.view.setBounds(bounds);
    guest.visible = true;
    guest.view.setVisible(true);
    await guest.view.webContents.loadURL(url);
    return guest;
  }

  private async handleAutopilotOpen(payload: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    if (signal.aborted) {
      throw new CoreRpcError("CANCELLED", "browser open aborted");
    }
    const url = normalizeHttpUrl(typeof payload.url === "string" ? payload.url : undefined);
    if (!url) {
      throw new CoreRpcError("INVALID_ARGUMENT", 'Field "url" must be a valid http(s) URL.');
    }
    const { runId, guestId } = this.resolveAutopilotGuestId(payload);
    const guest = await this.openOrUpdateAutopilotGuest(guestId, url, payload);
    return {
      ok: true,
      result: {
        runId,
        id: guestId,
        url: normalizeHttpUrl(guest.view.webContents.getURL()) ?? guest.url,
        title: guest.view.webContents.getTitle(),
        partition: guest.partition,
        trustZone: guest.trustZone,
      },
    };
  }

  private async handleAutopilotInspect(payload: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    if (signal.aborted) {
      throw new CoreRpcError("CANCELLED", "browser inspect aborted");
    }
    const { runId, guestId } = this.resolveAutopilotGuestId(payload);
    let guest = this.floatingGuests.get(guestId);
    if (!guest && typeof payload.url === "string") {
      const normalized = normalizeHttpUrl(payload.url);
      if (normalized) {
        guest = await this.openOrUpdateAutopilotGuest(guestId, normalized, payload);
      }
    }
    if (!guest) {
      throw new CoreRpcError("NOT_FOUND", `no open browser session for ${guestId}`);
    }
    if (guest.view.webContents.isDestroyed()) {
      this.close("floating", guestId);
      throw new CoreRpcError("UNAVAILABLE", `browser session ${guestId} is destroyed`, true);
    }

    const bounds = guest.view.getBounds();
    const resolvedUrl = normalizeHttpUrl(guest.view.webContents.getURL()) ?? guest.url;
    if (this.options.onAutopilotInspect) {
      const custom = await this.options.onAutopilotInspect(
        { runId, guestId, url: resolvedUrl, webContents: guest.view.webContents, bounds, params: payload },
        signal,
      );
      return { ok: true, result: custom };
    }

    const capturedAt = new Date().toISOString();
    const selectorInput = typeof payload.selector === "string" && payload.selector.trim() ? payload.selector.trim() : null;
    let capture: Record<string, unknown> | null = null;
    if (guest.view.webContents.executeJavaScript) {
      const script = `(() => {
        const selector = ${JSON.stringify(selectorInput)};
        const el = (selector ? document.querySelector(selector) : null) || document.body || document.documentElement;
        const rect = el && typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : { x: 0, y: 0, width: 0, height: 0 };
        const style = el && typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
        const computedStyles = {};
        if (style) {
          for (const prop of ["display", "position", "color", "background-color", "font-family", "font-size", "font-weight", "padding", "margin"]) {
            const val = style.getPropertyValue(prop);
            if (val) computedStyles[prop] = val;
          }
        }
        return {
          url: window.location.href,
          selector: selector || (el ? el.tagName.toLowerCase() : "body"),
          tagName: el ? el.tagName.toLowerCase() : "body",
          textSnippet: el && typeof el.innerText === "string" ? el.innerText.slice(0, 400) : "",
          outerHtml: el && typeof el.outerHTML === "string" ? el.outerHTML.slice(0, 4000) : "",
          computedStyles,
          boundingBox: { x: rect.x || 0, y: rect.y || 0, width: rect.width || 0, height: rect.height || 0 },
        };
      })()`;
      const evaluated = (await guest.view.webContents.executeJavaScript(script)) as Record<string, unknown> | null;
      if (evaluated && typeof evaluated === "object") {
        capture = {
          ...evaluated,
          url: typeof evaluated.url === "string" && evaluated.url ? evaluated.url : resolvedUrl,
          capturedAt: typeof evaluated.capturedAt === "string" ? evaluated.capturedAt : capturedAt,
        };
      }
    }

    if (!capture) {
      capture = {
        url: resolvedUrl,
        selector: selectorInput ?? "body",
        tagName: "body",
        textSnippet: guest.view.webContents.getTitle(),
        outerHtml: "",
        computedStyles: {},
        boundingBox: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
        capturedAt,
      };
    }

    return { ok: true, result: capture };
  }

  private async handleAutopilotScreenshot(payload: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    if (signal.aborted) {
      throw new CoreRpcError("CANCELLED", "browser screenshot aborted");
    }
    const { runId, guestId } = this.resolveAutopilotGuestId(payload);
    const guest = this.floatingGuests.get(guestId);
    if (!guest) {
      throw new CoreRpcError("NOT_FOUND", `no open browser session for ${guestId}`);
    }
    if (guest.view.webContents.isDestroyed()) {
      this.close("floating", guestId);
      throw new CoreRpcError("UNAVAILABLE", `browser session ${guestId} is destroyed`, true);
    }

    const bounds = guest.view.getBounds();
    const resolvedUrl = normalizeHttpUrl(guest.view.webContents.getURL()) ?? guest.url;
    if (this.options.onAutopilotScreenshot) {
      const custom = await this.options.onAutopilotScreenshot(
        { runId, guestId, url: resolvedUrl, webContents: guest.view.webContents, bounds, params: payload },
        signal,
      );
      return { ok: true, result: custom };
    }

    let screenshotDataUrl: string | null = null;
    if (guest.view.webContents.capturePage) {
      const captured = await guest.view.webContents.capturePage();
      screenshotDataUrl = typeof captured === "string" ? captured : captured.toDataURL();
    }

    return {
      ok: true,
      result: {
        runId,
        id: guestId,
        url: resolvedUrl,
        title: guest.view.webContents.getTitle(),
        screenshotDataUrl,
        bounds,
        capturedAt: new Date().toISOString(),
      },
    };
  }

  private handleAutopilotClose(payload: Record<string, unknown>): unknown {
    const { runId, guestId } = this.resolveAutopilotGuestId(payload);
    const existed = this.floatingGuests.has(guestId);
    this.close("floating", guestId);
    return {
      ok: true,
      result: {
        runId,
        id: guestId,
        closed: existed,
      },
    };
  }

  dispose(): void {
    for (const id of [...this.surfaceGuests.keys()]) {
      this.close("surface", id);
    }
    for (const id of [...this.floatingGuests.keys()]) {
      this.close("floating", id);
    }
    this.options.pluginFrames?.dispose();
    this.previewSessions.clear();
  }

  private guestMap(kind: "surface" | "floating"): Map<string, ManagedGuest> {
    return kind === "surface" ? this.surfaceGuests : this.floatingGuests;
  }

  private async syncKind(kind: "surface" | "floating", specs: readonly HostedWebSpec[]): Promise<void> {
    const owner = this.options.owner();
    if (!owner || owner.isDestroyed()) return;

    const map = this.guestMap(kind);
    const visibleIds = new Set<string>();

    for (const spec of specs) {
      const url = normalizeHttpUrl(spec.url);
      const rect = spec.bounds;
      if (
        !spec.id ||
        !url ||
        !rect ||
        ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) ||
        rect.width <= 0 ||
        rect.height <= 0
      ) {
        continue;
      }

      visibleIds.add(spec.id);
      const trustZone = classifyTrustZone({ kind, url, reclaimPolicy: spec.reclaimPolicy });
      let guest = map.get(spec.id);

      if (!guest) {
        guest = this.createGuest(kind, spec.id, trustZone, url, owner);
        map.set(spec.id, guest);
        owner.contentView.addChildView(guest.view);
        const created = guest;
        void created.view.webContents.loadURL(url).catch(() => {
          if (map.get(spec.id) === created) this.emitState(created, true);
        });
      } else {
        if (guest.owner !== owner) {
          if (!guest.owner.isDestroyed()) {
            try {
              guest.owner.contentView.removeChildView(guest.view);
            } catch {
              // ignore
            }
          }
          guest.owner = owner;
          owner.contentView.addChildView(guest.view);
        }
        const leaseChanged =
          trustZone === "preview-ephemeral" &&
          guest.previewLeaseUrl !== undefined &&
          !isWithinPreviewLease(url, guest.previewLeaseUrl);
        if (guest.trustZone !== trustZone || leaseChanged) {
          this.replaceGuestView(guest, trustZone, url);
          guest.url = url;
          void guest.view.webContents.loadURL(url).catch(() => {
            this.emitState(guest!, true);
          });
        }
      }

      const zoom = owner.webContents.getZoomFactor();
      const area = owner.getContentBounds();
      const x = Math.max(0, Math.min(area.width, Math.round(rect.x * zoom)));
      const y = Math.max(0, Math.min(area.height, Math.round(rect.y * zoom)));
      const width = Math.max(0, Math.min(area.width - x, Math.round(rect.width * zoom)));
      const height = Math.max(0, Math.min(area.height - y, Math.round(rect.height * zoom)));
      guest.view.setBounds({ x, y, width, height });
      guest.visible = true;
      guest.view.setVisible(true);
    }

    for (const [id, guest] of map) {
      if (!visibleIds.has(id)) {
        guest.visible = false;
        guest.view.setVisible(false);
      }
    }
  }

  private createGuest(
    kind: "surface" | "floating",
    id: string,
    trustZone: WebHostTrustZone,
    url: string,
    owner: WebOwnerWindowLike,
  ): ManagedGuest {
    const { view, partition, previewLeaseUrl } = this.createIsolatedView(kind, id, trustZone, url);
    const guest: ManagedGuest = {
      id,
      kind,
      trustZone,
      partition,
      url,
      previewLeaseUrl,
      view,
      owner,
      visible: false,
    };
    this.installViewGuards(guest);
    return guest;
  }

  private releaseEphemeralPreviewSession(partition: string): void {
    const sess = this.previewSessions.get(partition);
    this.previewSessions.delete(partition);
    if (!sess?.clearStorageData) return;
    try {
      void Promise.resolve(sess.clearStorageData()).catch(() => undefined);
    } catch {
      // Ignore teardown cleanup errors.
    }
  }

  private replaceGuestView(guest: ManagedGuest, nextZone: WebHostTrustZone, nextUrl: string): void {
    const previousView = guest.view;
    const previousBounds = previousView.getBounds();
    const wasVisible = guest.visible;
    if (guest.trustZone === "preview-ephemeral") {
      this.releaseEphemeralPreviewSession(guest.partition);
    }

    const { view, partition, previewLeaseUrl } = this.createIsolatedView(guest.kind, guest.id, nextZone, nextUrl);
    guest.view = view;
    guest.trustZone = nextZone;
    guest.partition = partition;
    guest.previewLeaseUrl = previewLeaseUrl;
    this.installViewGuards(guest);

    view.setBounds(previousBounds);
    view.setVisible(wasVisible);
    if (!guest.owner.isDestroyed()) {
      try {
        guest.owner.contentView.removeChildView(previousView);
      } catch {
        // ignore
      }
      guest.owner.contentView.addChildView(view);
    }
    if (!previousView.webContents.isDestroyed()) {
      previousView.webContents.close({ waitForBeforeUnload: false });
    }
  }

  private createIsolatedView(
    kind: "surface" | "floating",
    id: string,
    trustZone: WebHostTrustZone,
    url: string,
  ): { view: WebViewLike; partition: string; previewLeaseUrl?: string } {
    if (trustZone === "preview-ephemeral") {
      const partition = createEphemeralPreviewPartition(`${kind}:${id}:${url}`);
      const persistentKeys = new Set(this.persistentSessions.keys());
      assertIsolatedPreviewPartition(partition, persistentKeys);

      // Explicitly disable persistent storage and disk cache.
      const sess = this.options.deps.fromPartition(partition, { cache: false });
      this.previewSessions.set(partition, sess);

      sess.setPermissionCheckHandler(() => false);
      sess.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
      sess.setDevicePermissionHandler?.(() => false);
      sess.on?.("will-download", (event) => event.preventDefault());
      sess.webRequest.onBeforeRequest(({ url: target }, callback) => {
        const allowed = isWithinPreviewLease(target, url) || /^(blob:|data:)/u.test(target);
        callback(allowed ? {} : { cancel: true });
      });

      const view = this.options.deps.createWebView({
        ...HARDENED_WEB_PREFERENCES,
        partition,
      });
      view.webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
      return { view, partition, previewLeaseUrl: url };
    }

    const partition =
      kind === "surface" ? createPersistentSurfacePartition(id) : PERSISTENT_FLOATING_PARTITION;

    if (!this.persistentSessions.has(partition)) {
      const sess = this.options.deps.fromPartition(partition);
      this.persistentSessions.set(partition, sess);

      if (kind === "surface") {
        sess.setPermissionCheckHandler((_wc, permission) => permission === "clipboard-sanitized-write");
        sess.setPermissionRequestHandler((_wc, permission, callback) => {
          callback(permission === "clipboard-sanitized-write");
        });
      } else {
        sess.setPermissionCheckHandler(() => false);
        sess.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
        sess.setDevicePermissionHandler?.(() => false);
        sess.on?.("will-download", (event) => event.preventDefault());
      }

      sess.webRequest.onBeforeRequest((details, callback) => {
        // CRITICAL: Never allow untrusted workspace HTML preview URLs inside persistent browsing/editor sessions.
        if (isWorkspaceHtmlPreviewUrl(details.url)) {
          callback({ cancel: true });
          return;
        }
        const allowedScheme =
          Boolean(normalizeHttpUrl(details.url)) ||
          (kind === "surface"
            ? /^(blob:|data:|wss?:|vscode-remote-resource:)/u.test(details.url)
            : /^(blob:|data:|wss?:)/u.test(details.url));
        if (!allowedScheme) {
          callback({ cancel: true });
          return;
        }
        const readiness = this.options.deps.getProxyReadiness?.(sess) ?? true;
        const answer = (ready: boolean): void => callback(ready ? {} : { cancel: true });
        if (typeof readiness === "boolean") answer(readiness);
        else void readiness.then(answer);
      });

      if (this.options.deps.applyProxy) {
        void this.options.deps.applyProxy(sess, this.latestProxySettings).catch(() => undefined);
      }
    }

    const view = this.options.deps.createWebView({
      ...HARDENED_WEB_PREFERENCES,
      partition,
    });
    return { view, partition };
  }

  private installViewGuards(guest: ManagedGuest): void {
    const wc = guest.view.webContents;
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    const navGuard = (event: { preventDefault(): void }, targetUrl: string): void => {
      const allowed =
        guest.trustZone === "preview-ephemeral" && guest.previewLeaseUrl
          ? isWithinPreviewLease(targetUrl, guest.previewLeaseUrl)
          : Boolean(normalizeHttpUrl(targetUrl)) && !isWorkspaceHtmlPreviewUrl(targetUrl);
      if (!allowed) event.preventDefault();
    };
    wc.on("will-navigate", navGuard);
    wc.on("will-redirect", navGuard);
    wc.on("will-attach-webview", (event: { preventDefault(): void }) => event.preventDefault());

    const isCurrent = (): boolean => this.guestMap(guest.kind).get(guest.id) === guest && guest.view.webContents === wc;
    const report = (failed = false): void => {
      if (isCurrent()) this.emitState(guest, failed);
    };
    wc.on("did-navigate", () => report());
    wc.on("did-stop-loading", () => report());
    wc.on("page-title-updated", () => report());
    wc.on("did-fail-load", (_event: unknown, code: number) => {
      if (code !== -3) report(true);
    });
    wc.on("render-process-gone", () => report(true));
    wc.once("destroyed", () => {
      if (isCurrent()) this.close(guest.kind, guest.id);
    });
  }

  private emitState(guest: ManagedGuest, failed = false): void {
    const wc = guest.view.webContents;
    if (wc.isDestroyed()) return;
    guest.url = normalizeHttpUrl(wc.getURL()) ?? guest.url;
    this.options.onEvent?.({
      kind: guest.kind,
      id: guest.id,
      url: guest.url,
      title: wc.getTitle(),
      trustZone: guest.trustZone,
      partition: guest.partition,
      back: wc.navigationHistory.canGoBack(),
      forward: wc.navigationHistory.canGoForward(),
      loading: wc.isLoading(),
      failed,
    });
  }
}
