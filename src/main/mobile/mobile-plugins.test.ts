import { afterEach, describe, expect, it, vi } from "vitest";
import { ACTIVITY_REDACTED } from "../../shared/activity";
import { createMobilePluginsHandlers, type MobilePluginCatalogEntry } from "./mobile-plugins";

const workerKey = "moshi.knowledge";
const panelKey = "moshi.panel-only";
const restartTime = "2026-12-12T09:00:00.000Z";
const privatePath = "/Users/alice/Library/Application Support/Moshi/plugins/worker.mjs";
const privateToken = "sk-abcdefghijklmnopqrstuvwxyz123456";
const workerFailure = `Error loading ${privatePath} with ${privateToken}\n    at run (${privatePath}:12:34)`;

function setup() {
  const worker: MobilePluginCatalogEntry = {
    key: workerKey, name: "Knowledge", version: "0.1.0", enabled: true, hasWorker: true, workerState: "running",
  };
  const panel: MobilePluginCatalogEntry = {
    key: panelKey, name: "Panel only", enabled: true, hasWorker: false, workerState: "stopped",
  };
  const catalog = [worker, panel];
  const listBundledPlugins = vi.fn(() => catalog);
  const restartWorker = vi.fn(async () => {
    worker.workerState = "running";
    worker.workerError = undefined;
  });
  const setEnabled = vi.fn(async (key: string, enabled: boolean) => {
    const plugin = catalog.find((entry) => entry.key === key)!;
    plugin.enabled = enabled;
    plugin.workerState = enabled && plugin.hasWorker ? "starting" : "stopped";
  });
  const handlers = createMobilePluginsHandlers({ listBundledPlugins, restartWorker, setEnabled });
  return { handlers, catalog, worker, panel, listBundledPlugins, restartWorker, setEnabled };
}

afterEach(() => vi.useRealTimers());

