import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { readHistoryPage } from "./history";
import { StructuredChatStore } from "./structured-chat-store";
import { acpFileEdits, claudeFileEdits, codexFileEdits, TurnActivityCollector } from "./turn-activity";
const exec = promisify(execFile);
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))); });

it.skipIf(process.platform === "win32")("reopens the original turn patch after the Agent commits, preserving an unrelated dirty README and untracked data", async () => {
  const root = await mkdtemp(join(tmpdir(), "moshi-turn-review-"));
  roots.push(root);
  const repo = join(root, "repo"), dataDirectory = join(root, "app-data");
  await mkdir(repo);
  // Run only in this fresh fixture, with a repo-local author for its two commits.
  const git = (...args: string[]) => exec("git", ["-c", "user.name=Review fixture", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: repo });
  await git("init", "-q");
  await writeFile(join(repo, "parser.ts"), "old\n");
  await writeFile(join(repo, "README.md"), "original notes\n");
  await git("add", "--", "parser.ts", "README.md");
  await git("commit", "-qm", "Initial files");
  await writeFile(join(repo, "README.md"), "my uncommitted work\n");
  await writeFile(join(repo, "personal-untracked.txt"), "private notes MUST NOT appear");
  await writeFile(join(repo, "parser.ts"), "new\n");
  const patch = (await git("diff", "--", "parser.ts")).stdout;
  const files = codexFileEdits(repo, [{ path: join(repo, "parser.ts"), kind: { type: "update" }, diff: patch }]);
  await git("add", "--", "parser.ts");
  await git("commit", "-qm", "Fix parser");
  expect((await git("diff", "--", "parser.ts")).stdout).toBe("");
  const collector = new TurnActivityCollector();
  collector.files("apply-1", files);
  const store = new StructuredChatStore({ dataDirectory });
  const thread = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  await store.put({ id: "chat", hostId: "h", agent: "codex", agentSessionId: thread, cwd: repo, title: "Parser", createdAt: new Date().toISOString() });
  await store.saveTurnActivity("chat", "codex:turn-one", collector.snapshot()!);
  const archived = join(root, ".codex", "archived_sessions");
  await mkdir(archived, { recursive: true });
  const transcript = join(archived, `rollout-2026-10-01T00-00-00-${thread}.jsonl`);
  const reply = (text: string) => ({ type: "response_item", payload: { role: "assistant", type: "message", phase: "final_answer", content: [{ type: "output_text", text }] } });
  await writeFile(transcript, [
    { type: "session_meta", payload: { id: thread, cwd: repo } }, { type: "turn_context", payload: { turn_id: "turn-one" } },
    reply("Turn one finished"), { type: "event_msg", payload: { type: "task_complete", turn_id: "turn-one" } },
    { type: "turn_context", payload: { turn_id: "unrelated-turn" } }, reply("Another answer"),
    { type: "event_msg", payload: { type: "task_complete", turn_id: "unrelated-turn" } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  // A new store instance and the real Python record reader, after another later edit to parser.ts.
  await writeFile(join(repo, "parser.ts"), "different later contents\n");
  const reopened = new StructuredChatStore({ dataDirectory });
  const page = await readHistoryPage({ run: async (_host, argv) => {
    const run = await exec(argv[0], argv.slice(1), { env: { ...process.env, HOME: root, USERPROFILE: root, CODEX_HOME: join(root, ".codex") } });
    return { ...run, exitCode: 0 };
  } }, { id: "h" } as HostRecord, { agent: "codex", agentSessionId: thread, cwd: repo, path: transcript },
  undefined, undefined, keys => reopened.readTurnActivities("chat", keys));
  expect(page.events.map(row => row.turnActivity ? "review" : row.text)).toEqual(["Turn one finished", "review", "Another answer"]);
  expect(page.events[1].turnActivity?.edits).toEqual([{ path: "parser.ts", patch, added: 1, removed: 1 }]);
  expect(JSON.stringify(page.events)).not.toMatch(/README|private notes|personal-untracked|different later contents/u);
  expect(await readFile(join(repo, "README.md"), "utf8")).toBe("my uncommitted work\n");
  await reopened.remove("chat");
  expect(await reopened.readTurnActivities("chat", ["codex:turn-one"])).toEqual(new Map());
});

it("accepts successful native file receipts only inside this project and keeps the individual edit evidence", () => {
  expect(codexFileEdits("/repo", [{ path: "../external", kind: { type: "add" }, diff: "private" }])).toEqual([]);
  expect(codexFileEdits("/repo", [{ path: "parser.ts", kind: { type: "update", move_path: "/sibling/new.ts" }, diff: "" }])).toEqual([]);
  expect(claudeFileEdits("/repo", { type: "create", filePath: "/repo/file.ts", content: "line\n", structuredPatch: [] })[0]).toMatchObject({ path: "file.ts", added: 1, removed: 0 });
  expect(claudeFileEdits("/repo", { filePath: "/repo/file.ts", type: "create", content: "skipped", structuredPatch: [], userModified: true })).toEqual([]);
  expect(claudeFileEdits("/repo", { filePath: "/repo/file.ts", type: "create", content: "staged", structuredPatch: [], staged: true })).toEqual([]);
  expect(claudeFileEdits("/repo", { filePath: "/repo/file.ts", type: "update", structuredPatch: [] })).toEqual([]);
});

it("requires forge command receipts for PRs and CI, including failed checks and GitLab MRs", () => {
  const activity = new TurnActivityCollector();
  const pr = "https://github.com/acme/repo/pull/7";
  const mr = "https://git.example.test/group/project/-/merge_requests/9";
  activity.shell("echo gh pr create", pr, true);
  activity.shell("gh pr create", pr, false);
  activity.shell("gh pr create && echo", pr, true);
  activity.shell("npm test", "all passed", true);
  expect(activity.snapshot()).toBeUndefined();
  activity.shell("/bin/zsh -lc 'gh pr create --fill'", pr, true);
  activity.shell("glab mr create --fill --yes", mr, true);
  activity.shell("gh pr checks --json name,bucket,link", JSON.stringify([{ name: "build", bucket: "fail" }]), false);
  activity.shell("glab ci get --output json", JSON.stringify({ id: 31, status: "running", web_url: "https://git.example.test/group/project/-/pipelines/31" }), true);
  expect(activity.snapshot()).toEqual({ edits: [], pullRequests: [pr, mr], checks: [
    { name: "build", state: "fail" }, { name: "Pipeline #31", state: "running", url: "https://git.example.test/group/project/-/pipelines/31" },
  ] });
});


it("recognizes successful forge MCP results without promoting arbitrary tool text", () => {
  const activity = new TurnActivityCollector();
  const pr = "https://github.com/team/project/pull/12";
  const result = { content: [{ type: "text", text: JSON.stringify({ html_url: pr }) }] };
  activity.forge("other", "create_pull_request", result);
  activity.forge("github", "list_pull_requests", result);
  activity.forge("github", "create_pull_request", { ...result, isError: true });
  expect(activity.snapshot()).toBeUndefined();
  activity.forge("github", "create_pull_request", result);
  activity.forge("github", "list_workflow_jobs", { structuredContent: { jobs: [{ name: "unit", conclusion: "success" }] } });
  expect(activity.snapshot()).toEqual({ edits: [], pullRequests: [pr], checks: [{ name: "unit", state: "success" }] });
});

it("normalizes Antigravity replacement hunks, nested edits and complete file writes", () => {
  const Path = "/repo/a.ts";
  expect(acpFileEdits("/repo", "edit", { Path, Replacement: "b", Target: "a" }, {}))
    .toMatchObject([{ path: "a.ts", added: 1, removed: 1, patch: "@@ -1,1 +1,1 @@\n-a\n+b" }]);
  const [change] = acpFileEdits("/repo", "edit", JSON.stringify({ Path, Edits: [
    { StartLine: 2, Target: "a", Replacement: "a\nb\n" },
    { StartLine: 9, TargetContent: "c", ReplacementContent: "d" },
  ] }), {});
  expect(change).toMatchObject({ added: 3, removed: 2 });
  expect(change.patch).toContain("@@ -9,1 +10,1 @@");
  expect(acpFileEdits("/repo", "write_to_file", { Path, Content: "foo\nbar\n" }, {})[0]).toMatchObject({ added: 2 });
  expect(acpFileEdits("/repo", "write_file", { Path: "/outside", Content: "foo" }, {})).toEqual([]);
});
