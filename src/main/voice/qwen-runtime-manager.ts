import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { access, appendFile, copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join, win32 } from "node:path";
import { DEFAULT_QWEN_VOICE_PORT, type QwenRuntimeMode, type QwenRuntimePhase, type QwenRuntimeStatus } from "../../shared/voice";
import type { VoiceRuntimeDownloadStatus, VoiceRuntimeResolver } from "./runtime-resolver";

const SERVICE_FILES = ["base_live_server.py", "base_live_worker.py", "live_control.py", "ollama_reply_worker.py", "sentence_buffer.py", "download_models.py", "requirements.txt"];
const PYTHON_VERSION = "3.10.20";
type ManagedQwenStatus = QwenRuntimeStatus & VoiceRuntimeDownloadStatus;

export function parseQwenVoicePort(value: unknown): number | undefined {
  const num = typeof value === "number" ? value : typeof value === "string" && /^\d+$/u.test(value.trim()) ? Number(value.trim()) : Number.NaN;
  return Number.isInteger(num) && num >= 1024 && num <= 65535 ? num : undefined;
}

function qwenEndpoint(port: number): string {
  return `http://127.0.0.1:${port}`;
}

export function supportsManagedMlx(platform = process.platform, arch = process.arch): boolean {
  return platform === "darwin" && arch === "arm64";
}

export function voiceRuntimeExecutable(binary: string, platform = process.platform): string {
  return platform === "win32" && !/\.exe$/iu.test(binary) ? `${binary}.exe` : binary;
}

export function voiceVenvPython(root: string, platform = process.platform): string {
  return platform === "win32"
    ? win32.join(root, ".venv", "Scripts", "python.exe")
    : join(root, ".venv", "bin", "python");
}

const MLX_UNAVAILABLE = "本地 Qwen MLX 推理仅支持 Apple Silicon Mac。此平台可以连接已有的兼容语音服务。";
export const LOCAL_VOICE_RUNTIME_REQUIRED = "请先安装本地语音运行时。";

export async function voiceRuntimeFileHash(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

interface QwenRuntime {
  uv: string;
  source: string;
  venv: string;
  requirementsHash: string;
  legacyVenv: boolean;
  env: NodeJS.ProcessEnv;
}

async function exists(path: string): Promise<boolean> {
  try { await access(path); return true; } catch { return false; }
}

async function directoryBytes(path: string): Promise<number> {
  if (!await exists(path)) return 0;
  let total = 0;
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) total += await directoryBytes(child);
    else if (entry.isFile()) total += (await stat(child)).size;
  }
  return total;
}

async function responseKind(port: number): Promise<"managed" | "external" | "occupied" | "none"> {
  const endpoint = qwenEndpoint(port);
  try {
    const response = await fetch(`${endpoint}/`, { signal: AbortSignal.timeout(1200) });
    if (!response.ok) return "occupied";
    const body = await response.text();
    if (body.includes('"service": "moshi-qwen-voice"')) return "managed";
    const voices = await fetch(`${endpoint}/api/voices`, { signal: AbortSignal.timeout(1200) });
    if (!voices.ok) return "occupied";
    try {
      const value = await voices.json() as { voices?: unknown };
      return Array.isArray(value.voices) ? "external" : "occupied";
    } catch { return "occupied"; }
  } catch { return "none"; }
}

/** The profile's token: the saved one, or a new one saved readable by this user only. */
function profileToken(path: string): string {
  try {
    const saved = readFileSync(path, "utf8").trim();
    if (/^[0-9a-f]{64}$/u.test(saved)) return saved;
  } catch { /* none yet */ }
  const token = randomBytes(32).toString("hex");
  try {
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(path, token, { mode: 0o600 });
    chmodSync(path, 0o600);
  } catch { /* unsaved: a server started now still works for this run */ }
  return token;
}

