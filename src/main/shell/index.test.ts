import { EventEmitter } from "node:events";
import { Duplex, PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  createThinShell,
  ELO_CORE_PROTOCOL_VERSION,
  type ElectronShellDeps,
  type ManagedWindowLike,
  type WebHostRuntimeDeps,
  type WebOwnerWindowLike,
} from "./index";

const TOKEN = "b".repeat(64);

function createDuplexPair(): [Duplex, Duplex] {
  const aToB = new PassThrough();
  const bToA = new PassThrough();
  const left = new Duplex({
    read() {},
    write(chunk, enc, cb) {
      aToB.write(chunk, enc, cb);
    },
    destroy(err, cb) {
      aToB.destroy();
      bToA.destroy();
      cb(err);
    },
  });
  bToA.on("data", (c) => left.push(c));
  bToA.on("end", () => left.push(null));

  const right = new Duplex({
    read() {},
    write(chunk, enc, cb) {
      bToA.write(chunk, enc, cb);
    },
    destroy(err, cb) {
      aToB.destroy();
      bToA.destroy();
      cb(err);
    },
  });
  aToB.on("data", (c) => right.push(c));
  aToB.on("end", () => right.push(null));
  return [left, right];
}

describe("createThinShell composition root", () => {
  it("wires CoreLauncher reverse-RPC through WindowShell into WebHostFacade with zero eager plugin workers", async () => {
    const reverseResponses: unknown[] = [];
    let sendToShell!: (frame: unknown) => void;

    const showNotification = vi.fn();
    const spawnWorker = vi.fn();
    const windowDeps: ElectronShellDeps = {
      createBrowserWindow: vi.fn(() => {
        const emitter = new EventEmitter();
        return Object.assign(emitter, {
          id: 1,
          isDestroyed: () => false,
          isMinimized: () => false,
          isMaximized: () => false,
          restore: vi.fn(),
          maximize: vi.fn(),
          show: vi.fn(),
          hide: vi.fn(),
          focus: vi.fn(),
          close: vi.fn(),
          getBounds: () => ({ x: 0, y: 0, width: 1000, height: 700 }),
          setBounds: vi.fn(),
        }) as ManagedWindowLike;
      }),
      getDisplays: () => [{ x: 0, y: 0, width: 1440, height: 900 }],
      openExternal: vi.fn(async () => undefined),
      showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
      showSaveDialog: vi.fn(async () => ({ canceled: true })),
      clipboard: {
        readText: () => "",
        writeText: vi.fn(),
        readImageDataUrl: () => null,
        writeImageDataUrl: vi.fn(),
      },
      showNotification,
    };

    const owner: WebOwnerWindowLike = {
      isDestroyed: () => false,
      getContentBounds: () => ({ width: 1000, height: 700 }),
      webContents: { getZoomFactor: () => 1 },
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    };

    const webDeps: WebHostRuntimeDeps = {
      fromPartition: vi.fn(() => ({
        setPermissionCheckHandler: vi.fn(),
        setPermissionRequestHandler: vi.fn(),
        webRequest: { onBeforeRequest: vi.fn() },
      })),
      createWebView: vi.fn((prefs) => ({
        partition: prefs.partition,
        setBounds: vi.fn(),
        getBounds: () => ({ x: 0, y: 0, width: 500, height: 400 }),
        setVisible: vi.fn(),
        webContents: Object.assign(new EventEmitter(), {
          isDestroyed: () => false,
          loadURL: vi.fn(async () => undefined),
          getURL: () => "https://example.com",
          getTitle: () => "Example",
          isLoading: () => false,
          reload: vi.fn(),
          focus: vi.fn(),
          close: vi.fn(),
          setWindowOpenHandler: vi.fn(),
          setWebRTCIPHandlingPolicy: vi.fn(),
          navigationHistory: {
            canGoBack: () => false,
            canGoForward: () => false,
            goBack: vi.fn(),
            goForward: vi.fn(),
          },
        }),
      })),
    };

    const shell = createThinShell({
      core: {
        binaryPath: "/fake/elo-core",
        runtimeDir: "/tmp/elo-composition-test",
        healthIntervalMs: 0,
        readBearerToken: () => TOKEN,
        verifySocket: () => {},
        connectSocket: async () => {
          const [client, server] = createDuplexPair();
          sendToShell = (frame) => server.write(`${JSON.stringify(frame)}\n`);
          let buf = "";
          server.on("data", (chunk: Buffer) => {
            buf += chunk.toString("utf8");
            for (const line of buf.split("\n")) {
              if (!line.trim()) continue;
              const msg = JSON.parse(line);
              if (msg.type === "hello") {
                sendToShell({
                  type: "welcome",
                  payload: {
                    protocolVersion: ELO_CORE_PROTOCOL_VERSION,
                    coreVersion: "0.20.0",
                    instanceId: "comp-1",
                    pid: 555,
                    capabilities: ["shell-services-v1"],
                  },
                });
              } else if (msg.type === "response") {
                reverseResponses.push(msg.payload);
              } else if (msg.type === "request" && msg.payload.method === "core.retire") {
                sendToShell({ type: "response", payload: { id: msg.payload.id, ok: true, result: null } });
              }
            }
            buf = "";
          });
          return client;
        },
      },
      window: { deps: windowDeps },
      webHosts: { owner: () => owner, deps: webDeps },
      externalPlugins: { spawnWorker },
    });

    const handshake = await shell.start();
    expect(handshake.instanceId).toBe("comp-1");
    expect(shell.externalPlugins?.activeWorkerCount).toBe(0);
    expect(spawnWorker).not.toHaveBeenCalled();

    // Reverse RPC: core -> WindowShell.notify
    sendToShell({
      type: "request",
      payload: {
        id: "n1",
        method: "shell-services.v1.show-notification",
        params: { title: "ELO Core", body: "Online" },
      },
    });
    // Reverse RPC: core -> WindowShell.browserRequest -> WebHostFacade.handleBrowserRequest
    sendToShell({
      type: "request",
      payload: {
        id: "b1",
        method: "shell.browserRequest",
        params: {
          action: "surface.sync",
          params: {
            specs: [{ id: "s1", url: "https://example.com", bounds: { x: 0, y: 0, width: 400, height: 300 } }],
          },
        },
      },
    });

    await vi.waitFor(() => expect(reverseResponses).toHaveLength(2));
    expect(showNotification).toHaveBeenCalledWith({ title: "ELO Core", body: "Online" });
    expect(shell.webHosts?.getGuestInfo("surface", "s1")?.url).toBe("https://example.com/");

    await shell.shutdown();
    expect(shell.core.currentState).toBe("stopped");
    expect(shell.webHosts?.getGuestInfo("surface", "s1")).toBeNull();
  });
});
