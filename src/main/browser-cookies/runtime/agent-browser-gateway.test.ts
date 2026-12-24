import { afterEach, describe, expect, it, vi } from "vitest";
import { cookieImportSite } from "../../../shared/browser-cookies/sites";
import type { AgentBrowserApprovalPrompt } from "../contracts";
import { createAgentBrowserGateway, type AgentBrowserController } from "./agent-browser-gateway";

const secret = "https://account.example.org/private";
const publicPage = "https://public.example.com/";
const tabId = "tab";

function setup(url = secret) {
  let caller = "agent-one";
  let epoch = 0;
  let active = true;
  let document = "initial";
  const tab = {
    url, id: tabId, title: "Private title", profileId: "work", loading: false,
    isPreview: false, consoleErrorCount: 10, networkErrorCount: 5,
  };
  const navigate = vi.fn(async (id: string, url: string) => {
    tab.url = url;
    document = "next";
    return { id, url };
  });
  const shot = vi.fn(async () => ({ url: tab.url, dataUrl: "private pixels", width: 1, height: 1 }));
  const browser: AgentBrowserController = {
    listTabs: () => [{ ...tab }],
    list: () => [{ ...tab, visible: true, poppedOut: false }],
    openUrl: (url, options) => navigate(options?.id ?? tab.id, url),
    open: async (url, id) => ({ ...await navigate(id ?? tab.id, url), available: true }),
    navigate,
    getDiagnostics: vi.fn(() => ({
      tabId, url: tab.url, consoleEntries: [], networkErrors: [],
      consoleErrorCount: 0, consoleWarningCount: 0, networkErrorCount: 0,
    })),
    diagnostics: vi.fn(() => ({ available: true, url: tab.url, consoleMessages: [], networkErrors: [], failedLoads: [] })),
    getLastCapture: vi.fn(() => null),
    inspect: vi.fn(async () => ({ url: tab.url, dom: { url: tab.url, title: tab.title } })),
    captureScreenshot: shot,
    screenshot: async () => ({ ...await shot(), available: true }),
    setInspectMode: vi.fn(async (_id: string, enabled: boolean) => ({ enabled })),
  };
  const approve = vi.fn<AgentBrowserApprovalPrompt>().mockResolvedValue(false);
  const markAgent = vi.fn();
  const protection = (_partition: string, url: string) => {
    const site = cookieImportSite(new URL(url).hostname) ?? undefined;
    return { protected: site === "example.org", site };
  };
  const runtime = {
    getEpoch: () => epoch,
    cachedProtection: vi.fn(protection),
    isProtectedSite: vi.fn(async (partition: string, url: string) => protection(partition, url)),
  };
  const gateway = createAgentBrowserGateway({
    runtime, browser, markAgent, approve, caller: () => caller, resolveTabId: (id) => id ?? tab.id,
    documentId: () => document, approvalTimeoutMs: 50, canAccessProtected: () => active,
  });
  return {
    tab, gateway, browser, approve, runtime, markAgent, navigate, shot,
    switchCaller: () => { caller = "agent-two"; },
    revoke: () => { epoch++; },
    disconnect: () => { active = false; },
    replace: () => { document = "new document"; },
  };
}

afterEach(() => { vi.useRealTimers(); });

