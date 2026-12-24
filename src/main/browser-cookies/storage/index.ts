import type { Session } from "electron";
import type { CookieStorageEngineApi, HelperWindowRegistryApi } from "../contracts";
import { createHelperWindowRegistry } from "../runtime/helper-window-registry";
import { CookieHelperRetirementError, openCookieClearStore } from "./cdp-store";
import { isGoogleSourceBoundCookie } from "./exclusions";
import { writeCookiesWithRegistry } from "./writer";

async function nativeCount(session: Session): Promise<number> {
  const cookies = await session.cookies.get({});
  if (!Array.isArray(cookies)) throw new Error("Invalid Electron cookie count response");
  return cookies.length;
}

function verifyEmpty(remaining: number) {
  if (remaining !== 0) throw new Error(`Cookie clear incomplete: ${remaining} remaining`);
}

async function clearStrict(session: Session, registry: HelperWindowRegistryApi, log?: (msg: string) => void) {
  let before: number | undefined;
  try {
    const store = await openCookieClearStore(session, registry);
    try {
      before = await store.count();
      await store.clear();
      verifyEmpty(await store.count());
    } finally {
      store.dispose();
    }
  } catch (cdpError) {
    if (cdpError instanceof CookieHelperRetirementError) throw cdpError;
    log?.("CDP cookie clear failed. Retrying with Electron cookie storage.");
    try {
      // Preserve the original count if a failed CDP command already removed some cookies.
      const hadCdpCount = before !== undefined;
      before ??= await nativeCount(session);
      await session.clearStorageData({ storages: ["cookies"] });
      verifyEmpty(await nativeCount(session));
      if (hadCdpCount) {
        // An Electron-only view may omit partitions that were visible in the original count.
        const check = await openCookieClearStore(session, registry);
        try {
          verifyEmpty(await check.count());
        } finally {
          check.dispose();
        }
      }
    } catch (nativeError) {
      throw new AggregateError([cdpError, nativeError], "Could not verify a complete cookie clear");
    }
  }
  // A failed flush must propagate without triggering a second destructive pass.
  await session.cookies.flushStore();
  return { cleared: before, remaining: 0 };
}

export function createCookieStorageEngine(
  options: { helperRegistry?: HelperWindowRegistryApi; log?: (msg: string) => void } = {},
): CookieStorageEngineApi {
  const helperRegistry = options.helperRegistry ?? createHelperWindowRegistry();
  return {
    helperRegistry,
    isGoogleSourceBoundCookie,
    clearSessionCookiesStrict: (session) => clearStrict(session, helperRegistry, options.log),
    async readAllCookiesViaCdp(session) {
      const store = await openCookieClearStore(session, helperRegistry);
      try {
        return await store.readAllCookies();
      } finally {
        store.dispose();
      }
    },
    writeCookies: (session, cookies, writeOptions) =>
      writeCookiesWithRegistry(session, cookies, writeOptions, helperRegistry),
  };
}
