import { createHash } from "node:crypto";
import {
  GEMINI_LIVE_DEFAULT_ENDPOINT, GEMINI_LIVE_DEFAULT_MODEL, GEMINI_LIVE_DEFAULT_THINKING_LEVEL,
  GEMINI_LIVE_DEFAULT_VOICE, GEMINI_LIVE_MAX_SESSION_MS, GEMINI_LIVE_PCM, GEMINI_LIVE_TOOL_TIMEOUT_MS,
  type GeminiLiveConfig, type GeminiLiveEvent, type GeminiLivePcmFrame, type GeminiLiveToolCall, type GeminiLiveUsage,
} from "../../shared/gemini-live";
import { parseChromiumProxyDirective } from "../../shared/network/network-proxy";
import { pluginModelNameProblem } from "../../shared/plugins/plugin-model-settings";
import { record, text, type ChatSocket } from "../connectors/chat-http";
import { dailyChatApiProviderInfo, dailyChatEnvApiKey } from "../daily-chat/daily-chat-models";
import { getElectronProxyCredentialsForChallenge } from "../network/electron-proxy-credentials";
import { getAiHttpClient } from "../network/http-client";
import { createProxiedChatSocketFactory } from "../network/proxied-websocket";
import { awaitProxySessionApplication } from "../network/proxy-settings";

type GeminiLiveSocket = ChatSocket & { readonly bufferedAmount?: number };
type ProxyResolver = NonNullable<Parameters<typeof createProxiedChatSocketFactory>[0]>;

export interface GeminiLiveClientOptions {
  config?: GeminiLiveConfig;
  apiKey?: (secretId: string) => Promise<string | null | undefined>;
  env?: NodeJS.ProcessEnv;
  /** A trusted transport. Connect to the supplied URL without following redirects. */
  socketFactory?: (url: string) => GeminiLiveSocket;
  resolveAiProxy?: ProxyResolver;
  onEvent: (event: GeminiLiveEvent) => void;
  onToolCall?: (call: GeminiLiveToolCall, context: {
    signal: AbortSignal;
    timeoutMs: number;
  }) => Promise<Record<string, unknown>> | Record<string, unknown>;
}

const SETUP_TIMEOUT_MS = 25_000;
const RECONNECT_DELAYS_MS = [200, 500, 1_000];
const MAX_INCOMING_BYTES = 256 * 1024;
const MAX_PENDING_MESSAGES = 64;
const MAX_TOOLS_PER_MESSAGE = 8;
const MAX_TOOL_IDS = 512;
const MAX_TOOL_RESULT_BYTES = 16 * 1024;
const TRANSCRIPT_HISTORY_SIZE = 16;
const TRANSCRIPT_REPLAY_MS = 2_000;
const INPUT_BYTES_PER_MS = GEMINI_LIVE_PCM.inputSampleRate * GEMINI_LIVE_PCM.bytesPerSample / 1_000;
const OUTPUT_FRAME_BYTES = GEMINI_LIVE_PCM.outputSampleRate * GEMINI_LIVE_PCM.bytesPerSample *
  GEMINI_LIVE_PCM.maxFrameMs / 1_000;

type CloseReason = Extract<GeminiLiveEvent, { type: "closed" }>["reason"];
type ErrorCode = Extract<GeminiLiveEvent, { type: "error" }>["code"];
type ReconnectReason = Extract<GeminiLiveEvent, { type: "reconnecting" }>["reason"];
type ToolStatus = Extract<GeminiLiveEvent, { type: "tool-progress" }>["status"];
type Role = "user" | "assistant";

interface Connection {
  socket: GeminiLiveSocket;
  resumed: boolean;
  setupSent: boolean;
  ready: boolean;
  atResumeCheckpoint: boolean;
  setupTimer: NodeJS.Timeout;
  goAwayTimer?: NodeJS.Timeout;
  incoming: Promise<void>;
  pendingMessages: number;
  pendingBytes: number;
}

interface ToolResponse {
  id: string;
  name: string;
  response: Record<string, unknown>;
}

