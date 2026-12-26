import type { AppSnapshot, HostRecord } from "../../shared/contracts";
import { isLocalHost } from "../../shared/session-keeper";
import {
  LOCAL_SEARCH_SOURCE,
  SESSION_SEARCH_LIMIT,
  SESSION_SEARCH_QUERY_LIMIT,
  hostSearchSource,
  sessionSearchAgents,
  type SessionSearchAgent,
  type SessionSearchContext,
  type SessionSearchContextInput,
  type SessionSearchIndexStatus,
  type SessionSearchLocateInput,
  type SessionSearchLocation,
  type SessionSearchProblem,
  type SessionSearchProblemCode,
  type SessionSearchQueryInput,
  type SessionSearchResult,
  type SessionSearchSource,
  type SessionSearchTranscriptInput,
  type SessionSearchTranscriptPage,
} from "../../shared/session-search";
import { RemoteCommandError, type RemoteCommandRunner } from "../remote";
import { readHistoryPage } from "../structured-chat/history";
import {
  SESSION_SEARCH_PROTOCOL_VERSION,
  SessionSearchOutputError,
  readSessionSearchAnswer,
  type SessionSearchScriptAnswer,
  type SessionSearchScriptRequest,
} from "./session-search-protocol";
import { sessionIndexScript, sessionQueryScript } from "./session-search-script";
import type { SessionSearchSettings } from "./session-search-settings";

export interface SessionSearchServiceOptions {
  settings: SessionSearchSettings;
  snapshot: () => AppSnapshot;
  /** Runs the script on a host (over ssh). */
  remote: RemoteCommandRunner;
  /** Runs it on this Mac. */
  local: RemoteCommandRunner;
  /** The OS user this Mac's host records name: such a record is this Mac, searched in this Mac's index. */
  localUser?: string;
  /** This Mac's index directory, in Moshi's data directory (~/.moshi is shared with other Moshi installs). */
  localIndexDirectory: string;
  /** The conversation id the Agent in a terminal session has, when Moshi can tell (for 打开 to go to it). */
  agentSessionOf?: (hostId: string, sessionId: string) => Promise<string | undefined>;
  now?: () => number;
  timing?: Partial<SessionSearchTiming>;
}

export interface SessionSearchTiming {
  /** Throttle background maintenance while a search window is active. */
  activeRefreshMs: number;
  /** The query's own deadline on the host. */
  querySeconds: number;
  /** One background round. */
  indexRoundSeconds: number;
  /** Time ssh needs around the script (connecting, starting Python). */
  graceSeconds: number;
  /** How often enabled computers are brought up to date while Moshi runs. */
  refreshIntervalMs: number;
  firstRefreshMs: number;
  /** Background rounds in a row for one computer, while its index is still catching up. */
  catchUpRounds: number;
  /** Terminal sessions asked at a time, and how long each, when 打开 looks for the one running a conversation. */
  locateCandidates: number;
  locateTimeoutMs: number;
  /** All of that together: past it, the conversation is shown read-only (it may still run somewhere). */
  locateBudgetMs: number;
  /** How long clearing waits for a pass another Moshi on the host is writing. */
  clearWaitSeconds: number;
  /** Computers asked at once for their status. */
  concurrency: number;
}

const DEFAULT_TIMING: SessionSearchTiming = {
  activeRefreshMs: 20_000,
  querySeconds: 8,
  indexRoundSeconds: 20,
  graceSeconds: 20,
  // Orca reconciles its local index every 20 seconds; over ssh that would be a command every 20
  // seconds per host, so here it is every ten minutes, plus throttled maintenance for active sources.
  refreshIntervalMs: 10 * 60_000,
  firstRefreshMs: 60_000,
  catchUpRounds: 30,
  locateCandidates: 6,
  locateTimeoutMs: 10_000,
  locateBudgetMs: 20_000,
  clearWaitSeconds: 25,
  concurrency: 3,
};

class SearchFailure extends Error {
  constructor(readonly code: SessionSearchProblemCode, detail?: string) {
    super(detail ?? code);
  }
}

