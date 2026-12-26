import { getEventListeners } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildPluginWorkerEnv, startPluginWorker, type PluginWorkerHandle } from "./plugin-worker-process";
import { wrapCommandAsync } from "../sandbox";
import { WORKER_METHODS } from "../../shared/plugins/plugin-protocol";

vi.mock("../sandbox", () => ({ wrapCommandAsync: vi.fn() }));

/** A worker speaking the envelope by hand: echoes, calls the host, crashes, hangs or prints its env on request. */
const FIXTURE = String.raw`
const send = (m) => process.send(m);
let hostId = 100;
let dataDir;
const pending = new Map();
const cancellable = new Map();
process.on("message", (m) => {
  if (m.kind === "evt" && m.event === "init") {
    dataDir = m.payload.dataDir;
    if (m.payload.dataDir === "/never") return;
    if (m.payload.dataDir === "/crash-at-start") { send({ moshi: 1, kind: "evt", event: "fatal", payload: { error: "boom" } }); process.exit(1); }
    console.log("started " + m.payload.pluginId);
    send({ moshi: 1, kind: "evt", event: "ready", payload: {} });
    return;
  }
  if (m.kind === "evt" && m.event === "shutdown") {
    if (dataDir === "/slow-shutdown") setTimeout(() => process.exit(0), 2500);
    else process.exit(0);
    return;
  }
  if (m.kind === "res") { pending.get(m.id)?.(m); return; }
  if (m.kind === "cancel") {
    const id = cancellable.get(m.id);
    if (id !== undefined) { cancellable.delete(m.id); send({ moshi: 1, kind: "cancel", id }); }
    return;
  }
  if (m.kind !== "req") return;
  if (m.method === "worker.canIdleExit") {
    if (dataDir === "/responsive") send({ moshi: 1, kind: "res", id: m.id, result: { ok: false, retryAfterMs: 500 } });
    return;
  }
  const { commandId } = m.params;
  if (commandId === "crash") process.exit(3);
  if (commandId === "hang") return;
  if (commandId === "slow") return setTimeout(() => send({ moshi: 1, kind: "res", id: m.id, result: "done" }), 450);
  if (commandId === "host-bytes") {
    const id = hostId++;
    pending.set(id, (res) => send({ moshi: 1, kind: "res", id: m.id, result: res.result ?? res.error }));
    send({ moshi: 1, kind: "req", id, method: "hosts.list", params: { data: "x".repeat(m.params.bytes) } });
    return;
  }
  if (commandId === "env") return send({ moshi: 1, kind: "res", id: m.id, result: process.env });
  if (commandId === "host") {
    const id = hostId++;
    pending.set(id, (res) => send({ moshi: 1, kind: "res", id: m.id, result: res.result ?? res.error }));
    send({ moshi: 1, kind: "req", id, method: "hosts.list", params: {} });
    return;
  }
  if (commandId === "flood") {
    for (let n = 0; n <= 64; n += 1) {
      const id = hostId++;
      if (n === 64) pending.set(id, (res) => send({ moshi: 1, kind: "res", id: m.id, result: res.error }));
      send({ moshi: 1, kind: "req", id, method: "hosts.list", params: {} });
      if (n < 64) send({ moshi: 1, kind: "cancel", id });
    }
    return;
  }
  if (commandId === "complete") {
    const id = hostId++;
    cancellable.set(m.id, id);
    send({ moshi: 1, kind: "req", id, method: "model.complete", params: { system: "s", prompt: "p", purpose: "summary" } });
    return;
  }
  if (commandId === "post") { send({ moshi: 1, kind: "evt", event: "panel.post", payload: { event: "tick", payload: 1 } }); }
  if (commandId === "oversized") { return send({ moshi: 1, kind: "res", id: m.id, result: { blob: "x".repeat(4096) } }); }
  if (commandId === "oversized-post") {
    send({ moshi: 1, kind: "evt", event: "panel.post", payload: { event: "big", payload: "y".repeat(4096) } });
    return send({ moshi: 1, kind: "res", id: m.id, result: { ok: true } });
  }
  if (commandId === "log-secrets") {
    const token = ["ghp", "_1234567890abcdefghij1234567890"].join("");
    console.log("stdout token=" + token + " Bearer " + token);
    console.error("stderr https://alice:hunter2secret@example.com/repo");
    send({ moshi: 1, kind: "evt", event: "log", payload: { level: "warn", message: "structured api_key=" + token } });
    return send({ moshi: 1, kind: "res", id: m.id, result: { ok: true } });
  }
  send({ moshi: 1, kind: "res", id: m.id, result: { echo: m.params } });
});
`;

