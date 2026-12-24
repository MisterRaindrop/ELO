// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// A host's git worktrees for the sidebar, read in one command per host: where each directory the
// sidebar asks about is (its worktree and repository), each repository's `git worktree list`, and
// a light status (uncommitted changes, ahead/behind its upstream) for the worktrees the sidebar can
// show. Orca lists a repository's worktrees and reads their status for its sidebar cards
// (src/main/git/worktrees, src/shared/worktree/visibility); Moshi asks only about the repositories
// its sessions are in, and only for the worktrees it may show reads their status.
import type { AppSnapshot, HostRecord, HostSnapshot } from "../../shared/contracts";
import type { WorktreeEntry, WorktreeOverview, WorktreeOverviewInput, WorktreeRepoOverview } from "../../shared/worktrees";
import { SHELL_MOSHI_HOME } from "../../shared/moshi-paths";
import type { RemoteCommandRunner } from "../remote";

const MAX_DIRECTORIES = 300;
const MAX_SHOWN = 200;
/** An answer is reused this long: the sidebar asks every minute, and again when its directories change. */
const CACHE_MS = 20_000;
// Two windows can alternate between different repositories during the same refresh burst.
const BURST_CACHE_MS = 1_000;
const MAX_CACHED_READS = 8;
const TIMEOUT_MS = 45_000;

/**
 * stdin: `D <directory>` and `S <shown worktree>` lines. Prints MOSHI_WORKTREES and the resolved
 * Moshi worktree root, then records of fixed line counts: `D` dir, top level, common dir, the
 * directory with symlinks resolved (each directory inside a worktree); `R` common dir (a repository, followed by its worktrees); `W` path,
 * main, branch ref, head, bare, locked, prunable, moshi; optional `A` activity epoch seconds; `S` dirty (1, 0 or ?), upstream, the
 * `behind<TAB>ahead` counts (the status of the worktree just before). No user text reaches the
 * script body: directories come on stdin and are only ever quoted.
 */
