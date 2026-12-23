import type React from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { Language } from "../../../../shared/contracts";
import {
  prReviewChannels,
  type ReviewGuideGroup,
  type ReviewGuideResult,
  type ReviewGuideRisk,
} from "../../../../shared/pr-review";
import { bridgeInvoke, invokeErrorText, type Invoke } from "../git-actions/git-actions-client";
import { DistillToKnowledgeButton } from "./DistillToKnowledgeButton";
import { KnowledgeRecallBanner } from "./KnowledgeRecallBanner";
import {
  invokeKnowledgePrDistill,
  invokeKnowledgeRecall,
  resolveKnowledgeInvoke,
  type DistilledLessonDraft,
  type PrDistillFinding,
  type PrDistillInput,
  type PrDistillSummaryResult,
  type RecalledLesson,
  type RecallQuery,
} from "./knowledge-flywheel-types";

export interface ReviewGuidePanelProps {
  hostId: string;
  repositoryPath: string;
  language: Language;
  baseRef?: string;
  prNumber?: number;
  prUrl?: string;
  branch?: string;
  invoke?: Invoke;
  onOpenStop?(filePath: string, startLine?: number): void;
  onSendToSession?(prompt: string): Promise<void>;
  recalledLessons?: readonly RecalledLesson[];
  onRecallLessons?(query: RecallQuery): Promise<RecalledLesson[]>;
  onDistillToKnowledge?(input: PrDistillInput): Promise<DistilledLessonDraft[] | PrDistillSummaryResult>;
  compact?: boolean;
}

const labels = {
  "zh-CN": {
    title: "AI 评审指南",
    generate: "生成评审指南",
    regenerate: "重新生成",
    generating: "正在分析 diff 并生成评审路线…",
    empty: "生成结构化评审路线：按风险排序、标出 AI 占比并列出检查清单。",
    overview: "变更概览",
    riskSummary: "风险摘要",
    walkthrough: "推荐阅读顺序",
    checklist: "核对清单",
    askAgent: "向 Agent 提问此停靠点",
    asking: "正在发送…",
    cached: "缓存",
    truncated: "diff 较大已截断",
    aiRatio: (pct: number) => `AI ${pct}%`,
    risk: {
      high: "高风险",
      medium: "中风险",
      low: "低风险",
    } satisfies Record<ReviewGuideRisk, string>,
  },
  en: {
    title: "AI Review Guide",
    generate: "Generate Review Guide",
    regenerate: "Regenerate",
    generating: "Analyzing diff and building review walkthrough…",
    empty: "Generate a risk-ordered walkthrough with AI authorship ratios and a verification checklist.",
    overview: "Overview",
    riskSummary: "Risk Summary",
    walkthrough: "Walkthrough Order",
    checklist: "Verification Checklist",
    askAgent: "Ask Agent about this stop",
    asking: "Sending…",
    cached: "Cached",
    truncated: "Diff truncated",
    aiRatio: (pct: number) => `AI ${pct}%`,
    risk: {
      high: "HIGH",
      medium: "MED",
      low: "LOW",
    } satisfies Record<ReviewGuideRisk, string>,
  },
} as const;

function formatStopLocation(stop: ReviewGuideGroup): string {
  if (!stop.startLine) return stop.filePath;
  if (stop.endLine && stop.endLine > stop.startLine) {
    return `${stop.filePath}:${stop.startLine}–${stop.endLine}`;
  }
  return `${stop.filePath}:${stop.startLine}`;
}

function buildAskStopPrompt(stop: ReviewGuideGroup, language: Language): string {
  const loc = formatStopLocation(stop);
  if (language === "zh-CN") {
    return [
      `请针对本次代码评审停靠点做深入解释并检查潜在问题：`,
      `- 位置：${loc}`,
      `- 主题：${stop.title}（风险级别：${stop.risk}）`,
      `- 重点原因：${stop.focusReason}`,
      ...(stop.summary ? [`- 变更说明：${stop.summary}`] : []),
      `请确认边界条件、异常处理和回归风险；如有隐患请给出修改建议。`,
    ].join("\n");
  }
  return [
    `Please explain this review walkthrough stop and check for edge cases or defects:`,
    `- Location: ${loc}`,
    `- Topic: ${stop.title} (risk: ${stop.risk})`,
    `- Focus reason: ${stop.focusReason}`,
    ...(stop.summary ? [`- Summary: ${stop.summary}`] : []),
    `Verify edge cases, error handling, and potential regressions; suggest fixes if any issue exists.`,
  ].join("\n");
}

