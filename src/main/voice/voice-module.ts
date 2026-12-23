import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { GEMINI_LIVE_PCM, type GeminiLiveEvent } from "../../shared/gemini-live";
import type { VoiceDiscussion, VoiceMessage } from "../../shared/voice";
import type { VoiceRuntimeInstallStatus, VoiceRuntimeManifest } from "../../shared/voice-runtime-manifest";
import type { CoreDatabase } from "../core/database";
import type { MobileVoiceRuntimeStatus } from "../mobile/mobile-voice-library";
import { ActionBroker, ActionBrokerError } from "./action-broker";
import type { ActionIntent, ActionOrigin, ActionProposal, ActionReceipt } from "./action-broker";
import { ContextBroker } from "./context-broker";
import { DiscussionQueueRunner, RunRegistry, type RunEntry } from "./discussion-runner";
import { GeminiLiveClient, type GeminiLiveClientOptions } from "./gemini-live-client";
import { GeminiLiveSessionBridge } from "./gemini-live-session-bridge";
import { LocalVoiceBridge } from "./local-voice-bridge";
import type { LocalVoiceStackManager } from "./local-voice-stack";
import { createMoshiActionAdapters, MoshiActionApprovals, type ActionConfirmation, type MoshiActionAdapterOptions } from "./moshi-action-adapters";
import { createMoshiContextReaders, type MoshiContextAdapterOptions } from "./moshi-context-adapters";
import type { QwenRuntimeManager } from "./qwen-runtime-manager";
import { VoiceRuntimeResolver, type VoiceRuntimeResolverOptions } from "./runtime-resolver";
import { VoiceFeatureSettingsStore } from "./voice-feature-settings";
import type { VoiceRuntimeInstallerOptions } from "./voice-runtime-installer";
import { VoiceService } from "./voice-service";

type StartOptions = Parameters<GeminiLiveSessionBridge["start"]>[0];
type SocketFactory = NonNullable<GeminiLiveClientOptions["socketFactory"]>;
type RuntimeManagers = { qwenRuntime: QwenRuntimeManager; localStack: LocalVoiceStackManager };
type GeminiEvent = { sessionId: string } & Exclude<GeminiLiveEvent, { type: "audio" }>;

interface VoiceModuleOptions {
  dataDirectory: string;
  database: CoreDatabase;
  service: Omit<ConstructorParameters<typeof VoiceService>[0], "dataDirectory" | "featureSettings" | "contextBroker" | "actionBroker" | "runRegistry">;
  localBridge?: ConstructorParameters<typeof LocalVoiceBridge>[0];
  context: Omit<MoshiContextAdapterOptions, "discussion" | "ownership" | "conversationIds">
    & Partial<Pick<MoshiContextAdapterOptions, "ownership" | "conversationIds">>;
  auditContext: ConstructorParameters<typeof ContextBroker>[0]["audit"];
  actions: Omit<MoshiActionAdapterOptions, "verifyApproval">;
  isDeviceAuthorized: (deviceId: string) => boolean;
  gemini: Pick<GeminiLiveClientOptions, "apiKey" | "env"> & { socketFactory: SocketFactory };
  runtime?: Omit<VoiceRuntimeResolverOptions, "dataDirectory">;
  installer?: Pick<VoiceRuntimeInstallerOptions, "expectedTeamId" | "fetch" | "mirrors" | "healthCheck" | "verifyCodeSignature"> & {
    manifest: VoiceRuntimeManifest;
  };
  prepareRuntime?: Promise<VoiceModuleOptions["installer"]>;
  createRuntimeManagers(resolver: VoiceRuntimeResolver): RuntimeManagers;
}

/** A queued Codex turn uses VoiceService.chat while the runner holds admission for that discussion. */
class VoiceRunRegistry extends RunRegistry {
  private readonly active = new Map<string, RunEntry>();
  readonly queuedChats = new Map<string, { discussionId: string; signal: AbortSignal }>();
  onIdle?: (discussionId: string) => void;

  override register(entry: RunEntry): boolean {
    const parent = this.queuedChats.get(entry.runId);
    if (parent && entry.kind === "chat" && parent.discussionId === entry.discussionId) return !parent.signal.aborted;
    if (!super.register(entry)) return false;
    this.active.set(entry.runId, entry);
    return true;
  }

