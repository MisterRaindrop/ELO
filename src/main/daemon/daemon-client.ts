/*
 * Adapted from Orca (https://github.com/stablyai/orca) 0f25432f, src/main/daemon/transport/client/
 * daemon-client.ts, daemon-client-socket-connect.ts, daemon-client-hello-handshake.ts and
 * daemon-client-rpc-request.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 *
 * One connection pair to one daemon: control (NDJSON requests and replies) and stream (events),
 * both authenticated with the token file and the exact protocol version. Typed requests follow
 * Moshi's protocol. The stream can negotiate binary frames from the byte after its hello.
 */
import type { SshRouteOwner } from "../providers/ccmux/ssh-runner";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { createNdjsonParser, encodeNdjson, NDJSON_MAX_LINE_BYTES } from "../../daemon/shared/ndjson-framer";
import { encodeStreamFrame, StreamFrameDecoder, StreamKind, type StreamFrame } from "./stream-v2";
import { isLocalRustDaemonTokenPath } from "../../daemon/daemon-paths";
import { connectVerifiedWindowsPipe, type WindowsRustDaemonHost } from "./windows-daemon-host";
import { ensureDaemonSocketDir, isDaemonNamedPipe } from "../../daemon/endpoint/daemon-socket-endpoint-path";
import {
  NOTIFY_PREFIX,
  INPUT_RECEIPT_CAPABILITY,
  verifiesTerminalIdentity,
  type TerminalIdentity,
  AUTHORITATIVE_SCREEN_CAPABILITY,
  BINARY_STREAM_CAPABILITY,
  PROTOCOL_VERSION,
  type DaemonEvent,
  type DaemonIdentity,
  type DaemonClientRequestMap,
  type DaemonClientRequestType,
  type HelloResponse,
} from "../../daemon/protocol/daemon-protocol";

const CONNECT_TIMEOUT_MS = 5_000;
const REQUEST_TIMEOUT_MS = 30_000;
const HEALTH_PROBE_MS = 3_000;
const RECENT_ACTIVITY_MS = 5_000;
const MAX_QUEUED_CONTROL_MESSAGES = 1024;

export type TimeoutPolicy = "request-only" | "verify-transport" | "disconnect";
export type DaemonRequestOptions = {
  timeoutMs?: number;
  timeoutPolicy?: TimeoutPolicy;
  signal?: AbortSignal;
  /** Fence legacy input synchronously, before a drain can overtake the reply consumer. */
  onListReply?: (terminals: DaemonClientRequestMap["list"]["response"]) => void;
  onInfoReply?: (terminal: DaemonClientRequestMap["info"]["response"]) => void;
};

export class DaemonRequestError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
    this.name = "DaemonRequestError";
  }
}

export class DaemonConnectionError extends Error {
  constructor(message: string, readonly retryable = false, readonly stalled = false) {
    super(message);
    this.name = "DaemonConnectionError";
  }
}

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  cleanup(): void;
  onListReply?: DaemonRequestOptions["onListReply"];
  onInfoReply?: DaemonRequestOptions["onInfoReply"];
};

type DaemonEventListener = (event: DaemonEvent) => void;

export type DaemonClientOptions = {
  socketPath: string;
  tokenPath: string;
  /** A short-lived writer needs only authenticated RPCs, never a second event subscription. */
  controlOnly?: boolean;
  protocolVersion?: number;
  connectTimeoutMs?: number;
  transport?: SshRouteOwner;
  windowsRustHost?: () => Promise<WindowsRustDaemonHost>;
};

function connectSocket(socketPath: string, timeoutMs: number): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    // Reject untrusted socket directories before sending the hello token.
    ensureDaemonSocketDir(socketPath);
    const socket = connect(socketPath);
    const timer = setTimeout(() => {
      cleanup();
      socket.destroy();
      reject(new DaemonConnectionError("Connection timed out", true));
    }, timeoutMs);
    const cleanup = (): void => {
      clearTimeout(timer);
      socket.off("connect", onConnect);
      socket.off("error", onError);
    };
    const onConnect = (): void => {
      // A forward may close between this resolution and the hello handler subscribing.
      // Keep the socket covered through that handoff.
      clearTimeout(timer);
      resolve(socket);
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    socket.once("connect", onConnect);
    socket.on("error", onError);
    socket.once("close", cleanup);
  });
}

