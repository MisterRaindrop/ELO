// The knowledge plugin's worker when its domain runs on `elo-core`. PluginService starts, calls and
// stops it like the forked Node worker, so the Wiki, schedules, MCP tools, settings and the phone
// stay the same. `elo-core` reaches the app back through the plugin's own host calls, under the
// plugin's permissions and limits. Without a working `elo-core` the Node worker starts instead.
import { randomBytes } from "node:crypto";
import { makeSnippet, queryTerms } from "../../../plugins/knowledge/src/knowledge/search";
import { redactSecretLines } from "../../shared/bot-text-scan";
import { WORKER_METHODS, type PluginErrorCode, type PluginHostCallOutcome } from "../../shared/plugins/plugin-protocol";
import { CoreRpcError, type ShellServicesHandler } from "../shell/core-launcher";
import { requestError, startPluginWorker, type PluginWorkerHandle, type StartPluginWorkerOptions } from "./plugin-worker-process";

const PLUGIN_KEY = "moshi.knowledge";
/** The name `elo-core` posts panel events and badges under. */
const CORE_KEY = "knowledge";
const REDACT_KEY = "raw.redactKey";
/** What the Node worker keeps in plugin storage. `elo-core` takes it over and writes its changes back. */
const SAVED_KEYS = [
  "knowledge.draftRules", "knowledge.draftStats", "knowledge.pushStatus", "knowledge.lastInference", "experience.draftedSessions",
] as const;
const ATTACH_TIMEOUT_MS = 60_000;
const RELEASE_TIMEOUT_MS = 5_000;
/** There is no process of its own to end. */
const NEVER_IDLE = { ok: false, retryAfterMs: 2_147_483_647 } as const;

const CORE_METHODS: Record<string, string> = {
  [WORKER_METHODS.invokeCommand]: "knowledge.command.invoke",
  [WORKER_METHODS.panelRequest]: "knowledge.panel.request",
  [WORKER_METHODS.mcpCall]: "knowledge.mcp.invoke",
};

export interface KnowledgeCore {
  isDomainRust(domain: string): boolean;
  /** Resolves at once while connected; rejects when `elo-core` cannot run. */
  start(): Promise<unknown>;
  callCore<T = unknown>(method: string, params?: unknown, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<T>;
}

export class CoreKnowledge {
  /** The worker `elo-core` belongs to now; only it answers calls from there. */
  private active?: StartPluginWorkerOptions;

  constructor(private readonly startNode: typeof startPluginWorker = startPluginWorker) {}

  async startWorker(core: KnowledgeCore | undefined, options: StartPluginWorkerOptions): Promise<PluginWorkerHandle> {
    if (options.pluginId !== PLUGIN_KEY || !core?.isDomainRust(CORE_KEY)) return this.startNode(options);
    try {
      return await this.startCore(core, options);
    } catch (error) {
      if (options.startupSignal?.aborted) throw error;
      options.log("error", `elo-core 无法运行知识库，改用 Node 引擎：${messageOf(error)}`);
      return this.startNode(options);
    }
  }

  readonly shellServices: Required<Pick<ShellServicesHandler, "pluginHostCall" | "setBadge" | "pushPanelEvent">> = {
    pluginHostCall: async ({ pluginKey, method, params }, signal) => this.hostCall(pluginKey, method, params, signal),
    setBadge: async ({ scope, count }, signal) => {
      if (scope === CORE_KEY) await this.hostCall(PLUGIN_KEY, "badge.set", { count }, signal);
    },
    pushPanelEvent: async ({ pluginKey, event, payload }) => {
      if (pluginKey === CORE_KEY) this.active?.onPanelPost?.({ event, payload: payload ?? undefined });
    },
  };

  private async hostCall(pluginKey: string, method: string, params: unknown, signal: AbortSignal): Promise<PluginHostCallOutcome> {
    if (pluginKey !== PLUGIN_KEY || !this.active) return { ok: false, code: "unavailable", error: "知识库没有运行" };
    return this.active.executeHostCall(method, params, signal);
  }

