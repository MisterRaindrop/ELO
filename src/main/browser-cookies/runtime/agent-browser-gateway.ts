import { browserProfilePartition } from "../../../shared/browser-agent-loop";
import type { SurfaceBrowserController, SurfaceBrowserTabInfo } from "../../surface-workbench/BrowserAgentBridge";
import type { SurfaceWebHost } from "../../surface-workbench/SurfaceWebHost";
import type { AgentBrowserApprovalPrompt, BrowserSessionRuntimeApi } from "../contracts";

export interface AgentBrowserController extends SurfaceBrowserController {
  list: SurfaceWebHost["listTabSummaries"];
  open: SurfaceWebHost["openUrl"];
  inspect: SurfaceWebHost["inspectTab"];
  screenshot: SurfaceWebHost["captureDesktopScreenshot"];
  diagnostics: SurfaceWebHost["getDesktopDiagnostics"];
}

type Protection = Awaited<ReturnType<BrowserSessionRuntimeApi["isProtectedSite"]>>;
interface GatewayOptions {
  browser: AgentBrowserController;
  runtime: Pick<BrowserSessionRuntimeApi, "getEpoch" | "isProtectedSite"> & {
    cachedProtection?(partition: string, url: string): Protection | undefined;
  };
  resolveTabId(id?: string): string | null;
  markAgent(id: string): void;
  documentId?(id: string): string | undefined;
  approve: AgentBrowserApprovalPrompt;
  caller?(): string;
  canAccessProtected?(caller: string): boolean;
  approvalTimeoutMs?: number;
}

const GRANT_MS = 15 * 60_000;
const denied = () => new Error("Browser access denied or pending approval. Retry after approval.");
const changed = () => new Error("Browser tab changed during the operation.");

function local(url: string): boolean {
  const host = new URL(url).hostname.replace(/\.$/u, "");
  return host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/u.test(host);
}

