import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ipcChannels, type Language } from "../../../../shared/contracts";
import {
  gitActionChannels,
  type GitBranchState,
  type GitPullRequestDraft,
  type GitPullRequestLookup,
  type PullRequestCheck,
  type PullRequestInfo,
} from "../../../../shared/git-actions";
import { isBrokenCheck } from "../../../../shared/orca/source-control/pr-checks";
import { resolvePullRequestState, type PullRequestStateKind } from "../../../../shared/orca/source-control/pr-comments";
import { bridgeInvoke, invokeErrorText } from "../git-actions/git-actions-client";
import { GitLabBranchDetails } from "../git-actions/GitLabBranchDetails";
import { PrWatchControl } from "../git-actions/PrWatchControl";
import { ReviewGuidePanel } from "./ReviewGuidePanel";
import {
  buildPrReviewChecklistMarkdown,
  type LocalReviewComment,
} from "./CodeReviewCommentsStore";

export interface CodeDiffReviewBarProps {
  hostId?: string;
  repositoryPath?: string;
  language: Language;
  targetSessionName?: string;
  canSendToSession: boolean;
  comments: LocalReviewComment[];
  changedSentComments: LocalReviewComment[];
  activeFileCommentCount?: number;
  threadsExpanded?: boolean;
  onToggleThreads?(): void;
  onPackAndFillToAgent(): Promise<void>;
  onFillAgent?(prompt: string): Promise<void>;
  onSendToSession?(prompt: string): Promise<void>;
  onOpenGuideStop?(filePath: string, startLine?: number): void;
  aiRatio?: number | null;
  showAiAttribution?: boolean;
  onToggleAiAttribution?(): void;
  gitLabSessionName?: string;
  gitLabTargetUnavailable?: boolean;
  onResolveChangedSent(): void;
  onNotify?(text: string, tone?: "ok" | "warn"): void;
  compact?: boolean;
}

const labels = {
  "zh-CN": {
    pendingPill: (n: number) => `${n} 条待发批注`,
    noPending: "暂无待发批注（点击行号左侧 + 添加）",
    fileThreads: (n: number) => `本文件 ${n} 条`,
    packAndFill: (n: number, session: string) => `✨ 打包 ${n} 条批注填入 ${session}`,
    packing: "正在填入…",
    changedHint: (n: number) => `${n} 条批注关联的代码有变化，待核对`,
    resolveAllChanged: "将这些批注手动标为已解决",
    prButton: "⤴ PR",
    guideButton: "✦ 评审指南",
    guideModalTitle: "AI 评审指南",
    aiPill: (pct: number) => `AI ${pct}%`,
    aiPillTitle: (shown: boolean) => (shown ? "点击隐藏 AI 代码归属标记" : "点击显示 AI 代码归属标记"),
    prModalTitle: "Pull Request",
    refresh: "刷新",
    close: "关闭",
    loadingPr: "正在通过 gh 读取当前分支 PR…",
    noPrYet: "当前分支尚未创建 PR。",
    openInBrowser: "在浏览器中打开",
    checksTitle: "CI 检查",
    noChecks: "暂无检查项",
    unresolvedThreads: (n: number) => `${n} 条未解决的远程评审`,
    base: "基础分支 (base)",
    prTitle: "标题",
    body: "描述",
    draftPr: "创建为草稿 PR",
    includeChecklist: (n: number) => `附带本次审查批注解决清单 (${n} 条)`,
    aiDraft: "✨ AI 起草",
    drafting: "起草中…",
    createPr: "创建 PR",
    creating: "创建中…",
    cancel: "取消",
    needPush: "当前分支尚未推送到远端，请先 Push 后再创建 PR。",
    needPushAhead: (n: number) => `还有 ${n} 个本地提交未推送，请先 Push 后再创建 PR。`,
    draftedOk: (agent: string) => `${agent} 已起草完成，检查后创建。`,
    draftedTruncated: "（变更较大，已截断部分 diff）",
    createdOk: (url: string) => `已创建 PR：${url}`,
    states: {
      merged: "已合并",
      closed: "已关闭",
      draft: "草稿",
      review_required: "等待评审",
      changes_requested: "要求修改",
      conflicts: "有冲突",
      behind: "落后基线",
      blocked: "被阻止",
      checks_failed: "检查失败",
      checks_pending: "检查中",
      mergeable: "可合并",
      checking: "检查中",
    } satisfies Record<PullRequestStateKind, string>,
  },
  en: {
    pendingPill: (n: number) => `${n} pending`,
    noPending: "No pending comments (click + in gutter to add)",
    fileThreads: (n: number) => `${n} in file`,
    packAndFill: (n: number, session: string) => `✨ Pack ${n} comments into ${session}`,
    packing: "Filling…",
    changedHint: (n: number) => `Code changed at ${n} commented location${n === 1 ? "" : "s"} · review needed`,
    resolveAllChanged: "Mark these comments as resolved",
    prButton: "⤴ PR",
    guideButton: "✦ Guide",
    guideModalTitle: "AI Review Guide",
    aiPill: (pct: number) => `AI ${pct}%`,
    aiPillTitle: (shown: boolean) => (shown ? "Hide AI attribution markers" : "Show AI attribution markers"),
    prModalTitle: "Pull Request",
    refresh: "Refresh",
    close: "Close",
    loadingPr: "Checking pull request via gh…",
    noPrYet: "No pull request for the current branch yet.",
    openInBrowser: "Open in Browser",
    checksTitle: "Checks",
    noChecks: "No checks reported",
    unresolvedThreads: (n: number) => `${n} unresolved GitHub review thread${n === 1 ? "" : "s"}`,
    base: "Base branch",
    prTitle: "Title",
    body: "Description",
    draftPr: "Create as draft PR",
    includeChecklist: (n: number) => `Attach review comment checklist (${n})`,
    aiDraft: "✨ AI Draft",
    drafting: "Drafting…",
    createPr: "Create PR",
    creating: "Creating…",
    cancel: "Cancel",
    needPush: "Branch is not pushed yet — push before creating a PR.",
    needPushAhead: (n: number) => `${n} unpushed commit${n === 1 ? "" : "s"} — push before creating a PR.`,
    draftedOk: (agent: string) => `Drafted by ${agent}. Review before creating.`,
    draftedTruncated: " (large diff truncated)",
    createdOk: (url: string) => `Created PR: ${url}`,
    states: {
      merged: "Merged",
      closed: "Closed",
      draft: "Draft",
      review_required: "Review required",
      changes_requested: "Changes requested",
      conflicts: "Conflicts",
      behind: "Behind base",
      blocked: "Blocked",
      checks_failed: "Checks failed",
      checks_pending: "Checks running",
      mergeable: "Mergeable",
      checking: "Checking",
    } satisfies Record<PullRequestStateKind, string>,
  },
} as const;

