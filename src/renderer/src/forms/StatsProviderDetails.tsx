// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// ClaudeUsagePane.tsx and CodexUsagePane.tsx: provider tiles and model/project breakdowns.
import type { UsageCost, UsageProvider } from "../../../shared/usage-stats";
import { SettingsIcon } from "./settings-icons";
import { formatCost, formatShare, formatTokens, type StatsBreakdown, type StatsViewModel } from "./stats-model";
import type { StatsCopy } from "./stats-copy";

/** Primary formatted cost amount (no inline partial-price qualifier) for KPI tiles. */
export function costAmount(cost: UsageCost, t: StatsCopy): string {
  if (cost.cost === null) return t.unknownPrice;
  return formatCost(cost.cost);
}

/** Unknown prices never become a zero estimate; mixed totals explicitly name their coverage. */
export function costLabel(cost: UsageCost, t: StatsCopy): string {
  if (cost.cost === null) return t.unknownPrice;
  return `${formatCost(cost.cost)}${cost.unpriced ? ` · ${t.partialCost}` : ""}`;
}

export function StatsProviderDetails({ provider, model, t }: { provider: UsageProvider; model: StatsViewModel; t: StatsCopy }): React.JSX.Element {
  const { totals } = model;
  const tokens = (value: number): string => formatTokens(value, t.locale);
  return <>
    <div className="stats-tiles stats-grid--responsive">
      <StatTile icon="spark" label={t.newInput} value={tokens(totals.input)} />
      <StatTile icon="pulse" label={t.output} value={tokens(totals.output)} />
      <StatTile icon="database" label={t.cacheRead} value={tokens(totals.cacheRead)} />
      {provider === "claude"
        ? <StatTile icon="database" label={t.cacheWrite} value={tokens(totals.cacheWrite)} />
        : <StatTile icon="spark" label={t.reasoningOutput} value={tokens(totals.reasoning)} title={t.reasoningHint} />}
      {provider === "claude" ? <>
        <StatTile icon="database" label={t.cacheShare} value={formatShare(model.cacheReadShare)} title={t.cacheShareHint} />
        <StatTile icon="database" label={t.zeroCache} value={formatShare(totals.activity > 0 ? totals.zeroCacheReadActivity / totals.activity : null)} />
      </> : provider === "google" ? (
        <StatTile icon="database" label={t.cacheShare} value={formatShare(model.cacheReadShare)} title={t.cacheShareHint} />
      ) : null}
      <StatTile icon="terminal" label={provider === "codex" ? t.sessionsEvents : t.sessionsTurns}
        value={`${model.sessions.toLocaleString(t.locale)} / ${totals.activity.toLocaleString(t.locale)}`} />
      <StatTile
        icon="coins"
        label={t.cost}
        note={totals.cost !== null && totals.unpriced ? t.partialCost : undefined}
        value={costAmount(totals, t)}
        title={t.costHint}
      />
    </div>
    <p className="settings-hint">{provider === "claude" ? t.cacheShareHint : t.reasoningHint}</p>
    {model.hasData ? <div className="stats-panels">
      <Breakdown title={t.byModel} rows={model.models} fallback={t.noModel} t={t} />
      <Breakdown title={t.byProject} rows={model.projects} fallback={t.unknownDirectory} t={t} />
    </div> : null}
  </>;
}

function Breakdown({ title, rows, fallback, t }: { title: string; rows: StatsBreakdown[]; fallback: string; t: StatsCopy }): React.JSX.Element {
  return <section className="stats-panel" aria-label={title}>
    <div className="stats-panel__head"><strong>{title}</strong></div>
    <ul className="stats-breakdown">
      {rows.map((row) => <li key={row.label ?? ""}>
        <strong title={row.label ?? fallback}>{row.label ?? fallback}</strong>
        <span>{t.tokens(formatTokens(row.total, t.locale))}</span>
        <span>{costLabel(row, t)}</span>
      </li>)}
    </ul>
  </section>;
}

export function StatTile({ icon, label, value, note, hint, title }: { icon: Parameters<typeof SettingsIcon>[0]["name"]; label: string; value: string; note?: string; hint?: string; title?: string }): React.JSX.Element {
  return <div className="stats-tile" title={title ?? hint}>
    <span className="stats-tile__icon"><SettingsIcon name={icon} /></span>
    <span className="stats-tile__body">
      <b>{value}</b>
      <small>{label}{note ? <span className="stats-tile__note"> · {note}</span> : null}</small>
    </span>
  </div>;
}
