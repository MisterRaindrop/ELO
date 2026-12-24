import { EventEmitter } from "node:events";
import type { BrowserWindow, Session } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CookieWriteOptions, HelperWindowRegistryApi, SourceCookieToWrite } from "../contracts";
import { CookieHelperRetirementError, CookieSessionFatalError, openCookieClearStore } from "./cdp-store";
import { createCookieStorageEngine } from "./index";

vi.mock("electron", () => ({ BrowserWindow: vi.fn() }));

function fixture() {
  const log = vi.fn();
  const events: string[] = [];
  const cookies = {
    get: vi.fn(async (_filter: object): Promise<object[]> => []),
    flushStore: vi.fn(async () => {
      events.push("flush");
    }),
  };
  const clearStorageData = vi.fn(async (_options: object) => {
    events.push("native");
  });
  const session = { cookies, clearStorageData } as unknown as Session;
  const loadURL = vi.fn(async (_url: string) => {});
  const attach = vi.fn<() => void | Promise<void>>();
  const detach = vi.fn();
  const sendCommand = vi.fn<(method: string) => Promise<unknown>>();
  const windows: EventEmitter[] = [];
  const targets: EventEmitter[] = [];
  const debuggers: EventEmitter[] = [];
  const registry: HelperWindowRegistryApi = {
    isHelperWindow: () => true,
    isCreatingHelperWindow: () => false,
    createHiddenHelperWindow: vi.fn((target) => {
      expect(target).toBe(session);
      let attached = false;
      let destroyed = false;
      const agent = Object.assign(new EventEmitter(), {
        attach: () => {
          attached = true;
          return attach();
        },
        detach: () => {
          attached = false;
          agent.emit("detach");
          detach();
        },
        isAttached: () => attached,
        sendCommand,
      });
      const contents = Object.assign(new EventEmitter(), { debugger: agent, session, isDestroyed: () => destroyed });
      const win = Object.assign(new EventEmitter(), {
        webContents: contents,
        loadURL,
        isDestroyed: () => destroyed,
        destroy() {
          destroyed = true;
          events.push("destroy");
          contents.emit("destroyed");
          win.emit("closed");
        },
      });
      windows.push(win);
      targets.push(contents);
      debuggers.push(agent);
      return win as unknown as BrowserWindow;
    }),
    retireHelperWindow: vi.fn((win) => win.destroy()),
  };
  const engine = createCookieStorageEngine({ helperRegistry: registry, log });
  return {
    registry,
    session,
    log,
    events,
    cookies,
    loadURL,
    attach,
    detach,
    sendCommand,
    windows,
    targets,
    debuggers,
    clearStorageData,
    engine,
    clear: () => engine.clearSessionCookiesStrict(session),
    open: () => openCookieClearStore(session, registry),
  };
}

afterEach(() => vi.useRealTimers());

