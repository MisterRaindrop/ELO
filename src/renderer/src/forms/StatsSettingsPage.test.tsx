// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ipcChannels } from "../../../shared/contracts";
import type { UsageStatsReport } from "../../../shared/usage-stats";
import { defaultDisplaySettings } from "../display-settings";
import { SettingsWindow } from "./SettingsWindow";
import { StatsSettingsPage } from "./StatsSettingsPage";
import { sampleReport } from "./stats-report.fixture";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function open(report: UsageStatsReport, language: "zh-CN" | "en" = "zh-CN") {
  let current = report;
  const invoke = vi.fn(async (channel: string, payload?: unknown) => {
    if (channel === ipcChannels.runtimeProfileGet) return "moshi-hub";
    if (channel === ipcChannels.statsProviderSet) {
      const input = payload as { provider: "claude" | "codex" | "google"; enabled: boolean };
      current = { ...current, providers: { ...current.providers, [input.provider]: { enabled: input.enabled } },
        daily: input.enabled ? current.daily : current.daily.filter((row) => row.provider !== input.provider) };
    }
    if (channel === ipcChannels.statsScan && (payload as { force?: boolean })?.force) current = { ...current, scanning: true };
    return { ...current, range: (payload as { range?: UsageStatsReport["range"] })?.range ?? "all" };
  });
  const view = render(<SettingsWindow language={language} value={defaultDisplaySettings} onChange={vi.fn()} onLanguageChange={vi.fn()} onClose={vi.fn()}
    initialPage="stats" invoke={invoke as never} />);
  return { invoke, view, set: (next: UsageStatsReport) => { current = next; } };
}