export class QwenRuntimeManager {
  private readonly root: string;
  private readonly source: string;
  private readonly uv: string;
  private readonly ready: Promise<void>;
  /**
   * Given to the server this app starts; other local programs cannot call it without it. Kept in
   * the profile, so a server left running by a run that crashed still takes this run's calls.
   */
  readonly accessToken: string;
  private mode: QwenRuntimeMode = "external";
  private externalPort = DEFAULT_QWEN_VOICE_PORT;
  private managedPort = DEFAULT_QWEN_VOICE_PORT;
  private phase: QwenRuntimePhase = "idle";
  private detail = "";
  private installTask?: Promise<void>;
  private command?: ChildProcess;
  private service?: ChildProcess;
  private stopping?: Promise<void>;
  private startTask?: Promise<void>;
  private readonly spawnProcess: typeof spawn;
  private readonly resolveEnv?: () => Promise<NodeJS.ProcessEnv>;
  private cancelled = false;
  private disposed = false;
  private modelSize?: { bytes: number; checkedAt: number };

  constructor(
    dataDirectory: string,
    sourceDirectory: string,
    uvBinary: string,
    spawnProcess: typeof spawn = spawn,
    resolveEnv?: () => Promise<NodeJS.ProcessEnv>,
    private readonly runtimeResolver?: VoiceRuntimeResolver,
  ) {
    this.spawnProcess = spawnProcess;
    this.resolveEnv = resolveEnv;
    this.root = runtimeResolver?.dataRoots.qwenVoice ?? join(dataDirectory, "qwen-voice");
    this.source = sourceDirectory;
    this.uv = voiceRuntimeExecutable(uvBinary);
    this.accessToken = profileToken(join(this.root, "access-token"));
    this.applySavedConfigSync();
    this.ready = this.load();
  }

  get activePort(): number {
    return this.mode === "managed" ? this.managedPort : this.externalPort;
  }

  get endpoint(): string {
    return qwenEndpoint(this.activePort);
  }

  private get serviceDir(): string { return join(this.root, "service"); }
  private get python(): string { return voiceVenvPython(this.root); }
  private get modelCache(): string { return join(this.root, "hf-cache"); }
  private get marker(): string { return join(this.root, "installed.json"); }
  private get configPath(): string { return join(this.root, "config.json"); }
  private get logPath(): string { return join(this.root, "service.log"); }
  private get pidPath(): string { return join(this.root, "service.pid"); }

  private async resolveRuntime(): Promise<QwenRuntime | undefined> {
    const resolver = this.runtimeResolver;
    if (!resolver) return;
    const resolution = await resolver.resolve();
    const { uv, qwenVoice: source } = resolution.paths;
    if (!uv || !source) return;
    const requirementsHash = await voiceRuntimeFileHash(join(source, "requirements.txt"));
    // Older Qwen-only distributions ship requirements.txt without a uv.lock.
    const lockHash = resolution.uvLockSha256 ?? (resolution.paths.livekitVoice
      ? await voiceRuntimeFileHash(join(resolution.paths.livekitVoice, "uv.lock")) : requirementsHash);
    const migrated = await resolver.legacyVenv("qwenVoice", lockHash, requirementsHash);
    const venv = migrated ?? resolver.venvPathForLockHash(lockHash, "qwenVoice");
    return {
      uv, source, requirementsHash, venv, legacyVenv: !!migrated,
      env: { ...resolver.environmentForRuntime("qwenVoice", lockHash), UV_PROJECT_ENVIRONMENT: venv },
    };
  }

  /**
   * A server this profile started in a run that crashed or was force-quit still answers on the
   * port. Stop it (only if the pid file names a process running from this directory) and wait
   * for the port, instead of reporting the port as taken forever.
   */
  private async reapOrphan(port: number): Promise<void> {
    const pid = Number(await readFile(this.pidPath, "utf8").catch(() => ""));
    if (!Number.isInteger(pid) || pid <= 1 || !await this.ownsProcess(pid)) return;
    try { process.kill(pid, "SIGTERM"); } catch { return; }
    for (let i = 0; i < 50 && await responseKind(port) !== "none"; i++) await new Promise((resolve) => setTimeout(resolve, 100));
    await rm(this.pidPath, { force: true }).catch(() => undefined);
  }

  private ownsProcess(pid: number): Promise<boolean> {
    return new Promise((resolve) => {
      const child = this.spawnProcess("/bin/ps", ["-o", "command=", "-p", String(pid)], { stdio: ["ignore", "pipe", "ignore"] });
      let out = "";
      child.stdout?.on("data", (data: Buffer) => { out += data.toString(); });
      child.once("error", () => resolve(false));
      child.once("close", () => resolve(out.includes(this.serviceDir)));
    });
  }

