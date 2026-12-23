import type { SessionRuntimeState } from "./contracts";

/** The V5 discussion is independent of its source terminal. No agent session is mutated. */
export interface VoiceSource {
  hostId: string;
  sessionId: string;
  projectPath?: string;
  terminalSnapshot?: string;
  sessionRuntimeState?: SessionRuntimeState;
  refreshProjectPath?: boolean;
}

export interface VoiceContext {
  mode: "chat" | "work";
  capturedAt: string;
  source?: {
    hostId: string;
    hostName: string;
    sessionId: string;
    sessionName: string;
    agent: string;
  };
  projectPath?: string;
  terminalCwd?: string;
  projectPathStatus?: "live" | "unavailable";
  terminalSnapshot: string;
  terminalStatus?: "live" | "unavailable";
  terminalOrigin?: "phone";
  sessionRuntimeState?: SessionRuntimeState;
}

export interface PhoneTerminalScreen { text: string; capturedAt: string; available: boolean }

export interface VoiceMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  timestamp: number;
  origin: "text" | "voice" | "research";
  modelLabel?: string;
  /** Bounded, sanitized status labels from the completed assistant turn. */
  progressSteps?: string[];
  liveRunId?: string;
  startMs?: number;
  endMs?: number;
}

export interface VoiceQueuedMessage {
  origin?: "phone";
  id: string;
  text: string;
  createdAt: number;
  settings: LocalVoiceSettings;
  status: "queued" | "running" | "failed";
  error?: string;
}

/** Queue ownership stays in the Mac process; only the owner receives its token. */
export interface VoiceQueueClaim { discussion: VoiceDiscussion; token?: string }
export type VoiceQueueOutcome = { kind: "completed"; reply?: VoiceMessage } | { kind: "failed"; error: string };

export interface VoiceDiscussion {
  id: string;
  title: string;
  context: VoiceContext;
  messages: VoiceMessage[];
  draft: string;
  queue?: VoiceQueuedMessage[];
  updatedAt: string;
}

export interface VoiceConfig {
  voices?: { id: string; label: string }[];
  selectedVoice?: string | null;
  defaultVoice?: string;
  provider: "subscription" | "api";
  subscription: { available: boolean; signedIn: boolean; plan: string | null; error?: string };
  hasKey: boolean;
  keySource: "environment" | "keychain" | null;
  liveModel: string;
  chatModel: string;
}

/** Optional character media installed locally; never included in an API request. */
export interface VoiceCharacterPack {
  id: "codexgf-local";
  label: string;
  poster: Uint8Array;
  clips: { idle: Uint8Array; listening: Uint8Array; thinking: Uint8Array; speaking: Uint8Array };
}

export interface VoiceChatRequest {
  id: string;
  requestId: string;
  messages: VoiceMessage[];
  kind: "chat" | "delegation" | "summary";
  /** Summary of supplied history only, without project context or tools. */
  historyOnly?: boolean;
  delivery?: "voice" | "text";
  provider?: "subscription" | "api";
  reasoningEffort?: LocalVoiceReasoningEffort;
  codexModel?: string;
  openDocuments?: VoiceOpenDocument[];
}

/** Ephemeral workbench context; never written to discussion history. */
export interface VoiceOpenDocument {
  path: string;
  kind: "file" | "markdown-preview" | "git-diff" | "git-commit" | "git-graph" | "pdf" | "image";
  active: boolean;
  repositoryPath?: string;
  revision?: string;
  content?: string;
}

export interface VoiceChatResult {
  text: string;
  speech?: string;
  sources: string[];
  projectPath?: string;
}

export interface VoiceLiveRequest {
  id: string;
  requestId: string;
  messages: VoiceMessage[];
  sdp: string;
  provider?: "subscription" | "api";
  codexModel?: string;
  reasoningEffort?: LocalVoiceReasoningEffort;
  openDocuments?: VoiceOpenDocument[];
}

export interface VoiceLiveAnswer {
  sessionId: string;
  sdp: string;
  provider?: "subscription" | "api";
}

