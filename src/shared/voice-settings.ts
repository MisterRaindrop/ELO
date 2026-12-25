import type { LocalVoiceSettings, VoiceConfig } from "./voice";

/** OpenAI Live is recognized for compatibility with saved preferences. */
export type RealtimeFrontendId = "codex-realtime" | "gemini-live" | "local-livekit" | "openai-live";
export type DiscussionBackendId = "codex" | "claude" | "ollama" | "openai-api";

export type LegacyVoiceProvider = VoiceConfig["provider"];
export type LegacyMobileDiscussionBackend = "default" | LegacyVoiceProvider | "claude" | "ollama";
export type LegacyVoiceEngine = NonNullable<LocalVoiceSettings["voiceEngine"]>;

export function realtimeFrontendFromVoiceProvider(provider: unknown): RealtimeFrontendId | undefined {
  if (provider === "subscription") return "codex-realtime";
  if (provider === "api") return "openai-live";
  return undefined;
}

export function voiceProviderFromRealtimeFrontend(
  frontend: unknown,
  fallback: LegacyVoiceProvider = "subscription",
): LegacyVoiceProvider {
  if (frontend === "codex-realtime") return "subscription";
  if (frontend === "openai-live") return "api";
  return fallback;
}

export function discussionBackendFromVoiceProvider(provider: unknown): DiscussionBackendId | undefined {
  if (provider === "subscription") return "codex";
  if (provider === "api") return "openai-api";
  return undefined;
}

/** VoiceConfig can represent only the Codex and OpenAI text backends. */
export function voiceProviderFromDiscussionBackend(backend: unknown): LegacyVoiceProvider | undefined {
  if (backend === "codex") return "subscription";
  if (backend === "openai-api") return "api";
  return undefined;
}

/** An omitted backend or `default` follows the Mac's current text backend. */
export function discussionBackendFromMobileBackend(
  backend: unknown,
  macDefault?: DiscussionBackendId,
): DiscussionBackendId | undefined {
  if (backend == null || backend === "default") return macDefault;
  if (backend === "claude" || backend === "ollama") return backend;
  return discussionBackendFromVoiceProvider(backend);
}

/** Projects a text backend onto the wire enum understood by older iOS clients. */
export function mobileBackendFromDiscussionBackend(backend: unknown): LegacyMobileDiscussionBackend {
  if (backend === "claude" || backend === "ollama") return backend;
  return voiceProviderFromDiscussionBackend(backend) ?? "default";
}

export function realtimeFrontendFromVoiceEngine(engine: unknown): RealtimeFrontendId | undefined {
  if (engine === "local" || engine === undefined) return "local-livekit";
  if (engine === "subscription") return "codex-realtime";
  return undefined;
}

/** Older clients receive their compatible engine preference for unsupported frontends. */
export function voiceEngineFromRealtimeFrontend(
  frontend: unknown,
  fallback: LegacyVoiceEngine = "local",
): LegacyVoiceEngine {
  if (frontend === "local-livekit") return "local";
  if (frontend === "codex-realtime") return "subscription";
  return fallback;
}

export type VoiceActionApprovalMode = "read-only" | "approve-each" | "auto-low-risk" | "full-auto";

export const voiceActionApprovalModes: readonly VoiceActionApprovalMode[] = Object.freeze([
  "read-only",
  "approve-each",
  "auto-low-risk",
  "full-auto",
]);

export interface VoiceFeatureSettings {
  /** Text discussions remain available independently of realtime voice. */
  realtimeVoiceEnabled: boolean;
  codexVoiceEnabled: boolean;
  localVoiceEnabled: boolean;
  nativeToolsWriteEnabled: boolean;
  geminiLiveEnabled: boolean;
  crossSessionReadEnabled: boolean;
  writeActionsEnabled: boolean;
  /** Controls whether write/advance actions require per-action approval or auto-execute. */
  actionApprovalMode: VoiceActionApprovalMode;
  localRuntimeAutoStart: boolean;
  providerCrossSessionConsent: Partial<Record<string, boolean>>;
}

export const defaultVoiceFeatureSettings: Readonly<VoiceFeatureSettings> = Object.freeze({
  realtimeVoiceEnabled: true,
  codexVoiceEnabled: true,
  localVoiceEnabled: true,
  nativeToolsWriteEnabled: false,
  geminiLiveEnabled: true,
  crossSessionReadEnabled: true,
  writeActionsEnabled: true,
  actionApprovalMode: "auto-low-risk",
  localRuntimeAutoStart: false,
  providerCrossSessionConsent: Object.freeze({
    "gemini-live": true,
    "openai-api": true,
    codex: true,
    claude: true,
    ollama: true,
  }),
});

const booleanSettings = [
  "realtimeVoiceEnabled",
  "codexVoiceEnabled",
  "localVoiceEnabled",
  "nativeToolsWriteEnabled",
  "geminiLiveEnabled",
  "crossSessionReadEnabled",
  "writeActionsEnabled",
  "localRuntimeAutoStart",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Accepts explicit booleans and valid approval modes at the IPC and disk boundaries. */
export function parseVoiceFeatureSettingsPatch(value: unknown): Partial<VoiceFeatureSettings> {
  const patch: Partial<VoiceFeatureSettings> = {};
  if (!isRecord(value)) return patch;

  for (const key of booleanSettings) {
    if (Object.hasOwn(value, key) && typeof value[key] === "boolean") patch[key] = value[key];
  }

  if (Object.hasOwn(value, "actionApprovalMode") && typeof value.actionApprovalMode === "string"
    && (voiceActionApprovalModes as readonly string[]).includes(value.actionApprovalMode)) {
    patch.actionApprovalMode = value.actionApprovalMode as VoiceActionApprovalMode;
  }

  const consent = value.providerCrossSessionConsent;
  if (Object.hasOwn(value, "providerCrossSessionConsent") && isRecord(consent)) {
    const entries = Object.entries(consent).filter((entry): entry is [string, boolean] => {
      const [id, enabled] = entry;
      return id.length > 0 && !Object.hasOwn(Object.prototype, id) && typeof enabled === "boolean";
    });
    if (entries.length) patch.providerCrossSessionConsent = Object.fromEntries(entries);
  }
  return patch;
}

export const voiceFeatureChannels = {
  get: "voice:feature-settings:get",
  set: "voice:feature-settings:set",
  migrateLegacyToggle: "voice:feature-settings:migrate-legacy-toggle",
  changed: "voice:feature-settings:changed",
} as const;

export const voiceRuntimeChannels = {
  status: "voice:runtime-status",
  install: "voice:runtime-install",
  importPackage: "voice:runtime-import",
  rollback: "voice:runtime-rollback",
  uninstall: "voice:runtime-uninstall",
  clearModelCaches: "voice:runtime-clear-model-caches",
} as const;

export const voiceActionChannels = {
  listProposals: "voice:action:list-proposals",
  approve: "voice:action:approve",
  decline: "voice:action:decline",
  changed: "voice:action:changed",
} as const;

export const voiceGeminiChannels = {
  start: "voice:gemini:start",
  stop: "voice:gemini:stop",
  sendText: "voice:gemini:send-text",
  port: "voice:gemini:port",
  event: "voice:gemini:event",
} as const;
