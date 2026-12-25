import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  defaultVoiceFeatureSettings,
  parseVoiceFeatureSettingsPatch,
  realtimeFrontendFromVoiceProvider,
  type VoiceFeatureSettings,
} from "../../shared/voice-settings";

const version = 1;

interface StoredSettings {
  settings: VoiceFeatureSettings;
  legacyToggleMigrated: boolean;
}

export class VoiceFeatureSettingsStore extends EventEmitter<{ change: [settings: VoiceFeatureSettings] }> {
  readonly filePath: string;
  private state: StoredSettings | undefined;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly options: { dataDirectory: string }) {
    super();
    this.filePath = join(options.dataDirectory, "voice-feature-settings.json");
  }

  get(): Promise<VoiceFeatureSettings> {
    return this.exclusive(async () => structuredClone((await this.load()).settings));
  }

  /** Applies a partial update. Consent changes are merged by provider ID. */
  set(value: unknown): Promise<VoiceFeatureSettings> {
    const patch = parseVoiceFeatureSettingsPatch(value);
    return this.exclusive(async () => {
      const current = await this.load();
      if (Object.keys(patch).length === 0) return structuredClone(current.settings);

      return this.commit(current, {
        legacyToggleMigrated: current.legacyToggleMigrated || patch.realtimeVoiceEnabled !== undefined,
        settings: {
          ...current.settings,
          ...patch,
          providerCrossSessionConsent: {
            ...current.settings.providerCrossSessionConsent,
            ...patch.providerCrossSessionConsent,
          },
        },
      });
    });
  }

  migrateLegacyToggle(enabled: unknown): Promise<VoiceFeatureSettings> {
    return this.exclusive(async () => {
      const current = await this.load();
      if (current.legacyToggleMigrated || typeof enabled !== "boolean") return structuredClone(current.settings);

      return this.commit(current, {
        legacyToggleMigrated: true,
        settings: { ...current.settings, realtimeVoiceEnabled: enabled },
      });
    });
  }

  async shouldInitializeLocalStack(): Promise<boolean> {
    const settings = await this.get();
    return settings.realtimeVoiceEnabled && settings.localRuntimeAutoStart;
  }

  /** Pass the stored provider when config has already resolved its default. */
  async shouldProbeCodexOnConfig(requestedProvider?: unknown): Promise<boolean> {
    const { realtimeVoiceEnabled } = await this.get();
    return realtimeVoiceEnabled && (requestedProvider === undefined || requestedProvider === "codex-realtime"
      || realtimeFrontendFromVoiceProvider(requestedProvider) === "codex-realtime");
  }

  async canUseGeminiLive(): Promise<boolean> {
    const settings = await this.get();
    return settings.realtimeVoiceEnabled && settings.geminiLiveEnabled;
  }

  async canUseCrossSessionRead(providerId: string): Promise<boolean> {
    const { crossSessionReadEnabled, providerCrossSessionConsent } = await this.get();
    return crossSessionReadEnabled && Object.hasOwn(providerCrossSessionConsent, providerId)
      && providerCrossSessionConsent[providerId] === true;
  }

  async canUseWriteActions(): Promise<boolean> {
    const settings = await this.get();
    return settings.writeActionsEnabled && settings.actionApprovalMode !== "read-only";
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async load(): Promise<StoredSettings> {
    if (this.state) return this.state;

    let contents: string;
    try {
      contents = await fs.readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.state = { settings: structuredClone(defaultVoiceFeatureSettings), legacyToggleMigrated: false };
      return this.state;
    }

    let saved: unknown;
    try {
      saved = JSON.parse(contents);
    } catch {
      // A damaged file is left in place until an explicit update replaces it.
    }
    const record = typeof saved === "object" && saved !== null && "version" in saved && saved.version === version
      ? saved
      : undefined;
    this.state = {
      settings: { ...defaultVoiceFeatureSettings, ...parseVoiceFeatureSettingsPatch(record) },
      // An existing file with an unreadable marker may already have closed migration.
      legacyToggleMigrated: !(record && "legacyToggleMigrated" in record && record.legacyToggleMigrated === false),
    };
    return this.state;
  }

  private async commit(current: StoredSettings, next: StoredSettings): Promise<VoiceFeatureSettings> {
    const temporaryPath = `${this.filePath}.${randomUUID()}.tmp`;
    const contents = JSON.stringify({ version, legacyToggleMigrated: next.legacyToggleMigrated, ...next.settings }, null, 2);
    await fs.mkdir(this.options.dataDirectory, { recursive: true, mode: 0o700 });
    const file = await fs.open(temporaryPath, "wx", 0o600);
    try {
      try {
        await file.writeFile(`${contents}\n`, "utf8");
        await file.sync();
      } finally {
        await file.close();
      }
      await fs.rename(temporaryPath, this.filePath);
    } catch (error) {
      await fs.unlink(temporaryPath).catch(() => undefined);
      throw error;
    }

    this.state = next;
    if (!isDeepStrictEqual(current.settings, next.settings)) {
      try {
        this.emit("change", structuredClone(next.settings));
      } catch (error) {
        console.error("Voice feature settings change listener failed", error);
      }
    }
    return structuredClone(next.settings);
  }
}
