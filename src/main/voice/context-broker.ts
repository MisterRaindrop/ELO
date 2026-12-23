import { stripVTControlCharacters } from "node:util";
import { redactSecrets } from "../../shared/secret-policy";

export const contextToolSpecs = Object.freeze({
  current_workspace_context: Object.freeze({ readOnly: true, maxItems: 6, timeoutMs: 1_500 }),
  tasks_overview: Object.freeze({ readOnly: true, maxItems: 12, timeoutMs: 2_000 }),
  search_moshi_context: Object.freeze({ readOnly: true, maxItems: 20, timeoutMs: 2_000 }),
  read_moshi_ref: Object.freeze({ readOnly: true, maxItems: 1, timeoutMs: 2_000 }),
} as const);

export type ContextTool = keyof typeof contextToolSpecs;
export type ContextScope = { kind: "discussion"; discussionId: string }
  | { kind: "project"; projectId: string }
  | { kind: "workspace" };

/** Set by the main process from the active session and actual destination provider. */
export interface ContextPrincipal {
  readonly sessionId: string;
  readonly discussionId: string;
  readonly projectId?: string;
  readonly providerId: string;
}

type ScopeRequest = { kind: "discussion" } | { kind: "project"; projectId?: string } | { kind: "workspace" };

export interface ContextRef {
  readonly source: string;
  readonly id: string;
  readonly cursor?: string;
}

type ContextToolInput = { tool: "current_workspace_context" }
  | { tool: "tasks_overview"; taskIds?: readonly string[] }
  | { tool: "search_moshi_context"; query: string; sources?: readonly string[] }
  | { tool: "read_moshi_ref"; ref: ContextRef };

export type ContextRequest = ContextToolInput & { scope?: ScopeRequest; limit?: number };

export interface ContextPage {
  readonly text: string;
  readonly capturedAt?: string;
  readonly nextCursor?: string;
  readonly truncated?: boolean;
}

/** The adapter supplies object membership from the source of truth, before opening its content. */
export interface ContextCandidate {
  readonly id: string;
  readonly discussionId?: string;
  readonly projectId?: string;
  read(signal: AbortSignal): ContextPage | Promise<ContextPage>;
}

interface QueryContext {
  readonly scope: Readonly<ContextScope>;
  readonly signal: AbortSignal;
  readonly limit: number;
}

type ContextCandidates = Iterable<ContextCandidate> | AsyncIterable<ContextCandidate>;
type ContextQuery<K extends ContextTool> = (
  input: Readonly<Extract<ContextToolInput, { tool: K }>>,
  context: QueryContext,
) => ContextCandidates | Promise<ContextCandidates>;

export type DailyChatContextAdapter = {
  readonly search_moshi_context: ContextQuery<"search_moshi_context">;
  readonly read_moshi_ref: ContextQuery<"read_moshi_ref">;
};

export interface ContextReader {
  readonly source: string;
  readonly scopes: readonly ContextScope["kind"][];
  readonly queries: { readonly [K in ContextTool]?: ContextQuery<K> };
}

export interface ContextItem {
  readonly source: string;
  readonly capturedAt: string;
  readonly text: string;
  readonly truncated: boolean;
  readonly ref: ContextRef;
  readonly nextRef?: ContextRef;
}

export interface ContextResult {
  readonly source: readonly string[];
  readonly capturedAt: string;
  readonly items: readonly ContextItem[];
  readonly truncated: boolean;
  readonly unavailableReason: string | null;
}

export interface ContextAuditEvent {
  readonly tool: ContextTool | null;
  readonly sessionId: string;
  readonly providerId: string;
  readonly scope: ContextScope["kind"] | null;
  readonly scopeId?: string;
  readonly source: readonly string[];
  readonly blockedSources: readonly string[];
  readonly blockedCandidates: number;
  readonly capturedAt: string;
  readonly itemCount: number;
  readonly truncated: boolean;
  readonly unavailableReason: string | null;
}

interface ContextBrokerOptions {
  /** Look up current consent for this destination, data source and exact requested scope. */
  hasConsent?(input: {
    principal: Readonly<ContextPrincipal>;
    source: string;
    scope: Readonly<Exclude<ContextScope, { kind: "discussion" }>>;
  }): boolean;
  audit(event: ContextAuditEvent): void;
}

