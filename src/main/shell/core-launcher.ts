import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import type { PluginHostCallOutcome } from "../../shared/plugins/plugin-protocol";

export const ELO_CORE_PROTOCOL_VERSION = 1;
export const SHELL_SERVICES_VERSION = 1;
export const CORE_RETIRING_MESSAGE = "ERETIRING";
export const CORE_UI_OFFLINE_MESSAGE = "ui_offline";
export const MAX_NDJSON_FRAME_BYTES = 8 * 1024 * 1024;
export const MAX_IN_FLIGHT_RPC = 32;
export const DEFAULT_RPC_TIMEOUT_MS = 30_000;
export const MAX_RPC_TIMEOUT_MS = 0xffffffff;
const MAX_NODE_TIMER_MS = 0x7fffffff;
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000;

export type CoreErrorCode =
  | "INVALID_ARGUMENT"
  | "NOT_FOUND"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "CONFLICT"
  | "TIMEOUT"
  | "UNAVAILABLE"
  | "CANCELLED"
  | "IO_ERROR"
  | "DATABASE_ERROR"
  | "PROTOCOL_ERROR"
  | "INTERNAL";

export interface CoreError {
  code: CoreErrorCode;
  message: string;
  retryable: boolean;
}

export class CoreRpcError extends Error {
  readonly code: CoreErrorCode;
  readonly retryable: boolean;

  constructor(code: CoreErrorCode, message: string, retryable = false) {
    super(message);
    this.name = "CoreRpcError";
    this.code = code;
    this.retryable = retryable;
  }

  toCoreError(): CoreError {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
    };
  }

  static fromCoreError(error: CoreError): CoreRpcError {
    return new CoreRpcError(error.code, error.message, Boolean(error.retryable));
  }
}

export function isRetiringError(error: unknown): boolean {
  if (error instanceof CoreRpcError) {
    return error.code === "UNAVAILABLE" && error.message === CORE_RETIRING_MESSAGE;
  }
  if (error && typeof error === "object") {
    const candidate = error as Partial<CoreError>;
    return candidate.code === "UNAVAILABLE" && candidate.message === CORE_RETIRING_MESSAGE;
  }
  return false;
}

export type WindowCapability = "main-window" | "code-popout" | "cli" | "mobile" | "plugin-guest";

export interface CoreHandshakeRequest {
  protocolVersion: number;
  clientName: string;
  clientVersion: string;
  windowCapability: WindowCapability;
}

export interface CoreHandshakeResponse {
  protocolVersion: number;
  coreVersion: string;
  instanceId: string;
  pid: number;
  capabilities: string[];
}

export interface RpcRequest {
  id: string;
  method: string;
  params: unknown;
  timeoutMs?: number;
}

export interface RpcResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: CoreError;
}

export type HandshakeFrame =
  | {
      type: "hello";
      payload: {
        bearerToken: string;
        request: CoreHandshakeRequest;
        shellServicesVersion?: number;
      };
    }
  | { type: "welcome"; payload: CoreHandshakeResponse }
  | { type: "rejected"; payload: CoreError };

export type RpcFrame =
  | { type: "request"; payload: RpcRequest }
  | { type: "response"; payload: RpcResponse }
  | { type: "cancel"; payload: { id: string } };

export interface CoreEndpointPaths {
  runtimeDir: string;
  socketPath: string;
  tokenPath: string;
  lockPath: string;
}

/**
 * Normalizes a Windows path for named-pipe SHA-256 identity hashing so that
 * extended-length prefixes (`\\?\UNC\...` -> `\\...`, `\\?\...` -> `...`) and
 * forward slashes produce the exact same identity as Rust's `endpoint.rs`.
 */
export function normalizeWindowsPipeIdentityPath(targetPath: string): string {
  const backslashed = targetPath.replace(/\//gu, "\\");
  if (/^\\\\\?\\unc\\/iu.test(backslashed)) {
    return `\\\\${backslashed.slice(8)}`.toLowerCase();
  }
  if (backslashed.startsWith("\\\\?\\")) {
    return backslashed.slice(4).toLowerCase();
  }
  return backslashed.toLowerCase();
}

/**
 * Resolves default CLI arguments for spawning `elo-core`.
 * Passes `["--profile-dir", profileDir]` whenever `profileDir` is explicitly supplied
 * or can be derived from a `<profileDir>/core-runtime` path; falls back to
 * `["--runtime-dir", runtimeDir]` only when `runtimeDir` is a custom non-standard path.
 */
export function resolveDefaultCoreSpawnArgs(options: {
  runtimeDir: string;
  profileDir?: string;
  binaryArgs?: string[];
}): string[] {
  if (options.binaryArgs !== undefined) {
    return [...options.binaryArgs];
  }
  const explicitProfileDir = options.profileDir?.trim();
  if (explicitProfileDir) {
    return ["--profile-dir", explicitProfileDir];
  }
  const trimmedRuntime = options.runtimeDir.replace(/[\\/]+$/u, "");
  const match = /^(.*)[\\/](core-runtime)$/u.exec(trimmedRuntime);
  if (match && match[1]) {
    return ["--profile-dir", match[1]];
  }
  return ["--runtime-dir", options.runtimeDir];
}

/**
 * Clamps and ceils an outbound RPC timeout into Rust's valid positive `u32` millisecond range `[1, 0xffffffff]`.
 */
export function normalizeOutboundRpcTimeoutMs(timeoutMs: number): number {
  if (Number.isNaN(timeoutMs)) {
    throw new CoreRpcError("INVALID_ARGUMENT", "timeoutMs must be a finite number");
  }
  if (timeoutMs <= 0) {
    throw new CoreRpcError("TIMEOUT", "timeout", true);
  }
  if (!Number.isFinite(timeoutMs)) {
    return MAX_RPC_TIMEOUT_MS;
  }
  return Math.min(Math.max(1, Math.ceil(timeoutMs)), MAX_RPC_TIMEOUT_MS);
}

/**
 * Derive profile-scoped IPC endpoint paths matching `crates/elo-core-runtime/src/endpoint.rs`.
 */
export function deriveCoreEndpointPaths(
  runtimeDir: string,
  options: {
    protocolVersion?: number;
    platform?: NodeJS.Platform;
    uid?: number;
    canonicalize?: boolean;
  } = {},
): CoreEndpointPaths {
  const protocolVersion = options.protocolVersion ?? ELO_CORE_PROTOCOL_VERSION;
  const platform = options.platform ?? process.platform;
  const canonical = options.canonicalize ? safeRealpath(runtimeDir) : runtimeDir;
  const stem = `elo-core-v${protocolVersion}`;

  let socketPath: string;
  if (platform === "win32") {
    const identity = normalizeWindowsPipeIdentityPath(canonical);
    const digest = createHash("sha256").update(identity, "utf8").digest("hex").slice(0, 32);
    socketPath = `\\\\.\\pipe\\${stem}-${digest}`;
  } else {
    const defaultPath = join(canonical, `${stem}.sock`);
    // Darwin sun_path limit is 104 bytes including NUL terminator.
    if (Buffer.byteLength(defaultPath, "utf8") < 104) {
      socketPath = defaultPath;
    } else {
      const uid = options.uid ?? (typeof process.geteuid === "function" ? process.geteuid() : 0);
      const digest = createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 32);
      socketPath = join(`/tmp/elo-${uid}-${digest}`, `${stem}.sock`);
    }
  }

  return {
    runtimeDir: canonical,
    socketPath,
    tokenPath: join(canonical, `${stem}.token`),
    lockPath: join(canonical, `${stem}.lock`),
  };
}

function safeRealpath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return targetPath;
  }
}

export function verifyUnixSocketSecurity(
  socketPath: string,
  expectedUid: number = typeof process.geteuid === "function" ? process.geteuid() : 0,
): void {
  const stat = lstatSync(socketPath);
  if (!stat.isSocket()) {
    throw new CoreRpcError("IO_ERROR", `expected a Unix socket at ${socketPath}`);
  }
  if (stat.uid !== expectedUid) {
    throw new CoreRpcError("FORBIDDEN", `Unix socket ${socketPath} is not owned by current user`);
  }
  if ((stat.mode & 0o7777) !== 0o600) {
    throw new CoreRpcError("FORBIDDEN", `expected 0600 permissions on Unix socket ${socketPath}`);
  }
}