  private applyConfig(raw: string): void {
    const value = JSON.parse(raw) as { mode?: string; externalPort?: unknown; managedPort?: unknown; port?: unknown };
    this.mode = value.mode === "managed" && supportsManagedMlx() ? "managed" : "external";
    const legacyPort = parseQwenVoicePort(value.port);
    this.externalPort = parseQwenVoicePort(value.externalPort) ?? legacyPort ?? DEFAULT_QWEN_VOICE_PORT;
    this.managedPort = parseQwenVoicePort(value.managedPort) ?? legacyPort ?? DEFAULT_QWEN_VOICE_PORT;
  }

  private applySavedConfigSync(): void {
    try { this.applyConfig(readFileSync(this.configPath, "utf8")); } catch { /* First launch. */ }
  }

  private async load(): Promise<void> {
    try { this.applyConfig(await readFile(this.configPath, "utf8")); } catch { /* First launch. */ }
  }

  private async save(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    await writeFile(this.configPath, JSON.stringify({
      mode: this.mode,
      externalPort: this.externalPort,
      managedPort: this.managedPort,
    }), "utf8");
  }

  private async installed(runtime: QwenRuntime | undefined): Promise<boolean> {
    if (this.runtimeResolver && !runtime) return false;
    if (runtime && !runtime.legacyVenv) {
      try {
        const marker = JSON.parse(await readFile(this.marker, "utf8")) as { requirementsHash?: string; venv?: string };
        if (marker.requirementsHash !== runtime.requirementsHash || marker.venv !== runtime.venv) return false;
      } catch { return false; }
    }
    const python = runtime ? join(runtime.venv, "bin", "python") : this.python;
    return await exists(this.marker) && await exists(python) && await exists(join(this.serviceDir, "base_live_server.py"))
      && await exists(join(this.modelCache, "hub", "models--mlx-community--Qwen3-TTS-12Hz-1.7B-CustomVoice-4bit"))
      && await exists(join(this.modelCache, "hub", "models--mlx-community--Qwen3-TTS-12Hz-1.7B-Base-4bit"));
  }

  private async downloadedBytes(): Promise<number> {
    const now = Date.now();
    if (!this.installTask && this.modelSize && now >= this.modelSize.checkedAt && now - this.modelSize.checkedAt < 60_000) return this.modelSize.bytes;
    const bytes = await directoryBytes(this.modelCache);
    if (!this.installTask) this.modelSize = { bytes, checkedAt: now };
    return bytes;
  }

  async status(): Promise<ManagedQwenStatus> {
    await this.ready;
    const managedSupported = supportsManagedMlx();
    const port = this.activePort;
    const runtime = managedSupported ? await this.resolveRuntime() : undefined;
    const needsDownload = managedSupported && this.mode === "managed" && !!this.runtimeResolver && !runtime;
    const [installed, kind, downloadedBytes] = await Promise.all([
      managedSupported ? this.installed(runtime) : false, responseKind(port), managedSupported ? this.downloadedBytes() : 0,
    ]);
    return {
      mode: this.mode, installed, installing: !!this.installTask,
      running: !!this.service && this.service.exitCode === null && this.service.signalCode === null,
      available: kind === "managed" || kind === "external", phase: this.phase,
      detail: needsDownload ? LOCAL_VOICE_RUNTIME_REQUIRED : this.detail || (kind === "external" && this.mode === "managed" ? `端口 ${port} 已被已有服务占用，请先停止该服务、修改端口，或切换为连接已有服务。` : kind === "occupied" ? `端口 ${port} 已被其他程序占用，当前不是兼容的 Qwen 服务。` : !managedSupported ? MLX_UNAVAILABLE : ""),
      ...(needsDownload && { runtimeState: "needs_download" as const }),
      downloadedBytes, endpoint: qwenEndpoint(port), port, externalPort: this.externalPort, managedPort: this.managedPort, logPath: this.logPath,
    };
  }

