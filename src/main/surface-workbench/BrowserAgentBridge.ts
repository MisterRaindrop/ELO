import type { BrowserSessionRuntimeApi } from "../browser-cookies/contracts";
import { cookieImportSite } from "../../shared/browser-cookies/sites";
import { randomUUID } from "node:crypto";
import { session, type Session, type WebContents } from "electron";
import {
  browserProfilePartition,
  DEFAULT_BROWSER_PROFILE_ID,
  normalizeBrowserProfileId,
  type BrowserBoundingBox,
  type BrowserConsoleEntry,
  type BrowserConsoleLevel,
  type BrowserCookieImportItem,
  type BrowserDiagnosticsSnapshot,
  type BrowserElementCapture,
  type BrowserImportCookiesRequest,
  type BrowserImportCookiesResult,
  type BrowserNetworkErrorEntry,
  type BrowserProfileInfo,
  type BrowserScreenshotResult,
} from "../../shared/browser-agent-loop";
import { normalizeSurfaceHttpUrl, type SurfaceWorkbenchEvent } from "../../shared/surface-workbench";

export const MAX_DIAGNOSTIC_ENTRIES = 200;
export const MOSHI_PICK_PREFIX = "__MOSHI_PICK__:";
export const MOSHI_PICK_CANCEL = "__MOSHI_PICK_CANCEL__";
const ELECTRON_INTERNAL_CSP_WARNING_RE = /Electron Security Warning \(Insecure Content-Security-Policy\)/u;
const ELECTRON_INTERNAL_SANDBOX_SOURCE_RE = /^node:electron\/js2c\/sandbox_bundle\b/u;

export function isElectronInternalDevCspWarning(message: string, sourceId: string | undefined): boolean {
  return (
    typeof sourceId === "string" &&
    ELECTRON_INTERNAL_SANDBOX_SOURCE_RE.test(sourceId) &&
    ELECTRON_INTERNAL_CSP_WARNING_RE.test(message)
  );
}
const DIAGNOSTICS_DEBOUNCE_MS = 80;
const MAX_OUTER_HTML_CHARS = 4096;
const MAX_CONSOLE_MESSAGE_CHARS = 4000;
const PICK_CROP_PADDING_PX = 8;

export interface SurfaceBrowserTabInfo {
  id: string;
  url: string;
  title: string;
  loading: boolean;
  profileId: string;
  isPreview: boolean;
  consoleErrorCount: number;
  networkErrorCount: number;
}

export interface SurfaceBrowserController {
  listTabs(): SurfaceBrowserTabInfo[];
  openUrl(url: string, options?: { id?: string; profileId?: string }): Promise<{ id: string; url: string }>;
  navigate(id: string, url: string): Promise<{ id: string; url: string }>;
  getDiagnostics(
    id?: string,
    options?: { levels?: BrowserConsoleLevel[]; limit?: number },
  ): BrowserDiagnosticsSnapshot | null;
  captureScreenshot(id?: string, rect?: BrowserBoundingBox): Promise<BrowserScreenshotResult>;
  getLastCapture(id?: string): BrowserElementCapture | null;
  setInspectMode(id: string, enabled: boolean): Promise<{ enabled: boolean }>;
}

interface GuestHandle {
  id: string;
  webContents: WebContents;
  getUrl(): string;
  document: number;
}

interface TabDiagnosticsBuffer {
  consoleEntries: BrowserConsoleEntry[];
  networkErrors: BrowserNetworkErrorEntry[];
  emitTimer?: ReturnType<typeof setTimeout>;
}

interface RawPickPayload {
  url?: unknown;
  selector?: unknown;
  tagName?: unknown;
  textSnippet?: unknown;
  outerHtml?: unknown;
  computedStyles?: unknown;
  boundingBox?: unknown;
  viewport?: unknown;
}

const PICKER_CLEANUP_SCRIPT = "window.__moshiInspectCleanup?.(); void 0;";

