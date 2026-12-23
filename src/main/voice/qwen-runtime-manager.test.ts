import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { QwenRuntimeManager, voiceRuntimeExecutable, voiceVenvPython } from "./qwen-runtime-manager";
import { VoiceRuntimeResolver } from "./runtime-resolver";

describe("QwenRuntimeManager", () => {
  let directory: string;
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  const archDescriptor = Object.getOwnPropertyDescriptor(process, "arch")!;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "moshi-qwen-runtime-"));
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("not running")));
    Object.defineProperty(process, "platform", { value: "darwin" });
    Object.defineProperty(process, "arch", { value: "arm64" });
  });
  afterEach(async () => {
    Object.defineProperty(process, "platform", platformDescriptor);
    Object.defineProperty(process, "arch", archDescriptor);
    vi.unstubAllGlobals();
    await rm(directory, { recursive: true, force: true });
  });

  it.each([["linux", "arm64"], ["win32", "x64"], ["darwin", "x64"]] as const)("keeps external Qwen usable on %s/%s", async (platform, arch) => {
    Object.defineProperty(process, "platform", { value: platform });
    Object.defineProperty(process, "arch", { value: arch });
    const runtime = join(directory, "qwen-voice");
    await mkdir(runtime);
    await writeFile(join(runtime, "config.json"), JSON.stringify({ mode: "managed" }));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (
      String(url).endsWith("/api/voices") ? Response.json({ voices: [] }) : Response.json({ service: "external" })
    )));
    const spawnProcess = vi.fn();
    const manager = new QwenRuntimeManager(directory, "source", "uv", spawnProcess);
    await manager.initialize();
    expect(manager.currentMode).toBe("external");
    expect(await manager.status()).toMatchObject({ mode: "external", available: true, installed: false, detail: expect.stringContaining("Apple Silicon") });
    for (const attempt of [() => manager.selectMode("managed"), () => manager.install(), () => manager.restart()]) {
      await expect(attempt()).resolves.toMatchObject({ mode: "external", available: true, phase: "error", detail: expect.stringContaining("Apple Silicon") });
    }
    expect(spawnProcess).not.toHaveBeenCalled();
    manager.dispose();
  });

  it("resolves Windows executable and venv names alongside POSIX ones", () => {
    expect(voiceRuntimeExecutable("uv", "win32")).toBe("uv.exe");
    expect(voiceRuntimeExecutable(String.raw`C:\Tools\uv.EXE`, "win32")).toBe(String.raw`C:\Tools\uv.EXE`);
    expect(voiceRuntimeExecutable("livekit-server", "win32")).toBe("livekit-server.exe");
    expect(voiceRuntimeExecutable("livekit-server", "linux")).toBe("livekit-server");
    expect(voiceVenvPython(String.raw`C:\Voice`, "win32")).toBe(String.raw`C:\Voice\.venv\Scripts\python.exe`);
    expect(voiceVenvPython(directory, "linux")).toBe(join(directory, ".venv", "bin", "python"));
  });

  it("persists the chosen mode without trying to start an uninstalled service", async () => {
    const manager = new QwenRuntimeManager(directory, join(directory, "source"), join(directory, "uv"));
    const managed = await manager.selectMode("managed");
    expect(managed).toMatchObject({ mode: "managed", installed: false, running: false });
    expect(JSON.parse(await readFile(join(directory, "qwen-voice", "config.json"), "utf8"))).toEqual({ mode: "managed", externalPort: 8768, managedPort: 8768 });
    manager.dispose();
    const reloaded = new QwenRuntimeManager(directory, join(directory, "source"), join(directory, "uv"));
    expect((await reloaded.status()).mode).toBe("managed");
    reloaded.dispose();
  });

  it("returns needs_download for managed mode when bundled resources were removed", async () => {
    const resolver = new VoiceRuntimeResolver({ dataDirectory: directory, resourcesPath: join(directory, "missing"), env: {} });
    const spawnProcess = vi.fn();
    const manager = new QwenRuntimeManager(directory, "missing", "missing", spawnProcess, undefined, resolver);
    try {
      await expect(manager.selectMode("managed")).resolves.toMatchObject({ runtimeState: "needs_download", installed: false });
      await expect(manager.restart()).resolves.toMatchObject({ runtimeState: "needs_download", running: false });
      await expect(manager.initialize()).resolves.toBeUndefined();
      expect(spawnProcess).not.toHaveBeenCalled();
    } finally { manager.dispose(); }
  });

  it("keeps the access token in the profile, readable by this user only, so a left-over server still answers", async () => {
    const first = new QwenRuntimeManager(directory, join(directory, "source"), join(directory, "uv"));
    expect(first.accessToken).toMatch(/^[0-9a-f]{64}$/u);
    const file = join(directory, "qwen-voice", "access-token");
    if (platformDescriptor.value !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    first.dispose();
    const again = new QwenRuntimeManager(directory, join(directory, "source"), join(directory, "uv"));
    expect(again.accessToken).toBe(first.accessToken);
    again.dispose();
    await writeFile(file, "tampered");
    const fresh = new QwenRuntimeManager(directory, join(directory, "source"), join(directory, "uv"));
    expect(fresh.accessToken).toMatch(/^[0-9a-f]{64}$/u);
    expect(fresh.accessToken).not.toBe(first.accessToken);
    fresh.dispose();
  });

  it("caches idle model size scans briefly and refreshes after the interval", async () => {
    const manager = new QwenRuntimeManager(directory, join(directory, "source"), join(directory, "uv"));
    const models = join(directory, "qwen-voice", "hf-cache", "hub");
    await mkdir(models, { recursive: true });
    const file = join(models, "weights.bin");
    await writeFile(file, "first");
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      expect((await manager.status()).downloadedBytes).toBe(5);
      await writeFile(file, "more weight bytes");
      expect((await manager.status()).downloadedBytes).toBe(5);
      clock.mockReturnValue(1_060_000);
      expect((await manager.status()).downloadedBytes).toBe(17);
    } finally { clock.mockRestore(); manager.dispose(); }
  });

  it("reports an interrupted install as retryable without marking it installed", async () => {
    const manager = new QwenRuntimeManager(directory, join(directory, "missing-source"), join(directory, "uv"));
    await manager.install();
    await vi.waitFor(async () => expect((await manager.status()).installing).toBe(false));
    expect(await manager.status()).toMatchObject({ mode: "managed", installed: false, phase: "error" });
    manager.dispose();
  });

  describe("process handling", () => {
    class FakeChild extends EventEmitter {
      stdout = new PassThrough();
      stderr = new PassThrough();
      exitCode: number | null = null;
      signalCode: NodeJS.Signals | null = null;
      constructor(readonly pid: number) { super(); }
      kill(signal: NodeJS.Signals = "SIGTERM"): boolean { this.signalCode = signal; this.emit("exit", null, signal); this.emit("close", null, signal); return true; }
    }
    const root = (): string => join(directory, "qwen-voice");

    async function installedLayout(): Promise<void> {
      await mkdir(join(root(), ".venv", "bin"), { recursive: true });
      await writeFile(join(root(), ".venv", "bin", "python"), "");
      await mkdir(join(root(), "service"), { recursive: true });
      await writeFile(join(root(), "service", "base_live_server.py"), "");
      for (const model of ["CustomVoice", "Base"]) await mkdir(join(root(), "hf-cache", "hub", `models--mlx-community--Qwen3-TTS-12Hz-1.7B-${model}-4bit`), { recursive: true });
      await writeFile(join(root(), "installed.json"), "{}");
      await writeFile(join(root(), "config.json"), JSON.stringify({ mode: "managed" }));
    }

    function harness(options: { orphan?: boolean; psOutput?: string } = {}) {
      let serving = !!options.orphan;
      let pid = 500;
      const spawned: { command: string; args: readonly string[]; env?: NodeJS.ProcessEnv; child: FakeChild }[] = [];
      const spawnProcess = vi.fn((command: string, args: readonly string[], spawnOptions: { env?: NodeJS.ProcessEnv }) => {
        const child = new FakeChild(++pid);
        spawned.push({ command, args, env: spawnOptions.env, child });
        if (command === "/bin/ps") queueMicrotask(() => { child.stdout.write(options.psOutput ?? ""); child.emit("close", 0); });
        else if (args[0]?.endsWith("base_live_server.py")) {
          child.once("exit", () => { serving = false; });
          queueMicrotask(() => { serving = true; });
        }
        // Install commands fail at once: enough to see how many ran.
        else queueMicrotask(() => { child.exitCode = 1; child.emit("close", 1); });
        return child;
      });
      vi.stubGlobal("fetch", vi.fn(async (url: string) => {
        if (!serving) throw new Error("refused");
        if (url.endsWith("/api/prepare")) return new Response("{}");
        return new Response('{"service": "moshi-qwen-voice", "status": "ready"}');
      }));
      const kill = vi.spyOn(process, "kill").mockImplementation(((target: number) => { if (target === 4242) serving = false; return true; }) as typeof process.kill);
      const manager = new QwenRuntimeManager(directory, join(directory, "source"), join(directory, "uv"), spawnProcess as unknown as typeof import("node:child_process").spawn);
      return { manager, spawned, kill };
    }

    it("stops only a managed idle child and joins a single cold restart on demand", async () => {
      await installedLayout();
      const { manager, spawned, kill } = harness();
      try {
        await manager.ensureForVoice();
        manager.stopIdle();
        expect(spawned[0].child.signalCode).toBe("SIGTERM");
        expect(await manager.status()).toMatchObject({ running: false, phase: "idle" });
        await Promise.all([manager.ensureForVoice(), manager.ensureForVoice()]);
        expect(spawned).toHaveLength(2);
        expect(await manager.status()).toMatchObject({ running: true, phase: "ready" });
        await manager.selectMode("external");
        await manager.ensureForVoice();
        manager.stopIdle();
        expect(spawned).toHaveLength(2);
      } finally { kill.mockRestore(); manager.dispose(); }
    });

    it("starts one server when several callers ask at once, and tells it which app to outlive", async () => {
      await installedLayout();
      const { manager, spawned, kill } = harness();
      // A second caller joins the start in progress instead of racing it to the port.
      const first = manager.start();
      expect(manager.start()).toBe(first);
      await Promise.all([first, manager.restart()]);
      const servers = spawned.filter((item) => item.args[0]?.endsWith("base_live_server.py"));
      expect(servers).toHaveLength(1);
      expect(servers[0].env?.MOSHI_PARENT_PID).toBe(String(process.pid));
      // The server is told a token only this app knows, and the warm-up carries it.
      expect(servers[0].env?.MOSHI_QWEN_TOKEN).toMatch(/^[0-9a-f]{64}$/u);
      expect(servers[0].env?.MOSHI_QWEN_TOKEN).toBe(manager.accessToken);
      const prepare = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith("/api/prepare"));
      expect((prepare?.[1]?.headers as Record<string, string>)["X-Moshi-Token"]).toBe(manager.accessToken);
      expect((await manager.status()).phase).toBe("ready");
      kill.mockRestore();
      manager.dispose();
    });

    it("stops a server it left behind in a crashed run instead of calling the port taken", async () => {
      await installedLayout();
      await writeFile(join(root(), "service.pid"), "4242");
      const { manager, spawned, kill } = harness({ orphan: true, psOutput: `${join(root(), ".venv/bin/python")} ${join(root(), "service", "base_live_server.py")}\n` });
      await manager.start();
      expect(kill).toHaveBeenCalledWith(4242, "SIGTERM");
      expect(spawned.filter((item) => item.args[0]?.endsWith("base_live_server.py"))).toHaveLength(1);
      expect((await manager.status()).phase).toBe("ready");
      kill.mockRestore();
      manager.dispose();
    });

    it("leaves a server it can't prove is its own, and says the port is taken", async () => {
      await installedLayout();
      await writeFile(join(root(), "service.pid"), "4242");
      const { manager, spawned, kill } = harness({ orphan: true, psOutput: "/usr/bin/something-else\n" });
      await manager.start();
      expect(kill).not.toHaveBeenCalled();
      expect(spawned.filter((item) => item.args[0]?.endsWith("base_live_server.py"))).toHaveLength(0);
      expect((await manager.status()).detail).toContain("8768");
      kill.mockRestore();
      manager.dispose();
    });

    it("installs once when deploy is clicked twice, and a re-deploy is not installed until it finishes", async () => {
      await installedLayout();
      const { manager, spawned, kill } = harness();
      await mkdir(join(directory, "source"), { recursive: true });
      for (const file of ["base_live_server.py", "base_live_worker.py", "live_control.py", "ollama_reply_worker.py", "sentence_buffer.py", "download_models.py", "requirements.txt"]) await writeFile(join(directory, "source", file), "");
      await Promise.all([manager.install(), manager.install()]);
      await vi.waitFor(async () => expect((await manager.status()).installing).toBe(false));
      expect(spawned.filter((item) => item.args[0] === "python" && item.args[1] === "install")).toHaveLength(1);
      // This re-deploy fails at its first command; the old marker must not survive it.
      expect((await manager.status()).installed).toBe(false);
      kill.mockRestore();
      manager.dispose();
    });

    it("persists separate external and managed ports and starts managed Qwen on the configured port", async () => {
      await installedLayout();
      const { manager, spawned, kill } = harness();
      const updatedExternal = await manager.setPort("external", 8801);
      expect(updatedExternal.externalPort).toBe(8801);
      expect(updatedExternal.managedPort).toBe(8768);
      const updatedManaged = await manager.setPort("managed", 8769);
      expect(updatedManaged.managedPort).toBe(8769);
      expect(updatedManaged.endpoint).toBe("http://127.0.0.1:8769");
      expect(manager.endpoint).toBe("http://127.0.0.1:8769");
      await expect(manager.setPort("managed", 80)).rejects.toThrow("1024");
      await manager.start();
      const server = spawned.find((item) => item.args[0]?.endsWith("base_live_server.py"));
      expect(server?.env?.MOSHI_QWEN_PORT).toBe("8769");
      const reloaded = new QwenRuntimeManager(directory, join(directory, "source"), join(directory, "uv"));
      const reloadedStatus = await reloaded.status();
      expect(reloadedStatus.externalPort).toBe(8801);
      expect(reloadedStatus.managedPort).toBe(8769);
      expect(reloaded.endpoint).toBe("http://127.0.0.1:8769");
      kill.mockRestore();
      manager.dispose();
      reloaded.dispose();
    });
  });
});
