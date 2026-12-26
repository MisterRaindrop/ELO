import { ipcChannels, type TerminalAckInput, type TerminalChunk, type TerminalExitPayload } from "../shared/contracts";

/**
 * Isolated-world MessageChannelMain port transfer channel from main to preload.
 * The transferred MessagePort stays inside preload's isolated world and is never exposed
 * directly to the renderer's main world.
 */
export const CORE_TRANSPORT_PORT_CHANNEL = "core:transport-port";

/**
 * Core lifecycle event channel (delivered via MessagePort when attached, or ipcRenderer fallback).
 */
export const CORE_LIFECYCLE_EVENT_CHANNEL = "core:lifecycle";

export type CoreLifecycleState = "connected" | "reconnecting" | "disconnected";

export interface CoreLifecycleEvent {
  state: CoreLifecycleState;
  attempt?: number;
  instanceId?: string;
  reason?: string;
  timestamp?: number;
}

export interface CoreTransportFrame<T = unknown> {
  channel: string;
  payload: T;
  seq?: number;
}

export interface CoreTransportBatchFrame {
  type: "batch";
  frames: CoreTransportFrame[];
}

export type CoreTransportMode = "ipc" | "message-port";

export interface CoreTransportStats {
  mode: CoreTransportMode;
  acceptsRendererMessages: boolean;
  portGeneration: number;
  receivedViaPort: number;
  receivedViaIpc: number;
  sentViaPort: number;
  sentViaIpc: number;
  fallbackSends: number;
  terminal: {
    chunksViaPort: number;
    charsViaPort: number;
    chunksViaIpc: number;
    charsViaIpc: number;
    acksViaPort: number;
    acksViaIpc: number;
  };
}

/** Minimal MessagePort surface available inside Electron's preload isolated world. */
export interface IsolatedMessagePort {
  start?: () => void;
  close?: () => void;
  postMessage: (message: unknown, transfer?: unknown[]) => void;
  addEventListener?: (type: string, listener: (event: unknown) => void) => void;
  removeEventListener?: (type: string, listener: (event: unknown) => void) => void;
  onmessage?: ((event: { data: unknown }) => void) | null;
  onmessageerror?: ((event: unknown) => void) | null;
}

export interface IpcRendererLike {
  on: (channel: string, listener: (event: { ports?: readonly IsolatedMessagePort[] }, ...args: unknown[]) => void) => void;
  removeListener: (channel: string, listener: (event: { ports?: readonly IsolatedMessagePort[] }, ...args: unknown[]) => void) => void;
  send?: (channel: string, ...args: unknown[]) => void;
}

/** High-frequency inbound channels upgraded to MessagePort delivery when a port is attached. */
export const PORT_STREAM_EVENT_CHANNELS: ReadonlySet<string> = new Set<string>([
  ipcChannels.terminalData,
  ipcChannels.terminalExit,
  ipcChannels.terminalShellEvent,
  ipcChannels.terminalError,
  ipcChannels.snapshotChanged,
  CORE_LIFECYCLE_EVENT_CHANNEL,
]);

/** High-frequency outbound channels eligible for a port with a main-process receiver. */
export const PORT_STREAM_SEND_CHANNELS: ReadonlySet<string> = new Set<string>([
  ipcChannels.terminalAck,
  ipcChannels.terminalWrite,
  ipcChannels.terminalResize,
  ipcChannels.terminalFront,
]);

/** Loss-sensitive inbound port channels buffered until the first renderer listener subscribes. */
export const BUFFERED_EARLY_EVENT_CHANNELS: ReadonlySet<string> = new Set<string>([
  ipcChannels.snapshotChanged,
  ipcChannels.terminalExit,
  CORE_LIFECYCLE_EVENT_CHANNEL,
]);

/** Buffered pre-subscribe channels whose queued payloads coalesce to only the latest event. */
export const COALESCED_EARLY_EVENT_CHANNELS: ReadonlySet<string> = new Set<string>([
  ipcChannels.snapshotChanged,
]);

export const DEFAULT_MAX_EARLY_EVENTS_PER_CHANNEL = 64;

type ChannelListener = (payload: unknown) => void;
type IpcHandler = (event: { ports?: readonly IsolatedMessagePort[] }, ...args: unknown[]) => void;

