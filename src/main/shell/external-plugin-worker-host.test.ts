import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginWorkerHandle } from "../plugins/plugin-worker-process";
import {
  buildExternalWorkerEnv,
  ExternalPluginHostError,
  ExternalPluginWorkerHost,
  type ExternalWorkerSpawnContext,
} from "./external-plugin-worker-host";

function validManifest(overrides: Record<string, unknown> = {}) {
  return {
    manifestVersion: 1,
    id: "jira-sync",
    publisher: "acme",
    name: "Jira Sync",
    version: "1.0.0",
    engines: { moshi: ">=0.20.0" },
    execution: "trusted-worker",
    pluginApi: 1,
    main: "dist/worker.mjs",
    contributes: {
      panels: [],
      commands: [{ id: "sync.run", title: "Run Sync" }],
      settings: [],
      schedules: [],
      mcpTools: [],
      skills: [],
    },
    capabilities: [{ kind: "storage:own" }, { kind: "notifications:show" }],
    ...overrides,
  };
}

interface FakeWorker extends PluginWorkerHandle {
  emitExit(code: number | null, signal?: NodeJS.Signals | null): void;
  readonly context: ExternalWorkerSpawnContext;
}

function createFakeWorker(context: ExternalWorkerSpawnContext): FakeWorker {
  const exitCallbacks: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
  return {
    pid: 12345,
    context,
    request: vi.fn(async (method: string, params: unknown) => ({ plugin: context.pluginKey, method, params })),
    dispose: vi.fn(async () => undefined),
    kill: vi.fn(),
    onExit(cb) {
      exitCallbacks.push(cb);
    },
    emitExit(code, signal = null) {
      for (const cb of exitCallbacks.splice(0)) cb(code, signal);
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("ExternalPluginWorkerHost", () => {
  it("spawns ZERO worker processes when no external plugins are enabled or invoked", () => {
    const spawnWorker = vi.fn(async (ctx: ExternalWorkerSpawnContext) => createFakeWorker(ctx));
    const host = new ExternalPluginWorkerHost({ spawnWorker });

    host.registerPlugin({
      rawManifest: validManifest(),
      rootDir: "/plugins/acme.jira-sync",
      dataDir: "/data/acme.jira-sync",
      enabled: false,
      grantedCapabilities: ["storage:own", "notifications:show"],
    });
    host.registerPlugin({
      rawManifest: validManifest({ id: "linear-sync", name: "Linear Sync" }),
      rootDir: "/plugins/acme.linear-sync",
      dataDir: "/data/acme.linear-sync",
      enabled: true,
      grantedCapabilities: ["storage:own", "notifications:show"],
    });

    expect(host.activeWorkerCount).toBe(0);
    expect(spawnWorker).not.toHaveBeenCalled();
  });

  it("rejects built-in Rust domains (Knowledge) and invalid manifests", () => {
    const host = new ExternalPluginWorkerHost({
      spawnWorker: vi.fn(async (ctx) => createFakeWorker(ctx)),
    });

    expect(() =>
      host.registerPlugin({
        rawManifest: validManifest({ publisher: "elo", id: "knowledge", name: "Knowledge" }),
        rootDir: "/plugins/elo.knowledge",
        dataDir: "/data/elo.knowledge",
        enabled: true,
        grantedCapabilities: ["storage:own", "notifications:show"],
      }),
    ).toThrowError(ExternalPluginHostError);

    try {
      host.registerPlugin({
        rawManifest: validManifest({ publisher: "moshi", id: "knowledge", name: "Knowledge" }),
        rootDir: "/plugins/moshi.knowledge",
        dataDir: "/data/moshi.knowledge",
        enabled: true,
        grantedCapabilities: ["storage:own", "notifications:show"],
      });
    } catch (err) {
      expect((err as ExternalPluginHostError).code).toBe("BUILTIN_RUST_DOMAIN");
    }

    expect(() =>
      host.registerPlugin({
        rawManifest: validManifest({ main: "../escape.js" }),
        rootDir: "/plugins/bad",
        dataDir: "/data/bad",
        enabled: true,
        grantedCapabilities: ["storage:own", "notifications:show"],
      }),
    ).toThrow(/INVALID_MANIFEST|relative path/u);
  });

  it("refuses to spawn if user permission grants are missing and enforces host-call capability gating", async () => {
    const spawned: FakeWorker[] = [];
    const executeHostCall = vi.fn(async () => ({ ok: true as const, value: { sent: true } }));
    const host = new ExternalPluginWorkerHost({
      spawnWorker: vi.fn(async (ctx) => {
        const w = createFakeWorker(ctx);
        spawned.push(w);
        return w;
      }),
      executeHostCall,
      baseEnv: {
        PATH: "/usr/bin",
        HOME: "/Users/dev",
        SSH_AUTH_SOCK: "/tmp/ssh-secret.sock",
        AWS_SECRET_ACCESS_KEY: "super-secret",
      },
    });

    host.registerPlugin({
      rawManifest: validManifest(),
      rootDir: "/plugins/acme.jira-sync",
      dataDir: "/data/acme.jira-sync",
      enabled: true,
      // Missing "notifications:show"
      grantedCapabilities: ["storage:own"],
    });

    await expect(host.invoke("acme.jira-sync", "command.run", {})).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
    });
    expect(host.activeWorkerCount).toBe(0);
    expect(spawned).toHaveLength(0);

    // Grant remaining capability -> lazy spawn succeeds on first invoke
    host.updatePermissionGrants("acme.jira-sync", ["storage:own", "notifications:show"]);
    const result = await host.invoke("acme.jira-sync", "command.run", { id: 1 });
    expect(result).toEqual({ plugin: "acme.jira-sync", method: "command.run", params: { id: 1 } });
    expect(host.activeWorkerCount).toBe(1);
    expect(spawned).toHaveLength(1);

    // Sanitized worker environment excludes secrets and SSH_AUTH_SOCK
    const workerEnv = spawned[0]!.context.env;
    expect(workerEnv.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(workerEnv.GIT_TERMINAL_PROMPT).toBe("0");
    expect(workerEnv.ELO_PLUGIN_ID).toBe("acme.jira-sync");
    expect(workerEnv.SSH_AUTH_SOCK).toBeUndefined();
    expect(workerEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();

    // Reverse host-call capability gate allows declared+granted capability and denies undeclared capability
    const signal = new AbortController().signal;
    const allowedOutcome = await spawned[0]!.context.executeHostCall("notifications.show", { title: "Hi" }, signal);
    expect(allowedOutcome).toEqual({ ok: true, value: { sent: true } });

    const deniedOutcome = await spawned[0]!.context.executeHostCall("hosts.list", {}, signal);
    expect(deniedOutcome).toMatchObject({ ok: false, code: "capability_denied" });

    // Revoking a grant immediately stops the active worker
    host.updatePermissionGrants("acme.jira-sync", ["storage:own"]);
    expect(host.activeWorkerCount).toBe(0);
    expect(spawned[0]!.dispose).toHaveBeenCalledWith("disable");
  });

  it("isolates crashes per plugin with bounded restarts without affecting healthy sibling plugins", async () => {
    vi.useFakeTimers();
    const workersByPlugin = new Map<string, FakeWorker[]>();
    const host = new ExternalPluginWorkerHost({
      supervision: { maxRestarts: 1, backoffMs: [100] },
      spawnWorker: vi.fn(async (ctx) => {
        const w = createFakeWorker(ctx);
        const list = workersByPlugin.get(ctx.pluginKey) ?? [];
        list.push(w);
        workersByPlugin.set(ctx.pluginKey, list);
        return w;
      }),
    });

    host.registerPlugin({
      rawManifest: validManifest({ id: "flaky" }),
      rootDir: "/plugins/flaky",
      dataDir: "/data/flaky",
      enabled: true,
      grantedCapabilities: ["storage:own", "notifications:show"],
    });
    host.registerPlugin({
      rawManifest: validManifest({ id: "healthy" }),
      rootDir: "/plugins/healthy",
      dataDir: "/data/healthy",
      enabled: true,
      grantedCapabilities: ["storage:own", "notifications:show"],
    });

    await host.invoke("acme.flaky", "ping", {});
    await host.invoke("acme.healthy", "ping", {});
    expect(host.activeWorkerCount).toBe(2);

    // Crash #1 -> restarts after 100ms
    workersByPlugin.get("acme.flaky")![0]!.emitExit(1);
    expect(host.getPluginState("acme.flaky")).toBe("restarting");
    expect(host.getPluginState("acme.healthy")).toBe("running");

    await vi.advanceTimersByTimeAsync(120);
    expect(workersByPlugin.get("acme.flaky")).toHaveLength(2);
    expect(host.getPluginState("acme.flaky")).toBe("running");

    // Crash #2 exceeds maxRestarts=1 -> isolated in errored state
    workersByPlugin.get("acme.flaky")![1]!.emitExit(1);
    expect(host.getPluginState("acme.flaky")).toBe("errored");
    await expect(host.invoke("acme.flaky", "ping", {})).rejects.toMatchObject({ code: "PLUGIN_ERRORED" });

    // Sibling plugin remains completely unaffected and responsive
    expect(await host.invoke("acme.healthy", "ping", { ok: true })).toEqual({
      plugin: "acme.healthy",
      method: "ping",
      params: { ok: true },
    });

    await host.disposeAll();
    expect(host.activeWorkerCount).toBe(0);
  });

  it("reclaims idle workers automatically when idleShutdownMs expires", async () => {
    vi.useFakeTimers();
    const spawned: FakeWorker[] = [];
    const host = new ExternalPluginWorkerHost({
      spawnWorker: vi.fn(async (ctx) => {
        const w = createFakeWorker(ctx);
        spawned.push(w);
        return w;
      }),
    });

    host.registerPlugin({
      rawManifest: validManifest({ idleShutdownMs: 200 }),
      rootDir: "/plugins/idle",
      dataDir: "/data/idle",
      enabled: true,
      grantedCapabilities: ["storage:own", "notifications:show"],
    });

    await host.invoke("acme.jira-sync", "ping", {});
    expect(host.activeWorkerCount).toBe(1);

    await vi.advanceTimersByTimeAsync(250);
    expect(host.activeWorkerCount).toBe(0);
    expect(spawned[0]!.dispose).toHaveBeenCalledWith("idle");
  });

  it("starts the idle timer only after the last overlapping request settles", async () => {
    vi.useFakeTimers();
    let finishLongRequest!: (result: string) => void;
    const longResult = new Promise<string>((resolve) => { finishLongRequest = resolve; });
    const request = vi.fn((method: string) => method === "long" ? longResult : Promise.resolve("short result"));
    const dispose = vi.fn(async () => undefined);
    const spawnWorker = vi.fn(async (ctx: ExternalWorkerSpawnContext) => ({ ...createFakeWorker(ctx), request, dispose }));
    const host = new ExternalPluginWorkerHost({ spawnWorker });
    host.registerPlugin({
      rawManifest: validManifest({ idleShutdownMs: 200 }),
      rootDir: "/plugins/acme.jira-sync",
      dataDir: "/data/acme.jira-sync",
      enabled: true,
      grantedCapabilities: ["storage:own", "notifications:show"],
    });

    const longRequest = host.invoke("acme.jira-sync", "long", {});
    await expect(host.invoke("acme.jira-sync", "short", {})).resolves.toBe("short result");
    expect(request.mock.calls).toEqual([
      ["long", {}, 30_000, "acme.jira-sync:long", undefined],
      ["short", {}, 30_000, "acme.jira-sync:short", undefined],
    ]);
    expect(spawnWorker).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(400);
    expect(dispose).not.toHaveBeenCalled();
    expect(host.activeWorkerCount).toBe(1);

    finishLongRequest("long result");
    await expect(longRequest).resolves.toBe("long result");
    await vi.advanceTimersByTimeAsync(199);
    expect(dispose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(dispose).toHaveBeenCalledExactlyOnceWith("idle");
    expect(host.activeWorkerCount).toBe(0);
  });

  it("buildExternalWorkerEnv only forwards allowlisted variables", () => {
    const env = buildExternalWorkerEnv(
      { PATH: "/bin", HOME: "/h", SECRET_TOKEN: "nope", ELO_INTERNAL: "nope" },
      { pluginKey: "acme.p", dataDir: "/d" },
    );
    expect(env).toEqual({
      PATH: "/bin",
      HOME: "/h",
      GIT_TERMINAL_PROMPT: "0",
      ELECTRON_RUN_AS_NODE: "1",
      ELO_PLUGIN_ID: "acme.p",
      ELO_PLUGIN_DATA_DIR: "/d",
    });
  });

  it("P1-11: invalidates in-flight spawn and disposes stale worker if disabled during startup, and blocks reverse calls", async () => {
    let resolveFirstSpawn!: (worker: FakeWorker) => void;
    let capturedContext!: ExternalWorkerSpawnContext;
    const executeHostCall = vi.fn(async () => ({ ok: true as const, value: { ok: true } }));

    const host = new ExternalPluginWorkerHost({
      spawnWorker: vi.fn((ctx) => {
        capturedContext = ctx;
        return new Promise<PluginWorkerHandle>((resolve) => {
          resolveFirstSpawn = resolve;
        });
      }),
      executeHostCall,
    });

    host.registerPlugin({
      rawManifest: validManifest(),
      rootDir: "/plugins/acme.jira-sync",
      dataDir: "/data/acme.jira-sync",
      enabled: true,
      grantedCapabilities: ["storage:own", "notifications:show"],
    });

    // Begin invoke -> spawnWorker is now mid-flight
    const invokePromise = host.invoke("acme.jira-sync", "command.run", { step: 1 });
    await vi.waitFor(() => expect(capturedContext).toBeDefined());

    // Disable plugin while spawnWorker is still pending
    await host.disablePlugin("acme.jira-sync");

    // A reverse host call attempted by the stale worker while/after disabled MUST be denied
    const signal = new AbortController().signal;
    const deniedOutcome = await capturedContext.executeHostCall("notifications.show", { title: "Late" }, signal);
    expect(deniedOutcome).toMatchObject({ ok: false, code: "not_permitted" });
    expect(executeHostCall).not.toHaveBeenCalled();

    // Now the mid-flight spawn finally resolves -> stale worker MUST be disposed immediately
    const staleWorker = createFakeWorker(capturedContext);
    resolveFirstSpawn(staleWorker);

    await expect(invokePromise).rejects.toMatchObject({ code: "PLUGIN_DISABLED" });
    expect(staleWorker.dispose).toHaveBeenCalledWith("disable");
    expect(host.activeWorkerCount).toBe(0);
    expect(host.getPluginState("acme.jira-sync")).toBe("inactive");
  });

  it("P1-11: generation counter rejects stale worker even if plugin is re-enabled before old spawn settles", async () => {
    let resolveSpawn1!: (worker: FakeWorker) => void;
    const spawnedContexts: ExternalWorkerSpawnContext[] = [];
    const executeHostCall = vi.fn(async () => ({ ok: true as const, value: "ok" }));

    const host = new ExternalPluginWorkerHost({
      spawnWorker: vi.fn((ctx) => {
        spawnedContexts.push(ctx);
        if (spawnedContexts.length === 1) {
          return new Promise<PluginWorkerHandle>((resolve) => {
            resolveSpawn1 = resolve;
          });
        }
        return Promise.resolve(createFakeWorker(ctx));
      }),
      executeHostCall,
    });

    host.registerPlugin({
      rawManifest: validManifest(),
      rootDir: "/plugins/acme.jira-sync",
      dataDir: "/data/acme.jira-sync",
      enabled: true,
      grantedCapabilities: ["storage:own", "notifications:show"],
    });

    const firstInvoke = host.invoke("acme.jira-sync", "ping", { gen: 1 });
    await vi.waitFor(() => expect(spawnedContexts).toHaveLength(1));

    // Disable then re-enable before spawn #1 resolves -> generation bumped
    await host.disablePlugin("acme.jira-sync");
    await host.setPluginEnabled("acme.jira-sync", true);

    // Start new generation worker (#2)
    const secondResult = await host.invoke("acme.jira-sync", "ping", { gen: 2 });
    expect(secondResult).toEqual({ plugin: "acme.jira-sync", method: "ping", params: { gen: 2 } });
    expect(host.activeWorkerCount).toBe(1);

    // Old spawn #1 resolves late -> disposed immediately and cannot invoke host calls
    const staleWorker1 = createFakeWorker(spawnedContexts[0]!);
    resolveSpawn1(staleWorker1);
    await expect(firstInvoke).rejects.toMatchObject({ code: "PLUGIN_DISABLED" });
    expect(staleWorker1.dispose).toHaveBeenCalledWith("disable");
    expect(host.activeWorkerCount).toBe(1);

    const signal = new AbortController().signal;
    expect(await spawnedContexts[0]!.executeHostCall("notifications.show", {}, signal)).toMatchObject({
      ok: false,
      code: "not_permitted",
    });
    expect(await spawnedContexts[1]!.executeHostCall("notifications.show", {}, signal)).toEqual({
      ok: true,
      value: "ok",
    });
    expect(executeHostCall).toHaveBeenCalledTimes(1);

    await host.disposeAll();
  });
});
