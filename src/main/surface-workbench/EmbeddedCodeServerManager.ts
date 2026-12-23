import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { access, mkdir, writeFile } from "node:fs/promises";
import http from "node:http";
import { join } from "node:path";
import type { HostRecord } from "../../shared/contracts";
import type { ResourceHandle } from "../../shared/uplink/contracts";
import { type HostBindingRegistry, mainHostBindings } from "../hosts/host-binding";
import type {
  EmbeddedCodeEngine,
  EmbeddedCodeEnsureResult,
} from "../../shared/surface-workbench";
import type { RemoteCommandRunner, RemoteProcessSpawner } from "../providers/ccmux/ssh-runner";
import { ResourceManager } from "../runtime/resource-manager";
import { allocateLocalLoopbackPort, type SshPortForwardManager } from "./SshPortForwardManager";

interface RunningCodeServer {
  hostId: string;
  isRemote: boolean;
  engine: TokenCodeEngine;
  baseUrl: string;
  token: string;
  localPort: number;
  remotePort?: number;
  child: ChildProcess;
}

interface CodeServerRequest {
  host: HostRecord | undefined;
  isLocal: boolean;
  hostId: string;
  folderPath?: string;
  theme?: "dark" | "light";
}

interface StartupResources {
  child?: ChildProcess;
  releaseTunnel?: () => void;
}

interface PendingCodeServer {
  handle: Readonly<ResourceHandle>;
  isRemote: boolean;
  controller: AbortController;
  promise: Promise<RunningCodeServer>;
}

interface DetectedBinary {
  engine: EmbeddedCodeEngine;
  command: string;
}

type TokenCodeEngine = Exclude<EmbeddedCodeEngine, "code-server">;

const LOCAL_CANDIDATES: readonly DetectedBinary[] = [
  { engine: "openvscode-server", command: "/opt/homebrew/bin/openvscode-server" },
  { engine: "openvscode-server", command: "/usr/local/bin/openvscode-server" },
  {
    engine: "code-serve-web",
    command: "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
  },
  { engine: "code-serve-web", command: "/usr/local/bin/code" },
  { engine: "code-serve-web", command: "/opt/homebrew/bin/code" },
  { engine: "code-server", command: "/opt/homebrew/bin/code-server" },
  { engine: "code-server", command: "/usr/local/bin/code-server" },
];

const REMOTE_DETECT_SCRIPT = String.raw`
if command -v openvscode-server >/dev/null 2>&1; then
  printf 'openvscode-server\t%s\n' "$(command -v openvscode-server)"
elif command -v code >/dev/null 2>&1; then
  printf 'code-serve-web\t%s\n' "$(command -v code)"
elif command -v code-server >/dev/null 2>&1; then
  printf 'code-server\t%s\n' "$(command -v code-server)"
else
  printf 'NONE\n'
fi
`;

const REMOTE_PICK_PORT_SCRIPT = String.raw`
python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()' 2>/dev/null \
  || node -e 'const s=require("net").createServer(); s.listen(0,"127.0.0.1",()=>{console.log(s.address().port); s.close();});' 2>/dev/null \
  || printf '18421\n'
`;

async function fileExecutable(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function detectLocalBinary(): Promise<DetectedBinary | null> {
  for (const candidate of LOCAL_CANDIDATES) {
    if (await fileExecutable(candidate.command)) {
      return candidate;
    }
  }
  return null;
}

function checkLaunchPolicy(engine: EmbeddedCodeEngine, accepted: boolean): asserts engine is TokenCodeEngine {
  if (engine === "code-server") {
    throw new Error("Embedded VS Code requires a token-authenticated backend. Install OpenVSCode Server or use your own authenticated code-server in a browser tab.");
  }
  if (engine === "code-serve-web" && !accepted) {
    throw new Error("Review and accept the Microsoft VS Code Server license terms before starting code serve-web, or connect to your own configured server.");
  }
}

async function waitForHttpReady(
  port: number,
  child: ChildProcess,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    let settled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let request: http.ClientRequest | undefined;

    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(retry);
      signal.removeEventListener("abort", onAbort);
      child.off("exit", onExit);
      child.off("error", onError);
      request?.destroy();
      if (error) reject(error);
      else resolve();
    };

    const deadline = setTimeout(() => {
      finish(new Error(`Timed out waiting for embedded VS Code server on 127.0.0.1:${port}`));
    }, timeoutMs);
    const onAbort = (): void => finish(signal.reason);
    const onExit = (code: number | null): void => {
      finish(new Error(`Embedded VS Code server exited early (code ${code ?? "null"})`));
    };
    const onError = (err: Error): void => finish(err);

    signal.addEventListener("abort", onAbort, { once: true });
    child.once("exit", onExit);
    child.once("error", onError);

    const probe = (): void => {
      if (settled) return;
      const req = http.get({ host: "127.0.0.1", port, path: "/", timeout: 1_000 }, (res) => {
        request = undefined;
        res.resume();
        finish();
      });
      request = req;
      req.once("error", () => {
        if (settled) return;
        request = undefined;
        retry = setTimeout(probe, 220);
      });
      req.once("timeout", () => {
        if (!settled) req.destroy();
      });
    };

    probe();
  });
}