function isTransportFrame(value: unknown): value is CoreTransportFrame {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<CoreTransportFrame>;
  return typeof candidate.channel === "string" && candidate.channel.length > 0 && "payload" in candidate;
}

function isBatchFrame(value: unknown): value is CoreTransportBatchFrame {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<CoreTransportBatchFrame>;
  return candidate.type === "batch" && Array.isArray(candidate.frames);
}

/**
 * ContextBridge-safe port adapter for Gemini Live audio ports.
 * Keeps the native MessagePort inside preload's isolated world without `executeInMainWorld`
 * or `window.postMessage` injection, while exposing the exact MessagePort methods used by
 * renderer audio clients (`start`, `close`, `postMessage`, `addEventListener`, `removeEventListener`).
 */
export interface IsolatedPortFacade {
  start(): void;
  close(): void;
  postMessage(message: unknown, transfer?: unknown[]): void;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
  removeEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
}

export function createIsolatedPortFacade(port: IsolatedMessagePort): IsolatedPortFacade {
  const tracked = new Map<string, Map<(event: { data?: unknown }) => void, (event: unknown) => void>>();
  let closed = false;

  const detachAll = (): void => {
    for (const [type, entries] of tracked) {
      for (const wrapped of entries.values()) {
        port.removeEventListener?.(type, wrapped);
      }
      entries.clear();
    }
    tracked.clear();
  };

  return {
    start(): void {
      if (closed) return;
      port.start?.();
    },
    close(): void {
      if (closed) return;
      closed = true;
      detachAll();
      port.close?.();
    },
    postMessage(message: unknown, transfer?: unknown[]): void {
      if (closed) return;
      if (Array.isArray(transfer) && transfer.length > 0) {
        // Only forward buffers that belong to this isolated world's transferable list.
        const validTransfer = transfer.filter((item) => item instanceof ArrayBuffer);
        if (validTransfer.length > 0) {
          port.postMessage(message, validTransfer);
          return;
        }
      }
      port.postMessage(message);
    },
    addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
      if (closed || typeof listener !== "function") return;
      let byType = tracked.get(type);
      if (!byType) {
        byType = new Map();
        tracked.set(type, byType);
      }
      if (byType.has(listener)) return;
      const wrapped = (rawEvent: unknown): void => {
        if (closed) return;
        const data = typeof rawEvent === "object" && rawEvent !== null && "data" in rawEvent
          ? (rawEvent as { data?: unknown }).data
          : undefined;
        listener(type === "message" ? { data } : {});
      };
      byType.set(listener, wrapped);
      port.addEventListener?.(type, wrapped);
    },
    removeEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
      const byType = tracked.get(type);
      if (!byType) return;
      const wrapped = byType.get(listener);
      if (!wrapped) return;
      byType.delete(listener);
      port.removeEventListener?.(type, wrapped);
    },
  };
}

export interface MessageChannelBridge {
  /** Begin listening for `core:transport-port` handoffs from the main process. */
  start(): void;
  /** Subscribe to a stream channel (receives from MessagePort when attached and ipcRenderer fallback). */
  subscribe<T>(channel: string, listener: (payload: T) => void): () => void;
  /**
   * Send a high-frequency fire-and-forget payload.
   * Uses the attached MessagePort for eligible channels when main has advertised a receiver.
   * Otherwise uses `ipcRenderer.send`, including when a port send fails.
   */
  send(channel: string, payload?: unknown): void;
  /** Manually attach a port (used by the IPC receiver and unit tests). */
  attachPort(port: IsolatedMessagePort, acceptsRendererMessages?: boolean): void;
  /** Detach and close the currently active port, reverting immediately to IPC fallback. */
  detachPort(closePort?: boolean): void;
  /** Inspect current transport mode and counters. */
  getStats(): CoreTransportStats;
  /** Stop listening and clean up all port and IPC listeners. */
  dispose(): void;
}

