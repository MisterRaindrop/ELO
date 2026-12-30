// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createNewSessionDraftStore,
  findWorktreeRepo,
  forgetRecentDirectories,
  hasNewSessionDraft,
  NEW_SESSION_DRAFT_KEY,
  NEW_SESSION_RECENT_KEY,
  readRecentDirectories,
  reconcileDeletedWorktreesInComposer,
  rememberRecentDirectory,
  subscribeRecentDirectories,
} from "./new-session-draft";
import { worktreeKey } from "./worktree-groups";

let localStore: Map<string, string>;
beforeEach(() => {
  localStore = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => localStore.get(key) ?? null,
    setItem: (key: string, value: string) => { localStore.set(key, value); },
    removeItem: (key: string) => { localStore.delete(key); },
    clear: () => { localStore.clear(); },
  });
});

afterEach(() => { sessionStorage.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it.each([
  { name: "custom session" }, { checkoutChosen: true }, { taskName: "task" },
  { branchName: "feature/topic" }, { runSetup: false }, { start: { kind: "local" as const, ref: "other" } },
  { cloudTarget: "Codex" as const }, { cloudTarget: "AGY" as const }, { cloudProjectId: "cp_demo" }, { cloudEnvId: "env_1" }, { cloudProject: "Demo" },
])("retains form-only drafts through generic + restoration: %j", (fields) => {
  const draft = createNewSessionDraftStore();
  draft.update(fields);
  expect(hasNewSessionDraft(draft.getSnapshot())).toBe(true);
});

it.each(["Codex", "AGY"] as const)("retains %s and unfinished cloud fields through reload and worktree repair, then clears them", (cloudTarget) => {
  const cloud = { cloudTarget, cloudProjectId: "cp_demo", cloudEnvId: "env_1", cloudProject: "Demo " };
  const store = createNewSessionDraftStore(true);
  store.update({ ...cloud, hostId: "local", directory: "/worktree/sub", checkout: "worktree" });
  const restored = createNewSessionDraftStore(true);
  expect(restored.getSnapshot()).toMatchObject(cloud);
  const { draftPatch } = reconcileDeletedWorktreesInComposer({
    removed: [{ hostId: "local", path: "/worktree", repo: "/repo" }],
    draft: restored.getSnapshot(),
  });
  restored.update(draftPatch!);
  expect(restored.getSnapshot()).toMatchObject({ ...cloud, directory: "/repo", checkout: "current" });
  restored.clear();
  expect(hasNewSessionDraft(restored.getSnapshot())).toBe(false);
  expect(sessionStorage.getItem(NEW_SESSION_DRAFT_KEY)).not.toContain("cloud");
  expect(hasNewSessionDraft(createNewSessionDraftStore(true).getSnapshot())).toBe(false);
});

it.each(["codex", "agy", "unknown", 1, { provider: "agy" }])("ignores malformed stored cloud fields %j", (cloudTarget) => {
  sessionStorage.setItem(NEW_SESSION_DRAFT_KEY, JSON.stringify({ cloudTarget, cloudProjectId: "-invalid", cloudEnvId: 1, cloudProject: ["demo"] }));
  const draft = createNewSessionDraftStore(true).getSnapshot();
  expect(draft.cloudTarget).toBeUndefined();
  expect(draft.cloudProjectId).toBeUndefined();
  expect(draft.cloudEnvId).toBeUndefined();
  expect(draft.cloudProject).toBeUndefined();
  expect(hasNewSessionDraft(draft)).toBe(false);
});

it("drops worktree ancestry and lane metadata when the composer changes project", () => {
  const draft = createNewSessionDraftStore();
  draft.update({ initialized: true, hostId: "a", directory: "/first", prompt: "keep", context: { hostId: "a", directory: "/first", folderId: "folder", fromWorktree: true, forceWorktree: true, parentWorktreeKey: "old-parent", initialWorktreeStatus: "old-lane" } });
  draft.update({ hostId: "b", directory: "/second" });
  expect(draft.getSnapshot()).toMatchObject({ prompt: "keep", context: { hostId: "b", directory: "/second", folderId: "folder" } });
  expect(draft.getSnapshot().context).not.toHaveProperty("parentWorktreeKey");
  expect(draft.getSnapshot().context).not.toHaveProperty("fromWorktree");
  expect(draft.getSnapshot().context).not.toHaveProperty("forceWorktree");
  expect(draft.getSnapshot().context).not.toHaveProperty("initialWorktreeStatus");
});

it("keeps explicit worktree context while resolving the draft's first target", () => {
  const draft = createNewSessionDraftStore();
  draft.update({ context: { forceWorktree: true, parentWorktreeKey: "parent" } });
  draft.update({ initialized: true, hostId: "a", directory: "/first" });
  expect(draft.getSnapshot().context).toEqual({ hostId: "a", directory: "/first", forceWorktree: true, parentWorktreeKey: "parent" });
});

it("restores all text/form fields from sessionStorage without persisting binary images or object URLs", () => {
  const draft = createNewSessionDraftStore(true);
  const image = { key: 1, name: "shot.png", mimeType: "image/png", data: "private-image-data", preview: "blob:shot" };
  draft.update({ prompt: " exact draft\n", hostId: "other-host", directory: "/repo/worktree", checkout: "worktree", start: { kind: "remote", ref: "refs/remotes/origin/main" }, taskName: "fix", branchName: "feature/fix", runSetup: false, name: "draft-session", checkoutChosen: true, initialized: true, images: [image] });
  const serialized = sessionStorage.getItem(NEW_SESSION_DRAFT_KEY)!;
  expect(serialized).not.toContain(image.data);
  expect(serialized).not.toContain(image.preview);
  const restored = createNewSessionDraftStore(true).getSnapshot();
  expect(restored).toEqual({ ...draft.getSnapshot(), images: [] });
  expect(hasNewSessionDraft(restored)).toBe(true);
});

it("releases only removed image URLs, keeps failed drafts, and resets all fields on clear", () => {
  const revoke = vi.fn();
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, writable: true, value: revoke });
  const draft = createNewSessionDraftStore();
  const images = [1, 2].map((key) => ({ key, name: `${key}.png`, mimeType: "image/png", data: "data", preview: `blob:${key}` }));
  draft.update({ prompt: "draft", images, hostId: "host", directory: "/repo", checkout: "worktree", start: { kind: "commit", sha: "abcdef" }, taskName: "fix", branchName: "fix", runSetup: false, name: "name" });
  draft.update({ images: [images[1]] });
  expect(revoke.mock.calls).toEqual([["blob:1"]]);
  draft.update({ prompt: "draft still here" });
  expect(revoke).toHaveBeenCalledTimes(1);
  draft.clear();
  expect(revoke.mock.calls).toEqual([["blob:1"], ["blob:2"]]);
  expect(draft.getSnapshot()).toMatchObject({ prompt: "", images: [], hostId: "host", directory: "/repo", checkout: "current", start: { kind: "head" }, taskName: "", branchName: "", runSetup: true, name: "" });
  expect(hasNewSessionDraft(draft.getSnapshot())).toBe(false);
  draft.dispose();
  expect(revoke).toHaveBeenCalledTimes(2);
});