describe("CDP clear helper", () => {
  it("never sends a command to a helper in another session", async () => {
    const f = fixture();
    const create = f.registry.createHiddenHelperWindow;
    f.registry.createHiddenHelperWindow = (session) => {
      const win = create(session);
      Object.assign(win.webContents, { session: {} });
      return win;
    };
    await expect(f.open()).rejects.toThrow("session mismatch");
    expect(f.events).toEqual(["destroy"]);
    expect(f.sendCommand).not.toHaveBeenCalled();
  });

  it.each(["load", "attach", "command"] as const)("retires before rejection on a 10s %s timeout", async (phase) => {
    vi.useFakeTimers();
    const f = fixture();
    let resume!: () => void;
    const stall = new Promise<void>((resolve) => {
      resume = resolve;
    });
    if (phase === "load") f.loadURL.mockReturnValue(stall);
    if (phase === "attach") f.attach.mockReturnValue(stall);
    if (phase === "command") f.sendCommand.mockReturnValue(stall);
    const pending = f
      .open()
      .then((store) => store.clear())
      .catch((error) => {
        f.events.push("error");
        return error;
      });
    await vi.advanceTimersByTimeAsync(9999);
    expect(f.events).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toBeInstanceOf(CookieSessionFatalError);
    expect(f.events).toEqual(["destroy", "error"]);
    resume();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.attach).toHaveBeenCalledTimes(phase === "load" ? 0 : 1);
    expect(f.sendCommand).toHaveBeenCalledTimes(phase === "command" ? 1 : 0);
    expect(f.registry.retireHelperWindow).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["destroyed", "closed", "detach"])("interrupts outstanding work synchronously on %s", async (event) => {
    const f = fixture();
    f.sendCommand.mockReturnValue(new Promise(() => {}));
    const store = await f.open();
    const inFlight = store.count();
    await Promise.resolve();
    const target = event === "destroyed" ? f.targets[0] : event === "closed" ? f.windows[0] : f.debuggers[0];
    target.emit(event);
    expect(f.events).toEqual(["destroy"]);
    await expect(inFlight).rejects.toBeInstanceOf(CookieSessionFatalError);
    await expect(store.clear()).rejects.toBeInstanceOf(CookieSessionFatalError);
    store.dispose();
    expect(f.sendCommand).toHaveBeenCalledTimes(1);
    expect(f.registry.retireHelperWindow).toHaveBeenCalledTimes(1);
  });

  it("isolates a foreign debugger lease and never detaches it", async () => {
    const f = fixture();
    f.loadURL.mockImplementation(async () => {
      Object.assign(f.debuggers[0], { isAttached: () => true });
    });
    await expect(f.open()).rejects.toThrow("already in use");
    expect(f.attach).not.toHaveBeenCalled();
    expect(f.detach).not.toHaveBeenCalled();
    expect(f.events).toEqual(["destroy"]);
  });

  it("retires even when detach races with shutdown", async () => {
    const f = fixture();
    f.detach.mockImplementation(() => {
      throw new Error("already gone");
    });
    const store = await f.open();
    store.dispose();
    store.dispose();
    expect(f.events).toEqual(["destroy"]);
    expect(f.detach).toHaveBeenCalledTimes(1);
    expect(f.targets[0].listenerCount("destroyed")).toBe(0);
    expect(f.debuggers[0].listenerCount("detach")).toBe(0);
  });

  it("stops on an unretired helper even during a command timeout", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.sendCommand.mockReturnValue(new Promise(() => {}));
    vi.mocked(f.registry.retireHelperWindow).mockImplementation(() => {
      throw new Error("destroy failed");
    });
    const result = expect(f.clear()).rejects.toBeInstanceOf(CookieHelperRetirementError);
    await vi.advanceTimersByTimeAsync(10_000);
    await result;
    expect(f.clearStorageData).not.toHaveBeenCalled();
  });
});

