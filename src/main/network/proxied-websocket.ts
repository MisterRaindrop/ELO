import { randomBytes, createHash } from "node:crypto";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import * as tls from "node:tls";
import { parseChromiumProxyDirective } from "../../shared/network/network-proxy";
import { builtinSocket, type ChatSocket, type ChatSocketFactory } from "../connectors/chat-http";
import { currentNetworkProxySettings } from "../login-environment";
import { getElectronProxyCredentialsForChallenge } from "./electron-proxy-credentials";
import { getMainHttpClient } from "./http-client";
import { awaitProxySessionApplication } from "./proxy-settings";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const PROXY_HANDSHAKE_TIMEOUT_MS = 15_000;
const DEFAULT_PROXY_PORTS: Record<string, number> = {
  "http:": 80,
  "https:": 443,
  "socks:": 1080,
  "socks4:": 1080,
  "socks5:": 1080,
  "socks5h:": 1080,
};

type SocketEventType = "open" | "close" | "error" | "message";
type SocketListener = (event: { data?: unknown; code?: number; reason?: string }) => void;

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function buildMaskedFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
    mask.copy(header, 2);
  } else if (len < 65536) {
    header = Buffer.alloc(8);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    mask.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) {
    masked[i] = payload[i]! ^ mask[i & 3]!;
  }
  return Buffer.concat([header, masked]);
}

function openHttpConnectTunnel(
  proxy: URL,
  targetHost: string,
  targetPort: number,
  authHeader: string | undefined,
): Promise<net.Socket> {
  const proxyHost = stripIpv6Brackets(proxy.hostname);
  const proxyPort = proxy.port ? Number(proxy.port) : (DEFAULT_PROXY_PORTS[proxy.protocol] ?? 80);
  const transport = proxy.protocol === "https:" ? https : http;
  const authority = net.isIPv6(targetHost) ? `[${targetHost}]:${targetPort}` : `${targetHost}:${targetPort}`;
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = transport.request({
      hostname: proxyHost,
      port: proxyPort,
      method: "CONNECT",
      path: authority,
      headers: {
        Host: authority,
        ...(authHeader ? { "Proxy-Authorization": authHeader } : {}),
      },
    });
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.setTimeout(PROXY_HANDSHAKE_TIMEOUT_MS, () => req.destroy(new Error("Proxy CONNECT timed out")));
    req.once("connect", (res, socket, head) => {
      if (settled) {
        socket.destroy();
        return;
      }
      settled = true;
      req.setTimeout(0);
      socket.setTimeout(0);
      if ((res.statusCode ?? 502) !== 200) {
        socket.destroy();
        reject(new Error(`Proxy CONNECT failed (HTTP ${res.statusCode ?? 502})`));
        return;
      }
      if (head.length > 0) socket.unshift(head);
      resolve(socket);
    });
    req.once("error", fail);
    req.once("close", () => fail(new Error("Proxy closed before CONNECT completed")));
    req.end();
  });
}

function openSocks4aTunnel(proxy: URL, targetHost: string, targetPort: number): Promise<net.Socket> {
  const proxyHost = stripIpv6Brackets(proxy.hostname);
  const proxyPort = proxy.port ? Number(proxy.port) : 1080;
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: proxyHost, port: proxyPort });
    let buffer = Buffer.alloc(0);
    let settled = false;
    const cleanup = (): void => {
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("end", onEof);
      socket.off("close", onEof);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(error);
    };
    const onError = (error: Error): void => fail(error);
    const onEof = (): void => fail(new Error("SOCKS4 proxy closed before handshake completed"));
    socket.setTimeout(PROXY_HANDSHAKE_TIMEOUT_MS, () => fail(new Error("SOCKS4 handshake timed out")));
    socket.once("error", onError);
    socket.once("end", onEof);
    socket.once("close", onEof);
    socket.once("connect", () => {
      const ipMatch = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/u.exec(targetHost);
      const isIpv4 = ipMatch !== null && ipMatch.slice(1).every((octet) => Number(octet) <= 255);
      if (isIpv4) {
        const req = Buffer.alloc(9);
        req[0] = 0x04; // VER
        req[1] = 0x01; // CONNECT
        req.writeUInt16BE(targetPort, 2);
        req[4] = Number(ipMatch[1]);
        req[5] = Number(ipMatch[2]);
        req[6] = Number(ipMatch[3]);
        req[7] = Number(ipMatch[4]);
        req[8] = 0x00; // empty userid
        socket.write(req);
      } else {
        // SOCKS4a: fake IP 0.0.0.1 + NUL-terminated hostname for remote DNS resolution.
        const hostBytes = Buffer.from(targetHost, "utf8");
        const req = Buffer.alloc(9 + hostBytes.length + 1);
        req[0] = 0x04;
        req[1] = 0x01;
        req.writeUInt16BE(targetPort, 2);
        req[4] = 0x00;
        req[5] = 0x00;
        req[6] = 0x00;
        req[7] = 0x01;
        req[8] = 0x00; // empty userid
        hostBytes.copy(req, 9);
        req[9 + hostBytes.length] = 0x00;
        socket.write(req);
      }
    });
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 8) return;
      if (buffer[1] !== 0x5a) {
        fail(new Error(`SOCKS4 CONNECT rejected (${buffer[1]})`));
        return;
      }
      settled = true;
      const leftover = buffer.subarray(8);
      cleanup();
      socket.setTimeout(0);
      if (leftover.length > 0) socket.unshift(leftover);
      resolve(socket);
    };
    socket.on("data", onData);
  });
}

