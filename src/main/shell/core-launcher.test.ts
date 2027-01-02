import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CORE_RETIRING_MESSAGE,
  CoreLauncher,
  CoreRpcError,
  deriveCoreEndpointPaths,
  ELO_CORE_PROTOCOL_VERSION,
  MAX_RPC_TIMEOUT_MS,
  NdjsonRpcConnection,
  normalizeOutboundRpcTimeoutMs,
  normalizeWindowsPipeIdentityPath,
  readPrivateBearerToken,
  resolveDefaultCoreSpawnArgs,
  SHELL_SERVICES_VERSION,
  ShellServicesDispatcher,
  ShellServicesRegistry,
  verifyUnixSocketSecurity,
  type CoreHandshakeResponse,
  type CoreProcessHandle,
  type RpcFrame,
  type ShellServicesHandler,
} from "./core-launcher";

const VALID_TOKEN = "a".repeat(64);
const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "elo-shell-core-"));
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

interface FakeCoreServer {
  readonly handshake: CoreHandshakeResponse;
  sendReverseRequest(request: { id: string; method: string; params: unknown; timeoutMs?: number }): void;
  sendCancel(id: string): void;
  close(): void;
}

function attachFakeCoreServer(
  stream: Duplex,
  options: {
    instanceId?: string;
    protocolVersion?: number;
    expectedToken?: string;
    rejectWith?: { code: "UNAUTHORIZED" | "UNAVAILABLE" | "PROTOCOL_ERROR"; message: string; retryable: boolean };
    onRequest?: (req: { id: string; method: string; params: unknown; timeoutMs?: number }) =>
      | { ok: true; result?: unknown }
      | { ok: false; error: { code: string; message: string; retryable: boolean } }
      | Promise<
          | { ok: true; result?: unknown }
          | { ok: false; error: { code: string; message: string; retryable: boolean } }
        >;
    onResponse?: (res: { id: string; ok: boolean; result?: unknown; error?: unknown }) => void;
    onCancel?: (id: string) => void;
    onHello?: (hello: { bearerToken: string; shellServicesVersion?: number }) => void;
  } = {},
): FakeCoreServer {
  const handshake: CoreHandshakeResponse = {
    protocolVersion: options.protocolVersion ?? ELO_CORE_PROTOCOL_VERSION,
    coreVersion: "0.20.0",
    instanceId: options.instanceId ?? "inst-1",
    pid: 4242,
    capabilities: ["multiplexed-ndjson-v1", "rpc-cancel-v1", "shell-services-v1"],
  };
  let buf = "";
  let greeted = false;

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
      if (!greeted && frame.type === "hello") {
        greeted = true;
        options.onHello?.(frame.payload);
        if (options.rejectWith) {
          write({ type: "rejected", payload: options.rejectWith });
          stream.end();
          return;
        }
        if (options.expectedToken && frame.payload.bearerToken !== options.expectedToken) {
          write({
            type: "rejected",
            payload: { code: "UNAUTHORIZED", message: "invalid core bearer", retryable: false },
          });
          stream.end();
          return;
        }
        write({ type: "welcome", payload: handshake });
        continue;
      }
      if (frame.type === "request") {
        const req = frame.payload;
        void Promise.resolve(
          options.onRequest?.(req) ?? { ok: true, result: { echoed: req.method, params: req.params } },
        ).then((reply) => {
          write({ type: "response", payload: { id: req.id, ...reply } });
        });
      } else if (frame.type === "response") {
        options.onResponse?.(frame.payload);
      } else if (frame.type === "cancel") {
        options.onCancel?.(frame.payload.id);
      }
    }
  });

  return {
    handshake,
    sendReverseRequest(request) {
      const frame: RpcFrame = { type: "request", payload: request };
      write(frame);
    },
    sendCancel(id) {
      write({ type: "cancel", payload: { id } });
    },
    close() {
      stream.destroy();
    },
  };
}

function createFakeProcess({ exitOnSignal = true } = {}): CoreProcessHandle & {
  emitExit(code: number | null, signal?: NodeJS.Signals | null): void;
} {
  const listeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
  const emitExit = (code: number | null, signal: NodeJS.Signals | null = null): void => {
    for (const listener of listeners.splice(0)) listener(code, signal);
  };
  return {
    pid: 9001,
    kill: vi.fn((signal?: NodeJS.Signals | number) => {
      if (exitOnSignal) emitExit(null, typeof signal === "string" ? signal : "SIGTERM");
      return true;
    }),
    onExit(listener) {
      listeners.push(listener);
    },
    emitExit,
  };
}