interface Target {
  key: string;
  hostId?: string;
  label: string;
  local: boolean;
  host: HostRecord;
  reachable: boolean;
  connection?: "offline" | "disconnected";
}

interface SourceState {
  status?: SessionSearchIndexStatus;
  problem?: SessionSearchProblem;
  /** When a background pass last changed the index. */
  changedAt?: number;
  lastAttempt?: number;
}

/** What LocalCommandRunner is handed for this Mac: it runs here and reads nothing of the record. */
const THIS_MAC: HostRecord = {
  id: LOCAL_SEARCH_SOURCE,
  displayName: "",
  address: "127.0.0.1",
  sshPort: 22,
  username: "",
  authKind: "ssh-agent",
  preferredTransport: "ssh",
  createdAt: "",
  updatedAt: "",
};

const SCRIPT_ERRORS: Record<string, SessionSearchProblemCode> = { "no-sqlite": "no-sqlite", write: "write", index: "index", unsafe: "unsafe", busy: "busy" };
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** A query as it is sent: one line, no control characters, at most SESSION_SEARCH_QUERY_LIMIT long. */
export function cleanSessionSearchQuery(query: unknown): string {
  if (typeof query !== "string") return "";
  return query.replace(/[\u0000-\u001f\u007f]+/gu, " ").replace(/\p{Cs}/gu, "").trim().slice(0, SESSION_SEARCH_QUERY_LIMIT);
}

/**
 * Search across Agent conversations. Each computer keeps its own index and answers for itself:
 * this Mac (in Moshi's data directory) and every host (in ~/.moshi/search/ there) run the same
 * ranking logic. Only background passes maintain the index. Hosts that are this Mac are not
 * searched again: this Mac's index covers them (as 统计和使用情况 does). One search per computer at
 * a time, and a newer query takes the place of one still waiting; background passes keep enabled
 * indexes current and never hold a search up (the script lets a search read while a pass writes).
 */
export class SessionSearchService {
  private readonly options: SessionSearchServiceOptions;
  private readonly timing: SessionSearchTiming;
  private readonly now: () => number;
  private readonly states = new Map<string, SourceState>();
  /** Per computer: a search running, and the one waiting to run after it. */
  private readonly lanes = new Map<string, { busy: boolean; waiting?: (go: boolean) => void; running?: Promise<unknown>; controller?: AbortController }>();
  /** Per computer: the background pass running. */
  private readonly passes = new Map<string, Promise<void>>();
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(options: SessionSearchServiceOptions) {
    this.options = options;
    this.timing = { ...DEFAULT_TIMING, ...options.timing };
    this.now = options.now ?? Date.now;
  }

  /** Starts keeping enabled indexes current; the first round waits a minute so startup stays quick. */
  start(): void {
    this.stopped = false;
    this.schedule(this.timing.firstRefreshMs);
  }

  stop(): void {
    this.stopped = true;
    for (const lane of this.lanes.values()) {
      lane.waiting?.(false);
      lane.waiting = undefined;
      lane.controller?.abort();
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** Resolves when no background pass runs (tests, and quitting). */
  async whenIdle(): Promise<void> {
    while (this.passes.size) await Promise.all(this.passes.values());
  }

  private schedule(delay: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.refreshAll().finally(() => this.schedule(this.timing.refreshIntervalMs));
    }, delay);
    this.timer.unref?.();
  }

  private async refreshAll(): Promise<void> {
    await this.options.settings.load();
    // One computer after another: the background never competes with itself for a host.
    for (const target of this.targets()) {
      if (this.stopped) return;
      if (target.reachable && this.options.settings.isEnabled(target.key)) await this.catchUp(target.key);
    }
  }

