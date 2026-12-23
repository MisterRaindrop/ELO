import { describe, expect, it, vi } from "vitest";
import type { ProxySession } from "./electron-default-proxy-session";
import {
  getElectronProxyCredentialsForChallenge,
  handleElectronProxyLogin,
  separateElectronProxyCredentials,
} from "./electron-proxy-credentials";
import {
  applyProxySettingsToSession,
  awaitProxySessionApplication,
  isProxySessionApplicationReady,
} from "./proxy-settings";

function createFakeSession(resolveProxyImpl: (url: string) => string = () => "DIRECT"): {
  session: ProxySession;
  setProxyCalls: Array<{ mode?: string; proxyRules?: string; proxyBypassRules?: string }>;
  closeCount: () => number;
  clearAuthCount: () => number;
  probedUrls: string[];
} {
  const setProxyCalls: Array<{ mode?: string; proxyRules?: string; proxyBypassRules?: string }> = [];
  const probedUrls: string[] = [];
  let closed = 0;
  let clearedAuth = 0;
  const session: ProxySession = {
    resolveProxy: vi.fn(async (url: string) => {
      probedUrls.push(url);
      return resolveProxyImpl(url);
    }),
    setProxy: vi.fn(async (config) => {
      setProxyCalls.push(config);
    }),
    closeAllConnections: vi.fn(async () => {
      closed += 1;
    }),
    clearAuthCache: vi.fn(async () => {
      clearedAuth += 1;
    }),
  };
  return {
    session,
    setProxyCalls,
    closeCount: () => closed,
    clearAuthCount: () => clearedAuth,
    probedUrls,
  };
}

describe("electron-proxy-credentials", () => {
  it("separates inline HTTP(S) credentials and normalizes socks5h to Chromium socks5", () => {
    expect(separateElectronProxyCredentials("http://alice:p%40ss@proxy.local:8080")).toEqual({
      proxyRules: "http://proxy.local:8080",
      credentials: { host: "proxy.local", port: 8080, username: "alice", password: "p@ss" },
    });
    expect(separateElectronProxyCredentials("socks5h://proxy.local:1080")).toEqual({
      proxyRules: "socks5://proxy.local:1080",
      credentials: null,
    });
  });

  it("matches proxy login challenges for null webContents without leaking to unrelated webContents", async () => {
    const { session: defaultSession } = createFakeSession();
    const { session: otherSession } = createFakeSession();
    await applyProxySettingsToSession(defaultSession, {
      httpProxyUrl: "http://bob:secret@127.0.0.1:7890",
    });

    const preventDefault = vi.fn();
    const callback = vi.fn();
    handleElectronProxyLogin(
      { preventDefault },
      null,
      {},
      { isProxy: true, host: "127.0.0.1", port: 7890 },
      callback,
      [defaultSession],
    );
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith("bob", "secret");

    const otherPrevent = vi.fn();
    const otherCallback = vi.fn();
    handleElectronProxyLogin(
      { preventDefault: otherPrevent },
      { session: otherSession },
      {},
      { isProxy: true, host: "127.0.0.1", port: 7890 },
      otherCallback,
      [defaultSession],
    );
    expect(otherPrevent).not.toHaveBeenCalled();
    expect(otherCallback).not.toHaveBeenCalled();
  });
});

describe("proxy-settings", () => {
  it("marks session pending synchronously even while async env recovery is in flight", async () => {
    const { session } = createFakeSession();
    let releaseEnv!: (env: Record<string, string>) => void;
    const envPromise = new Promise<Record<string, string>>((resolve) => {
      releaseEnv = resolve;
    });
    const pending = applyProxySettingsToSession(
      session,
      { httpProxyUrl: "" },
      { env: () => envPromise },
    );
    expect(isProxySessionApplicationReady(session)).toBe(false);
    releaseEnv({ HTTPS_PROXY: "http://127.0.0.1:8888" });
    const result = await pending;
    expect(result).toEqual({ source: "env", proxyRules: "http://127.0.0.1:8888" });
    expect(isProxySessionApplicationReady(session)).toBe(true);
  });

  it("applies explicit settings, clears auth cache when credentials change or clear, and resets connections", async () => {
    const { session, setProxyCalls, closeCount, clearAuthCount } = createFakeSession();
    const result = await applyProxySettingsToSession(session, {
      httpProxyUrl: "http://user1:pass1@127.0.0.1:7890",
      httpProxyBypassRules: "localhost, *.internal",
    });

    expect(result).toEqual({
      source: "settings",
      proxyRules: "http://127.0.0.1:7890",
      proxyBypassRules: "localhost;*.internal",
    });
    expect(setProxyCalls).toEqual([
      {
        mode: "fixed_servers",
        proxyRules: "http://127.0.0.1:7890",
        proxyBypassRules: "localhost;*.internal",
      },
    ]);
    expect(closeCount()).toBe(1);
    expect(clearAuthCount()).toBe(1);
    expect(
      getElectronProxyCredentialsForChallenge(session, { isProxy: true, host: "127.0.0.1", port: 7890 }),
    ).toEqual({ host: "127.0.0.1", port: 7890, username: "user1", password: "pass1" });

    // Changing credentials on the same proxy address must clear Chromium auth cache again.
    await applyProxySettingsToSession(session, {
      httpProxyUrl: "http://user2:pass2@127.0.0.1:7890",
      httpProxyBypassRules: "localhost, *.internal",
    });
    expect(clearAuthCount()).toBe(2);
    expect(
      getElectronProxyCredentialsForChallenge(session, { isProxy: true, host: "127.0.0.1", port: 7890 }),
    ).toEqual({ host: "127.0.0.1", port: 7890, username: "user2", password: "pass2" });

    // Clearing back to system mode clears auth cache and stored credentials.
    const cleared = await applyProxySettingsToSession(session, { httpProxyUrl: "" }, { env: {} });
    expect(cleared).toEqual({ source: "none" });
    expect(clearAuthCount()).toBe(3);
    expect(
      getElectronProxyCredentialsForChallenge(session, { isProxy: true, host: "127.0.0.1", port: 7890 }),
    ).toBeNull();
    expect(await awaitProxySessionApplication(session)).toBe(true);
  });

  it("detects HTTP-only system proxies and re-probes system proxy even after an env proxy was pinned", async () => {
    let systemMode: "direct" | "http-only" = "direct";
    const { session, probedUrls } = createFakeSession((url) => {
      if (systemMode === "http-only" && url.startsWith("http://")) {
        return "PROXY 127.0.0.1:7890";
      }
      return "DIRECT";
    });

    const first = await applyProxySettingsToSession(
      session,
      { httpProxyUrl: "" },
      { env: { HTTPS_PROXY: "http://127.0.0.1:8888", NO_PROXY: "localhost,*.corp" } },
    );
    expect(first).toEqual({
      source: "env",
      proxyRules: "http://127.0.0.1:8888",
      proxyBypassRules: "localhost;*.corp",
    });
    expect(probedUrls).toEqual(["https://api.anthropic.com/", "http://example.com/"]);

    // Turn on HTTP-only system proxy later; re-applying empty settings must switch to system.
    systemMode = "http-only";
    const second = await applyProxySettingsToSession(
      session,
      { httpProxyUrl: "" },
      { env: { HTTPS_PROXY: "http://127.0.0.1:8888", NO_PROXY: "localhost,*.corp" } },
    );
    expect(second).toEqual({ source: "system" });
  });
});
