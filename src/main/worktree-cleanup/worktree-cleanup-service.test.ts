import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, vi } from "vitest";
import type { AppSnapshot, HostRecord, HostRuntimeState, SessionRecord } from "../../shared/contracts";
import type { StructuredChatSummary } from "../../shared/structured-chat";
import { isWorktreeCleanupBulkSelectable, worktreeCleanupChannels, type WorktreeCleanupCandidate, type WorktreeCleanupHostScan, type WorktreeCleanupRemoveResult } from "../../shared/worktree-cleanup";
import { setWorktreeTimingSink, type WorktreeTiming } from "../health/worktree-timing";
import { RemoteCommandError, type RemoteCommandOptions, type RemoteCommandRunner } from "../remote";
import { cleanupTest as it, runPython, type CleanupFixture } from "./worktree-cleanup-fixture";
import { worktreeCleanupScript } from "./worktree-cleanup-script";
import { WorktreeCleanupService, type WorktreeCleanupServiceOptions } from "./worktree-cleanup-service";
import { WorktreeCleanupStore } from "./worktree-cleanup-store";

const host = (extra: Partial<HostRecord> = {}): HostRecord => ({
  id: "h1", displayName: "Dev box", address: "10.0.0.5", sshPort: 22, username: "dev", authKind: "ssh-agent",
  preferredTransport: "ssh", createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z", ...extra,
});

const session = (id: string, extra: Partial<SessionRecord> = {}): SessionRecord => ({
  id, provider: "tmux", hostId: "h1", remoteSessionId: id, runtimeState: "idle", ...extra,
});

/** The real script on "the host": python3 in the fixture's home, with an optional fake tmux first on PATH. */
function pythonRunner(fixture: CleanupFixture, tmuxBin?: string): RemoteCommandRunner & { requests: Array<Record<string, unknown>> } {
  const requests: Array<Record<string, unknown>> = [];
  return {
    requests,
    run: vi.fn(async (_host: HostRecord, argv: readonly string[], options: RemoteCommandOptions = {}) => {
      expect(argv).toEqual(["python3", "-I", "-B", "-c", worktreeCleanupScript]);
      requests.push(JSON.parse(options.stdin ?? "{}"));
      const result = await runPython(argv.slice(1), options.stdin, fixture.home, {
        ...fixture.env, PATH: tmuxBin ? `${tmuxBin}:${fixture.env.PATH}` : fixture.env.PATH,
      }).catch((error: NodeJS.ErrnoException) => {
        throw new RemoteCommandError("The remote SSH command failed", typeof error.code === "number" ? error.code : undefined);
      });
      return { stdout: result.stdout, stderr: result.stderr, exitCode: 0 };
    }),
  };
}

interface Harness {
  service: WorktreeCleanupService;
  snapshot: AppSnapshot;
  record: HostRecord;
  chats: StructuredChatSummary[];
  runner: ReturnType<typeof pythonRunner>;
}

function harness(fixture: CleanupFixture, options: { runner?: ReturnType<typeof pythonRunner>; state?: HostRuntimeState; sessions?: SessionRecord[] } & Partial<WorktreeCleanupServiceOptions> = {}): Harness {
  const record = host();
  const snapshot: AppSnapshot = { tasks: [], stages: [], language: "zh-CN", hosts: [{ host: record, runtimeState: options.state ?? "online", sessions: options.sessions ?? [] }] };
  const chats: StructuredChatSummary[] = [];
  const runner = options.runner ?? pythonRunner(fixture);
  const value: Harness = {
    snapshot, record, chats, runner,
    service: new WorktreeCleanupService({
      store: new WorktreeCleanupStore({ dataDirectory: join(fixture.root, "data") }),
      runner,
      host: async (hostId) => hostId === value.record.id ? value.record : undefined,
      snapshot: () => value.snapshot,
      chats: async () => value.chats,
      isLocal: () => false,
      seedRoots: [],
      ...options,
    }),
  };
  return value;
}

const row = (scan: WorktreeCleanupHostScan, name: string): WorktreeCleanupCandidate => {
  const found = scan.candidates.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`no ${name}`);
  return found;
};

const actions = () => ({
  endSession: vi.fn(async () => undefined),
  closeChat: vi.fn(async () => undefined),
  forgetChat: vi.fn(async () => undefined),
});

