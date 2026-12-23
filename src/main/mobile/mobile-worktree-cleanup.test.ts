import { describe, expect, it, vi } from "vitest";
import type { AppSnapshot, HostSnapshot, SessionRecord } from "../../shared/contracts";
import type { WorktreeCleanupCandidate } from "../../shared/worktree-cleanup";
import { createMobileWorktreeCleanupHandlers, type MobileWorktreeCleanupDependencies } from "./mobile-worktree-cleanup";

const repo = "/projects/app";
const linked = "/worktrees/topic";
const orphan = "/bot-worktrees/orphan";

function host(id: string, sessions: SessionRecord[] = []): HostSnapshot {
  return {
    host: {
      id, displayName: id === "mac" ? "This Mac" : "Build host", address: id === "mac" ? "localhost" : "build.local",
      sshPort: 22, username: "developer", authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "",
    },
    runtimeState: "online",
    sessions,
  };
}

function session(id: string, cwd?: string, overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id, remoteSessionId: id, provider: "tmux", hostId: "mac", cwd, runtimeState: "working", ...overrides,
  };
}

function project(path = linked, overrides: Partial<WorktreeCleanupCandidate & { isMain: boolean; sizeBytes: number }> = {}) {
  const hostId = overrides.hostId ?? "mac";
  return {
    id: `${hostId}:${path}`, token: `token:${path}`, hostId, hostName: host(hostId).host.displayName,
    repo, repoName: "app", path, realPath: path, name: "topic", branch: "feature/topic", missing: false,
    git: {
      checked: true, clean: true, changes: 0, changeSamples: [], ahead: 0, behind: 0, unpushed: 0,
      ignoredFiles: null, submodules: false, nested: [],
    },
    running: { sessions: [], tmux: [], stoppedChats: 0 },
    flags: [], branchFate: "keep", fingerprint: "fingerprint", ...overrides,
  } satisfies WorktreeCleanupCandidate;
}

function fixture(projects = [project()], hosts = [host("mac"), host("build")]) {
  const snapshot: AppSnapshot = { hosts, language: "en", tasks: [], stages: [] };
  const scanProjectWorktrees = vi.fn<MobileWorktreeCleanupDependencies["scanProjectWorktrees"]>(async ({ hostId }) => ({
    hostId, hostName: host(hostId).host.displayName, scannedAt: Date.now(), state: "ok", repoErrors: [],
    candidates: projects.filter((row) => row.hostId === hostId),
  }));
  const scanOrphanWorktrees = vi.fn<NonNullable<MobileWorktreeCleanupDependencies["scanOrphanWorktrees"]>>().mockResolvedValue([]);
  const removeProjectWorktree = vi.fn<MobileWorktreeCleanupDependencies["removeProjectWorktree"]>(async ({ id }) =>
    ({ id, ok: true, endedSessions: [] }));
  const deps = { getSnapshot: () => snapshot, scanProjectWorktrees, scanOrphanWorktrees, removeProjectWorktree };
  return { ...deps, snapshot, handlers: createMobileWorktreeCleanupHandlers(deps) };
}

