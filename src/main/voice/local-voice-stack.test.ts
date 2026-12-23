import type { ChildProcess, SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OLLAMA_DISCUSSION_MODEL } from "../../shared/voice";
import type { LiveKitConnection } from "./livekit-token";
import { LocalVoiceStackManager, SUPERVISOR } from "./local-voice-stack";
import { QwenRuntimeManager } from "./qwen-runtime-manager";
import { VoiceRuntimeResolver } from "./runtime-resolver";

type Call = { command: string; args: string[]; options: SpawnOptions; child: FakeChild; supervised: boolean };

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  pid: number;
  constructor(pid: number) { super(); this.pid = pid; }
  kill(signal: NodeJS.Signals = "SIGTERM"): boolean { this.finish(null, signal); return true; }
  finish(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code; this.signalCode = signal;
    this.emit("exit", code, signal); this.emit("close", code, signal);
  }
}

let directory = "";
let source = "";
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const arch = Object.getOwnPropertyDescriptor(process, "arch")!;

beforeEach(async () => {
  for (const key of ["LIVEKIT_URL", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET", "LIVEKIT_KEYS", "LIVEKIT_CONFIG", "MOSHI_WHISPER_MODEL", "MOSHI_WHISPER_REVISION"]) {
    vi.stubEnv(key, undefined);
  }
  directory = await mkdtemp(join(tmpdir(), "moshi-voice-stack-"));
  source = join(directory, "source");
  await mkdir(source);
  for (const file of ["agent.py", "speaker_filter.py", "prepare_native.py", "download_models.py", "pyproject.toml", "livekit.local.yaml"]) await writeFile(join(source, file), file);
  await writeFile(join(source, "uv.lock"), "lock-v1");
  Object.defineProperty(process, "platform", { value: "darwin" });
  Object.defineProperty(process, "arch", { value: "arm64" });
});
afterEach(async () => {
  Object.defineProperty(process, "platform", platform);
  Object.defineProperty(process, "arch", arch);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(directory, { recursive: true, force: true });
});

interface Setup {
  idleTimeoutMs?: number;
  hasActiveCall?: () => Promise<boolean>;
  externalOllama?: boolean;
  livekitTaken?: boolean;
  archive?: Buffer;
  failCommand?: string;
  holdCommand?: string;
  qwenMode?: "external" | "managed";
  runtimeResolver?: VoiceRuntimeResolver;
}

function setup(options: Setup = {}) {
  const root = join(directory, "data", "local-voice-stack");
  const calls: Call[] = [];
  const models = new Set<string>();
  const killed: [number, NodeJS.Signals][] = [];
  let pid = 1000;
  let livekitUp = !!options.livekitTaken;
  let managedOllamaUp = false;
  const qwen = {
    accessToken: "qwen-token",
    ensureForVoice: vi.fn(async () => undefined),
    stopIdle: vi.fn(),
    installed: false,
    currentMode: options.qwenMode ?? "managed",
    installAndWait: vi.fn(async () => { qwen.installed = true; }),
    cancelInstall: vi.fn(),
    status: async () => ({ installed: qwen.installed }),
  };
  const spawn = vi.fn((shell: string, shellArgs: string[], spawnOptions: SpawnOptions): ChildProcess => {
    const child = new FakeChild(++pid);
    // A supervised service: record the program it runs.
    const supervised = shell === "/bin/sh" && shellArgs[0] === "-c" && shellArgs[1] === SUPERVISOR;
    const command = supervised ? shellArgs[3] : shell;
    const args = supervised ? shellArgs.slice(4) : shellArgs;
    calls.push({ command, args, options: spawnOptions, child, supervised });
    const name = [command.split(/[/\\]/u).at(-1), ...args].join(" ");
    queueMicrotask(async () => {
      if (options.holdCommand && name.includes(options.holdCommand)) return;
      if (options.failCommand && name.includes(options.failCommand)) { child.stderr.write("boom\n"); child.finish(1); return; }
      if (command.endsWith("livekit-server")) {
        livekitUp = true;
        child.once("exit", () => { livekitUp = false; });
        return;
      }
      if (args[0] === "serve") { managedOllamaUp = true; return; }
      if (args[0] === "agent.py" && args[1] === "start") { child.stderr.write("INFO registered worker {\"id\": \"AW_1\"}\n"); return; }
      if (command === "/bin/ps") { child.stdout.write(args.at(-1) === "4242" ? `${join(root, ".venv/bin/python")} agent.py start\n` : "/Applications/Other.app/Contents/MacOS/Other\n"); child.finish(0); return; }
      if (args[0] === "sync") {
        const bin = join(spawnOptions.env?.UV_PROJECT_ENVIRONMENT ?? join(root, ".venv"), "bin");
        await mkdir(bin, { recursive: true });
        await writeFile(join(bin, "python"), "");
      }
      if (args[0] === "download_models.py") await mkdir(join(root, "hf-cache", "hub", "models--mlx-community--whisper-large-v3-turbo"), { recursive: true });
      if (command === "/usr/bin/tar") await writeFile(join(root, "ollama", "ollama"), "");
      child.stdout.write(`${name} ok\n`);
      child.finish(0);
    });
    return child as unknown as ChildProcess;
  });
  const archive = options.archive ?? Buffer.from("ollama archive");
  const fetch = vi.fn(async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const href = String(url);
    const ollamaUp = options.externalOllama || managedOllamaUp;
    if (href.endsWith("/api/version")) return ollamaUp ? new Response("{}") : Promise.reject(new Error("refused"));
    if (href.endsWith("/api/tags")) return ollamaUp ? Response.json({ models: [...models].map((name) => ({ name })) }) : Promise.reject(new Error("refused"));
    if (href.endsWith("/api/pull")) {
      const body = JSON.parse(String(init?.body)) as { model: string };
      models.add(body.model);
      return new Response(`${JSON.stringify({ status: "pulling", completed: 1, total: 2 })}\n${JSON.stringify({ status: "success" })}\n`);
    }
    if (href.endsWith("ollama-darwin.tgz")) return new Response(new Uint8Array(archive));
    return Promise.reject(new Error(`unexpected ${href}`));
  });
  const probe = vi.fn(async (_connection: LiveKitConnection) => livekitUp && !options.livekitTaken);
  const manager = new LocalVoiceStackManager({
    dataDirectory: join(directory, "data"), agentSource: source, uv: "/bundle/uv", livekitServer: "/bundle/livekit-server", agentName: "moshi-local-voice-test",
    runtimeResolver: options.runtimeResolver,
    idleTimeoutMs: options.idleTimeoutMs, hasActiveCall: options.hasActiveCall,
    qwen, spawn, fetch: fetch as unknown as typeof globalThis.fetch,
    probeLiveKit: probe,
    portOpen: async (port) => port === 7880 ? livekitUp : port === 11434 ? !!options.externalOllama || managedOllamaUp : false,
    killGroup: (target, signal) => {
      killed.push([target, signal]);
      const call = calls.find((item) => item.child.pid === target);
      if (call && signal === "SIGKILL") call.child.finish(null, "SIGKILL");
      if (call && signal === "SIGTERM" && !call.args.includes("serve")) call.child.finish(null, "SIGTERM");
    },
    ollamaRelease: { version: "test", url: "https://example.test/ollama-darwin.tgz", sha256: createHash("sha256").update(Buffer.from("ollama archive")).digest("hex"), bytes: 14 },
  });
  return { manager, calls, qwen, fetch, killed, models, root, probe };
}