function openSocks5Tunnel(proxy: URL, targetHost: string, targetPort: number): Promise<net.Socket> {
  const proxyHost = stripIpv6Brackets(proxy.hostname);
  const proxyPort = proxy.port ? Number(proxy.port) : 1080;
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: proxyHost, port: proxyPort });
    let buffer = Buffer.alloc(0);
    let stage: "greeting" | "connect" = "greeting";
    let settled = false;
    const cleanup = (): void => {
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("end", onEof);
      socket.off("close", onEof);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(error);
    };
    const onError = (error: Error): void => fail(error);
    const onEof = (): void => fail(new Error("SOCKS5 proxy closed before handshake completed"));
    socket.setTimeout(PROXY_HANDSHAKE_TIMEOUT_MS, () => fail(new Error("SOCKS5 handshake timed out")));
    socket.once("error", onError);
    socket.once("end", onEof);
    socket.once("close", onEof);
    socket.once("connect", () => {
      // Version 5, 1 auth method, 0x00 = no authentication (matches Chromium's SOCKS5 support).
      socket.write(Buffer.from([0x05, 0x01, 0x00]));
    });
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === "greeting") {
        if (buffer.length < 2) return;
        if (buffer[0] !== 0x05 || buffer[1] !== 0x00) {
          fail(new Error(`SOCKS5 rejected no-auth handshake (${buffer[1]})`));
          return;
        }
        buffer = buffer.subarray(2);
        stage = "connect";
        const hostBytes = Buffer.from(targetHost, "utf8");
        if (hostBytes.length > 255) {
          fail(new Error("SOCKS5 hostname too long"));
          return;
        }
        const req = Buffer.alloc(4 + 1 + hostBytes.length + 2);
        req[0] = 0x05;
        req[1] = 0x01; // CONNECT
        req[2] = 0x00;
        req[3] = 0x03; // DOMAINNAME (remote DNS)
        req[4] = hostBytes.length;
        hostBytes.copy(req, 5);
        req.writeUInt16BE(targetPort, 5 + hostBytes.length);
        socket.write(req);
      }
      if (stage === "connect") {
        if (buffer.length < 4) return;
        if (buffer[0] !== 0x05 || buffer[1] !== 0x00) {
          fail(new Error(`SOCKS5 CONNECT failed (${buffer[1]})`));
          return;
        }
        const atyp = buffer[3];
        const needed =
          atyp === 0x01 ? 10 : atyp === 0x04 ? 22 : atyp === 0x03 ? (buffer.length < 5 ? Infinity : 7 + buffer[4]!) : Infinity;
        if (!Number.isFinite(needed)) {
          if (atyp !== 0x03) fail(new Error(`Unsupported SOCKS5 address type (${atyp})`));
          return;
        }
        if (buffer.length < needed) return;
        settled = true;
        const leftover = buffer.subarray(needed);
        cleanup();
        socket.setTimeout(0);
        if (leftover.length > 0) socket.unshift(leftover);
        resolve(socket);
      }
    };
    socket.on("data", onData);
  });
}

/**
 * Minimal RFC 6455 client WebSocket routed over an HTTP(S) CONNECT or SOCKS5 proxy,
 * falling back to Node's built-in `WebSocket` when routing is `DIRECT`.
 */
class ProxiedChatSocket implements ChatSocket {
  readyState = 0; // CONNECTING
  private readonly listeners = new Map<SocketEventType, Set<SocketListener>>();
  private delegate: ChatSocket | null = null;
  private socket: net.Socket | tls.TLSSocket | null = null;
  private tlsTunnel: net.Socket | null = null;
  private cleanupHandshake: (() => void) | null = null;
  private closed = false;
  private closeCode = 1006;
  private closeReason = "";
  private rxBuffer = Buffer.alloc(0);
  private fragOpcode: number | null = null;
  private fragChunks: Buffer[] = [];
  private fragBytes = 0;

