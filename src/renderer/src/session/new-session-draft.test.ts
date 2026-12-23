// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { createNewSessionDraftStore, hasNewSessionDraft, NEW_SESSION_DRAFT_KEY } from "./new-session-draft";

afterEach(() => { sessionStorage.clear(); vi.restoreAllMocks(); });

it.each([
  { name: "custom session" }, { checkoutChosen: true }, { taskName: "task" },
  { branchName: "feature/topic" }, { runSetup: false }, { start: { kind: "local" as const, ref: "other" } },
])("retains form-only drafts through generic + restoration: %j", (fields) => {
  const draft = createNewSessionDraftStore();
  draft.update(fields);
  expect(hasNewSessionDraft(draft.getSnapshot())).toBe(true);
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