export const WORKTREE_OVERVIEW_SCRIPT = String.raw`
root="${SHELL_MOSHI_HOME}/worktrees"
if [ -d "$root" ]; then root=$(cd "$root" 2>/dev/null && pwd -P) || root="${SHELL_MOSHI_HOME}/worktrees"; fi
if stat -f %m / >/dev/null 2>&1; then stat_fmt=bsd; elif stat -c %Y / >/dev/null 2>&1; then stat_fmt=gnu; else stat_fmt=; fi
stat_max() {
  [ -n "$stat_fmt" ] && [ -e "$1" ] || return 0
  if [ "$stat_fmt" = bsd ]; then
    t=$(stat -f %m "$1" 2>/dev/null) || return 0
  else
    t=$(stat -c %Y "$1" 2>/dev/null) || return 0
  fi
  case "$t" in ''|*[!0-9]*) return 0 ;; esac
  [ "$t" -gt "$best" ] && best=$t
}
wt_activity() {
  best=0
  stat_max "$1"
  adm=
  if [ -f "$1/.git" ]; then
    IFS= read -r gline < "$1/.git" 2>/dev/null || gline=
    case "$gline" in
      "gitdir: "*)
        adm=${"$"}{gline#gitdir: }
        case "$adm" in /*) ;; *) adm="$1/$adm" ;; esac
        ;;
    esac
  elif [ -d "$1/.git" ]; then
    adm="$1/.git"
  fi
  if [ -n "$adm" ]; then
    stat_max "$adm/index"
    stat_max "$adm/HEAD"
    stat_max "$adm/logs/HEAD"
    stat_max "$adm/commondir"
  fi
  [ "$best" -gt 0 ] && printf 'A\n%s\n' "$best"
}
input=$(cat)
nl='
'
printf 'MOSHI_WORKTREES\n%s\n' "$root"
shown=$(printf '%s\n' "$input" | sed -n 's/^S //p')
resolved=$(printf '%s\n' "$input" | while IFS= read -r line; do
  case "$line" in ("D "*) ;; (*) continue ;; esac
  d=${"$"}{line#??}
  case "$d" in ("~") p=$HOME ;; ("~/"*) p="$HOME/${"$"}{d#??}" ;; (*) p=$d ;; esac
  paths=$(cd "$p" 2>/dev/null && git rev-parse --show-toplevel --git-common-dir 2>/dev/null) || continue
  top=${"$"}{paths%%"$nl"*}
  gitdir=${"$"}{paths#*"$nl"}
  common=$(cd "$p" 2>/dev/null && cd "$gitdir" 2>/dev/null && pwd -P) || continue
  real=$(cd "$p" 2>/dev/null && pwd -P) || real=$p
  [ -n "$top" ] && [ -n "$common" ] || continue
  printf 'D\n%s\n%s\n%s\n%s\n' "$d" "$top" "$common" "$real"
done)
[ -n "$resolved" ] && printf '%s\n' "$resolved"
tops=$(printf '%s\n' "$resolved" | awk 'NR % 5 == 3')
printf '%s\n' "$resolved" | awk 'NR % 5 == 3 { top = $0 } NR % 5 == 4 { if (!seen[$0]++) { print top; print $0 } }' |
while IFS= read -r top && IFS= read -r common; do
  [ -n "$top" ] || continue
  printf 'R\n%s\n' "$common"
  git -C "$top" worktree list --porcelain 2>/dev/null | {
    wt=; main=1; branch=; head=; bare=0; locked=0; prunable=0; reads=0
    flush() {
      [ -n "$wt" ] || return 0
      moshi=0
      case "$wt/" in "$root"/*) moshi=1 ;; esac
      want=$main
      [ "$moshi" = 1 ] && want=1
      case "$nl$shown$nl" in *"$nl$wt$nl"*) want=1 ;; esac
      case "$nl$tops$nl" in *"$nl$wt$nl"*) want=1 ;; esac
      [ "$bare" = 1 ] || [ "$prunable" = 1 ] || [ ! -d "$wt" ] || [ "$reads" -ge 40 ] && want=0
      printf 'W\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n' "$wt" "$main" "$branch" "$head" "$bare" "$locked" "$prunable" "$moshi"
      if [ "$bare" != 1 ] && [ "$prunable" != 1 ] && [ -d "$wt" ]; then
        wt_activity "$wt"
      fi
      if [ "$want" = 1 ]; then
        reads=$((reads + 1))
        if changes=$(cd "$wt" && GIT_OPTIONAL_LOCKS=0 git status --porcelain --untracked-files=normal --ignore-submodules=dirty 2>/dev/null); then
          [ -n "$changes" ] && dirty=1 || dirty=0
        else
          dirty='?'
        fi
        up=$(cd "$wt" && git rev-parse --abbrev-ref --symbolic-full-name '@{upstream}' 2>/dev/null) || up=
        counts=
        [ -n "$up" ] && counts=$(cd "$wt" && git rev-list --left-right --count '@{upstream}...HEAD' 2>/dev/null)
        printf 'S\n%s\n%s\n%s\n' "$dirty" "$up" "$counts"
      fi
      wt=; main=0; branch=; head=; bare=0; locked=0; prunable=0
    }
    while IFS= read -r line; do
      case "$line" in
        "worktree "*) flush; wt=${"$"}{line#worktree } ;;
        "HEAD "*) head=${"$"}{line#HEAD } ;;
        "branch "*) branch=${"$"}{line#branch } ;;
        bare) bare=1 ;;
        locked|"locked "*) locked=1 ;;
        prunable|"prunable "*) prunable=1 ;;
        "") flush ;;
      esac
    done
    flush
  }
done
exit 0
`;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function cleanPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text || text.length > 4_096 || /[\u0000-\u001f\u007f]/u.test(text)) return undefined;
  if (!(text.startsWith("/") || text === "~" || text.startsWith("~/"))) return undefined;
  return text.length > 1 ? text.replace(/\/+$/u, "") || "/" : text;
}

/** The request as the service takes it: paths absolute (or `~/…`), each once, within limits. */
export function parseWorktreeOverviewInput(value: unknown): Required<Omit<WorktreeOverviewInput, "force">> & { force: boolean } {
  const input = isRecord(value) ? value : {};
  const hostId = typeof input.hostId === "string" && input.hostId.trim() && input.hostId.length <= 200 && !/[\0\r\n]/u.test(input.hostId) ? input.hostId : undefined;
  if (!hostId) throw new Error("Invalid host");
  const list = (entries: unknown, limit: number): string[] => [...new Set((Array.isArray(entries) ? entries : []).flatMap((entry) => cleanPath(entry) ?? []))].slice(0, limit);
  return { hostId, directories: list(input.directories, MAX_DIRECTORIES), shown: list(input.shown, MAX_SHOWN).filter((path) => path.startsWith("/")), force: input.force === true };
}

