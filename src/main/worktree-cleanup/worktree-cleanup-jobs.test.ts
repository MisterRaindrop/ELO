import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it as plain, onTestFinished, vi } from "vitest";
import type { AppSnapshot, HostRecord, HostRuntimeState, SessionRecord } from "../../shared/contracts";
import type { StructuredChatSummary } from "../../shared/structured-chat";
import { isWorktreeCleanupAccepted, type WorktreeCleanupJob, type WorktreeCleanupRemoveResult } from "../../shared/worktree-cleanup";
import { CoreDatabase } from "../core/database";
import { RemoteCommandError, type RemoteCommandOptions, type RemoteCommandRunner } from "../remote";
import { cleanupTest as it, runPython, type CleanupFixture } from "./worktree-cleanup-fixture";
import { worktreeBystanders } from "./worktree-bystanders";
import { WorktreeCleanupJobStore } from "./worktree-cleanup-job-store";
import { WorktreeCleanupJobs, type WorktreeCleanupJobsOptions } from "./worktree-cleanup-jobs";
import { REMOVE_ENDS_WITHIN_MS, WorktreeCleanupService, type WorktreeRemovalAdmission, type WorktreeRemovalOutcome, type WorktreeRemovalProgress } from "./worktree-cleanup-service";
import { WorktreeCleanupStore } from "./worktree-cleanup-store";

const host: HostRecord = {
  id: "h1", displayName: "Dev box", address: "10.0.0.5", sshPort: 22, username: "dev", authKind: "ssh-agent",
  preferredTransport: "ssh", createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z",
};
const actions = { endSession: async () => undefined, closeChat: async () => undefined };

/** Jobs over a stand-in service: each admitted removal waits for the test to end it. */
function queue(options: Partial<WorktreeCleanupJobsOptions> = {}, core = new CoreDatabase(":memory:")) {
  const clock = { now: 1_000_000 };
  const runs = new Map<string, { progress: WorktreeRemovalProgress; end(outcome?: Partial<WorktreeRemovalOutcome>): void }>();
  const released: string[] = [];
  const events: WorktreeCleanupJob[] = [];
  const service = {
    admit: vi.fn((value: unknown): WorktreeCleanupRemoveResult | WorktreeRemovalAdmission => {
      const { id, path = `/w/${id}`, common = `/r/${id}/.git`, hostId = "h1" } = value as { id: string; path?: string; common?: string; hostId?: string };
      if (id === "refused") return { id, ok: false, error: "no", stale: true, endedSessions: [] };
      return {
        candidate: { id, hostId, repo: "/r", path, realPath: path, name: id, branch: id } as WorktreeRemovalAdmission["candidate"],
        target: { hostId, machine: "m", common, path, branch: id, head: "a".repeat(40), deleteBranch: true },
        run: (_actions, progress) => new Promise((resolve, reject) => {
          runs.set(id, { progress: progress!, end: (outcome) => resolve({ id, ok: true, endedSessions: [], ...outcome }) });
          try { progress!({ state: "checking" }); } catch (error) { reject(error as Error); }
        }),
        release: () => { released.push(id); },
      };
    }),
    admitDiscard: vi.fn<WorktreeCleanupService["admitDiscard"]>(),
    settle: vi.fn<WorktreeCleanupService["settle"]>(async () => undefined),
    forgetWorktree: vi.fn<WorktreeCleanupService["forgetWorktree"]>(async (_row, chats) => [...chats]),
  };
  const jobs = new WorktreeCleanupJobs({
    service, store: new WorktreeCleanupJobStore(core, () => clock.now), host: async (id) => id === "gone" ? undefined : { ...host, id },
    isLocal: () => false, localHostId: () => "h1", forgetChat: async () => undefined, now: () => clock.now, ...options,
  });
  jobs.subscribe((job) => events.push(job));
  return { jobs, service, runs, released, events, clock, core, states: () => jobs.list().map((job) => `${job.id}:${job.state}`) };
}

