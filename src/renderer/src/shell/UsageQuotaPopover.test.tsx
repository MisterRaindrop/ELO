// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostSnapshot } from "../../../shared/contracts";
import type { AgentHookStatus, HostHookStatus } from "../../../shared/hook-contracts";
import type { RateLimitsSnapshot } from "../../../shared/rate-limits";
import { pickNearestReset, UsageQuotaPopover } from "./UsageQuotaPopover";

const NOW_MS = Date.parse("2026-11-25T08:00:00.000Z");

const sampleRateLimits: RateLimitsSnapshot = {
  refreshing: false,
  lastUpdatedAt: "2026-11-25T07:55:00.000Z",
  providers: [
    {
      provider: "claude",
      plan: "Team",
      status: "ok",
      updatedAt: "2026-11-25T07:55:00.000Z",
      windows: [
        {
          id: "5h",
          label: "5h",
          detailLabel: "5 小时窗口",
          detailLabelEn: "5-hour window",
          usedPercent: 18,
          resetsAt: "2026-11-25T10:30:00.000Z",
        },
        {
          id: "weekly",
          label: "周",
          labelEn: "Wk",
          detailLabel: "每周总量",
          detailLabelEn: "Weekly total",
          usedPercent: 92,
          resetsAt: "2026-12-01T08:00:00.000Z",
        },
      ],
    },
    {
      provider: "antigravity",
      plan: "Pro",
      status: "ok",
      updatedAt: "2026-11-25T07:58:00.000Z",
      windows: [
        {
          id: "gemini-weekly",
          label: "Gemini 周",
          labelEn: "Gemini wk",
          detailLabel: "Gemini · 每周",
          detailLabelEn: "Gemini · Weekly",
          usedPercent: 4,
          resetsAt: "2026-12-02T02:00:00.000Z",
        },
        {
          id: "claude-weekly",
          label: "Claude 周",
          labelEn: "Claude wk",
          detailLabel: "Claude · 每周",
          detailLabelEn: "Claude · Weekly",
          usedPercent: 72,
          resetsAt: "2026-11-25T07:50:00.000Z",
        },
      ],
    },
    {
      provider: "codex",
      status: "unauthenticated",
      updatedAt: "2026-11-25T07:50:00.000Z",
      windows: [],
    },
    {
      provider: "opencode",
      status: "unavailable",
      updatedAt: "2026-11-25T07:50:00.000Z",
      error: "未检测到 OpenCode Go API Key",
      windows: [],
    },
  ],
};

const makeAgentHook = (overrides: Partial<AgentHookStatus> = {}): AgentHookStatus => ({
  available: true,
  installedEvents: ["a"],
  complete: true,
  untrustedEvents: [],
  ...overrides,
});

const makeHostHook = (hostId: string, overrides: Partial<HostHookStatus> = {}): HostHookStatus => ({
  hostId,
  scriptVersion: 13,
  scriptCurrent: true,
  expectedScriptVersion: 13,
  tmuxSupported: true,
  claude: makeAgentHook(),
  codex: makeAgentHook(),
  installed: true,
  ...overrides,
});

const makeHost = (id: string): HostSnapshot => ({
  host: {
    id,
    displayName: id,
    address: `${id}.test`,
    sshPort: 22,
    username: "dev",
    authKind: "ssh-agent",
    preferredTransport: "ssh",
    createdAt: "",
    updatedAt: "",
  },
  runtimeState: "online",
  sessions: [],
});

let storageMap: Map<string, string>;

