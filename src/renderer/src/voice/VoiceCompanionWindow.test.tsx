// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionProposal } from "../../../main/voice/action-broker";
import { ipcChannels } from "../../../shared/contracts";
import { voiceChannels, type VoiceDiscussion } from "../../../shared/voice";
import {
  VOICE_COMPANION_DEFAULT_SHORTCUT,
  voiceCompanionChannels,
  type VoiceCompanionState,
} from "../../../shared/voice-companion";
import {
  defaultVoiceFeatureSettings,
  voiceActionChannels,
  voiceFeatureChannels,
} from "../../../shared/voice-settings";

import { DISPLAY_SETTINGS_STORAGE_KEY } from "../display-settings";
import { VoiceCompanionWindow } from "./VoiceCompanionWindow";

vi.mock("./livekit-local-client", () => ({
  LiveKitLocalClient: class {
    connected = false;
    stop = vi.fn(async () => undefined);
  },
}));

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const discussion: VoiceDiscussion = {
  id: "disc-1",
  title: "ELO",
  context: { mode: "chat", capturedAt: "2026-12-24T00:00:00.000Z", terminalSnapshot: "" },
  messages: [],
  draft: "",
  updatedAt: "2026-12-24T00:00:00.000Z",
};

const sampleProposal: ActionProposal = {
  id: "prop-1",
  sessionId: "disc-1",
  action: "send_to_session",
  target: { kind: "session", id: "sess-1" },
  targetDisplayName: "ELO-ui-redesign",
  targetAgentMode: "Claude Code",
  targetVersion: "v1",
  params: { text: "npm run typecheck" },
  paramsHash: "a".repeat(64),
  level: "L3",
  neverAlwaysAllow: true,
  sourceAttribution: [],
  tainted: false,
  createdAt: 1_000,
  expiresAt: Date.now() + 60_000,
  idempotencyKey: "idem-1",
};

