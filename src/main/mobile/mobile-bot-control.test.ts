import { describe, expect, it, vi } from "vitest";
import { defaultCoreSettings } from "../../shared/execution-contracts";
import { CoreDatabase } from "../core/database";
import { ExecutionStore } from "../executions/ExecutionStore";
import { createMobileBotControlHandlers, saveMobileBotControlSettings, type MobileBotControlDependencies } from "./mobile-bot-control";

const privateDetails = "test-token-123 at /Users/test/.moshi/private.sqlite";

function setup() {
  const settings = {
    ...defaultCoreSettings,
    proxy: "http://user:test-password@proxy.example.test:8080",
    dispatchRules: privateDetails,
    secret: privateDetails,
  };
  const state = { botsEnabled: true, pausedAll: false, activeExecutionCount: 2 };
  const deps = {
    getSettings: vi.fn<MobileBotControlDependencies["getSettings"]>(() => settings),
    saveSettings: vi.fn<MobileBotControlDependencies["saveSettings"]>(async (patch) => {
      Object.assign(settings, patch);
      return { token: privateDetails };
    }),
    getBotsEnabled: vi.fn(() => state.botsEnabled),
    getPausedAll: vi.fn(() => state.pausedAll),
    getActiveExecutionCount: vi.fn<MobileBotControlDependencies["getActiveExecutionCount"]>(() => state.activeExecutionCount),
    setPausedAll: vi.fn(async (paused: boolean) => { state.pausedAll = paused; }),
  };
  return { deps, settings, state, handlers: createMobileBotControlHandlers(deps) };
}

