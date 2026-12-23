// What the knowledge plugin's worker may ask of the Hub, and what the Hub asks of the worker.
// This file is the contract between the plugin mechanism (src/main/plugins, src/shared/plugins)
// and the knowledge plugin (plugins/knowledge). Both sides code against it; the RPC that carries
// these calls is the plugin mechanism's business. See DESIGN.md §8.1 and §8.2.
//
// Rules the Hub keeps for every call: the worker never holds ssh credentials (all remote access
// runs in the main process), remote paths are limited to the ones the manifest declares, and every
// parameter and result is validated.

/** A host as the plugin sees it: no address, user or credential. */
export interface PluginHost {
  hostId: string;
  name: string;
  kind: "local" | "ssh";
  /** The Hub has a live connection to it now. */
  connected: boolean;
  lastConnectedAt?: number;
}

export interface RemoteEntry {
  /** Absolute path on that host. */
  path: string;
  size: number;
  mtimeMs: number;
  /** Changes when the file is replaced; with size, tells an append from a rewrite. */
  inode?: number;
  kind: "file" | "dir";
}

export interface RemoteListRequest {
  hostId: string;
  /** May start with `~/`; must fall under a path the manifest declares. */
  path: string;
  recursive?: boolean;
  sinceMtimeMs?: number;
  limit?: number;
}

export interface RemoteReadRequest {
  hostId: string;
  path: string;
  /** Byte offset to start at; for pulling only what was appended since last time. */
  offset?: number;
  /** At most 8 MiB per call. */
  maxBytes?: number;
}

export interface RemoteReadResult {
  /** UTF-8 text of the bytes read (a cut multi-byte character at the end is left for the next call). */
  data: string;
  /** Bytes actually consumed; the next call starts at offset + bytesRead. */
  bytesRead: number;
  size: number;
  mtimeMs: number;
  inode?: number;
  eof: boolean;
}

export interface AgentSessionInfo {
  hostId: string;
  /** ELO's session (tmux or daemon) the agent runs in, when known. */
  moshiSessionId?: string;
  agent: "claude" | "codex";
  /** The agent's own session id, the transcript's name. */
  agentSessionId?: string;
  cwd?: string;
  title?: string;
  transcriptPath?: string;
  state?: string;
  updatedAt: number;
}

/** Stable error codes let the worker surface localized UI messages and decide when to retry. */
export function knowledgeError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

export type ModelPurpose = "summary" | "experience" | "skill" | "report";

export type ModelStatusReason =
  | "ready"
  | "missing_model"
  | "invalid_model"
  | "missing_base_url"
  | "invalid_base_url"
  | "missing_key"
  | "keychain_error"
  | "settings_error"
  | "cli_ready"
  | "cli_not_consented"
  | "cli_unavailable";

export interface ModelBudgetSnapshot {
  used: number;
  limit: number;
  remaining: number;
}

export interface ModelStatus {
  ready: boolean;
  mode: "api" | "cli" | "none";
  provider: string;
  model: string;
  reasonCode: ModelStatusReason;
  cliFallback?: {
    enabled: boolean;
    consented: boolean;
    provider?: "claude" | "codex";
    accountId?: string;
    accountLabel?: string;
    budgets?: Partial<Record<ModelPurpose, ModelBudgetSnapshot>>;
  };
}

export interface McpHostStatus {
  running: boolean;
  configured: boolean;
  mayWrite: boolean;
  scope: "read-only" | "read-write";
}

/**
 * One model call through the model configured in ELO under Settings → AI Provider Accounts → Plugin Models: DeepSeek
 * by default, or OpenAI, or another OpenAI-compatible API. Which model answers is the user's choice;
 * a call fails with a message saying what to set while the model name or API key is missing.
 */
export interface CompleteRequest {
  system: string;
  prompt: string;
  /**
   * Ask for a JSON object back: JSON mode where the server has it, otherwise asked for in the system
   * message, so a server without JSON mode may still add text around it; parse leniently.
   */
  json?: boolean;
  maxOutputTokens?: number;
  /** Semantic purpose for per-purpose budgeting and optional CLI fallback routing. */
  purpose?: ModelPurpose;
}