  private targets(): Target[] {
    const local: Target = { key: LOCAL_SEARCH_SOURCE, label: "", local: true, host: THIS_MAC, reachable: true };
    const hosts = this.options.snapshot().hosts
      .filter((entry) => !isLocalHost(entry.host, this.options.localUser))
      .map((entry): Target => {
        const unreachable = entry.runtimeState === "offline" || entry.runtimeState === "disconnected";
        return {
          key: hostSearchSource(entry.host.id),
          hostId: entry.host.id,
          label: entry.host.displayName,
          local: false,
          host: entry.host,
          reachable: !unreachable,
          ...(unreachable ? { connection: entry.runtimeState as "offline" | "disconnected" } : {}),
        };
      });
    return [local, ...hosts];
  }

  private target(key: string): Target {
    const found = this.targets().find((candidate) => candidate.key === key);
    if (!found) throw new Error("没有这台电脑，可能已从主机列表中删除");
    return found;
  }

  private state(key: string): SourceState {
    let state = this.states.get(key);
    if (!state) {
      state = {};
      this.states.set(key, state);
    }
    return state;
  }

  private view(): SessionSearchSource[] {
    const targets = this.targets();
    const keys = new Set(targets.map(target => target.key));
    for (const key of this.states.keys()) {
      if (!keys.has(key) && !this.passes.has(key) && !this.lanes.has(key)) this.states.delete(key);
    }
    return targets.map((target) => {
      const state = this.states.get(target.key);
      return {
        key: target.key,
        ...(target.hostId ? { hostId: target.hostId } : {}),
        label: target.label,
        local: target.local,
        enabled: this.options.settings.isEnabled(target.key),
        reachable: target.reachable,
        ...(state?.status ? { status: state.status } : {}),
        ...(target.connection
          ? { problem: { code: target.connection, at: this.now() } }
          : state?.problem ? { problem: state.problem } : {}),
        indexing: this.passes.has(target.key),
        ...(state?.changedAt ? { changedAt: state.changedAt } : {}),
      };
    });
  }

  /** The computers search can run on; `refresh` asks every enabled one for its index's status first. */
  async list(options: { refresh?: boolean } = {}): Promise<SessionSearchSource[]> {
    await this.options.settings.load();
    if (options.refresh) {
      const queue = this.targets().filter((target) => target.reachable && this.options.settings.isEnabled(target.key) && !this.passes.has(target.key));
      const worker = async (): Promise<void> => {
        for (let target = queue.shift(); target; target = queue.shift()) {
          try {
            this.record(target.key, await this.run(target, { v: SESSION_SEARCH_PROTOCOL_VERSION, op: "status" }));
          } catch (error) {
            this.fail(target.key, error);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.max(1, this.timing.concurrency) }, worker));
    }
    return this.view();
  }

  /**
   * Search on or off for one computer, or on for every computer Moshi can reach now (`all`).
   * Turned on, the index is built in the background at once: on a host that is what creates
   * ~/.moshi/search/. Turned off, the index stays until it is cleared, as in Orca.
   */
  async setEnabled(input: { source: string; enabled: boolean } | { all: true }): Promise<SessionSearchSource[]> {
    await this.options.settings.load();
    const targets = this.targets();
    const changes = new Map<string, boolean>();
    if ("all" in input) {
      for (const target of targets) if (target.reachable) changes.set(target.key, true);
    } else {
      this.target(input.source);
      changes.set(input.source, input.enabled);
    }
    await this.options.settings.set(changes, new Set(targets.map((target) => target.key)));
    for (const [key, on] of changes) if (on) void this.catchUp(key);
    return this.view();
  }

  /** Turns search off on a computer and deletes its index there (only that directory); the conversations stay. */
  async clear(source: string): Promise<SessionSearchSource[]> {
    await this.options.settings.load();
    const target = this.target(source);
    if (!target.reachable) throw new Error("这台主机现在连不上，没法删除它上面的搜索数据");
    // Off first, so no pass or search starts the index again while it is deleted; then what is
    // already running there finishes (a search waiting behind it sees search off and does not run).
    await this.options.settings.set(new Map([[source, false]]));
    await Promise.all([this.passes.get(source), this.lanes.get(source)?.running?.catch(() => undefined)]);
    try {
      await this.run(target, { v: SESSION_SEARCH_PROTOCOL_VERSION, op: "clear", wait: this.timing.clearWaitSeconds });
    } catch (error) {
      this.fail(source, error);
      throw new Error(`没能删除搜索数据：${problemSentence(this.failure(error))}`);
    }
    this.states.set(source, { status: { built: false } });
    return this.view();
  }