beforeEach(() => {
  storageMap = new Map<string, string>();
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => storageMap.get(key) ?? null,
      setItem: (key: string, value: string) => { storageMap.set(key, String(value)); },
      removeItem: (key: string) => { storageMap.delete(key); },
      clear: () => { storageMap.clear(); },
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe("UsageQuotaPopover", () => {
  it("hides providers without displayable quota and sorts live providers by highest usage", () => {
    render(
      <UsageQuotaPopover
        language="zh-CN"
        rateLimits={sampleRateLimits}
        onClose={vi.fn()}
        nowMs={NOW_MS}
      />,
    );

    const list = screen.getByRole("listbox", { name: "代理列表" });
    const rows = within(list).getAllByRole("option");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent(/Claude/);
    expect(rows[1]).toHaveTextContent(/Antigravity/);
    expect(within(list).queryByText(/Codex/)).toBeNull();
    expect(within(list).queryByText(/OpenCode/)).toBeNull();
    expect(within(list).queryByText(/Cursor/)).toBeNull();
    expect(within(list).queryByText(/Kiro/)).toBeNull();

    // Right detail flyout must NOT be shown until the user hovers a row
    expect(screen.queryByLabelText(/详情$/)).toBeNull();
  });

  it("picks the soonest future reset instead of an already-passed timestamp", () => {
    const antigravity = sampleRateLimits.providers[1]!;
    expect(pickNearestReset(antigravity.windows, NOW_MS)).toBe("2026-12-02T02:00:00.000Z");
  });

  it("toggles between Detailed and Compact modes and persists in localStorage", () => {
    render(
      <UsageQuotaPopover
        language="zh-CN"
        rateLimits={sampleRateLimits}
        onClose={vi.fn()}
        nowMs={NOW_MS}
      />,
    );

    const list = screen.getByRole("listbox", { name: "代理列表" });
    expect(within(list).getByText("5h")).toBeInTheDocument();
    expect(within(list).getByText("周")).toBeInTheDocument();
    expect(within(list).getByText("92%")).toBeInTheDocument();
    expect(within(list).getByText("18%")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "精简" }));
    expect(window.localStorage.getItem("moshi.quota.densityMode")).toBe("compact");
    expect(within(list).queryByText("5h")).toBeNull();
    expect(within(list).getByText("周")).toBeInTheDocument();
    expect(within(list).getByText("92%")).toBeInTheDocument();
  });

  it("reveals the right detail flyout only on hover and hides it when leaving both cards", () => {
    vi.useFakeTimers();
    render(
      <UsageQuotaPopover
        language="zh-CN"
        rateLimits={sampleRateLimits}
        onClose={vi.fn()}
        nowMs={NOW_MS}
      />,
    );

    expect(screen.queryByLabelText("Claude 详情")).toBeNull();

    const claudeRow = screen.getByRole("option", { name: /^Claude/ });
    fireEvent.mouseEnter(claudeRow);
    const claudeDetail = screen.getByLabelText("Claude 详情");
    expect(within(claudeDetail).getByText("更新于 5 分钟前")).toBeInTheDocument();
    expect(within(claudeDetail).getByText("18%")).toBeInTheDocument();
    expect(within(claudeDetail).getByText("92%")).toBeInTheDocument();

    // Toggling Used -> Remaining updates both main list and detail card
    const modeButtons = screen.getAllByRole("button", { name: /当前显示已用百分比/ });
    fireEvent.click(modeButtons[0]);
    expect(window.localStorage.getItem("moshi.quota.displayMode")).toBe("remaining");
    expect(within(claudeDetail).getByText("82%")).toBeInTheDocument();
    expect(within(claudeDetail).getByText("8%")).toBeInTheDocument();

    // Hover Antigravity row switches flyout
    const antigravityRow = screen.getByRole("option", { name: /Antigravity/ });
    fireEvent.mouseEnter(antigravityRow);
    const agyDetail = screen.getByLabelText("Antigravity 详情");
    expect(within(agyDetail).getByText("Gemini · 每周")).toBeInTheDocument();
    expect(within(agyDetail).getByText(/6天 18小时后重置/)).toBeInTheDocument();

    // Moving from list into detail card keeps detail card open
    const list = screen.getByRole("listbox", { name: "代理列表" });
    fireEvent.mouseLeave(list);
    fireEvent.mouseEnter(agyDetail);
    act(() => { vi.advanceTimersByTime(300); });
    expect(screen.getByLabelText("Antigravity 详情")).toBeInTheDocument();

    // Leaving detail card closes flyout after grace delay
    fireEvent.mouseLeave(agyDetail);
    act(() => { vi.advanceTimersByTime(200); });
    expect(screen.queryByLabelText("Antigravity 详情")).toBeNull();
  });

  it("closes when clicking blank space outside the main and detail cards", () => {
    const onClose = vi.fn();
    render(
      <div>
        <div data-testid="blank-space">blank</div>
        <UsageQuotaPopover
          language="zh-CN"
          rateLimits={sampleRateLimits}
          onClose={onClose}
          nowMs={NOW_MS}
        />
      </div>,
    );

    // Clicking inside the main card does NOT close
    fireEvent.mouseDown(screen.getByText("使用量"));
    expect(onClose).not.toHaveBeenCalled();

    // Clicking the outer popover wrapper (blank area beside/above flyout) closes
    fireEvent.mouseDown(screen.getByRole("dialog", { name: "使用量与代理额度" }));
    expect(onClose).toHaveBeenCalledTimes(1);

    // Clicking external blank space closes
    fireEvent.mouseDown(screen.getByTestId("blank-space"));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("shows host hooks block with quick fix action inside hovered Claude/Codex detail card", () => {
    const onOpenHost = vi.fn();
    const onClose = vi.fn();
    render(
      <UsageQuotaPopover
        language="zh-CN"
        rateLimits={sampleRateLimits}
        hosts={[makeHost("dev-box")]}
        hookStatuses={{
          "dev-box": makeHostHook("dev-box", {
            claude: makeAgentHook({ complete: false, installedEvents: ["Stop"] }),
          }),
        }}
        onOpenHost={onOpenHost}
        onClose={onClose}
        nowMs={NOW_MS}
      />,
    );

    fireEvent.mouseEnter(screen.getByRole("option", { name: /^Claude/ }));
    const detail = screen.getByLabelText("Claude 详情");
    expect(within(detail).getByText("主机钩子状态")).toBeInTheDocument();
    expect(within(detail).getByText("dev-box：钩子不完整")).toBeInTheDocument();

    fireEvent.click(within(detail).getByRole("button", { name: "前往主机修复钩子" }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(onOpenHost).toHaveBeenCalledWith("dev-box");
  });

  it("invokes refresh, footer navigation callbacks, and closes on Escape", () => {
    const onRefresh = vi.fn();
    const onOpenUsageStats = vi.fn();
    const onOpenAgentsSettings = vi.fn();
    const onClose = vi.fn();

    render(
      <UsageQuotaPopover
        language="en"
        rateLimits={sampleRateLimits}
        onRefresh={onRefresh}
        onOpenUsageStats={onOpenUsageStats}
        onOpenAgentsSettings={onOpenAgentsSettings}
        onClose={onClose}
        nowMs={NOW_MS}
      />,
    );

    expect(screen.getByText("Usage")).toBeInTheDocument();
    expect(screen.getByText("· all agents")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Refresh usage" }));
    expect(onRefresh).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "Usage details & history" }));
    expect(onOpenUsageStats).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Manage accounts…" }));
    expect(onOpenAgentsSettings).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledTimes(2);

    const underlyingWindowEscape = vi.fn();
    window.addEventListener("keydown", underlyingWindowEscape);
    try {
      const escapeEvent = new KeyboardEvent("keydown", { key: "Escape", cancelable: true, bubbles: true });
      window.dispatchEvent(escapeEvent);
      expect(onClose).toHaveBeenCalledTimes(3);
      expect(escapeEvent.defaultPrevented).toBe(true);
      expect(underlyingWindowEscape).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", underlyingWindowEscape);
    }
  });

  it("renders OpenCode Go, Codex reset-credit notes, and Cursor unlimited plans cleanly", () => {
    const multiProviderSnapshot: RateLimitsSnapshot = {
      refreshing: false,
      lastUpdatedAt: "2026-11-25T07:59:00.000Z",
      providers: [
        {
          provider: "codex",
          plan: "Pro",
          status: "ok",
          updatedAt: "2026-11-25T07:59:00.000Z",
          note: "重置额度：2 次可用",
          noteEn: "Reset credits: 2 available",
          windows: [
            { id: "5h", label: "5h", detailLabel: "5 小时窗口", detailLabelEn: "5-hour window", usedPercent: 25 },
            { id: "weekly", label: "周", labelEn: "7d", detailLabel: "每周窗口", detailLabelEn: "Weekly window", usedPercent: 60 },
          ],
        },
        {
          provider: "opencode",
          plan: "Go",
          status: "ok",
          updatedAt: "2026-11-25T07:58:00.000Z",
          windows: [
            { id: "5h", label: "5h", detailLabel: "5 小时窗口", detailLabelEn: "5-hour window", usedPercent: 12 },
            { id: "weekly", label: "周", labelEn: "7d", detailLabel: "每周窗口", detailLabelEn: "Weekly window", usedPercent: 44 },
            { id: "monthly", label: "月", labelEn: "30d", detailLabel: "每月窗口", detailLabelEn: "Monthly window", usedPercent: 18 },
          ],
        },
        {
          provider: "cursor",
          plan: "Enterprise",
          status: "ok",
          updatedAt: "2026-11-25T07:57:00.000Z",
          note: "无限额度计划",
          noteEn: "Unlimited usage plan",
          windows: [],
        },
      ],
    };

    render(
      <UsageQuotaPopover
        language="zh-CN"
        rateLimits={multiProviderSnapshot}
        onClose={vi.fn()}
        nowMs={NOW_MS}
      />,
    );

    fireEvent.mouseEnter(screen.getByRole("option", { name: /Codex/ }));
    const codexDetail = screen.getByLabelText("Codex 详情");
    expect(within(codexDetail).getByText("重置额度：2 次可用")).toBeInTheDocument();

    const opencodeRow = screen.getByRole("option", { name: /OpenCode/ });
    expect(within(opencodeRow).getByText("· Go")).toBeInTheDocument();
    fireEvent.mouseEnter(opencodeRow);
    const opencodeDetail = screen.getByLabelText("OpenCode 详情");
    expect(within(opencodeDetail).getByText("每月窗口")).toBeInTheDocument();

    const cursorRow = screen.getByRole("option", { name: /Cursor/ });
    expect(within(cursorRow).getByText("无限额度计划")).toBeInTheDocument();
    fireEvent.mouseEnter(cursorRow);
    const cursorDetail = screen.getByLabelText("Cursor 详情");
    expect(within(cursorDetail).getByText("无限额度计划")).toBeInTheDocument();
  });

  it("mounts the detail card inside an out-of-flow flyout bridge and opts out of swipe navigation", () => {
    const onClose = vi.fn();
    render(
      <UsageQuotaPopover
        language="zh-CN"
        rateLimits={sampleRateLimits}
        onClose={onClose}
        nowMs={NOW_MS}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "使用量与代理额度" });
    expect(dialog).toHaveAttribute("data-no-swipe-navigation");

    fireEvent.mouseEnter(screen.getByRole("option", { name: /^Claude/ }));
    const detailCard = screen.getByLabelText("Claude 详情");
    const flyoutBridge = detailCard.parentElement;
    expect(flyoutBridge).toHaveClass("usage-quota-flyout");

    // Moving from list directly into the bridge keeps the flyout open without closing
    const list = screen.getByRole("listbox", { name: "代理列表" });
    fireEvent.mouseLeave(list, { relatedTarget: flyoutBridge });
    expect(screen.getByLabelText("Claude 详情")).toBeInTheDocument();

    // Clicking the transparent bridge outside the detail card closes the popover
    fireEvent.mouseDown(flyoutBridge!);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps keyboard-focused detail open on mouse leave and closes when focus exits the flyout region", () => {
    vi.useFakeTimers();
    render(
      <UsageQuotaPopover
        language="zh-CN"
        rateLimits={sampleRateLimits}
        onClose={vi.fn()}
        nowMs={NOW_MS}
      />,
    );

    const list = screen.getByRole("listbox", { name: "代理列表" });
    const claudeRow = screen.getByRole("option", { name: /^Claude/ });
    fireEvent.focus(claudeRow);
    claudeRow.focus();
    expect(screen.getByLabelText("Claude 详情")).toBeInTheDocument();

    // Accidental mouse leave must not dismiss keyboard-selected detail
    fireEvent.mouseLeave(list);
    act(() => { vi.advanceTimersByTime(300); });
    expect(screen.getByLabelText("Claude 详情")).toBeInTheDocument();

    // Moving focus into the detail card keeps it open
    const detailCard = screen.getByLabelText("Claude 详情");
    const detailModeBtn = within(detailCard).getByRole("button", { name: /当前显示已用百分比/ });
    fireEvent.blur(list, { relatedTarget: detailModeBtn });
    expect(screen.getByLabelText("Claude 详情")).toBeInTheDocument();

    // Moving focus to a footer button outside list/detail clears the focused flyout
    const footerBtn = screen.getByRole("button", { name: "使用详情与历史" });
    fireEvent.blur(detailCard.parentElement!, { relatedTarget: footerBtn });
    expect(screen.queryByLabelText("Claude 详情")).toBeNull();
  });

  it("locks provider row order during live refreshes and clears stale flyout state when a provider disappears", () => {
    const { rerender } = render(
      <UsageQuotaPopover
        language="zh-CN"
        rateLimits={sampleRateLimits}
        onClose={vi.fn()}
        nowMs={NOW_MS}
      />,
    );

    const list = screen.getByRole("listbox", { name: "代理列表" });
    expect(within(list).getAllByRole("option")[0]).toHaveTextContent(/Claude/);
    expect(within(list).getAllByRole("option")[1]).toHaveTextContent(/Antigravity/);

    // Hover Antigravity, then refresh with swapped percentages: order must stay locked
    fireEvent.mouseEnter(screen.getByRole("option", { name: /Antigravity/ }));
    expect(screen.getByLabelText("Antigravity 详情")).toBeInTheDocument();

    const swappedRateLimits: RateLimitsSnapshot = {
      ...sampleRateLimits,
      providers: sampleRateLimits.providers.map((provider) => {
        if (provider.provider === "claude") {
          return { ...provider, windows: provider.windows.map((w) => ({ ...w, usedPercent: 10 })) };
        }
        if (provider.provider === "antigravity") {
          return { ...provider, windows: provider.windows.map((w) => ({ ...w, usedPercent: 99 })) };
        }
        return provider;
      }),
    };
    rerender(
      <UsageQuotaPopover
        language="zh-CN"
        rateLimits={swappedRateLimits}
        onClose={vi.fn()}
        nowMs={NOW_MS}
      />,
    );
    expect(within(list).getAllByRole("option")[0]).toHaveTextContent(/Claude/);
    expect(within(list).getAllByRole("option")[1]).toHaveTextContent(/Antigravity/);

    // If hovered provider temporarily errors out and later recovers, flyout stays cleared
    const withoutAntigravity: RateLimitsSnapshot = {
      ...swappedRateLimits,
      providers: swappedRateLimits.providers.map((provider) =>
        provider.provider === "antigravity" ? { ...provider, status: "unavailable", windows: [] } : provider,
      ),
    };
    rerender(
      <UsageQuotaPopover
        language="zh-CN"
        rateLimits={withoutAntigravity}
        onClose={vi.fn()}
        nowMs={NOW_MS}
      />,
    );
    expect(screen.queryByLabelText("Antigravity 详情")).toBeNull();

    rerender(
      <UsageQuotaPopover
        language="zh-CN"
        rateLimits={swappedRateLimits}
        onClose={vi.fn()}
        nowMs={NOW_MS}
      />,
    );
    expect(screen.queryByLabelText("Antigravity 详情")).toBeNull();
  });
});
