import { describe, expect, it, vi } from "vitest";
import { ipcChannels } from "../shared/contracts";
import {
  CORE_LIFECYCLE_EVENT_CHANNEL,
  CORE_TRANSPORT_PORT_CHANNEL,
  createIsolatedPortFacade,
  createMessageChannelBridge,
  type IsolatedMessagePort,
  type IpcRendererLike,
} from "./message-channel-bridge";

function createFakeIpc() {
  const listeners = new Map<string, Set<(event: { ports?: readonly IsolatedMessagePort[] }, ...args: unknown[]) => void>>();
  const send = vi.fn();
  const on = vi.fn((channel: string, listener: (event: { ports?: readonly IsolatedMessagePort[] }, ...args: unknown[]) => void) => {
    let set = listeners.get(channel);
    if (!set) {
      set = new Set();
      listeners.set(channel, set);
    }
    set.add(listener);
  });
  const removeListener = vi.fn((channel: string, listener: (event: { ports?: readonly IsolatedMessagePort[] }, ...args: unknown[]) => void) => {
    listeners.get(channel)?.delete(listener);
  });

  const emit = (channel: string, payload?: unknown, ports?: IsolatedMessagePort[]) => {
    for (const listener of [...(listeners.get(channel) ?? [])]) {
      listener({ ports }, payload);
    }
  };

  return { ipc: { on, removeListener, send } satisfies IpcRendererLike, emit, listeners, send, on, removeListener };
}

function createFakePort() {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const start = vi.fn<() => void>();
  const close = vi.fn<() => void>();
  const postMessage = vi.fn<(message: unknown, transfer?: unknown[]) => void>();
  const addEventListener = vi.fn<(type: string, listener: (event: unknown) => void) => void>((type, listener) => {
    let set = listeners.get(type);
    if (!set) {
      set = new Set();
      listeners.set(type, set);
    }
    set.add(listener);
  });
  const removeEventListener = vi.fn<(type: string, listener: (event: unknown) => void) => void>((type, listener) => {
    listeners.get(type)?.delete(listener);
  });
  const port = {
    start,
    close,
    postMessage,
    addEventListener,
    removeEventListener,
    emit(type: string, event?: unknown) {
      for (const listener of [...(listeners.get(type) ?? [])]) {
        listener(event);
      }
    },
  } satisfies IsolatedMessagePort & { emit(type: string, event?: unknown): void };
  return port;
}