describe("mobile worktree cleanup scan", () => {
  it("returns the exact mobile fields, filters by host, and includes sizes on request", async () => {
    const row = project(linked, { sizeBytes: 4_096 });
    const f = fixture([row, project(linked, { hostId: "build" })]);
    const answer = await f.handlers.scan({ hostId: "mac", includeSizes: true });
    expect(new Date(answer.scannedAt).toISOString()).toBe(answer.scannedAt);
    expect(answer).toEqual({
      scannedAt: answer.scannedAt,
      worktrees: [{
        id: row.id, hostId: "mac", hostName: "This Mac", repoPath: repo, repoName: "app",
        path: linked, branch: "feature/topic", isMain: false, isOrphan: false,
        activeSessionCount: 0, dirtyCount: 0, unpushedCount: 0, sizeBytes: 4_096, safeToDelete: true,
      }],
    });
    expect(f.scanProjectWorktrees).toHaveBeenCalledExactlyOnceWith({ hostId: "mac", includeSizes: true, directories: [] });
    expect((await f.handlers.scan()).worktrees).toMatchObject([
      { hostId: "mac", sizeBytes: null },
      { hostId: "build", sizeBytes: null },
    ]);
  });

  it("merges orphans by host and path and preserves the strongest Git evidence", async () => {
    const f = fixture([project(), project(linked, { hostId: "build" })]);
    f.scanOrphanWorktrees.mockResolvedValue([
      { hostId: "mac", path: linked, branch: "other-branch", dirty: true },
      { hostId: "mac", path: orphan, repo, dirty: false, isMain: false, unpushedCount: 2, sizeBytes: 8_192 },
      { hostId: "unknown", path: "/elsewhere", dirty: false },
    ]);
    const { worktrees } = await f.handlers.scan({ includeSizes: true });
    expect(worktrees).toMatchObject([
      { hostId: "mac", path: linked, isOrphan: true, dirtyCount: 1, branch: "feature/topic", safeToDelete: false },
      { hostId: "mac", path: orphan, isOrphan: true, repoPath: repo, repoName: "app", branch: "",
        dirtyCount: 0, unpushedCount: 2, sizeBytes: 8_192, safeToDelete: false },
      { hostId: "build", path: linked, isOrphan: false, safeToDelete: true },
    ]);
    expect(f.scanProjectWorktrees).toHaveBeenCalledWith({ hostId: "mac", includeSizes: true, directories: [linked, orphan] });
    expect((await f.handlers.scan()).worktrees[1].id).toBe(worktrees[1].id);
  });

  it("uses live sessions and nested paths without double-counting service sessions", async () => {
    const running = { sessions: [{ id: "same", kind: "tmux" as const, name: "same" }], tmux: [], stoppedChats: 0 };
    const f = fixture([project(linked, { running, realPath: "/resolved/topic" })], [
      host("mac", [
        session("same", linked),
        session("nested", "/resolved/topic/packages/ui", { runtimeState: "idle" }),
        session("finished-turn", linked, { runtimeState: "completed" }),
        session("origin", undefined, { worktree: { repo, path: linked } }),
        session("prefix", `${linked}-copy`),
        session("unavailable", linked, { runtimeState: "unavailable" }),
        session("disconnected", linked, { runtimeState: "disconnected" }),
      ]),
      host("build", [session("remote", linked, { hostId: "build" })]),
    ]);
    expect((await f.handlers.scan()).worktrees).toMatchObject([
      { activeSessionCount: 4, safeToDelete: false, reason: expect.stringMatching(/active sessions/i) },
    ]);
  });

  it("scans with the optional orphan dependency omitted", async () => {
    const { getSnapshot, scanProjectWorktrees, removeProjectWorktree } = fixture();
    const handlers = createMobileWorktreeCleanupHandlers({ getSnapshot, scanProjectWorktrees, removeProjectWorktree });
    await expect(handlers.scan()).resolves.toMatchObject({ worktrees: [{ path: linked, isOrphan: false, safeToDelete: true }] });
    await expect(handlers.scan({ includeSizes: "true" })).rejects.toThrow(/invalid/i);
  });
});

