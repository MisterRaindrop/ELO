// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
/*
 * The page follows Orca's Stats & Usage page (https://github.com/stablyai/orca):
 * src/renderer/src/components/stats/StatsPane.tsx, UsageOverviewPane.tsx, usage-overview-sections.tsx
 * and UsageRecentSessionsTable.tsx — the counters, the overview's tiles, the daily-intensity grid,
 * the token mix, the provider rows and the recent-sessions table — drawn with Moshi's settings
 * styles. The 主机 section is Moshi's own: usage here also comes from remote hosts.
 *
 * MIT License
 *
 * Copyright (c) 2026 Lovecast Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { TerminalAgentId } from "../../../shared/agent-catalog";
import { ipcChannels, type Language } from "../../../shared/contracts";
import {
  clampPercent,
  formatResetCountdown,
  quotaSeverity,
  type ProviderQuotaSnapshot,
  type QuotaWindow,
  type RateLimitsSnapshot,
} from "../../../shared/rate-limits";
import { usageProviders, usageRanges, type UsageProvider, type UsageRange, type UsageSourceState, type UsageStatsReport } from "../../../shared/usage-stats";
import { SettingsIcon } from "./settings-icons";
import {
  buildStatsView,
  formatDuration,
  formatShare,
  formatTokens,
  providerCards,
  sourceTotals,
  type StatsView,
} from "./stats-model";
import { statsCopy as copy, type StatsCopy as Copy } from "./stats-copy";
import { StatsProviderDetails, StatTile, costAmount, costLabel } from "./StatsProviderDetails";
import "./stats-page.css";

type Invoke = <T>(channel: string, payload?: unknown) => Promise<T>;
const bridgeInvoke: Invoke = async (channel, payload) => window.moshi.invoke(channel, payload);
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");
/** How often the page asks for the report while a scan runs (hosts finish one by one). */
const POLL_MS = 1_500;

const providerName: Record<UsageProvider, string> = { claude: "Claude", codex: "Codex", google: "Google" };
const quotaAgentId: Record<UsageProvider, TerminalAgentId> = { claude: "claude", codex: "codex", google: "antigravity" };

function quotaWindowLabel(window: QuotaWindow, language: Language): string {
  return language === "zh-CN" ? window.detailLabel : (window.detailLabelEn ?? window.detailLabel);
}

function quotaWindowBucket(window: QuotaWindow): "5h" | "7d" | null {
  if (window.id === "5h" || window.id.endsWith("-5h")) return "5h";
  if (window.id === "weekly" || window.id === "7d" || window.id === "seven_day" || window.id.endsWith("-weekly")) return "7d";
  return null;
}

function sourceName(t: Copy, source: UsageSourceState | undefined, key: string): string {
  if (!source) return key;
  return source.local ? t.thisMac : source.label || key;
}

function sourceError(t: Copy, source: UsageSourceState): string | null {
  if (!source.error) return null;
  const text = t.errors[source.error.code] ?? t.errors.failed;
  if (source.lastScanAt && (source.error.code === "offline" || source.error.code === "disconnected")) return t.cached(text);
  return source.error.code === "failed" && source.error.detail ? `${text}${t.locale === "zh-CN" ? "：" : ": "}${source.error.detail}` : text;
}

function dayLabel(day: string, locale: string): string {
  const parsed = new Date(`${day}T12:00:00`);
  return Number.isNaN(parsed.getTime()) ? day : parsed.toLocaleDateString(locale, { month: locale === "zh-CN" ? "long" : "short", day: "numeric" });
}

function monthLabel(day: string, locale: string): string {
  const parsed = new Date(`${day}T12:00:00`);
  return Number.isNaN(parsed.getTime()) ? "" : parsed.toLocaleDateString(locale, { month: "short" });
}

function directoryLabel(cwd: string | null, fallback: string): string {
  if (!cwd) return fallback;
  const parts = cwd.split("/").filter(Boolean);
  return parts.length >= 2 ? parts.slice(-2).join("/") : (parts[0] ?? cwd);
}