describe.concurrent("WorktreeCleanupService scan", () => {
  it("turns each piece of evidence into the flag Orca would show, and offers only verified rows to 全选", async ({ fixture, repository: { repo } }) => {
    const { service } = harness(fixture);
    const scan = await service.scan({ hostId: "h1", directories: [repo] });
    expect(scan.state).toBe("ok");
    expect(scan.candidates.map((candidate) => candidate.path)).not.toContain(repo);
    expect(row(scan, "wt-merged")).toMatchObject({ flags: [], branch: "merged", repoName: "repo", repo, branchFate: "delete", missing: false, git: { landedIn: "main", clean: true, unpushed: 0 } });
    expect(isWorktreeCleanupBulkSelectable(row(scan, "wt-merged"))).toBe(true);
    expect(row(scan, "wt-dirty").flags).toEqual(["dirty-files"]);
    expect(row(scan, "wt-dirty").git.changeSamples).toEqual([{ xy: " M", path: "a.txt" }, { xy: "??", path: "new.txt" }]);
    expect(row(scan, "wt-unpushed")).toMatchObject({ flags: ["unpushed-commits"], branchFate: "keep", git: { unpushed: 1 } });
    expect(row(scan, "wt-ignored")).toMatchObject({ flags: ["ignored-files"], git: { ignoredFiles: { count: 2, samples: [".env", "debug.log"], complete: true } } });
    expect(row(scan, "wt-detached").flags).toEqual(["detached-commits", "unpushed-commits"]);
    expect(row(scan, "wt-locked")).toMatchObject({ flags: ["locked"], lockedReason: "keep me" });
    expect(row(scan, "wt-gone")).toMatchObject({ flags: [], missing: true, branchFate: "delete" });
    expect(row(scan, "wt-outer").flags).toEqual(expect.arrayContaining(["contains-worktree"]));
    expect(row(scan, "wt-sub").flags).toEqual(["submodules"]);
    for (const name of ["wt-dirty", "wt-unpushed", "wt-ignored", "wt-detached", "wt-locked", "wt-outer", "wt-sub"]) {
      expect(isWorktreeCleanupBulkSelectable(row(scan, name))).toBe(false);
    }
  });

  it("finds the repositories through the sidebar's directories and the sessions' and chats' directories", async ({ fixture, repository: { repo, wt } }) => {
    const h = harness(fixture, { sidebarDirectories: async () => [{ hostId: "other", path: "/elsewhere" }] });
    expect((await h.service.scan({ hostId: "h1" })).candidates).toEqual([]);
    h.snapshot.hosts[0]!.sessions = [session("s1", { cwd: join(wt("wt-merged"), "deep") })];
    expect((await h.service.scan({ hostId: "h1" })).candidates.length).toBeGreaterThan(5);
    h.snapshot.hosts[0]!.sessions = [];
    h.chats.push({ id: "c1", hostId: "h1", cwd: repo, agent: "claude", title: "t", createdAt: "2026-11-01T00:00:00Z", status: "stopped" });
    expect((await h.service.scan({ hostId: "h1" })).candidates.length).toBeGreaterThan(5);
  });

  it("names the Moshi sessions and chats working in each worktree, and tmux sessions Moshi does not manage", async ({ fixture, repository: { repo, wt } }) => {
    const bin = fixture.fakeTmux([
      { session: "work", pane: "%1", path: wt("wt-merged") },
      { session: "theirs", pane: "%2", path: wt("wt-merged") },
      { session: "pinned", pane: "%3", path: wt("wt-unpushed") },
    ]);
    const h = harness(fixture, {
      runner: pythonRunner(fixture, bin),
      sessions: [
        session("work", { cwd: wt("wt-merged"), agentType: "claude", hookState: { paneId: "%1", state: "working", seq: 1 } }),
        session("pane-target", { tmuxPane: "%3", remoteSessionId: "pinned", displayName: "Pinned" }),
        session("daemon", { provider: "moshi", tmuxPane: "t1" }),
        session("shell", { provider: "shell", displayName: "zsh" }),
        session("cc", { provider: "ccmux", cwd: wt("wt-sub") }),
      ],
      sessionDirectories: () => ({ daemon: join(wt("wt-dirty"), "src"), "pane-target": wt("wt-unpushed") }),
    });
    h.chats.push(
      { id: "c-run", hostId: "h1", cwd: wt("wt-ignored"), agent: "codex", title: "Fix", createdAt: "2026-11-01T00:00:00Z", status: "working" },
      { id: "c-old", hostId: "h1", cwd: wt("wt-merged"), agent: "claude", title: "Old", createdAt: "2026-11-01T00:00:00Z", status: "stopped" },
    );
    const scan = await h.service.scan({ hostId: "h1", directories: [repo], sessionCwds: { shell: join(wt("wt-detached"), "x") } });
    expect(row(scan, "wt-merged").running).toEqual({
      sessions: [{ id: "work", kind: "tmux", name: "work", agent: "claude", state: "working" }],
      tmux: ["theirs"],
      stoppedChats: 1,
    });
    expect(row(scan, "wt-merged").flags).toEqual(["unmanaged-tmux"]);
    // A pane id target resolves to its tmux session, so that session's pane is Moshi's, not someone else's.
    expect(row(scan, "wt-unpushed").running).toEqual({ sessions: [{ id: "pane-target", kind: "tmux", name: "Pinned" }], tmux: [], stoppedChats: 0 });
    expect(row(scan, "wt-dirty").running.sessions).toEqual([{ id: "daemon", kind: "daemon", name: "daemon" }]);
    expect(row(scan, "wt-detached").running.sessions).toEqual([{ id: "shell", kind: "shell", name: "zsh" }]);
    expect(row(scan, "wt-ignored").running.sessions).toEqual([{ id: "c-run", kind: "chat", name: "Fix", agent: "codex", state: "working" }]);
    // ccmux is not Moshi's to end: listed, and the row needs the user's own tick.
    expect(row(scan, "wt-sub").running).toMatchObject({ sessions: [], tmux: ["cc (ccmux)"] });
    expect(row(scan, "wt-sub").flags).toEqual(["submodules", "unmanaged-tmux"]);
    // A row whose only extra is a Moshi session stays in 全选 (its end is confirmed in its own step).
    expect(isWorktreeCleanupBulkSelectable(row(scan, "wt-unpushed"))).toBe(false);
    expect(h.runner.requests[0]).toMatchObject({ op: "scan", tmux: true });
  });

  it("locks Bot worktrees a conversation still uses on this Mac, and all of them when the Bot's list cannot be read", async ({ fixture, repository: { repo } }) => {
    const botRoot = join(fixture.root, "bot-worktrees");
    mkdirSync(botRoot);
    await fixture.git(repo, "worktree", "add", "-q", "-b", "moshi/used", join(botRoot, "repo-used"));
    await fixture.git(repo, "worktree", "add", "-q", "-b", "moshi/free", join(botRoot, "repo-free"));
    let unreferenced: () => Promise<readonly string[]> = async () => [join(botRoot, "repo-free")];
    const h = harness(fixture, { isLocal: () => true, botWorktrees: { root: botRoot, unreferenced: () => unreferenced() } });
    let scan = await h.service.scan({ hostId: "h1", directories: [repo] });
    expect(row(scan, "repo-used").flags).toEqual(["bot-in-use"]);
    expect(row(scan, "repo-free").flags).toEqual([]);
    unreferenced = async () => { throw new Error("no core"); };
    scan = await h.service.scan({ hostId: "h1", directories: [repo] });
    expect(row(scan, "repo-free").flags).toEqual(["bot-in-use"]);
    expect(row(scan, "wt-merged").flags).toEqual([]);
  });

  it("locks Bot-referenced worktrees outside botRoot (including subdirectory references) in both scan and remove preflight", async ({ fixture, repository: { repo, wt } }) => {
    const botRoot = join(fixture.root, "bot-worktrees");
    mkdirSync(botRoot);
    const sub = join(wt("wt-merged"), "packages", "app");
    mkdirSync(sub, { recursive: true });
    let referenced: () => Promise<readonly string[]> = async () => [];
    const h = harness(fixture, {
      isLocal: () => true,
      botWorktrees: {
        root: botRoot,
        unreferenced: async () => [],
        referenced: () => referenced(),
      },
    });
    // Initially unreferenced: scan succeeds without bot-in-use.
    let scan = await h.service.scan({ hostId: "h1", directories: [repo] });
    const target = row(scan, "wt-merged");
    expect(target.flags).toEqual([]);

    // Before removal, a Bot conversation binds a subdirectory inside wt-merged: remove preflight refuses.
    referenced = async () => [sub];
    const removed = await h.service.remove({ id: target.id, token: target.token }, { endSession: async () => {}, closeChat: async () => {} });
    expect(removed.ok).toBe(false);
    expect(existsSync(wt("wt-merged"))).toBe(true);

    // Fresh scan also marks it bot-in-use.
    scan = await h.service.scan({ hostId: "h1", directories: [repo] });
    expect(row(scan, "wt-merged").flags).toEqual(["bot-in-use"]);
  });

  it("aborts removal when a Bot conversation binds the worktree while sessions are being ended", async ({ fixture, repository: { repo, wt } }) => {
    const botRoot = join(fixture.root, "bot-worktrees");
    mkdirSync(botRoot);
    let referenced: () => Promise<readonly string[]> = async () => [];
    const h = harness(fixture, {
      isLocal: () => true,
      sessions: [session("s1", { cwd: wt("wt-merged"), provider: "moshi" })],
      botWorktrees: {
        root: botRoot,
        unreferenced: async () => [],
        referenced: () => referenced(),
      },
    });
    const scan = await h.service.scan({ hostId: "h1", directories: [repo] });
    const target = row(scan, "wt-merged");
    expect(target.flags).toEqual([]);
    expect(target.running.sessions).toHaveLength(1);

    // Preflight succeeds; while endSession (or post-end orphan scan) runs, a Bot binds wt-merged. Post-end re-check must abort removal.
    let unreferencedCalls = 0;
    const h2 = harness(fixture, {
      isLocal: () => true,
      sessions: [session("s1", { cwd: wt("wt-merged"), provider: "moshi" })],
      botWorktrees: {
        root: botRoot,
        unreferenced: async () => {
          unreferencedCalls += 1;
          // 1st call: initial scan; 2nd call: preflight; 3rd call: post-end guard.
          // Simulate a Bot binding wt-merged while the 3rd (post-end) orphan scan is awaiting I/O.
          if (unreferencedCalls === 3) {
            await new Promise((resolve) => setTimeout(resolve, 10));
            referenced = async () => [wt("wt-merged")];
          }
          return [];
        },
        referenced: () => referenced(),
      },
    });
    const scan2 = await h2.service.scan({ hostId: "h1", directories: [repo] });
    const target2 = row(scan2, "wt-merged");
    const removed = await h2.service.remove(
      { id: target2.id, token: target2.token, endSessions: true },
      { endSession: async () => {}, closeChat: async () => {} },
    );
    expect(removed).toMatchObject({ ok: false, stale: true, endedSessions: ["s1"] });
    expect(existsSync(wt("wt-merged"))).toBe(true);
  });

  it("keeps an ignored row out of 全选 until the worktree changes, and brings it back on 取消忽略", async ({ fixture, repository: { repo, wt } }) => {
    const { service } = harness(fixture);
    let scan = await service.scan({ hostId: "h1", directories: [repo] });
    const ignored = await service.ignore({ id: row(scan, "wt-merged").id });
    expect(ignored.flags).toEqual(["dismissed"]);
    expect(isWorktreeCleanupBulkSelectable(ignored)).toBe(false);
    scan = await service.scan({ hostId: "h1", directories: [repo] });
    expect(row(scan, "wt-merged").flags).toEqual(["dismissed"]);
    expect(await service.ignored()).toEqual([expect.objectContaining({ hostId: "h1", hostName: "Dev box", path: wt("wt-merged") })]);
    expect(await service.restore({ hostId: "h1", path: wt("wt-merged") })).toEqual([]);
    scan = await service.scan({ hostId: "h1", directories: [repo] });
    expect(row(scan, "wt-merged").flags).toEqual([]);
    // A new commit is a new state: the old ignore no longer matches.
    await service.ignore({ id: row(scan, "wt-merged").id });
    fixture.write(join(wt("wt-merged"), "n.txt"), "n\n");
    await fixture.git(wt("wt-merged"), "add", "n.txt");
    await fixture.git(wt("wt-merged"), "commit", "-qm", "n");
    scan = await service.scan({ hostId: "h1", directories: [repo] });
    expect(row(scan, "wt-merged").flags).not.toContain("dismissed");
  });

  it("does not try a host that is not connected, and shows what an earlier scan found there as locked", async ({ fixture, repository: { repo } }) => {
    const h = harness(fixture);
    const first = await h.service.scan({ hostId: "h1", directories: [repo] });
    h.snapshot.hosts[0]!.runtimeState = "disconnected";
    const calls = vi.mocked(h.runner.run).mock.calls.length;
    const offline = await h.service.scan({ hostId: "h1", directories: [repo] });
    expect(vi.mocked(h.runner.run).mock.calls.length).toBe(calls);
    expect(offline).toMatchObject({ state: "offline", error: "主机未连接，没有检查它的 worktree" });
    expect(offline.candidates).toHaveLength(first.candidates.length);
    expect(offline.candidates.every((candidate) => candidate.flags.includes("host-offline"))).toBe(true);
  });

  it("locks a row whose files a confirmation cannot cover, and names the regenerable directories that go with it", async ({ fixture }) => {
    const answer = {
      v: 1, ok: true, truncated: false, tmux: [], probes: {},
      repos: [{ common: "/srv/app/.git", main: "/srv/app" }],
      worktrees: [{
        common: "/srv/app/.git", path: "/srv/wt/big", real: "/srv/wt/big", utf8: true, head: "a".repeat(40), branch: "big", detached: false,
        missing: false, nested: [], protected: false, status: { ok: true, changes: 300000, samples: [], digest: "d", covered: false },
        ahead: null, behind: null, landed: "main", unpushed: 0, submodules: false, branchSafe: true,
        ignored: { count: 0, samples: [], complete: true, digest: "i", covered: true, regenerable: ["node_modules/", ".venv/"], regenerableCount: 2 },
      }],
    };
    const stub = { requests: [], run: vi.fn(async () => ({ stdout: `banner\n${JSON.stringify(answer)}\n`, stderr: "", exitCode: 0 })) };
    const { service } = harness(fixture, { runner: stub as never });
    const big = (await service.scan({ hostId: "h1", directories: ["/srv/app"] })).candidates[0]!;
    expect(big.flags).toEqual(["dirty-files", "too-many-files"]);
    expect(big.git.regenerable).toEqual({ count: 2, samples: ["node_modules/", ".venv/"] });
    expect(await service.remove({ id: big.id, token: big.token, acknowledged: true, endSessions: true, deleteBranch: true }, actions())).toMatchObject({ ok: false, error: "这个 worktree 不能从这里删除" });
    expect(stub.run).toHaveBeenCalledTimes(1);
  });

  it("says in plain Chinese why a host could not be scanned", async ({ fixture }) => {
    const failing = { requests: [], run: vi.fn(async () => { throw new RemoteCommandError("sh: python3: command not found", 127); }) };
    const { service } = harness(fixture, { runner: failing as never });
    expect(await service.scan({ hostId: "h1", directories: ["/srv/app"] })).toMatchObject({ state: "error", error: "主机上没有 python3，无法检查 worktree", candidates: [] });
    await expect(service.scan({ hostId: "nope" })).rejects.toThrow("这台主机已从 Moshi 中删除");
  });

  it("reuses a fresh cached scan when maxAgeMs is supplied, and rescans once expired or forced", async ({ fixture, repository: { repo } }) => {
    let clock = 1_000_000;
    const h = harness(fixture, { now: () => clock });
    const first = await h.service.scan({ hostId: "h1", directories: [repo], maxAgeMs: 300_000 });
    expect(vi.mocked(h.runner.run)).toHaveBeenCalledTimes(1);
    clock += 60_000;
    const cached = await h.service.scan({ hostId: "h1", directories: [repo], maxAgeMs: 300_000 });
    expect(vi.mocked(h.runner.run)).toHaveBeenCalledTimes(1);
    expect(cached).toBe(first);
    // Forced scan (no maxAgeMs) runs fresh even within TTL.
    await h.service.scan({ hostId: "h1", directories: [repo] });
    expect(vi.mocked(h.runner.run)).toHaveBeenCalledTimes(2);
    // After TTL expires, maxAgeMs triggers a fresh scan.
    clock += 300_001;
    await h.service.scan({ hostId: "h1", directories: [repo], maxAgeMs: 300_000 });
    expect(vi.mocked(h.runner.run)).toHaveBeenCalledTimes(3);
    // Editing host connection details (address/user/port) invalidates TTL cache immediately.
    h.record = { ...h.record, address: "10.0.0.99" };
    await h.service.scan({ hostId: "h1", directories: [repo], maxAgeMs: 300_000 });
    expect(vi.mocked(h.runner.run)).toHaveBeenCalledTimes(4);
  });
});