type HelloReply = Extract<HelloResponse, { ok: true }>;

/** Read hello in bytes. This socket stays paused until the pair's readers are installed. */
function hello(
  socket: Duplex,
  message: Record<string, unknown>,
  timeoutMs: number,
): Promise<{ reply: HelloReply; remainder: Buffer }> {
  if (socket.destroyed) return Promise.reject(new DaemonConnectionError("Daemon closed the connection", true));
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let bytes = 0;
    const timer = setTimeout(() => fail(new DaemonConnectionError("Hello timed out", true, true)), timeoutMs);
    const cleanup = (): void => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const fail = (error: Error): void => {
      cleanup();
      socket.destroy();
      reject(error);
    };
    const onError = (error: Error): void => fail(new DaemonConnectionError(error.message, true));
    const onClose = (): void => fail(new DaemonConnectionError("Daemon closed the connection", true));
    const onData = (chunk: Buffer): void => {
      const newline = chunk.indexOf(10);
      const part = newline === -1 ? chunk : chunk.subarray(0, newline);
      bytes += part.length;
      if (bytes > 64 * 1024) {
        fail(new DaemonConnectionError("Hello reply too long"));
        return;
      }
      parts.push(part);
      if (newline === -1) return;
      try {
        const reply = JSON.parse(Buffer.concat(parts, bytes).toString("utf8")) as HelloResponse;
        if (reply?.type !== "hello") throw new DaemonConnectionError("Unexpected hello reply");
        if (!reply.ok) throw new DaemonConnectionError(reply.error, reply.retryable === true);
        socket.pause();
        cleanup();
        resolve({ reply, remainder: chunk.subarray(newline + 1) });
      } catch (error) {
        fail(error as Error);
      }
    };
    socket.on("data", onData);
    socket.on("error", onError);
    socket.once("close", onClose);
    socket.write(encodeNdjson(message));
  });
}

function ndjsonReader(onLine: (line: unknown) => void): (chunk: Buffer) => void {
  const decoder = new StringDecoder("utf8");
  const parser = createNdjsonParser(onLine);
  return (chunk) => parser.feed(decoder.write(chunk));
}

/** Subscriber failures must not interrupt protocol decoding or skip other listeners. */
export function callDaemonListener<Args extends unknown[]>(
  listener: ((...args: Args) => unknown) | undefined,
  ...args: Args
): void {
  try {
    const result = listener?.(...args);
    if (result !== undefined) void Promise.resolve(result).catch(() => undefined);
  } catch { /* isolate subscribers from the stream */ }
}

export class DaemonClient {
  readonly clientId = randomUUID();
  private controlSocket: Duplex | null = null;
  private streamSocket: Duplex | null = null;
  private identity: DaemonIdentity | null = null;
  private connecting: Promise<DaemonIdentity> | null = null;
  private readonly pending = new Map<string, Pending>();
  private readonly queuedControl = new Map<string, { line: string; bytes: number; legacyTarget?: string }>();
  private queuedControlBytes = 0;
  private drainTimer?: ReturnType<typeof setTimeout>;
  private readonly eventListeners = new Set<DaemonEventListener>();
  private readonly sessionListeners = new Map<string, Set<DaemonEventListener>>();
  private readonly streamFrameListeners = new Set<(frame: StreamFrame) => void>();
  private capabilities = new Set<string>();
  // Hold only identity, never keystrokes. A rejected prefix or loss of the
  // control socket before its receipt must also interrupt any pending suffix.
  private readonly receipts = new Map<string, TerminalIdentity>();
  private readonly disconnectListeners = new Set<(error?: DaemonConnectionError) => void>();
  private releaseTransport?: () => void;
  private lastControlActivityAt = Number.NEGATIVE_INFINITY;
  private lastStreamActivityAt = Number.NEGATIVE_INFINITY;
  private checkingHealth = false;
  private counter = 0;
  private generation = 0;

  constructor(private readonly options: DaemonClientOptions) {}

  get socketPath(): string {
    return this.options.socketPath;
  }