let directory: string;
let entryPath: string;
const handles: PluginWorkerHandle[] = [];

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "moshi-plugin-worker-"));
  entryPath = join(directory, "worker.cjs");
  writeFileSync(entryPath, FIXTURE);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(handles.splice(0).map((handle) => handle.dispose().catch(() => undefined)));
  rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

async function start(dataDir = "/data", extra: Partial<Parameters<typeof startPluginWorker>[0]> = {}) {
  const logs: string[] = [];
  const posts: unknown[] = [];
  const calls: string[] = [];
  const handle = await startPluginWorker({
    pluginId: "moshi.test", entryPath, cwd: directory, dataDir,
    executeHostCall: async (method) => { calls.push(method); return { ok: true, value: [{ hostId: "h" }] }; },
    onPanelPost: (post) => posts.push(post),
    log: (level, message) => logs.push(`${level}:${message}`),
    forkOptions: { execPath: process.execPath },
    ...extra,
  });
  handles.push(handle);
  return { handle, logs, posts, calls };
}

describe("plugin worker process", () => {
  it("leaves ssh agents and agent session variables out of the worker's environment", () => {
    const env = buildPluginWorkerEnv({
      PATH: "/bin", HOME: "/h", SSH_AUTH_SOCK: "/tmp/agent", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", CODEX_THREAD_ID: "t",
      MOSHI_HUB_PANE: "%1", TMUX: "/tmp/tmux", AWS_SECRET_ACCESS_KEY: "s", DEEPSEEK_API_KEY: "k", ANTHROPIC_API_KEY: "k",
      USER: "user", SHELL: "/bin/zsh", LC_ALL: "en_US.UTF-8", NODE_ENV: "test",
    });
    expect(env).toEqual({ PATH: "/bin", HOME: "/h", NODE_ENV: "test", GIT_TERMINAL_PROMPT: "0", ELECTRON_RUN_AS_NODE: "1" });
  });

  it("strips host secrets and loader flags in a real fork", async () => {
    const blocked = ["OPENAI_API_KEY", "AWS_SESSION_TOKEN", "GH_TOKEN", "SSH_AUTH_SOCK", "NODE_OPTIONS", "ELO_PLUGIN_SECRET"];
    for (const key of blocked) vi.stubEnv(key, "test-secret");
    vi.stubEnv("ELO_PLUGIN_ID", "parent-plugin");
    vi.stubEnv("ELO_PLUGIN_DATA_DIR", "/parent-data");
    const { handle } = await start();
    const env = await handle.request("command.invoke", { commandId: "env" }, 2_000, "env");
    for (const key of blocked) expect(env).not.toHaveProperty(key);
    expect(env).toMatchObject({ ELO_PLUGIN_ID: "moshi.test", ELO_PLUGIN_DATA_DIR: "/data", ELECTRON_RUN_AS_NODE: "1" });
  });

  it("sanitizes an explicit source environment as well", async () => {
    const { handle } = await start("/data", { forkOptions: { env: { NODE_ENV: "test", GITHUB_TOKEN: "test-secret", ELECTRON_RUN_AS_NODE: "0" } } });
    const env = await handle.request("command.invoke", { commandId: "env" }, 2_000, "env");
    expect(env).not.toHaveProperty("GITHUB_TOKEN");
    expect(env).toMatchObject({ NODE_ENV: "test", ELECTRON_RUN_AS_NODE: "1" });
  });

  it("starts, answers requests, relays host calls, posts and output, and shuts down", async () => {
    const { handle, logs, posts, calls } = await start();
    expect(await handle.request("command.invoke", { commandId: "x" }, 2_000, "x")).toEqual({ echo: { commandId: "x" } });
    expect(await handle.request("command.invoke", { commandId: "host" }, 2_000, "host")).toEqual([{ hostId: "h" }]);
    expect(calls).toEqual(["hosts.list"]);
    await handle.request("command.invoke", { commandId: "post" }, 2_000, "post");
    expect(posts).toEqual([{ event: "tick", payload: 1 }]);
    const env = await handle.request("command.invoke", { commandId: "env" }, 2_000, "env") as Record<string, string>;
    expect(env.SSH_AUTH_SOCK).toBeUndefined();
    expect(env.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(logs).toContain("info:started moshi.test");
    expect(logs).toEqual(expect.arrayContaining([expect.stringMatching(/worker startup fork=[\d.]+ms ready=[\d.]+ms init=n\/a/u)]));
    const exited = new Promise<number | null>((resolve) => handle.onExit((code) => resolve(code)));
    await handle.dispose();
    expect(await exited).toBe(0);
    await expect(handle.request("command.invoke", { commandId: "x" }, 2_000, "x")).rejects.toMatchObject({ code: "unavailable" });
  });

  it("fails closed on an unavailable async sandbox and cleans grants on cancellation during the probe", async () => {
    const sandbox = { pluginRoot: directory };
    const wrap = vi.mocked(wrapCommandAsync);
    wrap.mockRejectedValueOnce(new Error("sandbox unavailable"));
    await expect(start(directory, { sandbox })).rejects.toThrow("sandbox unavailable");
    expect(wrap).toHaveBeenCalledWith(expect.any(String), [entryPath], expect.objectContaining({
      required: true, networkAccess: "none", mode: "workspace-write",
    }), expect.anything());
    const controller = new AbortController();
    const cleanup = vi.fn();
    wrap.mockImplementationOnce(async (command, args, profile, options) => {
      controller.abort(new Error("disabled during probe"));
      return { command, args: [...args], cwd: profile.workspaceRoot, env: options?.env ?? {}, backend: "seatbelt", cleanup };
    });
    await expect(start(directory, { sandbox, startupSignal: controller.signal })).rejects.toThrow("disabled during probe");
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it("caps host-to-worker requests and releases slots and abort listeners after cancellation", async () => {
    const { handle } = await start();
    const controllers = Array.from({ length: 64 }, () => new AbortController());
    const requests = controllers.map(({ signal }) => expect(handle.request("command.invoke", { commandId: "hang" }, 5_000, "hang", signal))
      .rejects.toMatchObject({ code: "cancelled" }));
    await expect(handle.request("command.invoke", { commandId: "echo" }, 2_000, "echo")).rejects.toMatchObject({ code: "rate_limited" });
    controllers[0]!.abort();
    await requests[0];
    const signal = new AbortController().signal;
    await expect(handle.request("command.invoke", { commandId: "echo" }, 2_000, "echo", signal)).resolves.toEqual({ echo: { commandId: "echo" } });
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
    for (const controller of controllers) controller.abort();
    await Promise.all(requests);
    expect(controllers.every(({ signal }) => getEventListeners(signal, "abort").length === 0)).toBe(true);
  });

  it("distinguishes oversized calls from aggregate pressure in both directions and recovers the byte budget", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const executeHostCall = vi.fn<Parameters<typeof startPluginWorker>[0]["executeHostCall"]>(async () => {
      await pending;
      return { ok: true, value: "ok" };
    });
    const { handle } = await start("/data", { maxInFlightBytes: 1024, executeHostCall });
    const large = (bytes: number, signal?: AbortSignal) => handle.request("command.invoke", { commandId: "hang", data: "x".repeat(bytes) }, 3_000, "hang", signal);
    const fromWorker = (bytes: number) => handle.request("command.invoke", { commandId: "host-bytes", bytes }, 3_000, "host");
    await expect(large(1025)).rejects.toMatchObject({ code: "too_large" });
    const controller = new AbortController();
    const first = expect(large(650, controller.signal)).rejects.toMatchObject({ code: "cancelled" });
    await expect(large(650)).rejects.toMatchObject({ code: "rate_limited" });
    controller.abort();
    await first;
    await expect(fromWorker(1025)).resolves.toMatchObject({ code: "too_large" });
    expect(executeHostCall).not.toHaveBeenCalled();
    const held = fromWorker(650);
    await expect(fromWorker(650)).resolves.toMatchObject({ code: "rate_limited" });
    expect(executeHostCall).toHaveBeenCalledOnce();
    release();
    await expect(held).resolves.toBe("ok");
    await expect(fromWorker(650)).resolves.toBe("ok");
  });

  it("keeps unrelated work alive when a timed-out handler is cancelled on a responsive worker", async () => {
    const { handle } = await start("/responsive");
    const slow = handle.request("command.invoke", { commandId: "slow" }, 2_000, "slow");
    await expect(handle.request("command.invoke", { commandId: "hang" }, 75, "hang")).rejects.toMatchObject({ code: "timeout" });
    await expect(slow).resolves.toBe("done");
    await expect(handle.request("command.invoke", { commandId: "host" }, 2_000, "host")).resolves.toEqual([{ hostId: "h" }]);
  });

  it("times out and terminates a worker that ignores cancellation", async () => {
    const { handle } = await start();
    const exited = new Promise<NodeJS.Signals | null>((resolve) => handle.onExit((_code, signal) => resolve(signal)));
    await expect(handle.request("command.invoke", { commandId: "hang" }, 100, "hang")).rejects.toMatchObject({ code: "timeout" });
    await expect(handle.request("command.invoke", { commandId: "x" }, 2_000, "x")).rejects.toMatchObject({ code: "unavailable" });
    expect(await exited).toBe("SIGKILL");
  });

  it("keeps a worker available after an unanswered idle probe", async () => {
    const { handle } = await start();
    await expect(handle.request(WORKER_METHODS.canIdleExit, {}, 50, "idle check")).rejects.toMatchObject({ code: "timeout" });
    await expect(handle.request("command.invoke", { commandId: "host" }, 2_000, "host")).resolves.toEqual([{ hostId: "h" }]);
    const exited = new Promise((resolve) => handle.onExit((code, signal) => resolve({ code, signal })));
    await handle.dispose("idle");
    expect(await exited).toEqual({ code: 0, signal: null });
  });

  it("rejects pending requests when the worker crashes", async () => {
    const { handle } = await start();
    const exited = new Promise<number | null>((resolve) => handle.onExit((code) => resolve(code)));
    const pending = handle.request("command.invoke", { commandId: "hang" }, 5_000, "hang");
    const crash = handle.request("command.invoke", { commandId: "crash" }, 5_000, "crash");
    await Promise.all([pending, crash].map((request) => expect(request).rejects.toMatchObject({ code: "unavailable" })));
    expect(await exited).toBe(3);
  });

  it("bounds a worker-to-host call even when the handler never settles", async () => {
    const executeHostCall = vi.fn<Parameters<typeof startPluginWorker>[0]["executeHostCall"]>(() => new Promise(() => undefined));
    const { handle } = await start("/data", { executeHostCall, hostCallTimeoutMs: 50 });
    await expect(handle.request("command.invoke", { commandId: "host" }, 2_000, "host"))
      .resolves.toMatchObject({ code: "timeout", retryable: true });
    expect(executeHostCall.mock.calls[0][2].aborted).toBe(true);
  });

  it("limits concurrent worker-to-host calls even when the worker cancels them", async () => {
    const executeHostCall = vi.fn<Parameters<typeof startPluginWorker>[0]["executeHostCall"]>(() => new Promise(() => undefined));
    const { handle } = await start("/data", { executeHostCall });
    await expect(handle.request("command.invoke", { commandId: "flood" }, 2_000, "flood"))
      .resolves.toMatchObject({ code: "rate_limited" });
    expect(executeHostCall).toHaveBeenCalledTimes(64);
    expect(executeHostCall.mock.calls.every(([, , signal]) => signal.aborted)).toBe(true);
  });

  it.each(["timeout", "cancelled"] as const)("relays a %s request's cancellation back to its in-flight host call", async (code) => {
    let markStarted!: () => void;
    let markAborted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const aborted = new Promise<void>((resolve) => { markAborted = resolve; });
    const executeHostCall = vi.fn<Parameters<typeof startPluginWorker>[0]["executeHostCall"]>((_method, _params, signal) => {
      return new Promise((resolve) => {
        signal.addEventListener("abort", () => { markAborted(); resolve({ ok: false, code: "cancelled", error: "cancelled" }); }, { once: true });
        markStarted();
      });
    });
    const controller = new AbortController();
    const { handle } = await start("/data", { executeHostCall });
    const rejected = expect(handle.request("command.invoke", { commandId: "complete" }, code === "timeout" ? 750 : 3_000, "complete", controller.signal))
      .rejects.toMatchObject({ code });
    await started;
    if (code === "cancelled") controller.abort();
    await rejected;
    await aborted;
    expect(executeHostCall).toHaveBeenCalledExactlyOnceWith("model.complete", { system: "s", prompt: "p", purpose: "summary" }, expect.any(AbortSignal));
    expect(executeHostCall.mock.calls[0][2].aborted).toBe(true);
  });

  it("observes an executable startup error before the ready timeout", async () => {
    await expect(start("/data", { forkOptions: { execPath: join(directory, "missing-node") } })).rejects.toThrow(/ENOENT/u);
  });

  it("fails to start on a fatal report or no ready in time", async () => {
    await expect(start("/crash-at-start")).rejects.toThrow(/crashed: boom/u);
    await expect(start("/never", { readyTimeoutMs: 200 })).rejects.toThrow(/did not become ready/u);
  });

  it("accepts startup cancellation and waits for the worker to exit", async () => {
    const controller = new AbortController();
    const starting = start("/never", { startupSignal: controller.signal });
    controller.abort(new Error("startup cancelled"));
    await expect(starting).rejects.toThrow("startup cancelled");
  });

  it("shares the exit promise and gives idle shutdown more than two seconds", async () => {
    const { handle } = await start("/slow-shutdown");
    const exited = new Promise((resolve) => handle.onExit((code, signal) => resolve({ code, signal })));
    const first = handle.dispose("idle");
    expect(handle.dispose("idle")).toBe(first);
    await first;
    expect(await exited).toEqual({ code: 0, signal: null });
  }, 10_000);

  it("rejects outstanding calls on shutdown and shortens an idle drain on app quit", async () => {
    const { handle } = await start("/slow-shutdown");
    const exited = new Promise((resolve) => handle.onExit((code, signal) => resolve({ code, signal })));
    const pending = handle.request("command.invoke", { commandId: "hang" }, 30_000, "hang");
    const first = handle.dispose("idle");
    await expect(pending).rejects.toMatchObject({ code: "unavailable", message: "插件后台程序正在空闲退出" });
    expect(handle.dispose("appQuit")).toBe(first);
    await first;
    expect(await exited).toEqual({ code: null, signal: "SIGKILL" });
  }, 10_000);

  it("rejects oversized worker responses and drops oversized panel pushes without killing the worker", async () => {
    const { handle, posts, logs } = await start("/data", { maxResponseBytes: 1024 });
    await expect(handle.request("command.invoke", { commandId: "oversized" }, 2_000, "oversized"))
      .rejects.toMatchObject({ code: "too_large" });
    await expect(handle.request("command.invoke", { commandId: "oversized-post" }, 2_000, "oversized-post"))
      .resolves.toEqual({ ok: true });
    expect(posts).toEqual([]);
    // Worker stays responsive for normal-sized calls after rejecting oversized traffic.
    await expect(handle.request("command.invoke", { commandId: "echo" }, 2_000, "echo"))
      .resolves.toEqual({ echo: { commandId: "echo" } });
    expect(logs.some((line) => line.includes("oversized worker response"))).toBe(true);
    expect(logs.some((line) => line.includes("oversized panel push"))).toBe(true);
  });

  it("redacts credentials from stdout, stderr, and structured worker logs before forwarding to main", async () => {
    const { handle, logs } = await start("/data");
    await expect(handle.request("command.invoke", { commandId: "log-secrets" }, 2_000, "log-secrets"))
      .resolves.toEqual({ ok: true });
    await vi.waitFor(() => {
      expect(logs.some((line) => line.includes("stdout"))).toBe(true);
      expect(logs.some((line) => line.includes("stderr"))).toBe(true);
      expect(logs.some((line) => line.includes("structured"))).toBe(true);
    });
    const combined = logs.join("\n");
    expect(combined).not.toContain("1234567890abcdefghij");
    expect(combined).not.toContain("hunter2secret");
    expect(combined).toContain("[credential omitted]");
  });
});
