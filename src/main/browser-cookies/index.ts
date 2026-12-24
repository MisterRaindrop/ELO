import { session } from "electron";
import { manualCookieSites, writeManualCookies } from "../surface-workbench/BrowserAgentBridge";
import { createCookieRefreshService } from "./refresh";
import { createBrowserSessionRuntime as assembleRuntime } from "./runtime/browser-session-runtime";
import { createHelperWindowRegistry } from "./runtime/helper-window-registry";
import { createSessionCookieRestore } from "./session-restore";
import { checkSecureStorage } from "./session-restore/snapshot-store";
import { createBrowserCookieSettingsStore } from "./settings";
import { createSignInImportOffers } from "./sign-in-import";
import { createExternalCookieSources } from "./sources";
import { createCookieStorageEngine } from "./storage";

export { createAgentBrowserGateway } from "./runtime/agent-browser-gateway";
export { isolateHelperWindow, isHelperWindow } from "./runtime/browser-session-runtime";
export type { BrowserSessionRuntimeApi } from "./contracts";

export function createBrowserSessionRuntime(options: { dataDirectory: string; log?: (msg: string) => void }) {
  const { dataDirectory, log } = options;
  const storage = createCookieStorageEngine({ helperRegistry: createHelperWindowRegistry(), log });
  const sources = createExternalCookieSources({ log });
  const settings = createBrowserCookieSettingsStore({
    dataDirectory, checkSecureStorage,
    onKeepSessionCookiesChanged: (enabled) => sessionRestore.setEnabled(enabled),
  });
  const sessionRestore = createSessionCookieRestore({
    dataDirectory, storage, log, isEnabled: () => settings.getSettings().browserKeepSessionCookies,
  });
  return assembleRuntime({
    dataDirectory, storage, settings, sessionRestore, sources,
    offers: createSignInImportOffers({ settings, sources, log }),
    refresh: createCookieRefreshService({ dataDirectory, log }),
    getSession: (partition) => session.fromPartition(partition),
    manualImport: writeManualCookies,
    manualSites: manualCookieSites,
  });
}
