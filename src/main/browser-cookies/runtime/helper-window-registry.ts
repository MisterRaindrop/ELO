// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { BrowserWindow } from "electron";
import type { HelperWindowRegistryApi } from "../contracts";

export function createHelperWindowRegistry(): HelperWindowRegistryApi {
  const helpers = new WeakSet<BrowserWindow>();
  const retiring = new WeakSet<BrowserWindow>();
  let creatingHelperWindow = false;

  return {
    isHelperWindow: (win) => !!win && helpers.has(win),
    isCreatingHelperWindow: () => creatingHelperWindow,

    createHiddenHelperWindow(targetSession) {
      // Electron emits browser-window-created synchronously, even for a nested construction.
      const previous = creatingHelperWindow;
      creatingHelperWindow = true;
      try {
        const win = new BrowserWindow({
          show: false,
          width: 1,
          height: 1,
          focusable: false,
          skipTaskbar: true,
          webPreferences: {
            session: targetSession,
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            backgroundThrottling: false,
          },
        });
        helpers.add(win);
        win.once("closed", () => helpers.delete(win));
        return win;
      } finally {
        creatingHelperWindow = previous;
      }
    },

    retireHelperWindow(win) {
      if (!helpers.has(win) || retiring.has(win)) return;
      retiring.add(win);
      try {
        if (!win.isDestroyed()) win.destroy();
        helpers.delete(win);
      } finally {
        // A failed destroy must leave the live window classified and eligible for retry.
        retiring.delete(win);
      }
    },
  };
}
