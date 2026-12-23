import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { access, appendFile, copyFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { isAbsolute, join } from "node:path";
import { RoomServiceClient } from "livekit-server-sdk";
import { ResourceManager } from "../runtime/resource-manager";
import type { Language } from "../../shared/contracts";
import { createManagedLiveKitConnection, externalLiveKitConnection, isLoopbackLiveKit, probeLiveKit, type LiveKitConnection } from "./livekit-token";
import { LOCAL_VOICE_RUNTIME_REQUIRED, supportsManagedMlx, voiceRuntimeExecutable, voiceRuntimeFileHash, voiceVenvPython } from "./qwen-runtime-manager";
import type { VoiceRuntimeDownloadStatus, VoiceRuntimeResolver } from "./runtime-resolver";
import { speakerPaths } from "./speaker-profile";
import { OLLAMA_DISCUSSION_MODEL, type LocalVoiceStackStatus, type LocalVoiceStackStep, type LocalVoiceStackStepId } from "../../shared/voice";

/**
 * Local voice on a Mac with nothing installed: the deploy fetches what the bundled uv, LiveKit
 * server and agent source need (Python, recognition packages, Whisper, Ollama and its model) into
 * this profile's data directory, and this manager runs LiveKit, the agent and Ollama afterwards.
 */

const PYTHON_VERSION = "3.10.20";
const AGENT_FILES = ["agent.py", "speaker_filter.py", "prepare_native.py", "download_models.py", "pyproject.toml", "uv.lock", "livekit.local.yaml"];
const WHISPER_INSTALL_VERSION = 2;
const DEFAULT_WHISPER_MODEL = "mlx-community/whisper-large-v3-turbo";
const LIVEKIT_PORT = 7880;
const OLLAMA_PORT = 11434;
const OLLAMA_URL = `http://127.0.0.1:${OLLAMA_PORT}`;
const MLX_UNAVAILABLE = "本地语音 MLX 推理仅支持 Apple Silicon Mac。此平台可以连接外部 LiveKit 和语音服务。";
// Pinned: the release this app was tested with, checked against Ollama's published sha256sum.txt.
export const OLLAMA_RELEASE = {
  version: "0.40.9",
  url: "https://github.com/ollama/ollama/releases/download/v0.40.9/ollama-darwin.tgz",
  sha256: "cdfaee591d3ba7753e1bb4ae28be228ef7488199f263b7f202e0eddc900c08f4",
  bytes: 181_122_614,
};
const STEPS: { id: LocalVoiceStackStepId; label: string; size: string }[] = [
  { id: "qwen", label: "Qwen 语音输出", size: "约 5 GB" },
  { id: "recognition", label: "语音识别环境", size: "约 1.4 GB" },
  { id: "whisper", label: "Whisper 识别模型", size: "1.6 GB" },
  { id: "ollama", label: "Ollama", size: "181 MB" },
  { id: "model", label: `本地模型 ${OLLAMA_DISCUSSION_MODEL}`, size: "约 18 GB" },
];

/**
 * Runs "$@" and stops it when this app's end of stdin closes: on a crash or force quit the
 * kernel closes the pipe, so LiveKit, the agent and Ollama never outlive the app. SIGTERM
 * first; a program still running after MOSHI_SUPERVISOR_GRACE seconds (LiveKit treats SIGTERM
 * as "drain" and can wait indefinitely) is killed. A normal exit of the program ends the
 * supervisor with the program's status.
 */
export const SUPERVISOR = [
  'exec 3<&0',
  '"$@" </dev/null &',
  'child=$!',
  'trap \'kill -TERM "$child" 2>/dev/null\' TERM INT',
  '( read -r _ <&3; kill -TERM "$child" 2>/dev/null; sleep "${MOSHI_SUPERVISOR_GRACE:-5}"; kill -KILL "$child" 2>/dev/null ) &',
  'watcher=$!',
  'exec 3<&-',
  'status=0',
  'while kill -0 "$child" 2>/dev/null; do wait "$child"; status=$?; done',
  'kill "$watcher" 2>/dev/null',
  'exit "$status"',
].join("\n");

type Spawn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

export interface LocalVoiceStackOptions {
  dataDirectory: string;
  agentSource: string;
  uv: string;
  livekitServer: string;
  agentName: string;
  idleTimeoutMs?: number;
  hasActiveCall?: (connection: LiveKitConnection) => Promise<boolean>;
  qwen: {
    ensureForVoice?(): Promise<void>;
    stopIdle?(): void;
    installAndWait(): Promise<void>;
    cancelInstall(): void;
    status(): Promise<{ installed: boolean }>;
    readonly currentMode: "external" | "managed";
    readonly accessToken: string;
    readonly endpoint?: string;
  };
  spawn?: Spawn;
  fetch?: typeof fetch;
  env?: () => Promise<NodeJS.ProcessEnv>;
  portOpen?: (port: number) => Promise<boolean>;
  probeLiveKit?: (connection: LiveKitConnection) => Promise<boolean>;
  killGroup?: (pid: number, signal: NodeJS.Signals) => void;
  ollamaRelease?: typeof OLLAMA_RELEASE;
  runtimeResolver?: VoiceRuntimeResolver;
}

interface StackRuntime {
  agentSource: string;
  uv: string;
  livekitServer: string;
  lockHash: string;
  venv: string;
  env: NodeJS.ProcessEnv;
}

async function exists(path: string): Promise<boolean> {
  try { await access(path); return true; } catch { return false; }
}

async function isFile(path: string): Promise<boolean> {
  return stat(path).then((info) => info.isFile(), () => false);
}

function tcpOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const done = (open: boolean): void => { socket.destroy(); resolve(open); };
    socket.setTimeout(600, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function alive(child: ChildProcess | undefined): child is ChildProcess {
  return !!child && child.exitCode === null && child.signalCode === null;
}

async function sha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

class Cancelled extends Error { constructor() { super("部署已暂停。再次点击部署可从这里继续。"); } }

export class LocalVoiceStackManager {
  private readonly root: string;
  private readonly spawn: Spawn;
  private readonly fetch: typeof fetch;
  private readonly portOpen: (port: number) => Promise<boolean>;
  private readonly probeLiveKit: (connection: LiveKitConnection) => Promise<boolean>;
  private readonly killGroup: (pid: number, signal: NodeJS.Signals) => void;
  private readonly release: typeof OLLAMA_RELEASE;
  private steps: LocalVoiceStackStep[] = STEPS.map((step) => ({ ...step, state: "pending" }));
  private includeModel = true;
  private installTask?: Promise<void>;
  private command?: ChildProcess;
  private download?: AbortController;
  private cancelled = false;
  private detail = "";
  private error = false;
  private livekit?: { child: ChildProcess; connection: LiveKitConnection; runtime?: StackRuntime };
  private agent?: ChildProcess;
  private agentQwenUrl?: string;
  private ollama?: ChildProcess;
  private starting?: Promise<LiveKitConnection>;
  private readonly resources: ResourceManager;
  private users = 0;
  private activity = 0;
  private roomTimer?: ReturnType<typeof setTimeout>;
  private roomActive = false;
  private stopping?: Promise<void>;
  private disposed = false;
  private readonly ready: Promise<void>;

  constructor(private readonly options: LocalVoiceStackOptions) {
    this.resources = new ResourceManager({ voice: { idleTimeoutMs: options.idleTimeoutMs ?? 300_000 } });
    this.root = options.runtimeResolver?.dataRoots.localVoiceStack ?? join(options.dataDirectory, "local-voice-stack");
    this.spawn = options.spawn ?? nodeSpawn;
    this.fetch = options.fetch ?? fetch;
    this.portOpen = options.portOpen ?? tcpOpen;
    this.probeLiveKit = options.probeLiveKit ?? probeLiveKit;
    this.killGroup = options.killGroup ?? ((pid, signal) => process.kill(-pid, signal));
    this.release = options.ollamaRelease ?? OLLAMA_RELEASE;
    this.ready = this.load();
  }

  private get agentDir(): string { return join(this.root, "agent"); }
  private get python(): string { return voiceVenvPython(this.root); }
  private get uv(): string { return voiceRuntimeExecutable(this.options.uv); }
  private get hfHome(): string { return join(this.root, "hf-cache"); }
  private get ollamaBinary(): string { return join(this.root, "ollama", "ollama"); }
  private get logDirectory(): string { return join(this.root, "logs"); }
  private get configPath(): string { return join(this.root, "config.json"); }
  private get runDir(): string { return join(this.root, "run"); }

  private async load(): Promise<void> {
    try {
      const value = JSON.parse(await readFile(this.configPath, "utf8")) as { includeModel?: unknown };
      if (typeof value.includeModel === "boolean") this.includeModel = value.includeModel;
    } catch { /* First launch. */ }
  }

  private baseEnv(): NodeJS.ProcessEnv {
    // Every request stays on this Mac: a system proxy must not catch 127.0.0.1 traffic.
    const env: NodeJS.ProcessEnv = { ...process.env, NO_PROXY: "127.0.0.1,localhost,::1", no_proxy: "127.0.0.1,localhost,::1" };
    return env;
  }

  private async networkEnv(runtime?: StackRuntime): Promise<NodeJS.ProcessEnv> {
    const base = runtime?.env ?? process.env;
    const resolved = this.options.env ? { ...runtime?.env, ...await this.options.env().catch(() => base) } : base;
    const loopback = ["127.0.0.1", "localhost", "::1"];
    const mergeNoProxy = (value: string | undefined): string =>
      [...new Set([...(value ?? "").split(",").map((entry) => entry.trim()).filter(Boolean), ...loopback])].join(",");
    return {
      ...resolved,
      NO_PROXY: mergeNoProxy(resolved.NO_PROXY),
      no_proxy: mergeNoProxy(resolved.no_proxy ?? resolved.NO_PROXY),
    };
  }

  private async installEnv(runtime?: StackRuntime): Promise<NodeJS.ProcessEnv> {
    return {
      ...(await this.networkEnv(runtime)),
      UV_CACHE_DIR: join(this.root, "uv-cache"),
      UV_PYTHON_INSTALL_DIR: join(this.root, "python"),
      UV_MANAGED_PYTHON: "1",
      UV_PROJECT_ENVIRONMENT: runtime?.venv ?? join(this.root, ".venv"),
      HF_HOME: this.hfHome,
      HF_HUB_DISABLE_TELEMETRY: "1",
    };
  }

  private async resolveRuntime(): Promise<StackRuntime | undefined> {
    const resolver = this.options.runtimeResolver;
    if (!resolver) return;
    const resolution = await resolver.resolve();
    const { uv, livekitServer, livekitVoice: agentSource } = resolution.paths;
    if (!uv || !livekitServer || !agentSource) return;
    const lockHash = resolution.uvLockSha256 ?? await voiceRuntimeFileHash(join(agentSource, "uv.lock"));
    const managedVenv = resolver.venvPathForLockHash(lockHash);
    const venv = await exists(join(managedVenv, "bin", "python")) ? managedVenv
      : await resolver.legacyVenv("localVoiceStack", lockHash) ?? managedVenv;
    return {
      uv, livekitServer, agentSource, lockHash, venv,
      env: { ...resolver.environmentForRuntime("localVoiceStack", lockHash), UV_PROJECT_ENVIRONMENT: venv },
    };
  }

  private async stepDone(id: LocalVoiceStackStepId, runtime?: StackRuntime): Promise<boolean> {
    switch (id) {
      case "qwen": return (await this.options.qwen.status()).installed;
      case "recognition": {
        if (this.options.runtimeResolver && !runtime) return false;
        try {
          const marker = JSON.parse(await readFile(join(this.root, "recognition.json"), "utf8")) as { lock?: string };
          const lockHash = runtime?.lockHash ?? await voiceRuntimeFileHash(join(this.options.agentSource, "uv.lock"));
          return marker.lock === lockHash && await exists(runtime ? join(runtime.venv, "bin", "python") : this.python);
        } catch { return false; }
      }
      case "whisper": {
        try {
          const marker = JSON.parse(await readFile(join(this.root, "whisper.json"), "utf8")) as { version?: number; model?: string; revision?: string };
          const env = runtime?.env ?? process.env;
          const model = env.MOSHI_WHISPER_MODEL ?? DEFAULT_WHISPER_MODEL;
          if (marker.version !== WHISPER_INSTALL_VERSION || marker.model !== model || marker.revision !== env.MOSHI_WHISPER_REVISION) return false;
          if (isAbsolute(model)) {
            return await isFile(join(model, "config.json")) &&
              (await isFile(join(model, "weights.npz")) || await isFile(join(model, "weights.safetensors")));
          }
          if (!/^[\w.-]+\/[\w.-]+$/u.test(model)) return false;
          if (marker.revision !== undefined && !/^[0-9a-f]{40}$/u.test(marker.revision)) return false;
          const cache = join(this.hfHome, "hub", `models--${model.replace("/", "--")}`);
          return exists(marker.revision ? join(cache, "snapshots", marker.revision, "config.json") : cache);
        } catch { return false; }
      }
      case "ollama": return await this.externalOllama() || await exists(join(this.root, "ollama.json")) && await exists(this.ollamaBinary);
      case "model": return !this.includeModel || await this.hasModel();
    }
  }

  private async externalOllama(): Promise<boolean> {
    if (alive(this.ollama)) return false;
    try { return (await this.fetch(`${OLLAMA_URL}/api/version`, { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
  }

  private async hasModel(): Promise<boolean> {
    try {
      const response = await this.fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(2_000) });
      if (!response.ok) return false;
      const value = await response.json() as { models?: { name?: string }[] };
      return !!value.models?.some((model) => model.name === OLLAMA_DISCUSSION_MODEL);
    } catch { return false; }
  }

  async status(): Promise<LocalVoiceStackStatus & VoiceRuntimeDownloadStatus> {
    await this.ready;
    if (!supportsManagedMlx()) {
      return {
        installed: false, installing: false, steps: [], includeModel: this.includeModel,
        ollama: "none", livekitRunning: false, agentRunning: false,
        detail: MLX_UNAVAILABLE, error: this.error, logDirectory: this.logDirectory,
      };
    }
    const runtime = await this.resolveRuntime();
    const needsDownload = !!this.options.runtimeResolver && !runtime;
    if (!this.installTask) {
      for (const step of this.steps) {
        if (step.state === "error") continue;
        if (step.id === "model" && !this.includeModel) step.state = "skipped";
        else step.state = await this.stepDone(step.id, runtime) ? "done" : "pending";
      }
    }
    const external = await this.externalOllama();
    return {
      installed: await this.installed(runtime),
      installing: !!this.installTask,
      steps: this.steps.map((step) => ({ ...step })),
      includeModel: this.includeModel,
      ollama: external ? "external" : alive(this.ollama) || await exists(this.ollamaBinary) ? "managed" : "none",
      livekitRunning: alive(this.livekit?.child),
      agentRunning: alive(this.agent),
      detail: needsDownload ? LOCAL_VOICE_RUNTIME_REQUIRED : this.detail,
      ...(needsDownload && { runtimeState: "needs_download" as const }),
      error: this.error,
      logDirectory: this.logDirectory,
    };
  }

  /** Recognition can run: what a microphone call needs is in place. Ollama is optional. */
  private async installed(runtime?: StackRuntime): Promise<boolean> {
    return await this.stepDone("recognition", runtime) && await this.stepDone("whisper", runtime) && await exists(join(this.agentDir, "agent.py"));
  }

  async install(includeModel: unknown = this.includeModel): Promise<LocalVoiceStackStatus & VoiceRuntimeDownloadStatus> {
    await this.ready;
    if (!supportsManagedMlx()) {
      this.error = true;
      return this.status();
    }
    if (this.installTask) return this.status();
    // No await between the check and the task: two clicks start one deploy.
    this.includeModel = includeModel !== false;
    this.cancelled = false;
    this.error = false;
    this.detail = "";
    for (const step of this.steps) step.state = step.id === "model" && !this.includeModel ? "skipped" : "pending";
    this.installTask = mkdir(this.root, { recursive: true })
      .then(() => writeFile(this.configPath, JSON.stringify({ includeModel: this.includeModel }), "utf8"))
      .then(() => this.installSteps()).catch((error: unknown) => {
      this.error = true;
      this.detail = error instanceof Error ? error.message : "部署失败，请重试。";
      const running = this.steps.find((step) => step.state === "running");
      if (running) { running.state = "error"; running.detail = this.detail; }
    }).finally(() => { this.installTask = undefined; this.command = undefined; this.download = undefined; });
    return this.status();
  }

  cancelInstall(): void {
    this.cancelled = true;
    this.options.qwen.cancelInstall();
    this.command?.kill("SIGTERM");
    this.download?.abort();
  }

  private checkCancelled(): void {
    if (this.cancelled) throw new Cancelled();
  }

  private async installSteps(): Promise<void> {
    const runtime = await this.resolveRuntime();
    if (this.options.runtimeResolver && !runtime) throw new Error(LOCAL_VOICE_RUNTIME_REQUIRED);
    await mkdir(this.logDirectory, { recursive: true });
    for (const step of this.steps) {
      if (step.state === "skipped") continue;
      this.checkCancelled();
      step.state = "running";
      step.detail = undefined;
      this.detail = `${step.label}…`;
      if (!await this.stepDone(step.id, runtime)) await this.runStep(step.id, runtime);
      this.checkCancelled();
      step.state = "done";
    }
    this.detail = "本地语音已部署。";
  }

  private async runStep(id: LocalVoiceStackStepId, runtime?: StackRuntime): Promise<void> {
    const env = await this.installEnv(runtime);
    const python = runtime ? join(runtime.venv, "bin", "python") : this.python;
    switch (id) {
      case "qwen":
        await this.options.qwen.installAndWait();
        return;
      case "recognition": {
        await this.copyAgent(runtime?.agentSource);
        const uv = runtime?.uv ?? this.uv;
        if (runtime) await mkdir(join(runtime.venv, ".."), { recursive: true });
        await this.run(uv, ["python", "install", PYTHON_VERSION], env, this.agentDir);
        await this.run(uv, ["sync", "--frozen", "--no-dev", "--python", PYTHON_VERSION, "--managed-python"], env, this.agentDir);
        await this.run(python, ["prepare_native.py"], env, this.agentDir);
        const lock = runtime?.lockHash ?? await voiceRuntimeFileHash(join(this.options.agentSource, "uv.lock"));
        await writeFile(join(this.root, "recognition.json"), JSON.stringify({ lock, python: PYTHON_VERSION, at: new Date().toISOString() }), "utf8");
        return;
      }
      case "whisper":
        await this.copyAgent(runtime?.agentSource);
        await this.run(python, ["download_models.py"], env, this.agentDir);
        await writeFile(join(this.root, "whisper.json"), JSON.stringify({ version: WHISPER_INSTALL_VERSION,
          model: env.MOSHI_WHISPER_MODEL ?? DEFAULT_WHISPER_MODEL, revision: env.MOSHI_WHISPER_REVISION, at: new Date().toISOString() }), "utf8");
        return;
      case "ollama":
        await this.installOllama();
        return;
      case "model":
        await this.startOllama(runtime);
        await this.pullModel();
        return;
    }
  }

  private async copyAgent(source = this.options.agentSource): Promise<void> {
    await mkdir(this.agentDir, { recursive: true });
    for (const file of AGENT_FILES) await copyFile(join(source, file), join(this.agentDir, file));
  }

  private async run(command: string, args: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<void> {
    this.checkCancelled();
    await new Promise<void>((resolve, reject) => {
      const child = this.spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
      this.options.runtimeResolver?.trackRuntimeProcess(child);
      this.command = child;
      let tail = "";
      const output = (data: Buffer): void => {
        void appendFile(join(this.logDirectory, "deploy.log"), data).catch(() => undefined);
        tail = (tail + data.toString()).slice(-2000);
        const line = tail.trim().split(/[\r\n]/u).at(-1);
        const running = this.steps.find((step) => step.state === "running");
        if (line && running) running.detail = line.slice(0, 240);
      };
      child.stdout?.on("data", output);
      child.stderr?.on("data", output);
      child.once("error", reject);
      child.once("close", (code) => {
        this.command = undefined;
        if (this.cancelled) reject(new Cancelled());
        else if (code === 0) resolve();
        else reject(new Error(`${args[0] ?? command} 失败：${tail.trim().slice(-400) || `退出码 ${code}`}`));
      });
    });
  }

  private async installOllama(): Promise<void> {
    const directory = join(this.root, "ollama");
    const archive = join(this.root, "ollama-darwin.tgz");
    const partial = `${archive}.part`;
    await mkdir(directory, { recursive: true });
    if (!await exists(archive)) {
      // Resume a partial download with a range request.
      const have = await stat(partial).then((info) => info.size, () => 0);
      this.download = new AbortController();
      const response = await this.fetch(this.release.url, { headers: have ? { Range: `bytes=${have}-` } : {}, signal: this.download.signal });
      if (!response.ok || !response.body) throw new Error(`下载 Ollama 失败：HTTP ${response.status}`);
      const append = have > 0 && response.status === 206;
      const file = createWriteStream(partial, { flags: append ? "a" : "w" });
      let received = append ? have : 0;
      const step = this.steps.find((item) => item.id === "ollama");
      try {
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
          this.checkCancelled();
          received += chunk.length;
          if (!file.write(chunk)) await new Promise<void>((resolve) => file.once("drain", () => resolve()));
          if (step) step.detail = `${(received / 1024 ** 2).toFixed(0)} / ${(this.release.bytes / 1024 ** 2).toFixed(0)} MB`;
        }
      } finally {
        await new Promise((resolve) => file.end(resolve));
      }
      if (await sha256(partial) !== this.release.sha256) {
        await rm(partial, { force: true });
        throw new Error("Ollama 安装包校验失败，已删除。请重试。");
      }
      await rename(partial, archive);
    }
    // macOS always has /usr/bin/tar; no developer tools are needed.
    await this.run("/usr/bin/tar", ["-xzf", archive, "-C", directory], this.baseEnv(), this.root);
    if (!await exists(this.ollamaBinary)) throw new Error("Ollama 安装包里没有找到 ollama 程序。");
    await writeFile(join(this.root, "ollama.json"), JSON.stringify({ version: this.release.version, at: new Date().toISOString() }), "utf8");
    await rm(archive, { force: true });
  }

  private async pullModel(): Promise<void> {
    if (await this.hasModel()) return;
    this.download = new AbortController();
    const response = await this.fetch(`${OLLAMA_URL}/api/pull`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: OLLAMA_DISCUSSION_MODEL, stream: true }), signal: this.download.signal,
    });
    if (!response.ok || !response.body) throw new Error(`下载 ${OLLAMA_DISCUSSION_MODEL} 失败：HTTP ${response.status}`);
    const step = this.steps.find((item) => item.id === "model");
    let buffer = "";
    let last: { status?: string; error?: string } = {};
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      this.checkCancelled();
      buffer += Buffer.from(chunk).toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try { last = JSON.parse(line) as typeof last & { completed?: number; total?: number }; } catch { continue; }
        if (last.error) throw new Error(`下载 ${OLLAMA_DISCUSSION_MODEL} 失败：${last.error}`);
        const progress = last as { completed?: number; total?: number; status?: string };
        if (step) step.detail = progress.total ? `${((progress.completed ?? 0) / 1024 ** 3).toFixed(2)} / ${(progress.total / 1024 ** 3).toFixed(2)} GB` : progress.status;
      }
    }
    if (!await this.hasModel()) throw new Error(`${OLLAMA_DISCUSSION_MODEL} 没有下载完成：${last.status ?? "未知状态"}`);
  }

  private log(name: string, child: ChildProcess): void {
    const path = join(this.logDirectory, `${name}.log`);
    const write = (data: Buffer): void => { void appendFile(path, data).catch(() => undefined); };
    child.stdout?.on("data", write);
    child.stderr?.on("data", write);
  }

  /**
   * Long-lived services run in their own process group, so stopping them also stops what they
   * started, and under SUPERVISOR, so they also stop when this app dies without a chance to.
   */
  private service(name: string, command: string, args: string[], env: NodeJS.ProcessEnv, cwd: string): ChildProcess {
    const child = this.spawn("/bin/sh", ["-c", SUPERVISOR, "moshi-supervisor", command, ...args], { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    this.options.runtimeResolver?.trackRuntimeProcess(child);
    this.log(name, child);
    if (child.pid) void mkdir(this.runDir, { recursive: true }).then(() => writeFile(join(this.runDir, `${name}.pid`), String(child.pid))).catch(() => undefined);
    child.once("exit", () => { void rm(join(this.runDir, `${name}.pid`), { force: true }).catch(() => undefined); });
    return child;
  }

  private async startOllama(runtime?: StackRuntime): Promise<void> {
    if (alive(this.ollama) || await this.externalOllama()) return;
    if (!await exists(this.ollamaBinary)) return;
    if (await this.portOpen(OLLAMA_PORT)) throw new Error(`端口 ${OLLAMA_PORT} 已被其他程序占用，无法启动 Ollama。`);
    await mkdir(this.logDirectory, { recursive: true });
    this.ollama = this.service("ollama", this.ollamaBinary, ["serve"], {
      ...(await this.networkEnv(runtime)), OLLAMA_HOST: `127.0.0.1:${OLLAMA_PORT}`, OLLAMA_MODELS: join(this.root, "ollama-models"),
    }, this.root);
    for (let i = 0; i < 100; i++) {
      if (await this.externalOllama() || await this.ollamaAnswers()) return;
      if (!alive(this.ollama)) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Ollama 启动失败，请查看日志：${join(this.logDirectory, "ollama.log")}`);
  }

  private async ollamaAnswers(): Promise<boolean> {
    try { return (await this.fetch(`${OLLAMA_URL}/api/version`, { signal: AbortSignal.timeout(800) })).ok; } catch { return false; }
  }

  /** A lease covers startup as well as the complete streaming response. */
  retainVoice(): () => void {
    this.checkDisposed();
    this.users++;
    this.refreshVoiceActivity();
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      if (--this.users === 0 && !this.disposed && !this.roomActive) this.resources.idle("voice", "local");
    };
  }

  private refreshVoiceActivity(): void {
    this.activity++;
    this.resources.activate("voice", "local", () => this.checkIdle());
    if (!this.users && !this.roomActive) this.resources.idle("voice", "local");
  }

  async ensureVoice(): Promise<void> {
    this.checkDisposed();
    await this.options.qwen.ensureForVoice?.();
    this.checkDisposed();
  }

  // The renderer joins/leaves LiveKit directly. A token is not a call-end
  // notification. Observe only our own server and fail safe on probe errors.
  private async occupied(): Promise<boolean> {
    if (!this.livekit || !alive(this.livekit.child)) return false;
    const connection = this.livekit.connection;
    try {
      if (this.options.hasActiveCall) return await this.options.hasActiveCall(connection);
      const { url, apiKey, apiSecret } = connection;
      const client = new RoomServiceClient(url.replace(/^ws:/u, "http:"), apiKey, apiSecret, { requestTimeout: 3 });
      return (await client.listRooms()).some((room) => room.numParticipants > 0);
    } catch {
      return true;
    }
  }

  private watchRoom(): void {
    if (this.roomTimer || !this.livekit || this.disposed) return;
    this.roomTimer = setTimeout(async () => {
      this.roomTimer = undefined;
      const generation = this.activity;
      const active = await this.occupied();
      if (this.disposed || !this.livekit) return;
      if (generation === this.activity && active !== this.roomActive) {
        this.roomActive = active;
        this.refreshVoiceActivity();
      }
      this.watchRoom();
    }, Math.min(10_000, Math.max(1, Math.floor((this.options.idleTimeoutMs ?? 300_000) / 2))));
    this.roomTimer.unref?.();
  }

  private checkIdle(): void {
    const generation = this.activity;
    void this.occupied().then((active) => {
      if (this.disposed || generation !== this.activity || this.users) return;
      if (active) {
        this.roomActive = true;
        this.refreshVoiceActivity();
        this.watchRoom();
        return;
      }
      this.activity++;
      this.stopCallServices();
      this.options.qwen.stopIdle?.();
    });
  }

  /** Return the connection used by the registered agent, or explicitly configured external LiveKit. */
  async ensureCall(language: Language = "zh-CN"): Promise<LiveKitConnection> {
    const text = (zh: string, en: string) => language === "en" ? en : zh;
    await this.ready;
    this.checkDisposed();
    const external = externalLiveKitConnection(process.env, language);
    if (external) {
      if (isLoopbackLiveKit(external.url) && !await this.probeLiveKit(external)) {
        throw new Error(text("无法使用提供的凭据验证本机 LiveKit 服务。", "Could not verify the local LiveKit service with the supplied credentials."));
      }
      this.checkDisposed();
      return external;
    }
    if (!supportsManagedMlx()) throw new Error(text(MLX_UNAVAILABLE, "Local MLX inference requires an Apple Silicon Mac. You can connect to external LiveKit and voice services on this platform."));
    const release = this.retainVoice();
    try {
      const runtime = await this.resolveRuntime();
      if (this.options.runtimeResolver && !runtime) throw new Error(text(LOCAL_VOICE_RUNTIME_REQUIRED, "Install the Local Voice runtime first."));
      const runningRuntime = alive(this.livekit?.child) ? this.livekit?.runtime : runtime;
      if (this.options.qwen.currentMode !== "managed" || !await this.installed(runningRuntime)) {
        throw new Error(text("请先部署本地语音，或配置外部 LiveKit 凭据。", "Set up local voice or configure external LiveKit credentials first."));
      }
      await this.ensureVoice();
      await this.stopping;
      this.checkDisposed();
      this.starting ??= this.startCallServices(runtime).finally(() => { this.starting = undefined; });
      const connection = await this.starting;
      this.watchRoom();
      return connection;
    } finally {
      release();
    }
  }

  private checkDisposed(): void {
    if (this.disposed) throw new Error("本地语音服务已关闭。");
  }

  private stopCallServices(): void {
    clearTimeout(this.roomTimer);
    this.roomTimer = undefined;
    this.roomActive = false;
    const child = this.livekit?.child;
    if (alive(child) && !this.disposed) {
      // Do not probe port 7880 until the old supervised child has released it.
      this.stopping = new Promise<void>((resolve) => {
        const deadline = setTimeout(resolve, 6_000);
        deadline.unref?.();
        child.once("exit", () => { clearTimeout(deadline); resolve(); });
      });
    }
    this.stopService(this.agent);
    this.stopService(this.livekit?.child);
    this.agent = this.livekit = undefined;
    this.agentQwenUrl = undefined;
  }

  private async startCallServices(runtime?: StackRuntime): Promise<LiveKitConnection> {
    const previousLiveKit = this.livekit;
    let livekit = previousLiveKit;
    if (livekit && alive(livekit.child)) {
      if (!await this.probeLiveKit(livekit.connection) || !alive(livekit.child)) {
        this.stopCallServices();
        throw new Error("本机 LiveKit 服务未通过验证，请重试。");
      }
    } else {
      this.stopCallServices();
      await mkdir(this.logDirectory, { recursive: true });
      await this.copyAgent(runtime?.agentSource);
      if (await this.portOpen(LIVEKIT_PORT)) {
        throw new Error(`端口 ${LIVEKIT_PORT} 已被占用。请关闭占用程序，或配置外部 LiveKit 凭据。`);
      }
      this.checkDisposed();
      const connection = createManagedLiveKitConnection();
      const env = this.baseEnv();
      delete env.LIVEKIT_CONFIG;
      env.LIVEKIT_KEYS = `${connection.apiKey}: ${connection.apiSecret}`;
      const child = this.service("livekit", runtime?.livekitServer ?? voiceRuntimeExecutable(this.options.livekitServer), ["--config", join(this.agentDir, "livekit.local.yaml")], env, this.agentDir);
      this.livekit = livekit = { child, connection, runtime };
      const deadline = Date.now() + 5_000;
      try {
        while (alive(child) && Date.now() < deadline) {
          if (await this.probeLiveKit(connection) && alive(child)) break;
          this.checkDisposed();
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        if (!alive(child) || Date.now() >= deadline) {
          throw new Error(`LiveKit 服务启动失败，请查看日志：${join(this.logDirectory, "livekit.log")}`);
        }
      } catch (error) {
        this.stopCallServices();
        throw error;
      }
    }
    this.checkDisposed();
    if (alive(this.agent) && this.agentQwenUrl !== this.options.qwen.endpoint) {
      this.stopService(this.agent);
      this.agent = undefined;
      this.agentQwenUrl = undefined;
    }
    if (!alive(this.agent)) {
      try {
        await this.startAgent(livekit.connection, livekit.runtime);
      } catch (error) {
        if (livekit !== previousLiveKit && this.livekit === livekit) this.stopCallServices();
        throw error;
      }
    }
    this.checkDisposed();
    if (!alive(livekit.child)) {
      this.stopCallServices();
      throw new Error("本机 LiveKit 服务已退出，请重试。");
    }
    return livekit.connection;
  }

  private async startAgent(connection: LiveKitConnection, runtime?: StackRuntime): Promise<void> {
    const env: NodeJS.ProcessEnv = {
      ...(runtime?.env ?? this.baseEnv()),
      LIVEKIT_URL: connection.url,
      LIVEKIT_API_KEY: connection.apiKey,
      LIVEKIT_API_SECRET: connection.apiSecret,
      MOSHI_LIVEKIT_AGENT_NAME: this.options.agentName,
      MOSHI_QWEN_TOKEN: this.options.qwen.accessToken,
      ...(this.options.qwen.endpoint ? { MOSHI_QWEN_URL: this.options.qwen.endpoint } : {}),
      // The voiceprint this profile's settings write, not the release build's.
      ...speakerPaths(this.options.dataDirectory),
      HF_HOME: this.hfHome, HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1",
    };
    delete env.LIVEKIT_KEYS;
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) delete env[key];
    const agent = this.service("agent", runtime ? join(runtime.venv, "bin", "python") : this.python, ["agent.py", "start"], env, this.agentDir);
    this.agent = agent;
    this.agentQwenUrl = this.options.qwen.endpoint;
    try {
      await new Promise<void>((resolve, reject) => {
        let text = "";
        const timer = setTimeout(() => { cleanup(); reject(new Error(`语音识别服务没有在 120 秒内就绪，请查看日志：${join(this.logDirectory, "agent.log")}`)); }, 120_000);
        const watch = (data: Buffer): void => {
          text = (text + data.toString()).slice(-4000);
          if (/registered worker/iu.test(text)) { cleanup(); resolve(); }
        };
        const exit = (): void => { cleanup(); reject(new Error(`语音识别服务已退出，请查看日志：${join(this.logDirectory, "agent.log")}`)); };
        const cleanup = (): void => {
          clearTimeout(timer);
          agent.stdout?.off("data", watch);
          agent.stderr?.off("data", watch);
          agent.off("exit", exit);
        };
        agent.stdout?.on("data", watch);
        agent.stderr?.on("data", watch);
        agent.once("exit", exit);
      });
    } catch (error) {
      if (this.agent === agent) { this.agent = undefined; this.stopService(agent); }
      throw error;
    }
  }

  /** At launch: clear services a crashed run left behind, then start a managed Ollama. */
  async initialize(): Promise<void> {
    await this.ready;
    if (!supportsManagedMlx()) return;
    await this.reapStale();
    if (this.options.qwen.currentMode === "managed" && await exists(join(this.root, "ollama.json"))) {
      await this.resolveRuntime().then((runtime) => this.startOllama(runtime))
        .catch((error: unknown) => { this.detail = error instanceof Error ? error.message : String(error); });
    }
  }

  private async reapStale(): Promise<void> {
    for (const name of ["livekit", "agent", "ollama"]) {
      const path = join(this.runDir, `${name}.pid`);
      const pid = Number(await readFile(path, "utf8").catch(() => ""));
      if (Number.isInteger(pid) && pid > 1 && await this.ownProcess(pid)) {
        try { this.killGroup(pid, "SIGTERM"); } catch { /* Already gone. */ }
      }
      await rm(path, { force: true }).catch(() => undefined);
    }
  }

  /** Only a process started from this profile's directory: a reused pid is left alone. */
  private async ownProcess(pid: number): Promise<boolean> {
    return new Promise((resolve) => {
      const child = this.spawn("/bin/ps", ["-o", "command=", "-p", String(pid)], { stdio: ["ignore", "pipe", "ignore"] });
      let out = "";
      child.stdout?.on("data", (data: Buffer) => { out += data.toString(); });
      child.once("error", () => resolve(false));
      child.once("close", () => resolve(out.includes(this.root)));
    });
  }

  private stopService(child: ChildProcess | undefined): void {
    if (!alive(child) || !child.pid) return;
    try { this.killGroup(child.pid, "SIGTERM"); } catch { child.kill("SIGTERM"); }
    // A service that ignores SIGTERM is killed; the timer must not keep the app alive.
    const timer = setTimeout(() => { if (alive(child) && child.pid) { try { this.killGroup(child.pid, "SIGKILL"); } catch { /* Gone. */ } } }, 5_000);
    timer.unref();
    child.once("exit", () => clearTimeout(timer));
  }

  dispose(): void {
    this.disposed = true;
    this.resources.forget("voice", "local");
    this.cancelInstall();
    this.stopCallServices();
    this.stopService(this.ollama);
    this.ollama = undefined;
  }
}