describe.concurrent("WorktreeCleanupService remove", () => {
  it("removes a confirmed row, deletes its merged branch, and forgets the row", async ({ fixture, repository: { repo, wt } }) => {
    const { service, runner } = harness(fixture);
    const scan = await service.scan({ hostId: "h1", directories: [repo] });
    const merged = row(scan, "wt-merged");
    const result = await service.remove({ id: merged.id, token: merged.token, acknowledged: false, endSessions: false, deleteBranch: true }, actions());
    expect(result).toEqual({ id: merged.id, ok: true, endedSessions: [], branch: { name: "merged", outcome: "deleted" } });
    expect(existsSync(wt("wt-merged"))).toBe(false);
    expect(runner.requests.at(-1)).toMatchObject({ op: "remove", force: false, tmux: true, path: wt("wt-merged") });
    // The same row cannot be deleted twice from the old scan.
    expect(await service.remove({ id: merged.id, token: merged.token, acknowledged: true, endSessions: true, deleteBranch: true }, actions())).toMatchObject({ ok: false, stale: true });
  });

  it("refuses a row from an older scan, one with review facts the user did not confirm, and a locked one", async ({ fixture, repository: { repo, wt } }) => {
    const { service } = harness(fixture);
    const first = await service.scan({ hostId: "h1", directories: [repo] });
    const second = await service.scan({ hostId: "h1", directories: [repo] });
    const old = row(first, "wt-merged");
    expect(await service.remove({ id: old.id, token: old.token, acknowledged: true, endSessions: true, deleteBranch: true }, actions())).toMatchObject({ ok: false, stale: true, error: "这个 worktree 的信息已过期，请刷新后再删除" });
    const dirty = row(second, "wt-dirty");
    expect(await service.remove({ id: dirty.id, token: dirty.token, acknowledged: false, endSessions: true, deleteBranch: true }, actions())).toMatchObject({ ok: false, error: "请先确认这个 worktree 会丢失的内容，再删除" });
    const locked = row(second, "wt-locked");
    expect(await service.remove({ id: locked.id, token: locked.token, acknowledged: true, endSessions: true, deleteBranch: true }, actions())).toMatchObject({ ok: false, error: "这个 worktree 不能从这里删除" });
    expect(existsSync(wt("wt-dirty"))).toBe(true);
    // Confirmed, the dirty row goes with --force; its branch is in main, so it goes too.
    expect(await service.remove({ id: dirty.id, token: dirty.token, acknowledged: true, endSessions: false, deleteBranch: true }, actions())).toMatchObject({ ok: true, branch: { outcome: "deleted" } });
    expect(existsSync(wt("wt-dirty"))).toBe(false);
  });

  it("asks before dropping the record of a missing worktree that holds a submodule's repository", async ({ fixture, repository: { repo, wt } }) => {
    renameSync(wt("wt-sub"), join(fixture.root, "moved-away"));
    const h = harness(fixture);
    const missing = row(await h.service.scan({ hostId: "h1", directories: [repo] }), "wt-sub");
    expect(missing).toMatchObject({ missing: true, flags: ["submodules"] });
    const remove = (acknowledged: boolean) => h.service.remove({ id: missing.id, token: missing.token, acknowledged, endSessions: false, deleteBranch: false }, actions());
    expect(await remove(false)).toMatchObject({ ok: false, error: "请先确认这个 worktree 会丢失的内容，再删除" });
    expect(await remove(true)).toMatchObject({ ok: true });
  });

  it("times each stage of a removal, also one the host refuses, and names no path", async ({ fixture, repository: { repo } }) => {
    const h = harness(fixture);
    const timings: WorktreeTiming[] = [];
    setWorktreeTimingSink((timing, timed) => { if (timed === h.record) timings.push(timing); });
    const scan = await h.service.scan({ hostId: "h1", directories: [repo] });
    const merged = row(scan, "wt-merged");
    await h.service.remove({ id: merged.id, token: merged.token, acknowledged: false, endSessions: false, deleteBranch: true }, actions());
    const gone = row(scan, "wt-gone");
    await fixture.git(repo, "worktree", "lock", gone.path);
    await h.service.remove({ id: gone.id, token: gone.token, acknowledged: true, endSessions: false, deleteBranch: true }, actions());
    expect(timings).toMatchObject([
      { operation: "remove", source: "cleanup", ok: true, detail: { missing: false, force: false, gitRemoveMs: expect.any(Number), nestedMs: expect.any(Number) } },
      { operation: "remove", source: "cleanup", ok: false, detail: { missing: true } },
    ]);
    expect(Object.keys(timings[0]!.stagesMs)).toEqual(["preflight", "endSessions", "remove", "forgetChats"]);
    expect(Object.keys(timings[1]!.stagesMs)).toEqual(["preflight"]);
    expect(JSON.stringify(timings)).not.toContain(fixture.root);
  });

  it("ends the Moshi sessions and chats in a worktree only with consent, then removes it", async ({ fixture, repository: { repo, wt } }) => {
    const h = harness(fixture, { sessions: [
      session("work", { cwd: wt("wt-merged") }),
      session("pkg", { provider: "moshi", cwd: join(wt("wt-merged"), "src", "pkg") }),
      session("shell", { provider: "shell" }),
      session("found", { provider: "moshi" }),
      session("outside", { cwd: `${wt("wt-merged")}2/pkg` }),
    ], sessionDirectories: () => ({ found: join(wt("wt-merged"), "docs") }) });
    h.snapshot.hosts.push({ host: host({ id: "h2", address: "other.example.test" }), runtimeState: "online", sessions: [session("remote", { hostId: "h2", cwd: join(wt("wt-merged"), "src") })] });
    h.chats.push(
      { id: "c-run", hostId: "h1", cwd: join(wt("wt-merged"), "src"), agent: "codex", title: "Fix", createdAt: "2026-11-01T00:00:00Z", status: "idle" },
      { id: "c-stopped", hostId: "h1", cwd: wt("wt-merged"), agent: "claude", title: "Old", createdAt: "2026-11-01T00:00:00Z", status: "stopped" },
    );
    const sessionCwds = { shell: join(wt("wt-merged"), "lib") };
    const merged = row(await h.service.scan({ hostId: "h1", directories: [repo], sessionCwds }), "wt-merged");
    expect(merged.running.sessions.map((item) => item.id)).toEqual(["work", "pkg", "shell", "found", "c-run"]);
    expect(merged.running.stoppedChats).toBe(1);
    const act = actions();
    expect(await h.service.remove({ id: merged.id, token: merged.token, acknowledged: false, endSessions: false, deleteBranch: false }, act)).toMatchObject({ ok: false, error: "需要先同意结束在这个 worktree 里的会话" });
    expect(act.endSession).not.toHaveBeenCalled();
    expect(act.forgetChat).not.toHaveBeenCalled();
    act.endSession.mockImplementation(async () => { h.snapshot.hosts[0]!.sessions = []; });
    const result = await h.service.remove({ id: merged.id, token: merged.token, acknowledged: false, endSessions: true, deleteBranch: false, sessionCwds }, act);
    expect(result).toMatchObject({ ok: true, endedSessions: ["work", "pkg", "shell", "found", "c-run"], removedChats: ["c-run", "c-stopped"], branch: { outcome: "kept", reason: "option" } });
    expect(act.endSession.mock.calls).toEqual([["work"], ["pkg"], ["shell"], ["found"]]);
    expect(act.closeChat).toHaveBeenCalledWith("c-run");
    expect(act.forgetChat.mock.calls).toEqual([["c-run"], ["c-stopped"]]);
    expect(existsSync(wt("wt-merged"))).toBe(false);
  });

  it("keeps a detached checkout whose last branch goes between the final look and the removal", async ({ fixture, repository: { repo, wt } }) => {
    await fixture.git(repo, "worktree", "add", "-q", "--detach", wt("wt-kept"));
    fixture.write(join(wt("wt-kept"), "k.txt"), "k\n");
    await fixture.git(wt("wt-kept"), "add", "k.txt");
    await fixture.git(wt("wt-kept"), "commit", "-qm", "k");
    await fixture.git(wt("wt-kept"), "branch", "keeper");
    const runner = pythonRunner(fixture);
    const run = runner.run;
    runner.run = async (target, argv, options = {}) => {
      if (options.stdin?.includes('"op":"remove"')) await fixture.git(repo, "branch", "-D", "keeper");
      return run(target, argv, options);
    };
    const h = harness(fixture, { runner });
    const kept = row(await h.service.scan({ hostId: "h1", directories: [repo] }), "wt-kept");
    expect(kept.flags).toEqual(["unpushed-commits"]);
    const result = await h.service.remove({ id: kept.id, token: kept.token, acknowledged: true, endSessions: false, deleteBranch: true }, actions());
    expect(result).toMatchObject({ ok: false, stale: true });
    expect(existsSync(wt("wt-kept"))).toBe(true);
  });

  it("refuses nested repositories in preflight BEFORE ending sessions or forgetting chats", async ({ fixture, repository: { repo, wt } }) => {
    const h = harness(fixture, { sessions: [session("work", { cwd: wt("wt-merged") })] });
    h.chats.push({ id: "c-run", hostId: "h1", cwd: wt("wt-merged"), agent: "codex", title: "Fix", createdAt: "2026-11-01T00:00:00Z", status: "idle" });
    await fixture.git(fixture.root, "init", "-q", "-b", "main", join(wt("wt-merged"), "node_modules", "cloned"));
    const merged = row(await h.service.scan({ hostId: "h1", directories: [repo] }), "wt-merged");
    const act = actions();
    const refused = await h.service.remove({ id: merged.id, token: merged.token, acknowledged: true, endSessions: true, deleteBranch: true }, act);
    expect(refused).toMatchObject({ ok: false, endedSessions: [], error: expect.stringContaining("里面还有别的仓库或 worktree") });
    expect(act.endSession).not.toHaveBeenCalled();
    expect(act.closeChat).not.toHaveBeenCalled();
    expect(act.forgetChat).not.toHaveBeenCalled();
    expect(existsSync(wt("wt-merged"))).toBe(true);
  });

  it("retries removal once when a just-ended tmux pane lingers briefly", async ({ fixture, repository: { repo, wt } }) => {
    const base = pythonRunner(fixture);
    let removeCalls = 0;
    const runner = Object.assign({
      run: vi.fn(async (target: HostRecord, argv: readonly string[], options?: RemoteCommandOptions) => {
        const payload = JSON.parse(options?.stdin ?? "{}") as { op?: string };
        if (payload.op === "remove") {
          removeCalls += 1;
          if (removeCalls === 1) {
            return { stdout: `${JSON.stringify({ v: 1, ok: false, code: "running", error: "" })}\n`, stderr: "", exitCode: 0 };
          }
        }
        return base.run(target, argv, options);
      }),
    }, { requests: base.requests });
    const h = harness(fixture, { runner, sessions: [session("work", { cwd: wt("wt-merged") })] });
    const merged = row(await h.service.scan({ hostId: "h1", directories: [repo] }), "wt-merged");
    const act = actions();
    act.endSession.mockImplementation(async () => { h.snapshot.hosts[0]!.sessions = []; });
    const result = await h.service.remove({ id: merged.id, token: merged.token, acknowledged: true, endSessions: true, deleteBranch: true }, act);
    expect(result).toMatchObject({ ok: true, endedSessions: ["work"] });
    expect(removeCalls).toBe(2);
    expect(existsSync(wt("wt-merged"))).toBe(false);
  });

  it("refuses a new daemon session under another record for the same SSH destination", async ({ fixture, repository: { repo, wt } }) => {
    const h = harness(fixture);
    const candidate = row(await h.service.scan({ hostId: "h1", directories: [repo] }), "wt-merged");
    h.snapshot.hosts.push({
      host: { ...h.record, id: "alias" }, runtimeState: "online",
      sessions: [session("daemon", { hostId: "alias", provider: "moshi", worktree: { repo, path: wt("wt-merged") } })],
    });
    await expect(h.service.remove({ id: candidate.id, token: candidate.token, acknowledged: true, endSessions: false }, actions()))
      .resolves.toMatchObject({ ok: false, stale: true });
    expect(h.runner.requests.some(({ op }) => op === "remove")).toBe(false);
    expect(existsSync(wt("wt-merged"))).toBe(true);
  });

  it("refuses removal when structured sessions cannot be rechecked", async ({ fixture, repository: { repo, wt } }) => {
    const chats = vi.fn().mockResolvedValueOnce([]).mockRejectedValue(new Error("chat storage unavailable"));
    const { service, runner } = harness(fixture, { chats });
    const candidate = row(await service.scan({ hostId: "h1", directories: [repo] }), "wt-merged");
    await expect(service.remove({ id: candidate.id, token: candidate.token, acknowledged: true, endSessions: false }, actions()))
      .resolves.toMatchObject({ ok: false, error: expect.stringContaining("无法确认结构化会话") });
    expect(runner.requests.some(({ op }) => op === "remove")).toBe(false);
    expect(existsSync(wt("wt-merged"))).toBe(true);
  });

  it("stops before ending anything when a session started in the worktree after the user confirmed", async ({ fixture, repository: { repo, wt } }) => {
    const h = harness(fixture, { sessions: [session("work", { cwd: wt("wt-merged") })] });
    const merged = row(await h.service.scan({ hostId: "h1", directories: [repo] }), "wt-merged");
    h.snapshot.hosts[0]!.sessions.push(session("late", { provider: "moshi", cwd: join(wt("wt-merged"), "src") }));
    const act = actions();
    expect(await h.service.remove({ id: merged.id, token: merged.token, acknowledged: false, endSessions: true, deleteBranch: true }, act)).toMatchObject({ ok: false, stale: true, error: "确认之后有新的会话在这个 worktree 里，请刷新后重新确认" });
    expect(act.endSession).not.toHaveBeenCalled();
    expect(existsSync(wt("wt-merged"))).toBe(true);
  });

  it("stops when a file appeared or a tmux session moved in after the user confirmed", async ({ fixture, repository: { repo, wt } }) => {
    const bin = fixture.fakeTmux([{ session: "theirs", pane: "%2", path: wt("wt-unpushed") }]);
    const h = harness(fixture, { runner: pythonRunner(fixture, bin) });
    const scan = await h.service.scan({ hostId: "h1", directories: [repo] });
    const merged = row(scan, "wt-merged");
    fixture.write(join(wt("wt-merged"), "late.txt"), "late\n");
    expect(await h.service.remove({ id: merged.id, token: merged.token, acknowledged: true, endSessions: true, deleteBranch: true }, actions())).toMatchObject({ ok: false, stale: true, error: "确认之后这个 worktree 有了变化，请刷新后再看" });
    expect(existsSync(join(wt("wt-merged"), "late.txt"))).toBe(true);
    // The tmux session the user saw is let be (and its pane left alone); a new one, or a new pane of it, stops the removal.
    const unpushed = row(scan, "wt-unpushed");
    expect(unpushed.running.tmux).toEqual(["theirs"]);
    fixture.fakeTmux([{ session: "theirs", pane: "%2", path: wt("wt-unpushed") }, { session: "new", pane: "%9", path: wt("wt-unpushed") }]);
    expect(await h.service.remove({ id: unpushed.id, token: unpushed.token, acknowledged: true, endSessions: true, deleteBranch: true }, actions())).toMatchObject({ ok: false, stale: true, error: "确认之后有新的 tmux 会话在这个 worktree 里，请刷新后重新确认" });
    fixture.fakeTmux([{ session: "theirs", pane: "%2", path: wt("wt-unpushed") }, { session: "theirs", pane: "%3", path: join(wt("wt-unpushed")) }]);
    expect(await h.service.remove({ id: unpushed.id, token: unpushed.token, acknowledged: true, endSessions: true, deleteBranch: true }, actions())).toMatchObject({ ok: false, stale: true });
    fixture.fakeTmux([{ session: "theirs", pane: "%2", path: wt("wt-unpushed") }]);
    expect(await h.service.remove({ id: unpushed.id, token: unpushed.token, acknowledged: true, endSessions: true, deleteBranch: true }, actions())).toMatchObject({ ok: true, branch: { name: "unpushed", outcome: "kept", reason: "unmerged" } });
    expect(await fixture.git(repo, "branch", "--list", "unpushed")).toContain("unpushed");
  });

  it("refuses when the host record now points at another machine, and when ending a session fails", async ({ fixture, repository: { repo, wt } }) => {
    const h = harness(fixture, { sessions: [session("work", { cwd: wt("wt-merged") })] });
    const merged = row(await h.service.scan({ hostId: "h1", directories: [repo] }), "wt-merged");
    h.record = { ...h.record, address: "10.0.0.99" };
    expect(await h.service.remove({ id: merged.id, token: merged.token, acknowledged: true, endSessions: true, deleteBranch: true }, actions())).toMatchObject({ ok: false, stale: true, error: "主机设置已改动，请重新扫描" });
    h.record = host();
    const act = actions();
    act.endSession.mockRejectedValueOnce(new Error("tmux: no server"));
    expect(await h.service.remove({ id: merged.id, token: merged.token, acknowledged: true, endSessions: true, deleteBranch: true }, act)).toMatchObject({ ok: false, error: "没能结束会话「work」：tmux: no server" });
    expect(existsSync(wt("wt-merged"))).toBe(true);
    h.snapshot.hosts[0]!.runtimeState = "offline";
    expect(await h.service.remove({ id: merged.id, token: merged.token, acknowledged: true, endSessions: true, deleteBranch: true }, actions())).toMatchObject({ ok: false, error: "主机未连接，没有删除" });
  });

  it("accepts only the latest scan's rows: a host gone offline or a failed refresh retires the old ones", async ({ fixture, repository: { repo, wt } }) => {
    const h = harness(fixture);
    const merged = row(await h.service.scan({ hostId: "h1", directories: [repo] }), "wt-merged");
    h.snapshot.hosts[0]!.runtimeState = "offline";
    await h.service.scan({ hostId: "h1", directories: [repo] });
    h.snapshot.hosts[0]!.runtimeState = "online";
    expect(await h.service.remove({ id: merged.id, token: merged.token, acknowledged: true, endSessions: true, deleteBranch: true }, actions())).toMatchObject({ ok: false, stale: true });
    const again = row(await h.service.scan({ hostId: "h1", directories: [repo] }), "wt-merged");
    vi.mocked(h.runner.run).mockRejectedValueOnce(new RemoteCommandError("SSH command timed out after 110 seconds"));
    expect(await h.service.scan({ hostId: "h1", directories: [repo] })).toMatchObject({ state: "error", error: "主机响应超时，请稍后再试" });
    expect(await h.service.remove({ id: again.id, token: again.token, acknowledged: true, endSessions: true, deleteBranch: true }, actions())).toMatchObject({ ok: false, stale: true });
    expect(existsSync(wt("wt-merged"))).toBe(true);
  });

  it("locks every row while a running tmux server on the host cannot be read", async ({ fixture, repository: { repo, wt } }) => {
    const bin = fixture.fakeTmux([]);
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(bin, "tmux"), "#!/bin/sh\necho 'error connecting to /tmp/tmux-1/default (Permission denied)' >&2\nexit 1\n");
    const { service } = harness(fixture, { runner: pythonRunner(fixture, bin) });
    const merged = row(await service.scan({ hostId: "h1", directories: [repo] }), "wt-merged");
    expect(merged.flags).toEqual(["tmux-unknown"]);
    expect(isWorktreeCleanupBulkSelectable(merged)).toBe(false);
    expect(await service.remove({ id: merged.id, token: merged.token, acknowledged: true, endSessions: true, deleteBranch: true }, actions())).toMatchObject({ ok: false, error: "这个 worktree 不能从这里删除" });
    expect(existsSync(wt("wt-merged"))).toBe(true);
  });

  it("drops the record of a worktree whose directory is gone", async ({ fixture, repository: { repo } }) => {
    const { service } = harness(fixture);
    const gone = row(await service.scan({ hostId: "h1", directories: [repo] }), "wt-gone");
    expect(await service.remove({ id: gone.id, token: gone.token, acknowledged: false, endSessions: false, deleteBranch: true }, actions())).toMatchObject({ ok: true, branch: { name: "gone", outcome: "deleted" } });
    expect(await fixture.git(repo, "worktree", "list")).not.toContain("wt-gone");
  });

  it("measures the rows' sizes on their host", async ({ fixture, repository: { repo } }) => {
    const { service } = harness(fixture);
    const scan = await service.scan({ hostId: "h1", directories: [repo] });
    const sizes = await service.sizes({ ids: [row(scan, "wt-merged").id, row(scan, "wt-gone").id, "nope"] });
    expect(sizes[row(scan, "wt-merged").id]).toBeGreaterThan(0);
    expect(Object.keys(sizes)).toEqual([row(scan, "wt-merged").id]);
  });
});