describe("clearSessionCookiesStrict", () => {
  it("clears the entire jar, verifies the count, disposes and flushes", async () => {
    const f = fixture();
    f.sendCommand
      .mockResolvedValueOnce({
        cookies: [
          {},
          { partitionKey: { topLevelSite: "https://example.com", hasCrossSiteAncestor: true } },
          { partitionKeyOpaque: true },
        ],
      })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ cookies: [] });
    expect(f.engine.helperRegistry).toBe(f.registry);
    await expect(f.clear()).resolves.toEqual({ cleared: 3, remaining: 0 });
    expect(f.loadURL).toHaveBeenCalledWith("data:text/html,<!doctype html><title>cookie-sync</title>");
    expect(f.attach).toHaveBeenCalledTimes(1);
    expect(f.detach).toHaveBeenCalledTimes(1);
    expect(f.sendCommand.mock.calls.flat()).toEqual([
      "Network.getAllCookies",
      "Network.clearBrowserCookies",
      "Network.getAllCookies",
    ]);
    expect(f.events).toEqual(["destroy", "flush"]);
    expect(f.clearStorageData).not.toHaveBeenCalled();
  });

  it("uses a cookie-only native clear when CDP cannot start", async () => {
    const f = fixture();
    f.attach.mockImplementation(() => {
      throw new Error("unavailable");
    });
    f.cookies.get.mockResolvedValueOnce([{}, {}]).mockResolvedValueOnce([]);
    await expect(f.clear()).resolves.toEqual({ cleared: 2, remaining: 0 });
    expect(f.clearStorageData).toHaveBeenCalledWith({ storages: ["cookies"] });
    expect(f.cookies.get.mock.calls).toEqual([[{}], [{}]]);
    expect(f.events).toEqual(["destroy", "native", "flush"]);
    expect(f.log).toHaveBeenCalledOnce();
  });

  it("preserves the original count after a partial clear and verifies it with a new target", async () => {
    const f = fixture();
    f.sendCommand
      .mockResolvedValueOnce({ cookies: [{}, {}] })
      .mockRejectedValueOnce(new Error("partial failure"))
      .mockResolvedValueOnce({ cookies: [] });
    await expect(f.clear()).resolves.toEqual({ cleared: 2, remaining: 0 });
    expect(f.events).toEqual(["destroy", "native", "destroy", "flush"]);
  });

  it("rejects a residual partition even if Electron returns an empty jar", async () => {
    const f = fixture();
    f.sendCommand.mockResolvedValue({ cookies: [{ partitionKeyOpaque: true }] });
    await expect(f.clear()).rejects.toThrow("Could not verify");
    expect(f.events).toEqual(["destroy", "native", "destroy"]);
  });

  it.each(["delete", "read", "remaining"])("propagates native fallback failure at %s", async (step) => {
    const f = fixture();
    f.sendCommand.mockResolvedValue({}); // A missing cookies array is never an empty jar.
    if (step === "delete") f.clearStorageData.mockRejectedValue(new Error("denied"));
    if (step === "read") f.cookies.get.mockResolvedValueOnce([{}]).mockRejectedValueOnce(new Error("failed"));
    if (step === "remaining") f.cookies.get.mockResolvedValue([{}]);
    await expect(f.clear()).rejects.toBeInstanceOf(AggregateError);
    expect(f.cookies.flushStore).not.toHaveBeenCalled();
  });

  it("does not retry a destructive operation after a failed flush", async () => {
    const f = fixture();
    f.sendCommand.mockResolvedValue({ cookies: [] });
    f.cookies.flushStore.mockRejectedValue(new Error("disk full"));
    await expect(f.clear()).rejects.toThrow("disk full");
    expect(f.clearStorageData).not.toHaveBeenCalled();
    expect(f.sendCommand).toHaveBeenCalledTimes(3);
  });
});

describe("storage boundaries", () => {
  const row: SourceCookieToWrite = {
    url: "https://example.org/",
    domain: "example.org",
    name: "theme",
    value: "blue",
    secure: true,
    httpOnly: false,
    path: "/",
    sameSite: "strict",
    partition: { status: "unpartitioned" },
  };
  const options: CookieWriteOptions = {
    scope: { mode: "host", host: row.domain, includeDomainCookies: false },
    enableChips: false,
    enableShadowRemoval: false,
  };

  it("accounts for expired and skipped partitions without touching the jar", async () => {
    const f = fixture();
    const rows: SourceCookieToWrite[] = [
      { ...row, expirationDate: 1 },
      { ...row, partition: { status: "unreadable", reason: "unknown" } },
      {
        ...row,
        partition: {
          status: "partitioned",
          partitionKey: { topLevelSite: "https://example.com", hasCrossSiteAncestor: true },
        },
      },
    ];
    await expect(f.engine.writeCookies(f.session, rows, options)).resolves.toMatchObject({
      expiredCount: 1,
      partitionSkippedCount: 2,
      confirmedCount: 0,
      unknownCount: 0,
      rejectedCount: 0,
      confirmedKeys: [],
    });
    expect(f.windows).toHaveLength(0);
  });

  it("honors cancellation before creating a helper window", async () => {
    const f = fixture();
    await expect(f.engine.writeCookies(f.session, [row], { ...options, shouldContinue: () => false })).rejects.toThrow(
      "cancelled",
    );
    expect(f.windows).toHaveLength(0);
    expect(f.cookies.get).not.toHaveBeenCalled();
    expect(f.events).toEqual([]);
  });
});
