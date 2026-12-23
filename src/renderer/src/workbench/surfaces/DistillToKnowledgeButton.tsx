import type React from "react";
import { useMemo, useState } from "react";
import type { Language } from "../../../../shared/contracts";
import { invokeErrorText } from "../git-actions/git-actions-client";
import {
  KNOWLEDGE_FLYWHEEL_IPC_CHANNELS,
  resolveKnowledgeInvoke,
  type DistilledLessonDraft,
  type KnowledgeFlywheelInvoke,
  type LessonCategory,
  type LessonSeverity,
  type PrDistillCiFailure,
  type PrDistillComment,
  type PrDistillFinding,
  type PrDistillInput,
  type PrDistillSummaryResult,
} from "./knowledge-flywheel-types";
import "./knowledge-flywheel.css";

export interface DistillToKnowledgeButtonProps {
  repoPath: string;
  prNumber?: number;
  prUrl?: string;
  branch?: string;
  reviewFindings?: readonly PrDistillFinding[];
  ciFailures?: readonly PrDistillCiFailure[];
  inlineComments?: readonly PrDistillComment[];
  language?: Language;
  disabled?: boolean;
  /** Optional custom handler; falls back to `knowledge:pr-distill` IPC. */
  onDistill?: (input: PrDistillInput) => Promise<DistilledLessonDraft[] | PrDistillSummaryResult>;
  invoke?: KnowledgeFlywheelInvoke;
  onDistilled?: (drafts: DistilledLessonDraft[]) => void;
  onOpenReviewQueue?: () => void;
}

interface CandidateItem {
  key: string;
  kind: "finding" | "ci" | "comment";
  title: string;
  summary: string;
  category: LessonCategory;
  severity: LessonSeverity;
  path?: string;
  index: number;
}

const copy = {
  "zh-CN": {
    buttonLabel: "提炼至知识库",
    drawerTitle: "提炼 PR 经验至知识库待审核队列",
    close: "关闭",
    findingsCount: (n: number) => `${n} 条评审发现`,
    ciCount: (n: number) => `${n} 条 CI 失败`,
    commentsCount: (n: number) => `${n} 条行内评论`,
    emptyCandidates: "当前没有可提炼的评审发现、CI 失败或评论。",
    distillAction: (n: number) => `提炼所选 (${n})`,
    distilling: "正在提炼…",
    savedBanner: "已保存至知识库待审核队列",
    summaryNew: (n: number) => `新增 ${n} 条草稿`,
    summarySkipped: (m: number) => `跳过 ${m} 条重复`,
    noNewDrafts: "全部候选经验均已存在（未创建重复草稿）。",
    openQueue: "查看待审核队列",
    unavailable: "当前环境未连接知识库提炼服务。",
    categories: {
      "bug-pattern": "缺陷模式",
      "ci-fix": "CI 修复",
      architecture: "架构约束",
      security: "安全规则",
      "review-rule": "评审规范",
    } satisfies Record<LessonCategory, string>,
    severities: {
      high: "高",
      medium: "中",
      low: "低",
    } satisfies Record<LessonSeverity, string>,
  },
  en: {
    buttonLabel: "Distill to Knowledge",
    drawerTitle: "Distill PR Lessons to Knowledge Review Queue",
    close: "Close",
    findingsCount: (n: number) => `${n} review findings`,
    ciCount: (n: number) => `${n} CI failures`,
    commentsCount: (n: number) => `${n} inline comments`,
    emptyCandidates: "No review findings, CI failures, or inline comments to distill.",
    distillAction: (n: number) => `Distill Selected (${n})`,
    distilling: "Distilling…",
    savedBanner: "Saved to Knowledge Review Queue",
    summaryNew: (n: number) => `${n} new drafts created`,
    summarySkipped: (m: number) => `${m} duplicates skipped`,
    noNewDrafts: "All selected items already exist in the knowledge base (no duplicates created).",
    openQueue: "Open Review Queue",
    unavailable: "Knowledge distillation service is unavailable in this environment.",
    categories: {
      "bug-pattern": "bug-pattern",
      "ci-fix": "ci-fix",
      architecture: "architecture",
      security: "security",
      "review-rule": "review-rule",
    } satisfies Record<LessonCategory, string>,
    severities: {
      high: "HIGH",
      medium: "MED",
      low: "LOW",
    } satisfies Record<LessonSeverity, string>,
  },
} as const;