describe("agent browser gateway", () => {
  it("masks both list surfaces and does not prompt just to list", () => {
    const { gateway, approve } = setup();
    for (const item of [gateway.listTabs()[0], gateway.list()[0]]) {
      expect(item).toMatchObject({ id: tabId, protected: true, title: "Protected site", url: "" });
      expect(JSON.stringify(item)).not.toContain("Private title");
    }
    expect(approve).not.toHaveBeenCalled();
  });

  it("does not release synchronous read results while approval is pending or denied", async () => {
    const { gateway, browser, approve } = setup();
    expect(() => gateway.getDiagnostics()).toThrow(/approval/u);
    expect(() => gateway.diagnostics()).toThrow(/approval/u);
    expect(() => gateway.getLastCapture()).toThrow(/approval/u);
    expect(browser.getDiagnostics).not.toHaveBeenCalled();
    expect(browser.diagnostics).not.toHaveBeenCalled();
    expect(browser.getLastCapture).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(approve).toHaveBeenCalledTimes(2));
  });

  it("supports retrying synchronous MCP reads after approval without sharing grants with CLI or another caller", async () => {
    const { gateway, approve, switchCaller, markAgent, browser } = setup();
    approve.mockResolvedValue(true);
    expect(() => gateway.getDiagnostics()).toThrow(/approval/u);
    await vi.waitFor(() => expect(gateway.listTabs()[0].url).toBe(secret));
    expect(gateway.getDiagnostics()?.url).toBe(secret);
    expect(browser.getDiagnostics).toHaveBeenCalledWith(tabId, undefined);
    expect(markAgent).toHaveBeenCalledWith(tabId);
    expect(gateway.list()[0].url).toBe("");
    switchCaller();
    expect(gateway.listTabs()[0].url).toBe("");
    expect(approve).toHaveBeenCalledWith({
      site: "example.org", profileId: "work", caller: "agent-one", action: "getDiagnostics",
    });
  });

  it("rechecks caller and window availability even for an unexpired grant", async () => {
    const { gateway, approve, disconnect } = setup();
    approve.mockResolvedValue(true);
    await gateway.captureScreenshot();
    disconnect();
    expect(gateway.listTabs()[0].url).toBe("");
    await expect(gateway.captureScreenshot()).rejects.toThrow(/approval/u);
    expect(approve).toHaveBeenCalledOnce();
  });

  it("withholds protected failed-load URLs even on an unprotected document", () => {
    const { browser, gateway } = setup(publicPage);
    vi.mocked(browser.diagnostics).mockReturnValueOnce({
      available: true, url: publicPage, consoleMessages: [],
      failedLoads: [{ url: secret, errorCode: 404, errorDescription: "failed", timestamp: "" }],
    });
    expect(() => gateway.diagnostics()).toThrow(/approval/u);
  });

  it("gates all asynchronous tools before accessing a protected page", async () => {
    const { gateway, browser, markAgent, navigate, shot } = setup();
    for (const fn of [
      () => gateway.captureScreenshot(),
      () => gateway.screenshot(),
      () => gateway.inspect(),
      () => gateway.setInspectMode(tabId, true),
      () => gateway.navigate(tabId, publicPage),
      () => gateway.openUrl(publicPage),
      () => gateway.open(publicPage),
    ]) await expect(fn()).rejects.toThrow(/approval/u);
    expect(navigate).not.toHaveBeenCalled();
    expect(shot).not.toHaveBeenCalled();
    expect(browser.inspect).not.toHaveBeenCalled();
    expect(browser.setInspectMode).not.toHaveBeenCalled();
    expect(markAgent).not.toHaveBeenCalled();
  });

  it("checks both the requested URL and actual redirected destination for MCP and CLI", async () => {
    const { gateway, navigate, tab, approve } = setup(publicPage);
    await expect(gateway.navigate(tabId, secret)).rejects.toThrow(/approval/u);
    expect(navigate).not.toHaveBeenCalled();
    navigate.mockImplementation(async (id, url) => {
      tab.url = secret;
      return { id, url };
    });
    for (const fn of [() => gateway.openUrl(publicPage), () => gateway.open(publicPage)]) {
      tab.url = publicPage;
      await expect(fn()).rejects.toThrow(/approval/u);
    }
    expect(navigate).toHaveBeenCalledTimes(2);
    expect(approve).toHaveBeenLastCalledWith(expect.objectContaining({ caller: "cli", site: "example.org" }));
  });

  it("rejects captures spanning documents and rechecks the result URL", async () => {
    const { gateway, replace, shot, approve } = setup(publicPage);
    shot.mockResolvedValueOnce({ url: secret, dataUrl: "secret", width: 1, height: 1 });
    await expect(gateway.captureScreenshot()).rejects.toThrow(/approval/u);
    expect(approve).toHaveBeenCalledOnce();
    shot.mockImplementationOnce(async () => {
      replace();
      return { url: publicPage, dataUrl: "other", width: 1, height: 1 };
    });
    await expect(gateway.screenshot()).rejects.toThrow(/changed/u);
  });

  it("expires grants, isolates profiles and invalidates approvals after a jar change", async () => {
    vi.useFakeTimers();
    const { gateway, approve, revoke, tab } = setup();
    approve.mockResolvedValue(true);
    await gateway.captureScreenshot();
    expect(gateway.listTabs()[0].url).toBe(secret);
    expect(gateway.getLastCapture()).toBeNull();
    expect(approve).toHaveBeenCalledOnce();
    tab.profileId = "different";
    expect(gateway.listTabs()[0].url).toBe("");
    tab.profileId = "work";
    vi.advanceTimersByTime(900_000);
    expect(gateway.listTabs()[0].url).toBe("");
    await gateway.captureScreenshot();
    revoke();
    expect(gateway.listTabs()[0].url).toBe("");
    approve.mockImplementationOnce(async () => { revoke(); return true; });
    await expect(gateway.captureScreenshot()).rejects.toThrow(/approval/u);
    expect(gateway.listTabs()[0].url).toBe("");
  });

  it("fails closed on a missing window, lookup error or timed-out approval, including late grants", async () => {
    const { gateway, runtime, approve, shot } = setup();
    approve.mockRejectedValueOnce(new Error("No owner"));
    await expect(gateway.inspect()).rejects.toThrow(/approval/u);
    runtime.isProtectedSite.mockRejectedValueOnce(new Error("unreadable registry"));
    await expect(gateway.captureScreenshot()).rejects.toThrow(/approval/u);
    vi.useFakeTimers();
    let resolve!: (ok: boolean) => void;
    approve.mockReturnValueOnce(new Promise<boolean>((done) => { resolve = done; }));
    const denied = expect(gateway.captureScreenshot()).rejects.toThrow(/approval/u);
    await vi.advanceTimersByTimeAsync(51);
    await denied;
    resolve(true);
    await Promise.resolve();
    expect(gateway.listTabs()[0].url).toBe("");
    expect(shot).not.toHaveBeenCalled();
  });

  it.each(["localhost", "127.0.0.1", "[::1]"])("keeps %s development tabs accessible", async (host) => {
    const url = `http://${host}:8080/`;
    const { gateway, runtime, approve, markAgent } = setup(url);
    expect(gateway.listTabs()[0].url).toBe(url);
    expect(gateway.getDiagnostics()?.url).toBe(url);
    expect(await gateway.inspect()).toMatchObject({ url });
    expect(await gateway.captureScreenshot()).toMatchObject({ url });
    expect(runtime.isProtectedSite).not.toHaveBeenCalled();
    expect(approve).not.toHaveBeenCalled();
    expect(markAgent).toHaveBeenCalledWith(tabId);
  });
});
