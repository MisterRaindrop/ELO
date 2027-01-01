import { useState } from "react";
import type { Language } from "../../../shared/contracts";
import type { WorktreeCleanupJob, WorktreeCleanupRemoveResult } from "../../../shared/worktree-cleanup";
import { WorktreeDeleteDialog, keptBranchText } from "../session/WorktreeDeleteDialog";
import type { WorktreeInvoke } from "../session/useWorktreeOverviews";
import "./worktree-cleanup.css";
import "./worktree-jobs.css";

const copy = {
  "zh-CN": {
    failed: (name: string) => `没能删除 worktree「${name}」`,
    deleted: (name: string) => `已删除 worktree「${name}」`,
    review: "重新检查", dismiss: "关闭", retry: "请刷新后重试。",
  },
  en: {
    failed: (name: string) => `Could not delete worktree “${name}”`,
    deleted: (name: string) => `Deleted worktree “${name}”`,
    review: "Review again", dismiss: "Dismiss", retry: "Refresh and try again.",
  },
};

export function WorktreeNotices({ notices, language, invoke, sessionCwds, onDismiss, onDeleted, onDisableConfirm }: {
  notices: WorktreeCleanupJob[];
  language: Language;
  invoke: WorktreeInvoke;
  sessionCwds: Record<string, string>;
  onDismiss(id: string): void;
  onDeleted(job: WorktreeCleanupJob, result: WorktreeCleanupRemoveResult): void;
  onDisableConfirm(): void;
}) {
  const t = copy[language];
  const [review, setReview] = useState<WorktreeCleanupJob>();
  return <>
    {notices.length > 0 && <div className="worktree-notices" aria-live="polite">
      {notices.map((job) => {
        const failed = job.state === "failed";
        const branch = job.result?.branch;
        return <div className="toast__card" key={job.operationId} role="status">
          <span className="toast__text">
            <span className="toast__title">{failed ? t.failed(job.name) : t.deleted(job.name)}</span>
            <small>{failed ? job.result?.error || t.retry : branch && keptBranchText(language, branch.name, branch.reason)}</small>
            {failed && <button type="button" onClick={() => {
              setReview(job);
              onDismiss(job.operationId);
            }}>{t.review}</button>}
          </span>
          <button type="button" aria-label={`${t.dismiss} · ${job.name}`} onClick={() => onDismiss(job.operationId)}>{t.dismiss}</button>
        </div>;
      })}
    </div>}
    {review && <WorktreeDeleteDialog
      language={language}
      target={{ hostId: review.hostId, repo: review.repo, path: review.path, label: review.name }}
      sessionCwds={sessionCwds}
      invoke={invoke}
      onDisableConfirm={onDisableConfirm}
      onClose={() => setReview(undefined)}
      onDeleted={(result) => onDeleted(review, result)}
    />}
  </>;
}