it("retains text on unload and safely ignores invalid stored fields", () => {
  sessionStorage.setItem(NEW_SESSION_DRAFT_KEY, JSON.stringify({ prompt: "saved", images: [{ preview: "untrusted" }], hostId: 42, checkout: "bad", runSetup: "yes", start: { kind: "commit", sha: 1 } }));
  const draft = createNewSessionDraftStore(true);
  expect(draft.getSnapshot()).toMatchObject({ prompt: "saved", images: [], checkout: "current", runSetup: true, start: { kind: "head" } });
  expect(draft.getSnapshot().hostId).toBeUndefined();
  draft.update({ name: "keep-name" });
  draft.dispose();
  expect(createNewSessionDraftStore(true).getSnapshot()).toMatchObject({ prompt: "saved", name: "keep-name" });
  sessionStorage.setItem(NEW_SESSION_DRAFT_KEY, "{broken");
  expect(createNewSessionDraftStore(true).getSnapshot().prompt).toBe("");
});

it("releases previews on app teardown while leaving saved text available", () => {
  const revoke = vi.fn();
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, writable: true, value: revoke });
  const draft = createNewSessionDraftStore(true);
  draft.update({ prompt: "restore after reload", images: [{ key: 1, name: "shot.png", mimeType: "image/png", data: "aW1hZ2U=", preview: "blob:unload" }] });
  draft.dispose();
  expect(revoke).toHaveBeenCalledWith("blob:unload");
  expect(createNewSessionDraftStore(true).getSnapshot()).toMatchObject({ prompt: "restore after reload", images: [] });
});

it("prunes deleted worktrees and their subdirectories from recent directories and notifies subscribers", () => {
  const listener = vi.fn();
  const unsubscribe = subscribeRecentDirectories(listener);
  rememberRecentDirectory("local", "/Users/me/ELO");
  rememberRecentDirectory("local", "/Users/me/.moshi/worktrees/ELO-25b8f153");
  rememberRecentDirectory("local", "/Users/me/.moshi/worktrees/ELO-25b8f153/apps/web");
  rememberRecentDirectory("other", "/Users/me/.moshi/worktrees/ELO-25b8f153");
  listener.mockClear();

  const updated = forgetRecentDirectories([{ hostId: "local", path: "/Users/me/.moshi/worktrees/ELO-25b8f153" }]);
  expect(updated).toEqual({
    local: ["/Users/me/ELO"],
    other: ["/Users/me/.moshi/worktrees/ELO-25b8f153"],
  });
  expect(readRecentDirectories()).toEqual(updated);
  expect(JSON.parse(localStorage.getItem(NEW_SESSION_RECENT_KEY)!)).toEqual(updated);
  expect(listener).toHaveBeenCalledTimes(1);

  // Calling again when nothing matches is a no-op.
  forgetRecentDirectories([{ hostId: "local", path: "/Users/me/.moshi/worktrees/missing" }]);
  expect(listener).toHaveBeenCalledTimes(1);
  unsubscribe();
});

