import { useSyncExternalStore, type ReactNode } from "react";
import {
  CODE_EDITOR_SETTINGS_STORAGE_KEY,
  loadCodeEditorSettings,
  saveCodeEditorSettings,
  subscribeCodeEditorSettings,
} from "../../../shared/code-editor-settings";
import {
  defaultVoiceFeatureSettings,
  parseVoiceFeatureSettingsPatch,
  voiceFeatureChannels,
  type VoiceFeatureSettings,
} from "../../../shared/voice-settings";
import { BUILTIN_CODE_PLUGINS } from "../workbench/surfaces/CodeWorkbenchPluginRegistry";

export const VOICE_INPUT_PLUGIN = BUILTIN_CODE_PLUGINS.find(plugin => plugin.id === "voice-input")!;

const fallbackStorageKey = "moshi-hub.voice-feature-settings.v1";

function readStorage(key: string): string | null {
  try { return globalThis.window?.localStorage.getItem(key) ?? null; }
  catch { return null; }
}

function parseStored(raw: string | null): unknown {
  try { return raw === null ? undefined : JSON.parse(raw); }
  catch { return undefined; }
}

function readLegacyToggle(): boolean | undefined {
  const stored = parseStored(readStorage(CODE_EDITOR_SETTINGS_STORAGE_KEY)) as { voicePluginEnabled?: unknown } | undefined;
  if (typeof stored?.voicePluginEnabled === "boolean") return stored.voicePluginEnabled;
}

function readMainSettings(value: unknown): VoiceFeatureSettings | undefined {
  const settings = parseVoiceFeatureSettingsPatch(value);
  if (settings.realtimeVoiceEnabled !== undefined) return { ...defaultVoiceFeatureSettings, ...settings };
}

function isMissingChannel(error: unknown): boolean {
  return error instanceof Error && /Unsupported IPC channel:|No handler registered for/u.test(error.message);
}

