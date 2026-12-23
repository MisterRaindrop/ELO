/** A host as the plugin sees it: no address, user or credential. */
export interface PluginHostInfo {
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

export interface CompleteRequest {
  system: string;
  prompt: string;
  json?: boolean;
  maxOutputTokens?: number;
  purpose?: ModelPurpose;
}

/** What the worker can call on the Hub. Every method may reject with an Error whose message says why. */
export interface PluginHost<Settings extends Record<string, unknown> = Record<string, unknown>> {
  hosts: { list(): Promise<PluginHostInfo[]> };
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
  settings: { get(): Promise<Settings> };
  model: {
    complete(request: CompleteRequest, options?: { signal?: AbortSignal }): Promise<string>;
    /** Read-only status probe without invoking any model completion. */
    status(): Promise<ModelStatus>;
  };
  /** Read-only status of the local ELO MCP server (never exposes token or URL). */
  mcp: { status(): Promise<McpHostStatus> };
  notifications: { show(title: string, body?: string): Promise<void> };
  /** The number shown on the plugin entry in the left sidebar; 0 hides it. */
  badge: { set(count: number): Promise<void> };
  /**
   * Pushes an event to open plugin panels, which receive it with `moshi.plugin.on(event, ...)`.
   * At most 256 KiB per post and 200 posts per 10 s; nothing happens when no panel is open.
   */
  panels: { post(event: string, payload?: unknown): void };
  log(level: "info" | "warn" | "error", message: string): void;
}

export interface McpToolResult {
  text: string;
  isError?: boolean;
}

interface HostTransport {
  call(method: string, params?: unknown, signal?: AbortSignal): Promise<unknown>;
  post(event: string, payload?: unknown): void;
  log(level: "info" | "warn" | "error", message: string): void;
}

/** Maps the worker host API onto either IPC or the test transport. */
export function createPluginHost<Settings extends Record<string, unknown>>(transport: HostTransport): PluginHost<Settings> {
  const call = <T>(method: string, params?: unknown, signal?: AbortSignal): Promise<T> =>
    transport.call(method, params, signal) as Promise<T>;
  const nothing = (method: string, params: unknown): Promise<void> => call(method, params).then(() => undefined);
  const host: PluginHost<Settings> = {
    hosts: { list: () => call("hosts.list", {}) },
    remote: {
      list: (request) => call("remote.list", request),
      readFile: (request) => call("remote.readFile", request),
      readWrittenFile: (request) => call("remote.readWrittenFile", request),
    },
    agents: { listSessions: (request) => call("agents.listSessions", request ?? {}) },
    storage: {
      dataDir: () => call("storage.dataDir"),
      get: <T>(key: string) => call<T | null | undefined>("storage.get", { key }).then((value) => value ?? undefined),
      set: (key, value) => nothing("storage.set", { key, value }),
    },
    secrets: {
      get: (key) => call<string | null | undefined>("secrets.get", { key }).then((value) => value ?? undefined),
      set: (key, value) => nothing("secrets.set", { key, value }),
      delete: (key) => nothing("secrets.delete", { key }),
    },
    settings: { get: () => call("settings.get", {}) },
    model: {
      complete: (request, options) => call("model.complete", request, options?.signal),
      status: () => call("model.status"),
    },
    mcp: { status: () => call("mcp.status") },
    notifications: { show: (title, body) => nothing("notifications.show", body === undefined ? { title } : { title, body }) },
    badge: { set: (count) => nothing("badge.set", { count }) },
    panels: { post: (event, payload) => transport.post(event, payload) },
    log: (level, message) => transport.log(level, message),
  };
  return Object.freeze(host);
}