describe("设置 › 统计和使用情况", () => {
  it("distinguishes a disconnected host with no scan from a cached scan", async () => {
    const report = sampleReport();
    report.sources[1].error = { code: "disconnected", at: Date.now() };
    report.sources.push({ ...report.sources[1], key: "new", label: "new", lastScanAt: null, partial: false });
    open(report);
    const hosts = within(await screen.findByRole("region", { name: "主机" }));
    expect(hosts.getByText("未连接，显示上次扫描的结果")).toBeVisible();
    expect(hosts.getByText("未连接")).toBeVisible();
    expect(hosts.getByText("还没扫描过")).toBeVisible();
    expect(screen.queryByText(/数字里是它上次的结果/)).toBeNull();
  });

  it("shows Moshi's counters, the overview, providers, hosts and recent sessions, and scans if the last scan is old", async () => {
    const { invoke } = open(sampleReport());
    expect(await screen.findByText("已启动 Agent")).toBeInTheDocument();
    expect(invoke.mock.calls.filter(([channel]) => channel === ipcChannels.statsScan)).toHaveLength(1);
    expect(invoke).toHaveBeenCalledWith(ipcChannels.statsScan, { force: false });
    expect(screen.getByRole("heading", { name: "统计和使用情况", level: 1 })).toBeInTheDocument();
    expect(screen.getByText("2 小时 5 分")).toBeInTheDocument();
    expect(screen.getByText("自 2026年11月20日 起跟踪")).toBeInTheDocument();
    const overview = screen.getByRole("region", { name: "使用概述" });
    expect(within(overview).getByText(/更新于 2026\/11\/20 21:04:36 · 部分型号价格不详/)).toBeInTheDocument();
    expect(within(overview).getByText("4.0k")).toBeInTheDocument();
    expect(within(overview).getByText("$1.75")).toBeInTheDocument();
    expect(within(overview).getByText(/仅含已知价格/)).toBeInTheDocument();
    expect(within(overview).getByText("缓存读取占比")).toBeInTheDocument();
    expect(within(overview).getByText("49%")).toBeInTheDocument();
    expect(within(overview).getByText("最多的一天：11月19日")).toBeInTheDocument();
    expect(within(overview).getByText("40 推理")).toBeInTheDocument();
    expect(within(overview).getByText(/有主机这次没有扫描成功/)).toBeInTheDocument();
    expect(screen.getByText("3 个已启用 · 2 个有数据")).toBeInTheDocument();
    expect(screen.getByText("4 个会话")).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Claude" })).getByText("claude-unknown-9")).toBeInTheDocument();
    // Each machine with its own numbers and the reason its last scan failed.
    const hosts = screen.getByRole("region", { name: "主机" });
    expect(within(hosts).getByText("这台 Mac")).toBeInTheDocument();
    expect(within(hosts).getByText("主机上没有 python3，读不了使用记录")).toBeInTheDocument();
    expect(within(hosts).getByText("未读完，下次继续")).toBeInTheDocument();
    expect(within(hosts).getByText("1.0k Token")).toBeInTheDocument();
    expect(within(hosts).getByText("3.0k Token")).toBeInTheDocument();
    const table = screen.getByRole("table");
    expect(within(table).getAllByRole("row")).toHaveLength(3);
    expect(within(table).getByText("api/sub")).toBeInTheDocument();
    expect(within(table).getByText("build")).toBeInTheDocument();
  });

  it("combines provider and host selection and opens provider details", async () => {
    open(sampleReport());
    const select = await screen.findByRole("combobox", { name: "查看范围" });
    expect(within(select).getAllByRole("option").map((option) => option.textContent)).toEqual(["概览", "Claude", "Codex", "Google"]);
    fireEvent.change(select, { target: { value: "codex" } });
    const details = screen.getByRole("region", { name: "Codex 使用情况" });
    const tiles = details.querySelector(".stats-tiles") as HTMLElement;
    expect(within(tiles).getByText("新输入")).toBeInTheDocument();
    expect(within(tiles).getByText("缓存读取")).toBeInTheDocument();
    expect(within(details).getByText("推理输出")).toBeInTheDocument();
    expect(within(details).getByText("1 / 2")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "按型号" })).toHaveTextContent("gpt-5.4");
    expect(screen.getByRole("region", { name: "按目录" })).toHaveTextContent("/srv/api/sub");
    expect(within(screen.getByRole("table")).getAllByRole("row")).toHaveLength(2);
    fireEvent.change(screen.getByRole("combobox", { name: "主机范围" }), { target: { value: "local" } });
    expect(select).toHaveValue("codex");
    expect(screen.getByText("没有会话")).toBeInTheDocument();
    expect(within(details).getByText("0 / 0")).toBeInTheDocument();
    fireEvent.change(select, { target: { value: "claude" } });
    expect(screen.getByRole("region", { name: "Claude 使用情况" })).toHaveTextContent("1 / 4");
    expect(screen.getByRole("region", { name: "按型号" })).toHaveTextContent("claude-opus-4-6");
  });

  it("returns to all hosts when the chosen host is removed", async () => {
    const { set } = open(sampleReport());
    fireEvent.change(await screen.findByRole("combobox", { name: "主机范围" }), { target: { value: "h1" } });
    expect(within(screen.getByRole("region", { name: "使用概述" })).getByText("3.0k")).toBeInTheDocument();
    const claude = within(screen.getByRole("region", { name: "Claude" }));
    expect(claude.getByText("缓存命中率 0%")).toBeInTheDocument();
    const without = sampleReport();
    set({ ...without, sources: without.sources.filter((source) => source.key !== "h1"), daily: without.daily.filter((row) => row.source !== "h1") });
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(screen.getByRole("combobox", { name: "主机范围" })).toHaveValue("all"));
    expect(within(screen.getByRole("region", { name: "使用概述" })).getByText("1.0k")).toBeInTheDocument();
    expect(claude.getByText("缓存命中率 84%")).toBeInTheDocument();
  });

  it("shows scan warnings only for hosts in the selected scope", async () => {
    open(sampleReport());
    fireEvent.change(await screen.findByRole("combobox", { name: "主机范围" }), { target: { value: "local" } });
    expect(screen.queryByText(/有主机这次没有扫描成功/u)).toBeNull();
    expect(screen.queryByText("主机上没有 python3，读不了使用记录")).toBeNull();
    fireEvent.change(screen.getByRole("combobox", { name: "主机范围" }), { target: { value: "h1" } });
    expect(screen.getByText(/有主机这次没有扫描成功/u)).toBeInTheDocument();
    expect(screen.getByText("主机上没有 python3，读不了使用记录")).toBeInTheDocument();
  });

  it("refreshes, keeps polling while a scan runs, and switches a provider off and on", async () => {
    const { invoke, set } = open(sampleReport());
    fireEvent.click(await screen.findByRole("button", { name: "刷新" }));
    expect(invoke).toHaveBeenCalledWith(ipcChannels.statsScan, { force: true });
    expect(await screen.findByText(/正在扫描…/)).toBeInTheDocument();
    expect(screen.getAllByText("扫描中")).toHaveLength(3);
    expect(screen.getByRole("button", { name: "刷新" })).toBeDisabled();
    // The page asks again while the scan runs, until it is over.
    set(sampleReport());
    await waitFor(() => expect(screen.queryByText(/正在扫描…/)).toBeNull(), { timeout: 4_000 });
    expect(invoke).toHaveBeenCalledWith(ipcChannels.statsGet);

    fireEvent.click(screen.getByRole("switch", { name: "统计 Codex" }));
    expect(invoke).toHaveBeenCalledWith(ipcChannels.statsProviderSet, { provider: "codex", enabled: false });
    expect(await screen.findByText("关闭后不再扫描，它的数字也不计入上面。")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "统计 Codex" })).not.toBeChecked();
    expect(screen.getByText("2 个已启用 · 1 个有数据")).toBeInTheDocument();
  });

  it("speaks English", async () => {
    open(sampleReport(), "en");
    expect(await screen.findByText("Agents started")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Stats & usage", level: 1 })).toBeInTheDocument();
    expect(screen.getByText("Cache read share")).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Codex" })).getByText("Cache hit rate 67%")).toBeInTheDocument();
    expect(screen.getByText("No python3 on the host, so its records cannot be read")).toBeInTheDocument();
    expect(screen.getByText("Tracking since Nov 20, 2026")).toBeInTheDocument();
    expect(screen.getByText("2h 5m")).toBeInTheDocument();
    expect(screen.getByText("Agent active time")).toBeInTheDocument();
    expect(screen.getByText("Estimated API-equivalent cost using ELO's bundled pricing table, not your actual subscription bill")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Date range" })).toHaveTextContent("Today7 days30 days90 daysAll time");
  });

  it("reads ranges from the cached report without starting another scan", async () => {
    const { invoke, set } = open(sampleReport());
    const todayBtn = await screen.findByRole("button", { name: "今天" });
    fireEvent.click(todayBtn);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.statsGet, { range: "1d" }));
    expect(screen.getByRole("button", { name: "今天" })).toHaveAttribute("aria-pressed", "true");
    const seven = screen.getByRole("button", { name: "7 天" });
    const filtered = sampleReport();
    set({ ...filtered, daily: filtered.daily.filter((row) => row.provider === "codex"), sessions: filtered.sessions.filter((row) => row.provider === "codex") });
    fireEvent.click(seven);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.statsGet, { range: "7d" }));
    expect(screen.getByRole("button", { name: "7 天" })).toHaveAttribute("aria-pressed", "true");
    await waitFor(() => expect(screen.getByRole("region", { name: "使用概述" })).toHaveTextContent("1.0k"));
    expect(screen.getByRole("table")).not.toHaveTextContent("claude-opus-4-6");
    expect(within(screen.getByRole("region", { name: "Claude" })).getByText("缓存命中率 —")).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Codex" })).getByText("缓存命中率 67%")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "30 天" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.statsGet, { range: "30d" }));
    fireEvent.click(screen.getByRole("button", { name: "90 天" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.statsGet, { range: "90d" }));
    expect(invoke.mock.calls.filter(([channel]) => channel === ipcChannels.statsScan)).toHaveLength(1);
  });

  it("ignores late range responses and keeps provider/host selection across range changes", async () => {
    const pending = new Map<string, (report: UsageStatsReport) => void>();
    const invoke = vi.fn((channel: string, payload?: unknown) => {
      if (channel === ipcChannels.statsScan) return Promise.resolve(sampleReport());
      return new Promise<UsageStatsReport>((resolve) => pending.set((payload as { range: string }).range, resolve));
    });
    render(<StatsSettingsPage language="zh-CN" invoke={invoke as never} />);
    fireEvent.change(await screen.findByRole("combobox", { name: "查看范围" }), { target: { value: "codex" } });
    fireEvent.change(screen.getByRole("combobox", { name: "主机范围" }), { target: { value: "h1" } });
    fireEvent.click(screen.getByRole("button", { name: "7 天" }));
    expect(screen.queryByRole("region", { name: "Codex 使用情况" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "30 天" }));
    await act(async () => pending.get("30d")!({ ...sampleReport(), range: "30d" }));
    await act(async () => pending.get("7d")!({ ...sampleReport(), range: "7d", daily: [] }));
    expect(screen.getByRole("button", { name: "30 天" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("combobox", { name: "查看范围" })).toHaveValue("codex");
    expect(screen.getByRole("combobox", { name: "主机范围" })).toHaveValue("h1");
    expect(screen.getByRole("region", { name: "Codex 使用情况" })).toHaveTextContent("1 / 2");
  });

  it("labels unknown prices and active time in Chinese, shows hover token tooltips on the heatmap, and shares the responsive grid class", async () => {
    const report = sampleReport();
    report.daily = report.daily.filter((row) => row.cost === null);
    open(report);
    const activity = await screen.findByText("Agent 活动时间");
    expect(activity.closest(".stats-counters")).toHaveClass("stats-grid--responsive");
    const overview = screen.getByRole("region", { name: "使用概述" });
    expect(within(overview).getByText("不详")).toBeInTheDocument();
    expect(within(overview).queryByText(/\$0\.00/u)).toBeNull();
    expect(within(overview).getByText("按 ELO 内置价格表估算的 API 等价成本，不是订阅的实际账单")).toBeInTheDocument();
    expect(screen.queryByText(/Orca/u)).toBeNull();
    // Hovering a heatmap cell shows an instant tooltip with its day and token count.
    const cell = overview.querySelector(".stats-heat:not(.stats-heat--pad)") as HTMLElement;
    fireEvent.mouseEnter(cell);
    expect(within(overview).getByRole("tooltip")).toHaveTextContent(/Token/u);
    fireEvent.mouseLeave(overview.querySelector(".stats-heatmap-shell")!);
    expect(within(overview).queryByRole("tooltip")).toBeNull();
  });

  it("renders live 5h and weekly quota windows on provider cards alongside rolling 5h/7d usage", async () => {
    const report = {
      ...sampleReport(),
      providerWindows: [
        { provider: "claude" as const, source: "local", window: "5h" as const, total: 500_000, activity: 12, cost: 2.5, unpriced: false },
        { provider: "claude" as const, source: "local", window: "7d" as const, total: 3_000_000, activity: 40, cost: 15, unpriced: false },
        { provider: "google" as const, source: "local", window: "5h" as const, total: 200_000, activity: 5, cost: 1.2, unpriced: false },
        { provider: "google" as const, source: "local", window: "7d" as const, total: 1_500_000, activity: 30, cost: 8.4, unpriced: false },
      ],
    };
    const invoke = vi.fn(async () => report);
    const rateLimits = {
      refreshing: false,
      providers: [
        {
          provider: "claude" as const,
          plan: "Max",
          status: "ok" as const,
          updatedAt: new Date().toISOString(),
          windows: [
            { id: "5h", label: "5h", detailLabel: "5 小时", detailLabelEn: "5h", usedPercent: 42, resetsAt: new Date(Date.now() + 2 * 3_600_000).toISOString() },
            { id: "weekly", label: "周", detailLabel: "每周", detailLabelEn: "Weekly", usedPercent: 68, resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString() },
          ],
        },
      ],
    };
    render(<StatsSettingsPage language="zh-CN" invoke={invoke as never} rateLimits={rateLimits} />);
    const claudeCard = await screen.findByRole("region", { name: "Claude" });
    expect(within(claudeCard).getByText("Max")).toBeInTheDocument();
    expect(within(claudeCard).getByText("5 小时")).toBeInTheDocument();
    expect(within(claudeCard).getByText("42%")).toBeInTheDocument();
    expect(within(claudeCard).getByText("每周")).toBeInTheDocument();
    expect(within(claudeCard).getByText("68%")).toBeInTheDocument();
    expect(within(claudeCard).getByText("500.0k Token · 12 轮")).toBeInTheDocument();
    expect(within(claudeCard).getByText("$2.50")).toBeInTheDocument();
    // Google without live quota % falls back to clean 5h / 7d rolling usage cards.
    const googleCard = screen.getByRole("region", { name: "Google" });
    expect(within(googleCard).getByText("近 5 小时")).toBeInTheDocument();
    expect(within(googleCard).getByText("近 7 天（周）")).toBeInTheDocument();
    expect(within(googleCard).getByText("200.0k Token")).toBeInTheDocument();
    expect(within(googleCard).getByText("$8.40")).toBeInTheDocument();
  });

  it("says when all providers are off", async () => {
    const report = { ...sampleReport(), providers: { claude: { enabled: false }, codex: { enabled: false }, google: { enabled: false } }, daily: [], sessions: [], sessionCounts: [], models: [] };
    open(report);
    expect(await screen.findByText(/Claude、Codex 和 Google 都已关闭/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "刷新" })).toBeDisabled();
    await act(async () => undefined);
  });
});