export function readPrivateBearerToken(
  tokenPath: string,
  options: { platform?: NodeJS.Platform; expectedUid?: number } = {},
): string {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    const expectedUid = options.expectedUid ?? (typeof process.geteuid === "function" ? process.geteuid() : 0);
    const stat = lstatSync(tokenPath);
    if (!stat.isFile() || stat.uid !== expectedUid || (stat.mode & 0o7777) !== 0o600) {
      throw new CoreRpcError("FORBIDDEN", `expected 0600 regular token file owned by current user: ${tokenPath}`);
    }
  }
  const raw = readFileSync(tokenPath, "utf8").replace(/\r?\n$/u, "");
  if (!/^[a-f0-9]{64}$/iu.test(raw)) {
    throw new CoreRpcError("PROTOCOL_ERROR", "invalid core bearer token format");
  }
  return raw;
}

export interface ShellOpenExternalParams {
  url: string;
}

export interface ShellOpenDialogParams {
  title?: string;
  defaultPath?: string;
  buttonLabel?: string;
  filters?: Array<{ name: string; extensions: string[] }>;
  properties?: Array<
    "openFile" | "openDirectory" | "multiSelections" | "showHiddenFiles" | "createDirectory"
  >;
}

export interface ShellOpenDialogResult {
  canceled: boolean;
  filePaths: string[];
}

export interface ShellClipboardReadParams {
  format?: "text" | "image";
}

export interface ShellClipboardReadResult {
  text?: string;
  imageDataUrl?: string | null;
}

export interface ShellClipboardWriteParams {
  text?: string;
  imageDataUrl?: string;
}

export interface ShellNotifyParams {
  title: string;
  body?: string | null;
}

export interface ShellSetBadgeParams {
  scope: string;
  count: number;
}

export interface ShellPushPanelEventParams {
  pluginKey: string;
  event: string;
  payload: unknown;
}

export interface ShellPluginHostCallParams {
  pluginKey: string;
  method: string;
  params: unknown;
}

export interface ShellBrowserRequestParams {
  action: string;
  params?: unknown;
}

/**
 * Reverse-RPC callbacks implemented by the thin Electron UI shell (`WindowShell` + `WebHostFacade`).
 */
export interface ShellServicesHandler {
  openExternal(params: ShellOpenExternalParams, signal: AbortSignal): Promise<void>;
  showOpenDialog(params: ShellOpenDialogParams, signal: AbortSignal): Promise<ShellOpenDialogResult>;
  clipboardRead(params: ShellClipboardReadParams, signal: AbortSignal): Promise<ShellClipboardReadResult>;
  clipboardWrite(params: ShellClipboardWriteParams, signal: AbortSignal): Promise<void>;
  notify(params: ShellNotifyParams, signal: AbortSignal): Promise<void>;
  browserRequest(params: ShellBrowserRequestParams, signal: AbortSignal): Promise<unknown>;
  setBadge?(params: ShellSetBadgeParams, signal: AbortSignal): Promise<void>;
  pushPanelEvent?(params: ShellPushPanelEventParams, signal: AbortSignal): Promise<void>;
  /** A built-in plugin that runs in the core calls the app; the answer carries its own failure. */
  pluginHostCall?(params: ShellPluginHostCallParams, signal: AbortSignal): Promise<PluginHostCallOutcome>;
}

export interface ShellResponderLease {
  readonly ownerId: string;
  release(): void;
}

/**
 * Enforces the single-responder invariant for reverse ShellServices RPCs.
 */
export class ShellServicesRegistry {
  private activeOwnerId: string | null = null;

  get currentOwnerId(): string | null {
    return this.activeOwnerId;
  }

  register(ownerId: string): ShellResponderLease {
    if (!ownerId.trim()) {
      throw new CoreRpcError("INVALID_ARGUMENT", "responder ownerId must be non-empty");
    }
    if (this.activeOwnerId !== null) {
      throw new CoreRpcError("CONFLICT", "a ShellServices responder is already registered", true);
    }
    this.activeOwnerId = ownerId;
    let released = false;
    return {
      ownerId,
      release: () => {
        if (released) return;
        released = true;
        if (this.activeOwnerId === ownerId) {
          this.activeOwnerId = null;
        }
      },
    };
  }
}

export class ShellServicesDispatcher {
  private readonly activeRequests = new Map<string, { controller: AbortController; cancelled: boolean }>();
  private readonly maxInFlight: number;
  private readonly defaultTimeoutMs: number;
  private onIdleListener?: () => void;

  constructor(
    private readonly handler: ShellServicesHandler,
    options: { maxInFlight?: number; defaultTimeoutMs?: number; onIdle?: () => void } = {},
  ) {
    this.maxInFlight = options.maxInFlight ?? MAX_IN_FLIGHT_RPC;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this.onIdleListener = options.onIdle;
  }

  get inFlightCount(): number {
    return this.activeRequests.size;
  }

  setOnIdle(listener: (() => void) | undefined): void {
    this.onIdleListener = listener;
  }

  cancel(requestId: string): boolean {
    const entry = this.activeRequests.get(requestId);
    if (!entry) return false;
    entry.cancelled = true;
    entry.controller.abort(new CoreRpcError("CANCELLED", "request cancelled by peer"));
    return true;
  }

  cancelAll(): void {
    for (const entry of this.activeRequests.values()) {
      entry.cancelled = true;
      entry.controller.abort(new CoreRpcError("CANCELLED", "connection closed"));
    }
    this.activeRequests.clear();
  }