describe("mobile Bot controls", () => {
  it("returns only the public contract and reads live settings and state on every call", async () => {
    const { handlers, settings, state } = setup();
    const snapshot = await handlers.get();
    expect(snapshot).toStrictEqual({
      botsEnabled: true,
      keepMacAwake: true,
      resumeAfterRestart: true,
      continueAfterUsageReset: true,
      maxRounds: 30,
      maxMinutes: 480,
      maxConcurrent: 3,
      pausedAll: false,
      activeExecutionCount: 2,
    });
    expect(JSON.stringify(snapshot)).not.toMatch(/test-token|test-password|private\.sqlite/);

    Object.assign(settings, {
      preventSleep: false, resumeWorkOnRestart: false, autoContinueAfterUsageLimit: false,
      maxRounds: 350, maxDurationHours: 30.5, groupMaxConcurrent: 8,
    });
    Object.assign(state, { botsEnabled: false, pausedAll: true, activeExecutionCount: 5 });
    await expect(handlers.get()).resolves.toStrictEqual({
      botsEnabled: false,
      keepMacAwake: false,
      resumeAfterRestart: false,
      continueAfterUsageReset: false,
      maxRounds: 350,
      maxMinutes: 1830,
      maxConcurrent: 8,
      pausedAll: true,
      activeExecutionCount: 5,
    });
  });

  it("normalizes unusable stored budgets and execution counts", async () => {
    const { handlers, settings, state } = setup();
    Object.assign(settings, { maxRounds: NaN, maxDurationHours: Infinity, groupMaxConcurrent: -1 });
    for (const invalidCount of [-1, 2.5, NaN, Infinity]) {
      state.activeExecutionCount = invalidCount;
      await expect(handlers.get()).resolves.toMatchObject({
        maxRounds: 30, maxMinutes: 480, maxConcurrent: 3, activeExecutionCount: 0,
      });
    }
  });

  it("maps partial updates to runtime fields and reads back the persisted settings", async () => {
    const { deps, handlers, settings } = setup();
    const original = { ...settings };
    await expect(handlers.save({ keepMacAwake: false, maxMinutes: 73 })).resolves.toMatchObject({
      keepMacAwake: false, maxMinutes: 73, maxRounds: 30, resumeAfterRestart: true, maxConcurrent: 3,
    });
    expect(deps.saveSettings).toHaveBeenCalledExactlyOnceWith({ preventSleep: false, maxDurationHours: 73 / 60 });
    expect(settings).toStrictEqual({ ...original, preventSleep: false, maxDurationHours: 73 / 60 });

    const saved = await handlers.save({ resumeAfterRestart: false, continueAfterUsageReset: false, maxConcurrent: 7 });
    expect(saved).toMatchObject({ resumeAfterRestart: false, continueAfterUsageReset: false, maxConcurrent: 7 });
    expect(saved).toStrictEqual(await handlers.get());
    expect(deps.saveSettings).toHaveBeenLastCalledWith({
      resumeWorkOnRestart: false, autoContinueAfterUsageLimit: false, groupMaxConcurrent: 7,
    });
    expect(settings.proxy).toBe(original.proxy);
    expect(settings.secret).toBe(original.secret);
  });

  it("returns a fresh snapshot for an empty patch without writing", async () => {
    const { deps, handlers, state } = setup();
    state.activeExecutionCount = 4;
    await expect(handlers.save({})).resolves.toMatchObject({ activeExecutionCount: 4 });
    expect(deps.saveSettings).not.toHaveBeenCalled();
  });

  it("persists both bounds through the real execution settings store without changing unrelated settings", async () => {
    const database = new CoreDatabase(":memory:");
    try {
      const store = new ExecutionStore(database, () => new Date("2026-12-12T04:00:00Z"));
      const original = store.saveSettings({ ...store.settings(), proxy: "http://127.0.0.1:7890", dispatchRules: privateDetails });
      const { deps } = setup();
      const handlers = createMobileBotControlHandlers({
        ...deps,
        getSettings: () => store.settings(),
        saveSettings: (patch) => saveMobileBotControlSettings(database, patch),
        getActiveExecutionCount: () => store.active().length,
      });
      const minimum = { maxRounds: 1, maxMinutes: 1, maxConcurrent: 1 };
      await expect(handlers.save(minimum)).resolves.toMatchObject({ ...minimum, activeExecutionCount: 0 });
      expect(store.settings()).toStrictEqual({ ...original, maxRounds: 1, maxDurationHours: 1 / 60, groupMaxConcurrent: 1 });
      const execution = store.create({ botId: "bot", conversationId: "chat", hostId: "local", target: "repo", goal: "inspect" });
      expect(execution).toMatchObject({ maxRounds: 1, deadlineAt: "2026-12-12T04:01:00.000Z" });
      await expect(handlers.save({ keepMacAwake: false })).resolves.toMatchObject({ ...minimum, keepMacAwake: false, activeExecutionCount: 1 });
      expect(store.settings().maxDurationHours).toBe(1 / 60);

      const maximum = { maxRounds: 500, maxMinutes: 4320, maxConcurrent: 20 };
      await expect(handlers.save(maximum)).resolves.toMatchObject(maximum);
      expect(store.settings()).toStrictEqual({ ...original, preventSleep: false, maxRounds: 500, maxDurationHours: 72, groupMaxConcurrent: 20 });
    } finally {
      database.close();
    }
  });

  it.each([
    ["maxRounds", 500],
    ["maxMinutes", 4320],
    ["maxConcurrent", 20],
  ] as const)("rejects invalid %s values before applying any of the patch", async (field, max) => {
    const { deps, handlers } = setup();
    for (const value of [-1, 0, max + 1, 1.5, Infinity, NaN, "10", true, null, undefined]) {
      await expect(handlers.save({ keepMacAwake: false, [field]: value })).rejects.toThrow(
        `${field} must be an integer between 1 and ${max}.`,
      );
    }
    expect(deps.saveSettings).not.toHaveBeenCalled();
  });

  it("rejects invalid switches, extra fields, and malformed save requests", async () => {
    const { deps, handlers } = setup();
    for (const input of [
      null, undefined, [], true, new Date(), Object.create({ keepMacAwake: true }),
      { keepMacAwake: "true" }, { resumeAfterRestart: 1 }, { continueAfterUsageReset: null },
      { keepMacAwake: undefined }, { botsEnabled: false }, { pausedAll: true }, { token: privateDetails },
      JSON.parse('{"__proto__":{"keepMacAwake":true}}'),
    ]) {
      await expect(handlers.save(input)).rejects.toThrow(Error);
    }
    expect(deps.saveSettings).not.toHaveBeenCalled();
  });

  it("pauses and resumes through the runtime and returns its updated state", async () => {
    const { deps, handlers, state } = setup();
    deps.setPausedAll.mockImplementation(async (paused) => {
      await Promise.resolve();
      state.pausedAll = paused;
      state.activeExecutionCount = paused ? 0 : 2;
    });
    await expect(handlers.setPausedAll({ paused: true })).resolves.toMatchObject({ pausedAll: true, activeExecutionCount: 0 });
    await expect(handlers.setPausedAll({ paused: false })).resolves.toMatchObject({ pausedAll: false, activeExecutionCount: 2 });
    expect(deps.setPausedAll.mock.calls).toEqual([[true], [false]]);
    expect(deps.saveSettings).not.toHaveBeenCalled();
  });

  it("rejects malformed pause requests without calling the runtime", async () => {
    const { deps, handlers } = setup();
    for (const input of [null, [], true, {}, { paused: "false" }, { paused: null }, { paused: true, maxRounds: 3 }]) {
      await expect(handlers.setPausedAll(input)).rejects.toThrow(Error);
    }
    expect(deps.setPausedAll).not.toHaveBeenCalled();
  });

  it("orders concurrent mutations and their returned snapshots", async () => {
    const { deps, handlers, state } = setup();
    let finishPause!: () => void;
    const pauseGate = new Promise<void>((resolve) => { finishPause = resolve; });
    deps.setPausedAll.mockImplementationOnce(async (paused) => {
      await pauseGate;
      state.pausedAll = paused;
    });

    const pause = handlers.setPausedAll({ paused: true });
    const save = handlers.save({ maxRounds: 40 });
    const resume = handlers.setPausedAll({ paused: false });
    await Promise.resolve();
    expect(deps.setPausedAll.mock.calls).toEqual([[true]]);
    expect(deps.saveSettings).not.toHaveBeenCalled();
    finishPause();

    await expect(pause).resolves.toMatchObject({ pausedAll: true, maxRounds: 30 });
    await expect(save).resolves.toMatchObject({ pausedAll: true, maxRounds: 40 });
    await expect(resume).resolves.toMatchObject({ pausedAll: false, maxRounds: 40 });
  });

  it("sanitizes sync and async dependency failures and allows subsequent operations", async () => {
    const { deps, handlers } = setup();
    const failure = new Error(privateDetails);
    deps.getSettings.mockImplementationOnce(() => { throw failure; });
    await expect(handlers.get()).rejects.toThrow(/^Could not read Bot controls on the Mac\.$/);
    deps.getActiveExecutionCount.mockRejectedValueOnce(privateDetails);
    await expect(handlers.get()).rejects.toThrow(/^Could not read Bot controls on the Mac\.$/);
    deps.getPausedAll.mockImplementationOnce(() => { throw failure; });
    await expect(handlers.get()).rejects.toThrow(/^Could not read Bot controls on the Mac\.$/);

    deps.saveSettings.mockRejectedValueOnce(failure);
    const failedSave = handlers.save({ maxRounds: 42 });
    await expect(failedSave).rejects.toThrow(/^Could not save Bot controls on the Mac\.$/);
    await expect(failedSave).rejects.not.toHaveProperty("cause");
    await expect(handlers.save({ maxRounds: 42 })).resolves.toMatchObject({ maxRounds: 42 });

    deps.setPausedAll.mockImplementationOnce(() => { throw failure; });
    await expect(handlers.setPausedAll({ paused: true })).rejects.toThrow(/^Could not change Bot pause state on the Mac\.$/);
    await expect(handlers.setPausedAll({ paused: true })).resolves.toMatchObject({ pausedAll: true });
  });
});
