import type { ChildProcessWithoutNullStreams } from "node:child_process";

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
  private buffer = "";
  private readonly pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
  private closed?: Error;
  private stderr = "";
  onRequest?: RequestHandler;
  onNotification?: NotificationHandler;

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.receive(chunk));
    child.stderr.setEncoding("utf8");
    // Kept short: the tail explains a crash; Agents can be chatty on stderr.
    child.stderr.on("data", (chunk: string) => { this.stderr = (this.stderr + chunk).slice(-2_000); });
    child.on("error", (error) => this.close(error));
    child.on("exit", (code, signal) => this.close(new Error(`Agent 进程已退出（${signal ?? `退出码 ${code}`}）${this.stderr.trim() ? `：${this.stderr.trim().slice(-500)}` : ""}`)));
    child.stdin.on("error", (error) => this.close(error));
  }

  call<T = any>(method: string, params: unknown, timeoutMs = 60_000): Promise<T> {
    if (this.closed) return Promise.reject(this.closed);
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Agent 没有在 ${Math.round(timeoutMs / 1_000)} 秒内响应 ${method}`));
      }, timeoutMs) : undefined;
      this.pending.set(id, {
        resolve: (value) => { if (timer) clearTimeout(timer); resolve(value); },
        reject: (error) => { if (timer) clearTimeout(timer); reject(error); },
      });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.closed) this.send({ jsonrpc: "2.0", method, params });
  }

  dispose(): void {
    this.close(new Error("ACP 连接已关闭"));
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill();
  }

  private send(message: Record<string, unknown>): void {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private receive(chunk: string): void {
    this.buffer += chunk;
    let index: number;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message: any;
      try { message = JSON.parse(line); } catch { continue; /* not a protocol line */ }
      this.dispatch(message);
    }
  }

  private dispatch(message: any): void {
    if (message.method === undefined && message.id !== undefined) {
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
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
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
  }
}