export function DistillToKnowledgeButton({
  repoPath,
  prNumber,
  prUrl,
  branch,
  reviewFindings = [],
  ciFailures = [],
  inlineComments = [],
  language = "zh-CN",
  disabled = false,
  onDistill,
  invoke,
  onDistilled,
  onOpenReviewQueue,
}: DistillToKnowledgeButtonProps): React.JSX.Element {
  const t = copy[language === "en" ? "en" : "zh-CN"];
  const caller = resolveKnowledgeInvoke(invoke);

  const candidates = useMemo<CandidateItem[]>(() => {
    const list: CandidateItem[] = [];
    reviewFindings.forEach((finding, index) => {
      list.push({
        key: `finding:${index}`,
        kind: "finding",
        title: finding.title?.trim() || finding.summary.slice(0, 80),
        summary: finding.summary,
        category: finding.category ?? "bug-pattern",
        severity: finding.severity ?? "medium",
        path: finding.path,
        index,
      });
    });
    ciFailures.forEach((failure, index) => {
      list.push({
        key: `ci:${index}`,
        kind: "ci",
        title: failure.job ? `CI failure in ${failure.job}` : failure.summary.slice(0, 80),
        summary: failure.summary,
        category: "ci-fix",
        severity: failure.severity ?? "medium",
        path: failure.path,
        index,
      });
    });
    inlineComments.forEach((comment, index) => {
      list.push({
        key: `comment:${index}`,
        kind: "comment",
        title: comment.body.slice(0, 80),
        summary: comment.body,
        category: comment.category ?? "review-rule",
        severity: comment.severity ?? "low",
        path: comment.path,
        index,
      });
    });
    return list;
  }, [ciFailures, inlineComments, reviewFindings]);

  const [open, setOpen] = useState(false);
  const [excludedKeys, setExcludedKeys] = useState<Record<string, boolean>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ drafts: DistilledLessonDraft[]; duplicatesSkipped: number } | null>(null);

  const selectedCandidates = candidates.filter((item) => !excludedKeys[item.key]);

  const toggleCandidate = (key: string): void => {
    setExcludedKeys((current) => ({ ...current, [key]: !current[key] }));
  };

  const handleDistill = async (): Promise<void> => {
    if (submitting || selectedCandidates.length === 0) return;

    const payload: PrDistillInput = {
      repoPath,
      ...(prNumber !== undefined ? { prNumber } : {}),
      ...(prUrl ? { prUrl } : {}),
      ...(branch ? { branch } : {}),
      reviewFindings: selectedCandidates
        .filter((item) => item.kind === "finding")
        .map((item) => reviewFindings[item.index]!),
      ciFailures: selectedCandidates
        .filter((item) => item.kind === "ci")
        .map((item) => ciFailures[item.index]!),
      inlineComments: selectedCandidates
        .filter((item) => item.kind === "comment")
        .map((item) => inlineComments[item.index]!),
    };

    setSubmitting(true);
    setError(null);
    try {
      let raw: DistilledLessonDraft[] | PrDistillSummaryResult;
      if (onDistill) {
        raw = await onDistill(payload);
      } else if (caller) {
        raw = await caller<DistilledLessonDraft[] | PrDistillSummaryResult>(
          KNOWLEDGE_FLYWHEEL_IPC_CHANNELS.prDistill,
          payload,
        );
      } else {
        throw new Error(t.unavailable);
      }

      const drafts = Array.isArray(raw) ? raw : Array.isArray(raw?.drafts) ? raw.drafts : [];
      const duplicatesSkipped =
        !Array.isArray(raw) && typeof raw?.duplicatesSkipped === "number"
          ? raw.duplicatesSkipped
          : Math.max(0, selectedCandidates.length - drafts.length);

      setResult({ drafts, duplicatesSkipped });
      onDistilled?.(drafts);
    } catch (reason) {
      setError(invokeErrorText(reason));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="kb-distill" data-testid="distill-to-knowledge">
      <button
        type="button"
        className="monaco-code__btn kb-distill__trigger"
        disabled={disabled || candidates.length === 0}
        aria-expanded={open}
        onClick={() => {
          setOpen((current) => !current);
          setError(null);
        }}
      >
        {t.buttonLabel}
      </button>

      {open ? (
        <div
          className="kb-distill__drawer"
          role="region"
          aria-label={t.drawerTitle}
          data-testid="distill-drawer"
        >
          <div className="kb-distill__drawer-head">
            <h4 className="kb-distill__drawer-title">{t.drawerTitle}</h4>
            <button
              type="button"
              className="kb-distill__close"
              aria-label={t.close}
              onClick={() => setOpen(false)}
            >
              ×
            </button>
          </div>

          <div className="kb-distill__counts">
            {reviewFindings.length > 0 ? (
              <span className="kb-distill__count-pill">{t.findingsCount(reviewFindings.length)}</span>
            ) : null}
            {ciFailures.length > 0 ? (
              <span className="kb-distill__count-pill">{t.ciCount(ciFailures.length)}</span>
            ) : null}
            {inlineComments.length > 0 ? (
              <span className="kb-distill__count-pill">{t.commentsCount(inlineComments.length)}</span>
            ) : null}
          </div>

          {candidates.length === 0 ? (
            <p className="kb-distill__candidate-summary">{t.emptyCandidates}</p>
          ) : (
            <ul className="kb-distill__candidates">
              {candidates.map((item) => {
                const checked = !excludedKeys[item.key];
                return (
                  <li key={item.key} className="kb-distill__candidate">
                    <input
                      type="checkbox"
                      aria-label={item.title}
                      checked={checked}
                      disabled={submitting}
                      onChange={() => toggleCandidate(item.key)}
                    />
                    <div className="kb-distill__candidate-copy">
                      <div className="kb-distill__draft-top">
                        <span className="kb-badge kb-badge--category">
                          {t.categories[item.category]}
                        </span>
                        <span className={`kb-badge kb-badge--sev-${item.severity}`}>
                          {t.severities[item.severity]}
                        </span>
                        <span className="kb-distill__candidate-title">{item.title}</span>
                      </div>
                      <span className="kb-distill__candidate-summary">{item.summary}</span>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          {error ? (
            <div className="kb-distill__error" role="alert">
              {error}
            </div>
          ) : null}

          {result ? (
            <div className="kb-distill__summary" role="status" data-testid="distill-result-summary">
              <div className="kb-distill__summary-banner">{t.savedBanner}</div>
              <div className="kb-distill__summary-stats">
                <span>{t.summaryNew(result.drafts.length)}</span>
                <span>·</span>
                <span>{t.summarySkipped(result.duplicatesSkipped)}</span>
              </div>
              {result.drafts.length === 0 ? (
                <div className="kb-distill__candidate-summary">{t.noNewDrafts}</div>
              ) : (
                <ul className="kb-distill__draft-list">
                  {result.drafts.map((draft) => (
                    <li key={draft.id} className="kb-distill__draft-item">
                      <div className="kb-distill__draft-top">
                        <span className="kb-badge kb-badge--category">
                          {t.categories[draft.category]}
                        </span>
                        <span className={`kb-badge kb-badge--sev-${draft.severity}`}>
                          {t.severities[draft.severity]}
                        </span>
                        <span className="kb-distill__candidate-title">{draft.title}</span>
                      </div>
                      <span className="kb-distill__candidate-summary">{draft.summary}</span>
                    </li>
                  ))}
                </ul>
              )}
              {onOpenReviewQueue ? (
                <div>
                  <button
                    type="button"
                    className="monaco-code__btn"
                    onClick={onOpenReviewQueue}
                  >
                    {t.openQueue}
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="kb-distill__footer">
            <button
              type="button"
              className="monaco-code__btn"
              disabled={submitting || selectedCandidates.length === 0}
              onClick={() => void handleDistill()}
            >
              {submitting ? t.distilling : t.distillAction(selectedCandidates.length)}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