/** The fingerprint binds the full canonical WSS URL, including path and port, before adding the key. */
export function describeGeminiLiveEndpoint(value = GEMINI_LIVE_DEFAULT_ENDPOINT) {
  if (typeof value !== "string") return undefined;
  const input = value.trim();
  if (!/^wss:\/\/[^/@]+(?:\/|$)/iu.test(input) || /[?#\\\s\p{Cc}]/u.test(input)) return undefined;
  const url = URL.parse(input);
  if (!url || url.protocol !== "wss:" || !url.hostname || url.username || url.password || url.host.includes("%")) {
    return undefined;
  }
  const endpoint = url.href;
  return {
    endpoint,
    endpointFingerprint: createHash("sha256").update(endpoint).digest("hex"),
    requiresConfirmation: endpoint !== GEMINI_LIVE_DEFAULT_ENDPOINT,
  };
}

async function resolveAiProxy(httpUrl: string): ReturnType<ProxyResolver> {
  const session = getAiHttpClient().proxySession();
  if (!session) return {};
  if (!await awaitProxySessionApplication(session)) throw new Error("AI proxy session failed to apply");
  const proxyUrl = parseChromiumProxyDirective(await session.resolveProxy(httpUrl));
  if (!proxyUrl) return {};
  const proxy = new URL(proxyUrl);
  const defaultPort = proxy.protocol === "https:" ? 443 : proxy.protocol === "http:" ? 80 : 1080;
  const credentials = getElectronProxyCredentialsForChallenge(session, {
    isProxy: true, host: proxy.hostname, port: proxy.port ? Number(proxy.port) : defaultPort,
  });
  if (!credentials) return { proxyUrl };
  if (proxy.protocol !== "http:" && proxy.protocol !== "https:") {
    throw new Error("The shared WebSocket tunnel supports credentials for HTTP(S) CONNECT");
  }
  const value = Buffer.from(`${credentials.username}:${credentials.password}`).toString("base64");
  return { proxyUrl, authHeader: `Basic ${value}` };
}

function duration(value: number | undefined, maximum: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? Math.max(1, Math.min(maximum, Math.floor(value))) : maximum;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function tokenCount(...values: unknown[]): number | undefined {
  return values.find((value): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}

export class GeminiLiveClient {
  private readonly config: GeminiLiveConfig;
  private readonly socketFactory: NonNullable<GeminiLiveClientOptions["socketFactory"]>;
  private readonly model: string;
  private readonly toolTimeoutMs: number;
  private readonly maxSessionMs: number;
  private readonly toolNames: Set<string>;
  private readonly tools: NonNullable<GeminiLiveConfig["functionDeclarations"]>;
  // A resumed session can replay calls from before the last checkpoint. Keep their IDs for the whole session.
  private readonly toolIds = new Set<string>();
  private readonly pendingTools = new Map<string, () => void>();
  private readonly cancelledToolIds = new Set<string>();
  private readonly audioQueue: { pcm: Buffer; queuedAt: number }[] = [];
  private readonly transcriptHistory: Record<Role, string[]> = { user: [], assistant: [] };
  private replay: Record<Role, string[]> = { user: [], assistant: [] };
  private replayUntil = 0;
  private connection?: Connection;
  private connectionUrl?: string;
  private resumeHandle?: string;
  private reconnectAttempt = 0;
  private sessionTimer?: NodeJS.Timeout;
  private reconnectTimer?: NodeJS.Timeout;
  private audioTimer?: NodeJS.Timeout;
  private startedAt?: number;
  private closed = false;
  private epoch = 0;
  private skippingInterruptedTail = false;
  private queuedAudioBytes = 0;
  private nextAudioAt = 0;
  private readonly usage: GeminiLiveUsage = {
    elapsedMs: 0, sentAudioBytes: 0, receivedAudioBytes: 0, droppedInputFrames: 0,
  };

  constructor(private readonly options: GeminiLiveClientOptions) {
    this.config = { ...options.config };
    this.model = (this.config.model?.trim() || GEMINI_LIVE_DEFAULT_MODEL).replace(/^models\//u, "");
    this.tools = structuredClone(this.config.functionDeclarations ?? []);
    this.toolNames = new Set(this.tools.map(({ name }) => name));
    this.toolTimeoutMs = duration(this.config.toolTimeoutMs, GEMINI_LIVE_TOOL_TIMEOUT_MS);
    this.maxSessionMs = duration(this.config.maxSessionMs, GEMINI_LIVE_MAX_SESSION_MS);
    this.socketFactory = options.socketFactory ?? createProxiedChatSocketFactory((url) => {
      // The API key is for the WSS upgrade. PAC and injected resolvers receive the credential-free URL.
      const target = new URL(url);
      target.search = "";
      return (options.resolveAiProxy ?? resolveAiProxy)(target.href);
    });
  }

  get turnEpoch(): number {
    return this.epoch;
  }

  /** A client owns one logical session. Wait for the started event before beginning capture. */
  start(): void {
    if (this.startedAt !== undefined || this.closed) return;
    this.startedAt = performance.now();
    this.sessionTimer = setTimeout(() => this.finish("duration-limit"), this.maxSessionMs);
    void this.openSession();
  }

  close(): void {
    this.finish("client");
  }

  sendAudio({ turnEpoch, pcm }: GeminiLivePcmFrame): boolean {
    if (this.closed || this.startedAt === undefined || !(pcm instanceof ArrayBuffer)) return false;
    if (turnEpoch !== this.epoch || pcm.byteLength === 0 || pcm.byteLength % GEMINI_LIVE_PCM.bytesPerSample !== 0 ||
      pcm.byteLength > INPUT_BYTES_PER_MS * GEMINI_LIVE_PCM.maxFrameMs) {
      this.usage.droppedInputFrames++;
      return false;
    }
    const now = performance.now();
    this.expireAudio(now);
    while (this.audioQueue.length >= GEMINI_LIVE_PCM.maxQueuedFrames ||
      this.queuedAudioBytes + pcm.byteLength > INPUT_BYTES_PER_MS * GEMINI_LIVE_PCM.maxQueueMs) {
      this.dropAudio();
    }
    this.audioQueue.push({ pcm: Buffer.from(new Uint8Array(pcm)), queuedAt: now });
    this.queuedAudioBytes += pcm.byteLength;
    this.flushAudio();
    return true;
  }

  private async openSession(): Promise<void> {
    const endpoint = describeGeminiLiveEndpoint(this.config.endpoint);
    if (!endpoint) return this.fail("invalid-endpoint", "Gemini Live 地址无效，请填写 WSS 地址。");
    if ((endpoint.requiresConfirmation || this.config.endpointFingerprint !== undefined) &&
      endpoint.endpointFingerprint !== this.config.endpointFingerprint) {
      return this.fail("endpoint-confirmation", "请确认 Gemini Live 地址后再开始会话。");
    }
    if (!this.model || !/^[\w.-]+$/u.test(this.model) || pluginModelNameProblem(this.model) ||
      (this.config.thinkingLevel ?? GEMINI_LIVE_DEFAULT_THINKING_LEVEL) !== GEMINI_LIVE_DEFAULT_THINKING_LEVEL) {
      return this.fail("invalid-config", "Gemini Live 模型名称或思考档位无效。");
    }
    const { secretId } = dailyChatApiProviderInfo("gemini");
    let key: string | undefined;
    try {
      key = (await this.options.apiKey?.(secretId))?.trim();
    } catch {
      // Match Daily Chat's environment fallback when Keychain cannot be read.
    }
    if (this.closed) return;
    key ||= dailyChatEnvApiKey("gemini", this.options.env ?? process.env);
    if (!key) return this.fail("missing-key", "尚未配置 Gemini API 密钥。");
    const url = new URL(endpoint.endpoint);
    url.searchParams.set("key", key);
    this.connectionUrl = url.href;
    this.connect();
  }

  private connect(): void {
    if (!this.connectionUrl || this.closed) return;
    try {
      const socket = this.socketFactory(this.connectionUrl);
      const connection: Connection = {
        socket, resumed: Boolean(this.resumeHandle), setupSent: false, ready: false, atResumeCheckpoint: false,
        setupTimer: setTimeout(() => this.connectionLost(connection, "setup-timeout"), SETUP_TIMEOUT_MS),
        incoming: Promise.resolve(), pendingMessages: 0, pendingBytes: 0,
      };
      this.connection = connection;
      const setup = () => {
        if (this.connection !== connection || connection.setupSent) return;
        connection.setupSent = true;
        const sent = this.send(connection, { setup: {
          model: `models/${this.model}`,
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: {
              voiceName: this.config.voice?.trim() || GEMINI_LIVE_DEFAULT_VOICE,
            } } },
            thinkingConfig: { thinkingLevel: GEMINI_LIVE_DEFAULT_THINKING_LEVEL },
          },
          ...(this.config.systemInstruction?.trim()
            ? { systemInstruction: { parts: [{ text: this.config.systemInstruction.trim() }] } }
            : {}),
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          contextWindowCompression: { slidingWindow: {} },
          sessionResumption: this.resumeHandle ? { handle: this.resumeHandle } : {},
          ...(this.tools.length ? { tools: [{ functionDeclarations: this.tools }] } : {}),
        } });
        if (!sent) this.connectionLost(connection, "connection");
      };
      socket.addEventListener("message", ({ data }) => this.receive(connection, data));
      socket.addEventListener("error", () => this.connectionLost(connection, "connection"));
      socket.addEventListener("close", ({ code }) => {
        if (this.connection !== connection) return;
        if (code === 1000 && !connection.goAwayTimer && connection.ready) this.finish("server");
        else if (code === 1002 || code === 1007 || code === 1008) {
          this.fail("protocol", "Gemini Live 拒绝了请求，请检查模型、密钥和工具配置。");
        } else this.connectionLost(connection, "connection");
      });
      socket.addEventListener("open", setup);
      if (socket.readyState === 1) setup();
    } catch {
      this.reconnect("connection-lost", "connection");
    }
  }

  private send(connection: Connection, payload: object): boolean {
    if (this.connection !== connection) return false;
    try {
      if (connection.socket.readyState !== 1) throw new Error("WebSocket disconnected");
      connection.socket.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  private receive(connection: Connection, data: unknown): void {
    if (this.connection !== connection) return;
    const size = typeof data === "string" ? Buffer.byteLength(data)
      : data instanceof Blob ? data.size
      : data instanceof ArrayBuffer || ArrayBuffer.isView(data) ? data.byteLength : 0;
    if (!size || size > MAX_INCOMING_BYTES ||
      connection.pendingBytes + size > 2 * MAX_INCOMING_BYTES || connection.pendingMessages >= MAX_PENDING_MESSAGES) {
      return this.fail("protocol", "Gemini Live 返回了无效或过大的消息。");
    }
    connection.pendingMessages++;
    connection.pendingBytes += size;
    // The built-in WebSocket can deliver binary JSON as Blob. Decode in wire order, including text frames.
    connection.incoming = connection.incoming.then(async () => {
      if (this.connection !== connection) return;
      const value = data instanceof Blob ? await data.text()
        : ArrayBuffer.isView(data) ? Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString()
        : data instanceof ArrayBuffer ? Buffer.from(data).toString() : data as string;
      if (this.connection === connection) this.handleMessage(connection, JSON.parse(value));
    }).catch(() => {
      if (this.connection === connection) this.fail("protocol", "Gemini Live 返回了无效的协议消息。");
    }).finally(() => {
      connection.pendingMessages--;
      connection.pendingBytes -= size;
    });
  }

  private handleMessage(connection: Connection, value: unknown): void {
    if (!isObject(value) || value.error) {
      return this.fail("protocol", "Gemini Live 拒绝了请求或返回了无效消息。");
    }
    if (!connection.ready && connection.setupSent && isObject(value.setupComplete)) {
      clearTimeout(connection.setupTimer);
      connection.ready = true;
      this.reconnectAttempt = 0;
      this.replayUntil = connection.resumed ? performance.now() + TRANSCRIPT_REPLAY_MS : 0;
      this.emit({ type: "started", model: this.model, resumed: connection.resumed, turnEpoch: this.epoch });
      this.flushAudio();
    }
    if (this.connection !== connection || !connection.ready) return;
    const update = record(value.sessionResumptionUpdate);
    if (typeof update.resumable === "boolean") {
      const handle = text(update.newHandle);
      connection.atResumeCheckpoint = update.resumable && Boolean(handle) && handle.length <= 16 * 1024;
      if (connection.atResumeCheckpoint) {
        this.resumeHandle = handle;
        if (connection.goAwayTimer) return this.reconnect("go-away", "connection");
      }
    }
    if (isObject(value.usageMetadata)) this.reportProviderUsage(value.usageMetadata);
    if (this.connection !== connection) return;
    if (isObject(value.serverContent)) this.handleContent(connection, value.serverContent);
    if (this.connection !== connection) return;
    const ids = record(value.toolCallCancellation).ids;
    if (Array.isArray(ids)) for (const id of ids) this.cancelTool(text(id));
    const calls = record(value.toolCall).functionCalls;
    if (Array.isArray(calls) && !this.skippingInterruptedTail && record(value.serverContent).interrupted !== true) {
      this.handleToolCalls(connection, calls);
    }
    if (this.connection === connection && isObject(value.goAway)) this.handleGoAway(connection, value.goAway);
  }

  private handleContent(connection: Connection, content: Record<string, unknown>): void {
    if (content.interrupted === true && !this.skippingInterruptedTail) {
      this.epoch++;
      this.skippingInterruptedTail = true;
      this.clearAudio();
      this.emit({ type: "interrupted", turnEpoch: this.epoch });
      this.cancelTools();
    }
    if (this.connection !== connection) return;
    this.transcript("user", content.inputTranscription);
    if (!this.skippingInterruptedTail && this.connection === connection) {
      this.transcript("assistant", content.outputTranscription);
      const parts = record(content.modelTurn).parts;
      if (Array.isArray(parts)) for (const part of parts) {
        this.outputAudio(connection, record(record(part).inlineData));
      }
    }
    if (content.turnComplete === true) {
      this.skippingInterruptedTail = false;
      this.replay = { user: [], assistant: [] };
    }
  }

  private transcript(role: Role, value: unknown): void {
    const entry = record(value);
    const words = text(entry.text);
    if (!words || words.length > 4_096) return;
    const finished = typeof entry.finished === "boolean" ? entry.finished : undefined;
    const key = JSON.stringify([words, text(entry.startOffset), text(entry.endOffset), finished]);
    // Live transcription does not always have offsets. Match ordered recent fragments only just after resuming.
    const possibleReplay = this.replay[role];
    const match = performance.now() < this.replayUntil ? possibleReplay.indexOf(key) : -1;
    if (match >= 0) {
      possibleReplay.splice(0, match + 1);
      return;
    }
    possibleReplay.length = 0;
    const history = this.transcriptHistory[role];
    history.push(key);
    if (history.length > TRANSCRIPT_HISTORY_SIZE) history.shift();
    this.emit({ type: "transcript", role, text: words, finished, turnEpoch: this.epoch });
  }

  private outputAudio(connection: Connection, inline: Record<string, unknown>): void {
    const mime = text(inline.mimeType);
    const encoded = text(inline.data);
    if (!/^audio\/pcm(?:;\s*rate=24000)?$/iu.test(mime) ||
      !encoded || /[^A-Za-z0-9+/=]/u.test(encoded)) return;
    const pcm = Buffer.from(encoded, "base64");
    if (!pcm.length || pcm.length % GEMINI_LIVE_PCM.bytesPerSample || pcm.toString("base64") !== encoded) return;
    for (let offset = 0; offset < pcm.length && this.connection === connection; offset += OUTPUT_FRAME_BYTES) {
      const frame = Uint8Array.from(pcm.subarray(offset, offset + OUTPUT_FRAME_BYTES));
      this.usage.receivedAudioBytes += frame.byteLength;
      this.emit({ type: "audio", pcm: frame.buffer, sampleRate: GEMINI_LIVE_PCM.outputSampleRate, turnEpoch: this.epoch });
    }
  }

  private flushAudio(): void {
    const connection = this.connection;
    if (!connection?.ready || this.audioTimer) return;
    const now = performance.now();
    this.expireAudio(now);
    if (!this.audioQueue.length) return;
    const delay = this.nextAudioAt - now;
    if (delay > 0 || (connection.socket.bufferedAmount ?? 0) >= GEMINI_LIVE_PCM.socketHighWaterBytes) {
      const retryMs = delay > 0 ? Math.ceil(delay) : GEMINI_LIVE_PCM.preferredFrameMs;
      this.audioTimer = setTimeout(() => {
        this.audioTimer = undefined;
        this.flushAudio();
      }, retryMs);
      return;
    }
    const { pcm } = this.audioQueue.shift()!;
    this.queuedAudioBytes -= pcm.length;
    // Pace even when the shared transport does not expose a native bufferedAmount.
    this.nextAudioAt = now + Math.max(GEMINI_LIVE_PCM.preferredFrameMs / 2, pcm.length / INPUT_BYTES_PER_MS);
    if (this.send(connection, { realtimeInput: {
      audio: { mimeType: `audio/pcm;rate=${GEMINI_LIVE_PCM.inputSampleRate}`, data: pcm.toString("base64") },
    } })) {
      this.usage.sentAudioBytes += pcm.length;
      if (this.audioQueue.length) this.flushAudio();
    } else {
      this.usage.droppedInputFrames++;
      this.connectionLost(connection, "connection");
    }
  }

  private expireAudio(now: number): void {
    while (this.audioQueue.length && now - this.audioQueue[0].queuedAt >= GEMINI_LIVE_PCM.maxQueueMs) this.dropAudio();
  }

  private dropAudio(): void {
    this.queuedAudioBytes -= this.audioQueue.shift()!.pcm.length;
    this.usage.droppedInputFrames++;
  }

  private clearAudio(): void {
    clearTimeout(this.audioTimer);
    this.audioTimer = undefined;
    this.usage.droppedInputFrames += this.audioQueue.length;
    this.audioQueue.length = 0;
    this.queuedAudioBytes = 0;
    this.nextAudioAt = 0;
  }

  private handleToolCalls(connection: Connection, calls: unknown[]): void {
    if (calls.length > MAX_TOOLS_PER_MESSAGE) return this.fail("protocol", "Gemini Live 工具调用超出会话限制。");
    const epoch = this.epoch;
    const responses: Promise<ToolResponse | undefined>[] = [];
    for (const value of calls) {
      if (this.connection !== connection || this.epoch !== epoch) return;
      const { id, name, args } = record(value);
      if (typeof id !== "string" || !id || id.length > 256 ||
        typeof name !== "string" || !name || name.length > 64 || this.toolIds.has(id)) continue;
      if (this.toolIds.size >= MAX_TOOL_IDS || this.pendingTools.size >= MAX_TOOLS_PER_MESSAGE) {
        return this.fail("protocol", "Gemini Live 工具调用超出会话限制。");
      }
      this.toolIds.add(id);
      responses.push(this.runTool({ id, name, args: record(args), turnEpoch: epoch }));
    }
    if (responses.length) void Promise.all(responses).then((results) => {
      if (this.connection !== connection || this.epoch !== epoch) return;
      const functionResponses = results.filter((result) => result && !this.cancelledToolIds.has(result.id));
      if (functionResponses.length && !this.send(connection, { toolResponse: { functionResponses } })) {
        this.connectionLost(connection, "connection");
      }
    });
  }

  private runTool(call: GeminiLiveToolCall): Promise<ToolResponse | undefined> {
    const { id, name } = call;
    const handler = this.options.onToolCall;
    if (!handler || !this.toolNames.has(name)) {
      return Promise.resolve({ id, name, response: { error: "tool_unavailable" } });
    }
    return new Promise((resolve) => {
      const controller = new AbortController();
      const deadline = performance.now() + this.toolTimeoutMs;
      const finish = (status: ToolStatus, response?: Record<string, unknown>) => {
        if (!this.pendingTools.delete(id)) return;
        clearTimeout(timer);
        if (status === "timeout" || status === "cancelled") controller.abort();
        resolve(response ? { id, name, response } : undefined);
        this.emit({ type: "tool-progress", id, name, turnEpoch: call.turnEpoch, status });
      };
      const timer = setTimeout(() => finish("timeout", { error: "tool_timeout" }), this.toolTimeoutMs);
      this.pendingTools.set(id, () => finish("cancelled"));
      this.emit({ type: "tool-progress", id, name, turnEpoch: call.turnEpoch, status: "running" });
      void Promise.resolve().then(async () => {
        if (controller.signal.aborted) return;
        if (performance.now() >= deadline) return finish("timeout", { error: "tool_timeout" });
        const result = await handler(call, { signal: controller.signal, timeoutMs: this.toolTimeoutMs });
        if (controller.signal.aborted) return;
        if (performance.now() >= deadline) return finish("timeout", { error: "tool_timeout" });
        const json = JSON.stringify(result);
        if (typeof json !== "string" || Buffer.byteLength(json) > MAX_TOOL_RESULT_BYTES) {
          return finish("failed", { error: "tool_result_invalid" });
        }
        const response: unknown = JSON.parse(json);
        if (!isObject(response)) return finish("failed", { error: "tool_result_invalid" });
        finish("completed", response);
      }).catch(() => finish("failed", { error: "tool_failed" }));
    });
  }

  private cancelTool(id: string): void {
    if (!this.toolIds.has(id)) return;
    this.cancelledToolIds.add(id);
    this.pendingTools.get(id)?.();
  }

  private cancelTools(): void {
    for (const id of this.pendingTools.keys()) this.cancelTool(id);
  }

  private handleGoAway(connection: Connection, notice: Record<string, unknown>): void {
    if (connection.atResumeCheckpoint) return this.reconnect("go-away", "connection");
    if (connection.goAwayTimer) return;
    const seconds = /^(\d+(?:\.\d+)?)s$/u.exec(text(notice.timeLeft));
    const wait = seconds ? Math.min(1_000, Math.max(0, Number(seconds[1]) * 1_000 - 50)) : 1_000;
    connection.goAwayTimer = setTimeout(() => {
      if (this.connection === connection) this.reconnect("go-away", "connection");
    }, wait);
  }

  private connectionLost(connection: Connection, code: "connection" | "setup-timeout"): void {
    if (this.connection !== connection) return;
    this.reconnect(connection.goAwayTimer ? "go-away" : "connection-lost", code);
  }

  private reconnect(reason: ReconnectReason, code: ErrorCode): void {
    this.detachConnection();
    if (this.closed) return;
    if (!this.resumeHandle && reason === "go-away") {
      return this.fail("resume-unavailable", "Gemini Live 连接即将关闭，当前会话没有可用的恢复句柄。");
    }
    const delay = RECONNECT_DELAYS_MS[this.reconnectAttempt];
    if (!this.resumeHandle || delay === undefined) {
      return this.fail(code, code === "setup-timeout" ? "Gemini Live 会话握手超时。" : "Gemini Live 连接失败，请检查网络、代理和密钥。");
    }
    this.replay = { user: [...this.transcriptHistory.user], assistant: [...this.transcriptHistory.assistant] };
    this.reconnectTimer = setTimeout(() => this.connect(), reason === "go-away" && this.reconnectAttempt === 0 ? 0 : delay);
    this.emit({ type: "reconnecting", reason, attempt: ++this.reconnectAttempt });
  }

  private detachConnection(): void {
    const connection = this.connection;
    this.connection = undefined;
    if (connection) {
      clearTimeout(connection.setupTimer);
      clearTimeout(connection.goAwayTimer);
      try {
        connection.socket.close();
      } catch {
        // Transport errors can carry the upgrade URL or provider credentials.
      }
    }
    this.clearAudio();
    this.cancelTools();
  }

  private reportProviderUsage(metadata: Record<string, unknown>): void {
    const tokens = {
      promptTokenCount: tokenCount(metadata.promptTokenCount),
      responseTokenCount: tokenCount(metadata.responseTokenCount, metadata.candidatesTokenCount),
      totalTokenCount: tokenCount(metadata.totalTokenCount),
      thoughtsTokenCount: tokenCount(metadata.thoughtsTokenCount),
      cachedContentTokenCount: tokenCount(metadata.cachedContentTokenCount),
    };
    if (Object.values(tokens).some((count) => count !== undefined)) this.usage.tokens = tokens;
    this.reportUsage();
  }

  private reportUsage(): void {
    this.usage.elapsedMs = Math.round(performance.now() - (this.startedAt ?? performance.now()));
    this.emit({ type: "usage", usage: structuredClone(this.usage) });
  }

  private fail(code: ErrorCode, message: string): void {
    if (this.closed) return;
    this.finish("error", { type: "error", code, message });
  }

  private finish(reason: CloseReason, error?: Extract<GeminiLiveEvent, { type: "error" }>): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.sessionTimer);
    clearTimeout(this.reconnectTimer);
    this.detachConnection();
    this.connectionUrl = undefined;
    this.resumeHandle = undefined;
    this.transcriptHistory.user.length = 0;
    this.transcriptHistory.assistant.length = 0;
    this.replay = { user: [], assistant: [] };
    this.toolIds.clear();
    this.cancelledToolIds.clear();
    if (error) this.emit(error);
    if (this.startedAt !== undefined) this.reportUsage();
    this.emit({ type: "closed", reason });
  }

  private emit(event: GeminiLiveEvent): void {
    try {
      this.options.onEvent(event);
    } catch {
      // A consumer exception cannot strand a socket or an in-flight tool.
    }
  }
}
