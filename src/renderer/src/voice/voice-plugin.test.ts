/// <reference types="vitest/jsdom" />
// @vitest-environment jsdom
import { createElement, useEffect } from "react";
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CODE_EDITOR_SETTINGS_STORAGE_KEY,
  loadCodeEditorSettings,
  saveCodeEditorSettings,
} from "../../../shared/code-editor-settings";
import {
  defaultVoiceFeatureSettings,
  voiceFeatureChannels,
  type VoiceFeatureSettings,
} from "../../../shared/voice-settings";
import {
  renderVoicePlugin,
  setVoicePluginEnabled,
  updateVoiceFeatureSettings,
  useVoiceFeatureSettings,
  useVoicePluginEnabled,
  VOICE_INPUT_PLUGIN,
} from "./voice-plugin";
import { WorkbenchShell } from "../workbench/WorkbenchShell";
import { createDefaultWorkbench } from "../workbench/workbench-state";

beforeEach(() => {
  vi.stubGlobal("localStorage", jsdom.window.localStorage);
});

afterEach(() => {
  cleanup();
  window.localStorage.removeItem(CODE_EDITOR_SETTINGS_STORAGE_KEY);
  window.localStorage.removeItem("moshi-hub.voice-feature-settings.v1");
  vi.unstubAllGlobals();
});

