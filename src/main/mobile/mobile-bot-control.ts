import { defaultCoreSettings, type CoreSettings } from "../../shared/execution-contracts";
import type { CoreDatabase } from "../core/database";

export interface MobileBotControlSnapshot {
  botsEnabled: boolean;
  keepMacAwake: boolean;
  resumeAfterRestart: boolean;
  continueAfterUsageReset: boolean;
  maxRounds: number;
  maxMinutes: number;
  maxConcurrent: number;
  pausedAll: boolean;
  activeExecutionCount: number;
}

const runtimeSettingKeys = [
  "preventSleep", "resumeWorkOnRestart", "autoContinueAfterUsageLimit",
  "maxRounds", "maxDurationHours", "groupMaxConcurrent",
] as const satisfies ReadonlyArray<keyof CoreSettings>;

type RuntimeSettings = Pick<CoreSettings, (typeof runtimeSettingKeys)[number]>;
type RuntimeSettingsPatch = Partial<RuntimeSettings>;
type MaybePromise<T> = T | Promise<T>;

export interface MobileBotControlDependencies {
  getSettings(): MaybePromise<RuntimeSettings>;
  /** Applies the patch to live settings, including any runtime updates triggered by a save. */
  saveSettings(patch: RuntimeSettingsPatch): unknown;
  getBotsEnabled(): MaybePromise<boolean>;
  getPausedAll(): MaybePromise<boolean>;
  getActiveExecutionCount(): MaybePromise<number>;
  /** Controls both active executions and scheduled work. */
  setPausedAll(paused: boolean): MaybePromise<void>;
}

/**
 * Persists a validated patch in the settings read by ExecutionStore.
 * Shares the same stored runtime settings with desktop saves.
 */
export function saveMobileBotControlSettings(database: CoreDatabase, patch: RuntimeSettingsPatch): void {
  database.transaction(() => {
    const write = database.db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
    for (const key of runtimeSettingKeys) {
      const value = patch[key];
      if (value !== undefined) write.run(key, JSON.stringify(value));
    }
  });
}

function requireFields(input: unknown, allowed: readonly string[], message: string): Record<string, unknown> {
  if (typeof input !== "object" || input === null) throw new Error(message);
  let fields: Record<string, unknown>;
  try {
    const prototype = Object.getPrototypeOf(input);
    if (prototype !== Object.prototype && prototype !== null) throw new Error();
    fields = Object.fromEntries(Object.entries(input));
  } catch {
    throw new Error(message);
  }
  if (Object.keys(fields).some((key) => !allowed.includes(key))) throw new Error(message);
  return fields;
}

function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${field} must be a boolean.`);
  return value;
}

function requireBudget(value: unknown, field: string, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${field} must be an integer between 1 and ${max}.`);
  }
  return value;
}

function readPatch(input: unknown): RuntimeSettingsPatch {
  const fields = requireFields(input, [
    "keepMacAwake", "resumeAfterRestart", "continueAfterUsageReset", "maxRounds", "maxMinutes", "maxConcurrent",
  ], "Invalid Bot control settings.");
  const patch: RuntimeSettingsPatch = {};
  if (Object.hasOwn(fields, "keepMacAwake")) patch.preventSleep = requireBoolean(fields.keepMacAwake, "keepMacAwake");
  if (Object.hasOwn(fields, "resumeAfterRestart")) patch.resumeWorkOnRestart = requireBoolean(fields.resumeAfterRestart, "resumeAfterRestart");
  if (Object.hasOwn(fields, "continueAfterUsageReset")) patch.autoContinueAfterUsageLimit = requireBoolean(fields.continueAfterUsageReset, "continueAfterUsageReset");
  if (Object.hasOwn(fields, "maxRounds")) patch.maxRounds = requireBudget(fields.maxRounds, "maxRounds", 500);
  if (Object.hasOwn(fields, "maxMinutes")) patch.maxDurationHours = requireBudget(fields.maxMinutes, "maxMinutes", 4320) / 60;
  if (Object.hasOwn(fields, "maxConcurrent")) patch.groupMaxConcurrent = requireBudget(fields.maxConcurrent, "maxConcurrent", 20);
  return patch;
}

function normalizeBudget(value: unknown, fallback: number, scale = 1): number {
  if (typeof value !== "number" || value <= 0) return fallback;
  const rounded = Math.round(value * scale);
  return Number.isSafeInteger(rounded) ? Math.max(1, rounded) : fallback;
}

async function withPublicError<T>(operation: () => MaybePromise<T>, message: string): Promise<T> {
  try {
    return await operation();
  } catch {
    throw new Error(message);
  }
}

export function createMobileBotControlHandlers(deps: MobileBotControlDependencies) {
  let writes = Promise.resolve();

  const get = (): Promise<MobileBotControlSnapshot> => withPublicError(async () => {
    const [settings, botsEnabled, pausedAll, activeExecutionCount] = await Promise.all([
      Promise.resolve().then(() => deps.getSettings()),
      Promise.resolve().then(() => deps.getBotsEnabled()),
      Promise.resolve().then(() => deps.getPausedAll()),
      Promise.resolve().then(() => deps.getActiveExecutionCount()),
    ]);
    return {
      botsEnabled: botsEnabled === true,
      keepMacAwake: settings.preventSleep === true,
      resumeAfterRestart: settings.resumeWorkOnRestart === true,
      continueAfterUsageReset: settings.autoContinueAfterUsageLimit === true,
      maxRounds: normalizeBudget(settings.maxRounds, defaultCoreSettings.maxRounds),
      maxMinutes: normalizeBudget(settings.maxDurationHours, defaultCoreSettings.maxDurationHours * 60, 60),
      maxConcurrent: normalizeBudget(settings.groupMaxConcurrent, defaultCoreSettings.groupMaxConcurrent),
      pausedAll: pausedAll === true,
      activeExecutionCount: Number.isSafeInteger(activeExecutionCount) ? Math.max(0, activeExecutionCount) : 0,
    };
  }, "Could not read Bot controls on the Mac.");

  // Keep each mutation and its snapshot in order across mobile clients.
  function update(operation: () => unknown, message: string): Promise<MobileBotControlSnapshot> {
    const write = writes.then(async () => {
      await withPublicError(operation, message);
      return get();
    });
    writes = write.then(() => undefined, () => undefined);
    return write;
  }

  return {
    get,
    async save(input: unknown): Promise<MobileBotControlSnapshot> {
      const patch = readPatch(input);
      if (Object.keys(patch).length === 0) return get();
      return update(() => deps.saveSettings(patch), "Could not save Bot controls on the Mac.");
    },
    async setPausedAll(input: unknown): Promise<MobileBotControlSnapshot> {
      const fields = requireFields(input, ["paused"], "Invalid Bot pause request.");
      const paused = requireBoolean(Object.hasOwn(fields, "paused") ? fields.paused : undefined, "paused");
      return update(() => deps.setPausedAll(paused), "Could not change Bot pause state on the Mac.");
    },
  };
}