  constructor(
    private readonly url: string,
    private readonly resolveProxyUrl: (httpUrl: string) => Promise<{ proxyUrl?: string; authHeader?: string }>,
  ) {
    void this.connect();
  }

  addEventListener(type: SocketEventType, listener: SocketListener): void {
    let bucket = this.listeners.get(type);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(type, bucket);
    }
    bucket.add(listener);
  }

  private emit(type: SocketEventType, event: { data?: unknown; code?: number; reason?: string } = {}): void {
    const bucket = this.listeners.get(type);
    if (!bucket) return;
    for (const listener of bucket) {
      try {
        listener(event);
      } catch {
        // Isolate listener exceptions like DOM EventTarget.
      }
    }
  }

  send(data: string): void {
    if (this.delegate) {
      this.delegate.send(data);
      return;
    }
    if (this.readyState !== 1 || !this.socket) return;
    this.socket.write(buildMaskedFrame(0x01, Buffer.from(data, "utf8")));
  }

  close(code = 1000, reason = ""): void {
    if (this.delegate) {
      this.delegate.close(code, reason);
      return;
    }
    if (this.closed) return;
    this.closeCode = code;
    this.closeReason = reason;
    if (this.readyState === 1 && this.socket) {
      this.readyState = 2; // CLOSING
      const reasonBuf = Buffer.from(reason, "utf8").subarray(0, 123);
      const payload = Buffer.alloc(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      try {
        this.socket.write(buildMaskedFrame(0x08, payload));
      } catch {
        // Ignore write error while closing.
      }
      this.socket.end();
    } else {
      this.finishClose(code, reason);
    }
  }

  private finishClose(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3; // CLOSED
    this.cleanupHandshake?.();
    const streams = [this.socket, this.tlsTunnel];
    this.socket = null;
    this.tlsTunnel = null;
    for (const stream of streams) {
      try {
        if (stream && !stream.destroyed) stream.destroy();
      } catch {
        // Ignore destroy errors.
      }
    }
    this.emit("close", { code, reason });
  }

  private fail(error: unknown): void {
    if (this.closed) return;
    this.emit("error", { data: error });
    this.finishClose(1006, error instanceof Error ? error.message : String(error));
  }

  private async connect(): Promise<void> {
    let target: URL;
    try {
      target = new URL(this.url);
    } catch (error) {
      this.fail(error);
      return;
    }
    const isSecure = target.protocol === "wss:";
    if (target.protocol !== "wss:" && target.protocol !== "ws:") {
      this.fail(new Error(`Unsupported WebSocket protocol: ${target.protocol}`));
      return;
    }
    const httpUrl = `${isSecure ? "https:" : "http:"}//${target.host}${target.pathname}${target.search}`;

    let resolved: { proxyUrl?: string; authHeader?: string };
    try {
      resolved = await this.resolveProxyUrl(httpUrl);
    } catch (error) {
      this.fail(error);
      return;
    }
    if (this.closed) return;

    if (!resolved.proxyUrl) {
      let direct: ChatSocket;
      try {
        direct = builtinSocket(this.url);
      } catch (error) {
        this.fail(error);
        return;
      }
      this.delegate = direct;
      direct.addEventListener("open", (event) => {
        this.readyState = direct.readyState;
        this.emit("open", event);
      });
      direct.addEventListener("message", (event) => this.emit("message", event));
      direct.addEventListener("error", (event) => this.emit("error", event));
      direct.addEventListener("close", (event) => {
        this.closed = true;
        this.readyState = 3;
        this.emit("close", event);
      });
      return;
    }

    try {
      const proxy = new URL(resolved.proxyUrl);
      const targetHost = stripIpv6Brackets(target.hostname);
      const targetPort = target.port ? Number(target.port) : isSecure ? 443 : 80;
      let tunnel: net.Socket;
      if (proxy.protocol === "http:" || proxy.protocol === "https:") {
        tunnel = await openHttpConnectTunnel(proxy, targetHost, targetPort, resolved.authHeader);
      } else if (proxy.protocol === "socks5:" || proxy.protocol === "socks5h:") {
        tunnel = await openSocks5Tunnel(proxy, targetHost, targetPort);
      } else if (proxy.protocol === "socks4:" || proxy.protocol === "socks:") {
        tunnel = await openSocks4aTunnel(proxy, targetHost, targetPort);
      } else {
        throw new Error(`Unsupported WebSocket proxy protocol: ${proxy.protocol}`);
      }
      if (this.closed) {
        tunnel.destroy();
        return;
      }

      this.socket = tunnel;
      this.listenForSocketErrors(tunnel);
      if (isSecure) {
        this.startTlsHandshake(tunnel, target, targetHost);
      } else {
        this.performHandshake(tunnel, target);
      }
    } catch (error) {
      this.fail(error);
    }
  }

  private listenForSocketErrors(stream: net.Socket): void {
    // A queued transport error can still arrive between destroy() and 'close'.
    const onError = (error: Error): void => this.fail(error);
    stream.on("error", onError);
    stream.once("close", () => stream.off("error", onError));
  }

  private watchHandshake(
    stream: net.Socket,
    timeoutMessage: string,
    closedMessage: string,
    removeHandshakeListener: () => void,
  ): () => void {
    const onDisconnect = (): void => this.fail(new Error(closedMessage));
    const timer = setTimeout(() => this.fail(new Error(timeoutMessage)), PROXY_HANDSHAKE_TIMEOUT_MS);
    const cleanup = (): void => {
      clearTimeout(timer);
      removeHandshakeListener();
      stream.off("end", onDisconnect);
      stream.off("close", onDisconnect);
      this.cleanupHandshake = null;
    };
    stream.once("end", onDisconnect);
    stream.once("close", onDisconnect);
    this.cleanupHandshake = cleanup;
    return cleanup;
  }

  private startTlsHandshake(tunnel: net.Socket, target: URL, targetHost: string): void {
    const stream = tls.connect({
      socket: tunnel,
      ...(!net.isIP(targetHost) ? { servername: targetHost } : {}),
    });
    this.tlsTunnel = tunnel;
    this.socket = stream;
    this.listenForSocketErrors(stream);
    const onSecureConnect = (): void => {
      cleanup();
      try {
        this.performHandshake(stream, target);
      } catch (error) {
        this.fail(error);
      }
    };
    const cleanup = this.watchHandshake(
      stream,
      "TLS handshake timed out",
      "WebSocket proxy closed during TLS handshake",
      () => stream.off("secureConnect", onSecureConnect),
    );
    stream.once("secureConnect", onSecureConnect);
  }

  private performHandshake(stream: net.Socket, target: URL): void {
    const key = randomBytes(16).toString("base64");
    const expectedAccept = createHash("sha1").update(`${key}${WS_GUID}`).digest("base64");
    const path = `${target.pathname || "/"}${target.search}`;
    const requestText = [
      `GET ${path} HTTP/1.1`,
      `Host: ${target.host}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${key}`,
      "Sec-WebSocket-Version: 13",
      "",
      "",
    ].join("\r\n");

    let headerBuf = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const boundary = headerBuf.indexOf("\r\n\r\n");
      if (boundary < 0) {
        if (headerBuf.length > 32 * 1024) {
          this.fail(new Error("WebSocket handshake headers too large"));
        }
        return;
      }
      const headerText = headerBuf.subarray(0, boundary).toString("latin1");
      const lines = headerText.split("\r\n");
      if (!/^HTTP\/1\.[01]\s+101\b/iu.test(lines[0] ?? "")) {
        this.fail(new Error(`WebSocket upgrade failed: ${lines[0] ?? "unknown"}`));
        return;
      }
      const acceptLine = lines.find((line) => line.toLowerCase().startsWith("sec-websocket-accept:"));
      const acceptValue = acceptLine?.slice(acceptLine.indexOf(":") + 1).trim();
      if (acceptValue !== expectedAccept) {
        this.fail(new Error("WebSocket Sec-WebSocket-Accept mismatch"));
        return;
      }
      cleanup();
      this.attachOpenStream(stream, headerBuf.subarray(boundary + 4));
    };
    const cleanup = this.watchHandshake(
      stream,
      "WebSocket upgrade handshake timed out",
      "WebSocket proxy closed during handshake",
      () => stream.off("data", onData),
    );
    stream.on("data", onData);
    stream.write(requestText);
  }

  private attachOpenStream(stream: net.Socket | tls.TLSSocket, initialData: Buffer): void {
    this.readyState = 1; // OPEN
    stream.on("data", (chunk: Buffer) => this.consumeFrames(chunk));
    stream.on("close", () => this.finishClose(this.closeCode, this.closeReason));
    this.emit("open");
    if (initialData.length > 0) {
      this.consumeFrames(initialData);
    }
  }

  private consumeFrames(chunk: Buffer): void {
    if (this.closed) return;
    this.rxBuffer = Buffer.concat([this.rxBuffer, chunk]);
    while (this.rxBuffer.length >= 2) {
      const b0 = this.rxBuffer[0]!;
      const b1 = this.rxBuffer[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let length = b1 & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.rxBuffer.length < 4) return;
        length = this.rxBuffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.rxBuffer.length < 10) return;
        const bigLen = this.rxBuffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_FRAME_BYTES)) {
          this.fail(new Error("WebSocket frame too large"));
          return;
        }
        length = Number(bigLen);
        offset = 10;
      }
      if (length > MAX_FRAME_BYTES) {
        this.fail(new Error("WebSocket frame too large"));
        return;
      }
      const maskLen = masked ? 4 : 0;
      if (this.rxBuffer.length < offset + maskLen + length) return;
      let payload = this.rxBuffer.subarray(offset + maskLen, offset + maskLen + length);
      if (masked) {
        const mask = this.rxBuffer.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(length);
        for (let i = 0; i < length; i += 1) {
          unmasked[i] = payload[i]! ^ mask[i & 3]!;
        }
        payload = unmasked;
      }
      this.rxBuffer = this.rxBuffer.subarray(offset + maskLen + length);
      this.handleFrame(fin, opcode, payload);
      if (this.closed) return;
    }
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode === 0x09) {
      // Ping -> reply with Pong.
      if (this.readyState === 1 && this.socket) {
        this.socket.write(buildMaskedFrame(0x0a, payload));
      }
      return;
    }
    if (opcode === 0x0a) {
      // Pong: ignore.
      return;
    }
    if (opcode === 0x08) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
      const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
      this.closeCode = code;
      this.closeReason = reason;
      if (this.readyState === 1 && this.socket) {
        try {
          this.socket.write(buildMaskedFrame(0x08, payload.subarray(0, 125)));
        } catch {
          // Ignore close echo errors.
        }
      }
      this.finishClose(code, reason);
      return;
    }
    if (opcode === 0x01 || opcode === 0x02) {
      if (fin) {
        this.emit("message", { data: opcode === 0x01 ? payload.toString("utf8") : payload });
      } else {
        this.fragOpcode = opcode;
        this.fragChunks = [payload];
        this.fragBytes = payload.length;
      }
      return;
    }
    if (opcode === 0x00 && this.fragOpcode !== null) {
      this.fragBytes += payload.length;
      if (this.fragBytes > MAX_FRAME_BYTES) {
        this.fail(new Error("Fragmented WebSocket message too large"));
        return;
      }
      this.fragChunks.push(payload);
      if (fin) {
        const joined = Buffer.concat(this.fragChunks);
        const completeOpcode = this.fragOpcode;
        this.fragOpcode = null;
        this.fragChunks = [];
        this.fragBytes = 0;
        this.emit("message", { data: completeOpcode === 0x01 ? joined.toString("utf8") : joined });
      }
    }
  }
}

