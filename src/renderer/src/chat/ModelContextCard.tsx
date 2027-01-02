import type { Language } from "../../../shared/contracts";
import type { ProviderQuotaSnapshot } from "../../../shared/rate-limits";
import type { ChatContextUsage } from "./chat-feed";
import { contextLevel, contextPercent, formatContextTokens } from "./context-usage-format";

export interface ContextCardProps {
  agent: string;
  language: Language;
  usage?: ChatContextUsage;
  inferredMaxTokens?: number;
  compacting?: boolean;
  disabled?: boolean;
  onCompact?(): void;
  accountQuota?: ProviderQuotaSnapshot;
  onOpenQuota?(): void;
}

export function ModelContextCard({
  agent, language, usage, inferredMaxTokens, compacting, disabled, onCompact, accountQuota, onOpenQuota, peek,
}: ContextCardProps & { peek?: boolean }): React.JSX.Element {
  const zh = language === "zh-CN";
  const used = usage?.usedTokens ?? 0;
  const limit = usage?.maxTokens || inferredMaxTokens;
  const pct = contextPercent(usage, limit);
  const level = contextLevel(pct);
  const percent = limit ? `${Math.round(pct)}%` : "—";
  const exact = `${used.toLocaleString("en-US")} / ${limit?.toLocaleString("en-US") ?? "—"}`;
  // Codex counts cached tokens within input. Claude and ACP report them separately.
  const cached = usage?.cachedInputTokens ?? 0;
  const output = usage?.outputTokens ?? 0;
  const input = Math.max(0, (usage?.inputTokens ?? 0) - (agent === "codex" ? cached : 0));
  const parts = [input, cached, output];
  const sum = input + cached + output;
  const labels = zh ? ["输入", "缓存", "输出"] : ["Input", "Cache", "Output"];
  const meter = (
    <div className="chat-context-meter" aria-hidden="true">
      <div style={{ width: `${pct}%` }}>
        {sum ? parts.map((value, index) => (
          <i key={labels[index]} hidden={!value} style={{ flexGrow: value / sum }} />
        )) : <i style={{ flexGrow: 1 }} />}
      </div>
    </div>
  );
  const split = (
    <dl className="chat-context-split">
      {labels.map((label, index) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd title={sum ? parts[index]!.toLocaleString("en-US") : undefined}>
            {used && !sum ? "—" : formatContextTokens(parts[index]!)}
          </dd>
        </div>
      ))}
    </dl>
  );
  const tip = compacting ? (zh ? "正在压缩上下文…" : "Compacting context…")
    : !onCompact ? (zh ? "请在终端中管理上下文" : "Manage context in the terminal")
      : level === "danger" ? (zh ? "快满了，建议现在输入 /compact" : "Almost full. Use /compact now")
        : level === "warn" ? (zh ? "余量不多，输入 /compact 压缩" : "Running low. Use /compact to free space")
          : (zh ? "输入 /compact 可随时压缩" : "Use /compact to compact context");
  if (peek) {
    return (
      <div role="tooltip" className="chat-context-card chat-context-peek chat-model-popover" data-level={level}>
        <p>{zh ? "上下文" : "Context"}<b>{percent}</b></p>
        {meter}
        <p><span>{exact}</span>tokens</p>
        {split}
        <p className="chat-context-tip">{tip}</p>
      </div>
    );
  }
  return (
    <section className="chat-context-card" data-level={level}>
      <header>
        <h2>{zh ? "当前会话上下文" : "Current session context"}</h2>
        {onOpenQuota ? (
          <button type="button" title={accountQuota?.plan} onClick={onOpenQuota}>
            {zh ? "用量与额度" : "Usage & quota"} <span aria-hidden="true">↗</span>
          </button>
        ) : null}
      </header>
      <p className="chat-context-total" title={`${exact} tokens`}>
        <b>{formatContextTokens(used)}</b><span>/ {limit ? formatContextTokens(limit) : "—"}</span><em>{percent}</em>
      </p>
      {meter}
      {split}
      {onCompact ? (
        <button type="button" className="chat-context-compact" disabled={disabled || compacting} onClick={onCompact}>
          {compacting ? (zh ? "正在压缩上下文…" : "Compacting context…") : (zh ? "压缩上下文" : "Compact context")}
          <code>/compact</code>
        </button>
      ) : null}
    </section>
  );
}