/** What the worker can call on the Hub. Every method may reject with an Error whose message says why. */
export interface KnowledgeHost {
  hosts: { list(): Promise<PluginHost[]> };
  remote: {
    list(request: RemoteListRequest): Promise<{ entries: RemoteEntry[]; truncated: boolean }>;
    readFile(request: RemoteReadRequest): Promise<RemoteReadResult>;
    /**
     * A file an agent wrote (Write/Edit/apply_patch) outside the declared paths, for keeping the
     * documents a session produced. The Hub reads that transcript itself and refuses any path the
     * agent did not write in it. Text only, at most 1 MiB.
     */
    readWrittenFile(request: { hostId: string; transcriptPath: string; path: string }): Promise<RemoteReadResult>;
  };
  agents: { listSessions(request: { hostId?: string; sinceMs?: number }): Promise<AgentSessionInfo[]> };
  storage: {
    /** The plugin's own directory for large data (raw layer, index, knowledge repo clone). */
    dataDir(): Promise<string>;
    get<T = unknown>(key: string): Promise<T | undefined>;
    set(key: string, value: unknown): Promise<void>;
  };
  secrets: {
    get(key: string): Promise<string | undefined>;
    set(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
  };
  settings: { get(): Promise<KnowledgeSettings> };
  model: {
    complete(request: CompleteRequest, options?: { signal?: AbortSignal }): Promise<string>;
    /** Read-only status probe without invoking any model completion. */
    status?(): Promise<ModelStatus>;
  };
  /** Read-only status of the local ELO MCP server (never exposes token or URL). */
  mcp?: { status(): Promise<McpHostStatus> };
  notifications: { show(title: string, body?: string): Promise<void> };
  /** The number shown on the knowledge entry in the left sidebar; 0 hides it. */
  badge: { set(count: number): Promise<void> };
  /**
   * Pushes an event to the open Wiki panel(s), which receive it with `moshi.plugin.on(event, ...)`.
   * At most 256 KiB per post and 200 posts per 10 s; nothing happens when no panel is open.
   * Optional so test doubles of the host need not provide it; the Hub's host always does.
   */
  panels?: { post(event: string, payload?: unknown): void };
  log(level: "info" | "warn" | "error", message: string): void;
}

export interface KnowledgeSettings {
  /** Host ids whose transcripts are collected; empty means none. */
  collectHosts: string[];
  /** Only transcripts changed in the last N days are collected; 0 means all. */
  collectSinceDays?: number;
  rawDiskCapGb: number;
  /** git URL of the knowledge repository; empty until the user sets it (no push before that). */
  knowledgeRemote: string;
  /** Also mask e-mail addresses and private IPs (off by default). */
  redactContacts: boolean;
  /** Words always masked / never masked, one per entry. */
  redactAlways: string[];
  redactNever: string[];
  /** When true, searches also include pending drafts (demoted, marked as unapproved, never pushed). */
  searchIncludePending?: boolean;
}

export const defaultKnowledgeSettings: KnowledgeSettings = {
  collectHosts: [],
  collectSinceDays: 0,
  rawDiskCapGb: 20,
  knowledgeRemote: "",
  redactContacts: true,
  redactAlways: [],
  redactNever: [],
  searchIncludePending: false,
};

/** A caller of an MCP tool, as the Hub tells the worker. */
export interface McpCallerInfo {
  label: string;
  scope: "local-full" | "kb-remote";
  hostId?: string;
  allowCrossHostRaw?: boolean;
  minRawAt?: number;
  macLabel?: string;
}

export interface McpToolResult {
  text: string;
  isError?: boolean;
}

export type McpToolHandler = (tool: string, args: Record<string, unknown>, caller: McpCallerInfo, signal?: AbortSignal) => Promise<McpToolResult>;

export const remoteKnowledgeWriteTools: ReadonlySet<string> = new Set(["kb_propose_entry", "kb_save_document"]);

/** A rolling allowance per trusted host and tool. */
export function createMcpWriteAllowance(limit = 30, now: () => number = Date.now): (hostId: string, tool: string) => boolean {
  const writes = new Map<string, number[]>();
  const hour = 3_600_000;
  let nextSweep = 0;
  return (hostId, tool) => {
    const time = now();
    const cutoff = time - hour;
    if (time >= nextSweep) {
      for (const [key, timestamps] of writes) {
        if (timestamps.every((at) => at <= cutoff)) writes.delete(key);
      }
      nextSweep = time + hour;
    }
    const key = JSON.stringify([hostId, tool]);
    const recent = (writes.get(key) ?? []).filter((at) => at > cutoff);
    if (recent.length >= limit) return false;
    recent.push(time);
    writes.set(key, recent);
    return true;
  };
}

/** What the Hub can call on the worker. */
export interface KnowledgeWorker {
  /** A command from the manifest (palette, panel button or schedule). */
  invokeCommand(commandId: string, args?: Record<string, unknown>): Promise<unknown>;
  /** One of the manifest's mcpTools. */
  callMcpTool: McpToolHandler;
  /** A request from the Wiki panel (`plugin.request`); answers are at most 1 MiB. */
  handlePanelRequest(name: string, input: unknown): Promise<unknown>;
}
