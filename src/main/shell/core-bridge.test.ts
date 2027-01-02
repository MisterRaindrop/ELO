import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CORE_BRIDGE_IPC_CHANNELS,
  CORE_BRIDGE_LIFECYCLE_CHANNEL,
  CORE_BRIDGE_TRANSPORT_PORT_CHANNEL,
  CoreBridge,
  readDomainRoutingSettingsFile,
  resolveEloCoreBinaryPath,
  writeDomainRoutingSettingsFileAtomic,
  type AttachableWebContentsLike,
  type IpcMainLike,
  type MainMessagePortLike,
} from "./core-bridge";
import { ELO_CORE_PROTOCOL_VERSION, type CoreProcessHandle } from "./core-launcher";

const VALID_TOKEN = "c".repeat(64);
const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "elo-core-bridge-"));
  tempDirs.push(dir);
  return dir;
}

function createMemoryDuplexPair(): [Duplex, Duplex] {
  const aToB = new PassThrough();
  const bToA = new PassThrough();

  const left = new Duplex({
    read() {},
    write(chunk, encoding, callback) {
      aToB.write(chunk, encoding, callback);
    },
    final(callback) {
      aToB.end();
      callback();
    },
    destroy(err, callback) {
      aToB.destroy();
      bToA.destroy();
      callback(err);
    },
  });
  bToA.on("data", (chunk) => left.push(chunk));
  bToA.on("end", () => left.push(null));

  const right = new Duplex({
    read() {},
    write(chunk, encoding, callback) {
      bToA.write(chunk, encoding, callback);
    },
    final(callback) {
      bToA.end();
      callback();
    },
    destroy(err, callback) {
      aToB.destroy();
      bToA.destroy();
      callback(err);
    },
  });
  aToB.on("data", (chunk) => right.push(chunk));
  aToB.on("end", () => right.push(null));

  return [left, right];
}

function createFakeProcess(): CoreProcessHandle {
  const listeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
  return {
    pid: 4321,
    kill: vi.fn((signal?: NodeJS.Signals | number) => {
      for (const listener of listeners.splice(0)) {
        listener(null, typeof signal === "string" ? signal : "SIGTERM");
      }
      return true;
    }),
    onExit(listener) {
      listeners.push(listener);
    },
  };
}

function attachFakeServer(
  stream: Duplex,
  options: {
    instanceId?: string;
    onRequest?: (req: { id: string; method: string; params: unknown }) => { ok: true; result?: unknown };
  } = {},
) {
  let buf = "";
  const write = (frame: unknown): void => {
    if (!stream.destroyed) {
      stream.write(`${JSON.stringify(frame)}\n`);
    }
  };
  stream.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let nl = buf.indexOf("\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      nl = buf.indexOf("\n");
      if (!line.trim()) continue;
      const frame = JSON.parse(line) as { type: string; payload: any };
      if (frame.type === "hello") {
        write({
          type: "welcome",
          payload: {
            protocolVersion: ELO_CORE_PROTOCOL_VERSION,
            coreVersion: "0.20.0",
            instanceId: options.instanceId ?? "bridge-core-1",
            pid: 4321,
            capabilities: ["multiplexed-ndjson-v1"],
          },
        });
      } else if (frame.type === "request") {
        const req = frame.payload;
        const reply = options.onRequest?.(req) ?? { ok: true, result: { method: req.method, params: req.params } };
        write({ type: "response", payload: { id: req.id, ...reply } });
      }
    }
  });
}

function createFakeIpcMain() {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown | Promise<unknown>>();
  const ipcMain: IpcMainLike = {
    handle: vi.fn((channel, listener) => {
      handlers.set(channel, listener);
    }),
    removeHandler: vi.fn((channel) => {
      handlers.delete(channel);
    }),
  };
  return {
    ipcMain,
    handlers,
    invoke: async (channel: string, event: unknown, ...args: unknown[]) => {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`no handler registered for ${channel}`);
      return await fn(event, ...args);
    },
  };
}

