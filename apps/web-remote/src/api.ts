import type {
  ApprovalRequest,
  CommandResponse,
  GuestMessageSubmission,
  GuestPendingMessageResponse,
  GuestThreadResponse,
  HealthResponse,
  HostRecord,
  InboxActionInput,
  InboxResponse,
  PairResponse,
  RepositoryOverview,
  SavedSession,
  SecretRequestItem,
  ServerInfo,
  SessionRecord,
  SnapshotResponse,
  StreamState,
  ThemeMode,
  UsageResponse,
  WireEvent,
} from "./types";

export const SESSION_STORAGE_KEY = "elo-web-remote:session";
export const THEME_STORAGE_KEY = "elo-web-remote:theme";

export class EloApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "EloApiError";
    this.status = status;
    this.code = code;
  }
}

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "[::1]" || lower === "::1";
}

export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim();
  const candidate =
    trimmed ||
    (typeof window !== "undefined" && /^https?:\/\//i.test(window.location.origin)
      ? window.location.origin
      : "http://127.0.0.1:7420");

  let parsed: URL;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    parsed = new URL(candidate);
  } else {
    const probe = new URL(`https://${candidate}`);
    parsed = isLoopbackHostname(probe.hostname) ? new URL(`http://${candidate}`) : probe;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Server URL must use https:// (or http:// for loopback hosts only).");
  }
  if (parsed.protocol === "http:" && !isLoopbackHostname(parsed.hostname)) {
    throw new Error(
      "HTTPS is required for non-loopback gateways. Plain http:// is only allowed for localhost, 127.0.0.1, or [::1].",
    );
  }
  return parsed.origin;
}

