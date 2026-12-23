/**
 * The tmux session backend's identifiers, kept in one place: what a terminal id looks like
 * (`%<digits>`, tmux's pane id), how a session target is spelled for tmux, and the base name of
 * a pane's hook state files. Other backends have their own rules; code above the session backend
 * asks the backend instead of assuming any of these.
 */

const TMUX_PANE_ID = /^%\d+$/u;

/** Whether `value` is a tmux pane id such as `%7`. */
export function isTmuxPaneId(value: string): boolean {
  return TMUX_PANE_ID.test(value);
}

/** `paneId` when it is a tmux pane id; throws otherwise. */
export function requireTmuxPaneId(paneId: string): string {
  if (!isTmuxPaneId(paneId)) throw new Error("Invalid tmux pane id");
  return paneId;
}

/**
 * The base name of a tmux pane's hook state files in `~/.moshi/state` (`pane-7` for `%7`:
 * `pane-7.stop.json`, `pane-7.lock`, …). The installed hook script derives the same name from
 * `$TMUX_PANE` (hook-script.ts); both must stay byte-identical.
 */
export function tmuxStateKey(paneId: string): string {
  return `pane-${requireTmuxPaneId(paneId).slice(1)}`;
}

/** A session name or pane id as an exact tmux target: a pane id as is, a name as `=name:`. */
export function exactTmuxTarget(target: string): string {
  if (!target || target.length > 160 || /[\x00-\x1f\x7f]/u.test(target)) throw new Error("无效的 tmux 会话目标。");
  return isTmuxPaneId(target) ? target : `=${target}:`;
}
