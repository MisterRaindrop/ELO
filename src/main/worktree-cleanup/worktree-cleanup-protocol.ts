// What the host script (worktree-cleanup-script.ts) answers, read defensively: a host's answer is
// data, and a field of the wrong type is dropped (a worktree with an unreadable status is a locked
// row, never a clean one).
import type { WorktreeCleanupChange } from "../../shared/worktree-cleanup";

export interface WorktreeRecord { name: string; inode: string }

export interface ScriptWorktree {
  common: string;
  path: string;
  real: string;
  utf8: boolean;
  head?: string;
  branch?: string;
  detached: boolean;
  locked?: string;
  missing: boolean;
  /** Git's own record of it, by which it is known wherever it is moved and whatever is checked out there. */
  record?: WorktreeRecord;
  nested: string[];
  nestedBlocker?: { code: "nested" | "mount" | "undeletable" | "nested-unknown"; path?: string };
  /** `/`, the home directory or above it, or a symlink. */
  protected: boolean;
  activity?: number;
  created?: number;
  status?: { ok: true; changes: number; samples: WorktreeCleanupChange[]; digest: string; covered: boolean } | { ok: false; error: string };
  upstream?: string;
  ahead: number | null;
  behind: number | null;
  landed?: string;
  unpushed: number | null;
  detachedCommits?: number;
  ignored?: { count: number; samples: string[]; complete: boolean; digest: string; covered: boolean; regenerable: string[]; regenerableCount: number };
  submodules: boolean;
  /** Commits only its submodules' repositories have, when asked for; null: they could not be counted. */
  submoduleCommits?: number | null;
  branchSafe: boolean;
}

export interface ScriptScan {
  repos: Array<{ common: string; main?: string; error?: string }>;
  worktrees: ScriptWorktree[];
  /** Panes inside listed worktrees; null when tmux on the host could not be read. */
  tmux: Array<{ session: string; pane: string; path: string }> | null;
  probes: Record<string, string | null>;
  truncated: boolean;
}

export interface ScriptRemove {
  ok: boolean;
  code?: string;
  error?: string;
  branch?: { name: string; outcome: "deleted" | "kept"; reason?: string };
  /** Its files are not deleted yet: they wait in the trash. */
  moved?: true;
  /** Milliseconds the host spent in each stage of the removal. */
  stages?: Record<string, number>;
}

/**
 * What a removal nobody saw the end of came to: gone, or still there (`listed`: git still has its
 * record; `restored`: all of it is, and the removal is over). `busy`: it is not over yet.
 */
export type ScriptSettle = { removed: true; branch?: ScriptRemove["branch"]; moved?: true } | { removed: false; listed: boolean; restored?: true; elsewhere?: true } | { busy: true };

/** What op_remove times, and every reason it gives not to remove: nothing else a host says is logged. */
const REMOVE_STAGES = ["evidence", "nested", "recheck", "move", "verify", "gitRemove", "branch"] as const;
export const REMOVE_REFUSALS: ReadonlySet<string> = new Set([
  "request", "git", "missing", "main", "locked", "changed", "protected", "too-many", "nested", "nested-unknown", "mount", "undeletable", "tmux", "running", "quarantined", "left",
]);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined => typeof value === "string" && value.length > 0 && value.length <= 8_192 ? value : undefined;
const absolute = (value: unknown): string | undefined => {
  const path = text(value);
  return path && path.startsWith("/") && !/[\0\r\n]/u.test(path) ? path : undefined;
};
const count = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
const time = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
const oid = (value: unknown): string | undefined => typeof value === "string" && /^[0-9a-f]{40,64}$/u.test(value) ? value : undefined;

/** The last line that is a JSON object: a login banner or a stray line before it is skipped. */
export function lastJsonLine(stdout: string): Record<string, unknown> | undefined {
  const lines = stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index--) {
    try {
      const value: unknown = JSON.parse(lines[index]!);
      if (isRecord(value) && value.v === 1) return value;
    } catch { /* not this line */ }
  }
  return undefined;
}

