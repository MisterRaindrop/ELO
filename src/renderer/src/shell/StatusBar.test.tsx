// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostSnapshot } from "../../../shared/contracts";
import { hookChannels, type AgentHookStatus, type HostHookStatus } from "../../../shared/hook-contracts";
import type { RateLimitsSnapshot } from "../../../shared/rate-limits";
import { selectStatusBarAgents, StatusBar, useHookStatuses } from "./StatusBar";

const agent = (overrides: Partial<AgentHookStatus> = {}): AgentHookStatus => ({ available: true, installedEvents: ["a", "b"], complete: true, untrustedEvents: [], ...overrides });
const status = (hostId: string, overrides: Partial<HostHookStatus> = {}): HostHookStatus => ({
  hostId, scriptVersion: 13, scriptCurrent: true, expectedScriptVersion: 13, tmuxSupported: true,
  claude: agent(), codex: agent(), installed: true, ...overrides,
});
const host = (id: string, runtimeState: HostSnapshot["runtimeState"] = "online", error?: string): HostSnapshot => ({
  host: { id, displayName: id, address: `${id}.test`, sshPort: 22, username: "dev", authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "" },
  runtimeState,
  sessions: [],
  ...(error ? { error } : {}),
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function bar(overrides: Partial<React.ComponentProps<typeof StatusBar>> = {}): React.JSX.Element {
  return (
    <StatusBar
      language="zh-CN"
      hosts={[host("host-a"), host("test2")]}
      hookStatuses={{}}
      checking={false}
      syncing={false}
      onRecheck={vi.fn()}
      onOpenHost={vi.fn()}
      onOpenHosts={vi.fn()}
      core={{ ok: true, label: "已保存到本机 ELO Core" }}
      terminals={3}
      {...overrides}
    />
  );
}

describe("StatusBar", () => {
  it("shows the Claude and Codex hooks per host, and what needs updating", () => {
    const onOpenHost = vi.fn();
    render(bar({
      onOpenHost,
      hookStatuses: {
        "host-a": status("host-a"),
        test2: status("test2", { scriptCurrent: false, codex: agent({ available: false, installedEvents: [], complete: false }) }),
      },
    }));
    expect(screen.getByTitle(/Claude 钩子\s+host-a：已接入\s+test2：已接入/u)).toHaveClass("status-bar__agent--ok");
    expect(screen.getByTitle(/Codex 钩子\s+host-a：已接入\s+test2：未安装/u)).toHaveClass("status-bar__agent--ok");
    fireEvent.click(screen.getByRole("button", { name: "钩子要更新" }));
    expect(onOpenHost).toHaveBeenCalledWith("test2");
    expect(screen.queryByRole("button", { name: "网络问题" })).toBeNull();
  });

  it("warns about hosts it cannot reach and rechecks on request", () => {
    const onRecheck = vi.fn();
    const onOpenHost = vi.fn();
    render(bar({ hosts: [host("host-a"), host("test2", "offline", "ssh: connect timed out")], onRecheck, onOpenHost }));
    const warning = screen.getByRole("button", { name: "网络问题" });
    expect(warning).toHaveAttribute("title", "test2：ssh: connect timed out");
    fireEvent.click(warning);
    expect(onOpenHost).toHaveBeenCalledWith("test2");
    fireEvent.click(screen.getByRole("button", { name: "重新检查主机和钩子" }));
    expect(onRecheck).toHaveBeenCalledOnce();
  });

  it("shows the knowledge base's collection, Core, open terminals and connected hosts", () => {
    const onOpen = vi.fn();
    const onOpenHosts = vi.fn();
    const view = render(bar({
      hosts: [host("host-a"), host("test2", "offline")],
      knowledge: { title: "知识库 · 增量收集", lastRunAt: "2026-11-20T06:20:00.000Z", onOpen },
      onOpenHosts,
    }));
    fireEvent.click(screen.getByRole("button", { name: /^收集于 / }));
    expect(onOpen).toHaveBeenCalledOnce();
    expect(screen.getByTitle("Bot 数据已保存到本机 ELO Core")).toHaveTextContent("Core");
    expect(screen.getByTitle("打开的终端：3")).toHaveTextContent("3");
    fireEvent.click(screen.getByRole("button", { name: "1 个主机" }));
    expect(onOpenHosts).toHaveBeenCalledOnce();

    view.rerender(bar({ core: { ok: false, label: "Bot 数据读取失败：磁盘满" }, knowledge: { title: "知识库", lastError: "timeout", onOpen } }));
    expect(screen.getByTitle("Bot 数据读取失败：磁盘满")).toHaveClass("status-bar__core--error");
    expect(screen.getByRole("button", { name: "收集失败" })).toHaveClass("status-bar__item--warn");
  });

  it("dynamically renders only quota-capable agent chips when live quotas exist, and opens UsageQuotaPopover on click", () => {
    const store = new Map<string, string>();
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => { store.set(key, String(value)); },
        removeItem: (key: string) => { store.delete(key); },
        clear: () => { store.clear(); },
      },
    });
    const rateLimits: RateLimitsSnapshot = {
      refreshing: false,
      lastUpdatedAt: "2026-11-25T07:55:00.000Z",
      providers: [
        {
          provider: "claude",
          plan: "Team",
          status: "ok",
          updatedAt: "2026-11-25T07:55:00.000Z",
          windows: [
            { id: "5h", label: "5h", detailLabel: "5 小时窗口", usedPercent: 20 },
            { id: "weekly", label: "周", detailLabel: "每周总量", usedPercent: 90 },
          ],
        },
        {
          provider: "antigravity",
          plan: "Pro",
          status: "ok",
          updatedAt: "2026-11-25T07:56:00.000Z",
          windows: [
            { id: "gemini-weekly", label: "Gemini 周", detailLabel: "Gemini · 每周", usedPercent: 12 },
          ],
        },
        {
          provider: "opencode",
          status: "unavailable",
          updatedAt: "2026-11-25T07:56:00.000Z",
          windows: [],
        },
      ],
    };

    render(bar({
      installedAgents: ["claude", "codex", "antigravity", "cursor", "gemini", "opencode"],
      activeAgents: ["cursor"],
      rateLimits,
    }));

    // Only providers with live displayable quota are shown (Claude 90%, Antigravity 12%)
    const claudeChip = screen.getByRole("button", { name: /Claude/ });
    expect(claudeChip).toHaveTextContent("90%");

    const antigravityChip = screen.getByRole("button", { name: /Antigravity/ });
    expect(antigravityChip).toHaveClass("status-bar__agent--ok");
    expect(antigravityChip).toHaveAttribute("title", "Antigravity：已在主机安装 · 点击查看使用量");
    expect(antigravityChip).toHaveTextContent("12%");

    expect(screen.queryByRole("button", { name: /OpenCode/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Cursor/ })).toBeNull();

    // Clicking an agent chip opens the UsageQuotaPopover without pre-opening the hover detail flyout
    fireEvent.click(antigravityChip);
    expect(screen.getByRole("dialog", { name: "使用量与代理额度" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Antigravity 详情")).toBeNull();

    // Hovering a row in the popover reveals the detail flyout
    fireEvent.mouseEnter(screen.getByRole("option", { name: /Antigravity/ }));
    expect(screen.getByLabelText("Antigravity 详情")).toBeInTheDocument();

    // Clicking the same chip toggles it closed
    fireEvent.click(antigravityChip);
    expect(screen.queryByRole("dialog", { name: "使用量与代理额度" })).toBeNull();
  });
});

describe("selectStatusBarAgents", () => {
  it("defaults to claude and codex when no installed agents or live quotas are provided", () => {
    expect(selectStatusBarAgents()).toEqual(["claude", "codex"]);
  });

  it("shows only live quota providers sorted by usage when quotas exist, skipping disabled and quota-less ones", () => {
    const rateLimits: RateLimitsSnapshot = {
      refreshing: false,
      providers: [
        {
          provider: "antigravity",
          status: "ok",
          updatedAt: "2026-11-25T07:55:00.000Z",
          windows: [{ id: "w", label: "周", detailLabel: "每周", usedPercent: 10 }],
        },
        {
          provider: "claude",
          status: "ok",
          updatedAt: "2026-11-25T07:55:00.000Z",
          windows: [{ id: "w", label: "周", detailLabel: "每周", usedPercent: 35 }],
        },
        {
          provider: "cursor",
          status: "ok",
          updatedAt: "2026-11-25T07:55:00.000Z",
          windows: [{ id: "w", label: "月", detailLabel: "每月", usedPercent: 50 }],
        },
        {
          provider: "opencode",
          status: "unavailable",
          updatedAt: "2026-11-25T07:55:00.000Z",
          windows: [],
        },
      ],
    };
    const result = selectStatusBarAgents({
      installedAgents: ["claude", "codex", "gemini", "cursor", "antigravity", "aider"],
      defaultAgent: "cursor",
      activeAgents: ["aider"],
      disabledAgents: new Set(["cursor"]),
      rateLimits,
    });
    expect(result).toEqual(["claude", "antigravity"]);
  });

  it("falls back to visible built-in agents when live quotas exist only for hidden otherAgents", () => {
    const rateLimits: RateLimitsSnapshot = {
      refreshing: false,
      providers: [
        {
          provider: "cursor",
          status: "ok",
          updatedAt: "2026-11-25T07:55:00.000Z",
          windows: [{ id: "w", label: "月", detailLabel: "每月", usedPercent: 50 }],
        },
      ],
    };
    expect(selectStatusBarAgents({
      rateLimits,
      visibility: { claude: true, codex: true, otherAgents: false },
    })).toEqual(["claude", "codex"]);
  });

  it("renders all five live quota providers directly without collapsing into an overflow chip", () => {
    const rateLimits: RateLimitsSnapshot = {
      refreshing: false,
      providers: [
        { provider: "claude", status: "ok", updatedAt: "2026-11-25T07:55:00.000Z", windows: [{ id: "w", label: "周", detailLabel: "每周", usedPercent: 80 }] },
        { provider: "codex", status: "ok", updatedAt: "2026-11-25T07:55:00.000Z", windows: [{ id: "w", label: "周", detailLabel: "每周", usedPercent: 15 }] },
        { provider: "antigravity", status: "ok", updatedAt: "2026-11-25T07:55:00.000Z", windows: [{ id: "w", label: "周", detailLabel: "每周", usedPercent: 24 }] },
        { provider: "cursor", status: "ok", updatedAt: "2026-11-25T07:55:00.000Z", windows: [{ id: "w", label: "月", detailLabel: "每月", usedPercent: 5 }] },
        { provider: "opencode", status: "ok", updatedAt: "2026-11-25T07:55:00.000Z", windows: [{ id: "w", label: "周", detailLabel: "每周", usedPercent: 40 }] },
      ],
    };
    render(bar({ rateLimits }));
    expect(screen.getByRole("button", { name: /Claude/ })).toHaveTextContent("80%");
    expect(screen.getByRole("button", { name: /OpenCode/ })).toHaveTextContent("40%");
    expect(screen.getByRole("button", { name: /Antigravity/ })).toHaveTextContent("24%");
    expect(screen.getByRole("button", { name: /Codex/ })).toHaveTextContent("15%");
    expect(screen.getByRole("button", { name: /Cursor/ })).toHaveTextContent("5%");
    expect(screen.queryByRole("button", { name: /另外 .* 个代理/ })).toBeNull();
  });
});

describe("useHookStatuses", () => {
  it("probes each online host once after start, and every online host again on recheck", async () => {
    vi.useFakeTimers();
    const invoke = vi.fn(async (_channel: string, hostId: unknown) => status(String(hostId)));
    const hosts = [host("host-a"), host("test2", "offline")];
    const { result, rerender } = renderHook(({ list }) => useHookStatuses(list, invoke as never), { initialProps: { list: hosts } });
    expect(invoke).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(invoke.mock.calls).toEqual([[hookChannels.status, "host-a"]]);
    expect(Object.keys(result.current.statuses)).toEqual(["host-a"]);

    // A host coming online is probed too; one already probed is not asked again.
    rerender({ list: [host("host-a"), host("test2")] });
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(invoke.mock.calls.map(([, id]) => id)).toEqual(["host-a", "test2"]);

    await act(async () => { await result.current.recheck(); });
    expect(invoke.mock.calls.map(([, id]) => id)).toEqual(["host-a", "test2", "host-a", "test2"]);
    // A deleted host's state goes with it.
    rerender({ list: [host("host-a")] });
    expect(Object.keys(result.current.statuses)).toEqual(["host-a"]);
  });
});
