import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parsePluginManifest, type PluginManifest } from "../../shared/plugins/plugin-manifest";
import type { PluginSummary } from "../../shared/plugins/plugin-ipc";
import { PLUGIN_WORKER_COMMAND_TIMEOUT_MS, WORKER_METHODS, type PluginMcpCaller } from "../../shared/plugins/plugin-protocol";
import { LocalFileAccess } from "./plugin-file-access";
import { PluginService, withPluginMcpSignal, type PluginHostServices } from "./plugin-service";
import { PluginSupervisor } from "./plugin-supervisor";
import type { PluginWorkerHandle, PluginWorkerStopIntent, StartPluginWorkerOptions } from "./plugin-worker-process";

const manifest = (() => {
  const parsed = parsePluginManifest(JSON.parse(readFileSync(join(__dirname, "../../../plugins/knowledge/moshi-plugin.json"), "utf8")));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.manifest;
})();

class FakeWorker implements PluginWorkerHandle {
  readonly pid = workers.length + 1;
  private exits: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
  private exitCode?: number;
  private finishExit!: () => void;
  private readonly exited = new Promise<void>((resolve) => { this.finishExit = resolve; });
  get alive() { return this.exitCode === undefined; }
  holdExit = false;
  disposed = false;
  constructor(readonly options: StartPluginWorkerOptions, readonly answer: (method: string, params: any) => unknown) {}
  request = vi.fn(async (method: string, params: unknown, _timeoutMs: number, _label: string, _signal?: AbortSignal) => this.answer(method, params));
  dispose = vi.fn((_intent?: PluginWorkerStopIntent) => {
    this.disposed = true;
    if (!this.holdExit) this.crash(0);
    return this.exited;
  });
  kill(): void { this.crash(); }
  onExit(callback: (code: number | null, signal: NodeJS.Signals | null) => void): void {
    if (this.exitCode !== undefined) callback(this.exitCode, null);
    else this.exits.push(callback);
  }
  crash(code = 1): void {
    if (!this.alive) return;
    this.exitCode = code;
    this.finishExit();
    for (const callback of this.exits.splice(0)) callback(code, null);
  }
}

let directory: string;
let workers: FakeWorker[];
let startFailures: number;
let summaries: PluginSummary[];
let services: PluginHostServices;
let clock: number;

function service(options: { manifest?: PluginManifest; answer?: (method: string, params: any) => unknown; beforeReady?: (worker: FakeWorker) => Promise<void> } = {}) {
  const used = options.manifest ?? { ...manifest, idleShutdownMs: undefined };
  const log = vi.fn();
  const panelPost = vi.fn();
  const supervisor = new PluginSupervisor({ backoffMs: [5, 5, 5] });
  const scheduleFile = join(directory, "schedules.json");
  if (used.idleShutdownMs !== undefined) {
    // Keep the initial automatic collection in the future so tests choose when the worker wakes.
    writeFileSync(scheduleFile, JSON.stringify({
      "moshi.knowledge/collect": { since: new Date().toISOString(), nextRunAt: new Date(Date.now() + 86_400_000).toISOString(), runs: [] },
    }));
  }
  const created = new PluginService({
    discover: async () => [{ key: "moshi.knowledge", root: directory, manifest: used, entryPath: join(directory, "worker.mjs") }],
    stateFile: join(directory, "plugins.json"),
    stateDirectory: join(directory, "plugin-state"),
    dataDirectory: (value) => join(directory, "data", value.id),
    scheduleFile,
    services,
    supervisor,
    startWorker: async (startOptions) => {
      if (startFailures > 0) { startFailures -= 1; throw new Error("no ready"); }
      expect(workers.filter((worker) => worker.alive)).toHaveLength(0);
      const worker = new FakeWorker(startOptions, options.answer ?? ((method, params) => ({ method, params })));
      workers.push(worker);
      await options.beforeReady?.(worker);
      return worker;
    },
    onChange: (value) => { summaries = value; },
    onPanelPost: panelPost,
    now: () => clock,
    schedulerTickMs: 3_600_000,
    log,
  });
  running.push(created);
  return Object.assign(created, { testLog: log, testPanelPost: panelPost, testSupervisor: supervisor });
}
const running: PluginService[] = [];

/** Waits for a condition instead of a fixed time: under a loaded full test run the restart timers fire late. */
async function until(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "moshi-plugin-service-"));
  workers = [];
  startFailures = 0;
  summaries = [];
  clock = 1_000_000;
  services = {
    hosts: async () => [{ hostId: "h1", name: "host-a", kind: "ssh", connected: true }],
    fileAccess: async () => new LocalFileAccess(directory),
    agentSessions: async () => [],
    secrets: { get: vi.fn(async () => "s3cret"), set: vi.fn(async () => undefined), delete: vi.fn(async () => undefined) },
    complete: vi.fn(async () => "summary"),
    notify: vi.fn(),
    openExternal: vi.fn(async () => undefined),
  };
});