  /** One computer's results; the window asks each computer separately, so each shows as it answers. */
  async query(input: SessionSearchQueryInput): Promise<SessionSearchResult> {
    await this.options.settings.load();
    const target = this.target(input.source);
    const source = target.key;
    if (!this.options.settings.isEnabled(source)) return { source, outcome: "disabled", hits: [] };
    if (!target.reachable) {
      return { source, outcome: "unreachable", hits: [], problem: { code: target.connection ?? "offline", at: this.now() } };
    }
    const agents = (input.agents ?? [...sessionSearchAgents]).filter((agent): agent is SessionSearchAgent => sessionSearchAgents.includes(agent));
    const request: SessionSearchScriptRequest = {
      v: SESSION_SEARCH_PROTOCOL_VERSION,
      op: "search",
      querySeconds: this.timing.querySeconds,
      query: cleanSessionSearchQuery(input.query),
      agents,
      sort: input.sort === "newest" ? "newest" : "relevance",
      limit: SESSION_SEARCH_LIMIT,
    };
    return this.inLane(source, async (signal): Promise<SessionSearchResult> => {
      // Turned off (or cleared) while this one waited: it does not start the index again.
      if (!this.options.settings.isEnabled(source)) return { source, outcome: "disabled", hits: [] };
      const started = this.now();
      try {
        const answer = await this.run(target, request, signal);
        const state = this.state(source);
        // Foreground reads skip COUNT(*) and file enumeration. Retain counts
        // from the last background pass, including one that finished mid-query.
        if (answer.index?.built && state.status?.built) {
          const older = state.status.revision !== undefined && answer.index.revision !== undefined
            ? state.status.revision > answer.index.revision
            : (state.status.lastPassAt ?? 0) > (answer.index.lastPassAt ?? 0);
          answer.index = older
            ? state.status : { ...state.status, ...answer.index };
        }
        this.record(source, answer);
        if (!answer.index?.built || (answer.index.due ?? 0) > 0 || this.timer) this.refreshActiveSource(source);
        return {
          source,
          outcome: "searched",
          hits: answer.hits ?? [],
          ...(answer.truncated ? { truncated: true } : {}),
          ...(answer.index ? { status: answer.index } : {}),
          durationMs: this.now() - started,
        };
      } catch (error) {
        if (signal.aborted) return { source, outcome: "superseded", hits: [] };
        const problem = this.fail(source, error);
        if (problem.code === "index") this.refreshActiveSource(source);
        return { source, outcome: "failed", hits: [], problem };
      }
    }, { source, outcome: "superseded", hits: [] });
  }

  async context(input: SessionSearchContextInput): Promise<SessionSearchContext | null> {
    await this.options.settings.load();
    if (!this.options.settings.isEnabled(input.source)) throw new Error("这台电脑的对话搜索已关闭");
    const target = this.target(input.source);
    if (!target.reachable) throw new Error("这台主机现在连不上，读不到匹配消息");
    const { source, query, ...context } = input;
    const answer = await this.run(target, { v: SESSION_SEARCH_PROTOCOL_VERSION, op: "context", query: cleanSessionSearchQuery(query), querySeconds: this.timing.querySeconds, context });
    return answer.context ?? null;
  }

  /** A page of a conversation (the newest, or the one before `before`), read on its computer as structured chats read theirs. */
  async transcript(input: SessionSearchTranscriptInput): Promise<SessionSearchTranscriptPage> {
    const target = this.target(input.source);
    if (!target.reachable) throw new Error("这台主机现在连不上，读不到这段对话");
    const runner = target.local ? this.options.local : this.options.remote;
    const page = await readHistoryPage(runner, target.host, {
      agent: input.agent, agentSessionId: input.sessionId, cwd: input.cwd ?? "", ...(input.path ? { path: input.path } : {}),
    }, input.before);
    return { events: page.events, ...(page.earlier ? { earlier: page.earlier } : {}), ...(page.model ? { model: page.model } : {}) };
  }