function parseWorktree(value: unknown): ScriptWorktree | undefined {
  if (!isRecord(value)) return undefined;
  const common = absolute(value.common);
  const path = absolute(value.path);
  if (!common || !path) return undefined;
  const status = isRecord(value.status) ? value.status : undefined;
  let parsedStatus: ScriptWorktree["status"];
  if (status?.ok === true && count(status.changes) !== null && typeof status.digest === "string") {
    const samples = Array.isArray(status.samples) ? status.samples.flatMap((sample): WorktreeCleanupChange[] =>
      Array.isArray(sample) && typeof sample[0] === "string" && typeof sample[1] === "string" ? [{ xy: sample[0].slice(0, 2), path: sample[1].slice(0, 4_096) }] : []).slice(0, 20) : [];
    parsedStatus = { ok: true, changes: count(status.changes)!, samples, digest: status.digest, covered: status.covered === true };
  } else if (status) {
    parsedStatus = { ok: false, error: text(status.error) ?? "git status" };
  }
  const ignored = isRecord(value.ignored) && count(value.ignored.count) !== null && typeof value.ignored.digest === "string"
    ? {
      count: count(value.ignored.count)!,
      samples: Array.isArray(value.ignored.samples) ? value.ignored.samples.filter((sample): sample is string => typeof sample === "string").slice(0, 3) : [],
      complete: value.ignored.complete === true,
      digest: value.ignored.digest,
      covered: value.ignored.covered === true,
      regenerable: Array.isArray(value.ignored.regenerable) ? value.ignored.regenerable.filter((entry): entry is string => typeof entry === "string").slice(0, 5) : [],
      regenerableCount: count(value.ignored.regenerableCount) ?? 0,
    }
    : undefined;
  const head = oid(value.head);
  const branch = text(value.branch);
  const recordName = isRecord(value.record) ? text(value.record.name) : undefined;
  const recordInode = isRecord(value.record) ? text(value.record.inode) : undefined;
  const locked = typeof value.locked === "string" ? value.locked.slice(0, 500) : undefined;
  const rawBlocker = isRecord(value.nestedBlocker) ? value.nestedBlocker : undefined;
  const blockerCode = (["nested", "mount", "undeletable", "nested-unknown"] as const).find((code) => code === rawBlocker?.code);
  const blockerPath = blockerCode ? text(rawBlocker?.path) : undefined;
  return {
    common,
    path,
    real: absolute(value.real) ?? path,
    utf8: value.utf8 === true,
    ...(head ? { head } : {}),
    ...(branch ? { branch } : {}),
    detached: value.detached === true || !branch,
    ...(locked !== undefined ? { locked } : {}),
    missing: value.missing === true,
    ...(recordName && recordInode ? { record: { name: recordName, inode: recordInode } } : {}),
    nested: Array.isArray(value.nested) ? value.nested.flatMap((entry) => absolute(entry) ?? []) : [],
    ...(blockerCode ? { nestedBlocker: { code: blockerCode, ...(blockerPath ? { path: blockerPath } : {}) } } : {}),
    protected: value.protected === true,
    ...(time(value.activity) ? { activity: time(value.activity) } : {}),
    ...(time(value.created) ? { created: time(value.created) } : {}),
    ...(parsedStatus ? { status: parsedStatus } : {}),
    ...(text(value.upstream) ? { upstream: text(value.upstream) } : {}),
    ahead: count(value.ahead),
    behind: count(value.behind),
    ...(text(value.landed) ? { landed: text(value.landed) } : {}),
    unpushed: count(value.unpushed),
    ...(count(value.detachedCommits) !== null ? { detachedCommits: count(value.detachedCommits)! } : {}),
    ...(ignored ? { ignored } : {}),
    submodules: value.submodules === true,
    ...(value.submoduleCommits !== undefined ? { submoduleCommits: count(value.submoduleCommits) } : {}),
    branchSafe: value.branchSafe === true,
  };
}