describe("VoiceCompanionWindow", () => {
  it("resyncs appearance on storage, focus, visibility and reopen, and accepts skin changes in orb mode", async () => {
    let update!: (next: VoiceCompanionState) => void;
    const state: VoiceCompanionState = { open: true, mode: "orb", alwaysOnTop: true, pendingApprovalCount: 0, callActive: false, shortcut: "" };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === voiceChannels.list) return [discussion];
      if (channel === voiceCompanionChannels.getState) return state;
      if (channel === voiceFeatureChannels.get) return defaultVoiceFeatureSettings;
      return undefined;
    });
    vi.stubGlobal("moshi", { invoke, onVoiceCompanionChanged: (fn: typeof update) => { update = fn; } });
    const close = vi.fn();
    let appearance!: { onmessage: (event: { data: unknown }) => void };
    vi.stubGlobal("BroadcastChannel", class {
      close = close;
      postMessage = vi.fn();
      onmessage = vi.fn();
      constructor() { appearance = this; }
    });
    const set = (appearance: string) => localStorage.setItem(DISPLAY_SETTINGS_STORAGE_KEY, JSON.stringify({ appearance }));
    set("light");
    const { container, unmount } = render(<VoiceCompanionWindow />);
    await screen.findByRole("button", { name: "展开 ELO 语音助手" });
    expect(document.documentElement.dataset.theme).toBe("light");
    set("dark");
    fireEvent(window, new StorageEvent("storage", { key: DISPLAY_SETTINGS_STORAGE_KEY }));
    expect(document.documentElement.style.colorScheme).toBe("dark");
    set("light");
    fireEvent.focus(window);
    expect(document.documentElement.dataset.theme).toBe("light");
    set("dark");
    fireEvent(document, new Event("visibilitychange"));
    expect(document.documentElement.dataset.theme).toBe("dark");
    act(() => appearance.onmessage({ data: { theme: "dark", skin: "aurora", palette: { "--skin-base": "#042837" } } }));
    expect(container.firstChild).toHaveAttribute("data-skin", "aurora");
    expect(container.firstElementChild?.getAttribute("style")).toContain("#042837");
    act(() => update({ ...state, open: false }));
    set("light");
    act(() => update({ ...state, mode: "expanded" }));
    expect(document.documentElement.style.colorScheme).toBe("light");
    unmount();
    expect(close).toHaveBeenCalled();
    set("dark");
    fireEvent.focus(window);
    expect(document.documentElement.dataset.theme).toBe("light");
  });

  it("controls permissions from the composer and keeps the sidebar mounted through an orb round trip", async () => {
    let companionState: VoiceCompanionState = {
      open: true,
      mode: "expanded",
      alwaysOnTop: true,
      pendingApprovalCount: 0,
      callActive: false,
      shortcut: VOICE_COMPANION_DEFAULT_SHORTCUT,
    };
    let settings = { ...defaultVoiceFeatureSettings, writeActionsEnabled: false };
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return { language: "zh-CN", hosts: [], tasks: [], stages: [] };
      if (channel === voiceCompanionChannels.getState) return companionState;
      if (channel === voiceChannels.list) return [discussion];
      if (channel === voiceActionChannels.listProposals) return [];
      if (channel === voiceFeatureChannels.get) return settings;
      if (channel === voiceFeatureChannels.set) {
        settings = { ...settings, ...(payload as Partial<typeof settings>) };
        return settings;
      }
      if (channel === voiceCompanionChannels.setMode) {
        companionState = { ...companionState, mode: (payload as { mode: "orb" | "expanded" }).mode };
        return companionState;
      }
      return undefined;
    });
    vi.stubGlobal("moshi", { invoke });

    const { container } = render(<VoiceCompanionWindow />);
    const titlebar = within(container.querySelector<HTMLElement>(".voice-companion__titlebar")!);
    expect(titlebar.queryByRole("combobox")).toBeNull();
    expect(titlebar.getAllByRole("button").map((button) => button.getAttribute("aria-label")))
      .toEqual(["取消置顶悬浮", "最小化为悬浮图标", "隐藏悬浮窗"]);
    const sidebar = screen.getByRole("region", { name: "语音讨论" });
    expect(sidebar).toHaveClass("local-voice-sidebar--companion");
    const permissionSelect = within(sidebar).getByRole("combobox", { name: "跨会话权限模式" });
    expect(permissionSelect.closest(".local-voice-composer__footer")).toBeInTheDocument();
    await waitFor(() => expect(permissionSelect).toHaveValue("read-only"));
    fireEvent.change(permissionSelect, { target: { value: "full-auto" } });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(voiceFeatureChannels.set, expect.objectContaining({
      actionApprovalMode: "full-auto",
      writeActionsEnabled: true,
      crossSessionReadEnabled: true,
    })));
    await waitFor(() => expect(permissionSelect).toHaveValue("full-auto"));
    fireEvent.change(permissionSelect, { target: { value: "read-only" } });
    await waitFor(() => expect(permissionSelect).toHaveValue("read-only"));
    expect(settings).toMatchObject({ actionApprovalMode: "read-only", writeActionsEnabled: false });

    fireEvent.click(titlebar.getByRole("button", { name: "最小化为悬浮图标" }));
    const expand = await screen.findByRole("button", { name: "展开 ELO 语音助手" });
    expect(sidebar).toBeInTheDocument();
    expect(sidebar).not.toBeVisible();
    fireEvent.click(expand);
    expect(await screen.findByRole("combobox", { name: "跨会话权限模式" })).toBe(permissionSelect);
    expect(sidebar).toBeVisible();
  });

  it("displays a floating confirmation popover over the orb and approves with one click", async () => {
    const companionState: VoiceCompanionState = {
      open: true,
      mode: "orb",
      alwaysOnTop: true,
      pendingApprovalCount: 1,
      callActive: false,
      shortcut: VOICE_COMPANION_DEFAULT_SHORTCUT,
    };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === ipcChannels.snapshotGet) return { language: "zh-CN", hosts: [], tasks: [], stages: [] };
      if (channel === voiceCompanionChannels.getState) return companionState;
      if (channel === voiceChannels.list) return [discussion];
      if (channel === voiceActionChannels.listProposals) return [sampleProposal];
      if (channel === voiceFeatureChannels.get) return defaultVoiceFeatureSettings;
      if (channel === voiceActionChannels.approve) return { status: "executed" };
      return undefined;
    });
    vi.stubGlobal("moshi", { invoke });

    render(<VoiceCompanionWindow />);
    const popover = within(await screen.findByRole("dialog", { name: "待确认跨会话动作" }));
    expect(popover.getByText("推送指令到终端")).toBeVisible();
    expect(popover.getByText("ELO-ui-redesign")).toBeVisible();
    expect(popover.getByText("npm run typecheck")).toBeVisible();
    expect(popover.getByRole("combobox", { name: "调整权限模式" })).toHaveValue("auto-low-risk");
    expect(invoke).not.toHaveBeenCalledWith(voiceActionChannels.approve, expect.anything());

    fireEvent.click(popover.getByRole("button", { name: "确定执行" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(voiceActionChannels.approve, {
      proposalId: sampleProposal.id,
      paramsHash: sampleProposal.paramsHash,
    }));
  });

  it("drags the floating orb via pointer events without expanding, while a plain click expands", async () => {
    const companionState: VoiceCompanionState = {
      open: true,
      mode: "orb",
      alwaysOnTop: true,
      pendingApprovalCount: 0,
      callActive: false,
      shortcut: VOICE_COMPANION_DEFAULT_SHORTCUT,
    };
    const send = vi.fn();
    const invoke = vi.fn(async (channel: string) => {
      if (channel === ipcChannels.snapshotGet) return { language: "zh-CN", hosts: [], tasks: [], stages: [] };
      if (channel === voiceCompanionChannels.getState) return companionState;
      if (channel === voiceChannels.list) return [discussion];
      if (channel === voiceActionChannels.listProposals) return [];
      if (channel === voiceFeatureChannels.get) return defaultVoiceFeatureSettings;
      if (channel === voiceCompanionChannels.setMode) return { ...companionState, mode: "expanded" };
      return undefined;
    });
    vi.stubGlobal("moshi", { invoke, send });

    render(<VoiceCompanionWindow />);
    const orb = await screen.findByRole("button", { name: "展开 ELO 语音助手" });
    const dispatchPointer = (type: string, pointerId: number, screenX: number, screenY: number): void => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, screenX, screenY });
      Object.defineProperty(event, "pointerId", { value: pointerId });
      fireEvent(orb, event);
    };

    // Dragging >= 4px moves the orb window and suppresses click expansion.
    dispatchPointer("pointerdown", 1, 100, 100);
    dispatchPointer("pointermove", 1, 145, 162);
    dispatchPointer("pointerup", 1, 145, 162);
    fireEvent.click(orb);
    expect(send).toHaveBeenCalledWith(voiceCompanionChannels.moveBy, { dx: 45, dy: 62 });
    expect(send).toHaveBeenLastCalledWith(voiceCompanionChannels.moveBy, { dx: 0, dy: 0 });
    expect(invoke).not.toHaveBeenCalledWith(voiceCompanionChannels.setMode, expect.anything());

    // A plain click expands the companion window.
    dispatchPointer("pointerdown", 2, 145, 162);
    dispatchPointer("pointerup", 2, 145, 162);
    fireEvent.click(orb);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(voiceCompanionChannels.setMode, { mode: "expanded" }));
  });
});
