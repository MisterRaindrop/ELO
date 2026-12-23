import { useEffect, useRef, useState } from "react";
import type { Language } from "../../../../shared/contracts";
import { gitActionChannels, type GitActionsSettings, type GitCommitMessageDraft } from "../../../../shared/git-actions";
import { commitMessageDrafts, invokeErrorText, type Invoke } from "./git-actions-client";
import type { GitActionsController } from "./useGitActions";

const labels = {
  "zh-CN": {
    message: "提交信息",
    placeholder: "提交信息（⌘Enter 提交已暂存的更改）",
    draft: "AI 起草",
    drafting: "正在起草…",
    draftHint: (agent: string) => `用 ${agent} 根据已暂存的更改起草`,
    commit: "提交",
    committing: "正在提交…",
    commitHint: "只提交已暂存的更改",
    noStaged: "先暂存要提交的文件",
    push: "推送",
    pushing: "正在推送…",
    publish: "推送并设置上游",
    upToDate: "已与上游同步",
    ahead: (count: number) => `${count} 个提交待推送`,
    behind: (count: number) => `落后上游 ${count} 个提交`,
    noUpstream: "还没有上游分支",
    noRemote: "没有可推送的远端",
    detached: "分离 HEAD，不能推送",
    committed: (summary: string) => `已提交：${summary}`,
    pushed: (remote: string, branch: string, upstream: boolean) => `已推送到 ${remote}/${branch}${upstream ? "，并设为上游" : ""}`,
    truncated: "更改太大，AI 只看了一部分（已截断）。",
    drafted: (agent: string) => `${agent} 起草好了，检查后再提交。`,
  },
  en: {
    message: "Commit message",
    placeholder: "Commit message (⌘Enter commits the staged changes)",
    draft: "AI draft",
    drafting: "Drafting…",
    draftHint: (agent: string) => `Draft from the staged changes with ${agent}`,
    commit: "Commit",
    committing: "Committing…",
    commitHint: "Commits only the staged changes",
    noStaged: "Stage the files to commit first",
    push: "Push",
    pushing: "Pushing…",
    publish: "Push and set upstream",
    upToDate: "Up to date with upstream",
    ahead: (count: number) => `${count} to push`,
    behind: (count: number) => `${count} behind upstream`,
    noUpstream: "No upstream yet",
    noRemote: "No remote to push to",
    detached: "Detached HEAD, nothing to push",
    committed: (summary: string) => `Committed: ${summary}`,
    pushed: (remote: string, branch: string, upstream: boolean) => `Pushed to ${remote}/${branch}${upstream ? " and set as upstream" : ""}`,
    truncated: "The changes are large; the AI saw part of them (cut).",
    drafted: (agent: string) => `${agent} drafted it; check it before committing.`,
  },
} as const;

const agentNames = {
  "zh-CN": { claude: "Claude Code", codex: "Codex", custom: "自定义命令" },
  en: { claude: "Claude Code", codex: "Codex", custom: "the custom command" },
} as const;

interface GitCommitPanelProps {
  hostId: string;
  repositoryPath: string;
  stagedCount: number;
  language: Language;
  invoke: Invoke;
  settings: GitActionsSettings | null;
  actions: GitActionsController;
  /** The sidebar is reading a status (perhaps of another repository): nothing may act on the one shown. */
  frozen?: boolean;
}

