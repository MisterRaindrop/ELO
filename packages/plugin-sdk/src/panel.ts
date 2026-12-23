export type PanelLanguage = "en" | "zh-CN";
export type PluginSettingsTarget = "knowledge" | "providerAccounts" | "agents";

export interface PanelBridgeTransport {
  plugin: {
    request(name: string, input?: unknown, options?: { timeoutMs?: number }): Promise<unknown>;
    on(event: string, listener: (payload: unknown) => void): () => void;
  };
  shell: {
    getLanguage(): Promise<PanelLanguage>;
    onLanguageChanged(listener: (language: PanelLanguage) => void): () => void;
    openExternal(url: string): Promise<void>;
    openSettings(target: PluginSettingsTarget): Promise<void>;
  };
}

export interface PanelBridge extends PanelBridgeTransport {
  plugin: {
    request<Result = unknown>(name: string, input?: unknown, options?: { timeoutMs?: number }): Promise<Result>;
    on<Payload = unknown>(event: string, listener: (payload: Payload) => void): () => void;
  };
}

/** Wraps ELO's injected window.moshi bridge. Pass a transport explicitly in standalone previews. */
export function createPanelBridge(transport?: PanelBridgeTransport): PanelBridge {
  const bridge = transport ?? (globalThis as { window?: { moshi?: PanelBridgeTransport } }).window?.moshi;
  if (!bridge) throw new Error("ELO panel bridge is unavailable");
  return {
    plugin: {
      request: <Result>(name: string, input?: unknown, options?: { timeoutMs?: number }) =>
        bridge.plugin.request(name, input, options) as Promise<Result>,
      on: <Payload>(event: string, listener: (payload: Payload) => void) =>
        bridge.plugin.on(event, (payload) => listener(payload as Payload)),
    },
    shell: bridge.shell,
  };
}
