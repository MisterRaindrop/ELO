// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// 删除 worktree from a sidebar row, after Orca's delete confirmation: the worktree is looked at
// fresh first, the confirmation lists what deleting it loses (uncommitted and untracked files,
// commits on no remote, the sessions that end), and an unmerged branch is kept and said so rather
// than force-deleted (Orca's preserved branches). The evidence and its wording are worktree
// cleanup's (src/shared/worktree-cleanup.ts, src/renderer/src/cleanup/worktree-cleanup-model.ts).
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { deletionLabel, useDeletingWorktrees, WorktreeJobsContext } from "../cleanup/worktree-jobs";
import { worktreeKey } from "./worktree-groups";
import { useFocusScope } from "../focus-scope";
import type { Language } from "../../../shared/contracts";
import {
  hasWorktreeCleanupLock,
  WORKTREE_CLEANUP_LOCKS,
  isWorktreeCleanupAccepted,
  type WorktreeCleanupRemoveAnswer,
  worktreeCleanupChannels,
  type WorktreeCleanupCandidate,
  type WorktreeCleanupInspectInput,
  type WorktreeCleanupRemoveInput,
  type WorktreeCleanupRemoveResult,
} from "../../../shared/worktree-cleanup";
import { branchLine, flagLabel, lossLines, sessionLabel } from "../cleanup/worktree-cleanup-model";
import type { WorktreeInvoke } from "./useWorktreeOverviews";
import "../ui-kit/tokens.css";
import "./worktrees.css";
import "../forms/dialogs.css";

export interface WorktreeDeleteTarget {
  hostId: string;
  /** The repository's main checkout. */
  repo: string;
  path: string;
  label: string;
}

const copy = {
  "zh-CN": {
    reasons: { unmerged: "可能有未合并的提交", moved: "分支已变化", "checked-out": "其他 worktree 可能正在使用这个分支", gone: "找不到分支", interrupted: "删除中断过，分支没有再处理" },
    title: (label: string) => `删除 worktree「${label}」？`,
    checking: "正在检查这个 worktree…",
    failed: "没能检查这个 worktree",
    locked: "这个 worktree 不能从这里删除：",
    nothing: "没有会丢失的内容：没有未提交的改动，提交都已在远程或主分支上。",
    loses: "删除后会丢失：",
    sessions: "这些会话会先结束：",
    cancel: "取消",
    close: "关闭",
    remove: "删除 worktree",
    removing: "正在删除…",
    recheck: "重新检查",
    removed: "worktree 已删除。",
    kept: (branch: string, reason?: string) => `分支 ${branch} 保留了${reason ? `：${reason}` : ""}。要删除它，请在终端里确认后自己删除。`,
    ok: "好",
  },
  en: {
    reasons: { unmerged: "it may contain unmerged commits", moved: "the branch changed", "checked-out": "another worktree may be using it", gone: "branch not found", interrupted: "the deletion was interrupted" },
    title: (label: string) => `Delete worktree “${label}”?`,
    checking: "Checking this worktree…",
    failed: "Could not check this worktree",
    locked: "This worktree cannot be deleted from here:",
    nothing: "Nothing would be lost: no uncommitted changes, and every commit is on a remote or the base branch.",
    loses: "Deleting it loses:",
    sessions: "These sessions end first:",
    cancel: "Cancel",
    close: "Close",
    remove: "Delete worktree",
    removing: "Deleting…",
    recheck: "Check again",
    removed: "The worktree was deleted.",
    kept: (branch: string, reason?: string) => `Branch ${branch} was kept${reason ? `: ${reason}` : ""}. Delete it yourself in a terminal once you are sure.`,
    ok: "OK",
  },
} as const;

/** Looks under way, by host and path: StrictMode's second mount waits for the first one's look. */
const looking = new Map<string, Promise<WorktreeCleanupCandidate>>();

