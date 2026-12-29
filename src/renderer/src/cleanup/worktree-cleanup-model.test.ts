import { describe, expect, it } from "vitest";
import { isWorktreeCleanupBulkSelectable, needsWorktreeCleanupForce, needsWorktreeCleanupReview, worktreeCleanupFingerprint } from "../../../shared/worktree-cleanup";
import { candidate } from "./worktree-cleanup-fixtures";
import {
  branchLine,
  candidateFacts,
  defaultCleanupFilters,
  formatSize,
  gitState,
  hasActiveCleanupFilters,
  isNothingToLose,
  isSelectable,
  lossLines,
  matchesCleanupFilters,
  relativeTime,
  repoKey,
  scopeRepos,
  sortCleanupCandidates,
} from "./worktree-cleanup-model";

describe("worktree cleanup policy", () => {
  it("keeps locked rows out entirely, review rows out of 全选, and forces only what git would refuse", () => {
    const clean = candidate("clean");
    const dirty = candidate("dirty", { flags: ["dirty-files"], git: { clean: false, changes: 2 } });
    const ignored = candidate("ignored", { flags: ["ignored-files"] });
    const locked = candidate("locked", { flags: ["git-status-error"] });
    const withSession = candidate("busy", { running: { sessions: [{ id: "s", kind: "tmux", name: "work" }], tmux: [], stoppedChats: 0 } });
    const dismissed = candidate("dismissed", { flags: ["dismissed"] });
    expect([clean, dirty, ignored, locked, withSession, dismissed].map(isWorktreeCleanupBulkSelectable)).toEqual([true, false, false, false, true, false]);
    expect([clean, dirty, ignored, locked].map(isSelectable)).toEqual([true, true, true, false]);
    expect([clean, dirty, ignored].map(needsWorktreeCleanupReview)).toEqual([false, true, true]);
    // Ignored files never make git refuse; uncommitted changes and submodules do.
    expect([dirty, ignored, candidate("sub", { flags: ["submodules"] })].map(needsWorktreeCleanupForce)).toEqual([true, false, true]);
  });

  it("fingerprints the state an ignore covers, by day of activity", () => {
    const day = 24 * 60 * 60 * 1000;
    const base = { branch: "b", head: "h", clean: true as const, lastActivityAt: 10 * day + 5 };
    expect(worktreeCleanupFingerprint(base)).toBe(worktreeCleanupFingerprint({ ...base, lastActivityAt: 10 * day + 100 }));
    expect(worktreeCleanupFingerprint(base)).not.toBe(worktreeCleanupFingerprint({ ...base, lastActivityAt: 11 * day }));
    expect(worktreeCleanupFingerprint(base)).not.toBe(worktreeCleanupFingerprint({ ...base, clean: false }));
    expect(worktreeCleanupFingerprint({ ...base, clean: null })).toContain("unknown");
  });
});