afterEach(async () => {
  for (const worker of workers) {
    worker.holdExit = false;
    if (worker.disposed) worker.crash(0);
  }
  await Promise.all(running.splice(0).map((plugins) => plugins.stop()));
  vi.useRealTimers();
  rmSync(directory, { recursive: true, force: true });
});

describe("plugin service", () => {
  const key = "moshi.knowledge";
  const onDemand = { ...manifest, idleShutdownMs: 100 };
  const allowIdleExit = (method: string) => method === WORKER_METHODS.canIdleExit ? { ok: true } : { done: true };

  it("keeps the on-demand worker cold, drains to idle without a crash, and still restarts on a real crash", async () => {
    vi.useFakeTimers();
    const plugins = service({ manifest: onDemand, answer: allowIdleExit });
    const exited = vi.spyOn(plugins.testSupervisor, "markExited");
    await plugins.start();
    await vi.advanceTimersByTimeAsync(200);
    expect(workers).toHaveLength(0);
    expect(plugins.list()[0]?.workerState).toBe("stopped");
    await plugins.invokeCommand(key, "collect.now");
    workers[0].holdExit = true;
    await vi.advanceTimersByTimeAsync(100);
    expect(plugins.list()[0]?.workerState).toBe("draining");
    expect(workers[0].dispose).toHaveBeenCalledWith("idle");
    workers[0].crash(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(plugins.list()[0]?.workerState).toBe("idle");
    expect(plugins.testLog).not.toHaveBeenCalled();
    expect(exited.mock.calls).toEqual([[key, { crashed: false }]]);
    expect(workers).toHaveLength(1);
    await plugins.invokeCommand(key, "collect.now");
    workers[1].crash();
    expect(plugins.list()[0]?.workerState).toBe("restarting");
    await vi.advanceTimersByTimeAsync(5);
    await plugins.ensureWorker(key);
    expect(workers).toHaveLength(3);
    expect(exited).toHaveBeenLastCalledWith(key, { crashed: true });
  });

  it("enforces the byte budget while waiting for a cold worker and releases it on completion", async () => {
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { release = resolve; });
    const plugins = service({ manifest: onDemand, answer: allowIdleExit, beforeReady: () => ready });
    await plugins.start();
    const args = { data: new Uint8Array(9 * 1024 * 1024) };
    const first = plugins.invokeCommand(key, "collect.now", args);
    try {
      await until(() => workers.length === 1);
      await expect(plugins.invokeCommand(key, "collect.now", args)).rejects.toMatchObject({ code: "rate_limited" });
      expect(workers[0]!.request).not.toHaveBeenCalled();
    } finally {
      release();
    }
    await expect(first).resolves.toEqual({ done: true });
    await expect(plugins.invokeCommand(key, "collect.now", args)).resolves.toEqual({ done: true });
  });

  it("releases cold-start capacity on cancellation without dispatching the abandoned call", async () => {
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { release = resolve; });
    const plugins = service({ manifest: onDemand, answer: allowIdleExit, beforeReady: () => ready });
    await plugins.start();
    const controller = new AbortController();
    const args = { data: new Uint8Array(9 * 1024 * 1024) };
    const first = plugins.callMcpTool(key, "kb_search", args, { scope: "local-full", label: "host" }, controller.signal);
    try {
      await until(() => workers.length === 1);
      controller.abort();
      await expect(first).rejects.toMatchObject({ code: "cancelled" });
    } finally {
      release();
    }
    await expect(plugins.invokeCommand(key, "collect.now", args)).resolves.toEqual({ done: true });
    expect(workers[0]!.request).toHaveBeenCalledOnce();
    expect(workers[0]!.request.mock.calls[0]![0]).toBe(WORKER_METHODS.invokeCommand);
  });

  it("drains acknowledged storage writes before releasing the worker during shutdown", async () => {
    const plugins = service({ manifest: onDemand, answer: allowIdleExit });
    await plugins.start();
    await plugins.invokeCommand(key, "collect.now");
    const calls = Array.from({ length: 8 }, (_, index) =>
      plugins.executeHostCall(key, "worker", "storage.set", { key: "cursor", value: index }, new AbortController().signal));
    await plugins.stop();
    expect(JSON.parse(readFileSync(join(directory, "plugin-state", key, "storage.json"), "utf8"))).toEqual({ cursor: 7 });
    expect((await Promise.all(calls)).every((result) => result.ok)).toBe(true);
  });

  it("releases decoded storage on idle exit and reloads persisted values for the next worker", async () => {
    vi.useFakeTimers();
    const plugins = service({ manifest: onDemand, answer: allowIdleExit });
    await plugins.start();
    await plugins.invokeCommand(key, "collect.now");
    const hostCall = (method: string, params: unknown) => plugins.executeHostCall(key, "worker", method, params, new AbortController().signal);
    expect(await hostCall("storage.set", { key: "cursor", value: 123 })).toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(onDemand.idleShutdownMs);
    expect(plugins.list()[0]?.workerState).toBe("idle");
    const file = join(directory, "plugin-state", key, "storage.json");
    const stored = JSON.parse(readFileSync(file, "utf8"));
    expect(stored).toEqual({ cursor: 123 });
    writeFileSync(file, JSON.stringify({ ...stored, migrated: true }));
    await plugins.invokeCommand(key, "collect.now");
    expect(await hostCall("storage.get", { key: "migrated" })).toEqual({ ok: true, value: true });
    expect(await hostCall("storage.get", { key: "cursor" })).toEqual({ ok: true, value: 123 });
  });

  it("honors the worker's retry delay and measures activity from panel calls", async () => {
    vi.useFakeTimers();
    let checks = 0;
    const plugins = service({
      manifest: onDemand,
      answer: (method) => method === WORKER_METHODS.canIdleExit && ++checks === 1 ? { ok: false, retryAfterMs: 20 } : allowIdleExit(method),
    });
    await plugins.start();
    await plugins.invokeCommand(key, "collect.now");
    const token = plugins.openPanel(key, "wiki", 7);
    clock += 60;
    await vi.advanceTimersByTimeAsync(60);
    await plugins.panelCall(token, "settings.get", {}, 0, 7);
    await vi.advanceTimersByTimeAsync(99);
    expect(checks).toBe(0);
    clock += 100;
    await vi.advanceTimersByTimeAsync(1);
    expect(checks).toBe(1);
    expect(plugins.list()[0]?.workerState).toBe("running");
    await vi.advanceTimersByTimeAsync(19);
    expect(checks).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(checks).toBe(2);
    const reopened = plugins.list()[0];
    expect(reopened?.workerState).toBe("idle");
    // The panel's token still works and can wake another worker.
    expect(await plugins.panelCall(token, "plugin.request", { name: "feed" }, 0, 7)).toMatchObject({ ok: true });
    expect(workers).toHaveLength(2);
  });

  it("ignores an idle approval superseded by an intervening command", async () => {
    vi.useFakeTimers();
    let approve!: (response: unknown) => void;
    const probe = new Promise((resolve) => { approve = resolve; });
    const plugins = service({ manifest: onDemand, answer: (method) => method === WORKER_METHODS.canIdleExit ? probe : { done: true } });
    await plugins.start();
    await plugins.invokeCommand(key, "collect.now");
    await vi.advanceTimersByTimeAsync(100);
    expect(workers[0].request).toHaveBeenLastCalledWith(WORKER_METHODS.canIdleExit, {}, 5_000, "idle check");
    await plugins.invokeCommand(key, "collect.now");
    approve({ ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(workers[0].dispose).not.toHaveBeenCalled();
    expect(plugins.list()[0]?.workerState).toBe("running");
  });

  it("queues a scheduler command through idle drain and applies its full timeout after ready", async () => {
    vi.useFakeTimers();
    const plugins = service({ manifest: onDemand, answer: allowIdleExit });
    await plugins.start();
    await plugins.scheduler.tick();
    await plugins.invokeCommand(key, "collect.now");
    workers[0].holdExit = true;
    await vi.advanceTimersByTimeAsync(100);
    const scheduled = plugins.scheduler.runNow(key, "collect");
    // Wait for the real claim rename before advancing the worker's simulated clock.
    await plugins.scheduler.tick();
    await vi.advanceTimersByTimeAsync(PLUGIN_WORKER_COMMAND_TIMEOUT_MS + 1);
    expect(plugins.scheduler.state(key, "collect")?.runs.at(-1)?.state).toBe("running");
    expect(workers).toHaveLength(1);
    workers[0].crash(0);
    await scheduled;
    expect(plugins.scheduler.state(key, "collect")?.runs.at(-1)?.state).toBe("succeeded");
    expect(workers[1]?.request).toHaveBeenCalledWith(
      WORKER_METHODS.invokeCommand, expect.objectContaining({ args: expect.objectContaining({ scheduleId: "collect" }) }),
      PLUGIN_WORKER_COMMAND_TIMEOUT_MS, "command collect.now", expect.any(AbortSignal),
    );
  });

  it.each(["disable", "reload", "appQuit"] as const)("rejects a call waiting through idle drain on %s", async (intent) => {
    vi.useFakeTimers();
    const plugins = service({ manifest: onDemand, answer: allowIdleExit });
    await plugins.start();
    await plugins.invokeCommand(key, "collect.now");
    workers[0].holdExit = true;
    await vi.advanceTimersByTimeAsync(100);
    const call = plugins.invokeCommand(key, "collect.now");
    const stopped = intent === "disable" ? plugins.setEnabled(key, false)
      : intent === "reload" ? plugins.resetWorker(key) : plugins.stop();
    await expect(call).rejects.toMatchObject({
      code: "unavailable",
      message: { disable: "插件已停用", reload: "插件后台程序正在重启", appQuit: "Moshi 正在退出" }[intent],
    });
    await expect(plugins.invokeCommand(key, "collect.now")).rejects.toMatchObject({ code: "unavailable" });
    expect(workers[0].dispose).toHaveBeenLastCalledWith(intent);
    expect(workers).toHaveLength(1);
    workers[0].crash(0);
    await stopped;
    expect(workers).toHaveLength(intent === "reload" ? 2 : 1);
  });

  it("starts the resident worker of an enabled bundled plugin and lists it", async () => {
    const plugins = service();
    await plugins.start();
    await until(() => summaries[0]?.workerState === "running");
    expect(workers).toHaveLength(1);
    expect(workers[0]!.options.dataDir).toBe(join(directory, "data", "knowledge"));
    expect(summaries[0]).toMatchObject({ key: "moshi.knowledge", enabled: true, workerState: "running", badge: 0 });
    expect(summaries[0]).toMatchObject({ name: "知识库", nameEn: "Knowledge base", descriptionEn: manifest.descriptionEn });
    expect(summaries[0]!.panels[0]).toMatchObject({ title: "知识库", titleEn: "Knowledge base" });
    expect(summaries[0]!.schedules[0]).toMatchObject({ title: "增量收集", titleEn: "Collect updates" });
    expect(summaries[0]!.settingValues).toMatchObject({ collectHosts: [], rawDiskCapGb: 20 });
    await plugins.stop();
    expect(workers[0]!.disposed).toBe(true);
  });

  it("runs host calls through the gate, strict params, the handler and the result check", async () => {
    const plugins = service();
    await plugins.start();
    const call = (method: string, params: unknown) => plugins.executeHostCall("moshi.knowledge", "worker", method, params, new AbortController().signal);
    expect(await call("hosts.list", {})).toEqual({ ok: true, value: [{ hostId: "h1", name: "host-a", kind: "ssh", connected: true }] });
    expect(await call("terminal.write", {})).toMatchObject({ ok: false, code: "unknown_method" });
    expect(await call("remote.readFile", { hostId: "h1" })).toMatchObject({ ok: false, code: "invalid_params" });
    expect(await call("remote.readFile", { hostId: "h1", path: "~/.ssh/id_rsa" })).toMatchObject({ ok: false, code: "capability_denied" });
    expect(await call("secrets.get", { key: "github" })).toEqual({ ok: true, value: "s3cret" });
    expect(services.secrets.get).toHaveBeenCalledWith("moshi.knowledge", "github");
    expect(await call("storage.set", { key: "cursor", value: { offset: 3 } })).toEqual({ ok: true, value: undefined });
    expect(await call("storage.get", { key: "cursor" })).toEqual({ ok: true, value: { offset: 3 } });
    expect(await call("storage.dataDir", {})).toEqual({ ok: true, value: join(directory, "data", "knowledge") });
    expect(await call("model.complete", { system: "s", prompt: "p", json: true })).toEqual({ ok: true, value: "summary" });
    expect(await call("notifications.show", { title: "收集完成" })).toEqual({ ok: true, value: undefined });
    expect(services.notify).toHaveBeenCalledWith("知识库：收集完成", undefined);
    // A host service that returns the wrong shape is caught by the result check.
    services.hosts = async () => [{ hostId: "h1", name: "host-a", kind: "ssh", connected: true, address: "10.0.0.1" }] as never;
    expect(await call("hosts.list", {})).toMatchObject({ ok: false, code: "action_failed" });
    // A panel cannot call worker methods.
    expect(await plugins.executeHostCall("moshi.knowledge", "panel", "secrets.get", { key: "x" }, new AbortController().signal)).toMatchObject({ ok: false, code: "not_permitted" });
  });

  it("refuses a capability the manifest does not declare", async () => {
    const reduced = { ...manifest, capabilities: manifest.capabilities.filter((capability) => capability.kind !== "secrets:own") };
    const plugins = service({ manifest: reduced });
    await plugins.start();
    await plugins.ensureWorker(key);
    const worker = workers[0].options;
    expect(await worker.executeHostCall("secrets.get", { key: "x" }, new AbortController().signal))
      .toMatchObject({ ok: false, code: "capability_denied" });
    expect(services.secrets.get).not.toHaveBeenCalled();
  });

  it("passes the worker's plugin key to the model and returns only the status contract", async () => {
    const plugins = service();
    await plugins.start();
    await plugins.ensureWorker(key);
    const signal = new AbortController().signal;
    const call = (method: string, params?: unknown) => workers[0]!.options.executeHostCall(method, params, signal);
    const modelStatus = {
      ready: true, mode: "cli", provider: "openai", model: "", reasonCode: "cli_ready",
      cliFallback: { enabled: true, consented: true, provider: "codex", budgets: { report: { used: 1, limit: 3, remaining: 2 } } },
    } as const;
    const mcpStatus = { running: true, configured: true, mayWrite: true, url: "https://localhost/mcp", token: "secret" };
    services.modelStatus = vi.fn(async () => modelStatus);
    services.mcpStatus = vi.fn(() => mcpStatus);
    expect(await call("model.status")).toEqual({ ok: true, value: modelStatus });
    expect(services.modelStatus).toHaveBeenCalledExactlyOnceWith(key);
    expect(await call("mcp.status")).toEqual({ ok: true, value: { running: true, configured: true, mayWrite: true, scope: "read-write" } });
    expect(services.mcpStatus).toHaveBeenCalledExactlyOnceWith();
    expect(services.complete).not.toHaveBeenCalled();
    const params = { system: "s", prompt: "p", purpose: "report" };
    expect(await call("model.complete", params)).toEqual({ ok: true, value: "summary" });
    expect(services.complete).toHaveBeenCalledExactlyOnceWith(params, expect.any(AbortSignal), key);
    services.modelStatus = () => ({ ...modelStatus, cliFallback: { ...modelStatus.cliFallback, apiKey: "secret" } });
    expect(await call("model.status")).toEqual({ ok: false, code: "action_failed", error: "宿主返回的结果无效" });
    services.modelStatus = async () => { throw new Error("keychain details"); };
    expect(await call("model.status")).toEqual({ ok: false, code: "unavailable", error: "插件模型状态不可用" });
  });

  it("handles status calls when older services lack the status hooks", async () => {
    const plugins = service();
    await plugins.start();
    const signal = new AbortController().signal;
    expect(await plugins.executeHostCall(key, "worker", "model.status", undefined, signal)).toMatchObject({ ok: false, code: "unavailable" });
    expect(await plugins.executeHostCall(key, "worker", "mcp.status", undefined, signal)).toEqual({
      ok: true, value: { running: false, configured: false, mayWrite: false, scope: "read-only" },
    });
  });

  it("drives the badge and refuses everything once disabled", async () => {
    const plugins = service();
    await plugins.start();
    await until(() => workers.length === 1);
    await plugins.executeHostCall("moshi.knowledge", "worker", "badge.set", { count: 3 }, new AbortController().signal);
    expect(summaries[0]!.badge).toBe(3);
    plugins.setEnabled("moshi.knowledge", false);
    await until(() => summaries[0]?.workerState === "stopped" && workers[0]!.disposed);
    expect(summaries[0]).toMatchObject({ enabled: false, badge: 0, workerState: "stopped" });
    expect(workers[0]!.disposed).toBe(true);
    expect(await plugins.executeHostCall("moshi.knowledge", "worker", "hosts.list", {}, new AbortController().signal)).toMatchObject({ ok: false, code: "not_permitted" });
    await expect(plugins.invokeCommand("moshi.knowledge", "collect.now")).rejects.toMatchObject({ code: "unavailable" });
    expect(plugins.mcpTools()).toEqual([]);
    // Persisted across launches.
    const again = service();
    await again.start();
    expect(again.list()[0]!.enabled).toBe(false);
  });

  it("restarts a crashed worker with backoff, marks it errored after three, and restarts on reset", async () => {
    const plugins = service();
    await plugins.start();
    await until(() => summaries[0]?.workerState === "running");
    for (let crash = 0; crash < 3; crash += 1) {
      workers.at(-1)!.crash();
      expect(summaries[0]!.workerState).toBe("restarting");
      await until(() => summaries[0]!.workerState === "running");
    }
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    try {
      workers.at(-1)!.crash();
      expect(setTimeoutSpy).not.toHaveBeenCalled();
    } finally {
      setTimeoutSpy.mockRestore();
    }
    expect(summaries[0]).toMatchObject({ workerState: "errored", workerError: expect.stringContaining("意外退出") });
    expect(workers).toHaveLength(4);
    await expect(plugins.invokeCommand("moshi.knowledge", "collect.now")).rejects.toMatchObject({ code: "unavailable" });
    await plugins.resetWorker("moshi.knowledge");
    expect(workers).toHaveLength(5);
    expect(summaries[0]!.workerState).toBe("running");
    // Off and on again also starts over after an errored worker.
    for (let crash = 0; crash < 3; crash += 1) {
      workers.at(-1)!.crash();
      await until(() => summaries[0]!.workerState === "running");
    }
    workers.at(-1)!.crash();
    expect(summaries[0]!.workerState).toBe("errored");
    plugins.setEnabled("moshi.knowledge", false);
    plugins.setEnabled("moshi.knowledge", true);
    await until(() => summaries[0]?.workerState === "running");
    expect(summaries[0]!.workerState).toBe("running");
  });

  it.each([true, false])("does not let calls bypass crash backoff (auto-restart: %s)", async (autoRestart) => {
    vi.useFakeTimers();
    const used = autoRestart ? onDemand : { ...onDemand, contributes: { ...onDemand.contributes, schedules: [], mcpTools: [] } };
    const plugins = service({ manifest: used });
    await plugins.start();
    await plugins.ensureWorker(key);
    workers[0].crash();
    plugins.setEnabled(key, true);
    await vi.advanceTimersByTimeAsync(4);
    await expect(plugins.invokeCommand(key, "collect.now")).rejects.toMatchObject({ code: "unavailable" });
    expect(workers).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await plugins.invokeCommand(key, "collect.now");
    expect(workers).toHaveLength(2);
  });

  it("keeps the resident worker when the plugin is turned off and on while it starts", async () => {
    let ready!: () => void;
    const starting = new Promise<void>((resolve) => { ready = resolve; });
    const plugins = service({
      beforeReady: async (worker) => {
        if (worker.pid === 1) {
          worker.holdExit = true;
          await starting;
        }
      },
    });
    await plugins.start();
    await until(() => workers.length === 1);
    plugins.setEnabled("moshi.knowledge", false);
    plugins.setEnabled("moshi.knowledge", true);
    ready();
    await until(() => workers[0].disposed);
    expect(workers).toHaveLength(1);
    workers[0].crash(0);
    await until(() => summaries[0]?.workerState === "running");
    expect(summaries[0]).toMatchObject({ enabled: true, workerState: "running" });
    expect(workers).toHaveLength(2);
    expect(workers.filter((worker) => worker.alive).map((worker) => worker.pid)).toEqual([2]);
  });

  it("waits for actual exit before concurrent re-enable and reset can start a second PID", async () => {
    const plugins = service();
    await plugins.start();
    await plugins.ensureWorker(key);
    workers[0].holdExit = true;
    plugins.setEnabled(key, false);
    plugins.setEnabled(key, true);
    const reset = plugins.resetWorker(key);
    await expect(plugins.invokeCommand(key, "collect.now")).rejects.toMatchObject({ code: "unavailable", message: "插件后台程序正在重启" });
    expect(workers.filter((worker) => worker.alive).map((worker) => worker.pid)).toEqual([1]);
    workers[0].crash(0);
    await reset;
    await plugins.invokeCommand(key, "collect.now");
    expect(workers).toHaveLength(2);
    expect(workers.filter((worker) => worker.alive).map((worker) => worker.pid)).toEqual([2]);
  });

  it("queues new calls after re-enabling a plugin whose old worker is still exiting", async () => {
    const plugins = service({ manifest: onDemand, answer: allowIdleExit });
    await plugins.start();
    await plugins.invokeCommand(key, "collect.now");
    workers[0].holdExit = true;
    plugins.setEnabled(key, false);
    await expect(plugins.invokeCommand(key, "collect.now")).rejects.toMatchObject({ message: "插件已停用" });

    plugins.setEnabled(key, true);
    const call = plugins.invokeCommand(key, "collect.now");
    const settled = vi.fn();
    void call.then(settled, settled);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).not.toHaveBeenCalled();
    expect(workers).toHaveLength(1);
    expect(workers[0].request).toHaveBeenCalledOnce();

    workers[0].crash(0);
    await expect(call).resolves.toEqual({ done: true });
    expect(workers).toHaveLength(2);
    expect(workers[1].request).toHaveBeenCalledOnce();
    expect(workers.filter((worker) => worker.alive).map((worker) => worker.pid)).toEqual([2]);
  });

  it("counts a failed start as a crash and gives a long-running worker a fresh budget", async () => {
    startFailures = 1;
    const plugins = service();
    await plugins.start();
    await until(() => summaries[0]?.workerState === "running");
    expect(workers).toHaveLength(1);
    expect(summaries[0]!.workerState).toBe("running");
    for (let crash = 0; crash < 5; crash += 1) {
      clock += 10 * 60_000;
      const before = workers.length;
      workers.at(-1)!.crash();
      await until(() => workers.length > before && summaries[0]?.workerState === "running");
    }
    expect(summaries[0]!.workerState).toBe("running");
  });

  it("passes commands and MCP calls to the worker, and bounds their results", async () => {
    const plugins = service({ answer: (method, params) => method === "mcp.call" ? { text: `hits for ${params.args.query}` } : { done: params.commandId } });
    await plugins.start();
    expect(await plugins.invokeCommand("moshi.knowledge", "collect.now")).toEqual({ done: "collect.now" });
    await expect(plugins.invokeCommand("moshi.knowledge", "rm.rf")).rejects.toMatchObject({ code: "unknown_method" });
    expect(plugins.mcpTools().map((entry) => entry.tool.name)).toContain("kb_search");
    const caller = { label: "Agent", scope: "local-full" } as const;
    expect(await plugins.callMcpTool("moshi.knowledge", "kb_search", { query: "编译" }, caller)).toEqual({ text: "hits for 编译" });
    await expect(plugins.callMcpTool("moshi.knowledge", "kb_drop_all", {}, caller)).rejects.toMatchObject({ code: "not_permitted" });
  });

  it("refuses an MCP result that is not { text }", async () => {
    const plugins = service({ answer: () => ({ content: "x" }) });
    await plugins.start();
    await expect(plugins.callMcpTool("moshi.knowledge", "kb_search", { query: "x" }, { label: "Agent", scope: "local-full" })).rejects.toMatchObject({ code: "action_failed" });
  });

  it("denies remote MCP exposure by default at the worker dispatch boundary", async () => {
    const used = {
      ...manifest,
      contributes: { ...manifest.contributes, mcpTools: manifest.contributes.mcpTools.map(({ remote: _remote, ...tool }) => tool) },
    };
    const plugins = service({ manifest: used, answer: () => ({ text: "ok" }) });
    await plugins.start();
    await plugins.ensureWorker(key);
    await expect(plugins.callMcpTool(key, "kb_search", { query: "x" }, { label: "Agent", scope: "kb-remote" }))
      .rejects.toMatchObject({ code: "not_permitted" });
    expect(workers[0].request).not.toHaveBeenCalled();
    await expect(plugins.callMcpTool(key, "kb_search", { query: "x" }, { label: "Agent", scope: "local-full" })).resolves.toEqual({ text: "ok" });
  });

  it.each([
    { label: "Agent" },
    { label: "Agent", scope: "other" },
    { label: "Agent", scope: "kb-remote", hostId: "h1", allowedWriteTools: ["kb_search"] },
    { label: "Agent", scope: "kb-remote", allowCrossHostRaw: "true" },
  ])("rejects an invalid MCP caller before worker dispatch (%j)", async (caller) => {
    const mcp = vi.fn();
    const plugins = service({ answer: (method) => { if (method === WORKER_METHODS.mcpCall) mcp(); } });
    await plugins.start();
    await expect(plugins.callMcpTool("moshi.knowledge", "kb_search", { query: "x" }, caller as PluginMcpCaller))
      .rejects.toMatchObject({ code: "not_permitted" });
    expect(mcp).not.toHaveBeenCalled();
  });

  it.each(["explicit", "four-argument adapter"] as const)("cancels MCP worker calls through the %s signal path", async (path) => {
    let finish!: (value: { text: string }) => void;
    const reply = new Promise<{ text: string }>((resolve) => { finish = resolve; });
    const plugins = service({ answer: (method) => method === WORKER_METHODS.mcpCall ? reply : {} });
    await plugins.start();
    const caller: PluginMcpCaller = { label: "Agent", scope: "kb-remote", hostId: "h1", allowCrossHostRaw: false, macLabel: "Mac" };
    const args = { query: "编译" };
    const controller = new AbortController();
    const pending = path === "explicit"
      ? plugins.callMcpTool("moshi.knowledge", "kb_search", args, caller, controller.signal)
      : withPluginMcpSignal(caller, controller.signal, () => plugins.callMcpTool("moshi.knowledge", "kb_search", args, caller));
    try {
      const dispatched = await vi.waitFor(() => {
        const request = workers[0]?.request.mock.calls.find(([method]) => method === WORKER_METHODS.mcpCall);
        expect(request).toBeDefined();
        return request!;
      });
      expect(dispatched[1]).toEqual({ tool: "kb_search", args, caller });
      const rejected = expect(pending).rejects.toMatchObject({ code: "cancelled" });
      controller.abort();
      await rejected;
      expect(dispatched[4]?.aborted).toBe(true);
    } finally {
      finish({ text: "late result" });
    }
  });

  it("keeps the remote write allowance when the knowledge worker is replaced", async () => {
    const key = "moshi.knowledge";
    const plugins = service({ answer: () => ({ text: "ok" }) });
    await plugins.start();
    const caller = { label: "Agent", scope: "kb-remote", hostId: "host-a" } as const;
    const args = { name: "handoff.md", content: "test" };
    for (let index = 0; index < 30; index += 1) {
      await expect(plugins.callMcpTool(key, "kb_save_document", args, caller)).resolves.toEqual({ text: "ok" });
    }
    await plugins.resetWorker(key);
    clock += 120_000;
    await expect(plugins.callMcpTool(key, "kb_save_document", args, caller)).rejects.toMatchObject({ code: "rate_limited" });
    await expect(plugins.callMcpTool(key, "kb_save_document", args, { ...caller, hostId: "host-b" })).resolves.toEqual({ text: "ok" });
    await expect(plugins.callMcpTool(key, "kb_propose_entry", { kind: "experience", title: "t", body: "b" }, caller)).resolves.toEqual({ text: "ok" });
    clock += 3_480_000;
    await expect(plugins.callMcpTool(key, "kb_save_document", args, caller)).resolves.toEqual({ text: "ok" });
    expect(workers.filter((worker) => worker.alive)).toHaveLength(1);
    expect(workers.length).toBeGreaterThan(1);
  });

  it("binds panel calls to their token and owner, and opens a page only once per click", async () => {
    const plugins = service({ answer: (_method, params) => ({ answered: params.name }) });
    await plugins.start();
    const token = plugins.openPanel("moshi.knowledge", "wiki", 7);
    expect(await plugins.panelCall(token, "plugin.request", { name: "recent", input: { days: 7 } }, 0, 7)).toEqual({ ok: true, value: { answered: "recent" } });
    expect(await plugins.panelCall(token, "plugin.request", { name: "recent" }, 0, 8)).toMatchObject({ ok: false, code: "not_permitted" });
    expect(await plugins.panelCall("forged-token-forged-token-forged-token", "plugin.request", { name: "x" }, 0, 7)).toMatchObject({ ok: false, code: "not_permitted" });
    expect(await plugins.panelCall(token, "plugin.request", { name: "big", input: "x".repeat(70 * 1024) }, 0, 7)).toMatchObject({ ok: false, code: "too_large" });
    expect(await plugins.panelCall(token, "remote.readFile", { hostId: "h", path: "~/.claude/projects/x" }, 0, 7)).toMatchObject({ ok: false, code: "not_permitted" });
    expect(await plugins.panelCall(token, "shell.openExternal", { url: "https://github.com/" }, 0, 7)).toMatchObject({ ok: false, code: "not_permitted" });
    expect(await plugins.panelCall(token, "shell.openExternal", { url: "https://github.com/" }, 3, 7)).toEqual({ ok: true, value: undefined });
    expect(await plugins.panelCall(token, "shell.openExternal", { url: "https://github.com/x" }, 3, 7)).toMatchObject({ ok: false, code: "not_permitted" });
    expect(await plugins.panelCall(token, "shell.openExternal", { url: "file:///etc/passwd" }, 4, 7)).toMatchObject({ ok: false });
    expect(services.openExternal).toHaveBeenCalledTimes(1);
    plugins.forgetPanelOwner(7);
    expect(await plugins.panelCall(token, "plugin.request", { name: "recent" }, 0, 7)).toMatchObject({ ok: false, code: "not_permitted" });
    const other = plugins.openPanel("moshi.knowledge", "wiki", 7);
    plugins.setEnabled("moshi.knowledge", false);
    expect(await plugins.panelCall(other, "plugin.request", { name: "recent" }, 0, 7)).toMatchObject({ ok: false, code: "not_permitted" });
    expect(() => plugins.openPanel("moshi.knowledge", "wiki", 7)).toThrow("插件已停用");
  });

  it("refuses a panel answer over 1 MiB", async () => {
    const plugins = service({ answer: () => "x".repeat(1024 * 1024 + 10) });
    await plugins.start();
    const token = plugins.openPanel("moshi.knowledge", "wiki", 1);
    expect(await plugins.panelCall(token, "plugin.request", { name: "all" }, 0, 1)).toMatchObject({ ok: false, code: "too_large" });
  });

  it("authorizes only whitelisted settings targets and consumes the same gestures as external links", async () => {
    const plugins = service();
    await plugins.start();
    const token = plugins.openPanel(key, "wiki", 7);
    const settings = (target: string, gesture: number, owner = 7) => plugins.panelCall(token, "shell.openSettings", { target }, gesture, owner);
    const external = (gesture: number) => plugins.panelCall(token, "shell.openExternal", { url: "https://example.com/" }, gesture, 7);
    expect(await settings("knowledge", 0)).toMatchObject({ ok: false, code: "not_permitted" });
    expect(await settings("agents", 1, 8)).toMatchObject({ ok: false, code: "not_permitted" });
    expect(await settings("plugins", 1)).toMatchObject({ ok: false, code: "invalid_params" });
    expect(await settings("knowledge", 1)).toEqual({ ok: true, value: undefined });
    expect(await settings("providerAccounts", 1)).toMatchObject({ ok: false, code: "not_permitted" });
    expect(await external(1)).toMatchObject({ ok: false, code: "not_permitted" });
    expect(await external(2)).toEqual({ ok: true, value: undefined });
    expect(await settings("agents", 2)).toMatchObject({ ok: false, code: "not_permitted" });
    expect(await settings("agents", 3)).toEqual({ ok: true, value: undefined });
  });

  it("pushes status changes only when a knowledge panel is open and settings were saved", async () => {
    const plugins = service();
    await plugins.start();
    plugins.notifyKnowledgeStatusChanged();
    plugins.saveSettings(key, { collectHosts: ["h1"] });
    expect(plugins.testPanelPost).not.toHaveBeenCalled();
    const token = plugins.openPanel(key, "wiki", 7);
    expect(() => plugins.saveSettings(key, { rawDiskCapGb: 0 })).toThrow();
    expect(plugins.testPanelPost).not.toHaveBeenCalled();
    plugins.saveSettings(key, { collectHosts: ["h2"] });
    expect(plugins.testPanelPost).toHaveBeenCalledExactlyOnceWith({ pluginKey: key, event: "status.changed", payload: undefined });
    plugins.closePanel(token);
    plugins.notifyKnowledgeStatusChanged();
    expect(plugins.testPanelPost).toHaveBeenCalledTimes(1);
  });

  it("validates settings against the declarations", async () => {
    const plugins = service();
    await plugins.start();
    plugins.saveSettings("moshi.knowledge", { collectHosts: ["h1"], rawDiskCapGb: 5 });
    expect(await plugins.executeHostCall("moshi.knowledge", "worker", "settings.get", {}, new AbortController().signal))
      .toMatchObject({ ok: true, value: { collectHosts: ["h1"], rawDiskCapGb: 5, knowledgeRemote: "", redactContacts: true } });
    expect(() => plugins.saveSettings("moshi.knowledge", { rawDiskCapGb: 0 })).toThrow();
    expect(() => plugins.saveSettings("moshi.knowledge", { unknown: 1 })).toThrow();
  });
});
