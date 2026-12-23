import { useCallback, useEffect, useRef, useState } from "react";
import { ipcChannels, type Language } from "../../../../shared/contracts";
import {
  gitActionChannels,
  type GitActionsSettings,
  type GitAgentPrompt,
  type GitBranchState,
  type GitPullRequestDraft,
  type GitPullRequestLookup,
  type PullRequestCheck,
  type PullRequestInfo,
} from "../../../../shared/git-actions";
import { isBrokenCheck } from "../../../../shared/orca/source-control/pr-checks";
import { resolvePullRequestState, reviewThreadLocation, type PullRequestStateKind } from "../../../../shared/orca/source-control/pr-comments";
import { invokeErrorText, type Invoke } from "./git-actions-client";
import { GitLabBranchDetails } from "./GitLabBranchDetails";
import { PrWatchControl } from "./PrWatchControl";
import { ReviewGuidePanel } from "../surfaces/ReviewGuidePanel";

const labels = {
  "zh-CN": {
    title: "Pull Request / Merge Request",
    refresh: "刷新 PR",
    loading: "正在读取当前分支的合并请求…",
    none: "当前分支还没有 PR。",
    create: "创建 PR",
    openInBrowser: "在浏览器中打开",
    checks: "检查",
    noChecks: "这个 PR 没有检查。",
    checkSummary: (failed: number, pending: number, passed: number) => [failed ? `${failed} 失败` : "", pending ? `${pending} 进行中` : "", passed ? `${passed} 通过` : ""].filter(Boolean).join(" · "),
    sendChecks: "把失败的检查发给 Agent",
    comments: "未解决的评审意见",
    noComments: "没有未解决的评审意见。",
    commentsError: "评审意见读取失败：",
    commentsIncomplete: "评审讨论太多，只读了前 1000 个。",
    sendComments: "把评审意见发给 Agent",
    collecting: "正在收集…",
    sending: "正在填入…",
    sendHint: (session: string) => `填入 ${session} 的输入框，检查后按 Enter`,
    noSession: "当前工作区没有关联 Session。",
    disconnected: "关联的 Session 尚未连接。",
    sent: (count: number, what: string) => `已把 ${count} 条${what}放入 Session 输入框，检查后按 Enter。`,
    checksWhat: "失败的检查",
    commentsWhat: "评审意见",
    base: "基础分支",
    prTitle: "标题",
    body: "描述",
    draftPr: "创建为草稿",
    aiDraft: "AI 起草",
    aiDraftLabel: "AI 起草 PR",
    drafting: "正在起草…",
    submit: "创建 PR",
    submitting: "正在创建…",
    cancel: "取消",
    needPush: "分支还没推送到远端，先推送再创建 PR。",
    needPushAhead: (count: number) => `还有 ${count} 个提交没推送，先推送再创建 PR。`,
    drafted: (agent: string) => `${agent} 起草好了，检查后再创建。`,
    truncated: "更改太大，AI 只看了一部分（已截断）。",
    created: (url: string) => `已创建 PR：${url}`,
    states: {
      merged: "已合并", closed: "已关闭", draft: "草稿", review_required: "等待评审", changes_requested: "要求修改",
      conflicts: "有冲突", behind: "落后于基础分支", blocked: "被阻止合并", checks_failed: "检查失败",
      checks_pending: "检查进行中", mergeable: "可以合并", checking: "检查状态中",
    } satisfies Record<PullRequestStateKind, string>,
  },
  en: {
    title: "Pull request / Merge request",
    refresh: "Refresh pull request",
    loading: "Reading this branch’s review…",
    none: "This branch has no pull request yet.",
    create: "Create pull request",
    openInBrowser: "Open in browser",
    checks: "Checks",
    noChecks: "This pull request has no checks.",
    checkSummary: (failed: number, pending: number, passed: number) => [failed ? `${failed} failed` : "", pending ? `${pending} running` : "", passed ? `${passed} passed` : ""].filter(Boolean).join(" · "),
    sendChecks: "Send failed checks to Agent",
    comments: "Unresolved review comments",
    noComments: "No unresolved review comments.",
    commentsError: "Could not read review comments: ",
    commentsIncomplete: "Too many review threads; only the first 1000 were read.",
    sendComments: "Send review comments to Agent",
    collecting: "Collecting…",
    sending: "Filling in…",
    sendHint: (session: string) => `Fills ${session}'s input; check it, then press Enter`,
    noSession: "This workbench is not linked to a Session.",
    disconnected: "The linked Session is not connected.",
    sent: (count: number, what: string) => `Added ${count} ${what} to the Session input. Check it, then press Enter.`,
    checksWhat: "failed checks",
    commentsWhat: "review threads",
    base: "Base branch",
    prTitle: "Title",
    body: "Description",
    draftPr: "Create as draft",
    aiDraft: "AI draft",
    aiDraftLabel: "AI draft pull request",
    drafting: "Drafting…",
    submit: "Create pull request",
    submitting: "Creating…",
    cancel: "Cancel",
    needPush: "The branch is not pushed yet; push it before creating a pull request.",
    needPushAhead: (count: number) => `${count} commits are not pushed yet; push before creating a pull request.`,
    drafted: (agent: string) => `${agent} drafted it; check it before creating.`,
    truncated: "The changes are large; the AI saw part of them (cut).",
    created: (url: string) => `Created ${url}`,
    states: {
      merged: "Merged", closed: "Closed", draft: "Draft", review_required: "Review required", changes_requested: "Changes requested",
      conflicts: "Conflicts", behind: "Behind base", blocked: "Blocked", checks_failed: "Checks failed",
      checks_pending: "Checks running", mergeable: "Mergeable", checking: "Checking",
    } satisfies Record<PullRequestStateKind, string>,
  },
} as const;

