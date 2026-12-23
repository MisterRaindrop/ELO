import type { WorktreeCleanupCandidate, WorktreeCleanupHostScan } from "../../../shared/worktree-cleanup";

type Overrides = Partial<Omit<WorktreeCleanupCandidate, "git" | "running">> & {
  git?: Partial<WorktreeCleanupCandidate["git"]>;
  running?: Partial<WorktreeCleanupCandidate["running"]>;
};

/** A verified, clean, landed worktree with nothing running; tests override what they look at. */
export function candidate(name: string, extra: Overrides = {}): WorktreeCleanupCandidate {
  const { git, running, ...rest } = extra;
  return {
    id: `id-${name}`,
    token: `token-${name}`,
    hostId: "h1",
    hostName: "Dev box",
    repo: "/srv/app",
    repoName: "app",
    path: `/srv/wt/${name}`,
    realPath: `/srv/wt/${name}`,
    name,
    branch: `moshi/${name}`,
    head: "a".repeat(40),
    missing: false,
    lastActivityAt: Date.UTC(2026, 10, 1),
    branchFate: "delete",
    flags: [],
    fingerprint: `fp-${name}`,
    ...rest,
    git: {
      checked: true, clean: true, changes: 0, changeSamples: [], ahead: null, behind: null, unpushed: 0, landedIn: "main",
      ignoredFiles: { count: 0, samples: [], complete: true }, submodules: false, nested: [], ...git,
    },
    running: { sessions: [], tmux: [], stoppedChats: 0, ...running },
  };
}

export function hostScan(candidates: WorktreeCleanupCandidate[], extra: Partial<WorktreeCleanupHostScan> = {}): WorktreeCleanupHostScan {
  return { hostId: "h1", hostName: "Dev box", scannedAt: Date.UTC(2026, 10, 20), state: "ok", repoErrors: [], candidates, ...extra };
}