  override unregister(runId: string): void {
    const entry = this.active.get(runId);
    super.unregister(runId);
    this.active.delete(runId);
    if (entry && entry.kind !== "queue") this.onIdle?.(entry.discussionId);
  }
}

// VoiceService.list refreshes phone terminals. Context tools need an exact read of the saved record.
async function readDiscussion(dataDirectory: string, id: string): Promise<VoiceDiscussion | undefined> {
  let saved: { version?: unknown; discussions?: unknown } | unknown[] | null;
  try { saved = JSON.parse(await readFile(join(dataDirectory, "voice-discussions.json"), "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const discussions = Array.isArray(saved) ? saved : saved?.version === 2 ? saved.discussions : undefined;
  if (!Array.isArray(discussions)) return;
  return discussions.slice(-50).find((item) => item?.id === id && item.context && typeof item.context.terminalSnapshot === "string");
}

const desktopActor = "desktop-voice";

class VoiceActionBroker extends ActionBroker {
  private readonly events = new EventEmitter<{ change: [proposals: ActionProposal[]] }>();
  private readonly pending = new Map<string, {
    proposal: ActionProposal;
    confirm(confirmation: ActionConfirmation): void;
    completed: Promise<ActionReceipt | undefined>;
  }>();
  private readonly operations = new Set<Promise<unknown>>();
  private stopped = false;

  constructor(options: ConstructorParameters<typeof ActionBroker>[0], private readonly approvals: MoshiActionApprovals) {
    super(options);
  }

  override propose(origin: ActionOrigin, intent: ActionIntent): Promise<ActionProposal> {
    if (this.stopped) return Promise.reject(new ActionBrokerError("action_disabled"));
    return this.track(super.propose(origin, intent).then((proposal) => {
      if (this.stopped) throw new ActionBrokerError("action_disabled");
      let confirm!: (value: ActionConfirmation) => void;
      const confirmation = new Promise<ActionConfirmation>((resolve) => { confirm = resolve; });
      const completed = this.track(this.approvals.request(this, proposal, {
        actorId: desktopActor, confirm: () => confirmation,
      }).finally(() => {
        this.pending.delete(proposal.id);
        this.changed();
      }));
      void completed.catch(() => undefined);
      this.pending.set(proposal.id, { proposal, confirm, completed });
      this.changed();
      return proposal;
    }));
  }

  listProposals(): ActionProposal[] {
    return [...this.pending.values()].filter(({ proposal }) => proposal.expiresAt > Date.now())
      .map(({ proposal }) => structuredClone(proposal));
  }

  onChanged(listener: (proposals: ActionProposal[]) => void): () => void {
    this.events.on("change", listener);
    return () => this.events.off("change", listener);
  }

  decide(input: unknown, allowed: boolean): Promise<ActionReceipt | undefined> {
    const { proposalId, paramsHash } = (input ?? {}) as Partial<ActionConfirmation>;
    const pending = typeof proposalId === "string" ? this.pending.get(proposalId) : undefined;
    if (!pending || paramsHash !== pending.proposal.paramsHash || pending.proposal.expiresAt <= Date.now()) {
      throw new ActionBrokerError("untrusted_approval");
    }
    this.pending.delete(pending.proposal.id);
    pending.confirm({ proposalId: pending.proposal.id, paramsHash, actorId: desktopActor, allowed });
    this.changed();
    return pending.completed;
  }

  async dispose(): Promise<void> {
    this.stopped = true;
    this.approvals.close();
    this.events.removeAllListeners();
    await Promise.allSettled(this.operations);
    this.pending.clear();
  }

  private changed(): void { this.events.emit("change", this.listProposals()); }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.operations.add(promise);
    const release = () => { this.operations.delete(promise); };
    void promise.then(release, release);
    return promise;
  }
}

export function createVoiceModule(options: VoiceModuleOptions) {
  const { dataDirectory } = options;
  const lifetime = new AbortController();
  const featureSettings = new VoiceFeatureSettingsStore({ dataDirectory });
  const runtimeResolver = new VoiceRuntimeResolver({ ...options.runtime, dataDirectory });
  const runRegistry = new VoiceRunRegistry();
  const discussion = (id: string) => readDiscussion(dataDirectory, id);
  let settings: Awaited<ReturnType<typeof featureSettings.get>> | undefined;
  let managers: RuntimeManagers | undefined;
  let initializing: Promise<void> | undefined;
  let disposal: Promise<void> | undefined;
  let mobileRuntimeStatus: MobileVoiceRuntimeStatus = { installed: false };

  const updateSettings = (value: NonNullable<typeof settings>) => { settings = value; };
  featureSettings.on("change", updateSettings);
  const canWrite = () => !lifetime.signal.aborted && settings?.writeActionsEnabled === true;
  const contextBroker = new ContextBroker({ audit: options.auditContext, hasConsent: ({ principal }) =>
    !lifetime.signal.aborted && settings?.crossSessionReadEnabled === true
    && Object.hasOwn(settings.providerCrossSessionConsent, principal.providerId)
    && settings.providerCrossSessionConsent[principal.providerId] === true,
  });
  for (const reader of createMoshiContextReaders({ ...options.context, discussion,
    ownership: options.context.ownership ?? (() => undefined), conversationIds: options.context.conversationIds ?? (() => []),
  })) contextBroker.register(reader);

  const approvals = new MoshiActionApprovals({ isDeviceAuthorized: options.isDeviceAuthorized,
    canApprove: (source, actorId, proposal) => canWrite() && (source === "desktop" ? actorId === desktopActor : true)
      && options.actions.canAccessTarget(proposal.sessionId, proposal.target),
  });
  const adapters = createMoshiActionAdapters({ ...options.actions, verifyApproval: approvals.verifyApproval });
  const actionBroker = new VoiceActionBroker({ ...adapters, database: options.database.db,
    verifyApproval: approvals.verifyApproval,
    resolveTarget: async (intent, sessionId) => {
      await featureSettings.get().then(updateSettings);
      if (!canWrite() || !await discussion(sessionId)) return;
      return adapters.resolveTarget(intent, sessionId);
    },
  }, approvals);
  const service = new VoiceService({ ...options.service, dataDirectory, featureSettings, contextBroker, actionBroker, runRegistry });

  const runtimeManagers = () => {
    lifetime.signal.throwIfAborted();
    return managers ??= options.createRuntimeManagers(runtimeResolver);
  };
  const localBridge = new LocalVoiceBridge({
    ...options.localBridge,
    language: () => options.service.snapshot().language,
    qwenUrl: options.localBridge?.qwenUrl ?? (options.localBridge?.baseUrl ? undefined : () => runtimeManagers().qwenRuntime.endpoint),
    qwenToken: () => runtimeManagers().qwenRuntime.accessToken,
  });
  const stopServices = async () => {
    await initializing?.catch(() => undefined);
    managers?.localStack.dispose();
    managers?.qwenRuntime.dispose();
    managers = undefined;
  };
  const makeInstaller = (installer: VoiceModuleOptions["installer"]) => installer && runtimeResolver.createInstaller({
    ...installer, stopServices, isCallActive: () => runRegistry.activeCount() > 0,
  });
  let runtimeInstaller = makeInstaller(options.installer);
  const runtimeReady = options.prepareRuntime?.then((installer) => {
    if (!lifetime.signal.aborted) runtimeInstaller = makeInstaller(installer);
  });
  const initializeLocalStack = (): Promise<void> => {
    return initializing ??= (async () => {
      await runtimeReady;
      if (!await featureSettings.shouldInitializeLocalStack() || lifetime.signal.aborted) return;
      const { qwenRuntime, localStack } = runtimeManagers();
      const results = await Promise.allSettled([qwenRuntime.initialize(), localStack.initialize()]);
      for (const result of results) if (result.status === "rejected") throw result.reason;
    })().finally(() => { initializing = undefined; });
  };
  const refreshRuntimeStatus = async (): Promise<VoiceRuntimeInstallStatus> => {
    await runtimeReady;
    lifetime.signal.throwIfAborted();
    const status = runtimeInstaller ? await runtimeInstaller.status() : (await runtimeResolver.resolve()).status;
    mobileRuntimeStatus = status.state === "ready" ? { installed: true } : {
      installed: false,
      reason: status.state === "protocol-mismatch" || status.state === "unsupported-platform" ? status.state : "runtime-not-installed",
      ...(status.state === "error" && { detail: status.message }),
    };
    return status;
  };

  const queueRunner = new DiscussionQueueRunner({ store: service, registry: runRegistry,
    async dispatch({ id, messages: history, context }, message, signal) {
      const { backend, codexModel, reasoningEffort, localModel, localModelUrl } = message.settings;
      const messages: VoiceMessage[] = [...history, { id: message.id, role: "user", text: message.text, timestamp: message.createdAt, origin: "text" }];
      const requestId = randomUUID();
      const cancel = () => {
        if (backend === "codex") service.cancel(requestId);
        else void localBridge.cancel(requestId).catch(() => undefined);
      };
      signal.addEventListener("abort", cancel, { once: true });
      try {
        const projectPath = backend === "claude" ? await service.ensureLocalProject(id, messages) : context.projectPath;
        signal.throwIfAborted();
        if (backend === "codex") runRegistry.queuedChats.set(requestId, { discussionId: id, signal });
        const result = backend === "codex"
          ? await service.chat({ id, requestId, messages, kind: "chat", delivery: "text", provider: "subscription", codexModel, reasoningEffort })
          : await localBridge.agentText({ discussionId: id, requestId, messages, backend, kind: "chat", delivery: "text", projectPath,
            context: projectPath ? { ...context, mode: "work", projectPath } : context, reasoningEffort, localModel, localModelUrl });
        signal.throwIfAborted();
        return { id: `${requestId}-reply`, role: "assistant", text: result.text, timestamp: Date.now(), origin: "text",
          modelLabel: backend === "codex" ? "Codex" : backend === "claude" ? "Claude" : "Ollama" };
      } finally {
        signal.removeEventListener("abort", cancel);
        runRegistry.queuedChats.delete(requestId);
      }
    },
  });
  const nudgeQueue = (id: string) => {
    void queueRunner.nudge(id).catch((error) => console.error("语音讨论队列执行失败", error));
  };
  runRegistry.onIdle = nudgeQueue;

  // The client owns the socket across reconnects. This adapter adds the text frame used by IPC.
  const geminiSessions = new Map<string, { senderId: number; close(): void; sendText(text: string): void }>();
  let connectingSessionId: string | undefined;
  const geminiBridge = new GeminiLiveSessionBridge({ contextBroker, actionBroker,
    createClient(clientOptions) {
      const session = geminiSessions.get(connectingSessionId!);
      let ready = false;
      let socket: ReturnType<SocketFactory> | undefined;
      if (session) session.sendText = (text) => {
        if (!ready || socket?.readyState !== 1 || (socket.bufferedAmount ?? 0) >= GEMINI_LIVE_PCM.socketHighWaterBytes) {
          throw new Error("Gemini Live 尚未就绪，请稍后重试。");
        }
        socket.send(JSON.stringify({ realtimeInput: { text } }));
      };
      return new GeminiLiveClient({ ...clientOptions, ...options.gemini,
        socketFactory(url) { ready = false; return socket = options.gemini.socketFactory(url); },
        onEvent(event) {
          if (event.type === "started") ready = true;
          if (event.type === "reconnecting" || event.type === "closed") ready = false;
          clientOptions.onEvent(event);
        },
      });
    },
  });
  const gemini = {
    async start(sender: StartOptions["sender"], port: StartOptions["port"], id: unknown,
      emit: (event: GeminiEvent) => void, transfer: (sessionId: string) => void) {
      lifetime.signal.throwIfAborted();
      if (typeof id !== "string" || !id || id.length > 160) throw new Error("讨论编号无效。");
      const [current, flags] = await Promise.all([discussion(id), featureSettings.get()]);
      updateSettings(flags);
      if (!flags.realtimeVoiceEnabled || !flags.geminiLiveEnabled) throw new Error("请先启用 Gemini Live 语音。");
      if (!current) throw new Error("讨论不存在或已删除。");
      lifetime.signal.throwIfAborted();
      const sessionId = randomUUID();
      const controller = new AbortController();
      if (!runRegistry.register({ runId: sessionId, discussionId: id, kind: "live", controller })) {
        throw new Error("这个讨论正在处理消息或通话，请等待完成。");
      }
      let session: ReturnType<GeminiLiveSessionBridge["start"]> | undefined;
      const close = () => {
        if (!geminiSessions.delete(sessionId)) return;
        runRegistry.unregister(sessionId);
        session?.close();
        port.close();
      };
      geminiSessions.set(sessionId, { senderId: sender.id, close, sendText: () => { throw new Error("Gemini Live 尚未就绪。"); } });
      controller.signal.addEventListener("abort", close, { once: true });
      // Observe bridge lifecycle through the port while leaving its audio protocol intact.
      const bridgePort: StartOptions["port"] = {
        on: port.on.bind(port), off: port.off.bind(port), start: () => port.start(), close,
        postMessage(message) {
          port.postMessage(message);
          const event = message as GeminiLiveEvent | { type: "audio-ack" };
          if (event.type !== "audio" && event.type !== "audio-ack") emit({ ...event, sessionId });
        },
      };
      try {
        transfer(sessionId);
        connectingSessionId = sessionId;
        session = geminiBridge.start({ sender, port: bridgePort, principal: { sessionId: id, discussionId: id, providerId: "gemini-live" },
          ...(flags.writeActionsEnabled && { actionSourceAttribution: [{ source: "discussion", ref: id, tainted: true }] }),
        });
        return { sessionId };
      } catch (error) { close(); throw error; }
      finally { connectingSessionId = undefined; }
    },
    stop(senderId: number, sessionId: unknown) {
      const session = typeof sessionId === "string" ? geminiSessions.get(sessionId) : undefined;
      if (session?.senderId === senderId) session.close();
    },
    sendText(senderId: number, sessionId: unknown, text: unknown) {
      const session = typeof sessionId === "string" ? geminiSessions.get(sessionId) : undefined;
      if (session?.senderId !== senderId) throw new Error("Gemini Live 会话已结束。");
      if (typeof text !== "string" || !text.trim() || Buffer.byteLength(text) > 16_000) throw new Error("Gemini Live 消息无效。");
      session.sendText(text.trim());
    },
  };

  return {
    featureSettings, runtimeResolver, runtimeReady, get runtimeInstaller() { return runtimeInstaller; }, runRegistry, contextBroker, actionBroker, geminiBridge, gemini,
    queueRunner, service, localBridge, initializeLocalStack, refreshRuntimeStatus, nudgeQueue, signal: lifetime.signal,
    mobileRuntimeStatus: () => mobileRuntimeStatus,
    get qwenRuntime() { return runtimeManagers().qwenRuntime; },
    get localStack() { return runtimeManagers().localStack; },
    async start(autoStartLocal = true) {
      await Promise.all([runtimeReady, featureSettings.get().then(updateSettings)]);
      if (lifetime.signal.aborted) return;
      try {
        if (runtimeInstaller && (await runtimeResolver.readPointers()).pending !== undefined) {
          await runtimeInstaller.applyPendingSwitch(lifetime.signal);
        }
      } finally {
        await Promise.all([queueRunner.pumpAll(), ...(autoStartLocal ? [initializeLocalStack()] : [])]);
      }
    },
    async addMobileQueue(input: unknown) {
      const result = await service.addMobileQueue(input);
      if (!result.deleted) nudgeQueue(result.id);
      return result;
    },
    dispose(): Promise<void> {
      return disposal ??= (async () => {
        lifetime.abort();
        runRegistry.onIdle = undefined;
        featureSettings.off("change", updateSettings);
        for (const session of geminiSessions.values()) session.close();
        geminiBridge.dispose();
        const queued = queueRunner.dispose();
        localBridge.dispose();
        service.dispose();
        const results = await Promise.allSettled([queued, actionBroker.dispose(), stopServices()]);
        for (const result of results) if (result.status === "rejected") throw result.reason;
      })();
    },
  };
}

export type VoiceModule = ReturnType<typeof createVoiceModule>;
