/**
 * Single source of truth for ELO/Moshi home-directory state paths.
 *
 * Pure string constants only (no Node built-in imports) so renderer, preload,
 * main, and daemon bundles can all import this module safely.
 */

/** Canonical dot-directory name under a user's home directory for ELO/Moshi host state. */
export const MOSHI_HOME_DIR_NAME = ".moshi";

/** Relative subpaths beneath `$HOME` for local and host-side state. */
export const MOSHI_HOME_RELATIVE = {
  root: MOSHI_HOME_DIR_NAME,
  autopilotWorktrees: `${MOSHI_HOME_DIR_NAME}/autopilot-worktrees`,
  bin: `${MOSHI_HOME_DIR_NAME}/bin`,
  botWorkspaces: `${MOSHI_HOME_DIR_NAME}/bot-workspaces`,
  daemon: `${MOSHI_HOME_DIR_NAME}/daemon`,
  daemons: `${MOSHI_HOME_DIR_NAME}/daemons`,
  hooks: `${MOSHI_HOME_DIR_NAME}/hooks`,
  hookScript: `${MOSHI_HOME_DIR_NAME}/hooks/moshi-hook`,
  hubAssets: `${MOSHI_HOME_DIR_NAME}/hub-assets`,
  mcpWrapper: `${MOSHI_HOME_DIR_NAME}/bin/moshi-mcp-stdio`,
  search: `${MOSHI_HOME_DIR_NAME}/search`,
  shell: `${MOSHI_HOME_DIR_NAME}/shell`,
  state: `${MOSHI_HOME_DIR_NAME}/state`,
  uploads: `${MOSHI_HOME_DIR_NAME}/uploads`,
  uplink: `${MOSHI_HOME_DIR_NAME}/uplink`,
  worktrees: `${MOSHI_HOME_DIR_NAME}/worktrees`,
} as const;

/** POSIX shell expression honoring `MOSHI_HOME` when set, falling back to `$HOME/.moshi`. */
export const SHELL_MOSHI_HOME = "${MOSHI_HOME:-$HOME/.moshi}";

/** Python expression honoring `MOSHI_HOME` when set, falling back to `~/.moshi`. */
export const PYTHON_MOSHI_HOME = '(os.environ.get("MOSHI_HOME") or os.path.expanduser("~/.moshi"))';