/** 设置 › 统计和使用情况. */
export function StatsSettingsPage({
  language,
  invoke = bridgeInvoke,
  rateLimits,
  onRefreshRateLimits,
}: {
  language: Language;
  invoke?: Invoke;
  rateLimits?: RateLimitsSnapshot;
  onRefreshRateLimits?: () => void;
}): React.JSX.Element {
  const t = copy[language];
  const [report, setReport] = useState<UsageStatsReport>();
  const [error, setError] = useState("");
  const [view, setView] = useState<StatsView>("overview");
  const [busy, setBusy] = useState(false);
  const [host, setHost] = useState("all");
  const [range, setRange] = useState<UsageRange>("all");
  const [hoveredCell, setHoveredCell] = useState<{ day: string; total: number; x: number; y: number } | null>(null);
  const heatmapShellRef = useRef<HTMLDivElement>(null);
  const heatmapScrollRef = useRef<HTMLDivElement>(null);
  const latestRequest = useRef(0);
  const alive = useRef(true);

  const request = async (channel: string, payload?: unknown): Promise<void> => {
    const ticket = ++latestRequest.current;
    try {
      const next = await (payload === undefined ? invoke<UsageStatsReport>(channel) : invoke<UsageStatsReport>(channel, payload));
      if (alive.current && ticket === latestRequest.current && next && Array.isArray(next.daily)) {
        setReport(next);
        setError("");
      }
    } catch (reason) {
      if (alive.current && ticket === latestRequest.current) setError(errorText(reason));
    }
  };
  const rangeQuery = range === "all" ? {} : { range };
  const chooseRange = (next: UsageRange): void => {
    setRange(next);
    setError("");
    void request(ipcChannels.statsGet, { range: next });
  };

  useEffect(() => {
    alive.current = true;
    // Answers at once with the numbers kept so far, and scans again when the last scan is a few minutes old.
    void request(ipcChannels.statsScan, { force: false });
    return () => { alive.current = false; latestRequest.current++; };
  }, [invoke]);

  // While a scan runs, hosts finish one by one: keep the numbers current.
  const scanning = report?.scanning === true;
  useEffect(() => {
    if (!scanning) return;
    const timer = window.setInterval(() => {
      void request(ipcChannels.statsGet, range === "all" ? undefined : { range });
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [scanning, invoke, range]);

  const refresh = (): void => {
    setError("");
    void request(ipcChannels.statsScan, { ...rangeQuery, force: true });
    onRefreshRateLimits?.();
  };
  const toggle = (provider: UsageProvider, enabled: boolean): void => {
    setBusy(true);
    setError("");
    void request(ipcChannels.statsProviderSet, { ...rangeQuery, provider, enabled }).finally(() => { if (alive.current) setBusy(false); });
  };

  // Removing a host resets only the host scope; the selected provider stays selected.
  const shownHost = host !== "all" && !report?.sources.some((source) => source.key === host) ? "all" : host;
  const shown = view;
  const model = useMemo(() => (report ? buildStatsView(report, shown, new Date(), shownHost) : undefined), [report, shown, shownHost]);
  const cards = useMemo(() => (report ? providerCards(report, shownHost) : []), [report, shownHost]);
  const weekCount = model?.weeks.length ?? 0;
  useEffect(() => {
    const el = heatmapScrollRef.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [weekCount, range, shown, shownHost]);
  if (!report || !model) return <p className="settings-hint">{error || t.reading}</p>;

  const locale = t.locale;
  const sources = new Map(report.sources.map((source) => [source.key, source]));
  const quotasByAgent = new Map<TerminalAgentId, ProviderQuotaSnapshot>(
    (rateLimits?.providers ?? []).map((snapshot) => [snapshot.provider, snapshot]),
  );
  const nowMs = Date.now();
  const anyEnabled = usageProviders.some((item) => report.providers[item].enabled);
  const anyFailed = report.sources.some((source) => source.error && (shownHost === "all" || source.key === shownHost));
  const date = new Date(report.trackedSince).toLocaleDateString(locale, { year: "numeric", month: language === "zh-CN" ? "long" : "short", day: "numeric" });
  const lastScan = shownHost === "all" ? report.lastScanAt : sources.get(shownHost)?.lastScanAt;
  const updated = lastScan ? t.updated(new Date(lastScan).toLocaleString(locale)) : t.notScanned;
  const totals = model.totals;
  const overview = shown === "overview";
  const provider = overview ? undefined : shown as UsageProvider;
  const title = provider ? t.providerUsage(providerName[provider]) : t.usageOverview;
  const ready = report.range === range;
  const enabled = provider ? report.providers[provider].enabled : anyEnabled;
  const mix = [
    { key: "input", label: t.newInput, value: totals.input },
    { key: "write", label: t.cacheWrite, value: totals.cacheWrite },
    { key: "read", label: t.cacheRead, value: totals.cacheRead },
    { key: "output", label: t.output, value: totals.output },
  ];
  const mixTotal = mix.reduce((sum, part) => sum + part.value, 0);
  const firstDay = model.weeks[0]?.find(Boolean)?.day;
  const lastDay = model.weeks.flat().filter(Boolean).at(-1)?.day;
  const weekMonths = (() => {
    let previousMonth = "";
    let lastLabeledColumn = -99;
    return model.weeks.map((week, column) => {
      const first = week.find(Boolean);
      if (!first) return "";
      const monthKey = first.day.slice(0, 7);
      if (monthKey === previousMonth) return "";
      previousMonth = monthKey;
      if (column - lastLabeledColumn < 2) return "";
      lastLabeledColumn = column;
      return monthLabel(first.day, locale);
    });
  })();
  const inspectCell = (cell: { day: string; total: number }, element: HTMLElement): void => {
    const shell = heatmapShellRef.current;
    if (!shell) {
      setHoveredCell({ day: cell.day, total: cell.total, x: 0, y: 0 });
      return;
    }
    const shellRect = shell.getBoundingClientRect();
    const cellRect = element.getBoundingClientRect();
    const rawX = cellRect.left - shellRect.left + cellRect.width / 2;
    const x = shellRect.width > 120 ? Math.min(Math.max(rawX, 56), shellRect.width - 56) : rawX;
    const y = cellRect.top - shellRect.top;
    setHoveredCell({ day: cell.day, total: cell.total, x, y });
  };

  return (
    <div className="stats-page">
      <div className="stats-counters stats-grid--responsive">
        <StatTile icon="terminal" label={t.sessionsStarted} hint={t.sessionsStartedHint} value={report.sessionsStarted.toLocaleString(locale)} />
        <StatTile icon="pulse" label={t.workingTime} hint={t.workingTimeHint} value={formatDuration(report.workingMs, language)} />
        <StatTile icon="merge" label={t.prs} hint={t.prsHint} value={report.prsCreated.toLocaleString(locale)} />
      </div>
      <p className="settings-hint stats-since">{t.trackingSince(date)}</p>

      <div className="settings-section-heading stats-heading">
        <h3 className="settings-section-title">{t.analytics}</h3>
      </div>
      <div className="stats-toolbar">
        <div className="stats-range" role="group" aria-label={t.dateRange}>
          {usageRanges.map((value) => <button key={value} type="button" aria-pressed={range === value} disabled={busy}
            onClick={() => chooseRange(value)}>{t.ranges[value]}</button>)}
        </div>
        <div className="stats-toolbar__selects">
          <select aria-label={t.view} value={shown} onChange={(event) => setView(event.target.value as StatsView)}>
            <option value="overview">{t.overview}</option>
            <option value="claude">Claude</option>
            <option value="codex">Codex</option>
            <option value="google">Google</option>
          </select>
          <select aria-label={t.hostFilter} value={shownHost} onChange={(event) => setHost(event.target.value)}>
            <option value="all">{t.allHosts}</option>
            {report.sources.map((source) => <option key={source.key} value={source.key}>{sourceName(t, source, source.key)}</option>)}
          </select>
        </div>
      </div>
      {!ready && !error ? <p className="settings-hint" role="status">{t.reading}</p> : null}
      <div className="stats-content" hidden={!ready} aria-busy={!ready}>
        <section className="settings-box stats-overview" aria-label={title}>
          <header className="stats-overview__head">
            <div>
              <strong>{title}</strong>
              <small>
                {scanning ? t.scanning : updated}
                {totals.unpriced && totals.cost !== null ? ` · ${t.unpriced}` : ""}
              </small>
              {anyFailed ? <small className="stats-warning">{t.someFailed}</small> : null}
            </div>
            {provider ? <input type="checkbox" role="switch" className="stats-switch" aria-label={t.enable(providerName[provider])}
              checked={enabled} disabled={busy} onChange={(event) => toggle(provider, event.target.checked)} /> : null}
            <button type="button" className={`settings-icon-button${scanning ? " stats-spinning" : ""}`} aria-label={t.refresh} title={t.refresh} disabled={scanning || !anyEnabled} onClick={refresh}>
              <SettingsIcon name="sync" />
            </button>
          </header>
          {!enabled ? <p className="settings-list__empty">{provider ? t.providerOffHint : t.noProviders}</p> : (
            <>
              {overview ? <div className="stats-tiles stats-grid--responsive">
                <StatTile icon="spark" label={t.totalTokens} value={formatTokens(totals.total, locale)} title={totals.total.toLocaleString(locale)} />
                <StatTile
                  icon="coins"
                  label={t.cost}
                  note={totals.cost !== null && totals.unpriced ? t.partialCost : undefined}
                  value={costAmount(totals, t)}
                  title={t.costHint}
                />
                <StatTile icon="calendar" label={t.activeDays} value={model.activeDays.toLocaleString(locale)} />
                <StatTile icon="database" label={t.cacheShare} value={formatShare(model.cacheReadShare)} title={t.cacheShareHint} />
              </div> : <StatsProviderDetails provider={provider!} model={model} t={t} />}
              <p className="settings-hint stats-cost-hint">{t.costHint}</p>
              {!model.hasData ? <p className="settings-list__empty">{t.noData}</p> : (
                <div className="stats-panels">
                  <section className="stats-panel" aria-label={t.daily}>
                    <div className="stats-panel__head">
                      <span><strong>{t.daily}</strong><small>{t.dailyHint}</small></span>
                      {model.best ? <span className="settings-chip" title={t.dayTokens(model.best.day, model.best.total.toLocaleString(locale))}>{t.best(dayLabel(model.best.day, locale))}</span> : null}
                    </div>
                    <div
                      className="stats-heatmap-shell"
                      ref={heatmapShellRef}
                      onMouseLeave={() => setHoveredCell(null)}
                    >
                      {hoveredCell ? (
                        <div
                          className="stats-heatmap__tooltip"
                          role="tooltip"
                          style={{ left: `${hoveredCell.x}px`, top: `${hoveredCell.y}px` }}
                        >
                          <strong>{dayLabel(hoveredCell.day, locale)}</strong>
                          <span>{t.tokens(formatTokens(hoveredCell.total, locale))}</span>
                        </div>
                      ) : null}
                      <div className="stats-heatmap__body">
                        <div className="stats-heatmap__weekdays" aria-hidden="true">
                          <span className="stats-heatmap__month-spacer" />
                          {t.weekdays.map((label, row) => <span key={row}>{label}</span>)}
                        </div>
                        <div className="stats-heatmap" ref={heatmapScrollRef} role="img" aria-label={t.daily} onScroll={() => setHoveredCell(null)}>
                          {model.weeks.map((week, column) => (
                            <div key={column} className="stats-heatmap__col">
                              <span className="stats-heatmap__month" aria-hidden="true">{weekMonths[column]}</span>
                              <div className="stats-heatmap__week">
                                {week.map((cell, row) => cell
                                  ? <span
                                      key={cell.day}
                                      className={`stats-heat stats-heat--${cell.level}`}
                                      data-no-tooltip="true"
                                      tabIndex={0}
                                      aria-label={t.dayTokens(dayLabel(cell.day, locale), cell.total.toLocaleString(locale))}
                                      title={t.dayTokens(dayLabel(cell.day, locale), cell.total.toLocaleString(locale))}
                                      onMouseEnter={(event) => inspectCell(cell, event.currentTarget)}
                                      onFocus={(event) => inspectCell(cell, event.currentTarget)}
                                      onBlur={() => setHoveredCell(null)}
                                    />
                                  : <span key={`pad-${row}`} className="stats-heat stats-heat--pad" />)}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                    <div className="stats-heatmap__legend">
                      <span>{firstDay ? dayLabel(firstDay, locale) : ""}</span>
                      <span className="stats-heatmap__scale">
                        {t.less}
                        {[0, 1, 2, 3, 4].map((level) => <i key={level} className={`stats-heat stats-heat--${level}`} />)}
                        {t.more}
                      </span>
                      <span>{lastDay ? dayLabel(lastDay, locale) : ""}</span>
                    </div>
                  </section>
                  <section className="stats-panel" aria-label={t.mix}>
                    <div className="stats-panel__head">
                      <span><strong>{t.mix}</strong><small>{t.mixHint}</small></span>
                      {totals.reasoning > 0 ? <span className="settings-chip" title={t.reasoningHint}>{t.reasoning(formatTokens(totals.reasoning, locale))}</span> : null}
                    </div>
                    <div className="stats-mix" role="img" aria-label={mix.map((part) => `${part.label} ${formatTokens(part.value, locale)}`).join(" · ")}>
                      {mixTotal > 0 ? mix.map((part) => part.value > 0
                        ? <span key={part.key} className={`stats-mix__part stats-mix__part--${part.key}`} style={{ width: `${(part.value / mixTotal) * 100}%` }} title={`${part.label}: ${part.value.toLocaleString(locale)}`} />
                        : null) : null}
                    </div>
                    <ul className="stats-mix__legend">
                      {mix.map((part) => (
                        <li key={part.key}><i className={`stats-mix__part--${part.key}`} />{part.label}<b>{formatTokens(part.value, locale)}</b></li>
                      ))}
                    </ul>
                  </section>
                </div>
              )}
            </>
          )}
        </section>

        {overview ? <>
          <div className="settings-section-heading stats-heading">
            <h3 className="settings-section-title">
              {t.providers} <small>{t.providersSummary(cards.filter((card) => card.enabled).length, cards.filter((card) => card.enabled && card.totals.total > 0).length)}</small>
            </h3>
            <span className="settings-chip">{t.sessionCount(cards.filter((card) => card.enabled).reduce((sum, card) => sum + card.sessions, 0))}</span>
          </div>
          <div className="stats-providers">
            {cards.map((card) => {
              const quota = quotasByAgent.get(quotaAgentId[card.provider]);
              const liveWindows = quota?.status === "ok" ? quota.windows : [];
              const shownBuckets = new Set<"5h" | "7d">();
              return (
              <section key={card.provider} className={`settings-box stats-provider stats-provider--${card.provider}`} aria-label={providerName[card.provider]}>
                <div className="stats-provider__head">
                  <span>
                    <button type="button" className="stats-provider__link" onClick={() => setView(card.provider)} aria-label={t.providerDetails(providerName[card.provider])}>{providerName[card.provider]}</button>
                    <span className={`settings-chip${card.enabled ? " settings-chip--ok" : ""}`}>
                      {card.enabled ? (scanning ? t.scanningChip : t.enabled) : t.off}
                    </span>
                    {card.enabled && quota?.plan ? <span className="settings-chip">{quota.plan}</span> : null}
                  </span>
                  <input type="checkbox" role="switch" className="stats-switch" aria-label={t.enable(providerName[card.provider])}
                    checked={card.enabled} disabled={busy} onChange={(event) => toggle(card.provider, event.target.checked)} />
                </div>
                {card.enabled ? (
                  <>
                    <small className="stats-provider__model">{card.topModel ?? t.noModel}</small>
                    <div className="stats-provider__facts">
                      <div className="stats-provider__usage-facts">
                        <span>{t.tokens(formatTokens(card.totals.total, locale))}</span>
                        <span title={t.cacheShareHint}>{t.cacheHitRate} {formatShare(card.cacheReadShare)}</span>
                        <span>{t.sessionCount(card.sessions)} · {t.activity(card.provider, card.totals.activity)}</span>
                      </div>
                      <span>{costLabel(card.totals, t)}</span>
                    </div>
                    <div className="stats-bar"><span style={{ width: `${Math.max(card.share * 100, card.totals.total > 0 ? 2 : 0)}%` }} /></div>
                    <div className="stats-provider__windows">
                      {liveWindows.length > 0 ? liveWindows.map((win) => {
                        const pct = clampPercent(win.usedPercent);
                        const severity = quotaSeverity(pct);
                        const reset = formatResetCountdown(win.resetsAt, language, nowMs);
                        const bucket = quotaWindowBucket(win);
                        const showBucket = bucket !== null && !shownBuckets.has(bucket);
                        if (showBucket) shownBuckets.add(bucket);
                        const rolling = showBucket ? card.windows[bucket] : undefined;
                        return (
                          <div key={win.id} className="stats-window-card">
                            <div className="stats-window-card__head">
                              <span className="stats-window-card__label">
                                <strong>{quotaWindowLabel(win, language)}</strong>
                                {reset ? <small>{reset}</small> : null}
                              </span>
                              <span className={`stats-window-card__pct stats-window-card__pct--${severity}`}>{pct}%</span>
                            </div>
                            <div className="stats-window-card__track" aria-hidden="true">
                              <span className={`stats-window-card__fill stats-window-card__fill--${severity}`} style={{ width: `${pct}%` }} />
                            </div>
                            {rolling ? (
                              <div className="stats-window-card__usage">
                                <span>{t.tokens(formatTokens(rolling.total, locale))} · {t.activity(card.provider, rolling.activity)}</span>
                                <span>{rolling.total > 0 ? costLabel(rolling, t) : "—"}</span>
                              </div>
                            ) : null}
                          </div>
                        );
                      }) : (
                        (["5h", "7d"] as const).map((bucket) => {
                          const rolling = card.windows[bucket];
                          return (
                            <div key={bucket} className="stats-window-card stats-window-card--usage">
                              <div className="stats-window-card__head">
                                <span className="stats-window-card__label">
                                  <strong>{bucket === "5h" ? t.window5hFull : t.window7dFull}</strong>
                                </span>
                                <span className="stats-window-card__cost">{rolling.total > 0 ? costLabel(rolling, t) : "—"}</span>
                              </div>
                              <div className="stats-window-card__usage">
                                <span>{t.tokens(formatTokens(rolling.total, locale))}</span>
                                <span>{t.activity(card.provider, rolling.activity)}</span>
                              </div>
                            </div>
                          );
                        })
                      )}
                    </div>
                  </>
                ) : <small className="stats-provider__model">{t.providerOffHint}</small>}
              </section>
              );
            })}
          </div>

        </> : null}

        <div className="settings-section-heading stats-heading">
          <h3 className="settings-section-title">{t.hosts} <small>{t.hostsHint}</small></h3>
        </div>
        <section className="settings-box" aria-label={t.hosts}>
          {report.sources.filter((source) => shownHost === "all" || source.key === shownHost).map((source) => {
            const sums = sourceTotals(report, source.key, shown);
            const problem = sourceError(t, source);
            return (
              <div key={source.key} className="settings-row stats-host">
                <span>
                  <strong>{sourceName(t, source, source.key)}</strong>
                  <small>
                    <span>{t.tokens(formatTokens(sums.total, locale))}</span>
                    <span>·</span>
                    <span>{costLabel(sums, t)}</span>
                    {source.partial ? <span className="settings-chip settings-chip--warn">{t.partial}</span> : null}
                  </small>
                  {problem ? <small className="settings-list__error" role="status">{problem}</small> : null}
                </span>
                <small className="stats-host__time">{source.lastScanAt ? t.scannedAt(new Date(source.lastScanAt).toLocaleString(locale)) : t.neverScanned}</small>
              </div>
            );
          })}
        </section>

        <div className="settings-section-heading stats-heading">
          <h3 className="settings-section-title">{t.recent} <small>{t.recentHint}</small></h3>
        </div>
        <div className="settings-box stats-sessions">
          {model.recent.length === 0 ? <p className="settings-list__empty">{t.noSessions}</p> : (
            <table>
              <thead><tr>{t.columns.map((column) => <th key={column} scope="col">{column}</th>)}</tr></thead>
              <tbody>
                {model.recent.map((session) => (
                  <tr key={`${session.provider}:${session.source}:${session.sessionId}`}>
                    <td>{new Date(session.lastAt).toLocaleString(locale, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</td>
                    <td>{sourceName(t, sources.get(session.source), session.source)}</td>
                    <td className="mono" title={session.cwd ?? undefined}>{directoryLabel(session.cwd, t.unknownDirectory)}</td>
                    <td>{providerName[session.provider]}{session.model ? <small> · {session.model}</small> : null}</td>
                    <td>{formatTokens(session.total, locale)}</td>
                    <td>{costLabel(session, t)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

      </div>
      {error ? <p className="dialog-error" role="alert">{error}</p> : null}
    </div>
  );
}