/** The commit box: message, AI 起草, 提交 (what is staged only) and 推送 with the branch's state. */
export function GitCommitPanel({ hostId, repositoryPath, stagedCount, language, invoke, settings, actions, frozen = false }: GitCommitPanelProps): React.JSX.Element {
  const t = labels[language];
  const draftKey = `${hostId}\0${repositoryPath}`;
  const [message, setMessage] = useState(() => commitMessageDrafts.get(draftKey) ?? "");
  const [drafting, setDrafting] = useState(false);
  const shownKey = useRef(draftKey);
  shownKey.current = draftKey;
  useEffect(() => {
    setMessage(commitMessageDrafts.get(draftKey) ?? "");
    setDrafting(false);
  }, [draftKey]);
  const update = (value: string): void => {
    setMessage(value);
    if (value) commitMessageDrafts.set(draftKey, value);
    else commitMessageDrafts.delete(draftKey);
  };

  const state = actions.branchState;
  const busy = Boolean(actions.busy) || drafting || frozen;
  const canCommit = !busy && stagedCount > 0 && message.trim().length > 0;
  const commit = async (): Promise<void> => {
    if (!canCommit) return;
    const result = await actions.commit(message);
    if (!result) return;
    // Committed while another repository came into view: its message is used up, the view is not touched.
    if (shownKey.current !== draftKey) {
      commitMessageDrafts.delete(draftKey);
      return;
    }
    update("");
    actions.setNotice({ kind: "success", text: t.committed(result.summary) });
  };
  const push = async (): Promise<void> => {
    if (busy) return;
    const result = await actions.push();
    if (result && shownKey.current === draftKey) actions.setNotice({ kind: "success", text: t.pushed(result.remote, result.branch, result.setUpstream) });
  };
  const draft = async (): Promise<void> => {
    if (busy) return;
    setDrafting(true);
    actions.setNotice(undefined);
    try {
      const result = await invoke<GitCommitMessageDraft>(gitActionChannels.draftCommitMessage, { hostId, repositoryPath });
      // Another repository is shown now: the draft waits for its own one.
      if (shownKey.current !== draftKey) {
        commitMessageDrafts.set(draftKey, result.message);
        return;
      }
      update(result.message);
      actions.setNotice({ kind: "success", text: result.truncated ? `${t.drafted(result.agentLabel)}${t.truncated}` : t.drafted(result.agentLabel) });
    } catch (error) {
      if (shownKey.current === draftKey) actions.setNotice({ kind: "error", text: invokeErrorText(error) });
    } finally {
      if (shownKey.current === draftKey) setDrafting(false);
    }
  };

  const pushTarget = state && !state.detached ? state.pushTarget : undefined;
  // What 推送 would add to its target: everything when the branch is not there yet.
  const toPush = !pushTarget ? 0 : pushTarget.exists ? pushTarget.ahead : Math.max(1, pushTarget.ahead);
  const canPush = !busy && Boolean(state && !state.unborn && pushTarget && (pushTarget.setUpstream || toPush > 0));
  const targetName = pushTarget ? `${pushTarget.remote}/${pushTarget.branch}` : "";
  const branchLine = !state ? actions.branchStateError ?? ""
    : state.detached ? t.detached
      : !pushTarget ? t.noRemote
        : pushTarget.setUpstream ? `${t.noUpstream} → ${targetName}`
          : [
            state.upstream, state.ahead ? `↑${state.ahead}` : "", state.behind ? `↓${state.behind}` : "",
            // A push target that is not the upstream (a fork) says what it lacks on its own.
            state.upstream !== targetName ? `→ ${targetName}${toPush ? ` ↑${toPush}` : ""}` : "",
            !state.ahead && !state.behind && state.upstream === targetName ? t.upToDate : "",
          ].filter(Boolean).join("  ");
  const agent = settings ? agentNames[language][settings.actions.commitMessage.agent] : "";

  return (
    <div className="git-actions__commit">
      <textarea
        aria-label={t.message}
        placeholder={t.placeholder}
        value={message}
        disabled={drafting}
        rows={message.includes("\n") ? 5 : 2}
        onChange={(event) => update(event.target.value)}
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
            event.preventDefault();
            void commit();
          }
        }}
      />
      <div className="git-actions__commit-buttons">
        {settings?.enabled ? (
          <button type="button" className="git-actions__button" title={t.draftHint(agent)} disabled={busy || stagedCount === 0} onClick={() => void draft()}>
            {drafting ? t.drafting : t.draft}
          </button>
        ) : null}
        <button type="button" className="git-actions__button git-actions__button--primary" title={stagedCount ? t.commitHint : t.noStaged}
          disabled={!canCommit} onClick={() => void commit()}>
          {actions.busy === "commit" ? t.committing : stagedCount ? `${t.commit} (${stagedCount})` : t.commit}
        </button>
      </div>
      <div className="git-actions__branch">
        <span title={branchLine}>{branchLine}</span>
        <button type="button" className="git-actions__button" disabled={!canPush} onClick={() => void push()}
          title={pushTarget?.setUpstream ? t.publish : t.push}>
          {actions.busy === "push" ? t.pushing : !pushTarget ? t.push : pushTarget.setUpstream ? t.publish : pushTarget.exists && toPush ? `${t.push} ↑${toPush}` : t.push}
        </button>
      </div>
      {actions.notice ? (
        <p className={`git-actions__notice git-actions__notice--${actions.notice.kind}`} role={actions.notice.kind === "error" ? "alert" : "status"}>
          {actions.notice.text}
        </p>
      ) : null}
    </div>
  );
}