describe("WorktreeCleanupJobs", () => {
  plain("answers at once and tells each step, one deletion at a time in a repository", async () => {
    const { jobs, runs, events, states } = queue();
    const first = await jobs.start({ id: "a", common: "/r/.git" }, actions);
    expect(isWorktreeCleanupAccepted(first)).toBe(true);
    await jobs.start({ id: "b", common: "/r/.git" }, actions);
    await jobs.start({ id: "c" }, actions);
    expect(states()).toEqual(["a:checking", "b:pending", "c:checking"]);
    runs.get("a")!.progress({ state: "removing", forget: [] });
    runs.get("a")!.end({ branch: { name: "a", outcome: "kept", reason: "unmerged" } });
    await vi.waitFor(() => expect(states()).toEqual(["a:completed", "b:checking", "c:checking"]));
    expect(events.filter((job) => job.id === "a").map((job) => job.state)).toEqual(["pending", "checking", "removing", "completed"]);
    expect(events.at(-2)).toMatchObject({ id: "a", result: { ok: true, branch: { outcome: "kept" } } });
    expect(events[0]).not.toHaveProperty("target");
  });

  plain("answers a request that is not allowed with why, and keeps no job of it", async () => {
    const { jobs, released } = queue();
    expect(await jobs.start({ id: "refused" }, actions)).toMatchObject({ ok: false, stale: true });
    expect(await jobs.start({ id: "a", hostId: "gone" }, actions)).toMatchObject({ ok: false });
    expect(released).toEqual(["a"]);
    await jobs.start({ id: "a" }, actions);
    expect(await jobs.start({ id: "again", path: "/w/a" }, actions)).toMatchObject({ ok: false, error: "这个 worktree 正在删除" });
    expect(jobs.active).toBe(1);
  });

  plain("keeps an ended job until a window took note of it, and a waiting caller's not at all", async () => {
    const { jobs, runs, core } = queue();
    const waited = jobs.run({ id: "a" }, actions);
    await vi.waitFor(() => expect(runs.has("a")).toBe(true));
    runs.get("a")!.end();
    expect(await waited).toMatchObject({ ok: true });
    expect(jobs.list()).toEqual([]);
    const answer = await jobs.start({ id: "b" }, actions);
    jobs.seen({ operationIds: [(answer as { operationId: string }).operationId] });
    expect(jobs.active).toBe(1);
    runs.get("b")!.end({ ok: false, error: "no" });
    await vi.waitFor(() => expect(jobs.active).toBe(0));
    expect(jobs.list()).toHaveLength(1);
    jobs.seen({ operationIds: [jobs.list()[0]!.operationId, 3] });
    expect(jobs.list()).toEqual([]);
    expect(new WorktreeCleanupJobStore(core).list()).toEqual([]);
  });

  plain("keeps work out of a worktree being deleted, by any name and host record, and a deletion out of one where work starts", async () => {
    const { jobs, runs } = queue();
    await jobs.start({ id: "a", path: "/home/dev/w/a" }, actions);
    for (const directory of ["/home/dev/w/a", "/home/dev/w/a/src/", "/home/dev/w/x/../a", "~/w/a", "~/w/a/src"]) {
      expect(jobs.deleting(host, directory), directory).toBe(true);
    }
    expect(jobs.deleting({ ...host, id: "same-machine", address: "10.0.0.5 " }, "/home/dev/w/a")).toBe(true);
    for (const directory of ["/home/dev/w", "/home/dev/w/ab", "~/w", "~", "~/other"]) expect(jobs.deleting(host, directory), directory).toBe(false);
    expect(jobs.deleting({ ...host, address: "10.0.0.6" }, "/home/dev/w/a")).toBe(false);
    expect(jobs.deleting(undefined, "/home/dev/w/a")).toBe(false);
    expect(() => jobs.hold(host, "/home/dev/w/a")).toThrow("正在删除");
    runs.get("a")!.end({ ok: false });
    await vi.waitFor(() => expect(jobs.active).toBe(0));
    jobs.hold(host, "/home/dev/w/a")();

    // A name may end in a space; some callers start in the one without.
    await jobs.start({ id: "s", path: "/home/dev/w/s " }, actions);
    for (const [directory, deleting] of [["/home/dev/w/s ", true], ["/home/dev/w/s /src", true], ["/home/dev/w/s", false]] as const) {
      expect(jobs.deleting(host, directory), `"${directory}"`).toBe(deleting);
    }
    runs.get("s")!.end({ ok: false });
    await vi.waitFor(() => expect(jobs.active).toBe(0));
    const spaced = jobs.hold(host, "/home/dev/w/b ");
    expect(await jobs.start({ id: "b", path: "/home/dev/w/b " }, actions)).toMatchObject({ ok: false });
    spaced();

    const release = jobs.hold(host, "~/w/b/src");
    expect(await jobs.start({ id: "b", path: "/home/dev/w/b" }, actions)).toMatchObject({ ok: false, error: expect.stringContaining("正在用这个 worktree") });
    release();
    expect(await jobs.start({ id: "b", path: "/home/dev/w/b" }, actions)).toHaveProperty("accepted", true);
  });

  plain("knows a directory on this Mac by the links to it, also once it is gone", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "moshi-jobs-")));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, "real", "a", "src"), { recursive: true });
    symlinkSync(join(root, "real"), join(root, "link"));
    const { jobs } = queue({ isLocal: () => true });
    await jobs.start({ id: "a", path: join(root, "real", "a") }, actions);
    expect(jobs.deleting(undefined, join(root, "link", "a", "src"))).toBe(true);
    // ".." of a link is its target's parent, not the link's.
    symlinkSync(join(root, "real", "a", "src"), join(root, "deep"));
    expect(jobs.deleting(undefined, `${root}/deep/..`)).toBe(true);
    rmSync(join(root, "real", "a"), { recursive: true });
    expect(jobs.deleting(undefined, join(root, "link", "a", "src"))).toBe(true);
    expect(jobs.deleting(undefined, join(root, "link"))).toBe(false);
  });

  plain("asks the host what is there when the connection was lost while removing, and never removes again", async () => {
    const { jobs, service, runs, clock, states, events } = queue();
    const waited = jobs.run({ id: "a" }, actions);
    await vi.waitFor(() => expect(runs.has("a")).toBe(true));
    runs.get("a")!.progress({ state: "removing", forget: ["chat-1"] });
    runs.get("a")!.end({ ok: false, error: "lost", unknown: true });
    expect(await waited).toMatchObject({ ok: false, error: expect.stringContaining("还不知道") });
    expect(states()).toEqual(["a:unknown"]);
    expect(events.map((job) => job.answered)).toEqual([true, true, true, true]);
    expect(jobs.deleting(host, "/w/a")).toBe(true);
    // Still there, but the command on the host may not be over: no verdict yet.
    service.settle.mockResolvedValue({ removed: false, listed: true });
    await jobs["settle"]();
    expect(states()).toEqual(["a:unknown"]);
    service.settle.mockResolvedValue({ removed: true, branch: { name: "a", outcome: "deleted" } });
    await jobs["settle"]();
    expect(jobs.list()).toMatchObject([{ state: "completed", result: { ok: true, removedChats: ["chat-1"], branch: { outcome: "deleted" } } }]);
    // Whoever waited has left: a window says how it ended.
    expect(events.at(-1)).not.toHaveProperty("answered");
    expect(service.admit).toHaveBeenCalledTimes(1);

    await jobs.start({ id: "b" }, actions);
    runs.get("b")!.progress({ state: "removing", forget: [] });
    runs.get("b")!.end({ ok: false, unknown: true });
    service.settle.mockResolvedValue({ removed: false, listed: true });
    clock.now += REMOVE_ENDS_WITHIN_MS;
    await vi.waitFor(async () => { await jobs["settle"](); expect(states()).toContain("b:failed"); });
  });

  plain("after a restart: what had not begun is not done, what was removing is looked for", async () => {
    const before = queue();
    await before.jobs.start({ id: "waiting", common: "/r/.git" }, actions);
    await before.jobs.start({ id: "removing" }, actions);
    before.runs.get("removing")!.progress({ state: "removing", forget: ["chat-1"] });
    const after = queue({}, before.core);
    after.clock.now = before.clock.now;
    after.service.settle.mockResolvedValueOnce({ removed: true });
    await after.jobs.recover();
    expect(after.states()).toEqual(["waiting:failed", "removing:completed"]);
    expect(after.service.admit).not.toHaveBeenCalled();
    expect(after.service.forgetWorktree).toHaveBeenCalledWith(expect.objectContaining({ id: "removing" }), ["chat-1"], expect.anything());
    expect(after.jobs.list()[1]!.result).toEqual({ id: "removing", ok: true, endedSessions: [], removedChats: ["chat-1"] });
  });

  plain("on quitting drops what waits, and lets nothing start removing afterwards", async () => {
    const { jobs, runs, released, core, clock } = queue();
    await jobs.start({ id: "a", common: "/r/.git" }, actions);
    await jobs.start({ id: "b", common: "/r/.git" }, actions);
    await jobs.stop(5);
    expect(released).toEqual(["b"]);
    expect(() => runs.get("a")!.progress({ state: "removing", forget: [] })).toThrow();
    expect(new WorktreeCleanupJobStore(core, () => clock.now).list().map((job) => `${job.id}:${job.state}`)).toEqual(["a:checking", "b:failed"]);
  });

  plain("does not start the next deletion in a repository while the last one may still be running there", async () => {
    const { jobs, runs, clock, states } = queue();
    await jobs.start({ id: "a", common: "/r/.git" }, actions);
    await jobs.start({ id: "b", common: "/r/.git" }, actions);
    runs.get("a")!.progress({ state: "removing", forget: [] });
    runs.get("a")!.end({ ok: false, unknown: true });
    await vi.waitFor(() => expect(states()[0]).toBe("a:unknown"));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(states()).toEqual(["a:unknown", "b:pending"]);
    // By now it is over, whatever became of it, also when the host still cannot be asked.
    clock.now += REMOVE_ENDS_WITHIN_MS;
    await jobs["settle"]();
    expect(states()).toEqual(["a:unknown", "b:checking"]);
  });

  plain("ends a deletion for whoever waits for it although its end cannot be saved or a listener fails", async () => {
    const core = new CoreDatabase(":memory:");
    const store = new WorktreeCleanupJobStore(core);
    const { jobs, runs } = queue({ store });
    const save = vi.spyOn(store, "save");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const told: string[] = [];
    jobs.subscribe(() => { throw new Error("window is gone"); });
    jobs.subscribe((job) => told.push(job.state));
    const waited = jobs.run({ id: "a" }, actions);
    await vi.waitFor(() => expect(runs.has("a")).toBe(true));
    save.mockImplementation(() => { throw new Error("database or disk is full"); });
    // Not written down that it is about to remove: it may not.
    expect(() => runs.get("a")!.progress({ state: "removing", forget: [] })).toThrow("disk is full");
    runs.get("a")!.end();
    expect(await waited).toMatchObject({ ok: true });
    expect(told.at(-1)).toBe("completed");
  });

  plain("goes on looking for the others when one look fails", async () => {
    const { jobs, service, runs, states } = queue();
    for (const id of ["a", "b"]) {
      await jobs.start({ id }, actions);
      runs.get(id)!.progress({ state: "removing", forget: [] });
      runs.get(id)!.end({ ok: false, unknown: true });
    }
    await vi.waitFor(() => expect(states()).toEqual(["a:unknown", "b:unknown"]));
    service.settle.mockResolvedValue({ removed: true });
    service.forgetWorktree.mockRejectedValueOnce(new Error("database is locked"));
    await jobs["settle"]();
    expect(states()).toEqual(["a:unknown", "b:completed"]);
    await jobs["settle"]();
    expect(states()).toEqual(["a:completed", "b:completed"]);
  });

  plain("still finds out what became of a deletion when that it is not known cannot be saved", async () => {
    const core = new CoreDatabase(":memory:");
    const store = new WorktreeCleanupJobStore(core);
    const { jobs, service, runs, states } = queue({ store });
    await jobs.start({ id: "a" }, actions);
    runs.get("a")!.progress({ state: "removing", forget: ["chat-1"] });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(store, "save").mockImplementationOnce(() => { throw new Error("database is locked"); });
    runs.get("a")!.end({ ok: false, error: "lost", unknown: true });
    await vi.waitFor(() => expect(service.settle).toHaveBeenCalled());
    expect(states()).toEqual(["a:unknown"]);
    service.settle.mockResolvedValue({ removed: true });
    await vi.waitFor(async () => { await jobs["settle"](); expect(jobs.list()).toMatchObject([{ state: "completed", result: { removedChats: ["chat-1"] } }]); });
  });

  plain("after a restart looks for every deletion, also when one cannot be saved", async () => {
    const before = queue();
    for (const id of ["a", "b"]) {
      await before.jobs.start({ id }, actions);
      before.runs.get(id)!.progress({ state: "removing", forget: [] });
    }
    const store = new WorktreeCleanupJobStore(before.core);
    const after = queue({ store }, before.core);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(store, "save").mockImplementationOnce(() => { throw new Error("database is locked"); });
    await after.jobs.recover();
    expect(after.states()).toEqual(["a:unknown", "b:unknown"]);
    expect(after.jobs.deleting(host, "/w/b")).toBe(true);
  });

  plain("does not hold up other machines for one that does not answer", async () => {
    const { jobs, service, runs, states } = queue({ host: async (id) => ({ ...host, id, address: id }) });
    service.settle.mockImplementation(({ hostId }) => hostId === "slow" ? new Promise(() => undefined) : Promise.resolve({ removed: true }));
    for (const id of ["a", "b", "c"]) await jobs.start({ id, hostId: id === "c" ? "h1" : "slow" }, actions);
    for (const id of ["a", "b", "c"]) {
      runs.get(id)!.progress({ state: "removing", forget: [] });
      runs.get(id)!.end({ ok: false, unknown: true });
    }
    await vi.waitFor(() => expect(states()).toEqual(["a:unknown", "b:unknown", "c:completed"]));
  });

  plain("after a restart goes on looking on one machine while another does not answer", async () => {
    const hosts = { host: async (id: string) => ({ ...host, id, address: id }) };
    const before = queue(hosts);
    for (const id of ["slow", "h1"]) {
      await before.jobs.start({ id, hostId: id }, actions);
      before.runs.get(id)!.progress({ state: "removing", forget: [] });
    }
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const after = queue(hosts, before.core);
    let looks = 0;
    after.service.settle.mockImplementation(({ hostId }) => hostId === "slow" ? new Promise(() => undefined) : Promise.resolve(looks++ ? { removed: true } : undefined));
    void after.jobs.recover();
    await vi.advanceTimersByTimeAsync(15_001);
    expect(after.states()).toEqual(["slow:unknown", "h1:completed"]);
  });

  plain("gives up on a host that is there but can no longer say what became of a deletion", async () => {
    const { jobs, service, runs, clock, states } = queue();
    service.settle.mockResolvedValue({ unanswered: "python3: command not found" });
    await jobs.start({ id: "a" }, actions);
    runs.get("a")!.progress({ state: "removing", forget: [] });
    runs.get("a")!.end({ ok: false, unknown: true });
    await vi.waitFor(() => expect(states()).toEqual(["a:unknown"]));
    for (let look = 0; look < 30; look += 1) await jobs["settle"]();
    // The command on the host may not be over yet.
    expect(jobs.deleting(host, "/w/a")).toBe(true);
    clock.now += REMOVE_ENDS_WITHIN_MS;
    await jobs["settle"]();
    expect(jobs.list()).toMatchObject([{ state: "failed", result: { ok: false, error: expect.stringContaining("python3: command not found") } }]);
    expect(jobs.deleting(host, "/w/a")).toBe(false);
  });

  plain("leaves the schema version both engines check as it is", () => {
    const core = new CoreDatabase(":memory:");
    const version = core.db.prepare("PRAGMA user_version").get();
    new WorktreeCleanupJobStore(core);
    new WorktreeCleanupJobStore(core);
    expect(core.db.prepare("PRAGMA user_version").get()).toEqual(version);
  });
});