describe("Voice feature settings", () => {
  function mainProcess(initial: Partial<VoiceFeatureSettings> = {}, alreadyMigrated = false) {
    let settings = { ...defaultVoiceFeatureSettings, ...initial };
    const set = (patch: Partial<VoiceFeatureSettings>): VoiceFeatureSettings => {
      settings = {
        ...settings,
        ...patch,
        providerCrossSessionConsent: { ...settings.providerCrossSessionConsent, ...patch.providerCrossSessionConsent },
      };
      return settings;
    };
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      switch (channel) {
        case voiceFeatureChannels.get:
          return settings;
        case voiceFeatureChannels.migrateLegacyToggle:
          if (alreadyMigrated) return settings;
          alreadyMigrated = true;
          return set({ realtimeVoiceEnabled: payload as boolean });
        case voiceFeatureChannels.set:
          return set(payload as Partial<VoiceFeatureSettings>);
        default:
          throw new Error(`Unexpected channel: ${channel}`);
      }
    });
    vi.stubGlobal("moshi", { invoke });
    return { invoke, set };
  }

  it("migrates an explicit legacy toggle once across mounts and shares the main snapshot", async () => {
    window.localStorage.setItem(CODE_EDITOR_SETTINGS_STORAGE_KEY, JSON.stringify({ voicePluginEnabled: false, fontSize: 18 }));
    const { invoke } = mainProcess({ geminiLiveEnabled: true });
    const first = renderHook(useVoiceFeatureSettings);
    const second = renderHook(useVoiceFeatureSettings);
    await waitFor(() => expect(first.result.current).toMatchObject({ realtimeVoiceEnabled: false, geminiLiveEnabled: true }));
    expect(second.result.current).toEqual(first.result.current);
    expect(invoke.mock.calls.slice(0, 2)).toEqual([[voiceFeatureChannels.get], [voiceFeatureChannels.migrateLegacyToggle, false]]);
    first.unmount();
    second.unmount();
    renderHook(useVoiceFeatureSettings);
    await waitFor(() => expect(invoke.mock.calls.filter(([channel]) => channel === voiceFeatureChannels.get)).toHaveLength(2));
    expect(invoke.mock.calls.filter(([channel]) => channel === voiceFeatureChannels.migrateLegacyToggle)).toHaveLength(1);
    expect(loadCodeEditorSettings().fontSize).toBe(18);
  });

  it("keeps the main process decision when migration was completed by another window", async () => {
    window.localStorage.setItem(CODE_EDITOR_SETTINGS_STORAGE_KEY, JSON.stringify({ voicePluginEnabled: false }));
    const { invoke } = mainProcess({ realtimeVoiceEnabled: true }, true);
    const { result } = renderHook(useVoicePluginEnabled);
    await waitFor(() => expect(result.current).toBe(true));
    expect(invoke).toHaveBeenCalledWith(voiceFeatureChannels.migrateLegacyToggle, false);
    expect(loadCodeEditorSettings().voicePluginEnabled).toBe(true);
  });

  it("synchronizes realtime voice, permissions and local runtime settings without migrating defaults", async () => {
    const { invoke } = mainProcess({ providerCrossSessionConsent: { claude: true } });
    const first = renderHook(useVoiceFeatureSettings);
    const legacy = renderHook(useVoicePluginEnabled);
    await waitFor(() => expect(first.result.current.providerCrossSessionConsent).toEqual({ claude: true }));

    const permissionPatch = {
      geminiLiveEnabled: true,
      nativeToolsWriteEnabled: true,
      crossSessionReadEnabled: true,
      writeActionsEnabled: true,
      localRuntimeAutoStart: true,
      providerCrossSessionConsent: { codex: true },
    };
    await act(async () => {
      setVoicePluginEnabled(false);
      await updateVoiceFeatureSettings(permissionPatch);
    });
    expect(invoke).not.toHaveBeenCalledWith(voiceFeatureChannels.migrateLegacyToggle, expect.anything());
    expect(invoke.mock.calls.slice(1)).toEqual([
      [voiceFeatureChannels.set, { realtimeVoiceEnabled: false }],
      [voiceFeatureChannels.set, permissionPatch],
    ]);
    expect(legacy.result.current).toBe(false);
    expect(first.result.current).toEqual({
      ...defaultVoiceFeatureSettings,
      ...permissionPatch,
      realtimeVoiceEnabled: false,
      providerCrossSessionConsent: { claude: true, codex: true },
    });
    expect(loadCodeEditorSettings().voicePluginEnabled).toBe(false);
  });

  it("forwards the existing editor toggle and refreshes from main when a window regains focus", async () => {
    const { invoke, set } = mainProcess();
    const { result } = renderHook(useVoiceFeatureSettings);
    await act(async () => {
      saveCodeEditorSettings({ ...loadCodeEditorSettings(), voicePluginEnabled: false });
    });
    expect(invoke).toHaveBeenCalledWith(voiceFeatureChannels.set, { realtimeVoiceEnabled: false });
    expect(result.current.realtimeVoiceEnabled).toBe(false);

    set({ realtimeVoiceEnabled: true, writeActionsEnabled: true });
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(result.current).toMatchObject({ realtimeVoiceEnabled: true, writeActionsEnabled: true });
    expect(invoke.mock.calls.filter(([channel]) => channel === voiceFeatureChannels.set)).toHaveLength(1);
  });

  it("refreshes a legacy storage notification from main without writing stale data back", async () => {
    const { invoke, set } = mainProcess();
    const { result } = renderHook(useVoiceFeatureSettings);
    await act(async () => { await Promise.resolve(); });
    set({ geminiLiveEnabled: true });
    await act(async () => {
      window.localStorage.setItem(CODE_EDITOR_SETTINGS_STORAGE_KEY, JSON.stringify({ voicePluginEnabled: false }));
      window.dispatchEvent(new StorageEvent("storage", { key: CODE_EDITOR_SETTINGS_STORAGE_KEY }));
    });
    expect(result.current).toMatchObject({ realtimeVoiceEnabled: true, geminiLiveEnabled: true });
    expect(invoke).not.toHaveBeenCalledWith(voiceFeatureChannels.set, expect.anything());
    expect(loadCodeEditorSettings().voicePluginEnabled).toBe(true);
  });

  it("stores fallback settings when the preload exists without feature IPC support", async () => {
    const invoke = vi.fn((channel: string) => { throw new Error(`Unsupported IPC channel: ${channel}`); });
    vi.stubGlobal("moshi", { invoke });
    const { result, unmount } = renderHook(useVoiceFeatureSettings);
    await act(async () => {
      await updateVoiceFeatureSettings({ realtimeVoiceEnabled: false, geminiLiveEnabled: true, providerCrossSessionConsent: { codex: true } });
      await updateVoiceFeatureSettings({ providerCrossSessionConsent: { claude: false } });
    });
    expect(result.current).toMatchObject({
      realtimeVoiceEnabled: false, geminiLiveEnabled: true, providerCrossSessionConsent: { codex: true, claude: false },
    });
    const expected = result.current;
    unmount();
    expect(renderHook(useVoiceFeatureSettings).result.current).toEqual(expected);
    expect(invoke.mock.calls).toEqual([[voiceFeatureChannels.get]]);
  });

  it("keeps the last confirmed settings if an IPC update fails and allows a retry", async () => {
    const { invoke } = mainProcess();
    const { result } = renderHook(useVoiceFeatureSettings);
    await act(async () => { await Promise.resolve(); });
    invoke.mockRejectedValueOnce(new Error("write failed"));
    await act(async () => {
      await expect(updateVoiceFeatureSettings({ realtimeVoiceEnabled: false })).rejects.toThrow("write failed");
    });
    expect(result.current.realtimeVoiceEnabled).toBe(true);
    expect(loadCodeEditorSettings().voicePluginEnabled).toBe(true);
    await act(async () => { await updateVoiceFeatureSettings({ realtimeVoiceEnabled: false }); });
    expect(result.current.realtimeVoiceEnabled).toBe(false);
  });
});