describe.concurrent("WorktreeCleanupService inspect (the sidebar's 删除 worktree)", () => {
  it("counts local cloud PTYs and requires confirmation even when the sidebar skips clean worktree dialogs", async ({ fixture, repository: { repo, wt } }) => {
    const path = wt("wt-merged");
    const cloud = { provider: "codex", envId: "env" } as const;
    const { service, runner } = harness(fixture, { sessions: [
      session("local", { cwd: path }),
      session("cloud", { provider: "moshi", cwd: join(path, "src"), agentType: "codex", cloud }),
      session("other", { cwd: path, cloud: { provider: "unknown" } }),
    ] });
    const target = { hostId: "h1", repo, path, label: "merged" };
    const scan = row(await service.scan({ hostId: "h1", directories: [repo] }), "wt-merged");
    expect(scan.git.clean).toBe(true);
    expect(scan.running.sessions).toEqual([
      { id: "local", kind: "tmux", name: "local" },
      { id: "cloud", kind: "daemon", name: "cloud", agent: "codex", cloud },
      { id: "other", kind: "tmux", name: "other", cloud: { provider: "unknown" } },
    ]);
    const act = actions();
    const invoke = vi.fn(async (channel: string, input: unknown) => channel === worktreeCleanupChannels.inspect
      ? service.inspect(input) : service.remove(input, act));
    // Exercise the real quick-delete client without pulling its JSX types into the Node project.
    const { deleteCleanWorktree } = await vi.importActual<{
      deleteCleanWorktree(call: typeof invoke, row: typeof target, language: "en"): Promise<WorktreeCleanupRemoveResult | undefined>;
    }>("../../renderer/src/session/worktree-delete");
    expect(await deleteCleanWorktree(invoke, target, "en")).toBeUndefined();
    expect(invoke.mock.calls.map(([channel]) => channel)).toEqual([worktreeCleanupChannels.inspect]);
    const inspected = await service.inspect(target);
    expect(inspected.running.sessions).toEqual(scan.running.sessions);
    const removal = { id: inspected.id, token: inspected.token, endSessions: true, deleteBranch: true };
    expect(await service.remove({ ...removal, acknowledged: false }, act)).toMatchObject({ ok: false, error: expect.stringContaining("云端") });
    expect(act.endSession).not.toHaveBeenCalled();
    expect(runner.requests.every(({ op }) => op !== "remove")).toBe(true);
    expect(existsSync(path)).toBe(true);
    expect(await service.remove({ ...removal, acknowledged: true }, act)).toMatchObject({ ok: true, endedSessions: ["local", "cloud", "other"] });
  });

  it("requires fresh confirmation if the same session ID gains cloud metadata after inspection", async ({ fixture, repository: { repo, wt } }) => {
    const path = wt("wt-merged");
    const terminal = session("work", { cwd: path });
    const { service } = harness(fixture, { sessions: [terminal] });
    const { id, token } = await service.inspect({ hostId: "h1", repo, path });
    terminal.cloud = { provider: "agy", requestedProject: "test" };
    const act = actions();
    expect(await service.remove({ id, token, acknowledged: true, endSessions: true, deleteBranch: true }, act)).toMatchObject({ ok: false, stale: true });
    expect(act.endSession).not.toHaveBeenCalled();
    expect(existsSync(path)).toBe(true);
  });

  it("looks at one worktree fresh, with the evidence a scan gathers, and lets 删除 name it without touching the last scan", async ({ fixture, repository: { repo, wt } }) => {
    const { service, runner } = harness(fixture);
    const scan = await service.scan({ hostId: "h1", directories: [repo] });
    const dirty = await service.inspect({ hostId: "h1", repo, path: wt("wt-dirty") });
    expect(runner.requests.at(-1)).toMatchObject({ op: "scan", only: wt("wt-dirty"), dirs: [repo], seedRoots: [] });
    expect(dirty).toMatchObject({ path: wt("wt-dirty"), branch: "dirty", flags: ["dirty-files"], git: { changes: 2 }, branchFate: "delete" });
    const unpushed = await service.inspect({ hostId: "h1", repo, path: wt("wt-unpushed") });
    expect(unpushed).toMatchObject({ flags: ["unpushed-commits"], git: { unpushed: 1 }, branchFate: "keep" });
    // The scan's rows are still deletable; the inspected row is deletable with its own token.
    const merged = row(scan, "wt-merged");
    expect(await service.remove({ id: merged.id, token: merged.token, acknowledged: false, endSessions: false, deleteBranch: true }, actions())).toMatchObject({ ok: true });
    expect(await service.remove({ id: dirty.id, token: row(scan, "wt-dirty").token, acknowledged: true, endSessions: false, deleteBranch: true }, actions())).toMatchObject({ ok: true });
    // An unmerged branch is kept and said so, never force-deleted.
    const kept = await service.remove({ id: unpushed.id, token: unpushed.token, acknowledged: true, endSessions: false, deleteBranch: true }, actions());
    expect(kept).toMatchObject({ ok: true, branch: { name: "unpushed", outcome: "kept" } });
    expect(existsSync(wt("wt-unpushed"))).toBe(false);
    expect(await fixture.git(repo, "branch", "--list", "unpushed")).toContain("unpushed");
  });

  it("never offers the main checkout, and says so for a host it cannot reach", async ({ fixture, repository: { repo } }) => {
    const { service } = harness(fixture);
    await expect(service.inspect({ hostId: "h1", repo, path: repo })).rejects.toThrow("这是仓库的主 checkout，不能删除");
    await expect(service.inspect({ hostId: "h1", repo, path: join(fixture.root, "nope") })).rejects.toThrow("已不存在");
    await expect(service.inspect({ hostId: "h1", repo, path: "relative" })).rejects.toThrow("Invalid worktree path");
    const offline = harness(fixture, { state: "offline" });
    await expect(offline.service.inspect({ hostId: "h1", repo, path: join(fixture.root, "wt-merged") })).rejects.toThrow("主机未连接");
  });
});

