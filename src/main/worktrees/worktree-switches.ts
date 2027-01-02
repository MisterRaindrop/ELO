import { isWorktreeDeletionMode, worktreeDeletionModes, type WorktreeDeletionMode } from "../../shared/worktree-cleanup";
import type { CoreDatabase } from "../core/database";

/** Ways to turn a step of the worktree plan back off without a new release. */
const DEFAULTS = {
  /** Prefer copy-on-write for shared directories and large ignored files. */
  cowCopy: true,
} as const;

const read = (core: CoreDatabase, key: string): unknown =>
  (core.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value?: unknown } | undefined)?.value;

/** A row `worktree.<name>` in the settings table; MOSHI_WORKTREE_SWITCH_COW_COPY=0 and the like go before it. */
export function worktreeSwitch(core: CoreDatabase, name: keyof typeof DEFAULTS): boolean {
  const variable = `MOSHI_WORKTREE_SWITCH_${name.replace(/[A-Z]/gu, (letter) => `_${letter}`).toUpperCase()}`;
  for (const value of [process.env[variable], read(core, `worktree.${name}`)]) {
    if (value === "1" || value === "true") return true;
    if (value === "0" || value === "false") return false;
  }
  return DEFAULTS[name];
}

/** 设置 › Worktree 清理 › 删除方式. A change counts from the next deletion on. Kept as JSON, like every
 *  row of this table: ExecutionStore.settings() parses them all, and one that is not fails the app's start. */
export class WorktreeDeletionSetting {
  constructor(private readonly core: CoreDatabase) {}

  get(): WorktreeDeletionMode {
    const mode = worktreeDeletionModes.find((known) => JSON.stringify(known) === read(this.core, "worktree.deletion"));
    return mode ?? "background";
  }

  /** As the window asks for it: { mode }. */
  set(value: unknown): WorktreeDeletionMode {
    const mode: unknown = typeof value === "object" && value !== null ? (value as { mode?: unknown }).mode : undefined;
    if (!isWorktreeDeletionMode(mode)) throw new Error("Invalid worktree deletion mode");
    this.core.db.prepare("INSERT INTO settings (key, value) VALUES ('worktree.deletion', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(mode));
    return mode;
  }
}
