// The knowledge plugin's worker: wires the raw layer, the knowledge layer (repo + review queue +
// processing), the MCP tools and the Wiki panel's requests into one KnowledgeWorker.
// The process entry that wraps this in runPluginWorker is knowledge-worker.ts.

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { redactSecretLines } from "../../../src/shared/bot-text-scan";
import type { TrackBackground } from "../../../src/shared/plugins/worker-runtime";
import { knowledgeError as failure, type KnowledgeHost, type KnowledgeWorker, type McpCallerInfo, type McpHostStatus, type McpToolResult, type ModelStatus } from "./host-api";
import type { LastCollectStatus, RawLayerApi, RawLayerStatus, SessionSummary } from "./raw-api";
import { commandRuns, ExperienceDrafter, failThenSucceed } from "./knowledge/experience";
import { loadDraftRules, loadDraftStats, saveDraftRules } from "./knowledge/draft-rules";
import type { PendingItem } from "./knowledge/pending";
import { KnowledgeRepo } from "./knowledge/repo";
import { generateReport, rangeFromArgs } from "./knowledge/report";
import { KnowledgeService, validateEdits, type PendingEdits } from "./knowledge/service";
import { SkillDiscoverer } from "./knowledge/skills";
import { createMcpHandler, McpPendingStore } from "./mcp/tools";
import type { EntryKind } from "./knowledge/entries";
import type { RawLayer } from "./raw";
import { documentPage, utf8Boundary } from "./raw/document-page";

export const MAX_PANEL_RESPONSE_BYTES = 1024 * 1024;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60_000;
const REVIEW_TAB_KEY = "wiki.openTab";
const LAST_INFERENCE_KEY = "knowledge.lastInference";

type Revision = number;
type ReviewedItem = PendingItem & { revision?: Revision };
interface Approval { id: string; expectedRevision?: Revision; edits?: unknown }
export interface BatchResult {
  succeeded: string[];
  failed: Array<{ id: string; errorCode: string }>;
  pushed: boolean;
  pushError: string | null;
}
type BatchOutcome = {
  succeeded: Array<string | { id?: string; pendingId?: string }>;
  failed: Array<{ id?: string; pendingId?: string; errorCode?: string; error?: unknown; message?: string }>;
  pushed?: boolean;
  pushError?: string | null;
};
// Optional during the parallel rollout. The handlers use the single-item API on older services.
interface ReviewApi {
  approve(id: string, edits?: unknown, expectedRevision?: Revision): ReturnType<KnowledgeService["approve"]>;
  approveBatch?(items: Approval[]): Promise<BatchOutcome>;
  rejectBatch?(ids: string[]): Promise<BatchOutcome>;
  update?(id: string, edits: unknown, expectedRevision?: Revision): Promise<PendingItem>;
  searchKnowledge?(query: string, options: { limit: number; includePending: boolean; redactSaved?: boolean }): Promise<unknown[]>;
  getPending?(id: string): Promise<PendingItem | undefined>;
  listPending?(): Promise<PendingItem[]>;
}
type WorkerRepo = KnowledgeRepo & {
  retryPush?(): Promise<{ pushed: boolean; pushError?: string }>;
};

export type JobKind = "collect.now" | "summaries.backfill" | "skills.discover" | "pending.approveBatch" | "pending.rejectBatch" | "report.generate" | "repo.retryPush";
export interface JobState {
  jobId: string;
  kind: JobKind;
  running: boolean;
  startedAt: number;
  finishedAt?: number;
  progress?: { completed: number; total?: number; stage?: "drafting" };
  result?: unknown;
  errorCode?: string;
}

interface HostHealth { hostId: string; name: string }
type CollectTelemetry = Omit<LastCollectStatus, "errors" | "hostResults"> & {
  hostResults?: Array<Omit<NonNullable<LastCollectStatus["hostResults"]>[number], "error"> & { errorCode?: string }>;
};
type Probe<T> = { value?: T; errorCode?: string };
interface ModelRun { at: number; errorCode?: string }
export interface Dashboard {
  assets: Partial<Record<"experience" | "skill" | "report" | "documents" | "pending" | "sessions", number>>;
  knowledgeError?: string;
  rawError?: string;
  pendingError?: string;
  collection?: Probe<{ selected: HostHealth[]; online: HostHealth[]; offline: HostHealth[]; invalid: HostHealth[]; lastCollect?: CollectTelemetry | null }>;
  model?: Probe<ModelStatus> & {
    backlog?: number;
    recentBacklog?: number;
    unrecoverable?: number;
    lastInference?: ModelRun;
  };
  mcp?: Probe<McpHostStatus>;
  push?: Probe<{ remoteSet: boolean; lastPushAt: number | null; errorCode?: string }>;
  jobs?: JobState[];
  openTab?: string | null;
}
export type DashboardSection = "stats" | "knowledge" | "collection" | "model" | "mcp";

interface Parts {
  repo: WorkerRepo;
  service: Pick<KnowledgeService, "pending" | "reject"> & ReviewApi;
  drafter: ExperienceDrafter;
  skills: SkillDiscoverer;
  mcp: ReturnType<typeof createMcpHandler>;
}

function record(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
}

function requireString(input: Record<string, unknown>, key: string, max = 400): string {
  const value = input[key];
  if (typeof value !== "string" || !value || value.length > max) throw new Error(`Missing or invalid parameter: ${key}`);
  return value;
}