  get connected(): boolean {
    return this.identity !== null;
  }

  get connectionEpoch(): number {
    return this.generation;
  }

  get daemon(): DaemonIdentity | null {
    return this.identity;
  }

  get binaryStream(): boolean {
    return this.capabilities.has(BINARY_STREAM_CAPABILITY);
  }

  get authoritativeScreen(): boolean {
    return this.capabilities.has(AUTHORITATIVE_SCREEN_CAPABILITY);
  }

  connect(): Promise<DaemonIdentity> {
    if (this.identity) return Promise.resolve(this.identity);
    if (!this.connecting) {
      this.connecting = this.doConnect().finally(() => {
        this.connecting = null;
      });
    }
    return this.connecting;
  }

  private async openTransport(timeoutMs: number): Promise<Duplex> {
    const { socketPath, tokenPath, windowsRustHost } = this.options;
    if (windowsRustHost) {
      return connectVerifiedWindowsPipe(await windowsRustHost(), socketPath, timeoutMs);
    }
    if (isDaemonNamedPipe(socketPath) && isLocalRustDaemonTokenPath(tokenPath)) {
      throw new DaemonConnectionError("Windows Rust daemon requires a verified pipe connector");
    }
    return connectSocket(socketPath, timeoutMs);
  }

  private async doConnect(): Promise<DaemonIdentity> {
    const signal = this.options.transport?.signal;
    signal?.throwIfAborted();
    const timeoutMs = this.options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
    let token: string;
    try {
      token = readFileSync(this.options.tokenPath, "utf8").trim();
    } catch (error) {
      throw new DaemonConnectionError(`Daemon token unreadable: ${(error as Error).message}`, true);
    }
    const generation = ++this.generation;
    const base = {
      type: "hello",
      version: this.options.protocolVersion ?? PROTOCOL_VERSION,
      token,
      clientId: this.clientId,
      connectionGeneration: randomUUID(),
    };
    let control: Duplex | null = null;
    let stream: Duplex | null = null;
    const current = () => generation === this.generation && this.identity !== null;
    let failure: DaemonConnectionError | undefined;
    const onClose = (error?: Error): void => {
      if (current()) {
        failure = new DaemonConnectionError(error?.message ?? "Connection lost", true);
        this.handleDisconnect(generation, failure);
      }
      control?.destroy();
      stream?.destroy();
    };
    const invalidated = () => onClose(new Error("Daemon route changed"));
    signal?.addEventListener("abort", invalidated, { once: true });
    const release = () => signal?.removeEventListener("abort", invalidated);
    try {
      const screen = AUTHORITATIVE_SCREEN_CAPABILITY;
      const controlCaps = process.env.MOSHI_KEEP_MAIN_MIRROR === "1" ? [] : [screen];
      const streamCaps = [...controlCaps];
      controlCaps.push(INPUT_RECEIPT_CAPABILITY);
      if (process.env.MOSHI_DISABLE_BINARY_STREAM_V2 !== "1") streamCaps.push(BINARY_STREAM_CAPABILITY);
      control = await this.openTransport(timeoutMs);
      signal?.throwIfAborted();
      control.on("close", onClose);
      control.on("error", onClose);
      const controlHello = await hello(control, { ...base, role: "control", capabilities: controlCaps }, timeoutMs);
      const controlIdentity = controlHello.reply.daemon;
      let streamHello: Awaited<ReturnType<typeof hello>> | undefined;
      if (!this.options.controlOnly) {
        stream = await this.openTransport(timeoutMs);
        if (generation !== this.generation || control.destroyed) {
          throw new DaemonConnectionError("Daemon control connection closed before stream hello", true);
        }
        stream.on("close", onClose);
        stream.on("error", onClose);
        streamHello = await hello(stream, { ...base, role: "stream", capabilities: streamCaps }, timeoutMs);
        const streamIdentity = streamHello.reply.daemon;
        if (controlIdentity.pid !== streamIdentity.pid || controlIdentity.launchNonce !== streamIdentity.launchNonce) {
          throw new DaemonConnectionError("Daemon identity changed during connection", true);
        }
      }
      if (generation !== this.generation || control.destroyed || stream?.destroyed) {
        throw new DaemonConnectionError("Daemon connection closed during hello", true);
      }
      this.releaseTransport = release;
      this.controlSocket = control;
      this.streamSocket = stream;
      this.identity = controlIdentity;
      this.lastControlActivityAt = this.lastStreamActivityAt = performance.now();
      const controlReader = ndjsonReader((line) => { if (current()) this.settle(line); });
      control.on("data", controlReader);
      controlReader(controlHello.remainder);
      if (stream && streamHello) {
        const negotiated = streamHello.reply.capabilities;
        this.capabilities = new Set(streamCaps.filter((capability) =>
          negotiated?.includes(capability) &&
          (capability !== screen || controlHello.reply.capabilities?.includes(capability)),
        ));
        const binary = new StreamFrameDecoder((frame) => { if (current()) this.emitStreamFrame(frame); });
        const streamReader = this.binaryStream
          ? (chunk: Buffer) => {
              try { binary.feed(chunk); } catch (error) { onClose(error as Error); }
            }
          : ndjsonReader((line) => { if (current()) this.emit(line as DaemonEvent); });
        stream.on("data", streamReader);
        streamReader(streamHello.remainder);
      }
      if (!current()) throw failure ?? new DaemonConnectionError("Daemon stream closed during hello", true);
      control.resume();
      stream?.resume();
      return controlIdentity;
    } catch (error) {
      release();
      control?.destroy();
      stream?.destroy();
      throw error;
    }
  }

