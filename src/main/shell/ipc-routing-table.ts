import { createConnection } from "node:net";
import { join } from "node:path";
import { agentCatalogChannels } from "../../shared/agent-launch-defaults";
import { agentCliUpdateChannels } from "../../shared/agent-cli-update";
import { botChannels } from "../../shared/bot-contracts";
import { connectorChannels } from "../../shared/bot-connectors";
import { botSkillUpdateChannels } from "../../shared/bot-skill-updates";
import { chatConnectorChannels } from "../../shared/chat-connectors";
import { checkpointChannels } from "../../shared/checkpoints";
import { ipcChannels } from "../../shared/contracts";
import { customAgentChannels } from "../../shared/custom-agents";
import { dailyChatChannels } from "../../shared/daily-chat";
import { executionChannels } from "../../shared/execution-contracts";
import { prReviewChannels } from "../../shared/pr-review";
import {
  hostSearchSource,
  LOCAL_SEARCH_SOURCE,
  sessionSearchChannels,
  type SessionSearchHit,
  type SessionSearchProblemCode,
  type SessionSearchQueryInput,
  type SessionSearchResult,
  type SessionSearchSnippetPart,
} from "../../shared/session-search";
import { agentAccessChannels } from "../../shared/settings/agent-access-channels";
import { agentHubChannels } from "../../shared/settings/agent-hub-channels";
import { statsChannels } from "../../shared/settings/stats-channels";
import { voiceChannels } from "../../shared/voice";
import {
  voiceActionChannels,
  voiceFeatureChannels,
  voiceGeminiChannels,
  voiceRuntimeChannels,
} from "../../shared/voice-settings";
import { worktreeCleanupChannels } from "../../shared/worktree-cleanup";
import { worktreeChannels } from "../../shared/worktrees";
import { CORE_ROUTING_DOMAINS, readDomainRoutingSettingsFile, type CoreRoutingDomainId } from "./core-bridge";
import {
  CoreRpcError, deriveCoreEndpointPaths, ELO_CORE_PROTOCOL_VERSION, NdjsonRpcConnection,
  readPrivateBearerToken, verifyUnixSocketSecurity,
} from "./core-launcher";

/**
 * Declarative mapping from an Electron `ipcMain.handle` channel to a mounted `elo-core` Rust RPC method.
 * Every `method` MUST match an actual route mounted in `crates/elo-core/src/wiring/routes.rs`
 * (or the module's exported `RPC_METHODS`).
 */
