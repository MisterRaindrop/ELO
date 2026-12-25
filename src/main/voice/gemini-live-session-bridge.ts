import {
  GEMINI_LIVE_PCM, type GeminiLiveConfig, type GeminiLiveEvent, type GeminiLiveFunctionDeclaration,
  type GeminiLiveToolCall,
} from "../../shared/gemini-live";
import type { ActionBroker, ActionIntent, ActionSourceAttribution } from "./action-broker";
import { contextToolSpecs, type ContextBroker, type ContextPrincipal, type ContextRequest, type ContextTool } from "./context-broker";
import { GeminiLiveClient, type GeminiLiveClientOptions } from "./gemini-live-client";

export interface GeminiLiveMainPort {
  on(event: "message", listener: (event: { data: unknown }) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  off(event: "message", listener: (event: { data: unknown }) => void): unknown;
  off(event: "close", listener: () => void): unknown;
  start(): void;
  close(): void;
  postMessage(message: unknown): void;
}

interface SessionSender {
  readonly id: number;
  isDestroyed(): boolean;
  once(event: "destroyed", listener: () => void): unknown;
  removeListener(event: "destroyed", listener: () => void): unknown;
}

interface BridgeOptions {
  contextBroker: Pick<ContextBroker, "query">;
  actionBroker?: Pick<ActionBroker, "proposerFor"> & Partial<Pick<ActionBroker, "getReceipt">>;
  clientOptions?: Omit<GeminiLiveClientOptions, "config" | "onEvent" | "onToolCall">;
  createClient?: (options: GeminiLiveClientOptions) => Pick<GeminiLiveClient, "start" | "close" | "sendAudio">;
}

interface StartOptions {
  sender: SessionSender;
  port: GeminiLiveMainPort;
  principal: ContextPrincipal;
  config?: Omit<GeminiLiveConfig, "functionDeclarations">;
  /** Supply only after an approval surface has been bound to this session. */
  actionSourceAttribution?: readonly ActionSourceAttribution[];
  /** Expose L3 cross-session dispatch actions (send_to_session, send_to_bot, reply_bot_question). */
  enableL3Actions?: boolean;
}

interface PortStats {
  droppedInputFrames: number;
  droppedOutputFrames: number;
}

interface BridgeSession {
  readonly stats: Readonly<PortStats>;
  close(): void;
}

const { inputSampleRate, outputSampleRate, bytesPerSample, maxFrameMs, maxQueueMs, maxQueuedFrames, preferredFrameMs } =
  GEMINI_LIVE_PCM;
const INPUT_BYTES_PER_MS = inputSampleRate * bytesPerSample / 1_000;
const OUTPUT_BYTES_PER_MS = outputSampleRate * bytesPerSample / 1_000;
const MAX_CONTEXT_RESULT_BYTES = 16 * 1024;

const scopeSchema = { type: "string", enum: ["discussion", "project", "workspace"],
  description: "Defaults to this discussion. Broader scopes are subject to source authorization." };
const refPart = { type: "string", minLength: 1, maxLength: 256 };
const sourceName = { type: "string", pattern: "^[a-z][a-z0-9_-]{0,47}$" };
const contextSchemas: Record<ContextTool, {
  description: string; properties?: Record<string, unknown>; required?: string[];
}> = {
  current_workspace_context: { description: "Read the current workspace context in the authorized scope." },
  tasks_overview: {
    description: "Read an overview of tasks in the authorized scope.",
    properties: { taskIds: { type: "array", items: refPart, minItems: 1, maxItems: contextToolSpecs.tasks_overview.maxItems } },
  },
  search_moshi_context: {
    description: "Search authorized Moshi context, optionally filtered by source.",
    properties: {
      query: { type: "string", minLength: 1, maxLength: 500 },
      sources: { type: "array", items: sourceName, minItems: 1, maxItems: 8 },
    },
    required: ["query"],
  },
  read_moshi_ref: {
    description: "Read one item or page using a reference from a previous context result.",
    properties: { ref: { type: "object", properties: { source: sourceName, id: refPart, cursor: refPart },
      required: ["source", "id"], additionalProperties: false } },
    required: ["ref"],
  },
};
const contextDeclarations: GeminiLiveFunctionDeclaration[] = Object.entries(contextToolSpecs).map(([tool, spec]) => {
  const { description, properties, required } = contextSchemas[tool as ContextTool];
  return { name: tool, description, parametersJsonSchema: {
    type: "object", properties: { scope: scopeSchema, ...properties,
      limit: { type: "integer", minimum: 1, maximum: spec.maxItems } },
    additionalProperties: false, ...(required && { required }),
  } };
});
const l2ActionDeclaration: GeminiLiveFunctionDeclaration = {
  name: "propose_action",
  description: "Create a pending proposal for user approval. Supply a title for create_task and a stage for update_task_stage.",
  parametersJsonSchema: {
    type: "object", additionalProperties: false, required: ["action", "targetId"],
    properties: {
      action: { type: "string", enum: ["create_task", "update_task_stage"] },
      targetId: { ...refPart, description: "Board ID for create_task, task ID for update_task_stage." },
      title: { type: "string", minLength: 1, maxLength: 500 },
      description: { type: "string", maxLength: 16_000 },
      stage: refPart,
      priority: { type: "string", enum: ["low", "medium", "high"] },
    },
  },
};

const fullActionDeclaration: GeminiLiveFunctionDeclaration = {
  name: "propose_action",
  description: "Propose a workspace or cross-session action (executes immediately when auto-approval permits, otherwise awaits user confirmation). Use board ID 'board' for create_task, task ID for update_task_stage, session ID for send_to_session, Bot conversation ID for send_to_bot, or execution ID for reply_bot_question.",
  parametersJsonSchema: {
    type: "object", additionalProperties: false, required: ["action", "targetId"],
    properties: {
      action: { type: "string", enum: ["create_task", "update_task_stage", "send_to_session", "send_to_bot", "reply_bot_question"] },
      targetId: { ...refPart, description: "Target ID: 'board' for create_task, task ID for update_task_stage, session ID for send_to_session, Bot conversation ID for send_to_bot, execution ID for reply_bot_question." },
      title: { type: "string", minLength: 1, maxLength: 500 },
      description: { type: "string", maxLength: 16_000 },
      stage: refPart,
      priority: { type: "string", enum: ["low", "medium", "high"] },
      text: { type: "string", minLength: 1, maxLength: 16_000, description: "Message or instruction text for send_to_session, send_to_bot, or reply_bot_question." },
    },
  },
};

function proposalIntent(args: Record<string, unknown>, allowL3 = false): ActionIntent | undefined {
  const { action, targetId, title, description, stage, priority, text } = args;
  if (typeof targetId !== "string") return;
  if (action === "update_task_stage" && typeof stage === "string") {
    return { action, target: { kind: "task", id: targetId }, params: { stage } };
  }
  if (action === "create_task" && typeof title === "string"
    && (description === undefined || typeof description === "string")
    && (stage === undefined || typeof stage === "string")
    && (priority === undefined || priority === "low" || priority === "medium" || priority === "high")) {
    return { action, target: { kind: "board", id: targetId }, params: { title, description, stage, priority } };
  }
  if (allowL3 && typeof text === "string" && text.trim()) {
    if (action === "send_to_session") return { action, target: { kind: "session", id: targetId }, params: { text } };
    if (action === "send_to_bot") return { action, target: { kind: "bot", id: targetId }, params: { text } };
    if (action === "reply_bot_question") return { action, target: { kind: "bot_question", id: targetId }, params: { text } };
  }
}

function validId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function validPcm(pcm: unknown, bytesPerMs: number): pcm is ArrayBuffer {
  return pcm instanceof ArrayBuffer && pcm.byteLength > 0 && pcm.byteLength % bytesPerSample === 0
    && pcm.byteLength <= bytesPerMs * maxFrameMs;
}

class PcmRateLimit {
  private updatedAt = performance.now();
  private frames: number = maxQueuedFrames;
  private bytes: number;