  async selectMode(mode: QwenRuntimeMode): Promise<ManagedQwenStatus> {
    await this.ready;
    if (mode !== "external" && mode !== "managed") throw new Error("无效的语音服务模式。");
    if (mode === "managed" && !supportsManagedMlx()) return this.managedUnavailable();
    if (this.installTask) throw new Error("请先暂停当前部署。");
    if (mode === "external") this.stop();
    this.mode = mode;
    this.detail = "";
    await this.save();
    if (mode === "managed" && await this.installed(await this.resolveRuntime())) await this.start();
    return this.status();
  }

  async setPort(mode: QwenRuntimeMode | undefined, portInput: unknown): Promise<ManagedQwenStatus> {
    await this.ready;
    const targetMode = mode ?? this.mode;
    if (targetMode !== "external" && targetMode !== "managed") throw new Error("无效的语音服务模式。");
    const port = parseQwenVoicePort(portInput);
    if (port === undefined) throw new Error("端口必须是 1024 到 65535 之间的整数。");
    if (this.installTask) throw new Error("请先暂停当前部署。");
    const managedChanged = targetMode === "managed" && this.managedPort !== port;
    if (targetMode === "managed") this.managedPort = port;
    else this.externalPort = port;
    this.detail = "";
    await this.save();
    if (managedChanged && this.mode === "managed") {
      const running = !!this.service && this.service.exitCode === null && this.service.signalCode === null;
      if (running) {
        this.stop();
        await this.start();
      } else if (this.phase === "error" && await this.installed(await this.resolveRuntime())) {
        await this.start();
      }
    }
    return this.status();
  }

  async install(): Promise<ManagedQwenStatus> {
    await this.ready;
    if (!supportsManagedMlx()) return this.managedUnavailable();
    if (this.installTask) return this.status();
    // Set synchronously after the check, so two clicks can't start two installs.
    this.mode = "managed";
    this.detail = "";
    this.cancelled = false;
    this.modelSize = undefined;
    this.installTask = this.save().then(() => this.installSteps()).catch((error: unknown) => {
      this.phase = "error";
      this.detail = error instanceof Error ? error.message : "安装失败，请重试。";
    }).finally(() => { this.installTask = undefined; this.modelSize = undefined; });
    return this.status();
  }

  get currentMode(): QwenRuntimeMode { return this.mode; }

  private managedUnavailable(): Promise<ManagedQwenStatus> {
    this.phase = "error";
    this.detail = MLX_UNAVAILABLE;
    return this.status();
  }

  /** The whole Qwen install as one step of the local voice deploy: resolves when it is installed. */
  async installAndWait(): Promise<void> {
    await this.ready;
    if (!supportsManagedMlx()) throw new Error(MLX_UNAVAILABLE);
    const runtime = await this.resolveRuntime();
    if (this.runtimeResolver && !runtime) throw new Error(LOCAL_VOICE_RUNTIME_REQUIRED);
    if (await this.installed(runtime)) {
      if (this.mode !== "managed") { this.mode = "managed"; await this.save(); }
      return;
    }
    await this.install();
    await this.installTask;
    if (!await this.installed(await this.resolveRuntime())) throw new Error(this.detail || "Qwen 部署没有完成。");
  }

  cancelInstall(): void {
    this.cancelled = true;
    this.command?.kill("SIGTERM");
  }

  private checkCancelled(): void {
    if (this.cancelled) throw new Error("安装已暂停。再次点击部署可继续下载。");
  }

  private async run(command: string, args: string[], stage: QwenRuntimePhase, env: NodeJS.ProcessEnv): Promise<void> {
    this.checkCancelled();
    this.phase = stage;
    this.detail = "";
    await new Promise<void>((resolve, reject) => {
      const child = this.spawnProcess(command, args, { cwd: this.root, env, stdio: ["ignore", "pipe", "pipe"] });
      this.runtimeResolver?.trackRuntimeProcess(child);
      this.command = child;
      let tail = "";
      const output = (data: Buffer): void => {
        tail = (tail + data.toString()).slice(-2000);
        const line = tail.trim().split(/[\r\n]/u).at(-1);
        if (line) this.detail = line.slice(0, 240);
      };
      child.stdout?.on("data", output);
      child.stderr?.on("data", output);
      child.once("error", reject);
      child.once("close", (code) => {
        this.command = undefined;
        if (code === 0 && !this.cancelled) resolve();
        else reject(new Error(this.cancelled ? "安装已暂停。再次点击部署可继续下载。" : `${stage} 失败：${tail.trim().slice(-500) || `退出码 ${code}`}`));
      });
    });
  }