/** The real service and script; `lose` cuts the connection after the host did its part, or before it began. */
function real(
  fixture: CleanupFixture,
  lose: (request: { op: string; force?: unknown }) => "before" | "after" | undefined | Promise<undefined>,
  { sessions = [], chats = [], state = "online", local = false }: { sessions?: SessionRecord[]; chats?: StructuredChatSummary[]; state?: HostRuntimeState; local?: boolean } = {},
) {
  const snapshot: AppSnapshot = { tasks: [], stages: [], language: "zh-CN", hosts: [{ host, runtimeState: state, sessions }] };
  const forgetChat = vi.fn(async () => undefined);
  const requests: string[] = [];
  const runner: RemoteCommandRunner = {
    run: async (_host: HostRecord, argv: readonly string[], options: RemoteCommandOptions = {}) => {
      const request = JSON.parse(options.stdin ?? "{}") as { op: string; force?: unknown };
      requests.push(request.op);
      const cut = await lose(request);
      if (cut === "before") throw new RemoteCommandError("lost", 255);
      const { stdout, stderr } = await runPython(argv.slice(1), options.stdin, fixture.home, fixture.env);
      if (cut === "after") throw new RemoteCommandError("lost", 255);
      return { stdout, stderr, exitCode: 0 };
    },
  };
  const service = new WorktreeCleanupService({
    store: new WorktreeCleanupStore({ dataDirectory: join(fixture.root, "data") }), runner,
    host: async () => host, snapshot: () => snapshot, chats: async () => chats, isLocal: () => local, seedRoots: [],
  });
  const clock = { now: Date.now() };
  const jobs = new WorktreeCleanupJobs({
    service, store: new WorktreeCleanupJobStore(new CoreDatabase(":memory:")), host: async () => host, isLocal: () => false,
    localHostId: () => "h1", forgetChat, now: () => clock.now,
  });
  const start = async (repo: string, name: string) => {
    const row = (await service.scan({ hostId: "h1", directories: [repo] })).candidates.find((candidate) => candidate.name === name)!;
    return jobs.start({ id: row.id, token: row.token, acknowledged: true, endSessions: false, deleteBranch: true }, actions);
  };
  return { jobs, service, requests, clock, start, forgetChat };
}

