// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { homedir } from "node:os";
import { dialog, type BrowserWindow, type Session } from "electron";
import { floatingWorkspaceEventChannel } from "../../shared/settings/floating-workspace-channels";
import type { FloatingWorkspaceEvent } from "../../shared/floating-workspace";
import type { NetworkProxySettings } from "../../shared/network/network-proxy";
import type { BrowserSessionRuntimeApi } from "../browser-cookies/contracts";
import type { DaemonManager } from "../daemon/daemon-manager";
import type { ProxyEnvInput } from "../network/proxy-settings";
import { FloatingWorkspaceStore } from "./FloatingWorkspaceStore";
import { FloatingTerminalRuntime } from "./FloatingTerminalRuntime";
import { FloatingBrowserHost } from "./FloatingBrowserHost";
import { registerFloatingWorkspaceIpc } from "./register-floating-workspace-ipc";

export function installFloatingWorkspace(options: {
  dataDirectory: string;
  browserRuntime?: BrowserSessionRuntimeApi;
  daemon: DaemonManager;
  window(): BrowserWindow | null;
  trustedSender(event: Electron.IpcMainInvokeEvent): boolean;
  localTerminalProxyEnv?: () => Record<string, string>;
  initialProxySettings?: NetworkProxySettings;
  resolveProxyEnv?: ProxyEnvInput;
}): {
  dispose(): void;
  detach(): void;
  setProxy(settings: NetworkProxySettings, env?: ProxyEnvInput): Promise<void>;
  browserProxySession(): Session | null;
} {
  const pick = async (properties: Array<"openDirectory" | "openFile" | "createDirectory">, filters?: Electron.FileFilter[]): Promise<string | null> => {
    const owner = options.window(); if (!owner || owner.isDestroyed()) return null;
    const result = await dialog.showOpenDialog(owner, { properties, filters });
    return result.canceled ? null : result.filePaths[0] ?? null;
  };
  const store = new FloatingWorkspaceStore({ dataDirectory: options.dataDirectory, home: homedir(), pickDirectory: () => pick(["openDirectory", "createDirectory"]), pickDocument: () => pick(["openFile"], [{ name: "Markdown", extensions: ["md", "markdown"] }]) });
  const runtime = new FloatingTerminalRuntime(store, options.daemon, undefined, options.localTerminalProxyEnv);
  const emit = (event: FloatingWorkspaceEvent): void => { const owner = options.window(); if (owner && !owner.isDestroyed() && !owner.webContents.isDestroyed()) owner.webContents.send(floatingWorkspaceEventChannel, event); };
  const browser = new FloatingBrowserHost({
    owner: options.window,
    browserRuntime: options.browserRuntime,
    emit,
    initialProxySettings: options.initialProxySettings,
    resolveProxyEnv: options.resolveProxyEnv,
  });
  const stopData = runtime.manager.onData((chunk) => emit({ type: "terminal-data", ...chunk }));
  const stopExit = runtime.manager.onExit(({ connectionId }) => emit({ type: "terminal-exit", connectionId }));
  const unregister = registerFloatingWorkspaceIpc({ store, runtime, browser, browserRuntime: options.browserRuntime, trustedSender: options.trustedSender });
  const detach = (): void => { runtime.detach(); browser.detach(); };
  return {
    detach,
    setProxy: (settings, env) => browser.setProxy(settings, env),
    browserProxySession: () => browser.getProxySession(),
    dispose: () => { unregister(); stopData(); stopExit(); detach(); },
  };
}
