export const GEMINI_LIVE_DEFAULT_MODEL = "gemini-4-live";
export const GEMINI_LIVE_DEFAULT_ENDPOINT =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
export const GEMINI_LIVE_DEFAULT_THINKING_LEVEL = "MINIMAL";
export const GEMINI_LIVE_DEFAULT_VOICE = "Kore";
export const GEMINI_LIVE_MAX_SESSION_MS = 15 * 60_000;
export const GEMINI_LIVE_TOOL_TIMEOUT_MS = 2_000;

/** Signed little-endian mono PCM16. Queue limits apply in both directions at the MessagePort boundary. */
export const GEMINI_LIVE_PCM = {
  inputSampleRate: 16_000,
  outputSampleRate: 24_000,
  bytesPerSample: 2,
  preferredFrameMs: 20,
  maxFrameMs: 100,
  maxQueueMs: 240,
  maxQueuedFrames: 12,
  socketHighWaterBytes: 16 * 1024,
} as const;

export interface GeminiLiveFunctionDeclaration {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
  parametersJsonSchema?: Record<string, unknown>;
}

export interface GeminiLiveConfig {
  model?: string;
  endpoint?: string;
  /** Required for a custom endpoint. Confirm the canonical URL through trusted UI before saving its fingerprint. */
  endpointFingerprint?: string;
  voice?: string;
  systemInstruction?: string;
  thinkingLevel?: typeof GEMINI_LIVE_DEFAULT_THINKING_LEVEL;
  maxSessionMs?: number;
  toolTimeoutMs?: number;
  functionDeclarations?: readonly GeminiLiveFunctionDeclaration[];
}

/** Transfer the ArrayBuffer over the port. Discard playback frames from earlier epochs after interrupted. */
export interface GeminiLivePcmFrame {
  turnEpoch: number;
  pcm: ArrayBuffer;
}

export interface GeminiLiveToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  turnEpoch: number;
}

export interface GeminiLiveUsage {
  elapsedMs: number;
  sentAudioBytes: number;
  receivedAudioBytes: number;
  droppedInputFrames: number;
  /** Latest counts reported by the provider. Each metadata message describes its own context/response. */
  tokens?: {
    promptTokenCount?: number;
    responseTokenCount?: number;
    totalTokenCount?: number;
    thoughtsTokenCount?: number;
    cachedContentTokenCount?: number;
  };
}

export type GeminiLiveEvent =
  | { type: "started"; model: string; resumed: boolean; turnEpoch: number }
  | ({ type: "audio"; sampleRate: typeof GEMINI_LIVE_PCM.outputSampleRate } & GeminiLivePcmFrame)
  | { type: "transcript"; role: "user" | "assistant"; text: string; turnEpoch: number; finished?: boolean }
  | { type: "interrupted"; turnEpoch: number }
  | { type: "tool-progress"; id: string; name: string; turnEpoch: number;
      status: "running" | "completed" | "timeout" | "cancelled" | "failed" }
  | { type: "reconnecting"; attempt: number; reason: "go-away" | "connection-lost" }
  | { type: "usage"; usage: GeminiLiveUsage }
  | { type: "closed"; reason: "client" | "server" | "duration-limit" | "error" }
  | { type: "error"; code: "invalid-endpoint" | "endpoint-confirmation" | "invalid-config" |
      "missing-key" | "connection" | "setup-timeout" | "protocol" | "resume-unavailable"; message: string };