describe("Voice Input plugin", () => {
  it("exposes localized metadata for the default-enabled editor toggle", () => {
    expect(VOICE_INPUT_PLUGIN).toMatchObject({
      id: "voice-input",
      name: { "zh-CN": "语音输入", en: "Voice Input" },
      description: { "zh-CN": expect.stringMatching(/[\u4e00-\u9fff]/), en: expect.stringMatching(/[a-z]/i) },
      kind: "toggle",
      settingKey: "voicePluginEnabled",
      defaultEnabled: true,
    });
  });

  it("enables Voice for fresh installations and settings saved before the toggle existed", () => {
    const fresh = renderHook(useVoicePluginEnabled);
    expect(fresh.result.current).toBe(true);
    fresh.unmount();
    window.localStorage.setItem(CODE_EDITOR_SETTINGS_STORAGE_KEY, JSON.stringify({ fontSize: 18 }));
    expect(renderHook(useVoicePluginEnabled).result.current).toBe(true);
  });

  it("persists just the requested change and restores it on the next mount", () => {
    const previous = saveCodeEditorSettings({ ...loadCodeEditorSettings(), fontSize: 18, autoSave: false });
    const { result, unmount } = renderHook(useVoicePluginEnabled);
    act(() => setVoicePluginEnabled(false));
    expect(result.current).toBe(false);
    expect(JSON.parse(window.localStorage.getItem(CODE_EDITOR_SETTINGS_STORAGE_KEY)!))
      .toEqual({ ...previous, voicePluginEnabled: false });

    unmount();
    const restored = renderHook(useVoicePluginEnabled);
    expect(restored.result.current).toBe(false);
    act(() => saveCodeEditorSettings({ ...loadCodeEditorSettings(), voicePluginEnabled: true }));
    expect(restored.result.current).toBe(true);
  });

  it("observes settings saved by another window", () => {
    const { result } = renderHook(useVoicePluginEnabled);
    act(() => {
      window.localStorage.setItem(CODE_EDITOR_SETTINGS_STORAGE_KEY, JSON.stringify({ voicePluginEnabled: false }));
      window.dispatchEvent(new StorageEvent("storage", { key: CODE_EDITOR_SETTINGS_STORAGE_KEY }));
    });
    expect(result.current).toBe(false);
  });

  it("persists an explicit enable on a fresh installation", () => {
    setVoicePluginEnabled(true);
    expect(JSON.parse(window.localStorage.getItem(CODE_EDITOR_SETTINGS_STORAGE_KEY)!))
      .toHaveProperty("voicePluginEnabled", true);
  });

  it("releases the sidebar and its workbench button until Voice is enabled again", () => {
    const onRelease = vi.fn();
    const workbench = createDefaultWorkbench("host");
    function Sidebar() {
      useEffect(() => () => { onRelease(); }, []);
      return createElement("div", null, "Voice discussion");
    }
    function Host() {
      return createElement(WorkbenchShell, {
        state: workbench, language: "en", loading: false, terminalContent: null, onChange: () => {},
        voiceContent: renderVoicePlugin(useVoicePluginEnabled(), createElement(Sidebar)),
      });
    }
    const { queryByRole, queryByText } = render(createElement(Host));
    expect(queryByRole("button", { name: "Voice" })).toBeTruthy();
    expect(queryByText("Voice discussion")).toBeTruthy();
    act(() => setVoicePluginEnabled(false));
    expect(queryByRole("button", { name: "Voice" })).toBeNull();
    expect(queryByText("Voice discussion")).toBeNull();
    expect(onRelease).toHaveBeenCalledOnce();
    act(() => setVoicePluginEnabled(true));
    expect(queryByRole("button", { name: "Voice" })).toBeTruthy();
    expect(queryByText("Voice discussion")).toBeTruthy();
  });
});
