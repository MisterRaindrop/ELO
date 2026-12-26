// The overview script runs for real against throwaway repositories: the same argv and stdin the
// ssh runner would send, executed here with HOME pointing at a temporary directory.
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AppSnapshot, HostRecord } from "../../shared/contracts";
import type { RemoteCommandOptions, RemoteCommandResult, RemoteCommandRunner } from "../remote";
import { parseWorktreeOverview, parseWorktreeOverviewInput, WorktreeOverviewService } from "./worktree-overview";

const host = { id: "host-1", displayName: "host-a" } as HostRecord;

class LocalRunner implements RemoteCommandRunner {
  readonly calls: Array<{ argv: string[]; stdin?: string }> = [];
  constructor(private readonly env: NodeJS.ProcessEnv) {}
  run(_host: HostRecord, argv: readonly string[], options: RemoteCommandOptions = {}): Promise<RemoteCommandResult> {
    this.calls.push({ argv: [...argv], ...(options.stdin !== undefined ? { stdin: options.stdin } : {}) });
    return new Promise((resolve, reject) => {
      const child = execFile(argv[0], argv.slice(1), { env: this.env, encoding: "utf8", timeout: options.timeoutMs ?? 20_000 }, (error, stdout, stderr) => {
        if (error) reject(new Error(`${error.message}\n${stderr}`));
        else resolve({ stdout, stderr, exitCode: 0 });
      });
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(options.stdin ?? "");
    });
  }
}

const snapshot = (state: "online" | "offline" = "online") => ({ hosts: [{ host, runtimeState: state, sessions: [] }] }) as unknown as AppSnapshot;