  async dispatch(request: RpcRequest): Promise<RpcResponse | null> {
    if (!request.id || request.id.length > 128) {
      return errorResponse(request.id || "", new CoreRpcError("INVALID_ARGUMENT", "invalid RPC request id"));
    }
    if (this.activeRequests.has(request.id)) {
      return errorResponse(request.id, new CoreRpcError("CONFLICT", `duplicate in-flight RPC id: ${request.id}`));
    }
    if (this.activeRequests.size >= this.maxInFlight) {
      return errorResponse(request.id, new CoreRpcError("UNAVAILABLE", "shell responder is at capacity", true));
    }

    const timeoutMs = request.timeoutMs ?? this.defaultTimeoutMs;
    if (timeoutMs <= 0) {
      return errorResponse(request.id, new CoreRpcError("TIMEOUT", "timeout", true));
    }

    const controller = new AbortController();
    const state = { controller, cancelled: false };
    this.activeRequests.set(request.id, state);

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new CoreRpcError("TIMEOUT", "timeout", true));
    }, timeoutMs);

    try {
      const value = await this.invokeMethod(request.method, request.params, controller.signal);
      if (state.cancelled) {
        return null;
      }
      if (timedOut) {
        return errorResponse(request.id, new CoreRpcError("TIMEOUT", "timeout", true));
      }
      return {
        id: request.id,
        ok: true,
        result: value === undefined ? null : value,
      };
    } catch (error) {
      if (state.cancelled) {
        return null;
      }
      if (timedOut) {
        return errorResponse(request.id, new CoreRpcError("TIMEOUT", "timeout", true));
      }
      if (error instanceof CoreRpcError) {
        return errorResponse(request.id, error);
      }
      const message = error instanceof Error ? error.message : String(error);
      return errorResponse(request.id, new CoreRpcError("INTERNAL", message));
    } finally {
      clearTimeout(timer);
      this.activeRequests.delete(request.id);
      if (this.activeRequests.size === 0) {
        this.onIdleListener?.();
      }
    }
  }

  private async invokeMethod(method: string, rawParams: unknown, signal: AbortSignal): Promise<unknown> {
    const params = asObject(rawParams);
    switch (method) {
      case "shell.openExternal": {
        const url = requireString(params, "url");
        await this.handler.openExternal({ url }, signal);
        return null;
      }
      case "shell.showOpenDialog": {
        return await this.handler.showOpenDialog(params as ShellOpenDialogParams, signal);
      }
      case "shell.clipboardRead": {
        const format = params.format === "image" ? "image" : "text";
        return await this.handler.clipboardRead({ format }, signal);
      }
      case "shell.clipboardWrite": {
        const text = typeof params.text === "string" ? params.text : undefined;
        const imageDataUrl = typeof params.imageDataUrl === "string" ? params.imageDataUrl : undefined;
        if (text === undefined && imageDataUrl === undefined) {
          throw new CoreRpcError("INVALID_ARGUMENT", "clipboardWrite requires text or imageDataUrl");
        }
        await this.handler.clipboardWrite({ text, imageDataUrl }, signal);
        return null;
      }
      case "shell.notify":
      case "shell-services.v1.show-notification": {
        const title = requireString(params, "title");
        const body = typeof params.body === "string" ? params.body : params.body === null ? null : undefined;
        await this.handler.notify({ title, body }, signal);
        return null;
      }
      case "shell.setBadge":
      case "shell-services.v1.set-badge": {
        if (!this.handler.setBadge) {
          throw new CoreRpcError("NOT_FOUND", `shell method not implemented: ${method}`);
        }
        const scope = requireString(params, "scope");
        const count = typeof params.count === "number" && Number.isFinite(params.count) ? params.count : 0;
        await this.handler.setBadge({ scope, count }, signal);
        return null;
      }
      case "shell.pushPanelEvent":
      case "shell-services.v1.push-panel-event": {
        if (!this.handler.pushPanelEvent) {
          throw new CoreRpcError("NOT_FOUND", `shell method not implemented: ${method}`);
        }
        const pluginKey = requireString(params, "pluginKey");
        const event = requireString(params, "event");
        await this.handler.pushPanelEvent({ pluginKey, event, payload: params.payload }, signal);
        return null;
      }
      case "shell-services.v1.plugin-host-call": {
        if (!this.handler.pluginHostCall) {
          throw new CoreRpcError("NOT_FOUND", `shell method not implemented: ${method}`);
        }
        const pluginKey = requireString(params, "pluginKey");
        return await this.handler.pluginHostCall({ pluginKey, method: requireString(params, "method"), params: params.params }, signal);
      }
      case "shell.browserRequest":
      case "shell-services.v1.request-ui-browser-action": {
        const action = requireString(params, "action");
        return await this.handler.browserRequest({ action, params: params.params }, signal);
      }
      default:
        throw new CoreRpcError("NOT_FOUND", `unknown ShellServices method: ${method}`);
    }
  }
}

function asObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function requireString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new CoreRpcError("INVALID_ARGUMENT", `missing required string field "${key}"`);
  }
  return value;
}

function errorResponse(id: string, error: CoreRpcError): RpcResponse {
  return {
    id,
    ok: false,
    error: error.toCoreError(),
  };
}

interface PendingOutgoingCall {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  cleanupSignal?: () => void;
}

export interface NdjsonConnectionOptions {
  stream: Duplex;
  bearerToken: string;
  handshakeRequest: CoreHandshakeRequest;
  shellServicesVersion?: number;
  reverseDispatcher?: ShellServicesDispatcher;
  handshakeTimeoutMs?: number;
  maxFrameBytes?: number;
  maxInFlight?: number;
  onClose?: (reason?: Error) => void;
}

/**
 * Authenticated multiplexed NDJSON RPC client connection speaking `elo-core-runtime`'s wire format.
 */
export class NdjsonRpcConnection {
  private readonly stream: Duplex;
  private readonly reverseDispatcher?: ShellServicesDispatcher;
  private readonly maxFrameBytes: number;
  private readonly maxInFlight: number;
  private onClose?: (reason?: Error) => void;
  private readonly pending = new Map<string, PendingOutgoingCall>();
  private chunks: Buffer[] = [];
  private bufferedBytes = 0;
  private handshakeInfo: CoreHandshakeResponse | null = null;
  private handshakeComplete = false;
  private handshakeResolver?: (frame: HandshakeFrame) => void;
  private handshakeRejecter?: (error: Error) => void;
  private retiring = false;
  private drainTimer?: ReturnType<typeof setTimeout>;
  private activeReverseResponses = 0;
  private closed = false;

