// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import type { Cookie, Debugger, Session } from "electron";
import type { CdpCookie, HelperWindowRegistryApi, NormalizedCookieIdentity } from "../contracts";

const DEADLINE_MS = 10_000;
const HELPER_URL = "data:text/html,<!doctype html><title>cookie-sync</title>";
const leases = new WeakSet<Debugger>();

export class CookieSessionFatalError extends Error {
  override name = "CookieSessionFatalError";
}

export class CookieHelperRetirementError extends CookieSessionFatalError {}

export interface CookieClearStore {
  count(): Promise<number>;
  readAllCookies(): Promise<CdpCookie[]>;
  setCookie(identity: NormalizedCookieIdentity): Promise<void>;
  setCookies(identities: readonly NormalizedCookieIdentity[]): Promise<void>;
  deleteCookie(cookie: CdpCookie): Promise<void>;
  clear(): Promise<void>;
  dispose(): void;
}

function toCdpSameSite(sameSite: Cookie["sameSite"], secure: boolean): "Strict" | "Lax" | "None" | undefined {
  if (sameSite === "strict") return "Strict";
  if (sameSite === "lax") return "Lax";
  if (sameSite === "no_restriction" && secure) return "None";
  return undefined;
}

function toCdpCookieParam(identity: NormalizedCookieIdentity): Record<string, unknown> {
  const isHostPrefixed = identity.name.startsWith("__Host-");
  const hostOnly = isHostPrefixed || identity.hostOnly;
  const sameSite = toCdpSameSite(identity.sameSite, identity.secure);
  return {
    url: identity.url,
    name: identity.name,
    value: identity.value,
    ...(!hostOnly ? { domain: identity.domain } : {}),
    path: isHostPrefixed ? "/" : identity.path,
    secure: identity.secure,
    httpOnly: identity.httpOnly,
    ...(sameSite ? { sameSite } : {}),
    ...(identity.expirationDate !== undefined ? { expires: identity.expirationDate } : {}),
    ...(identity.partitionKey ? { partitionKey: identity.partitionKey } : {}),
  };
}

/** Own a dedicated target for the duration of a strict clear. Never expose cookie values. */
export async function openCookieClearStore(
  session: Session,
  registry: HelperWindowRegistryApi,
): Promise<CookieClearStore> {
  const win = registry.createHiddenHelperWindow(session);
  if (win.isDestroyed() || !win.webContents) {
    registry.retireHelperWindow(win);
    throw new CookieSessionFatalError("Cookie helper was destroyed during construction");
  }
  const contents = win.webContents;
  let agent: Debugger | undefined;
  let terminal: CookieSessionFatalError | undefined;
  const pending = new Set<(reason: Error) => void>();

  function retire(reason: CookieSessionFatalError) {
    if (terminal) return;
    terminal = reason;
    win.off("closed", onTargetLost);
    contents.off("destroyed", onTargetLost);
    if (agent) {
      agent.off("detach", onTargetLost);
      try {
        if (!contents.isDestroyed() && agent.isAttached()) agent.detach();
      } catch {
        // A concurrent target shutdown can make detach throw. Always retire the window.
      } finally {
        leases.delete(agent);
      }
    }
    try {
      registry.retireHelperWindow(win);
    } catch (cause) {
      terminal = new CookieHelperRetirementError("Could not retire cookie helper", { cause });
    } finally {
      // Reject only after synchronous retirement, before the caller can release the jar lock.
      for (const reject of pending) reject(terminal);
      pending.clear();
    }
  }

  function dispose() {
    retire(new CookieSessionFatalError("Cookie helper was disposed"));
    if (terminal instanceof CookieHelperRetirementError) throw terminal;
  }

  function onTargetLost() {
    retire(new CookieSessionFatalError("Cookie helper target was destroyed or detached"));
  }

  function assertLive() {
    if (!terminal && (win.isDestroyed() || contents.isDestroyed())) onTargetLost();
    if (terminal) throw terminal;
  }

  async function bounded<T>(operation: () => T | Promise<T>): Promise<T> {
    assertLive();
    let interrupt!: (reason: Error) => void;
    const interrupted = new Promise<never>((_, reject) => {
      interrupt = reject;
    });
    pending.add(interrupt);
    const timeout = () => retire(new CookieSessionFatalError("Cookie helper command timed out after 10s"));
    const start = performance.now();
    const timer = setTimeout(timeout, DEADLINE_MS);
    try {
      const result = await Promise.race([
        interrupted,
        Promise.resolve().then(() => {
          assertLive();
          return operation();
        }),
      ]);
      // Electron's attach() is synchronous. Its return can precede a delayed timers phase.
      if (performance.now() - start >= DEADLINE_MS) timeout();
      assertLive();
      return result;
    } catch (error) {
      if (
        /target (?:was )?closed|webcontents.*destroyed|object has been destroyed|debugger is not attached/i.test(
          String(error),
        )
      ) {
        onTargetLost();
      }
      assertLive();
      throw error;
    } finally {
      clearTimeout(timer);
      pending.delete(interrupt);
    }
  }

  try {
    win.once("closed", onTargetLost);
    contents.once("destroyed", onTargetLost);
    assertLive();
    if (contents.session !== session) throw new CookieSessionFatalError("Cookie helper session mismatch");
    await bounded(() => win.loadURL(HELPER_URL));
    const debuggerClient = contents.debugger;
    await bounded(() => {
      if (leases.has(debuggerClient) || debuggerClient.isAttached()) {
        throw new Error("Cookie helper debugger is already in use");
      }
      leases.add(debuggerClient);
      agent = debuggerClient;
      agent.once("detach", onTargetLost);
      return agent.attach();
    });

    return {
      async count() {
        const response: unknown = await bounded(() => debuggerClient.sendCommand("Network.getAllCookies"));
        if (!response || typeof response !== "object" || !("cookies" in response) || !Array.isArray(response.cookies)) {
          throw new Error("Invalid cookie count response");
        }
        return response.cookies.length;
      },
      async readAllCookies() {
        const response: unknown = await bounded(() => debuggerClient.sendCommand("Network.getAllCookies"));
        if (!response || typeof response !== "object" || !("cookies" in response) || !Array.isArray(response.cookies)) {
          throw new Error("Invalid cookie list response");
        }
        return response.cookies as CdpCookie[];
      },
      async setCookie(identity) {
        const result: unknown = await bounded(() =>
          debuggerClient.sendCommand("Network.setCookie", toCdpCookieParam(identity)),
        );
        if (result && typeof result === "object" && "success" in result && result.success === false) {
          throw new Error(`CDP rejected cookie ${identity.name}`);
        }
      },
      async setCookies(identities) {
        if (identities.length === 0) return;
        await bounded(() =>
          debuggerClient.sendCommand("Network.setCookies", {
            cookies: identities.map(toCdpCookieParam),
          }),
        );
      },
      async deleteCookie(cookie) {
        await bounded(() =>
          debuggerClient.sendCommand("Network.deleteCookies", {
            name: cookie.name,
            domain: cookie.domain,
            path: cookie.path,
            ...(cookie.partitionKey ? { partitionKey: cookie.partitionKey } : {}),
          }),
        );
      },
      async clear() {
        // A jar-wide clear also covers opaque partitions with no addressable deletion key.
        const result: unknown = await bounded(() => debuggerClient.sendCommand("Network.clearBrowserCookies"));
        if (result && typeof result === "object" && "success" in result && result.success === false) {
          throw new Error("CDP refused to clear cookies");
        }
      },
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