export interface IpcDomainRoute {
  /** Electron IPC channel name registered via `ipcMain.handle(channel, ...)`. */
  readonly channel: string;
  /** Rollout domain switch in `Settings -> Engine Rollout` (`CoreRoutingDomainId`). */
  readonly domain: CoreRoutingDomainId;
  /** Exact Rust RPC method name mounted in `elo-core`. */
  readonly method: string;
  /** Always invokes the desktop Node handler, even when the domain routes to Rust. */
  readonly legacyOnly?: boolean;
  /** Optional predicate evaluated on IPC invocation args before routing to Rust. */
  readonly matchArgs?: (args: readonly unknown[]) => boolean;
  /** Validates the desktop invocation for both engines. */
  readonly validateArgs?: (args: readonly unknown[]) => void;
  /** Converts Electron IPC positional args into the JSON params payload for `elo-core`. */
  readonly buildParams?: (args: readonly unknown[]) => unknown;
  /** Optional adapter shaping the Rust RPC result back into the Electron renderer contract. */
  readonly adaptResult?: (result: unknown, args: readonly unknown[]) => unknown;
  /**
   * When true (default), falls back to the legacy Node handler if `elo-core` returns `UNAVAILABLE`.
   * Set to `false` to propagate `UNAVAILABLE` directly without falling back.
   */
  readonly fallbackOnUnavailable?: boolean;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function idPayload(args: readonly unknown[], key = "id"): Record<string, unknown> {
  const first = args[0];
  if (typeof first === "string") {
    return { [key]: first };
  }
  const obj = asRecord(first);
  if (Object.hasOwn(obj, key)) return obj;
  if (Object.hasOwn(obj, "id") && key !== "id") {
    return { ...obj, [key]: obj.id };
  }
  return obj;
}

function remapIdPayload(
  args: readonly unknown[],
  sourceKeys: readonly string[],
  targetKey = "id",
): Record<string, unknown> {
  const first = args[0];
  if (typeof first === "string") {
    return { [targetKey]: first };
  }
  const obj = asRecord(first);
  if (Object.hasOwn(obj, targetKey)) return obj;
  for (const sourceKey of sourceKeys) {
    if (Object.hasOwn(obj, sourceKey) && obj[sourceKey] !== undefined) {
      return { ...obj, [targetKey]: obj[sourceKey] };
    }
  }
  return obj;
}

function isKnowledgePluginId(value: unknown): boolean {
  return value === "moshi.knowledge" || value === "elo.knowledge";
}

function formatUtcDay(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function buildUsageReportParams(args: readonly unknown[]): Record<string, unknown> {
  const input = asRecord(args[0]);
  const params: Record<string, unknown> = {};
  if (typeof input.fromDay === "string") params.fromDay = input.fromDay;
  if (typeof input.throughDay === "string") params.throughDay = input.throughDay;
  if (Array.isArray(input.providers)) params.providers = input.providers;

  if (!params.fromDay && typeof input.range === "string") {
    const now = new Date();
    const days = input.range === "7d" ? 7 : input.range === "30d" ? 30 : null;
    if (days !== null) {
      const from = new Date(now.getTime() - (days - 1) * 24 * 60 * 60 * 1000);
      params.fromDay = formatUtcDay(from);
      params.throughDay ??= formatUtcDay(now);
    }
  }
  return params;
}

// The desktop process owns the live relay connections, host registry, local MCP server and profile Keychain.
// Never forward custom server credentials to the core process, including when the domain switch is on.
const desktopAgentHubChannels = new Set<string>([
  // Snapshot-producing mutations must return the same complete catalog as status.
  agentHubChannels.mcpInstall, agentHubChannels.mcpUninstall, agentHubChannels.mcpInstallAll,
  agentHubChannels.instructionsSave, agentHubChannels.instructionApply, agentHubChannels.instructionRemove,
  agentHubChannels.instructionsSyncLocal, agentHubChannels.instructionsSyncScope,
  agentHubChannels.status, agentHubChannels.remoteReconnect, agentHubChannels.mcpDiagnose,
  agentHubChannels.customMcpList, agentHubChannels.customMcpSave, agentHubChannels.customMcpDelete, agentHubChannels.customMcpSync,
  agentHubChannels.skillsScan, agentHubChannels.skillAdopt, agentHubChannels.skillManagedUpdateConfig,
  agentHubChannels.skillManagedPull, agentHubChannels.skillManagedCheckUpdates, agentHubChannels.skillManagedDelete,
  agentHubChannels.skillDistribute,
  agentHubChannels.skillMarketplacesList, agentHubChannels.skillMarketplaceSave, agentHubChannels.skillMarketplaceDelete,
  // Both the old and new installers need Electron's live managed catalog.
  agentHubChannels.skillInstall, agentHubChannels.skillUninstall, agentHubChannels.skillsSyncAll,
  agentHubChannels.remoteSkillInstall, agentHubChannels.remoteSkillUninstall, agentHubChannels.remoteSkillsSyncAll,
  agentHubChannels.remoteEnable, agentHubChannels.remoteDisable, agentHubChannels.remoteUpdatePolicy,
  agentHubChannels.remoteProbe, agentHubChannels.remoteProvisionPlan, agentHubChannels.remoteProvisionApply,
  agentHubChannels.remoteMcpInstall, agentHubChannels.remoteMcpUninstall,
]);
const AGENT_HUB_ROUTES: readonly IpcDomainRoute[] = Object.values(agentHubChannels).map((channel) => ({
  channel,
  domain: "agent-hub",
  method: channel,
  ...(desktopAgentHubChannels.has(channel) ? {
    legacyOnly: true,
    validateArgs: ([input]: readonly unknown[]) => {
      if (input !== undefined && (!input || typeof input !== "object" || Array.isArray(input))) {
        throw new Error("Invalid Agent Hub request");
      }
    },
  } : {}),
}));

/** 2. worktrees: checkout, checkpoint, and PR review state routes -> `routes::WORKTREES`. */
const WORKTREES_ROUTES: readonly IpcDomainRoute[] = [
  { channel: checkpointChannels.create, domain: "worktrees", method: "checkpoints.create", fallbackOnUnavailable: false },
  { channel: checkpointChannels.list, domain: "worktrees", method: "checkpoints.list", fallbackOnUnavailable: false },
  { channel: checkpointChannels.diff, domain: "worktrees", method: "checkpoints.diff", fallbackOnUnavailable: false },
  { channel: checkpointChannels.restore, domain: "worktrees", method: "checkpoints.restore", fallbackOnUnavailable: false },
  { channel: prReviewChannels.attributionRepoGet, domain: "worktrees", method: "pr-review.attribution-repo", fallbackOnUnavailable: false },
  { channel: prReviewChannels.attributionFileGet, domain: "worktrees", method: "pr-review.attribution-file", fallbackOnUnavailable: false },
  { channel: prReviewChannels.attributionRecordHuman, domain: "worktrees", method: "pr-review.attribution-record-human", fallbackOnUnavailable: false },
  { channel: prReviewChannels.attributionClearFile, domain: "worktrees", method: "pr-review.attribution-clear", fallbackOnUnavailable: false },
  { channel: prReviewChannels.reviewGuideGet, domain: "worktrees", method: "pr-review.guide-get", fallbackOnUnavailable: false },
  { channel: prReviewChannels.prWatchList, domain: "worktrees", method: "pr-review.watch-list", fallbackOnUnavailable: false },
  { channel: prReviewChannels.prWatchUpsert, domain: "worktrees", method: "pr-review.watch-upsert", fallbackOnUnavailable: false },
  { channel: prReviewChannels.prWatchRemove, domain: "worktrees", method: "pr-review.watch-remove", fallbackOnUnavailable: false },
  {
    channel: worktreeChannels.overview,
    domain: "worktrees",
    method: "worktrees.overview",
    buildParams: (args) => {
      const input = asRecord(args[0]);
      const shownWorktrees = Array.isArray(input.shownWorktrees)
        ? input.shownWorktrees
        : Array.isArray(input.shown)
          ? input.shown
          : [];
      return {
        hostId: input.hostId,
        directories: Array.isArray(input.directories) ? input.directories : [],
        shownWorktrees,
      };
    },
  },
  {
    channel: "worktrees:list",
    domain: "worktrees",
    method: "worktrees.list",
    buildParams: (args) => {
      const input = asRecord(args[0]);
      return {
        ...input,
        repository: input.repository ?? input.repo,
      };
    },
  },
  {
    channel: "worktrees:reuse",
    domain: "worktrees",
    method: "worktrees.reuse",
    buildParams: (args) => {
      const input = asRecord(args[0]);
      return {
        ...input,
        repository: input.repository ?? input.repo,
      };
    },
  },
  {
    channel: worktreeCleanupChannels.scan,
    domain: "worktrees",
    method: "worktrees.plan-cleanup",
    // A host scan records cleanup candidates from multiple repositories; Rust plans one worktree.
    legacyOnly: true,
  },
  {
    channel: worktreeCleanupChannels.inspect,
    domain: "worktrees",
    method: "worktrees.plan-cleanup",
    // The dialog needs a cleanup row with its evidence and token; Rust answers with a plan for a path.
    legacyOnly: true,
    buildParams: (args) => {
      const input = asRecord(args[0]);
      return {
        hostId: input.hostId,
        repository: input.repository ?? input.repo,
        path: input.path,
      };
    },
  },
  {
    channel: worktreeCleanupChannels.remove,
    domain: "worktrees",
    method: "worktrees.remove",
    // Named by row id and token, which only the service that scanned it knows. Were Rust to serve it,
    // an answer lost on the way may still mean the worktree is gone: never try again on the other engine.
    legacyOnly: true,
    fallbackOnUnavailable: false,
    buildParams: (args) => {
      const input = asRecord(args[0]);
      return {
        ...input,
        repository: input.repository ?? input.repo,
      };
    },
  },
];

/** 3. cli-update: Agent CLI check and update execution -> `routes::CLI_UPDATE`. */
const CLI_UPDATE_ROUTES: readonly IpcDomainRoute[] = [
  {
    channel: agentCliUpdateChannels.check,
    domain: "cli-update",
    method: "cli-update.check",
    buildParams: (args) => {
      const input = asRecord(args[0]);
      return {
        ...input,
        ...(input.cli === undefined && input.agentId !== undefined ? { cli: input.agentId } : {}),
      };
    },
  },
  {
    channel: agentCliUpdateChannels.run,
    domain: "cli-update",
    method: "cli-update.run",
    buildParams: (args) => {
      const input = asRecord(args[0]);
      return {
        ...input,
        ...(input.cli === undefined && input.agentId !== undefined ? { cli: input.agentId } : {}),
        ...(input.installId === undefined && input.expectedInstallId !== undefined
          ? { installId: input.expectedInstallId }
          : {}),
      };
    },
  },
];

// Desktop source format used by session-search-ipc.ts.
const SEARCH_SOURCE = /^(?:local|host:[^\s]{1,200})$/u;

function searchProblemCode(error: Record<string, unknown>): SessionSearchProblemCode {
  // search.rs distinguishes a Python error from a transport error by the operation message.
  const scriptFailed = error.message === "Remote session search failed";
  switch (error.code) {
    case "UNAVAILABLE": return scriptFailed ? "no-sqlite" : "disconnected";
    case "NOT_FOUND": return "offline";
    case "TIMEOUT": return "timeout";
    case "PROTOCOL_ERROR": return "bad-output";
    case "DATABASE_ERROR": return "index";
    case "CONFLICT": return "busy";
    case "FORBIDDEN": return scriptFailed ? "unsafe" : "failed";
    default: return "failed";
  }
}

function adaptSearchHit(hit: Record<string, unknown>, source: string): SessionSearchHit | undefined {
  if ((hit.agent !== "claude" && hit.agent !== "codex")
    || typeof hit.sessionId !== "string" || typeof hit.path !== "string") return undefined;
  const snippet: SessionSearchSnippetPart[] = [];
  if (Array.isArray(hit.snippet)) {
    for (const part of hit.snippet) {
      const { text, match } = asRecord(part);
      if (typeof text !== "string") return undefined;
      snippet.push(match === true ? { text, mark: true } : { text });
    }
  }
  return {
    source,
    agent: hit.agent,
    sessionId: hit.sessionId,
    path: hit.path,
    title: typeof hit.title === "string" ? hit.title : "",
    messageCount: typeof hit.messageCount === "number" ? hit.messageCount : 0,
    score: typeof hit.score === "number" ? hit.score : 0,
    ...(typeof hit.cwd === "string" ? { cwd: hit.cwd } : {}),
    ...(typeof hit.createdAt === "string" ? { createdAt: hit.createdAt } : {}),
    ...(typeof hit.updatedAt === "string" ? { updatedAt: hit.updatedAt } : {}),
    ...(hit.role === "user" || hit.role === "assistant" ? { role: hit.role } : {}),
    ...(typeof hit.at === "string" ? { at: hit.at } : {}),
    ...(typeof hit.anchor === "string" ? { anchor: hit.anchor } : {}),
    ...(snippet.length ? { snippet } : {}),
  };
}

function adaptSearchResult(value: unknown, args: readonly unknown[]): SessionSearchResult {
  const { source } = args[0] as SessionSearchQueryInput;
  const result = asRecord(value);
  const hosts = Array.isArray(result.hosts) ? result.hosts.map(asRecord) : [];
  const host = hosts.find(({ source: id }) =>
    typeof id === "string" && (id === LOCAL_SEARCH_SOURCE ? id : hostSearchSource(id)) === source,
  );
  const failure = (code: SessionSearchProblemCode, message?: unknown): SessionSearchResult => ({
    source,
    outcome: code === "offline" || code === "disconnected" ? "unreachable" : "failed",
    hits: [],
    problem: {
      code, at: Date.now(),
      ...(code === "failed" && typeof message === "string" ? { detail: message.slice(0, 300) } : {}),
    },
  });
  if (!host) return failure("bad-output");
  if (host.error != null) {
    const error = asRecord(host.error);
    return failure(searchProblemCode(error), error.message);
  }

  // The window merges one page per source. A multi-host aggregate can omit hits from that page.
  const single = hosts.length === 1;
  const page = single ? result.hits ?? host.hits : host.hits;
  if (!Array.isArray(page)) return failure("bad-output");
  const hits: SessionSearchHit[] = [];
  for (const row of page) {
    const raw = asRecord(row);
    if (raw.source !== host.source) return failure("bad-output");
    const hit = adaptSearchHit(raw, source);
    if (!hit) return failure("bad-output");
    hits.push(hit);
  }
  return { source, outcome: "searched", hits, truncated: host.truncated === true || (single && result.truncated === true) };
}

/** 4. search: local + remote session transcript search -> `routes::SEARCH`. */
const SEARCH_ROUTES: readonly IpcDomainRoute[] = [
  {
    channel: sessionSearchChannels.query,
    domain: "search",
    method: "search.query",
    // Core reserves the ID "local" for this computer. Only Node can address a remote host with that ID.
    matchArgs: ([input]) => asRecord(input).source !== hostSearchSource(LOCAL_SEARCH_SOURCE),
    validateArgs: (args) => {
      const { source, query } = asRecord(args[0]);
      if (query !== undefined && typeof query !== "string") throw new Error("无效的搜索内容");
      if (typeof source !== "string" || !SEARCH_SOURCE.test(source)) throw new Error("无效的电脑");
      if (query === undefined) throw new Error("无效的搜索内容");
    },
    buildParams: (args) => {
      const input = asRecord(args[0]);
      const params: Record<string, unknown> = { query: input.query };
      if (Array.isArray(input.hostIds)) {
        params.hostIds = input.hostIds;
      } else if (typeof input.source === "string" && input.source.startsWith("host:")) {
        params.hostIds = [input.source.slice("host:".length)];
      }
      if (Array.isArray(input.agents)) params.agents = input.agents;
      if (typeof input.sort === "string") params.sort = input.sort;
      if (typeof input.limit === "number") params.limit = input.limit;
      return params;
    },
    adaptResult: adaptSearchResult,
  },
  {
    channel: "session-search:index",
    domain: "search",
    method: "search.index",
  },
];

/**
 * 5. usage-stats: keep desktop reports on Node until Rust supplies the provider/source state,
 * desktop report shape, and forced refresh.
 */
const USAGE_STATS_ROUTES: readonly IpcDomainRoute[] = [
  {
    channel: statsChannels.statsGet,
    domain: "usage-stats",
    method: "usage-stats.report",
    legacyOnly: true,
    buildParams: buildUsageReportParams,
  },
  {
    channel: statsChannels.statsScan,
    domain: "usage-stats",
    method: "usage-stats.report",
    legacyOnly: true,
    buildParams: buildUsageReportParams,
  },
];

/**
 * 6. knowledge: explicit Core panel route -> `routes::knowledge()`.
 * Matches ONLY when `pluginId` (or `key`) is `"moshi.knowledge"` or `"elo.knowledge"`.
 * The bundled plugin's normal panel and command IPC both use PluginService, which owns the
 * worker's enablement, settings and write queue and is also used by mobile knowledge.
 */
const KNOWLEDGE_ROUTES: readonly IpcDomainRoute[] = [
  { channel: "knowledge:pr-distill", domain: "knowledge", method: "knowledge.pr-distill", fallbackOnUnavailable: false },
  { channel: "knowledge:recall", domain: "knowledge", method: "knowledge.recall", fallbackOnUnavailable: false },
  {
    channel: "plugin:panel-request",
    domain: "knowledge",
    method: "knowledge.panel.request",
    matchArgs: (args) => {
      const first = args[0];
      if (typeof first === "string") {
        return isKnowledgePluginId(first);
      }
      const obj = asRecord(first);
      return isKnowledgePluginId(obj.pluginId ?? obj.key);
    },
    buildParams: (args) => {
      const first = args[0];
      if (typeof first === "string") {
        return {
          name: args[1],
          input: args[2] ?? {},
        };
      }
      const obj = asRecord(first);
      return {
        name: obj.name ?? obj.method,
        input: obj.input ?? obj.params ?? {},
      };
    },
  },
];

/** 7. autopilot: all 66 canonical channels matching `crates/elo-autopilot/src/module.rs` (`RPC_METHODS`) 1-to-1. */
const AUTOPILOT_RPC_METHODS = [
  "autopilot:snapshot",
  "autopilot:status",
  "autopilot:project-list",
  "autopilot:project-get",
  "autopilot:project-save",
  "autopilot:project-delete",
  "autopilot:project-inspect-yaml",
  "autopilot:workspace-list",
  "autopilot:workspace-get",
  "autopilot:workspace-save",
  "autopilot:workspace-delete",
  "autopilot:workspace-config",
  "autopilot:forge-list",
  "autopilot:forge-get",
  "autopilot:forge-save",
  "autopilot:forge-delete",
  "autopilot:forge-test",
  "autopilot:loop-list",
  "autopilot:loop-get",
  "autopilot:loop-save",
  "autopilot:loop-delete",
  "autopilot:loop-run-now",
  "autopilot:task-list",
  "autopilot:task-get",
  "autopilot:task-save",
  "autopilot:task-delete",
  "autopilot:task-dispatch",
  "autopilot:task-links",
  "autopilot:run-list",
  "autopilot:run-create",
  "autopilot:run-detail",
  "autopilot:run-pause",
  "autopilot:run-resume",
  "autopilot:run-cancel",
  "autopilot:run-follow-up",
  "autopilot:run-mark-read",
  "autopilot:run-verify",
  "autopilot:run-delete",
  "autopilot:logs",
  "autopilot:iteration-list",
  "autopilot:iteration-get",
  "autopilot:verification-list",
  "autopilot:verification-get",
  "autopilot:verification-run-list",
  "autopilot:verification-run-get",
  "autopilot:artifact-list",
  "autopilot:artifact-get",
  "autopilot:artifact-save",
  "autopilot:artifact-delete",
  "autopilot:review-note-list",
  "autopilot:review-note-get",
  "autopilot:review-note-save",
  "autopilot:review-note-delete",
  "autopilot:comment-add",
  "autopilot:comment-delete",
  "autopilot:decision-answer",
  "autopilot:approval-decide",
  "autopilot:browser-navigate",
  "autopilot:browser-inspect",
  "autopilot:browser-capture-page",
  "autopilot:browser-send-capture",
  "autopilot:browser-close",
  "autopilot:settings-get",
  "autopilot:settings-save",
  "autopilot:control-start",
  "autopilot:control-grant",
] as const;

const AUTOPILOT_ROUTES: readonly IpcDomainRoute[] = AUTOPILOT_RPC_METHODS.map((channel) => ({
  channel,
  domain: "autopilot",
  method: channel,
  // Rust now understands the legacy single-task shape and the new taskIds
  // array, but it still cannot reproduce every Node dispatch option. Keep
  // Kanban batches on Node until that contract is complete.
  ...(channel === "autopilot:task-dispatch" ? { legacyOnly: true } : {}),
}));

// RFC 0004 §6, phases 0–5: keep TS the sole desktop Bot writer across both engines.
// legacyOnly bypasses Rust entirely. fallbackOnUnavailable: false still calls Rust first.
function pinBotRuntimeRoutes(routes: readonly IpcDomainRoute[]): readonly IpcDomainRoute[] {
  return routes.map((route) => ({ ...route, legacyOnly: true }));
}

/** 8. bots: bots, executions, schedules, board tasks, and bot skills -> `routes::BOTS`. */
const BOTS_ROUTES = pinBotRuntimeRoutes([
  { channel: botChannels.snapshot, domain: "bots", method: "bots.snapshot" },
  { channel: botChannels.createBot, domain: "bots", method: "bots.create" },
  {
    channel: botChannels.updateBot,
    domain: "bots",
    method: "bots.update",
    buildParams: (args) => {
      const input = asRecord(args[0]);
      if (input.draft && typeof input.draft === "object" && !Array.isArray(input.draft)) {
        return { ...(input.draft as Record<string, unknown>), id: input.id };
      }
      return input;
    },
  },
  {
    channel: botChannels.deleteBot,
    domain: "bots",
    method: "bots.remove",
    buildParams: (args) => idPayload(args, "id"),
  },
  { channel: botChannels.messages, domain: "bots", method: "bots.messages.list" },
  { channel: botChannels.sendMessage, domain: "bots", method: "bots.sendMessage" },
  {
    channel: botChannels.deleteConversation,
    domain: "bots",
    method: "bots.conversations.archive",
    buildParams: (args) => idPayload(args, "id"),
  },
  { channel: botChannels.queueList, domain: "bots", method: "bots.queue.list" },
  {
    channel: botChannels.queueCancel,
    domain: "bots",
    method: "bots.queue.cancel",
    buildParams: (args) => idPayload(args, "id"),
  },
  { channel: botChannels.scheduleList, domain: "bots", method: "schedules.list" },
  { channel: botChannels.scheduleSave, domain: "bots", method: "schedules.save" },
  {
    channel: botChannels.scheduleDelete,
    domain: "bots",
    method: "schedules.remove",
    buildParams: (args) => idPayload(args, "id"),
  },
  {
    channel: botChannels.scheduleRun,
    domain: "bots",
    method: "schedules.runNow",
    buildParams: (args) => idPayload(args, "id"),
  },
  { channel: executionChannels.list, domain: "bots", method: "executions.list" },
  { channel: executionChannels.create, domain: "bots", method: "executions.create" },
  { channel: executionChannels.confirmPlan, domain: "bots", method: "executions.approvePlan" },
  { channel: executionChannels.answerChoice, domain: "bots", method: "executions.answerChoice" },
  { channel: executionChannels.pause, domain: "bots", method: "executions.pause" },
  { channel: executionChannels.resume, domain: "bots", method: "executions.resume" },
  {
    channel: executionChannels.cancel,
    domain: "bots",
    method: "executions.cancel",
    buildParams: (args) => remapIdPayload(args, ["executionId"]),
  },
  {
    channel: executionChannels.runtimeEvents,
    domain: "bots",
    method: "executions.events",
    buildParams: (args) => remapIdPayload(args, ["executionId"]),
  },
  { channel: executionChannels.exportReport, domain: "bots", method: "executions.report" },
  { channel: ipcChannels.taskCreate, domain: "bots", method: "tasks.create" },
  {
    channel: ipcChannels.taskUpdate,
    domain: "bots",
    method: "tasks.update",
    buildParams: (args) => {
      const input = asRecord(args[0]);
      if (input.update && typeof input.update === "object" && !Array.isArray(input.update)) {
        return {
          ...input,
          id: input.id ?? input.taskId,
          draft: input.draft ?? input.update,
        };
      }
      return remapIdPayload(args, ["taskId"]);
    },
  },
  {
    channel: ipcChannels.taskMove,
    domain: "bots",
    method: "tasks.move",
    buildParams: (args) => {
      const input = asRecord(args[0]);
      return {
        ...input,
        id: input.id ?? input.taskId,
        ...(input.beforeId === undefined && input.beforeTaskId !== undefined
          ? { beforeId: input.beforeTaskId }
          : {}),
      };
    },
  },
  {
    channel: ipcChannels.taskDelete,
    domain: "bots",
    method: "tasks.remove",
    buildParams: (args) => remapIdPayload(args, ["taskId"]),
  },
  { channel: botSkillUpdateChannels.getState, domain: "bots", method: "bot_skills.list" },
  { channel: botSkillUpdateChannels.backupAndUpdate, domain: "bots", method: "bot_skills.update" },
]);

/** 9. connectors-mcp: hosted MCP status, connectors, chat connectors, webhooks, and repo rules -> `routes::CONNECTORS`. */
const CONNECTORS_MCP_ROUTES: readonly IpcDomainRoute[] = [
  { channel: agentAccessChannels.mcpStatus, domain: "connectors-mcp", method: "mcp.status" },
  { channel: connectorChannels.overview, domain: "connectors-mcp", method: "connectors.list" },
  { channel: connectorChannels.bot, domain: "connectors-mcp", method: "connectors.list" },
  { channel: connectorChannels.webhookCreate, domain: "connectors-mcp", method: "webhooks.save" },
  { channel: connectorChannels.webhookUpdate, domain: "connectors-mcp", method: "webhooks.save" },
  {
    channel: connectorChannels.webhookDelete,
    domain: "connectors-mcp",
    method: "webhooks.remove",
    buildParams: (args) => remapIdPayload(args, ["hookId"]),
  },
  { channel: chatConnectorChannels.overview, domain: "connectors-mcp", method: "connectors.list" },
  { channel: chatConnectorChannels.bot, domain: "connectors-mcp", method: "connectors.threads.list" },
  { channel: chatConnectorChannels.slackSave, domain: "connectors-mcp", method: "connectors.save" },
  {
    channel: chatConnectorChannels.slackRemove,
    domain: "connectors-mcp",
    method: "connectors.remove",
    buildParams: (args) => idPayload(args, "id"),
  },
  { channel: chatConnectorChannels.discordSave, domain: "connectors-mcp", method: "connectors.save" },
  {
    channel: chatConnectorChannels.discordRemove,
    domain: "connectors-mcp",
    method: "connectors.remove",
    buildParams: (args) => idPayload(args, "id"),
  },
  { channel: chatConnectorChannels.linearSave, domain: "connectors-mcp", method: "connectors.save" },
  {
    channel: chatConnectorChannels.linearRemove,
    domain: "connectors-mcp",
    method: "connectors.remove",
    buildParams: (args) => idPayload(args, "id"),
  },
  {
    channel: chatConnectorChannels.threadUnlink,
    domain: "connectors-mcp",
    method: "connectors.threads.remove",
    buildParams: (args) => remapIdPayload(args, ["threadId"]),
  },
  { channel: botChannels.repoRulesList, domain: "connectors-mcp", method: "repo_rules.list" },
  { channel: botChannels.repoRulesSave, domain: "connectors-mcp", method: "repo_rules.save" },
  {
    channel: botChannels.repoRulesDelete,
    domain: "connectors-mcp",
    method: "repo_rules.remove",
    buildParams: (args) => idPayload(args, "id"),
  },
];

/** 10. agents: daily chat, structured chat, custom agents, and catalog -> `routes::AGENTS`. */
const AGENTS_ROUTES: readonly IpcDomainRoute[] = [
  { channel: dailyChatChannels.list, domain: "agents", method: "agents.daily_chat.list" },
  {
    channel: dailyChatChannels.snapshot,
    domain: "agents",
    method: "agents.daily_chat.snapshot",
    buildParams: (args) => {
      const input = asRecord(args[0]);
      return {
        ...input,
        threadId: input.threadId ?? input.chatId,
        ...(input.cursor === undefined && input.beforeCursor !== undefined
          ? { cursor: input.beforeCursor }
          : {}),
        ...(input.maxTurns === undefined && input.limit !== undefined ? { maxTurns: input.limit } : {}),
      };
    },
  },
  { channel: dailyChatChannels.createAndSend, domain: "agents", method: "agents.daily_chat.create" },
  {
    channel: dailyChatChannels.send,
    domain: "agents",
    method: "agents.daily_chat.send",
    buildParams: (args) => {
      const input = asRecord(args[0]);
      return {
        ...input,
        threadId: input.threadId ?? input.chatId,
        prompt: input.prompt ?? input.text,
      };
    },
  },
  {
    channel: dailyChatChannels.stop,
    domain: "agents",
    method: "agents.daily_chat.cancel",
    buildParams: (args) => remapIdPayload(args, ["turnId", "chatId"], "turnId"),
  },
  {
    channel: dailyChatChannels.rename,
    domain: "agents",
    method: "agents.daily_chat.rename",
    buildParams: (args) => remapIdPayload(args, ["chatId"], "threadId"),
  },
  {
    channel: dailyChatChannels.delete,
    domain: "agents",
    method: "agents.thread.close",
    buildParams: (args) => remapIdPayload(args, ["chatId"], "threadId"),
  },
  {
    channel: dailyChatChannels.answer,
    domain: "agents",
    method: "agents.approval.resolve",
    buildParams: (args) => {
      const input = asRecord(args[0]);
      return {
        ...input,
        approvalId: input.approvalId ?? input.promptId,
        decision: input.decision ?? input.answer,
      };
    },
  },
  { channel: ipcChannels.structuredChatList, domain: "agents", method: "agents.thread.list", legacyOnly: true },
  { channel: ipcChannels.structuredChatCreate, domain: "agents", method: "agents.thread.create", legacyOnly: true },
  {
    channel: ipcChannels.structuredChatSnapshot,
    domain: "agents",
    method: "agents.thread.snapshot",
    legacyOnly: true,
    buildParams: (args) => remapIdPayload(args, ["chatId"], "threadId"),
  },
  {
    channel: ipcChannels.structuredChatSend,
    domain: "agents",
    method: "agents.turn.start",
    legacyOnly: true,
    buildParams: (args) => {
      const input = asRecord(args[0]);
      return {
        ...input,
        threadId: input.threadId ?? input.chatId,
        prompt: input.prompt ?? input.text,
      };
    },
  },
  {
    channel: ipcChannels.structuredChatAnswer,
    domain: "agents",
    method: "agents.approval.resolve",
    legacyOnly: true,
    buildParams: (args) => {
      const input = asRecord(args[0]);
      return {
        ...input,
        approvalId: input.approvalId ?? input.promptId,
        decision: input.decision ?? input.answer,
      };
    },
  },
  {
    channel: ipcChannels.structuredChatInterrupt,
    domain: "agents",
    method: "agents.turn.cancel",
    legacyOnly: true,
    buildParams: (args) => remapIdPayload(args, ["turnId", "chatId"], "turnId"),
  },
  {
    channel: ipcChannels.structuredChatClose,
    domain: "agents",
    method: "agents.thread.close",
    legacyOnly: true,
    buildParams: (args) => remapIdPayload(args, ["chatId"], "threadId"),
  },
  { channel: customAgentChannels.list, domain: "agents", method: "agents.catalog.list" },
  { channel: customAgentChannels.upsert, domain: "agents", method: "agents.catalog.register" },
  {
    channel: customAgentChannels.remove,
    domain: "agents",
    method: "agents.catalog.remove",
    buildParams: (args) => remapIdPayload(args, ["id"], "agentId"),
  },
  // The Rust method lists catalog definitions, not the installed CLIs on a particular host.
  { channel: agentCatalogChannels.detect, domain: "agents", method: "agents.catalog.list", legacyOnly: true },
];

/** 11. terminal-delivery: terminal session open, lifecycle, resize, snapshot, stats -> `routes::TERMINAL`. */
const TERMINAL_DELIVERY_ROUTES: readonly IpcDomainRoute[] = [
  {
    channel: ipcChannels.terminalOpen,
    domain: "terminal-delivery",
    method: "terminal.open",
    buildParams: (args) => {
      const input = asRecord(args[0]);
      return {
        ...input,
        connectionId: input.connectionId ?? input.sessionId,
        viewNonce: typeof input.viewNonce === "string" && input.viewNonce ? input.viewNonce : "default",
      };
    },
  },
  { channel: ipcChannels.terminalReady, domain: "terminal-delivery", method: "terminal.ready" },
  { channel: ipcChannels.terminalAck, domain: "terminal-delivery", method: "terminal.ack" },
  { channel: ipcChannels.terminalWrite, domain: "terminal-delivery", method: "terminal.write" },
  { channel: ipcChannels.terminalResize, domain: "terminal-delivery", method: "terminal.resize" },
  { channel: ipcChannels.terminalClose, domain: "terminal-delivery", method: "terminal.close" },
  { channel: "terminal:snapshot", domain: "terminal-delivery", method: "terminal.snapshot" },
  { channel: ipcChannels.terminalMirrorRead, domain: "terminal-delivery", method: "terminal.snapshot" },
  { channel: "terminal:stats", domain: "terminal-delivery", method: "terminal.stats" },
];

/** 12. voice-control: keep proposals, their write permission and discussion IDs in the same runtime. */
const VOICE_SESSION_ROUTES = pinBotRuntimeRoutes([
  { channel: voiceFeatureChannels.get, domain: "voice-control", method: "voice.settings.get" },
  { channel: voiceFeatureChannels.set, domain: "voice-control", method: "voice.settings.set" },
  {
    channel: voiceFeatureChannels.migrateLegacyToggle,
    domain: "voice-control",
    method: "voice.settings.migrateLegacyToggle",
    buildParams: (args) => {
      const first = args[0];
      if (typeof first === "boolean") {
        return { enabled: first };
      }
      return asRecord(first);
    },
  },
  { channel: voiceChannels.localLiveKitToken, domain: "voice-control", method: "voice.token.create" },
  { channel: voiceChannels.list, domain: "voice-control", method: "voice.discussion.list" },
  { channel: voiceChannels.create, domain: "voice-control", method: "voice.discussion.create" },
  { channel: voiceChannels.chat, domain: "voice-control", method: "voice.discussion.run" },
  { channel: voiceChannels.cancel, domain: "voice-control", method: "voice.discussion.cancel" },
  {
    channel: voiceChannels.endLive,
    domain: "voice-control",
    method: "voice.discussion.endCall",
    buildParams: (args) => remapIdPayload(args, ["requestId"], "callId"),
  },
  { channel: voiceActionChannels.listProposals, domain: "voice-control", method: "voice.action.listProposals" },
  { channel: voiceActionChannels.approve, domain: "voice-control", method: "voice.action.approve" },
  { channel: voiceActionChannels.decline, domain: "voice-control", method: "voice.action.decline" },
  {
    channel: voiceGeminiChannels.start,
    domain: "voice-control",
    method: "voice.gemini.start",
    buildParams: (args) => remapIdPayload(args, ["id"], "discussionId"),
  },
  { channel: voiceGeminiChannels.stop, domain: "voice-control", method: "voice.gemini.stop" },
  { channel: voiceGeminiChannels.sendText, domain: "voice-control", method: "voice.gemini.sendText" },
]);

const VOICE_CONTROL_ROUTES: readonly IpcDomainRoute[] = [
  ...VOICE_SESSION_ROUTES,
  { channel: voiceRuntimeChannels.status, domain: "voice-control", method: "voice.runtime.status" },
  { channel: voiceChannels.character, domain: "voice-control", method: "voice.character.get" },
  { channel: voiceChannels.localSpeakerStatus, domain: "voice-control", method: "voice.speaker.status" },
  { channel: voiceChannels.localSpeakerControl, domain: "voice-control", method: "voice.speaker.control" },
];

/** 13. mobile: keep Bot commands and their snapshots, approvals and inbox on the same writer. */
const MOBILE_BOT_ROUTES = pinBotRuntimeRoutes([
  { channel: "mobile:snapshot", domain: "mobile", method: "mobile.snapshot" },
  { channel: "mobile:command", domain: "mobile", method: "mobile.command" },
  { channel: "mobile:approvals", domain: "mobile", method: "mobile:approvals" },
  { channel: "mobile:approval-resolve", domain: "mobile", method: "mobile:approval-resolve" },
  { channel: "mobile:inbox", domain: "mobile", method: "mobile:inbox" },
  { channel: "mobile:inbox-action", domain: "mobile", method: "mobile:inbox-action" },
]);

const MOBILE_ROUTES: readonly IpcDomainRoute[] = [
  // mobile.health only returns the protocol version.
  { channel: "mobile:health", domain: "mobile", method: "mobile.health" },
  ...MOBILE_BOT_ROUTES,
];

// These Rust-only desktop channels use the shell's authenticated elo-core:invoke handler.
const DEVICE_ROUTES: readonly IpcDomainRoute[] = [
  { channel: "device:list", domain: "mobile", method: "devices.list" },
  { channel: "device:screenshot", domain: "mobile", method: "devices.screenshot" },
  { channel: "device:tap", domain: "mobile", method: "devices.tap" },
  { channel: "device:swipe", domain: "mobile", method: "devices.swipe" },
  { channel: "device:type", domain: "mobile", method: "devices.type" },
  { channel: "device:key", domain: "mobile", method: "devices.key" },
  { channel: "device:ui-tree", domain: "mobile", method: "devices.ui-tree" },
  { channel: "device:open", domain: "mobile", method: "devices.open" },
  { channel: "device:shutdown", domain: "mobile", method: "devices.shutdown" },
  { channel: "device:set-appearance", domain: "mobile", method: "devices.set-appearance" },
  { channel: "device:pair-wireless", domain: "mobile", method: "devices.pair-wireless" },
  { channel: "device:connect-wireless", domain: "mobile", method: "devices.connect-wireless" },
  { channel: "device:get-agent-control", domain: "mobile", method: "devices.agent-control-get" },
  { channel: "device:set-agent-control", domain: "mobile", method: "devices.agent-control-set" },
];

/** 14. core-db: SQLite health, schema version, integrity check, and tables -> `core_db_module::RPC_METHODS`. */
const CORE_DB_ROUTES: readonly IpcDomainRoute[] = [
  { channel: "elo-core-db:health", domain: "core-db", method: "core-db.health" },
  { channel: "elo-core-db:schema-version", domain: "core-db", method: "core-db.schema-version" },
  { channel: "elo-core-db:integrity-check", domain: "core-db", method: "core-db.integrity-check" },
  { channel: "elo-core-db:tables", domain: "core-db", method: "core-db.tables" },
];

/** Complete dual-track IPC routing table across all 14 `CoreRoutingDomainId` domains. */
export const IPC_DOMAIN_ROUTES: readonly IpcDomainRoute[] = Object.freeze([
  ...AGENT_HUB_ROUTES,
  ...WORKTREES_ROUTES,
  ...CLI_UPDATE_ROUTES,
  ...SEARCH_ROUTES,
  ...USAGE_STATS_ROUTES,
  ...KNOWLEDGE_ROUTES,
  ...AUTOPILOT_ROUTES,
  ...BOTS_ROUTES,
  ...CONNECTORS_MCP_ROUTES,
  ...AGENTS_ROUTES,
  ...TERMINAL_DELIVERY_ROUTES,
  ...VOICE_CONTROL_ROUTES,
  ...MOBILE_ROUTES,
  ...DEVICE_ROUTES,
  ...CORE_DB_ROUTES,
]);

const ROUTE_BY_CHANNEL = new Map<string, IpcDomainRoute>(
  IPC_DOMAIN_ROUTES.map((route) => [route.channel, route]),
);

export function getIpcRouteForChannel(channel: string): IpcDomainRoute | undefined {
  return ROUTE_BY_CHANNEL.get(channel);
}

export function getIpcRoutesForDomain(domain: CoreRoutingDomainId): readonly IpcDomainRoute[] {
  return IPC_DOMAIN_ROUTES.filter((route) => route.domain === domain);
}

export function getIpcRouteCountByDomain(): Record<CoreRoutingDomainId, number> {
  const counts = Object.fromEntries(
    CORE_ROUTING_DOMAINS.map((domain) => [domain, 0]),
  ) as Record<CoreRoutingDomainId, number>;
  for (const route of IPC_DOMAIN_ROUTES) {
    counts[route.domain] += 1;
  }
  return counts;
}

export type RustCoreForwarder = (channel: string, payload: unknown) => Promise<unknown>;

const workspaceWrites = new Map<string, Promise<void>>();

/** Queue complete Node read-modify-write operations per state file. */
export function serializeWorkspaceMutation<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const result = (workspaceWrites.get(path) ?? Promise.resolve()).then(operation);
  const settled = result.then(() => undefined, () => undefined);
  workspaceWrites.set(path, settled);
  void settled.then(() => {
    if (workspaceWrites.get(path) === settled) workspaceWrites.delete(path);
  });
  return result;
}

const WORKSPACE_SERVICE_METHODS = new Map([
  ["pr-review:attribution-record-ai", "pr-review.attribution-record-ai"],
  ["pr-review:review-guide-save", "pr-review.guide-save"],
  ["pr-review:pr-watch-commit-poll", "pr-review.watch-commit-poll"],
]);

/** Internal writers also honor the shell's live Worktrees switch, including requests from mobile and background jobs. */
export function workspaceForwarder(profile: string, injected?: RustCoreForwarder, checkpoint = false): RustCoreForwarder | undefined {
  if (injected) return injected;
  const runtimeDir = join(profile, "core-runtime");
  const { domains } = readDomainRoutingSettingsFile(join(runtimeDir, "settings.json"));
  const useMobile = checkpoint && domains.worktrees !== "rust" && domains.mobile === "rust";
  if (domains.worktrees !== "rust" && !useMobile) return undefined;

  // These callers run outside renderer IPC. Connect to the profile's existing Core
  // without spawning a second daemon or retrying the operation against Node.
  return async (channel, payload) => {
    const route = getIpcRouteForChannel(channel);
    const method = WORKSPACE_SERVICE_METHODS.get(channel)
      ?? (route?.domain === "worktrees" ? route.method : undefined);
    if (!method || (useMobile && !method.startsWith("checkpoints."))) {
      throw new CoreRpcError("FORBIDDEN", "Unsupported workspace state channel");
    }
    if (process.platform === "win32") {
      throw new CoreRpcError("UNAVAILABLE", "Workspace forwarding requires an authenticated Core bridge");
    }
    const endpoint = deriveCoreEndpointPaths(runtimeDir, { canonicalize: true });
    verifyUnixSocketSecurity(endpoint.socketPath);
    const bearerToken = readPrivateBearerToken(endpoint.tokenPath);
    const stream = createConnection(endpoint.socketPath);
    try {
      const connection = await NdjsonRpcConnection.connect({
        stream,
        bearerToken,
        handshakeRequest: {
          protocolVersion: ELO_CORE_PROTOCOL_VERSION,
          clientName: "elo-electron-workspace",
          clientVersion: "",
          windowCapability: "main-window",
        },
      });
      try {
        return await connection.call(useMobile ? `mobile.${method}` : method, payload);
      } finally {
        connection.close();
      }
    } finally {
      stream.destroy();
    }
  };
}
