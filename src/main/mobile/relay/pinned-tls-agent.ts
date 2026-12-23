import { createHash, timingSafeEqual } from "node:crypto";
import { Agent, type RequestOptions } from "node:https";
import type { Duplex } from "node:stream";
import { connect, type TLSSocket } from "node:tls";
import WebSocket from "ws";
import { MAX_RELAY_MESSAGE } from "./noise-nk";

const ignoreSocketError = () => {};

export interface RelayWebSocketOptions {
  handshakeTimeout?: number;
  signal?: AbortSignal;
}

interface RelayRequestOptions extends RequestOptions {
  relaySignal?: AbortSignal;
}

export function createRelayWebSocket(
  url: string | URL, agent: Agent, headers?: Record<string, string>, options?: RelayWebSocketOptions,
): WebSocket {
  return new WebSocket(url, {
    agent,
    headers,
    maxPayload: MAX_RELAY_MESSAGE,
    perMessageDeflate: false,
    followRedirects: false,
    handshakeTimeout: options?.handshakeTimeout ?? 10_000,
    ...(options?.signal ? { signal: options.signal, relaySignal: options.signal } : {}),
  } as WebSocket.ClientOptions);
}

export class PinnedTLSAgent extends Agent {
  private readonly fingerprint: Buffer;
  private readonly handshakes = new Set<TLSSocket>();

  constructor(fingerprint: string, private readonly handshakeTimeoutMs = 10_000) {
    super({ maxCachedSessions: 0 });
    if (!/^[a-f\d]{64}$/i.test(fingerprint)) throw new Error("Invalid relay TLS fingerprint");
    this.fingerprint = Buffer.from(fingerprint, "hex");
  }

  get activeHandshakeCount(): number {
    return this.handshakes.size;
  }

  override createConnection(
    options: RelayRequestOptions, callback?: (error: Error | null, stream: Duplex) => void,
  ): undefined {
    if (!callback) throw new Error("Pinned TLS requires an asynchronous Agent callback");
    const signal = options.relaySignal ?? options.signal;
    if (signal?.aborted) {
      queueMicrotask(() => (callback as (error: Error) => void)(new Error("Relay TLS handshake aborted")));
      return undefined;
    }
    const timeoutMs = typeof options.timeout === "number" && options.timeout > 0
      ? Math.min(options.timeout, this.handshakeTimeoutMs)
      : this.handshakeTimeoutMs;
    const socket = connect({
      host: options.host ?? options.hostname ?? undefined,
      port: Number(options.port ?? 443),
      servername: undefined,
      rejectUnauthorized: false,
      minVersion: "TLSv1.3",
      ALPNProtocols: ["http/1.1"],
      session: undefined,
    });
    this.handshakes.add(socket);
    const timer = setTimeout(() => finish(new Error("Relay TLS handshake timed out")), timeoutMs);
    timer.unref();
    const onClose = () => finish(new Error("Relay TLS closed during handshake"));
    const onAbort = () => finish(new Error("Relay TLS handshake aborted"));
    const onSecure = () => {
      const raw = socket.getPeerCertificate(false)?.raw;
      const match = raw && timingSafeEqual(createHash("sha256").update(raw).digest(), this.fingerprint);
      finish(match ? null : new Error("Relay TLS fingerprint mismatch"));
    };
    const finish = (error: Error | null) => {
      if (!this.handshakes.delete(socket)) return;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket.on("error", ignoreSocketError);
      socket.once("close", () => socket.removeListener("error", ignoreSocketError));
      socket.removeListener("error", finish);
      socket.removeListener("close", onClose);
      socket.removeListener("secureConnect", onSecure);
      if (error) {
        socket.destroy();
        (callback as (error: Error) => void)(error);
      } else {
        callback(null, socket);
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("error", finish);
    socket.once("close", onClose);
    socket.once("secureConnect", onSecure);
    // Returning any socket here would let Agent send HTTP before authentication.
    return undefined;
  }

  override destroy(): void {
    for (const socket of this.handshakes) socket.destroy();
    super.destroy();
  }
}