describe.concurrent("WorktreeCleanupJobs with git", () => {
  it("deletes in the background, also when the list is scanned again meanwhile", async ({ fixture, repository: { repo, wt } }) => {
    const { jobs, service, start } = real(fixture, () => undefined);
    expect(await start(repo, "wt-merged")).toHaveProperty("accepted", true);
    await service.scan({ hostId: "h1", directories: [repo] });
    await vi.waitFor(() => expect(jobs.active).toBe(0), 20_000);
    expect(jobs.list()).toMatchObject([{ state: "completed", result: { ok: true, branch: { name: "merged", outcome: "deleted" } } }]);
    expect(existsSync(wt("wt-merged"))).toBe(false);
  });

  it("finds a worktree that was removed though the answer was lost, and deals with its branch once", async ({ fixture, repository: { repo, wt } }) => {
    const { jobs, requests, start } = real(fixture, ({ op }) => op === "remove" ? "after" : undefined);
    await start(repo, "wt-merged");
    await vi.waitFor(() => expect(jobs.active).toBe(0), 20_000);
    expect(jobs.list()).toMatchObject([{ state: "completed", result: { ok: true } }]);
    expect(requests.filter((op) => op === "remove")).toHaveLength(1);
    expect(existsSync(wt("wt-merged"))).toBe(false);
    expect(await fixture.git(repo, "branch", "--list", "merged")).toBe("");
  });

  it("keeps a worktree and its branch when the command never reached the host", async ({ fixture, repository: { repo, wt } }) => {
    const { jobs, clock, start } = real(fixture, ({ op }) => op === "remove" ? "before" : undefined);
    await start(repo, "wt-merged");
    await vi.waitFor(() => expect(jobs.list()[0]?.state).toBe("unknown"), 20_000);
    clock.now += REMOVE_ENDS_WITHIN_MS;
    await vi.waitFor(async () => { await jobs["settle"](); expect(jobs.active).toBe(0); }, 20_000);
    expect(jobs.list()).toMatchObject([{ state: "failed", result: { ok: false } }]);
    expect(existsSync(wt("wt-merged"))).toBe(true);
    expect(await fixture.git(repo, "branch", "--list", "merged")).toContain("merged");
  });

  it.for([
    ["moved", []],
    ["moved and switched to another branch", [["checkout", "-q", "-b", "later"]]],
    ["moved and gone on with on no branch", [["checkout", "-q", "--detach"], ["commit", "-q", "--allow-empty", "-m", "later"]]],
    ["moved, with its repository copied to another disk,", [], "copied"],
    ["moved, with a pointer left where its repository was,", [], "pointer"],
  ] as const)("keeps the chats of a worktree %s before its deletion got to the host", async ([, after, repository], { fixture, repository: { repo, wt } }) => {
    const chat: StructuredChatSummary = { id: "c1", hostId: "h1", cwd: wt("wt-merged"), agent: "claude", title: "t", createdAt: "2026-11-01T00:00:00Z", status: "stopped" };
    // Nothing is asked of the host while it is being moved.
    let away = false;
    const { jobs, start, forgetChat } = real(fixture, ({ op }) => op === "remove" || (op === "settle" && !away) ? "before" : undefined, { chats: [chat] });
    await start(repo, "wt-merged");
    await vi.waitFor(() => expect(jobs.list()[0]?.state).toBe("unknown"), 20_000);
    const moved = join(fixture.root, "moved");
    await fixture.git(repo, "worktree", "move", wt("wt-merged"), moved);
    for (const args of after) await fixture.git(moved, ...args);
    if (repository === "copied") {
      renameSync(join(repo, ".git"), join(fixture.root, "old.git"));
      cpSync(join(fixture.root, "old.git"), join(repo, ".git"), { recursive: true });
    }
    if (repository === "pointer") await fixture.git(repo, "init", "-q", "--separate-git-dir", join(fixture.root, "new.git"));
    expect(await fixture.git(repo, "worktree", "list")).toContain(moved);
    away = true;
    await vi.waitFor(async () => { await jobs["settle"](); expect(jobs.active).toBe(0); }, 20_000);
    expect(jobs.list()).toMatchObject([{ state: "failed", result: { ok: false, error: expect.stringContaining("移到了别的位置") } }]);
    expect(forgetChat).not.toHaveBeenCalled();
  });

  it("settles only what is gone from git and from disk", async ({ fixture, repository: { repo, wt } }) => {
    const common = join(repo, ".git");
    const { worktrees } = await fixture.run({ op: "scan", dirs: [repo] }) as { worktrees: Array<{ path: string; record: unknown }> };
    const { record } = worktrees.find(({ path }) => path === wt("wt-merged"))!;
    const settle = (known: unknown = record) => fixture.run({ op: "settle", common, path: wt("wt-merged"), branch: "merged", record: known, deleteBranch: true });
    expect(await settle()).toMatchObject({ ok: true, removed: false, listed: true });
    rmSync(wt("wt-merged"), { recursive: true });
    expect(await settle()).toMatchObject({ ok: true, removed: false, listed: true });
    await fixture.git(repo, "worktree", "remove", wt("wt-merged"));
    // A branch of that name may be a new one by now: it is never deleted here.
    expect(await settle()).toMatchObject({ ok: true, removed: true, branch: { outcome: "kept", reason: "interrupted" } });
    expect(await fixture.git(repo, "branch", "--list", "merged")).toContain("merged");
    // Without its record, one that was moved would look the same.
    expect(await settle(null)).toMatchObject({ ok: true, removed: false, elsewhere: true });
    await fixture.git(repo, "branch", "-D", "merged");
    expect(await settle()).toMatchObject({ removed: true, branch: { outcome: "deleted" } });
  });
});

