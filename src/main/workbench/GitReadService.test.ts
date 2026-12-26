import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, LocalHostRunner, makeScratch } from "./git-actions/git-actions-test-support";
import { describe, expect, it, vi } from "vitest";

import type { HostRecord } from "../../shared/contracts";
import type { RemoteCommandRunner } from "../remote";
import {
  GitReadService,
  parseGitCommitFiles,
  mergeGitNumstat,
  parseBranch,
  parseGitLog,
  parseGitStatus,
  parseRepositoryDiscovery,
} from "./GitReadService";

const host: HostRecord = {
  id: "host-1",
  displayName: "host-b",
  address: "192.0.2.20",
  sshPort: 22,
  username: "root",
  authKind: "ssh-agent",
  preferredTransport: "mosh",
  createdAt: "2026-09-08T00:00:00.000Z",
  updatedAt: "2026-09-08T00:00:00.000Z",
};

function b64(value: string): string {
  return Buffer.from(value).toString("base64");
}

describe("GitReadService", () => {
  it.each(["f".repeat(64), "", "unborn", "not base64!"])("inspects SHA-256 and missing or malformed HEAD safely: %s", async value => {
    const run = vi.fn(async (_host, argv: string[]) => {
      if (argv.includes("moshi-hub-git")) return { stdout: `OK\t${b64("/repo")}\t${b64("/repo")}\n`, stderr: "", exitCode: 0 };
      if (argv.includes("moshi-hub-git-branch")) return { stdout: `BRANCH\t${b64("main")}\t${value === "not base64!" ? value : b64(value)}\n`, stderr: "", exitCode: 0 };
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    const result = await new GitReadService({ run }).inspect(host, "/repo");
    expect(result.branch).toBe("main");
    if (value.length === 64) expect(result.headHash).toBe(value);
    else expect(result).not.toHaveProperty("headHash");
  });

  it("inspects a repository without interpolating its path into scripts", async () => {
    const run = vi.fn()
      .mockResolvedValueOnce({
        stdout: `OK\t${b64("/srv/project/src")}\t${b64("/srv/project")}\n`,
        stderr: "",
        exitCode: 0,
      })
      .mockResolvedValueOnce({ stdout: "refs/heads/feature/v3\nrefs/remotes/origin/main\n", stderr: "", exitCode: 0 })
      .mockResolvedValueOnce({ stdout: `BRANCH\t${b64("feature/v3")}\n`, stderr: "", exitCode: 0 })
      .mockResolvedValueOnce({ stdout: " M src/a.ts\0R  new.md\0old.md\0", stderr: "", exitCode: 0 })
      .mockResolvedValueOnce({
        stdout: "abc123\x1fabc123\x1fparent\x1fAlice\x1f2026-09-12T10:00:00+08:00\x1fHEAD -> feature/v3, origin/feature/v3\x1fBuild V3\x1e",
        stderr: "",
        exitCode: 0,
      });
    const service = new GitReadService({ run } satisfies RemoteCommandRunner);

    await expect(service.inspect(host, "/srv/project; echo nope")).resolves.toEqual({
      directory: "/srv/project/src",
      repositoryPath: "/srv/project",
      branch: "feature/v3",
      branches: ["refs/heads/feature/v3", "refs/remotes/origin/main"],
      detached: false,
      changes: [
        { path: "src/a.ts", indexStatus: " ", worktreeStatus: "M" },
        { path: "new.md", originalPath: "old.md", indexStatus: "R", worktreeStatus: " " },
      ],
      commits: [{
        hash: "abc123",
        shortHash: "abc123",
        parentHashes: ["parent"],
        authorName: "Alice",
        authoredAt: "2026-09-12T10:00:00+08:00",
        refs: ["HEAD -> feature/v3", "origin/feature/v3"],
        subject: "Build V3",
      }],
      hasMoreCommits: false,
    });
    expect(run.mock.calls[0][1].at(-1)).toBe("/srv/project; echo nope");
    expect(run.mock.calls[0][1][2]).not.toContain("echo nope");
    expect(run.mock.calls[3][1]).toContain("--untracked-files=normal");
  });

  it("represents a normal non-Git directory as an empty state", async () => {
    const run = vi.fn().mockResolvedValue({
      stdout: `NONE\t${b64("/srv/no-repo")}\n`,
      stderr: "",
      exitCode: 0,
    });
    const service = new GitReadService({ run } satisfies RemoteCommandRunner);

    await expect(service.inspect(host, "/srv/no-repo")).resolves.toEqual({
      directory: "/srv/no-repo",
      detached: false,
      changes: [],
      commits: [],
      hasMoreCommits: false,
    });
    expect(run).toHaveBeenCalledOnce();
  });

  it("throws instead of returning non-Git when git discovery fails (e.g. dubious ownership)", async () => {
    const run = vi.fn().mockResolvedValue({
      stdout: `ERROR\tGIT_FAILED\t${b64("fatal: detected dubious ownership in repository at '/srv/project'")}\n`,
      stderr: "",
      exitCode: 0,
    });
    const service = new GitReadService({ run } satisfies RemoteCommandRunner);

    await expect(service.inspect(host, "/srv/project")).rejects.toThrow("dubious ownership");
    expect(run.mock.calls[0][1][2]).toContain("not a git repository");
    expect(run.mock.calls[0][1][2]).toContain("GIT_FAILED");
  });

  it("reads commit history in bounded pages and reports when another page exists", async () => {
    const history = Array.from({ length: 201 }, (_, index) => {
      const hash = index.toString(16).padStart(40, "0");
      return `${hash}\x1f${hash.slice(0, 7)}\x1f\x1fAlice\x1f2026-09-12T10:00:00+08:00\x1f\x1fCommit ${index}\x1e`;
    }).join("");
    const run = vi.fn()
      .mockResolvedValueOnce({
        stdout: `OK\t${b64("/srv/project")}\t${b64("/srv/project")}\n`,
        stderr: "",
        exitCode: 0,
      })
      .mockResolvedValueOnce({ stdout: "refs/heads/main\n", stderr: "", exitCode: 0 })
      .mockResolvedValueOnce({ stdout: `BRANCH\t${b64("main")}\n`, stderr: "", exitCode: 0 })
      .mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 0 })
      .mockResolvedValueOnce({ stdout: history, stderr: "", exitCode: 0 });
    const service = new GitReadService({ run } satisfies RemoteCommandRunner);

    const result = await service.inspect(host, "/srv/project", 200);

    expect(result.commits).toHaveLength(200);
    expect(result.hasMoreCommits).toBe(true);
    expect(run.mock.calls[4][1].slice(-4)).toEqual(["/srv/project", "200", "201", ""]);
  });

  it("only reads discovery and log for continuation pages and refreshes worktree data on demand", async () => {
    let changed = "a";
    let missing = false;
    const run = vi.fn(async (_host, argv: readonly string[]) => {
      const stdout = argv.includes("moshi-hub-git") ? `OK\t${b64("/repo")}\t${b64("/repo")}\n`
        : argv.includes("for-each-ref") ? "refs/heads/main\n"
        : argv.includes("moshi-hub-git-branch") ? `BRANCH\t${b64("main")}\n`
        : argv.includes("status") ? ` M ${changed}\0`
        : missing ? "MISSING_REF\n" : "";
      return { stdout, stderr: "", exitCode: 0 };
    });
    const service = new GitReadService({ run });
    const page = () => service.inspect(host, "/repo", 200, "refs/heads/main");
    const first = await service.inspect(host, "/repo", 0, "refs/heads/main");
    changed = "b";
    run.mockClear();
    await expect(page()).resolves.toEqual(first);
    expect(run.mock.calls.map(([, argv]) => argv[3])).toEqual(["moshi-hub-git", "moshi-hub-git-log"]);
    missing = true;
    await expect(page()).rejects.toThrow("已不存在");
    missing = false;
    const next = { changes: [{ path: "b" }] };
    await expect(service.inspect({ ...host, address: "other" }, "/repo", 200)).resolves.toMatchObject(next);
    await expect(service.inspect(host, "/repo")).resolves.toMatchObject(next);
    changed = "c";
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60_000);
    try {
      await expect(page()).resolves.toMatchObject({ changes: [{ path: "c" }] });
    } finally {
      clock.mockRestore();
    }
  });

  it.each(["moshi-hub-git", "moshi-hub-git-log"])("keeps the newest first page when an older %s request finishes late", async delayed => {
    let release!: () => void;
    let notify!: () => void;
    const blocked = new Promise<void>(resolve => { notify = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    let branch = "old";
    let delayedOnce = false;
    const run = vi.fn(async (_host, argv: readonly string[]) => {
      const name = branch;
      if (!delayedOnce && argv.includes(delayed)) {
        delayedOnce = true;
        notify();
        await wait;
      }
      const stdout = argv.includes("moshi-hub-git") ? `OK\t${b64("/repo")}\t${b64("/repo")}\n`
        : argv.includes("for-each-ref") ? `refs/heads/${name}\n`
        : argv.includes("moshi-hub-git-branch") ? `BRANCH\t${b64(name)}\n`
        : argv.includes("status") ? ` M ${name}\0` : "";
      return { stdout, stderr: "", exitCode: 0 };
    });
    const service = new GitReadService({ run });
    const older = service.inspect(host, "/repo");
    await blocked;
    branch = "new";
    const latest = await service.inspect(host, "/repo");
    expect(latest.branch).toBe("new");
    branch = "old";
    release();
    expect((await older).branch).toBe("old");
    run.mockClear();
    await expect(service.inspect(host, "/repo", 200)).resolves.toEqual(latest);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("reads the selected branch history without changing the checkout", async () => {
    const run = vi.fn().mockImplementation(async (_host, argv: string[]) => {
      if (argv.includes("moshi-hub-git")) return { stdout: `OK\t${b64("/srv/project")}\t${b64("/srv/project")}\n` };
      if (argv.includes("for-each-ref")) return { stdout: "refs/heads/main\nrefs/heads/topic\n" };
      if (argv.includes("moshi-hub-git-branch")) return { stdout: `BRANCH\t${b64("main")}\n` };
      return { stdout: "" };
    });
    const service = new GitReadService({ run } satisfies RemoteCommandRunner);
    const status = await service.inspect(host, "/srv/project", 0, "refs/heads/topic");
    expect(status).toMatchObject({ branch: "main", historyRef: "refs/heads/topic" });
    expect(run.mock.calls.find(([, argv]) => argv.includes("moshi-hub-git-log"))?.[1].at(-1)).toBe("refs/heads/topic");
    await expect(service.inspect(host, "/srv/project", 0, "refs/heads/missing")).rejects.toThrow("已不存在");
  });

  it("reads the branch list together with the rest unless a chosen branch must be checked first", async () => {
    let inFlight = 0;
    let most = 0;
    const order: string[] = [];
    const run = vi.fn().mockImplementation(async (_host, argv: string[]) => {
      const name = argv.includes("moshi-hub-git") ? "discover" : argv.includes("for-each-ref") ? "refs"
        : argv.includes("moshi-hub-git-log") ? "log" : argv.includes("moshi-hub-git-branch") ? "branch" : "status";
      inFlight += 1; most = Math.max(most, inFlight); order.push(`start:${name}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight -= 1; order.push(`end:${name}`);
      if (name === "discover") return { stdout: `OK\t${b64("/srv/project")}\t${b64("/srv/project")}\n` };
      if (name === "refs") return { stdout: "refs/heads/main\nrefs/heads/topic\n" };
      if (name === "branch") return { stdout: `BRANCH\t${b64("main")}\n` };
      return { stdout: "" };
    });
    const service = new GitReadService({ run } satisfies RemoteCommandRunner);
    const status = await service.inspect(host, "/srv/project");
    expect(status.branches).toEqual(["refs/heads/main", "refs/heads/topic"]);
    expect(most).toBe(4);
    most = 0; order.length = 0;
    await service.inspect(host, "/srv/project", 0, "refs/heads/topic");
    expect(most).toBe(3);
    expect(order.indexOf("end:refs")).toBeLessThan(order.indexOf("start:log"));
  });

  it("parses status, history and discovery boundaries", () => {
    expect(parseGitStatus("?? new file.txt\0")).toEqual([
      { path: "new file.txt", indexStatus: "?", worktreeStatus: "?" },
    ]);
    expect(parseGitLog("")).toEqual([]);
    expect(parseGitCommitFiles("M\0src/a.ts\0R100\0old.md\0new.md\0")).toEqual([
      { path: "src/a.ts", status: "M" },
      { path: "new.md", originalPath: "old.md", status: "R" },
    ]);
    expect(parseRepositoryDiscovery(`NONE\t${b64("/tmp")}\n`)).toEqual({ directory: "/tmp" });
    expect(() => parseGitStatus("bad\0")).toThrow("invalid record");
  });

  it("rejects Diff paths that escape the repository before SSH is called", async () => {
    const run = vi.fn();
    const service = new GitReadService({ run } satisfies RemoteCommandRunner);

    await expect(service.diff(host, "/srv/project", "../secret")).rejects.toThrow("inside");
    expect(run).not.toHaveBeenCalled();
  });

  it("reads a bounded Diff with repository and file paths passed as separate arguments", async () => {
    const run = vi.fn().mockResolvedValue({
      stdout: "diff --git a/src/a.ts b/src/a.ts\n+real\n",
      stderr: "",
      exitCode: 0,
    });
    const service = new GitReadService({ run } satisfies RemoteCommandRunner);

    await expect(service.diff(host, "/srv/project", "src/a file.ts")).resolves.toMatchObject({
      repositoryPath: "/srv/project",
      path: "src/a file.ts",
      content: expect.stringContaining("+real"),
      truncated: false,
    });
    expect(run.mock.calls[0][1].slice(4, 7)).toEqual(["/srv/project", "src/a file.ts", ""]);
  });

  it("reads a bounded commit detail using a full immutable commit hash", async () => {
    const revision = "1234567890abcdef1234567890abcdef12345678";
    const run = vi.fn()
      .mockResolvedValueOnce({
        stdout: `commit ${revision}\nAuthor: Alice\n\n    Build V3\n`,
        stderr: "",
        exitCode: 0,
      })
      .mockResolvedValueOnce({
        stdout: "M\0src/App.tsx\0A\0README.md\0",
        stderr: "",
        exitCode: 0,
      }).mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 0 });
    const service = new GitReadService({ run } satisfies RemoteCommandRunner);

    await expect(service.commit(host, "/srv/project", revision)).resolves.toMatchObject({
      repositoryPath: "/srv/project",
      revision,
      content: expect.stringContaining("Build V3"),
      files: [
        { path: "src/App.tsx", status: "M" },
        { path: "README.md", status: "A" },
      ],
      truncated: false,
    });
    expect(run.mock.calls[0][1].slice(-3, -1)).toEqual(["/srv/project", revision]);
  });

  it("rejects a non-hash commit revision before SSH is called", async () => {
    const run = vi.fn();
    const service = new GitReadService({ run } satisfies RemoteCommandRunner);

    await expect(service.commit(host, "/srv/project", "HEAD; echo nope"))
      .rejects.toThrow("full commit hash");
    expect(run).not.toHaveBeenCalled();
  });
});

describe("parseGitLog edge cases", () => {
  it("accepts commits created with an empty message", () => {
    const hash = "a".repeat(40);
    const record = [hash, "aaaaaaa", "", "Dev", "2026-10-14T01:00:00+08:00", "HEAD -> main", ""].join("\x1f");
    expect(parseGitLog(`${record}\x1e\n`)).toEqual([expect.objectContaining({ hash, subject: "" })]);
  });
});


describe("immutable commit stats and graph order", () => {
  it.each(["BRANCH", "DETACHED"])("parses the full HEAD hash for %s, retaining legacy mocks", status => {
    const headHash = "f".repeat(40);
    expect(parseBranch(`${status}\t${b64("main")}\t${b64(headHash)}\n`)).toEqual({ name: "main", detached: status === "DETACHED", headHash });
    expect(parseBranch(`${status}\t${b64("main")}\n`).headHash).toBeUndefined();
  });

  it("merges NUL numstat renames, tabs, newlines and binary stats without mutating files", () => {
    const files = parseGitCommitFiles("R100\0old\0new\tname\n.ts\0M\0image.png\0A\0zero\0");
    const result = mergeGitNumstat(files, "53\t13\t\0old\0new\tname\n.ts\0-\t-\timage.png\0" + "0\t0\tzero\0");
    expect(result).toEqual([
      { path: "new\tname\n.ts", originalPath: "old", status: "R", additions: 53, deletions: 13, isBinary: false },
      { path: "image.png", status: "M", isBinary: true },
      { path: "zero", status: "A", additions: 0, deletions: 0, isBinary: false },
    ]);
    expect(files[0].additions).toBeUndefined();
  });

  it("runs root/rename stats and real comparison diffs, reports attached/detached HEAD, and orders both log modes topologically", async () => {
    const scratch = makeScratch("moshi-commit-stats-");
    try {
      const root = join(scratch.root, "repo");
      mkdirSync(root);
      git(scratch, root, "init", "-q", "-b", "main");
      git(scratch, root, "config", "user.name", "Test");
      git(scratch, root, "config", "user.email", "test@example.test");
      writeFileSync(join(root, "old name.ts"), "one\ntwo\nthree\nfour\n");
      writeFileSync(join(root, "binary"), Buffer.from([0, 1, 2]));
      git(scratch, root, "add", "."); git(scratch, root, "commit", "-qm", "Root");
      const first = git(scratch, root, "rev-parse", "HEAD");
      const runner = new LocalHostRunner(scratch.env);
      const service = new GitReadService(runner);
      const rootCommit = await service.commit(host, root, first);
      expect(rootCommit.files).toEqual(expect.arrayContaining([
        { path: "old name.ts", status: "A", additions: 4, deletions: 0, isBinary: false },
        { path: "binary", status: "A", isBinary: true },
      ]));
      git(scratch, root, "mv", "old name.ts", "new name.ts");
      writeFileSync(join(root, "new name.ts"), "one\ntwo\nthree\nchanged\n");
      git(scratch, root, "commit", "-qam", "Rename");
      const last = git(scratch, root, "rev-parse", "HEAD");
      expect((await service.commit(host, root, last)).files).toEqual([
        { path: "new name.ts", originalPath: "old name.ts", status: "R", additions: 1, deletions: 1, isBinary: false },
      ]);
      const diff = await service.diff(host, root, "new name.ts", last, { baseRevision: first, originalPath: "old name.ts" });
      expect(diff.content).toContain("rename from old name.ts");
      expect(diff.content).toContain("-four"); expect(diff.content).toContain("+changed");
      expect(runner.calls.find(call => call.argv.includes("moshi-hub-git-diff"))?.argv.slice(-2)).toEqual([first, "old name.ts"]);
      expect((await service.inspect(host, root)).headHash).toBe(last);
      expect((await service.inspect(host, root, 1)).commits[0].hash).toBe(first);
      git(scratch, root, "checkout", "-qb", "other");
      await expect(service.inspect(host, root, 1)).rejects.toThrow("请刷新");
      const expired = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60_000);
      try {
        await expect(service.inspect(host, root, 1)).rejects.toThrow("请刷新");
      } finally {
        expired.mockRestore();
      }
      git(scratch, root, "checkout", "-q", "main");
      await service.inspect(host, root, 0, "refs/heads/other");
      git(scratch, root, "branch", "-f", "other", first);
      await expect(service.inspect(host, root, 1, "refs/heads/other")).rejects.toThrow("请刷新");
      await service.inspect(host, root, 0, "refs/heads/main");
      const script = runner.calls.find(call => call.argv.includes("moshi-hub-git-log"))!.argv[2];
      expect(script).toContain('log "$ref" --topo-order'); expect(script).toContain("log --all --topo-order");
      git(scratch, root, "checkout", "-q", "--detach", first);
      await expect(service.inspect(host, root, 1, "refs/heads/main")).rejects.toThrow("请刷新");
      expect(await service.inspect(host, root)).toMatchObject({ headHash: first, detached: true });
      expect((await service.diff(host, root, "old name.ts", first)).content).toContain("+one");
    } finally { scratch.cleanup(); }
  });
});
