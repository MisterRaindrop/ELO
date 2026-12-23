export * from "./core-launcher";
export * from "./core-bridge";
export * from "./ipc-routing-table";
export * from "./ipc-domain-proxy";
export * from "./window-shell";
export * from "./web-hosts";
export * from "./external-plugin-worker-host";
export * from "./updater-shell";

import type { IpcMain, IpcMainInvokeEvent } from "electron";
import {
  CoreLauncher,
  ShellServicesRegistry,
  type CoreHandshakeResponse,
  type CoreLauncherOptions,
  type ShellBrowserRequestParams,
} from "./core-launcher";
import {
  ExternalPluginWorkerHost,
  type ExternalPluginWorkerHostOptions,
} from "./external-plugin-worker-host";
import { registerPluginInstallIpc, ThirdPartyPluginInstaller } from "./plugin-installer";
import { UpdaterShell, type UpdaterShellOptions } from "./updater-shell";
import { WebHostFacade, type WebHostFacadeOptions } from "./web-hosts";
import { WindowShell, type WindowShellOptions } from "./window-shell";

export interface CreateThinShellOptions {
  core: Omit<CoreLauncherOptions, "shellServices">;
  window: Omit<WindowShellOptions, "onBrowserRequest"> & {
    onBrowserRequest?: (params: ShellBrowserRequestParams, signal: AbortSignal) => Promise<unknown>;
  };
  webHosts?: WebHostFacadeOptions;
  externalPlugins?: ExternalPluginWorkerHostOptions;
  pluginInstaller?: PluginInstallerIpcOptions;
  updater?: UpdaterShellOptions;
}

export interface PluginInstallerIpcOptions {
  dataDirectory: string;
  ipcMain: Pick<IpcMain, "handle" | "removeHandler">;
  trustedSender: (event: IpcMainInvokeEvent) => boolean;
}

export function mountThirdPartyPluginInstaller(options: PluginInstallerIpcOptions): () => void {
  const installer = new ThirdPartyPluginInstaller(options.dataDirectory);
  return registerPluginInstallIpc(options.ipcMain, installer, options.trustedSender);
}

export interface ThinShell {
  readonly core: CoreLauncher;
  readonly windowShell: WindowShell;
  readonly webHosts: WebHostFacade | null;
  readonly externalPlugins: ExternalPluginWorkerHost | null;
  readonly updater: UpdaterShell | null;
  readonly shellServicesRegistry: ShellServicesRegistry;
  start(): Promise<CoreHandshakeResponse>;
  shutdown(): Promise<void>;
}

/**
 * Composition root assembling the decoupled Thin Electron Shell ready for Gate 2 wiring in
 * `src/main/index.ts`. External plugin workers remain strictly lazy (0 processes spawned at start).
 */
export function createThinShell(options: CreateThinShellOptions): ThinShell {
  const shellServicesRegistry = options.core.shellServicesRegistry ?? new ShellServicesRegistry();
  const webHosts = options.webHosts ? new WebHostFacade(options.webHosts) : null;

  const windowShell = new WindowShell({
    ...options.window,
    onBrowserRequest: async (params, signal) => {
      if (options.window.onBrowserRequest) {
        return await options.window.onBrowserRequest(params, signal);
      }
      if (webHosts) {
        return await webHosts.handleBrowserRequest(params, signal);
      }
      throw new Error("no browser request handler configured");
    },
  });

  const externalPlugins = options.externalPlugins
    ? new ExternalPluginWorkerHost(options.externalPlugins)
    : null;

  const updater = options.updater ? new UpdaterShell(options.updater) : null;

  const core = new CoreLauncher({
    ...options.core,
    shellServices: windowShell,
    shellServicesRegistry,
  });
  const disposePluginInstaller = options.pluginInstaller
    ? mountThirdPartyPluginInstaller(options.pluginInstaller)
    : undefined;

  return {
    core,
    windowShell,
    webHosts,
    externalPlugins,
    updater,
    shellServicesRegistry,

    async start(): Promise<CoreHandshakeResponse> {
      return await core.start();
    },

    async shutdown(): Promise<void> {
      disposePluginInstaller?.();
      await Promise.allSettled([
        externalPlugins?.disposeAll() ?? Promise.resolve(),
        core.stop(),
      ]);
      webHosts?.dispose();
      updater?.dispose();
      windowShell.dispose();
    },
  };
}