  private constructor(options: NdjsonConnectionOptions) {
    this.stream = options.stream;
    this.reverseDispatcher = options.reverseDispatcher;
    this.maxFrameBytes = options.maxFrameBytes ?? MAX_NDJSON_FRAME_BYTES;
    this.maxInFlight = options.maxInFlight ?? MAX_IN_FLIGHT_RPC;
    this.onClose = options.onClose;

    this.stream.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      this.onData(buf);
    });
    this.stream.on("error", (error: Error) => {
      this.handleTransportClose(new CoreRpcError("IO_ERROR", error.message, true));
    });
    this.stream.on("close", () => {
      this.handleTransportClose(new CoreRpcError("UNAVAILABLE", "connection_closed", true));
    });
    this.stream.on("end", () => {
      this.handleTransportClose(new CoreRpcError("UNAVAILABLE", "connection_closed", true));
    });
  }

  static async connect(options: NdjsonConnectionOptions): Promise<NdjsonRpcConnection> {
    const conn = new NdjsonRpcConnection({
      ...options,
      // Install onClose ONLY after handshake succeeds so rejected handshakes never trigger
      // caller close hooks or TDZ errors before `connect()` resolves.
      onClose: undefined,
    });
    await conn.performHandshake(
      options.bearerToken,
      options.handshakeRequest,
      options.shellServicesVersion,
      options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS,
    );
    conn.handshakeComplete = true;
    conn.onClose = options.onClose;
    return conn;
  }

  setOnClose(listener: ((reason?: Error) => void) | undefined): void {
    this.onClose = listener;
  }

  get handshake(): CoreHandshakeResponse {
    if (!this.handshakeInfo) {
      throw new CoreRpcError("PROTOCOL_ERROR", "handshake has not completed");
    }
    return this.handshakeInfo;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get isRetiring(): boolean {
    return this.retiring;
  }

  get inFlightCount(): number {
    return this.pending.size;
  }

  get reverseInFlightCount(): number {
    return Math.max(this.activeReverseResponses, this.reverseDispatcher?.inFlightCount ?? 0);
  }

  /**
   * Stops admitting new outbound calls while keeping the transport and reverse responder alive
   * until all already-admitted outgoing & reverse calls settle (or `maxDrainMs` expires).
   */
  markRetiring(maxDrainMs: number = DEFAULT_RPC_TIMEOUT_MS): void {
    if (this.closed || this.retiring) return;
    this.retiring = true;
    if (this.closeIfDrained()) {
      return;
    }
    const clampedDrainMs = Math.min(normalizeOutboundRpcTimeoutMs(maxDrainMs), MAX_NODE_TIMER_MS);
    this.drainTimer = setTimeout(() => {
      this.drainTimer = undefined;
      if (!this.closed) {
        this.close();
      }
    }, clampedDrainMs);
  }

  async call<T = unknown>(
    method: string,
    params: unknown = null,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    if (this.closed) {
      throw new CoreRpcError("UNAVAILABLE", "connection_closed", true);
    }
    if (this.retiring) {
      throw new CoreRpcError("UNAVAILABLE", CORE_RETIRING_MESSAGE, true);
    }
    const timeoutMs = normalizeOutboundRpcTimeoutMs(options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS);
    if (options.signal?.aborted) {
      throw new CoreRpcError("CANCELLED", "request aborted");
    }
    if (this.pending.size >= this.maxInFlight) {
      throw new CoreRpcError("UNAVAILABLE", "RPC connection is at capacity", true);
    }

    const id = randomUUID();
    const request: RpcRequest = {
      id,
      method,
      params,
      timeoutMs,
    };

    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        cleanupSignal?.();
        this.sendCancel(id);
        reject(new CoreRpcError("TIMEOUT", "timeout", true));
        this.closeIfDrained();
      }, Math.min(timeoutMs, MAX_NODE_TIMER_MS));

      const onAbort = (): void => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        cleanupSignal?.();
        this.sendCancel(id);
        reject(new CoreRpcError("CANCELLED", "request aborted"));
        this.closeIfDrained();
      };

      const signal = options.signal;
      let cleanupSignal: (() => void) | undefined;
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
        cleanupSignal = () => signal.removeEventListener("abort", onAbort);
      }

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        cleanupSignal,
      });

      try {
        this.writeFrame({ type: "request", payload: request });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        cleanupSignal?.();
        reject(error instanceof Error ? error : new CoreRpcError("IO_ERROR", String(error), true));
        this.closeIfDrained();
      }
    });
  }

  close(): void {
    this.handleTransportClose(new CoreRpcError("UNAVAILABLE", "connection_closed", true));
    if (!this.stream.destroyed) {
      this.stream.destroy();
    }
  }

  private closeIfDrained(): boolean {
    if (!this.retiring || this.closed) return false;
    if (
      this.pending.size === 0 &&
      this.activeReverseResponses === 0 &&
      (this.reverseDispatcher?.inFlightCount ?? 0) === 0
    ) {
      this.close();
      return true;
    }
    return false;
  }

  private async performHandshake(
    bearerToken: string,
    request: CoreHandshakeRequest,
    shellServicesVersion: number | undefined,
    timeoutMs: number,
  ): Promise<void> {
    let response: HandshakeFrame;
    try {
      response = await new Promise<HandshakeFrame>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.handshakeResolver = undefined;
          this.handshakeRejecter = undefined;
          reject(new CoreRpcError("TIMEOUT", "core handshake timed out", true));
        }, timeoutMs);

        this.handshakeResolver = (frame) => {
          clearTimeout(timer);
          this.handshakeResolver = undefined;
          this.handshakeRejecter = undefined;
          resolve(frame);
        };
        this.handshakeRejecter = (error) => {
          clearTimeout(timer);
          this.handshakeResolver = undefined;
          this.handshakeRejecter = undefined;
          reject(error);
        };

        try {
          const helloFrame: HandshakeFrame = {
            type: "hello",
            payload: {
              bearerToken,
              request,
              ...(shellServicesVersion !== undefined ? { shellServicesVersion } : {}),
            },
          };
          this.writeFrame(helloFrame);
        } catch (error) {
          clearTimeout(timer);
          this.handshakeResolver = undefined;
          this.handshakeRejecter = undefined;
          reject(error instanceof Error ? error : new CoreRpcError("IO_ERROR", String(error), true));
        }
      });
    } catch (error) {
      this.close();
      throw error;
    }

    if (response.type === "rejected") {
      this.close();
      throw CoreRpcError.fromCoreError(response.payload);
    }
    if (response.type !== "welcome" || response.payload.protocolVersion !== request.protocolVersion) {
      this.close();
      throw new CoreRpcError("PROTOCOL_ERROR", "invalid core handshake response");
    }
    this.handshakeInfo = response.payload;
  }

  private sendCancel(id: string): void {
    if (this.closed) return;
    try {
      this.writeFrame({ type: "cancel", payload: { id } });
    } catch {
      this.close();
    }
  }

  private writeFrame(frame: HandshakeFrame | RpcFrame): void {
    if (this.closed || this.stream.destroyed) {
      throw new CoreRpcError("UNAVAILABLE", "connection_closed", true);
    }
    const encoded = Buffer.from(`${JSON.stringify(frame)}\n`, "utf8");
    if (encoded.byteLength - 1 > this.maxFrameBytes) {
      throw new CoreRpcError("INVALID_ARGUMENT", "oversized NDJSON frame");
    }
    this.stream.write(encoded);
  }

  private onData(chunk: Buffer): void {
    if (this.closed || chunk.length === 0) return;

    let offset = 0;
    while (offset < chunk.length) {
      const nl = chunk.indexOf(0x0a, offset);
      if (nl === -1) {
        const tail = offset === 0 ? chunk : chunk.subarray(offset);
        this.bufferedBytes += tail.length;
        if (this.bufferedBytes > this.maxFrameBytes) {
          this.chunks = [];
          this.bufferedBytes = 0;
          this.handleTransportClose(new CoreRpcError("PROTOCOL_ERROR", "oversized NDJSON frame"));
          this.stream.destroy();
          return;
        }
        this.chunks.push(tail);
        return;
      }

      const part = chunk.subarray(offset, nl);
      const frameBytes = this.bufferedBytes + part.length;
      if (frameBytes > this.maxFrameBytes) {
        this.chunks = [];
        this.bufferedBytes = 0;
        this.handleTransportClose(new CoreRpcError("PROTOCOL_ERROR", "oversized NDJSON frame"));
        this.stream.destroy();
        return;
      }

      let line: string;
      if (this.chunks.length === 0) {
        line = part.toString("utf8");
      } else {
        if (part.length > 0) this.chunks.push(part);
        line = Buffer.concat(this.chunks, frameBytes).toString("utf8");
        this.chunks = [];
        this.bufferedBytes = 0;
      }
      offset = nl + 1;
      if (!line.trim()) continue;

      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        this.handleTransportClose(new CoreRpcError("PROTOCOL_ERROR", "malformed NDJSON frame"));
        this.stream.destroy();
        return;
      }
      this.handleParsedFrame(parsed);
      if (this.closed) return;
    }
  }

  private handleParsedFrame(frame: unknown): void {
    if (!frame || typeof frame !== "object" || typeof (frame as { type?: unknown }).type !== "string") {
      this.handleTransportClose(new CoreRpcError("PROTOCOL_ERROR", "invalid frame envelope"));
      this.stream.destroy();
      return;
    }

    if (this.handshakeResolver) {
      const resolver = this.handshakeResolver;
      resolver(frame as HandshakeFrame);
      return;
    }

    const rpc = frame as RpcFrame;
    if (rpc.type === "response" && rpc.payload) {
      const entry = this.pending.get(rpc.payload.id);
      if (!entry) return;
      this.pending.delete(rpc.payload.id);
      clearTimeout(entry.timer);
      entry.cleanupSignal?.();
      if (rpc.payload.ok && !rpc.payload.error) {
        entry.resolve(rpc.payload.result ?? null);
      } else if (!rpc.payload.ok && rpc.payload.error) {
        entry.reject(CoreRpcError.fromCoreError(rpc.payload.error));
      } else {
        entry.reject(new CoreRpcError("PROTOCOL_ERROR", "malformed RPC response"));
      }
      this.closeIfDrained();
      return;
    }

    if (rpc.type === "cancel" && rpc.payload && typeof rpc.payload.id === "string") {
      this.reverseDispatcher?.cancel(rpc.payload.id);
      return;
    }

    if (rpc.type === "request" && rpc.payload) {
      this.handleIncomingRequest(rpc.payload);
    }
  }

  private handleIncomingRequest(request: RpcRequest): void {
    if (!this.reverseDispatcher) {
      this.safeWriteResponse(errorResponse(request.id, new CoreRpcError("FORBIDDEN", "reverse RPC is disabled")));
      return;
    }
    this.activeReverseResponses += 1;
    void this.reverseDispatcher
      .dispatch(request)
      .then((response) => {
        if (response && !this.closed) {
          this.safeWriteResponse(response);
        }
      })
      .finally(() => {
        this.activeReverseResponses = Math.max(0, this.activeReverseResponses - 1);
        this.closeIfDrained();
      });
  }

  private safeWriteResponse(response: RpcResponse): void {
    try {
      this.writeFrame({ type: "response", payload: response });
    } catch {
      // Transport closed while reverse call was completing.
    }
  }

  private handleTransportClose(reason: Error): void {
    if (this.closed) return;
    this.closed = true;
    if (this.drainTimer) {
      clearTimeout(this.drainTimer);
      this.drainTimer = undefined;
    }
    this.reverseDispatcher?.cancelAll();

    if (this.handshakeRejecter) {
      const reject = this.handshakeRejecter;
      this.handshakeResolver = undefined;
      this.handshakeRejecter = undefined;
      reject(reason);
    }

    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.cleanupSignal?.();
      entry.reject(reason);
    }
    this.pending.clear();
    if (this.handshakeComplete) {
      this.onClose?.(reason);
    }
  }
}