function optionalString(input: Record<string, unknown>, key: string, max = 400): string | undefined {
  const value = input[key];
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.length > max) throw new Error(`Invalid parameter: ${key}`);
  return value;
}

function optionalNumber(input: Record<string, unknown>, key: string): number | undefined {
  const value = input[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** The panel limit measures serialized UTF-8, including JSON escapes. */
export function clipBytes(text: string, max = 640 * 1024): string {
  const bytes = Buffer.from(text.slice(0, max + 1), "utf8");
  return bytes.subarray(0, utf8Boundary(bytes, Math.min(max, bytes.length))).toString("utf8");
}

function clipJsonText(text: string, max: number): string {
  const clipped = clipBytes(text, max);
  if (Buffer.byteLength(JSON.stringify(clipped)) <= max) return clipped;
  let low = 0;
  let high = clipped.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(JSON.stringify(clipped.slice(0, middle))) <= max) low = middle;
    else high = middle - 1;
  }
  const end = /[\uD800-\uDBFF]/.test(clipped.charAt(low - 1)) ? low - 1 : low;
  return clipped.slice(0, end);
}

function errorCode(error: unknown): string {
  const code = record(error).code;
  if (typeof code === "string" && /^[a-z][a-z_]{0,63}$/.test(code) && code !== "action_failed") return code;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (/已经不在|not found|no longer available/i.test(message)) return "not_found";
  if (/冲突|已修改|已变更|revision|conflict|stale/i.test(message)) return "conflict";
  if (/待审核已有/.test(message)) return "queue_full";
  if (/(?:标题|正文|名字).{0,3}(?:不能为空|最多)|关键词应该是字符串数组|项目应该是字符串/.test(message)) return "invalid_edits";
  if (/没有会话摘要/.test(message)) return "no_summaries";
  if (/时间范围/.test(message)) return "invalid_range";
  return "action_failed";
}

async function probe<T>(load: () => Promise<T | undefined>, fallback: string): Promise<Probe<T>> {
  try {
    const value = await load();
    return value === undefined ? { errorCode: "unavailable" } : { value };
  } catch (error) {
    const code = errorCode(error);
    return { errorCode: code === "action_failed" ? fallback : code };
  }
}

function revisionOf(item: ReviewedItem): Revision {
  return item.revision ?? item.updatedAt;
}

function revisionFrom(input: Record<string, unknown>): Revision | undefined {
  const value = input.expectedRevision;
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw failure("invalid_params", "Invalid draft revision");
  }
  return value;
}

function publicPushError(error: string | null | undefined): string | null {
  return error ? "push_failed" : null;
}

/** Keeps a panel answer under the bridge's 1 MiB limit. */
export function capPanelResponse(value: unknown): unknown {
  const bytes = Buffer.byteLength(JSON.stringify(value ?? null), "utf8");
  if (bytes <= MAX_PANEL_RESPONSE_BYTES) return value;
  throw new Error(`Result is too large (${Math.round(bytes / 1024)} KiB). Narrow the range and try again.`);
}