function createFakeWebContents() {
  const emitter = new EventEmitter();
  let destroyed = false;
  const postMessage = vi.fn();
  const send = vi.fn();
  const webContents: AttachableWebContentsLike & { destroy(): void } = {
    id: 1,
    isDestroyed: () => destroyed,
    postMessage,
    send,
    once(event, listener) {
      emitter.once(event, listener);
    },
    removeListener(event, listener) { emitter.removeListener(event, listener); },
    destroy() {
      destroyed = true;
      emitter.emit("destroyed");
    },
  };
  return { webContents, postMessage, send, emitter };
}

function createFakeMessageChannel() {
  const emitter = new EventEmitter();
  const posted: unknown[] = [];
  const port1: MainMessagePortLike = {
    start: vi.fn(),
    close: vi.fn(),
    postMessage: vi.fn((msg) => {
      posted.push(msg);
    }),
    on(event, listener) {
      emitter.on(event, listener);
    },
    removeListener(event, listener) {
      emitter.removeListener(event, listener);
    },
  };
  const port2 = { id: "fake-port-2" };
  return { pair: { port1, port2 }, port1, port2, posted, emitter };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveEloCoreBinaryPath", () => {
  it("resolves binary in strict precedence order across POSIX and Windows", () => {
    const existing = new Set<string>([
      "/app/resources/bin/elo-core",
      "/ws/build/runtime/bin/elo-core",
      "/ws/target/release/elo-core",
      "/ws/target/debug/elo-core",
      "/override/elo-core",
    ]);
    const exists = (p: string) => existing.has(p);

    // 1. ELO_CORE_BIN wins first
    expect(
      resolveEloCoreBinaryPath({
        env: { ELO_CORE_BIN: "/override/elo-core" },
        platform: "darwin",
        resourcesPath: "/app/resources",
        cwd: "/ws",
        exists,
      }),
    ).toBe("/override/elo-core");

    // 2. resources/bin/elo-core
    expect(
      resolveEloCoreBinaryPath({
        env: {},
        platform: "darwin",
        resourcesPath: "/app/resources",
        cwd: "/ws",
        exists,
      }),
    ).toBe("/app/resources/bin/elo-core");

    // 3. build/runtime/bin/elo-core
    existing.delete("/app/resources/bin/elo-core");
    expect(
      resolveEloCoreBinaryPath({
        env: {},
        platform: "darwin",
        resourcesPath: "/app/resources",
        cwd: "/ws",
        exists,
      }),
    ).toBe("/ws/build/runtime/bin/elo-core");

    // 4. target/release/elo-core
    existing.delete("/ws/build/runtime/bin/elo-core");
    expect(
      resolveEloCoreBinaryPath({
        env: {},
        platform: "darwin",
        cwd: "/ws",
        exists,
      }),
    ).toBe("/ws/target/release/elo-core");

    // 5. target/debug/elo-core
    existing.delete("/ws/target/release/elo-core");
    expect(
      resolveEloCoreBinaryPath({
        env: {},
        platform: "darwin",
        cwd: "/ws",
        exists,
      }),
    ).toBe("/ws/target/debug/elo-core");

    // 6. Windows adds .exe suffix
    const winRelease = join("C:\\repo", "target", "release", "elo-core.exe");
    expect(
      resolveEloCoreBinaryPath({
        env: {},
        platform: "win32",
        cwd: "C:\\repo",
        exists: (p) => p === winRelease,
      }),
    ).toBe(winRelease);

    // 7. Returns null when missing
    expect(
      resolveEloCoreBinaryPath({
        env: {},
        platform: "darwin",
        cwd: "/missing",
        exists: () => false,
      }),
    ).toBeNull();
  });
});

