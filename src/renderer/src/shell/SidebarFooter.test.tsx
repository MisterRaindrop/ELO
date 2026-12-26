// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostSnapshot } from "../../../shared/contracts";
import type { ProviderQuotaSnapshot } from "../../../shared/rate-limits";
import { defaultDisplaySettings } from "../display-settings";
import { AppearancePage } from "../forms/AppearancePage";
import { computeInitials, SidebarFooter, type SidebarFooterProps, type SidebarFooterVoiceCompanion } from "./SidebarFooter";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const host = (address: string, runtimeState: HostSnapshot["runtimeState"] = "online"): HostSnapshot => ({
  host: {
    id: address, displayName: address, address, sshPort: 22, username: "dev",
    authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "",
  },
  runtimeState,
  sessions: [],
});

const quota = (provider: ProviderQuotaSnapshot["provider"], ...percentages: number[]): ProviderQuotaSnapshot => ({
  provider,
  status: "ok",
  updatedAt: "2026-12-01T08:00:00Z",
  windows: percentages.map((usedPercent, i) => ({
    id: String(i), label: `Window ${i}`, detailLabel: `Window ${i}`, usedPercent,
  })),
});

function footer(props: Partial<SidebarFooterProps> = {}): React.JSX.Element {
  return (
    <SidebarFooter
      language="en"
      userName="xiaoyu liu"
      hosts={[]}
      onOpenFloatingChat={vi.fn()}
      onOpenSettings={vi.fn()}
      {...props}
    />
  );
}

const accountButton = () => screen.getByRole("button", { name: "xiaoyu liu" });
const quotaButton = () => screen.getByRole("button", { name: "Model quota & host health" });

describe("computeInitials", () => {
  it.each([
    ["xiaoyu liu", "XL"],
    ["  xiaoyu   middle  liu  ", "XL"],
    ["liuxiaoyu", "LI"],
    ["刘小雨", "刘小"],
    ["   ", "EL"],
  ])("uses %j for the avatar", (name, expected) => {
    expect(computeInitials(name)).toBe(expected);
  });
});