  /**
   * The Moshi terminal session whose Agent is in this conversation now, when one is. Only that
   * computer's sessions for the same Agent are asked (those in the conversation's directory first),
   * each through the chat view's own record lookup.
   */
  async locate(input: SessionSearchLocateInput): Promise<SessionSearchLocation> {
    const target = this.target(input.source);
    const ask = this.options.agentSessionOf;
    if (!ask) return {};
    const hosts = this.options.snapshot().hosts.filter((entry) =>
      entry.runtimeState !== "offline" && entry.runtimeState !== "disconnected"
      && (target.local ? isLocalHost(entry.host, this.options.localUser) : entry.host.id === target.hostId));
    const rank = (session: AppSnapshot["hosts"][number]["sessions"][number]): number => {
      const agent = (session.agentType ?? "").toLowerCase();
      // A session the hooks named as another Agent, or a plain shell, is never this conversation.
      if (session.provider === "shell" || (agent && !agent.includes(input.agent))) return -1;
      return (agent ? 2 : 0) + (input.cwd && session.cwd === input.cwd ? 1 : 0);
    };
    const candidates = hosts
      .flatMap((entry) => entry.sessions.map((session) => ({ hostId: entry.host.id, session, rank: rank(session) })))
      .filter((candidate) => candidate.rank >= 0)
      .sort((a, b) => b.rank - a.rank);
    const check = async (candidate: (typeof candidates)[number]): Promise<boolean> => {
      let timer: NodeJS.Timeout | undefined;
      try {
        const id = await Promise.race([
          ask(candidate.hostId, candidate.session.id),
          new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), this.timing.locateTimeoutMs); }),
        ]);
        return id === input.sessionId;
      } catch {
        return false;
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    // A few at a time, the likeliest first, until one is in the conversation, none is left, or the
    // time for it is spent.
    const started = this.now();
    for (let at = 0; at < candidates.length && this.now() - started < this.timing.locateBudgetMs; at += this.timing.locateCandidates) {
      const batch = candidates.slice(at, at + this.timing.locateCandidates);
      const answers = await Promise.all(batch.map(check));
      const found = batch.find((_candidate, index) => answers[index]);
      if (found) return { hostId: found.hostId, sessionId: found.session.id };
    }
    return {};
  }

  private refreshActiveSource(key: string): void {
    // A locked or damaged index must not launch another writer on each keystroke.
    const last = this.states.get(key)?.lastAttempt ?? -Infinity;
    if (!this.stopped && this.now() - last >= this.timing.activeRefreshMs) void this.catchUp(key);
  }

  /** Background rounds for one computer until its index has caught up (or the rounds run out). */
  private catchUp(key: string): Promise<void> {
    const running = this.passes.get(key);
    if (running) return running;
    const content = () => {
      const status = this.states.get(key)?.status;
      return status?.revision ?? `${status?.sessions ?? ""}|${status?.messages ?? ""}`;
    };
    const before = content();
    this.state(key).lastAttempt = this.now();
    const pass = (async (): Promise<void> => {
      for (let round = 0; round < this.timing.catchUpRounds && !this.stopped; round++) {
        let target: Target;
        try { target = this.target(key); } catch { return; }
        if (!target.reachable || !this.options.settings.isEnabled(key)) return;
        try {
          const answer = await this.run(target, { v: SESSION_SEARCH_PROTOCOL_VERSION, op: "index", seconds: this.timing.indexRoundSeconds });
          this.record(key, answer);
          // Another pass (another Moshi on the same host) is on it, or the disk is full: not again now.
          if (answer.pass?.locked || answer.pass?.error || !answer.index?.due) return;
        } catch (error) {
          this.fail(key, error);
          return;
        }
      }
    })().finally(() => {
      if (content() !== before) {
        const state = this.state(key);
        state.changedAt = Math.max(this.now(), (state.changedAt ?? 0) + 1);
      }
      this.passes.delete(key);
    });
    this.passes.set(key, pass);
    return pass;
  }

  private async inLane<T>(key: string, work: (signal: AbortSignal) => Promise<T>, superseded: T): Promise<T> {
    let lane = this.lanes.get(key);
    if (!lane) {
      lane = { busy: false };
      this.lanes.set(key, lane);
    }
    if (lane.busy) {
      lane.controller?.abort();
      lane.waiting?.(false);
      const current = lane;
      const go = await new Promise<boolean>((resolve) => { current.waiting = resolve; });
      if (!go) return superseded;
    }
    lane.busy = true;
    lane.controller = new AbortController();
    const running = work(lane.controller.signal);
    lane.running = running;
    try {
      return await running;
    } finally {
      lane.running = undefined;
      lane.controller = undefined;
      const waiting = lane.waiting;
      lane.waiting = undefined;
      // The waiting search runs next; the lane stays busy for it.
      if (waiting) waiting(true);
      else this.lanes.delete(key);
    }
  }

  private async run(target: Target, request: SessionSearchScriptRequest, signal?: AbortSignal): Promise<SessionSearchScriptAnswer> {
    const runner = target.local ? this.options.local : this.options.remote;
    const body: SessionSearchScriptRequest = target.local ? { ...request, dir: this.options.localIndexDirectory } : request;
    const budget = request.op === "clear" ? request.wait ?? 0 : (request.seconds ?? 0) + ((request.op === "search" || request.op === "context") ? this.timing.querySeconds : 0);
    const timeoutMs = (budget + this.timing.graceSeconds) * 1000;
    const started = this.now();
    let stdout: string;
    try {
      // -I: nothing is imported from the host's working directory or user site, PYTHON* is ignored; -B: no bytecode is written.
      const script = request.op === "search" ? sessionQueryScript : sessionIndexScript;
      stdout = (await runner.run(target.host, ["python3", "-I", "-B", "-c", script], { stdin: JSON.stringify(body), timeoutMs, signal })).stdout;
    } catch (error) {
      if (error instanceof RemoteCommandError && error.exitCode === 127) throw new SearchFailure("no-python");
      if (/timed out/iu.test(errorText(error)) || this.now() - started >= timeoutMs - 250) throw new SearchFailure("timeout");
      throw new SearchFailure("failed", errorText(error).slice(0, 300));
    }
    const answer = readSessionSearchAnswer(stdout, target.key);
    if (answer.error) throw new SearchFailure(SCRIPT_ERRORS[answer.error] ?? "failed", answer.error);
    return answer;
  }

  private record(key: string, answer: SessionSearchScriptAnswer): void {
    const state = this.state(key);
    if (answer.index) state.status = answer.index;
    state.problem = answer.pass?.error === "write" ? { code: "write", at: this.now() } : undefined;
  }

  private failure(error: unknown): SearchFailure {
    if (error instanceof SearchFailure) return error;
    if (error instanceof SessionSearchOutputError) return new SearchFailure("bad-output");
    return new SearchFailure("failed", errorText(error).slice(0, 300));
  }

  private fail(key: string, error: unknown): SessionSearchProblem {
    const failure = this.failure(error);
    const problem: SessionSearchProblem = {
      code: failure.code,
      ...(failure.code === "failed" && failure.message !== failure.code ? { detail: failure.message } : {}),
      at: this.now(),
    };
    this.state(key).problem = problem;
    return problem;
  }
}

/** A problem as one Chinese sentence, for errors the main process raises itself. */
function problemSentence(failure: SearchFailure): string {
  switch (failure.code) {
    case "no-python": return "这台电脑上没有 python3";
    case "timeout": return "超时了";
    case "bad-output": return "返回的内容无法识别";
    case "busy": return "另一个 Moshi 正在更新这台电脑上的搜索索引，稍后再试";
    default: return failure.message;
  }
}

