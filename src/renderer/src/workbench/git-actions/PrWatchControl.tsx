import type React from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { Language } from "../../../../shared/contracts";
import {
  DEFAULT_PR_WATCH_MAX_AUTO_RUNS,
  DEFAULT_PR_WATCH_TRIGGERS,
  prReviewChannels,
  type PrWatchDispatchStatus,
  type PrWatchForge,
  type PrWatchMode,
  type PrWatchRecord,
  type PrWatchTrigger,
} from "../../../../shared/pr-review";
import { DistillToKnowledgeButton } from "../surfaces/DistillToKnowledgeButton";
import { KnowledgeRecallBanner } from "../surfaces/KnowledgeRecallBanner";
import {
  invokeKnowledgePrDistill,
  invokeKnowledgeRecall,
  resolveKnowledgeInvoke,
  type DistilledLessonDraft,
  type PrDistillCiFailure,
  type PrDistillComment,
  type PrDistillInput,
  type PrDistillSummaryResult,
  type RecalledLesson,
  type RecallQuery,
} from "../surfaces/knowledge-flywheel-types";
import { bridgeInvoke, invokeErrorText, type Invoke } from "./git-actions-client";

export interface PrWatchControlProps {
  hostId: string;
  repositoryPath: string;
  forge: PrWatchForge;
  prUrl: string;
  prNumber?: number;
  prTitle?: string;
  branch?: string;
  sessionId?: string;
  chatId?: string;
  language: Language;
  invoke?: Invoke;
  onFillPrompt?(prompt: string): Promise<void>;
  recalledLessons?: readonly RecalledLesson[];
  onRecallLessons?(query: RecallQuery): Promise<RecalledLesson[]>;
  onDistillToKnowledge?(input: PrDistillInput): Promise<DistilledLessonDraft[] | PrDistillSummaryResult>;
}

const labels = {
  "zh-CN": {
    title: "PR 后台看守 (Babysit)",
    watchToggle: "开启后台看守",
    watching: "看守中",
    stopped: "已停止",
    pollNow: "立即检查",
    polling: "检查中…",
    modeLabel: "响应模式",
    modes: {
      notify: "仅通知",
      fill: "填入输入框（不提交）",
      "auto-send": "自动发送（仅空闲时）",
    } satisfies Record<PrWatchMode, string>,
    triggersLabel: "触发事件",
    triggers: {
      check_failed: "CI 检查失败",
      review_comment: "新评审评论",
      changes_requested: "要求修改",
      merge_conflict: "合并冲突",
    } satisfies Record<PrWatchTrigger, string>,
    budgetLabel: "自动执行预算",
    budgetValue: (used: number, max: number) => `${used} / ${max}`,
    maxAutoRuns: "上限",
    eventsTitle: "最近事件",
    noEvents: "暂无新事件",
    stoppedReason: (reason: string) => `已自动停止：${reason}`,
    dispatchStatus: {
      notified: "已通知",
      filled: "已填入",
      "auto-sent": "已自动发送",
      "skipped-budget": "已达预算上限",
      "skipped-cooldown": "冷却中跳过",
      "skipped-busy": "会话忙碌跳过",
      "skipped-dedupe": "重复事件已去重",
    } satisfies Record<PrWatchDispatchStatus, string>,
  },
  en: {
    title: "PR Babysit Watch",
    watchToggle: "Watch PR",
    watching: "Watching",
    stopped: "Stopped",
    pollNow: "Poll Now",
    polling: "Polling…",
    modeLabel: "Dispatch Mode",
    modes: {
      notify: "Notify only",
      fill: "Fill input (no submit)",
      "auto-send": "Auto-send (idle only)",
    } satisfies Record<PrWatchMode, string>,
    triggersLabel: "Triggers",
    triggers: {
      check_failed: "CI check failed",
      review_comment: "Review comment",
      changes_requested: "Changes requested",
      merge_conflict: "Merge conflict",
    } satisfies Record<PrWatchTrigger, string>,
    budgetLabel: "Auto-run Budget",
    budgetValue: (used: number, max: number) => `${used} / ${max}`,
    maxAutoRuns: "Max",
    eventsTitle: "Event Log",
    noEvents: "No events recorded yet",
    stoppedReason: (reason: string) => `Auto-stopped: ${reason}`,
    dispatchStatus: {
      notified: "Notified",
      filled: "Filled",
      "auto-sent": "Auto-sent",
      "skipped-budget": "Budget reached",
      "skipped-cooldown": "Cooldown",
      "skipped-busy": "Target busy",
      "skipped-dedupe": "Deduped",
    } satisfies Record<PrWatchDispatchStatus, string>,
  },
} as const;