async function ensureMoshiCodeSettings(serverDataDir: string, theme: "dark" | "light"): Promise<void> {
  const userDir = join(serverDataDir, "data", "User");
  const machineDir = join(serverDataDir, "data", "Machine");
  const extDir = join(serverDataDir, "extensions");
  await Promise.all([
    mkdir(userDir, { recursive: true }),
    mkdir(machineDir, { recursive: true }),
    mkdir(extDir, { recursive: true }),
  ]);
  const moshiSettings = {
    "workbench.colorTheme": theme === "light" ? "Default Light Modern" : "Default Dark Modern",
    "workbench.startupEditor": "none",
    "workbench.secondarySideBar.defaultVisibility": "hidden",
    "workbench.welcomePage.walkthroughs.openOnInstall": false,
    "workbench.tips.enabled": false,
    "window.menuBarVisibility": "hidden",
    "window.commandCenter": false,
    "chat.disableAIFeatures": true,
    "editor.minimap.enabled": false,
    "editor.fontSize": 12.5,
    "editor.lineHeight": 20,
    "telemetry.telemetryLevel": "off",
    "security.workspace.trust.enabled": false,
    "update.mode": "none",
  };
  const body = `${JSON.stringify(moshiSettings, null, 2)}\n`;
  await Promise.all([
    writeFile(join(userDir, "settings.json"), body, "utf8").catch(() => undefined),
    writeFile(join(machineDir, "settings.json"), body, "utf8").catch(() => undefined),
    writeFile(join(extDir, "extensions.json"), "[]\n", "utf8").catch(() => undefined),
  ]);
}

export function buildCodeSurfaceUrl(
  baseUrl: string,
  engine: EmbeddedCodeEngine,
  token: string | undefined,
  folderPath: string | undefined,
): string {
  const url = new URL(baseUrl);
  if (token && (engine === "code-serve-web" || engine === "openvscode-server")) {
    url.searchParams.set("tkn", token);
  }
  if (folderPath && folderPath.startsWith("/")) {
    url.searchParams.set("folder", folderPath);
  }
  return url.toString();
}

export interface CodeSurfaceReference {
  show(): void;
  hide(): void;
  needsRestore?(url: string): boolean;
  restore(): Promise<string>;
}

export class EmbeddedCodeServerManager {
  private readonly resources: ResourceManager;
  private readonly references = new Map<string, number>();
  private readonly servers = new Map<string, RunningCodeServer & { handle: Readonly<ResourceHandle>; close(): void; request: CodeServerRequest }>();
  private readonly pending = new Map<string, PendingCodeServer>();
  private readonly bindingRegistry: HostBindingRegistry;
  private readonly unsubscribe: () => void;
  private disposed = false;

  constructor(
    private readonly options: {
      dataDirectory: string;
      idleTimeoutMs?: number;
      runner: RemoteCommandRunner;
      spawner: RemoteProcessSpawner;
      tunnels: SshPortForwardManager;
      bindingRegistry?: HostBindingRegistry;
      /** Set only after the user has reviewed and accepted the server license terms. */
      acceptServerLicenseTerms?: boolean;
    },
  ) {
    this.bindingRegistry = options.bindingRegistry ?? options.tunnels.bindingRegistry ?? mainHostBindings;
    this.unsubscribe = this.bindingRegistry.onInvalidated((hostId) => this.invalidateHost(hostId));
    this.resources = new ResourceManager({ code: { idleTimeoutMs: options.idleTimeoutMs ?? 600_000 } });
  }