/** Reads the script's answer. Lines that do not fit the protocol end the reading. */
export function parseWorktreeOverview(hostId: string, stdout: string, checkedAt: number): WorktreeOverview {
  const lines = stdout.split("\n");
  const start = lines.indexOf("MOSHI_WORKTREES");
  if (start < 0) throw new Error("读不懂主机返回的 worktree 列表");
  let index = start + 2;
  const take = (count: number): string[] | undefined => {
    if (index + count > lines.length) return undefined;
    const taken = lines.slice(index, index + count);
    index += count;
    return taken;
  };
  const found: Array<{ directory: string; top: string; common: string; real: string }> = [];
  const repos = new Map<string, WorktreeEntry[]>();
  let current: WorktreeEntry[] | undefined;
  let last: WorktreeEntry | undefined;
  while (index < lines.length) {
    const kind = lines[index++];
    if (kind === "") continue;
    if (kind === "D") {
      const [directory, top, common, real] = take(4) ?? [];
      if (directory && top && common && real) found.push({ directory, top, common, real });
    } else if (kind === "R") {
      const [common] = take(1) ?? [];
      if (!common) break;
      current = [];
      repos.set(common, current);
      last = undefined;
    } else if (kind === "W") {
      const fields = take(8);
      if (!fields || !current) break;
      const [path, main, ref, head, bare, locked, prunable, moshi] = fields;
      if (!path.startsWith("/")) continue;
      last = {
        path,
        main: main === "1",
        ...(ref.startsWith("refs/heads/") ? { branch: ref.slice("refs/heads/".length) } : {}),
        ...(/^[0-9a-f]{7,64}$/u.test(head) ? { head } : {}),
        bare: bare === "1",
        locked: locked === "1",
        prunable: prunable === "1",
        moshi: moshi === "1",
      };
      current.push(last);
    } else if (kind === "A") {
      const fields = take(1);
      if (!fields) break;
      const seconds = Number.parseInt(fields[0], 10);
      if (last && Number.isFinite(seconds) && seconds > 0) last.activityAt = seconds * 1000;
    } else if (kind === "S") {
      const fields = take(3);
      if (!fields) break;
      const [dirty, upstream, counts] = fields;
      if (!last || dirty === "?") continue;
      const [behind, ahead] = counts.split(/\s+/u).map((value) => Number.parseInt(value, 10));
      last.status = {
        dirty: dirty === "1",
        ...(upstream ? { upstream } : {}),
        ...(upstream && Number.isFinite(ahead) && Number.isFinite(behind) ? { ahead, behind } : {}),
      };
    } else {
      break;
    }
  }
  const overviews: WorktreeRepoOverview[] = [];
  const mainOf = new Map<string, string>();
  for (const [common, worktrees] of repos) {
    const main = worktrees.find((worktree) => worktree.main) ?? worktrees[0];
    if (!main) continue;
    mainOf.set(common, main.path);
    overviews.push({ path: main.path, worktrees });
  }
  const directories: WorktreeOverview["directories"] = {};
  for (const entry of found) {
    const repo = mainOf.get(entry.common);
    if (repo) directories[entry.directory] = { repo, worktree: entry.top, ...(entry.real === entry.top ? { top: true } : {}) };
  }
  return { hostId, directories, repos: overviews, checkedAt };
}

export interface WorktreeOverviewServiceOptions {
  /** This Mac directly, other hosts over ssh (as worktree cleanup reaches them). */
  runner: RemoteCommandRunner;
  host: (hostId: string) => Promise<HostRecord | undefined>;
  snapshot: () => AppSnapshot;
  now?: () => number;
  cacheMs?: number;
}

function connected(entry: HostSnapshot | undefined): boolean {
  return Boolean(entry) && entry!.runtimeState !== "offline" && entry!.runtimeState !== "disconnected";
}

/** What a read covers: the directories asked about and the shown worktrees. */
interface Need {
  directories: Set<string>;
  shown: Set<string>;
}

class PendingRead {
  constructor(public need: Need) {}

  started = false;
  resolve!: (answer: WorktreeOverview) => void;
  reject!: (reason: Error) => void;
  readonly promise = new Promise<WorktreeOverview>((resolve, reject) => {
    this.resolve = resolve;
    this.reject = reject;
  });
}

interface CachedRead {
  need: Need;
  at: number;
  seq: number;
  result: WorktreeOverview;
}

interface HostReads {
  cache: CachedRead[];
  running?: PendingRead;
  waiting: PendingRead[];
  seq: number;
  validFrom: number;
}

function containsAll(outer: Set<string>, inner: Set<string>): boolean {
  for (const path of inner) if (!outer.has(path)) return false;
  return true;
}

const covers = (outer: Need, inner: Need): boolean =>
  containsAll(outer.directories, inner.directories) && containsAll(outer.shown, inner.shown);

/** Each host runs one bounded read at a time. Windows covered by a read share its promise. */
export class WorktreeOverviewService {
  private readonly hosts = new Map<string, HostReads>();

  constructor(private readonly options: WorktreeOverviewServiceOptions) {}