export const PICKER_INSTALL_SCRIPT = `(() => {
  try { window.__moshiInspectCleanup?.(); } catch {}
  const OVERLAY_ID = "__moshi-element-picker-overlay__";
  const STYLE_KEYS = [
    "display", "position", "width", "height", "color", "backgroundColor",
    "fontSize", "fontWeight", "fontFamily", "padding", "margin",
    "borderRadius", "border", "gap", "flexDirection", "justifyContent", "alignItems"
  ];

  const overlay = document.createElement("div");
  overlay.id = OVERLAY_ID;
  overlay.setAttribute("style", "position:fixed;inset:0;pointer-events:none;z-index:2147483647;");

  const box = document.createElement("div");
  box.setAttribute("style", "position:fixed;pointer-events:none;border:2px solid #0a84ff;background:rgba(10,132,255,0.14);border-radius:3px;box-sizing:border-box;display:none;");

  const label = document.createElement("div");
  label.setAttribute("style", "position:fixed;pointer-events:none;background:#0a84ff;color:#fff;font:600 11px/1.3 -apple-system,BlinkMacSystemFont,monospace;padding:2px 6px;border-radius:4px;white-space:nowrap;max-width:340px;overflow:hidden;text-overflow:ellipsis;box-shadow:0 2px 8px rgba(0,0,0,0.28);display:none;");

  overlay.appendChild(box);
  overlay.appendChild(label);
  (document.documentElement || document.body).appendChild(overlay);

  const prevCursor = document.documentElement ? document.documentElement.style.cursor : "";
  if (document.documentElement) document.documentElement.style.cursor = "crosshair";

  const buildSelector = (el) => {
    if (el.id) return "#" + el.id;
    const parts = [];
    let current = el;
    let depth = 0;
    while (current && current.nodeType === 1 && depth < 5) {
      const tag = current.tagName.toLowerCase();
      if (current.id) {
        parts.unshift("#" + current.id);
        break;
      }
      const classes = Array.from(current.classList || []).filter((c) => c && !c.startsWith("__moshi")).slice(0, 2);
      let seg = tag;
      if (classes.length > 0) {
        seg += "." + classes.join(".");
      } else if (current.parentElement) {
        const siblings = Array.from(current.parentElement.children).filter((ch) => ch.tagName === current.tagName);
        if (siblings.length > 1) {
          seg += ":nth-of-type(" + (siblings.indexOf(current) + 1) + ")";
        }
      }
      parts.unshift(seg);
      if (tag === "body" || tag === "html") break;
      current = current.parentElement;
      depth += 1;
    }
    return parts.join(" > ");
  };

  const cleanup = () => {
    document.removeEventListener("mousemove", onMove, true);
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("keydown", onKeyDown, true);
    if (document.documentElement) document.documentElement.style.cursor = prevCursor;
    overlay.remove();
    if (window.__moshiInspectCleanup === cleanup) {
      delete window.__moshiInspectCleanup;
    }
  };

  const targetFromEvent = (e) => {
    const el = document.elementFromPoint(e.clientX, e.clientY) || e.target;
    if (!el || el.nodeType !== 1) return null;
    if (el === overlay || overlay.contains(el)) return null;
    return el;
  };

  const onMove = (e) => {
    const el = targetFromEvent(e);
    if (!el) return;
    const rect = el.getBoundingClientRect();
    box.style.display = "block";
    box.style.left = rect.left + "px";
    box.style.top = rect.top + "px";
    box.style.width = Math.max(0, rect.width) + "px";
    box.style.height = Math.max(0, rect.height) + "px";
    label.style.display = "block";
    const selector = buildSelector(el);
    label.textContent = "<" + el.tagName.toLowerCase() + "> " + selector + " (" + Math.round(rect.width) + "x" + Math.round(rect.height) + ")";
    const topPos = rect.top >= 24 ? rect.top - 22 : Math.min(window.innerHeight - 22, rect.bottom + 4);
    label.style.left = Math.max(4, Math.min(window.innerWidth - 200, rect.left)) + "px";
    label.style.top = Math.max(4, topPos) + "px";
  };

  const onClick = (e) => {
    const el = targetFromEvent(e);
    if (!el) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    const rect = el.getBoundingClientRect();
    const cs = window.getComputedStyle ? window.getComputedStyle(el) : null;
    const computedStyles = {};
    if (cs) {
      for (const k of STYLE_KEYS) {
        const val = cs[k];
        if (val) computedStyles[k] = String(val);
      }
    }
    const payload = {
      url: String(location.href || ""),
      selector: buildSelector(el),
      tagName: el.tagName.toLowerCase(),
      textSnippet: String(el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 300),
      outerHtml: String(el.outerHTML || "").slice(0, ${MAX_OUTER_HTML_CHARS}),
      computedStyles,
      boundingBox: {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
      },
    };
    cleanup();
    console.debug(${JSON.stringify(MOSHI_PICK_PREFIX)} + JSON.stringify(payload));
  };

  const onKeyDown = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      cleanup();
      console.debug(${JSON.stringify(MOSHI_PICK_CANCEL)});
    }
  };

  window.__moshiInspectCleanup = cleanup;
  document.addEventListener("mousemove", onMove, true);
  document.addEventListener("click", onClick, true);
  document.addEventListener("keydown", onKeyDown, true);
})();`;