  private async installSteps(): Promise<void> {
    const runtime = await this.resolveRuntime();
    if (this.runtimeResolver && !runtime) throw new Error(LOCAL_VOICE_RUNTIME_REQUIRED);
    // A re-deploy is not "installed" until it finishes again.
    await rm(this.marker, { force: true });
    await mkdir(this.serviceDir, { recursive: true });
    for (const file of SERVICE_FILES) await copyFile(join(runtime?.source ?? this.source, file), join(this.serviceDir, file));
    const baseEnv = this.resolveEnv ? await this.resolveEnv().catch(() => runtime?.env ?? process.env) : runtime?.env ?? process.env;
    const env = {
      ...runtime?.env,
      ...baseEnv,
      UV_CACHE_DIR: join(this.root, "uv-cache"),
      UV_PYTHON_INSTALL_DIR: join(this.root, "python"),
      UV_MANAGED_PYTHON: "1",
      HF_HOME: this.modelCache,
      HF_HUB_DISABLE_TELEMETRY: "1",
      ...(runtime && { UV_PROJECT_ENVIRONMENT: runtime.venv }),
    };
    const uv = runtime?.uv ?? this.uv;
    const venv = runtime?.venv ?? join(this.root, ".venv");
    const python = runtime ? join(venv, "bin", "python") : this.python;
    if (runtime) await mkdir(join(venv, ".."), { recursive: true });
    await this.run(uv, ["python", "install", PYTHON_VERSION], "python", env);
    await this.run(uv, ["venv", "--python", PYTHON_VERSION, "--managed-python", venv], "python", env);
    await this.run(uv, ["pip", "install", "--python", python, "-r", join(this.serviceDir, "requirements.txt")], "dependencies", env);
    await this.run(python, [join(this.serviceDir, "download_models.py")], "models", env);
    this.checkCancelled();
    await writeFile(this.marker, JSON.stringify({ version: 1, python: PYTHON_VERSION, installedAt: new Date().toISOString(),
      ...(runtime && { requirementsHash: runtime.requirementsHash, venv }),
    }), "utf8");
    await this.start();
  }

  /** One start at a time: initialize(), a mode switch and a restart may ask together. */
  start(): Promise<void> {
    this.startTask ??= this.startOnce().finally(() => { this.startTask = undefined; });
    return this.startTask;
  }