describe("WorktreeOverviewService", () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "moshi-worktree-overview-")));
  const home = join(scratch, "home");
  const repo = join(scratch, "example-repo");
  const moshi = join(home, ".moshi", "worktrees", "example-repo-1a2b3c4d");
  const external = join(scratch, "codex-task", "example-repo-review");
  const hidden = join(scratch, "codex-task", "example-repo-old");
  const env = { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-C", cwd, ...args], { env, encoding: "utf8" }).trim();

  beforeAll(() => {
    mkdirSync(home);
    mkdirSync(join(repo, "src"), { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.email", "t@e");
    git(repo, "config", "user.name", "T");
    writeFileSync(join(repo, "README"), "base\n");
    writeFileSync(join(repo, "src", "a.c"), "int a;\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "base");
    git(repo, "worktree", "add", "-q", "-b", "moshi/1a2b3c4d", moshi);
    git(repo, "worktree", "add", "-q", "-b", "review", external);
    git(repo, "worktree", "add", "-q", "--detach", hidden);
    // An upstream two commits behind the Moshi worktree's branch, one ahead of it.
    const remote = join(scratch, "remote.git");
    execFileSync("git", ["init", "-q", "--bare", remote], { env });
    git(repo, "remote", "add", "origin", remote);
    git(repo, "push", "-q", "origin", "main:refs/heads/moshi/1a2b3c4d");
    git(moshi, "branch", "-q", "--set-upstream-to", "origin/moshi/1a2b3c4d");
    writeFileSync(join(moshi, "one"), "1\n");
    git(moshi, "add", "one");
    git(moshi, "commit", "-q", "-m", "one");
    writeFileSync(join(moshi, "two"), "2\n");
    git(moshi, "add", "two");
    git(moshi, "commit", "-q", "-m", "two");
    // Uncommitted in the Moshi worktree and the main checkout; the external one is clean.
    writeFileSync(join(moshi, "scratch.txt"), "untracked\n");
    writeFileSync(join(repo, "README"), "changed\n");
  });

  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  it("says where each directory is, lists the repository's worktrees and reads the status of those the sidebar can show", async () => {
    const runner = new LocalRunner(env);
    const service = new WorktreeOverviewService({ runner, host: async () => host, snapshot: () => snapshot(), now: () => 1_000 });
    // A link to the main checkout is its top level too, once resolved.
    const link = join(scratch, "app-link");
    symlinkSync(repo, link);
    const overview = await service.overview({ hostId: host.id, directories: [join(repo, "src"), moshi, "/nowhere", scratch, link], shown: [external] });
    expect(overview.directories).toEqual({
      [join(repo, "src")]: { repo, worktree: repo },
      [moshi]: { repo, worktree: moshi, top: true },
      [link]: { repo, worktree: repo, top: true },
    });
    expect(overview.repos).toHaveLength(1);
    const [entry] = overview.repos;
    expect(entry.path).toBe(repo);
    const byPath = new Map(entry.worktrees.map((worktree) => [worktree.path, worktree]));
    expect(byPath.get(repo)).toMatchObject({ main: true, branch: "main", moshi: false, status: { dirty: true } });
    expect(byPath.get(repo)?.activityAt).toBeGreaterThan(0);
    expect(byPath.get(moshi)).toMatchObject({ main: false, branch: "moshi/1a2b3c4d", moshi: true, status: { dirty: true, upstream: "origin/moshi/1a2b3c4d", ahead: 2, behind: 0 } });
    expect(byPath.get(moshi)?.activityAt).toBeGreaterThan(0);
    expect(byPath.get(external)).toMatchObject({ main: false, branch: "review", moshi: false, status: { dirty: false } });
    expect(byPath.get(external)?.activityAt).toBeGreaterThan(0);
    // Made outside Moshi, not shown and nobody in it: listed without a status read.
    expect(byPath.get(hidden)).toMatchObject({ main: false, moshi: false });
    expect(byPath.get(hidden)?.branch).toBeUndefined();
    expect(byPath.get(hidden)?.status).toBeUndefined();
    expect(byPath.get(hidden)?.head).toMatch(/^[0-9a-f]{40}$/u);
    // One command for the host; the directories travel on stdin, never in the script.
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0].argv.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(runner.calls[0].argv.slice(3)).toEqual(["moshi-worktrees"]);
    expect(runner.calls[0].stdin).toBe(`D ${join(repo, "src")}\nD ${moshi}\nD /nowhere\nD ${scratch}\nD ${link}\nS ${external}\n`);
  });

  it("prioritizes a late active tree within the host budget and uses one status query per tree", async () => {
    const bin = join(scratch, "fake-bin");
    mkdirSync(bin);
    const paths = Array.from({ length: 46 }, (_, i) => join(scratch, "tree " + i));
    for (const path of paths) mkdirSync(path);
    const active = paths.at(-1)!;
    const log = join(bin, "log");
    writeFileSync(join(bin, "trees"), paths.map(path => "worktree " + path + "\nHEAD abcdef1\n\n").join(""));
    writeFileSync(join(bin, "git"), `#!/bin/sh
case "$1:$3" in
  rev-parse:*) pwd; echo "$HOME" ;;
  -C:worktree) cat "$BIN/trees" ;;
  -C:status) echo "$2" >> "$BIN/log"; echo '# branch.head branch' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
    const runner = new LocalRunner({ ...env, BIN: bin, PATH: bin + ":" + process.env.PATH });
    const state = snapshot();
    state.hosts[0].sessions = [{ cwd: active, runtimeState: "working" }] as typeof state.hosts[0]["sessions"];
    const service = new WorktreeOverviewService({ runner, host: async () => host, snapshot: () => state });
    const answer = await service.overview({ hostId: host.id, directories: paths });
    const reads = readFileSync(log, "utf8").trim().split("\n");
    expect(reads).toHaveLength(40);
    expect(reads.slice(0, 2)).toContain(active);
    expect(answer.repos[0].worktrees).toHaveLength(46);
    expect(answer.repos[0].worktrees.at(-1)?.status).toEqual({ dirty: false });
    expect(answer.repos[0].worktrees[44].activityAt).toBeUndefined();
    service.forget(host.id);
    expect(service["hosts"].size).toBe(0);
  });

  it("reuses an answer for the same question for a while, and asks again when forced or forgotten", async () => {
    const runner = new LocalRunner(env);
    let now = 0;
    const service = new WorktreeOverviewService({ runner, host: async () => host, snapshot: () => snapshot(), now: () => now });
    const input = { hostId: host.id, directories: [repo] };
    const first = await service.overview(input);
    now = 10_000;
    expect(await service.overview(input)).toBe(first);
    expect(runner.calls).toHaveLength(1);
    // Two windows asking at once share one read.
    now = 30_000;
    const [a, b] = await Promise.all([service.overview(input), service.overview(input)]);
    expect(a).toBe(b);
    expect(runner.calls).toHaveLength(2);
    await service.overview({ ...input, force: true });
    expect(runner.calls).toHaveLength(3);
    service.forget(host.id);
    await service.overview(input);
    expect(runner.calls).toHaveLength(4);
    // Other directories are another question.
    await service.overview({ hostId: host.id, directories: [repo, moshi] });
    expect(runner.calls).toHaveLength(5);
  });

  it("shares the promise for reordered paths in a running or queued read", async () => {
    const run = vi.fn<RemoteCommandRunner["run"]>().mockResolvedValue({ stdout: "MOSHI_WORKTREES\n/r\n", stderr: "", exitCode: 0 });
    const service = new WorktreeOverviewService({ runner: { run }, host: async () => host, snapshot: () => snapshot() });
    const ask = (directories: string[], shown: string[]) => service.overview({ hostId: host.id, directories, shown });
    const running = ask(["/a", "/b"], ["/w"]);
    const queued = ask(["/c", "/d"], ["/x"]);
    expect(ask(["/b/", "/a"], ["/w"])).toBe(running);
    expect(ask(["/d", "/c"], ["/x"])).toBe(queued);
    await Promise.all([running, queued]);
    expect(run).toHaveBeenCalledTimes(2);
    await expect(service.overview({})).rejects.toThrow("Invalid host");
  });

  it("coalesces simultaneous forced refreshes and reads again after an active scan", async () => {
    const result = { stdout: "MOSHI_WORKTREES\n/r\n", stderr: "", exitCode: 0 };
    let finish!: (value: RemoteCommandResult) => void;
    const run = vi.fn<RemoteCommandRunner["run"]>()
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValue(result);
    const service = new WorktreeOverviewService({ runner: { run }, host: async () => host, snapshot: () => snapshot() });
    const force = () => service.overview({ hostId: host.id, directories: ["/a"], force: true });
    const first = force();
    expect(force()).toBe(first);
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    const fresh = force();
    expect(fresh).not.toBe(first);
    expect(force()).toBe(fresh);
    finish(result);
    await Promise.all([first, fresh]);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("keeps alternating reads briefly and invalidates all of them on a host change", async () => {
    const run = vi.fn<RemoteCommandRunner["run"]>().mockResolvedValue({ stdout: "MOSHI_WORKTREES\n/r\n", stderr: "", exitCode: 0 });
    let now = 0;
    const service = new WorktreeOverviewService({ runner: { run }, host: async () => host, snapshot: () => snapshot(), now: () => now });
    const ask = (path: string, force = false) => service.overview({ hostId: host.id, directories: [path], force });
    const a = await ask("/a");
    const b = await ask("/b");
    now = 500;
    expect(await ask("/a")).toBe(a);
    expect(await ask("/b")).toBe(b);
    expect(run).toHaveBeenCalledTimes(2);
    now = 1_001;
    expect(await ask("/a")).not.toBe(a);
    const refreshed = await ask("/b", true);
    await ask("/a");
    expect(run).toHaveBeenCalledTimes(5);
    service.forget(host.id);
    expect(await ask("/b")).not.toBe(refreshed);
    expect(run).toHaveBeenCalledTimes(6);
  });

  it("reads again for callers arriving after invalidation while a read is running", async () => {
    const result = { stdout: "MOSHI_WORKTREES\n/r\n", stderr: "", exitCode: 0 };
    let completeFirst!: (value: RemoteCommandResult) => void;
    const run = vi.fn<RemoteCommandRunner["run"]>()
      .mockImplementationOnce(() => new Promise((resolve) => { completeFirst = resolve; }))
      .mockResolvedValue(result);
    let now = 1;
    const service = new WorktreeOverviewService({ runner: { run }, host: async () => host, snapshot: () => snapshot(), now: () => now });
    const input = { hostId: host.id, directories: [repo] };
    const first = service.overview(input);
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    now = 2;
    service.forget(host.id);
    const fresh = service.overview(input);
    expect(run).toHaveBeenCalledOnce();
    completeFirst(result);
    expect((await first).checkedAt).toBe(1);
    expect((await fresh).checkedAt).toBe(2);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("runs one read per host at a time, folding what others ask for meanwhile into the one read after it", async () => {
    const pending: Array<{ stdin: string; answer(stdout: string): void }> = [];
    const runner: RemoteCommandRunner = {
      run: vi.fn((_host: HostRecord, _argv: readonly string[], options: RemoteCommandOptions = {}) => new Promise<RemoteCommandResult>((resolve) => {
        pending.push({ stdin: options.stdin ?? "", answer: (stdout) => resolve({ stdout, stderr: "", exitCode: 0 }) });
      })),
    };
    let now = 0;
    const service = new WorktreeOverviewService({ runner, host: async () => host, snapshot: () => snapshot(), now: () => now });
    const reply = (directory: string) => `MOSHI_WORKTREES\n/r\nD\n${directory}\n/r\n/r/.git\n/r\nR\n/r/.git\nW\n/r\n1\nrefs/heads/main\nabcdef1\n0\n0\n0\n0\n`;
    const settle = async () => { for (let index = 0; index < 5; index += 1) await Promise.resolve(); };
    const first = service.overview({ hostId: host.id, directories: ["/a"] });
    await settle();
    // Another window, a cd in a shell, a worktree shown: none starts a second command now.
    const second = service.overview({ hostId: host.id, directories: ["/b"] });
    const third = service.overview({ hostId: host.id, directories: ["/c"], shown: ["/w"] });
    const same = service.overview({ hostId: host.id, directories: ["/a"] });
    await settle();
    expect(pending).toHaveLength(1);
    now = 1_000;
    pending[0].answer(reply("/a"));
    expect(await first).toBe(await same);
    await settle();
    // One read next, for everything asked for meanwhile that the first did not cover.
    expect(pending).toHaveLength(2);
    expect(pending[1].stdin).toBe("D /b\nD /c\nS /w\n");
    pending[1].answer(reply("/b"));
    const [b, c] = await Promise.all([second, third]);
    expect(b).toBe(c);
    expect(b.checkedAt).toBe(1_000);
    // That newest answer serves any of them while it is fresh; nothing older replaces it.
    expect(await service.overview({ hostId: host.id, directories: ["/b", "/c"], shown: ["/w"] })).toBe(b);
    expect(pending).toHaveLength(2);
  });

  it("answers each caller only from a read that covered all it asked for, in as many bounded reads as that takes", async () => {
    const pending: Array<{ stdin: string; answer(stdout: string): void }> = [];
    const runner: RemoteCommandRunner = {
      run: vi.fn((_host: HostRecord, _argv: readonly string[], options: RemoteCommandOptions = {}) => new Promise<RemoteCommandResult>((resolve) => {
        pending.push({ stdin: options.stdin ?? "", answer: (stdout) => resolve({ stdout, stderr: "", exitCode: 0 }) });
      })),
    };
    let now = 0;
    const service = new WorktreeOverviewService({ runner, host: async () => host, snapshot: () => snapshot(), now: () => now });
    const settle = async () => { for (let index = 0; index < 5; index += 1) await Promise.resolve(); };
    const many = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `/${prefix}/${index}`);
    const asked = { a: many("a", 300), b: many("b", 300), c: many("c", 300) };
    const read = (index: number) => pending[index].stdin.split("\n").filter(Boolean);
    // Each reply names its read, so an answer tells which read it came from.
    const reply = (index: number) => {
      now += 1;
      pending[index].answer(`MOSHI_WORKTREES\n/r\nD\n/read-${index}\n/r\n/r/.git\n/r\nR\n/r/.git\nW\n/r\n1\nrefs/heads/main\nabcdef1\n0\n0\n0\n0\n`);
    };
    const a = service.overview({ hostId: host.id, directories: asked.a });
    await settle();
    const b = service.overview({ hostId: host.id, directories: asked.b });
    const c = service.overview({ hostId: host.id, directories: asked.c });
    // Two shown lists that do not fit one read together either.
    const shownA = many("w", 150);
    const shownB = many("v", 150);
    const d = service.overview({ hostId: host.id, directories: ["/a/0"], shown: shownA });
    const e = service.overview({ hostId: host.id, directories: ["/a/0"], shown: shownB });
    await settle();
    expect(pending).toHaveLength(1);
    const whoseRead = new Map<string, number>();
    const done = (name: string) => (result: { directories: Record<string, unknown> }) => {
      whoseRead.set(name, Number(Object.keys(result.directories)[0]?.slice("/read-".length)));
    };
    void a.then(done("a")); void b.then(done("b")); void c.then(done("c")); void d.then(done("d")); void e.then(done("e"));
    for (let index = 0; index < 6 && index < pending.length + 1; index += 1) {
      if (!pending[index]) break;
      // Every read stays within the bounds.
      expect(read(index).filter((line) => line.startsWith("D ")).length).toBeLessThanOrEqual(300);
      expect(read(index).filter((line) => line.startsWith("S ")).length).toBeLessThanOrEqual(200);
      reply(index);
      await settle();
    }
    await Promise.all([a, b, c, d, e]);
    // Each caller's answer came from a read that asked about everything it asked about.
    const covered = (name: string, wanted: string[]) => {
      const stdin = pending[whoseRead.get(name)!].stdin;
      expect(wanted.every((line) => stdin.includes(`${line}\n`)), name).toBe(true);
    };
    covered("a", asked.a.map((path) => `D ${path}`));
    covered("b", asked.b.map((path) => `D ${path}`));
    covered("c", asked.c.map((path) => `D ${path}`));
    covered("d", shownA.map((path) => `S ${path}`));
    covered("e", shownB.map((path) => `S ${path}`));
  });

  it("settles the callers of a read whose host lookup fails, and keeps reading for the next ones", async () => {
    const runner = new LocalRunner(env);
    const lookup = vi.fn()
      .mockRejectedValueOnce(new Error("hosts.json is locked"))
      .mockResolvedValue(host);
    const service = new WorktreeOverviewService({ runner, host: lookup, snapshot: () => snapshot() });
    const within = <T,>(promise: Promise<T>) => Promise.race([
      promise.then((value) => ({ settled: "resolved" as const, value }), (error: unknown) => ({ settled: "rejected" as const, error })),
      new Promise<{ settled: "pending" }>((resolve) => setTimeout(() => resolve({ settled: "pending" }), 2_000)),
    ]);
    const failed = await within(service.overview({ hostId: host.id, directories: [repo] }));
    expect(failed).toMatchObject({ settled: "rejected", error: expect.objectContaining({ message: expect.stringContaining("hosts.json is locked") }) });
    // The host's queue goes on: the next caller gets a real read.
    const next = await within(service.overview({ hostId: host.id, directories: [repo] }));
    expect(next).toMatchObject({ settled: "resolved", value: { repos: [expect.objectContaining({ path: repo })] } });
  });

  it("runs nothing on a host it cannot reach, keeping the last answer marked with why", async () => {
    const runner = new LocalRunner(env);
    let state: "online" | "offline" = "online";
    const service = new WorktreeOverviewService({ runner, host: async () => host, snapshot: () => snapshot(state) });
    const online = await service.overview({ hostId: host.id, directories: [repo] });
    state = "offline";
    const offline = await service.overview({ hostId: host.id, directories: [repo], force: true });
    expect(offline).toEqual({ ...online, error: "主机未连接" });
    expect(runner.calls).toHaveLength(1);
    const failing = new WorktreeOverviewService({ runner: { run: vi.fn(async () => { throw new Error("ssh: timed out"); }) }, host: async () => host, snapshot: () => snapshot() });
    expect(await failing.overview({ hostId: host.id, directories: [repo] })).toMatchObject({ repos: [], error: "主机响应超时，worktree 状态没有更新" });
  });
});

describe("parseWorktreeOverviewInput", () => {
  it("keeps absolute (or ~) paths once, and refuses a request without a host", () => {
    expect(parseWorktreeOverviewInput({ hostId: "h", directories: ["/a/", "/a", "~/x", "rel", "/b\nc", 4], shown: ["/w", "~/w"] }))
      .toEqual({ hostId: "h", directories: ["/a", "~/x"], shown: ["/w"], force: false });
    expect(() => parseWorktreeOverviewInput({ directories: [] })).toThrow("Invalid host");
  });
});

describe("parseWorktreeOverview", () => {
  it("parses optional A activity timestamps in epoch seconds as milliseconds", () => {
    const stdout = "MOSHI_WORKTREES\n/home/u/.moshi/worktrees\nR\n/r/.git\nW\n/r/wt\n0\nrefs/heads/feat\nabcdef1\n0\n0\n0\n1\nA\n1700000000\nS\n0\n\n\n";
    expect(parseWorktreeOverview("h", stdout, 5).repos[0].worktrees[0]).toMatchObject({
      path: "/r/wt",
      branch: "feat",
      moshi: true,
      activityAt: 1_700_000_000_000,
      status: { dirty: false },
    });
  });

  it("stops at the first record that does not fit", () => {
    const stdout = "noise\nMOSHI_WORKTREES\n/home/u/.moshi/worktrees\nR\n/r/.git\nW\n/r\n1\nrefs/heads/main\nabcdef1\n0\n0\n0\n0\nS\n?\n\n\nW\nbroken";
    expect(parseWorktreeOverview("h", stdout, 5)).toEqual({
      hostId: "h",
      directories: {},
      repos: [{ path: "/r", worktrees: [{ path: "/r", main: true, branch: "main", head: "abcdef1", bare: false, locked: false, prunable: false, moshi: false }] }],
      checkedAt: 5,
    });
    expect(() => parseWorktreeOverview("h", "nothing", 5)).toThrow("读不懂");
  });
});
