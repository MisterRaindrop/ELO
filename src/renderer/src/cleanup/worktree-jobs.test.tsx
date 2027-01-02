// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { worktreeCleanupChannels, type WorktreeCleanupJob } from "../../../shared/worktree-cleanup";
import { worktreeKey } from "../session/worktree-groups";
import { candidate } from "./worktree-cleanup-fixtures";
import { WorktreeJobs } from "./worktree-jobs";
import { WorktreeNotices } from "./WorktreeNotices";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function job(name: string, state: WorktreeCleanupJob["state"]): WorktreeCleanupJob {
  const row = candidate(name);
  return { ...row, operationId: name, state, startedAt: 1, result: { id: row.id, ok: state === "completed", endedSessions: [] } };
}

it("subscribes before reading, restores active and unseen jobs and ignores a stale read", async () => {
  let push!: (job: WorktreeCleanupJob) => void;
  const unsubscribe = vi.fn();
  const onWorktreeCleanupJob = vi.fn((listener) => { push = listener; return unsubscribe; });
  const invoke = vi.fn(async (channel: string, _payload?: unknown) => channel === worktreeCleanupChannels.jobs ? [
    job("live", "checking"), job("lost", "pending"), job("over", "completed"),
    job("restored", "removing"), job("missed", "completed"),
  ] : undefined);
  vi.stubGlobal("moshi", { invoke, onWorktreeCleanupJob });
  const complete = vi.fn();
  const jobs = new WorktreeJobs(complete, vi.fn());
  const disconnect = jobs.connect();
  expect(onWorktreeCleanupJob).toHaveBeenCalledBefore(invoke);
  push(job("live", "unknown"));
  push(job("lost", "completed"));
  push(job("over", "completed"));
  await Promise.resolve();
  push(job("over", "completed"));
  expect(jobs.snapshot().get(worktreeKey("h1", candidate("live").path))?.state).toBe("unknown");
  expect(jobs.snapshot().has(worktreeKey("h1", candidate("lost").path))).toBe(false);
  expect(jobs.snapshot().has(worktreeKey("h1", candidate("restored").path))).toBe(true);
  expect(jobs.snapshot().has(worktreeKey("h2", candidate("restored").path))).toBe(false);
  expect(complete.mock.calls.map(([item]) => item.operationId)).toEqual(["lost", "over", "missed"]);
  expect(invoke.mock.calls.slice(1)).toEqual(["lost", "over", "missed"].map((id) => [worktreeCleanupChannels.jobsSeen, { operationIds: [id] }]));
  disconnect?.();
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it("does not recreate a job that failed before acceptance or count a different operation", async () => {
  vi.stubGlobal("moshi", { invoke: vi.fn().mockResolvedValue(undefined) });
  const notify = vi.fn();
  const jobs = new WorktreeJobs(vi.fn(), notify);
  const batch = vi.fn(() => true);
  const row = candidate("race");
  const failure = job("race", "failed");
  await jobs.submit(row, async () => {
    jobs.receive({ ...failure, operationId: "other" });
    jobs.receive(failure);
    return { accepted: true, id: row.id, operationId: failure.operationId };
  }, batch);
  expect(batch).toHaveBeenCalledExactlyOnceWith(failure);
  expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ operationId: "other" }));
  expect(jobs.snapshot().size).toBe(0);
});

it("leaves it to whoever waits for a deletion to hear that it failed", () => {
  vi.stubGlobal("moshi", { invoke: vi.fn().mockResolvedValue(undefined) });
  const complete = vi.fn();
  const notify = vi.fn();
  const jobs = new WorktreeJobs(complete, notify);
  jobs.receive({ ...job("phone-failed", "failed"), answered: true });
  jobs.receive({ ...job("phone-done", "completed"), answered: true });
  expect(notify).not.toHaveBeenCalled();
  expect(complete).toHaveBeenCalledOnce();
});

it("reviews the worktree afresh from a failed notice", async () => {
  const failure = job("topic", "failed");
  const invoke = vi.fn().mockResolvedValue(candidate("topic"));
  const onDismiss = vi.fn();
  render(<WorktreeNotices notices={[{ ...failure, result: { ...failure.result!, error: "busy" } }]} language="en"
    invoke={invoke} sessionCwds={{}} onDismiss={onDismiss} onDeleted={vi.fn()} onDisableConfirm={vi.fn()} />);
  expect(screen.getByRole("status")).toHaveTextContent(/topic.*busy/);
  fireEvent.click(screen.getByRole("button", { name: "Review again" }));
  expect(onDismiss).toHaveBeenCalledWith("topic");
  expect(await screen.findByRole("dialog")).toHaveTextContent("topic");
  expect(invoke).toHaveBeenCalledExactlyOnceWith(worktreeCleanupChannels.inspect, { hostId: failure.hostId, repo: failure.repo, path: failure.path, sessionCwds: {} });
});

it("leaves the final result to the synchronous caller when main also sent its job", async () => {
  vi.stubGlobal("moshi", { invoke: vi.fn().mockResolvedValue(undefined) });
  const complete = vi.fn();
  const notify = vi.fn();
  const jobs = new WorktreeJobs(complete, notify);
  const synchronous = job("foreground", "completed");
  const answer = await jobs.submit(candidate("foreground"), async () => {
    jobs.receive(synchronous);
    return synchronous.result!;
  });
  expect(answer).toEqual(synchronous.result);
  expect(complete).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
});

it("keeps a branch notice until dismissed and explains why Git kept it", () => {
  const completed = job("topic", "completed");
  const onDismiss = vi.fn();
  render(<WorktreeNotices notices={[{ ...completed, result: {
    ...completed.result!, branch: { name: "feature/topic", outcome: "kept", reason: "unmerged" },
  } }]} language="en" invoke={vi.fn()} sessionCwds={{}} onDismiss={onDismiss} onDeleted={vi.fn()} onDisableConfirm={vi.fn()} />);
  expect(screen.getByRole("status")).toHaveTextContent(/Deleted worktree.*topic.*Branch feature\/topic was kept.*unmerged/u);
  expect(screen.queryByRole("button", { name: "Review again" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Dismiss/u }));
  expect(onDismiss).toHaveBeenCalledExactlyOnceWith(completed.operationId);
});
