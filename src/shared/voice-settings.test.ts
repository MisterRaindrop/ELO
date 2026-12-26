import { describe, expect, it } from "vitest";
import {
  defaultVoiceFeatureSettings,
  discussionBackendFromMobileBackend,
  discussionBackendFromVoiceProvider,
  mobileBackendFromDiscussionBackend,
  parseVoiceFeatureSettingsPatch,
  realtimeFrontendFromVoiceEngine,
  realtimeFrontendFromVoiceProvider,
  voiceEngineFromRealtimeFrontend,
  voiceFeatureChannels,
  voiceProviderFromDiscussionBackend,
  voiceProviderFromRealtimeFrontend,
} from "./voice-settings";

describe("voice protocol aliases", () => {
  it.each([
    ["subscription", "codex-realtime", "codex"],
    ["api", "openai-live", "openai-api"],
  ] as const)("round-trips VoiceConfig %s in realtime and text contexts", (legacy, frontend, backend) => {
    expect(realtimeFrontendFromVoiceProvider(legacy)).toBe(frontend);
    expect(voiceProviderFromRealtimeFrontend(frontend)).toBe(legacy);
    expect(discussionBackendFromVoiceProvider(legacy)).toBe(backend);
    expect(voiceProviderFromDiscussionBackend(backend)).toBe(legacy);
  });

  it.each([
    ["subscription", "codex"],
    ["api", "openai-api"],
    ["claude", "claude"],
    ["ollama", "ollama"],
  ] as const)("round-trips the legacy iOS text backend %s", (legacy, backend) => {
    expect(discussionBackendFromMobileBackend(legacy)).toBe(backend);
    expect(mobileBackendFromDiscussionBackend(backend)).toBe(legacy);
  });

  it("resolves the iOS default from the Mac and preserves explicit choices", () => {
    expect(discussionBackendFromMobileBackend("default", "openai-api")).toBe("openai-api");
    expect(discussionBackendFromMobileBackend(undefined, "codex")).toBe("codex");
    expect(discussionBackendFromMobileBackend(null, "codex")).toBe("codex");
    expect(discussionBackendFromMobileBackend("default")).toBeUndefined();
    expect(discussionBackendFromMobileBackend("api", "codex")).toBe("openai-api");
    expect(mobileBackendFromDiscussionBackend(undefined)).toBe("default");
  });

  it.each([
    ["local", "local-livekit"],
    ["subscription", "codex-realtime"],
  ] as const)("round-trips the legacy voice engine %s", (legacy, frontend) => {
    expect(realtimeFrontendFromVoiceEngine(legacy)).toBe(frontend);
    expect(voiceEngineFromRealtimeFrontend(frontend)).toBe(legacy);
  });

  it("uses the existing LocalVoiceSettings default when the engine is absent", () => {
    expect(realtimeFrontendFromVoiceEngine(undefined)).toBe("local-livekit");
  });

  it.each(["gemini-live", "future-live"])("hides %s from legacy wire enums", (frontend) => {
    expect(voiceProviderFromRealtimeFrontend(frontend)).toBe("subscription");
    expect(voiceProviderFromRealtimeFrontend(frontend, "api")).toBe("api");
    expect(voiceEngineFromRealtimeFrontend(frontend)).toBe("local");
    expect(voiceEngineFromRealtimeFrontend(frontend, "subscription")).toBe("subscription");
    expect(mobileBackendFromDiscussionBackend(frontend)).toBe("default");
    expect(discussionBackendFromMobileBackend(frontend, "codex")).toBeUndefined();
  });

  it("keeps unsupported frontend and backend values out of the wrong protocols", () => {
    expect(voiceEngineFromRealtimeFrontend("openai-live")).toBe("local");
    expect(voiceProviderFromRealtimeFrontend("local-livekit")).toBe("subscription");
    expect(voiceProviderFromDiscussionBackend("claude")).toBeUndefined();
    expect(voiceProviderFromDiscussionBackend("ollama")).toBeUndefined();
    expect(voiceProviderFromDiscussionBackend("openai-live")).toBeUndefined();
    expect(realtimeFrontendFromVoiceEngine("api")).toBeUndefined();
    expect(realtimeFrontendFromVoiceProvider("local")).toBeUndefined();
    expect(discussionBackendFromVoiceProvider("codex")).toBeUndefined();
  });
});

describe("voice feature settings contract", () => {
  it("defaults to automatic low-risk actions with local auto-start off", () => {
    expect(defaultVoiceFeatureSettings).toEqual({
      realtimeVoiceEnabled: true,
      codexVoiceEnabled: true,
      localVoiceEnabled: true,
      nativeToolsWriteEnabled: false,
      geminiLiveEnabled: true,
      crossSessionReadEnabled: true,
      writeActionsEnabled: true,
      actionApprovalMode: "auto-low-risk",
      localRuntimeAutoStart: false,
      providerCrossSessionConsent: {
        "gemini-live": true,
        "openai-api": true,
        codex: true,
        claude: true,
        ollama: true,
      },
    });
  });

  it("keeps explicit booleans and approval modes and ignores inherited, malformed and unrelated settings", () => {
    const value = Object.assign(Object.create({ nativeToolsWriteEnabled: true }), {
      realtimeVoiceEnabled: false,
      geminiLiveEnabled: "true",
      crossSessionReadEnabled: true,
      writeActionsEnabled: 1,
      actionApprovalMode: "auto-low-risk",
      localRuntimeAutoStart: null,
      legacyToggleMigrated: false,
      providerCrossSessionConsent: JSON.parse(
        '{"codex":true,"gemini-live":false,"claude":"true","":true,"__proto__":true,"constructor":true}',
      ),
    });
    expect(parseVoiceFeatureSettingsPatch(value)).toEqual({
      realtimeVoiceEnabled: false,
      crossSessionReadEnabled: true,
      actionApprovalMode: "auto-low-risk",
      providerCrossSessionConsent: { codex: true, "gemini-live": false },
    });
    expect(parseVoiceFeatureSettingsPatch({ actionApprovalMode: "yolo" })).toEqual({});
    expect(parseVoiceFeatureSettingsPatch({ providerCrossSessionConsent: [true] })).toEqual({});
    expect(parseVoiceFeatureSettingsPatch(null)).toEqual({});
  });

  it("defines distinct channels for reads, writes, migration and notifications", () => {
    expect(voiceFeatureChannels).toEqual({
      get: "voice:feature-settings:get",
      set: "voice:feature-settings:set",
      migrateLegacyToggle: "voice:feature-settings:migrate-legacy-toggle",
      changed: "voice:feature-settings:changed",
    });
  });
});