function inspectOnce(invoke: WorktreeInvoke, input: WorktreeCleanupInspectInput): Promise<WorktreeCleanupCandidate> {
  const key = `${input.hostId}\u0000${input.path}`;
  const running = looking.get(key);
  if (running) return running;
  const look = Promise.resolve(invoke<WorktreeCleanupCandidate>(worktreeCleanupChannels.inspect, input));
  looking.set(key, look);
  const done = (): void => { if (looking.get(key) === look) looking.delete(key); };
  look.then(done, done);
  return look;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");

type Phase =
  | { kind: "checking" }
  | { kind: "error"; message: string }
  | { kind: "ready"; candidate: WorktreeCleanupCandidate; error?: string; stale?: boolean }
  | { kind: "removing"; candidate: WorktreeCleanupCandidate }
  | { kind: "kept"; branch: string; reason?: string };

export function keptBranchText(language: Language, branch: string, reason?: string): string {
  const t = copy[language];
  const explanation = reason && Object.hasOwn(t.reasons, reason)
    ? t.reasons[reason as keyof typeof t.reasons] : reason;
  return t.kept(branch, explanation);
}

export function WorktreeDeleteDialog({ language, target, sessionCwds, invoke, onClose, onDeleted, onDisableConfirm, initialResult }: {
  language: Language;
  target: WorktreeDeleteTarget;
  /** Where the window's shells say they are, by session id. */
  sessionCwds?: Record<string, string>;
  invoke: WorktreeInvoke;
  onClose(): void;
  onDisableConfirm?(): void;
  /** A successful silent removal whose branch was retained. */
  initialResult?: WorktreeCleanupRemoveResult;
  /** The worktree is gone (its branch deleted or kept). */
  onDeleted(result: WorktreeCleanupRemoveResult): void;
}): React.JSX.Element {
  const jobs = useContext(WorktreeJobsContext);
  const active = useDeletingWorktrees().get(worktreeKey(target.hostId, target.path));
  const t = copy[language];
  const [phase, setPhase] = useState<Phase>(() => initialResult?.branch?.outcome === "kept"
    ? { kind: "kept", branch: initialResult.branch.name, reason: initialResult.branch.reason }
    : { kind: "checking" });
  const [dontAsk, setDontAsk] = useState(false);
  const dialog = useRef<HTMLElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  const inspect = useCallback((): (() => void) => {
    let active = true;
    setPhase({ kind: "checking" });
    const input: WorktreeCleanupInspectInput = { hostId: target.hostId, repo: target.repo, path: target.path, ...(sessionCwds ? { sessionCwds } : {}) };
    void inspectOnce(invoke, input).then(
      (candidate) => { if (active) setPhase({ kind: "ready", candidate }); },
      (error: unknown) => { if (active) setPhase({ kind: "error", message: errorText(error) }); },
    );
    return () => { active = false; };
    // A new look only for another worktree.
  }, [invoke, target.hostId, target.repo, target.path]);
  useEffect(() => { if (!initialResult) return inspect(); }, [inspect, initialResult]);

  const remove = (candidate: WorktreeCleanupCandidate): void => {
    setPhase({ kind: "removing", candidate });
    const input: WorktreeCleanupRemoveInput = {
      id: candidate.id,
      token: candidate.token,
      // Every review fact is on the screen the user confirmed from.
      acknowledged: true,
      endSessions: candidate.running.sessions.length > 0,
      deleteBranch: true,
      hostId: target.hostId,
      ...(sessionCwds ? { sessionCwds } : {}),
    };
    const send = () => invoke<WorktreeCleanupRemoveAnswer>(worktreeCleanupChannels.remove, input);
    void (jobs ? jobs.submit(candidate, send) : send()).then((result) => {
      if (isWorktreeCleanupAccepted(result)) {
        if (dontAsk) onDisableConfirm?.();
        onClose();
        return;
      }
      if (!result.ok) {
        setPhase({ kind: "ready", candidate, error: result.error ?? t.failed, ...(result.stale ? { stale: true } : {}) });
        return;
      }
      if (dontAsk) onDisableConfirm?.();
      onDeleted(result);
      if (result.branch?.outcome === "kept") setPhase({ kind: "kept", branch: result.branch.name, ...(result.branch.reason ? { reason: result.branch.reason } : {}) });
      else onClose();
    }, (error: unknown) => setPhase({ kind: "ready", candidate, error: errorText(error) }));
  };

  const busy = phase.kind === "removing";
  const close = (): void => { if (!busy) onClose(); };
  useFocusScope(dialog, { kind: "modal", initialFocus: cancelRef, onEscape: close });
  const candidate = phase.kind === "ready" || phase.kind === "removing" ? phase.candidate : undefined;
  const locks = candidate && hasWorktreeCleanupLock(candidate) ? candidate.flags.filter((flag) => WORKTREE_CLEANUP_LOCKS.has(flag)) : [];
  const losses = candidate ? lossLines(candidate, language) : [];
  const branch = candidate ? branchLine(candidate, true, language) : undefined;

  return (
    <div className="wtd-backdrop dialog-uk-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
      <section
        className="wtd-dialog wtd-dialog--confirm dialog-uk dialog-uk--confirm"
        role="dialog"
        aria-modal="true"
        aria-labelledby="wtd-title"
        tabIndex={-1}
        ref={dialog}
        onKeyDown={(event) => {
          if (event.metaKey || event.ctrlKey) event.stopPropagation();
        }}
      >
        <h2 id="wtd-title">{t.title(target.label)}</h2>
        <p className="wtd-path">{target.path}</p>
        {active && <p className="wtd-status" role="status">{deletionLabel(active, language)}</p>}
        {phase.kind === "checking" ? <p className="wtd-status" role="status">{t.checking}</p> : null}
        {phase.kind === "error" ? <p className="wtd-error" role="alert">{t.failed}：{phase.message}</p> : null}
        {phase.kind === "kept" ? (
          <>
            <p className="wtd-status" role="status">{t.removed}</p>
            <p className="wtd-kept">{keptBranchText(language, phase.branch, phase.reason)}</p>
          </>
        ) : null}
        {candidate ? (
          locks.length ? (
            <div className="wtd-section">
              <p>{t.locked}</p>
              <ul>{locks.map((flag) => <li key={flag}>{flagLabel(candidate, flag, language)}</li>)}</ul>
            </div>
          ) : (
            <>
              <div className="wtd-section">
                {losses.length ? (
                  <>
                    <p>{t.loses}</p>
                    <ul className="wtd-losses">{losses.map((line) => <li key={line}>{line}</li>)}</ul>
                  </>
                ) : <p className="wtd-safe">{t.nothing}</p>}
              </div>
              {candidate.running.sessions.length ? (
                <div className="wtd-section">
                  <p>{t.sessions}</p>
                  <ul>{candidate.running.sessions.map((session) => <li key={session.id}>{sessionLabel(session, language)}</li>)}</ul>
                </div>
              ) : null}
              {branch ? <p className="wtd-branch">{branch}</p> : null}
              <label className="wtd-checkbox"><input type="checkbox" checked={dontAsk} disabled={busy} onChange={(event) => setDontAsk(event.target.checked)} />{language === "zh-CN" ? "下次删除干净的工作树时不再询问" : "Don't ask again for clean worktrees"}</label>
            </>
          )
        ) : null}
        {phase.kind === "ready" && phase.error ? <p className="wtd-error" role="alert">{phase.error}</p> : null}
        <footer className="wtd-footer">
          {phase.kind === "kept" ? (
            <button type="button" ref={cancelRef} className="wtd-primary" onClick={onClose}>{t.ok}</button>
          ) : (
            <>
              {phase.kind === "error" || (phase.kind === "ready" && phase.stale) ? <button type="button" onClick={() => inspect()}>{t.recheck}</button> : null}
              <button type="button" ref={cancelRef} onClick={close} disabled={busy}>{candidate && !locks.length ? t.cancel : t.close}</button>
              {candidate && !locks.length && !(phase.kind === "ready" && phase.stale) ? (
                <button type="button" className="wtd-danger" disabled={busy || Boolean(active)} onClick={() => remove(candidate)}>{busy ? t.removing : t.remove}</button>
              ) : null}
            </>
          )}
        </footer>
      </section>
    </div>
  );
}