export interface VoicePreviewRequest { requestId: string; sdp: string; voice: string | null }
export const VOICE_PREVIEW_PHRASE = "你好，我们一起聊聊这个项目吧。";

export type LocalVoiceBackend = "ollama" | "codex" | "claude";
export type LocalVoiceReasoningEffort = "auto" | "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
export interface LocalCodexModel {
  model: string;
  displayName: string;
  isDefault: boolean;
  defaultReasoningEffort?: LocalVoiceReasoningEffort;
  supportedReasoningEfforts: LocalVoiceReasoningEffort[];
}
export interface LocalCodexModelCatalog { models: LocalCodexModel[]; currentModel: string }
export const OLLAMA_DISCUSSION_MODEL = "qwen3.8:latest";
export const DEFAULT_LOCAL_MODEL_URL = "http://127.0.0.1:11434/v1";
export const DEFAULT_QWEN_VOICE_PORT = 8768;
export type QwenRuntimeMode = "external" | "managed";
export type QwenRuntimePhase = "idle" | "python" | "dependencies" | "models" | "starting" | "ready" | "error";
export interface QwenRuntimeStatus {
  mode: QwenRuntimeMode;
  installed: boolean;
  installing: boolean;
  running: boolean;
  available: boolean;
  phase: QwenRuntimePhase;
  detail: string;
  downloadedBytes: number;
  endpoint: string;
  port?: number;
  externalPort?: number;
  managedPort?: number;
  logPath: string;
}
/** One step of the local voice deploy: everything a Mac with nothing installed needs. */
export type LocalVoiceStackStepId = "qwen" | "recognition" | "whisper" | "ollama" | "model";
export interface LocalVoiceStackStep {
  id: LocalVoiceStackStepId;
  label: string;
  /** What it downloads or takes on disk, shown before anything starts. */
  size: string;
  state: "pending" | "running" | "done" | "skipped" | "error";
  detail?: string;
}
export interface LocalVoiceStackStatus {
  installed: boolean;
  installing: boolean;
  steps: LocalVoiceStackStep[];
  /** Pull the local reply/correction model too (the largest download). */
  includeModel: boolean;
  /** "external": an Ollama already answers on 127.0.0.1:11434 and is used as it is. */
  ollama: "external" | "managed" | "none";
  livekitRunning: boolean;
  agentRunning: boolean;
  detail: string;
  error: boolean;
  logDirectory: string;
}
export type LocalVoiceRole = "vivian" | "serena" | "ryan" | "aiden" | `custom_${string}`;
export type LocalVoicePlayback = "steady" | "fast" | "realtime";

export interface LocalVoiceSettings {
  voiceEngine?: "local" | "subscription";
  localBackend?: LocalVoiceBackend;
  backend: LocalVoiceBackend;
  codexModel?: string;
  voice: LocalVoiceRole;
  playback: LocalVoicePlayback;
  reasoningEffort?: LocalVoiceReasoningEffort;
  localModelUrl?: string;
  localModel?: string;
  recognitionTerms?: string;
  recognitionModel?: string;
  autoCorrection?: boolean;
}

export interface LocalLiveKitTokenRequest {
  discussionId: string;
  voice: LocalVoiceRole;
  recognitionTerms?: string;
  recognitionModel?: string;
  autoCorrection?: boolean;
}

export interface LocalLiveKitToken {
  url: string;
  room: string;
  identity: string;
  token: string;
}

export interface LocalVoicePrepareRequest {
  target: LocalVoiceRole;
}

export interface LocalVoiceImportRequest { label: string; sourceText: string }
export interface LocalVoiceOption { id: LocalVoiceRole; label: string }

export interface LocalVoiceRunRequest {
  requestId: string;
  target: LocalVoiceRole;
  text: string;
  mode: "direct" | "reply";
}