interface QueryOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Budgets cover aggregate item text. References and other metadata have separate fixed bounds. */
  maxBytes?: number;
  maxChars?: number;
}

const MAX_SOURCES = 8;
const MAX_RAW_CHARS = 256_000;
const sourceName = /^[a-z][a-z0-9_-]{0,47}$/u;
const unavailable = {
  invalid: "上下文查询参数无效",
  denied: "部分数据源或对象超出授权范围",
  cancelled: "上下文查询已取消",
  timeout: "上下文查询超时，仅返回已读取的内容",
  failed: "部分数据源读取失败",
  missing: "授权范围内未找到相关内容",
  unregistered: "当前范围没有可用的上下文查询器",
} as const;

function isRefPart(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256
    && !/[\u0000-\u001f\u007f]/u.test(value) && redactSecrets(value) === value;
}

function readScope(principal: ContextPrincipal, requested?: ScopeRequest): Readonly<ContextScope> | undefined {
  switch (requested?.kind) {
    case undefined:
      if (requested !== undefined) return undefined;
      return Object.freeze({ kind: "discussion", discussionId: principal.discussionId });
    case "discussion": return Object.freeze({ kind: "discussion", discussionId: principal.discussionId });
    case "project": {
      const projectId = requested.projectId ?? principal.projectId;
      return isRefPart(projectId) ? Object.freeze({ kind: "project", projectId }) : undefined;
    }
    case "workspace": return Object.freeze({ kind: "workspace" });
  }
}

function readToolInput(request: ContextRequest): ContextToolInput | undefined {
  switch (request?.tool) {
    case "current_workspace_context": return Object.freeze({ tool: request.tool });
    case "tasks_overview": {
      const ids = request.taskIds;
      if (ids !== undefined && (!Array.isArray(ids) || ids.length === 0 || ids.length > contextToolSpecs.tasks_overview.maxItems || ![...ids].every(isRefPart))) return;
      return Object.freeze({ tool: request.tool, ...(ids && { taskIds: Object.freeze([...ids]) }) });
    }
    case "search_moshi_context": {
      const { query, sources } = request;
      if (typeof query !== "string" || query.length > 500 || !query.trim()) return;
      if (sources !== undefined && (!Array.isArray(sources) || sources.length === 0 || sources.length > MAX_SOURCES
        || ![...sources].every((value) => typeof value === "string" && sourceName.test(value)))) return;
      return Object.freeze({ tool: request.tool, query: query.trim(), ...(sources && { sources: Object.freeze([...sources]) }) });
    }
    case "read_moshi_ref": {
      const ref = request.ref;
      if (!ref || typeof ref.source !== "string" || !sourceName.test(ref.source) || !isRefPart(ref.id)
        || (ref.cursor !== undefined && !isRefPart(ref.cursor))) return;
      return Object.freeze({ tool: request.tool, ref: Object.freeze({ source: ref.source, id: ref.id, cursor: ref.cursor }) });
    }
  }
}

function readCandidates(reader: ContextReader, input: ContextToolInput, context: QueryContext) {
  switch (input.tool) {
    case "current_workspace_context": return reader.queries.current_workspace_context?.(input, context);
    case "tasks_overview": return reader.queries.tasks_overview?.(input, context);
    case "search_moshi_context": return reader.queries.search_moshi_context?.(input, context);
    case "read_moshi_ref": return reader.queries.read_moshi_ref?.(input, context);
  }
}

function inScope(candidate: ContextCandidate, scope: ContextScope, principal: ContextPrincipal): boolean {
  switch (scope.kind) {
    case "discussion": return candidate.discussionId === scope.discussionId
      && (candidate.projectId === undefined || candidate.projectId === principal.projectId);
    case "project": return candidate.projectId === scope.projectId;
    case "workspace": return true;
  }
}

function matchesObject(candidate: ContextCandidate, input: ContextToolInput): boolean {
  if (input.tool === "read_moshi_ref") return candidate.id === input.ref.id;
  if (input.tool === "tasks_overview" && input.taskIds) return input.taskIds.includes(candidate.id);
  return true;
}