function createSettingsStore(bridge?: Window["moshi"]) {
  let mainSettings: VoiceFeatureSettings | undefined;
  let localSettings: VoiceFeatureSettings = defaultVoiceFeatureSettings;
  let localRaw: string | null | undefined;
  let observedLegacy: boolean;
  let localOnly = !bridge?.invoke;
  let migrationHandled = false;
  let queue: Promise<unknown> = Promise.resolve();
  const listeners = new Set<() => void>();
  let stopListening: (() => void) | undefined;

  const notify = (): void => { for (const listener of listeners) listener(); };
  const getSnapshot = (): VoiceFeatureSettings => {
    if (mainSettings) return mainSettings;
    const raw = readStorage(fallbackStorageKey);
    const realtimeVoiceEnabled = loadCodeEditorSettings().voicePluginEnabled;
    if (raw !== localRaw || realtimeVoiceEnabled !== localSettings.realtimeVoiceEnabled) {
      localRaw = raw;
      localSettings = {
        ...defaultVoiceFeatureSettings,
        ...parseVoiceFeatureSettingsPatch(parseStored(raw)),
        realtimeVoiceEnabled,
      };
    }
    return localSettings;
  };

  const writeLegacy = (enabled: boolean, explicit = false): void => {
    observedLegacy = enabled;
    const editorSettings = loadCodeEditorSettings();
    if (editorSettings.voicePluginEnabled !== enabled || (explicit && readLegacyToggle() === undefined)) {
      saveCodeEditorSettings({ ...editorSettings, voicePluginEnabled: enabled });
    }
  };

  const publish = (settings: VoiceFeatureSettings): VoiceFeatureSettings => {
    mainSettings = settings;
    writeLegacy(settings.realtimeVoiceEnabled);
    notify();
    return settings;
  };

  const refresh = async (): Promise<void> => {
    if (localOnly || !bridge) return;
    let settings: VoiceFeatureSettings | undefined;
    try {
      settings = readMainSettings(await bridge.invoke(voiceFeatureChannels.get));
    } catch (error) {
      if (!isMissingChannel(error)) throw error;
    }
    if (!settings) {
      if (mainSettings) throw new Error("Voice feature settings are unavailable");
      localOnly = true;
      return;
    }
    if (!migrationHandled) {
      const legacy = readLegacyToggle();
      if (legacy !== undefined) {
        try {
          const migrated = await bridge.invoke(voiceFeatureChannels.migrateLegacyToggle, legacy);
          settings = readMainSettings(migrated) ?? settings;
        } catch (error) {
          if (!isMissingChannel(error)) throw error;
        }
      }
      migrationHandled = true;
    }
    publish(settings);
  };

  const enqueue = <T,>(operation: () => Promise<T>): Promise<T> => {
    const result = queue.then(operation);
    queue = result.catch(() => undefined);
    return result;
  };

  const updateLocal = (patch: Partial<VoiceFeatureSettings>): VoiceFeatureSettings => {
    const { realtimeVoiceEnabled, ...features } = patch;
    if (Object.keys(features).length) {
      const current = parseVoiceFeatureSettingsPatch(parseStored(readStorage(fallbackStorageKey)));
      try {
        window.localStorage.setItem(fallbackStorageKey, JSON.stringify({
          ...current,
          ...features,
          providerCrossSessionConsent: { ...current.providerCrossSessionConsent, ...features.providerCrossSessionConsent },
        }));
      } catch { /* Local storage may be unavailable in a restricted window. */ }
    }
    if (realtimeVoiceEnabled !== undefined) writeLegacy(realtimeVoiceEnabled, true);
    notify();
    return getSnapshot();
  };

  const update = (value: Partial<VoiceFeatureSettings>): Promise<VoiceFeatureSettings> => {
    const patch = parseVoiceFeatureSettingsPatch(value);
    if (!Object.keys(patch).length) return Promise.resolve(getSnapshot());
    if (localOnly) return Promise.resolve(updateLocal(patch));
    return enqueue(async () => {
      if (!mainSettings) await refresh();
      if (localOnly || !bridge) return updateLocal(patch);
      const settings = readMainSettings(await bridge.invoke(voiceFeatureChannels.set, patch));
      if (!settings) throw new Error("Voice feature settings are unavailable");
      return publish(settings);
    });
  };

  const syncFromMain = (): void => {
    if (!localOnly) void enqueue(refresh).catch(() => undefined);
  };

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    if (listeners.size === 1) {
      observedLegacy = loadCodeEditorSettings().voicePluginEnabled;
      const onStorage = (event: StorageEvent): void => {
        if (event.key === CODE_EDITOR_SETTINGS_STORAGE_KEY || event.key === null) {
          observedLegacy = loadCodeEditorSettings().voicePluginEnabled;
          syncFromMain();
        }
        if (localOnly && (event.key === fallbackStorageKey || event.key === CODE_EDITOR_SETTINGS_STORAGE_KEY || event.key === null)) {
          notify();
        }
      };
      // A different window's legacy mirror is a signal to read main, not a new write.
      window.addEventListener("storage", onStorage);
      window.addEventListener("focus", syncFromMain);
      const unsubscribeEditor = subscribeCodeEditorSettings(({ voicePluginEnabled }) => {
        if (voicePluginEnabled === observedLegacy) return;
        observedLegacy = voicePluginEnabled;
        if (localOnly) notify();
        else void update({ realtimeVoiceEnabled: voicePluginEnabled }).catch(() => {
          if (mainSettings && observedLegacy === voicePluginEnabled) writeLegacy(mainSettings.realtimeVoiceEnabled);
        });
      });
      stopListening = () => {
        unsubscribeEditor();
        window.removeEventListener("storage", onStorage);
        window.removeEventListener("focus", syncFromMain);
      };
      syncFromMain();
    }
    return () => {
      listeners.delete(listener);
      if (!listeners.size) stopListening?.();
    };
  };
  return { getSnapshot, subscribe, update };
}

const fallbackStore = createSettingsStore();
const bridgeStores = new WeakMap<Window["moshi"], ReturnType<typeof createSettingsStore>>();

function settingsStore(): ReturnType<typeof createSettingsStore> {
  const bridge = globalThis.window?.moshi;
  if (!bridge?.invoke) return fallbackStore;
  let store = bridgeStores.get(bridge);
  if (!store) {
    store = createSettingsStore(bridge);
    bridgeStores.set(bridge, store);
  }
  return store;
}

export function useVoiceFeatureSettings(): VoiceFeatureSettings {
  const { subscribe, getSnapshot } = settingsStore();
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function updateVoiceFeatureSettings(patch: Partial<VoiceFeatureSettings>): Promise<VoiceFeatureSettings> {
  return settingsStore().update(patch);
}

export function setVoicePluginEnabled(enabled: boolean): void {
  void updateVoiceFeatureSettings({ realtimeVoiceEnabled: enabled }).catch(() => undefined);
}

export function useVoicePluginEnabled(): boolean {
  return useVoiceFeatureSettings().realtimeVoiceEnabled;
}

// WorkbenchShell uses the presence of this node to decide whether to show its Voice button.
export function renderVoicePlugin(enabled: boolean, sidebar: ReactNode): ReactNode {
  return enabled ? sidebar : null;
}
