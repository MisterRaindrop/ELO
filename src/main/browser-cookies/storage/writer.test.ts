import { EventEmitter } from "node:events";
import type { BrowserWindow, Session } from "electron";
import { describe, expect, it, vi } from "vitest";
import type { CdpCookie, HelperWindowRegistryApi, SourceCookieToWrite } from "../contracts";
import { createCookieStorageEngine } from "./index";

function createFakeCdpHarness(initialCookies: CdpCookie[] = []) {
  const jar = new Map<string, CdpCookie>();
  const keyOf = (c: { name: string; domain: string; path: string }) => `${c.name}\0${c.domain}\0${c.path}`;
  for (const c of initialCookies) jar.set(keyOf(c), { ...c });

  let attached = false;
  const debuggerEmitter = new EventEmitter();
  const debuggerClient = Object.assign(debuggerEmitter, {
    isAttached: () => attached,
    attach: vi.fn(() => {
      attached = true;
    }),
    detach: vi.fn(() => {
      attached = false;
    }),
    sendCommand: vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "Network.getAllCookies") {
        return { cookies: [...jar.values()] };
      }
      if (method === "Network.setCookies") {
        const list = (params?.cookies as Array<Record<string, unknown>>) ?? [];
        for (const item of list) {
          const url = new URL(String(item.url));
          const domain = typeof item.domain === "string" ? item.domain : url.hostname;
          const cookie: CdpCookie = {
            name: String(item.name),
            value: String(item.value),
            domain,
            path: String(item.path ?? "/"),
            expires: typeof item.expires === "number" ? item.expires : -1,
            httpOnly: Boolean(item.httpOnly),
            secure: Boolean(item.secure),
            session: item.expires === undefined,
            sameSite: item.sameSite as CdpCookie["sameSite"],
            ...(item.partitionKey ? { partitionKey: item.partitionKey as CdpCookie["partitionKey"] } : {}),
          };
          jar.set(keyOf(cookie), cookie);
        }
        return {};
      }
      if (method === "Network.setCookie") {
        const item = params ?? {};
        const url = new URL(String(item.url));
        const domain = typeof item.domain === "string" ? item.domain : url.hostname;
        const cookie: CdpCookie = {
          name: String(item.name),
          value: String(item.value),
          domain,
          path: String(item.path ?? "/"),
          expires: typeof item.expires === "number" ? item.expires : -1,
          httpOnly: Boolean(item.httpOnly),
          secure: Boolean(item.secure),
          session: item.expires === undefined,
        };
        jar.set(keyOf(cookie), cookie);
        return { success: true };
      }
      if (method === "Network.deleteCookies") {
        jar.delete(`${String(params?.name)}\0${String(params?.domain)}\0${String(params?.path ?? "/")}`);
        return {};
      }
      if (method === "Network.clearBrowserCookies") {
        jar.clear();
        return { success: true };
      }
      return {};
    }),
  });

  const flushStore = vi.fn(async () => undefined);
  const fakeSession = {
    cookies: {
      get: vi.fn(async () => [...jar.values()]),
      flushStore,
    },
    clearStorageData: vi.fn(async () => {
      jar.clear();
    }),
  } as unknown as Session;

  const helperRegistry: HelperWindowRegistryApi = {
    isHelperWindow: () => true,
    isCreatingHelperWindow: () => false,
    createHiddenHelperWindow: () => {
      let destroyed = false;
      const winEmitter = new EventEmitter();
      const wcEmitter = new EventEmitter();
      const win = Object.assign(winEmitter, {
        isDestroyed: () => destroyed,
        destroy: () => {
          destroyed = true;
        },
        loadURL: vi.fn(async () => undefined),
        webContents: Object.assign(wcEmitter, {
          isDestroyed: () => destroyed,
          session: fakeSession,
          debugger: debuggerClient,
        }),
      });
      return win as unknown as BrowserWindow;
    },
    retireHelperWindow: (win) => {
      win.destroy();
    },
  };

  return { jar, fakeSession, helperRegistry, debuggerClient, flushStore };
}

describe("CDP cookie writer", () => {
  it("writes cookies in batches, verifies via readback, removes authorized shadow, and never removes payroll.example.com", async () => {
    const { jar, fakeSession, helperRegistry, flushStore } = createFakeCdpHarness([
      {
        name: "sso_token",
        value: "old-gitlab-host-only",
        domain: "gitlab.example.com",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: true,
        session: true,
      },
      {
        name: "sso_token",
        value: "payroll-host-only",
        domain: "payroll.example.com",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: true,
        session: true,
      },
    ]);

    const engine = createCookieStorageEngine({ helperRegistry });
    const cookies: SourceCookieToWrite[] = [
      {
        url: "https://example.com/",
        name: "sso_token",
        value: "new-domain-sso",
        domain: ".example.com",
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "lax",
        partition: { status: "unpartitioned" },
      },
    ];

    const outcome = await engine.writeCookies(fakeSession, cookies, {
      scope: { mode: "host", host: "gitlab.example.com", includeDomainCookies: true },
      enableChips: false,
      enableShadowRemoval: true,
    });

    expect(outcome.confirmedCount).toBe(1);
    expect(outcome.rejectedCount).toBe(0);
    expect(flushStore).toHaveBeenCalledOnce();
    // gitlab.example.com old host-only shadow was removed, payroll.example.com was preserved!
    expect(jar.has("sso_token\0.example.com\0/")).toBe(true);
    expect(jar.has("sso_token\0gitlab.example.com\0/")).toBe(false);
    expect(jar.has("sso_token\0payroll.example.com\0/")).toBe(true);
  });

  it("skips partitioned cookies when enableChips is false", async () => {
    const { fakeSession, helperRegistry } = createFakeCdpHarness();
    const engine = createCookieStorageEngine({ helperRegistry });
    const outcome = await engine.writeCookies(
      fakeSession,
      [
        {
          url: "https://gitlab.example.com/",
          name: "chips_sid",
          value: "abc",
          domain: "gitlab.example.com",
          path: "/",
          secure: true,
          httpOnly: true,
          sameSite: "no_restriction",
          partition: {
            status: "partitioned",
            partitionKey: { topLevelSite: "https://gitlab.example.com", hasCrossSiteAncestor: true },
          },
        },
      ],
      {
        scope: { mode: "host", host: "gitlab.example.com", includeDomainCookies: true },
        enableChips: false,
        enableShadowRemoval: false,
      },
    );

    expect(outcome.confirmedCount).toBe(0);
    expect(outcome.partitionSkippedCount).toBe(1);
  });
});