export function createAgentBrowserGateway(options: GatewayOptions): AgentBrowserController {
  const { browser, runtime } = options;
  const grants = new Map<string, number>();
  const pending = new Map<string, Promise<boolean>>();
  // Runtime implementations exposing only the frozen async API warm this
  // small cache on first access. The normal runtime owns its own snapshot.
  const fallback = new Map<string, Protection>();
  const getCaller = () => options.caller?.() || "mcp";

  function context(tab: SurfaceBrowserTabInfo, caller: string) {
    const partition = browserProfilePartition(tab.profileId);
    const epoch = runtime.getEpoch(partition);
    const document = options.documentId?.(tab.id);
    const current = () => runtime.getEpoch(partition) === epoch;
    const available = () => current() && (options.canAccessProtected?.(caller) ?? true);
    const lookupKey = (url: string) => JSON.stringify([partition, epoch, new URL(url).hostname]);
    async function lookupProtection(url: string) {
      const value = await runtime.isProtectedSite(partition, url).catch(() => { throw denied(); });
      if (!current()) throw changed();
      if (!runtime.cachedProtection) {
        if (fallback.size >= 512) fallback.clear();
        fallback.set(lookupKey(url), value);
      }
      return value;
    }
    const key = (site: string) => JSON.stringify([caller, tab.profileId, site, epoch]);
    function granted(site: string): boolean {
      const expires = grants.get(key(site));
      if (!expires || expires <= Date.now() || !available()) return false;
      return true;
    }

    function request(site: string, action: string): Promise<boolean> {
      if (!available()) return Promise.resolve(false);
      if (granted(site)) return Promise.resolve(true);
      const id = key(site);
      const existing = pending.get(id);
      if (existing) return existing;
      let timer: ReturnType<typeof setTimeout>;
      const timeout = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), options.approvalTimeoutMs ?? 30_000);
        timer.unref?.();
      });
      const ask = Promise.resolve().then(() => options.approve({ caller, site, profileId: tab.profileId, action }));
      const outcome = Promise.race([ask, timeout]).then((allowed) => {
        if (allowed !== true || !available()) return false;
        const now = Date.now();
        for (const [grant, expires] of grants) if (expires <= now) grants.delete(grant);
        grants.set(id, now + GRANT_MS);
        return true;
      }).catch(() => false).finally(() => {
        clearTimeout(timer);
        pending.delete(id);
      });
      pending.set(id, outcome);
      return outcome;
    }

    async function authorize(url: string, action: string): Promise<void> {
      if (local(url)) return;
      const protection = await lookupProtection(url);
      if (protection.protected && (!protection.site || !(await request(protection.site, action)))) throw denied();
    }

    // MCP list/diagnostics are synchronous. Until the authoritative partition snapshot
    // is ready, do not return data. A prompted read can be retried after approval.
    function visible(url: string, action?: string): boolean {
      if (!current()) return false;
      try {
        if (local(url)) return true;
        const protection = runtime.cachedProtection
          ? runtime.cachedProtection(partition, url) : fallback.get(lookupKey(url));
        if (protection?.protected === false || (protection?.site && granted(protection.site))) return true;
        if (action) void authorize(url, action).catch(() => undefined);
        else if (!protection) void lookupProtection(url).catch(() => undefined);
      } catch { /* An invalid URL cannot be authorized. */ }
      return false;
    }

    function live(sameDocument = true): SurfaceBrowserTabInfo {
      const found = lookup(tab.id);
      if (!current() || found.profileId !== tab.profileId ||
        (sameDocument && (found.url !== tab.url || document !== options.documentId?.(tab.id)))) throw changed();
      return found;
    }
    return { authorize, visible, live };
  }

  function lookup(id?: string): SurfaceBrowserTabInfo {
    const pinned = options.resolveTabId(id);
    const tab = pinned && browser.listTabs().find((item) => item.id === pinned);
    if (!tab || (id && tab.id !== id)) throw new Error("No matching open workbench browser tab.");
    return tab;
  }

  function read<T extends { url?: string } | null>(
    caller: string, action: string, id: string | undefined, fn: (id: string) => T,
  ): T {
    const tab = lookup(id);
    const check = context(tab, caller);
    if (!check.visible(tab.url, action)) throw denied();
    options.markAgent(tab.id);
    const result = fn(tab.id);
    if (!check.visible(check.live().url, action) || (result?.url && !check.visible(result.url, action))) throw denied();
    // Logs may reference another site, e.g. a failed navigation that never committed.
    if (result && (action === "getDiagnostics" || action === "diagnostics")) {
      const log = result as {
        networkErrors?: { url: string }[]; failedLoads?: { url: string }[];
        consoleEntries?: { sourceId?: string }[]; consoleMessages?: { sourceId?: string }[];
      };
      const urls = [
        ...(log.networkErrors ?? []).map((entry) => entry.url),
        ...(log.failedLoads ?? []).map((entry) => entry.url),
        ...(log.consoleEntries ?? log.consoleMessages ?? []).map((entry) => entry.sourceId),
      ];
      for (const url of new Set(urls)) {
        if (url && /^https?:/iu.test(url) && !check.visible(url, action)) throw denied();
      }
    }
    return result;
  }

  async function run<T>(
    caller: string, action: string, id: string | undefined, fn: (id: string) => Promise<T>, destination?: string,
  ): Promise<T> {
    const tab = lookup(id);
    const check = context(tab, caller);
    await check.authorize(tab.url, action);
    if (destination !== undefined) await check.authorize(destination, action);
    check.live();
    options.markAgent(tab.id);
    const result = await fn(tab.id).catch(() => { throw new Error("Browser operation failed."); });
    const actual = check.live(false);
    await check.authorize(actual.url, action);
    // A screenshot can straddle two documents. Never release such a mixed result.
    if (destination === undefined) check.live();
    if (result && typeof result === "object") {
      const payload = result as { url?: unknown; lastCapture?: { url?: unknown }; dom?: { url?: unknown } };
      for (const url of [payload.url, payload.lastCapture?.url, payload.dom?.url]) {
        if (typeof url === "string" && url && url !== actual.url) await check.authorize(url, action);
      }
    }
    if (check.live(destination === undefined).url !== actual.url) throw changed();
    return result;
  }

  return {
    listTabs() {
      const caller = getCaller();
      return browser.listTabs().map((tab) => context(tab, caller).visible(tab.url) ? tab : {
        id: tab.id, title: "Protected site", url: "", protected: true, profileId: "", loading: false,
        isPreview: false, consoleErrorCount: 0, networkErrorCount: 0,
      });
    },
    list() {
      const byId = new Map(browser.listTabs().map((tab) => [tab.id, tab]));
      return browser.list().map((item) => {
        const tab = byId.get(item.id);
        if (tab && tab.url === item.url && context(tab, "cli").visible(item.url)) return item;
        return { id: item.id, title: "Protected site", url: "", protected: true, loading: false,
          visible: false, poppedOut: false, isPreview: false };
      });
    },
    openUrl: (url, input) => run(getCaller(), "openUrl", input?.id, (id) => browser.openUrl(url, { id }), url),
    navigate: (id, url) => run(getCaller(), "navigate", id, (pinned) => browser.navigate(pinned, url), url),
    open: (url, id) => run("cli", "open", id, (pinned) => browser.open(url, pinned), url),
    inspect: (id) => run("cli", "inspect", id, (pinned) => browser.inspect(pinned)),
    screenshot: (id) => run("cli", "screenshot", id, (pinned) => browser.screenshot(pinned)),
    captureScreenshot: (id, rect) => run(getCaller(), "captureScreenshot", id, (pinned) => browser.captureScreenshot(pinned, rect)),
    setInspectMode: (id, enabled) => run(getCaller(), "setInspectMode", id, (pinned) => browser.setInspectMode(pinned, enabled)),
    getLastCapture: (id) => read(getCaller(), "getLastCapture", id, (pinned) => browser.getLastCapture(pinned)),
    getDiagnostics: (id, input) => read(getCaller(), "getDiagnostics", id, (pinned) => browser.getDiagnostics(pinned, input)),
    diagnostics: (id) => read("cli", "diagnostics", id, (pinned) => browser.diagnostics(pinned)),
  };
}