it("resolves a deleted worktree's parent repo from cached overviews", () => {
  const overview = {
    hostId: "local",
    directories: { "/Users/me/.moshi/worktrees/ELO-25b8f153/sub": { repo: "/Users/me/ELO", worktree: "/Users/me/.moshi/worktrees/ELO-25b8f153" } },
    repos: [{
      path: "/Users/me/ELO",
      worktrees: [
        { path: "/Users/me/ELO", branch: "main", main: true, bare: false, locked: false, prunable: false, moshi: false },
        { path: "/Users/me/.moshi/worktrees/ELO-25b8f153", branch: "moshi/fix", main: false, bare: false, locked: false, prunable: false, moshi: true },
      ],
    }],
    checkedAt: 1,
  };
  expect(findWorktreeRepo(overview, "/Users/me/.moshi/worktrees/ELO-25b8f153/")).toBe("/Users/me/ELO");
  expect(findWorktreeRepo(overview, "/Users/me/.moshi/worktrees/unknown")).toBeUndefined();
});

it("moves draft and newSessionContext from a deleted worktree back to its parent repo without losing prompt text", () => {
  const store = createNewSessionDraftStore();
  const wtPath = "/Users/me/.moshi/worktrees/ELO-25b8f153";
  const repoPath = "/Users/me/ELO";
  store.update({
    hostId: "local",
    directory: wtPath,
    prompt: "keep typing",
    checkout: "worktree",
    checkoutChosen: true,
    taskName: "old",
    branchName: "moshi/old",
    runSetup: false,
    initialized: true,
    context: {
      hostId: "local",
      directory: wtPath,
      fromWorktree: true,
      parentWorktreeKey: worktreeKey("local", wtPath),
      folderId: "f1",
    },
  });

  const result = reconcileDeletedWorktreesInComposer({
    removed: [{ hostId: "local", path: wtPath, repo: repoPath }],
    draft: store.getSnapshot(),
    newSessionContext: {
      hostId: "local",
      directory: wtPath,
      fromWorktree: true,
      parentWorktreeKey: worktreeKey("local", wtPath),
      folderId: "f1",
    },
  });

  expect(result.draftPatch).toEqual({
    hostId: "local",
    directory: repoPath,
    context: { hostId: "local", directory: repoPath, folderId: "f1" },
    checkout: "current",
    start: { kind: "head" },
    taskName: "",
    branchName: "",
    runSetup: true,
    checkoutChosen: false,
    initialized: true,
  });
  expect(result.contextChanged).toBe(true);
  expect(result.nextNewSessionContext).toEqual({ hostId: "local", directory: repoPath, folderId: "f1" });
  expect(result.clearParentWorktreeRef).toBe(true);
  store.update(result.draftPatch!);
  expect(store.getSnapshot().prompt).toBe("keep typing");
  expect(store.getSnapshot().directory).toBe(repoPath);
});

it("falls back to an empty initial project when a deleted worktree has no distinct parent repo", () => {
  const store = createNewSessionDraftStore();
  const wtPath = "/Users/me/.moshi/worktrees/ELO-25b8f153";
  store.update({ hostId: "local", directory: wtPath, initialized: true });
  const result = reconcileDeletedWorktreesInComposer({
    removed: [{ hostId: "local", path: wtPath }],
    draft: store.getSnapshot(),
  });
  expect(result.draftPatch).toMatchObject({ hostId: "local", directory: undefined, initialized: true });
  expect(result.contextChanged).toBe(false);
});

it("retargets an empty draft to the parent repo when deleting the active session's worktree", () => {
  const store = createNewSessionDraftStore();
  store.update({ hostId: "local", directory: "/Users/me/other", initialized: true });
  const wtEntry = { hostId: "local", path: "/Users/me/.moshi/worktrees/ELO-25b8f153", repo: "/Users/me/ELO" };
  const emptyResult = reconcileDeletedWorktreesInComposer({
    removed: [wtEntry],
    draft: store.getSnapshot(),
    activeViewRemovedEntry: wtEntry,
  });
  expect(emptyResult.draftPatch).toMatchObject({ hostId: "local", directory: "/Users/me/ELO", initialized: true });

  // A non-empty draft for an unrelated project is left intact.
  store.update({ prompt: "working on other" });
  const nonEmptyResult = reconcileDeletedWorktreesInComposer({
    removed: [wtEntry],
    draft: store.getSnapshot(),
    activeViewRemovedEntry: wtEntry,
  });
  expect(nonEmptyResult.draftPatch).toBeUndefined();
});