export function parseScanAnswer(stdout: string): ScriptScan {
  const answer = lastJsonLine(stdout);
  if (!answer) throw new Error("主机返回的扫描结果无法读取");
  if (answer.error === "python") throw new Error("主机上的 python3 版本太旧（需要 3.6 或更新）");
  if (answer.ok !== true) throw new Error("主机返回的扫描结果无法读取");
  const repos = Array.isArray(answer.repos) ? answer.repos.flatMap((repo) => {
    if (!isRecord(repo)) return [];
    const common = absolute(repo.common);
    if (!common) return [];
    const main = absolute(repo.main);
    const error = text(repo.error);
    return [{ common, ...(main ? { main } : {}), ...(error ? { error } : {}) }];
  }) : [];
  const worktrees = Array.isArray(answer.worktrees) ? answer.worktrees.flatMap((entry) => parseWorktree(entry) ?? []) : [];
  const tmux = answer.tmux === null ? null : Array.isArray(answer.tmux) ? answer.tmux.flatMap((pane) => {
    if (!isRecord(pane) || typeof pane.session !== "string" || typeof pane.pane !== "string") return [];
    const path = absolute(pane.path);
    return path ? [{ session: pane.session, pane: pane.pane, path }] : [];
  }) : null;
  const probes: Record<string, string | null> = {};
  if (isRecord(answer.probes)) {
    for (const [key, value] of Object.entries(answer.probes)) probes[key] = absolute(value) ?? null;
  }
  return { repos, worktrees, tmux, probes, truncated: answer.truncated === true };
}

export function parseRemoveAnswer(stdout: string): ScriptRemove {
  const answer = lastJsonLine(stdout);
  if (!answer) throw new Error("主机返回的删除结果无法读取");
  if (answer.ok !== true) return { ok: false, code: text(answer.code) ?? text(answer.error) ?? "unknown", ...(text(answer.error) ? { error: text(answer.error) } : {}) };
  const raw = isRecord(answer.branch) ? answer.branch : undefined;
  const outcome = raw?.outcome === "deleted" || raw?.outcome === "kept" ? raw.outcome : undefined;
  const branch: ScriptRemove["branch"] = raw && typeof raw.name === "string" && outcome
    ? { name: raw.name, outcome, ...(text(raw.reason) ? { reason: text(raw.reason) } : {}) }
    : undefined;
  const times = isRecord(answer.stages) ? answer.stages : undefined;
  const stages = times && Object.fromEntries(REMOVE_STAGES.flatMap((name) => count(times[name]) === null ? [] : [[name, count(times[name])!]]));
  return { ok: true, ...(branch ? { branch } : {}), ...(answer.moved === true ? { moved: true } : {}), ...(stages ? { stages } : {}) };
}

export function parseSettleAnswer(stdout: string): ScriptSettle {
  const answer = lastJsonLine(stdout);
  if (answer?.ok === true && answer.busy === true) return { busy: true };
  if (answer?.ok !== true || typeof answer.removed !== "boolean") {
    throw Object.assign(new Error(text(answer?.error) ?? "主机返回的结果无法读取"), { code: text(answer?.code) });
  }
  if (!answer.removed) return { removed: false, listed: answer.listed !== false, ...(answer.restored === true ? { restored: true } : {}), ...(answer.elsewhere === true ? { elsewhere: true } : {}) };
  const { branch, moved } = parseRemoveAnswer(stdout);
  return { removed: true, ...(branch ? { branch } : {}), ...(moved ? { moved } : {}) };
}

/** Whether a deletion of files in the trash got to its end; false when it goes on with the next run. */
export function parseTrashAnswer(stdout: string): boolean | "busy" {
  const answer = lastJsonLine(stdout);
  if (answer?.ok !== true) throw new Error(text(answer?.error) ?? "unreadable answer");
  return answer.busy === true ? "busy" : answer.done === true;
}

export function parseSizesAnswer(stdout: string): Record<string, number | null> {
  const answer = lastJsonLine(stdout);
  if (!answer || answer.ok !== true || !isRecord(answer.sizes)) throw new Error("主机返回的大小无法读取");
  const sizes: Record<string, number | null> = {};
  for (const [path, value] of Object.entries(answer.sizes)) sizes[path] = typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  return sizes;
}