  private touch(hostId: string): void {
    if (!this.servers.has(hostId)) return;
    this.resources.activate("code", hostId, () => this.stop(hostId));
    if (!this.references.has(hostId)) this.resources.idle("code", hostId);
  }

  /** Bind only our own loopback endpoints. A cold slot retains no child or tunnel. */
  bindSurface(url: string): CodeSurfaceReference | undefined {
    const target = new URL(url);
    const server = [...this.servers.values()].find((entry) => entry.baseUrl === target.origin + "/");
    if (!server) return;
    const request = { ...server.request, folderPath: target.searchParams.get("folder") ?? server.request.folderPath };
    const { hostId } = request;
    let active = false;
    return {
      show: () => {
        if (active) return;
        active = true;
        this.references.set(hostId, (this.references.get(hostId) ?? 0) + 1);
        this.touch(hostId);
      },
      hide: () => {
        if (!active) return;
        active = false;
        const count = (this.references.get(hostId) ?? 1) - 1;
        if (count) this.references.set(hostId, count);
        else {
          this.references.delete(hostId);
          this.resources.idle("code", hostId);
        }
      },
      needsRestore: (address) => {
        const current = this.servers.get(hostId);
        return !current || current.child.exitCode !== null || new URL(address).origin + "/" !== current.baseUrl;
      },
      restore: async () => (await this.ensure(request)).url,
    };
  }

  async ensure(params: CodeServerRequest): Promise<EmbeddedCodeEnsureResult & { handle?: Readonly<ResourceHandle> }> {
    if (this.disposed) throw new Error("Embedded VS Code server manager is disposed");
    const key = params.hostId;
    if (params.host && params.host.id !== key) throw new Error("Embedded VS Code host ID mismatch");
    if (params.host) this.bindingRegistry.observeTarget(params.host);
    const isRemote = !!params.host && !params.isLocal;
    const active = this.servers.get(key) ?? this.pending.get(key);
    if (active && (active.isRemote !== isRemote || !this.bindingRegistry.isHandleCurrent(active.handle))) {
      this.invalidateHost(key);
    }
    const existing = this.servers.get(key);
    if (existing && existing.child.exitCode === null) {
      this.touch(key);
      return {
        handle: existing.handle,
        url: buildCodeSurfaceUrl(existing.baseUrl, existing.engine, existing.token, params.folderPath),
        baseUrl: existing.baseUrl,
        engine: existing.engine,
        hostId: key,
        folderPath: params.folderPath,
        isRemote: existing.isRemote,
        localPort: existing.localPort,
        ...(existing.remotePort ? { remotePort: existing.remotePort } : {}),
      };
    }

    let starting = this.pending.get(key);
    if (!starting) {
      const handle = this.bindingRegistry.createHandle(key, randomUUID());
      const request = { ...params, host: params.host && { ...params.host } };
      const controller = new AbortController();
      const { signal } = controller;
      const promise = new Promise<RunningCodeServer>((resolve, reject) => {
        const onAbort = (): void => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        void Promise.resolve()
          .then(() => this.startServer(request, controller, handle))
          .then(resolve, reject)
          .finally(() => signal.removeEventListener("abort", onAbort));
      });
      starting = { controller, promise, handle, isRemote };
      this.pending.set(key, starting);
    }

    let server: RunningCodeServer;
    try {
      server = await starting.promise;
      starting.controller.signal.throwIfAborted();
      if (!this.bindingRegistry.isHandleCurrent(starting.handle)) throw new Error("Embedded VS Code host changed");
    } finally {
      if (this.pending.get(key) === starting) this.pending.delete(key);
    }

    return {
      handle: starting.handle,
      url: buildCodeSurfaceUrl(server.baseUrl, server.engine, server.token, params.folderPath),
      baseUrl: server.baseUrl,
      engine: server.engine,
      hostId: key,
      folderPath: params.folderPath,
      isRemote: server.isRemote,
      localPort: server.localPort,
      ...(server.remotePort ? { remotePort: server.remotePort } : {}),
    };
  }