async function finished(manager: LocalVoiceStackManager): Promise<Awaited<ReturnType<LocalVoiceStackManager["status"]>>> {
  for (let i = 0; i < 200; i++) {
    const status = await manager.status();
    if (!status.installing) return status;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("install did not finish");
}

const commandLine = (call: Call): string => [call.command.split(/[/\\]/u).at(-1), ...call.args].join(" ");

describe("external voice runtime paths", () => {
  const mirrors = {
    UV_PYTHON_INSTALL_MIRROR: "https://python.example.test",
    UV_INDEX_URL: "https://index.example.test/simple",
    HF_ENDPOINT: "https://models.example.test",
  };

  async function externalRuntime() {
    const base = join(directory, "external");
    const paths = {
      uv: join(base, "uv"),
      livekitServer: join(base, "livekit-server"),
      livekitVoice: join(base, "livekit-voice"),
      qwenVoice: join(base, "qwen-voice"),
    };
    await mkdir(paths.qwenVoice, { recursive: true });
    await cp(source, paths.livekitVoice, { recursive: true });
    await writeFile(join(paths.livekitVoice, "agent.py"), "external agent");
    for (const executable of [paths.uv, paths.livekitServer]) await writeFile(executable, "", { mode: 0o755 });
    for (const file of ["base_live_server.py", "base_live_worker.py", "live_control.py", "ollama_reply_worker.py", "sentence_buffer.py", "download_models.py", "requirements.txt"]) {
      await writeFile(join(paths.qwenVoice, file), `external ${file}`);
    }
    const resolver = new VoiceRuntimeResolver({ dataDirectory: join(directory, "data"), resourcesPath: base, customPaths: paths, env: mirrors });
    const lockHash = createHash("sha256").update("lock-v1").digest("hex");
    return { resolver, paths, lockHash };
  }

  it("deploys and starts the resolved LiveKit runtime with a lock-specific environment", async () => {
    const { resolver, paths, lockHash } = await externalRuntime();
    const { manager, calls, root } = setup({ runtimeResolver: resolver, externalOllama: true });
    try {
      await manager.install(false);
      expect(await finished(manager)).toMatchObject({ installed: true, error: false });
      const venv = resolver.venvPathForLockHash(lockHash);
      const uvCalls = calls.filter((call) => ["python", "sync"].includes(call.args[0]));
      expect(uvCalls.map((call) => call.command)).toEqual([paths.uv, paths.uv]);
      expect(uvCalls[1].options.env).toMatchObject({ ...mirrors, UV_PROJECT_ENVIRONMENT: venv });
      expect(await readFile(join(root, "agent", "agent.py"), "utf8")).toBe("external agent");
      await manager.ensureCall();
      expect(calls.find((call) => call.args[0] === "--config")?.command).toBe(paths.livekitServer);
      expect(calls.find((call) => call.args[0] === "agent.py")?.command).toBe(join(venv, "bin", "python"));
      await writeFile(join(paths.livekitVoice, "uv.lock"), "lock-v2");
      expect((await manager.status()).installed).toBe(false);
      await rm(paths.livekitServer);
      await expect(manager.ensureCall()).rejects.toThrow("请先安装本地语音运行时");
    } finally { manager.dispose(); }
  });

  it("deploys and starts Qwen using its own venv for the selected runtime lock", async () => {
    const { resolver, paths, lockHash } = await externalRuntime();
    const venv = resolver.venvPathForLockHash(lockHash, "qwenVoice");
    const root = resolver.dataRoots.qwenVoice;
    const calls: { command: string; args: string[]; env?: NodeJS.ProcessEnv }[] = [];
    let serving = false;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/api/prepare")) return new Response("{}");
      if (serving) return new Response('{"service": "moshi-qwen-voice"}');
      throw new Error("connection refused");
    }));
    const spawn = (command: string, args: string[], options: SpawnOptions): FakeChild => {
      const child = new FakeChild(3000 + calls.length);
      calls.push({ command, args, env: options.env });
      if (args[0]?.endsWith("base_live_server.py")) {
        serving = true;
        child.once("exit", () => { serving = false; });
      } else {
        void Promise.resolve().then(async () => {
          if (args[0] === "venv") {
            await mkdir(join(venv, "bin"), { recursive: true });
            await writeFile(join(venv, "bin", "python"), "");
          }
          if (args[0]?.endsWith("download_models.py")) {
            for (const model of ["CustomVoice", "Base"]) {
              await mkdir(join(root, "hf-cache", "hub", `models--mlx-community--Qwen3-TTS-12Hz-1.7B-${model}-4bit`), { recursive: true });
            }
          }
          child.finish(0);
        }).catch((error) => child.emit("error", error));
      }
      return child;
    };
    const manager = new QwenRuntimeManager(join(directory, "data"), "missing-source", "missing-uv",
      spawn as unknown as typeof import("node:child_process").spawn, undefined, resolver);
    try {
      await manager.installAndWait();
      expect(await manager.status()).toMatchObject({ installed: true, running: true, phase: "ready" });
      expect(calls.slice(0, 3).map((call) => call.command)).toEqual([paths.uv, paths.uv, paths.uv]);
      expect(calls[0].env).toMatchObject({ ...mirrors, HF_HOME: join(root, "hf-cache"), UV_PROJECT_ENVIRONMENT: venv });
      expect(calls[1].args.at(-1)).toBe(venv);
      expect(calls.at(-1)?.command).toBe(join(venv, "bin", "python"));
      expect(await readFile(join(root, "service", "requirements.txt"), "utf8")).toBe("external requirements.txt");
      await writeFile(join(paths.livekitVoice, "uv.lock"), "lock-v2");
      expect((await manager.status()).installed).toBe(false);
      await rm(paths.uv);
      await expect(manager.installAndWait()).rejects.toThrow("请先安装本地语音运行时");
      expect(calls).toHaveLength(5);
    } finally { manager.dispose(); }
  });

  it("reuses legacy bundled venvs and model caches when the dependency files match", async () => {
    const { resolver, paths, lockHash } = await externalRuntime();
    const { manager, root } = setup({ runtimeResolver: resolver, externalOllama: true });
    const qwenRoot = resolver.dataRoots.qwenVoice;
    for (const directory of [root, qwenRoot]) {
      await mkdir(join(directory, ".venv", "bin"), { recursive: true });
      await writeFile(join(directory, ".venv", "bin", "python"), "");
    }
    await cp(paths.livekitVoice, join(root, "agent"), { recursive: true });
    await cp(paths.qwenVoice, join(qwenRoot, "service"), { recursive: true });
    await writeFile(join(root, "recognition.json"), JSON.stringify({ lock: lockHash }));
    await writeFile(join(root, "whisper.json"), JSON.stringify({ version: 2, model: "mlx-community/whisper-large-v3-turbo" }));
    await writeFile(join(qwenRoot, "installed.json"), JSON.stringify({ version: 1 }));
    await mkdir(join(root, "hf-cache", "hub", "models--mlx-community--whisper-large-v3-turbo"), { recursive: true });
    for (const model of ["CustomVoice", "Base"]) {
      await mkdir(join(qwenRoot, "hf-cache", "hub", `models--mlx-community--Qwen3-TTS-12Hz-1.7B-${model}-4bit`), { recursive: true });
    }
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("connection refused")));
    const qwen = new QwenRuntimeManager(join(directory, "data"), "missing-source", "missing-uv", vi.fn(), undefined, resolver);
    try {
      expect(await manager.status()).toMatchObject({ installed: true });
      expect(await qwen.status()).toMatchObject({ installed: true });
      await writeFile(join(paths.livekitVoice, "uv.lock"), "next lock");
      await writeFile(join(paths.qwenVoice, "requirements.txt"), "next requirements");
      expect(await manager.status()).toMatchObject({ installed: false });
      expect(await qwen.status()).toMatchObject({ installed: false });
    } finally { qwen.dispose(); manager.dispose(); }
  });

  it("reports the missing runtime before attempting a bundled command or Qwen install", async () => {
    const resolver = new VoiceRuntimeResolver({ dataDirectory: join(directory, "data"), resourcesPath: join(directory, "missing"), env: {} });
    const { manager, calls, qwen } = setup({ runtimeResolver: resolver });
    try {
      expect(await manager.status()).toMatchObject({ runtimeState: "needs_download", installed: false });
      await manager.install(false);
      expect(await finished(manager)).toMatchObject({ runtimeState: "needs_download", error: true, installed: false, detail: "请先安装本地语音运行时。" });
      expect(calls).toHaveLength(0);
      expect(qwen.installAndWait).not.toHaveBeenCalled();
    } finally { manager.dispose(); }
  });
});