export function normalizeConsoleLevel(level: unknown): BrowserConsoleLevel {
  if (level === "error" || level === "warning" || level === "info" || level === "debug") {
    return level;
  }
  if (typeof level === "number") {
    if (level >= 3) return "error";
    if (level === 2) return "warning";
    if (level === 1) return "info";
    return "debug";
  }
  return "info";
}

export function clampCaptureRect(
  rect: BrowserBoundingBox,
  viewport?: { width?: number; height?: number },
  padding = 0,
): BrowserBoundingBox | null {
  if (![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) return null;
  if (rect.width <= 0 || rect.height <= 0) return null;
  const maxW = viewport?.width && Number.isFinite(viewport.width) && viewport.width > 0 ? viewport.width : undefined;
  const maxH =
    viewport?.height && Number.isFinite(viewport.height) && viewport.height > 0 ? viewport.height : undefined;

  const rawLeft = Math.floor(rect.x - padding);
  const rawTop = Math.floor(rect.y - padding);
  const rawRight = Math.ceil(rect.x + rect.width + padding);
  const rawBottom = Math.ceil(rect.y + rect.height + padding);

  const x = Math.max(0, maxW !== undefined ? Math.min(maxW - 1, rawLeft) : rawLeft);
  const y = Math.max(0, maxH !== undefined ? Math.min(maxH - 1, rawTop) : rawTop);
  const right = maxW !== undefined ? Math.min(maxW, rawRight) : rawRight;
  const bottom = maxH !== undefined ? Math.min(maxH, rawBottom) : rawBottom;
  const width = Math.round(right - x);
  const height = Math.round(bottom - y);
  if (width <= 0 || height <= 0) return null;
  return { x: Math.round(x), y: Math.round(y), width, height };
}

export function parseNetscapeCookies(text: string): BrowserCookieImportItem[] {
  const cookies: BrowserCookieImportItem[] = [];
  for (const rawLine of text.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    let httpOnly = false;
    let line = trimmed;
    if (line.startsWith("#HttpOnly_")) {
      httpOnly = true;
      line = line.slice("#HttpOnly_".length);
    } else if (line.startsWith("#")) {
      continue;
    }

    const parts = line.split("\t");
    if (parts.length < 7) continue;
    const [rawDomain, includeSubdomains, rawPath, rawSecure, rawExpires, name, ...valueParts] = parts;
    const domain = rawDomain.trim();
    const cookieName = name.trim();
    if (!domain || !cookieName) continue;
    const value = valueParts.join("\t");
    const path = rawPath.trim() || "/";
    const secure = rawSecure.trim().toUpperCase() === "TRUE";
    const expiresNum = Number(rawExpires.trim());
    const expirationDate = Number.isFinite(expiresNum) && expiresNum > 0 ? expiresNum : undefined;
    const hostForUrl = domain.startsWith(".") ? domain.slice(1) : domain;
    if (!hostForUrl) continue;
    const url = `${secure ? "https" : "http"}://${hostForUrl}${path.startsWith("/") ? path : `/${path}`}`;
    const preserveDomain = domain.startsWith(".") || includeSubdomains.trim().toUpperCase() === "TRUE";

    cookies.push({
      url,
      name: cookieName,
      value,
      ...(preserveDomain ? { domain } : {}),
      path,
      secure,
      httpOnly,
      ...(expirationDate ? { expirationDate } : {}),
    });
  }
  return cookies;
}

function buildCookieUrl(item: BrowserCookieImportItem): string | null {
  if (item.url) {
    return normalizeSurfaceHttpUrl(item.url);
  }
  if (!item.domain) return null;
  const host = item.domain.trim().replace(/^\./u, "");
  if (!host) return null;
  const path = item.path?.trim() || "/";
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return normalizeSurfaceHttpUrl(`${item.secure ? "https" : "http"}://${host}${normalizedPath}`);
}

function manualEntries(request: BrowserImportCookiesRequest): BrowserCookieImportItem[] {
  return [
    ...(Array.isArray(request.cookies) ? request.cookies : []),
    ...(typeof request.netscapeText === "string" && request.netscapeText.trim()
      ? parseNetscapeCookies(request.netscapeText)
      : []),
  ];
}

export function manualCookieSites(request: BrowserImportCookiesRequest): Set<string> {
  const sites = new Set<string>();
  for (const entry of manualEntries(request)) {
    const url = buildCookieUrl(entry);
    const site = url && cookieImportSite(new URL(url).hostname);
    if (site) sites.add(site);
  }
  return sites;
}

export async function writeManualCookies(request: BrowserImportCookiesRequest, sess: Session): Promise<BrowserImportCookiesResult> {
  const items = manualEntries(request);
  let imported = 0;
  let failed = 0;
  const errors: string[] = [];

  for (const item of items) {
    const name = typeof item?.name === "string" ? item.name.trim() : "";
    const url = buildCookieUrl(item);
    if (!name || !url) {
      failed += 1;
      if (errors.length < 10) errors.push(`Skipped invalid cookie entry: ${name || "(unnamed)"}`);
      continue;
    }
    try {
      await sess.cookies.set({
        url,
        name,
        value: typeof item.value === "string" ? item.value : String(item.value ?? ""),
        ...(item.domain ? { domain: item.domain } : {}),
        ...(item.path ? { path: item.path } : {}),
        ...(item.secure !== undefined ? { secure: Boolean(item.secure) } : {}),
        ...(item.httpOnly !== undefined ? { httpOnly: Boolean(item.httpOnly) } : {}),
        ...(item.sameSite ? { sameSite: item.sameSite } : {}),
        ...(typeof item.expirationDate === "number" && Number.isFinite(item.expirationDate) && item.expirationDate > 0
          ? { expirationDate: item.expirationDate }
          : {}),
      });
      imported += 1;
    } catch (error) {
      failed += 1;
      if (errors.length < 10) {
        errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  return { imported, failed, errors };
}

export class BrowserAgentBridge {
  private readonly guests = new Map<string, GuestHandle>();
  private readonly wcToTabId = new Map<number, string>();
  private readonly hookedSessions = new WeakSet<Session>();
  private readonly diagnostics = new Map<string, TabDiagnosticsBuffer>();
  private readonly lastCaptures = new Map<string, BrowserElementCapture>();
  private readonly inspectingTabs = new Set<string>();
  private readonly profiles = new Map<string, BrowserProfileInfo>();
  private latestCaptureTabId?: string;

  constructor(
    private readonly emit: (event: SurfaceWorkbenchEvent) => void,
    private readonly browserRuntime?: BrowserSessionRuntimeApi,
  ) {
    this.registerProfile(DEFAULT_BROWSER_PROFILE_ID, "Default");
  }

  registerProfile(profileId?: string, label?: string): BrowserProfileInfo {
    const id = normalizeBrowserProfileId(profileId);
    if (this.browserRuntime) {
      return this.browserRuntime.listProfiles().find((profile) => profile.id === id)
        ?? this.browserRuntime.createProfile({ id, label });
    }
    const existing = this.profiles.get(id);
    if (existing) return existing;
    const info: BrowserProfileInfo = {
      id,
      label: label?.trim() || (id === DEFAULT_BROWSER_PROFILE_ID ? "Default" : id),
      partition: browserProfilePartition(id),
      isDefault: id === DEFAULT_BROWSER_PROFILE_ID,
    };
    this.profiles.set(id, info);
    return info;
  }

  listProfiles(): BrowserProfileInfo[] {
    return this.browserRuntime?.listProfiles() ?? [...this.profiles.values()];
  }

  /**
   * Hooks a single session-level webRequest error/status dispatcher per Session instance,
   * routing events back to the owning tab via `details.webContentsId` so tabs sharing a
   * persistent profile session never clobber each other's listeners.
   */
  attachSession(sess: Session): void {
    if (!sess || this.hookedSessions.has(sess)) return;
    this.hookedSessions.add(sess);

    sess.webRequest?.onErrorOccurred?.((details) => {
      if (details.error === "net::ERR_ABORTED") return;
      if (typeof details.webContentsId !== "number") return;
      const tabId = this.wcToTabId.get(details.webContentsId);
      if (!tabId) return;
      this.recordNetworkError(tabId, {
        id: randomUUID(),
        url: details.url,
        method: details.method || "GET",
        resourceType: details.resourceType,
        error: details.error,
        timestamp: Date.now(),
      });
    });

    sess.webRequest?.onCompleted?.((details) => {
      if (typeof details.statusCode !== "number" || details.statusCode < 400) return;
      if (typeof details.webContentsId !== "number") return;
      const tabId = this.wcToTabId.get(details.webContentsId);
      if (!tabId) return;
      this.recordNetworkError(tabId, {
        id: randomUUID(),
        url: details.url,
        method: details.method || "GET",
        resourceType: details.resourceType,
        statusCode: details.statusCode,
        timestamp: Date.now(),
      });
    });
  }

  attachGuest(tabId: string, wc: WebContents, getUrl: () => string): void {
    const previous = this.guests.get(tabId);
    if (previous && previous.webContents !== wc) {
      this.detachWebContents(previous.webContents);
    }

    const handle: GuestHandle = { id: tabId, webContents: wc, getUrl, document: 0 };
    this.guests.set(tabId, handle);
    if (typeof wc.id === "number") {
      this.wcToTabId.set(wc.id, tabId);
    }

    const isCurrent = (): boolean => this.guests.get(tabId)?.webContents === wc;

    if (this.browserRuntime) {
      wc.on("did-navigate", () => {
        if (!isCurrent()) return;
        // Diagnostics and picked elements belong to a document, not its successor.
        handle.document++;
        this.lastCaptures.delete(tabId);
        this.inspectingTabs.delete(tabId);
        if (this.diagnostics.has(tabId)) this.clearDiagnostics(tabId);
      });
    }
    wc.on("console-message", (details) => {
      if (!isCurrent()) return;
      const message = typeof details?.message === "string" ? details.message : "";
      if (message.startsWith(MOSHI_PICK_PREFIX)) {
        void this.handlePickPayload(tabId, wc, getUrl, message.slice(MOSHI_PICK_PREFIX.length));
        return;
      }
      if (message === MOSHI_PICK_CANCEL) {
        this.inspectingTabs.delete(tabId);
        return;
      }
      const sourceId = typeof details?.sourceId === "string" && details.sourceId ? details.sourceId : undefined;
      if (isElectronInternalDevCspWarning(message, sourceId)) {
        return;
      }
      this.recordConsoleEntry(tabId, {
        id: randomUUID(),
        level: normalizeConsoleLevel(details?.level),
        message: message.slice(0, MAX_CONSOLE_MESSAGE_CHARS),
        ...(sourceId ? { sourceId } : {}),
        ...(typeof details?.lineNumber === "number" ? { lineNumber: details.lineNumber } : {}),
        timestamp: Date.now(),
      });
    });
  }

  detachWebContents(wc: WebContents): void {
    if (typeof wc?.id === "number") {
      this.wcToTabId.delete(wc.id);
    }
  }

  detachTab(tabId: string, wc?: WebContents): void {
    const guest = this.guests.get(tabId);
    if (guest) {
      this.detachWebContents(guest.webContents);
      this.guests.delete(tabId);
    }
    if (wc) this.detachWebContents(wc);
    this.inspectingTabs.delete(tabId);
    this.lastCaptures.delete(tabId);
    if (this.latestCaptureTabId === tabId) this.latestCaptureTabId = undefined;
    const buffer = this.diagnostics.get(tabId);
    if (buffer?.emitTimer) clearTimeout(buffer.emitTimer);
    this.diagnostics.delete(tabId);
  }

  dispose(): void {
    for (const buffer of this.diagnostics.values()) {
      if (buffer.emitTimer) clearTimeout(buffer.emitTimer);
    }
    this.diagnostics.clear();
    this.guests.clear();
    this.wcToTabId.clear();
    this.lastCaptures.clear();
    this.inspectingTabs.clear();
    this.latestCaptureTabId = undefined;
  }

  getDiagnosticsCounts(tabId: string): {
    consoleErrorCount: number;
    consoleWarningCount: number;
    networkErrorCount: number;
  } {
    const buffer = this.diagnostics.get(tabId);
    if (!buffer) {
      return { consoleErrorCount: 0, consoleWarningCount: 0, networkErrorCount: 0 };
    }
    let consoleErrorCount = 0;
    let consoleWarningCount = 0;
    for (const entry of buffer.consoleEntries) {
      if (entry.level === "error") consoleErrorCount += 1;
      else if (entry.level === "warning") consoleWarningCount += 1;
    }
    return {
      consoleErrorCount,
      consoleWarningCount,
      networkErrorCount: buffer.networkErrors.length,
    };
  }

  getDiagnostics(
    tabId: string,
    options?: { levels?: BrowserConsoleLevel[]; limit?: number },
  ): BrowserDiagnosticsSnapshot {
    const guest = this.guests.get(tabId);
    const buffer = this.diagnostics.get(tabId);
    const limit = Math.max(1, Math.min(MAX_DIAGNOSTIC_ENTRIES, options?.limit ?? MAX_DIAGNOSTIC_ENTRIES));
    const levelFilter = options?.levels?.length ? new Set(options.levels) : null;
    const rawConsole = buffer?.consoleEntries ?? [];
    const filteredConsole = levelFilter ? rawConsole.filter((entry) => levelFilter.has(entry.level)) : rawConsole;
    const networkErrors = (buffer?.networkErrors ?? []).slice(-limit);
    const counts = this.getDiagnosticsCounts(tabId);
    return {
      tabId,
      url: guest?.getUrl() ?? "",
      consoleEntries: filteredConsole.slice(-limit),
      networkErrors,
      consoleErrorCount: counts.consoleErrorCount,
      consoleWarningCount: counts.consoleWarningCount,
      networkErrorCount: counts.networkErrorCount,
    };
  }

  clearDiagnostics(tabId: string): void {
    const buffer = this.diagnostics.get(tabId);
    if (buffer) {
      if (buffer.emitTimer) clearTimeout(buffer.emitTimer);
      buffer.emitTimer = undefined;
      buffer.consoleEntries.length = 0;
      buffer.networkErrors.length = 0;
    }
    this.emit({
      type: "web-diagnostics-summary",
      id: tabId,
      consoleErrorCount: 0,
      consoleWarningCount: 0,
      networkErrorCount: 0,
    });
  }

  toggleDevTools(tabId: string): { open: boolean } {
    const guest = this.guests.get(tabId);
    const wc = guest?.webContents;
    if (!wc || wc.isDestroyed()) return { open: false };
    if (wc.isDevToolsOpened?.()) {
      wc.closeDevTools?.();
      return { open: false };
    }
    wc.openDevTools?.({ mode: "detach" });
    return { open: true };
  }

  async setInspectMode(tabId: string, enabled: boolean): Promise<{ enabled: boolean }> {
    const guest = this.guests.get(tabId);
    const wc = guest?.webContents;
    if (!wc || wc.isDestroyed()) {
      this.inspectingTabs.delete(tabId);
      return { enabled: false };
    }
    if (enabled) {
      this.inspectingTabs.add(tabId);
      await wc.executeJavaScript?.(PICKER_INSTALL_SCRIPT, true);
      return { enabled: true };
    }
    this.inspectingTabs.delete(tabId);
    await wc.executeJavaScript?.(PICKER_CLEANUP_SCRIPT, true).catch(() => undefined);
    return { enabled: false };
  }

  async captureScreenshot(tabId: string, rect?: BrowserBoundingBox): Promise<BrowserScreenshotResult> {
    const guest = this.guests.get(tabId);
    const wc = guest?.webContents;
    if (!wc || wc.isDestroyed()) {
      throw new Error(`Browser tab not found or closed: ${tabId}`);
    }
    if (typeof wc.capturePage !== "function") {
      throw new Error("capturePage is not available on this WebContents");
    }
    const clamped = rect ? clampCaptureRect(rect) : null;
    const image = clamped ? await wc.capturePage(clamped) : await wc.capturePage();
    const size = image.getSize();
    return {
      dataUrl: image.toDataURL(),
      width: size.width,
      height: size.height,
      url: guest.getUrl(),
    };
  }

  getLastCapture(tabId?: string): BrowserElementCapture | null {
    if (tabId) return this.lastCaptures.get(tabId) ?? null;
    if (this.latestCaptureTabId) return this.lastCaptures.get(this.latestCaptureTabId) ?? null;
    return null;
  }

  async importCookies(request: BrowserImportCookiesRequest): Promise<BrowserImportCookiesResult> {
    if (this.browserRuntime) return this.browserRuntime.importManualCookies(request);
    const profileId = normalizeBrowserProfileId(request.profileId);
    this.registerProfile(profileId);
    const sess = session.fromPartition(browserProfilePartition(profileId));
    return writeManualCookies(request, sess);
  }

  async clearProfileCookies(profileId?: string): Promise<{ cleared: number }> {
    const normalized = normalizeBrowserProfileId(profileId);
    if (this.browserRuntime) return this.browserRuntime.clearCookies({ kind: "surface", profileId: normalized });
    this.registerProfile(normalized);
    const sess = session.fromPartition(browserProfilePartition(normalized));
    if (sess.cookies?.get && sess.cookies?.remove) {
      const all = await sess.cookies.get({});
      let cleared = 0;
      for (const cookie of all) {
        const host = (cookie.domain ?? "").replace(/^\./u, "");
        if (!host) continue;
        const path = cookie.path || "/";
        const url = `${cookie.secure ? "https" : "http"}://${host}${path.startsWith("/") ? path : `/${path}`}`;
        await sess.cookies.remove(url, cookie.name);
        cleared += 1;
      }
      return { cleared };
    }
    await sess.clearStorageData?.({ storages: ["cookies"] });
    return { cleared: 0 };
  }

  private getOrCreateBuffer(tabId: string): TabDiagnosticsBuffer {
    let buffer = this.diagnostics.get(tabId);
    if (!buffer) {
      buffer = { consoleEntries: [], networkErrors: [] };
      this.diagnostics.set(tabId, buffer);
    }
    return buffer;
  }

  private recordConsoleEntry(tabId: string, entry: BrowserConsoleEntry): void {
    const buffer = this.getOrCreateBuffer(tabId);
    buffer.consoleEntries.push(entry);
    if (buffer.consoleEntries.length > MAX_DIAGNOSTIC_ENTRIES) {
      buffer.consoleEntries.splice(0, buffer.consoleEntries.length - MAX_DIAGNOSTIC_ENTRIES);
    }
    if (entry.level === "error" || entry.level === "warning") {
      this.scheduleSummaryEmit(tabId);
    }
  }

  private recordNetworkError(tabId: string, entry: BrowserNetworkErrorEntry): void {
    const buffer = this.getOrCreateBuffer(tabId);
    buffer.networkErrors.push(entry);
    if (buffer.networkErrors.length > MAX_DIAGNOSTIC_ENTRIES) {
      buffer.networkErrors.splice(0, buffer.networkErrors.length - MAX_DIAGNOSTIC_ENTRIES);
    }
    this.scheduleSummaryEmit(tabId);
  }

  private scheduleSummaryEmit(tabId: string): void {
    const buffer = this.getOrCreateBuffer(tabId);
    if (buffer.emitTimer) return;
    buffer.emitTimer = setTimeout(() => {
      buffer.emitTimer = undefined;
      if (!this.guests.has(tabId)) return;
      const counts = this.getDiagnosticsCounts(tabId);
      this.emit({
        type: "web-diagnostics-summary",
        id: tabId,
        ...counts,
      });
    }, DIAGNOSTICS_DEBOUNCE_MS);
  }

  private async handlePickPayload(
    tabId: string,
    wc: WebContents,
    getUrl: () => string,
    rawJson: string,
  ): Promise<void> {
    const document = this.guests.get(tabId)?.document;
    this.inspectingTabs.delete(tabId);
    let parsed: RawPickPayload;
    try {
      parsed = JSON.parse(rawJson) as RawPickPayload;
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;

    const rawBox = (parsed.boundingBox && typeof parsed.boundingBox === "object" ? parsed.boundingBox : {}) as Record<
      string,
      unknown
    >;
    const boundingBox: BrowserBoundingBox = {
      x: typeof rawBox.x === "number" && Number.isFinite(rawBox.x) ? Math.round(rawBox.x) : 0,
      y: typeof rawBox.y === "number" && Number.isFinite(rawBox.y) ? Math.round(rawBox.y) : 0,
      width:
        typeof rawBox.width === "number" && Number.isFinite(rawBox.width) ? Math.max(0, Math.round(rawBox.width)) : 0,
      height:
        typeof rawBox.height === "number" && Number.isFinite(rawBox.height)
          ? Math.max(0, Math.round(rawBox.height))
          : 0,
    };

    const rawViewport = (parsed.viewport && typeof parsed.viewport === "object" ? parsed.viewport : undefined) as
      | { width?: number; height?: number }
      | undefined;

    const computedStyles: Record<string, string> = {};
    if (parsed.computedStyles && typeof parsed.computedStyles === "object") {
      for (const [key, val] of Object.entries(parsed.computedStyles as Record<string, unknown>)) {
        if (typeof val === "string" && val) computedStyles[key] = val.slice(0, 200);
      }
    }

    let screenshotDataUrl: string | undefined;
    if (!wc.isDestroyed() && typeof wc.capturePage === "function") {
      try {
        const cropRect = clampCaptureRect(boundingBox, rawViewport, PICK_CROP_PADDING_PX);
        const image = cropRect ? await wc.capturePage(cropRect) : await wc.capturePage();
        const dataUrl = image.toDataURL();
        if (dataUrl) screenshotDataUrl = dataUrl;
      } catch {
        // Best-effort cropped screenshot; still emit DOM capture on failure.
      }
    }

    if (this.guests.get(tabId)?.webContents !== wc || this.guests.get(tabId)?.document !== document) return;

    const capture: BrowserElementCapture = {
      url: typeof parsed.url === "string" && parsed.url ? parsed.url : getUrl(),
      selector: typeof parsed.selector === "string" && parsed.selector ? parsed.selector.slice(0, 500) : "body",
      tagName: typeof parsed.tagName === "string" && parsed.tagName ? parsed.tagName.toLowerCase().slice(0, 64) : "div",
      textSnippet: typeof parsed.textSnippet === "string" ? parsed.textSnippet.slice(0, 300) : "",
      outerHtml: typeof parsed.outerHtml === "string" ? parsed.outerHtml.slice(0, MAX_OUTER_HTML_CHARS) : "",
      computedStyles,
      boundingBox,
      ...(screenshotDataUrl ? { screenshotDataUrl } : {}),
      capturedAt: new Date().toISOString(),
    };

    this.lastCaptures.set(tabId, capture);
    this.latestCaptureTabId = tabId;
    this.emit({ type: "web-element-picked", id: tabId, capture });
  }
}