describe("mobile bundled plugin handlers", () => {
  it("projects the live catalog to the mobile fields", () => {
    const { handlers, catalog, worker, panel } = setup();
    Object.assign(worker, { id: "knowledge", settingValues: { dataDir: privatePath, token: privateToken } });
    panel.workerError = workerFailure;
    expect(handlers.list()).toStrictEqual({
      plugins: [
        {
          id: workerKey, name: "Knowledge", version: "0.1.0", enabled: true, hasWorker: true,
          workerState: "running", workerError: null, lastRestartAt: null,
        },
        {
          id: panelKey, name: "Panel only", version: null, enabled: true, hasWorker: false,
          workerState: "none", workerError: null, lastRestartAt: null,
        },
      ],
    });
    catalog.length = 0;
    expect(handlers.list()).toStrictEqual({ plugins: [] });
  });

  it.each([
    ["running", "running"], ["starting", "starting"], ["restarting", "starting"], ["errored", "error"],
    ["stopped", "stopped"], ["draining", "stopped"], ["idle", "stopped"],
  ] as const)("maps the runtime state %s to %s", (state, expected) => {
    const { handlers, worker } = setup();
    worker.workerState = state;
    expect(handlers.list().plugins[0]?.workerState).toBe(expected);
  });

  it.each(["running", "errored"] as const)("restarts a %s worker and reports the updated status", async (state) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(restartTime));
    const { handlers, restartWorker, worker } = setup();
    worker.workerState = state;
    worker.workerError = "后台程序意外退出（退出码 1）";

    const result = await handlers.restartWorker({ pluginId: workerKey });

    expect(restartWorker).toHaveBeenCalledExactlyOnceWith(workerKey);
    expect(result).toStrictEqual({
      ok: true,
      plugin: {
        id: workerKey, name: "Knowledge", version: "0.1.0", enabled: true, hasWorker: true,
        workerState: "running", workerError: null, lastRestartAt: restartTime,
      },
    });
    expect(handlers.list().plugins[0]).toStrictEqual(result.plugin);
    expect(handlers.list().plugins[1]?.lastRestartAt).toBeNull();
  });

  it("rejects unknown keys and rechecks the current catalog before every action", async () => {
    const { handlers, catalog, restartWorker, setEnabled } = setup();
    expect(handlers.list().plugins[0]?.id).toBe(workerKey);
    catalog.shift();
    await expect(handlers.restartWorker({ pluginId: workerKey })).rejects.toThrow("Unknown bundled plugin.");
    await expect(handlers.toggle({ pluginId: workerKey, enabled: false })).rejects.toThrow("Unknown bundled plugin.");
    expect(restartWorker).not.toHaveBeenCalled();
    expect(setEnabled).not.toHaveBeenCalled();
  });

  it("rejects a restart for a plugin without a worker", async () => {
    const { handlers, restartWorker } = setup();
    await expect(handlers.restartWorker({ pluginId: panelKey })).rejects.toThrow("This plugin has no background worker.");
    expect(restartWorker).not.toHaveBeenCalled();
  });

  it("rejects a restart for a disabled plugin", async () => {
    const { handlers, worker, restartWorker } = setup();
    worker.enabled = false;
    await expect(handlers.restartWorker({ pluginId: workerKey })).rejects.toThrow("Enable the plugin before restarting its worker.");
    expect(restartWorker).not.toHaveBeenCalled();
  });

  it.each(["../knowledge", "moshi..knowledge", "moshi/knowledge", "moshi\\knowledge", "moshi.knowledge\n", "a".repeat(130), "", 42])(
    "rejects unsafe plugin IDs for both actions even if present in the catalog (%j)", async (id) => {
      const { handlers, worker, restartWorker, setEnabled } = setup();
      Object.assign(worker, { key: id });
      expect(handlers.list().plugins.map((plugin) => plugin.id)).toEqual([panelKey]);
      await expect(handlers.restartWorker({ pluginId: id })).rejects.toThrow("Invalid plugin request.");
      await expect(handlers.toggle({ pluginId: id, enabled: true })).rejects.toThrow("Invalid plugin request.");
      expect(restartWorker).not.toHaveBeenCalled();
      expect(setEnabled).not.toHaveBeenCalled();
    },
  );

  it("validates the request shape and requires a boolean enabled flag", async () => {
    const { handlers, setEnabled, restartWorker } = setup();
    for (const input of [null, [], {}, { pluginId: workerKey, enabled: "false" }, { pluginId: workerKey, enabled: 0 }, { pluginId: workerKey }]) {
      await expect(handlers.toggle(input)).rejects.toThrow("Invalid plugin request.");
    }
    await expect(handlers.restartWorker({ pluginId: workerKey, enabled: false })).rejects.toThrow("Invalid plugin request.");
    await expect(handlers.restartWorker(Object.create({ pluginId: workerKey }))).rejects.toThrow("Invalid plugin request.");
    expect(setEnabled).not.toHaveBeenCalled();
    expect(restartWorker).not.toHaveBeenCalled();
  });

  it("toggles a plugin in both directions and reports its current health", async () => {
    const { handlers, setEnabled, restartWorker } = setup();
    await expect(handlers.toggle({ pluginId: workerKey, enabled: false })).resolves.toMatchObject({
      ok: true, plugin: { id: workerKey, enabled: false, workerState: "stopped", lastRestartAt: null },
    });
    await expect(handlers.toggle({ pluginId: workerKey, enabled: true })).resolves.toMatchObject({
      ok: true, plugin: { id: workerKey, enabled: true, workerState: "starting", lastRestartAt: null },
    });
    expect(setEnabled.mock.calls).toEqual([[workerKey, false], [workerKey, true]]);
    expect(restartWorker).not.toHaveBeenCalled();
  });

  it("allows toggling a plugin without a worker", async () => {
    const { handlers, setEnabled } = setup();
    await expect(handlers.toggle({ pluginId: panelKey, enabled: false })).resolves.toMatchObject({
      ok: true, plugin: { id: panelKey, enabled: false, hasWorker: false, workerState: "none" },
    });
    expect(setEnabled).toHaveBeenCalledExactlyOnceWith(panelKey, false);
  });

  it("revalidates a queued restart after disabling the same plugin", async () => {
    const { handlers, worker, setEnabled, restartWorker } = setup();
    let finishDisable!: () => void;
    const pendingDisable = new Promise<void>((resolve) => { finishDisable = resolve; });
    setEnabled.mockImplementationOnce(async () => {
      await pendingDisable;
      worker.enabled = false;
      worker.workerState = "stopped";
    });

    const disabling = handlers.toggle({ pluginId: workerKey, enabled: false });
    const restarting = handlers.restartWorker({ pluginId: workerKey });
    const rejected = expect(restarting).rejects.toThrow("Enable the plugin before restarting its worker.");
    await handlers.toggle({ pluginId: panelKey, enabled: false });
    expect(restartWorker).not.toHaveBeenCalled();
    finishDisable();
    await disabling;
    await rejected;
    expect(restartWorker).not.toHaveBeenCalled();
  });

  it.each([
    "后台程序意外退出（退出码 1）",
    "后台程序意外退出（SIGKILL）",
    `后台程序启动失败：[plugin:${workerKey}] worker did not become ready within 30000ms`,
  ])("keeps a recognized runtime diagnostic (%s)", (diagnostic) => {
    const { handlers, worker } = setup();
    worker.workerError = diagnostic;
    expect(handlers.list().plugins[0]?.workerError).toBe(diagnostic);
  });

  it.each([
    [workerFailure, ACTIVITY_REDACTED],
    ["Authorization: Bearer plugin-test-token", ACTIVITY_REDACTED],
    ["Provider returned %73%6B%2Dabcdefghijklmnopqrstuvwxyz123456", ACTIVITY_REDACTED],
    [`后台程序启动失败：ENOENT: open '${privatePath}'`, "Worker failed to start. See plugin logs on the Mac."],
    ["Cannot load C:\\Moshi\\private\\worker.mjs", "Worker failed. See plugin logs on the Mac."],
    ["Error: handshake failed\n    at run (worker.mjs:12:34)", "Worker failed. See plugin logs on the Mac."],
    ["Opaque worker output: unlabeled-test-credential", "Worker failed. See plugin logs on the Mac."],
    ["Error: " + "a".repeat(300) + workerFailure, "Worker failed. See plugin logs on the Mac."],
  ])("sanitizes worker diagnostics (%j)", (diagnostic, expected) => {
    const { handlers, worker } = setup();
    worker.workerState = "errored";
    worker.workerError = diagnostic;
    expect(handlers.list().plugins[0]).toMatchObject({ workerState: "error", workerError: expected });
    expect(expected.length).toBeLessThanOrEqual(240);
  });

  it("returns sanitized worker health when a reset resolves but the new worker crashes", async () => {
    const { handlers, restartWorker, worker } = setup();
    restartWorker.mockImplementationOnce(async () => {
      worker.workerState = "errored";
      worker.workerError = workerFailure;
    });
    await expect(handlers.restartWorker({ pluginId: workerKey })).resolves.toMatchObject({
      ok: false, plugin: { workerState: "error", workerError: ACTIVITY_REDACTED, lastRestartAt: null },
    });
  });

  it("throws public errors without causes or stacks and allows a failed restart to be retried", async () => {
    const { handlers, listBundledPlugins, restartWorker, setEnabled } = setup();
    const privateError = new Error(workerFailure, { cause: new Error(privatePath) });
    listBundledPlugins.mockImplementationOnce(() => { throw privateError; });
    restartWorker.mockRejectedValueOnce(privateError);
    setEnabled.mockImplementationOnce(() => { throw privateError; });

    const cases = [
      [async () => handlers.list(), "Could not list bundled plugins on the Mac."],
      [() => handlers.restartWorker({ pluginId: workerKey }), "Could not restart the plugin worker on the Mac."],
      [() => handlers.toggle({ pluginId: workerKey, enabled: false }), "Could not change the plugin's enabled state on the Mac."],
    ] as const;
    for (const [run, message] of cases) {
      const failure: unknown = await run().catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).toHaveProperty("message", message);
      expect((failure as Error).stack).toBeUndefined();
      expect((failure as Error).cause).toBeUndefined();
    }
    expect(handlers.list().plugins[0]?.lastRestartAt).toBeNull();
    await expect(handlers.restartWorker({ pluginId: workerKey })).resolves.toMatchObject({ ok: true });
  });
});
