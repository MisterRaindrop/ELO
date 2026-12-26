import { expect, it } from "vitest";
import type { WorktreeOverview } from "../../../shared/worktrees";
import { workspaceCheckout } from "./active-workspace";

const overview: WorktreeOverview = {
  hostId: "mac", checkedAt: 1,
  directories: { "/wt/b/src": { repo: "/repo/b", worktree: "/wt/b" } },
  repos: [{ path: "/repo/b", worktrees: [
    { path: "/wt/b", main: false, bare: false, locked: false, prunable: false, moshi: false, branch: "topic" },
  ] }],
};
const cached = { directory: "/repo/a", repositoryPath: "/repo/a", branch: "main" };

it("does not carry a cached branch across checkouts, prefix matches or missing directories", () => {
  expect(workspaceCheckout("/repo/ab", undefined, cached).branch).toBeUndefined();
  expect(workspaceCheckout("", overview, cached).branch).toBeUndefined();
  expect(workspaceCheckout("/repo/a/", undefined, cached).branch).toBe("main");
  expect(workspaceCheckout("/wt/b/src", overview, cached)).toMatchObject({ repo: "b", branch: "topic" });
  expect(workspaceCheckout("/wt/b/src", { ...overview, repos: [] }, { ...cached, repositoryPath: "/repo/b" }).branch)
    .toBeUndefined();
});

it("respects a detached checkout even when an older status still lists a branch", () => {
  const detached = structuredClone(overview);
  detached.repos[0].worktrees[0].branch = undefined;
  expect(workspaceCheckout("/wt/b/src", detached, { ...cached, repositoryPath: "/wt/b" }).branch).toBeUndefined();
});