export function createKnowledgeWorker(
  host: KnowledgeHost,
  raw: RawLayerApi & Partial<Pick<RawLayer, "running" | "close">>,
  trackBackground: TrackBackground = () => undefined,
): KnowledgeWorker & {
  // Legacy in-process callers are local. Worker IPC always requires an explicit scope.
  callMcpTool(tool: string, args: Record<string, unknown>, caller: McpCallerInfo | (Omit<McpCallerInfo, "scope"> & { scope?: "local-full" }), signal?: AbortSignal): Promise<McpToolResult>;
  dispose(): Promise<void>;
} {
  const listPreviews = (filter: Parameters<RawLayerApi["listSessions"]>[0]) =>
    raw.listSessionPreviews?.(filter) ?? raw.listSessions(filter);
  let parts: Promise<Parts> | undefined;
  let lastInference: ModelRun | undefined;
  function recordInference(code?: string): void {
    lastInference = { at: Date.now(), errorCode: code };
    trackBackground(host.storage.set(LAST_INFERENCE_KEY, lastInference).catch(() => undefined));
  }
  const modelHost: KnowledgeHost = {
    ...host,
    model: {
      ...host.model,
      async complete(...args) {
        try {
          const answer = await host.model.complete(...args);
          recordInference();
          return answer;
        } catch (error) {
          const code = errorCode(error);
          recordInference(code === "unavailable" ? "model_unavailable" : code);
          if (code === "unavailable") {
            throw failure("config_error", error instanceof Error ? error.message : "Model configuration is unavailable");
          }
          throw error;
        }
      },
    },
  };

  const init = (): Promise<Parts> => {
    parts ??= (async () => {
      const dataDir = await host.storage.dataDir();
      const repo = new KnowledgeRepo(
        join(dataDir, "knowledge"),
        async () => (await host.settings.get()).knowledgeRemote ?? "",
        { host, trackBackground },
      );
      const pending = new McpPendingStore(join(dataDir, "pending"));
      const service = new KnowledgeService(host, raw, repo, pending);
      const drafter = new ExperienceDrafter({ host: modelHost, raw, service });
      const skills = new SkillDiscoverer({ host: modelHost, raw, service });
      const mcp = createMcpHandler({ host: modelHost, raw, service, drafter, skills });
      await service.refreshBadge();
      return { repo, service, drafter, skills, mcp };
    })().catch((error) => {
      parts = undefined;
      throw error;
    });
    return parts;
  };

  function post(event: string, payload?: unknown): void {
    try {
      host.panels?.post(event, payload);
    } catch {
      // Panel delivery is best-effort. jobs.list retains the result.
    }
  }

  const jobs = new Map<string, JobState>();
  const activeJobs = new Map<string, Promise<void>>();
  let disposing = false;
  function startJob(
    kind: JobKind,
    task: (progress: (progress: JobState["progress"]) => void) => Promise<unknown>,
    exclusive = true,
  ): { jobId: string; kind: JobKind; running: true } {
    if (disposing) throw failure("unavailable", "The Knowledge Base is shutting down");
    const existing = exclusive && [...jobs.values()].find((job) => job.kind === kind && job.running);
    if (existing) return { jobId: existing.jobId, kind, running: true };
    const jobId = randomUUID();
    const state: JobState = { jobId, kind, running: true, startedAt: Date.now() };
    const publish = (patch: Partial<JobState>) => {
      Object.assign(state, patch);
      post("job.state", { ...state });
    };
    jobs.set(jobId, state);
    const work = Promise.resolve().then(async () => {
      publish({});
      try {
        const result = await task((progress) => publish({ progress }));
        publish({ running: false, finishedAt: Date.now(), result });
      } catch (error) {
        publish({ running: false, finishedAt: Date.now(), errorCode: errorCode(error) });
      } finally {
        activeJobs.delete(jobId);
        const history = [...jobs.values()].filter((job) => !job.running);
        for (const job of history.slice(0, -10)) jobs.delete(job.jobId);
      }
    });
    activeJobs.set(jobId, work);
    trackBackground(work);
    return { jobId, kind, running: true };
  }

  // The event wakes the persisted queue. The in-memory path also supports older raw layers.
  const persistedDrafts = Boolean(raw.listSessionsNeedingDraft && raw.markDraftHandled);
  const ended = new Map<string, SessionSummary>();
  let drafting: Promise<void> | undefined;
  let needsDrain = false;
  let draftHolds = 0;

  function scheduleDrafts(): Promise<void> | undefined {
    if (disposing) return drafting;
    needsDrain = true;
    if (drafting || draftHolds) return drafting;
    if (!persistedDrafts && ended.size === 0) return undefined;
    const run = Promise.resolve().then(async () => {
      let added = 0;
      let changed = 0;
      let lastTitle: string | undefined;
      try {
        while (needsDrain && !draftHolds && !disposing) {
          needsDrain = false;
          const rules = await loadDraftRules(host);
          if (!rules.autoDraftEnabled) break;
          const sessions = persistedDrafts ? await raw.listSessionsNeedingDraft?.(20) ?? [] : [...ended.values()];
          let blocked = false;
          for (const summary of sessions) {
            if (draftHolds || disposing) break;
            const { drafter } = await init();
            const outcome: { disposition: "handled" | "deferred" | "invalid" } = { disposition: "handled" };
            try {
              const result = await drafter.draftFromSession(summary, {
                onDisposition: (next) => { outcome.disposition = next; },
              });
              if (outcome.disposition === "deferred") {
                blocked = true;
                needsDrain = false;
                break;
              }
              if (outcome.disposition === "invalid") {
                if (persistedDrafts) await raw.recordDraftFailure?.(summary.id);
                else ended.delete(summary.id);
                continue;
              }
              if (persistedDrafts) await raw.markDraftHandled?.(summary.id);
              else ended.delete(summary.id);
              if (result?.status === "added") {
                added++;
                changed++;
                lastTitle = result.item.title;
              } else if (result?.status === "duplicate") {
                changed++;
              }
            } catch (error) {
              const code = errorCode(error);
              host.log("warn", `Failed to draft a lesson from session ${summary.id}: ${code}`);
              // Stop the whole drain on queue-full, config, quota, or provider outage without penalizing the session.
              if (/^(?:queue_full|rate_limited|budget_exhausted|config_error|unavailable|timeout|cancelled)$/u.test(code)) {
                blocked = true;
                needsDrain = false;
                break;
              }
              if (persistedDrafts) await raw.recordDraftFailure?.(summary.id);
              else ended.delete(summary.id);
            }
          }
          if (persistedDrafts && !blocked && sessions.length === 20) needsDrain = true;
        }
      } catch (error) {
        // Leave the failed session queued for the next collection, backfill or review.
        needsDrain = false;
        host.log("warn", `Failed to draft a lesson: ${errorCode(error)}`);
      } finally {
        if (added) await host.notifications.show("Knowledge Base: New lessons to review", added === 1 ? lastTitle : `${added} lessons to review`).catch(() => undefined);
        if (added || changed) post("status.changed");
      }
    }).finally(() => {
      drafting = undefined;
      if (needsDrain && !draftHolds) scheduleDrafts();
    });
    drafting = run;
    trackBackground(run);
    return run;
  }

  const stopListening = raw.onSessionEnded((summary) => {
    if (!persistedDrafts) ended.set(summary.id, summary);
    scheduleDrafts();
  });
  if (persistedDrafts) scheduleDrafts();

  function runCollection<T>(task: () => Promise<T>): Promise<T> {
    draftHolds++;
    return Promise.resolve().then(task).finally(() => {
      draftHolds--;
      scheduleDrafts();
    });
  }

  const collect = (options?: { hostIds?: string[] }) => {
    const result = runCollection(() => raw.collect(options));
    trackBackground(result);
    return result;
  };

  /** Host ids → the names the user gave them, for the panel (ids mean nothing to a person). */
  const hostNames = async (): Promise<Map<string, string>> => {
    try {
      return new Map((await host.hosts.list()).map((entry) => [entry.hostId, entry.name]));
    } catch {
      return new Map();
    }
  };
  const nameOf = (names: Map<string, string>, hostId: string): string => names.get(hostId) ?? hostId;
  /** The panel's host filter takes a name or an id. */
  const hostIdFor = (names: Map<string, string>, given: string | undefined): string | undefined => {
    if (!given) return undefined;
    for (const [id, name] of names) if (name === given) return id;
    return given;
  };

  async function takeOpenTab(): Promise<string | null> {
    const openTab = await host.storage.get<string>(REVIEW_TAB_KEY);
    if (openTab) await host.storage.set(REVIEW_TAB_KEY, "");
    return openTab || null;
  }

  async function dashboard(section: unknown): Promise<Dashboard> {
    const assets: Dashboard["assets"] = {};
    const only = (name: DashboardSection) => section === undefined || section === name;
    const stats = only("stats");
    const knowledge = async () => {
      const result = await probe(async () => (await init()).repo.list(), "repository_unavailable");
      if (result.value) {
        const counts = { experience: 0, skill: 0, report: 0 };
        for (const { kind } of result.value) counts[kind]++;
        Object.assign(assets, counts);
      }
      return { knowledgeError: result.errorCode };
    };
    if (section === "knowledge") return { assets, ...await knowledge() };
    const collectionWanted = only("collection");
    const modelWanted = only("model");
    const mcpWanted = only("mcp");
    const settings = stats || collectionWanted ? probe(() => host.settings.get(), "settings_error") : undefined;
    const rawStatus = stats || modelWanted || collectionWanted ? probe<RawLayerStatus>(async () => raw.status?.(), "raw_unavailable") : undefined;
    const [git, rawData, pending, collection, model, mcp, push, openTab, previousInference] = await Promise.all([
      only("knowledge") ? knowledge() : {},
      rawStatus,
      stats ? probe(async () => (await init()).service.pending.count(), "pending_unavailable") : undefined,
      collectionWanted ? probe(async () => {
        const selectedIds = (await settings)?.value?.collectHosts;
        if (!selectedIds) throw failure("settings_error", "Could not read collection settings");
        const hosts = new Map((await host.hosts.list()).map((item) => [item.hostId, item]));
        const selected = [...new Set(selectedIds)].map((hostId) => ({ hostId, name: hosts.get(hostId)?.name ?? hostId }));
        const last = (await rawStatus)?.value?.lastCollect;
        const lastCollect = last && {
          startedAt: last.startedAt, finishedAt: last.finishedAt, status: last.status, changedSessions: last.changedSessions,
          bytesRead: last.bytesRead, errorCount: last.errorCount,
          hostResults: last.hostResults?.map(({ hostId, status }) => ({
            hostId, status, errorCode: status === "ok" ? undefined : status === "unreachable" ? "host_unreachable" : "collect_failed",
          })),
        };
        const online: HostHealth[] = [];
        const offline: HostHealth[] = [];
        const invalid: HostHealth[] = [];
        for (const item of selected) {
          const entry = hosts.get(item.hostId);
          if (!entry) invalid.push(item);
          else if (entry.kind === "local" || entry.connected) online.push(item);
          else offline.push(item);
        }
        return { selected, online, offline, invalid, lastCollect };
      }, "hosts_unavailable") : undefined,
      modelWanted ? probe(async () => host.model.status?.(), "model_unavailable") : undefined,
      mcpWanted ? probe(async () => host.mcp?.status(), "mcp_unavailable") : undefined,
      stats ? probe(async () => {
        const config = (await settings)?.value;
        if (!config) throw failure("settings_error", "Could not read repository settings");
        const remoteSet = Boolean(config.knowledgeRemote?.trim());
        const pushStatus = await host.storage.get<{ lastPushError?: string; lastPushAt?: number }>("knowledge.pushStatus");
        return { remoteSet, lastPushAt: pushStatus?.lastPushAt ?? null, errorCode: remoteSet ? publicPushError(pushStatus?.lastPushError) ?? undefined : undefined };
      }, "push_status_unavailable") : undefined,
      stats ? takeOpenTab().catch(() => null) : undefined,
      modelWanted && !lastInference ? host.storage.get<ModelRun>(LAST_INFERENCE_KEY).catch(() => undefined) : undefined,
    ]);
    const data = rawData?.value;
    if (stats) {
      assets.sessions = data?.sessionCount;
      assets.documents = data?.documentCount;
      assets.pending = pending?.value;
    }
    return {
      assets, ...git,
      ...(stats ? { rawError: rawData?.errorCode, pendingError: pending?.errorCode, push, jobs: [...jobs.values()].filter((job) => job.running), openTab } : {}),
      ...(collectionWanted ? { collection } : {}),
      ...(modelWanted ? { model: {
        ...model, backlog: data?.needingSummaryCount, recentBacklog: data?.needingSummaryRecent7dCount,
        unrecoverable: data?.unrecoverableSummaryCount, lastInference: lastInference ?? previousInference,
      } } : {}),
      ...(mcpWanted ? { mcp } : {}),
    };
  }

  const getPending = (service: Parts["service"], id: string) => service.getPending?.(id) ?? service.pending.get(id);

  async function redactFields<T extends PendingEdits & { project?: string; keywords?: string[] }>(fields: T): Promise<T> {
    const next = { ...fields };
    for (const key of ["title", "body", "name", "project"] as const) {
      const value = fields[key];
      if (value !== undefined) next[key] = await raw.redact(value);
    }
    for (const key of ["tags", "keywords"] as const) {
      const value = fields[key];
      if (value) next[key] = await Promise.all(value.map((entry) => raw.redact(entry)));
    }
    return next;
  }

  async function assertRevision(service: Parts["service"], id: string, revision: Revision | undefined): Promise<void> {
    if (revision === undefined) return;
    const item = await getPending(service, id);
    if (!item) throw failure("not_found", "This pending draft is no longer available");
    if (revisionOf(item) !== revision) throw failure("conflict", "The draft changed. Refresh before reviewing it.");
  }

  async function batchReview(input: Record<string, unknown>, type: "approve" | "reject"): Promise<unknown> {
    const values = type === "approve" ? input.items : input.ids;
    if (!Array.isArray(values) || !values.length || values.length > 500) throw failure("invalid_params", "Select between 1 and 500 drafts");
    const items = values.map((value): Approval => {
      const item: Record<string, unknown> = type === "reject" ? { id: value } : record(value);
      return { id: requireString(item, "id", 64), expectedRevision: revisionFrom(item), edits: item.edits };
    });
    return startJob(type === "approve" ? "pending.approveBatch" : "pending.rejectBatch", async (progress): Promise<BatchResult> => {
      const { service } = await init();
      progress({ completed: 0, total: items.length });
      const ids = items.map(({ id }) => id);
      const outcome = type === "approve" ? await service.approveBatch?.(items) : await service.rejectBatch?.(ids);
      if (outcome) {
        scheduleDrafts();
        return {
          succeeded: outcome.succeeded.map((item) => typeof item === "string" ? item : item.pendingId ?? item.id ?? "").filter(Boolean),
          failed: outcome.failed.map((item) => ({ id: item.pendingId ?? item.id ?? "", errorCode: item.errorCode ?? errorCode(item.error ?? item.message) })),
          pushed: outcome.pushed ?? false,
          pushError: publicPushError(outcome.pushError),
        };
      }
      const result: BatchResult = { succeeded: [], failed: [], pushed: false, pushError: null };
      for (const [index, item] of items.entries()) {
        try {
          if (type === "approve") {
            await assertRevision(service, item.id, item.expectedRevision);
            const edits = item.edits === undefined ? undefined : await redactFields(validateEdits(item.edits));
            const { outcome } = await service.approve(item.id, edits, item.expectedRevision);
            result.pushed ||= outcome.pushed;
            result.pushError ??= publicPushError(outcome.pushError);
          } else {
            await service.reject(item.id);
          }
          result.succeeded.push(item.id);
        } catch (error) {
          result.failed.push({ id: item.id, errorCode: errorCode(error) });
        }
        if ((index + 1) % 25 === 0) progress({ completed: index + 1, total: items.length });
      }
      scheduleDrafts();
      return result;
    }, false);
  }

  const panel: Record<string, (input: Record<string, unknown>) => Promise<unknown>> = {
    async dashboard(input) {
      return dashboard(input.section);
    },
    async "jobs.list"() {
      return { jobs: [...jobs.values()] };
    },
    async overview() {
      const { service, repo } = await init();
      const entries = await repo.list();
      const remoteSet = Boolean((await host.settings.get()).knowledgeRemote?.trim());
      if (!remoteSet) await repo.clearPushErrorIfUnconfigured();
      const openTab = await takeOpenTab();
      return {
        pendingCount: await service.pending.count(),
        entryCount: entries.length,
        remoteSet,
        lastPushError: remoteSet ? repo.lastPushError ?? null : null,
        lastPushAt: repo.lastPushAt ?? null,
        openTab: openTab || null,
      };
    },

    async feed(input) {
      const { repo } = await init();
      const limit = Math.max(1, Math.min(100, optionalNumber(input, "limit") ?? 40));
      const sessions = await listPreviews({ limit });
      const names = await hostNames();
      const entries = (await repo.list()).slice(0, limit);
      const items = [
        ...sessions.map((summary) => ({ type: "session" as const, at: summary.endedAt, id: summary.id, title: summary.title, hostId: nameOf(names, summary.hostId), project: summary.project ?? null, outcome: summary.outcome ?? null })),
        ...entries.map((entry) => ({ type: entry.kind, at: entry.updated, id: entry.id, title: entry.title, tags: entry.tags, created: entry.created })),
      ];
      items.sort((left, right) => right.at - left.at);
      return { items: items.slice(0, limit) };
    },

    async "sessions.list"(input) {
      const names = await hostNames();
      const sessions = await listPreviews({
        from: optionalNumber(input, "from"),
        to: optionalNumber(input, "to"),
        hostId: hostIdFor(names, optionalString(input, "hostId")),
        project: optionalString(input, "project", 500),
        limit: Math.max(1, Math.min(500, optionalNumber(input, "limit") ?? 200)),
      });
      // List rows only; the full summary comes with session.get.
      return {
        sessions: sessions.map((summary) => ({
          id: summary.id, hostId: nameOf(names, summary.hostId), agent: summary.agent, project: summary.project, title: summary.title.slice(0, 300),
          startedAt: summary.startedAt, endedAt: summary.endedAt, ended: summary.ended, outcome: summary.outcome, rawEvicted: summary.rawEvicted,
          documents: [],
        })),
      };
    },

    async "session.get"(input) {
      const id = requireString(input, "id");
      const summary = await raw.getSession(id);
      if (!summary) throw new Error("Session not found");
      const aroundIndex = optionalNumber(input, "aroundIndex");
      const excerpt = summary.rawEvicted ? { records: [], truncated: false } : await raw.readSession(id, { aroundIndex, maxChars: 60_000 });
      return { summary: { ...summary, hostId: nameOf(await hostNames(), summary.hostId) }, records: excerpt.records, truncated: excerpt.truncated };
    },

    async "knowledge.list"(input) {
      const { repo } = await init();
      const kind = optionalString(input, "kind", 20) as EntryKind | undefined;
      const limit = Math.max(1, Math.min(5000, optionalNumber(input, "limit") ?? 2000));
      const entries = await repo.list({ kind });
      return {
        total: entries.length,
        entries: entries.slice(0, limit).map((entry) => ({
          id: entry.id, kind: entry.kind, path: entry.path, title: entry.title.slice(0, 300), tags: entry.tags,
          project: entry.project, created: entry.created, updated: entry.updated, name: entry.name,
        })),
      };
    },

    async "knowledge.get"(input) {
      const { repo } = await init();
      const entry = await repo.get(requireString(input, "id", 300));
      if (!entry) throw new Error("Knowledge entry not found");
      const visibleBody = input.redactSaved === true ? redactSecretLines(await raw.redact(entry.body)) : entry.body;
      const body = clipJsonText(visibleBody, 640 * 1024);
      return { entry: { ...entry, body, bodyTruncated: body !== visibleBody } };
    },

    async "pending.list"() {
      const { service } = await init();
      const items = await (service.listPending?.() ?? service.pending.list());
      // List rows only (the queue holds at most 500); the full draft comes with pending.get.
      return {
        items: await Promise.all(items.map(async (item) => ({
          id: item.id, kind: item.kind, action: item.action, targetId: item.targetId,
          title: (service.listPending ? item.title : await raw.redact(item.title)).slice(0, 300),
          project: item.project,
          tags: item.tags.slice(0, 6),
          sourceCount: item.sources.length,
          origin: item.origin, proposedBy: item.proposedBy, createdAt: item.createdAt,
          revision: revisionOf(item),
        }))),
      };
    },

    async "pending.get"(input) {
      const { service, repo } = await init();
      const item = await getPending(service, requireString(input, "id", 64));
      if (!item) throw failure("not_found", "This pending draft is no longer available");
      const clean = service.getPending ? item : await redactFields(item);
      const body = clipJsonText(clean.body, 640 * 1024);
      const publicItem = { ...clean, body, bodyTruncated: body !== clean.body, revision: revisionOf(item) };
      if (input.includeSources === false) return { item: publicItem, sources: [], target: null };
      const names = await hostNames();
      const sources = [];
      for (const sessionId of clean.sources.slice(0, 5)) {
        const summary = await raw.getSession(sessionId).catch(() => undefined);
        if (!summary) {
          sources.push({
            id: sessionId,
            missing: true,
            redactedLegacy: /^\[已脱敏:[^\]]+\]$/u.test(sessionId),
          });
          continue;
        }
        const resolvedSummary = {
          ...summary,
          hostId: nameOf(names, summary.hostId),
          did: summary.did?.slice(0, 12).map((line) => line.slice(0, 400)),
          problems: summary.problems?.slice(0, 12).map((line) => line.slice(0, 400)),
          keyCommands: summary.keyCommands?.slice(0, 20).map((cmd) => cmd.slice(0, 300)),
        };
        const fullExcerpt = summary.rawEvicted ? { records: [], truncated: false } : await raw.readSession(sessionId, { maxChars: 120_000 }).catch(() => ({ records: [], truncated: false }));
        const evidence = failThenSucceed(commandRuns(fullExcerpt.records)).slice(0, 3).map((pair) => ({
          failedCommand: pair.failed.command.slice(0, 260),
          failedOutput: pair.failed.output.replace(/\s+/gu, " ").trim().slice(0, 240),
          succeededCommand: pair.succeeded.command.slice(0, 260),
          succeededOutput: pair.succeeded.output.replace(/\s+/gu, " ").trim().slice(0, 180),
        }));
        let recordChars = 0;
        const previewRecords = [];
        let previewTruncated = fullExcerpt.truncated;
        for (const rec of fullExcerpt.records) {
          const size = (rec.text?.length ?? 0) + (rec.command?.length ?? 0) + 120;
          if (previewRecords.length > 0 && recordChars + size > 12_000) {
            previewTruncated = true;
            break;
          }
          previewRecords.push(rec);
          recordChars += size;
        }
        const source = { id: sessionId, summary: resolvedSummary, evidence, records: previewRecords, truncated: previewTruncated };
        if (Buffer.byteLength(JSON.stringify(source)) <= 48 * 1024) sources.push(source);
        else if (Buffer.byteLength(JSON.stringify({ id: sessionId, summary: resolvedSummary, evidence })) <= 42 * 1024) {
          sources.push({ id: sessionId, summary: resolvedSummary, evidence, records: [], truncated: true });
        } else {
          const compactSummary = { ...resolvedSummary, did: resolvedSummary.did?.slice(0, 5), problems: resolvedSummary.problems?.slice(0, 5), keyCommands: [], documents: [] };
          sources.push({ id: sessionId, summary: compactSummary, evidence: evidence.slice(0, 2), records: [], truncated: true });
        }
      }
      const target = item.targetId ? await repo.get(item.targetId).catch(() => undefined) : undefined;
      return {
        item: publicItem,
        sources,
        target: target ? { id: target.id, title: target.title, body: clipJsonText(target.body, 100_000) } : null,
      };
    },

    async "draftRules.get"() {
      const [rules, stats] = await Promise.all([loadDraftRules(host), loadDraftStats(host)]);
      return { rules, stats };
    },

    async "draftRules.set"(input) {
      const rules = await saveDraftRules(host, input);
      const stats = await loadDraftStats(host);
      if (rules.autoDraftEnabled) scheduleDrafts();
      return { rules, stats };
    },

    async "pending.update"(input) {
      const { service } = await init();
      const id = requireString(input, "id", 64);
      const expectedRevision = revisionFrom(input);
      const edits = validateEdits(input.edits);
      let item: PendingItem;
      if (service.update) {
        item = await service.update(id, edits, expectedRevision);
      } else {
        await assertRevision(service, id, expectedRevision);
        item = await redactFields(await service.pending.update(id, await redactFields(edits)));
      }
      return { item: { ...item, revision: revisionOf(item) } };
    },

    async "pending.approve"(input) {
      const { service } = await init();
      const id = requireString(input, "id", 64);
      const expectedRevision = revisionFrom(input);
      const edits = input.edits === undefined ? undefined : validateEdits(input.edits);
      if (!service.approveBatch) await assertRevision(service, id, expectedRevision);
      const { entry, outcome } = await service.approve(id, !service.approveBatch && edits ? await redactFields(edits) : edits, expectedRevision);
      scheduleDrafts();
      return { id: entry.id, path: entry.path, committed: outcome.committed, pushed: outcome.pushed, pushError: outcome.pushError ?? null };
    },

    async "pending.reject"(input) {
      const { service } = await init();
      const id = requireString(input, "id", 64);
      const expectedRevision = revisionFrom(input);
      if (!service.rejectBatch) await assertRevision(service, id, expectedRevision);
      await service.reject(id, expectedRevision);
      scheduleDrafts();
      return { ok: true };
    },

    "pending.approveBatch": (input) => batchReview(input, "approve"),
    "pending.rejectBatch": (input) => batchReview(input, "reject"),

    async "documents.list"(input) {
      const limit = Math.floor(Math.max(1, Math.min(500, optionalNumber(input, "limit") ?? 300)));
      const offset = Math.floor(Math.max(0, optionalNumber(input, "offset") ?? 0));
      const names = await hostNames();
      const listed = await raw.listDocuments?.({ limit, offset });
      if (listed) return {
        total: listed.total,
        documents: listed.documents.map((document) => ({ ...document, at: document.updatedAt, hostId: document.hostId ? nameOf(names, document.hostId) : null })),
      };
      const sessions = await raw.listSessions({ limit: 500 });
      const documents = sessions.flatMap((summary) =>
        summary.documents.map((document) => ({ ...document, sessionId: summary.id, sessionTitle: summary.title, at: summary.endedAt, hostId: nameOf(names, summary.hostId) })),
      );
      return { documents: documents.slice(offset, offset + limit), total: documents.length };
    },

    async "document.get"(input) {
      const id = requireString(input, "id");
      const offset = input.offsetBytes ?? 0;
      if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
        throw failure("invalid_params", "Invalid document read offset");
      }
      if (raw.readDocumentPage) {
        const page = await raw.readDocumentPage(id, offset);
        if (!page) throw new Error("Document not found");
        return page;
      }
      const document = await raw.getDocument(id);
      if (!document) throw new Error("Document not found");
      const bytes = Buffer.from(document.content, "utf8");
      return documentPage(document, bytes.subarray(offset), offset, bytes.length);
    },

    async "document.delete"(input) {
      const id = requireString(input, "id");
      const deleted = await raw.deleteDocument?.(id);
      if (deleted === undefined) throw failure("unavailable", "This version does not support deleting documents");
      if (!deleted) throw failure("not_found", "Document not found");
      post("status.changed");
      return { ok: true };
    },

    async search(input) {
      const query = requireString(input, "query", 500);
      const scope = optionalString(input, "scope", 20) ?? "all";
      const [knowledge, rawHits] = await Promise.all([
        scope === "raw" ? [] : (async () => {
          const { repo, service } = await init();
          const includePending = typeof input.includeDrafts === "boolean"
            ? input.includeDrafts
            : (await host.settings.get()).searchIncludePending === true;
          const limit = Math.max(1, Math.min(50, Math.floor(optionalNumber(input, "limit") ?? 50)));
          const options = { limit, includePending, ...(typeof input.includeDrafts === "boolean" ? { redactSaved: true } : {}) };
          return service.searchKnowledge?.(query, options) ?? repo.search(query, options);
        })(),
        scope === "knowledge" ? [] : raw.search(query, { limit: 50 }),
      ]);
      return { knowledge, raw: rawHits };
    },

    async "report.generate"(input) {
      return startJob("report.generate", async () => {
        const { repo } = await init();
        const result = await generateReport({ host: modelHost, raw, repo }, rangeFromArgs(input));
        return {
          id: result.entry.id, path: result.entry.path, sessionCount: result.sessionCount, pendingSummaryCount: result.pendingSummaryCount,
          pushed: result.outcome.pushed, pushError: publicPushError(result.outcome.pushError),
        };
      }, false);
    },

    async "collect.now"() {
      return startJob("collect.now", async () => {
        const result = await collect();
        return { changedSessions: result.changedSessions, bytesRead: result.bytesRead, errorCount: result.errors.length };
      });
    },

    async "summaries.backfill"(input) {
      const options = { sinceMs: optionalNumber(input, "sinceMs") ?? Date.now() - SEVEN_DAYS_MS, max: optionalNumber(input, "max"), resetFailures: input.resetFailures === true };
      return startJob("summaries.backfill", async (progress) => {
        const result = await runCollection(async () => raw.backfillSummaries?.(options));
        if (!result) throw failure("unavailable", "This version does not support backfilling session summaries");
        const { errors, ...summary } = result;
        if (result.stoppedReason && result.stoppedReason !== "completed" && result.attempted) {
          recordInference(result.stoppedReason);
        } else if (result.succeeded > 0) {
          recordInference();
        }
        progress({ stage: "drafting", completed: result.succeeded, total: result.attempted });
        await drafting;
        return { ...summary, errorCount: errors.length };
      });
    },

    async "skills.discover"() {
      return startJob("skills.discover", discoverSkills);
    },

    async "repo.retryPush"() {
      return startJob("repo.retryPush", async () => {
        const { repo } = await init();
        const result = await (repo.retryPush?.() ?? repo.pushIfConfigured());
        return { pushed: result.pushed, pushError: publicPushError(result.pushError) };
      });
    },

    async "skill.fromSession"(input) {
      const { skills } = await init();
      const result = await skills.fromSession(requireString(input, "sessionId"));
      return result ? { status: result.status, message: result.status === "added" ? "Added to the review queue" : result.message } : { status: "skipped", message: "This session does not contain a reusable workflow" };
    },

    async "experience.fromSession"(input) {
      const { drafter } = await init();
      const summary = await raw.getSession(requireString(input, "sessionId"));
      if (!summary) throw new Error("Session not found");
      const result = await drafter.draftFromSession(summary, { force: true });
      await raw.markDraftHandled?.(summary.id);
      return result ? { status: result.status, message: result.status === "added" ? "Added to the review queue" : result.message } : { status: "skipped", message: "No lesson draft was generated" };
    },
  };

  async function discoverSkills(): Promise<{ candidates: number; added: number }> {
    const { skills } = await init();
    const result = await skills.discover();
    const added = result.proposed.filter((item) => item.status === "added").length;
    if (added > 0) await host.notifications.show("Knowledge Base: Reusable workflows found", `${added} drafts to review`).catch(() => undefined);
    return { candidates: result.candidates, added };
  }

  const commands: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {
    async "collect.now"(args) {
      const hostIds = Array.isArray(args.hostIds) ? args.hostIds.filter((id): id is string => typeof id === "string") : undefined;
      return collect(hostIds ? { hostIds } : undefined).finally(() => post("status.changed"));
    },
    async "review.open"() {
      await host.storage.set(REVIEW_TAB_KEY, "pending");
      return { panel: "wiki", tab: "pending" };
    },
    async "report.generate"(args) {
      const { repo } = await init();
      const result = await generateReport({ host: modelHost, raw, repo }, rangeFromArgs(args));
      await host.notifications.show("Knowledge Base: Work report generated", result.entry.title).catch(() => undefined);
      return { id: result.entry.id, path: result.entry.path, sessionCount: result.sessionCount };
    },
    "skills.discover": discoverSkills,
  };

  return {
    async dispose() {
      disposing = true;
      stopListening();
      await Promise.all(activeJobs.values());
      await raw.running?.catch(() => undefined);
      await drafting;
      raw.close?.();
    },
    async invokeCommand(commandId, args) {
      const handler = Object.prototype.hasOwnProperty.call(commands, commandId) ? commands[commandId] : undefined;
      if (!handler) throw new Error(`Unknown Knowledge Base command: ${commandId}`);
      return handler(record(args));
    },
    async callMcpTool(tool, args, caller, signal) {
      if (signal?.aborted) return { isError: true, text: "MCP call cancelled" };
      let mcp: Parts["mcp"];
      try {
        ({ mcp } = await init());
      } catch (error) {
        return { isError: true, text: `The Knowledge Base is not ready: ${error instanceof Error ? error.message : String(error)}` };
      }
      return mcp(tool, record(args), { ...caller, scope: caller.scope ?? "local-full" }, signal);
    },
    async handlePanelRequest(name, input) {
      const handler = Object.prototype.hasOwnProperty.call(panel, name) ? panel[name] : undefined;
      if (!handler) throw new Error(`Unknown Knowledge Base panel request: ${name}`);
      return capPanelResponse(await handler(record(input)));
    },
  };
}