describe("mobile worktree cleanup removal", () => {
  it("re-scans and refuses a worktree that disappeared after the phone's scan", async () => {
    const f = fixture();
    await f.handlers.scan({ hostId: "mac" });
    f.scanProjectWorktrees.mockImplementationOnce(async ({ hostId }) => ({
      hostId, hostName: "This Mac", scannedAt: Date.now(), state: "ok", repoErrors: [], candidates: [],
    }));
    expect(await f.handlers.remove({ items: [{ hostId: "mac", path: linked, force: true }] })).toEqual({
      deleted: [], failed: [{ path: linked, error: expect.stringMatching(/not verified/i) }],
    });
    expect(f.scanProjectWorktrees).toHaveBeenCalledTimes(2);
    expect(f.removeProjectWorktree).not.toHaveBeenCalled();
  });

  it("refuses relative, traversal, unregistered, and wrong-host paths before calling a remover", async () => {
    const f = fixture();
    const items = [
      { hostId: "mac", path: "worktrees/topic" },
      { hostId: "mac", path: "/worktrees/other/../topic" },
      { hostId: "mac", path: "/worktrees/unregistered", isOrphan: true, force: true },
      { hostId: "build", path: linked },
    ];
    expect(await f.handlers.remove({ items })).toEqual({
      deleted: [], failed: [
        { path: items[0].path, error: expect.stringMatching(/absolute path|absolute worktree path/i) },
        { path: items[1].path, error: expect.stringMatching(/directory traversal/i) },
        { path: items[2].path, error: expect.stringMatching(/not verified/i) },
        { path: items[3].path, error: expect.stringMatching(/not verified/i) },
      ],
    });
    expect(f.removeProjectWorktree).not.toHaveBeenCalled();
  });

  it("blocks the main checkout from either source even with force", async () => {
    const markedMain = "/another/checkout";
    const f = fixture([project(repo), project(markedMain, { isMain: true })]);
    f.scanOrphanWorktrees.mockResolvedValue([{ hostId: "mac", path: repo, repo, dirty: false }]);
    expect((await f.handlers.scan()).worktrees).toMatchObject([
      { path: repo, isMain: true, isOrphan: true, safeToDelete: false },
      { path: markedMain, isMain: true, isOrphan: false, safeToDelete: false },
    ]);
    const answer = await f.handlers.remove({ items: [repo, markedMain].map((path) => ({ hostId: "mac", path, force: true })) });
    expect(answer).toEqual({
      deleted: [], failed: [repo, markedMain].map((path) => ({ path, error: expect.stringMatching(/main worktree/i) })),
    });
    expect(f.removeProjectWorktree).not.toHaveBeenCalled();
  });

  it("blocks newly active project and orphan sessions even with force", async () => {
    const f = fixture();
    f.scanOrphanWorktrees.mockResolvedValue([{ hostId: "mac", path: orphan, dirty: false, isMain: false }]);
    const scanProject = f.scanProjectWorktrees.getMockImplementation()!;
    f.scanProjectWorktrees.mockImplementationOnce(async (input) => {
      const result = await scanProject(input);
      f.snapshot.hosts[0].sessions.push(session("new", `${linked}/src`), session("orphan-session", orphan));
      return result;
    });
    const answer = await f.handlers.remove({ items: [linked, orphan].map((path) => ({ hostId: "mac", path, force: true })) });
    expect(answer).toEqual({
      deleted: [], failed: [linked, orphan].map((path) => ({ path, error: expect.stringMatching(/active sessions/i) })),
    });
    expect(f.removeProjectWorktree).not.toHaveBeenCalled();
  });

  it("checks the snapshot again between items on the same host", async () => {
    const second = "/worktrees/second";
    const f = fixture([project(), project(second)]);
    f.removeProjectWorktree.mockImplementationOnce(async ({ id }) => {
      f.snapshot.hosts[0].sessions.push(session("new", second));
      return { id, ok: true, endedSessions: [] };
    });
    const answer = await f.handlers.remove({ items: [linked, second].map((path) => ({ hostId: "mac", path })) });
    expect(answer).toEqual({ deleted: [linked], failed: [{ path: second, error: expect.stringMatching(/active sessions/i) }] });
    expect(f.removeProjectWorktree).toHaveBeenCalledTimes(1);
  });

  it.each([
    { changes: 3, unpushed: 0, message: /uncommitted changes.*force/i },
    { changes: 0, unpushed: 2, message: /unpushed commits.*force/i },
  ])("requires force for a project with $changes changes and $unpushed unpushed commits", async ({ changes, unpushed, message }) => {
    const row = project(linked, { git: { ...project().git, clean: changes === 0, changes, unpushed } });
    const f = fixture([row]);
    const item = { hostId: "mac", path: linked };
    expect((await f.handlers.scan()).worktrees).toMatchObject([{ dirtyCount: changes, unpushedCount: unpushed, safeToDelete: false }]);
    expect(await f.handlers.remove({ items: [item, { ...item, force: "true" }] })).toEqual({
      deleted: [], failed: [{ path: linked, error: expect.stringMatching(message) }, { path: linked, error: expect.stringMatching(/invalid/i) }],
    });
    expect(f.removeProjectWorktree).not.toHaveBeenCalled();
    expect(await f.handlers.remove({ items: [{ ...item, force: true }] })).toEqual({ deleted: [linked], failed: [] });
    expect(f.removeProjectWorktree).toHaveBeenCalledExactlyOnceWith({
      id: row.id, token: row.token, hostId: "mac", acknowledged: true, endSessions: false, deleteBranch: false,
    });
  });

  it("runs orphans through the verified cleanup service and requires force for unpushed commits", async () => {
    const dirtyOrphan = "/bot-worktrees/dirty";
    const row = project(orphan, { git: { ...project().git, unpushed: 2 }, flags: ["unpushed-commits"] });
    const f = fixture([row]);
    f.scanOrphanWorktrees.mockResolvedValue([
      { hostId: "mac", path: orphan, repo, dirty: false },
      { hostId: "mac", path: dirtyOrphan, repo, dirty: true, isMain: false },
    ]);
    const answer = await f.handlers.remove({ items: [
      { hostId: "mac", path: orphan, isOrphan: false, force: true },
      { hostId: "mac", path: dirtyOrphan, force: true },
      { hostId: "mac", path: orphan },
      { hostId: "mac", path: orphan, force: true },
    ] });
    expect(answer).toEqual({
      deleted: [orphan], failed: [
        { path: orphan, error: expect.stringMatching(/orphan status changed/i) },
        { path: dirtyOrphan, error: expect.stringMatching(/uncommitted changes/i) },
        { path: orphan, error: expect.stringMatching(/unpushed commits.*force/i) },
      ],
    });
    expect(f.removeProjectWorktree).toHaveBeenCalledExactlyOnceWith({
      id: row.id, token: row.token, hostId: "mac", acknowledged: true, endSessions: false, deleteBranch: false,
    });
  });

  it("refuses unverified orphan-only rows and project candidates with native locks", async () => {
    const locked = project(linked, { flags: ["contains-worktree"] });
    const f = fixture([locked]);
    f.scanOrphanWorktrees.mockResolvedValue([{ hostId: "mac", path: orphan, dirty: false }]);
    const answer = await f.handlers.remove({ items: [orphan, linked].map((path) => ({ hostId: "mac", path, force: true })) });
    expect(answer).toEqual({
      deleted: [], failed: [
        { path: orphan, error: expect.stringMatching(/verified as a linked worktree/i) },
        { path: linked, error: expect.stringMatching(/locked/i) },
      ],
    });
    expect(f.removeProjectWorktree).not.toHaveBeenCalled();
  });

  it("refuses an orphan whose Git state and running sessions could not be verified", async () => {
    const f = fixture([]);
    f.scanOrphanWorktrees.mockResolvedValue([{ hostId: "mac", path: orphan, repo, dirty: false, isMain: false }]);
    expect((await f.handlers.scan()).worktrees).toMatchObject([{ path: orphan, isOrphan: true, safeToDelete: false, blocked: true }]);
    expect(await f.handlers.remove({ items: [{ hostId: "mac", path: orphan, isOrphan: true, force: true }] })).toEqual({
      deleted: [], failed: [{ path: orphan, error: expect.stringMatching(/could not be verified/i) }],
    });
    expect(f.removeProjectWorktree).not.toHaveBeenCalled();
  });

  it("refuses cached candidates from an offline scan", async () => {
    const f = fixture();
    f.scanProjectWorktrees.mockResolvedValue({
      hostId: "mac", hostName: "This Mac", scannedAt: Date.now(), state: "offline",
      error: "Host offline", repoErrors: [], candidates: [project()],
    });
    expect((await f.handlers.scan({ hostId: "mac" })).worktrees).toMatchObject([
      { path: linked, safeToDelete: false, reason: "Host offline" },
    ]);
    expect(await f.handlers.remove({ items: [{ hostId: "mac", path: linked, force: true }] })).toEqual({
      deleted: [], failed: [{ path: linked, error: "Host offline" }],
    });
    expect(f.removeProjectWorktree).not.toHaveBeenCalled();
  });

  it("deletes clean worktrees and reports backend errors and duplicate removals per item", async () => {
    const second = "/worktrees/second";
    const f = fixture([project(), project(second), project(orphan)]);
    f.scanOrphanWorktrees.mockResolvedValue([{ hostId: "mac", path: orphan, dirty: false, isMain: false }]);
    f.removeProjectWorktree.mockResolvedValueOnce({ id: project().id, ok: false, error: "Git status changed", endedSessions: [] });
    f.removeProjectWorktree.mockResolvedValueOnce({ id: project(second).id, ok: true, endedSessions: [] });
    f.removeProjectWorktree.mockResolvedValueOnce({ id: project(orphan).id, ok: false, error: "Orphan is now referenced", endedSessions: [] });
    const answer = await f.handlers.remove({ items: [linked, second, second, orphan].map((path) => ({ hostId: "mac", path })) });
    expect(answer).toEqual({
      deleted: [second],
      failed: [
        { path: linked, error: "Git status changed" },
        { path: second, error: expect.stringMatching(/not verified/i) },
        { path: orphan, error: "Orphan is now referenced" },
      ],
    });
    expect(f.removeProjectWorktree).toHaveBeenLastCalledWith({
      id: project(orphan).id, token: project(orphan).token, hostId: "mac", acknowledged: false, endSessions: false, deleteBranch: false,
    });
  });

  it("rejects batches larger than 50 before scanning or deleting", async () => {
    const f = fixture();
    const items = Array.from({ length: 51 }, () => ({ hostId: "mac", path: linked }));
    await expect(f.handlers.remove({ items })).rejects.toThrow(/at most 50/i);
    expect(f.scanProjectWorktrees).not.toHaveBeenCalled();
    expect(f.scanOrphanWorktrees).not.toHaveBeenCalled();
    expect(f.removeProjectWorktree).not.toHaveBeenCalled();
  });
});