  private async startServer(
    params: CodeServerRequest,
    controller: AbortController,
    handle: Readonly<ResourceHandle>,
  ): Promise<RunningCodeServer> {
    const { signal } = controller;
    signal.throwIfAborted();
    const resources: StartupResources = {};
    const close = (): void => {
      const { child, releaseTunnel } = resources;
      resources.child = undefined;
      resources.releaseTunnel = undefined;
      if (child?.exitCode === null) child.kill("SIGTERM");
      releaseTunnel?.();
    };
    signal.addEventListener("abort", close, { once: true });

    try {
      const result = params.isLocal || !params.host
        ? await this.startLocal(params, signal, resources)
        : await this.startRemote(params, params.host, controller, resources);
      signal.throwIfAborted();
      if (!this.bindingRegistry.isHandleCurrent(handle)) throw new Error("Embedded VS Code host changed");
      const server = { ...result, handle, close, request: params };
      this.servers.set(params.hostId, server);
      this.touch(params.hostId);
      server.child.once("exit", () => {
        if (this.servers.get(params.hostId) === server) {
          this.servers.delete(params.hostId);
          this.resources.forget("code", params.hostId);
        }
        resources.child = undefined;
        close();
      });
      return server;
    } catch (error) {
      close();
      signal.throwIfAborted();
      throw error;
    } finally {
      signal.removeEventListener("abort", close);
    }
  }