export function createMessageChannelBridge(
  ipc: IpcRendererLike,
  options?: {
    portChannel?: string;
    eventChannels?: ReadonlySet<string>;
    sendChannels?: ReadonlySet<string>;
    bufferedEarlyChannels?: ReadonlySet<string>;
    coalescedEarlyChannels?: ReadonlySet<string>;
    maxEarlyEventsPerChannel?: number;
  },
): MessageChannelBridge {
  const portChannel = options?.portChannel ?? CORE_TRANSPORT_PORT_CHANNEL;
  const eventChannels = options?.eventChannels ?? PORT_STREAM_EVENT_CHANNELS;
  const sendChannels = options?.sendChannels ?? PORT_STREAM_SEND_CHANNELS;
  const bufferedEarlyChannels = options?.bufferedEarlyChannels ?? BUFFERED_EARLY_EVENT_CHANNELS;
  const coalescedEarlyChannels = options?.coalescedEarlyChannels ?? COALESCED_EARLY_EVENT_CHANNELS;
  const maxEarlyEventsPerChannel = Math.max(
    1,
    Math.floor(options?.maxEarlyEventsPerChannel ?? DEFAULT_MAX_EARLY_EVENTS_PER_CHANNEL),
  );

  // Subscriptions change much less often than frames arrive. Each dispatch can
  // iterate the current snapshot even if a callback replaces it mid-frame.
  const listeners = new Map<string, readonly ChannelListener[]>();
  const ipcHandlers = new Map<string, IpcHandler>();
  const earlyEventQueues = new Map<string, unknown[]>();
  const subscribedOnceChannels = new Set<string>();
  // A large final reset can still be in xterm's frame queue when main's exit
  // deadline fires. Keep only ACK accounting, never the snapshot or PTY buffers.
  const resetEpochs = new Map<string, { epoch: number; remaining: number }>();
  const pendingExits = new Map<string, { payload: TerminalExitPayload; timer: ReturnType<typeof setTimeout> }>();

  let started = false;
  let disposed = false;
  let activePort: IsolatedMessagePort | null = null;
  let portAcceptsRendererMessages = false;
  let portMessageHandler: ((event: unknown) => void) | null = null;
  let portCloseHandler: ((event: unknown) => void) | null = null;
  let portErrorHandler: ((event: unknown) => void) | null = null;

  let portGeneration = 0;
  let receivedViaPort = 0;
  let receivedViaIpc = 0;
  let sentViaPort = 0;
  let sentViaIpc = 0;
  let fallbackSends = 0;
  // A lifecycle-only port says nothing about actual terminal traffic. Count UTF-16
  // units like outputSeq without encoding, copying, or keeping any terminal text.
  const terminal = { chunksViaPort: 0, charsViaPort: 0, chunksViaIpc: 0, charsViaIpc: 0, acksViaPort: 0, acksViaIpc: 0 };

  const bufferEarlyEvent = (channel: string, payload: unknown): void => {
    if (!bufferedEarlyChannels.has(channel) || subscribedOnceChannels.has(channel)) return;
    let queue = earlyEventQueues.get(channel);
    if (!queue) {
      queue = [];
      earlyEventQueues.set(channel, queue);
    }
    if (coalescedEarlyChannels.has(channel)) {
      queue[0] = payload;
      return;
    }
    if (queue.length >= maxEarlyEventsPerChannel) {
      queue.shift();
    }
    queue.push(payload);
  };

  const dispatch = (channel: string, payload: unknown, fromPort = false): void => {
    const channelListeners = listeners.get(channel);
    if (!channelListeners) {
      if (fromPort) {
        bufferEarlyEvent(channel, payload);
      }
      return;
    }
    if (channel === ipcChannels.terminalData) {
      const chunk = payload as TerminalChunk | null;
      const data = chunk?.data;
      if (chunk?.reset) {
        if (chunk.ack) {
          resetEpochs.set(chunk.connectionId, { epoch: chunk.ack.epoch, remaining: chunk.ack.chars });
          renewExitDeadline(chunk.connectionId);
        } else {
          resetEpochs.delete(chunk.connectionId);
        }
      }
      if (typeof data === "string") {
        if (fromPort) {
          terminal.chunksViaPort++;
          terminal.charsViaPort += data.length;
        } else {
          terminal.chunksViaIpc++;
          terminal.charsViaIpc += data.length;
        }
      }
    }
    for (const listener of channelListeners) {
      listener(payload);
    }
  };

  const releaseExit = (id: string): void => {
    const exit = pendingExits.get(id);
    if (!exit) return;
    clearTimeout(exit.timer);
    pendingExits.delete(id);
    resetEpochs.delete(id);
    if (!disposed) dispatch(ipcChannels.terminalExit, exit.payload);
  };

  const renewExitDeadline = (id: string): void => {
    const exit = pendingExits.get(id);
    if (!exit) return;
    clearTimeout(exit.timer);
    exit.timer = setTimeout(() => releaseExit(id), 45_000);
  };

  const receiveExit = (payload: TerminalExitPayload): void => {
    const id = typeof payload === "string" ? payload : payload.connectionId;
    if (pendingExits.has(id)) return;
    const draining = resetEpochs.has(id);
    if (!draining && !activePort) {
      dispatch(ipcChannels.terminalExit, payload);
      return;
    }
    // Older senders have no receipt for a bare reset. Give already posted
    // port messages a dispatch turn before retiring their listener. Current
    // senders wait for the reset epoch, even for an empty screen.
    const timer = setTimeout(() => releaseExit(id), draining ? 45_000 : 32);
    pendingExits.set(id, { payload, timer });
  };

  const deliverPortFrame = (raw: unknown): void => {
    if (isTransportFrame(raw) && eventChannels.has(raw.channel)) {
      receivedViaPort += 1;
      dispatch(raw.channel, raw.payload, true);
    }
  };

  const handlePortFrame = (raw: unknown): void => {
    const frames = isBatchFrame(raw) ? raw.frames : raw;
    if (Array.isArray(frames)) {
      const generation = portGeneration;
      for (const frame of frames) {
        // A failed ACK switches to IPC, but the rest of this batch is already
        // here. Only replacement with a newer port invalidates these frames.
        if (disposed || portGeneration !== generation) break;
        deliverPortFrame(frame);
      }
    } else {
      deliverPortFrame(frames);
    }
  };

  const detachPort = (closePort = true): void => {
    const port = activePort;
    if (!port) return;
    activePort = null;
    portAcceptsRendererMessages = false;
    if (portMessageHandler) {
      if (port.removeEventListener) port.removeEventListener("message", portMessageHandler);
      if (port.onmessage === portMessageHandler) port.onmessage = null;
    }
    if (portCloseHandler) {
      port.removeEventListener?.("close", portCloseHandler);
    }
    if (portErrorHandler) {
      if (port.removeEventListener) port.removeEventListener("messageerror", portErrorHandler);
      if (port.onmessageerror === portErrorHandler) port.onmessageerror = null;
    }
    portMessageHandler = null;
    portCloseHandler = null;
    portErrorHandler = null;
    if (closePort) {
      try {
        port.close?.();
      } catch {
        // Ignore close errors on an already closed port.
      }
    }
  };

  const attachPort = (port: IsolatedMessagePort, acceptsRendererMessages = false): void => {
    if (disposed) {
      try {
        port.close?.();
      } catch {
        // Ignore.
      }
      return;
    }
    if (activePort === port) return;
    // Seamlessly replace any previous port (e.g., after elo-core restart).
    detachPort(true);
    activePort = port;
    portAcceptsRendererMessages = acceptsRendererMessages;
    portGeneration += 1;

    const onMessage = (event: unknown): void => {
      if (activePort !== port || disposed) return;
      const data = typeof event === "object" && event !== null && "data" in event
        ? (event as { data: unknown }).data
        : event;
      handlePortFrame(data);
    };
    const onClose = (): void => {
      if (activePort !== port) return;
      detachPort(false);
    };
    const onError = (): void => {
      if (activePort !== port) return;
      detachPort(true);
    };

    portMessageHandler = onMessage;
    portCloseHandler = onClose;
    portErrorHandler = onError;

    try {
      if (typeof port.addEventListener === "function") {
        port.addEventListener("message", onMessage);
        port.addEventListener("close", onClose);
        port.addEventListener("messageerror", onError);
      } else {
        port.onmessage = onMessage;
        port.onmessageerror = onError;
      }
      port.start?.();
    } catch {
      // Close even a partially installed endpoint so main can resume IPC delivery.
      onError();
    }
  };

  const onPortTransfer: IpcHandler = (event, capabilities): void => {
    const port = event?.ports?.[0];
    if (!port) return;
    const acceptsRendererMessages =
      typeof capabilities === "object" &&
      capabilities !== null &&
      "acceptsRendererMessages" in capabilities &&
      capabilities.acceptsRendererMessages === true;
    attachPort(port, acceptsRendererMessages);
  };

  const ensureIpcSubscription = (channel: string): void => {
    if (ipcHandlers.has(channel)) return;
    const handler: IpcHandler = (_event, payload): void => {
      if (disposed) return;
      receivedViaIpc += 1;
      if (channel === ipcChannels.terminalExit) return receiveExit(payload as TerminalExitPayload);
      dispatch(channel, payload);
    };
    ipcHandlers.set(channel, handler);
    ipc.on(channel, handler);
  };

  const releaseIpcSubscriptionIfUnused = (channel: string): void => {
    if (listeners.has(channel)) return;
    const handler = ipcHandlers.get(channel);
    if (handler) {
      ipcHandlers.delete(channel);
      ipc.removeListener(channel, handler);
    }
  };

  return {
    start(): void {
      if (started || disposed) return;
      started = true;
      ipc.on(portChannel, onPortTransfer);
    },

    subscribe<T>(channel: string, listener: (payload: T) => void): () => void {
      if (disposed) return () => undefined;
      const typedListener = listener as ChannelListener;
      const previous = listeners.get(channel);
      if (!previous) listeners.set(channel, [typedListener]);
      else if (!previous.includes(typedListener)) listeners.set(channel, [...previous, typedListener]);
      // Main chooses exactly one route per event. A receive-only port, a handoff
      // in progress or a failed post can all be followed by immediate IPC data.
      ensureIpcSubscription(channel);
      subscribedOnceChannels.add(channel);

      let subscribed = true;
      const unsubscribe = (): void => {
        if (!subscribed) return;
        subscribed = false;
        const current = listeners.get(channel);
        if (current?.includes(typedListener)) {
          if (current.length === 1) listeners.delete(channel);
          else listeners.set(channel, current.filter((entry) => entry !== typedListener));
        }
        releaseIpcSubscriptionIfUnused(channel);
      };

      const queued = earlyEventQueues.get(channel);
      if (queued && queued.length > 0) {
        earlyEventQueues.delete(channel);
        for (const payload of queued) {
          if (disposed || !subscribed) break;
          typedListener(payload);
        }
      }

      return unsubscribe;
    },

    send(channel: string, payload?: unknown): void {
      if (disposed) return;
      if (channel === ipcChannels.terminalAck && resetEpochs.size) {
        const ack = payload as TerminalAckInput;
        const reset = resetEpochs.get(ack?.connectionId);
        if (reset && reset.epoch === ack.epoch && Number.isSafeInteger(ack.chars) && ack.chars > 0) {
          reset.remaining -= ack.chars;
          if (reset.remaining > 0) {
            renewExitDeadline(ack.connectionId);
          } else {
            resetEpochs.delete(ack.connectionId);
            // Do not re-enter a writer synchronously from its own completion callback.
            if (pendingExits.has(ack.connectionId)) queueMicrotask(() => {
              if (!resetEpochs.has(ack.connectionId)) releaseExit(ack.connectionId);
            });
          }
        }
      }
      if (activePort && portAcceptsRendererMessages && sendChannels.has(channel)) {
        try {
          activePort.postMessage({ channel, payload });
          sentViaPort += 1;
          if (channel === ipcChannels.terminalAck) terminal.acksViaPort++;
          return;
        } catch {
          // Port failed or closed — immediately detach and fall back to ipcRenderer so no frame is dropped.
          detachPort(true);
          fallbackSends += 1;
        }
      }
      sentViaIpc += 1;
      if (channel === ipcChannels.terminalAck) terminal.acksViaIpc++;
      ipc.send?.(channel, payload);
    },

    attachPort,
    detachPort,

    getStats(): CoreTransportStats {
      return {
        mode: activePort ? "message-port" : "ipc",
        acceptsRendererMessages: portAcceptsRendererMessages,
        portGeneration,
        receivedViaPort,
        receivedViaIpc,
        sentViaPort,
        sentViaIpc,
        fallbackSends,
        terminal: { ...terminal },
      };
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      detachPort(true);
      if (started) {
        started = false;
        ipc.removeListener(portChannel, onPortTransfer);
      }
      for (const [channel, handler] of ipcHandlers) {
        ipc.removeListener(channel, handler);
      }
      ipcHandlers.clear();
      listeners.clear();
      earlyEventQueues.clear();
      subscribedOnceChannels.clear();
      for (const exit of pendingExits.values()) clearTimeout(exit.timer);
      pendingExits.clear();
      resetEpochs.clear();
    },
  };
}
