import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { Duplex } from "node:stream";
import type { RelayMuxStream } from "./stream-mux";
import type { RelaySessionMetadata } from "./relay-transport";

export class MuxStreamSocket extends Duplex {
  readonly remoteAddress: string;
  private timeoutMs = 0;
  private inactivityTimer?: NodeJS.Timeout;
  private readSize = 0;
  private eof = false;

  constructor(readonly stream: RelayMuxStream, connectionId: string, readonly metadata?: RelaySessionMetadata) {
    super({ allowHalfOpen: true, highWaterMark: 32 * 1024 });
    this.remoteAddress = `relay:${connectionId}:${stream.id}`;
    stream.on("readable", this.onReadable);
    stream.on("reset", this.onReset);
  }

  setTimeout(ms: number, callback?: () => void): this {
    if (!Number.isFinite(ms) || ms < 0) throw new RangeError("Invalid socket timeout");
    this.timeoutMs = ms;
    if (callback) {
      if (ms === 0) this.removeListener("timeout", callback);
      else this.once("timeout", callback);
    }
    this.touch();
    return this;
  }

  setNoDelay(): this { return this; }
  setKeepAlive(): this { return this; }
  get unacknowledgedWriteBytes(): number { return this.stream.unacknowledgedWriteBytes; }
  ref(): this { this.inactivityTimer?.ref(); return this; }
  unref(): this { this.inactivityTimer?.unref(); return this; }

  override emit(event: string | symbol, ...args: unknown[]): boolean {
    // Readable emits data both for flowing reads and explicit read() calls.
    // Returning credit when push() buffers bytes would bypass backpressure.
    if (event === "data") {
      const chunk = args[0];
      const size = Buffer.isBuffer(chunk) ? chunk.length
        : typeof chunk === "string" ? Buffer.byteLength(chunk, this.readableEncoding ?? undefined) : 0;
      try {
        if (size) this.stream.acknowledge(size);
      } catch (error) {
        this.destroy(error instanceof Error ? error : new Error(String(error)));
        return false;
      }
    }
    return super.emit(event, ...args);
  }

  override _read(size: number): void {
    this.readSize = size;
    this.onReadable();
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.touch();
    void this.stream.send(chunk).then(() => { this.touch(); callback(); }, callback);
  }

  override _writev(chunks: { chunk: Buffer; encoding: BufferEncoding }[], callback: (error?: Error | null) => void): void {
    // Node corks an HTTP chunk's length, delimiters and body together.
    this._write(Buffer.concat(chunks.map(({ chunk }) => chunk)), "utf8", callback);
  }

  override _final(callback: (error?: Error | null) => void): void {
    void this.stream.end().then(() => callback(), callback);
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    clearTimeout(this.inactivityTimer);
    this.stream.off("readable", this.onReadable);
    this.stream.off("reset", this.onReset);
    if (error || !this.stream.ended || !this.stream.writableEnded) this.stream.reset();
    callback(error);
  }

  private readonly onReset = (error: Error) => { this.destroy(error); };

  private readonly onReadable = () => {
    if (this.destroyed || this.eof) return;
    if (this.readSize > 0) {
      const data = this.stream.take(this.readSize);
      if (data) {
        this.readSize = 0;
        this.touch();
        this.push(data);
      }
    }
    if (this.stream.ended && !this.eof) {
      this.eof = true;
      this.push(null);
    }
  };

  private touch(): void {
    clearTimeout(this.inactivityTimer);
    this.inactivityTimer = this.timeoutMs > 0 ? setTimeout(() => this.emit("timeout"), this.timeoutMs).unref() : undefined;
  }
}

type RequestDeadline = {
  body?: NodeJS.Timeout;
  onEnd: () => void;
  onResponseEnd: () => void;
  request: IncomingMessage;
  response: ServerResponse;
};
type SocketDeadlines = {
  header?: NodeJS.Timeout;
  idle?: NodeJS.Timeout;
  requests: Set<RequestDeadline>;
};

export class MuxHttpBridge {
  private readonly sockets = new Map<MuxStreamSocket, SocketDeadlines>();
  private stopped = false;

  constructor(
    private readonly server: Server,
    private readonly timeouts = { header: 10_000, body: 5 * 60_000, idle: 30_000 },
  ) {
    server.prependListener("request", this.onRequest);
  }

  attach(stream: RelayMuxStream, connection: string | RelaySessionMetadata): MuxStreamSocket {
    const socket = typeof connection === "string" ? new MuxStreamSocket(stream, connection)
      : new MuxStreamSocket(stream, connection.connectionId, connection);
    if (this.stopped) {
      socket.destroy();
      return socket;
    }
    const deadlines: SocketDeadlines = { requests: new Set() };
    this.sockets.set(socket, deadlines);
    this.armHeader(socket, deadlines);
    socket.on("data", () => {
      if (deadlines.idle) {
        clearTimeout(deadlines.idle);
        deadlines.idle = undefined;
      }
      if (!deadlines.header && [...deadlines.requests].every(({ request }) => request.complete)) {
        this.armHeader(socket, deadlines);
      }
    });
    socket.once("close", () => {
      clearTimeout(deadlines.header);
      clearTimeout(deadlines.idle);
      for (const entry of deadlines.requests) {
        clearTimeout(entry.body);
        entry.request.off("end", entry.onEnd);
        entry.response.off("finish", entry.onResponseEnd);
        entry.response.off("close", entry.onResponseEnd);
      }
      deadlines.requests.clear();
      this.sockets.delete(socket);
    });
    this.server.emit("connection", socket);
    return socket;
  }

  close(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.server.off("request", this.onRequest);
    for (const socket of this.sockets.keys()) socket.destroy();
  }

  get size(): number { return this.sockets.size; }

  private armHeader(socket: MuxStreamSocket, deadlines: SocketDeadlines): void {
    deadlines.header = setTimeout(() => socket.destroy(new Error("Relay HTTP header timeout")), this.timeouts.header).unref();
  }

  private readonly onRequest = (request: IncomingMessage, response: ServerResponse) => {
    const socket = request.socket;
    if (!(socket instanceof MuxStreamSocket)) return;
    const deadlines = this.sockets.get(socket);
    if (!deadlines) return;
    clearTimeout(deadlines.header);
    deadlines.header = undefined;
    let bodyDone = false;
    let responseDone = false;
    const cleanup = () => {
      if (!bodyDone || !responseDone) return;
      deadlines.requests.delete(entry);
      if (!socket.destroyed && deadlines.requests.size === 0 && !deadlines.header) {
        deadlines.idle = setTimeout(() => socket.destroy(), this.timeouts.idle).unref();
      }
    };
    const entry: RequestDeadline = {
      request,
      response,
      onEnd: () => {
        bodyDone = true;
        clearTimeout(entry.body);
        request.off("end", entry.onEnd);
        cleanup();
      },
      onResponseEnd: () => {
        responseDone = true;
        response.off("finish", entry.onResponseEnd);
        response.off("close", entry.onResponseEnd);
        if (request.complete) entry.onEnd();
        else cleanup();
      },
    };
    deadlines.requests.add(entry);
    entry.body = setTimeout(() => {
      if (!request.complete) socket.destroy(new Error("Relay HTTP body timeout"));
      else entry.onEnd();
    }, this.timeouts.body).unref();
    request.once("end", entry.onEnd);
    response.once("finish", entry.onResponseEnd);
    response.once("close", entry.onResponseEnd);
  };
}