export type CoreLauncherState = "stopped" | "starting" | "connected" | "reconnecting" | "failed";

export interface CoreLauncherStateEvent {
  state: CoreLauncherState;
  handshake: CoreHandshakeResponse | null;
  restartCount: number;
  lastError?: string;
}

export interface CoreProcessHandle {
  readonly pid?: number;
  kill(signal?: NodeJS.Signals | number): boolean;
  onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
}

interface OwnedCoreProcess {
  handle: CoreProcessHandle;
  exited: Promise<void>;
  terminating: boolean;
  termination?: Promise<void>;
}

const CHILD_REAP_TIMEOUT_MS = 1_500;

export interface CoreLauncherOptions {
  binaryPath: string;
  binaryArgs?: string[];
  /** Electron userData/profile directory passed via `--profile-dir` when spawning `elo-core`. */
  profileDir?: string;
  /** Profile-scoped runtime directory (`<profile>/core-runtime`). Optional if `profileDir` is supplied. */
  runtimeDir?: string;
  clientName?: string;
  clientVersion?: string;
  windowCapability?: WindowCapability;
  protocolVersion?: number;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Attach to an already-running elo-core on the profile endpoint before spawning. Default true. */
  attachExisting?: boolean;
  /** Reverse-RPC handler registered on the MainWindow connection (enforces single responder). */
  shellServices?: ShellServicesHandler;
  /** Shared registry enforcing at most one ShellServices responder across launchers. */
  shellServicesRegistry?: ShellServicesRegistry;
  /** Explicit responder ID for single-responder tracking. */
  responderId?: string;
  /** Startup readiness wait ceiling when spawning elo-core. Default 10_000ms. */
  startupTimeoutMs?: number;
  /** Interval between socket readiness probes during startup/reconnect. Default 50ms. */
  connectPollIntervalMs?: number;
  handshakeTimeoutMs?: number;
  /** Max time to keep a retiring connection alive draining already-admitted calls. Default 30_000ms. */
  retireDrainTimeoutMs?: number;
  /** Bounded exponential crash backoff settings. */
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  backoffFactor?: number;
  maxRestarts?: number;
  stabilityResetMs?: number;
  /** Health ping settings. Set healthIntervalMs <= 0 to disable periodic pings. */
  healthIntervalMs?: number;
  healthTimeoutMs?: number;
  healthMethod?: string;
  maxMissedHealthPings?: number;
  /** Graceful shutdown wait before SIGKILL. Default 3_000ms. */
  shutdownGraceMs?: number;
  /**
   * Optional Windows named-pipe server owner authentication hook invoked BEFORE transmitting
   * the bearer token. Must throw/reject if the pipe server is not owned by the expected user.
   */
  verifyWindowsPipeOwner?: (pipePath: string) => void | Promise<void>;
  /**
   * Fail-closed guard for Windows named-pipe connections: when `true` on `win32`, refuses to
   * transmit the bearer token if `verifyWindowsPipeOwner` is not configured or rejects.
   */
  requireWindowsPipeAuth?: boolean;
  /** Injectable hooks for deterministic testing. */
  spawnCore?: (binaryPath: string, args: string[], env: NodeJS.ProcessEnv) => CoreProcessHandle;
  connectSocket?: (paths: CoreEndpointPaths) => Promise<Duplex>;
  readBearerToken?: (paths: CoreEndpointPaths) => string;
  verifySocket?: (paths: CoreEndpointPaths) => void;
  onStateChange?: (event: CoreLauncherStateEvent) => void;
}

function defaultSpawnCore(binaryPath: string, args: string[], env: NodeJS.ProcessEnv): CoreProcessHandle {
  const child: ChildProcess = spawn(binaryPath, args, {
    env,
    stdio: "ignore",
    windowsHide: true,
  });
  return {
    get pid() {
      return child.pid;
    },
    kill(signal) {
      return child.kill(signal);
    },
    onExit(listener) {
      child.once("exit", (code, signal) => listener(code, signal));
      child.on("error", () => {
        // Failed spawns have no PID. A failed signal delivery does not imply exit.
        if (child.pid === undefined) listener(1, null);
      });
    },
  };
}

