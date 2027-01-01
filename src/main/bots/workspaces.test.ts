import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gitDiscards } from "../worktrees/worktree-guard-fixture";
import { ensureConversationWorktree, orphanWorktrees, removeCleanWorktree } from "../executions/Worktrees";
import { ensureTempWorkspace, isConversationWorkspace, workspaceDirectoryName } from "./workspaces";

const cleanups: string[] = [];
const temp = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe("temporary workspaces", () => {
  it("names a workspace after the chat, with its id, and only characters a path can hold", () => {
    expect(workspaceDirectoryName({ id: "group-6255f2a3-3c73-4b20", name: "testa、testb协作组" })).toBe("testa、testb协作组-6255f2a3");
    expect(workspaceDirectoryName({ id: "chat-abc", name: "../a/b:c*?" })).toBe("a-b-c-abc");
    expect(workspaceDirectoryName({ id: "group-1234567890", name: "   " })).toBe("对话-12345678");
    expect(workspaceDirectoryName({ id: "group-x", name: "长".repeat(100) })).toBe(`${"长".repeat(40)}-x`);
  });

  it("creates the directory with its owner marker, and never takes over one that belongs to something else", () => {
    const root = temp("moshi-ws-");
    const conversation = { id: "group-aaaaaaaa-1", name: "协作组" };
    // A directory the user made with the same name, and one owned by another chat.
    mkdirSync(join(root, "协作组-aaaaaaaa"));
    mkdirSync(join(root, "协作组-aaaaaaaa-2"));
    writeFileSync(join(root, "协作组-aaaaaaaa-2", ".moshi-workspace"), JSON.stringify({ conversationId: "group-other" }));
    const path = ensureTempWorkspace(root, conversation);
    expect(path).toBe(join(root, "协作组-aaaaaaaa-3"));
    expect(isConversationWorkspace(path, conversation.id)).toBe(true);
    // A recorded path is kept even after the chat is renamed, and recreated if it was deleted.
    expect(ensureTempWorkspace(root, { ...conversation, name: "新名字" }, path)).toBe(path);
    rmSync(path, { recursive: true });
    expect(ensureTempWorkspace(root, { ...conversation, name: "新名字" }, path)).toBe(path);
    expect(existsSync(join(path, ".moshi-workspace"))).toBe(true);
  });
});

describe("conversation worktrees and orphans", () => {
  function repo(): string {
    const dir = temp("moshi-wt-repo-");
    const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "pipe" });
    git("init", "-q", "-b", "main");
    mkdirSync(join(dir, "app"));
    writeFileSync(join(dir, "app", "main.py"), "print(1)\n");
    git("add", "."); git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init");
    return dir;
  }

  it("creates one worktree per conversation, reuses it, and keeps the project's subdirectory", async () => {
    const project = repo();
    const root = temp("moshi-wt-root-");
    const first = await ensureConversationWorktree(join(project, "app"), "group-12345678-x", root);
    expect(first).toMatchObject({ created: true, branch: "moshi/12345678", cwd: join(first.path, "app") });
    const again = await ensureConversationWorktree(join(project, "app"), "group-12345678-x", root);
    expect(again).toMatchObject({ created: false, path: first.path, branch: first.branch });
    // The branch outlives a removed worktree and is picked up again.
    execFileSync("git", ["-C", project, "worktree", "remove", first.path]);
    const back = await ensureConversationWorktree(project, "group-12345678-x", root);
    expect(back).toMatchObject({ created: true, branch: "moshi/12345678" });
  });

  it("lists worktrees nothing refers to and removes only clean ones", async () => {
    const project = repo();
    const root = temp("moshi-wt-root-");
    const kept = await ensureConversationWorktree(project, "group-aaaaaaaa", root);
    const clean = await ensureConversationWorktree(project, "group-bbbbbbbb", root);
    const dirty = await ensureConversationWorktree(project, "group-cccccccc", root);
    writeFileSync(join(dirty.path, "wip.txt"), "unsaved\n");
    const orphans = await orphanWorktrees(root, new Set([kept.path]));
    expect(orphans.map((orphan) => [orphan.path, orphan.dirty, orphan.branch]).sort()).toEqual([
      [clean.path, false, "moshi/bbbbbbbb"], [dirty.path, true, "moshi/cccccccc"],
    ].sort());
    gitDiscards();
    await removeCleanWorktree(clean.path);
    expect(existsSync(clean.path)).toBe(false);
    await expect(removeCleanWorktree(dirty.path)).rejects.toThrow("有未提交的改动");
    expect(readFileSync(join(dirty.path, "wip.txt"), "utf8")).toBe("unsaved\n");
    // The branch stays.
    expect(execFileSync("git", ["-C", project, "branch", "--list", "moshi/bbbbbbbb"], { encoding: "utf8" })).toContain("moshi/bbbbbbbb");
  });
});
