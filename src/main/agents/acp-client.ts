import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { EventEmitter } from "node:events";
import { createIncrementalNdjsonFramer, encodeNdjson, NDJSON_MAX_LINE_BYTES } from "../../daemon/shared/ndjson-framer";

const MAX_QUEUED_MESSAGES = 1024;

// A cancelled SSH start or pending pipe write can still fail after dispose. Keep that late
// error harmless without keeping the client, its handlers or the conversation alive.
function guardLateErrors(source: EventEmitter): void {
  if ("closed" in source && source.closed === true) return;
  const ignore = () => {};
  source.on("error", ignore);
  source.once("close", () => source.off("error", ignore));
}

/** A JSON-RPC error answered by the Agent. */
export class AcpError extends Error {
  constructor(message: string, readonly code?: number, readonly data?: unknown) {
    super(message);
    this.name = "AcpError";
  }
}

type RequestHandler = (method: string, params: any) => Promise<unknown>;
type NotificationHandler = (method: string, params: any) => void;

/**
 * Agent Client Protocol over a child process's stdio: one JSON-RPC message per line. The client
 * answers the Agent's requests through `onRequest`; a method it does not handle is refused.
 */
export class AcpClient {
  private nextId = 0;
  private readonly framer = createIncrementalNdjsonFramer(
    (message) => {
      if (!this.closed && message && typeof message === "object") this.dispatch(message);
    },
    (rejected) => {
      // Agents sometimes log to stdout. Keep skipping those lines, but an oversized RPC
      // could be a response to a prompt with no timeout, so fail it immediately.
      if (rejected.kind === "line-too-long") {
        throw new AcpError(`ACP 消息超过 ${rejected.maxLineBytes} 字节上限`);
      }
    },
  );
  private readonly pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
  // Positive keys belong to calls, negative keys to notifications and Agent request replies.
  private readonly queued = new Map<number, { line: string; bytes: number }>();
  private nextOtherId = 0;
  private queuedBytes = 0;
  private waitingForDrain = false;
  private closed?: Error;
  private stderr = "";
  onRequest?: RequestHandler;
  onNotification?: NotificationHandler;

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", this.receive);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", this.receiveStderr);
    child.on("exit", this.onExit);
    for (const source of [child, child.stdin, child.stdout, child.stderr]) source.on("error", this.fail);
  }

  private readonly receive = (chunk: string): void => {
    try {
      this.framer.feed(chunk);
    } catch (error) {
      this.fail(error);
    }
  };

  private readonly receiveStderr = (chunk: string): void => {
    // Detach the short diagnostic tail from potentially large input strings.
    this.stderr = Buffer.from((this.stderr + chunk).slice(-2_000), "utf16le").toString("utf16le");
  };

  private readonly onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    const tail = this.stderr.trim().slice(-500);
    this.close(new Error(`Agent 进程已退出（${signal ?? `退出码 ${code}`}）${tail ? `：${tail}` : ""}`));
  };

  private readonly fail = (error: unknown): void => {
    this.close(error instanceof Error ? error : new Error(String(error)));
    this.stopChild();
  };

  call<T = any>(method: string, params: unknown, timeoutMs = 60_000): Promise<T> {
    if (this.closed) return Promise.reject(this.closed);
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id);
        this.dequeue(id);
        reject(new Error(`Agent 没有在 ${Math.round(timeoutMs / 1_000)} 秒内响应 ${method}`));
      }, timeoutMs) : undefined;
      this.pending.set(id, {
        resolve: (value) => { if (timer) clearTimeout(timer); resolve(value); },
        reject: (error) => { if (timer) clearTimeout(timer); reject(error); },
      });
      this.send({ jsonrpc: "2.0", id, method, params }, id);
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.closed) this.send({ jsonrpc: "2.0", method, params });
  }

  dispose(): void {
    this.close(new Error("ACP 连接已关闭"));
    this.stopChild();
  }

  private stopChild(): void {
    if (!this.child.killed && this.child.exitCode === null && this.child.signalCode === null) this.child.kill();
  }

  private send(message: Record<string, unknown>, callId?: number): void {
    try {
      const line = encodeNdjson(message);
      if (!this.waitingForDrain) {
        this.write(line);
        return;
      }
      const bytes = Buffer.byteLength(line);
      if (this.queued.size >= MAX_QUEUED_MESSAGES || this.queuedBytes + bytes > NDJSON_MAX_LINE_BYTES + 1) {
        throw new AcpError("Agent 还没读完前面的 ACP 消息，发送队列已满");
      }
      this.queued.set(callId ?? --this.nextOtherId, { line, bytes });
      this.queuedBytes += bytes;
    } catch (error) {
      this.fail(error);
    }
  }

  private write(line: string): void {
    if (this.child.stdin.write(line) === false && !this.closed) {
      this.waitingForDrain = true;
      this.child.stdin.once("drain", this.onDrain);
    }
  }

  private dequeue(id: number): void {
    const entry = this.queued.get(id);
    if (entry) {
      this.queuedBytes -= entry.bytes;
      this.queued.delete(id);
    }
  }

  private readonly onDrain = (): void => {
    this.waitingForDrain = false;
    try {
      for (const [id, { line }] of this.queued) {
        this.dequeue(id);
        this.write(line);
        if (this.waitingForDrain || this.closed) break;
      }
    } catch (error) {
      this.fail(error);
    }
  };

  private dispatch(message: any): void {
    if (message.method === undefined && message.id !== undefined) {
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      this.dequeue(message.id);
      if (message.error) waiter.reject(new AcpError(String(message.error.message ?? "Agent 返回错误"), message.error.code, message.error.data));
      else waiter.resolve(message.result);
      return;
    }
    if (typeof message.method !== "string") return;
    if (message.id === undefined) {
      this.onNotification?.(message.method, message.params);
      return;
    }
    const handler = this.onRequest;
    void (async () => {
      try {
        if (!handler) throw new AcpError(`不支持的请求：${message.method}`, -32601);
        const result = await handler(message.method, message.params);
        if (!this.closed) this.send({ jsonrpc: "2.0", id: message.id, result: result ?? null });
      } catch (error) {
        const code = error instanceof AcpError && error.code !== undefined ? error.code : -32603;
        if (!this.closed) this.send({ jsonrpc: "2.0", id: message.id, error: { code, message: error instanceof Error ? error.message : String(error) } });
      }
    })();
  }

  private close(error: Error): void {
    if (this.closed) return;
    this.closed = error;
    const { child } = this;
    child.off("exit", this.onExit);
    child.stdout.off("data", this.receive);
    child.stderr.off("data", this.receiveStderr);
    child.stdin.off("drain", this.onDrain);
    for (const source of [child, child.stdin, child.stdout, child.stderr]) {
      source.off("error", this.fail);
      guardLateErrors(source);
    }
    this.framer.reset();
    this.stderr = "";
    this.onRequest = undefined;
    this.onNotification = undefined;
    this.queued.clear();
    this.queuedBytes = 0;
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
  }
}