function defaultConnectSocket(paths: CoreEndpointPaths): Promise<Duplex> {
  return new Promise<Duplex>((resolve, reject) => {
    const socket = net.createConnection(paths.socketPath);
    const onError = (error: Error): void => {
      socket.removeListener("connect", onConnect);
      reject(error);
    };
    const onConnect = (): void => {
      socket.removeListener("error", onError);
      resolve(socket);
    };
    socket.once("error", onError);
    socket.once("connect", onConnect);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** How long another elo-core may take to answer after the one started here has ended. */
const EXITED_CORE_GRACE_MS = 1_500;

/**
 * Supervises the external Rust `elo-core` process, manages authenticated NDJSON RPC connectivity,
 * handles `ERETIRING` graceful upgrade handoffs without dropping UI state, and enforces bounded
 * exponential crash backoff + single-responder ShellServices reverse RPC.
 */
export class CoreLauncher {
  private paths: CoreEndpointPaths;
  private readonly rawRuntimeDir: string;
  private readonly protocolVersion: number;
  private readonly platform: NodeJS.Platform;
  private readonly clientName: string;
  private readonly clientVersion: string;
  private readonly windowCapability: WindowCapability;
  private readonly attachExisting: boolean;
  private readonly startupTimeoutMs: number;
  private readonly connectPollIntervalMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly retireDrainTimeoutMs: number;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly backoffFactor: number;
  private readonly maxRestarts: number;
  private readonly stabilityResetMs: number;
  private readonly healthIntervalMs: number;
  private readonly healthTimeoutMs: number;
  private readonly healthMethod: string;
  private readonly maxMissedHealthPings: number;
  private readonly shutdownGraceMs: number;
  private readonly registry: ShellServicesRegistry;
  private readonly responderId: string;
  private readonly shellServices?: ShellServicesHandler;
  private readonly retiringConnections = new Set<NdjsonRpcConnection>();
  private readonly ownedChildren = new Set<OwnedCoreProcess>();
  private readonly listeners = new Set<(event: CoreLauncherStateEvent) => void>();

  private state: CoreLauncherState = "stopped";
  private connection: NdjsonRpcConnection | null = null;
  private handshakeInfo: CoreHandshakeResponse | null = null;
  private childProcess: OwnedCoreProcess | null = null;
  private responderLease: ShellResponderLease | null = null;
  private restartCount = 0;
  private missedHealthPings = 0;
  private lastError?: string;
  private stopping = false;
  private stopPromise: Promise<void> | null = null;
  private attemptController: AbortController | null = null;
  private connectionPromise: Promise<CoreHandshakeResponse> | null = null;
  private healthTimer?: ReturnType<typeof setInterval>;
  private stabilityTimer?: ReturnType<typeof setTimeout>;
  private backoffTimer?: ReturnType<typeof setTimeout>;
  private startWaiters: Array<{ resolve(info: CoreHandshakeResponse): void; reject(err: Error): void }> = [];

  constructor(private readonly options: CoreLauncherOptions) {
    this.protocolVersion = options.protocolVersion ?? ELO_CORE_PROTOCOL_VERSION;
    this.platform = options.platform ?? process.platform;
    const effectiveRuntimeDir =
      options.runtimeDir ??
      (options.profileDir ? join(options.profileDir, "core-runtime") : undefined);
    if (!effectiveRuntimeDir) {
      throw new Error("CoreLauncher requires either runtimeDir or profileDir");
    }
    this.rawRuntimeDir = effectiveRuntimeDir;
    this.paths = deriveCoreEndpointPaths(effectiveRuntimeDir, {
      protocolVersion: this.protocolVersion,
      platform: this.platform,
      canonicalize: true,
    });
    this.clientName = options.clientName ?? "elo-electron-shell";
    this.clientVersion = options.clientVersion ?? "0.0.0";
    this.windowCapability = options.windowCapability ?? "main-window";
    this.attachExisting = options.attachExisting ?? true;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 10_000;
    this.connectPollIntervalMs = options.connectPollIntervalMs ?? 50;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.retireDrainTimeoutMs = options.retireDrainTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this.initialBackoffMs = options.initialBackoffMs ?? 250;
    this.maxBackoffMs = options.maxBackoffMs ?? 10_000;
    this.backoffFactor = options.backoffFactor ?? 2;
    this.maxRestarts = options.maxRestarts ?? 5;
    this.stabilityResetMs = options.stabilityResetMs ?? 60_000;
    this.healthIntervalMs = options.healthIntervalMs ?? 15_000;
    this.healthTimeoutMs = options.healthTimeoutMs ?? 3_000;
    this.healthMethod = options.healthMethod ?? "core.ping";
    this.maxMissedHealthPings = options.maxMissedHealthPings ?? 2;
    this.shutdownGraceMs = options.shutdownGraceMs ?? 3_000;
    this.registry = options.shellServicesRegistry ?? new ShellServicesRegistry();
    this.responderId = options.responderId ?? `shell-${randomUUID()}`;

    if (options.shellServices) {
      if (this.windowCapability !== "main-window") {
        throw new CoreRpcError("FORBIDDEN", "ShellServices reverse RPC requires main-window capability");
      }
      this.shellServices = options.shellServices;
    }
    if (options.onStateChange) {
      this.listeners.add(options.onStateChange);
    }
  }

  get endpointPaths(): CoreEndpointPaths {
    return this.paths;
  }

  get currentState(): CoreLauncherState {
    return this.state;
  }

  get handshake(): CoreHandshakeResponse | null {
    return this.handshakeInfo;
  }

  get currentRestartCount(): number {
    return this.restartCount;
  }

  subscribe(listener: (event: CoreLauncherStateEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Compute bounded exponential backoff delay for 1-based crash attempt.
   */
  computeBackoffDelayMs(attempt: number): number {
    if (attempt <= 1) return this.initialBackoffMs;
    const raw = this.initialBackoffMs * this.backoffFactor ** (attempt - 1);
    return Math.min(this.maxBackoffMs, Math.round(raw));
  }

  async start(): Promise<CoreHandshakeResponse> {
    if (this.stopPromise) await this.stopPromise;
    if (this.state === "connected" && this.handshakeInfo && this.connection && !this.connection.isClosed) {
      return this.handshakeInfo;
    }
    if (this.connectionPromise) {
      return await this.connectionPromise;
    }

    this.stopping = false;
    this.restartCount = 0;
    this.lastError = undefined;
    this.acquireResponderLeaseIfNeeded();
    this.clearTimers();
    const promise = this.beginConnectionAttempt(
      (signal) => this.connectOrSpawn(signal),
      (error) => {
        this.releaseResponderLease();
        this.failConnectionAttempt(error);
      },
    );
    this.setState("starting");
    return await promise;
  }

  private beginConnectionAttempt(
    connect: (signal: AbortSignal) => Promise<CoreHandshakeResponse>,
    onFailure: (error: Error) => void,
  ): Promise<CoreHandshakeResponse> {
    this.attemptController?.abort(new CoreRpcError("CANCELLED", "core connection attempt superseded"));
    const controller = new AbortController();
    const { signal } = controller;
    this.attemptController = controller;
    const promise = Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return connect(signal);
      })
      .catch((error: unknown) => {
        signal.throwIfAborted();
        this.connectionPromise = null;
        onFailure(error instanceof Error ? error : new Error(String(error)));
        throw error;
      })
      .finally(() => {
        if (this.attemptController === controller) this.connectionPromise = null;
      });
    this.connectionPromise = promise;
    return promise;
  }

  private failConnectionAttempt(error: Error): void {
    this.lastError = error.message;
    this.rejectWaiters(error);
    this.setState("failed");
  }

  async hello(): Promise<CoreHandshakeResponse> {
    return await this.waitForConnected(this.startupTimeoutMs);
  }

  async call<T = unknown>(
    method: string,
    params: unknown = null,
    options: { timeoutMs?: number; signal?: AbortSignal; retryOnRetire?: boolean } = {},
  ): Promise<T> {
    const retryOnRetire = options.retryOnRetire ?? true;
    const timeoutMs = normalizeOutboundRpcTimeoutMs(options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS);

    const conn = await this.ensureConnectedForCall(timeoutMs, options.signal);
    try {
      return await conn.call<T>(method, params, { timeoutMs, signal: options.signal });
    } catch (error) {
      if (retryOnRetire && isRetiringError(error) && !this.stopping) {
        await this.handleRetiringUpgrade(conn.handshake.instanceId, conn);
        const nextConn = await this.ensureConnectedForCall(timeoutMs, options.signal);
        return await nextConn.call<T>(method, params, { timeoutMs, signal: options.signal });
      }
      throw error;
    }
  }

  /**
   * Request graceful retirement of the current core instance and seamlessly reconnect to the replacement.
   */
  async retireAndReconnect(): Promise<CoreHandshakeResponse> {
    if (this.stopping) throw new CoreRpcError("UNAVAILABLE", "core launcher stopped");
    const signal = this.attemptController?.signal;
    const currentConn = this.connection;
    const previousInstanceId = currentConn?.handshake.instanceId ?? this.handshakeInfo?.instanceId;
    if (currentConn && !currentConn.isClosed) {
      try {
        await currentConn.call("core.retire", null, { timeoutMs: this.handshakeTimeoutMs });
      } catch (error) {
        if (!isRetiringError(error)) {
          // Best-effort retire: continue into graceful reconnect if transport already closed.
        }
      }
    }
    if (signal?.aborted && signal.reason instanceof CoreRpcError && signal.reason.code === "CANCELLED") {
      // Another connection attempt already took over while the retire RPC was pending.
      return await this.hello();
    }
    signal?.throwIfAborted();
    return await this.handleRetiringUpgrade(previousInstanceId, currentConn ?? undefined);
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true;
    const stopped = new CoreRpcError("UNAVAILABLE", "core launcher stopped");
    this.attemptController?.abort(stopped);
    this.connectionPromise = null;
    this.clearTimers();
    this.rejectWaiters(stopped);
    const promise = Promise.resolve()
      .then(() => this.finishStopping())
      .finally(() => {
        this.stopPromise = null;
      });
    this.stopPromise = promise;
    return promise;
  }

  private async finishStopping(): Promise<void> {
    const activeConnection = this.connection;
    this.connection = null;
    if (activeConnection && !activeConnection.isClosed) {
      try {
        await activeConnection.call("core.retire", null, { timeoutMs: Math.min(1_000, this.handshakeTimeoutMs) });
      } catch {
        // Ignore retire errors during shutdown.
      }
      activeConnection.close();
    }

    for (const retiring of [...this.retiringConnections]) {
      retiring.close();
    }
    this.retiringConnections.clear();

    const terminations = await Promise.allSettled([...this.ownedChildren].map((child) => this.terminateChild(child)));
    const failures = terminations.flatMap((result) => (result.status === "rejected" ? [String(result.reason)] : []));
    if (failures.length) {
      this.lastError = failures.join(", ");
      console.warn("[core-launcher]", this.lastError);
    }

    this.releaseResponderLease();
    this.handshakeInfo = null;
    this.setState("stopped");
  }

  private acquireResponderLeaseIfNeeded(): void {
    if (!this.shellServices || this.responderLease) return;
    this.responderLease = this.registry.register(this.responderId);
  }

  private releaseResponderLease(): void {
    if (!this.responderLease) return;
    this.responderLease.release();
    this.responderLease = null;
  }

  private async ensureConnectedForCall(timeoutMs: number, signal?: AbortSignal): Promise<NdjsonRpcConnection> {
    if (this.stopping) throw new CoreRpcError("UNAVAILABLE", "core launcher stopped");
    if (this.state === "connected" && this.connection && !this.connection.isClosed) {
      return this.connection;
    }
    if (this.state === "reconnecting" || this.state === "starting") {
      await this.waitForConnected(timeoutMs, signal);
      if (this.connection && !this.connection.isClosed) {
        return this.connection;
      }
    }
    throw new CoreRpcError("UNAVAILABLE", `elo-core is not connected (state=${this.state})`, true);
  }

  private waitForConnected(timeoutMs: number, signal?: AbortSignal): Promise<CoreHandshakeResponse> {
    if (this.stopping) return Promise.reject(new CoreRpcError("UNAVAILABLE", "core launcher stopped"));
    if (this.state === "connected" && this.handshakeInfo && this.connection && !this.connection.isClosed) {
      return Promise.resolve(this.handshakeInfo);
    }
    if (this.state === "stopped" || this.state === "failed") {
      return Promise.reject(new CoreRpcError("UNAVAILABLE", `elo-core is ${this.state}`, false));
    }
    return new Promise<CoreHandshakeResponse>((resolve, reject) => {
      const waiter = {
        resolve: (info: CoreHandshakeResponse) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolve(info);
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      };
      const onAbort = (): void => {
        this.removeWaiter(waiter);
        reject(new CoreRpcError("CANCELLED", "wait for core connection aborted"));
      };
      const timer = setTimeout(() => {
        this.removeWaiter(waiter);
        signal?.removeEventListener("abort", onAbort);
        reject(new CoreRpcError("TIMEOUT", "timed out waiting for elo-core connection", true));
      }, Math.min(normalizeOutboundRpcTimeoutMs(timeoutMs), MAX_NODE_TIMER_MS));
      signal?.addEventListener("abort", onAbort, { once: true });
      this.startWaiters.push(waiter);
    });
  }

  private removeWaiter(target: { resolve(info: CoreHandshakeResponse): void; reject(err: Error): void }): void {
    const index = this.startWaiters.indexOf(target);
    if (index !== -1) this.startWaiters.splice(index, 1);
  }

  private resolveWaiters(info: CoreHandshakeResponse): void {
    const waiters = this.startWaiters.splice(0, this.startWaiters.length);
    for (const waiter of waiters) waiter.resolve(info);
  }

  private rejectWaiters(error: Error): void {
    const waiters = this.startWaiters.splice(0, this.startWaiters.length);
    for (const waiter of waiters) waiter.reject(error);
  }

  private async connectOrSpawn(signal: AbortSignal, avoidInstanceId?: string): Promise<CoreHandshakeResponse> {
    if (this.childProcess?.terminating) {
      await this.terminateChild(this.childProcess);
      signal.throwIfAborted();
    }
    if (this.attachExisting) {
      const existing = await this.tryConnectOnce(signal, avoidInstanceId);
      if (existing) {
        return existing;
      }
    }

    signal.throwIfAborted();
    const child = this.spawnCoreProcess();
    try {
      return await this.pollUntilConnected(signal, avoidInstanceId, child);
    } catch (error) {
      try {
        await this.terminateChild(child);
      } catch (terminationError) {
        const startupError = error instanceof Error ? error.message : String(error);
        const message = `${startupError}. ${String(terminationError)}`;
        if (error instanceof CoreRpcError) throw new CoreRpcError(error.code, message, error.retryable);
        throw new Error(message, { cause: error });
      }
      throw error;
    }
  }

  private refreshEndpointPaths(): CoreEndpointPaths {
    this.paths = deriveCoreEndpointPaths(this.rawRuntimeDir, {
      protocolVersion: this.protocolVersion,
      platform: this.platform,
      canonicalize: true,
    });
    return this.paths;
  }

  private spawnCoreProcess(): OwnedCoreProcess {
    if (this.childProcess) return this.childProcess;
    const spawner = this.options.spawnCore ?? defaultSpawnCore;
    const args = resolveDefaultCoreSpawnArgs({
      runtimeDir: this.paths.runtimeDir,
      profileDir: this.options.profileDir,
      binaryArgs: this.options.binaryArgs,
    });
    const env = { ...process.env, ...this.options.env };
    const handle = spawner(this.options.binaryPath, args, env);
    let resolveExit!: () => void;
    const exited = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    const child: OwnedCoreProcess = { handle, exited, terminating: false };
    this.childProcess = child;
    this.ownedChildren.add(child);

    handle.onExit((code, signal) => {
      resolveExit();
      this.ownedChildren.delete(child);
      if (this.childProcess !== child) return;
      this.childProcess = null;
      if (this.stopping || child.terminating) return;
      if (this.state === "connected" || this.state === "reconnecting") {
        this.lastError = `elo-core exited unexpectedly (code=${String(code)}, signal=${String(signal)})`;
        this.triggerCrashRecovery(this.lastError);
      }
    });
    return child;
  }

  private async pollUntilConnected(
    signal: AbortSignal,
    avoidInstanceId?: string,
    child?: OwnedCoreProcess,
  ): Promise<CoreHandshakeResponse> {
    let deadline = Date.now() + this.startupTimeoutMs;
    // A process that ended will not become ready. It may have made way for another elo-core on the
    // same profile, so that one still gets a moment to answer.
    void child?.exited.then(() => {
      deadline = Math.min(deadline, Date.now() + EXITED_CORE_GRACE_MS);
    });
    let lastConnectError: Error | undefined;

    while (!signal.aborted && Date.now() <= deadline) {
      try {
        const connected = await this.tryConnectOnce(signal, avoidInstanceId, true);
        if (connected) return connected;
      } catch (error) {
        signal.throwIfAborted();
        lastConnectError = error instanceof Error ? error : new Error(String(error));
        if (
          error instanceof CoreRpcError &&
          (error.code === "PROTOCOL_ERROR" || error.code === "UNAUTHORIZED" || error.code === "FORBIDDEN")
        ) {
          throw error;
        }
      }
      await sleep(this.connectPollIntervalMs);
    }

    signal.throwIfAborted();
    throw (
      lastConnectError ??
      new CoreRpcError("TIMEOUT", `elo-core did not become ready within ${this.startupTimeoutMs}ms`, true)
    );
  }

  private async verifyWindowsPipeBeforeAuth(paths: CoreEndpointPaths): Promise<void> {
    if (this.platform !== "win32") return;
    const verifier = this.options.verifyWindowsPipeOwner;
    if (verifier) {
      try {
        await verifier(paths.socketPath);
      } catch (error) {
        if (error instanceof CoreRpcError) {
          throw error;
        }
        throw new CoreRpcError(
          "FORBIDDEN",
          `Windows pipe owner verification failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return;
    }
    if (this.options.requireWindowsPipeAuth) {
      throw new CoreRpcError(
        "FORBIDDEN",
        "Windows named pipe server owner verification is required before transmitting bearer token",
      );
    }
  }

  private async tryConnectOnce(
    signal: AbortSignal,
    avoidInstanceId?: string,
    rethrowNonRetryable = false,
  ): Promise<CoreHandshakeResponse | null> {
    signal.throwIfAborted();
    // Re-derive canonical paths in case elo-core just created runtimeDir on fresh start.
    const paths = this.refreshEndpointPaths();
    let windowsPipeAuthFailed = false;
    try {
      const verify = this.options.verifySocket;
      if (verify) {
        verify(paths);
      } else if (!this.options.connectSocket && this.platform !== "win32") {
        verifyUnixSocketSecurity(paths.socketPath);
      }

      try {
        await this.verifyWindowsPipeBeforeAuth(paths);
      } catch (error) {
        windowsPipeAuthFailed = true;
        throw error;
      }

      signal.throwIfAborted();
      const bearerToken = this.options.readBearerToken
        ? this.options.readBearerToken(paths)
        : readPrivateBearerToken(paths.tokenPath, { platform: this.platform });

      const connectFn = this.options.connectSocket ?? defaultConnectSocket;
      const stream = await connectFn(paths);
      if (signal.aborted) {
        stream.destroy();
        signal.throwIfAborted();
      }
      const reverseDispatcher = this.shellServices ? new ShellServicesDispatcher(this.shellServices) : undefined;
      const cancelHandshake = () => stream.destroy();
      signal.addEventListener("abort", cancelHandshake, { once: true });
      let connection: NdjsonRpcConnection;
      try {
        connection = await NdjsonRpcConnection.connect({
          stream,
          bearerToken,
          handshakeRequest: {
            protocolVersion: this.protocolVersion,
            clientName: this.clientName,
            clientVersion: this.clientVersion,
            windowCapability: this.windowCapability,
          },
          shellServicesVersion: reverseDispatcher ? SHELL_SERVICES_VERSION : undefined,
          reverseDispatcher,
          handshakeTimeoutMs: this.handshakeTimeoutMs,
        });
      } finally {
        signal.removeEventListener("abort", cancelHandshake);
      }

      if (signal.aborted) {
        connection.close();
        signal.throwIfAborted();
      }
      if (connection.isClosed) return null;

      // Install close handler strictly AFTER handshake succeeds so no TDZ or premature recovery fires.
      connection.setOnClose((reason) => {
        this.retiringConnections.delete(connection);
        if (this.connection === connection) {
          this.connection = null;
          this.triggerCrashRecovery(reason?.message ?? "connection closed");
        }
      });

      if (avoidInstanceId && connection.handshake.instanceId === avoidInstanceId) {
        connection.close();
        return null;
      }

      this.attachActiveConnection(connection);
      return connection.handshake;
    } catch (error) {
      signal.throwIfAborted();
      if (windowsPipeAuthFailed) {
        throw error;
      }
      if (isRetiringError(error)) {
        return null;
      }
      if (rethrowNonRetryable) {
        throw error;
      }
      return null;
    }
  }

  private attachActiveConnection(connection: NdjsonRpcConnection): void {
    const previous = this.connection;
    this.connection = connection;
    if (previous && previous !== connection && !previous.isClosed && !previous.isRetiring) {
      previous.close();
    }
    this.handshakeInfo = connection.handshake;
    this.missedHealthPings = 0;
    this.lastError = undefined;
    this.startHealthMonitoring();
    this.scheduleStabilityReset();
    this.connectionPromise = null;
    this.resolveWaiters(connection.handshake);
    this.setState("connected");
  }

  private handleRetiringUpgrade(
    previousInstanceId?: string,
    retiringConnection?: NdjsonRpcConnection,
  ): Promise<CoreHandshakeResponse> {
    if (this.stopping) {
      return Promise.reject(new CoreRpcError("UNAVAILABLE", "core launcher stopped"));
    }
    // Drain the retiring connection without aborting already-admitted calls or its reverse responder.
    const oldConn = retiringConnection ?? this.connection;
    if (oldConn && !oldConn.isClosed) {
      if (this.connection === oldConn) {
        this.connection = null;
      }
      this.retiringConnections.add(oldConn);
      oldConn.markRetiring(this.retireDrainTimeoutMs);
    }

    if (this.connectionPromise) {
      return this.connectionPromise;
    }
    this.stopHealthMonitoring();

    const promise = this.beginConnectionAttempt(
      async (signal) => {
        // Establish the replacement connection in parallel while the retiring connection drains.
        const pollDeadline = Date.now() + Math.min(this.startupTimeoutMs, 1_500);
        while (!signal.aborted && Date.now() < pollDeadline) {
          const reconnected = await this.tryConnectOnce(signal, previousInstanceId);
          if (reconnected) return reconnected;
          await sleep(this.connectPollIntervalMs);
        }
        signal.throwIfAborted();
        // The old child remains owned for shutdown while its retirement drains.
        if (!this.childProcess?.terminating) this.childProcess = null;
        return await this.connectOrSpawn(signal, previousInstanceId);
      },
      (error) => this.failConnectionAttempt(error),
    );
    this.setState("reconnecting");
    return promise;
  }

  private triggerCrashRecovery(reason: string): void {
    if (this.stopping || this.connectionPromise || this.backoffTimer) return;
    this.stopHealthMonitoring();
    this.clearStabilityTimer();

    if (this.restartCount >= this.maxRestarts) {
      this.lastError = `${reason} (max restarts ${this.maxRestarts} reached)`;
      this.setState("failed");
      this.rejectWaiters(new CoreRpcError("UNAVAILABLE", this.lastError, false));
      return;
    }

    this.restartCount += 1;
    const delayMs = this.computeBackoffDelayMs(this.restartCount);
    this.lastError = reason;

    this.backoffTimer = setTimeout(() => {
      this.backoffTimer = undefined;
      if (this.stopping || this.connectionPromise) return;
      const promise = this.beginConnectionAttempt(
        (signal) => this.connectOrSpawn(signal),
        (error) => this.triggerCrashRecovery(error.message),
      );
      void promise.catch(() => undefined);
    }, delayMs);
    this.setState("reconnecting");
  }

  private startHealthMonitoring(): void {
    this.stopHealthMonitoring();
    if (this.healthIntervalMs <= 0) return;

    this.healthTimer = setInterval(() => {
      const conn = this.connection;
      if (!conn || conn.isClosed || this.stopping || this.state !== "connected") return;
      void conn
        .call(this.healthMethod, null, { timeoutMs: this.healthTimeoutMs })
        .then(() => {
          if (this.connection === conn) {
            this.missedHealthPings = 0;
          }
        })
        .catch((error) => {
          if (this.connection !== conn || this.stopping) return;
          if (isRetiringError(error)) {
            void this.handleRetiringUpgrade(conn.handshake.instanceId, conn).catch(() => undefined);
            return;
          }
          this.missedHealthPings += 1;
          if (this.missedHealthPings >= this.maxMissedHealthPings) {
            this.connection = null;
            conn.close();
            this.triggerCrashRecovery(`health ping failed ${this.missedHealthPings} times`);
          }
        });
    }, this.healthIntervalMs);
  }

  private stopHealthMonitoring(): void {
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = undefined;
    }
  }

  private scheduleStabilityReset(): void {
    this.clearStabilityTimer();
    if (this.stabilityResetMs <= 0 || this.restartCount === 0) return;
    this.stabilityTimer = setTimeout(() => {
      this.stabilityTimer = undefined;
      if (this.state === "connected") {
        this.restartCount = 0;
      }
    }, this.stabilityResetMs);
  }

  private clearStabilityTimer(): void {
    if (this.stabilityTimer) {
      clearTimeout(this.stabilityTimer);
      this.stabilityTimer = undefined;
    }
  }

  private clearTimers(): void {
    this.stopHealthMonitoring();
    this.clearStabilityTimer();
    if (this.backoffTimer) {
      clearTimeout(this.backoffTimer);
      this.backoffTimer = undefined;
    }
  }

  private terminateChild(child: OwnedCoreProcess): Promise<void> {
    if (!this.ownedChildren.has(child)) return child.exited;
    child.terminating = true;
    child.termination ??= this.reapChild(child).finally(() => {
      child.termination = undefined;
    });
    return child.termination;
  }

  private async reapChild(child: OwnedCoreProcess): Promise<void> {
    if (await this.signalChildAndWait(child, "SIGTERM", this.shutdownGraceMs)) return;
    if (await this.signalChildAndWait(child, "SIGKILL", CHILD_REAP_TIMEOUT_MS)) return;
    throw new CoreRpcError(
      "TIMEOUT",
      `elo-core PID ${child.handle.pid ?? "unknown"} did not exit within ${CHILD_REAP_TIMEOUT_MS}ms after SIGKILL`,
      true,
    );
  }

  private async signalChildAndWait(
    child: OwnedCoreProcess,
    signal: NodeJS.Signals,
    timeoutMs: number,
  ): Promise<boolean> {
    if (!this.ownedChildren.has(child)) return true;
    try {
      child.handle.kill(signal);
    } catch (error) {
      console.warn(`[core-launcher] Failed to send ${signal} to elo-core PID ${child.handle.pid ?? "unknown"}`, error);
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    try {
      return await Promise.race([child.exited.then(() => true), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  private setState(next: CoreLauncherState): void {
    this.state = next;
    const event: CoreLauncherStateEvent = {
      state: next,
      handshake: this.handshakeInfo,
      restartCount: this.restartCount,
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}