describe.concurrent("WorktreeCleanupService inspect, asked twice at once (React StrictMode)", () => {
  it("answers both with one look, so the row on screen can be deleted whichever finishes first", async ({ fixture, repository: { repo, wt } }) => {
    const base = pythonRunner(fixture);
    let calls = 0;
    let releaseFirst: () => void = () => undefined;
    const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve; });
    // The first look's answer arrives after the second's.
    const runner = Object.assign({
      run: vi.fn(async (target: HostRecord, argv: readonly string[], options?: RemoteCommandOptions) => {
        const call = ++calls;
        const answer = await base.run(target, argv, options);
        if (call === 1) await Promise.race([firstHeld, new Promise((resolve) => setTimeout(resolve, 300))]);
        else releaseFirst();
        return answer;
      }),
    }, { requests: base.requests });
    const { service } = harness(fixture, { runner });
    // StrictMode's second request is the one the dialog shows; the first was let go.
    const [superseded, shown] = await Promise.all([
      service.inspect({ hostId: "h1", repo, path: wt("wt-merged") }),
      service.inspect({ hostId: "h1", repo, path: wt("wt-merged") }),
    ]);
    void superseded;
    expect(await service.remove({ id: shown.id, token: shown.token, acknowledged: false, endSessions: false, deleteBranch: true }, actions())).toMatchObject({ ok: true });
  });
});
