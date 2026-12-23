// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_HIBERNATION_STORAGE_KEY,
  AgentHibernationSection,
  clampHibernationIdleMinutes,
  loadAgentHibernationSettings,
} from "./AgentHibernationSection";

const memoryStorage = new Map<string, string>();
const storageStub: Storage = {
  get length() {
    return memoryStorage.size;
  },
  clear() {
    memoryStorage.clear();
  },
  getItem(key: string) {
    return memoryStorage.get(key) ?? null;
  },
  key(index: number) {
    return Array.from(memoryStorage.keys())[index] ?? null;
  },
  removeItem(key: string) {
    memoryStorage.delete(key);
  },
  setItem(key: string, value: string) {
    memoryStorage.set(key, String(value));
  },
};

beforeEach(() => {
  Object.defineProperty(window, "localStorage", {
    value: storageStub,
    configurable: true,
    writable: true,
  });
  memoryStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("AgentHibernationSection", () => {
  it("clamps idle minutes to 1..=1440 programmatically", () => {
    expect(clampHibernationIdleMinutes(0)).toBe(1);
    expect(clampHibernationIdleMinutes(-25)).toBe(1);
    expect(clampHibernationIdleMinutes(1)).toBe(1);
    expect(clampHibernationIdleMinutes(30)).toBe(30);
    expect(clampHibernationIdleMinutes(1440)).toBe(1440);
    expect(clampHibernationIdleMinutes(9999)).toBe(1440);
    expect(clampHibernationIdleMinutes(Number.NaN)).toBe(30);
  });

  it("renders defaults, toggles hibernation, clamps input 1..=1440, and applies quick presets", () => {
    const onPolicyChange = vi.fn();
    const onHideSleepingChange = vi.fn();

    render(
      <AgentHibernationSection
        language="en"
        onPolicyChange={onPolicyChange}
        onHideSleepingWorkspacesChange={onHideSleepingChange}
      />,
    );

    const enableSwitch = screen.getByRole("switch", { name: "Enable auto-hibernation" });
    expect(enableSwitch).not.toBeChecked();

    const idleInput = screen.getByRole("spinbutton", { name: "Idle threshold minutes" });
    expect(idleInput).toHaveValue(30);

    // Enable auto-hibernation
    fireEvent.click(enableSwitch);
    expect(enableSwitch).toBeChecked();
    expect(onPolicyChange).toHaveBeenLastCalledWith({ enabled: true, idleMinutes: 30 });

    // Clamping lower bound (0 -> 1)
    fireEvent.change(idleInput, { target: { value: "0" } });
    expect(idleInput).toHaveValue(1);
    expect(onPolicyChange).toHaveBeenLastCalledWith({ enabled: true, idleMinutes: 1 });

    // Clamping upper bound (5000 -> 1440)
    fireEvent.change(idleInput, { target: { value: "5000" } });
    expect(idleInput).toHaveValue(1440);
    expect(onPolicyChange).toHaveBeenLastCalledWith({ enabled: true, idleMinutes: 1440 });

    // Preset chips (15m, 30m, 1h, 4h)
    const presets = screen.getByRole("group", { name: "Quick idle presets" });
    const presetCases: Array<[string, number]> = [
      ["15m", 15],
      ["30m", 30],
      ["1h", 60],
      ["4h", 240],
    ];
    for (const [label, expectedMinutes] of presetCases) {
      const chip = within(presets).getByRole("button", { name: label });
      fireEvent.click(chip);
      expect(chip).toHaveAttribute("aria-pressed", "true");
      expect(idleInput).toHaveValue(expectedMinutes);
      expect(onPolicyChange).toHaveBeenLastCalledWith({ enabled: true, idleMinutes: expectedMinutes });
    }

    // Hide sleeping workspaces toggle
    const hideSwitch = screen.getByRole("switch", { name: "Hide sleeping workspaces in sidebar" });
    expect(hideSwitch).not.toBeChecked();
    fireEvent.click(hideSwitch);
    expect(hideSwitch).toBeChecked();
    expect(onHideSleepingChange).toHaveBeenCalledWith(true);
  });

  it("displays all 6 safety guards in both English and zh-CN", () => {
    const view = render(<AgentHibernationSection language="en" />);
    const guardsEn = screen.getByRole("list", { name: "6 Safety Guards" });
    expect(within(guardsEn).getAllByRole("listitem")).toHaveLength(6);
    expect(within(guardsEn).getByText(/Done sessions only/u)).toBeInTheDocument();
    expect(within(guardsEn).getByText(/Background sessions only/u)).toBeInTheDocument();
    expect(within(guardsEn).getByText(/Resumable session ID required/u)).toBeInTheDocument();
    expect(within(guardsEn).getByText(/No active subagents/u)).toBeInTheDocument();
    expect(within(guardsEn).getByText(/No mobile client attached/u)).toBeInTheDocument();

    view.rerender(<AgentHibernationSection language="zh-CN" />);
    const guardsZh = screen.getByRole("list", { name: "6 重安全保护机制" });
    expect(within(guardsZh).getAllByRole("listitem")).toHaveLength(6);
  });

  it("persists settings to localStorage across remounts and syncs with optional CoreBridge RPC", async () => {
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === "hibernation:getPolicy") {
        return { enabled: false, idleMinutes: 30 };
      }
      if (channel === "hibernation:setPolicy") {
        return payload;
      }
      return undefined;
    });

    const view = render(<AgentHibernationSection language="en" invoke={invoke as never} />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("hibernation:getPolicy"));

    fireEvent.click(screen.getByRole("switch", { name: "Enable auto-hibernation" }));
    fireEvent.click(screen.getByRole("button", { name: "1h" }));
    fireEvent.click(screen.getByRole("switch", { name: "Hide sleeping workspaces in sidebar" }));

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("hibernation:setPolicy", {
        enabled: true,
        idleMinutes: 60,
      }),
    );

    const savedRaw = window.localStorage.getItem(AGENT_HIBERNATION_STORAGE_KEY);
    expect(savedRaw).toBeTruthy();
    expect(loadAgentHibernationSettings()).toEqual({
      enabled: true,
      idleMinutes: 60,
      hideSleepingWorkspaces: true,
    });

    // Remount without RPC to verify localStorage hydration
    view.unmount();
    render(<AgentHibernationSection language="en" />);
    expect(screen.getByRole("switch", { name: "Enable auto-hibernation" })).toBeChecked();
    expect(screen.getByRole("spinbutton", { name: "Idle threshold minutes" })).toHaveValue(60);
    expect(screen.getByRole("switch", { name: "Hide sleeping workspaces in sidebar" })).toBeChecked();
  });

  it("syncs hibernation policy only once when falling back to window.moshi.invoke", async () => {
    const bridgeInvoke = vi.fn(async (channel: string) => {
      if (channel === "hibernation:getPolicy") {
        return { enabled: true, idleMinutes: 45 };
      }
      return undefined;
    });
    const prevMoshi = (window as { moshi?: unknown }).moshi;
    Object.defineProperty(window, "moshi", {
      value: { invoke: bridgeInvoke },
      configurable: true,
      writable: true,
    });
    try {
      render(<AgentHibernationSection language="en" />);
      await waitFor(() => expect(screen.getByRole("switch", { name: "Enable auto-hibernation" })).toBeChecked());
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(bridgeInvoke.mock.calls.filter(([ch]) => ch === "hibernation:getPolicy")).toHaveLength(1);
    } finally {
      Object.defineProperty(window, "moshi", {
        value: prevMoshi,
        configurable: true,
        writable: true,
      });
    }
  });

  it("survives a synchronous Unsupported IPC channel throw from window.moshi.invoke without crashing", async () => {
    const bridgeInvoke = vi.fn((channel: string) => {
      throw new Error(`Unsupported IPC channel: ${channel}`);
    });
    const prevMoshi = (window as { moshi?: unknown }).moshi;
    Object.defineProperty(window, "moshi", {
      value: { invoke: bridgeInvoke },
      configurable: true,
      writable: true,
    });
    try {
      render(<AgentHibernationSection language="en" />);
      expect(screen.getByRole("switch", { name: "Enable auto-hibernation" })).toBeTruthy();
      await waitFor(() => expect(bridgeInvoke).toHaveBeenCalledWith("hibernation:getPolicy", undefined));
    } finally {
      Object.defineProperty(window, "moshi", {
        value: prevMoshi,
        configurable: true,
        writable: true,
      });
    }
  });
});