describe("CoreBridge settings persistence, IPC, lazy startup, and MessageChannelMain lifecycle", () => {
  it("atomically reads and writes <dataDirectory>/core-runtime/settings.json matching Rust DomainRoutingConfig", () => {
    const dataDir = createTempDir();
    const settingsPath = join(dataDir, "core-runtime", "settings.json");

    // The Knowledge Base runs on Rust until the user chooses Node for it.
    expect(readDomainRoutingSettingsFile(settingsPath)).toEqual({
      defaultEngine: "legacy-node",
      domains: { knowledge: "rust" },
    });
    const onNode = { defaultEngine: "legacy-node", domains: { knowledge: "legacy-node" } } as const;
    expect(writeDomainRoutingSettingsFileAtomic(settingsPath, onNode)).toEqual(onNode);
    expect(readDomainRoutingSettingsFile(settingsPath)).toEqual(onNode);

    const saved = writeDomainRoutingSettingsFileAtomic(settingsPath, {
      defaultEngine: "legacy-node",
      domains: {
        knowledge: "rust",
        worktrees: "rust",
      },
    });
    expect(saved).toEqual({
      defaultEngine: "legacy-node",
      domains: { knowledge: "rust", worktrees: "rust" },
    });

    const rawOnDisk = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    expect(rawOnDisk).toEqual({
      defaultEngine: "legacy-node",
      domains: { knowledge: "rust", worktrees: "rust" },
    });

    // No temp files left behind after atomic rename
    const filesInDir = readdirSync(join(dataDir, "core-runtime"));
    expect(filesInDir).toEqual(["settings.json"]);
  });

  it("stays lazy when all domains are legacy-node, starts on first rust route, syncs core.set-domain-routing, and guards IPC", async () => {
    const dataDir = createTempDir();
    const { ipcMain, invoke, handlers } = createFakeIpcMain();
    const rpcCalls: Array<{ method: string; params: unknown }> = [];
    const spawnedArgs: string[][] = [];
    const onDomainEngineChange = vi.fn();
    writeDomainRoutingSettingsFileAtomic(join(dataDir, "core-runtime", "settings.json"), {
      defaultEngine: "legacy-node", domains: { knowledge: "legacy-node" },
    });

    const bridge = new CoreBridge({
      dataDirectory: dataDir,
      binaryPath: "/fake/elo-core",
      onDomainEngineChange,
      ipcMain,
      isTrustedSender: (event) => (event as { trusted?: boolean })?.trusted === true,
      env: {},
      launcherOptions: {
        attachExisting: false,
        healthIntervalMs: 0,
        connectPollIntervalMs: 5,
        readBearerToken: () => VALID_TOKEN,
        verifySocket: () => {},
        spawnCore: (_bin, args) => {
          spawnedArgs.push(args);
          return createFakeProcess();
        },
        connectSocket: async () => {
          const [client, server] = createMemoryDuplexPair();
          attachFakeServer(server, {
            instanceId: "core-bridge-1",
            onRequest: (req) => {
              rpcCalls.push({ method: req.method, params: req.params });
              return { ok: true, result: { ok: true, method: req.method, params: req.params } };
            },
          });
          return client;
        },
      },
    });

    // All 4 IPC channels registered
    expect([...handlers.keys()].sort()).toEqual([
      CORE_BRIDGE_IPC_CHANNELS.coreInvoke,
      CORE_BRIDGE_IPC_CHANNELS.coreStatus,
      CORE_BRIDGE_IPC_CHANNELS.engineRoutingGet,
      CORE_BRIDGE_IPC_CHANNELS.engineRoutingSet,
    ]);

    // Untrusted sender is rejected on every IPC channel
    await expect(invoke(CORE_BRIDGE_IPC_CHANNELS.engineRoutingGet, { trusted: false })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(invoke(CORE_BRIDGE_IPC_CHANNELS.coreStatus, { trusted: false })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });

    // Lazy initialize does NOT spawn elo-core when no domain routes to rust
    expect(await bridge.initialize()).toBeNull();
    expect(spawnedArgs).toHaveLength(0);
    expect(bridge.isDomainRust("knowledge")).toBe(false);
    expect(bridge.getStatus().state).toBe("stopped");

    // Route "knowledge" to rust via engine-routing:set -> persists settings, spawns with --profile-dir, syncs routing!
    const updated = await invoke(
      CORE_BRIDGE_IPC_CHANNELS.engineRoutingSet,
      { trusted: true },
      { defaultEngine: "legacy-node", domains: { knowledge: "rust" } },
    );
    expect(updated).toEqual({ defaultEngine: "legacy-node", domains: { knowledge: "rust" } });
    expect(bridge.isDomainRust("knowledge")).toBe(true);
    expect(spawnedArgs).toEqual([["--profile-dir", dataDir]]);
    expect(onDomainEngineChange.mock.calls).toEqual([["knowledge"]]);
    expect(rpcCalls).toContainEqual({
      method: "core.set-domain-routing",
      params: { domain: "knowledge", target: "rust" },
    });

    // elo-core:status reports connected + handshake
    const status = (await invoke(CORE_BRIDGE_IPC_CHANNELS.coreStatus, { trusted: true })) as {
      state: string;
      rustDomainCount: number;
      handshake: { instanceId: string } | null;
    };
    expect(status.state).toBe("connected");
    expect(status.rustDomainCount).toBe(1);
    expect(status.handshake?.instanceId).toBe("core-bridge-1");

    // elo-core:invoke proxies to callCore
    const invokeRes = await invoke(
      CORE_BRIDGE_IPC_CHANNELS.coreInvoke,
      { trusted: true },
      { method: "knowledge.search", params: { q: "audit" } },
    );
    expect(invokeRes).toEqual({
      ok: true,
      method: "knowledge.search",
      params: { q: "audit" },
    });

    // Roll back "knowledge" to legacy-node -> syncs core.set-domain-routing to legacy-node
    await invoke(
      CORE_BRIDGE_IPC_CHANNELS.engineRoutingSet,
      { trusted: true },
      { domain: "knowledge", target: "legacy-node" },
    );
    expect(bridge.isDomainRust("knowledge")).toBe(false);
    expect(rpcCalls).toContainEqual({
      method: "core.set-domain-routing",
      params: { domain: "knowledge", target: "legacy-node" },
    });
    expect(onDomainEngineChange).toHaveBeenCalledTimes(2);

    await bridge.shutdown();
    expect(handlers.size).toBe(0);
    expect(bridge.getStatus().state).toBe("stopped");
  });

  it("autostarts when ELO_CORE_AUTOSTART=1 and pushes core:transport-port + core:lifecycle events to attached windows", async () => {
    const dataDir = createTempDir();
    const channel = createFakeMessageChannel();
    const { webContents, postMessage } = createFakeWebContents();
    const onPortMessage = vi.fn();

    const bridge = new CoreBridge({
      dataDirectory: dataDir,
      binaryPath: "/fake/elo-core",
      env: { ELO_CORE_AUTOSTART: "1" },
      createMessageChannel: () => channel.pair,
      onPortMessage,
      launcherOptions: {
        attachExisting: false,
        healthIntervalMs: 0,
        connectPollIntervalMs: 5,
        readBearerToken: () => VALID_TOKEN,
        verifySocket: () => {},
        spawnCore: () => createFakeProcess(),
        connectSocket: async () => {
          const [client, server] = createMemoryDuplexPair();
          attachFakeServer(server, { instanceId: "auto-core-1" });
          return client;
        },
      },
    });

    // Attach window before startup -> transfers port2 via core:transport-port and pushes initial disconnected lifecycle
    const detach = bridge.attachWindow(webContents);
    expect(postMessage).toHaveBeenCalledWith(
      CORE_BRIDGE_TRANSPORT_PORT_CHANNEL,
      { acceptsRendererMessages: true },
      [channel.port2],
    );
    expect(channel.port1.start).toHaveBeenCalledTimes(1);
    expect(channel.posted).toHaveLength(1);
    expect(channel.posted[0]).toMatchObject({
      channel: CORE_BRIDGE_LIFECYCLE_CHANNEL,
      payload: { state: "disconnected" },
    });

    // Inbound port message from renderer reaches onPortMessage
    channel.emitter.emit("message", { data: { channel: "terminal:ack", payload: { bytes: 64 } } });
    expect(onPortMessage).toHaveBeenCalledWith(webContents, {
      channel: "terminal:ack",
      payload: { bytes: 64 },
    });

    // Initialize starts core because ELO_CORE_AUTOSTART=1 -> pushes reconnecting & connected lifecycle events
    const handshake = await bridge.initialize();
    expect(handshake?.instanceId).toBe("auto-core-1");

    const lifecycleStates = channel.posted
      .filter((frame) => (frame as { channel?: string }).channel === CORE_BRIDGE_LIFECYCLE_CHANNEL)
      .map((frame) => (frame as { payload: { state: string } }).payload.state);
    expect(lifecycleStates).toEqual(["disconnected", "reconnecting", "connected"]);

    // callCore works directly
    const ping = await bridge.callCore<{ method: string; params: unknown }>("core.ping");
    expect(ping).toEqual({ method: "core.ping", params: null });

    // Destroying window cleanly detaches and closes port1
    webContents.destroy();
    expect(channel.port1.close).toHaveBeenCalledTimes(1);
    expect(bridge.getStatus().attachedWindows).toBe(0);

    detach(); // idempotent
    await bridge.shutdown();
  });

  it("targets just one attached port and invalidates closed, failed and replaced ports", async () => {
    let channel = createFakeMessageChannel();
    const a = createFakeWebContents();
    const b = createFakeWebContents();
    const bridge = new CoreBridge({ dataDirectory: createTempDir(), createMessageChannel: () => channel.pair });
    const send = () => bridge.trySendPort(a.webContents, "terminal:data", "private");
    expect(send()).toBe(false);
    bridge.attachWindow(a.webContents);
    const other = channel = createFakeMessageChannel();
    bridge.attachWindow(b.webContents);
    expect(send()).toBe(true);
    expect(other.posted).toEqual([]);
    channel = createFakeMessageChannel();
    bridge.attachWindow(a.webContents);
    expect(a.emitter.listenerCount("destroyed")).toBe(1);
    channel.emitter.emit("close");
    expect(send()).toBe(false);
    channel = createFakeMessageChannel();
    bridge.attachWindow(a.webContents);
    vi.mocked(channel.port1.postMessage).mockImplementationOnce(() => { throw new Error("broken"); });
    expect(send()).toBe(false);
    expect(send()).toBe(false);
    expect(channel.port1.postMessage).toHaveBeenCalledOnce();
    expect(channel.emitter.listenerCount("close")).toBe(0);
    await bridge.shutdown();
    expect(a.emitter.listenerCount("destroyed")).toBe(0);
  });

  it("advertises a receive-only port when there is no handler and stays quiet while dormant on legacy Node", async () => {
    const channel = createFakeMessageChannel();
    const { webContents, postMessage } = createFakeWebContents();
    const bridge = new CoreBridge({
      dataDirectory: createTempDir(),
      createMessageChannel: () => channel.pair,
    });

    bridge.attachWindow(webContents);
    expect(postMessage).toHaveBeenCalledExactlyOnceWith(
      CORE_BRIDGE_TRANSPORT_PORT_CHANNEL,
      { acceptsRendererMessages: false },
      [channel.port2],
    );
    expect(channel.emitter.listenerCount("message")).toBe(0);
    // Dormant legacy-node mode must not push a false "disconnected" lifecycle event.
    expect(channel.posted).toEqual([]);
    await bridge.shutdown();
  });

  it("keeps the reconnect banner away while only the Knowledge Base runs on elo-core", async () => {
    const channel = createFakeMessageChannel();
    const { webContents } = createFakeWebContents();
    const processes: CoreProcessHandle[] = [];
    const bridge = new CoreBridge({
      dataDirectory: createTempDir(),
      binaryPath: "/fake/elo-core",
      env: {},
      createMessageChannel: () => channel.pair,
      launcherOptions: {
        attachExisting: false,
        healthIntervalMs: 0,
        connectPollIntervalMs: 5,
        initialBackoffMs: 5,
        readBearerToken: () => VALID_TOKEN,
        verifySocket: () => {},
        spawnCore: () => {
          const child = createFakeProcess();
          processes.push(child);
          return child;
        },
        connectSocket: async () => {
          const [client, server] = createMemoryDuplexPair();
          attachFakeServer(server, { instanceId: `core-${processes.length}` });
          return client;
        },
      },
    });
    const states = () => channel.posted
      .filter((frame) => (frame as { channel?: string }).channel === CORE_BRIDGE_LIFECYCLE_CHANNEL)
      .map((frame) => (frame as { payload: { state: string } }).payload.state);

    expect(bridge.getRoutingSettings().domains).toEqual({ knowledge: "rust" });
    bridge.attachWindow(webContents);
    await bridge.initialize();
    processes[0]!.kill();
    await vi.waitFor(() => expect(bridge.getStatus().handshake?.instanceId).toBe("core-2"));
    expect(new Set(states())).toEqual(new Set(["connected"]));

    // With another domain on elo-core, a window does need to know.
    await bridge.setRoutingSettings({ domain: "worktrees", target: "rust" });
    processes[1]!.kill();
    await vi.waitFor(() => expect(states()).toContain("reconnecting"));
    await bridge.shutdown();
  });
});