  private async startCore(core: KnowledgeCore, options: StartPluginWorkerOptions): Promise<PluginWorkerHandle> {
    const signal = options.startupSignal ?? new AbortController().signal;
    const host = async (method: string, params: unknown): Promise<unknown> => {
      const outcome = await options.executeHostCall(method, params, signal);
      if (!outcome.ok) throw requestError(outcome.code, outcome.error);
      return outcome.value;
    };
    const config = async () => {
      const [settings, hosts] = await Promise.all([host("settings.get", {}), host("hosts.list", {})]);
      return { settings, hosts, utcOffsetMinutes: -new Date().getTimezoneOffset() };
    };
    await core.start();
    let redactKey = await host("secrets.get", { key: REDACT_KEY });
    if (!redactKey) {
      redactKey = randomBytes(32).toString("hex");
      await host("secrets.set", { key: REDACT_KEY, value: redactKey });
    }
    const values = await Promise.all(SAVED_KEYS.map((key) => host("storage.get", { key })));
    const saved = Object.fromEntries(SAVED_KEYS.flatMap((key, index) => values[index] === undefined ? [] : [[key, values[index]]]));
    signal.throwIfAborted();

    // elo-core calls back while it takes over, so this worker answers before the call returns.
    this.active = options;
    const release = async (): Promise<void> => {
      if (this.active !== options) return;
      await core.callCore("knowledge.app.release", {}, { timeoutMs: RELEASE_TIMEOUT_MS }).catch((error: unknown) => {
        options.log("warn", `elo-core 没有交还知识库：${messageOf(error)}`);
      });
      if (this.active === options) this.active = undefined;
    };
    try {
      await core.callCore("knowledge.app.attach", { app: { ...await config(), redactKey, saved } }, { timeoutMs: ATTACH_TIMEOUT_MS, signal });
    } catch (error) {
      await release();
      throw error;
    }

    let exit: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;
    let ended = false;
    /** Reports a dead `elo-core` once. PluginService then starts a worker again, on Node if need be. */
    const end = (error: unknown): void => {
      if (ended) return;
      ended = true;
      if (this.active === options) this.active = undefined;
      options.log("error", `elo-core 已停止：${messageOf(error)}`);
      exit?.(null, null);
    };
    const call = async (method: string, params: Record<string, unknown>, timeoutMs: number, label: string, abort?: AbortSignal): Promise<unknown> => {
      if (ended) throw requestError("unavailable", "插件后台程序已停止");
      await core.start().catch((error: unknown) => {
        end(error);
        throw requestError("unavailable", messageOf(error));
      });
      const app = await config();
      return core.callCore(method, { ...params, app }, { timeoutMs, ...(abort ? { signal: abort } : {}) })
        .catch((error: unknown) => { throw workerError(error, label); });
    };
    return {
      pid: undefined,
      async request(method, params, timeoutMs, label, abort) {
        if (method === WORKER_METHODS.canIdleExit) return NEVER_IDLE;
        const target = CORE_METHODS[method];
        if (!target) throw requestError("unknown_method", `unknown worker method ${method}`);
        const input = params as Record<string, unknown>;
        const answer = await call(target, input, timeoutMs, label, abort);
        if (method !== WORKER_METHODS.panelRequest) return answer;
        return hideSavedSecrets(input, answer, (id) =>
          call(target, { name: "knowledge.get", input: { id, redactSaved: true } }, timeoutMs, label, abort));
      },
      async dispose() {
        ended = true;
        await release();
      },
      kill() {
        ended = true;
        void release();
      },
      onExit(callback) { exit = callback; },
    };
  }
}

/**
 * The phone asks for saved entries without secrets, also those someone committed by hand. `elo-core`
 * masks what its rules know; the policy for whole lines lives in the app.
 */
async function hideSavedSecrets(request: Record<string, unknown>, answer: unknown, read: (id: string) => Promise<unknown>): Promise<unknown> {
  const input = (request.input ?? {}) as Record<string, unknown>;
  if (request.name === "knowledge.get" && input.redactSaved === true) {
    const result = answer as { entry: { body: string } };
    return { ...result, entry: { ...result.entry, body: redactSecretLines(result.entry.body) } };
  }
  if (request.name !== "search" || typeof input.includeDrafts !== "boolean") return answer;
  const result = answer as { knowledge: Array<{ id: string; snippet: string; isPending?: boolean }> };
  const knowledge = await Promise.all(result.knowledge.map(async (hit) => {
    if (hit.isPending) return { ...hit, snippet: redactSecretLines(hit.snippet) };
    // A line can be secret only because of the one above it, which the snippet may not show.
    const { entry } = await read(hit.id) as { entry: { body: string } };
    const clean = redactSecretLines(entry.body);
    return clean === entry.body ? hit : { ...hit, snippet: makeSnippet(clean, queryTerms(String(input.query ?? ""))) };
  }));
  return { ...result, knowledge };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The code the Node worker would have answered with. */
function workerError(error: unknown, label: string): Error {
  if (!(error instanceof CoreRpcError)) return requestError("action_failed", messageOf(error));
  if (error.code === "TIMEOUT") return requestError("timeout", `${label} timed out`);
  return requestError(workerErrorCode(error), error.message);
}

function workerErrorCode(error: CoreRpcError): PluginErrorCode {
  switch (error.code) {
    case "INVALID_ARGUMENT": return "invalid_params";
    case "FORBIDDEN": return "not_permitted";
    case "UNAVAILABLE": return "unavailable";
    case "CANCELLED": return "cancelled";
    // elo-core has no code for a model that answers too many requests; it marks the failure as worth repeating.
    case "INTERNAL": return error.retryable ? "rate_limited" : "action_failed";
    default: return "action_failed";
  }
}
