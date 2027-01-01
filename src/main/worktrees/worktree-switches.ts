import type { CoreDatabase } from "../core/database";

/** Ways to turn a step of the worktree plan back off without a new release. */
const DEFAULTS = {
  /** Deletions run in the background; off, a request waits for its deletion. */
  asyncCleanup: true,
  /** Prefer copy-on-write for shared directories and large ignored files. */
  cowCopy: true,
  /** Worktrees Moshi made on this Mac are moved out of the way first, and their files deleted after. */
  stagedTrash: false,
} as const;

/** A row `worktree.<name>` in the settings table; MOSHI_WORKTREE_SWITCH_ASYNC_CLEANUP=0 and the like go before it. */
export function worktreeSwitch(core: CoreDatabase, name: keyof typeof DEFAULTS): boolean {
  const variable = `MOSHI_WORKTREE_SWITCH_${name.replace(/[A-Z]/gu, (letter) => `_${letter}`).toUpperCase()}`;
  const row = core.db.prepare("SELECT value FROM settings WHERE key = ?").get(`worktree.${name}`) as { value?: unknown } | undefined;
  for (const value of [process.env[variable], row?.value]) {
    if (value === "1" || value === "true") return true;
    if (value === "0" || value === "false") return false;
  }
  return DEFAULTS[name];
}