describe("createMessageChannelBridge", () => {
  it("dispatches a final bare reset before an overtaking IPC exit without inventing ACK credit", async () => {
    vi.useFakeTimers();
    const fake = createFakeIpc();
    const bridge = createMessageChannelBridge(fake.ipc);
    const port = createFakePort();
    try {
      bridge.attachPort(port);
      const events: unknown[] = [];
      const stop = bridge.subscribe(ipcChannels.terminalData, value => events.push(value));
      bridge.subscribe(ipcChannels.terminalExit, value => { stop(); events.push(value); });
      const reset = { connectionId: "pty", data: "final", reset: true };
      fake.emit(ipcChannels.terminalExit, "pty");
      await vi.advanceTimersByTimeAsync(1);
      port.emit("message", { data: { channel: ipcChannels.terminalData, payload: reset } });
      await vi.runAllTimersAsync();
      expect(events).toEqual([reset, "pty"]);
      expect(fake.send).not.toHaveBeenCalled();
    } finally { bridge.dispose(); vi.useRealTimers(); }
  });

  it.each([true, false])("holds an IPC exit through the newest reset's parse acknowledgment (exit first: %s)", async (exitFirst) => {
    vi.useFakeTimers();
    const fake = createFakeIpc();
    const bridge = createMessageChannelBridge(fake.ipc);
    const port = createFakePort();
    try {
      bridge.attachPort(port);
      const exit = { connectionId: "pty", reason: "process-exit", outputGap: "ack-timeout" };
      const seen = vi.fn();
      bridge.subscribe(ipcChannels.terminalData, () => {});
      bridge.subscribe(ipcChannels.terminalExit, seen);
      if (exitFirst) fake.emit(ipcChannels.terminalExit, exit);
      for (const epoch of [7, 8]) {
        const data = exitFirst ? "x".repeat(100) : "";
        const payload = { connectionId: "pty", reset: true, data, ack: { epoch, chars: data.length || 1 } };
        port.emit("message", { data: { channel: ipcChannels.terminalData, payload } });
      }
      if (!exitFirst) fake.emit(ipcChannels.terminalExit, exit);
      fake.emit(ipcChannels.terminalExit, "other");
      const ack = (epoch: number, chars: number) => bridge.send(ipcChannels.terminalAck, { connectionId: "pty", epoch, chars });
      ack(7, exitFirst ? 100 : 1);
      if (exitFirst) ack(8, 30);
      await vi.advanceTimersByTimeAsync(12_380);
      expect(seen).toHaveBeenCalledExactlyOnceWith("other");
      ack(8, exitFirst ? 70 : 1);
      await vi.runAllTimersAsync();
      expect(seen.mock.calls).toEqual([["other"], [exit]]);
      expect(fake.send).toHaveBeenCalledTimes(exitFirst ? 3 : 2);
    } finally { bridge.dispose(); vi.useRealTimers(); }
  });

  it("falls back to ipcRenderer before any MessagePort is attached and cleans up unused IPC listeners", () => {
    const fake = createFakeIpc();
    const bridge = createMessageChannelBridge(fake.ipc);
    bridge.start();

    expect(bridge.getStats().mode).toBe("ipc");

    const received: unknown[] = [];
    const unsub1 = bridge.subscribe(ipcChannels.terminalData, (chunk) => received.push(["l1", chunk]));
    const unsub2 = bridge.subscribe(ipcChannels.terminalData, (chunk) => received.push(["l2", chunk]));

    // Only one shared ipcRenderer listener per channel regardless of subscriber count.
    expect(fake.listeners.get(ipcChannels.terminalData)?.size).toBe(1);

    fake.emit(ipcChannels.terminalData, { connectionId: "c1", data: "abc" });
    expect(received).toEqual([
      ["l1", { connectionId: "c1", data: "abc" }],
      ["l2", { connectionId: "c1", data: "abc" }],
    ]);

    bridge.send(ipcChannels.terminalAck, { connectionId: "c1", bytes: 3 });
    expect(fake.send).toHaveBeenCalledExactlyOnceWith(ipcChannels.terminalAck, { connectionId: "c1", bytes: 3 });

    // Unsubscribing one keeps IPC listener active; unsubscribing the last removes it.
    unsub1();
    expect(fake.listeners.get(ipcChannels.terminalData)?.size).toBe(1);
    unsub2();
    expect(fake.listeners.get(ipcChannels.terminalData)?.size).toBe(0);

    // Idempotent unsubscribe does not throw or double-remove.
    unsub2();
    bridge.dispose();
  });

  it("upgrades inbound streams and outbound sends to MessagePort upon core:transport-port handoff", () => {
    const fake = createFakeIpc();
    const bridge = createMessageChannelBridge(fake.ipc);
    bridge.start();

    const dataEvents: unknown[] = [];
    const snapshotEvents: unknown[] = [];
    const lifecycleEvents: unknown[] = [];
    bridge.subscribe(ipcChannels.terminalData, (v) => dataEvents.push(v));
    bridge.subscribe(ipcChannels.snapshotChanged, (v) => snapshotEvents.push(v));
    bridge.subscribe(CORE_LIFECYCLE_EVENT_CHANNEL, (v) => lifecycleEvents.push(v));

    const port = createFakePort();
    fake.emit(CORE_TRANSPORT_PORT_CHANNEL, { acceptsRendererMessages: true }, [port]);

    expect(port.start).toHaveBeenCalledOnce();
    expect(bridge.getStats().mode).toBe("message-port");
    expect(bridge.getStats().portGeneration).toBe(1);

    // Single frame, batch frame, array frame, plus malformed/unauthorized frames ignored safely.
    port.emit("message", { data: { channel: ipcChannels.terminalData, payload: { id: 1 } } });
    port.emit("message", {
      data: {
        type: "batch",
        frames: [
          { channel: ipcChannels.terminalData, payload: { id: 2 } },
          { channel: ipcChannels.snapshotChanged, payload: { revision: 9 } },
          { channel: "unallowed:channel", payload: { bad: true } },
        ],
      },
    });
    port.emit("message", {
      data: [
        { channel: CORE_LIFECYCLE_EVENT_CHANNEL, payload: { state: "connected", instanceId: "core-2" } },
      ],
    });
    port.emit("message", { data: null });
    port.emit("message", { data: { channel: 123 } });

    expect(dataEvents).toEqual([{ id: 1 }, { id: 2 }]);
    expect(snapshotEvents).toEqual([{ revision: 9 }]);
    expect(lifecycleEvents).toEqual([{ state: "connected", instanceId: "core-2" }]);

    // Eligible outbound channels use port.postMessage; non-port send channels still use ipcRenderer.send.
    bridge.send(ipcChannels.terminalWrite, { connectionId: "c1", data: "ls\n" });
    expect(port.postMessage).toHaveBeenCalledWith({
      channel: ipcChannels.terminalWrite,
      payload: { connectionId: "c1", data: "ls\n" },
    });
    expect(fake.send).not.toHaveBeenCalled();

    bridge.send(ipcChannels.remoteFileDragStart, { path: "/tmp/a" });
    expect(fake.send).toHaveBeenCalledExactlyOnceWith(ipcChannels.remoteFileDragStart, { path: "/tmp/a" });

    expect(bridge.getStats()).toMatchObject({
      mode: "message-port",
      portGeneration: 1,
      receivedViaPort: 4,
      sentViaPort: 1,
      sentViaIpc: 1,
      fallbackSends: 0,
    });

    bridge.dispose();
  });

  it("replaces an existing port cleanly on core restart and falls back immediately on send error", () => {
    const fake = createFakeIpc();
    const bridge = createMessageChannelBridge(fake.ipc);
    bridge.start();

    const received: unknown[] = [];
    bridge.subscribe(ipcChannels.terminalData, (v) => received.push(v));

    const port1 = createFakePort();
    const port2 = createFakePort();

    fake.emit(CORE_TRANSPORT_PORT_CHANNEL, undefined, [port1]);
    expect(bridge.getStats().portGeneration).toBe(1);

    // Second port arrives (e.g. elo-core restarted): old port is closed and ignored.
    fake.emit(CORE_TRANSPORT_PORT_CHANNEL, { acceptsRendererMessages: true }, [port2]);
    expect(port1.close).toHaveBeenCalledOnce();
    expect(bridge.getStats().portGeneration).toBe(2);

    port1.emit("message", { data: { channel: ipcChannels.terminalData, payload: "stale" } });
    port2.emit("message", { data: { channel: ipcChannels.terminalData, payload: "fresh" } });
    expect(received).toEqual(["fresh"]);

    // Simulate port2 throwing on postMessage: bridge detaches port2 and falls back to ipcRenderer.send without losing the frame.
    port2.postMessage.mockImplementationOnce(() => {
      throw new Error("Port neutered");
    });
    bridge.send(ipcChannels.terminalAck, { connectionId: "c1", bytes: 512 });

    expect(port2.close).toHaveBeenCalledOnce();
    expect(fake.send).toHaveBeenCalledExactlyOnceWith(ipcChannels.terminalAck, { connectionId: "c1", bytes: 512 });
    expect(bridge.getStats()).toMatchObject({
      mode: "ipc",
      fallbackSends: 1,
      sentViaIpc: 1,
    });

    bridge.dispose();
  });

  it("keeps IPC live when port startup fails, without leaking a partial listener", () => {
    const fake = createFakeIpc();
    const bridge = createMessageChannelBridge(fake.ipc);
    const received = vi.fn();
    bridge.subscribe(ipcChannels.terminalData, received);
    const failed = createFakePort();
    failed.start.mockImplementation(() => { throw new Error("already closed"); });
    bridge.attachPort(failed, true);
    expect(failed.close).toHaveBeenCalledOnce();
    failed.emit("message", { data: { channel: ipcChannels.terminalData, payload: "stale" } });
    fake.emit(ipcChannels.terminalData, "current");
    expect(received).toHaveBeenCalledExactlyOnceWith("current");
    bridge.send(ipcChannels.terminalWrite, "input");
    expect(fake.send).toHaveBeenCalledExactlyOnceWith(ipcChannels.terminalWrite, "input");
    expect(failed.postMessage).not.toHaveBeenCalled();
    bridge.dispose();
  });

  it("ignores repeated handoffs and stops an obsolete batch when the consumer replaces the port", () => {
    const fake = createFakeIpc();
    const bridge = createMessageChannelBridge(fake.ipc);
    const first = createFakePort(), next = createFakePort();
    const seen: number[] = [];
    bridge.subscribe<number>(ipcChannels.terminalData, value => {
      seen.push(value);
      if (value === 1) bridge.attachPort(next);
    });
    bridge.attachPort(first);
    bridge.attachPort(first);
    expect(first.start).toHaveBeenCalledOnce();
    const frame = (payload: number) => ({ channel: ipcChannels.terminalData, payload });
    first.emit("message", { data: [frame(1), frame(2)] });
    next.emit("message", { data: frame(2) });
    fake.emit(ipcChannels.terminalData, 3);
    expect(seen).toEqual([1, 2, 3]);
    bridge.dispose();
  });

  it("finishes an already received batch over IPC when the first ACK loses the port", () => {
    const fake = createFakeIpc();
    const bridge = createMessageChannelBridge(fake.ipc);
    const port = createFakePort();
    port.postMessage.mockImplementationOnce(() => { throw new Error("closed"); });
    bridge.attachPort(port, true);
    bridge.subscribe<number>(ipcChannels.terminalData, chars => {
      bridge.send(ipcChannels.terminalAck, { chars, epoch: 7 });
    });
    port.emit("message", { data: [1, 2].map(payload => ({ channel: ipcChannels.terminalData, payload })) });
    expect(port.postMessage).toHaveBeenCalledOnce();
    expect(fake.send.mock.calls).toEqual([
      [ipcChannels.terminalAck, { chars: 1, epoch: 7 }],
      [ipcChannels.terminalAck, { chars: 2, epoch: 7 }],
    ]);
    bridge.dispose();
  });

  it("does not retain send capability when a port is replaced by an older handoff", () => {
    const fake = createFakeIpc();
    const bridge = createMessageChannelBridge(fake.ipc);
    bridge.start();

    const bidirectional = createFakePort();
    const receiveOnly = createFakePort();
    const payload = { connectionId: "term", data: "a" };
    fake.emit(CORE_TRANSPORT_PORT_CHANNEL, { acceptsRendererMessages: true }, [bidirectional]);
    bridge.send(ipcChannels.terminalWrite, payload);
    expect(bidirectional.postMessage).toHaveBeenCalledExactlyOnceWith({ channel: ipcChannels.terminalWrite, payload });

    fake.emit(CORE_TRANSPORT_PORT_CHANNEL, null, [receiveOnly]);
    bridge.send(ipcChannels.terminalWrite, payload);
    expect(bidirectional.postMessage).toHaveBeenCalledTimes(1);
    expect(receiveOnly.postMessage).not.toHaveBeenCalled();
    expect(fake.send).toHaveBeenCalledExactlyOnceWith(ipcChannels.terminalWrite, payload);
    bridge.dispose();
  });

  it("takes a listener snapshot per frame when a batch changes subscriptions before exit", () => {
    const bridge = createMessageChannelBridge(createFakeIpc().ipc);
    const port = createFakePort();
    bridge.attachPort(port);
    const seen: string[] = [];
    let unsubscribe = () => {};
    const next = (data: number) => { seen.push(`new ${data}`); };
    bridge.subscribe<number>(ipcChannels.terminalData, data => {
      seen.push(`first ${data}`);
      unsubscribe();
      bridge.subscribe(ipcChannels.terminalData, next);
    });
    unsubscribe = bridge.subscribe<number>(ipcChannels.terminalData, data => seen.push(`old ${data}`));
    bridge.subscribe(ipcChannels.terminalExit, () => seen.push("exit"));
    port.emit("message", { data: { type: "batch", frames: [
      { channel: ipcChannels.terminalData, payload: 1 },
      { channel: ipcChannels.terminalData, payload: 2 },
      { channel: ipcChannels.terminalData, payload: 3 },
      { channel: ipcChannels.terminalExit, payload: 0 },
    ] } });
    expect(seen).toEqual(["first 1", "old 1", "first 2", "new 2", "first 3", "new 3", "exit"]);
    expect(bridge.getStats().receivedViaPort).toBe(4);
    bridge.dispose();
  });

  it("supports ports exposing onmessage/onmessageerror without addEventListener", () => {
    const fake = createFakeIpc();
    const bridge = createMessageChannelBridge(fake.ipc);
    const received: unknown[] = [];
    bridge.subscribe(ipcChannels.terminalData, (v) => received.push(v));

    const minimalPort: IsolatedMessagePort = {
      postMessage: vi.fn(),
      close: vi.fn(),
      onmessage: null,
      onmessageerror: null,
    };
    bridge.attachPort(minimalPort);
    minimalPort.onmessage?.({ data: { channel: ipcChannels.terminalData, payload: "ok" } });
    expect(received).toEqual(["ok"]);

    minimalPort.onmessageerror?.({});
    expect(bridge.getStats().mode).toBe("ipc");
    bridge.dispose();
  });

  it("P2-15: buffers early snapshot:changed, terminal:exit, and core:lifecycle events before first subscribe and flushes in order", () => {
    const fake = createFakeIpc();
    const bridge = createMessageChannelBridge(fake.ipc);
    bridge.start();

    const port = createFakePort();
    fake.emit(CORE_TRANSPORT_PORT_CHANNEL, undefined, [port]);

    // Events arrive BEFORE any renderer listener has subscribed:
    // 1. Multiple snapshot:changed events coalesce to the latest payload
    port.emit("message", { data: { channel: ipcChannels.snapshotChanged, payload: { rev: 1 } } });
    port.emit("message", { data: { channel: ipcChannels.snapshotChanged, payload: { rev: 2 } } });
    port.emit("message", { data: { channel: ipcChannels.snapshotChanged, payload: { rev: 3 } } });

    // 2. Multiple terminal:exit events are preserved in FIFO order
    port.emit("message", { data: { channel: ipcChannels.terminalExit, payload: { connectionId: "t1", code: 0 } } });
    port.emit("message", { data: { channel: ipcChannels.terminalExit, payload: { connectionId: "t2", code: 137 } } });

    // 3. core:lifecycle events are preserved in FIFO order
    port.emit("message", { data: { channel: CORE_LIFECYCLE_EVENT_CHANNEL, payload: { state: "reconnecting", attempt: 1 } } });
    port.emit("message", { data: { channel: CORE_LIFECYCLE_EVENT_CHANNEL, payload: { state: "connected", instanceId: "c-1" } } });

    // 4. High-frequency non-buffered channel (terminal:data) is NOT buffered before subscribe
    port.emit("message", { data: { channel: ipcChannels.terminalData, payload: { connectionId: "t1", data: "early" } } });

    const snapshots: unknown[] = [];
    const exits: unknown[] = [];
    const lifecycles: unknown[] = [];
    const dataChunks: unknown[] = [];

    bridge.subscribe(ipcChannels.snapshotChanged, (p) => snapshots.push(p));
    bridge.subscribe(ipcChannels.terminalExit, (p) => exits.push(p));
    bridge.subscribe(CORE_LIFECYCLE_EVENT_CHANNEL, (p) => lifecycles.push(p));
    bridge.subscribe(ipcChannels.terminalData, (p) => dataChunks.push(p));

    expect(snapshots).toEqual([{ rev: 3 }]);
    expect(exits).toEqual([
      { connectionId: "t1", code: 0 },
      { connectionId: "t2", code: 137 },
    ]);
    expect(lifecycles).toEqual([
      { state: "reconnecting", attempt: 1 },
      { state: "connected", instanceId: "c-1" },
    ]);
    expect(dataChunks).toEqual([]);

    // Second subscriber does not replay already-flushed early events
    const secondExits: unknown[] = [];
    bridge.subscribe(ipcChannels.terminalExit, (p) => secondExits.push(p));
    expect(secondExits).toEqual([]);

    // Live events continue to deliver normally to all subscribers
    port.emit("message", { data: { channel: ipcChannels.terminalExit, payload: { connectionId: "t3", code: 1 } } });
    expect(exits).toHaveLength(3);
    expect(secondExits).toEqual([{ connectionId: "t3", code: 1 }]);

    bridge.dispose();
  });

  it("P2-15: bounds early-event queue per channel to maxEarlyEventsPerChannel (default 64)", () => {
    const fake = createFakeIpc();
    const bridge = createMessageChannelBridge(fake.ipc, { maxEarlyEventsPerChannel: 4 });
    bridge.start();

    const port = createFakePort();
    fake.emit(CORE_TRANSPORT_PORT_CHANNEL, undefined, [port]);

    for (let i = 1; i <= 7; i += 1) {
      port.emit("message", { data: { channel: ipcChannels.terminalExit, payload: { seq: i } } });
    }

    const exits: unknown[] = [];
    bridge.subscribe(ipcChannels.terminalExit, (p) => exits.push(p));
    expect(exits).toEqual([{ seq: 4 }, { seq: 5 }, { seq: 6 }, { seq: 7 }]);

    bridge.dispose();
  });
});