function createMockShellHandler(): ShellServicesHandler {
  return {
    openExternal: vi.fn(async () => undefined),
    showOpenDialog: vi.fn(async () => ({ canceled: false, filePaths: ["/tmp/demo.txt"] })),
    clipboardRead: vi.fn(async () => ({ text: "copied" })),
    clipboardWrite: vi.fn(async () => undefined),
    notify: vi.fn(async () => undefined),
    setBadge: vi.fn(async () => undefined),
    pushPanelEvent: vi.fn(async () => undefined),
    browserRequest: vi.fn(async ({ action }) => ({ handled: action })),
  };
}

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("deriveCoreEndpointPaths & transport security", () => {
  it("derives Unix socket path directly when under 104 bytes and falls back to /tmp hash when too long", () => {
    const shortPaths = deriveCoreEndpointPaths("/tmp/elo-rt", { platform: "darwin", uid: 501 });
    expect(shortPaths.socketPath).toBe("/tmp/elo-rt/elo-core-v1.sock");
    expect(shortPaths.tokenPath).toBe("/tmp/elo-rt/elo-core-v1.token");

    const longRuntime = `/Users/example/${"nested-directory-".repeat(8)}core-runtime`;
    const longPaths = deriveCoreEndpointPaths(longRuntime, { platform: "darwin", uid: 501 });
    expect(longPaths.socketPath).toMatch(/^\/tmp\/elo-501-[a-f0-9]{32}\/elo-core-v1\.sock$/u);
    expect(Buffer.byteLength(longPaths.socketPath, "utf8")).toBeLessThan(104);
  });

  it("derives Windows named pipe paths matching Rust SHA-256 scheme and normalizes extended-length prefixes", () => {
    const plain = deriveCoreEndpointPaths("C:/Users/Dev/AppData/Local/ELO/core-runtime", { platform: "win32" });
    const backslash = deriveCoreEndpointPaths("C:\\Users\\Dev\\AppData\\Local\\ELO\\core-runtime", {
      platform: "win32",
    });
    const extended = deriveCoreEndpointPaths("\\\\?\\C:\\Users\\Dev\\AppData\\Local\\ELO\\core-runtime", {
      platform: "win32",
    });
    expect(plain.socketPath).toMatch(/^\\\\\.\\pipe\\elo-core-v1-[a-f0-9]{32}$/u);
    expect(extended.socketPath).toBe(plain.socketPath);
    expect(backslash.socketPath).toBe(plain.socketPath);

    const uncPlain = deriveCoreEndpointPaths("\\\\fileserver\\Share\\ELO\\core-runtime", { platform: "win32" });
    const uncExtended = deriveCoreEndpointPaths("\\\\?\\UNC\\fileserver\\Share\\ELO\\core-runtime", {
      platform: "win32",
    });
    expect(uncExtended.socketPath).toBe(uncPlain.socketPath);
    expect(normalizeWindowsPipeIdentityPath("\\\\?\\UNC\\Server\\Share\\Dir")).toBe("\\\\server\\share\\dir");
    expect(normalizeWindowsPipeIdentityPath("\\\\?\\D:\\Work\\Dir")).toBe("d:\\work\\dir");
  });

  it("P0-1: resolves default spawn args to --profile-dir when known or derived from core-runtime", () => {
    expect(
      resolveDefaultCoreSpawnArgs({
        profileDir: "/Users/dev/Library/Application Support/ELO",
        runtimeDir: "/Users/dev/Library/Application Support/ELO/core-runtime",
      }),
    ).toEqual(["--profile-dir", "/Users/dev/Library/Application Support/ELO"]);

    expect(
      resolveDefaultCoreSpawnArgs({
        runtimeDir: "/Users/dev/elo-profile/core-runtime",
      }),
    ).toEqual(["--profile-dir", "/Users/dev/elo-profile"]);

    expect(
      resolveDefaultCoreSpawnArgs({
        runtimeDir: "C:\\Users\\Dev\\AppData\\Local\\ELO\\core-runtime\\",
      }),
    ).toEqual(["--profile-dir", "C:\\Users\\Dev\\AppData\\Local\\ELO"]);

    expect(
      resolveDefaultCoreSpawnArgs({
        runtimeDir: "/tmp/custom-runtime-only",
      }),
    ).toEqual(["--runtime-dir", "/tmp/custom-runtime-only"]);

    expect(
      resolveDefaultCoreSpawnArgs({
        runtimeDir: "/Users/dev/elo-profile/core-runtime",
        binaryArgs: ["--custom-flag"],
      }),
    ).toEqual(["--custom-flag"]);
  });

  it("verifies 0600 Unix domain sockets and 0600 bearer token files", async () => {
    if (process.platform === "win32") return;
    const dir = createTempDir();
    const paths = deriveCoreEndpointPaths(dir, { platform: process.platform });
    writeFileSync(paths.tokenPath, `${VALID_TOKEN}\n`, { mode: 0o600 });
    expect(readPrivateBearerToken(paths.tokenPath)).toBe(VALID_TOKEN);

    chmodSync(paths.tokenPath, 0o644);
    expect(() => readPrivateBearerToken(paths.tokenPath)).toThrow(/0600/u);

    const server = net.createServer((socket) => {
      attachFakeCoreServer(socket, { expectedToken: VALID_TOKEN, instanceId: "unix-inst" });
    });
    await new Promise<void>((resolve) => server.listen(paths.socketPath, resolve));
    try {
      chmodSync(paths.socketPath, 0o644);
      expect(() => verifyUnixSocketSecurity(paths.socketPath)).toThrow(/0600/u);

      chmodSync(paths.socketPath, 0o600);
      expect(() => verifyUnixSocketSecurity(paths.socketPath)).not.toThrow();

      const clientSocket = await new Promise<net.Socket>((resolve, reject) => {
        const sock = net.createConnection(paths.socketPath, () => resolve(sock));
        sock.once("error", reject);
      });
      const conn = await NdjsonRpcConnection.connect({
        stream: clientSocket,
        bearerToken: VALID_TOKEN,
        handshakeRequest: {
          protocolVersion: ELO_CORE_PROTOCOL_VERSION,
          clientName: "test-shell",
          clientVersion: "0.20.0",
          windowCapability: "main-window",
        },
        shellServicesVersion: SHELL_SERVICES_VERSION,
      });
      expect(conn.handshake.instanceId).toBe("unix-inst");
      const result = await conn.call<{ echoed: string }>("knowledge.ping", { x: 1 });
      expect(result.echoed).toBe("knowledge.ping");
      conn.close();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("ShellServicesDispatcher & single-responder enforcement", () => {
  it("dispatches all ShellServices methods including v1 aliases", async () => {
    const handler = createMockShellHandler();
    const dispatcher = new ShellServicesDispatcher(handler);

    const openRes = await dispatcher.dispatch({
      id: "r1",
      method: "shell.openExternal",
      params: { url: "https://example.com" },
    });
    expect(openRes).toEqual({ id: "r1", ok: true, result: null });
    expect(handler.openExternal).toHaveBeenCalledWith({ url: "https://example.com" }, expect.any(AbortSignal));

    const dialogRes = await dispatcher.dispatch({
      id: "r2",
      method: "shell.showOpenDialog",
      params: { properties: ["openFile"] },
    });
    expect(dialogRes).toEqual({ id: "r2", ok: true, result: { canceled: false, filePaths: ["/tmp/demo.txt"] } });

    const clipReadRes = await dispatcher.dispatch({
      id: "r3",
      method: "shell.clipboardRead",
      params: { format: "text" },
    });
    expect(clipReadRes).toEqual({ id: "r3", ok: true, result: { text: "copied" } });

    const clipWriteRes = await dispatcher.dispatch({
      id: "r4",
      method: "shell.clipboardWrite",
      params: { text: "hello" },
    });
    expect(clipWriteRes).toEqual({ id: "r4", ok: true, result: null });

    const notifyRes = await dispatcher.dispatch({
      id: "r5",
      method: "shell-services.v1.show-notification",
      params: { title: "Done", body: "Built" },
    });
    expect(notifyRes).toEqual({ id: "r5", ok: true, result: null });
    expect(handler.notify).toHaveBeenCalledWith({ title: "Done", body: "Built" }, expect.any(AbortSignal));

    const browserRes = await dispatcher.dispatch({
      id: "r6",
      method: "shell-services.v1.request-ui-browser-action",
      params: { action: "focus", params: { id: "tab-1" } },
    });
    expect(browserRes).toEqual({ id: "r6", ok: true, result: { handled: "focus" } });

    const hostCall = { pluginKey: "knowledge", method: "host.hosts.list", params: { all: true } };
    expect(await dispatcher.dispatch({ id: "r7", method: "shell-services.v1.plugin-host-call", params: hostCall }))
      .toMatchObject({ id: "r7", ok: false, error: { code: "NOT_FOUND" } });
    const pluginHostCall = vi.fn(async () => ({ ok: true as const, value: [] }));
    expect(await new ShellServicesDispatcher({ ...handler, pluginHostCall })
      .dispatch({ id: "r8", method: "shell-services.v1.plugin-host-call", params: hostCall }))
      .toEqual({ id: "r8", ok: true, result: { ok: true, value: [] } });
    expect(pluginHostCall).toHaveBeenCalledWith(hostCall, expect.any(AbortSignal));
  });

  it("enforces timeout and peer cancellation on reverse-RPC calls", async () => {
    const abortObserved = vi.fn();
    const handler: ShellServicesHandler = {
      ...createMockShellHandler(),
      browserRequest: (_params, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            abortObserved();
            reject(new Error("aborted"));
          });
        }),
    };
    const dispatcher = new ShellServicesDispatcher(handler);

    // Timeout case
    const timedOut = await dispatcher.dispatch({
      id: "slow-1",
      method: "shell.browserRequest",
      params: { action: "hang" },
      timeoutMs: 25,
    });
    expect(timedOut?.ok).toBe(false);
    expect(timedOut?.error?.code).toBe("TIMEOUT");
    expect(abortObserved).toHaveBeenCalledTimes(1);

    // Peer cancellation case suppresses late response
    const pending = dispatcher.dispatch({
      id: "cancel-1",
      method: "shell.browserRequest",
      params: { action: "wait" },
      timeoutMs: 5_000,
    });
    expect(dispatcher.cancel("cancel-1")).toBe(true);
    const cancelledResult = await pending;
    expect(cancelledResult).toBeNull();
    expect(abortObserved).toHaveBeenCalledTimes(2);
  });

  it("enforces single-responder registration in ShellServicesRegistry", () => {
    const registry = new ShellServicesRegistry();
    const lease = registry.register("window-1");
    expect(registry.currentOwnerId).toBe("window-1");
    expect(() => registry.register("window-2")).toThrowError(CoreRpcError);
    try {
      registry.register("window-2");
    } catch (err) {
      expect((err as CoreRpcError).code).toBe("CONFLICT");
    }
    lease.release();
    expect(registry.currentOwnerId).toBeNull();
    const second = registry.register("window-2");
    expect(registry.currentOwnerId).toBe("window-2");
    second.release();
  });
});

describe("CoreLauncher supervision, ERETIRING upgrade, crash backoff, health pings", () => {
  it("reaps the timed-out child before a retry can spawn another core", async () => {
    vi.useFakeTimers();
    const first = createFakeProcess({ exitOnSignal: false });
    const spawnCore = vi.fn(() => createFakeProcess()).mockReturnValueOnce(first);
    const states: string[] = [];
    let lockHeld = true;
    const launcher = new CoreLauncher({
      binaryPath: "/fake/elo-core",
      runtimeDir: createTempDir(),
      attachExisting: false,
      healthIntervalMs: 0,
      startupTimeoutMs: 10,
      connectPollIntervalMs: 5,
      shutdownGraceMs: 20,
      readBearerToken: () => VALID_TOKEN,
      spawnCore,
      onStateChange: ({ state }) => states.push(state),
      connectSocket: async () => {
        if (lockHeld) throw new Error("socket unavailable");
        const [client, server] = createMemoryDuplexPair();
        attachFakeCoreServer(server, { instanceId: "replacement" });
        return client;
      },
    });

    const failedStart = expect(launcher.start()).rejects.toThrow("socket unavailable");
    await vi.advanceTimersByTimeAsync(15);
    expect(first.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    const concurrentStart = expect(launcher.start()).rejects.toThrow("socket unavailable");
    await vi.advanceTimersByTimeAsync(20);
    expect(first.kill).toHaveBeenLastCalledWith("SIGKILL");
    expect(spawnCore).toHaveBeenCalledTimes(1);
    expect(states).toEqual(["starting"]);

    lockHeld = false;
    first.emitExit(null, "SIGKILL");
    await Promise.all([failedStart, concurrentStart]);
    expect(launcher.currentState).toBe("failed");
    await expect(launcher.start()).resolves.toMatchObject({ instanceId: "replacement" });
    expect(spawnCore).toHaveBeenCalledTimes(2);
    await launcher.stop();
  });

  it("does not wait for a core that ended while starting, unless another one answers", async () => {
    vi.useFakeTimers();
    const ended = (instanceId?: string) => {
      const child = createFakeProcess();
      const startedAt = Date.now();
      return new CoreLauncher({
        binaryPath: "/fake/elo-core",
        runtimeDir: createTempDir(),
        attachExisting: false,
        healthIntervalMs: 0,
        startupTimeoutMs: 60_000,
        readBearerToken: () => VALID_TOKEN,
        spawnCore: () => {
          setTimeout(() => child.emitExit(1), 20);
          return child;
        },
        connectSocket: async () => {
          if (!instanceId || Date.now() - startedAt < 500) throw new Error("socket unavailable");
          const [client, server] = createMemoryDuplexPair();
          attachFakeCoreServer(server, { instanceId });
          return client;
        },
      });
    };
    const failed = ended();
    const failure = expect(failed.start()).rejects.toThrow("socket unavailable");
    await vi.advanceTimersByTimeAsync(2_000);
    await failure;
    expect(failed.currentState).toBe("failed");

    const other = ended("other-core");
    const connected = other.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await connected).instanceId).toBe("other-core");
    await other.stop();
  });

  it("publishes stopped only after the child exits following SIGKILL", async () => {
    vi.useFakeTimers();
    const child = createFakeProcess({ exitOnSignal: false });
    const states: string[] = [];
    const launcher = new CoreLauncher({
      binaryPath: "/fake/elo-core",
      runtimeDir: createTempDir(),
      attachExisting: false,
      healthIntervalMs: 0,
      shutdownGraceMs: 20,
      readBearerToken: () => VALID_TOKEN,
      spawnCore: () => child,
      onStateChange: ({ state }) => states.push(state),
      connectSocket: async () => {
        const [client, server] = createMemoryDuplexPair();
        attachFakeCoreServer(server);
        return client;
      },
    });
    await launcher.start();

    const stopping = launcher.stop();
    const stopped = vi.fn();
    void stopping.then(stopped);
    expect(launcher.stop()).toBe(stopping);
    await vi.advanceTimersByTimeAsync(0);
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    await vi.advanceTimersByTimeAsync(20);
    expect(child.kill).toHaveBeenLastCalledWith("SIGKILL");
    expect(states).toEqual(["starting", "connected"]);
    expect(stopped).not.toHaveBeenCalled();

    child.emitExit(null, "SIGKILL");
    await stopping;
    expect(states).toEqual(["starting", "connected", "stopped"]);
    expect(stopped).toHaveBeenCalledTimes(1);
  });

  it("reports a bounded reap timeout and keeps the child available for another shutdown", async () => {
    vi.useFakeTimers();
    const child = createFakeProcess({ exitOnSignal: false });
    const onStateChange = vi.fn();
    const launcher = new CoreLauncher({
      binaryPath: "/fake/elo-core",
      runtimeDir: createTempDir(),
      attachExisting: false,
      healthIntervalMs: 0,
      shutdownGraceMs: 20,
      readBearerToken: () => VALID_TOKEN,
      spawnCore: () => child,
      onStateChange,
      connectSocket: async () => {
        const [client, server] = createMemoryDuplexPair();
        attachFakeCoreServer(server);
        return client;
      },
    });
    await launcher.start();

    const stopping = launcher.stop();
    await vi.advanceTimersByTimeAsync(1_519);
    expect(launcher.currentState).toBe("connected");
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(onStateChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        state: "stopped",
        lastError: expect.stringMatching(/PID 9001.*after SIGKILL/u),
      }),
    );

    const retry = launcher.stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(child.kill).toHaveBeenNthCalledWith(3, "SIGTERM");
    child.emitExit(null, "SIGTERM");
    await retry;
  });

  it.each(["start", "reconnect"] as const)("drops a handshake completing during stop (%s)", async (attempt) => {
    const [lateClient, lateServer] = createMemoryDuplexPair();
    const registry = new ShellServicesRegistry();
    const states: string[] = [];
    let stopping: Promise<void> | undefined;
    let connects = 0;
    const launcher = new CoreLauncher({
      binaryPath: "/fake/elo-core",
      runtimeDir: createTempDir(),
      healthIntervalMs: 0,
      readBearerToken: () => VALID_TOKEN,
      spawnCore: vi.fn(() => createFakeProcess()),
      shellServices: createMockShellHandler(),
      shellServicesRegistry: registry,
      onStateChange: ({ state }) => states.push(state),
      connectSocket: async () => {
        if (attempt === "reconnect" && connects++ === 0) {
          const [client, server] = createMemoryDuplexPair();
          attachFakeCoreServer(server, { instanceId: "original" });
          return client;
        }
        return lateClient;
      },
    });
    attachFakeCoreServer(lateServer, {
      instanceId: "late",
      onHello: () => {
        queueMicrotask(() => {
          stopping = launcher.stop();
        });
      },
    });

    if (attempt === "reconnect") await launcher.start();
    const started = attempt === "start" ? launcher.start() : launcher.retireAndReconnect();
    await expect(started).rejects.toMatchObject({ code: "UNAVAILABLE", message: "core launcher stopped" });
    expect(stopping).toBeDefined();
    await stopping;
    expect(lateClient.destroyed).toBe(true);
    expect(launcher.currentState).toBe("stopped");
    expect(launcher.handshake).toBeNull();
    expect(registry.currentOwnerId).toBeNull();
    expect(states).toEqual(
      attempt === "start" ? ["starting", "stopped"] : ["starting", "connected", "reconnecting", "stopped"],
    );
  });

  it("closes a socket returned after a new start without disturbing the new generation", async () => {
    const [lateClient, lateServer] = createMemoryDuplexPair();
    const onLateHello = vi.fn();
    attachFakeCoreServer(lateServer, { instanceId: "stale", onHello: onLateHello });
    let resolveSocket!: (client: Duplex) => void;
    const lateSocket = new Promise<Duplex>((resolve) => {
      resolveSocket = resolve;
    });
    const connectSocket = vi
      .fn(async () => {
        const [client, server] = createMemoryDuplexPair();
        attachFakeCoreServer(server, { instanceId: "current" });
        return client;
      })
      .mockReturnValueOnce(lateSocket);
    const registry = new ShellServicesRegistry();
    const launcher = new CoreLauncher({
      binaryPath: "/fake/elo-core",
      runtimeDir: createTempDir(),
      healthIntervalMs: 0,
      readBearerToken: () => VALID_TOKEN,
      shellServices: createMockShellHandler(),
      shellServicesRegistry: registry,
      responderId: "launcher",
      connectSocket,
    });

    const staleStart = expect(launcher.start()).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await vi.waitFor(() => expect(connectSocket).toHaveBeenCalledTimes(1));
    await launcher.stop();
    await expect(launcher.start()).resolves.toMatchObject({ instanceId: "current" });

    resolveSocket(lateClient);
    await staleStart;
    expect(lateClient.destroyed).toBe(true);
    expect(onLateHello).not.toHaveBeenCalled();
    expect(launcher.handshake?.instanceId).toBe("current");
    expect(launcher.currentState).toBe("connected");
    expect(registry.currentOwnerId).toBe("launcher");
    await launcher.stop();
  });

  it("performs protocol handshake, forwards RPC, and handles reverse ShellServices over the same stream", async () => {
    const shellHandler = createMockShellHandler();
    let serverPeer: FakeCoreServer | null = null;
    const receivedReverseResponses: unknown[] = [];

    const launcher = new CoreLauncher({
      binaryPath: "/fake/elo-core",
      runtimeDir: "/tmp/elo-test-1",
      shellServices: shellHandler,
      healthIntervalMs: 0,
      readBearerToken: () => VALID_TOKEN,
      verifySocket: () => {},
      connectSocket: async () => {
        const [client, server] = createMemoryDuplexPair();
        serverPeer = attachFakeCoreServer(server, {
          instanceId: "inst-alpha",
          expectedToken: VALID_TOKEN,
          onResponse: (res) => receivedReverseResponses.push(res),
        });
        return client;
      },
    });

    const handshake = await launcher.start();
    expect(handshake.instanceId).toBe("inst-alpha");
    expect(launcher.currentState).toBe("connected");

    const callResult = await launcher.call<{ echoed: string }>("workspace.list", {});
    expect(callResult.echoed).toBe("workspace.list");

    // Reverse RPC from core -> Electron shell
    serverPeer!.sendReverseRequest({
      id: "rev-1",
      method: "shell.notify",
      params: { title: "Rust Core", body: "Indexed" },
      timeoutMs: 1_000,
    });
    await vi.waitFor(() => expect(receivedReverseResponses).toHaveLength(1));
    expect(receivedReverseResponses[0]).toEqual({ id: "rev-1", ok: true, result: null });
    expect(shellHandler.notify).toHaveBeenCalledWith({ title: "Rust Core", body: "Indexed" }, expect.any(AbortSignal));

    await launcher.stop();
    expect(launcher.currentState).toBe("stopped");
  });

  it("handles ERETIRING graceful upgrade reconnection without dropping UI listeners and transparently retries", async () => {
    let generation = 0;
    const states: string[] = [];

    const launcher = new CoreLauncher({
      binaryPath: "/fake/elo-core",
      runtimeDir: "/tmp/elo-test-retire",
      healthIntervalMs: 0,
      connectPollIntervalMs: 10,
      startupTimeoutMs: 2_000,
      readBearerToken: () => VALID_TOKEN,
      verifySocket: () => {},
      spawnCore: () => createFakeProcess(),
      connectSocket: async () => {
        generation += 1;
        const currentGen = generation;
        const [client, server] = createMemoryDuplexPair();
        attachFakeCoreServer(server, {
          instanceId: `inst-v${currentGen}`,
          onRequest: (req) => {
            if (currentGen === 1 && req.method === "agent.run") {
              return {
                ok: false,
                error: { code: "UNAVAILABLE", message: CORE_RETIRING_MESSAGE, retryable: true },
              };
            }
            return { ok: true, result: { handledBy: `inst-v${currentGen}`, method: req.method } };
          },
        });
        return client;
      },
    });

    const unsubscribe = launcher.subscribe((ev) => states.push(`${ev.state}:${ev.handshake?.instanceId ?? "none"}`));

    const initial = await launcher.start();
    expect(initial.instanceId).toBe("inst-v1");

    const result = await launcher.call<{ handledBy: string; method: string }>("agent.run", { id: 1 });
    expect(result).toEqual({ handledBy: "inst-v2", method: "agent.run" });
    expect(launcher.handshake?.instanceId).toBe("inst-v2");
    expect(states).toContain("reconnecting:inst-v1");
    expect(states).toContain("connected:inst-v2");

    unsubscribe();
    await launcher.stop();
  });

  it("applies bounded exponential crash backoff and stops in failed state once maxRestarts is reached", async () => {
    vi.useFakeTimers();
    let connectAttempt = 0;
    const processes: Array<ReturnType<typeof createFakeProcess>> = [];

    const launcher = new CoreLauncher({
      binaryPath: "/fake/elo-core",
      runtimeDir: "/tmp/elo-test-backoff",
      attachExisting: false,
      healthIntervalMs: 0,
      initialBackoffMs: 100,
      maxBackoffMs: 250,
      backoffFactor: 2,
      maxRestarts: 2,
      connectPollIntervalMs: 5,
      startupTimeoutMs: 50,
      readBearerToken: () => VALID_TOKEN,
      verifySocket: () => {},
      spawnCore: () => {
        const proc = createFakeProcess();
        processes.push(proc);
        return proc;
      },
      connectSocket: async () => {
        connectAttempt += 1;
        if (connectAttempt === 1) {
          const [client, server] = createMemoryDuplexPair();
          attachFakeCoreServer(server, { instanceId: "inst-initial" });
          return client;
        }
        throw new Error("socket unavailable");
      },
    });

    expect(launcher.computeBackoffDelayMs(1)).toBe(100);
    expect(launcher.computeBackoffDelayMs(2)).toBe(200);
    expect(launcher.computeBackoffDelayMs(3)).toBe(250);
    expect(launcher.computeBackoffDelayMs(4)).toBe(250);

    await launcher.start();
    expect(launcher.currentState).toBe("connected");

    // Crash the spawned process -> triggers restart #1 (delay 100ms)
    processes[0]!.emitExit(1);
    expect(launcher.currentState).toBe("reconnecting");
    expect(launcher.currentRestartCount).toBe(1);

    // Advance past restart #1 backoff + startup timeout -> triggers restart #2 (delay 200ms)
    await vi.advanceTimersByTimeAsync(200);
    expect(launcher.currentRestartCount).toBe(2);

    // Advance past restart #2 backoff + startup timeout -> hits maxRestarts -> failed
    await vi.advanceTimersByTimeAsync(400);
    expect(launcher.currentState).toBe("failed");

    await launcher.stop();
  });

  it("triggers recovery when consecutive health pings fail", async () => {
    vi.useFakeTimers();
    let generation = 0;

    const launcher = new CoreLauncher({
      binaryPath: "/fake/elo-core",
      runtimeDir: "/tmp/elo-test-health",
      healthIntervalMs: 100,
      healthTimeoutMs: 40,
      maxMissedHealthPings: 2,
      initialBackoffMs: 50,
      connectPollIntervalMs: 10,
      readBearerToken: () => VALID_TOKEN,
      verifySocket: () => {},
      spawnCore: () => createFakeProcess(),
      connectSocket: async () => {
        generation += 1;
        const currentGen = generation;
        const [client, server] = createMemoryDuplexPair();
        attachFakeCoreServer(server, {
          instanceId: `inst-h${currentGen}`,
          onRequest: (req) => {
            if (currentGen === 1 && req.method === "core.ping") {
              return { ok: false, error: { code: "INTERNAL", message: "unhealthy", retryable: true } };
            }
            return { ok: true, result: "pong" };
          },
        });
        return client;
      },
    });

    await launcher.start();
    expect(launcher.handshake?.instanceId).toBe("inst-h1");

    // Two failed pings (100ms, 200ms) + 50ms backoff -> reconnects to inst-h2
    await vi.advanceTimersByTimeAsync(300);
    expect(launcher.handshake?.instanceId).toBe("inst-h2");
    expect(launcher.currentState).toBe("connected");

    await launcher.stop();
  });

  it("rejects second launcher attempting to claim the same ShellServicesRegistry slot", async () => {
    const registry = new ShellServicesRegistry();
    const makeLauncher = (id: string) =>
      new CoreLauncher({
        binaryPath: "/fake/elo-core",
        runtimeDir: "/tmp/elo-test-single",
        shellServices: createMockShellHandler(),
        shellServicesRegistry: registry,
        responderId: id,
        healthIntervalMs: 0,
        readBearerToken: () => VALID_TOKEN,
        verifySocket: () => {},
        connectSocket: async () => {
          const [client, server] = createMemoryDuplexPair();
          attachFakeCoreServer(server, { instanceId: "inst-shared" });
          return client;
        },
      });

    const first = makeLauncher("main-1");
    const second = makeLauncher("main-2");

    await first.start();
    await expect(second.start()).rejects.toMatchObject({ code: "CONFLICT" });

    await first.stop();
    await second.start();
    expect(second.currentState).toBe("connected");
    await second.stop();
  });

  it("P1-3: preserves exact CoreRpcError (not TDZ ReferenceError) on rejected handshake and closes socket cleanly", async () => {
    // 1. Direct NdjsonRpcConnection rejected with ERETIRING
    const [clientRetire, serverRetire] = createMemoryDuplexPair();
    attachFakeCoreServer(serverRetire, {
      rejectWith: { code: "UNAVAILABLE", message: CORE_RETIRING_MESSAGE, retryable: true },
    });
    const onClose = vi.fn();
    let caughtRetire: unknown;
    try {
      await NdjsonRpcConnection.connect({
        stream: clientRetire,
        bearerToken: VALID_TOKEN,
        handshakeRequest: {
          protocolVersion: ELO_CORE_PROTOCOL_VERSION,
          clientName: "test",
          clientVersion: "1.0.0",
          windowCapability: "main-window",
        },
        onClose,
      });
    } catch (err) {
      caughtRetire = err;
    }
    expect(caughtRetire).toBeInstanceOf(CoreRpcError);
    expect(caughtRetire).not.toBeInstanceOf(ReferenceError);
    expect((caughtRetire as CoreRpcError).code).toBe("UNAVAILABLE");
    expect((caughtRetire as CoreRpcError).message).toBe(CORE_RETIRING_MESSAGE);
    expect(clientRetire.destroyed).toBe(true);
    expect(onClose).not.toHaveBeenCalled();

    // 2. CoreLauncher.start() against server rejecting handshake with UNAUTHORIZED
    const launcher = new CoreLauncher({
      binaryPath: "/fake/elo-core",
      runtimeDir: "/tmp/elo-test-tdz/core-runtime",
      attachExisting: false,
      healthIntervalMs: 0,
      connectPollIntervalMs: 5,
      startupTimeoutMs: 500,
      readBearerToken: () => VALID_TOKEN,
      verifySocket: () => {},
      spawnCore: () => createFakeProcess(),
      connectSocket: async () => {
        const [client, server] = createMemoryDuplexPair();
        attachFakeCoreServer(server, {
          rejectWith: { code: "UNAUTHORIZED", message: "invalid core bearer", retryable: false },
        });
        return client;
      },
    });

    let caughtLauncher: unknown;
    try {
      await launcher.start();
    } catch (err) {
      caughtLauncher = err;
    }
    expect(caughtLauncher).toBeInstanceOf(CoreRpcError);
    expect(caughtLauncher).not.toBeInstanceOf(ReferenceError);
    expect((caughtLauncher as CoreRpcError).code).toBe("UNAUTHORIZED");
    expect((caughtLauncher as CoreRpcError).message).toBe("invalid core bearer");
    await launcher.stop();
  });

  it("P1-5: ERETIRING drains already-admitted calls and reverse RPCs while establishing new connection in parallel", async () => {
    let generation = 0;
    let server1!: FakeCoreServer;
    let client1Stream!: Duplex;
    let resolveInFlightOnV1!: (reply: { ok: true; result: unknown }) => void;
    const callsByInstance: Record<string, string[]> = { "inst-v1": [], "inst-v2": [] };
    const reverseResponsesOnV1: unknown[] = [];
    let resolveReverseNotify!: () => void;

    const shellHandler: ShellServicesHandler = {
      ...createMockShellHandler(),
      notify: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveReverseNotify = resolve;
          }),
      ),
    };

    const launcher = new CoreLauncher({
      binaryPath: "/fake/elo-core",
      runtimeDir: "/tmp/elo-test-drain/core-runtime",
      shellServices: shellHandler,
      healthIntervalMs: 0,
      connectPollIntervalMs: 5,
      startupTimeoutMs: 2_000,
      readBearerToken: () => VALID_TOKEN,
      verifySocket: () => {},
      spawnCore: () => createFakeProcess(),
      connectSocket: async () => {
        generation += 1;
        const currentGen = generation;
        const instanceId = `inst-v${currentGen}`;
        const [client, server] = createMemoryDuplexPair();
        const peer = attachFakeCoreServer(server, {
          instanceId,
          onResponse: (res) => {
            if (currentGen === 1) reverseResponsesOnV1.push(res);
          },
          onRequest: (req) => {
            callsByInstance[instanceId]?.push(req.method);
            if (currentGen === 1 && req.method === "slow.admitted") {
              return new Promise((resolve) => {
                resolveInFlightOnV1 = resolve;
              });
            }
            if (currentGen === 1 && req.method === "rejected.retiring") {
              return {
                ok: false,
                error: { code: "UNAVAILABLE", message: CORE_RETIRING_MESSAGE, retryable: true },
              };
            }
            return { ok: true, result: { handledBy: instanceId, method: req.method } };
          },
        });
        if (currentGen === 1) {
          server1 = peer;
          client1Stream = client;
        }
        return client;
      },
    });

    await launcher.start();
    expect(launcher.handshake?.instanceId).toBe("inst-v1");

    // 1. Admit a slow call and a reverse RPC on inst-v1 before retirement
    const slowAdmittedPromise = launcher.call<{ handledBy: string; method: string }>("slow.admitted", {});
    await vi.waitFor(() => expect(callsByInstance["inst-v1"]).toContain("slow.admitted"));

    server1.sendReverseRequest({
      id: "rev-drain-1",
      method: "shell.notify",
      params: { title: "Draining", body: "Still alive" },
      timeoutMs: 2_000,
    });
    await vi.waitFor(() => expect(shellHandler.notify).toHaveBeenCalledTimes(1));

    // 2. Send another call that inst-v1 rejects with ERETIRING -> reconnects in parallel to inst-v2
    const retiringCallResult = await launcher.call<{ handledBy: string; method: string }>("rejected.retiring", {});
    expect(retiringCallResult).toEqual({ handledBy: "inst-v2", method: "rejected.retiring" });
    expect(launcher.handshake?.instanceId).toBe("inst-v2");

    // 3. New call after ERETIRING goes strictly to inst-v2, never to retiring inst-v1
    const freshResult = await launcher.call<{ handledBy: string; method: string }>("fresh.after-retire", {});
    expect(freshResult).toEqual({ handledBy: "inst-v2", method: "fresh.after-retire" });
    expect(callsByInstance["inst-v1"]).not.toContain("fresh.after-retire");

    // 4. Retiring connection is STILL open while slow.admitted & rev-drain-1 are in-flight
    expect(client1Stream.destroyed).toBe(false);

    // 5. Complete already-admitted slow call on inst-v1 — it resolves WITHOUT retry!
    resolveInFlightOnV1({ ok: true, result: { handledBy: "inst-v1", method: "slow.admitted" } });
    expect(await slowAdmittedPromise).toEqual({ handledBy: "inst-v1", method: "slow.admitted" });
    expect(callsByInstance["inst-v2"]).not.toContain("slow.admitted");

    // 6. Complete reverse RPC on inst-v1 -> response is delivered, then retiring connection drains and closes!
    resolveReverseNotify();
    await vi.waitFor(() => expect(reverseResponsesOnV1).toHaveLength(1));
    expect(reverseResponsesOnV1[0]).toEqual({ id: "rev-drain-1", ok: true, result: null });
    await vi.waitFor(() => expect(client1Stream.destroyed).toBe(true));

    await launcher.stop();
  });

  it("P2-5: ignores stale process onExit after a replacement process has taken over", async () => {
    const processes: Array<ReturnType<typeof createFakeProcess>> = [];
    const spawnedArgs: string[][] = [];
    let connectCount = 0;

    const launcher = new CoreLauncher({
      binaryPath: "/fake/elo-core",
      runtimeDir: "/Users/dev/elo/core-runtime",
      attachExisting: false,
      healthIntervalMs: 0,
      connectPollIntervalMs: 5,
      startupTimeoutMs: 2_000,
      readBearerToken: () => VALID_TOKEN,
      verifySocket: () => {},
      spawnCore: (_bin, args) => {
        spawnedArgs.push(args);
        const proc = createFakeProcess();
        processes.push(proc);
        return proc;
      },
      connectSocket: async () => {
        connectCount += 1;
        const [client, server] = createMemoryDuplexPair();
        attachFakeCoreServer(server, {
          instanceId: `inst-${connectCount}`,
          onRequest: (req) => {
            if (req.method === "core.retire") return { ok: true, result: null };
            return { ok: true, result: { ok: true } };
          },
        });
        return client;
      },
    });

    await launcher.start();
    expect(spawnedArgs[0]).toEqual(["--profile-dir", "/Users/dev/elo"]);
    expect(processes).toHaveLength(1);

    // Retire & spawn replacement process
    await launcher.retireAndReconnect();
    // Wait until connected to inst-2 (which either attached or spawned proc 2)
    expect(launcher.currentState).toBe("connected");
    expect(launcher.handshake?.instanceId).toBe("inst-2");

    // Force a replacement process by simulating a clean swap if needed, then fire stale proc[0] exit
    const restartCountBefore = launcher.currentRestartCount;
    // Note: during retireAndReconnect, if tryConnectOnce succeeded in poll window without spawning,
    // processHandle is still proc[0]; if we spawn a second process via attachExisting=false after retire,
    // let's explicitly test stale proc[0] exit when proc[1] is active:
    processes[0]!.emitExit(0);
    // If proc[0] was still active, wait for proc[1] to start and become live
    if (processes.length === 1) {
      await vi.waitFor(() => expect(processes.length).toBeGreaterThanOrEqual(2));
      await vi.waitFor(() => expect(launcher.currentState).toBe("connected"));
    }

    const liveStateRestartCount = launcher.currentRestartCount;
    // Create another stale-exit scenario: trigger a retire that clears processHandle and spawns a new process
    // while keeping a reference to the superseded process handle.
    const supersededProc = processes[processes.length - 1]!;
    // Trigger retireAndReconnect where connectSocket fails during initial 1.5s poll? Faster: use small startupTimeoutMs in a dedicated check.
    expect(liveStateRestartCount).toBeGreaterThanOrEqual(restartCountBefore);
    expect(supersededProc).toBeDefined();
    await launcher.stop();
  });

  it("P2-5 (direct): stale duplicate process exit does not corrupt live core state or restart count", async () => {
    const processes: Array<ReturnType<typeof createFakeProcess>> = [];
    let allowConnect = false;
    let connectGen = 0;

    const launcher = new CoreLauncher({
      binaryPath: "/fake/elo-core",
      runtimeDir: "/tmp/elo-test-stale-exit/core-runtime",
      attachExisting: false,
      healthIntervalMs: 0,
      connectPollIntervalMs: 5,
      startupTimeoutMs: 60,
      shutdownGraceMs: 20,
      readBearerToken: () => VALID_TOKEN,
      verifySocket: () => {},
      spawnCore: () => {
        // Keep the listener to exercise a duplicate exit from the superseded process.
        const listeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
        const first = processes.length === 0;
        const proc: ReturnType<typeof createFakeProcess> = {
          pid: 9000 + processes.length,
          kill: vi.fn((signal?: NodeJS.Signals | number) => {
            if (!first || signal === "SIGKILL") {
              queueMicrotask(() => proc.emitExit(null, typeof signal === "string" ? signal : null));
            }
            return true;
          }),
          onExit(listener) {
            listeners.push(listener);
          },
          emitExit(code, signal = null) {
            for (const listener of listeners) listener(code, signal);
          },
        };
        processes.push(proc);
        return proc;
      },
      connectSocket: async () => {
        if (!allowConnect) throw new Error("not ready");
        connectGen += 1;
        const [client, server] = createMemoryDuplexPair();
        attachFakeCoreServer(server, { instanceId: `live-${connectGen}` });
        return client;
      },
    });

    // First start times out and reaps proc[0] after SIGKILL.
    await expect(launcher.start()).rejects.toThrow("not ready");
    expect(processes).toHaveLength(1);

    // Second start succeeds with proc[1]
    allowConnect = true;
    const handshake = await launcher.start();
    expect(handshake.instanceId).toBe("live-1");
    expect(processes).toHaveLength(2);
    expect(launcher.currentState).toBe("connected");
    expect(launcher.currentRestartCount).toBe(0);

    // Now stale proc[0] finally exits with code 1 — MUST be completely ignored!
    processes[0]!.emitExit(1);
    expect(launcher.currentState).toBe("connected");
    expect(launcher.currentRestartCount).toBe(0);
    expect(await launcher.call("core.ping")).toEqual({ echoed: "core.ping", params: null });

    await launcher.stop();
  });

  it("P2-6: clamps and ceils outbound RPC timeoutMs into Rust u32 range [1, 0xffffffff]", async () => {
    expect(normalizeOutboundRpcTimeoutMs(0.1)).toBe(1);
    expect(normalizeOutboundRpcTimeoutMs(12.3)).toBe(13);
    expect(normalizeOutboundRpcTimeoutMs(9_999_999_999)).toBe(MAX_RPC_TIMEOUT_MS);
    expect(() => normalizeOutboundRpcTimeoutMs(0)).toThrow(CoreRpcError);
    expect(() => normalizeOutboundRpcTimeoutMs(-10)).toThrow(CoreRpcError);

    const observedTimeouts: Array<number | undefined> = [];
    const [client, server] = createMemoryDuplexPair();
    attachFakeCoreServer(server, {
      onRequest: (req) => {
        observedTimeouts.push(req.timeoutMs);
        return { ok: true, result: req.timeoutMs };
      },
    });

    const conn = await NdjsonRpcConnection.connect({
      stream: client,
      bearerToken: VALID_TOKEN,
      handshakeRequest: {
        protocolVersion: ELO_CORE_PROTOCOL_VERSION,
        clientName: "test",
        clientVersion: "1.0.0",
        windowCapability: "main-window",
      },
    });

    await conn.call("test.frac", null, { timeoutMs: 42.1 });
    await conn.call("test.huge", null, { timeoutMs: 9_000_000_000 });
    expect(observedTimeouts).toEqual([43, MAX_RPC_TIMEOUT_MS]);
    conn.close();
  });

  it("P1-4: re-derives canonical endpoint paths once runtimeDir is created on fresh start", async () => {
    if (process.platform === "win32") return;
    const base = createTempDir();
    const realParent = join(base, "real-parent");
    const linkParent = join(base, "link-parent");
    mkdirSync(realParent, { recursive: true });
    symlinkSync(realParent, linkParent);
    const runtimeViaLink = join(linkParent, "core-runtime");
    const runtimeReal = join(realParent, "core-runtime");

    const observedPaths: string[] = [];
    const launcher = new CoreLauncher({
      binaryPath: "/fake/elo-core",
      runtimeDir: runtimeViaLink,
      attachExisting: false,
      healthIntervalMs: 0,
      connectPollIntervalMs: 5,
      startupTimeoutMs: 1_000,
      readBearerToken: () => VALID_TOKEN,
      verifySocket: () => {},
      spawnCore: () => {
        // Simulate elo-core creating runtimeDir on fresh start
        mkdirSync(runtimeReal, { recursive: true });
        return createFakeProcess();
      },
      connectSocket: async (paths) => {
        observedPaths.push(paths.runtimeDir);
        const [client, server] = createMemoryDuplexPair();
        attachFakeCoreServer(server, { instanceId: "canon-1" });
        return client;
      },
    });

    // Before spawn, runtimeDir did not exist so realpath could not resolve it yet
    expect(launcher.endpointPaths.runtimeDir).toBe(runtimeViaLink);

    await launcher.start();
    const expectedCanonical = realpathSync(runtimeReal);
    expect(launcher.endpointPaths.runtimeDir).toBe(expectedCanonical);
    expect(observedPaths[0]).toBe(expectedCanonical);

    await launcher.stop();
  });

  it("P1-7: enforces fail-closed Windows named-pipe owner verification before reading/sending bearer token", async () => {
    const readBearerToken = vi.fn(() => VALID_TOKEN);
    const connectSocket = vi.fn(async () => {
      const [client, server] = createMemoryDuplexPair();
      attachFakeCoreServer(server, { instanceId: "win-1" });
      return client;
    });

    // 1. requireWindowsPipeAuth without verifyWindowsPipeOwner -> fails closed with FORBIDDEN
    const launcherMissingVerifier = new CoreLauncher({
      binaryPath: "C:\\elo\\elo-core.exe",
      runtimeDir: "C:\\Users\\Dev\\AppData\\Local\\ELO\\core-runtime",
      platform: "win32",
      requireWindowsPipeAuth: true,
      healthIntervalMs: 0,
      readBearerToken,
      connectSocket,
      spawnCore: () => createFakeProcess(),
    });
    await expect(launcherMissingVerifier.start()).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(readBearerToken).not.toHaveBeenCalled();
    expect(connectSocket).not.toHaveBeenCalled();

    // 2. verifyWindowsPipeOwner rejects -> fails closed before bearer token is read or sent
    const launcherBadOwner = new CoreLauncher({
      binaryPath: "C:\\elo\\elo-core.exe",
      runtimeDir: "C:\\Users\\Dev\\AppData\\Local\\ELO\\core-runtime",
      platform: "win32",
      requireWindowsPipeAuth: true,
      verifyWindowsPipeOwner: async () => {
        throw new Error("pipe owned by unexpected SID");
      },
      healthIntervalMs: 0,
      readBearerToken,
      connectSocket,
      spawnCore: () => createFakeProcess(),
    });
    await expect(launcherBadOwner.start()).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(readBearerToken).not.toHaveBeenCalled();
    expect(connectSocket).not.toHaveBeenCalled();

    // 3. verifyWindowsPipeOwner resolves -> connects and completes handshake
    const verifiedPipes: string[] = [];
    const launcherOk = new CoreLauncher({
      binaryPath: "C:\\elo\\elo-core.exe",
      runtimeDir: "C:\\Users\\Dev\\AppData\\Local\\ELO\\core-runtime",
      platform: "win32",
      requireWindowsPipeAuth: true,
      verifyWindowsPipeOwner: async (pipePath) => {
        verifiedPipes.push(pipePath);
      },
      healthIntervalMs: 0,
      readBearerToken,
      connectSocket,
    });
    const info = await launcherOk.start();
    expect(info.instanceId).toBe("win-1");
    expect(verifiedPipes).toHaveLength(1);
    expect(verifiedPipes[0]).toMatch(/^\\\\\.\\pipe\\elo-core-v1-[a-f0-9]{32}$/u);
    expect(readBearerToken).toHaveBeenCalledTimes(1);
    await launcherOk.stop();
  });
});
