import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { entryFromFile, isSafeEntryId, parseFrontMatter, serializeEntry, slugify, type KnowledgeEntry } from "./entries";
import { commandRuns, ExperienceDrafter, failThenSucceed, similarCommands } from "./experience";
import { validateRemoteUrl } from "./git";
import * as gitModule from "./git";
import { PendingStore, type NewPendingItem } from "./pending";
import { KnowledgeRepo } from "./repo";
import { generateReport, rangeFromArgs, reportPlacement } from "./report";
import { searchEntries } from "./search";
import { KnowledgeService } from "./service";
import { findRepeatedSequences, SkillDiscoverer, templateCommand } from "./skills";
import { call, createFakeHost, createFakeRaw, fakeSummary, result, type FakeHost, type FakeRaw } from "./testing";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

const EXPERIENCE_JSON = JSON.stringify({
  title: "在 host-a 上编译 example-repo",
  problem: "configure 找不到 libzstd",
  prerequisites: ["已装 gcc"],
  steps: ["yum install -y libzstd-devel", "./configure --with-zstd", "make -j8"],
  pitfalls: ["不装 libzstd-devel 会在 configure 报错"],
  verify: ["make 成功退出"],
  tags: ["example-repo", "编译"],
  keywords: ["找不到压缩库", "zstd library not found", "configure"],
  updateOf: null,
});

let host: FakeHost;
let raw: FakeRaw;
let repo: KnowledgeRepo;
let pending: PendingStore;
let service: KnowledgeService;

function draft(overrides: Partial<NewPendingItem> = {}): NewPendingItem {
  return { kind: "experience", action: "create", title: "连接故障", body: "ECONNRESET", tags: [], hosts: [], sources: [], origin: "session-end", ...overrides };
}

async function propose(overrides: Partial<NewPendingItem> = {}) {
  const proposed = await service.propose(draft(overrides));
  if (proposed.status !== "added") throw new Error(proposed.message);
  return proposed.item;
}

beforeEach(async () => {
  host = await createFakeHost();
  raw = createFakeRaw();
  repo = new KnowledgeRepo(join(host.dataDirPath, "knowledge"), async () => host.settingsValue.knowledgeRemote);
  pending = new PendingStore(join(host.dataDirPath, "pending"));
  service = new KnowledgeService(host, raw, repo, pending);
});

afterEach(async () => {
  await host.cleanup();
});

describe("entries", () => {
  it("round-trips front matter, including quotes and newlines in values", () => {
    const entry: KnowledgeEntry = {
      id: "experience/general/x", kind: "experience", path: "experience/general/x.md", title: 'a "b"\nc: d',
      tags: ["t1", "t,2"], keywords: ["连接重置", "ECONNRESET"], hosts: ["host-a"], project: "github.com/o/r", created: 1000, updated: 2000,
      sources: ["host-a/claude/s1"], status: "active", body: "# 标题\n\n---\n正文",
    };
    const text = serializeEntry(entry);
    expect(text).toContain('keywords: ["连接重置","ECONNRESET"]');
    const parsed = entryFromFile(entry.path, text);
    expect(parsed).toMatchObject({ id: entry.id, title: entry.title, tags: entry.tags, keywords: entry.keywords, hosts: entry.hosts, project: entry.project, created: 1000, updated: 2000, sources: entry.sources });
    expect(parsed?.body.trim()).toBe(entry.body);
    expect(serializeEntry({ ...entry, keywords: [] })).not.toContain("keywords:");
  });

  it("parses legacy entries and simple multiline YAML lists", () => {
    expect(parseFrontMatter("# hi").meta).toEqual({});
    expect(entryFromFile("experience/general/x.md", "# hi")?.keywords).toEqual([]);
    const yaml = '---\nkeywords:\n  - 连接重置\n  - "ERR: RESET"\ntags:\n- network\n---\n正文';
    expect(entryFromFile("experience/general/x.md", yaml)).toMatchObject({
      keywords: ["连接重置", "ERR: RESET"], tags: ["network"], body: "正文",
    });
  });

  it("makes safe slugs and rejects unsafe ids", () => {
    expect(slugify("Build Example Repo on host-a!")).toBe("build-example-repo-on-host-a");
    expect(slugify("编译 example-repo")).toBe("编译-example-repo");
    expect(slugify("../..")).toMatch(/^entry-/);
    expect(isSafeEntryId("experience/general/a")).toBe(true);
    expect(isSafeEntryId("experience/../../etc/passwd")).toBe(false);
    expect(isSafeEntryId("/etc/passwd")).toBe(false);
    expect(isSafeEntryId("experience/.git/config")).toBe(false);
    expect(isSafeEntryId("pending/x")).toBe(false);
  });
});

describe("remote url validation", () => {
  it("accepts usual git urls and refuses option-like or helper urls", () => {
    expect(validateRemoteUrl("git@github.com:me/moshi-knowledge.git")).toBeUndefined();
    expect(validateRemoteUrl("https://github.com/me/kb.git")).toBeUndefined();
    expect(validateRemoteUrl("/tmp/bare.git")).toBeUndefined();
    expect(validateRemoteUrl("--upload-pack=touch /tmp/x")).toBeDefined();
    expect(validateRemoteUrl("ext::sh -c touch% /tmp/x")).toBeDefined();
    expect(validateRemoteUrl("--upload-pack=evil")).toBeDefined();
    expect(validateRemoteUrl("ext::evil")).toBeDefined();
    expect(validateRemoteUrl("git@github.com:me/kb.git\n--force")).toBeDefined();
    expect(validateRemoteUrl("")).toBeDefined();
  });
});