function basicProxyAuthHeader(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
}

async function resolveDefaultWebSocketProxy(httpUrl: string): Promise<{ proxyUrl?: string; authHeader?: string }> {
  const proxySession = getMainHttpClient().proxySession();
  if (proxySession) {
    const ready = await awaitProxySessionApplication(proxySession);
    if (!ready) {
      throw new Error("Proxy session failed to apply");
    }
    const resolved = await proxySession.resolveProxy(httpUrl);
    const proxyUrl = parseChromiumProxyDirective(resolved);
    if (!proxyUrl) return {};
    const parsed = new URL(proxyUrl);
    const port = parsed.port ? Number(parsed.port) : (DEFAULT_PROXY_PORTS[parsed.protocol] ?? 0);
    const creds = getElectronProxyCredentialsForChallenge(proxySession, {
      isProxy: true,
      host: parsed.hostname,
      port,
    });
    return {
      proxyUrl,
      ...(creds ? { authHeader: basicProxyAuthHeader(creds.username, creds.password) } : {}),
    };
  }
  const configured = currentNetworkProxySettings().httpProxyUrl?.trim();
  if (!configured) return {};
  const parsed = new URL(configured);
  const authHeader =
    parsed.username || parsed.password
      ? basicProxyAuthHeader(decodeURIComponent(parsed.username), decodeURIComponent(parsed.password))
      : undefined;
  return { proxyUrl: configured, ...(authHeader ? { authHeader } : {}) };
}

/** Creates a `ChatSocketFactory` that respects Moshi's global/system proxy settings. */
export function createProxiedChatSocketFactory(
  resolver: (httpUrl: string) => Promise<{ proxyUrl?: string; authHeader?: string }> = resolveDefaultWebSocketProxy,
): ChatSocketFactory {
  return (url: string) => new ProxiedChatSocket(url, resolver);
}
