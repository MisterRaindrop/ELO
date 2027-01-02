import { describe, expect, it, vi } from "vitest";
import { worktreeCleanupChannels, type WorktreeCleanupCandidate } from "../../../shared/worktree-cleanup";
import { deleteCleanWorktree } from "./worktree-delete";
const target = { hostId: "h", repo: "/repo", path: "/wt", label: "topic" };
const clean: WorktreeCleanupCandidate = {
  id: "c", token: "token", hostId: "h", hostName: "h", repo: "/repo", repoName: "repo", path: "/wt", realPath: "/wt", name: "topic", branch: "topic", head: "abc", missing: false,
  git: { checked: true, clean: true, changes: 0, changeSamples: [], ahead: 0, behind: 0, unpushed: 0, ignoredFiles: { count: 0, samples: [], complete: true }, submodules: false, nested: [] },
  branchFate: "delete", running: { sessions: [], tmux: [], stoppedChats: 0 }, flags: [], fingerprint: "f",
};

describe("deleteCleanWorktree", () => {
  it.each([false, true])("inspects before deleting clean worktrees, endSessions=%s", async (running) => {
    const result = { id: "c", ok: true, endedSessions: [], branch: { name: "topic", outcome: "kept" } };
    const invoke = vi.fn(async (channel: string) => channel === worktreeCleanupChannels.inspect ? { ...clean, running: { ...clean.running, sessions: running ? [{ id: "s" }] : [] } } : result);
    expect(await deleteCleanWorktree(invoke as never, target, "en", { s: "/wt" })).toEqual(result);
    expect(invoke.mock.calls.map(([channel]) => channel)).toEqual([worktreeCleanupChannels.inspect, worktreeCleanupChannels.remove]);
    expect(invoke).toHaveBeenLastCalledWith(worktreeCleanupChannels.remove, { id: "c", token: "token", hostId: "h", acknowledged: true, endSessions: running, deleteBranch: true, sessionCwds: { s: "/wt" } });
  });
  it.each([
    { label: "regenerable caches only", patch: { git: { ...clean.git, regenerable: { count: 2, samples: ["node_modules/", ".vite-cache/"] } } } },
    { label: "stopped chat in clean worktree", patch: { running: { ...clean.running, stoppedChats: 1 } } },
    { label: "already landed in main despite local unpushed count", patch: { git: { ...clean.git, unpushed: 1, landedIn: "main" } } },
  ])("silently deletes clean worktrees with $label", async ({ patch }) => {
    const result = { id: "c", ok: true, endedSessions: [] };
    const invoke = vi.fn(async (channel: string) => channel === worktreeCleanupChannels.inspect ? { ...clean, ...patch } : result);
    expect(await deleteCleanWorktree(invoke as never, target, "zh-CN")).toEqual(result);
    expect(invoke.mock.calls.map(([channel]) => channel)).toEqual([worktreeCleanupChannels.inspect, worktreeCleanupChannels.remove]);
  });
  it.each([
    { ...clean, flags: ["locked"] },
    { ...clean, git: { ...clean.git, changes: 1, clean: false, changeSamples: [{ xy: "??", path: "notes" }] }, flags: ["dirty-files"] },
    { ...clean, git: { ...clean.git, unpushed: 1 }, flags: ["unpushed-commits"] },
    { ...clean, git: { ...clean.git, checked: false }, flags: ["git-status-error"] },
    { ...clean, git: { ...clean.git, ignoredFiles: { count: 1, samples: [".env"], complete: true } } },
    { ...clean, flags: ["unknown-base"] },
    { ...clean, running: { ...clean.running, tmux: ["other"] }, flags: ["unmanaged-tmux"] },
  ])("requires explicit review for unsafe evidence %#", async (candidate) => {
    const invoke = vi.fn(async () => candidate);
    expect(await deleteCleanWorktree(invoke as never, target, "zh-CN")).toBeUndefined();
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it("falls back on inspection failures, stale evidence, remove failure or transport errors", async () => {
    for (const mode of ["inspect", "stale", "failed", "remove"]) {
      const invoke = vi.fn(async (channel: string) => {
        if (mode === "inspect" || mode === "remove" && channel === worktreeCleanupChannels.remove) throw new Error("offline");
        return channel === worktreeCleanupChannels.inspect ? clean : { id: "c", ok: false, stale: mode === "stale", endedSessions: [] };
      });
      expect(await deleteCleanWorktree(invoke as never, target, "en")).toBeUndefined();
    }
  });
});

it("returns an accepted deletion without asking for another review", async () => {
  const answer = { id: clean.id, accepted: true, operationId: "op" };
  const invoke = vi.fn(async (channel: string) => channel === worktreeCleanupChannels.inspect ? clean : answer);
  expect(await deleteCleanWorktree(invoke as never, target, "en")).toEqual(answer);
  expect(invoke).toHaveBeenCalledTimes(2);
});