function checkSymbol(check: PullRequestCheck): { symbol: string; tone: "ok" | "fail" | "pending" | "neutral" } {
  if (isBrokenCheck(check)) return { symbol: "✕", tone: "fail" };
  if (check.conclusion === "success") return { symbol: "✓", tone: "ok" };
  if (check.conclusion === "pending" || check.status !== "completed") return { symbol: "●", tone: "pending" };
  return { symbol: "–", tone: "neutral" };
}

function ReviewBubbleIcon(): React.JSX.Element {
  return (
    <svg className="monaco-code__review-icon" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2.6 3.8A1.4 1.4 0 0 1 4 2.4h8a1.4 1.4 0 0 1 1.4 1.4v5.8A1.4 1.4 0 0 1 12 11H6.6L3.8 13.4V11H4a1.4 1.4 0 0 1-1.4-1.4Z" />
      <path d="M5.4 5.8h5.2M5.4 8h3.4" />
    </svg>
  );
}

function openExternalUrl(url: string): void {
  void window.moshi?.invoke(ipcChannels.externalOpen, { url }).catch(() => undefined);
}

export function CodeDiffReviewBar(props: CodeDiffReviewBarProps): React.JSX.Element {
  return <ScopedCodeDiffReviewBar key={JSON.stringify([props.hostId, props.repositoryPath])} {...props} />;
}

