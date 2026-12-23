import type {
  UsageDailyRow,
  UsageModelRow,
  UsageProjectRow,
  UsageProvider,
  UsageProviderWindowRow,
  UsageRange,
  UsageSessionCount,
  UsageSessionRow,
  UsageSourceState,
  UsageStatsReport,
  UsageTokenBuckets,
} from "../../shared/usage-stats";
import { addClaudeTurn, claudeLongContextTurn, estimateClaudeCostUsd, type ClaudeBillableTokens } from "./claude-pricing";
import { estimateCodexCostUsd, type CodexBillableTokens } from "./codex-pricing";
import { estimateGoogleCostUsd, type GoogleBillableTokens } from "./google-pricing";
import type { ClaudeUsageTuple, CodexUsageTuple, GoogleUsageTuple } from "./usage-scan-protocol";
import type { UsageSource } from "./usage-stats-store";

/** How many of the most recent sessions of each provider on each machine the window gets. */
export const REPORTED_SESSIONS = 30;
/** Max gap between two turns of the same session still counted as continuous active Agent work (5 min). */
const SESSION_ACTIVE_GAP_MS = 5 * 60_000;

/** Active duration (ms) of a single session from its turn timestamps, ignoring idle pauses > 5 min. */
function sessionActiveDurationMs(timestamps: number[]): number {
  if (timestamps.length < 2) return 0;
  timestamps.sort((left, right) => left - right);
  let total = 0;
  for (let index = 1; index < timestamps.length; index++) {
    const gap = timestamps[index]! - timestamps[index - 1]!;
    if (gap > 0 && gap <= SESSION_ACTIVE_GAP_MS) total += gap;
  }
  return total;
}

export interface UsageReportSource {
  key: string;
  label: string;
  local: boolean;
  source: UsageSource | undefined;
}

export interface UsageReportInput {
  range?: UsageRange;
  now?: number;
  /** This Mac first, then the hosts in Moshi's order: a record found twice counts where it is met first. */
  sources: readonly UsageReportSource[];
  enabled: Record<UsageProvider, boolean>;
  trackedSince: number;
  sessionsStarted: number;
  workingMs: number;
  scanning: boolean;
}

