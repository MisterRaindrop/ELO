import { afterEach, expect, it, vi } from "vitest";
import { CoreDatabase } from "../core/database";
import { worktreeSwitch } from "./worktree-switches";

afterEach(() => { vi.unstubAllEnvs(); });

it("goes by the environment, then the stored value, then the default", () => {
  const core = new CoreDatabase(":memory:");
  expect(worktreeSwitch(core, "cowCopy")).toBe(true);
  expect(worktreeSwitch(core, "stagedTrash")).toBe(false);
  expect(worktreeSwitch(core, "asyncCleanup")).toBe(true);
  core.db.prepare("INSERT INTO settings (key, value) VALUES ('worktree.asyncCleanup', 'false')").run();
  expect(worktreeSwitch(core, "asyncCleanup")).toBe(false);
  vi.stubEnv("MOSHI_WORKTREE_SWITCH_ASYNC_CLEANUP", "1");
  expect(worktreeSwitch(core, "asyncCleanup")).toBe(true);
  vi.stubEnv("MOSHI_WORKTREE_SWITCH_ASYNC_CLEANUP", "maybe");
  expect(worktreeSwitch(core, "asyncCleanup")).toBe(false);
});