describe("local voice deploy", () => {
  it.each(["weights.npz", "weights.safetensors"])("requires a config and a %s file for a custom Whisper directory", async (weights) => {
    const { manager, root, calls } = setup({ externalOllama: true });
    await manager.install(false);
    expect((await finished(manager)).installed).toBe(true);
    calls.length = 0;

    const model = join(directory, "custom-whisper");
    vi.stubEnv("MOSHI_WHISPER_MODEL", model);
    await mkdir(model);
    await writeFile(join(root, "whisper.json"), JSON.stringify({ version: 2, model }));
    const config = join(model, "config.json");
    await writeFile(config, "{}");
    const incomplete = await manager.status();
    expect(incomplete.installed).toBe(false);
    expect(incomplete.steps).toContainEqual(expect.objectContaining({ id: "whisper", state: "pending" }));
    await expect(manager.ensureCall()).rejects.toThrow("请先部署本地语音");
    expect(calls).toHaveLength(0);

    const weightsPath = join(model, weights);
    await mkdir(weightsPath);
    await expect(manager.status()).resolves.toMatchObject({ installed: false });
    await rm(weightsPath, { recursive: true });
    await writeFile(weightsPath, "fixture weights");
    const complete = await manager.status();
    expect(complete.installed).toBe(true);
    expect(complete.steps).toContainEqual(expect.objectContaining({ id: "whisper", state: "done" }));
    await rm(config);
    await expect(manager.status()).resolves.toMatchObject({ installed: false });
    manager.dispose();
  });

  it("sets up everything on a bare Mac with the bundled tools, in order, inside the profile's directory", async () => {
    const { manager, calls, qwen, models, root } = setup();
    expect((await manager.status()).steps.map((step) => [step.id, step.state, step.size])).toEqual([
      ["qwen", "pending", "约 5 GB"], ["recognition", "pending", "约 1.4 GB"], ["whisper", "pending", "1.6 GB"], ["ollama", "pending", "181 MB"], ["model", "pending", "约 18 GB"],
    ]);
    // Nothing runs until the button.
    expect(calls).toHaveLength(0);
    await manager.install(true);
    const status = await finished(manager);
    expect(status.error).toBe(false);
    expect(status.installed).toBe(true);
    expect(status.steps.every((step) => step.state === "done")).toBe(true);
    expect(qwen.installAndWait).toHaveBeenCalledOnce();
    expect(calls.map(commandLine)).toEqual([
      "uv python install 3.10.20",
      "uv sync --frozen --no-dev --python 3.10.20 --managed-python",
      "python prepare_native.py",
      "python download_models.py",
      `tar -xzf ${join(root, "ollama-darwin.tgz")} -C ${join(root, "ollama")}`,
      "ollama serve",
    ]);
    const sync = calls[1].options.env!;
    expect(sync.UV_PROJECT_ENVIRONMENT).toBe(join(root, ".venv"));
    expect(sync.UV_PYTHON_INSTALL_DIR).toBe(join(root, "python"));
    expect(calls[3].options.env!.HF_HOME).toBe(join(root, "hf-cache"));
    const serve = calls[5];
    expect(serve.options.detached).toBe(true);
    expect(serve.supervised).toBe(true);
    // Install commands are ordinary children; only long-lived services are supervised.
    expect(calls.slice(0, 5).some((call) => call.supervised)).toBe(false);
    expect(serve.options.env!.OLLAMA_MODELS).toBe(join(root, "ollama-models"));
    expect(models.has(OLLAMA_DISCUSSION_MODEL)).toBe(true);
    // The checked archive is unpacked and then removed.
    expect(existsSync(join(root, "ollama-darwin.tgz"))).toBe(false);
    manager.dispose();
  });

  it("uses an Ollama that already runs, and leaves the model out when asked", async () => {
    const { manager, calls, fetch, models } = setup({ externalOllama: true });
    await manager.install(false);
    const status = await finished(manager);
    expect(status.ollama).toBe("external");
    expect(status.steps.find((step) => step.id === "model")?.state).toBe("skipped");
    expect(calls.map(commandLine)).not.toContain("ollama serve");
    expect(fetch.mock.calls.some(([url]) => String(url).endsWith("ollama-darwin.tgz"))).toBe(false);
    expect(models.size).toBe(0);
  });

  it("refuses an Ollama archive that does not match the published checksum", async () => {
    const { manager, root } = setup({ archive: Buffer.from("tampered") });
    await manager.install(false);
    const status = await finished(manager);
    expect(status.error).toBe(true);
    expect(status.steps.find((step) => step.id === "ollama")?.state).toBe("error");
    expect(status.detail).toContain("校验失败");
    expect(existsSync(join(root, "ollama-darwin.tgz.part"))).toBe(false);
    expect(existsSync(join(root, "ollama", "ollama"))).toBe(false);
  });

  it("pauses mid-step and picks up from the unfinished step on the next click", async () => {
    const first = setup({ holdCommand: "download_models.py" });
    await first.manager.install(false);
    for (let i = 0; i < 100 && !first.calls.some((call) => call.args[0] === "download_models.py"); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    first.manager.cancelInstall();
    first.calls.at(-1)!.child.finish(null, "SIGTERM");
    const paused = await finished(first.manager);
    expect(paused.error).toBe(true);
    expect(paused.detail).toContain("暂停");
    expect(paused.steps.map((step) => step.state)).toEqual(["done", "done", "error", "pending", "skipped"]);

    const again = setup();
    await again.manager.install(false);
    const done = await finished(again.manager);
    expect(done.installed).toBe(true);
    // Python and the recognition packages were not installed a second time.
    expect(again.calls.map(commandLine)[0]).toBe("python download_models.py");
  });

  it("says which command failed and keeps its output", async () => {
    const { manager, root } = setup({ failCommand: "sync" });
    await manager.install(false);
    const status = await finished(manager);
    expect(status.error).toBe(true);
    expect(status.detail).toContain("sync 失败");
    expect(status.detail).toContain("boom");
    expect(await readFile(join(root, "logs", "deploy.log"), "utf8")).toContain("boom");
  });

  it("asks for the recognition step again after an update changes the agent's packages", async () => {
    const { manager } = setup({ externalOllama: true });
    await manager.install(false);
    expect((await finished(manager)).installed).toBe(true);
    await writeFile(join(source, "uv.lock"), "lock-v2");
    const status = await manager.status();
    expect(status.installed).toBe(false);
    expect(status.steps.find((step) => step.id === "recognition")?.state).toBe("pending");
  });
});

describe.skipIf(process.platform === "win32")("service supervisor (real /bin/sh)", () => {
  async function supervise(program: string): Promise<{ child: ChildProcess; programPid: () => Promise<number> }> {
    const { spawn } = await import("node:child_process");
    const child = spawn("/bin/sh", ["-c", SUPERVISOR, "moshi-supervisor", "/bin/sh", "-c", program], { stdio: ["pipe", "pipe", "pipe"], detached: true, env: { ...process.env, MOSHI_SUPERVISOR_GRACE: "1" } });
    const programPid = async (): Promise<number> => {
      for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
        const pid = Number(chunk.toString().trim());
        if (Number.isInteger(pid) && pid > 1) return pid;
      }
      throw new Error("program did not start");
    };
    return { child, programPid };
  }
  const exited = (child: ChildProcess): Promise<number | null> => new Promise((resolve) => child.once("exit", (code) => resolve(code)));
  const running = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

  it("stops the program when the app's end of stdin closes, as it does when the app dies", async () => {
    const { child, programPid } = await supervise('echo "$$"; exec sleep 30');
    const pid = await programPid();
    const done = exited(child);
    child.stdin!.end();
    await done;
    for (let i = 0; i < 50 && running(pid); i++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(running(pid)).toBe(false);
  });

  it("kills a program that keeps running after SIGTERM, as LiveKit does while it drains", async () => {
    const { child, programPid } = await supervise('trap \'\' TERM; echo "$$"; exec sleep 30');
    const pid = await programPid();
    const done = exited(child);
    child.stdin!.end();
    await done;
    for (let i = 0; i < 100 && running(pid); i++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(running(pid)).toBe(false);
  }, 10_000);

  it("ends with the program's own status when it exits by itself", async () => {
    const { child } = await supervise("exit 7");
    expect(await exited(child)).toBe(7);
  });

  it("stops the program and itself on SIGTERM to the group", async () => {
    const { child, programPid } = await supervise('echo "$$"; exec sleep 30');
    const pid = await programPid();
    const done = exited(child);
    process.kill(-child.pid!, "SIGTERM");
    await done;
    for (let i = 0; i < 100 && running(pid); i++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(running(pid)).toBe(false);
  });
});

describe("local voice services", () => {
  it.each([["linux", "arm64"], ["win32", "x64"], ["darwin", "x64"]] as const)("uses external LiveKit on %s/%s without starting local MLX", async (platform, arch) => {
    Object.defineProperty(process, "platform", { value: platform });
    Object.defineProperty(process, "arch", { value: arch });
    const { manager, calls } = setup();
    await manager.initialize();
    await expect(manager.status()).resolves.toMatchObject({ installed: false, detail: expect.stringContaining("Apple Silicon") });
    await expect(manager.install()).resolves.toMatchObject({ installing: false, error: true });
    await expect(manager.ensureCall()).rejects.toThrow("Apple Silicon");
    vi.stubEnv("LIVEKIT_URL", "wss://voice.example.test");
    vi.stubEnv("LIVEKIT_API_KEY", "external-key");
    vi.stubEnv("LIVEKIT_API_SECRET", "external-secret");
    await expect(manager.ensureCall()).resolves.toMatchObject({ url: "wss://voice.example.test", apiKey: "external-key" });
    expect(calls).toHaveLength(0);
    manager.dispose();
  });

  async function deployed(options: Setup = {}) {
    const context = setup({ externalOllama: true, ...options });
    await context.manager.install(false);
    await finished(context.manager);
    context.calls.length = 0;
    return context;
  }

  it("keeps a joined call past the idle deadline and reclaims the agent, LiveKit and Qwen after leave", async () => {
    let joined = true;
    const { manager, calls, qwen, probe } = await deployed({ idleTimeoutMs: 100, hasActiveCall: async () => joined });
    probe.mockResolvedValue(true);
    const clock = vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const first = await manager.ensureCall();
      await clock.advanceTimersByTimeAsync(400);
      expect(calls.every((call) => call.child.signalCode === null)).toBe(true);
      joined = false;
      await clock.advanceTimersByTimeAsync(149);
      expect(qwen.stopIdle).not.toHaveBeenCalled();
      await clock.advanceTimersByTimeAsync(1);
      expect(qwen.stopIdle).toHaveBeenCalledOnce();
      expect(calls.map((call) => call.child.signalCode)).toEqual(["SIGTERM", "SIGTERM"]);
      expect((await manager.ensureCall()).apiKey).not.toBe(first.apiKey);
      expect(calls).toHaveLength(4);
      expect(qwen.ensureForVoice).toHaveBeenCalledTimes(2);
    } finally { manager.dispose(); }
  });

  it("waits for the final audition and ignores a late idle check while a new one is active", async () => {
    let finish!: (active: boolean) => void;
    const { manager, qwen, probe } = await deployed({ idleTimeoutMs: 100, hasActiveCall: () => new Promise((resolve) => { finish = resolve; }) });
    probe.mockResolvedValue(true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const first = manager.retainVoice();
      const second = manager.retainVoice();
      first();
      first();
      await vi.advanceTimersByTimeAsync(300);
      expect(qwen.stopIdle).not.toHaveBeenCalled();
      second();
      await vi.advanceTimersByTimeAsync(100);
      expect(qwen.stopIdle).toHaveBeenCalledOnce();
      await manager.ensureCall();
      await vi.advanceTimersByTimeAsync(100);
      const third = manager.retainVoice();
      finish(false);
      await vi.advanceTimersByTimeAsync(100);
      expect(qwen.stopIdle).toHaveBeenCalledOnce();
      third();
    } finally { manager.dispose(); }
  });

  it("requires a managed deployment or explicit external credentials", async () => {
    const bare = setup();
    await expect(bare.manager.ensureCall()).rejects.toThrow("请先部署本地语音");
    expect(bare.calls).toHaveLength(0);
    const external = await deployed({ qwenMode: "external" });
    await expect(external.manager.ensureCall()).rejects.toThrow("请先部署本地语音");
    expect(external.calls).toHaveLength(0);
  });

  it("starts LiveKit and the agent once, in their own process groups, and waits until the agent registers", async () => {
    const { manager, calls, root, probe } = await deployed();
    vi.stubEnv("LIVEKIT_CONFIG", "unrelated-config");
    vi.stubEnv("LIVEKIT_KEYS", "unrelated-keys");
    const [connection, concurrent] = await Promise.all([manager.ensureCall(), manager.ensureCall()]);
    expect(concurrent).toEqual(connection);
    expect(connection.apiKey).toMatch(/^moshi_[a-f0-9]{32}$/u);
    expect(connection.apiSecret).toMatch(/^[a-f0-9]{64}$/u);
    expect(probe).toHaveBeenCalledWith(connection);
    expect(calls.map(commandLine)).toEqual([`livekit-server --config ${join(root, "agent", "livekit.local.yaml")}`, "python agent.py start"]);
    expect(calls.every((call) => call.options.detached && call.supervised)).toBe(true);
    const env = calls[1].options.env!;
    expect(calls[0].options.env?.LIVEKIT_KEYS).toBe(`${connection.apiKey}: ${connection.apiSecret}`);
    expect(calls[0].options.env?.LIVEKIT_CONFIG).toBeUndefined();
    expect(env).toMatchObject({ MOSHI_LIVEKIT_AGENT_NAME: "moshi-local-voice-test", MOSHI_QWEN_TOKEN: "qwen-token", LIVEKIT_URL: connection.url, LIVEKIT_API_KEY: connection.apiKey, LIVEKIT_API_SECRET: connection.apiSecret, HF_HUB_OFFLINE: "1", HF_HOME: join(root, "hf-cache") });
    expect(env.LIVEKIT_KEYS).toBeUndefined();
    expect(env.HTTPS_PROXY).toBeUndefined();
    expect(env.MOSHI_SPEAKER_PROFILE).toBe(join(directory, "data", "local-voice", "speaker-data", "profile.json"));
    expect(env.MOSHI_SPEAKER_MODEL).toBe(join(directory, "data", "local-voice", "models", "wespeaker_zh_cnceleb_resnet34.onnx"));
    const status = await manager.status();
    expect(status).toMatchObject({ livekitRunning: true, agentRunning: true });
    probe.mockClear();
    expect(await manager.ensureCall()).toEqual(connection);
    expect(probe).toHaveBeenCalledExactlyOnceWith(connection);
    expect(calls).toHaveLength(2);
    manager.dispose();
  });

  it("stops an agent that did not register before the startup deadline and rolls back its new LiveKit", async () => {
    const { manager, calls, killed } = await deployed({ holdCommand: "agent.py start" });
    const original = setTimeout;
    const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((handler: Parameters<typeof setTimeout>[0], delay?: number) =>
      original(handler, delay === 120_000 ? 20 : delay)) as typeof setTimeout);
    try {
      await expect(manager.ensureCall()).rejects.toThrow("120 秒内就绪");
      const agent = calls.find((call) => call.args[0] === "agent.py")!.child;
      const livekit = calls.find((call) => call.command.endsWith("livekit-server"))!.child;
      expect(killed).toContainEqual([agent.pid, "SIGTERM"]);
      expect(killed).toContainEqual([livekit.pid, "SIGTERM"]);
      expect((await manager.status()).agentRunning).toBe(false);
      expect((await manager.status()).livekitRunning).toBe(false);
    } finally { timer.mockRestore(); manager.dispose(); }
  });

  it("keeps a healthy LiveKit running after an agent restart fails and reuses it on retry", async () => {
    const options: Setup = { externalOllama: true };
    const { manager, calls, killed } = setup(options);
    await manager.install(false);
    await finished(manager);
    calls.length = 0;
    try {
      const connection = await manager.ensureCall();
      const [livekit, agent] = calls;
      agent.child.finish(1);
      options.failCommand = "agent.py start";

      await expect(manager.ensureCall()).rejects.toThrow("语音识别服务已退出");
      await expect(manager.status()).resolves.toMatchObject({ livekitRunning: true, agentRunning: false });
      expect(killed).not.toContainEqual([livekit.child.pid, "SIGTERM"]);

      options.failCommand = undefined;
      await expect(manager.ensureCall()).resolves.toEqual(connection);
      expect(calls).toHaveLength(4);
      expect(calls.filter((call) => call.command.endsWith("livekit-server"))).toEqual([livekit]);
    } finally { manager.dispose(); }
  });

  it("does not reuse a listener on the managed port without explicit configuration", async () => {
    const { manager, calls, probe } = await deployed({ livekitTaken: true });
    await expect(manager.ensureCall()).rejects.toThrow("端口 7880 已被占用");
    expect(probe).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it("validates the configured local server before using its own agent", async () => {
    vi.stubEnv("LIVEKIT_URL", "ws://localhost:7880");
    vi.stubEnv("LIVEKIT_API_KEY", "fixture-key");
    vi.stubEnv("LIVEKIT_API_SECRET", "fixture-secret");
    const { manager, calls, probe } = setup({ livekitTaken: true });
    await expect(manager.ensureCall()).rejects.toThrow("无法使用提供的凭据验证");
    probe.mockResolvedValueOnce(true);
    const connection = await manager.ensureCall();
    expect(connection).toEqual({ url: "ws://localhost:7880", apiKey: "fixture-key", apiSecret: "fixture-secret" });
    expect(probe).toHaveBeenLastCalledWith(connection);
    expect(calls).toHaveLength(0);
  });

  it("stops an unhealthy managed listener and rotates credentials on the next start", async () => {
    const { manager, calls, probe } = await deployed();
    const first = await manager.ensureCall();
    probe.mockResolvedValueOnce(false);
    await expect(manager.ensureCall()).rejects.toThrow("未通过验证");
    expect(calls.every(({ child }) => child.signalCode === "SIGTERM")).toBe(true);
    const next = await manager.ensureCall();
    expect(next.apiKey).not.toBe(first.apiKey);
    expect(next.apiSecret).not.toBe(first.apiSecret);
    manager.dispose();
  });

  it("stops every service it started with its whole process group, and kills one that ignores SIGTERM", async () => {
    const { manager, calls, killed } = setup();
    await manager.install(true);
    await finished(manager);
    await manager.ensureCall();
    vi.useFakeTimers();
    manager.dispose();
    const pids = (name: string): number => calls.find((call) => commandLine(call).startsWith(name))!.child.pid;
    expect(killed).toEqual(expect.arrayContaining([[pids("python agent.py"), "SIGTERM"], [pids("livekit-server"), "SIGTERM"], [pids("ollama serve"), "SIGTERM"]]));
    // The fake Ollama ignores SIGTERM: five seconds later it is killed.
    vi.advanceTimersByTime(5_000);
    expect(killed).toContainEqual([pids("ollama serve"), "SIGKILL"]);
    expect(calls.filter((call) => call.options.detached).every((call) => call.child.exitCode !== null || call.child.signalCode !== null)).toBe(true);
  });

  it("at launch stops services a crashed run left behind, but only its own", async () => {
    const { manager, killed, root } = setup();
    await mkdir(join(root, "run"), { recursive: true });
    await writeFile(join(root, "run", "agent.pid"), "4242");
    // The pid in this file now belongs to another program.
    await writeFile(join(root, "run", "livekit.pid"), "5353");
    await manager.initialize();
    expect(killed).toEqual([[4242, "SIGTERM"]]);
    expect(existsSync(join(root, "run", "agent.pid"))).toBe(false);
    expect(existsSync(join(root, "run", "livekit.pid"))).toBe(false);
  });
});