  private async startOnce(): Promise<void> {
    await this.ready;
    if (this.disposed) return;
    if (!supportsManagedMlx()) throw new Error(MLX_UNAVAILABLE);
    if (this.mode !== "managed") throw new Error("请先选择 ELO 部署模式。");
    await this.stopping;
    const runtime = await this.resolveRuntime();
    if (this.runtimeResolver && !runtime) throw new Error(LOCAL_VOICE_RUNTIME_REQUIRED);
    if (!await this.installed(runtime)) throw new Error("请先部署 Qwen 本地语音服务。");
    if (this.service && this.service.exitCode === null && this.service.signalCode === null) return;
    const port = this.managedPort;
    const endpoint = qwenEndpoint(port);
    if (await responseKind(port) === "managed") await this.reapOrphan(port);
    const occupied = await responseKind(port);
    if (occupied !== "none") {
      this.phase = "error";
      this.detail = `端口 ${port} 已被已有服务占用。请停止已有服务、修改端口后重试，或切换为连接已有服务。`;
      return;
    }
    this.phase = "starting";
    this.detail = "正在启动 Qwen 本地语音服务…";
    if (runtime) {
      // Reuse the installed venv and models with the currently verified service source.
      for (const file of SERVICE_FILES) await copyFile(join(runtime.source, file), join(this.serviceDir, file));
    }
    if (this.disposed) return;
    // MOSHI_PARENT_PID: the server exits by itself if this app dies without stopping it.
    const env = { ...(runtime?.env ?? process.env), HF_HOME: this.modelCache, HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", MOSHI_QWEN_PORT: String(port), MOSHI_PARENT_PID: String(process.pid), MOSHI_QWEN_TOKEN: this.accessToken };
    const python = runtime ? join(runtime.venv, "bin", "python") : this.python;
    const child = this.spawnProcess(python, [join(this.serviceDir, "base_live_server.py")], { cwd: this.serviceDir, env, stdio: ["ignore", "pipe", "pipe"] });
    this.runtimeResolver?.trackRuntimeProcess(child);
    this.service = child;
    if (child.pid) void writeFile(this.pidPath, String(child.pid)).catch(() => undefined);
    const log = async (data: Buffer): Promise<void> => { await appendFile(this.logPath, data).catch(() => undefined); };
    child.stdout?.on("data", (data: Buffer) => { void log(data); });
    child.stderr?.on("data", (data: Buffer) => { void log(data); });
    child.on("error", (error) => {
      if (this.service !== child) return;
      this.service = undefined;
      this.phase = "error";
      this.detail = `无法启动 Qwen 本地语音服务：${error.message}`;
    });
    child.once("exit", () => {
      void rm(this.pidPath, { force: true }).catch(() => undefined);
      if (this.service !== child) return;
      this.service = undefined;
      if (this.mode === "managed" && this.phase !== "idle") {
        this.phase = "error";
        this.detail = `语音服务已退出，请查看日志：${this.logPath}`;
      }
    });
    for (let i = 0; i < 40 && this.service === child; i++) {
      const kind = await responseKind(port);
      if (this.service !== child) return;
      if (kind === "managed") {
        this.detail = "正在加载 Qwen 音色…";
        try {
          const response = await fetch(`${endpoint}/api/prepare`, {
            method: "POST", headers: { "Content-Type": "application/json", "X-Moshi-Token": this.accessToken },
            body: JSON.stringify({ target: "vivian" }), signal: AbortSignal.timeout(120_000),
          });
          if (!response.ok) throw new Error((await response.text()).slice(0, 500));
        } catch (error) {
          this.phase = "error";
          this.detail = `Qwen 模型加载失败：${error instanceof Error ? error.message : "未知错误"}`;
          return;
        }
        this.phase = "ready";
        this.detail = "Qwen 本地语音服务已就绪。";
        return;
      }
      if (child.exitCode !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    if (this.service === child) {
      this.phase = "error";
      this.detail = `语音服务启动失败，请查看日志：${this.logPath}`;
    }
  }

  /** A request can arrive while the previous idle child is still exiting. */
  async ensureForVoice(): Promise<void> {
    await this.ready;
    if (this.mode !== "managed") return;
    if (this.disposed) throw new Error("Qwen runtime disposed");
    if (this.service && this.phase === "ready") return;
    await this.start();
    if (!this.service || this.phase !== "ready") throw new Error(this.detail || "Qwen runtime unavailable");
  }

  stopIdle(): void {
    if (this.mode === "managed" && !this.installTask && !this.startTask && this.service) this.stop();
  }

  stop(): void {
    this.phase = "idle";
    this.detail = "";
    const child = this.service;
    this.service = undefined;
    if (child && child.exitCode === null && child.signalCode === null) {
      this.stopping = new Promise<void>((resolve) => {
        const timeout = setTimeout(resolve, 15_000);
        timeout.unref();
        child.once("exit", () => { clearTimeout(timeout); resolve(); });
      }).finally(() => { this.stopping = undefined; });
      child.kill("SIGTERM");
    }
  }

  async restart(): Promise<ManagedQwenStatus> {
    await this.ready;
    if (!supportsManagedMlx()) return this.managedUnavailable();
    if (this.installTask) throw new Error("请等待部署完成或先暂停部署。");
    if (this.mode === "managed" && this.runtimeResolver && !await this.resolveRuntime()) return this.status();
    this.stop();
    await this.start();
    return this.status();
  }

  async initialize(): Promise<void> {
    await this.ready;
    if (supportsManagedMlx() && this.mode === "managed" && await this.installed(await this.resolveRuntime())) await this.start();
  }

  dispose(): void {
    this.disposed = true;
    this.cancelInstall();
    this.stop();
  }
}