function bounded(value: number | undefined, fallback: number, maximum: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(maximum, Math.max(1, Math.floor(value))) : fallback;
}

function clipText(text: string, maxChars: number, maxBytes: number): { text: string; bytes: number } {
  let chars = 0;
  let bytes = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character);
    if (chars + character.length > maxChars || bytes + size > maxBytes) break;
    chars += character.length;
    bytes += size;
  }
  return { text: text.slice(0, chars), bytes };
}

export class ContextBroker {
  private readonly readers = new Map<string, ContextReader>();

  constructor(private readonly options: ContextBrokerOptions) {}

  /** Register main-process adapters. Each candidate must describe one independently scoped object. */
  register(reader: ContextReader): void {
    if (!sourceName.test(reader.source) || redactSecrets(reader.source) !== reader.source || this.readers.has(reader.source)
      || reader.scopes.length === 0 || (reader.source === "daily-chat" && reader.scopes.some((kind) => kind !== "workspace"))) {
      throw new Error("上下文数据源或范围注册无效");
    }
    const queries = Object.freeze({
      current_workspace_context: reader.queries.current_workspace_context?.bind(reader.queries),
      tasks_overview: reader.queries.tasks_overview?.bind(reader.queries),
      search_moshi_context: reader.queries.search_moshi_context?.bind(reader.queries),
      read_moshi_ref: reader.queries.read_moshi_ref?.bind(reader.queries),
    });
    this.readers.set(reader.source, { source: reader.source, scopes: Object.freeze([...reader.scopes]), queries });
  }

  registerDailyChat(adapter: DailyChatContextAdapter): void {
    this.register({ source: "daily-chat", scopes: ["workspace"], queries: adapter });
  }