describe.concurrent("WorktreeCleanupJobs.discard", () => {
  const discard = async (jobs: WorktreeCleanupJobs, repo: string, path: string, force = false): Promise<string> =>
    jobs.discard(undefined, { repo, path, force }).then(() => "deleted", (error: Error) => error.message);

  it("deletes a clean worktree by any name of its directory, and keeps its branch and its chats", async ({ fixture, repository: { repo, wt } }) => {
    const chat: StructuredChatSummary = { id: "c1", hostId: "h1", cwd: wt("wt-merged"), agent: "claude", title: "t", createdAt: "2026-11-01T00:00:00Z", status: "stopped" };
    const { jobs, forgetChat } = real(fixture, () => undefined, { chats: [chat] });
    symlinkSync(wt("wt-merged"), join(fixture.root, "alias"));
    expect(await discard(jobs, repo, join(fixture.root, "alias"))).toBe("deleted");
    expect(existsSync(wt("wt-merged"))).toBe(false);
    expect(await fixture.git(repo, "branch", "--list", "merged")).toContain("merged");
    expect(forgetChat).not.toHaveBeenCalled();
    expect(jobs.list()).toEqual([]);
    expect(await discard(jobs, repo, wt("wt-merged"))).toContain("已不存在");
    expect(await discard(jobs, repo, repo, true)).toContain("已不存在，或不是");
  });

  it("needs no connection to this Mac, and one to any other host, whose sessions it could not see", async ({ fixture, repository: { repo, wt } }) => {
    expect(await discard(real(fixture, () => undefined, { state: "disconnected" }).jobs, repo, wt("wt-merged"))).toContain("主机未连接");
    expect(await discard(real(fixture, () => undefined, { state: "disconnected", local: true }).jobs, repo, wt("wt-merged"))).toBe("deleted");
  });

  it("deletes the one asked for, not a neighbour whose name differs by a space", async ({ fixture, repository: { repo, wt } }) => {
    const { jobs } = real(fixture, () => undefined);
    const spaced = `${wt("wt-dirty")} `;
    await fixture.git(repo, "worktree", "add", "-q", "-b", "spaced", spaced);
    expect(await discard(jobs, repo, spaced, true)).toBe("deleted");
    expect(existsSync(spaced)).toBe(false);
    expect(existsSync(join(wt("wt-dirty"), "new.txt"))).toBe(true);
  });

  it("does not wait for a deletion in the repository whose end nobody saw", async ({ fixture, repository: { repo, wt } }) => {
    const { jobs, start } = real(fixture, ({ op }) => op === "remove" || op === "settle" ? "before" : undefined);
    await start(repo, "wt-merged");
    await vi.waitFor(() => expect(jobs.list()[0]?.state).toBe("unknown"), 20_000);
    expect(await discard(jobs, repo, wt("wt-dirty"), true)).toContain("还没确认");
    expect(existsSync(wt("wt-dirty"))).toBe(true);
  });

  it("gives up uncommitted files only when forced", async ({ fixture, repository: { repo, wt } }) => {
    const { jobs } = real(fixture, () => undefined);
    expect(await discard(jobs, repo, wt("wt-dirty"))).toMatch(/2 处未提交的改动.*--force/u);
    expect(existsSync(join(wt("wt-dirty"), "new.txt"))).toBe(true);
    expect(await discard(jobs, repo, wt("wt-dirty"), true)).toBe("deleted");
    expect(existsSync(wt("wt-dirty"))).toBe(false);
  });

  it("does not take force as leave for anything else that would go along", async ({ fixture, repository: { repo, wt } }) => {
    const session = { id: "s1", provider: "tmux", hostId: "h1", remoteSessionId: "s1", runtimeState: "idle", displayName: "agent", cwd: wt("wt-unpushed") } as SessionRecord;
    const { jobs } = real(fixture, () => undefined, { sessions: [session] });
    await fixture.git(join(fixture.root), "init", "-q", join(wt("wt-merged"), "node_modules", "@scope", "pkg"));
    await fixture.git(join(wt("wt-sub"), "sub"), "commit", "-q", "--allow-empty", "-m", "only here");
    for (const [name, reason] of Object.entries({
      "wt-locked": "锁定", "wt-detached": "不属于任何分支", "wt-outer": "里面还有别的", "wt-unpushed": "（agent）", "wt-merged": "@scope/pkg", "wt-sub": "没推送的提交",
    })) {
      expect(await discard(jobs, repo, wt(name), true), name).toContain(reason);
      expect(existsSync(wt(name)), name).toBe(true);
    }
    fixture.fakeTmux([{ session: "mine", pane: "%7", path: wt("wt-ignored") }]);
    expect(await discard(jobs, repo, wt("wt-ignored"), true)).toContain("（mine）");
  });

  it("gives git no --force nobody asked for, so a worktree with submodules stays", async ({ fixture, repository: { repo, wt } }) => {
    const sub = join(wt("wt-sub"), "sub");
    const { jobs } = real(fixture, () => undefined);
    expect(await discard(jobs, repo, wt("wt-sub"))).toContain("子模块");
    await fixture.git(wt("wt-sub"), "submodule", "deinit", "-q", "-f", "sub");
    expect(await discard(jobs, repo, wt("wt-sub"))).toContain("子模块");
    await fixture.git(wt("wt-sub"), "submodule", "update", "-q", "--init");
    expect(existsSync(join(sub, ".git"))).toBe(true);

    const forced: unknown[] = [];
    const seen = real(fixture, ({ op, force }) => { if (op === "remove") forced.push(force); return undefined; });
    expect(await discard(seen.jobs, repo, wt("wt-merged"))).toBe("deleted");
    expect(await discard(seen.jobs, repo, wt("wt-sub"), true)).toBe("deleted");
    expect(forced).toEqual([false, true]);
  });

  it("deletes submodules whose commits are all on their remotes, and looks again at the last moment", async ({ fixture, repository: { repo, wt } }) => {
    const sub = join(wt("wt-sub"), "sub");
    const late = real(fixture, async ({ op }) => {
      if (op === "remove") await fixture.git(sub, "commit", "-q", "--allow-empty", "-m", "meanwhile");
      return undefined;
    });
    // Made here and named by nothing but a local tag since.
    await fixture.git(sub, "checkout", "-q", "--detach");
    await fixture.git(sub, "commit", "-q", "--allow-empty", "-m", "tagged here");
    await fixture.git(sub, "tag", "mine");
    await fixture.git(sub, "checkout", "-q", "main");
    expect(await discard(late.jobs, repo, wt("wt-sub"), true)).toContain("没推送的提交");
    // So long ago that the log of where HEAD was has dropped it, with all before it.
    const log = join((await fixture.git(sub, "rev-parse", "--absolute-git-dir")).trim(), "logs", "HEAD");
    await fixture.git(sub, "checkout", "-q", "--detach");
    await fixture.git(sub, "checkout", "-q", "main");
    const whole = readFileSync(log, "utf8");
    writeFileSync(log, whole.split("\n").slice(-3).join("\n"));
    expect((await fixture.git(sub, "rev-list", "--no-walk", "--reflog")).split("\n")).not.toContain((await fixture.git(sub, "rev-parse", "mine")).trim());
    expect(await discard(late.jobs, repo, wt("wt-sub"), true)).toContain("没推送的提交");
    writeFileSync(log, whole);
    await fixture.git(sub, "tag", "-d", "mine");
    // A tag fetched along names a commit on no branch: not the worktree's own work.
    await fixture.git(sub, "tag", "v1", (await fixture.git(sub, "commit-tree", "-m", "tagged", "HEAD^{tree}")).trim());
    expect(await discard(late.jobs, repo, wt("wt-sub"), true)).toContain("有了变化");
    await fixture.git(sub, "reset", "-q", "--hard", "origin/main");
    fixture.write(join(sub, "s.txt"), "stashed\n");
    await fixture.git(sub, "stash");
    const { jobs } = real(fixture, () => undefined);
    expect(await discard(jobs, repo, wt("wt-sub"), true)).toContain("没推送的提交");
    await fixture.git(sub, "stash", "drop");
    // Out of the checkout, its repository is still in the worktree's git directory.
    await fixture.git(wt("wt-sub"), "submodule", "deinit", "-q", "-f", "sub");
    expect(await discard(jobs, repo, wt("wt-sub"), true)).toBe("deleted");
  });
});

it("names what a rollback would delete along with a failed run's worktree", async ({ fixture, repository: { repo, wt } }) => {
  const look = (name: string, run = async (argv: readonly string[], { stdin }: { stdin: string }) => runPython(argv.slice(1), stdin, fixture.home, fixture.env)) =>
    worktreeBystanders(run, repo, wt(name));
  expect(await look("wt-dirty")).toBeUndefined();
  expect(await look("wt-sub")).toBeUndefined();
  expect(await look("wt-outer")).toContain(`another repository: ${join(wt("wt-outer"), "inner")}`);
  await fixture.git(fixture.root, "init", "-q", join(wt("wt-merged"), "node_modules", "pkg"));
  expect(await look("wt-merged")).toContain("node_modules/pkg");
  await fixture.git(join(wt("wt-sub"), "sub"), "commit", "-q", "--allow-empty", "-m", "only here");
  expect(await look("wt-sub")).toContain("submodule");
  expect(await look("none")).toContain("could not check");
  expect(await look("wt-dirty", async () => { throw new Error("no python3"); })).toContain("could not check");
});