export function ReviewGuidePanel({
  hostId,
  repositoryPath,
  language,
  baseRef,
  prNumber,
  prUrl,
  branch,
  invoke = bridgeInvoke,
  onOpenStop,
  onSendToSession,
  recalledLessons,
  onRecallLessons,
  onDistillToKnowledge,
  compact = false,
}: ReviewGuidePanelProps): React.JSX.Element {
  const t = labels[language] ?? labels["zh-CN"];
  const [guide, setGuide] = useState<ReviewGuideResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [askingStopId, setAskingStopId] = useState<string | null>(null);
  const [checkedIds, setCheckedIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    let active = true;
    setError(null);
    void invoke<ReviewGuideResult | null>(prReviewChannels.reviewGuideGet, {
      hostId,
      repositoryPath,
      ...(baseRef ? { baseRef } : {}),
    }).then(
      (result) => {
        if (!active) return;
        setGuide(result ?? null);
      },
      () => {
        if (active) setGuide(null);
      },
    );
    return () => {
      active = false;
    };
  }, [hostId, repositoryPath, baseRef, invoke]);

  useEffect(() => {
    const off = window.moshi?.onPrReviewEvent?.((event) => {
      if (
        event.type === "review-guide-updated"
        && event.hostId === hostId
        && event.repositoryPath === repositoryPath.replace(/\\/gu, "/").replace(/\/+$/u, "")
      ) {
        setGuide(event.guide);
      }
    });
    return () => {
      off?.();
    };
  }, [hostId, repositoryPath]);

  const handleGenerate = useCallback(
    async (forceRefresh: boolean) => {
      if (loading) return;
      setLoading(true);
      setError(null);
      try {
        const next = await invoke<ReviewGuideResult>(prReviewChannels.reviewGuideGenerate, {
          hostId,
          repositoryPath,
          ...(baseRef ? { baseRef } : {}),
          forceRefresh,
        });
        setGuide(next);
        setCheckedIds({});
      } catch (err) {
        setError(invokeErrorText(err));
      } finally {
        setLoading(false);
      }
    },
    [baseRef, hostId, invoke, loading, repositoryPath],
  );

  const handleAskAgent = useCallback(
    async (stop: ReviewGuideGroup) => {
      if (!onSendToSession || askingStopId) return;
      setAskingStopId(stop.id);
      try {
        await onSendToSession(buildAskStopPrompt(stop, language));
      } finally {
        setAskingStopId(null);
      }
    },
    [askingStopId, language, onSendToSession],
  );

  const toggleChecklist = (id: string) => {
    setCheckedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const distillFindings = useMemo<PrDistillFinding[]>(
    () =>
      (guide?.walkthroughOrder ?? []).map((stop) => ({
        title: stop.title,
        category: "bug-pattern",
        severity: stop.risk,
        path: stop.filePath,
        summary: stop.summary ? `${stop.focusReason} — ${stop.summary}` : stop.focusReason,
      })),
    [guide],
  );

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
    const changedFiles = Array.from(
      new Set((guide?.walkthroughOrder ?? []).map((stop) => stop.filePath).filter(Boolean)),
    );
    return {
      repoPath: repositoryPath,
      changedFiles,
      ...(guide?.overview ? { queryText: guide.overview } : {}),
    };
  }, [effectiveOnRecall, guide, repositoryPath]);

  return (
    <div className={`moshi-review-guide${compact ? " moshi-review-guide--compact" : ""}`}>
      <div className="moshi-review-guide__header">
        <span className="moshi-review-guide__title">{t.title}</span>
        <div className="moshi-review-guide__actions">
          {guide && distillFindings.length > 0 ? (
            <DistillToKnowledgeButton
              repoPath={repositoryPath}
              prNumber={prNumber}
              prUrl={prUrl}
              branch={branch}
              reviewFindings={distillFindings}
              language={language}
              onDistill={effectiveOnDistill}
              invoke={fallbackKnowledgeInvoke}
            />
          ) : null}
          <button
            type="button"
            className="monaco-code__btn moshi-review-guide__gen-btn"
            disabled={loading}
            onClick={() => void handleGenerate(Boolean(guide))}
          >
            {loading ? t.generating : guide ? t.regenerate : t.generate}
          </button>
        </div>
      </div>

      {recalledLessons !== undefined || effectiveOnRecall ? (
        <KnowledgeRecallBanner
          lessons={recalledLessons}
          query={recallQuery}
          language={language}
          onRecall={effectiveOnRecall}
          invoke={fallbackKnowledgeInvoke}
          onInjectContext={onSendToSession}
        />
      ) : null}

      {error ? (
        <div className="moshi-review-guide__error" role="alert">
          {error}
        </div>
      ) : null}

      {!guide && !loading ? (
        <p className="moshi-review-guide__empty">{t.empty}</p>
      ) : null}

      {guide ? (
        <div className="moshi-review-guide__content">
          <div className="moshi-review-guide__meta">
            <span>{guide.agentLabel}</span>
            {guide.cached ? <span className="moshi-review-guide__chip">{t.cached}</span> : null}
            {guide.truncated ? <span className="moshi-review-guide__chip moshi-review-guide__chip--warn">{t.truncated}</span> : null}
          </div>

          <section className="moshi-review-guide__section">
            <h4 className="moshi-review-guide__section-title">{t.overview}</h4>
            <p className="moshi-review-guide__text">{guide.overview}</p>
          </section>

          {guide.riskSummary && guide.riskSummary !== guide.overview ? (
            <section className="moshi-review-guide__section">
              <h4 className="moshi-review-guide__section-title">{t.riskSummary}</h4>
              <p className="moshi-review-guide__text">{guide.riskSummary}</p>
            </section>
          ) : null}

          {guide.walkthroughOrder.length > 0 ? (
            <section className="moshi-review-guide__section">
              <h4 className="moshi-review-guide__section-title">
                {t.walkthrough} ({guide.walkthroughOrder.length})
              </h4>
              <ol className="moshi-review-guide__stops">
                {guide.walkthroughOrder.map((stop, index) => {
                  const aiPct = stop.aiRatio !== undefined ? Math.round(stop.aiRatio * 100) : null;
                  return (
                    <li
                      key={stop.id}
                      className={`moshi-review-guide__stop moshi-review-guide__stop--${stop.risk}`}
                    >
                      <div className="moshi-review-guide__stop-top">
                        <button
                          type="button"
                          className="moshi-review-guide__stop-jump"
                          onClick={() => onOpenStop?.(stop.filePath, stop.startLine)}
                        >
                          <span className="moshi-review-guide__stop-index">{index + 1}.</span>
                          <span className={`moshi-review-guide__risk moshi-review-guide__risk--${stop.risk}`}>
                            {t.risk[stop.risk]}
                          </span>
                          <span className="moshi-review-guide__stop-title">{stop.title}</span>
                        </button>
                        {aiPct !== null ? (
                          <span className="moshi-review-guide__ai-badge">
                            {t.aiRatio(aiPct)}
                          </span>
                        ) : null}
                      </div>

                      <button
                        type="button"
                        className="moshi-review-guide__stop-loc"
                        onClick={() => onOpenStop?.(stop.filePath, stop.startLine)}
                      >
                        {formatStopLocation(stop)}
                      </button>

                      <p className="moshi-review-guide__stop-reason">{stop.focusReason}</p>
                      {stop.summary ? (
                        <p className="moshi-review-guide__stop-summary">{stop.summary}</p>
                      ) : null}

                      {onSendToSession ? (
                        <div className="moshi-review-guide__stop-actions">
                          <button
                            type="button"
                            className="monaco-code__btn moshi-review-guide__ask-btn"
                            disabled={askingStopId !== null}
                            onClick={() => void handleAskAgent(stop)}
                          >
                            {askingStopId === stop.id ? t.asking : t.askAgent}
                          </button>
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ol>
            </section>
          ) : null}

          {guide.checklist.length > 0 ? (
            <section className="moshi-review-guide__section">
              <h4 className="moshi-review-guide__section-title">
                {t.checklist} ({Object.values(checkedIds).filter(Boolean).length}/{guide.checklist.length})
              </h4>
              <ul className="moshi-review-guide__checklist">
                {guide.checklist.map((item) => {
                  const checked = Boolean(checkedIds[item.id] ?? item.checked);
                  return (
                    <li key={item.id} className="moshi-review-guide__check-item">
                      <label className="moshi-review-guide__check-label">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleChecklist(item.id)}
                        />
                        <span className={checked ? "is-checked" : undefined}>{item.label}</span>
                      </label>
                      {item.filePath && onOpenStop ? (
                        <button
                          type="button"
                          className="moshi-review-guide__check-loc"
                          onClick={() => onOpenStop(item.filePath!, item.line)}
                        >
                          {item.filePath}
                          {item.line ? `:${item.line}` : ""}
                        </button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </section>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