  async query(principal: ContextPrincipal, request: ContextRequest, options: QueryOptions = {}): Promise<ContextResult> {
    const { sessionId, providerId, discussionId, projectId } = principal;
    const caller = Object.freeze({ sessionId, providerId, discussionId, projectId });
    const input = readToolInput(request);
    const scope = readScope(caller, request?.scope);
    const capturedAt = new Date().toISOString();
    const blockedSources = new Set<string>();
    let blockedCandidates = 0;
    const finish = (items: ContextItem[], source: string[], truncated: boolean, unavailableReason: string | null): ContextResult => {
      const scopeId = scope?.kind === "discussion" ? scope.discussionId : scope?.kind === "project" ? scope.projectId : undefined;
      this.options.audit({ tool: input?.tool ?? null, sessionId: isRefPart(sessionId) ? sessionId : "",
        providerId: isRefPart(providerId) ? providerId : "", scope: scope?.kind ?? null,
        ...(isRefPart(scopeId) && { scopeId }), source: [...source], blockedSources: [...blockedSources], blockedCandidates,
        capturedAt, itemCount: items.length, truncated, unavailableReason });
      return { items, source, capturedAt, truncated, unavailableReason };
    };
    if (!input || !scope || !isRefPart(caller.sessionId) || !isRefPart(caller.discussionId) || !isRefPart(caller.providerId)) {
      return finish([], [], false, unavailable.invalid);
    }
    if (options.signal?.aborted) return finish([], [], false, unavailable.cancelled);

    const allowed = (source: string): boolean => {
      if (scope.kind === "discussion" || (scope.kind === "project" && scope.projectId === caller.projectId)) return true;
      try { return this.options.hasConsent?.({ principal: caller, source, scope }) === true; } catch { return false; }
    };
    const spec = contextToolSpecs[input.tool];
    const limit = bounded(request.limit, spec.maxItems, spec.maxItems);
    const timeoutMs = bounded(options.timeoutMs, spec.timeoutMs, spec.timeoutMs);
    const controller = new AbortController();
    const deadline = performance.now() + timeoutMs;
    let stopReason: "timeout" | "cancelled" | undefined;
    let stopWaiting!: () => void;
    const stopped = new Promise<void>((resolve) => { stopWaiting = resolve; });
    const stop = (reason: "timeout" | "cancelled") => {
      if (stopReason) return;
      stopReason = reason;
      stopWaiting();
      controller.abort();
    };
    const active = () => {
      if (performance.now() >= deadline) stop("timeout");
      return !controller.signal.aborted;
    };

    const requestedSources = input.tool === "read_moshi_ref" ? [input.ref.source]
      : input.tool === "search_moshi_context" ? input.sources : undefined;
    const matching = [...this.readers.values()].filter((reader) => reader.queries[input.tool]
      && (!requestedSources || requestedSources.includes(reader.source)));
    const missingSource = requestedSources?.some((source) => !matching.some((reader) => reader.source === source));
    const readers = matching.filter((reader) => {
      if (reader.scopes.includes(scope.kind) && allowed(reader.source)) return true;
      blockedSources.add(reader.source);
      return false;
    });
    let failed = false;
    let truncated = readers.length > MAX_SOURCES;
    let chars = bounded(options.maxChars, 12_000, 12_000);
    let bytes = bounded(options.maxBytes, 24_000, 24_000);
    const items: ContextItem[] = [];
    const queryContext: QueryContext = Object.freeze({ scope, signal: controller.signal, limit });
    const collect = async (reader: ContextReader) => {
      try {
        if (!active()) return;
        const candidates = await readCandidates(reader, input, queryContext);
        if (!candidates || !active()) return;
        let examined = 0;
        for await (const candidate of candidates) {
          if (!active()) break;
          if (++examined > spec.maxItems * 4) { truncated = true; break; }
          if (!allowed(reader.source)) { blockedSources.add(reader.source); break; }
          if (!isRefPart(candidate.id) || !inScope(candidate, scope, caller) || !matchesObject(candidate, input)) {
            blockedCandidates += 1;
            continue;
          }
          if (items.length >= limit || chars === 0 || bytes === 0) { truncated = true; break; }
          const { id, discussionId, projectId } = candidate;
          const page = await candidate.read(controller.signal);
          if (!active()) break;
          if (!allowed(reader.source)) { blockedSources.add(reader.source); break; }
          if (candidate.id !== id || candidate.discussionId !== discussionId || candidate.projectId !== projectId) {
            blockedCandidates += 1;
            failed = true;
            continue;
          }
          if (items.length >= limit || chars === 0 || bytes === 0) { truncated = true; break; }
          // Shared policy includes the voice patterns. Redact before clipping so a cutoff cannot expose a token prefix.
          const oversized = page.text.length > MAX_RAW_CHARS;
          const clean = oversized ? "" : redactSecrets(stripVTControlCharacters(page.text));
          const clipped = clipText(clean, chars, bytes);
          const itemTruncated = oversized || page.truncated === true || clipped.text.length !== clean.length;
          const ref = { source: reader.source, id };
          const at = typeof page.capturedAt === "string" && page.capturedAt.length <= 40 ? Date.parse(page.capturedAt) : NaN;
          items.push({ source: reader.source, capturedAt: Number.isFinite(at) ? new Date(at).toISOString() : new Date().toISOString(),
            text: clipped.text, truncated: itemTruncated, ref,
            ...(isRefPart(page.nextCursor) && { nextRef: { ...ref, cursor: page.nextCursor } }) });
          chars -= clipped.text.length;
          bytes -= clipped.bytes;
          truncated ||= itemTruncated;
        }
      } catch { if (active()) failed = true; }
    };

    const abort = () => stop("cancelled");
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    const timer = setTimeout(() => stop("timeout"), timeoutMs);
    const selected = readers.slice(0, MAX_SOURCES);
    try {
      await Promise.race([stopped, Promise.all(selected.map(collect))]);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      controller.abort();
    }

    if (stopReason === "cancelled") return finish([], [], false, unavailable.cancelled);
    const sources = selected.filter((reader) => {
      if (allowed(reader.source) && !blockedSources.has(reader.source)) return true;
      blockedSources.add(reader.source);
      return false;
    }).map((reader) => reader.source);
    const visible = items.filter((item) => sources.includes(item.source));
    const reason = stopReason === "timeout" ? unavailable.timeout : blockedSources.size ? unavailable.denied : failed ? unavailable.failed
      : !sources.length || missingSource ? unavailable.unregistered : !visible.length ? unavailable.missing : null;
    return finish(visible, sources, truncated || stopReason === "timeout", reason);
  }
}