describe("createIsolatedPortFacade", () => {
  it("proxies port operations safely and detaches all listeners on close", () => {
    const raw = createFakePort();
    const facade = createIsolatedPortFacade(raw);

    facade.start();
    expect(raw.start).toHaveBeenCalledOnce();

    const onMessage = vi.fn();
    const onClose = vi.fn();
    facade.addEventListener("message", onMessage);
    facade.addEventListener("close", onClose);

    raw.emit("message", { data: { type: "audio", frameId: 1 } });
    expect(onMessage).toHaveBeenCalledExactlyOnceWith({ data: { type: "audio", frameId: 1 } });

    const pcm = new ArrayBuffer(16);
    facade.postMessage({ type: "audio", pcm }, [pcm, "ignored-non-transferable"]);
    expect(raw.postMessage).toHaveBeenCalledWith({ type: "audio", pcm }, [pcm]);

    facade.removeEventListener("message", onMessage);
    raw.emit("message", { data: { type: "audio", frameId: 2 } });
    expect(onMessage).toHaveBeenCalledOnce();

    facade.close();
    expect(raw.close).toHaveBeenCalledOnce();
    // Subsequent calls after close are no-ops.
    raw.emit("close", {});
    expect(onClose).not.toHaveBeenCalled();
    facade.postMessage({ type: "after-close" });
    expect(raw.postMessage).toHaveBeenCalledOnce();
  });
});