function ScopedCodeDiffReviewBar({
  hostId,
  repositoryPath,
  language,
  targetSessionName,
  canSendToSession,
  comments,
  changedSentComments,
  activeFileCommentCount = 0,
  threadsExpanded,
  onToggleThreads,
  onPackAndFillToAgent,
  onFillAgent,
  onSendToSession,
  onOpenGuideStop,
  aiRatio,
  showAiAttribution = true,
  onToggleAiAttribution,
  gitLabSessionName,
  gitLabTargetUnavailable,
  onResolveChangedSent,
  onNotify,
  compact = false,
}: CodeDiffReviewBarProps): React.JSX.Element {
  const t = labels[language] ?? labels["zh-CN"];
  const pendingCount = useMemo(
    () => comments.filter((item) => item.status === "pending").length,
    [comments],
  );
  const checklistCount = useMemo(() => {
    const resolvedCount = comments.filter((item) => item.status === "resolved").length;
    return resolvedCount > 0 ? resolvedCount : comments.length;
  }, [comments]);

  const [packing, setPacking] = useState(false);
  const [prModalOpen, setPrModalOpen] = useState(false);
  const [guideModalOpen, setGuideModalOpen] = useState(false);
  const [prLoading, setPrLoading] = useState(false);
  const [prError, setPrError] = useState<string | null>(null);
  const [prLookup, setPrLookup] = useState<GitPullRequestLookup | null>(null);
  const [branchState, setBranchState] = useState<GitBranchState | null>(null);

  // Create PR form state
  const [prBase, setPrBase] = useState("main");
  const [prTitle, setPrTitle] = useState("");
  const [prBody, setPrBody] = useState("");
  const [prDraft, setPrDraft] = useState(false);
  const [includeChecklist, setIncludeChecklist] = useState(true);
  const [prBusy, setPrBusy] = useState<"draft" | "create" | null>(null);
  const [prNotice, setPrNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const loadGenRef = useRef(0);

  const sessionLabel = targetSessionName || "Agent";

  const loadPrData = useCallback(async () => {
    if (!hostId || !repositoryPath) return;
    const gen = ++loadGenRef.current;
    setPrLoading(true);
    setPrError(null);
    setPrNotice(null);
    try {
      const [lookup, bState] = await Promise.all([
        window.moshi.invoke<GitPullRequestLookup>(gitActionChannels.pullRequest, {
          hostId,
          repositoryPath,
        }),
        window.moshi
          .invoke<GitBranchState>(gitActionChannels.branchState, {
            hostId,
            repositoryPath,
          })
          .catch(() => null),
      ]);
      if (gen !== loadGenRef.current) return;
      setPrLookup(lookup);
      setBranchState(bState);
      if (bState?.defaultBase) {
        setPrBase((prev) => (prev && prev !== "main" ? prev : bState.defaultBase!));
      }
    } catch (error) {
      if (gen !== loadGenRef.current) return;
      setPrError(invokeErrorText(error));
    } finally {
      if (gen === loadGenRef.current) setPrLoading(false);
    }
  }, [hostId, repositoryPath]);

  useEffect(() => {
    if (!prModalOpen) return;
    void loadPrData();
  }, [prModalOpen, loadPrData]);

  useEffect(() => {
    if (!prModalOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setPrModalOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [prModalOpen]);

  const handlePack = async () => {
    if (packing || pendingCount === 0) return;
    setPacking(true);
    try {
      await onPackAndFillToAgent();
    } finally {
      setPacking(false);
    }
  };

  const handleAiDraft = async () => {
    if (!hostId || !repositoryPath || prBusy || !prBase.trim()) return;
    setPrBusy("draft");
    setPrNotice(null);
    try {
      const result = await window.moshi.invoke<GitPullRequestDraft>(
        gitActionChannels.draftPullRequest,
        {
          hostId,
          repositoryPath,
          base: prBase.trim(),
          currentTitle: prTitle,
          currentBody: prBody,
          currentDraft: prDraft,
        },
      );
      setPrBase(result.base || prBase);
      setPrTitle(result.title);
      setPrBody(result.body);
      setPrDraft(result.draft);
      setPrNotice({
        kind: "ok",
        text: `${t.draftedOk(result.agentLabel)}${result.truncated ? t.draftedTruncated : ""}`,
      });
    } catch (error) {
      setPrNotice({ kind: "error", text: invokeErrorText(error) });
    } finally {
      setPrBusy(null);
    }
  };

  const pushTarget = branchState?.detached ? undefined : branchState?.pushTarget;
  const pushed = !branchState ? true : Boolean(pushTarget?.exists) && pushTarget?.ahead === 0;
  const pushHint = !branchState
    ? null
    : !pushTarget?.exists
      ? t.needPush
      : pushTarget.ahead > 0
        ? t.needPushAhead(pushTarget.ahead)
        : null;

  const handleCreatePr = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!hostId || !repositoryPath || prBusy || !pushed || !prTitle.trim() || !prBase.trim()) return;
    setPrBusy("create");
    setPrNotice(null);
    try {
      let finalBody = prBody.trim();
      if (includeChecklist && checklistCount > 0) {
        const checklist = buildPrReviewChecklistMarkdown(comments, language);
        if (checklist && !finalBody.includes(checklist.split("\n")[0])) {
          finalBody = finalBody ? `${finalBody}\n\n${checklist}` : checklist;
        }
      }
      const created = await window.moshi.invoke<{ url: string }>(
        gitActionChannels.createPullRequest,
        {
          hostId,
          repositoryPath,
          base: prBase.trim(),
          title: prTitle.trim(),
          body: finalBody,
          draft: prDraft,
        },
      );
      const msg = t.createdOk(created.url);
      setPrNotice({ kind: "ok", text: msg });
      onNotify?.(msg, "ok");
      await loadPrData();
    } catch (error) {
      setPrNotice({ kind: "error", text: invokeErrorText(error) });
    } finally {
      setPrBusy(null);
    }
  };

  const existingPr: PullRequestInfo | undefined =
    prLookup?.kind === "found" ? prLookup.pullRequest : undefined;
  const existingPrState = existingPr ? resolvePullRequestState(existingPr) : null;

  return (
    <>
      <div className={`monaco-code__review-bar${compact ? " monaco-code__review-bar--compact" : ""}`}>
        <div className="monaco-code__review-bar-left">
          {pendingCount > 0 ? (
            <span className="monaco-code__review-pill monaco-code__review-pill--pending">
              <ReviewBubbleIcon />
              <span>{t.pendingPill(pendingCount)}</span>
            </span>
          ) : !compact ? (
            <span className="monaco-code__review-hint">
              <ReviewBubbleIcon />
              <span>{t.noPending}</span>
            </span>
          ) : null}

          {!compact && activeFileCommentCount > 0 && onToggleThreads ? (
            <button
              type="button"
              className={`monaco-code__review-chip${threadsExpanded ? " is-active" : ""}`}
              onClick={onToggleThreads}
            >
              <span>{threadsExpanded ? "▾" : "▸"}</span>
              <span>{t.fileThreads(activeFileCommentCount)}</span>
            </button>
          ) : null}

          {changedSentComments.length > 0 ? (
            <span className="monaco-code__review-changed-pill">
              <span>{t.changedHint(changedSentComments.length)}</span>
              <span aria-hidden="true">·</span>
              <button
                type="button"
                className="monaco-code__review-changed-btn"
                onClick={onResolveChangedSent}
              >
                {t.resolveAllChanged}
              </button>
            </span>
          ) : null}
        </div>

        <div className="monaco-code__review-bar-right">
          {!compact && onToggleAiAttribution ? (
            <button
              type="button"
              className={`monaco-code__review-chip moshi-ai-attr-pill${showAiAttribution ? " is-active" : ""}`}
              aria-pressed={showAiAttribution}
              title={t.aiPillTitle(showAiAttribution)}
              onClick={onToggleAiAttribution}
            >
              <span>{t.aiPill(Math.round((aiRatio ?? 0) * 100))}</span>
            </button>
          ) : null}

          {pendingCount > 0 ? (
            <button
              type="button"
              className="monaco-code__btn monaco-code__btn--primary monaco-code__review-pack-btn"
              disabled={packing || !canSendToSession}
              onClick={() => void handlePack()}
            >
              {packing ? t.packing : t.packAndFill(pendingCount, sessionLabel)}
            </button>
          ) : null}

          {!compact && hostId && repositoryPath ? (
            <button
              type="button"
              className="monaco-code__btn monaco-code__review-guide-btn"
              onClick={() => setGuideModalOpen(true)}
            >
              {t.guideButton}
            </button>
          ) : null}

          {hostId && repositoryPath ? (
            <button
              type="button"
              className="monaco-code__btn monaco-code__review-pr-btn"
              onClick={() => setPrModalOpen(true)}
            >
              {t.prButton}
            </button>
          ) : null}
        </div>
      </div>

      {prModalOpen ? (
        <div
          className="monaco-code__modal-backdrop monaco-code__pr-backdrop"
          onMouseDown={() => setPrModalOpen(false)}
        >
          <div
            className="monaco-code__pr-modal"
            role="dialog"
            aria-label={t.prModalTitle}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="monaco-code__pr-head">
              <div className="monaco-code__pr-head-title">
                <span>{t.prModalTitle}</span>
                {branchState?.branch ? (
                  <span className="monaco-code__pr-branch">{branchState.branch}</span>
                ) : null}
              </div>
              <div className="monaco-code__pr-head-actions">
                <button
                  type="button"
                  className="monaco-code__icon-btn monaco-code__icon-btn--xs"
                  title={t.refresh} aria-label={t.refresh}
                  disabled={prLoading}
                  onClick={() => void loadPrData()}
                >
                  ↻
                </button>
                <button
                  type="button"
                  className="monaco-code__icon-btn monaco-code__icon-btn--xs"
                  title={t.close} aria-label={t.close}
                  onClick={() => setPrModalOpen(false)}
                >
                  ×
                </button>
              </div>
            </div>

            <div className="monaco-code__pr-body">
              {prLoading && !prLookup ? (
                <div className="monaco-code__pr-empty">{t.loadingPr}</div>
              ) : prError ? (
                <div className="monaco-code__pr-notice monaco-code__pr-notice--error" role="alert">
                  {prError}
                </div>
              ) : prLookup?.kind === "gitlab" && hostId && repositoryPath ? (
                <>
                  <GitLabBranchDetails key={JSON.stringify([prLookup.branch, prLookup.pipeline?.id, prLookup.pipeline?.projectId])}
                    review={prLookup} hostId={hostId} repositoryPath={repositoryPath} language={language}
                    invoke={bridgeInvoke} sessionName={gitLabSessionName} targetUnavailable={gitLabTargetUnavailable} onFill={prLoading ? undefined : onFillAgent} />
                  {prLookup.mergeRequest ? (
                    <PrWatchControl
                      hostId={hostId}
                      repositoryPath={repositoryPath}
                      forge="gitlab"
                      prUrl={prLookup.mergeRequest.url}
                      prNumber={prLookup.mergeRequest.number}
                      prTitle={prLookup.mergeRequest.title}
                      branch={prLookup.branch}
                      language={language}
                      onFillPrompt={onFillAgent ?? onSendToSession}
                    />
                  ) : null}
                </>
              ) : existingPr && existingPrState ? (
                <div className="monaco-code__pr-details">
                  <div className="monaco-code__pr-card">
                    <div className="monaco-code__pr-card-top">
                      <strong>
                        #{existingPr.number} {existingPr.title}
                      </strong>
                      <span className={`monaco-code__pr-state monaco-code__pr-state--${existingPrState}`}>
                        {t.states[existingPrState]}
                      </span>
                    </div>
                    <div className="monaco-code__pr-card-meta">
                      <span>
                        {existingPr.baseRefName} ← {existingPr.headRefName}
                      </span>
                      {existingPr.reviewThreads && existingPr.reviewThreads.length > 0 ? (
                        <span>· {t.unresolvedThreads(existingPr.reviewThreads.length)}</span>
                      ) : null}
                    </div>
                    <div className="monaco-code__pr-card-actions">
                      <button
                        type="button"
                        className="monaco-code__btn monaco-code__btn--primary"
                        onClick={() => openExternalUrl(existingPr.url)}
                      >
                        {t.openInBrowser} ↗
                      </button>
                    </div>
                  </div>

                  <div className="monaco-code__pr-checks">
                    <div className="monaco-code__pr-section-label">{t.checksTitle}</div>
                    {existingPr.checks.length === 0 ? (
                      <div className="monaco-code__pr-muted">{t.noChecks}</div>
                    ) : (
                      <ul className="monaco-code__pr-check-list">
                        {existingPr.checks.map((check, idx) => {
                          const { symbol, tone } = checkSymbol(check);
                          return (
                            <li key={`${check.workflowName ?? ""}:${check.name}:${idx}`}>
                              <button
                                type="button"
                                className="monaco-code__pr-check-row"
                                disabled={!check.url}
                                onClick={() => check.url && openExternalUrl(check.url)}
                              >
                                <span
                                  className={`monaco-code__pr-check-icon monaco-code__pr-check-icon--${tone}`}
                                  aria-hidden="true"
                                >
                                  {symbol}
                                </span>
                                <span className="monaco-code__pr-check-name">
                                  {check.workflowName ? `${check.workflowName} / ${check.name}` : check.name}
                                </span>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>

                  {hostId && repositoryPath ? (
                    <PrWatchControl
                      hostId={hostId}
                      repositoryPath={repositoryPath}
                      forge="github"
                      prUrl={existingPr.url}
                      prNumber={existingPr.number}
                      prTitle={existingPr.title}
                      branch={existingPr.headRefName}
                      language={language}
                      onFillPrompt={onFillAgent ?? onSendToSession}
                    />
                  ) : null}
                </div>
              ) : (
                <form className="monaco-code__pr-form" onSubmit={(e) => void handleCreatePr(e)}>
                  <p className="monaco-code__pr-muted">{t.noPrYet}</p>
                  <label className="monaco-code__pr-field">
                    <span>{t.base}</span>
                    <input
                      type="text"
                      list="moshi-diff-pr-bases"
                      value={prBase}
                      disabled={Boolean(prBusy)}
                      onChange={(e) => setPrBase(e.target.value)}
                      spellCheck={false}
                    />
                    <datalist id="moshi-diff-pr-bases">
                      {(branchState?.baseCandidates ?? ["main", "master"]).map((cand) => (
                        <option key={cand} value={cand} />
                      ))}
                    </datalist>
                  </label>

                  <label className="monaco-code__pr-field">
                    <span>{t.prTitle}</span>
                    <input
                      type="text"
                      value={prTitle}
                      disabled={prBusy === "draft"}
                      maxLength={256}
                      onChange={(e) => setPrTitle(e.target.value)}
                    />
                  </label>

                  <label className="monaco-code__pr-field">
                    <span>{t.body}</span>
                    <textarea
                      rows={6}
                      value={prBody}
                      disabled={prBusy === "draft"}
                      onChange={(e) => setPrBody(e.target.value)}
                    />
                  </label>

                  <div className="monaco-code__pr-checks-row">
                    <label className="monaco-code__pr-checkbox">
                      <input
                        type="checkbox"
                        checked={prDraft}
                        disabled={Boolean(prBusy)}
                        onChange={(e) => setPrDraft(e.target.checked)}
                      />
                      <span>{t.draftPr}</span>
                    </label>

                    {checklistCount > 0 ? (
                      <label className="monaco-code__pr-checkbox">
                        <input
                          type="checkbox"
                          checked={includeChecklist}
                          disabled={Boolean(prBusy)}
                          onChange={(e) => setIncludeChecklist(e.target.checked)}
                        />
                        <span>{t.includeChecklist(checklistCount)}</span>
                      </label>
                    ) : null}
                  </div>

                  {pushHint ? <div className="monaco-code__pr-push-hint">{pushHint}</div> : null}

                  {prNotice ? (
                    <div
                      className={`monaco-code__pr-notice monaco-code__pr-notice--${prNotice.kind}`}
                      role={prNotice.kind === "error" ? "alert" : "status"}
                    >
                      {prNotice.text}
                    </div>
                  ) : null}

                  <div className="monaco-code__pr-footer">
                    <button
                      type="button"
                      className="monaco-code__btn"
                      disabled={Boolean(prBusy)}
                      onClick={() => setPrModalOpen(false)}
                    >
                      {t.cancel}
                    </button>
                    <button
                      type="button"
                      className="monaco-code__btn"
                      disabled={Boolean(prBusy) || !prBase.trim()}
                      onClick={() => void handleAiDraft()}
                    >
                      {prBusy === "draft" ? t.drafting : t.aiDraft}
                    </button>
                    <button
                      type="submit"
                      className="monaco-code__btn monaco-code__btn--primary"
                      disabled={Boolean(prBusy) || !pushed || !prTitle.trim() || !prBase.trim()}
                    >
                      {prBusy === "create" ? t.creating : t.createPr}
                    </button>
                  </div>
                </form>
              )}
            </div>
          </div>
        </div>
      ) : null}

      {guideModalOpen && hostId && repositoryPath ? (
        <div
          className="monaco-code__modal-backdrop monaco-code__pr-backdrop"
          onMouseDown={() => setGuideModalOpen(false)}
        >
          <div
            className="monaco-code__pr-modal"
            role="dialog"
            aria-label={t.guideModalTitle}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="monaco-code__pr-head">
              <div className="monaco-code__pr-head-title">
                <span>{t.guideModalTitle}</span>
              </div>
              <div className="monaco-code__pr-head-actions">
                <button
                  type="button"
                  className="monaco-code__icon-btn monaco-code__icon-btn--xs"
                  title={t.close}
                  aria-label={t.close}
                  onClick={() => setGuideModalOpen(false)}
                >
                  ×
                </button>
              </div>
            </div>
            <div className="monaco-code__pr-body">
              <ReviewGuidePanel
                hostId={hostId}
                repositoryPath={repositoryPath}
                language={language}
                onOpenStop={(filePath, startLine) => {
                  setGuideModalOpen(false);
                  onOpenGuideStop?.(filePath, startLine);
                }}
                onSendToSession={onSendToSession}
              />
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