/** YYYY-MM-DD in this Mac's time zone. */
export function localDay(epochMs: number): string {
  const date = new Date(epochMs);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** Tokens, and per model what pricing needs, of a group of turns or events. */
class Tally {
  readonly tokens: UsageTokenBuckets = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 };
  activity = 0;
  zeroCacheReadActivity = 0;
  /** Tokens per model, for the model a session mostly used. */
  private readonly byModel = new Map<string | null, number>();
  private readonly claude = new Map<string | null, ClaudeBillableTokens>();
  private readonly codex = new Map<string | null, CodexBillableTokens>();
  private readonly google = new Map<string | null, GoogleBillableTokens>();

  addClaude(model: string | null, tuple: ClaudeUsageTuple): void {
    const turn = { inputTokens: tuple[5], outputTokens: tuple[6], cacheReadTokens: tuple[7], cacheWriteTokens: tuple[8], cacheWrite1hTokens: tuple[9] };
    this.tokens.input += turn.inputTokens;
    this.tokens.output += turn.outputTokens;
    this.tokens.cacheRead += turn.cacheReadTokens;
    this.tokens.cacheWrite += turn.cacheWriteTokens;
    const total = turn.inputTokens + turn.outputTokens + turn.cacheReadTokens + turn.cacheWriteTokens;
    this.tokens.total += total;
    this.byModel.set(model, (this.byModel.get(model) ?? 0) + total);
    this.activity++;
    if (turn.cacheReadTokens === 0) this.zeroCacheReadActivity++;
    let billable = this.claude.get(model);
    if (!billable) {
      billable = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0 };
      this.claude.set(model, billable);
    }
    addClaudeTurn(billable, turn, claudeLongContextTurn(model, turn));
  }

  addCodex(model: string | null, tuple: CodexUsageTuple): void {
    const [, , , , , input, cached, output, reasoning, total, long] = tuple;
    // Codex counts cached input inside input; new input is the rest.
    this.tokens.input += Math.max(input - cached, 0);
    this.tokens.cacheRead += cached;
    this.tokens.output += output;
    this.tokens.reasoning += reasoning;
    this.tokens.total += total;
    this.byModel.set(model, (this.byModel.get(model) ?? 0) + total);
    this.activity++;
    let billable = this.codex.get(model);
    if (!billable) {
      billable = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, longContextInputTokens: 0, longContextCachedInputTokens: 0, longContextOutputTokens: 0 };
      this.codex.set(model, billable);
    }
    billable.inputTokens += input;
    billable.cachedInputTokens += cached;
    billable.outputTokens += output;
    if (long) {
      billable.longContextInputTokens += input;
      billable.longContextCachedInputTokens += cached;
      billable.longContextOutputTokens += output;
    }
  }

  addGoogle(model: string | null, tuple: GoogleUsageTuple): void {
    const [, , , , , input, cached, output, reasoning, total, long] = tuple;
    this.tokens.input += input;
    this.tokens.cacheRead += cached;
    this.tokens.output += output;
    this.tokens.reasoning += reasoning;
    this.tokens.total += total;
    this.byModel.set(model, (this.byModel.get(model) ?? 0) + total);
    this.activity++;
    let billable = this.google.get(model);
    if (!billable) {
      billable = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, longContextInputTokens: 0, longContextCachedInputTokens: 0, longContextOutputTokens: 0 };
      this.google.set(model, billable);
    }
    billable.inputTokens += input;
    billable.cachedInputTokens += cached;
    billable.outputTokens += output;
    if (long) {
      billable.longContextInputTokens += input;
      billable.longContextCachedInputTokens += cached;
      billable.longContextOutputTokens += output;
    }
  }

  /** The named model with the most tokens. */
  mainModel(): string | null {
    let best: [string | null, number] = [null, -1];
    for (const [model, total] of this.byModel) if (model !== null && total > best[1]) best = [model, total];
    return best[0];
  }

  /** Orca's rule: the priced part's cost, null when nothing was priced; a named model without a price marks it partial. */
  cost(): { cost: number | null; unpriced: boolean } {
    let cost = 0;
    let priced = false;
    let unpriced = false;
    const add = (model: string | null, value: number | null): void => {
      if (value !== null) {
        priced = true;
        cost += value;
      } else if (model !== null) unpriced = true;
    };
    for (const [model, tokens] of this.claude) add(model, estimateClaudeCostUsd(model, tokens));
    for (const [model, tokens] of this.codex) add(model, estimateCodexCostUsd(model, tokens));
    for (const [model, tokens] of this.google) add(model, estimateGoogleCostUsd(model, tokens));
    return { cost: priced ? cost : null, unpriced };
  }
}

interface SessionTally {
  provider: UsageProvider;
  source: string;
  sessionId: string;
  cwd: string | null;
  firstAt: number;
  lastAt: number;
  tally: Tally;
}

/**
 * The page's numbers from the cached tuples. A Claude turn (message id + request id) or Codex event
 * met in more than one file, or on more than one machine, counts once: in the first file in path
 * order on the first source, as Orca gives a forked copy's rows to the original. A Claude turn
 * counts with the largest usage any copy holds (a copy taken mid-stream holds less). Tuples
 * without a readable time count in no day.
 */
