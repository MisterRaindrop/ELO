import { afterEach, expect, it, vi } from "vitest";
import { worktreeDeletionModes } from "../../shared/worktree-cleanup";
import { CoreDatabase } from "../core/database";
import { ExecutionStore } from "../executions/ExecutionStore";
import { WorktreeDeletionSetting, worktreeSwitch } from "./worktree-switches";

afterEach(() => { vi.unstubAllEnvs(); });

it("goes by the environment, then the stored value, then the default", () => {
  const core = new CoreDatabase(":memory:");
  expect(worktreeSwitch(core, "cowCopy")).toBe(true);
  core.db.prepare("INSERT INTO settings (key, value) VALUES ('worktree.cowCopy', 'false')").run();
  expect(worktreeSwitch(core, "cowCopy")).toBe(false);
  vi.stubEnv("MOSHI_WORKTREE_SWITCH_COW_COPY", "1");
  expect(worktreeSwitch(core, "cowCopy")).toBe(true);
  vi.stubEnv("MOSHI_WORKTREE_SWITCH_COW_COPY", "maybe");
  expect(worktreeSwitch(core, "cowCopy")).toBe(false);
});

it("keeps the chosen way to delete, and deletes in the background until there is one it knows", () => {
  const core = new CoreDatabase(":memory:");
  const deletion = new WorktreeDeletionSetting(core);
  expect(deletion.get()).toBe("background");
  for (const mode of ["fast", "wait"] as const) {
    expect(deletion.set({ mode })).toBe(mode);
    expect(new WorktreeDeletionSetting(core).get()).toBe(mode);
  }
  for (const value of ["fast", { mode: "instant" }, null, undefined]) expect(() => deletion.set(value)).toThrow("Invalid");
  expect(deletion.get()).toBe("wait");
  core.db.prepare("UPDATE settings SET value = '\"from a newer version\"' WHERE key = 'worktree.deletion'").run();
  expect(deletion.get()).toBe("background");
});

it("leaves the other settings readable, which share its table and read every row as JSON", () => {
  const core = new CoreDatabase(":memory:");
  const store = new ExecutionStore(core);
  const before = store.settings();
  for (const mode of worktreeDeletionModes) {
    new WorktreeDeletionSetting(core).set({ mode });
    expect(store.settings()).toEqual(before);
  }
});