interface GitPullRequestPanelProps {
  hostId: string;
  repositoryPath: string;
  language: Language;
  invoke: Invoke;
  settings: GitActionsSettings | null;
  branchState?: GitBranchState;
  /** Changes when the sidebar's status is read again (a push, a refresh): an open panel reads the PR again. */
  refreshKey: unknown;
  sessionName?: string;
  sessionConnected: boolean;
  onSendToSession?(prompt: string): Promise<void>;
  /** A status is being read (perhaps another repository's): nothing here may act until it is in. */
  frozen?: boolean;
}

type Load = { loading: boolean; lookup?: GitPullRequestLookup; error?: string };

/**
 * The current branch's GitHub pull request, read through gh on the repository's host: state,
 * checks and unresolved review threads, with 把失败的检查发给 Agent and 把评审意见发给 Agent, which
 * fill the linked session's input the way the Review sidebar does. Without one, 创建 PR. Read only
 * while the section is open, so gh is not asked on every status refresh of a closed panel.
 */
export function GitPullRequestPanel(props: GitPullRequestPanelProps): React.JSX.Element {
  const { hostId, repositoryPath, language, invoke, settings, branchState, refreshKey } = props;
  const t = labels[language];
  const [open, setOpen] = useState(false);
  const [load, setLoad] = useState<Load>({ loading: false });
  const [creating, setCreating] = useState(false);
  const generation = useRef(0);

  const read = useCallback(() => {
    const current = ++generation.current;
    setLoad((previous) => ({ ...previous, loading: true, error: undefined }));
    void invoke<GitPullRequestLookup>(gitActionChannels.pullRequest, { hostId, repositoryPath }).then((lookup) => {
      if (current === generation.current) setLoad({ loading: false, lookup });
    }, (error) => {
      if (current === generation.current) setLoad({ loading: false, error: invokeErrorText(error) });
    });
  }, [hostId, invoke, repositoryPath]);

  useEffect(() => {
    setLoad({ loading: false });
    setCreating(false);
  }, [hostId, repositoryPath]);
  useEffect(() => {
    if (open) read();
    return () => { ++generation.current; };
  }, [open, read, refreshKey, branchState?.branch]);

  const pullRequest = load.lookup?.kind === "found" ? load.lookup.pullRequest : undefined;
  const gitlab = load.lookup?.kind === "gitlab" ? load.lookup : undefined;
  return (
    <section className="git-actions__pr">
      <h3>
        <button type="button" className="git-actions__section-toggle" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          <i aria-hidden="true">{open ? "▾" : "▸"}</i>{gitlab ? "GitLab MR" : t.title}
          {pullRequest ? <small>#{pullRequest.number}</small> : null}
          {gitlab?.mergeRequest ? <small>!{gitlab.mergeRequest.number}</small> : null}
        </button>
        {open ? <button type="button" className="git-actions__icon-button" aria-label={t.refresh} title={t.refresh} disabled={load.loading} onClick={read}>↻</button> : null}
      </h3>
      {!open ? null : load.loading && !load.lookup ? (
        <p className="git-actions__hint">{t.loading}</p>
      ) : load.error ? (
        <p className="git-actions__notice git-actions__notice--error" role="alert">{load.error}</p>
      ) : gitlab ? (
        <>
          <GitLabBranchDetails key={JSON.stringify([hostId, repositoryPath, gitlab.branch, gitlab.pipeline?.id, gitlab.pipeline?.projectId])}
            review={gitlab} hostId={hostId} repositoryPath={repositoryPath} language={language} invoke={invoke}
            template={settings?.actions.fixChecks.commandInputTemplate} sessionName={props.sessionName}
            onFill={props.sessionConnected && settings?.enabled && !props.frozen && !load.loading ? props.onSendToSession : undefined} />
          {gitlab.mergeRequest ? (
            <PrWatchControl
              hostId={hostId}
              repositoryPath={repositoryPath}
              forge="gitlab"
              prUrl={gitlab.mergeRequest.url}
              prNumber={gitlab.mergeRequest.number}
              prTitle={gitlab.mergeRequest.title}
              branch={gitlab.branch}
              language={language}
              invoke={invoke}
              onFillPrompt={props.onSendToSession}
            />
          ) : null}
          <ReviewGuidePanel
            compact
            hostId={hostId}
            repositoryPath={repositoryPath}
            language={language}
            invoke={invoke}
            onSendToSession={props.onSendToSession}
          />
        </>
      ) : creating || load.lookup?.kind === "none" ? (
        creating ? (
          <CreatePullRequestForm {...props} onCancel={() => setCreating(false)} onCreated={() => { setCreating(false); read(); }} />
        ) : (
          <div className="git-actions__pr-empty">
            <p>{t.none}</p>
            <button type="button" className="git-actions__button git-actions__button--primary" onClick={() => setCreating(true)}>{t.create}</button>
          </div>
        )
      ) : pullRequest ? (
        <PullRequestDetails {...props} pullRequest={pullRequest} />
      ) : null}
    </section>
  );
}

function openExternal(invoke: Invoke, url: string): void {
  void invoke(ipcChannels.externalOpen, { url }).catch(() => undefined);
}

function checkIcon(check: PullRequestCheck): { symbol: string; tone: string } {
  if (isBrokenCheck(check)) return { symbol: "✕", tone: "failure" };
  if (check.conclusion === "success") return { symbol: "✓", tone: "success" };
  if (check.conclusion === "pending" || check.status !== "completed") return { symbol: "●", tone: "pending" };
  return { symbol: "–", tone: "neutral" };
}

function PullRequestDetails({ pullRequest, language, invoke, settings, hostId, repositoryPath, sessionName, sessionConnected, onSendToSession, frozen }: GitPullRequestPanelProps & { pullRequest: PullRequestInfo }): React.JSX.Element {
  const t = labels[language];
  const [sending, setSending] = useState<"checks" | "comments">();
  const [notice, setNotice] = useState<{ kind: "error" | "success"; text: string }>();
  const state = resolvePullRequestState(pullRequest);
  const failed = pullRequest.checks.filter(isBrokenCheck).length;
  const pending = pullRequest.checks.filter((check) => !isBrokenCheck(check) && (check.conclusion === "pending" || check.status !== "completed")).length;
  const passed = pullRequest.checks.filter((check) => check.conclusion === "success").length;
  const threads = pullRequest.reviewThreads ?? [];
  const aiActions = settings?.enabled === true;

  const send = async (what: "checks" | "comments"): Promise<void> => {
    if (sending || frozen) return;
    if (!sessionName || !onSendToSession) return setNotice({ kind: "error", text: t.noSession });
    if (!sessionConnected) return setNotice({ kind: "error", text: t.disconnected });
    setSending(what);
    setNotice(undefined);
    try {
      const result = await invoke<GitAgentPrompt>(what === "checks" ? gitActionChannels.fixChecksPrompt : gitActionChannels.resolveCommentsPrompt, { hostId, repositoryPath });
      await onSendToSession(result.prompt);
      setNotice({ kind: "success", text: t.sent(result.count, what === "checks" ? t.checksWhat : t.commentsWhat) });
    } catch (error) {
      setNotice({ kind: "error", text: invokeErrorText(error) });
    } finally {
      setSending(undefined);
    }
  };

  return (
    <div className="git-actions__pr-body">
      <button type="button" className="git-actions__pr-title" title={`${t.openInBrowser}: ${pullRequest.url}`} onClick={() => openExternal(invoke, pullRequest.url)}>
        <strong>#{pullRequest.number} {pullRequest.title}</strong>
        <span className={`git-actions__badge git-actions__badge--${state}`}>{t.states[state]}</span>
        <small>{pullRequest.baseRefName} ← {pullRequest.headRefName}</small>
      </button>

      <h4>{t.checks}<small>{pullRequest.checks.length ? t.checkSummary(failed, pending, passed) : ""}</small></h4>
      {pullRequest.checks.length ? (
        <ul className="git-actions__checks">
          {pullRequest.checks.map((check, index) => {
            const icon = checkIcon(check);
            return (
              <li key={`${check.workflowName ?? ""}:${check.name}:${index}`}>
                <button type="button" disabled={!check.url} title={check.url ?? check.name} onClick={() => check.url && openExternal(invoke, check.url)}>
                  <i className={`git-actions__check-icon git-actions__check-icon--${icon.tone}`} aria-hidden="true">{icon.symbol}</i>
                  <span>{check.workflowName ? `${check.workflowName} / ${check.name}` : check.name}</span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : <p className="git-actions__hint">{t.noChecks}</p>}
      {aiActions && failed > 0 ? (
        <button type="button" className="git-actions__send" disabled={Boolean(sending) || frozen} title={sessionName ? t.sendHint(sessionName) : t.noSession} onClick={() => void send("checks")}>
          <span>{sending === "checks" ? t.collecting : t.sendChecks}</span><b>{failed}</b>
        </button>
      ) : null}

      <h4>{t.comments}<small>{pullRequest.reviewThreadsError ? "" : threads.length}</small></h4>
      {pullRequest.reviewThreadsError ? (
        <p className="git-actions__notice git-actions__notice--error">{t.commentsError}{pullRequest.reviewThreadsError}</p>
      ) : threads.length ? (
        <ul className="git-actions__threads">
          {threads.slice(0, 30).map((thread) => (
            <li key={thread.id}>
              <button type="button" disabled={!thread.comments[0]?.url} title={thread.comments[0]?.body} onClick={() => thread.comments[0]?.url && openExternal(invoke, thread.comments[0].url)}>
                <code>{reviewThreadLocation(thread) || "—"}{thread.isOutdated ? " ·outdated" : ""}</code>
                <span><b>{thread.comments[0]?.author}</b> {thread.comments[0]?.body.split("\n")[0]}</span>
              </button>
            </li>
          ))}
          {threads.length > 30 ? <li className="git-actions__hint">+{threads.length - 30}</li> : null}
        </ul>
      ) : <p className="git-actions__hint">{t.noComments}</p>}
      {pullRequest.reviewThreadsIncomplete ? <p className="git-actions__hint">{t.commentsIncomplete}</p> : null}
      {aiActions && threads.length > 0 ? (
        <button type="button" className="git-actions__send" disabled={Boolean(sending) || frozen} title={sessionName ? t.sendHint(sessionName) : t.noSession} onClick={() => void send("comments")}>
          <span>{sending === "comments" ? t.collecting : t.sendComments}</span><b>{threads.length}</b>
        </button>
      ) : null}
      {notice ? <p className={`git-actions__notice git-actions__notice--${notice.kind}`} role={notice.kind === "error" ? "alert" : "status"}>{notice.text}</p> : null}
      <PrWatchControl
        hostId={hostId}
        repositoryPath={repositoryPath}
        forge="github"
        prUrl={pullRequest.url}
        prNumber={pullRequest.number}
        prTitle={pullRequest.title}
        branch={pullRequest.headRefName}
        language={language}
        invoke={invoke}
        onFillPrompt={onSendToSession}
      />
      <ReviewGuidePanel
        compact
        hostId={hostId}
        repositoryPath={repositoryPath}
        baseRef={pullRequest.baseRefName || undefined}
        language={language}
        invoke={invoke}
        onSendToSession={onSendToSession}
      />
    </div>
  );
}

function CreatePullRequestForm({ hostId, repositoryPath, language, invoke, settings, branchState, frozen, onCancel, onCreated }: GitPullRequestPanelProps & { onCancel(): void; onCreated(): void }): React.JSX.Element {
  const t = labels[language];
  const [base, setBase] = useState(branchState?.defaultBase ?? "");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [draft, setDraft] = useState(settings?.prCreationDefaults.draft ?? false);
  const [busy, setBusy] = useState<"draft" | "create">();
  const [notice, setNotice] = useState<{ kind: "error" | "success"; text: string }>();
  const autoDrafted = useRef(false);
  useEffect(() => {
    if (!base && branchState?.defaultBase) setBase(branchState.defaultBase);
  }, [base, branchState?.defaultBase]);

  // On its push target and nothing more to push there: what gh pr create --head needs.
  const target = branchState?.detached ? undefined : branchState?.pushTarget;
  const pushed = Boolean(target?.exists) && target?.ahead === 0;
  const pushHint = !branchState ? undefined : !target?.exists ? t.needPush : target.ahead > 0 ? t.needPushAhead(target.ahead) : undefined;

  const aiDraft = useCallback(async (): Promise<void> => {
    if (!base.trim() || frozen) return;
    setBusy("draft");
    setNotice(undefined);
    try {
      const result = await invoke<GitPullRequestDraft>(gitActionChannels.draftPullRequest, {
        hostId, repositoryPath, base: base.trim(), currentTitle: title, currentBody: body, currentDraft: draft,
      });
      setBase(result.base);
      setTitle(result.title);
      setBody(result.body);
      setDraft(result.draft);
      setNotice({ kind: "success", text: result.truncated ? `${t.drafted(result.agentLabel)}${t.truncated}` : t.drafted(result.agentLabel) });
    } catch (error) {
      setNotice({ kind: "error", text: invokeErrorText(error) });
    } finally {
      setBusy(undefined);
    }
  }, [base, body, draft, frozen, hostId, invoke, repositoryPath, t, title]);

  // 设置 › Git › 打开「创建 PR」时自动起草: once per opened form, as Orca does.
  useEffect(() => {
    if (autoDrafted.current || !settings?.enabled || !settings.prCreationDefaults.generateDetailsOnOpen || !base.trim()) return;
    autoDrafted.current = true;
    void aiDraft();
  }, [aiDraft, base, settings]);

  const create = async (): Promise<void> => {
    if (busy || frozen || !pushed || !title.trim() || !base.trim()) return;
    setBusy("create");
    setNotice(undefined);
    try {
      const result = await invoke<{ url: string }>(gitActionChannels.createPullRequest, { hostId, repositoryPath, base: base.trim(), title, body, draft });
      if (settings?.prCreationDefaults.openAfterCreate) openExternal(invoke, result.url);
      setNotice({ kind: "success", text: t.created(result.url) });
      onCreated();
    } catch (error) {
      setNotice({ kind: "error", text: invokeErrorText(error) });
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <form className="git-actions__pr-form" onSubmit={(event) => { event.preventDefault(); void create(); }}>
      <label>
        <span>{t.base}</span>
        <input aria-label={t.base} list="git-actions-base-candidates" value={base} disabled={Boolean(busy)} onChange={(event) => setBase(event.target.value)} spellCheck={false} />
        <datalist id="git-actions-base-candidates">
          {(branchState?.baseCandidates ?? []).map((candidate) => <option value={candidate} key={candidate} />)}
        </datalist>
      </label>
      <label>
        <span>{t.prTitle}</span>
        <input aria-label={t.prTitle} value={title} disabled={busy === "draft"} maxLength={256} onChange={(event) => setTitle(event.target.value)} />
      </label>
      <label>
        <span>{t.body}</span>
        <textarea aria-label={t.body} value={body} rows={7} disabled={busy === "draft"} onChange={(event) => setBody(event.target.value)} />
      </label>
      <label className="git-actions__checkbox">
        <input type="checkbox" checked={draft} disabled={Boolean(busy)} onChange={(event) => setDraft(event.target.checked)} />
        <span>{t.draftPr}</span>
      </label>
      {pushHint ? <p className="git-actions__hint">{pushHint}</p> : null}
      <div className="git-actions__commit-buttons">
        <button type="button" className="git-actions__button" onClick={onCancel} disabled={Boolean(busy)}>{t.cancel}</button>
        {settings?.enabled ? (
          <button type="button" className="git-actions__button" aria-label={t.aiDraftLabel} disabled={Boolean(busy) || frozen || !base.trim()} onClick={() => void aiDraft()}>
            {busy === "draft" ? t.drafting : t.aiDraft}
          </button>
        ) : null}
        <button type="submit" className="git-actions__button git-actions__button--primary" disabled={Boolean(busy) || frozen || !pushed || !title.trim() || !base.trim()}>
          {busy === "create" ? t.submitting : t.submit}
        </button>
      </div>
      {notice ? <p className={`git-actions__notice git-actions__notice--${notice.kind}`} role={notice.kind === "error" ? "alert" : "status"}>{notice.text}</p> : null}
    </form>
  );
}