describe("knowledge repo", () => {
  it("initialises a git repo with its own identity, README and INDEX", async () => {
    await repo.ensure();
    expect(git(repo.dir, "config", "--local", "user.name")).toBe("ELO Knowledge Base");
    expect(git(repo.dir, "log", "--format=%s")).toBe("Initialize the Knowledge Base");
    expect(readFileSync(join(repo.dir, "README.md"), "utf8")).toContain("ELO Knowledge Base");
    expect(readFileSync(join(repo.dir, "INDEX.md"), "utf8")).toContain("No entries yet");
    await repo.ensure();
    expect(git(repo.dir, "rev-list", "--count", "HEAD")).toBe("1");
  });

  it("skips rewriting correct local Git config on cold start and repairs wrong identity", async () => {
    await repo.ensure();
    const config = join(repo.dir, ".git", "config");
    utimesSync(config, 1, 1);
    const mtime = statSync(config).mtimeMs;
    await new KnowledgeRepo(repo.dir).ensure();
    expect(statSync(config).mtimeMs).toBe(mtime);
    git(repo.dir, "config", "--local", "user.name", "Different");
    await new KnowledgeRepo(repo.dir).ensure();
    expect(git(repo.dir, "config", "--local", "user.name")).toBe("ELO Knowledge Base");
  });

  it("releases large tree snapshots and reads a single uncached entry from the requested commit", async () => {
    await repo.ensure();
    const directory = join(repo.dir, "reports");
    mkdirSync(directory, { recursive: true });
    const body = "x".repeat(1800 * 1024);
    for (let i = 0; i < 5; i++) writeFileSync(join(directory, `report-${i}.md`), `---\ncreated: 1000\n---\n${i}${body}`);
    git(repo.dir, "add", "reports");
    git(repo.dir, "commit", "-qm", "Publish reports");
    expect((await repo.list()).map((entry) => entry.id)).toHaveLength(5);
    writeFileSync(join(directory, "report-4.md"), "new working copy");
    const calls = vi.spyOn(gitModule, "runGit");
    try {
      expect((await repo.get("reports/report-4"))?.body).toBe(`4${body}`);
      expect(calls.mock.calls.filter(([, args]) => args[0] === "cat-file")).toHaveLength(1);
      expect(calls.mock.calls.find(([, args]) => args[0] === "ls-tree")?.[1].at(-1)).toBe(":(literal)reports/report-4.md");
    } finally {
      calls.mockRestore();
    }
  });

  it("tracks the serialized push until its status has been saved", async () => {
    const trackBackground = vi.fn<(promise: Promise<unknown>) => void>();
    const tracked = new KnowledgeRepo(repo.dir, async () => "invalid remote", { host, trackBackground });
    await tracked.ensure();
    trackBackground.mockClear();
    let finish!: () => void;
    const blocked = new Promise<void>((resolve) => { finish = resolve; });
    host.storage.set = vi.fn(() => blocked);
    const push = tracked.pushIfConfigured();
    try {
      await vi.waitFor(() => expect(host.storage.set).toHaveBeenCalledOnce());
      const operation = trackBackground.mock.calls[0]?.[0];
      expect(operation).toBeInstanceOf(Promise);
      expect(await Promise.race([operation, Promise.resolve("saving")])).toBe("saving");
    } finally {
      finish();
      await push;
    }
    await expect(trackBackground.mock.calls[0]?.[0]).resolves.toMatchObject({ pushed: false });
  });

  it("clears a stored push error when a new repository instance checks an unset remote", async () => {
    const openRepo = () => new KnowledgeRepo(repo.dir, async () => host.settingsValue.knowledgeRemote, { host });
    host.settingsValue.knowledgeRemote = "invalid remote";
    const failure = await openRepo().pushIfConfigured();
    expect(failure.pushError).toBeTruthy();
    const stored = () => host.storage.get<{ lastPushError?: string }>("knowledge.pushStatus");
    expect((await stored())?.lastPushError).toBe(failure.pushError);

    host.settingsValue.knowledgeRemote = "";
    const refreshed = openRepo();
    await expect(refreshed.pushIfConfigured()).resolves.toEqual({ pushed: false });
    expect(refreshed.lastPushError).toBeUndefined();
    expect((await stored())?.lastPushError).toBeUndefined();
    const restarted = openRepo();
    await restarted.ensure();
    expect(restarted.lastPushError).toBeUndefined();
  });

  it("pushes only when a remote is set, to a local bare repo", async () => {
    const bare = mkdtempSync(join(tmpdir(), "moshi-kb-bare-"));
    try {
      git(bare, "init", "--bare", "--quiet");
      const proposal = await service.propose({ kind: "experience", action: "create", title: "经验一", body: "正文", tags: [], hosts: [], sources: [], origin: "mcp" });
      if (proposal.status !== "added") throw new Error("not added");
      const first = await service.approve(proposal.item.id);
      expect(first.outcome).toMatchObject({ committed: true, pushed: false });
      expect(() => git(bare, "rev-parse", "refs/heads/main")).toThrow();

      host.settingsValue.knowledgeRemote = bare;
      const second = await service.propose({ kind: "experience", action: "create", title: "经验二", body: "正文二", tags: [], hosts: [], sources: [], origin: "mcp" });
      if (second.status !== "added") throw new Error("not added");
      const approved = await service.approve(second.item.id);
      expect(approved.outcome).toMatchObject({ committed: true, pushed: true });
      expect(git(bare, "rev-parse", "refs/heads/main")).toBe(git(repo.dir, "rev-parse", "HEAD"));
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });

  it("never commits or serves files that did not come through review", async () => {
    await repo.ensure();
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(join(repo.dir, "experience", "general"), { recursive: true });
    writeFileSync(join(repo.dir, "experience", "general", "stray.md"), "---\ntitle: \"stray\"\n---\nunreviewed");
    writeFileSync(join(repo.dir, "notes.txt"), "stray");
    const proposal = await service.propose({ kind: "experience", action: "create", title: "正经的", body: "b", tags: [], hosts: [], sources: [], origin: "mcp" });
    if (proposal.status !== "added") throw new Error("not added");
    await service.approve(proposal.item.id);
    const files = git(repo.dir, "ls-files");
    expect(files).not.toContain("stray.md");
    expect(files).not.toContain("notes.txt");
    expect((await repo.list()).map((entry) => entry.title)).toEqual(["正经的"]);
    expect(readFileSync(join(repo.dir, "INDEX.md"), "utf8")).not.toContain("stray");
    expect(await repo.search("unreviewed")).toEqual([]);
  });

  it("gives parallel approvals with the same slug different files", async () => {
    const ids: string[] = [];
    for (const title of ["Build X", "build x!"]) {
      const proposal = await service.propose({ kind: "experience", action: "create", title, body: `body ${title}`, tags: [], hosts: [], sources: [], origin: "mcp" });
      if (proposal.status !== "added") throw new Error("not added");
      ids.push(proposal.item.id);
    }
    const results = await Promise.all(ids.map((id) => service.approve(id)));
    expect(new Set(results.map((result) => result.entry.path)).size).toBe(2);
    expect((await repo.list()).length).toBe(2);
    await expect(service.approve(ids[0])).rejects.toThrow("no longer available");
  });

  it("serves HEAD after a commit failure, even if Git staged a new entry or replacement", async () => {
    const original = await propose();
    const { entry } = await service.approve(original.id);
    const replacement = await propose({ action: "update", targetId: entry.id, title: "替换", body: "uncommitted replacement" });
    const creation = await propose({ title: "草稿", body: "uncommitted creation" });
    const lock = join(repo.dir, ".git", "refs", "heads", "main.lock");
    writeFileSync(lock, "");
    try {
      await expect(service.approve(replacement.id)).rejects.toThrow("git commit");
      await expect(service.approve(creation.id)).rejects.toThrow("git commit");
    } finally {
      rmSync(lock);
    }
    expect(git(repo.dir, "diff", "--cached", "--name-only")).toContain(entry.path);
    const restarted = new KnowledgeRepo(repo.dir);
    expect((await restarted.list()).map((item) => item.id)).toEqual([entry.id]);
    expect((await restarted.get(entry.id))?.body.trim()).toBe("ECONNRESET");
    expect(await restarted.search("uncommitted")).toEqual([]);
    expect(await pending.count()).toBe(2);
  });

  it("recovers a committed approval when the worker failed before removing its draft", async () => {
    const item = await propose();
    vi.spyOn(pending, "remove").mockRejectedValueOnce(new Error("disk interrupted"));
    await expect(service.approve(item.id, { body: "edited before commit" }, item.revision)).rejects.toThrow("disk interrupted");
    const originalCommit = git(repo.dir, "rev-parse", "HEAD");
    const restartedRepo = new KnowledgeRepo(repo.dir);
    const restartedPending = new PendingStore(pending.dir);
    const restarted = new KnowledgeService(host, raw, restartedRepo, restartedPending);
    const { entry, outcome } = await restarted.approve(item.id, undefined, item.revision);
    expect(entry.id).toBe("experience/general/连接故障");
    expect(entry.body.trim()).toBe("edited before commit");
    expect(outcome.commit).toBe(originalCommit);
    expect(await restartedPending.count()).toBe(0);
    expect(await restartedRepo.list()).toHaveLength(1);
    expect(git(repo.dir, "rev-parse", "HEAD")).toBe(originalCommit);

    // Rejecting a ghost draft left behind after commit also cleans it from pending without dismissing the title.
    const item2 = await propose({ title: "二次故障" });
    vi.spyOn(restartedPending, "remove").mockRejectedValueOnce(new Error("disk interrupted"));
    await expect(restarted.approve(item2.id, undefined, item2.revision)).rejects.toThrow("disk interrupted");
    await expect(restarted.reject(item2.id)).rejects.toThrow("already saved to the knowledge layer");
    expect(await restartedPending.count()).toBe(0);
  });

  it("does not push to an option-like remote and reports why", async () => {
    host.settingsValue.knowledgeRemote = "--upload-pack=touch /tmp/pwned";
    const proposal = await service.propose({ kind: "experience", action: "create", title: "t", body: "b", tags: [], hosts: [], sources: [], origin: "mcp" });
    if (proposal.status !== "added") throw new Error("not added");
    const { outcome } = await service.approve(proposal.item.id);
    expect(outcome.pushed).toBe(false);
    expect(outcome.pushError).toBeTruthy();
  });
});

describe("review queue", () => {
  it("deduplicates concurrent proposals within the same project and action", async () => {
    await pending.list();
    const proposals = await Promise.all(Array.from({ length: 8 }, () => service.propose(draft({ project: "Repo-A" }))));
    expect(proposals.filter((item) => item.status === "added")).toHaveLength(1);
    expect(proposals.filter((item) => item.status === "duplicate")).toHaveLength(7);
    const other = await propose({ project: "Repo-B" });
    const { entry } = await service.approve(other.id);
    await propose({ project: "Repo-A", action: "update", targetId: entry.id });
    expect(await pending.count()).toBe(2);
  });

  it("serializes reject, save and approval and checks draft and target versions", async () => {
    const doomed = await propose();
    const rejection = service.rejectBatch([doomed.id, "missing"]);
    const approval = service.approveBatch([{ id: doomed.id }]);
    expect(await rejection).toMatchObject({ succeeded: [doomed.id], failed: [{ id: "missing" }] });
    expect(await approval).toMatchObject({ succeeded: [], failed: [{ id: doomed.id }], pushed: false });
    expect(await repo.list()).toEqual([]);

    const item = await propose({ title: "Git 锁", body: "lock contention" });
    expect(item.revision).toBe(1);
    const edit = service.updatePending(item.id, { title: "Git 索引锁" }, item.revision);
    const stale = service.approveBatch([{ id: item.id, expectedRevision: item.revision }]);
    expect(await edit).toMatchObject({ revision: 2 });
    expect((await stale).failed[0]).toMatchObject({ errorCode: "conflict", error: expect.stringContaining("The draft revision changed") });
    const { entry } = await service.approve(item.id, undefined, 2);
    const first = await propose({ title: "Git 索引锁 v2", body: "new details", action: "update", targetId: entry.id });
    const second = await propose({ title: "Git 索引锁 v3", body: "another angle", action: "update", targetId: entry.id });
    expect(first.targetUpdatedAt).toBe(entry.updated);
    const push = vi.spyOn(repo, "pushIfConfigured");
    const badge = vi.spyOn(host.badge, "set");
    host.settingsValue.knowledgeRemote = "invalid remote";
    expect(await service.approveBatch([{ id: first.id }, { id: second.id }])).toMatchObject({
      succeeded: [{ id: first.id, entryId: entry.id, path: entry.path }],
      failed: [{ id: second.id, errorCode: "conflict", error: expect.stringContaining("The target entry changed") }],
      pushed: false, pushError: expect.any(String),
    });
    expect(push).toHaveBeenCalledTimes(1);
    expect(badge).toHaveBeenCalledExactlyOnceWith(1);
    expect(await pending.get(first.id)).toBeUndefined();
    expect(await pending.get(second.id)).toBeDefined();
    host.settingsValue.knowledgeRemote = "";
    expect(await repo.retryPush()).toEqual({ pushed: false });
  });

  it("preserves, merges and explicitly clears entry keywords", async () => {
    const seed = await propose({ keywords: ["连接重置", "ECONNRESET"] });
    const { entry } = await service.approve(seed.id);
    for (const [keywords, expected] of [
      [undefined, ["连接重置", "ECONNRESET"]],
      [["连接断开", "ECONNRESET"], ["连接断开", "ECONNRESET", "连接重置"]],
      [[], []],
    ] as const) {
      const item = await propose({ action: "update", targetId: entry.id, keywords: keywords && [...keywords] });
      await service.approve(item.id);
      expect((await repo.get(entry.id))?.keywords).toEqual(expected);
    }
    expect(readFileSync(join(repo.dir, entry.path), "utf8")).not.toContain("keywords:");
  });

  it("redacts all editable fields in proposals, projections, saved edits and approval", async () => {
    const secret = `sk-${"abcd".repeat(8)}`;
    const fields = { title: `title ${secret}`, body: `body ${secret}`, tags: [secret], keywords: [secret, "连接重置"], name: secret, project: `org/${secret}` };
    const item = await propose({ kind: "skill", ...fields });
    expect(JSON.stringify(item)).not.toContain(secret);
    expect(item.keywords).toEqual(["连接重置"]);
    // Simulate persisted drafts written before the service applied full-field redaction.
    await pending.update(item.id, fields);
    expect(JSON.stringify(await service.listPending())).not.toContain(secret);
    expect(JSON.stringify(await service.readDraft(`draft:${item.id}`))).not.toContain(secret);
    expect(await service.readDraft(`pending/${item.id}`)).toBeUndefined();
    const saved = await service.updatePending(item.id, fields, 2);
    expect(saved.revision).toBe(3);
    expect(JSON.stringify(await pending.get(item.id))).not.toContain(secret);
    await pending.update(item.id, fields);
    const { entry } = await service.approve(item.id, undefined, 4);
    expect(readFileSync(join(repo.dir, entry.path), "utf8")).not.toContain(secret);
    expect(entry.keywords).toEqual(["连接重置"]);
  });

  it("keeps proposals out of git until approved, then commits them with an index line", async () => {
    const proposal = await service.propose({
      kind: "experience", action: "create", title: "编译 example-repo", body: "## 步骤\n\n1. make", tags: ["编译"],
      hosts: ["host-a"], project: "github.com/example-org/example-repo", sources: ["host-a/claude/s1"], origin: "mcp",
    });
    expect(proposal.status).toBe("added");
    if (proposal.status !== "added") return;
    expect(host.badgeValues.at(-1)).toBe(1);
    await repo.ensure();
    expect(git(repo.dir, "ls-files")).not.toContain("experience");
    expect(existsSync(join(host.dataDirPath, "pending", "items", `${proposal.item.id}.json`))).toBe(true);

    const { entry, outcome } = await service.approve(proposal.item.id, { title: "在 host-a 编译 example-repo" });
    expect(outcome.committed).toBe(true);
    expect(entry.path).toBe("experience/example-org-example-repo/在-host-a-编译-example-repo.md");
    expect(git(repo.dir, "ls-files")).toContain(entry.path);
    expect(git(repo.dir, "log", "-1", "--format=%s")).toBe("Add lesson: 在 host-a 编译 example-repo");
    expect(readFileSync(join(repo.dir, "INDEX.md"), "utf8")).toContain("Lesson · 在 host-a 编译 example-repo · Tags: 编译");
    const text = readFileSync(join(repo.dir, entry.path), "utf8");
    expect(text).toContain('sources: ["host-a/claude/s1"]');
    expect(await pending.count()).toBe(0);
    expect(host.badgeValues.at(-1)).toBe(0);
  });

  it("masks secrets in proposals and edits", async () => {
    const proposal = await service.propose({ kind: "experience", action: "create", title: "t", body: `export KEY=sk-${"test".repeat(4)}1`, tags: [], hosts: [], sources: [], origin: "mcp" });
    if (proposal.status !== "added") throw new Error("not added");
    expect(proposal.item.body).not.toContain(`sk-${"test".repeat(4)}1`);
    const { entry } = await service.approve(proposal.item.id, { body: `new sk-${"test".repeat(4)}2` });
    expect(readFileSync(join(repo.dir, entry.path), "utf8")).not.toContain(`sk-${"test".repeat(4)}2`);
    const saved = await service.propose({ kind: "experience", action: "create", title: "t2", body: "b2", tags: [], hosts: [], sources: [], origin: "mcp" });
    if (saved.status !== "added") throw new Error("not added");
    await pending.update(saved.item.id, { body: `typed sk-${"test".repeat(4)}3` });
    const { entry: second } = await service.approve(saved.item.id);
    expect(readFileSync(join(repo.dir, second.path), "utf8")).not.toContain(`sk-${"test".repeat(4)}3`);
  });

  it("remembers rejections, including the text before edits", async () => {
    const draft = { kind: "experience" as const, action: "create" as const, title: "重复的经验", body: "原文", tags: [], hosts: [], sources: [], origin: "session-end" as const };
    const proposal = await service.propose(draft);
    if (proposal.status !== "added") throw new Error("not added");
    const updated = await pending.update(proposal.item.id, { title: "改过的标题", body: "改过的正文" });
    await expect(service.reject(proposal.item.id, proposal.item.revision)).rejects.toMatchObject({ code: "conflict" });
    expect(await pending.count()).toBe(1);
    await service.reject(proposal.item.id, updated.revision);
    expect(await pending.count()).toBe(0);
    expect((await service.propose(draft)).status).toBe("dismissed");
    expect((await service.propose({ ...draft, title: "改过的标题", body: "另一个" })).status).toBe("dismissed");
    expect((await service.propose({ ...draft, title: "全新的", body: "全新的正文" })).status).toBe("added");
  });

  it("does not queue the same draft twice", async () => {
    const draft = { kind: "experience" as const, action: "create" as const, title: "a", body: "b", tags: [], hosts: [], sources: [], origin: "mcp" as const };
    expect((await service.propose(draft)).status).toBe("added");
    expect((await service.propose(draft)).status).toBe("duplicate");
  });

  it("updates the target entry in place on approval of an update", async () => {
    const first = await service.propose({ kind: "experience", action: "create", title: "编译", body: "v1", tags: ["a"], hosts: ["h1"], sources: ["s1"], origin: "mcp" });
    if (first.status !== "added") throw new Error("not added");
    const { entry } = await service.approve(first.item.id);
    const update = await service.propose({ kind: "experience", action: "update", targetId: entry.id, title: "编译（新版）", body: "v2", tags: [], hosts: ["h2"], sources: ["s2"], origin: "session-end" });
    if (update.status !== "added") throw new Error("not added");
    const { entry: updated } = await service.approve(update.item.id);
    expect(updated.id).toBe(entry.id);
    expect(updated.sources).toEqual(["s1", "s2"]);
    expect(updated.hosts).toEqual(["h1", "h2"]);
    expect((await repo.list()).length).toBe(1);
    expect(git(repo.dir, "log", "-1", "--format=%s")).toBe("Update lesson: 编译（新版）");
  });

  it("writes approved skills as skills/<name>/SKILL.md with name and description", async () => {
    const proposal = await service.propose({ kind: "skill", action: "create", title: "跑全量测试", name: "Run Tests", body: "## 步骤\n\n1. npm test", tags: [], hosts: [], sources: [], origin: "mcp" });
    if (proposal.status !== "added") throw new Error("not added");
    const { entry } = await service.approve(proposal.item.id);
    expect(entry.path).toBe("skills/run-tests/SKILL.md");
    const text = readFileSync(join(repo.dir, entry.path), "utf8");
    expect(text.startsWith('---\nid: "skills/run-tests"\nname: "run-tests"\ndescription: "跑全量测试"')).toBe(true);
    expect(await repo.get("skills/run-tests")).toMatchObject({ kind: "skill", name: "run-tests" });
  });
});

describe("search", () => {
  it("normalizes full-width error codes and falls back from complete Chinese questions", async () => {
    const seed = await propose({ title: "Network error", keywords: ["ＥＣＯＮＮＲＥＳＥＴ", "连接重置"], body: "Read ECONNRESET in Node.js" });
    const { entry } = await service.approve(seed.id);
    const exact = await service.searchKnowledge("econnreset");
    expect(exact[0]).toMatchObject({ id: entry.id, score: 6 });
    expect((await service.searchKnowledge("服务连接重置了应该怎样排查？"))[0]?.id).toBe(entry.id);
    expect((await service.searchKnowledge("请求连接被对端重置之后如何排查？"))[0]?.id).toBe(entry.id);
    expect((await service.searchKnowledge("数据库复制延迟 econnreset"))[0]?.id).toBe(entry.id);
    expect(await service.searchKnowledge("天气预报")).toEqual([]);
  });

  it("returns approved results first and folds matching drafts by update target", async () => {
    const seed = await propose({ keywords: ["连接重置"] });
    const { entry } = await service.approve(seed.id);
    const update = { action: "update" as const, targetId: entry.id, keywords: ["连接重置"] };
    await propose({ ...update, title: "连接重置回归验证", body: "Try the new test" });
    await propose({ ...update, title: "另一种现象", body: "test the reconnect" });
    const mcp = await propose({ title: "MCP 建议", keywords: ["连接重置"], origin: "mcp" });
    expect(await service.searchKnowledge("连接重置")).toHaveLength(1);
    const [approved, pendingHit, ...rest] = await service.searchKnowledge("连接重置", { includePending: true });
    expect(approved.id).toBe(entry.id);
    expect(pendingHit).toMatchObject({ id: `draft:${pendingHit.pendingId}`, isPending: true, pendingAction: "update", targetId: entry.id, score: 5.5 });
    expect(rest).toEqual([]);
    expect((await service.searchKnowledge("连接重置", { includePending: true, includeMcpPending: true })).map(({ id }) => id)).toContain(`draft:${mcp.id}`);
  });

  it("finds two-character Chinese terms and ranks title hits first", () => {
    const base = { kind: "experience" as const, tags: [], hosts: [], created: 1, updated: 1, sources: [], status: "active" };
    const entries: KnowledgeEntry[] = [
      { ...base, id: "experience/general/a", path: "a.md", title: "跑测试", body: "这里提到编译一次" },
      { ...base, id: "experience/general/b", path: "b.md", title: "编译 example-repo", body: "make" },
      { ...base, id: "experience/general/c", path: "c.md", title: "无关", body: "无关" },
    ];
    const hits = searchEntries(entries, "编译");
    expect(hits.map((hit) => hit.id)).toEqual(["experience/general/b", "experience/general/a"]);
    expect(searchEntries(entries, "编译 make").map((hit) => hit.id)).toEqual(["experience/general/b"]);
    expect(searchEntries(entries, "   ")).toEqual([]);
  });
});

describe("experience drafting", () => {
  const records = [
    call("./configure --with-zstd"),
    result("configure: error: zstd library not found", 1),
    call("yum install -y libzstd-devel"),
    result("Complete!"),
    call("./configure --with-zstd --prefix=/opt/cb"),
    result("ok"),
  ];

  it("detects fail-then-succeed of similar commands", () => {
    const runs = commandRuns(records);
    expect(runs.map((run) => run.ok)).toEqual([false, true, true]);
    expect(failThenSucceed(runs)).toHaveLength(1);
    expect(similarCommands("make -j8", "make -j16")).toBe(true);
    expect(similarCommands("make", "npm test")).toBe(false);
    expect(failThenSucceed(commandRuns([call("make"), result("ok"), call("make"), result("x", 2)]))).toHaveLength(0);
  });

  it("drafts a pending experience for a successful fail-then-succeed session, once", async () => {
    const summary = fakeSummary({ id: "host-a/claude/s1", title: "编译 example-repo", project: "github.com/example-org/example-repo" });
    raw.sessions.push(summary);
    raw.records.set(summary.id, records);
    host.modelAnswers.push(EXPERIENCE_JSON);
    const drafter = new ExperienceDrafter({ host, raw, service });
    const outcome = await drafter.draftFromSession(summary);
    expect(outcome?.status).toBe("added");
    expect(host.modelCalls[0].json).toBe(true);
    expect(host.modelCalls[0].purpose).toBe("experience");
    expect(host.modelCalls[0].prompt).toContain("configure: error");
    const [item] = await pending.list();
    expect(item).toMatchObject({ kind: "experience", action: "create", sources: ["host-a/claude/s1"], hosts: ["host-a"], origin: "session-end" });
    expect(item.body).toContain("## Pitfalls");
    expect(item.keywords).toContain("zstd library not found");
    expect(await drafter.draftFromSession(summary)).toBeUndefined();
    expect(host.modelCalls).toHaveLength(1);
  });

  it("keeps a draftable session available until the proposal has succeeded", async () => {
    const summary = fakeSummary({ id: "h/claude/retry" });
    raw.records.set(summary.id, records);
    host.modelAnswers.push(EXPERIENCE_JSON, EXPERIENCE_JSON);
    const propose = vi.spyOn(service, "propose").mockRejectedValueOnce(new Error("queue full"));
    const drafter = new ExperienceDrafter({ host, raw, service });
    await expect(drafter.draftFromSession(summary)).rejects.toThrow("queue full");
    expect(raw.handledDrafts).toEqual([]);
    expect(host.store.has("experience.draftedSessions")).toBe(false);
    expect((await drafter.draftFromSession(summary))?.status).toBe("added");
    expect(propose).toHaveBeenCalledTimes(2);
    expect(raw.handledDrafts).toEqual([summary.id]);
  });

  it("skips sessions that did not succeed or never failed", async () => {
    const drafter = new ExperienceDrafter({ host, raw, service });
    const failed = fakeSummary({ id: "h/claude/f", outcome: "failed" });
    raw.records.set(failed.id, records);
    expect(await drafter.draftFromSession(failed)).toBeUndefined();
    const smooth = fakeSummary({ id: "h/claude/ok" });
    raw.records.set(smooth.id, [call("make"), result("ok")]);
    expect(await drafter.draftFromSession(smooth)).toBeUndefined();
    expect(host.modelCalls).toHaveLength(0);
  });

  it("turns a draft about an existing topic into an update of that entry", async () => {
    const seed = await service.propose({ kind: "experience", action: "create", title: "编译 example-repo", body: "旧的步骤 configure", tags: ["example-repo"], hosts: [], sources: ["old"], origin: "mcp" });
    if (seed.status !== "added") throw new Error("not added");
    const { entry } = await service.approve(seed.item.id);
    const summary = fakeSummary({ id: "host-a/claude/s2", title: "编译 example-repo 又一次" });
    raw.records.set(summary.id, records);
    host.modelAnswers.push((request) => {
      expect(request.prompt).toContain(`id: ${entry.id}`);
      return JSON.stringify({ ...JSON.parse(EXPERIENCE_JSON), updateOf: entry.id });
    });
    const outcome = await new ExperienceDrafter({ host, raw, service }).draftFromSession(summary);
    expect(outcome).toMatchObject({ status: "added", item: { action: "update", targetId: entry.id } });
  });

  it("ignores model answers that are not a usable draft", async () => {
    const summary = fakeSummary({ id: "h/claude/bad" });
    raw.records.set(summary.id, records);
    host.modelAnswers.push("not json at all");
    expect(await new ExperienceDrafter({ host, raw, service }).draftFromSession(summary)).toBeUndefined();
    expect(await pending.count()).toBe(0);
  });
});

describe("work reports", () => {
  it("places daily, weekly and range reports", () => {
    const monday = new Date(2026, 10, 16).getTime();
    const tuesday = new Date(2026, 10, 17).getTime();
    expect(reportPlacement(tuesday, new Date(2026, 10, 18).getTime()).id).toBe("reports/daily/2026/2026-11-17");
    expect(reportPlacement(monday, new Date(2026, 10, 23).getTime()).id).toBe("reports/weekly/2026/2026-W47");
    expect(reportPlacement(tuesday, new Date(2026, 10, 20).getTime()).id).toBe("reports/range/2026/2026-11-17_2026-11-19");
    const morning = reportPlacement(new Date(2026, 10, 17, 9).getTime(), new Date(2026, 10, 17, 12).getTime());
    const afternoon = reportPlacement(new Date(2026, 10, 17, 13).getTime(), new Date(2026, 10, 17, 18).getTime());
    expect(morning.id).toBe("reports/range/2026/2026-11-17T0900_2026-11-17T1200");
    expect(afternoon.id).not.toBe(morning.id);
    expect(rangeFromArgs({ days: 7 }, new Date(2026, 10, 19, 15).getTime())).toEqual({ from: new Date(2026, 10, 13).getTime(), to: new Date(2026, 10, 20).getTime() });
  });

  it("writes a report from summaries straight into git, without review", async () => {
    const from = new Date(2026, 10, 18).getTime();
    raw.sessions.push(fakeSummary({ id: "h/claude/a", title: "修 bug", startedAt: from + 3600_000, endedAt: from + 7200_000, did: ["修好了登录"] }));
    raw.sessions.push(fakeSummary({ id: "h/claude/ongoing", title: "仅标题的进行中会话", startedAt: from + 3600_000,
      endedAt: from + 7200_000, ended: false, outcome: undefined }));
    raw.records.set("h/claude/a", [call("secret raw text")]);
    host.modelAnswers.push(`## 概览\n\n修好了登录。key sk-${"test".repeat(4)}1`);
    const report = await generateReport({ host, raw, repo }, { from, to: from + 86_400_000 });
    expect(report.entry.path).toBe("reports/daily/2026/2026-11-18.md");
    expect(host.modelCalls[0].prompt).toContain("修好了登录");
    expect(host.modelCalls[0].purpose).toBe("report");
    expect(host.modelCalls[0].prompt).not.toContain("仅标题的进行中会话");
    expect(report).toMatchObject({ sessionCount: 1, pendingSummaryCount: 1, entry: { sources: ["h/claude/a"] } });
    expect(host.modelCalls[0].prompt).not.toContain("secret raw text");
    const text = readFileSync(join(repo.dir, report.entry.path), "utf8");
    expect(text).toContain("# Daily Work Report for 2026-11-18");
    expect(text).not.toContain(`sk-${"test".repeat(4)}1`);
    expect(git(repo.dir, "log", "-1", "--format=%s")).toBe("Generate Daily Work Report for 2026-11-18");
    expect(await pending.count()).toBe(0);
  });

  it("says so when there were more sessions than it could use", async () => {
    const from = new Date(2026, 10, 18).getTime();
    for (let index = 0; index < 405; index += 1) raw.sessions.push(fakeSummary({ id: `h/claude/m${index}`, startedAt: from + index * 1000, endedAt: from + index * 1000 + 500 }));
    host.modelAnswers.push("## 概览\n\n很多。");
    const report = await generateReport({ host, raw, repo }, { from, to: from + 86_400_000 });
    expect(report.sessionCount).toBe(400);
    expect(report.entry.body).toContain("Omitted due to the report size limit: 5 summarized sessions");
    expect(host.modelCalls[0].prompt).toContain("m404");
    expect(host.modelCalls[0].prompt).not.toContain("m0｜");
  });

  it("counts only the summaries that fit in the prompt and links exactly those sessions", async () => {
    const from = new Date(2026, 10, 18).getTime();
    raw.sessions.push(...Array.from({ length: 30 }, (_, index) => fakeSummary({
      id: `h/claude/s${index}`, title: `Long summary ${index}|`, did: ["步骤".repeat(1000)],
      startedAt: from + index * 1000, endedAt: from + index * 1000 + 500,
    })));
    host.modelAnswers.push("## 概览\n\n生成完成。");
    const report = await generateReport({ host, raw, repo }, { from, to: from + 86_400_000 });
    expect(report.sessionCount).toBeLessThan(30);
    expect(report.sessionCount).toBeGreaterThan(0);
    expect(report.entry.sources).toHaveLength(report.sessionCount);
    expect(host.modelCalls[0].prompt.match(/Long summary \d+\|/g)).toHaveLength(report.sessionCount);
    expect(report.entry.sources.at(-1)).toBe("h/claude/s29");
  });

  it("refuses empty or inverted ranges", async () => {
    await expect(generateReport({ host, raw, repo }, { from: 10, to: 5 })).rejects.toMatchObject({ code: "invalid_range", message: expect.stringContaining("Invalid time range") });
    await expect(generateReport({ host, raw, repo }, { from: 0, to: 1000 })).rejects.toMatchObject({ code: "no_summaries", message: expect.stringContaining("No session summaries") });
  });
});

describe("skill candidates", () => {
  it("templates paths, numbers, hashes and ids", () => {
    expect(templateCommand("cd /home/me/repo && git checkout 3f2a9c1d8e")).toBe("cd <PATH> && git checkout <HASH>");
    expect(templateCommand("pytest tests/test_x.py -k foo -n 8")).toBe("pytest <PATH> -k foo -n <N>");
    expect(templateCommand("ssh 192.0.2.10 uptime")).toBe("ssh <IP> uptime");
    expect(templateCommand("kill 12345")).toBe("kill <N>");
  });

  it("needs ≥3 sessions on ≥2 days and keeps maximal sequences", () => {
    const flow = ["git pull", "npm ci", "npm run typecheck", "npx vitest run"];
    const sessions = [
      { sessionId: "a", day: "2026-11-01", templates: ["ls", ...flow] },
      { sessionId: "b", day: "2026-11-01", templates: [...flow, "git push"] },
      { sessionId: "c", day: "2026-11-02", templates: flow },
    ];
    const found = findRepeatedSequences(sessions);
    expect(found[0].steps).toEqual(flow);
    expect(found[0].sessions).toHaveLength(3);
    expect(found.some((candidate) => candidate.steps.length === 3)).toBe(false);
    expect(findRepeatedSequences(sessions.map((session) => ({ ...session, day: "2026-11-01" })))).toEqual([]);
    expect(findRepeatedSequences(sessions.slice(0, 2))).toEqual([]);
  });

  it("drafts skills from repeated flows and never re-proposes a rejected one", async () => {
    const now = new Date(2026, 10, 19).getTime();
    const flow = (dir: string) => [call(`cd /src/${dir}`), result(""), call("npm ci"), result(""), call("npm run typecheck"), result(""), call("npx vitest run"), result("")];
    ["a", "b", "c"].forEach((name, index) => {
      const id = `h/claude/${name}`;
      raw.sessions.push(fakeSummary({ id, startedAt: now - (index + 1) * 86_400_000, endedAt: now - (index + 1) * 86_400_000 + 1000 }));
      raw.records.set(id, flow(name));
    });
    const skillJson = JSON.stringify({ name: "full-check", description: "提交前跑完整检查", body: "## 步骤\n\n1. npm ci", tags: ["测试"] });
    host.modelAnswers.push(skillJson);
    const discoverer = new SkillDiscoverer({ host, raw, service, now: () => now });
    const first = await discoverer.discover();
    expect(first.candidates).toBe(1);
    expect(first.proposed[0]).toMatchObject({ status: "added", item: { kind: "skill", name: "full-check", origin: "skills.discover" } });
    expect(host.modelCalls[0].prompt).toContain("cd <PATH>");
    const [item] = await pending.list();
    await service.reject(item.id);
    const second = await discoverer.discover();
    expect(second.proposed).toEqual([]);
    expect(host.modelCalls).toHaveLength(1);
  });

  it("drafts a skill from one session", async () => {
    raw.sessions.push(fakeSummary({ id: "h/claude/one", title: "发布" }));
    raw.records.set("h/claude/one", [call("npm run build"), result(""), call("npm publish"), result("")]);
    host.modelAnswers.push(JSON.stringify({ name: "release", description: "发布新版本", body: "1. npm run build" }));
    const outcome = await new SkillDiscoverer({ host, raw, service }).fromSession("h/claude/one");
    expect(outcome).toMatchObject({ status: "added", item: { origin: "session-skill", sources: ["h/claude/one"] } });
  });
});