export function createRequestId(prefix = "req"): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now().toString(36)}-${rand}`;
}

function clearLegacyLocalStorageSession(): void {
  try {
    window.localStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

export function loadSavedSession(): SavedSession | null {
  clearLegacyLocalStorageSession();
  try {
    const raw = window.sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedSession>;
    if (
      typeof parsed.serverUrl === "string" &&
      typeof parsed.token === "string" &&
      parsed.token.length > 0 &&
      typeof parsed.deviceId === "string"
    ) {
      const serverUrl = normalizeServerUrl(parsed.serverUrl);
      return {
        serverUrl,
        token: parsed.token,
        deviceId: parsed.deviceId,
        deviceName: parsed.deviceName || "ELO Web Remote",
        protocol: typeof parsed.protocol === "number" ? parsed.protocol : 1,
        expiresAt: typeof parsed.expiresAt === "number" ? parsed.expiresAt : 0,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function saveSession(session: SavedSession): void {
  clearLegacyLocalStorageSession();
  try {
    window.sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
  } catch {
    // Ignore storage quota errors in private browsing modes.
  }
}

export function clearSavedSession(): void {
  clearLegacyLocalStorageSession();
  try {
    window.sessionStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}

export function loadSavedTheme(): ThemeMode {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "light" || saved === "dark") {
      return saved;
    }
  } catch {
    // Ignore storage errors.
  }
  return "dark";
}

export function saveTheme(theme: ThemeMode): void {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage errors.
  }
}

export function extractPairQueryParam(search: string): { code: string; server?: string } | null {
  const params = new URLSearchParams(search);
  const code = params.get("pair") ?? params.get("code");
  if (!code || !code.trim()) {
    return null;
  }
  const server = params.get("server") ?? params.get("url") ?? undefined;
  return {
    code: code.trim(),
    server: server?.trim() || undefined,
  };
}

export function extractGuestTokenFromPathname(pathname: string): string | null {
  const match = /^\/guest\/([^/?#]+)\/?$/u.exec(pathname);
  if (!match) return null;
  try {
    const decoded = decodeURIComponent(match[1]).trim();
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

export async function fetchGuestThread(
  baseUrl: string,
  token: string,
  signal?: AbortSignal,
): Promise<GuestThreadResponse> {
  const normalizedBase = baseUrl.trim() ? normalizeServerUrl(baseUrl) : "";
  const response = await fetch(`${normalizedBase}/v1/guest/${encodeURIComponent(token)}/thread`, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal,
  });
  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try {
      const body = (await response.json()) as { error?: string };
      if (typeof body.error === "string" && body.error.length > 0) {
        message = body.error;
      }
    } catch {
      // Non-JSON error body
    }
    throw new EloApiError(message, response.status);
  }
  return (await response.json()) as GuestThreadResponse;
}

export async function submitGuestMessage(
  baseUrl: string,
  token: string,
  input: GuestMessageSubmission,
): Promise<GuestPendingMessageResponse> {
  const normalizedBase = baseUrl.trim() ? normalizeServerUrl(baseUrl) : "";
  const response = await fetch(`${normalizedBase}/v1/guest/${encodeURIComponent(token)}/message`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      ...(input.authorName?.trim() ? { authorName: input.authorName.trim() } : {}),
      text: input.text,
      attachments: input.attachments ?? [],
    }),
  });
  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try {
      const body = (await response.json()) as { error?: string };
      if (typeof body.error === "string" && body.error.length > 0) {
        message = body.error;
      }
    } catch {
      // Non-JSON error body
    }
    throw new EloApiError(message, response.status);
  }
  return (await response.json()) as GuestPendingMessageResponse;
}

export function stripPairQueryParams(): void {
  if (typeof window === "undefined" || !window.history?.replaceState) {
    return;
  }
  const url = new URL(window.location.href);
  let changed = false;
  for (const key of ["pair", "code", "server", "url"]) {
    if (url.searchParams.has(key)) {
      url.searchParams.delete(key);
      changed = true;
    }
  }
  if (changed) {
    const clean = `${url.pathname}${url.search}${url.hash}`;
    window.history.replaceState(null, "", clean);
  }
}

export interface CheckpointRecord {
  id: string;
  sessionId: string;
  hostId: string;
  directory: string;
  repositoryRoot: string;
  label: string;
  createdAt: number;
  treeHash: string;
  branch: string;
  summary: string;
}

export interface CheckpointListInput {
  sessionId: string;
  hostId?: string;
  directory?: string;
}

export interface CheckpointListResponse {
  checkpoints: CheckpointRecord[];
}

export interface CheckpointCreateInput {
  hostId: string;
  directory: string;
  sessionId: string;
  label?: string;
}

export interface CheckpointCreateResponse {
  checkpoint: CheckpointRecord;
}

export interface CheckpointDiffResult {
  checkpoint: CheckpointRecord;
  filesChanged: number;
  insertions: number;
  deletions: number;
  diff: string;
  truncated: boolean;
}

export interface CheckpointRestoreResult {
  restored: CheckpointRecord;
  safetyBackup: CheckpointRecord;
}

export interface EventSubscriptionOptions {
  onEvent: (event: WireEvent) => void;
  onStateChange?: (state: StreamState) => void;
  onUnauthorized?: () => void;
  onError?: (error: Error) => void;
}

export class EloRemoteClient {
  readonly baseUrl: string;
  private token: string | null;

  constructor(serverUrl: string, token?: string | null) {
    this.baseUrl = normalizeServerUrl(serverUrl);
    this.token = token ?? null;
  }

  setToken(token: string | null): void {
    this.token = token;
  }

  getToken(): string | null {
    return this.token;
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      ...extra,
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    return headers;
  }

  private async requestJson<T>(
    path: string,
    init: RequestInit = {},
    authenticated = true,
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.headers as Record<string, string> | undefined),
    };
    if (authenticated) {
      if (!this.token) {
        throw new EloApiError("Not paired with a server", 401);
      }
      headers.Authorization = `Bearer ${this.token}`;
    }

    const response = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers,
    });

    if (!response.ok) {
      let message = `Request failed (${response.status})`;
      let code: string | undefined;
      try {
        const body = (await response.json()) as { error?: string; code?: string };
        if (typeof body.error === "string" && body.error.length > 0) {
          message = body.error;
        }
        if (typeof body.code === "string") {
          code = body.code;
        }
      } catch {
        // Non-JSON error body
      }
      throw new EloApiError(message, response.status, code);
    }

    return (await response.json()) as T;
  }

  async getHealth(signal?: AbortSignal): Promise<HealthResponse> {
    return this.requestJson<HealthResponse>("/v1/health", { method: "GET", signal }, false);
  }

  async pair(code: string, name = "ELO Web Remote"): Promise<PairResponse> {
    const response = await this.requestJson<PairResponse>(
      "/v1/pair",
      {
        method: "POST",
        body: JSON.stringify({ code: code.trim(), name: name.trim() || "ELO Web Remote" }),
      },
      false,
    );
    this.token = response.token;
    return response;
  }

  async getSnapshot(etag?: string): Promise<{ snapshot: SnapshotResponse | null; etag: string | null }> {
    const headers = this.authHeaders({
      Accept: "application/json",
      ...(etag ? { "If-None-Match": etag } : {}),
    });
    const response = await fetch(`${this.baseUrl}/v1/snapshot`, {
      method: "GET",
      headers,
    });
    if (response.status === 304) {
      return { snapshot: null, etag: response.headers.get("etag") ?? etag ?? null };
    }
    if (!response.ok) {
      let message = `Snapshot failed (${response.status})`;
      try {
        const body = (await response.json()) as { error?: string };
        if (body.error) message = body.error;
      } catch {
        // ignore
      }
      throw new EloApiError(message, response.status);
    }
    const snapshot = (await response.json()) as SnapshotResponse;
    return { snapshot, etag: response.headers.get("etag") };
  }

  async command<T = unknown>(
    command: string,
    input: Record<string, unknown> = {},
    requestId?: string,
    options?: { signal?: AbortSignal; resultOnly?: boolean },
  ): Promise<CommandResponse<T>> {
    return this.requestJson<CommandResponse<T>>(
      "/v1/command",
      {
        method: "POST",
        signal: options?.signal,
        body: JSON.stringify({
          command,
          input,
          resultOnly: options?.resultOnly,
          requestId: requestId ?? createRequestId(command.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 16)),
        }),
      },
      true,
    );
  }

  async endpoint<T = unknown>(path: string, input: Record<string, unknown>): Promise<T> {
    return this.requestJson<T>(
      path,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
      true,
    );
  }

  getServerInfo(signal?: AbortSignal): Promise<CommandResponse<ServerInfo>> {
    return this.command<ServerInfo>("mobile:server-info", {}, undefined, { signal, resultOnly: true });
  }

  getHosts(signal?: AbortSignal): Promise<CommandResponse<HostRecord[]>> {
    return this.command<HostRecord[]>("mobile:hosts", {}, undefined, { signal, resultOnly: true });
  }

  getSessions(signal?: AbortSignal): Promise<CommandResponse<SessionRecord[]>> {
    return this.command<SessionRecord[]>("mobile:sessions", {}, undefined, { signal, resultOnly: true });
  }

  getWorktrees(input: {
    hostId?: string;
    repository?: string;
    directories?: string[];
    shownWorktrees?: string[];
  } = {}, signal?: AbortSignal): Promise<CommandResponse<RepositoryOverview[]>> {
    return this.command<RepositoryOverview[]>("mobile:worktrees", input, undefined, { signal, resultOnly: true });
  }

  getUsage(input: { fromDay?: string; throughDay?: string; providers?: string[] } = {}, signal?: AbortSignal): Promise<
    CommandResponse<UsageResponse>
  > {
    return this.command<UsageResponse>("mobile:usage", input, undefined, { signal, resultOnly: true });
  }

  getInbox(signal?: AbortSignal): Promise<CommandResponse<InboxResponse>> {
    return this.command<InboxResponse>("mobile:inbox", {}, undefined, { signal, resultOnly: true });
  }

  inboxAction(input: InboxActionInput): Promise<CommandResponse<InboxResponse>> {
    return this.command<InboxResponse>("mobile:inbox-action", input as unknown as Record<string, unknown>);
  }

  getApprovals(signal?: AbortSignal): Promise<CommandResponse<ApprovalRequest[]>> {
    return this.command<ApprovalRequest[]>("mobile:approvals", {}, undefined, { signal, resultOnly: true });
  }

  resolveApproval(id: string, allowed: boolean): Promise<CommandResponse<{ resolved: boolean }>> {
    return this.command<{ resolved: boolean }>("mobile:approval-resolve", { id, allowed });
  }

  getSecretRequests(signal?: AbortSignal): Promise<CommandResponse<SecretRequestItem[]>> {
    return this.command<SecretRequestItem[]>("mobile:secret-requests", {}, undefined, { signal, resultOnly: true });
  }

  submitSecret(id: string, value: string): Promise<CommandResponse<{ resolved: boolean }>> {
    return this.command<{ resolved: boolean }>("mobile:secret-submit", { id, value });
  }

  cancelSecret(id: string, reason = "Declined by user."): Promise<CommandResponse<{ resolved: boolean }>> {
    return this.command<{ resolved: boolean }>("mobile:secret-cancel", { id, reason });
  }

  getBotSnapshot(): Promise<CommandResponse<Record<string, unknown>>> {
    return this.command<Record<string, unknown>>("mobile:bot-snapshot", {});
  }

  getBotMessages(conversationId: string, limit = 50): Promise<CommandResponse<Array<Record<string, unknown>>>> {
    return this.command<Array<Record<string, unknown>>>("mobile:bot-messages", {
      conversationId,
      limit,
    });
  }

  sendBotMessage(
    conversationId: string,
    text: string,
    clientMessageId = createRequestId("msg"),
  ): Promise<CommandResponse<Record<string, unknown>>> {
    return this.command<Record<string, unknown>>("mobile:bot-send", {
      conversationId,
      text,
      clientMessageId,
    });
  }

  getSessionChat(sessionId: string): Promise<CommandResponse<Record<string, unknown>>> {
    return this.command<Record<string, unknown>>("mobile:session-chat", { sessionId });
  }

  sendSessionChat(sessionId: string, text: string): Promise<CommandResponse<Record<string, unknown>>> {
    return this.command<Record<string, unknown>>("mobile:session-chat-send", {
      sessionId,
      text,
    });
  }

  captureTmuxHistory(sessionId: string, lines = 200): Promise<CommandResponse<unknown>> {
    return this.command<unknown>("tmux:capture-history", {
      sessionId,
      lines,
    });
  }

  readGitDiff(input: {
    hostId: string;
    directory: string;
    path?: string;
    staged?: boolean;
  }): Promise<CommandResponse<unknown>> {
    return this.command<unknown>("remote-git-diff:read", input);
  }

  checkpointList(input: CheckpointListInput): Promise<CommandResponse<CheckpointListResponse>> {
    const payload: Record<string, unknown> = {
      sessionId: input.sessionId,
    };
    if (input.hostId) {
      payload.hostId = input.hostId;
    }
    if (input.directory) {
      payload.directory = input.directory;
    }
    return this.command<CheckpointListResponse>("mobile:checkpoint-list", payload);
  }

  checkpointCreate(
    input: CheckpointCreateInput,
  ): Promise<CommandResponse<CheckpointCreateResponse>> {
    return this.command<CheckpointCreateResponse>("mobile:checkpoint-create", {
      hostId: input.hostId,
      directory: input.directory,
      sessionId: input.sessionId,
      label: (input.label ?? "").trim(),
    });
  }

  checkpointDiff(checkpointId: string): Promise<CommandResponse<CheckpointDiffResult>> {
    return this.command<CheckpointDiffResult>("mobile:checkpoint-diff", { checkpointId });
  }

  checkpointRestore(checkpointId: string): Promise<CommandResponse<CheckpointRestoreResult>> {
    return this.command<CheckpointRestoreResult>("mobile:checkpoint-restore", { checkpointId });
  }

  terminalScreen(connectionID: string): Promise<Record<string, unknown>> {
    return this.endpoint<Record<string, unknown>>("/v1/terminal/screen", { connectionID });
  }

  terminalWrite(connectionID: string, data: string): Promise<Record<string, unknown>> {
    return this.endpoint<Record<string, unknown>>("/v1/terminal/write", {
      connectionID,
      data,
      requestId: createRequestId("termw"),
    });
  }

  /**
   * Opens a resilient NDJSON stream to GET /v1/events with Last-Event-ID cursor
   * resumption and exponential backoff on transient failures.
   */
  subscribeEvents(options: EventSubscriptionOptions): () => void {
    let closed = false;
    let lastEventId: number | null = null;
    let attempt = 0;
    let controller: AbortController | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const scheduleReconnect = () => {
      if (closed) return;
      attempt += 1;
      options.onStateChange?.("reconnecting");
      const delayMs = Math.min(30_000, 1_000 * 2 ** Math.min(attempt - 1, 5));
      reconnectTimer = setTimeout(() => {
        if (!closed) {
          void connect();
        }
      }, delayMs);
    };

    const connect = async () => {
      if (closed || !this.token) {
        options.onStateChange?.("offline");
        return;
      }
      controller = new AbortController();
      options.onStateChange?.(attempt === 0 ? "connecting" : "reconnecting");

      try {
        const headers: Record<string, string> = {
          Accept: "application/x-ndjson",
          Authorization: `Bearer ${this.token}`,
        };
        if (lastEventId !== null) {
          headers["Last-Event-ID"] = String(lastEventId);
        }

        const response = await fetch(`${this.baseUrl}/v1/events`, {
          method: "GET",
          headers,
          signal: controller.signal,
        });

        if (closed) return;
        if (response.status === 401 || response.status === 403) {
          options.onStateChange?.("offline");
          options.onUnauthorized?.();
          return;
        }

        if (response.status === 409) {
          // Cursor gap: reset cursor and reconnect cleanly.
          lastEventId = null;
          scheduleReconnect();
          return;
        }

        if (!response.ok || !response.body) {
          throw new EloApiError(`Event stream failed (${response.status})`, response.status);
        }

        attempt = 0;
        options.onStateChange?.("live");

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        while (!closed) {
          const { done, value } = await reader.read();
          if (closed || done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line) continue;
            try {
              const parsed = JSON.parse(line) as WireEvent;
              if (typeof parsed.id === "number") {
                lastEventId = parsed.id;
              }
              options.onEvent(parsed);
            } catch {
              // Ignore malformed partial frame
            }
          }
        }

        if (!closed) {
          scheduleReconnect();
        }
      } catch (err) {
        if (closed || (err instanceof DOMException && err.name === "AbortError")) {
          return;
        }
        options.onError?.(err instanceof Error ? err : new Error(String(err)));
        scheduleReconnect();
      }
    };

    void connect();

    return () => {
      closed = true;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
      }
      controller?.abort();
      options.onStateChange?.("offline");
    };
  }
}