export function buildUsageReport(input: UsageReportInput): UsageStatsReport {
  const range = input.range ?? "all";
  const nowMs = input.now ?? Date.now();
  const fiveHoursAgo = nowMs - 5 * 3_600_000;
  const sevenDaysAgo = nowMs - 7 * 86_400_000;
  const futureSlackMs = nowMs + 60_000;
  const today = new Date(nowMs);
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  if (range !== "all") start.setDate(start.getDate() - (Number.parseInt(range, 10) - 1));
  const seen: Record<UsageProvider, Set<string>> = { claude: new Set(), codex: new Set(), google: new Set() };
  const claudeMaxima = new Map<string, number[]>();
  if (input.enabled.claude) {
    for (const { source } of input.sources) {
      for (const file of source?.files.values() ?? []) {
        if (file.a !== "claude") continue;
        for (const tuple of file.r) {
          if (tuple[0] === null) continue;
          const maxima = claudeMaxima.get(tuple[0]);
          if (!maxima) claudeMaxima.set(tuple[0], tuple.slice(5, 10) as number[]);
          else for (let field = 0; field < 5; field++) maxima[field] = Math.max(maxima[field], tuple[5 + field] as number);
        }
      }
    }
  }
  const daily = new Map<string, { day: string; provider: UsageProvider; source: string; tally: Tally }>();
  const sessions = new Map<string, SessionTally>();
  const models = new Map<string, { provider: UsageProvider; source: string; model: string | null; tally: Tally }>();
  const projects = new Map<string, { provider: UsageProvider; source: string; cwd: string | null; tally: Tally }>();
  const pullRequests = new Map<string, number>();
  /** Rolling 5h and 7d tallies per provider and source, independent of the selected range filter. */
  const rollingWindows = new Map<string, { provider: UsageProvider; source: string; window: "5h" | "7d"; tally: Tally }>();
  /** Per-session turn timestamps (ms) since trackedSince across all scanned logs, for accurate Agent active time. */
  const trackedSessionStamps = new Map<string, number[]>();
  const sources: UsageSourceState[] = [];
  let lastScanAt: number | null = null;

  for (const { key: sourceKey, label, local, source } of input.sources) {
    const status = source?.status ?? { lastScanAt: null, partial: false };
    if (status.lastScanAt !== null && (lastScanAt === null || status.lastScanAt > lastScanAt)) lastScanAt = status.lastScanAt;
    let files = 0;
    if (source) {
      const ordered = [...source.files.values()].sort((left, right) => (left.p < right.p ? -1 : left.p > right.p ? 1 : 0));
      for (const file of ordered) {
        if (!input.enabled[file.a]) continue;
        files++;
        for (const [url, at] of file.pr) {
          const earlier = pullRequests.get(url);
          if (earlier === undefined || at < earlier) pullRequests.set(url, at);
        }
        for (const stored of file.r) {
          const key = stored[0];
          if (key !== null) {
            if (seen[file.a].has(key)) continue;
            seen[file.a].add(key);
          }
          const maxima = key !== null && file.a === "claude" ? claudeMaxima.get(key) : undefined;
          const tuple = maxima ? [...stored.slice(0, 5), ...maxima] as ClaudeUsageTuple : stored;
          if (tuple[1] === null) continue;
          const at = tuple[1] * 1000;
          const sessionId = source.string(tuple[2]) ?? "";
          const sessionKey = `${file.a}\0${sourceKey}\0${sessionId}`;
          if (at >= input.trackedSince) {
            let stamps = trackedSessionStamps.get(sessionKey);
            if (!stamps) trackedSessionStamps.set(sessionKey, stamps = []);
            stamps.push(at);
          }
          const model = source.string(tuple[3]);
          const add = (tally: Tally): void => {
            if (file.a === "claude") tally.addClaude(model, tuple as ClaudeUsageTuple);
            else if (file.a === "codex") tally.addCodex(model, tuple as CodexUsageTuple);
            else tally.addGoogle(model, tuple as GoogleUsageTuple);
          };
          if (at <= futureSlackMs) {
            if (at >= sevenDaysAgo) {
              const key7d = `${file.a}\u0000${sourceKey}\u00007d`;
              let win7d = rollingWindows.get(key7d);
              if (!win7d) rollingWindows.set(key7d, win7d = { provider: file.a, source: sourceKey, window: "7d", tally: new Tally() });
              add(win7d.tally);
            }
            if (at >= fiveHoursAgo) {
              const key5h = `${file.a}\u0000${sourceKey}\u00005h`;
              let win5h = rollingWindows.get(key5h);
              if (!win5h) rollingWindows.set(key5h, win5h = { provider: file.a, source: sourceKey, window: "5h", tally: new Tally() });
              add(win5h.tally);
            }
          }
          // Filter events before every tally, including sessions spanning the boundary. The
          // version-1 cache already retains timestamps; no cache/counter migration is needed.
          if (range !== "all" && (at < start.getTime() || at >= end.getTime())) continue;
          const day = localDay(at);
          const dailyKey = `${day}\0${file.a}\0${sourceKey}`;
          let row = daily.get(dailyKey);
          if (!row) daily.set(dailyKey, row = { day, provider: file.a, source: sourceKey, tally: new Tally() });
          add(row.tally);
          const modelKey = `${file.a}\0${sourceKey}\0${model ?? ""}`;
          let modelRow = models.get(modelKey);
          if (!modelRow) models.set(modelKey, modelRow = { provider: file.a, source: sourceKey, model, tally: new Tally() });
          add(modelRow.tally);
          const cwd = source.string(tuple[4]);
          const projectKey = JSON.stringify([file.a, sourceKey, cwd]);
          let project = projects.get(projectKey);
          if (!project) projects.set(projectKey, project = { provider: file.a, source: sourceKey, cwd, tally: new Tally() });
          add(project.tally);
          let session = sessions.get(sessionKey);
          if (!session) {
            sessions.set(sessionKey, session = {
              provider: file.a, source: sourceKey, sessionId, cwd: null, firstAt: at, lastAt: at, tally: new Tally(),
            });
          }
          add(session.tally);
          session.firstAt = Math.min(session.firstAt, at);
          // The directory of the session's latest turn.
          if (at >= session.lastAt) {
            session.lastAt = at;
            session.cwd = source.string(tuple[4]) ?? session.cwd;
          }
        }
      }
    }
    sources.push({
      key: sourceKey, label, local, lastScanAt: status.lastScanAt, partial: status.partial, files,
      ...(status.error ? { error: status.error } : {}),
    });
  }

  const dailyRows: UsageDailyRow[] = [...daily.values()]
    .map(({ day, provider, source, tally }) => ({ day, provider, source, ...tally.tokens, ...tally.cost(), activity: tally.activity, zeroCacheReadActivity: tally.zeroCacheReadActivity }))
    .sort((left, right) => left.day.localeCompare(right.day));
  // Per provider and machine, so a busy host does not crowd another out of its own view.
  const perGroup = new Map<string, number>();
  const sessionRows: UsageSessionRow[] = [...sessions.values()]
    .sort((left, right) => right.lastAt - left.lastAt)
    .filter((session) => {
      const group = `${session.provider}\0${session.source}`;
      const count = (perGroup.get(group) ?? 0) + 1;
      perGroup.set(group, count);
      return count <= REPORTED_SESSIONS;
    })
    .map(({ tally, ...session }) => ({ ...session, model: tally.mainModel(), ...tally.tokens, ...tally.cost(), activity: tally.activity }));
  const counts = new Map<string, UsageSessionCount>();
  for (const session of sessions.values()) {
    const key = `${session.provider}\0${session.source}`;
    const count = counts.get(key) ?? { provider: session.provider, source: session.source, sessions: 0 };
    count.sessions++;
    counts.set(key, count);
  }
  const modelRows: UsageModelRow[] = [...models.values()]
    .map(({ provider, source, model, tally }) => ({ provider, source, model, total: tally.tokens.total, ...tally.cost() }))
    .sort((left, right) => right.total - left.total);
  const since = input.trackedSince / 1000;
  const projectRows: UsageProjectRow[] = [...projects.values()]
    .map(({ provider, source, cwd, tally }) => ({ provider, source, cwd, total: tally.tokens.total, ...tally.cost() }))
    .sort((left, right) => right.total - left.total);
  const providerWindowRows: UsageProviderWindowRow[] = [...rollingWindows.values()]
    .map(({ provider, source, window, tally }) => ({ provider, source, window, total: tally.tokens.total, activity: tally.activity, ...tally.cost() }));
  let logActiveMs = 0;
  for (const stamps of trackedSessionStamps.values()) logActiveMs += sessionActiveDurationMs(stamps);
  return {
    range,
    trackedSince: input.trackedSince,
    sessionsStarted: input.sessionsStarted,
    workingMs: Math.max(input.workingMs, logActiveMs),
    prsCreated: [...pullRequests.values()].filter((at) => at >= since).length,
    providers: {
      claude: { enabled: input.enabled.claude },
      codex: { enabled: input.enabled.codex },
      google: { enabled: input.enabled.google },
    },
    scanning: input.scanning,
    lastScanAt,
    sources,
    daily: dailyRows,
    sessions: sessionRows,
    sessionCounts: [...counts.values()],
    models: modelRows,
    projects: projectRows,
    providerWindows: providerWindowRows,
  };
}