describe("SidebarFooter account menu", () => {
  it("shows the same identity in the footer and body portal, updating the online summary as hosts change", () => {
    vi.stubGlobal("moshi", { localUser: "dev" });
    const local = host("localhost");
    const { rerender } = render(footer({ hosts: [local, host("vm"), host("away", "offline")] }));
    const trigger = accountButton();
    expect(within(trigger).getByText("XL")).toBeInTheDocument();
    expect(trigger).toHaveAttribute("aria-haspopup", "menu");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "Account and settings" });
    expect(menu.parentElement).toBe(document.body);
    expect(trigger).toHaveAttribute("aria-controls", menu.id);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(within(menu).getByText("XL")).toBeInTheDocument();
    expect(within(menu).getByText("xiaoyu liu")).toBeInTheDocument();
    expect(within(menu).getByText("2 hosts online")).toBeInTheDocument();
    expect(within(menu).getAllByRole("menuitem")).toHaveLength(8);
    expect(within(menu).getByText("⌥Space")).toBeInTheDocument();
    expect(within(menu).getByText("⌘,")).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "Disconnect remote hosts" })).toBeDisabled();

    rerender(footer({ hosts: [local, host("vm", "disconnected")] }));
    expect(within(menu).getByText("Local ready")).toBeInTheDocument();
    rerender(footer({ language: "zh-CN", hosts: [host("vm")] }));
    expect(screen.getByRole("menu", { name: "账户与设置" })).toHaveTextContent("1 主机在线");
    expect(screen.getByRole("button", { name: "模型额度与主机健康" })).toHaveAttribute("title", expect.stringContaining("暂无实时额度百分比"));
  });

  it("shows the photo or colored initials in both avatars and opens Profile from the menu header", () => {
    const onOpenSettings = vi.fn();
    const avatarColor = "#4a7c59";
    const avatarDataUrl = "data:image/png;base64,iVBORw0KGgo=";
    const { rerender } = render(footer({ avatarDataUrl, avatarColor, onOpenSettings }));
    const trigger = accountButton();
    fireEvent.click(trigger);
    const header = within(screen.getByRole("menu")).getByRole("button", { name: /xiaoyu liu/ });
    for (const button of [trigger, header]) {
      const photo = within(button).getByAltText("");
      expect(photo).toHaveAttribute("src", avatarDataUrl);
      expect(within(button).queryByText("XL")).toBeNull();
    }

    rerender(footer({ avatarColor, onOpenSettings }));
    for (const button of [trigger, header]) {
      expect(within(button).queryByAltText("")).toBeNull();
      expect(within(button).getByText("XL")).toHaveStyle({ background: avatarColor });
    }
    fireEvent.click(header);
    expect(onOpenSettings).toHaveBeenCalledExactlyOnceWith("profile");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it.each([
    ["Mobile pairing & sharing", "phone"],
    ["Personalization", "appearance"],
    ["Profile & accounts", "profile"],
    ["Settings", "hosts"],
    ["Keyboard shortcuts", "shortcuts"],
    ["Automations", "automation"],
  ])("closes and routes %s to %s", (name, page) => {
    const onOpenSettings = vi.fn();
    render(footer({ onOpenSettings }));
    fireEvent.click(accountButton());
    fireEvent.click(screen.getByRole("menuitem", { name }));
    expect(onOpenSettings).toHaveBeenCalledExactlyOnceWith(page);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("offers a direct palette action and accurately labels keyboard settings", () => {
    const onOpenCommandPalette = vi.fn();
    render(footer({ onOpenCommandPalette }));
    fireEvent.click(accountButton());
    expect(screen.getByRole("menuitem", { name: "Keyboard shortcuts" })).not.toHaveTextContent("›");
    fireEvent.click(screen.getByRole("menuitem", { name: "Command palette" }));
    expect(onOpenCommandPalette).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("handles the floating Chat and disconnect actions even with no online remote hosts", () => {
    const onOpenFloatingChat = vi.fn();
    const onDisconnectAllRemoteHosts = vi.fn();
    render(footer({ language: "zh-CN", onOpenFloatingChat, onDisconnectAllRemoteHosts }));
    fireEvent.click(accountButton());
    expect(screen.getByText("本地就绪")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "浮动 Chat 窗口" }));
    expect(onOpenFloatingChat).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(accountButton());
    fireEvent.click(screen.getByRole("menuitem", { name: "断开全部远端连接" }));
    expect(onDisconnectAllRemoteHosts).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("returns focus on Escape and dismisses on outside pointerdown, window blur or a second click", () => {
    render(footer());
    const trigger = accountButton();
    fireEvent.click(trigger);
    const first = screen.getByRole("menuitem", { name: "Floating Chat window" });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger).toHaveFocus();

    fireEvent.click(trigger);
    fireEvent.pointerDown(screen.getByRole("menu"));
    fireEvent.pointerDown(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(trigger);
    fireEvent.blur(window);
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(trigger);
    fireEvent.click(trigger);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("anchors above the button and clamps to the viewport on resize", () => {
    render(footer());
    const trigger = accountButton();
    const rect = vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(12, window.innerHeight - 48, 200, 38));
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu");
    expect(menu).toHaveStyle({ left: "12px", bottom: "54px" });
    vi.spyOn(menu, "scrollHeight", "get").mockReturnValue(360);
    rect.mockReturnValue(new DOMRect(window.innerWidth - 20, 10, 200, 38));
    fireEvent.resize(window);
    expect(menu.style.left).toBe(`${window.innerWidth - 266 - 8}px`);
    expect(menu.style.bottom).toBe(`${window.innerHeight - 360 - 8}px`);
    rect.mockReturnValue(new DOMRect(-20, window.innerHeight, 200, 38));
    fireEvent.resize(window);
    expect(menu).toHaveStyle({ left: "8px", bottom: "8px" });
  });
});

describe("SidebarFooter voice companion", () => {
  function companion(overrides: Partial<SidebarFooterVoiceCompanion> = {}): SidebarFooterVoiceCompanion {
    return {
      open: false, mode: "expanded", callActive: false, pendingApprovalCount: 0,
      onToggle: vi.fn(), onToggleOrb: vi.fn(), ...overrides,
    };
  }

  it("keeps quota and floating Chat without either voice entry when the plugin is disabled", () => {
    render(footer());
    expect(screen.queryByRole("button", { name: "Voice Chat" })).toBeNull();
    expect(quotaButton()).toBeEnabled();
    fireEvent.click(accountButton());
    expect(screen.getByRole("menuitem", { name: "Floating Chat window" })).toHaveTextContent("⌥Space");
    expect(screen.queryByRole("menuitem", { name: /voice orb/i })).toBeNull();
  });

  it("toggles voice immediately before the quota ring and reflects window and call state independently", () => {
    const voiceCompanion = companion();
    const { rerender } = render(footer({ voiceCompanion }));
    const button = screen.getByRole("button", { name: "Voice Chat", pressed: false });
    expect(button.parentElement).toHaveClass("sidebar-footer__actions");
    expect(button.nextElementSibling).toBe(quotaButton());
    expect(button).toHaveClass("sidebar-footer__voice-btn", { exact: true });
    expect(button).toHaveAttribute("title", "Voice Chat (⌘⇧Space)");
    expect(button.querySelector("svg")).toHaveAttribute("width", "16");
    expect(button.querySelector(".sidebar-footer__voice-badge")).toBeNull();
    fireEvent.click(button);
    expect(voiceCompanion.onToggle).toHaveBeenCalledOnce();
    expect(voiceCompanion.onToggleOrb).not.toHaveBeenCalled();

    rerender(footer({ voiceCompanion: { ...voiceCompanion, open: true, pendingApprovalCount: 3 } }));
    expect(button).toHaveAttribute("aria-pressed", "true");
    expect(button).toHaveClass("sidebar-footer__voice-btn--active");
    expect(button).not.toHaveClass("sidebar-footer__voice-btn--live");
    expect(button).toHaveAttribute("title", expect.stringContaining("3 pending approvals"));
    const badge = within(button).getByText("3");
    expect(badge).toHaveClass("sidebar-footer__voice-badge");
    expect(badge).toHaveAttribute("aria-hidden", "true");

    rerender(footer({ language: "zh-CN", voiceCompanion: {
      ...voiceCompanion, open: true, callActive: true, pendingApprovalCount: 12,
    } }));
    expect(screen.getByRole("button", { name: "语音聊天", pressed: true })).toBe(button);
    expect(button).toHaveClass("sidebar-footer__voice-btn--active", "sidebar-footer__voice-btn--live");
    expect(button).toHaveAttribute("title", "语音聊天 (⌘⇧Space) · 12 项待审批");
    expect(within(button).getByText("9+")).toBeInTheDocument();

    rerender(footer({ voiceCompanion: { ...voiceCompanion, callActive: true, shortcut: "⌘⇧V" } }));
    expect(button).not.toHaveClass("sidebar-footer__voice-btn--active");
    expect(button).toHaveClass("sidebar-footer__voice-btn--live");
    expect(button).toHaveAttribute("title", "Voice Chat (⌘⇧V)");
    expect(button.querySelector(".sidebar-footer__voice-badge")).toBeNull();
  });

  it.each([
    ["zh-CN", "浮动 Chat 窗口", "桌面悬浮语音球", "隐藏桌面悬浮语音球"],
    ["en", "Floating Chat window", "Floating voice orb", "Hide floating voice orb"],
  ] as const)("places the orb right after floating Chat and only offers to hide an open orb in %s", (language, chat, show, hide) => {
    const onOpenFloatingChat = vi.fn();
    const voiceCompanion = companion({ open: true });
    const props = { language, onOpenFloatingChat, voiceCompanion };
    const { rerender } = render(footer(props));
    fireEvent.click(accountButton());
    const chatItem = screen.getByRole("menuitem", { name: chat });
    const orbItem = screen.getByRole("menuitem", { name: show });
    expect(chatItem).toHaveTextContent("⌥Space");
    expect(chatItem.nextElementSibling).toBe(orbItem);
    fireEvent.click(orbItem);
    expect(voiceCompanion.onToggleOrb).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).toBeNull();

    rerender(footer({ ...props, voiceCompanion: { ...voiceCompanion, mode: "orb" } }));
    fireEvent.click(accountButton());
    fireEvent.click(screen.getByRole("menuitem", { name: hide }));
    expect(voiceCompanion.onToggleOrb).toHaveBeenCalledTimes(2);
    expect(voiceCompanion.onToggle).not.toHaveBeenCalled();
    expect(onOpenFloatingChat).not.toHaveBeenCalled();

    rerender(footer({ ...props, voiceCompanion: { ...voiceCompanion, mode: "orb", open: false } }));
    fireEvent.click(accountButton());
    expect(screen.getByRole("menuitem", { name: show })).toBeEnabled();
    fireEvent.click(screen.getByRole("menuitem", { name: chat }));
    expect(onOpenFloatingChat).toHaveBeenCalledOnce();
    expect(voiceCompanion.onToggleOrb).toHaveBeenCalledTimes(2);
  });
});

describe("SidebarFooter quota ring", () => {
  it("positions the quota dialog above the ring with and without a classic status bar", () => {
    render(footer());
    const ring = quotaButton();
    const rect = vi.spyOn(ring, "getBoundingClientRect").mockReturnValue(new DOMRect(240, window.innerHeight - 43, 34, 34));
    fireEvent.click(ring);
    const dialog = screen.getByRole("dialog");
    expect(dialog.style.bottom).toBe("49px");
    rect.mockReturnValue(new DOMRect(240, window.innerHeight - 43 - 26, 34, 34));
    fireEvent.resize(window);
    expect(dialog.style.bottom).toBe("75px");
    vi.spyOn(dialog, "offsetHeight", "get").mockReturnValue(window.innerHeight - 56);
    fireEvent.resize(window);
    expect(dialog.style.bottom).toBe("48px");
  });

  it("switches between the two popovers and toggles the quota dialog closed", () => {
    render(footer());
    const account = accountButton();
    const ring = quotaButton();
    expect(ring).toHaveAttribute("aria-haspopup", "dialog");
    fireEvent.click(account);
    fireEvent.click(ring);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(account).toHaveAttribute("aria-expanded", "false");
    const dialog = screen.getByRole("dialog", { name: "Agent usage and quotas" });
    expect(dialog.parentElement).toBe(document.body);
    expect(ring).toHaveAttribute("aria-controls", dialog.id);
    expect(ring).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(account);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.click(ring);
    fireEvent.pointerDown(ring);
    fireEvent.click(ring);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(ring).toHaveAttribute("aria-expanded", "false");
  });

  function expectRings(...expected: [provider: string, percent: number, radius: number, width: number, color: string][]): void {
    const svg = quotaButton().querySelector("svg")!;
    expect(svg).toHaveAttribute("data-quota-ring-count", String(expected.length));
    expect(svg).toHaveAttribute("width", "22");
    expect(svg).toHaveAttribute("height", "22");
    expect(svg).toHaveAttribute("viewBox", "0 0 24 24");
    const tracks = svg.querySelectorAll("circle.sidebar-footer__quota-ring-track");
    const arcs = svg.querySelectorAll("circle[data-quota-provider]");
    expect(tracks).toHaveLength(expected.length || 1);
    expect(arcs).toHaveLength(expected.length);
    expect(svg.querySelectorAll("circle[stroke-dasharray]")).toHaveLength(expected.length);
    if (!expected.length) {
      expect(tracks[0]).toHaveAttribute("r", "8.5");
      expect(tracks[0]).toHaveAttribute("stroke-width", "2.4");
    }
    expected.forEach(([provider, percent, radius, width, color], index) => {
      const arc = arcs[index];
      for (const circle of [tracks[index], arc]) {
        expect(circle).toHaveAttribute("r", String(radius));
        expect(circle).toHaveAttribute("stroke-width", String(width));
      }
      expect(arc).toHaveAttribute("data-quota-provider", provider);
      expect(arc).toHaveAttribute("stroke", color);
      const circumference = 2 * Math.PI * radius;
      expect(Number(arc.getAttribute("stroke-dasharray"))).toBeCloseTo(circumference, 10);
      expect(Number(arc.getAttribute("stroke-dashoffset"))).toBeCloseTo(circumference * (1 - percent / 100), 10);
    });
  }

  it("distinguishes unavailable quota from 0% and exposes host health without a provider", () => {
    const onOpenSettings = vi.fn();
    const hosts = [host("local"), host("dev", "offline"), host("ci", "disconnected")];
    const { rerender } = render(footer({ hosts, onOpenSettings }));
    expect(quotaButton().querySelector('[data-quota-ring-count="0"] path')).toBeInTheDocument();
    expect(quotaButton()).toHaveAttribute("title", expect.stringContaining("No live quota"));
    fireEvent.click(quotaButton());
    expect(screen.getByText("Hosts online 1 / 3")).toBeVisible();
    fireEvent.click(screen.getByText("Manage hosts"));
    expect(onOpenSettings).toHaveBeenCalledExactlyOnceWith("hosts");
    expect(screen.queryByRole("dialog")).toBeNull();
    rerender(footer({ hosts, rateLimits: { refreshing: false, providers: [quota("codex", 0)] } }));
    expect(quotaButton().querySelector('[data-quota-ring-count="1"] path')).toBeNull();
    expect(quotaButton()).toHaveAttribute("title", expect.stringContaining("Codex 0%"));
  });

  it("shows an activity track until an enabled provider has a finite primary percentage", () => {
    const { rerender } = render(footer());
    expectRings();
    rerender(footer({
      disabledAgents: new Set(["codex"]),
      rateLimits: {
        refreshing: false,
        providers: [
          quota("codex", 99), { ...quota("claude", 90), status: "error" }, { ...quota("gemini"), noteEn: "Unlimited" },
          quota("antigravity", NaN), quota("cursor", Infinity), quota("kimi"),
        ],
      },
    }));
    expectRings();
  });

  it("draws just one ring for a single provider and clears it when data disappears", () => {
    const { rerender } = render(footer({ rateLimits: { refreshing: false, providers: [quota("codex", 42)] } }));
    expectRings(["codex", 42, 8.5, 2.6, "#3b82f6"]);
    expect(quotaButton()).toHaveAttribute("title", expect.stringContaining("Codex 42%"));
    rerender(footer({ rateLimits: { refreshing: false, providers: [] } }));
    expectRings();
  });

  it("orders two rings by highest usage, including zero, even when the popover shows remaining quota", () => {
    render(footer({
      usageDisplay: "remaining",
      disabledAgents: new Set(["antigravity"]),
      rateLimits: {
        refreshing: false,
        providers: [quota("codex", 0), quota("claude", 12, 80), quota("antigravity", 99), { ...quota("cursor", 97), status: "error" }],
      },
    }));
    expectRings(["claude", 80, 9, 2.4, "#e2865f"], ["codex", 0, 5.4, 2.2, "#3b82f6"]);
    fireEvent.click(quotaButton());
    expect(screen.getAllByRole("option")).toHaveLength(2);
    expect(screen.getByRole("option", { name: /Claude/ })).toHaveTextContent("20%");
  });

  it("caps rings at three, breaking ties by catalog order and replacing disabled providers", () => {
    const rateLimits = {
      refreshing: false,
      providers: [quota("gemini", 25), quota("codex", 65), quota("antigravity", 90), quota("claude", 65)],
    };
    const { rerender } = render(footer({ rateLimits }));
    expectRings(
      ["antigravity", 90, 9.5, 2, "#8b5cf6"],
      ["claude", 65, 6.4, 2, "#e2865f"],
      ["codex", 65, 3.3, 2, "#3b82f6"],
    );
    rerender(footer({ rateLimits, disabledAgents: new Set(["antigravity"]) }));
    expectRings(
      ["claude", 65, 9.5, 2, "#e2865f"],
      ["codex", 65, 6.4, 2, "#3b82f6"],
      ["gemini", 25, 3.3, 2, "#30d158"],
    );
  });

  it("uses positional colors for other providers and clamps progress to the ring", () => {
    render(footer({ rateLimits: {
      refreshing: false,
      providers: [quota("cursor", 120), quota("kimi", 50), quota("copilot", -5)],
    } }));
    expectRings(
      ["cursor", 100, 9.5, 2, "#3b82f6"],
      ["kimi", 50, 6.4, 2, "#30d158"],
      ["copilot", 0, 3.3, 2, "#8b5cf6"],
    );
  });

  it("forwards refresh, percentage changes and host hook actions", () => {
    const onRefreshRateLimits = vi.fn();
    const onUsageDisplayChange = vi.fn();
    const onOpenHost = vi.fn();
    const agent = { available: true, complete: false, installedEvents: [], untrustedEvents: [] };
    render(footer({
      hosts: [host("vm")],
      hookStatuses: { vm: { hostId: "vm", installed: true, scriptCurrent: false, tmuxSupported: true, claude: agent, codex: agent } },
      rateLimits: { refreshing: false, providers: [quota("claude", 42)] },
      usageDisplay: "used", onRefreshRateLimits, onUsageDisplayChange, onOpenHost,
    }));
    fireEvent.click(quotaButton());
    fireEvent.click(screen.getByRole("button", { name: "Refresh usage" }));
    expect(onRefreshRateLimits).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: /Showing used percentage/ }));
    expect(onUsageDisplayChange).toHaveBeenCalledExactlyOnceWith("remaining");
    fireEvent.click(screen.getByRole("option", { name: /Claude/ }));
    fireEvent.click(screen.getByRole("button", { name: "Open host settings" }));
    expect(onOpenHost).toHaveBeenCalledExactlyOnceWith("vm");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each([
    ["Usage details & history", "stats"],
    ["Manage accounts…", "providerAccounts"],
  ])("closes the dialog and opens %s", (name, page) => {
    const onOpenSettings = vi.fn();
    render(footer({ onOpenSettings }));
    fireEvent.click(quotaButton());
    fireEvent.click(screen.getByRole("button", { name }));
    expect(onOpenSettings).toHaveBeenCalledExactlyOnceWith(page);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

it("lets Appearance enable and disable the classic status bar without changing other settings", () => {
  const props = { onChange: vi.fn(), onLanguageChange: vi.fn() };
  const value = { ...defaultDisplaySettings, statusBarUsageFormat: "{provider}" };
  const { rerender } = render(<AppearancePage {...props} language="en" value={value} />);
  const toggle = screen.getByRole("switch", { name: "Show classic bottom status bar" });
  expect(toggle).not.toBeChecked();
  fireEvent.click(toggle);
  const enabled = { ...value, showClassicStatusBar: true };
  expect(props.onChange).toHaveBeenLastCalledWith(enabled);
  rerender(<AppearancePage {...props} language="zh-CN" value={enabled} />);
  const localized = screen.getByRole("switch", { name: "显示经典底部状态栏" });
  expect(localized).toBeChecked();
  fireEvent.click(localized);
  expect(props.onChange).toHaveBeenLastCalledWith(value);
});