export interface LocalAgentTextRequest {
  discussionId?: string;
  requestId: string;
  backend: "ollama" | "claude";
  kind: "chat" | "summary" | "correction";
  delivery?: "voice" | "text";
  projectPath?: string;
  context: VoiceContext;
  messages: VoiceMessage[];
  localModelUrl?: string;
  localModel?: string;
  recognitionTerms?: string;
  reasoningEffort?: LocalVoiceReasoningEffort;
  openDocuments?: VoiceOpenDocument[];
}

export interface VoiceProgressEvent { requestId: string; text: string; speech?: string }
export const voiceProgressChannel = "voice:progress";

export type LocalVoicePayload =
  | { type: "text"; delta: string }
  | { type: "sentence"; text: string }
  | { type: "audio"; pcm: string; samples: number; sample_rate: number }
  | { type: "done"; text: string; first_sentence_s: number | null; first_tts_chunk_s: number | null; audio_duration_s: number; total_wall_s: number; sentences: number; blocks: number; recording: string }
  | { type: "cancelled"; id?: string }
  | { type: "error"; message: string };

export type LocalVoiceEvent = { requestId: string } & LocalVoicePayload;
export const localVoiceEventChannel = "voice:local-event";

export type VoiceLivePayload =
  | { type: "started" | "closed" }
  | { type: "turn-started" | "turn-completed" }
  | { type: "error"; message: string }
  | { type: "transcript"; itemId: string; role: "user" | "assistant"; text: string }
;
export type VoiceLiveEvent = { requestId: string } & VoiceLivePayload;
export const voiceEventChannel = "voice:live-event";

export const voiceChannels = {
  config: "voice:config",
  character: "voice:character",
  setProvider: "voice:set-provider",
  setVoice: "voice:set-voice",
  login: "voice:login",
  endLive: "voice:end-live",
  liveText: "voice:live-text",
  saveKey: "voice:save-key",
  deleteKey: "voice:delete-key",
  list: "voice:list",
  create: "voice:create",
  refreshContext: "voice:refresh-context",
  openDocuments: "voice:open-documents",
  save: "voice:save",
  queueClaim: "voice:queue-claim",
  queueFinish: "voice:queue-finish",
  queueRetryResult: "voice:queue-retry-result",
  delete: "voice:delete",
  clear: "voice:clear",
  codexModels: "voice:codex-models",
  chat: "voice:chat",
  live: "voice:live",
  preview: "voice:preview",
  cancel: "voice:cancel",
  chooseProject: "voice:choose-project",
  localHealth: "voice:local-health",
  qwenRuntimeStatus: "voice:qwen-runtime-status",
  qwenRuntimeMode: "voice:qwen-runtime-mode",
  qwenRuntimePort: "voice:qwen-runtime-port",
  qwenRuntimeInstall: "voice:qwen-runtime-install",
  qwenRuntimeCancel: "voice:qwen-runtime-cancel",
  qwenRuntimeRestart: "voice:qwen-runtime-restart",
  localStackStatus: "voice:local-stack-status",
  localStackInstall: "voice:local-stack-install",
  localStackCancel: "voice:local-stack-cancel",
  localVoices: "voice:local-voices",
  localImportVoice: "voice:local-import-voice",
  localPrepare: "voice:local-prepare",
  localRun: "voice:local-run",
  localCancel: "voice:local-cancel",
  localAgentText: "voice:local-agent-text",
  localAgentWarmup: "voice:local-agent-warmup",
  localLiveKitToken: "voice:local-livekit-token",
  localSpeakerStatus: "voice:local-speaker-status",
  localSpeakerControl: "voice:local-speaker-control",
} as const;

/** Avoid passing obvious credentials from terminal scrollback or code to a model. */
export function redactVoiceSecrets(value: string): string {
  return value
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gu, "[private key omitted]")
    .replace(/\b(?:sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/gu, "[credential omitted]")
    .replace(/\b((?:[A-Z_]*(?:API_KEY|TOKEN|SECRET|PASSWORD)|authorization)\s*[:=]\s*)(?:Bearer\s+)?(?:\[credential omitted\](?=$|[\s,;])|[^\s,;]+)/giu, "$1[credential omitted]");
}