  request<K extends DaemonClientRequestType>(
    type: K,
    ...args: DaemonClientRequestMap[K]["request"] extends undefined
      ? [payload?: undefined, options?: number | DaemonRequestOptions, signal?: AbortSignal]
      : [payload: DaemonClientRequestMap[K]["request"], options?: number | DaemonRequestOptions, signal?: AbortSignal]
  ): Promise<DaemonClientRequestMap[K]["response"]> {
    const [input, options, legacySignal] = args;
    const { timeoutMs = REQUEST_TIMEOUT_MS, signal = legacySignal, timeoutPolicy = this.defaultTimeoutPolicy(type) } =
      typeof options === "number" ? { timeoutMs: options } : options ?? {};
    if (signal?.aborted) return Promise.reject(signal.reason);
    const attach = type === "attach" ? input as DaemonClientRequestMap["attach"]["request"] : undefined;
    const payload = attach && !attach.attachmentId && (this.binaryStream || this.authoritativeScreen)
      ? { ...attach, attachmentId: randomUUID() } : input;
    const socket = this.controlSocket;
    if (!socket || !this.identity) {
      return Promise.reject(new DaemonConnectionError("Not connected", true));
    }
    const id = `req-${++this.counter}`;
    return new Promise((resolve, reject) => {
      const cancel = () => {
        if (!this.pending.delete(id)) return;
        cleanup();
        reject(signal?.reason);
      };
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        cleanup();
        reject(new DaemonRequestError(`Daemon request ${type} timed out`, "ETIMEDOUT"));
        if (socket !== this.controlSocket) return;
        const recentActivity = this.hasRecentActivity();
        console.warn("[daemon] RPC timed out", {
          route: this.options.transport?.route ?? "local", type, timeoutMs, timeoutPolicy, recentActivity,
        });
        if (timeoutPolicy === "disconnect") this.transportStalled();
        else if (timeoutPolicy === "verify-transport" && !recentActivity) this.checkHealth();
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        // An aborted or timed-out write must never execute later after a drain.
        this.takeQueuedControl(id);
      };
      const onListReply = type === "list" && typeof options === "object" ? options.onListReply : undefined;
      const onInfoReply = type === "info" && typeof options === "object" ? options.onInfoReply : undefined;
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, cleanup, onListReply, onInfoReply });
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        const target = type !== "create" && payload && "id" in payload ? payload.id : undefined;
        if (!this.sendControl(socket, id, encodeNdjson({ id, type, ...(payload !== undefined ? { payload } : {}) }), target)) {
          cleanup();
          this.pending.delete(id);
          reject(new DaemonRequestError("Daemon control queue is full", "ENOBUFS"));
        }
      } catch (error) {
        cleanup();
        this.pending.delete(id);
        reject(error as Error);
        this.handleDisconnect(this.generation, new DaemonConnectionError("Daemon write failed", true));
      }
    });
  }

  private defaultTimeoutPolicy(type: DaemonClientRequestType): TimeoutPolicy {
    if (type === "processInfo") return "request-only";
    if (type === "ping" && this.options.transport?.route !== "uplink") return "disconnect";
    return "verify-transport";
  }

  private hasRecentActivity(): boolean {
    return performance.now() - Math.max(this.lastControlActivityAt, this.lastStreamActivityAt) < RECENT_ACTIVITY_MS;
  }

  /** Network changes and slow requests share one verification per socket pair. */
  checkHealth(): void {
    const socket = this.controlSocket;
    const stream = this.streamSocket;
    if (!socket || !stream || this.checkingHealth) return;
    this.checkingHealth = true;
    // A large snapshot may still be arriving in fragments ahead of the ping reply.
    // Only bytes received after this check began count across a network change.
    let progressed = false;
    const onData = () => { progressed = true; };
    socket.once("data", onData);
    stream.once("data", onData);
    void this.verifyTransport(() => socket === this.controlSocket && !progressed).finally(() => {
      socket.off("data", onData);
      stream.off("data", onData);
      if (socket === this.controlSocket) this.checkingHealth = false;
    });
  }

  private async verifyTransport(stillSilent: () => boolean): Promise<void> {
    const attempts = this.options.transport?.route === "uplink" ? 2 : 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        // A probe must never recursively start another verification.
        await this.request("ping", undefined, { timeoutMs: HEALTH_PROBE_MS, timeoutPolicy: "request-only" });
        return;
      } catch (error) {
        if (!stillSilent() || !(error instanceof DaemonRequestError) || error.code !== "ETIMEDOUT") return;
      }
    }
    this.transportStalled();
  }

  // write(false) has already accepted this frame. Hold *subsequent* frames in
  // wire order until drain, including resizes, notifications and unrelated RPCs.
  private sendControl(socket: Duplex, id: string, line: string, target?: string): boolean {
    if (this.drainTimer) {
      const bytes = Buffer.byteLength(line);
      if (this.queuedControlBytes + bytes > NDJSON_MAX_LINE_BYTES + 1 ||
          this.queuedControl.size >= MAX_QUEUED_CONTROL_MESSAGES) return false;
      const legacyTarget = this.identity && !verifiesTerminalIdentity(this.identity) ? target : undefined;
      this.queuedControl.set(id, { line, bytes, legacyTarget });
      this.queuedControlBytes += bytes;
    } else if (socket.write(line) === false && this.controlSocket === socket) {
      this.drainTimer = setTimeout(() => this.transportStalled(), REQUEST_TIMEOUT_MS);
      this.drainTimer.unref?.();
      socket.once("drain", this.onControlDrain);
    }
    return true;
  }

  private takeQueuedControl(id: string): void {
    const frame = this.queuedControl.get(id);
    if (!frame) return;
    this.queuedControl.delete(id);
    this.queuedControlBytes -= frame.bytes;
  }

  private readonly onControlDrain = (): void => {
    clearTimeout(this.drainTimer);
    this.drainTimer = undefined;
    const socket = this.controlSocket;
    if (!socket) return;
    try {
      for (const [id, frame] of this.queuedControl) {
        this.takeQueuedControl(id);
        this.sendControl(socket, id, frame.line, frame.legacyTarget);
        if (this.drainTimer || this.controlSocket !== socket) break;
      }
    } catch {
      this.handleDisconnect(this.generation, new DaemonConnectionError("Daemon write failed", true));
    }
  };

  /** Fire-and-forget (writes, resizes): false if the frame could not be queued. */
  notify<K extends "write" | "resize">(type: K, payload: DaemonClientRequestMap[K]["request"]): boolean {
    const socket = this.controlSocket;
    if (!socket || !this.identity) return false;
    const id = `${NOTIFY_PREFIX}${++this.counter}`;
    const { expectedLineageId, expectedGeneration, expectedPid } = payload;
    if (this.identity.capabilities?.includes(INPUT_RECEIPT_CAPABILITY) &&
        expectedLineageId && expectedGeneration !== undefined && expectedPid !== undefined) {
      if (this.receipts.size >= MAX_QUEUED_CONTROL_MESSAGES) return false;
      this.receipts.set(id, { id: payload.id, lineageId: expectedLineageId, generation: expectedGeneration, pid: expectedPid });
    }
    try {
      const message = this.receipts.has(id) ? { ...payload, receipt: true } : payload;
      if (this.sendControl(socket, id, encodeNdjson({ id, type, payload: message }), payload.id)) return true;
    } catch {
      // The caller handles false as immediate backpressure.
    }
    this.receipts.delete(id);
    return false;
  }

  onEvent(listener: DaemonEventListener): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  /** Like the daemon's attach, a session subscription ends when this connection drops. */
  onSessionEvent(sessionId: string, listener: DaemonEventListener): () => void {
    let listeners = this.sessionListeners.get(sessionId);
    if (!listeners) {
      listeners = new Set();
      this.sessionListeners.set(sessionId, listeners);
    }
    listeners.add(listener);
    return () => {
      if (listeners.delete(listener) && !listeners.size && this.sessionListeners.get(sessionId) === listeners) {
        this.sessionListeners.delete(sessionId);
      }
    };
  }

  onStreamFrame(listener: (frame: StreamFrame) => void): () => void {
    this.streamFrameListeners.add(listener);
    return () => this.streamFrameListeners.delete(listener);
  }

  sendCreditAck(sessionId: string, seq: bigint, payload: Buffer): boolean {
    if (!this.binaryStream || !this.streamSocket) return false;
    this.streamSocket.write(encodeStreamFrame({ kind: StreamKind.CREDIT_ACK, sessionId, seq, payload }));
    return true;
  }

  onDisconnected(listener: (error?: DaemonConnectionError) => void): () => void {
    this.disconnectListeners.add(listener);
    return () => this.disconnectListeners.delete(listener);
  }

  transportStalled(reason: "rpc-timeout" | "attach-marker-timeout" = "rpc-timeout"): void {
    if (!this.connected) return;
    console.warn("[daemon] Transport stalled", { route: this.options.transport?.route ?? "local", reason });
    this.handleDisconnect(this.generation, new DaemonConnectionError("Daemon transport timed out", true, true));
  }

  disconnect(): void {
    const connected = this.connected;
    this.generation += 1;
    this.teardown("Disconnected");
    if (connected) for (const listener of this.disconnectListeners) callDaemonListener(listener);
  }

  private settle(line: unknown): void {
    // Notification rejections travel on the control connection so a later
    // control fence cannot overtake a dropped prefix.
    if (line && typeof line === "object" && "event" in line && line.event === "inputInterrupted") {
      if ("notificationId" in line && typeof line.notificationId === "string") this.receipts.delete(line.notificationId);
      this.emit(line as DaemonEvent);
      return;
    }
    if (!line || typeof line !== "object" || typeof (line as { id?: unknown }).id !== "string") return;
    const reply = line as { id: string; ok: boolean; payload?: unknown; error?: string; code?: string };
    // A valid late reply still proves liveness, even after the caller timed out.
    if (typeof reply.ok === "boolean") this.lastControlActivityAt = performance.now();
    const receipt = this.receipts.get(reply.id);
    if (receipt) {
      this.receipts.delete(reply.id);
      if (!reply.ok || (reply.payload as { resized?: boolean })?.resized === false) {
        this.emit({ type: "event", event: "inputInterrupted", sessionId: receipt.id, terminal: receipt });
      }
      return;
    }
    const pending = this.pending.get(reply.id);
    if (!pending) return;
    this.pending.delete(reply.id);
    pending.cleanup();
    if (reply.ok) {
      if (pending.onListReply && Array.isArray(reply.payload)) callDaemonListener(pending.onListReply, reply.payload);
      if (pending.onInfoReply) callDaemonListener(pending.onInfoReply, reply.payload as DaemonClientRequestMap["info"]["response"]);
      pending.resolve(reply.payload);
    } else pending.reject(new DaemonRequestError(reply.error ?? "Daemon request failed", reply.code));
  }

  /** Reject unsent legacy RPCs and report whether a notification also needs an interruption. */
  cancelLegacyQueue(sessionId: string): boolean {
    let interrupted = false;
    for (const [id, frame] of this.queuedControl) {
      if (frame.legacyTarget !== sessionId) continue;
      this.takeQueuedControl(id);
      const pending = this.pending.get(id);
      if (pending) {
        this.pending.delete(id);
        pending.cleanup();
        pending.reject(new DaemonRequestError("Terminal identity changed", "ESTALE"));
      } else {
        this.receipts.delete(id);
        interrupted = true;
      }
    }
    return interrupted;
  }

  private emit(event: DaemonEvent): void {
    if (!event || typeof event !== "object" || event.type !== "event") return;
    if (event.event === "created" || event.event === "closed" || event.event === "exit") {
      if (this.cancelLegacyQueue(event.sessionId)) {
        this.emit({ type: "event", event: "inputInterrupted", sessionId: event.sessionId });
      }
    }
    this.lastStreamActivityAt = performance.now();
    for (const listener of this.eventListeners) callDaemonListener(listener, event);
    const listeners = this.sessionListeners.get(event.sessionId);
    if (listeners) for (const listener of listeners) callDaemonListener(listener, event);
  }

  private emitStreamFrame(frame: StreamFrame): void {
    const { kind, sessionId, payload, seq } = frame;
    if (kind === StreamKind.DATA) {
      this.emit({ type: "event", event: "data", sessionId, data: payload.toString("utf8"), streamSeq: seq });
    } else if (kind === StreamKind.CONTROL_JSON) {
      const event = JSON.parse(payload.toString("utf8")) as DaemonEvent;
      if (event?.type !== "event" || event.sessionId !== sessionId || event.event === "attached" || event.event === "data") {
        throw new Error("Invalid binary stream control event");
      }
      this.emit({ ...event, streamSeq: seq });
    } else if (kind === StreamKind.ATTACH_BARRIER) {
      const barrier = JSON.parse(payload.toString("utf8"));
      if (!barrier || typeof barrier.attachmentId !== "string" ||
          !Number.isSafeInteger(barrier.generation) || barrier.generation < 0 ||
          !Number.isSafeInteger(barrier.snapshotSeq) || BigInt(barrier.snapshotSeq) !== seq) {
        throw new Error("Invalid binary stream attach barrier");
      }
      this.emit({ type: "event", event: "attached", sessionId, attachmentId: barrier.attachmentId,
        generation: barrier.generation, snapshotSeq: barrier.snapshotSeq, streamSeq: seq });
    } else {
      this.lastStreamActivityAt = performance.now();
      for (const listener of this.streamFrameListeners) callDaemonListener(listener, frame);
    }
  }

  private handleDisconnect(generation: number, error: DaemonConnectionError): void {
    if (generation !== this.generation || !this.identity) return;
    this.teardown(error.message);
    for (const listener of this.disconnectListeners) callDaemonListener(listener, error);
  }

  /** Called on transport loss and at the last control fence before a cut. */
  interruptUnconfirmed(): void {
    const unconfirmed = new Map([...this.receipts.values()].map((terminal) => [JSON.stringify(terminal), terminal]));
    this.receipts.clear();
    for (const terminal of unconfirmed.values()) {
      this.emit({ type: "event", event: "inputInterrupted", sessionId: terminal.id, terminal });
    }
  }

  private teardown(reason: string): void {
    this.checkingHealth = false;
    this.releaseTransport?.();
    this.releaseTransport = undefined;
    this.identity = null;
    this.capabilities.clear();
    this.interruptUnconfirmed();
    this.sessionListeners.clear();
    clearTimeout(this.drainTimer);
    this.drainTimer = undefined;
    this.controlSocket?.off("drain", this.onControlDrain);
    this.queuedControl.clear();
    this.queuedControlBytes = 0;
    this.controlSocket?.destroy();
    this.streamSocket?.destroy();
    this.controlSocket = null;
    this.streamSocket = null;
    for (const [id, pending] of this.pending) {
      pending.cleanup();
      pending.reject(new DaemonConnectionError(reason, true));
      this.pending.delete(id);
    }
  }
}
