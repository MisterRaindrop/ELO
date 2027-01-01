import { useState } from "react";
import type { Language } from "../../../shared/contracts";
import { formatResetCountdown, quotaSeverity, type ProviderQuotaSnapshot, type QuotaWindow } from "../../../shared/rate-limits";
import { ChevronDownIcon } from "../bot/workspace/workspace-icons";
import type { ChatContextUsage } from "./chat-feed";

export interface ChatContextRingProps {
  usage?: ChatContextUsage;
  quota?: ProviderQuotaSnapshot;
  language: Language;
  onOpenQuota?(): void;
}

const COPY = {
  "zh-CN": {
    contextTitle: "上下文窗口",
    used: "已使用",
    input: "输入",
    cached: "缓存命中",
    output: "输出",
    reasoning: "思考",
    quotaTitle: "当前账号额度",
    openQuota: "查看用量与额度",
    ringLabel: (pct: number | undefined) => pct !== undefined ? `上下文与额度：已用 ${pct}%` : "上下文与额度",
    window5h: "5 小时窗口",
    window7d: "7 天窗口",
    usedPct: (pct: number) => `已用 ${pct}%`,
  },
  en: {
    contextTitle: "Context Window",
    used: "Used",
    input: "Input",
    cached: "Cached",
    output: "Output",
    reasoning: "Reasoning",
    quotaTitle: "Account Quota",
    openQuota: "Usage & Quota",
    ringLabel: (pct: number | undefined) => pct !== undefined ? `Context & quota: ${pct}% used` : "Context & quota",
    window5h: "5-hour window",
    window7d: "Weekly window",
    usedPct: (pct: number) => `${pct}% used`,
  },
} as const;

function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(count >= 10_000_000 ? 0 : 1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(count >= 100_000 ? 0 : 1)}k`;
  return String(count);
}

function windowLabel(window: QuotaWindow, language: Language): string {
  if (language === "en") return (window.detailLabelEn ?? window.labelEn ?? window.detailLabel ?? window.label).trim() || window.id;
  return (window.detailLabel ?? window.label).trim() || window.id;
}

const RADIUS = 8;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

export function ChatContextRing({
  usage,
  quota,
  language,
  onOpenQuota,
}: ChatContextRingProps): React.JSX.Element | null {
  const t = COPY[language];
  const [open, setOpen] = useState(false);

  const liveWindows = quota?.status === "ok" ? quota.windows : [];
  const hasUsage = usage !== undefined;
  const hasQuota = liveWindows.length > 0;

  if (!hasUsage && !hasQuota) return null;

  const contextPct = usage?.maxTokens && usage.maxTokens > 0
    ? (usage.usedTokens > 0
      ? Math.max(1, Math.min(100, Math.round((usage.usedTokens / usage.maxTokens) * 100)))
      : 0)
    : undefined;
  const quotaPct = liveWindows.length > 0
    ? Math.max(...liveWindows.map((win) => Math.max(0, Math.min(100, Math.round(win.usedPercent)))))
    : undefined;
  const displayPct = contextPct ?? quotaPct;
  const severity = displayPct !== undefined ? quotaSeverity(displayPct) : "ok";
  const dashOffset = displayPct !== undefined
    ? CIRCUMFERENCE * (1 - displayPct / 100)
    : CIRCUMFERENCE;
  const label = displayPct === undefined && usage
    ? `${t.contextTitle} · ${formatTokens(usage.usedTokens)}`
    : !usage && quotaPct !== undefined ? `${t.quotaTitle} · ${t.usedPct(quotaPct)}` : t.ringLabel(displayPct);

  return (
    <div className="chat-context-ring">
      <button
        type="button"
        className={`chat-context-ring__trigger chat-context-ring__trigger--${severity}`}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <svg aria-hidden="true" viewBox="0 0 20 20" width="16" height="16">
          <circle className="chat-context-ring__track" cx="10" cy="10" r={RADIUS} fill="none" strokeWidth="2.2" />
          <circle
            className="chat-context-ring__progress"
            cx="10"
            cy="10"
            r={RADIUS}
            fill="none"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeDasharray={CIRCUMFERENCE}
            strokeDashoffset={dashOffset}
            transform="rotate(-90 10 10)"
          />
        </svg>
        {label}
        <ChevronDownIcon />
      </button>
      {open ? (
        <div className="chat-context-ring__details" role="region" aria-label={usage ? t.contextTitle : t.quotaTitle}>
          {usage ? (
            <div className="chat-context-ring__section">
              <div className="chat-context-ring__heading">
                <strong>{t.contextTitle}</strong>
                <span>
                  {formatTokens(usage.usedTokens)}
                  {usage.maxTokens ? ` / ${formatTokens(usage.maxTokens)}` : ""}
                  {contextPct !== undefined ? ` (${contextPct}%)` : ""}
                </span>
              </div>
              {usage.inputTokens !== undefined || usage.outputTokens !== undefined || usage.cachedInputTokens !== undefined ? (
                <dl className="chat-context-ring__metrics">
                  {usage.inputTokens !== undefined ? (
                    <div><dt>{t.input}</dt><dd>{formatTokens(usage.inputTokens)}</dd></div>
                  ) : null}
                  {usage.cachedInputTokens !== undefined && usage.cachedInputTokens > 0 ? (
                    <div><dt>{t.cached}</dt><dd>{formatTokens(usage.cachedInputTokens)}</dd></div>
                  ) : null}
                  {usage.outputTokens !== undefined ? (
                    <div><dt>{t.output}</dt><dd>{formatTokens(usage.outputTokens)}</dd></div>
                  ) : null}
                  {usage.reasoningTokens !== undefined && usage.reasoningTokens > 0 ? (
                    <div><dt>{t.reasoning}</dt><dd>{formatTokens(usage.reasoningTokens)}</dd></div>
                  ) : null}
                </dl>
              ) : null}
            </div>
          ) : null}
          {hasQuota ? (
            <div className="chat-context-ring__section">
              <div className="chat-context-ring__heading">
                <strong>{t.quotaTitle}</strong>
                {quota?.plan ? <span className="chat-context-ring__plan">{quota.plan}</span> : null}
              </div>
              <div className="chat-context-ring__windows">
                {liveWindows.map((win) => {
                  const pct = Math.max(0, Math.min(100, Math.round(win.usedPercent)));
                  const resetText = formatResetCountdown(win.resetsAt, language);
                  return (
                    <div key={win.id} className="chat-context-ring__window">
                      <span>{windowLabel(win, language)}{resetText ? ` · ${resetText}` : ""}</span>
                      <strong className={`chat-context-ring__window-pct--${quotaSeverity(pct)}`}>{t.usedPct(pct)}</strong>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}
          {onOpenQuota ? (
            <button
              type="button"
              className="chat-context-ring__action"
              onClick={onOpenQuota}
            >
              {t.openQuota}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