describe("worktree cleanup browse model", () => {
  const rows = [
    candidate("clean"),
    candidate("dirty", { flags: ["dirty-files"], git: { clean: false, changes: 3 }, lastActivityAt: Date.UTC(2026, 9, 1) }),
    candidate("unpushed", { flags: ["unpushed-commits"], git: { unpushed: 2, landedIn: undefined }, hostId: "h2", hostName: "Build", repo: "/srv/api", repoName: "api" }),
    candidate("broken", { flags: ["git-status-error"], git: { checked: false, clean: null, unpushed: null, landedIn: undefined, ignoredFiles: null } }),
    candidate("busy", { running: { sessions: [{ id: "s", kind: "tmux", name: "work", agent: "claude", state: "working" }], tmux: [], stoppedChats: 0 }, lastActivityAt: Date.UTC(2026, 10, 19) }),
    candidate("ignored", { flags: ["dismissed"] }),
    candidate("gone", { missing: true, git: { checked: false, clean: null } }),
  ];

  it("orders git state as Orca does: unpushed beats unknown beats dirty", () => {
    expect(rows.map(gitState)).toEqual(["clean", "dirty", "unpushed", "unknown", "clean", "clean", "clean"]);
  });

  it("filters by text, host, repository, git, running sessions, safety, ignored and nothing left to lose", () => {
    const names = (filters: Partial<ReturnType<typeof defaultCleanupFilters>>) =>
      rows.filter((row) => matchesCleanupFilters(row, { ...defaultCleanupFilters(), ...filters })).map((row) => row.name);
    expect(names({})).toHaveLength(rows.length);
    expect(names({ query: "API" })).toEqual(["unpushed"]);
    expect(names({ query: "moshi/dirty" })).toEqual(["dirty"]);
    expect(names({ hostId: "h2" })).toEqual(["unpushed"]);
    expect(names({ repos: [repoKey(rows[2]!)] })).toEqual(["unpushed"]);
    expect(names({ git: ["dirty", "unknown"] })).toEqual(["dirty", "broken"]);
    expect(names({ running: "some" })).toEqual(["busy"]);
    expect(names({ safety: "safe" })).toEqual(["clean", "busy", "gone"]);
    expect(names({ safety: "review" })).toEqual(["dirty", "unpushed"]);
    expect(names({ safety: "locked" })).toEqual(["broken"]);
    expect(names({ dismissed: "only" })).toEqual(["ignored"]);
    expect(names({ dismissed: "exclude" })).not.toContain("ignored");
    expect(names({ nothingToLose: true })).toEqual(["clean", "ignored", "gone"]);
    expect(hasActiveCleanupFilters(defaultCleanupFilters())).toBe(false);
    expect(hasActiveCleanupFilters({ ...defaultCleanupFilters(), nothingToLose: true })).toBe(true);
  });

  it("sorts oldest activity first by default, and by size when asked", () => {
    expect(sortCleanupCandidates(rows, "activity-asc").map((row) => row.name).slice(0, 2)).toEqual(["dirty", "broken"]);
    expect(sortCleanupCandidates(rows, "activity-desc")[0]!.name).toBe("busy");
    expect(sortCleanupCandidates(rows, "size", { "id-gone": 10, "id-clean": 5_000 }).map((row) => row.name).slice(0, 2)).toEqual(["clean", "gone"]);
  });

  it("says nothing is left to lose only for a verified row with no risk, no session and no chat behind", () => {
    expect(isNothingToLose(rows[0]!)).toBe(true);
    expect(isNothingToLose(rows[3]!)).toBe(false);
    expect(isNothingToLose(rows[4]!)).toBe(false);
    expect(isNothingToLose(candidate("chat", { running: { sessions: [], tmux: [], stoppedChats: 1 } }))).toBe(false);
  });

  it("names each fact in Chinese and English, risks first", () => {
    const row = candidate("x", {
      flags: ["dirty-files", "ignored-files", "unmanaged-tmux"],
      git: { changes: 4, ignoredFiles: { count: 2, samples: [".env", "secrets/"], complete: true } },
      running: { sessions: [], tmux: ["theirs"], stoppedChats: 0 },
    });
    expect(candidateFacts(row, "zh-CN").map((fact) => [fact.label, fact.tone])).toEqual([
      ["未提交的更改：4", "review"],
      ["Git 忽略的文件：.env, secrets/", "review"],
      ["正在运行的终端进程（tmux：theirs）", "review"],
      ["已合入 main", "ready"],
    ]);
    expect(candidateFacts(candidate("clean"), "en").map((fact) => fact.label)).toEqual(["In main", "Nothing left to lose"]);
    expect(candidateFacts(rows[3]!, "zh-CN")[0]).toEqual({ label: "无法验证 Git 状态", tone: "danger" });
    expect(candidateFacts(rows[4]!, "zh-CN").map((fact) => fact.label)).toContain("会话：work（Claude 工作中）");
    expect(candidateFacts(candidate("u", { flags: ["unknown-base"], git: { landedIn: undefined, unpushed: null } }), "en")[0]!.label).toBe("Could not verify unpushed commits");
    expect(candidateFacts(candidate("partial", { flags: ["ignored-files"], git: { ignoredFiles: { count: 0, samples: [], complete: false } } }), "zh-CN")[0]!.label).toBe("未完整检查 Git 忽略的文件");
  });

  it("lists what a deletion loses, and what happens to the branch", () => {
    const row = candidate("x", {
      flags: ["dirty-files", "unpushed-commits", "ignored-files", "submodules", "unmanaged-tmux"],
      branchFate: "keep",
      git: { changes: 2, changeSamples: [{ xy: " M", path: "a.ts" }, { xy: "??", path: "b.ts" }], unpushed: 3, landedIn: undefined, ignoredFiles: { count: 1, samples: [".env"], complete: false }, submodules: true },
      running: { sessions: [], tmux: ["theirs"], stoppedChats: 1 },
    });
    expect(lossLines(row, "zh-CN")).toEqual([
      "2 个未提交的更改会丢失：a.ts, b.ts",
      "1 个 Git 忽略的本地文件只在这里：.env",
      "Git 忽略的文件没能完整检查，可能还有更多",
      "3 个提交不在任何远程上（分支会保留，提交不会丢）",
      "含子模块：子模块里没推送的内容会一起删除",
      "tmux 会话 theirs 有窗格在这里，ELO 不会结束它；目录删除后，里面的程序会失去工作目录",
      "1 个已停止的聊天会从 ELO 一并移除",
    ]);
    expect(lossLines(candidate("deps", { git: { regenerable: { count: 3, samples: ["node_modules/", ".venv/"] } } }), "zh-CN"))
      .toEqual(["可重新生成的依赖和缓存目录不做比较，会一起删除：node_modules/, .venv/ …"]);
    expect(isSelectable(candidate("t", { flags: ["tmux-unknown"] }))).toBe(false);
    expect(isSelectable(candidate("big", { flags: ["too-many-files"] }))).toBe(false);
    expect(branchLine(row, true, "zh-CN")).toBe("分支 moshi/x 会保留（有提交不在主分支或远程上）");
    expect(branchLine(candidate("y"), true, "zh-CN")).toBe("分支 moshi/y 会一起删除（已合入 main）");
    expect(branchLine(candidate("z", { git: { landedIn: undefined } }), true, "en")).toBe("Branch moshi/z is deleted too (every commit is on a remote)");
    expect(branchLine(candidate("y"), false, "zh-CN")).toBe("分支 moshi/y 会保留");
    expect(branchLine(candidate("d", { branch: undefined, branchFate: "none" }), true, "zh-CN")).toBeUndefined();
  });

  it("finds the repository a project directory is in", () => {
    expect(scopeRepos(rows, { hostId: "h1", directory: "/srv/app/src" })).toEqual([repoKey(rows[0]!)]);
    expect(scopeRepos(rows, { hostId: "h1", directory: "/srv/wt/dirty/" })).toEqual([repoKey(rows[1]!)]);
    expect(scopeRepos(rows, { hostId: "h2", directory: "/srv/app" })).toEqual([]);
    expect(scopeRepos(rows, { hostId: "h1" })).toEqual([]);
  });

  it("formats times and sizes as Orca's rows do", () => {
    const now = Date.UTC(2026, 10, 20, 12);
    expect(relativeTime(undefined, now, "zh-CN")).toBe("从未");
    expect(relativeTime(now - 30_000, now, "zh-CN")).toBe("刚刚");
    expect(relativeTime(now - 5 * 60_000, now, "zh-CN")).toBe("5 分钟前");
    expect(relativeTime(now - 3 * 3_600_000, now, "en")).toBe("3h ago");
    expect(relativeTime(now - 4 * 86_400_000, now, "zh-CN")).toBe("4 天前");
    expect(formatSize(null)).toBe("—");
    expect(formatSize(512)).toBe("512 B");
    expect(formatSize(1536)).toBe("1.5 KB");
    expect(formatSize(5 * 1024 ** 3)).toBe("5.0 GB");
    expect(formatSize(300 * 1024 ** 2)).toBe("300 MB");
  });
});