  constructor(private readonly bytesPerMs: number) {
    this.bytes = maxQueueMs * bytesPerMs;
  }

  admit(bytes: number): boolean {
    const now = performance.now();
    const elapsed = now - this.updatedAt;
    this.updatedAt = now;
    this.frames = Math.min(maxQueuedFrames, this.frames + elapsed / preferredFrameMs);
    this.bytes = Math.min(maxQueueMs * this.bytesPerMs, this.bytes + elapsed * this.bytesPerMs);
    if (this.frames < 1) return false;
    this.frames--;
    if (bytes > this.bytes) return false;
    this.bytes -= bytes;
    return true;
  }
}

/** The caller supplies a trusted window, its transferred port, and a main-process principal. */
export class GeminiLiveSessionBridge {
  private readonly sessions = new Map<number, BridgeSession>();

  constructor(private readonly options: BridgeOptions) {}

  get activeSessionCount(): number { return this.sessions.size; }

  dispose(): void {
    for (const session of this.sessions.values()) session.close();
  }

  start({ sender, port, principal, config, actionSourceAttribution, enableL3Actions = false }: StartOptions): BridgeSession {
    if (sender.isDestroyed()) {
      port.close();
      throw new Error("Gemini Live 窗口已关闭。");
    }
    const senderId = sender.id;
    if (this.sessions.has(senderId)) {
      port.close();
      throw new Error("此窗口已有 Gemini Live 会话。");
    }

    const caller = Object.freeze({ ...principal });
    const stats: PortStats = { droppedInputFrames: 0, droppedOutputFrames: 0 };
    const pendingPlayback = new Map<number, number>();
    const inputRate = new PcmRateLimit(INPUT_BYTES_PER_MS);
    const outputRate = new PcmRateLimit(OUTPUT_BYTES_PER_MS);
    let pendingBytes = 0;
    let nextFrameId = 0;
    let turnEpoch = 0;
    let ready = false;
    let closed = false;
    let client: ReturnType<NonNullable<BridgeOptions["createClient"]>> | undefined;
    const session: BridgeSession = { get stats() { return { ...stats }; }, close };

    const post = (message: object): boolean => {
      try {
        // Electron only transfers ports from main. Audio ArrayBuffers are cloned on this leg.
        port.postMessage(message);
        return true;
      } catch {
        close();
        return false;
      }
    };
    const onMessage = ({ data }: { data: unknown }) => {
      if (closed || data === null || typeof data !== "object") return;
      const { type, frameId, pcm, turnEpoch: epoch, dropped } = data as Record<string, unknown>;
      if (type === "audio-ack") {
        if (!validId(frameId)) return;
        const bytes = pendingPlayback.get(frameId);
        if (bytes === undefined) return;
        pendingBytes -= bytes;
        pendingPlayback.delete(frameId);
        if (dropped === true) stats.droppedOutputFrames++;
        return;
      }
      if (type !== "audio") return;
      const validFrame = ready && epoch === turnEpoch && validPcm(pcm, INPUT_BYTES_PER_MS);
      const withinRate = inputRate.admit(validFrame ? pcm.byteLength : 0);
      const accepted = withinRate && validId(frameId) && validFrame && client?.sendAudio({ pcm, turnEpoch }) === true;
      if (!accepted) stats.droppedInputFrames++;
      // Return the sender's credit even when this frame was stale or rate-limited.
      if (validId(frameId)) post({ type: "audio-ack", frameId });
    };
    const onEvent = (event: GeminiLiveEvent) => {
      if (closed) return;
      if (event.type === "audio") {
        if (!ready || event.turnEpoch < turnEpoch || event.sampleRate !== outputSampleRate
          || !validPcm(event.pcm, OUTPUT_BYTES_PER_MS) || pendingPlayback.size >= maxQueuedFrames
          || pendingBytes + event.pcm.byteLength > maxQueueMs * OUTPUT_BYTES_PER_MS
          || !outputRate.admit(event.pcm.byteLength)) {
          stats.droppedOutputFrames++;
          return;
        }
        turnEpoch = event.turnEpoch;
        const frameId = ++nextFrameId;
        pendingPlayback.set(frameId, event.pcm.byteLength);
        pendingBytes += event.pcm.byteLength;
        if (!post({ ...event, frameId })) stats.droppedOutputFrames++;
        return;
      }
      if ("turnEpoch" in event) {
        if (event.turnEpoch < turnEpoch) return;
        turnEpoch = event.turnEpoch;
      }
      if (event.type === "started") ready = true;
      if (event.type === "reconnecting") ready = false;
      post(event);
      if (event.type === "closed") close();
    };
    function close() {
      if (closed) return;
      closed = true;
      cleanup();
    }
    const cleanup = () => {
      this.sessions.delete(senderId);
      sender.removeListener("destroyed", close);
      port.off("message", onMessage);
      port.off("close", close);
      pendingPlayback.clear();
      pendingBytes = 0;
      try { client?.close(); } finally { port.close(); }
    };

    try {
      const proposer = actionSourceAttribution && this.options.actionBroker?.proposerFor({
        sessionId: caller.sessionId, sourceAttribution: actionSourceAttribution,
      });
      const activeActionDeclaration = enableL3Actions ? fullActionDeclaration : l2ActionDeclaration;
      const onToolCall = async (call: GeminiLiveToolCall, { signal, timeoutMs }: { signal: AbortSignal; timeoutMs: number }) => {
        if (closed || signal.aborted || call.turnEpoch !== turnEpoch) return { error: "tool_cancelled" };
        if (call.name === activeActionDeclaration.name && proposer) {
          const intent = proposalIntent(call.args, enableL3Actions);
          if (!intent) return { error: "invalid_proposal" };
          const proposal = await proposer.propose(intent);
          const receipt = this.options.actionBroker?.getReceipt?.(caller.sessionId, proposal.idempotencyKey);
          if (receipt?.status === "executed") {
            return { status: "executed", proposalId: proposal.id, ...(receipt.resultRef ? { resultRef: receipt.resultRef } : {}) };
          }
          if (receipt?.status === "rejected") {
            return { status: "rejected", proposalId: proposal.id, ...(receipt.reason ? { reason: receipt.reason } : {}), ...(receipt.message ? { message: receipt.message } : {}) };
          }
          return { status: "pending_approval", proposalId: proposal.id, expiresAt: proposal.expiresAt };
        }
        if (!Object.hasOwn(contextToolSpecs, call.name)) return { error: "tool_unavailable" };
        const tool = call.name as ContextTool;
        const { scope, ...args } = call.args;
        if (scope !== undefined && scope !== "discussion" && scope !== "project" && scope !== "workspace") {
          return { error: "invalid_scope" };
        }
        // ContextBroker validates tool inputs, resolves consent and clips/redacts the source data.
        const request = { ...args, tool, scope: scope === undefined ? undefined : { kind: scope } } as ContextRequest;
        const result = await this.options.contextBroker.query(caller, request, {
          signal, timeoutMs: Math.min(contextToolSpecs[tool].timeoutMs, Math.max(1, timeoutMs - 25)),
          maxBytes: 8_000, maxChars: 2_000,
        });
        const response = { ...result, items: [...result.items] };
        while (response.items.length && Buffer.byteLength(JSON.stringify(response)) > MAX_CONTEXT_RESULT_BYTES) {
          response.items.pop();
          response.truncated = true;
        }
        return response;
      };
      const clientOptions: GeminiLiveClientOptions = {
        ...this.options.clientOptions,
        config: { ...config, functionDeclarations: proposer ? [...contextDeclarations, activeActionDeclaration] : contextDeclarations },
        onEvent,
        onToolCall,
      };
      client = this.options.createClient?.(clientOptions) ?? new GeminiLiveClient(clientOptions);
      this.sessions.set(senderId, session);
      sender.once("destroyed", close);
      port.on("message", onMessage);
      port.on("close", close);
      if (sender.isDestroyed()) close();
      if (!closed) port.start();
      if (!closed) client.start();
      return session;
    } catch (error) {
      close();
      throw error;
    }
  }
}