export function PrWatchControl({
  hostId,
  repositoryPath,
  forge,
  prUrl,
  prNumber,
  prTitle,
  branch,
  sessionId,
  chatId,
  language,
  invoke = bridgeInvoke,
  onFillPrompt,
  recalledLessons,
  onRecallLessons,
  onDistillToKnowledge,
}: PrWatchControlProps): React.JSX.Element {
  const t = labels[language] ?? labels["zh-CN"];
  const [watch, setWatch] = useState<PrWatchRecord | null>(null);
  const [busy, setBusy] = useState(false);
  const [polling, setPolling] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const normalizedUrl = prUrl.trim();

  useEffect(() => {
    let active = true;
    setError(null);
    void invoke<PrWatchRecord[]>(prReviewChannels.prWatchList, { hostId, repositoryPath }).then(
      (list) => {
        if (!active || !Array.isArray(list)) return;
        const found = list.find((item) => item.target.prUrl === normalizedUrl) ?? null;
        setWatch(found);
      },
      () => {
        if (active) setWatch(null);
      },
    );
    return () => {
      active = false;
    };
  }, [hostId, repositoryPath, normalizedUrl, invoke]);

  useEffect(() => {
    const off = window.moshi?.onPrReviewEvent?.((event) => {
      if (event.type === "pr-watch-updated" && event.watch.target.prUrl === normalizedUrl) {
        setWatch(event.watch);
      } else if (event.type === "pr-watch-removed" && watch?.id === event.watchId) {
        setWatch(null);
      } else if (
        event.type === "pr-watch-fill-prompt"
        && watch?.id === event.watchId
        && onFillPrompt
      ) {
        void onFillPrompt(event.prompt);
      }
    });
    return () => {
      off?.();
    };
  }, [normalizedUrl, onFillPrompt, watch?.id]);

  const saveWatch = useCallback(
    async (patch: Partial<{ active: boolean; mode: PrWatchMode; triggers: PrWatchTrigger[]; maxAutoRuns: number }>) => {
      if (busy) return;
      setBusy(true);
      setError(null);
      try {
        const next = await invoke<PrWatchRecord>(prReviewChannels.prWatchUpsert, {
          hostId,
          repositoryPath,
          forge,
          prUrl: normalizedUrl,
          ...(prNumber !== undefined ? { prNumber } : {}),
          ...(prTitle ? { prTitle } : {}),
          ...(branch ? { branch } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(chatId ? { chatId } : {}),
          active: patch.active ?? watch?.active ?? true,
          mode: patch.mode ?? watch?.mode ?? "notify",
          triggers: patch.triggers ?? watch?.triggers ?? [...DEFAULT_PR_WATCH_TRIGGERS],
          maxAutoRuns: patch.maxAutoRuns ?? watch?.maxAutoRuns ?? DEFAULT_PR_WATCH_MAX_AUTO_RUNS,
        });
        setWatch(next);
      } catch (err) {
        setError(invokeErrorText(err));
      } finally {
        setBusy(false);
      }
    },
    [branch, busy, chatId, forge, hostId, invoke, normalizedUrl, prNumber, prTitle, repositoryPath, sessionId, watch],
  );

  const handlePollNow = useCallback(async () => {
    if (!watch || polling) return;
    setPolling(true);
    setError(null);
    try {
      const next = await invoke<PrWatchRecord | undefined>(prReviewChannels.prWatchPollNow, {
        watchId: watch.id,
      });
      if (next) setWatch(next);
    } catch (err) {
      setError(invokeErrorText(err));
    } finally {
      setPolling(false);
    }
  }, [invoke, polling, watch]);

  const active = Boolean(watch?.active);
  const mode: PrWatchMode = watch?.mode ?? "notify";
  const triggers: PrWatchTrigger[] = watch?.triggers ?? [...DEFAULT_PR_WATCH_TRIGGERS];
  const maxAutoRuns = watch?.maxAutoRuns ?? DEFAULT_PR_WATCH_MAX_AUTO_RUNS;
  const autoRunsUsed = watch?.autoRunsUsed ?? 0;

  const toggleTrigger = (trigger: PrWatchTrigger) => {
    const exists = triggers.includes(trigger);
    const next = exists ? triggers.filter((item) => item !== trigger) : [...triggers, trigger];
    if (next.length === 0) return;
    void saveWatch({ triggers: next });
  };

  const { ciFailures, inlineComments } = useMemo(() => {
    const events = watch?.events ?? [];
    const ci: PrDistillCiFailure[] = [];
    const comments: PrDistillComment[] = [];
    for (const entry of events) {
      if (entry.kind === "check_failed") {
        ci.push({ severity: "medium", summary: entry.summary });
      } else if (entry.kind === "review_comment" || entry.kind === "changes_requested") {
        comments.push({
          category: "review-rule",
          severity: entry.kind === "changes_requested" ? "high" : "low",
          body: entry.summary,
        });
      }
    }
    return { ciFailures: ci, inlineComments: comments };
  }, [watch?.events]);

  const fallbackKnowledgeInvoke = useMemo(
    () => resolveKnowledgeInvoke(invoke !== bridgeInvoke ? invoke : undefined),
    [invoke],
  );

  const effectiveOnDistill = useMemo(
    () =>
      onDistillToKnowledge
      ?? (fallbackKnowledgeInvoke
        ? (input: PrDistillInput) => invokeKnowledgePrDistill(input, fallbackKnowledgeInvoke)
        : undefined),
    [fallbackKnowledgeInvoke, onDistillToKnowledge],
  );

  const effectiveOnRecall = useMemo(
    () =>
      onRecallLessons
      ?? (fallbackKnowledgeInvoke
        ? (query: RecallQuery) => invokeKnowledgeRecall(query, fallbackKnowledgeInvoke)
        : undefined),
    [fallbackKnowledgeInvoke, onRecallLessons],
  );

  const recallQuery = useMemo<RecallQuery | undefined>(() => {
    if (!effectiveOnRecall) return undefined;
    return {
      repoPath: repositoryPath,
      ...(prTitle ? { queryText: prTitle } : {}),
    };
  }, [effectiveOnRecall, prTitle, repositoryPath]);

  return (
    <section className="moshi-pr-watch" aria-label={t.title}>
      <div className="moshi-pr-watch__head">
        <label className="moshi-pr-watch__toggle">
          <input
            type="checkbox"
            role="switch"
            aria-label={t.watchToggle}
            checked={active}
            disabled={busy}
            onChange={(event) => void saveWatch({ active: event.target.checked })}
          />
          <span className="moshi-pr-watch__title">{t.title}</span>
          <span className={`moshi-pr-watch__status${active ? " is-active" : ""}`}>
            {active ? t.watching : t.stopped}
          </span>
        </label>
        {watch ? (
          <button
            type="button"
            className="monaco-code__btn moshi-pr-watch__poll-btn"
            disabled={polling || busy}
            onClick={() => void handlePollNow()}
          >
            {polling ? t.polling : t.pollNow}
          </button>
        ) : null}
      </div>

      {watch?.stoppedReason ? (
        <div className="moshi-pr-watch__notice">{t.stoppedReason(watch.stoppedReason)}</div>
      ) : null}
      {error || watch?.lastError ? (
        <div className="moshi-pr-watch__error" role="alert">
          {error || watch?.lastError}
        </div>
      ) : null}

      <div className="moshi-pr-watch__controls">
        <label className="moshi-pr-watch__field">
          <span>{t.modeLabel}</span>
          <select
            aria-label={t.modeLabel}
            value={mode}
            disabled={busy}
            onChange={(event) => void saveWatch({ mode: event.target.value as PrWatchMode })}
          >
            <option value="notify">{t.modes.notify}</option>
            <option value="fill">{t.modes.fill}</option>
            <option value="auto-send">{t.modes["auto-send"]}</option>
          </select>
        </label>

        <div className="moshi-pr-watch__budget">
          <span>{t.budgetLabel}:</span>
          <strong>{t.budgetValue(autoRunsUsed, maxAutoRuns)}</strong>
          <label className="moshi-pr-watch__max-input">
            <span>{t.maxAutoRuns}</span>
            <input
              type="number"
              aria-label={t.maxAutoRuns}
              min={0}
              max={50}
              value={maxAutoRuns}
              disabled={busy}
              onChange={(event) => {
                const parsed = Number.parseInt(event.target.value, 10);
                if (Number.isFinite(parsed) && parsed >= 0) {
                  void saveWatch({ maxAutoRuns: parsed });
                }
              }}
            />
          </label>
        </div>
      </div>

      <div className="moshi-pr-watch__triggers" role="group" aria-label={t.triggersLabel}>
        {DEFAULT_PR_WATCH_TRIGGERS.map((trigger) => (
          <label key={trigger} className="moshi-pr-watch__trigger-chip">
            <input
              type="checkbox"
              checked={triggers.includes(trigger)}
              disabled={busy}
              onChange={() => toggleTrigger(trigger)}
            />
            <span>{t.triggers[trigger]}</span>
          </label>
        ))}
      </div>

      {recalledLessons !== undefined || effectiveOnRecall ? (
        <KnowledgeRecallBanner
          lessons={recalledLessons}
          query={recallQuery}
          language={language}
          onRecall={effectiveOnRecall}
          invoke={fallbackKnowledgeInvoke}
          onInjectContext={onFillPrompt}
        />
      ) : null}

      {watch ? (
        <div className="moshi-pr-watch__log">
          <div className="moshi-pr-watch__head">
            <div className="moshi-pr-watch__log-title">{t.eventsTitle}</div>
            {ciFailures.length > 0 || inlineComments.length > 0 ? (
              <DistillToKnowledgeButton
                repoPath={repositoryPath}
                prNumber={prNumber}
                prUrl={normalizedUrl}
                branch={branch}
                ciFailures={ciFailures}
                inlineComments={inlineComments}
                language={language}
                onDistill={effectiveOnDistill}
                invoke={fallbackKnowledgeInvoke}
              />
            ) : null}
          </div>
          {watch.events.length === 0 ? (
            <div className="moshi-pr-watch__log-empty">{t.noEvents}</div>
          ) : (
            <ul className="moshi-pr-watch__log-list">
              {watch.events
                .slice(-8)
                .reverse()
                .map((entry) => (
                  <li key={entry.id} className="moshi-pr-watch__log-item">
                    <span className="moshi-pr-watch__log-kind">{entry.kind}</span>
                    <span className="moshi-pr-watch__log-summary">{entry.summary}</span>
                    {entry.dispatched ? (
                      <span className={`moshi-pr-watch__log-dispatch moshi-pr-watch__log-dispatch--${entry.dispatched}`}>
                        {t.dispatchStatus[entry.dispatched]}
                      </span>
                    ) : null}
                  </li>
                ))}
            </ul>
          )}
        </div>
      ) : null}
    </section>
  );
}