  private async startLocal(
    { hostId, folderPath, theme = "dark" }: CodeServerRequest,
    signal: AbortSignal,
    resources: StartupResources,
  ): Promise<RunningCodeServer> {
    const detected = await detectLocalBinary();
    signal.throwIfAborted();
    if (!detected) {
      throw new Error(
        "未在本机找到 VS Code 或 openvscode-server。请先安装 Visual Studio Code 或 openvscode-server。",
      );
    }
    const accepted = this.options.acceptServerLicenseTerms === true;
    checkLaunchPolicy(detected.engine, accepted);
    const licenseArgs = accepted ? ["--accept-server-license-terms"] : [];
    const localPort = await allocateLocalLoopbackPort();
    signal.throwIfAborted();
    const token = randomBytes(16).toString("hex");
    const serverDataDir = join(this.options.dataDirectory, "surface-code-data", "local-v2");
    const cliDataDir = join(this.options.dataDirectory, "surface-code-cli", "local-v2");
    await Promise.all([
      ensureMoshiCodeSettings(serverDataDir, theme),
      mkdir(cliDataDir, { recursive: true }),
    ]);
    signal.throwIfAborted();

    let args: string[];
    if (detected.engine === "code-serve-web") {
      args = [
        "--cli-data-dir", cliDataDir,
        "serve-web",
        "--host", "127.0.0.1",
        "--port", String(localPort),
        "--connection-token", token,
        ...licenseArgs,
        "--server-data-dir", serverDataDir,
        "--disable-telemetry",
        ...(folderPath ? ["--default-folder", folderPath] : []),
      ];
    } else {
      args = [
        "--host", "127.0.0.1",
        "--port", String(localPort),
        "--connection-token", token,
        ...licenseArgs,
        "--server-data-dir", serverDataDir,
        "--telemetry-level", "off",
      ];
    }

    const child = spawn(detected.command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        LANG: "en_US.UTF-8",
        LC_ALL: "en_US.UTF-8",
        VSCODE_CLI_DATA_DIR: cliDataDir,
      },
    });
    resources.child = child;
    child.stdout?.resume();
    child.stderr?.resume();

    await waitForHttpReady(localPort, child, signal, 16_000);

    return {
      hostId,
      isRemote: false,
      engine: detected.engine,
      baseUrl: `http://127.0.0.1:${localPort}/`,
      token,
      localPort,
      child,
    };
  }

  private async startRemote(
    { hostId, folderPath }: CodeServerRequest,
    host: HostRecord,
    controller: AbortController,
    resources: StartupResources,
  ): Promise<RunningCodeServer> {
    const { signal } = controller;
    const probe = await this.options.runner.run(
      host,
      ["sh", "-lc", REMOTE_DETECT_SCRIPT],
      { timeoutMs: 12_000, signal },
    );
    signal.throwIfAborted();
    const [rawEngine, rawCmd] = probe.stdout.trim().split("\t");
    if (
      !rawCmd ||
      (rawEngine !== "openvscode-server" && rawEngine !== "code-server" && rawEngine !== "code-serve-web")
    ) {
      throw new Error(
        `远端主机 ${host.displayName} 未检测到 openvscode-server 或 VS Code CLI (code)。请先在远端安装其中之一。`,
      );
    }
    const engine = rawEngine;
    const accepted = this.options.acceptServerLicenseTerms === true;
    checkLaunchPolicy(engine, accepted);
    const licenseArgs = accepted ? ["--accept-server-license-terms"] : [];
    const portResult = await this.options.runner.run(
      host,
      ["sh", "-lc", REMOTE_PICK_PORT_SCRIPT],
      { timeoutMs: 8_000, signal },
    );
    signal.throwIfAborted();
    const remotePort = Number(portResult.stdout.trim());
    if (!Number.isInteger(remotePort) || remotePort <= 0 || remotePort > 65535) {
      throw new Error("无法在远端主机分配临时端口");
    }

    const token = randomBytes(16).toString("hex");
    let argv: string[];
    if (engine === "code-serve-web") {
      argv = [
        rawCmd,
        "serve-web",
        "--host", "127.0.0.1",
        "--port", String(remotePort),
        "--connection-token", token,
        ...licenseArgs,
        "--disable-telemetry",
        ...(folderPath ? ["--default-folder", folderPath] : []),
      ];
    } else {
      argv = [
        rawCmd,
        "--host", "127.0.0.1",
        "--port", String(remotePort),
        "--connection-token", token,
        ...licenseArgs,
        "--telemetry-level", "off",
      ];
    }

    const child = await this.options.spawner.spawnStream(host, argv);
    resources.child = child;
    if (signal.aborted) {
      // A late spawn can still emit a child-process error after cancellation.
      child.once("error", () => undefined);
      signal.throwIfAborted();
    }
    child.stdout.resume();
    child.stderr.resume();

    // Observe the SSH child while the tunnel is still starting.
    const onError = (error: Error): void => controller.abort(error);
    const onExit = (code: number | null): void => {
      resources.child = undefined;
      controller.abort(new Error(`Embedded VS Code server exited early (code ${code ?? "null"})`));
    };
    child.once("error", onError);
    child.once("exit", onExit);
    let localPort: number;
    try {
      const lease = await this.options.tunnels.acquireForward(host, remotePort, signal);
      localPort = lease.localPort;
      resources.releaseTunnel = () => this.options.tunnels.release(host.id, remotePort, lease.handle);
      signal.throwIfAborted();
    } finally {
      child.off("error", onError);
      child.off("exit", onExit);
    }
    await waitForHttpReady(localPort, child, signal, 18_000);

    return {
      hostId,
      isRemote: true,
      engine,
      baseUrl: `http://127.0.0.1:${localPort}/`,
      token,
      localPort,
      remotePort,
      child,
    };
  }

  invalidateHost(hostId: string): void {
    this.stop(hostId);
  }

  stop(hostId: string, handle?: ResourceHandle): void {
    const starting = this.pending.get(hostId);
    const server = this.servers.get(hostId);
    const current = server?.handle ?? starting?.handle;
    if (handle && (handle.resourceId !== current?.resourceId || handle.bindingId !== current.bindingId ||
      handle.bindingRevision !== current.bindingRevision)) return;
    this.resources.forget("code", hostId);
    this.pending.delete(hostId);
    this.servers.delete(hostId);
    if (starting) {
      starting.controller.abort(new Error(this.disposed
        ? "Embedded VS Code server manager is disposed"
        : `Embedded VS Code server startup stopped for ${hostId}`));
    }
    server?.close();
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
    this.references.clear();
    this.resources.disposeAll();
    for (const hostId of new Set([...this.pending.keys(), ...this.servers.keys()])) {
      this.stop(hostId);
    }
  }
}