  overview(value: unknown): Promise<WorktreeOverview> {
    let input: ReturnType<typeof parseWorktreeOverviewInput>;
    try {
      input = parseWorktreeOverviewInput(value);
    } catch (error) {
      return Promise.reject(error);
    }
    const need = { directories: new Set(input.directories), shown: new Set(input.shown) };
    const state = this.state(input.hostId);
    if (input.force) {
      // A read still scheduled for this turn will observe the change. A read that
      // already started can only answer callers from before the change.
      const from = state.running && !state.running.started ? state.seq : state.seq + 1;
      state.validFrom = Math.max(state.validFrom, from);
    }
    if (state.running && state.seq >= state.validFrom && covers(state.running.need, need)) return state.running.promise;
    const now = this.now();
    const ttl = this.options.cacheMs ?? CACHE_MS;
    const cached = state.cache.find((entry, index) =>
      entry.seq >= state.validFrom && now - entry.at < (index === 0 ? ttl : Math.min(BURST_CACHE_MS, ttl)) && covers(entry.need, need));
    if (cached) return Promise.resolve(cached.result);
    const queued = state.waiting.find((pending) => covers(pending.need, need));
    if (queued) return queued.promise;
    for (const pending of state.waiting) {
      const directories = new Set([...pending.need.directories, ...need.directories]);
      const shown = new Set([...pending.need.shown, ...need.shown]);
      if (directories.size <= MAX_DIRECTORIES && shown.size <= MAX_SHOWN) {
        pending.need = { directories, shown };
        return pending.promise;
      }
    }
    const pending = new PendingRead(need);
    if (state.running) state.waiting.push(pending);
    else void this.run(input.hostId, state, pending);
    return pending.promise;
  }

  /** Forgets a host's answers (after Moshi changed its worktrees). */
  forget(hostId: string): void {
    const state = this.hosts.get(hostId);
    if (!state) return;
    state.cache = [];
    state.validFrom = state.seq + 1;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private state(hostId: string): HostReads {
    let state = this.hosts.get(hostId);
    if (!state) this.hosts.set(hostId, state = { cache: [], waiting: [], seq: 0, validFrom: 0 });
    return state;
  }

  private async run(hostId: string, state: HostReads, pending: PendingRead): Promise<void> {
    const seq = ++state.seq;
    state.running = pending;
    try {
      const startedAt = this.now();
      await Promise.resolve();
      pending.started = true;
      const answer = await this.read(hostId, pending.need, startedAt, state);
      if (answer.ok && seq >= state.validFrom) {
        const at = this.now();
        const recent = state.cache.filter((entry) =>
          entry.seq >= state.validFrom && at - entry.at < BURST_CACHE_MS && !covers(pending.need, entry.need));
        state.cache = [{ need: pending.need, at, seq, result: answer.result }, ...recent.slice(0, MAX_CACHED_READS - 1)];
      }
      pending.resolve(answer.result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      pending.reject(new Error(`没能读取 worktree：${message.slice(0, 300)}`));
    } finally {
      delete state.running;
      const next = state.waiting.shift();
      if (next) void this.run(hostId, state, next);
    }
  }

  private async read(hostId: string, need: Need, now: number, state: HostReads): Promise<{ ok: boolean; result: WorktreeOverview }> {
    const empty = (error?: string): WorktreeOverview => ({ hostId, directories: {}, repos: [], checkedAt: now, ...(error ? { error } : {}) });
    const entry = this.options.snapshot().hosts.find((item) => item.host.id === hostId);
    const host = await this.options.host(hostId);
    if (!entry || !host) return { ok: false, result: empty("这台主机已从 Moshi 中删除") };
    if (!connected(entry)) {
      const previous = state.cache[0]?.result;
      return { ok: false, result: previous ? { ...previous, error: "主机未连接" } : empty("主机未连接") };
    }
    if (!need.directories.size) return { ok: false, result: empty() };
    const stdin = [...Array.from(need.directories, (directory) => `D ${directory}`), ...Array.from(need.shown, (path) => `S ${path}`)].join("\n") + "\n";
    try {
      const answer = await this.options.runner.run(host, ["sh", "-c", WORKTREE_OVERVIEW_SCRIPT, "moshi-worktrees"], { stdin, timeoutMs: TIMEOUT_MS });
      return { ok: true, result: parseWorktreeOverview(hostId, answer.stdout, now) };
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 300);
      const previous = state.cache[0]?.result;
      const text = /timed out|timeout/iu.test(message) ? "主机响应超时，worktree 状态没有更新" : `没能读取 worktree：${message}`;
      return { ok: false, result: previous ? { ...previous, error: text } : empty(text) };
    }
  }
}
