import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, join } from "node:path";
import { EventEmitter } from "node:events";
import { redactVoiceSecrets } from "../../shared/voice";
import { currentProxyKey, loginEnvironment, withLoopbackNoProxy } from "../login-environment";

type RpcMessage = { id?: number | string; method?: string; params?: any; result?: any; error?: { code: number; message?: string } };

export function codexError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(redactVoiceSecrets(message).slice(0, 600));
}

/** Public JSONL app-server protocol. Codex owns login and token refresh. */
export class CodexRpc extends EventEmitter {
  private child?: ChildProcessWithoutNullStreams;
  private starting?: Promise<void>;
  private counter = 0;
  private pending = new Map<number, { resolve(value: any): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  private buffer = "";
  private disposed = false;
  private generation = 0;
  /** The proxy setting the running app-server was started with. */
  private startedProxy?: string;
  handleRequest?: (method: string, params: any) => Promise<unknown>;

  /** `launch` starts the app-server elsewhere (e.g. over SSH); by default it runs the local Codex. */
  constructor(
    private readonly launch?: () => Promise<ChildProcessWithoutNullStreams>,
    private readonly extraEnv?: Record<string, string>,
  ) {
    super();
  }

  private async executable(env: NodeJS.ProcessEnv): Promise<string> {
    const directories = [...(env.PATH ?? "").split(delimiter), "/opt/homebrew/bin", "/usr/local/bin"];
    for (const directory of directories.filter(Boolean)) {
      const path = join(directory, "codex");
      try { await access(path, constants.X_OK); return path; } catch { /* try next installed location */ }
    }
    throw new Error("未找到 Codex CLI。请先安装或更新 Codex，再刷新登录状态。");
  }

  async ready(): Promise<void> {
    if (this.disposed) throw new Error("订阅连接已关闭。");
    if (!this.starting) {
      const task = this.start().catch((error) => {
        if (this.starting === task) { this.starting = undefined; this.closeChild(codexError(error)); }
        throw error;
      });
      this.starting = task;
    }
    return this.starting;
  }

  /** Notification listeners that stay for the connection's whole life (set by the owner that adds them). */
  baseListeners = 0;
  private holds = 0;

  /**
   * Runs one whole operation (several calls with waits between them) on this connection. When the
   * proxy setting changed since the app-server started, it is replaced first, but only if nothing
   * is using it: no other operation, call in flight, or voice thread listening.
   */
  async hold<T>(work: () => Promise<T>): Promise<T> {
    if (this.holds === 0 && this.child && this.startedProxy !== currentProxyKey() && this.pending.size === 0
      && this.listenerCount("notification") <= this.baseListeners && this.listenerCount("disconnected") === 0) {
      this.reset();
    }
    this.holds += 1;
    try {
      return await work();
    } finally {
      this.holds -= 1;
    }
  }

  private async start(): Promise<void> {
    const generation = this.generation;
    this.startedProxy = currentProxyKey();
    let child: ChildProcessWithoutNullStreams;
    if (this.launch) {
      child = await this.launch();
      if (this.disposed || generation !== this.generation) { child.kill(); throw new Error("订阅连接已关闭。"); }
    } else {
      // Opened from Finder or the Dock, Moshi lacks the shell's PATH and proxy settings.
      // Loopback stays off the proxy: Moshi's own MCP and Control servers listen on 127.0.0.1.
      const baseEnv = await loginEnvironment();
      const env = withLoopbackNoProxy(this.extraEnv ? { ...baseEnv, ...this.extraEnv } : baseEnv);
      const executable = await this.executable(env);
      if (this.disposed || generation !== this.generation) throw new Error("订阅连接已关闭。");
      child = spawn(executable, ["app-server", "--stdio", "-c", 'forced_login_method="chatgpt"'], { stdio: "pipe", env });
    }
    this.child = child;
    child.stderr.resume(); // Never forward authentication or diagnostic payloads to the renderer.
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (this.child !== child) return;
      this.buffer += chunk;
      if (this.buffer.length > 8_000_000) { this.closeChild(new Error("Codex 返回的数据过大。")); return; }
      let newline: number;
      while ((newline = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, newline); this.buffer = this.buffer.slice(newline + 1);
        try { this.receive(JSON.parse(line) as RpcMessage); } catch { /* Ignore non-protocol diagnostic lines. */ }
      }
    });
    child.stdin.on("error", () => { if (this.child === child) this.closeChild(new Error("Codex 订阅连接已断开。")); });
    child.on("error", () => { if (this.child === child) this.closeChild(new Error("无法启动 Codex 订阅连接。")); });
    child.on("exit", () => { if (this.child === child) this.closeChild(new Error("Codex 订阅连接已结束，请重试。")); });
    await this.call("initialize", { clientInfo: { name: "moshi_hub_voice", title: "Moshi Hub Voice", version: "0.1" }, capabilities: { experimentalApi: true } });
    this.write({ method: "initialized", params: {} });
  }

  private write(message: RpcMessage): void {
    if (!this.child?.stdin.writable) throw new Error("Codex 订阅连接不可用。");
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private receive(message: RpcMessage): void {
    if (message.method && message.id !== undefined) {
      void (async () => {
        try {
          if (!this.handleRequest) throw new Error("该请求不可用。");
          const result = await this.handleRequest(message.method!, message.params);
          this.write({ id: message.id, result });
        } catch (error) {
          try { this.write({ id: message.id, error: { code: -32601, message: codexError(error).message } }); } catch { /* child already closed */ }
        }
      })();
    } else if (typeof message.id === "number") {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id); clearTimeout(pending.timer);
      message.error ? pending.reject(codexError(new Error(message.error.message ?? "Codex 请求失败。"))) : pending.resolve(message.result);
    } else if (message.method) this.emit("notification", message.method, message.params);
  }

  call<T = any>(method: string, params: unknown, timeout = 30_000): Promise<T> {
    const id = ++this.counter;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error("Codex 请求超时，请重试。")); }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ id, method, params }); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }

  private closeChild(error: Error, force = false): void {
    const child = this.child;
    this.child = undefined; this.starting = undefined; this.buffer = ""; this.generation += 1;
    child?.kill(force ? "SIGKILL" : "SIGTERM");
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
    this.emit("disconnected", error);
  }

  reset(force = false): void { this.closeChild(new Error("订阅临时连接已释放。"), force); }
  dispose(): void { this.disposed = true; this.closeChild(new Error("订阅连接已关闭。")); }
}
