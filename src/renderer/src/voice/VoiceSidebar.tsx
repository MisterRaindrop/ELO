import { createContext, isValidElement, memo, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { Language } from "../../../shared/contracts";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { activeLanguage, localeTag } from "../locale";
import { confirmAction } from "../components/ConfirmSheet";
import { voiceSettingsText } from "./voice-settings-copy";

import {
  OLLAMA_DISCUSSION_MODEL,
  DEFAULT_LOCAL_MODEL_URL,
  voiceChannels,
  redactVoiceSecrets,
  type LocalCodexModel,
  type LocalCodexModelCatalog,
  type LocalAgentTextRequest,
  type LocalVoiceBackend,
  type LocalVoicePlayback,
  type LocalVoiceReasoningEffort,
  type LocalVoiceOption,
  type LocalVoiceRole,
  type LocalVoiceSettings,
  type QwenRuntimeMode,
  type QwenRuntimeStatus,
  type VoiceChatResult,
  type VoiceConfig,
  type VoiceContext,
  type VoiceDiscussion,
  type VoiceMessage,
  type VoiceOpenDocument,
  type VoiceQueueClaim,
  type VoiceQueueOutcome,
  type VoiceQueuedMessage,
  type VoiceSource,
} from "../../../shared/voice";
import { LocalVoiceClient, type LocalVoiceClientState } from "./local-voice-client";
import {
  LiveKitLocalClient,
  type LocalLiveKitReplyRequest,
  type LocalLiveKitState,
  type LocalLiveKitTranscript,
  type SpeakerStatus,
} from "./livekit-local-client";
import "./VoiceSidebar.css";
import { mergeRecognitionTerms, RECOGNITION_TERMS_LIMIT } from "./recognition-dictionary";
import { withEarlierSessionHistory } from "./discussion-history";
import { MermaidDiagram } from "./MermaidDiagram";
import { LiveClient, type LiveStatus } from "./live-client";
import { VoiceAudition, type AuditionStatus } from "./voice-audition";
import { QwenRuntimeSettings } from "./QwenRuntimeSettings";
import { publishQwenRuntime, publishVoiceCall, publishVoiceSettings, subscribeQwenRuntime, subscribeVoiceSettings } from "./voice-shared-state";
import { appendTranscript } from "./voice-state";
import { parseSpokenReply, splitSpokenText, type DiscussionReply } from "../../../shared/spoken-reply";
import { ipcChannels } from "../../../shared/contracts";
import { discussionContent, mergeDiscussionContent } from "../../../shared/discussion-content";
import { GEMINI_LIVE_DEFAULT_MODEL, GEMINI_LIVE_DEFAULT_VOICE, type GeminiLiveEvent } from "../../../shared/gemini-live";
import type { VoiceCompanionFocus } from "../../../shared/voice-companion";
import { voiceActionChannels, voiceGeminiChannels, type VoiceActionApprovalMode } from "../../../shared/voice-settings";
import type { ActionProposal } from "../../../main/voice/action-broker";
import { GeminiLiveAudioClient } from "./gemini-live-audio-client";
import { VoiceActionApprovalCard } from "./VoiceActionApprovalCard";
import { useVoiceFeatureSettings } from "./voice-plugin";

type SidebarView = "live" | "history" | "settings" | "review";
type ComposerMode = "voice" | "text";
type CallEngine = "local" | "subscription" | "gemini-live" | "openai-api";
type SidebarVoiceSettings = LocalVoiceSettings & { realtimeFrontend?: "gemini-live" | "openai-api" };
const MAX_MESSAGE_LENGTH = 4000;
// The shared daemon/phone queue accepts only local backends and short messages.
const SHARED_QUEUE_TEXT_LIMIT = 220;

interface GeminiCall {
  sessionId?: string;
  discussionId: string;
  epoch: number;
  unsubscribe: () => void;
  start?: Promise<{ sessionId: string }>;
  audio?: GeminiLiveAudioClient;
  transcripts: Partial<Record<VoiceMessage["role"], VoiceMessage>>;
}

interface QueuedRun {
  discussionId: string;
  messageId: string;
  token?: string;
  outcome?: VoiceQueueOutcome;
}

interface VoiceSidebarProps {
  visible: boolean;
  language?: Language;
  source?: VoiceSource;
  companion?: boolean;
  approvalControl?: {
    mode: VoiceActionApprovalMode;
    onChange(mode: VoiceActionApprovalMode): void;
  };
  companionFocus?: VoiceCompanionFocus;
  openDocuments?: VoiceOpenDocument[];
  readTerminalContext?(source: { hostId: string; sessionId: string }): Pick<VoiceSource, "terminalSnapshot" | "sessionRuntimeState">;
  onClose(): void;
  onSendBack(sessionId: string, text: string): Promise<void>;
  onOpenVoiceSettings?(): void;
  onCallActiveChange?(active: boolean): void;
}
const emptyOpenDocuments: VoiceOpenDocument[] = [];

const SETTINGS_KEY = "moshi-hub.local-voice.settings";
const EXTERNAL_VOICE_KEY = "moshi-hub.local-voice.external-voice";
const ACTIVE_DISCUSSIONS_KEY = "moshi-hub.voice.active-discussions";
const DEFAULT_SETTINGS: LocalVoiceSettings = { voiceEngine: "local", backend: "ollama", voice: "vivian", playback: "steady", reasoningEffort: "auto", localModelUrl: DEFAULT_LOCAL_MODEL_URL, localModel: OLLAMA_DISCUSSION_MODEL, recognitionTerms: "", autoCorrection: true };
const DEFAULT_COMPANION_SETTINGS: SidebarVoiceSettings = {
  ...DEFAULT_SETTINGS, realtimeFrontend: "gemini-live",
};
const backendNames: Record<LocalVoiceBackend, string> = { ollama: "Ollama", codex: "Codex", claude: "Claude" };
const modelLabelForBackend = (backend: LocalVoiceBackend, localModel?: string, codexModel?: string): string => backend === "ollama"
  ? localModel?.trim() || OLLAMA_DISCUSSION_MODEL : backend === "codex" && codexModel ? `Codex · ${codexModel}` : backendNames[backend];
const textProvider = (settings: SidebarVoiceSettings): string => settings.realtimeFrontend === "gemini-live"
  ? "Gemini Live" : settings.realtimeFrontend === "openai-api" ? "OpenAI API"
    : modelLabelForBackend(settings.backend, settings.localModel, settings.codexModel);

// A disconnected text turn uses the same key, permissions and tools as Gemini
// Live, but never opens the microphone, instantiates playback or starts a call UI.
async function geminiTextTurn(discussionId: string, text: string, signal: AbortSignal, lang: Language): Promise<DiscussionReply> {
  const bridge = window.moshi;
  const en = lang === "en";
  if (!bridge.onGeminiLiveEvent) throw new Error(en ? "Gemini Live is unavailable." : "当前应用无法连接 Gemini Live。");
  const pending: Array<GeminiLiveEvent & { sessionId: string }> = [];
  const ports = new Map<string, MessagePort>();
  let sessionId: string | undefined;
  let sent = false;
  let answer = "";
  let receivedUsage = false;
  let settle: number | undefined;
  let finished = false;
  let resolve!: (reply: DiscussionReply) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<DiscussionReply>((done, failed) => { resolve = done; reject = failed; });
  const fail = (message: string): void => reject(new Error(message));
  const cancel = (): void => fail(en ? "Gemini Live request stopped." : "已停止 Gemini Live 请求。");
  // Gemini can omit the final flag. The client emits usage *before* the
  // transcription in the same frame, so allow the trailing fragments to arrive.
  const finishAfterUsage = (): void => {
    if (!receivedUsage || !answer) return;
    window.clearTimeout(settle);
    settle = window.setTimeout(() => resolve({ text: answer }), 500);
  };
  const receive = (event: GeminiLiveEvent): void => {
    if (event.type === "started" && !sent && !signal.aborted) {
      sent = true;
      void bridge.invoke(voiceGeminiChannels.sendText, { sessionId, text }).catch(reject);
    } else if (event.type === "error") {
      fail(en ? event.code === "missing-key" ? "Gemini API key is not configured." : "Gemini Live request failed. Check the connection and API key." : event.message);
    } else if (event.type === "closed" || event.type === "interrupted") {
      fail(en ? "Gemini Live disconnected. Please retry." : "Gemini Live 连接已中断，请重试。");
    } else if (sent && event.type === "transcript" && event.role === "assistant") {
      answer += event.text;
      if (event.finished) resolve({ text: answer });
      else finishAfterUsage();
    } else if (sent && !receivedUsage && event.type === "usage" && event.usage.tokens?.responseTokenCount) {
      receivedUsage = true;
      finishAfterUsage();
    }
  };
  const off = bridge.onGeminiLiveEvent((event) => {
    if (!sessionId) pending.push(event);
    else if (event.sessionId === sessionId) receive(event);
  });
  const offPort = bridge.onGeminiLivePort?.(({ sessionId: id, port }) => ports.set(id, port));
  const stop = (id: string) => bridge.invoke(voiceGeminiChannels.stop, { sessionId: id }).catch(() => undefined);
  const timer = window.setTimeout(() => fail(en ? "Gemini Live timed out. Please retry." : "Gemini Live 响应超时，请重试。"), 90_000);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    void bridge.invoke<{ sessionId: string }>(voiceGeminiChannels.start, { discussionId }).then((session) => {
      if (finished) return stop(session.sessionId);
      sessionId = session.sessionId;
      for (const event of pending) if (event.sessionId === sessionId) receive(event);
      pending.length = 0;
    }).catch(reject);
    return await promise;
  } finally {
    finished = true;
    window.clearTimeout(timer);
    window.clearTimeout(settle);
    signal.removeEventListener("abort", cancel);
    off();
    offPort?.();
    if (sessionId) {
      ports.get(sessionId)?.close();
      await stop(sessionId);
    }
  }
}
const VoiceLanguageContext = createContext<Language | undefined>(undefined);
const effortNames: Record<Language, Record<LocalVoiceReasoningEffort, string>> = {
  "zh-CN": { auto: "自动", none: "无", minimal: "极低", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最高", ultra: "Ultra" },
  en: { auto: "Auto", none: "None", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra High", max: "Max", ultra: "Ultra" },
};
const voiceNames: Record<string, string> = { vivian: "Vivian", serena: "Serena", ryan: "Ryan", aiden: "Aiden" };
const previousCallNotice = "新的语音讨论已建立。上一段对话已保存在历史记录中。";
const speakerEnrollmentPrompts: Record<Language, readonly string[]> = {
  "zh-CN": [
    "今天我在这里朗读一段文字，让系统熟悉我的声音。",
    "我会用平常说话的语气，讨论任务的进展和遇到的问题。",
    "我们可以先整理现有信息，然后再决定下一步怎么做。",
  ],
  en: [
    "Today I am reading a short passage aloud so the system can learn my voice.",
    "I will speak in my normal tone as we discuss task progress and any issues.",
    "Let us organize the current details first and then decide what to do next.",
  ],
};

function discussionTitle(messages: VoiceMessage[]): string | undefined {
  const first = messages.find((message) => message.role === "user" && message.text.trim());
  if (!first) return undefined;
  const line = first.text.replace(/[\r\n]+/gu, " ").replace(/\s+/gu, " ").trim();
  const sentence = line.split(/[。！？!?]/u)[0]?.trim() || line;
  return sentence.length > 28 ? `${sentence.slice(0, 28)}…` : sentence;
}

function rawErrorText(error: unknown, language?: Language): string {
  const lang = activeLanguage(language);
  return error instanceof Error
    ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "")
    : lang === "en" ? "Action failed. Try again." : "操作失败，请重试。";
}

function errorText(error: unknown, language?: Language): string {
  const lang = activeLanguage(language);
  return voiceSettingsText(rawErrorText(error, lang), lang);
}

function missingChannel(reason: unknown): boolean {
  return /Unsupported IPC channel:|No handler registered for/u.test(errorText(reason));
}

function validModelUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password
      && !url.search && !url.hash && url.pathname.replace(/\/+$/u, "").endsWith("/v1");
  } catch { return false; }
}

function validVoice(value: unknown): value is LocalVoiceRole {
  return typeof value === "string" && (Object.hasOwn(voiceNames, value) || /^custom_[0-9a-f]{16}$/u.test(value));
}

function loadSettings(companion = false): SidebarVoiceSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw && companion) return DEFAULT_COMPANION_SETTINGS;
    const value = JSON.parse(raw ?? "null") as Partial<SidebarVoiceSettings> | null;
    const realtimeFrontend = value?.realtimeFrontend === "gemini-live" || value?.realtimeFrontend === "openai-api"
      ? value.realtimeFrontend : undefined;
    return {
      voiceEngine: !realtimeFrontend && value?.voiceEngine === "subscription" ? "subscription" : "local",
      ...(realtimeFrontend ? { realtimeFrontend } : {}),
      localBackend: value && ["ollama", "codex", "claude"].includes(String(value.localBackend)) ? value.localBackend : undefined,
      backend: value?.voiceEngine === "subscription" ? "codex" : value && ["ollama", "codex", "claude"].includes(String(value.backend)) ? value.backend! : "ollama",
      voice: validVoice(value?.voice) ? value.voice : DEFAULT_SETTINGS.voice,
      playback: value && ["steady", "fast", "realtime"].includes(String(value.playback)) ? value.playback! : "steady",
      reasoningEffort: value && ["auto", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"].includes(String(value.reasoningEffort)) ? value.reasoningEffort! : "auto",
      codexModel: typeof value?.codexModel === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/u.test(value.codexModel) ? value.codexModel : undefined,
      localModelUrl: typeof value?.localModelUrl === "string" && validModelUrl(value.localModelUrl) ? value.localModelUrl : DEFAULT_LOCAL_MODEL_URL,
      localModel: typeof value?.localModel === "string" ? value.localModel : OLLAMA_DISCUSSION_MODEL,
      recognitionTerms: typeof value?.recognitionTerms === "string" ? value.recognitionTerms.slice(0, 240) : "",
      recognitionModel: typeof value?.recognitionModel === "string" ? value.recognitionModel : undefined,
      autoCorrection: value?.autoCorrection !== false,
    };
  } catch {
    return companion ? DEFAULT_COMPANION_SETTINGS : DEFAULT_SETTINGS;
  }
}

function resolveCodexModel(models: LocalCodexModel[], currentModel: string, model?: string): LocalCodexModel | undefined {
  if (model) return models.find((entry) => entry.model === model);
  return models.find((entry) => entry.model === currentModel) ?? models.find((entry) => entry.isDefault) ?? models[0];
}

function sourceMatches(discussion: VoiceDiscussion, source?: VoiceSource): boolean {
  if (!source) return discussion.context.mode === "chat";
  return discussion.context.source?.hostId === source.hostId
    && discussion.context.source.sessionId === source.sessionId;
}

function sourceKey(source?: VoiceSource): string {
  return source ? `${source.hostId}:${source.sessionId}` : "chat";
}

function activeDiscussionIds(): Record<string, string> {
  try {
    const value = JSON.parse(localStorage.getItem(ACTIVE_DISCUSSIONS_KEY) ?? "null") as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter(([key, id]) => key.length <= 320 && typeof id === "string" && id.length <= 160));
  } catch { return {}; }
}

function rememberDiscussion(source: VoiceSource | undefined, id: string | undefined): void {
  try {
    const selected = activeDiscussionIds();
    const key = sourceKey(source);
    if (id) selected[key] = id;
    else delete selected[key];
    localStorage.setItem(ACTIVE_DISCUSSIONS_KEY, JSON.stringify(selected));
  } catch { /* Voice history remains available when local storage is unavailable. */ }
}

function forgetDiscussion(id: string): void {
  try {
    const selected = activeDiscussionIds();
    for (const [key, activeId] of Object.entries(selected)) if (activeId === id) delete selected[key];
    localStorage.setItem(ACTIVE_DISCUSSIONS_KEY, JSON.stringify(selected));
  } catch { /* The discussion itself has already been removed. */ }
}

function formatTime(timestamp: number, language?: Language): string {
  return new Date(timestamp).toLocaleTimeString(localeTag(language), { hour: "2-digit", minute: "2-digit" });
}

function formatDate(value: string, language?: Language): string {
  const date = new Date(value);
  const today = new Date();
  const tag = localeTag(language);
  return date.toDateString() === today.toDateString()
    ? date.toLocaleTimeString(tag, { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString(tag);
}

function MarkdownPre({ children }: { children?: ReactNode }): React.JSX.Element {
  const language = useContext(VoiceLanguageContext);
  if (isValidElement<{ className?: string; children?: ReactNode }>(children)
    && children.props.className?.split(/\s+/u).includes("language-mermaid")) {
    return <MermaidDiagram source={String(children.props.children ?? "").trim()} language={language} />;
  }
  return <pre>{children}</pre>;
}

function MarkdownLink({ href, children }: { href?: string; children?: ReactNode }): React.JSX.Element {
  if (href?.startsWith("#user-content-") && href.includes("-fn")) return <a href={href}>{children}</a>;
  let allowed = false;
  try { allowed = !!href && ["http:", "https:"].includes(new URL(href).protocol); } catch { /* Invalid and relative URLs stay plain text. */ }
  if (!allowed) return <span>{children}</span>;
  return <a href={href} target="_blank" rel="noopener noreferrer" onClick={(event) => {
    event.preventDefault();
    void window.moshi.invoke(ipcChannels.externalOpen, { url: href }).catch(() => undefined);
  }}>{children}</a>;
}

const markdownComponents = { pre: MarkdownPre, a: MarkdownLink };
const remarkPlugins = [remarkGfm];

/** One reply's Markdown, parsed again only when its text changes, not on every keystroke or terminal read. */
const MessageMarkdown = memo(function MessageMarkdown({ text }: { text: string }): React.JSX.Element {
  const [clobberPrefix] = useState(() => `user-content-${crypto.randomUUID()}-`);
  return <ReactMarkdown remarkPlugins={remarkPlugins} remarkRehypeOptions={{ clobberPrefix }} components={markdownComponents}>{text}</ReactMarkdown>;
});

function TranscriptMessages({ messages, fallbackModelLabel, language }: { messages: VoiceMessage[]; fallbackModelLabel?: string; language?: Language }): React.JSX.Element {
  const lang = activeLanguage(language);
  const fallback = fallbackModelLabel ?? (lang === "en" ? "Assistant" : "助手");
  const groups: Array<{ id: string; role: VoiceMessage["role"]; timestamp: number; messages: VoiceMessage[] }> = [];
  for (const message of messages) {
    if (message.role === "assistant" && message.origin === "text" && message.text === previousCallNotice) continue;
    const previous = groups.at(-1);
    const lastMessage = previous?.messages.at(-1);
    if (previous?.role === message.role && lastMessage?.origin === "voice" && message.origin === "voice"
      && lastMessage.modelLabel === message.modelLabel
      && message.timestamp >= lastMessage.timestamp && message.timestamp - lastMessage.timestamp <= 45_000) {
      previous.messages.push(message);
    } else {
      groups.push({ id: message.id, role: message.role, timestamp: message.timestamp, messages: [message] });
    }
  }

  return <>
    {groups.map((group) => <article className="local-voice-message" key={group.id} data-role={group.role}
      aria-label={`${group.role === "user" ? (lang === "en" ? "You" : "你") : group.messages[0].modelLabel ?? fallback} · ${formatTime(group.timestamp, lang)}`}>
      {group.role === "assistant" ? <span className="local-voice-message__identity">{group.messages[0].modelLabel ?? fallback}</span> : null}
      <div className="local-voice-message__content">
        {group.role === "user"
          ? <p>{group.messages.map((message) => message.text || "…").join(" ")}</p>
          : group.messages.map((message) => <div className="local-voice-message__markdown" key={message.id}>
            <MessageMarkdown text={message.text || "…"} />
          </div>)}
      </div>
    </article>)}
  </>;
}

export function VoiceSidebar({ visible, language, source, companion = false, approvalControl, companionFocus: _companionFocus, openDocuments = emptyOpenDocuments, readTerminalContext, onClose, onSendBack, onOpenVoiceSettings, onCallActiveChange }: VoiceSidebarProps): React.JSX.Element {
  const lang = activeLanguage(language);
  const zh = lang !== "en";
  const langRef = useRef(lang);
  langRef.current = lang;
  const t = (zhText: string, enText: string): string => (zh ? zhText : enText);
  const tLive = (zhText: string, enText: string): string => (langRef.current === "en" ? enText : zhText);
  const formatError = (reason: unknown): string => errorText(reason, langRef.current);
  const { geminiLiveEnabled, realtimeVoiceEnabled, codexVoiceEnabled, localVoiceEnabled, crossSessionReadEnabled, writeActionsEnabled } = useVoiceFeatureSettings();
  const featureStatus = (enabled: boolean): string => enabled ? t("已开启", "on") : t("已关闭", "off");
  const [client] = useState(() => new LocalVoiceClient());
  const [liveKit] = useState(() => new LiveKitLocalClient());
  const subscriptionCall = useRef<LiveClient | undefined>(undefined);
  /** Bumped when a call ends, so a call still starting knows not to open. */
  const callGeneration = useRef(0);
  const callEngine = useRef<CallEngine>("local");
  const geminiCall = useRef<GeminiCall | undefined>(undefined);
  const [geminiStatus, setGeminiStatus] = useState<"idle" | "connecting" | "listening" | "reconnecting">("idle");
  const [geminiTranscripts, setGeminiTranscripts] = useState<VoiceMessage[]>([]);
  const geminiMuted = useRef(false);
  const [subscriptionStatus, setSubscriptionStatus] = useState<LiveStatus>("idle");
  const subscriptionTurnActive = useRef(false);
  const [subscriptionTurnRunning, setSubscriptionTurnRunning] = useState(false);
  const [discussions, setDiscussions] = useState<VoiceDiscussion[]>([]);
  const discussionsRef = useRef<VoiceDiscussion[]>([]);
  const [callId, setCallId] = useState<string>();
  const callIdRef = useRef<string | undefined>(undefined);
  // A voice call keeps the reply handler it started with; it reads the documents open now through this.
  const openDocumentsRef = useRef(openDocuments);
  openDocumentsRef.current = openDocuments;
  useEffect(() => {
    if (!callId) return;
    void window.moshi.invoke(voiceChannels.openDocuments, { id: callId, documents: openDocuments }).catch(() => undefined);
  }, [callId, openDocuments]);
  const [deletingHistoryId, setDeletingHistoryId] = useState<string>();
  const [confirmDeleteId, setConfirmDeleteId] = useState<string>();
  const [clearHistoryConfirm, setClearHistoryConfirm] = useState(false);
  const [clearingHistory, setClearingHistory] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const historyMutation = useRef(false);
  const [view, setView] = useState<SidebarView>("live");
  useEffect(() => {
    if (!visible || view !== "history") {
      setConfirmDeleteId(undefined);
      setClearHistoryConfirm(false);
    }
  }, [visible, view]);
  const [initialized, setInitialized] = useState(false);
  const [loading, setLoading] = useState(false);
  const [talking, setTalking] = useState(false);
  const [muted, setMuted] = useState(false);
  const [composerMode, setComposerMode] = useState<ComposerMode>("voice");
  const [modeMenuOpen, setModeMenuOpen] = useState(false);
  const autoMutedForText = useRef(false);
  const modePickerRef = useRef<HTMLDivElement>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<LocalVoiceClientState>("idle");
  const [liveKitStatus, setLiveKitStatus] = useState<LocalLiveKitState>("idle");
  const [draft, setDraft] = useState("");
  const [processingQueueId, setProcessingQueueId] = useState<string>();
  const [modelProgress, setModelProgress] = useState("");
  const [correctionProgress, setCorrectionProgress] = useState("");
  const progressRequestId = useRef<string | undefined>(undefined);
  const correctionRequestId = useRef<string | undefined>(undefined);
  const activeModelRequest = useRef<{ id: string; cancel: () => Promise<unknown> } | undefined>(undefined);
  const [windowQueues, setWindowQueues] = useState<Record<string, VoiceQueuedMessage[]>>({});
  const windowQueuesRef = useRef(windowQueues);
  windowQueuesRef.current = windowQueues;
  const processingQueue = useRef(false);
  const activeQueuedMessage = useRef<QueuedRun | undefined>(undefined);
  const queueProtocol = useRef<boolean | undefined>(undefined);
  const blockedClaim = useRef<{ id: string; expected: string } | undefined>(undefined);
  const [queueResultErrors, setQueueResultErrors] = useState<Record<string, string>>({});
  const cancelledQueuedMessageId = useRef<string | undefined>(undefined);
  const disposed = useRef(false);
  const [editingQueueId, setEditingQueueId] = useState<string>();
  const [editingQueueText, setEditingQueueText] = useState("");
  const [error, setError] = useState("");
  const [queueFailure, setQueueFailure] = useState<{ id: string; message: string }>();
  const [proposals, setProposals] = useState<ActionProposal[]>([]);
  const [actionError, setActionError] = useState("");
  const [decidingActions, setDecidingActions] = useState<ReadonlySet<string>>(new Set());
  const actionRequests = useRef(new Set<string>());
  const refreshActions = useRef<(() => Promise<void>) | undefined>(undefined);
  const [settingsDraft, setSettings] = useState(() => loadSettings(companion));
  const [subscriptionConfig, setSubscriptionConfig] = useState<VoiceConfig>();
  const [subscriptionLoading, setSubscriptionLoading] = useState(false);
  const [subscriptionNotice, setSubscriptionNotice] = useState("");
  const [apiConfig, setApiConfig] = useState<VoiceConfig>();
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [apiKeyBusy, setApiKeyBusy] = useState(false);
  const [apiNotice, setApiNotice] = useState("");
  const [subscriptionAuditionStatus, setSubscriptionAuditionStatus] = useState<AuditionStatus>("idle");
  const subscriptionAudition = useRef<VoiceAudition | undefined>(undefined);
  const subscriptionAuditionEnding = useRef<Promise<void>>(Promise.resolve());
  const [codexModels, setCodexModels] = useState<LocalCodexModel[]>([]);
  const [codexCurrentModel, setCodexCurrentModel] = useState("");
  const [codexModelsLoading, setCodexModelsLoading] = useState(false);
  const [codexModelsError, setCodexModelsError] = useState("");
  const [codexModelsRefresh, setCodexModelsRefresh] = useState(0);
  const [activeSettings, setActiveSettings] = useState(settingsDraft);
  // The composer shows what the next call will use, even if Settings has unsaved edits.
  const settings = companion && view !== "settings" ? activeSettings : settingsDraft;
  const selectedEngine: CallEngine = settings.realtimeFrontend ?? settings.voiceEngine ?? "local";
  const usesCodexModel = selectedEngine === "subscription" || (selectedEngine === "local" && settings.backend === "codex");
  const showQuickCodex = companion && selectedEngine === "subscription";
  const needsCodexModels = (view === "settings" && usesCodexModel) || (view === "live" && showQuickCodex && initialized);
  const activeSettingsRef = useRef(activeSettings);
  // Calls start from the last saved settings; edits in the settings view stay a draft until saved.
  const savedSettingsRef = useRef(activeSettings);
  const lastVoiceReplyModel = useRef(modelLabelForBackend(activeSettings.backend, activeSettings.localModel, activeSettings.codexModel));
  const [settingsNotice, setSettingsNotice] = useState("");
  const [speakerStatus, setSpeakerStatus] = useState<SpeakerStatus>();
  const [speakerBusy, setSpeakerBusy] = useState(false);
  const [speakerError, setSpeakerError] = useState("");
  const [health, setHealth] = useState<{ available: boolean; endpoint: string; error?: string }>();
  const [qwenMode, setQwenMode] = useState<QwenRuntimeMode>();
  const sidebarId = useRef(crypto.randomUUID());
  const [qwenRuntimeStatus, setQwenRuntimeStatus] = useState<QwenRuntimeStatus>();
  const [customVoices, setCustomVoices] = useState<LocalVoiceOption[]>([]);
  const [voiceLabel, setVoiceLabel] = useState("");
  const [voiceReferenceText, setVoiceReferenceText] = useState("");
  const dictionaryInputRef = useRef<HTMLInputElement>(null);
  const [importingVoice, setImportingVoice] = useState(false);
  const [review, setReview] = useState("");
  const [sendingBack, setSendingBack] = useState(false);
  const [reviewCopied, setReviewCopied] = useState(false);
  const saveTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const savedDiscussions = useRef(new Map<string, VoiceDiscussion>());
  const saveQueues = useRef(new Map<string, Promise<void>>());
  const saveConflicts = useRef(new Set<string>());
  const [saveErrors, setSaveErrors] = useState<Record<string, string>>({});
  const terminalReader = useRef(readTerminalContext);
  terminalReader.current = readTerminalContext;
  const contextSyncQueue = useRef(Promise.resolve());
  const [refreshingContext, setRefreshingContext] = useState(false);
  const [contextNotice, setContextNotice] = useState("");
  const localVoiceReady = qwenMode === "managed"
    ? Boolean(
        qwenRuntimeStatus
        && !qwenRuntimeStatus.installing
        && qwenRuntimeStatus.phase !== "error"
        && ((qwenRuntimeStatus.running && qwenRuntimeStatus.available && qwenRuntimeStatus.phase === "ready")
          || (qwenRuntimeStatus.installed && qwenRuntimeStatus.phase === "idle")),
      )
    : !!health?.available;

  // What another sidebar learns about the Qwen service, or saves, applies here too.
  useEffect(() => {
    const id = sidebarId.current;
    publishVoiceCall(id, talking);
    return () => publishVoiceCall(id, false);
  }, [talking]);
  useEffect(() => subscribeQwenRuntime((runtime) => {
    setQwenRuntimeStatus(runtime);
    setQwenMode(runtime.mode);
  }), []);
  useEffect(() => subscribeVoiceSettings(({ settings: next, from }) => {
    if (from === sidebarId.current) return;
    const previous = savedSettingsRef.current;
    savedSettingsRef.current = next;
    activeSettingsRef.current = next;
    setActiveSettings(next);
    // An untouched draft follows the save; an edited one keeps its edits but drops a stale voice.
    setSettings((draft) => JSON.stringify(draft) === JSON.stringify(previous) ? next
      : draft.voice === previous.voice ? { ...draft, voice: next.voice } : draft);
  }), []);

  useEffect(() => {
    try {
      localStorage.removeItem(EXTERNAL_VOICE_KEY);
      const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "null");
      if (typeof saved?.voice === "string" && !validVoice(saved.voice)) {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...saved, voice: DEFAULT_SETTINGS.voice }));
      }
    } catch { /* The in-memory settings already use a supported voice. */ }
  }, []);

  const setAll = (next: VoiceDiscussion[]): void => {
    discussionsRef.current = next;
    setDiscussions(next);
  };

  const enqueueDiscussionWrite = (id: string, write: () => Promise<void>): Promise<void> => {
    const previous = saveQueues.current.get(id) ?? Promise.resolve();
    const pending = previous.then(write, write);
    saveQueues.current.set(id, pending);
    const clear = (): void => { if (saveQueues.current.get(id) === pending) saveQueues.current.delete(id); };
    void pending.then(clear, clear);
    return pending;
  };

  const applyDiscussion = (committed: VoiceDiscussion, base: VoiceDiscussion, claimedId?: string): void => {
    const id = committed.id;
    const latest = discussionsRef.current.find((item) => item.id === id);
    if (!disposed.current && latest) {
      const original = discussionContent(base);
      const incoming = discussionContent(latest);
      if (claimedId) {
        // Claim/finish owns the head. Rebase edits made to the tail during the request.
        const head = committed.queue?.find((item) => item.id === claimedId);
        for (const content of [original, incoming]) {
          const index = content.queue.findIndex((item) => item.id === claimedId);
          if (index !== -1) content.queue.splice(index, 1, ...(head ? [head] : []));
        }
      }
      const merged = mergeDiscussionContent(discussionContent(committed), incoming, original);
      const next = {
        ...committed, ...merged,
        context: JSON.stringify(latest.context) === JSON.stringify(base.context) ? committed.context : latest.context,
      };
      next.title = discussionTitle(next.messages) ?? next.title;
      setAll(discussionsRef.current.map((item) => item.id === id ? next : item));
      if (callIdRef.current === id && latest.draft === base.draft) setDraft(next.draft);
    }
    savedDiscussions.current.set(id, committed);
  };

  // Writes share a baseline. Edits made during a request stay in the ref and are rebased on its response.
  const flushSave = (id: string, closingRecord?: VoiceDiscussion): Promise<void> =>
    enqueueDiscussionWrite(id, async () => {
      if (saveConflicts.current.has(id)) return;
      const current = closingRecord ?? discussionsRef.current.find((item) => item.id === id);
      const base = savedDiscussions.current.get(id);
      if (!current || !base) return;
      const changed = (key: "messages" | "draft" | "queue"): boolean => JSON.stringify(current[key] ?? []) !== JSON.stringify(base[key] ?? []);
      if (!changed("messages") && !changed("draft") && !changed("queue")) return;
      const submitted = discussionContent(current);
      const submittedContext = current.context;
      try {
        const committed = await window.moshi.invoke<VoiceDiscussion>(voiceChannels.save, { id, ...submitted, base });
        savedDiscussions.current.set(id, committed);
        if (disposed.current) return;
        applyDiscussion(committed, { ...current, ...submitted, context: submittedContext });
        setSaveErrors((previous) => {
          if (!previous[id]) return previous;
          const next = { ...previous };
          delete next[id];
          return next;
        });
      } catch (reason) {
        if (/存在冲突/u.test(rawErrorText(reason, langRef.current))) saveConflicts.current.add(id);
        if (!disposed.current) {
          setSaveErrors((previous) => ({
            ...previous,
            [id]: tLive(
              `本地记录保存失败：${formatError(reason)}${saveConflicts.current.has(id) ? " 当前未保存内容仍在此窗口，请复制需要保留的内容，重启应用并打开讨论后手动合并。" : ""}`,
              `Failed to save local history: ${formatError(reason)}${saveConflicts.current.has(id) ? " Unsaved content is still in this window. Copy what you need, restart the app, reopen the discussion, and merge manually." : ""}`,
            ),
          }));
        } else console.error("Failed to save voice discussion after close", id, reason);
      }
    });

  const finishClaim = (run: QueuedRun, outcome: VoiceQueueOutcome): Promise<void> => {
    run.outcome = outcome;
    const { discussionId: id, messageId, token } = run;
    return enqueueDiscussionWrite(id, async () => {
      const base = savedDiscussions.current.get(id);
      try {
        const committed = await window.moshi.invoke<VoiceDiscussion>(voiceChannels.queueFinish, { token, outcome });
        if (base) applyDiscussion(committed, base, messageId);
        if (!disposed.current) setQueueResultErrors((errors) => {
          const next = { ...errors };
          delete next[id];
          return next;
        });
      } catch (reason) {
        if (!disposed.current) setQueueResultErrors((errors) => ({ ...errors, [id]: formatError(reason) }));
      }
    });
  };

  const persist = (discussion: VoiceDiscussion, immediately = false): void => {
    clearTimeout(saveTimers.current.get(discussion.id));
    saveTimers.current.delete(discussion.id);
    if (immediately) void flushSave(discussion.id);
    else saveTimers.current.set(discussion.id, setTimeout(() => {
      saveTimers.current.delete(discussion.id);
      void flushSave(discussion.id);
    }, 250));
  };

  const updateDiscussion = (id: string, change: (discussion: VoiceDiscussion) => VoiceDiscussion, immediately = false): VoiceDiscussion | undefined => {
    if (disposed.current) return undefined;
    let updated: VoiceDiscussion | undefined;
    const next = discussionsRef.current.map((discussion) => {
      if (discussion.id !== id) return discussion;
      const changed = change(discussion);
      updated = { ...changed, title: discussionTitle(changed.messages) ?? changed.title, updatedAt: new Date().toISOString() };
      return updated;
    });
    if (updated) { setAll(next); persist(updated, immediately); }
    return updated;
  };

  const syncTerminalContext = (discussion: VoiceDiscussion, refreshProjectPath = false): Promise<VoiceDiscussion> => {
    const pending = contextSyncQueue.current.then(async () => {
      if (disposed.current) throw new Error(tLive("讨论已关闭。", "Discussion closed."));
      const current = discussionsRef.current.find((item) => item.id === discussion.id) ?? discussion;
      const linked = current.context.source;
      const reader = terminalReader.current;
      if (!linked || !reader) return current;
      const terminal = reader(linked);
      const context = await window.moshi.invoke<VoiceContext>(voiceChannels.refreshContext, {
        id: current.id, source: { hostId: linked.hostId, sessionId: linked.sessionId, ...terminal, ...(refreshProjectPath ? { refreshProjectPath: true } : {}) },
      });
      if (disposed.current) throw new Error(tLive("讨论已关闭。", "Discussion closed."));
      // Merge into the latest record so a refresh cannot erase incoming speech or edits.
      const latest = discussionsRef.current.find((item) => item.id === current.id) ?? current;
      const next = { ...latest, context };
      if (JSON.stringify(latest.context) !== JSON.stringify(context)) {
        const all = discussionsRef.current.map((item) => item.id === next.id ? next : item);
        // A read of an unchanged terminal only moves the capture time, which nothing on screen shows:
        // requests still get it from the ref, without re-rendering the transcript every 1.5 s.
        if (JSON.stringify({ ...latest.context, capturedAt: "" }) === JSON.stringify({ ...context, capturedAt: "" })) discussionsRef.current = all;
        else setAll(all);
      }
      setContextNotice(context.terminalStatus === "unavailable" ? tLive("终端未连接，当前保留的是旧快照", "Terminal disconnected; showing previous snapshot") : "");
      return next;
    });
    contextSyncQueue.current = pending.then(() => undefined, () => undefined);
    return pending;
  };

  const refreshTerminal = async (): Promise<void> => {
    const current = discussionsRef.current.find((item) => item.id === callIdRef.current);
    if (!current) return;
    setRefreshingContext(true);
    try {
      const next = await syncTerminalContext(current, true);
      if (next.context.terminalStatus === "live") setContextNotice(tLive("终端内容已更新", "Terminal context updated"));
    } catch (reason) { if (!disposed.current) setContextNotice(tLive(`终端同步失败：${formatError(reason)}`, `Terminal sync failed: ${formatError(reason)}`)); }
    finally { if (!disposed.current) setRefreshingContext(false); }
  };

  // Only whether a model is answering matters here; its progress line changes on every step.
  const modelBusy = modelProgress !== "" || correctionProgress !== "";
  useEffect(() => {
    if (!initialized || !callId || (!visible && !talking && !modelBusy && !processingQueueId) || !terminalReader.current) return;
    let pending = false;
    const sync = (): void => {
      const current = discussionsRef.current.find((item) => item.id === callIdRef.current);
      if (pending || !current?.context.source) return;
      pending = true;
      void syncTerminalContext(current).catch((reason) => {
        if (!disposed.current) setContextNotice(tLive(`终端同步失败：${formatError(reason)}`, `Terminal sync failed: ${formatError(reason)}`));
      }).finally(() => { pending = false; });
    };
    sync();
    const timer = setInterval(sync, 1500);
    return () => clearInterval(timer);
  }, [initialized, callId, visible, talking, modelBusy, processingQueueId]);

  const appendMessage = (id: string, role: VoiceMessage["role"], text: string, origin: VoiceMessage["origin"], modelLabel?: string): string => {
    const messageId = crypto.randomUUID();
    updateDiscussion(id, (discussion) => ({
      ...discussion,
      messages: [...discussion.messages, { id: messageId, role, text, origin, timestamp: Date.now(), ...(modelLabel ? { modelLabel } : {}) }],
    }));
    return messageId;
  };

  const upsertLiveKitTranscript = (id: string, transcript: LocalLiveKitTranscript, replyModel: string): void => {
    const messageId = `livekit-${transcript.role}-${transcript.id}`;
    const modelLabel = transcript.role === "assistant" ? replyModel : undefined;
    updateDiscussion(id, (discussion) => {
      const existing = discussion.messages.find((message) => message.id === messageId);
      if (existing) {
        return {
          ...discussion,
          messages: discussion.messages.map((message) => message.id === messageId
            ? { ...message, text: transcript.text, ...(modelLabel ? { modelLabel } : {}) }
            : message),
        };
      }
      return {
        ...discussion,
        messages: [...discussion.messages, {
          id: messageId,
          role: transcript.role,
          text: transcript.text,
          origin: "voice",
          timestamp: Date.now(),
          startMs: transcript.startMs,
          endMs: transcript.endMs,
          ...(modelLabel ? { modelLabel } : {}),
        }],
      };
    });
  };

  const createDiscussion = async (): Promise<VoiceDiscussion> => {
    const created = await window.moshi.invoke<VoiceDiscussion>(voiceChannels.create, { source });
    savedDiscussions.current.set(created.id, created);
    setAll([created, ...discussionsRef.current]);
    callIdRef.current = created.id;
    setCallId(created.id);
    rememberDiscussion(source, created.id);
    return created;
  };

  const prepare = async (voice: LocalVoiceRole): Promise<void> => {
    try {
      setError("");
      if (qwenMode === "managed" && !localVoiceReady) throw new Error(tLive("ELO 托管的 Qwen 服务尚未就绪，请在语音设置中完成部署或启动服务。", "The ELO-managed Qwen service is not ready. Finish setup or start it in Voice settings."));
      await client.prepare(voice, setStatus);
    } catch (reason) {
      setError(tLive(`本地声音尚未就绪：${formatError(reason)}`, `Local voice is not ready: ${formatError(reason)}`));
      throw reason;
    }
  };

  useEffect(() => {
    if (!visible || initialized) return;
    let cancelled = false;
    setLoading(true);
    // Know a Moshi-managed Qwen service before the settings view is ever opened.
    void window.moshi.invoke<QwenRuntimeStatus>(voiceChannels.qwenRuntimeStatus).then((runtime) => {
      if (cancelled || !runtime || typeof runtime.mode !== "string") return;
      setQwenRuntimeStatus(runtime);
      setQwenMode(runtime.mode);
    }).catch(() => undefined);
    void Promise.all([
      window.moshi.invoke<VoiceDiscussion[]>(voiceChannels.list),
      client.health(),
    ]).then(async ([items, nextHealth]) => {
      const savedVoices = nextHealth?.available
        ? await window.moshi.invoke<LocalVoiceOption[]>(voiceChannels.localVoices).catch(() => [])
        : [];
      if (cancelled) return;
      savedDiscussions.current = new Map(items.map((item) => [item.id, item]));
      setAll(items);
      setHealth(nextHealth);
      setCustomVoices(Array.isArray(savedVoices) ? savedVoices : []);
      if (selectedEngine === "local" && settings.backend === "ollama") {
        void window.moshi.invoke(voiceChannels.localAgentWarmup, settings).catch(() => undefined);
      }
      // Earlier versions created an empty discussion whenever a call was resumed.
      // Prefer the latest discussion with messages so its text context is restored.
      const rememberedId = activeDiscussionIds()[sourceKey(source)];
      let current = items.find((discussion) => discussion.id === rememberedId && sourceMatches(discussion, source))
        ?? items.find((discussion) => sourceMatches(discussion, source) && discussion.messages.length > 0)
        ?? items.find((discussion) => sourceMatches(discussion, source));
      if (!current) current = await createDiscussion();
      if (cancelled) return;
      callIdRef.current = current.id;
      setCallId(current.id);
      rememberDiscussion(source, current.id);
      setDraft(current.draft ?? "");
      if (current.queue?.length) {
        setComposerMode("text");
        setTalking(false);
      }
      setInitialized(true);
    }).catch((reason) => { if (!cancelled) setError(formatError(reason)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [visible, initialized]);

  useEffect(() => {
    disposed.current = false;
    client.connect();
    return () => {
      disposed.current = true;
      const request = activeModelRequest.current;
      if (request) void request.cancel().catch(() => undefined);
      const queued = activeQueuedMessage.current;
      const pendingSaveIds = new Set(saveTimers.current.keys());
      for (const [id, items] of Object.entries(windowQueuesRef.current)) if (items.length) pendingSaveIds.add(id);
      if (queued && queueProtocol.current === false) pendingSaveIds.add(queued.discussionId);
      for (const id of pendingSaveIds) {
        const discussion = discussionsRef.current.find((item) => item.id === id);
        if (!discussion) continue;
        const queue = queued?.discussionId === id && queueProtocol.current === false
          ? discussion.queue?.map((item) => item.id === queued.messageId ? { ...item, status: "failed" as const, error: tLive("讨论窗口已关闭，请重试。", "Discussion panel closed. Try again.") } : item)
          : discussion.queue;
        // Recover unsent window-only text as a draft, never auto-replay it.
        const unsent = windowQueuesRef.current[id]?.map((item) => item.text) ?? [];
        const recovered = [...unsent, discussion.draft].filter(Boolean).join("\n\n");
        void flushSave(id, { ...discussion, queue, draft: unsent.length && recovered.length <= 16_000 ? recovered : discussion.draft });
      }
      if (queued?.token && !queued.outcome) {
        void finishClaim(queued, { kind: "failed", error: tLive("讨论窗口已关闭，请重试。", "Discussion panel closed. Try again.") });
      }
      for (const timer of saveTimers.current.values()) clearTimeout(timer);
      saveTimers.current.clear();
      void client.dispose();
      void liveKit.stop();
      const live = subscriptionCall.current;
      subscriptionCall.current = undefined;
      void live?.stop();
      void stopGeminiCall();
      void subscriptionAudition.current?.stop();
    };
  }, [client, liveKit]);

  useEffect(() => { activeSettingsRef.current = activeSettings; }, [activeSettings]);

  useEffect(() => {
    if (!visible || !callId) return;
    let active = true;
    let revision = 0;
    const showPending = (items: unknown[]): void => {
      if (!active) return;
      const pending = (items as ActionProposal[]).filter((proposal) =>
        proposal?.sessionId === callId && proposal.expiresAt > Date.now());
      setProposals(pending);
    };
    const refresh = async (): Promise<void> => {
      const requested = ++revision;
      try {
        const items = await window.moshi.invoke<ActionProposal[]>(voiceActionChannels.listProposals);
        if (requested === revision && Array.isArray(items)) showPending(items);
      } catch (reason) {
        if (active && requested === revision && !missingChannel(reason)) setActionError(formatError(reason));
      }
    };
    refreshActions.current = refresh;
    setActionError("");
    const unsubscribe = window.moshi.onVoiceActionChanged?.((items) => {
      revision++;
      showPending(items);
    });
    void refresh();
    return () => {
      active = false;
      refreshActions.current = undefined;
      unsubscribe?.();
    };
  }, [callId, visible]);

  const decideAction = async (proposal: ActionProposal, approve: boolean): Promise<void> => {
    if (proposal.sessionId !== callIdRef.current || actionRequests.current.has(proposal.id)) return;
    const refresh = refreshActions.current;
    actionRequests.current.add(proposal.id);
    setDecidingActions(new Set(actionRequests.current));
    setActionError("");
    const target = { proposalId: proposal.id, paramsHash: proposal.paramsHash };
    try {
      const result = await window.moshi.invoke<{ status?: string; message?: string } | undefined>(
        approve ? voiceActionChannels.approve : voiceActionChannels.decline,
        target,
      );
      if (result?.message && refresh === refreshActions.current) setActionError(voiceSettingsText(result.message, langRef.current));
    } catch (reason) {
      if (refresh === refreshActions.current) setActionError(formatError(reason));
    } finally {
      await refresh?.();
      actionRequests.current.delete(proposal.id);
      if (!disposed.current) setDecidingActions(new Set(actionRequests.current));
    }
  };

  useEffect(() => {
    if (!visible || !needsCodexModels) {
      setSubscriptionLoading(false);
      setCodexModelsLoading(false);
      return;
    }
    let cancelled = false;
    setSubscriptionLoading(true);
    setCodexModelsLoading(true);
    setCodexModelsError("");
    setSubscriptionNotice("");
    // Always probe the account first. The previous view's cached login can
    // be stale after signing out in a different window.
    void window.moshi.invoke<VoiceConfig>(voiceChannels.config, { provider: "subscription" }).then(async (config) => {
      if (cancelled) return;
      setSubscriptionConfig(config);
      if (!config?.subscription.signedIn) {
        setCodexModels([]);
        setCodexCurrentModel("");
        return;
      }
      const catalog = await window.moshi.invoke<LocalCodexModelCatalog>(voiceChannels.codexModels, { id: callId });
      if (cancelled) return;
      setCodexModels(catalog.models);
      setCodexCurrentModel(catalog.currentModel);
    }).catch((reason) => {
      if (cancelled) return;
      setCodexModels([]);
      setCodexCurrentModel("");
      setCodexModelsError(formatError(reason));
    }).finally(() => {
      if (!cancelled) {
        setSubscriptionLoading(false);
        setCodexModelsLoading(false);
      }
    });
    return () => { cancelled = true; };
  }, [visible, needsCodexModels, view, selectedEngine, callId, codexModelsRefresh]);

  useEffect(() => {
    if (visible && view === "settings" && !talking && selectedEngine === "subscription") return;
    void stopSubscriptionAudition();
  }, [visible, view, talking, selectedEngine]);

  const stopSubscriptionAudition = async (): Promise<void> => {
    const audition = subscriptionAudition.current;
    subscriptionAudition.current = undefined;
    if (audition) subscriptionAuditionEnding.current = subscriptionAuditionEnding.current.catch(() => undefined).then(() => audition.stop());
    await subscriptionAuditionEnding.current;
    setSubscriptionAuditionStatus("idle");
  };

  const selectSubscriptionVoice = async (voice: string | null): Promise<void> => {
    setSubscriptionLoading(true);
    setSubscriptionNotice("");
    try {
      await stopSubscriptionAudition();
      const config = await window.moshi.invoke<VoiceConfig>(voiceChannels.setVoice, { provider: "subscription", voice });
      setSubscriptionConfig(config);
      setSubscriptionNotice(tLive("音色已保存，下次通话生效。", "Voice saved. Takes effect on your next call."));
    } catch (reason) { setSubscriptionNotice(formatError(reason)); }
    finally { setSubscriptionLoading(false); }
  };

  const previewSubscriptionVoice = async (): Promise<void> => {
    if (subscriptionAudition.current) {
      // A preview that played to its end still sits here; the button already reads 试听音色, so play again.
      const finished = subscriptionAuditionStatus === "idle";
      await stopSubscriptionAudition();
      if (!finished) return;
    }
    const voice = subscriptionConfig?.selectedVoice || subscriptionConfig?.defaultVoice;
    if (!voice) return;
    setSubscriptionNotice("");
    const audition = new VoiceAudition({
      status: (status) => { if (subscriptionAudition.current === audition) setSubscriptionAuditionStatus(status); },
      level: () => undefined,
      mouth: () => undefined,
      warning: (message) => { if (subscriptionAudition.current === audition) setSubscriptionNotice(message); },
      error: (message) => { if (subscriptionAudition.current === audition) setSubscriptionNotice(message); },
    });
    subscriptionAudition.current = audition;
    try { await audition.start(voice); }
    catch (reason) {
      if (subscriptionAudition.current === audition) {
        setSubscriptionNotice(formatError(reason));
        await stopSubscriptionAudition();
      }
    }
  };

  useEffect(() => {
    if (!visible || view !== "settings" || selectedEngine !== "local") return;
    let cancelled = false;
    let pending = false;
    const refresh = (): void => {
      if (pending) return;
      pending = true;
      const status = liveKit.connected
        ? liveKit.speakerControl("status")
        : window.moshi.invoke<SpeakerStatus>(voiceChannels.localSpeakerStatus);
      void status.then((value) => {
        if (!cancelled) { setSpeakerStatus(value); setSpeakerError(""); }
      }).catch((reason) => { if (!cancelled) setSpeakerError(formatError(reason)); })
        .finally(() => { pending = false; });
    };
    refresh();
    const interval = setInterval(refresh, 1500);
    return () => { cancelled = true; clearInterval(interval); };
  }, [visible, view, selectedEngine, liveKitStatus, liveKit]);

  const controlSpeaker = async (action: "enroll" | "cancel" | "enable" | "disable" | "delete"): Promise<void> => {
    setSpeakerBusy(true);
    setSpeakerError("");
    try {
      if (!liveKit.connected && (action === "enroll" || action === "cancel")) throw new Error(tLive("请先开始语音通话，再录制声纹。", "Start a voice call before recording your voiceprint."));
      const status = liveKit.connected
        ? await liveKit.speakerControl(action)
        : await window.moshi.invoke<SpeakerStatus>(voiceChannels.localSpeakerControl, { action });
      setSpeakerStatus(status);
    }
    catch (reason) { setSpeakerError(formatError(reason)); }
    finally { setSpeakerBusy(false); }
  };

  useEffect(() => {
    return window.moshi.onVoiceProgress?.((event) => {
      if (event.requestId === progressRequestId.current) setModelProgress(event.text);
      else if (event.requestId === correctionRequestId.current) setCorrectionProgress(event.text);
    });
  }, []);

  useEffect(() => {
    if (!talking || callEngine.current !== "local" || activeSettings.voiceEngine === "subscription"
      || (activeSettings.backend !== "ollama" && activeSettings.autoCorrection === false)) return;
    // Keep the local model resident for corrections and replies for the whole call.
    const warmup = (): void => { void window.moshi.invoke(voiceChannels.localAgentWarmup, activeSettings).catch(() => undefined); };
    warmup();
    const timer = window.setInterval(warmup, 4 * 60_000);
    return () => window.clearInterval(timer);
  }, [talking, activeSettings.voiceEngine, activeSettings.backend, activeSettings.autoCorrection, activeSettings.localModel, activeSettings.localModelUrl]);

  useEffect(() => {
    onCallActiveChange?.(talking);
  }, [talking, onCallActiveChange]);

  useEffect(() => {
    if (!visible || view !== "settings" || selectedEngine !== "openai-api") return;
    let active = true;
    void window.moshi.invoke<VoiceConfig>(voiceChannels.config, { provider: "api" })
      .then((config) => { if (active) setApiConfig(config); })
      .catch(() => undefined);
    return () => { active = false; };
  }, [visible, view, selectedEngine]);

  useEffect(() => {
    // A discussion left open behind another Session must not keep listening.
    // In companion mode, collapsing to the floating orb intentionally keeps the live call open.
    const shouldMute = (!companion && !visible) || muted || composerMode === "text";
    geminiMuted.current = shouldMute;
    if (!talking) return;
    if (callEngine.current === "subscription" || callEngine.current === "openai-api") subscriptionCall.current?.mute(shouldMute);
    else if (callEngine.current === "gemini-live") geminiCall.current?.audio?.mute(shouldMute);
    else if (liveKit.connected) void liveKit.setMuted(shouldMute).catch(() => undefined);
  }, [companion, visible, talking, muted, composerMode, liveKitStatus, subscriptionStatus, liveKit]);

  useEffect(() => {
    if (geminiCall.current && (!geminiLiveEnabled || !realtimeVoiceEnabled)) void endCall();
  }, [geminiLiveEnabled, realtimeVoiceEnabled]);

  useEffect(() => {
    if (!modeMenuOpen) return;
    const closeOutside = (event: PointerEvent): void => {
      if (!modePickerRef.current?.contains(event.target as Node)) setModeMenuOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setModeMenuOpen(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [modeMenuOpen]);

  const currentDiscussion = discussions.find((discussion) => discussion.id === callId);
  const localQueue = callId ? windowQueues[callId] : undefined;
  const call = currentDiscussion && localQueue?.length
    ? { ...currentDiscussion, queue: [...(currentDiscussion.queue ?? []), ...localQueue] } : currentDiscussion;
  const queueError = queueFailure && call?.queue?.some((item) => item.id === queueFailure.id) ? queueFailure.message : "";
  const editLimit = localQueue?.some((item) => item.id === editingQueueId) ? MAX_MESSAGE_LENGTH : SHARED_QUEUE_TEXT_LIMIT;
  const updateWindowQueue = (id: string, change: (items: VoiceQueuedMessage[]) => VoiceQueuedMessage[]): void => {
    setWindowQueues((queues) => ({ ...queues, [id]: change(queues[id] ?? []) }));
  };
  const hasQueuedMessages = !!call?.queue?.length;
  const latestMessage = call?.messages.at(-1);
  useEffect(() => {
    if (!visible || view !== "live" || !transcriptRef.current) return;
    transcriptRef.current.scrollTop = transcriptRef.current.scrollHeight;
  }, [visible, view, callId, call?.messages.length, latestMessage?.text, geminiTranscripts]);
  const localBusy = ["preparing", "thinking", "speaking", "stopping"].includes(status);
  const liveKitBusy = liveKitStatus === "connecting" || liveKitStatus === "thinking" || liveKitStatus === "speaking";
  const subscriptionBusy = subscriptionStatus === "connecting" || subscriptionStatus === "closing";
  const busy = localBusy || liveKitBusy || subscriptionBusy || !!processingQueueId
    || geminiStatus === "connecting" || geminiStatus === "reconnecting";
  const isSubscriptionCall = talking && (callEngine.current === "subscription" || callEngine.current === "openai-api");
  const isOpenAiApiCall = talking && callEngine.current === "openai-api";
  const isGeminiCall = talking && callEngine.current === "gemini-live";
  const callStatus = loading ? t("正在打开讨论", "Opening discussion")
    : !call ? t("还没有讨论 · 点击右上角新建", "No discussion yet · Click + to start one")
    : isOpenAiApiCall && subscriptionStatus === "connecting" ? t("正在连接 OpenAI API 语音", "Connecting OpenAI API voice")
    : isOpenAiApiCall && subscriptionStatus === "closing" ? t("正在结束通话", "Ending call")
    : isOpenAiApiCall && subscriptionTurnRunning ? t("OpenAI API 正在回答", "OpenAI API is replying")
    : isOpenAiApiCall && muted ? t("麦克风已静音 · 通话仍保持", "Microphone muted · Call active")
    : isOpenAiApiCall ? t("OpenAI API · 正在聆听", "OpenAI API · Listening")
    : isSubscriptionCall && subscriptionStatus === "connecting" ? t("正在连接 Codex 订阅语音", "Connecting Codex subscription voice")
    : isSubscriptionCall && subscriptionStatus === "closing" ? t("正在结束通话", "Ending call")
    : isSubscriptionCall && subscriptionTurnRunning ? t("Codex 正在回答", "Codex is replying")
    : isSubscriptionCall && muted ? t("麦克风已静音 · 通话仍保持", "Microphone muted · Call active")
    : isSubscriptionCall ? t("正在聆听 · 可随时打断", "Listening · Speak anytime to interrupt")
    : isGeminiCall && geminiStatus === "connecting" ? t("正在连接 Gemini Live", "Connecting to Gemini Live")
    : isGeminiCall && geminiStatus === "reconnecting" ? t("正在重新连接 Gemini Live", "Reconnecting to Gemini Live")
    : isGeminiCall && muted ? t("麦克风已静音 · 通话仍保持", "Microphone muted · Call active")
    : isGeminiCall ? t("Gemini Live · 正在聆听", "Gemini Live · Listening")
    : status === "thinking" && composerMode === "text" ? t("正在组织回答", "Drafting reply")
    : !talking && composerMode === "text" ? t(`语音未连接 · 文字发送至 ${textProvider(activeSettings)}`, `Voice disconnected · Text via ${textProvider(activeSettings)}`)
    : !talking && liveKitStatus === "error" ? t("连接已断开 · 点击下方按钮重新通话", "Disconnected · Click below to reconnect")
    : !talking && !call?.messages.length ? t("语音未连接 · 点击下方按钮开始", "Voice disconnected · Click below to start")
    : !talking ? t("通话已结束 · 记录已保留", "Call ended · Transcript saved")
    : status === "preparing" ? t("正在预热本地声音", "Warming up local voice")
    : status === "stopping" ? t("正在打断", "Interrupting")
    : status === "thinking" || liveKitStatus === "thinking" ? t("正在组织回答", "Drafting reply")
    : status === "speaking" || liveKitStatus === "speaking" ? t("正在播放 · 直接说话即可打断", "Speaking · Talk anytime to interrupt")
    : liveKitStatus === "connecting" ? t("正在连接 LiveKit 与本地识别", "Connecting LiveKit and local recognition")
    : liveKitStatus === "error" ? t("LiveKit 未连接 · 仍可文字讨论", "LiveKit disconnected · Text still available")
    : composerMode === "text" ? t("文字讨论中 · 麦克风已暂停", "Text mode · Microphone paused")
    : muted ? t("麦克风已静音 · 通话仍保持", "Microphone muted · Call active")
    : t("正在聆听 · 可随时打断", "Listening · Speak anytime to interrupt");
  const voiceInputStatus = isSubscriptionCall ? subscriptionStatus === "connecting" ? t("连接中", "Connecting") : t("通话中", "In call")
    : !talking && liveKitStatus === "error" ? t("连接失败", "Connection failed")
    : !talking && !call?.messages.length ? t("未连接", "Disconnected")
    : !talking ? t("通话已结束", "Call ended")
    : liveKitStatus === "connecting" ? t("连接中", "Connecting")
    : liveKitStatus === "error" ? t("连接失败", "Connection failed")
    : liveKit.connected ? t("通话中", "In call")
    : t("等待连接", "Waiting to connect");
  const canCaptureSpeaker = !isSubscriptionCall && liveKit.connected && !muted && composerMode === "voice";
  const canInterruptVoice = talking && composerMode === "voice"
    && !isSubscriptionCall && !isGeminiCall
    && ((localBusy && status !== "preparing") || liveKitStatus === "thinking" || liveKitStatus === "speaking");
  const activityText = modelProgress || correctionProgress || (isSubscriptionCall && subscriptionTurnRunning ? t("Codex 正在回答", "Codex is replying") : talking && (liveKitStatus === "speaking" || status === "speaking") ? t("正在播放语音", "Playing speech") : "");
  const selectedCodexModel = resolveCodexModel(codexModels, codexCurrentModel, settings.codexModel);

  const runTextBackend = async (
    discussion: VoiceDiscussion,
    messages: VoiceMessage[],
    selected = activeSettingsRef.current,
    kind: "chat" | "summary" = "chat",
    delivery: "text" | "voice" = "text",
    onSpeech?: (speech: string) => Promise<void>,
  ): Promise<DiscussionReply> => {
    const id = crypto.randomUUID();
    let speechDelivery = Promise.resolve();
    const stopSpeech = onSpeech ? window.moshi.onVoiceProgress?.((event) => {
      if (event.requestId === id && event.speech) speechDelivery = onSpeech(event.speech).catch(() => undefined);
    }) : undefined;
    progressRequestId.current = id;
    const controller = new AbortController();
    const cancelChannel = selected.realtimeFrontend === "openai-api" || selected.backend === "codex" ? voiceChannels.cancel : voiceChannels.localCancel;
    activeModelRequest.current = {
      id, cancel: async () => {
        controller.abort();
        if (selected.realtimeFrontend !== "gemini-live") await window.moshi.invoke(cancelChannel, { requestId: id });
      },
    };
    setModelProgress(tLive(`正在连接 ${textProvider(selected)}`, `Connecting to ${textProvider(selected)}`));
    try {
      if (selected.realtimeFrontend === "gemini-live") {
        if (!geminiLiveEnabled || !realtimeVoiceEnabled) throw new Error(tLive("Gemini Live 已关闭，请在语音设置中开启。", "Gemini Live is off. Enable it in Voice settings."));
        const text = kind === "summary"
          ? [tLive("请总结以下对话。", "Summarize the following conversation."), ...messages.map((message) => message.text)].join("\n")
          : messages.at(-1)?.text ?? "";
        return await geminiTextTurn(discussion.id, redactVoiceSecrets(text), controller.signal, langRef.current);
      }
      discussion = await syncTerminalContext(discussion);
      controller.signal.throwIfAborted();
      const request = {
        requestId: id,
        kind,
        delivery,
        reasoningEffort: selected.reasoningEffort,
        openDocuments: openDocumentsRef.current,
        messages: kind === "chat" ? withEarlierSessionHistory(discussion, messages, discussionsRef.current) : messages,
      };
      const api = selected.realtimeFrontend === "openai-api";
      const result = api || selected.backend === "codex"
        ? await window.moshi.invoke<VoiceChatResult>(voiceChannels.chat, {
          ...request,
          id: discussion.id,
          ...(api ? { provider: "api" } : { provider: "subscription", codexModel: selected.codexModel }),
        })
        : await window.moshi.invoke<DiscussionReply & { projectPath?: string }>(voiceChannels.localAgentText, {
          ...request,
          discussionId: discussion.id,
          backend: selected.backend,
          projectPath: discussion.context.projectPath,
          context: discussion.context,
          localModelUrl: selected.localModelUrl,
          localModel: selected.localModel,
        } satisfies LocalAgentTextRequest);
      if (result.projectPath && result.projectPath !== discussion.context.projectPath) {
        updateDiscussion(discussion.id, (current) => ({ ...current, context: { ...current.context, mode: "work", projectPath: result.projectPath } }));
      }
      return result;
    } finally {
      stopSpeech?.();
      await speechDelivery;
      if (progressRequestId.current === id) { progressRequestId.current = undefined; setModelProgress(""); }
      if (activeModelRequest.current?.id === id) activeModelRequest.current = undefined;
    }
  };

  const processNextQueuedMessage = async (): Promise<void> => {
    if (processingQueue.current || activeModelRequest.current || !initialized) return;
    let discussion = discussionsRef.current.find((item) => item.id === callIdRef.current);
    const windowOnly = !discussion?.queue?.length;
    let queued = discussion?.queue?.[0] ?? localQueue?.[0];
    if (!discussion || !queued || queued.status !== "queued") return;
    const id = discussion.id;
    const messageId = queued.id;
    const expected = JSON.stringify(queued);
    if (blockedClaim.current?.id === id && blockedClaim.current.expected === expected) return;
    // Older desktop queue entries have no realtimeFrontend. Snapshot the
    // current route before awaiting a claim. A retry in this window keeps its
    // original route, even if another engine is now taking calls.
    const legacyRoute = !windowOnly && queued.origin !== "phone" && activeSettingsRef.current.realtimeFrontend
      ? activeSettingsRef.current : undefined;
    const route: SidebarVoiceSettings = legacyRoute ?? queued.settings;
    const sameEngine = (route.realtimeFrontend ?? route.voiceEngine) === callEngine.current;
    const live = talking && callEngine.current === "subscription" && (!windowOnly || sameEngine) ? subscriptionCall.current : undefined;
    const gemini = talking && callEngine.current === "gemini-live" && (!windowOnly || sameEngine) ? geminiCall.current : undefined;
    if (live && (subscriptionStatus !== "listening" || subscriptionTurnActive.current || subscriptionTurnRunning)) return;
    if (gemini && (geminiStatus !== "listening" || !gemini.sessionId)) return;
    processingQueue.current = true;
    const run: QueuedRun = { discussionId: id, messageId };
    activeQueuedMessage.current = run;
    setProcessingQueueId(messageId);
    setQueueFailure(undefined);
    try {
      if (!windowOnly && queueProtocol.current !== false) {
        // Persist new messages and edits before comparing the head with main's normalized queue.
        await flushSave(id);
        if (disposed.current) return;
        let claimed: VoiceQueueClaim | undefined;
        try {
          await enqueueDiscussionWrite(id, async () => {
            const base = savedDiscussions.current.get(id);
            const current = discussionsRef.current.find((item) => item.id === id);
            const head = base?.queue?.[0];
            if (disposed.current || !base || !head || head.id !== messageId || head.status !== "queued"
              || JSON.stringify(head) !== JSON.stringify(current?.queue?.[0])) return;
            const result = await window.moshi.invoke<VoiceQueueClaim | undefined>(voiceChannels.queueClaim, { id, expected: head });
            // Older bridges may reject the channel or omit its response.
            if (result === undefined && queueProtocol.current === undefined) {
              queueProtocol.current = false;
              return;
            }
            if (!result?.discussion || result.discussion.id !== id) throw new Error(tLive("主进程返回了无效的队列认领结果。", "Main process returned an invalid queue claim result."));
            queueProtocol.current = true;
            claimed = result;
            run.token = result.token;
            applyDiscussion(result.discussion, base, result.token ? messageId : undefined);
          });
        } catch (reason) {
          if (queueProtocol.current === undefined && missingChannel(reason)) queueProtocol.current = false;
          else throw reason;
        }
        if (disposed.current) {
          if (run.token && !run.outcome) await finishClaim(run, { kind: "failed", error: tLive("讨论窗口已关闭，消息尚未派发。", "Discussion panel closed before the message was dispatched.") });
          return;
        }
        if (queueProtocol.current !== false && !claimed?.token) {
          // If another client still holds the head, wait for the next refresh before trying again.
          blockedClaim.current = { id, expected };
          return;
        }
        discussion = claimed?.discussion ?? discussionsRef.current.find((item) => item.id === id);
        queued = discussion?.queue?.[0];
        if (!discussion || !queued || queued.id !== messageId) return;
      }
      const user: VoiceMessage = {
        id: messageId, role: "user", text: queued.text, origin: "text", timestamp: queued.createdAt,
      };
      let reply: VoiceMessage | undefined;
      if (live) {
        // A slow terminal refresh must not delay sending typed text to the live call.
        if (subscriptionCall.current !== live) throw new Error(tLive("语音通话已结束，请重试。", "The voice call has ended. Try again."));
        subscriptionTurnActive.current = true;
        setSubscriptionTurnRunning(true);
        await live.sendText(queued.text, discussion.messages);
      } else if (gemini) {
        if (geminiCall.current !== gemini) throw new Error(tLive("语音通话已结束，请重试。", "The voice call has ended. Try again."));
        await window.moshi.invoke(voiceGeminiChannels.sendText, { sessionId: gemini.sessionId, text: queued.text });
      } else {
        setStatus("thinking");
        const selected = legacyRoute ?? queued.settings;
        const answer = (await runTextBackend(discussion, [...discussion.messages, user], selected)).text;
        reply = {
          id: crypto.randomUUID(), role: "assistant", text: answer, origin: "text", timestamp: Date.now(),
          modelLabel: textProvider(selected),
        };
      }
      if (disposed.current) return;
      if (run.token) {
        await finishClaim(run, { kind: "completed", ...(reply ? { reply } : {}) });
      } else if (windowOnly) {
        updateWindowQueue(id, (items) => items.filter((item) => item.id !== messageId));
        updateDiscussion(id, (current) => ({
          ...current, messages: [...current.messages, user, ...(reply ? [reply] : [])],
        }), true);
      } else {
        const head = discussionsRef.current.find((item) => item.id === id)?.queue?.[0];
        if (head?.id !== messageId || head.text !== user.text) return;
        updateDiscussion(id, (current) => ({
          ...current,
          queue: (current.queue ?? []).filter((item) => item.id !== messageId),
          messages: [...current.messages, user, ...(reply ? [reply] : [])],
        }), true);
      }
    } catch (reason) {
      const failure = formatError(reason);
      if (run.token && !run.outcome) await finishClaim(run, { kind: "failed", error: failure });
      if (disposed.current) return;
      if (live) { subscriptionTurnActive.current = false; setSubscriptionTurnRunning(false); }
      if (windowOnly) {
        updateWindowQueue(id, (items) => items.map((item) => item.id === messageId ? { ...item, status: "failed", error: failure } : item));
      } else if (queueProtocol.current === false) {
        updateDiscussion(id, (current) => ({
          ...current,
          queue: (current.queue ?? []).map((item) => item.id === messageId ? { ...item, status: "failed", error: failure } : item),
        }), true);
      } else if (!run.token) blockedClaim.current = { id, expected };
      setQueueFailure({ id: messageId, message: cancelledQueuedMessageId.current === messageId
        ? tLive("已停止执行。消息可编辑或重试。", "Stopped. You can edit or retry the message.")
        : tLive(`排队消息发送失败：${failure}`, `Failed to send queued message: ${failure}`) });
    } finally {
      processingQueue.current = false;
      activeQueuedMessage.current = undefined;
      if (cancelledQueuedMessageId.current === messageId) cancelledQueuedMessageId.current = undefined;
      if (!disposed.current) {
        setProcessingQueueId(undefined);
        if (!live) setStatus("idle");
      }
    }
  };

  useEffect(() => {
    if (!initialized || processingQueue.current || activeModelRequest.current) return;
    const discussion = discussions.find((item) => item.id === callId);
    if ((discussion?.queue?.[0] ?? localQueue?.[0])?.status === "queued") void processNextQueuedMessage();
  }, [initialized, discussions, callId, localQueue, processingQueueId, subscriptionStatus, subscriptionTurnRunning, geminiStatus, liveKitStatus, status, modelProgress]);

  // Mobile clients and other windows can change the queue while this sidebar is open.
  useEffect(() => {
    if (!visible || !initialized || !callId) return;
    let active = true;
    let reading = false;
    const refresh = async (): Promise<void> => {
      if (reading || queueProtocol.current === false || saveQueues.current.has(callId) || saveConflicts.current.has(callId)) return;
      const base = savedDiscussions.current.get(callId);
      if (!base) return;
      reading = true;
      try {
        const items = await window.moshi.invoke<VoiceDiscussion[]>(voiceChannels.list);
        const committed = items.find((item) => item.id === callId);
        if (!active || !committed || savedDiscussions.current.get(callId) !== base || saveQueues.current.has(callId)) return;
        const current = discussionsRef.current.find((item) => item.id === callId);
        if (!current || JSON.stringify(current.queue ?? []) !== JSON.stringify(base.queue ?? [])) return;
        if (blockedClaim.current?.id === callId) blockedClaim.current = undefined;
        else if (JSON.stringify(committed) === JSON.stringify(base)) return;
        applyDiscussion(committed, base);
      } catch (reason) {
        if (active && /存在冲突/u.test(rawErrorText(reason, langRef.current))) {
          saveConflicts.current.add(callId);
          setSaveErrors((errors) => ({ ...errors, [callId]: formatError(reason) }));
        }
      } finally { reading = false; }
    };
    const onFocus = (): void => { void refresh(); };
    window.addEventListener("focus", onFocus);
    const timer = window.setInterval(onFocus, hasQueuedMessages ? 2000 : 10000);
    return () => {
      active = false;
      window.removeEventListener("focus", onFocus);
      window.clearInterval(timer);
    };
  }, [visible, initialized, callId, hasQueuedMessages]);

  const retryQueueResult = async (id: string): Promise<void> => {
    await enqueueDiscussionWrite(id, async () => {
      const base = savedDiscussions.current.get(id);
      if (!base) return;
      try {
        const committed = await window.moshi.invoke<VoiceDiscussion>(voiceChannels.queueRetryResult, { id });
        applyDiscussion(committed, base, base.queue?.[0]?.id);
        setQueueResultErrors((errors) => {
          const next = { ...errors };
          delete next[id];
          return next;
        });
      } catch (reason) {
        setQueueResultErrors((errors) => ({ ...errors, [id]: formatError(reason) }));
      }
    });
  };

  const editQueuedMessage = (item: VoiceQueuedMessage): void => {
    setEditingQueueId(item.id);
    setEditingQueueText(item.text);
  };

  const updateQueued = (id: string, change: (items: VoiceQueuedMessage[]) => VoiceQueuedMessage[]): void => {
    const discussionId = callIdRef.current;
    if (!discussionId || id === processingQueueId) return;
    if (localQueue?.some((item) => item.id === id)) updateWindowQueue(discussionId, change);
    else updateDiscussion(discussionId, (current) => ({ ...current, queue: change(current.queue ?? []) }), true);
  };

  const saveQueuedEdit = (id: string): void => {
    const text = editingQueueText.trim();
    if (!text || editingQueueText.length > editLimit) return;
    updateQueued(id, (items) => items.map((item) => item.id === id ? { ...item, text: redactVoiceSecrets(text) } : item));
    setEditingQueueId(undefined);
  };

  const withdrawQueuedMessage = (id: string): void => {
    updateQueued(id, (items) => items.filter((item) => item.id !== id));
    if (editingQueueId === id) setEditingQueueId(undefined);
    if (queueFailure?.id === id) setQueueFailure(undefined);
  };

  const retryQueuedMessage = (id: string): void => {
    updateQueued(id, (items) => items.map((item) => item.id === id ? { ...item, status: "queued", error: undefined } : item));
    if (queueFailure?.id === id) setQueueFailure(undefined);
  };

  const cancelRunningQueuedMessage = async (id: string): Promise<void> => {
    if (activeQueuedMessage.current?.messageId !== id || cancelledQueuedMessageId.current === id) return;
    cancelledQueuedMessageId.current = id;
    await interruptReply();
  };

  const startLiveKit = async (discussion: VoiceDiscussion, selected: LocalVoiceSettings): Promise<void> => {
    let correctionUnavailable = false;
    // Warm Qwen while establishing the room; only enable the mic after both are ready.
    const ready = prepare(selected.voice);
    void ready.catch(() => undefined);
    await liveKit.start({
      ready,
      discussionId: discussion.id,
      voice: selected.voice,
      recognitionTerms: selected.recognitionTerms,
      recognitionModel: selected.recognitionModel,
      autoCorrection: selected.autoCorrection,
      onState: (state) => {
        // The local text speaker and LiveKit use separate audio outputs. Keep
        // only the newest reply audible when a voice reply takes over.
        if (state === "speaking") void client.stop().catch(() => undefined);
        setLiveKitStatus(state);
        if (state === "error") setTalking(false);
      },
      getVoice: () => activeSettingsRef.current.voice,
      onTranscript: (transcript) => {
        // The backend's complete answer owns the screen and history; LiveKit's
        // assistant transcript holds only the shorter spoken reply.
        if (transcript.role === "user") upsertLiveKitTranscript(discussion.id, transcript, lastVoiceReplyModel.current);
      },
      onCorrection: async (text) => {
        if (correctionUnavailable) return text;
        const current = discussionsRef.current.find((item) => item.id === discussion.id) ?? discussion;
        const selected = activeSettingsRef.current;
        const requestId = crypto.randomUUID();
        const recent = current.messages.filter((message) => message.text.trim()).slice(-5);
        correctionRequestId.current = requestId;
        setCorrectionProgress(tLive("正在校对语音", "Correcting transcript"));
        try {
          const result = await window.moshi.invoke<{ text: string }>(voiceChannels.localAgentText, {
            requestId,
            backend: "ollama",
            kind: "correction",
            context: current.context,
            messages: [...recent, { id: requestId, role: "user", text, origin: "voice", timestamp: Date.now() }],
            localModelUrl: selected.localModelUrl,
            localModel: selected.localModel,
            recognitionTerms: selected.recognitionTerms,
          } satisfies LocalAgentTextRequest);
          return result.text || text;
        } catch {
          correctionUnavailable = true;
          setError(tLive("自动纠错未能连接本地模型，本次通话将保留原始识别文本。", "Auto-correction could not reach the local model. Keeping raw recognition text for this call."));
          return text;
        }
        finally {
          if (correctionRequestId.current === requestId) { correctionRequestId.current = undefined; setCorrectionProgress(""); }
        }
      },
      onReply: async (request: LocalLiveKitReplyRequest, onSpeech) => {
        const replySettings = activeSettingsRef.current;
        lastVoiceReplyModel.current = modelLabelForBackend(replySettings.backend, replySettings.localModel, replySettings.codexModel);
        const current = discussionsRef.current.find((item) => item.id === discussion.id) ?? discussion;
        const incoming = request.messages.at(-1);
        const messages = [...current.messages];
        const last = messages.at(-1);
        if (incoming && (!last || last.role !== incoming.role || last.text.trim() !== incoming.text.trim())) {
          messages.push({
            id: `livekit-rpc-${crypto.randomUUID()}`,
            role: incoming.role,
            text: incoming.text,
            origin: "voice",
            timestamp: Date.now(),
          });
        }
        const reply = await runTextBackend(current, messages, replySettings, "chat", "voice", onSpeech);
        if (disposed.current) throw new Error(tLive("讨论已关闭。", "Discussion closed."));
        appendMessage(discussion.id, "assistant", reply.text, "voice", lastVoiceReplyModel.current);
        return { text: reply.text, speech: reply.speech ?? parseSpokenReply(reply.text).speech };
      },
      onError: (message) => setError(tLive(`LiveKit：${message}`, `LiveKit: ${voiceSettingsText(message, langRef.current)}`)),
    });
  };

  const startSubscriptionCall = async (discussion: VoiceDiscussion, selected: LocalVoiceSettings, provider: "subscription" | "api" = "subscription"): Promise<void> => {
    const generation = callGeneration.current;
    await stopSubscriptionAudition();
    discussion = await syncTerminalContext(discussion);
    const config = await window.moshi.invoke<VoiceConfig>(voiceChannels.config, { provider });
    // Closed or ended while starting: nobody would stop a call opened now, and it would keep the microphone.
    if (disposed.current) throw new Error(tLive("讨论已关闭。", "Discussion closed."));
    if (callGeneration.current !== generation) return;
    if (provider === "api") {
      setApiConfig(config);
      if (!config.hasKey) throw new Error(tLive("请先在语音设置中保存 OpenAI API Key，再开始语音通话。", "Save an OpenAI API key in Voice settings before starting an API voice call."));
    } else {
      setSubscriptionConfig(config);
      if (!config.subscription.signedIn) throw new Error(config.subscription.error ? voiceSettingsText(config.subscription.error, langRef.current) : tLive("请先在语音设置中登录 ChatGPT，再开始订阅语音通话。", "Sign in to ChatGPT in Voice settings before starting a subscription voice call."));
    }
    const startedAt = Date.now();
    const live = new LiveClient({
      status: (next) => {
        if (subscriptionCall.current !== live) return;
        setSubscriptionStatus(next);
        if (next === "idle") {
          setTalking(false);
          subscriptionTurnActive.current = false;
          setSubscriptionTurnRunning(false);
          if (progressRequestId.current === live.requestId) { progressRequestId.current = undefined; setModelProgress(""); }
          subscriptionCall.current = undefined;
        }
      },
      transcript: (delta) => {
        if (subscriptionCall.current !== live) return;
        updateDiscussion(discussion.id, (current) => ({
          ...current,
          messages: (delta.role === "user" && current.messages.some((message) => message.origin === "text" && message.role === "user" && message.text === delta.text && message.timestamp >= startedAt)
            ? current.messages : appendTranscript(current.messages, delta, live.runId, startedAt)).map((message) =>
            message.liveRunId === live.runId && message.role === "assistant"
              ? { ...message, modelLabel: provider === "api" ? "OpenAI API" : modelLabelForBackend("codex", undefined, selected.codexModel) } : message),
        }));
      },
      turn: (running) => {
        if (subscriptionCall.current !== live) return;
        subscriptionTurnActive.current = running;
        setSubscriptionTurnRunning(running);
        if (!running && progressRequestId.current === live.requestId) setModelProgress("");
      },
      delegation: () => undefined,
      level: () => undefined,
      error: (message) => { if (subscriptionCall.current === live) setError(message); },
    });
    callEngine.current = provider === "api" ? "openai-api" : "subscription";
    subscriptionCall.current = live;
    progressRequestId.current = live.requestId;
    setSubscriptionStatus("connecting");
    await window.moshi.invoke(voiceChannels.openDocuments, { id: discussion.id, documents: openDocumentsRef.current });
    if (subscriptionCall.current !== live) return;
    await live.start(discussion.id, withEarlierSessionHistory(discussion, discussion.messages, discussionsRef.current), provider, {
      codexModel: provider === "subscription" ? selected.codexModel : undefined,
      reasoningEffort: selected.reasoningEffort,
    });
  };

  const commitGeminiTranscripts = (session: GeminiCall, messages: VoiceMessage[]): void => {
    if (!messages.length) return;
    updateDiscussion(session.discussionId, (discussion) => ({
      ...discussion, messages: [...discussion.messages, ...messages],
    }));
  };

  const stopGeminiCall = async (): Promise<void> => {
    const session = geminiCall.current;
    if (!session) return;
    geminiCall.current = undefined;
    session.unsubscribe();
    if (!disposed.current) {
      commitGeminiTranscripts(session, Object.values(session.transcripts));
      setGeminiStatus("idle");
      setGeminiTranscripts([]);
    }
    await Promise.all([
      session.audio?.dispose().catch(() => undefined),
      session.start?.then(({ sessionId }) => window.moshi.invoke(voiceGeminiChannels.stop, { sessionId })).catch(() => undefined),
    ]);
  };

  const startGeminiCall = async (discussion: VoiceDiscussion): Promise<void> => {
    const { moshi } = window;
    if (!moshi.onGeminiLivePort || !moshi.onGeminiLiveEvent) throw new Error(tLive("当前应用无法连接 Gemini Live。", "This app cannot connect to Gemini Live."));
    const session: GeminiCall = { discussionId: discussion.id, epoch: 0, transcripts: {}, unsubscribe: () => undefined };
    geminiCall.current = session;
    setGeminiStatus("connecting");
    const close = (message?: string): void => {
      if (geminiCall.current !== session) return;
      setTalking(false);
      if (message) setError(message);
      void stopGeminiCall();
    };
    const receive = (event: GeminiLiveEvent): void => {
      if (geminiCall.current !== session) return;
      if ("turnEpoch" in event) {
        if (event.turnEpoch < session.epoch) return;
        session.epoch = event.turnEpoch;
      }
      switch (event.type) {
        case "started":
          setGeminiStatus("listening");
          break;
        case "reconnecting":
          setGeminiStatus("reconnecting");
          break;
        case "transcript": {
          const previous = session.transcripts[event.role];
          const message: VoiceMessage = {
            id: previous?.id ?? crypto.randomUUID(), role: event.role, origin: "voice",
            timestamp: previous?.timestamp ?? Date.now(), text: (previous?.text ?? "") + event.text,
            ...(event.role === "assistant" ? { modelLabel: "Gemini Live" } : {}),
          };
          if (event.finished) {
            commitGeminiTranscripts(session, [message]);
            delete session.transcripts[event.role];
          } else session.transcripts[event.role] = message;
          setGeminiTranscripts(Object.values(session.transcripts));
          break;
        }
        case "interrupted":
          // The audio client clears queued PCM on the port's interrupted event.
          delete session.transcripts.assistant;
          setGeminiTranscripts(Object.values(session.transcripts));
          break;
        case "error":
          setError(event.message);
          break;
        case "closed":
          close(event.reason === "duration-limit" ? tLive("Gemini Live 通话已达到时长上限。", "Gemini Live call reached the duration limit.") : undefined);
          break;
      }
    };
    const attachAudio = (port: MessagePort): void => {
      if (geminiCall.current !== session || session.audio) { port.close(); return; }
      const audio = new GeminiLiveAudioClient({
        port,
        onError: (error) => close(error.message),
        // The IPC stream supplies transcript deltas. The port also reports audio shutdown.
        onEvent: (event) => {
          if (event.type === "closed" || event.type === "error") receive(event);
        },
      });
      session.audio = audio;
      audio.mute(geminiMuted.current);
      void audio.start();
    };
    // Main allocates the ID and posts the port before resolving the start request.
    const pendingPorts = new Map<string, MessagePort>();
    const pendingEvents: Array<GeminiLiveEvent & { sessionId: string }> = [];
    const offEvent = moshi.onGeminiLiveEvent((event) => {
      if (!session.sessionId) pendingEvents.push(event);
      else if (event.sessionId === session.sessionId) receive(event);
    });
    const offPort = moshi.onGeminiLivePort(({ sessionId, port }) => {
      if (!session.sessionId) pendingPorts.set(sessionId, port);
      else if (sessionId === session.sessionId) attachAudio(port);
    });
    session.unsubscribe = () => { offEvent(); offPort(); };
    try {
      session.start = moshi.invoke<{ sessionId: string }>(voiceGeminiChannels.start, { discussionId: discussion.id });
      const { sessionId } = await session.start;
      session.sessionId = sessionId;
      const port = pendingPorts.get(sessionId);
      if (port) attachAudio(port);
      for (const event of pendingEvents) {
        if (event.sessionId === sessionId) receive(event);
      }
    } catch (reason) {
      if (geminiCall.current === session) {
        close(formatError(reason));
        throw reason;
      }
    } finally {
      pendingPorts.clear();
      pendingEvents.length = 0;
    }
  };

  const startVoiceCall = async (discussion: VoiceDiscussion, selected: SidebarVoiceSettings): Promise<void> => {
    if (!realtimeVoiceEnabled) throw new Error(tLive("实时语音已关闭，请在语音设置中开启。", "Realtime voice is off. Enable it in Voice settings."));
    if (selected.realtimeFrontend === "gemini-live") {
      if (!geminiLiveEnabled) throw new Error(tLive("Gemini Live 已关闭，请在语音设置中开启。", "Gemini Live is off. Enable it in Voice settings."));
      callEngine.current = "gemini-live";
      await startGeminiCall(discussion);
    } else if (selected.realtimeFrontend === "openai-api") {
      callEngine.current = "openai-api";
      await startSubscriptionCall(discussion, selected, "api");
    } else if (selected.voiceEngine === "subscription") {
      if (!codexVoiceEnabled) throw new Error(tLive("Codex 订阅语音已关闭，请在语音设置中开启。", "Codex subscription voice is off. Enable it in Voice settings."));
      callEngine.current = "subscription";
      await startSubscriptionCall(discussion, selected, "subscription");
    } else {
      if (!localVoiceEnabled) throw new Error(tLive("本地语音已关闭，请在语音设置中开启。", "Local voice is off. Enable it in Voice settings."));
      callEngine.current = "local";
      await startLiveKit(discussion, selected);
    }
  };

  const speak = async (text: string): Promise<void> => {
    await Promise.all([client.stop(), liveKit.interrupt().catch(() => undefined)]);
    await prepare(activeSettings.voice);
    // Speak the whole spoken reply in turns instead of cutting it at 220 characters.
    for (const spoken of splitSpokenText(text)) await client.run({
      target: activeSettings.voice,
      playback: activeSettings.playback,
      text: spoken,
      mode: "direct",
      waitForPlayback: true,
      onState: setStatus,
    });
  };

  const send = async (): Promise<void> => {
    const discussion = discussionsRef.current.find((item) => item.id === callIdRef.current);
    const text = draft.trim();
    if (!discussion || !text || draft.length > MAX_MESSAGE_LENGTH) return;
    if (composerMode === "text" || (talking && callEngine.current !== "local")) {
      if ((call?.queue?.length ?? 0) >= 20) {
        setError(tLive("最多排队 20 条消息，请等待或撤销一条。", "Up to 20 messages can be queued. Wait or remove one first."));
        return;
      }
      const queued: VoiceQueuedMessage = {
        id: crypto.randomUUID(),
        text: redactVoiceSecrets(text),
        createdAt: Date.now(),
        settings: { ...activeSettingsRef.current },
        status: "queued",
      };
      // Sending these via voice:save would either reject the text or let the
      // daemon run it through a different backend. Keep the tail in order here.
      const windowOnly = !!activeSettingsRef.current.realtimeFrontend || queued.text.length > SHARED_QUEUE_TEXT_LIMIT || !!localQueue?.length;
      if (windowOnly) updateWindowQueue(discussion.id, (items) => [...items, queued]);
      updateDiscussion(discussion.id, (current) => ({
        ...current,
        queue: windowOnly ? current.queue : [...(current.queue ?? []), queued],
        draft: "",
      }), true);
      setDraft("");
      setError("");
      return;
    }
    if (busy || !talking) return;
    setDraft("");
    setError("");
    const user: VoiceMessage = { id: crypto.randomUUID(), role: "user", text, origin: "text", timestamp: Date.now() };
    const withUser = updateDiscussion(discussion.id, (item) => ({ ...item, messages: [...item.messages, user], draft: "" }));
    if (!withUser) return;
    const modelLabel = modelLabelForBackend(activeSettings.backend, activeSettings.localModel, activeSettings.codexModel);
    try {
      setStatus("thinking");
      const answer = await runTextBackend(withUser, withUser.messages, activeSettingsRef.current, "chat", "voice");
      appendMessage(discussion.id, "assistant", answer.text, "text", modelLabel);
      await speak(answer.speech ?? parseSpokenReply(answer.text).speech!);
    } catch (reason) {
      if (reason instanceof DOMException && reason.name === "AbortError") return;
      setStatus("error");
      setError(formatError(reason));
    }
  };

  const endCall = async (): Promise<void> => {
    callGeneration.current += 1;
    const live = subscriptionCall.current;
    subscriptionCall.current = undefined;
    subscriptionTurnActive.current = false;
    setSubscriptionTurnRunning(false);
    await Promise.all([
      client.stop().catch(() => undefined),
      liveKit.stop().catch(() => undefined),
      live?.stop().catch(() => undefined),
      stopGeminiCall(),
    ]);
    progressRequestId.current = undefined;
    setModelProgress("");
    correctionRequestId.current = undefined;
    setCorrectionProgress("");
    setTalking(false);
    setMuted(false);
    autoMutedForText.current = false;
    setStatus("idle");
    setLiveKitStatus("idle");
    setSubscriptionStatus("idle");
  };

  const resumeCall = async (keepSettings = false): Promise<boolean> => {
    setLoading(true);
    setError("");
    try {
      const current = discussionsRef.current.find((discussion) => discussion.id === callIdRef.current);
      if (!current) throw new Error(tLive("当前讨论不存在，请重新打开语音侧栏。", "Current discussion not found. Reopen the voice sidebar."));
      await liveKit.stop().catch(() => undefined);
      const selected = savedSettingsRef.current;
      setActiveSettings(selected);
      activeSettingsRef.current = selected;
      setTalking(true);
      setMuted(false);
      autoMutedForText.current = false;
      if (!keepSettings) setView("live");
      await startVoiceCall(current, selected);
      return true;
    } catch (reason) {
      setTalking(false);
      if (callEngine.current === "subscription") setSubscriptionStatus("idle");
      else if (callEngine.current === "local") setLiveKitStatus("error");
      setError(formatError(reason));
      return false;
    }
    finally { setLoading(false); }
  };

  const beginSpeakerEnrollment = async (): Promise<void> => {
    if (speakerBusy || !speakerStatus?.available) return;
    setSpeakerBusy(true);
    setSpeakerError("");
    try {
      if (!liveKit.connected && !(await resumeCall(true))) throw new Error(tLive("语音通话未连接，暂时无法录制声纹。", "Voice call is not connected. Cannot record voiceprint yet."));
      if (composerMode !== "voice" || muted) {
        await liveKit.setMuted(false);
        setComposerMode("voice");
        setMuted(false);
        autoMutedForText.current = false;
      }
      setSpeakerStatus(await liveKit.speakerControl("enroll"));
    } catch (reason) { setSpeakerError(formatError(reason)); }
    finally { setSpeakerBusy(false); }
  };

  const newDiscussion = async (startVoice = false): Promise<void> => {
    if (loading || busy || modelProgress || call?.queue?.length) return;
    setLoading(true);
    setError("");
    try {
      await endCall();
      const created = await createDiscussion();
      setDraft("");
      setReview("");
      setComposerMode("voice");
      setView("live");
      const selected = savedSettingsRef.current;
      setActiveSettings(selected);
      activeSettingsRef.current = selected;
      setTalking(startVoice);
      if (startVoice) await startVoiceCall(created, selected);
    } catch (reason) { setTalking(false); setError(formatError(reason)); }
    finally { setLoading(false); }
  };

  const openDiscussion = async (id: string): Promise<void> => {
    const selected = discussionsRef.current.find((discussion) => discussion.id === id);
    if (!selected || loading || modelProgress || processingQueue.current) return;
    if (id === callIdRef.current) { setView("live"); return; }
    setLoading(true);
    try {
      await endCall();
      callIdRef.current = id;
      setCallId(id);
      rememberDiscussion(selected.context.source, id);
      setDraft(selected.draft ?? "");
      setReview("");
      setComposerMode("text");
      setError("");
      setView("live");
    } catch (reason) { setHistoryError(tLive(`切换讨论失败：${formatError(reason)}`, `Failed to switch discussion: ${formatError(reason)}`)); }
    finally { setLoading(false); }
  };

  const removeDiscussion = async (id: string): Promise<void> => {
    const current = discussionsRef.current.find((item) => item.id === id);
    if (!current || historyMutation.current || (id === callIdRef.current && (talking || busy || processingQueue.current || hasQueuedMessages))) return;
    historyMutation.current = true;
    setDeletingHistoryId(id);
    setHistoryError("");
    const pendingSave = saveTimers.current.get(id);
    clearTimeout(pendingSave);
    saveTimers.current.delete(id);
    try {
      await saveQueues.current.get(id);
      await window.moshi.invoke(voiceChannels.delete, { id });
      savedDiscussions.current.delete(id);
      saveConflicts.current.delete(id);
      setSaveErrors((previous) => {
        if (!previous[id]) return previous;
        const next = { ...previous };
        delete next[id];
        return next;
      });
      setAll(discussionsRef.current.filter((item) => item.id !== id));
      updateWindowQueue(id, () => []);
      forgetDiscussion(id);
      if (callIdRef.current === id) {
        callIdRef.current = undefined;
        setCallId(undefined);
        setDraft("");
        setReview("");
        setTalking(false);
        setComposerMode("voice");
      }
    } catch (reason) {
      if (pendingSave) persist(current);
      setHistoryError(tLive(`删除讨论失败：${formatError(reason)}`, `Failed to delete discussion: ${formatError(reason)}`));
    }
    finally { historyMutation.current = false; setDeletingHistoryId(undefined); }
  };

  const clearHistory = async (): Promise<void> => {
    if (historyMutation.current || busy || processingQueue.current) return;
    historyMutation.current = true;
    setClearingHistory(true);
    setHistoryError("");
    const pendingSaveIds = [...saveTimers.current.keys()];
    try {
      await endCall();
      for (const timer of saveTimers.current.values()) clearTimeout(timer);
      saveTimers.current.clear();
      await Promise.all([...saveQueues.current.values()]);
      await window.moshi.invoke(voiceChannels.clear);
      savedDiscussions.current.clear();
      saveConflicts.current.clear();
      setSaveErrors({});
      setAll([]);
      setWindowQueues({});
      try { localStorage.removeItem(ACTIVE_DISCUSSIONS_KEY); } catch { /* History is cleared in the main process. */ }
      callIdRef.current = undefined;
      setCallId(undefined);
      setDraft("");
      setReview("");
      setComposerMode("voice");
      setClearHistoryConfirm(false);
      setView("history");
    } catch (reason) {
      for (const id of pendingSaveIds) {
        const current = discussionsRef.current.find((item) => item.id === id);
        if (current) persist(current);
      }
      setHistoryError(tLive(`清空历史失败：${formatError(reason)}`, `Failed to clear history: ${formatError(reason)}`));
    }
    finally { historyMutation.current = false; setClearingHistory(false); }
  };

  const makeSummary = async (): Promise<void> => {
    const discussion = discussionsRef.current.find((item) => item.id === callIdRef.current);
    if (!discussion?.messages.length || busy) return;
    setStatus("thinking");
    setError("");
    try {
      const reply = await runTextBackend(discussion, discussion.messages, activeSettingsRef.current, "summary");
      setReview(reply.text);
      setReviewCopied(false);
      setView("review");
    } catch (reason) { setError(formatError(reason)); }
    finally { setStatus("idle"); }
  };

  const applySettings = (next: SidebarVoiceSettings): boolean => {
    let stored = true;
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(next)); } catch { stored = false; }
    savedSettingsRef.current = next;
    activeSettingsRef.current = next;
    setActiveSettings(next);
    publishVoiceSettings(next, sidebarId.current);
    if (callId && currentDiscussion?.queue?.length && !next.realtimeFrontend) updateDiscussion(callId, (discussion) => ({
      ...discussion,
      queue: (discussion.queue ?? []).map((item) => item.id === processingQueueId || item.status === "running"
        ? item : { ...item, settings: { ...next } }),
    }), true);
    return stored;
  };

  const storageWarning = t("设置无法写入本机存储，仅本次运行有效。", "Settings could not be written to local storage and apply only to this session.");
  const applyQuickSettings = (patch: Partial<SidebarVoiceSettings>): void => {
    // Keep unrelated Settings edits in the draft without committing them from a pill.
    setSettings((draft) => ({ ...draft, ...patch }));
    if (!applySettings({ ...savedSettingsRef.current, ...patch })) setError(storageWarning);
  };

  // A refreshed catalog can drop an effort that was valid when the model was saved.
  useEffect(() => {
    const effort = settings.reasoningEffort;
    if (!visible || !needsCodexModels || codexModelsLoading || !selectedCodexModel
      || !effort || effort === "auto" || selectedCodexModel.supportedReasoningEfforts.includes(effort)) return;
    if (view === "live") {
      applyQuickSettings({ reasoningEffort: "auto" });
      return;
    }
    setSettings((draft) => ({ ...draft, reasoningEffort: "auto" }));
    setSettingsNotice(tLive(
      `所选模型不支持“${effortNames["zh-CN"][effort]}”，已改为自动。`,
      `The selected model does not support "${effortNames.en[effort]}". Switched to Auto.`,
    ));
  }, [visible, view, needsCodexModels, codexModelsLoading, selectedCodexModel, settings.reasoningEffort]);

  const engineChange = (engine: CallEngine): Partial<SidebarVoiceSettings> => {
    if (engine === "subscription") {
      return { voiceEngine: "subscription", realtimeFrontend: undefined, backend: "codex", localBackend: settings.backend };
    }
    return {
      voiceEngine: "local",
      realtimeFrontend: engine === "local" ? undefined : engine,
      backend: selectedEngine === "subscription" ? settings.localBackend ?? "ollama" : settings.backend,
    };
  };

  const modelChange = (value: string): Partial<SidebarVoiceSettings> => {
    const codexModel = value || undefined;
    const chosen = resolveCodexModel(codexModels, codexCurrentModel, codexModel);
    const effort = settings.reasoningEffort ?? "auto";
    return { codexModel, reasoningEffort: chosen?.supportedReasoningEfforts.includes(effort) ? effort : "auto" };
  };

  const saveSettings = (): void => {
    const recognitionModel = settings.recognitionModel?.trim() || "";
    if (selectedEngine === "local" && recognitionModel && (recognitionModel.length > 256 || /[\x00-\x1f\x7f]/u.test(recognitionModel)
      || !(recognitionModel.startsWith("/") || /^[\w.-]+\/[\w.-]+$/u.test(recognitionModel)))) {
      setSettingsNotice(tLive("识别模型请填写本地绝对路径或已缓存的 Hugging Face 模型 ID。", "Enter a local absolute path or cached Hugging Face model ID for the recognition model."));
      return;
    }
    if (selectedEngine === "local" && settings.backend === "ollama"
      && (!validModelUrl(settings.localModelUrl || DEFAULT_LOCAL_MODEL_URL) || !settings.localModel?.trim())) {
      setSettingsNotice(tLive("请检查模型地址和模型名。地址应为不含账号、参数和片段的 /v1 接口。", "Check the model URL and model name. Use a /v1 endpoint without credentials, query parameters, or fragments."));
      return;
    }
    if (usesCodexModel && settings.codexModel && codexModels.length && !selectedCodexModel) {
      setSettingsNotice(tLive("该 Codex 模型已不在当前列表中，请重新选择。", "This Codex model is no longer available. Choose another model."));
      return;
    }
    const stored = applySettings(settings);
    if (selectedEngine === "local" && settings.backend === "ollama") {
      void window.moshi.invoke(voiceChannels.localAgentWarmup, settings).catch(() => undefined);
    }
    setSettingsNotice(!stored ? storageWarning
      : selectedEngine === "gemini-live" ? tLive("已保存；下次通话使用 Gemini Live。", "Saved. Your next call will use Gemini Live.")
      : selectedEngine === "openai-api" ? tLive("已保存；下次通话使用 OpenAI API。", "Saved. Your next call will use OpenAI API.")
      : selectedEngine === "subscription" ? tLive("已保存；下次通话使用 Codex 订阅语音。", "Saved. Your next call will use Codex subscription voice.")
      : tLive("已保存；回答设置下一轮生效，识别词与自动纠错下次通话生效。", "Saved. Reply settings apply on the next turn; terms and auto-correction apply on the next call."));
  };

  const importCustomVoice = async (): Promise<void> => {
    setImportingVoice(true);
    setError("");
    try {
      const added = await window.moshi.invoke<LocalVoiceOption | null>(voiceChannels.localImportVoice, {
        label: voiceLabel, sourceText: voiceReferenceText,
      });
      if (!added) return;
      setCustomVoices((current) => [...current, added]);
      setSettings((current) => ({ ...current, voice: added.id }));
      setVoiceLabel("");
      setVoiceReferenceText("");
      setSettingsNotice(tLive("已导入音色；保存设置后，下一轮即可使用。", "Voice imported. Save settings to use it on the next turn."));
    } catch (reason) { setError(tLive(`导入音色失败：${formatError(reason)}`, `Failed to import voice: ${formatError(reason)}`)); }
    finally { setImportingVoice(false); }
  };

  const importRecognitionDictionary = async (event: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;
    if (!/\.(?:txt|csv)$/iu.test(file.name) || file.size > 64 * 1024) {
      setSettingsNotice(tLive("请选择不超过 64 KB 的 TXT 或 CSV 词典文件。", "Choose a TXT or CSV dictionary file up to 64 KB."));
      return;
    }
    try {
      const merged = mergeRecognitionTerms(settings.recognitionTerms ?? "", await file.text(), /\.csv$/iu.test(file.name) ? "csv" : "text");
      if (!merged.added) {
        setSettingsNotice(tLive("没有可导入的新词；检查是否重复或超出 240 字上限。", "No new terms to import. Check for duplicates or the 240-character limit."));
        return;
      }
      setSettings((current) => ({ ...current, recognitionTerms: merged.value }));
      setSettingsNotice(tLive(
        `已导入 ${merged.added} 个词${merged.omitted ? `，${merged.omitted} 个超出限制` : ""}；保存后下次通话生效。`,
        `Imported ${merged.added} term${merged.added === 1 ? "" : "s"}${merged.omitted ? `, ${merged.omitted} over the limit` : ""}. Save to apply on the next call.`,
      ));
    } catch (reason) { setSettingsNotice(tLive(`词典读取失败：${formatError(reason)}`, `Failed to read dictionary: ${formatError(reason)}`)); }
  };

  const previewVoice = async (): Promise<void> => {
    if (talking || busy) return;
    setError("");
    try {
      await client.prepare(settings.voice, setStatus);
      await client.run({
        target: settings.voice,
        playback: settings.playback,
        text: tLive("你好，我们一起聊聊这个项目吧。", "Hello, let's talk about this project together."),
        mode: "direct",
        onState: setStatus,
      });
    } catch (reason) { setError(formatError(reason)); }
  };

  const setCallMuted = async (muted: boolean): Promise<void> => {
    if (callEngine.current === "gemini-live") geminiCall.current?.audio?.mute(muted);
    else if (callEngine.current === "subscription") subscriptionCall.current?.mute(muted);
    else await liveKit.setMuted(muted);
  };

  const toggleMicrophone = async (): Promise<void> => {
    const next = !muted;
    try {
      await setCallMuted(next);
      setMuted(next);
    } catch (reason) {
      setError(formatError(reason));
    }
  };

  const selectComposerMode = async (next: ComposerMode): Promise<void> => {
    setModeMenuOpen(false);
    if (composerMode === next) return;
    setComposerMode(next);
    if (!talking || (callEngine.current === "local" && !liveKit.connected)) return;
    try {
      if (next === "text" && !muted) {
        await setCallMuted(true);
        autoMutedForText.current = true;
        setMuted(true);
      } else if (next === "voice" && autoMutedForText.current) {
        await setCallMuted(false);
        autoMutedForText.current = false;
        setMuted(false);
      }
    } catch (reason) { setError(formatError(reason)); }
  };

  const interruptReply = async (): Promise<void> => {
    const request = activeModelRequest.current;
    await Promise.all([
      localBusy ? client.stop().catch(() => undefined) : Promise.resolve(),
      request?.cancel().catch(() => undefined),
      !request && (liveKitStatus === "thinking" || liveKitStatus === "speaking")
        ? liveKit.interrupt().catch(() => undefined)
        : Promise.resolve(),
    ]);
  };

  const currentCallLabel = isGeminiCall ? "Gemini Live" : isOpenAiApiCall ? "OpenAI API"
    : isSubscriptionCall ? t("Codex 订阅语音", "Codex subscription voice")
    : `${modelLabelForBackend(activeSettings.backend, activeSettings.localModel, activeSettings.codexModel)} · ${voiceNames[activeSettings.voice] ?? customVoices.find((voice) => voice.id === activeSettings.voice)?.label ?? activeSettings.voice}`;
  const pluginSettingsLink = onOpenVoiceSettings ? (
    <button type="button" className="local-voice-back" onClick={() => onOpenVoiceSettings()}>
      {t("在插件中配置 →", "Configure in Plugins →")}
    </button>
  ) : <p>{t("设置 → 插件 → 语音助手", "Settings → Plugins → Voice Assistant")}</p>;

  const engineOptions = (quick: boolean): React.JSX.Element => <>
    {geminiLiveEnabled || selectedEngine === "gemini-live" ? <option value="gemini-live">Gemini Live</option> : null}
    {!companion || selectedEngine === "openai-api" ? <option value="openai-api">OpenAI API (Realtime)</option> : null}
    {!quick || codexVoiceEnabled || selectedEngine === "subscription" ? <option value="subscription">Codex</option> : null}
    {!companion || selectedEngine === "local" ? (
      <option value="local">{t("本地语音 · LiveKit 与 Qwen（备用）", "Local voice · LiveKit & Qwen (optional)")}</option>
    ) : null}
  </>;
  const modelOptions = (compact: boolean): React.JSX.Element => <>
    {settings.codexModel && !selectedCodexModel ? (
      <option value={settings.codexModel}>{settings.codexModel}{t("（当前不可用）", " (unavailable)")}</option>
    ) : null}
    {codexModels.map((model) => (
      <option value={model.model} key={model.model}>
        {model.displayName}{!compact && model.displayName !== model.model ? ` · ${model.model}` : ""}
      </option>
    ))}
  </>;
  const codexModelField = (
    <div className="local-voice-model-field">
      <div className="local-voice-model-field__heading">
        <span>{t("Codex 模型", "Codex model")}</span>
        <button type="button" className="local-voice-settings__refresh" data-tooltip={t("刷新模型列表", "Refresh models")}
          aria-label={t("刷新模型列表", "Refresh models")} title={t("刷新模型列表", "Refresh models")}
          disabled={codexModelsLoading || !subscriptionConfig?.subscription.signedIn} onClick={() => setCodexModelsRefresh((value) => value + 1)}>
          <RefreshIcon /><span>{t("刷新", "Refresh")}</span>
        </button>
      </div>
      <select aria-label={t("Codex 模型", "Codex model")} disabled={!subscriptionConfig?.subscription.signedIn} value={settings.codexModel ?? ""} onChange={(event) => {
        setSettings({ ...settings, ...modelChange(event.target.value) });
        setSettingsNotice(t("有未保存的修改。", "Unsaved changes."));
      }}>
        <option value="">{t("跟随当前 Codex 设置", "Follow current Codex setting")}{codexCurrentModel ? ` · ${codexCurrentModel}` : ""}</option>
        {modelOptions(false)}
      </select>
      {codexModelsLoading ? <p role="status">{t("正在读取 Codex 模型…", "Loading Codex models…")}</p> : null}
      {selectedEngine === "local" && !codexModelsLoading && subscriptionConfig && !subscriptionConfig.subscription.signedIn
        ? <p>{t("请先登录 ChatGPT 订阅账户。", "Sign in to your ChatGPT subscription first.")}</p> : null}
      {codexModelsError ? <p role="alert">{codexModelsError}</p> : null}
    </div>
  );
  const efforts: LocalVoiceReasoningEffort[] = usesCodexModel ? selectedCodexModel?.supportedReasoningEfforts ?? []
    : selectedEngine === "local" && settings.backend === "claude" ? ["low", "medium", "high", "xhigh", "max"]
    : ["low", "medium", "high"];
  const effortOptions = <>
    <option value="auto">{effortNames[lang].auto}</option>
    {efforts.map((effort) => <option value={effort} key={effort}>{effortNames[lang][effort]}</option>)}
  </>;
  const reasoningField = (
    <label>{t("思考深度", "Reasoning effort")}
      <select value={settings.reasoningEffort ?? "auto"} disabled={usesCodexModel && (!selectedCodexModel || codexModelsLoading)}
        onChange={(event) => {
          setSettings({ ...settings, reasoningEffort: event.target.value as LocalVoiceReasoningEffort });
          setSettingsNotice(t("有未保存的修改。", "Unsaved changes."));
        }}>
        {effortOptions}
      </select>
    </label>
  );

  const composerCard = companion || !!approvalControl;
  const composerInput = (
    <textarea rows={1} value={draft} aria-invalid={draft.length > MAX_MESSAGE_LENGTH}
      onKeyDown={(event) => {
        if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
        event.preventDefault();
        if (!event.repeat) event.currentTarget.form?.requestSubmit();
      }} disabled={!call} aria-label={t("输入文字参与讨论", "Type a message to join the discussion")} placeholder={!call ? t("先新建语音讨论…", "Start a new voice discussion first…") : talking ? t("也可以输入文字参与讨论…", "Or type a message to join in…") : t("输入消息，或开始语音通话…", "Type a message, or start a voice call…")} onChange={(event) => {
      setDraft(event.target.value);
      if (callIdRef.current) updateDiscussion(callIdRef.current, (current) => ({ ...current, draft: event.target.value }));
      if (!talking && composerMode === "voice" && event.target.value.trim()) setComposerMode("text");
    }} />
  );
  const composerActions = (
    <div className={composerCard ? "local-voice-composer__actions" : undefined}>
      {talking && (composerMode === "text"
        ? <button className="local-voice-call-control" type="button" data-tooltip={t("结束通话", "End call")} aria-label={t("结束通话", "End call")} title={t("结束通话", "End call")} onClick={() => void endCall()}><EndCallIcon /></button>
        : <button className={`local-voice-mic${muted ? " muted" : ""}`} type="button" disabled={isGeminiCall ? geminiStatus !== "listening" : isSubscriptionCall ? subscriptionStatus !== "listening" : !liveKit.connected || liveKitStatus === "connecting"} data-tooltip={muted ? t("打开麦克风", "Unmute microphone") : t("静音麦克风", "Mute microphone")} aria-label={muted ? t("打开麦克风", "Unmute microphone") : t("静音麦克风", "Mute microphone")} aria-pressed={muted} title={muted ? t("打开麦克风", "Unmute microphone") : t("静音麦克风", "Mute microphone")} onClick={() => void toggleMicrophone()}><MicIcon /></button>)}
      <div className="local-voice-mode-picker" ref={modePickerRef}>
        <button className="local-voice-mode-toggle" type="button" data-tooltip={t("切换输入方式", "Change input mode")} aria-label={t("切换输入方式", "Change input mode")} aria-haspopup="menu" aria-expanded={modeMenuOpen} title={t("切换语音或文字", "Switch between voice and text")} onClick={() => setModeMenuOpen(!modeMenuOpen)}><ChevronDownIcon /></button>
        {modeMenuOpen ? <div className="local-voice-mode-menu" role="menu" aria-label={t("输入方式", "Input mode")}>
          <button type="button" role="menuitemradio" aria-checked={composerMode === "voice"} onClick={() => void selectComposerMode("voice")}><VoiceIcon />{t("语音通话", "Voice call")}</button>
          <button type="button" role="menuitemradio" aria-checked={composerMode === "text"} onClick={() => void selectComposerMode("text")}><ArrowIcon />{t("文字发送", "Send text")}</button>
        </div> : null}
      </div>
      {composerMode === "text"
        ? <button className="local-voice-primary" type="submit" disabled={!call || !draft.trim() || draft.length > MAX_MESSAGE_LENGTH || (call?.queue?.length ?? 0) >= 20} data-tooltip={busy ? t("加入队列", "Queue message") : t("发送文字", "Send message")} aria-label={busy ? t("加入队列", "Queue message") : t("发送文字", "Send message")} title={busy ? t("加入队列", "Queue message") : t("发送文字", "Send message")}><ArrowIcon /></button>
        : <button className="local-voice-primary" type="button" disabled={loading} data-tooltip={!call ? t("新建语音讨论", "New voice discussion") : talking ? t("结束通话", "End call") : call.messages.length ? t("继续语音通话", "Resume voice call") : t("开始语音通话", "Start voice call")} aria-label={!call ? t("新建语音讨论", "New voice discussion") : talking ? t("结束通话", "End call") : call.messages.length ? t("继续语音通话", "Resume voice call") : t("开始语音通话", "Start voice call")} title={!call ? t("新建语音讨论", "New voice discussion") : talking ? t("结束通话", "End call") : call.messages.length ? t("继续语音通话", "Resume voice call") : t("开始语音通话", "Start voice call")} onClick={() => void (talking ? endCall() : call ? resumeCall() : newDiscussion(true))}>{talking ? <EndCallIcon /> : <VoiceIcon />}</button>}
    </div>
  );

  const prompts = speakerEnrollmentPrompts[lang];

  return (
    <VoiceLanguageContext.Provider value={lang}>
    <section className={`local-voice-sidebar${companion ? " local-voice-sidebar--companion" : ""}`} aria-label={t("语音讨论", "Voice discussion")} aria-hidden={!visible} hidden={!visible}>
      <header className="local-voice-sidebar__header">
        <span>{view === "history" ? t("历史讨论", "Discussion history") : view === "settings" ? t("语音设置", "Voice settings") : view === "review" ? t("整理结论", "Summary") : companion ? t("语音对话", "Voice chat") : t("语音讨论", "Voice discussion")}</span>
        <div>
          <button type="button" disabled={!initialized || loading || busy || !!modelProgress || !!call?.queue?.length} data-tooltip={call?.queue?.length ? t("先处理排队消息", "Handle queued messages first") : t("新建语音讨论", "New voice discussion")} aria-label={t("新建语音讨论", "New voice discussion")} title={call?.queue?.length ? t("请先处理或撤销排队消息", "Handle or remove queued messages first") : t("新建语音讨论", "New voice discussion")} onClick={() => void newDiscussion()}><NewDiscussionIcon /></button>
          <button type="button" className={view === "history" ? "active" : ""} data-tooltip={t(view === "history" ? "返回讨论" : "历史讨论", view === "history" ? "Back to discussion" : "Discussion history")} aria-label={t("历史讨论", "Discussion history")} title={t("历史讨论", "Discussion history")} onClick={() => setView(view === "history" ? "live" : "history")}><HistoryIcon /></button>
          <button type="button" data-voice-settings-toggle="true" className={view === "settings" ? "active" : ""} data-tooltip={t(view === "settings" ? "返回讨论" : "语音设置", view === "settings" ? "Back to discussion" : "Voice settings")} aria-label={t("语音设置", "Voice settings")} title={t("语音设置", "Voice settings")} onClick={() => {
            setView(view === "settings" ? "live" : "settings");
            setSettingsNotice(JSON.stringify(settingsDraft) === JSON.stringify(savedSettingsRef.current)
              ? t("保存后，下一轮回答使用新设置。", "After saving, the next reply uses the new settings.")
              : t("有未保存的修改，保存后生效。", "You have unsaved changes. Save to apply."));
          }}><SettingsIcon /></button>
          {!companion ? <button type="button" data-tooltip={t("收起侧栏", "Collapse sidebar")} aria-label={t("收起侧栏", "Collapse sidebar")} title={t("收起侧栏", "Collapse sidebar")} onClick={onClose}><ClosePanelIcon /></button> : null}
        </div>
      </header>

      <div className="local-voice-sidebar__body">
        <section className="local-voice-live" hidden={view !== "live"}>
          <div className="local-voice-call">
            {!companion ? (
              <div className="local-voice-call__title">
                <strong><LinkIcon /><span>{call?.context.source?.sessionName ?? call?.title ?? t("本地讨论", "Local discussion")}</span></strong>
                {call?.context.source && readTerminalContext ? <button type="button" className="local-voice-context-refresh" data-tooltip={t("刷新终端内容", "Refresh terminal context")} aria-label={t("刷新终端内容", "Refresh terminal context")} title={t("自动同步关联终端；点击立即刷新", "Syncs with the linked terminal automatically; click to refresh now")} disabled={refreshingContext} onClick={() => void refreshTerminal()}><RefreshIcon /></button> : null}
              </div>
            ) : null}
            {!companion && call?.context.source ? <small className="local-voice-project-path" title={call.context.projectPath}>
              {call.context.projectPathStatus === "unavailable" ? t("目录未同步 · ", "Directory not synced · ") : t("项目 · ", "Project · ")}{call.context.projectPath ?? t("尚未定位", "Not located yet")}
            </small> : null}
            {contextNotice ? <small className="local-voice-context-notice" role="status">{contextNotice}</small> : null}
            <div className="local-voice-state">
              <span className={`local-voice-wave${busy || modelProgress ? " active" : ""}`} aria-hidden="true"><i /><i /><i /></span>
              {callStatus}
              {draft.length > 0 && <small className="local-voice-counter" data-over={draft.length > MAX_MESSAGE_LENGTH}>
                {draft.length}/{MAX_MESSAGE_LENGTH}
              </small>}
            </div>
          </div>

          {Object.entries(saveErrors).map(([id, message]) => <div className="local-voice-error" role="alert" key={id}><span>{message}</span>{!saveConflicts.current.has(id) ? <button type="button" onClick={() => {
            if (blockedClaim.current?.id === id) blockedClaim.current = undefined;
            void flushSave(id);
          }}>{t("重试保存", "Retry save")}</button> : null}</div>)}
          {error ? <div className="local-voice-error" role="alert"><span>{error}</span><button type="button" data-tooltip={t("关闭错误提示", "Dismiss error")} aria-label={t("关闭错误", "Dismiss error")} onClick={() => setError("")}><CloseIcon /></button></div> : null}
          {queueError ? <div className="local-voice-error" role="alert"><span>{queueError}</span>
            <button type="button" aria-label={t("关闭队列错误", "Dismiss queue error")} onClick={() => setQueueFailure(undefined)}><CloseIcon /></button>
          </div> : null}
          {actionError ? <div className="local-voice-error" role="alert">{actionError}</div> : null}
          <div className="local-voice-transcript" role="log" aria-live="polite" ref={transcriptRef}>
            <TranscriptMessages language={lang} messages={geminiTranscripts.length ? [...(call?.messages ?? []), ...geminiTranscripts] : call?.messages ?? []} fallbackModelLabel={textProvider(activeSettings)} />
            {activityText ? <div className="local-voice-activity" role="status" aria-label={t("模型运行状态", "Model activity")}>
              <span className="local-voice-activity__spinner" aria-hidden="true" />
              <span>{activityText}</span>
              {canInterruptVoice ? <button type="button" onClick={() => void interruptReply()}>{t("打断回答", "Interrupt")}</button> : null}
            </div> : null}
            {!call?.messages.length && !geminiTranscripts.length && !loading ? (
              companion && call ? (
                <p className="local-voice-empty local-voice-empty--icon-only" role="img" aria-label={t("语音对话", "Voice chat")} />
              ) : (
                <p className="local-voice-empty">{call ? t("从当前 Session，接着聊。", "Pick up the conversation from this Session.") : t("还没有讨论，点击右上角＋新建。", "No discussion yet. Click + above to start one.")}</p>
              )
            ) : null}
            {proposals.filter((proposal) => proposal.sessionId === callId).map((proposal) => (
              <VoiceActionApprovalCard key={proposal.id} proposal={proposal} language={lang}
                disabled={decidingActions.has(proposal.id)}
                onApproveOnce={(item) => void decideAction(item, true)} onReject={(item) => void decideAction(item, false)} />
            ))}
          </div>

          <div className="local-voice-compose-area">
            {!!call?.messages.length ? <button className="local-voice-summary" type="button" disabled={busy} onClick={() => void makeSummary()}><ReturnIcon />{t("整理结论并带回", "Summarize and send back")}</button> : null}
            {(call?.queue?.length ?? 0) > 0 ? <div className="local-voice-queue" role="list" aria-label={t("待处理消息", "Queued messages")}>
              {call?.queue?.map((item, index) => {
                const running = processingQueueId === item.id || item.status === "running";
                const pinnedProvider = localQueue?.includes(item) && textProvider(item.settings) !== textProvider(activeSettings)
                  ? textProvider(item.settings) : undefined;
                const resultError = item.status === "running" && queueResultErrors[call.id];
                return <div className="local-voice-queue__item" role="listitem" data-state={running ? "running" : item.status} key={item.id}>
                  <span className="local-voice-queue__state" title={item.error}>{resultError ? t("结果待保存", "Result pending save") : running ? t("正在执行", "Running") : item.status === "failed" ? t("发送失败", "Failed to send") : t(`排队中 · ${index + 1}`, `Queued · ${index + 1}`)}</span>
                  {!running && editingQueueId === item.id
                    ? <form className="local-voice-queue__editor" onSubmit={(event) => { event.preventDefault(); saveQueuedEdit(item.id); }}>
                      <textarea rows={1} aria-label={t(`编辑排队消息 ${index + 1}`, `Edit queued message ${index + 1}`)} autoFocus value={editingQueueText} aria-invalid={editingQueueText.length > editLimit} onChange={(event) => setEditingQueueText(event.target.value)}
                        onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); setEditingQueueId(undefined); } }} />
                      <small>{editingQueueText.length}/{editLimit}</small>
                      <button type="submit" disabled={!editingQueueText.trim() || editingQueueText.length > editLimit}>{t("保存", "Save")}</button>
                      <button type="button" onClick={() => setEditingQueueId(undefined)}>{t("取消", "Cancel")}</button>
                    </form>
                    : <p title={item.text}>{pinnedProvider && <strong>{pinnedProvider} · </strong>}{item.text}</p>}
                  {!running && editingQueueId !== item.id ? <div className="local-voice-queue__actions">
                    {item.status === "failed" ? <button type="button" onClick={() => retryQueuedMessage(item.id)}>{t("重试", "Retry")}</button> : null}
                    <button type="button" aria-label={t(`编辑排队消息 ${index + 1}`, `Edit queued message ${index + 1}`)} onClick={() => editQueuedMessage(item)}>{t("编辑", "Edit")}</button>
                    <button type="button" aria-label={t(`撤销排队消息 ${index + 1}`, `Remove queued message ${index + 1}`)} onClick={() => withdrawQueuedMessage(item.id)}>{t("撤销", "Remove")}</button>
                  </div> : null}
                  {resultError ? <div role="alert" className="local-voice-queue__actions"><span>{resultError}</span><button type="button" onClick={() => void retryQueueResult(call.id)}>{t("重试保存结果", "Retry saving result")}</button></div> : null}
                  {processingQueueId === item.id && activeModelRequest.current ? <div className="local-voice-queue__actions"><button type="button" aria-label={t(`停止排队消息 ${index + 1}`, `Stop queued message ${index + 1}`)} disabled={cancelledQueuedMessageId.current === item.id} onClick={() => void cancelRunningQueuedMessage(item.id)}>{t("停止", "Stop")}</button></div> : null}
                </div>;
              })}
            </div> : null}
            {draft.length > MAX_MESSAGE_LENGTH && <small role="alert" className="local-voice-counter" data-over="true">
              {t("消息过长，请缩短后发送。", "Shorten your message to send.")}
            </small>}
            <form
              className={composerCard ? "local-voice-composer local-voice-composer--card" : "local-voice-composer"}
              onSubmit={(event) => { event.preventDefault(); void send(); }}
            >
              {composerCard ? <>
                <div className="local-voice-composer__input-row">{composerInput}</div>
                <div className="local-voice-composer__footer">
                  <div className="local-voice-composer__pills">
                    {approvalControl ? (
                      <label className="local-voice-composer__pill local-voice-composer__pill--permission" data-mode={approvalControl.mode}>
                        <ShieldIcon />
                        <select
                          aria-label={t("跨会话权限模式", "Cross-session permission mode")}
                          value={approvalControl.mode}
                          onChange={(event) => approvalControl.onChange(event.target.value as VoiceActionApprovalMode)}
                        >
                          <option value="approve-each">{t("默认", "Default")}</option>
                          <option value="read-only">{t("只读", "Read-only")}</option>
                          <option value="auto-low-risk">{t("自动", "Auto")}</option>
                          <option value="full-auto">{t("完全访问", "Full access")}</option>
                        </select>
                      </label>
                    ) : null}
                    {companion ? (
                      <label className="local-voice-composer__pill local-voice-composer__pill--engine">
                        <select
                          aria-label={t("语音引擎", "Voice provider")}
                          value={selectedEngine}
                          onChange={(event) => applyQuickSettings(engineChange(event.target.value as CallEngine))}
                        >
                          {engineOptions(true)}
                        </select>
                      </label>
                    ) : null}
                    {showQuickCodex ? <>
                      <label className="local-voice-composer__pill local-voice-composer__pill--model">
                        <select
                          aria-label={t("快捷切换 Codex 模型", "Quick Codex model")}
                          disabled={!subscriptionConfig?.subscription.signedIn}
                          value={settings.codexModel ?? ""}
                          onChange={(event) => applyQuickSettings(modelChange(event.target.value))}
                        >
                          <option value="">{t("跟随默认", "Default")}</option>
                          {modelOptions(true)}
                        </select>
                      </label>
                      <label className="local-voice-composer__pill local-voice-composer__pill--effort">
                        <select
                          aria-label={t("快捷切换思考深度", "Quick reasoning effort")}
                          value={settings.reasoningEffort ?? "auto"}
                          disabled={!selectedCodexModel || codexModelsLoading}
                          onChange={(event) => applyQuickSettings({ reasoningEffort: event.target.value as LocalVoiceReasoningEffort })}
                        >
                          {effortOptions}
                        </select>
                      </label>
                    </> : null}
                  </div>
                  {composerActions}
                </div>
              </> : <>{composerInput}{composerActions}</>}
            </form>
          </div>
        </section>

        <section className="local-voice-history" hidden={view !== "history"}>
          {talking ? <div className="local-voice-current"><i />{t("当前通话仍在继续 · ", "Call still active · ")}{call?.title}</div> : null}
          <div className="local-voice-history__toolbar"><span>{t(`${discussions.length} 条讨论`, `${discussions.length} discussion${discussions.length === 1 ? "" : "s"}`)}</span><button type="button" disabled={!discussions.length || !!deletingHistoryId || clearingHistory || busy} onClick={() => { setConfirmDeleteId(undefined); setClearHistoryConfirm(true); setHistoryError(""); }}>{t("清空历史", "Clear history")}</button></div>
          {clearHistoryConfirm ? <div className="local-voice-history__confirm" role="group" aria-label={t("确认清空历史", "Confirm clearing history")}><p>{t(`清空全部 ${discussions.length} 条讨论？当前通话也会结束，删除后无法恢复。`, `Clear all ${discussions.length} discussion${discussions.length === 1 ? "" : "s"}? Any active call will end and deleted history cannot be restored.`)}</p><div><button type="button" disabled={clearingHistory} onClick={() => setClearHistoryConfirm(false)}>{t("取消", "Cancel")}</button><button type="button" disabled={clearingHistory || busy} onClick={() => void clearHistory()}>{clearingHistory ? t("正在清空…", "Clearing…") : t("确认清空", "Clear all")}</button></div></div> : null}
          {historyError ? <div className="local-voice-error" role="alert"><span>{historyError}</span><button type="button" data-tooltip={t("关闭错误提示", "Dismiss error")} aria-label={t("关闭错误", "Dismiss error")} onClick={() => setHistoryError("")}><CloseIcon /></button></div> : null}
          <div className="local-voice-history__list">
            {!discussions.length ? <p className="local-voice-empty">{t("还没有历史讨论。", "No discussion history yet.")}</p> : discussions.map((discussion) => <div className="local-voice-history__entry" key={discussion.id}>
              <button type="button" className="local-voice-history__open" disabled={clearingHistory || loading || !!modelProgress || !!processingQueueId} aria-current={discussion.id === callId ? "true" : undefined} title={t("切换并继续此讨论", "Switch to and continue this discussion")} onClick={() => void openDiscussion(discussion.id)}><strong>{discussion.title}</strong><span>{discussion.id === callId ? t("当前", "Current") : formatDate(discussion.updatedAt, lang)}</span><small><LinkIcon />{discussion.context.source?.sessionName ?? (discussion.context.mode === "work" ? t("本地项目", "Local project") : t("日常聊天", "General chat"))} · {t(`${discussion.messages.length} 条对话`, `${discussion.messages.length} message${discussion.messages.length === 1 ? "" : "s"}`)}</small></button>
              {confirmDeleteId === discussion.id ? (
                <div className="local-voice-history__delete-actions">
                  <button type="button" disabled={!!deletingHistoryId} onClick={() => {
                    setConfirmDeleteId(undefined);
                    void removeDiscussion(discussion.id);
                  }}>{t("确认删除", "Confirm delete")}</button>
                  <button type="button" onClick={() => setConfirmDeleteId(undefined)}>{t("取消", "Cancel")}</button>
                </div>
              ) : <button type="button" className="local-voice-history__delete" data-tooltip={discussion.id === callId && talking ? t("请先结束通话", "End the call first") : t("删除讨论", "Delete discussion")} aria-label={t(`删除讨论：${discussion.title}`, `Delete discussion: ${discussion.title}`)} title={discussion.id === callId && talking ? t("请先结束当前通话", "End the active call first") : t("删除讨论", "Delete discussion")} disabled={!!deletingHistoryId || clearingHistory || (discussion.id === callId && (talking || busy || hasQueuedMessages))} onClick={() => {
                setClearHistoryConfirm(false);
                setConfirmDeleteId(discussion.id);
              }}><TrashIcon /></button>}
            </div>)}
          </div>
        </section>

        <section className="local-voice-settings" hidden={view !== "settings"}>
          {talking ? (
            <div className="local-voice-settings__current">
              <PhoneIcon />
              {callEngine.current === selectedEngine
                ? t(`当前使用 ${currentCallLabel}；保存后下次通话生效。`, `Currently using ${currentCallLabel}. Saved changes apply on your next call.`)
                : t("通话仍在继续，保存后下次通话生效。", "Call in progress. Saved changes apply on your next call.")}
            </div>
          ) : null}
          <div className="local-voice-settings__scroll">
            <section>
              <div className="local-voice-settings__heading"><h3>{t("语音方式", "Voice engine")}</h3><span>{t("下次通话生效", "Applies next call")}</span></div>
              <label>{t("通话引擎", "Call engine")}
                <select aria-label={t("通话引擎", "Call engine")} value={selectedEngine} onChange={(event) => {
                  setSettings({ ...settings, ...engineChange(event.target.value as CallEngine) });
                  setSettingsNotice(t("有未保存的修改；下次通话生效。", "Unsaved changes. Save to apply on your next call."));
                }}>
                  {engineOptions(false)}
                </select>
              </label>
              {selectedEngine === "gemini-live" ? <>
                <p>{t("使用 Gemini Live 实时语音对话，可通过跨会话工具查看进度、更新任务或派发指令。", "Talk in real time with Gemini Live. Use cross-session tools to check progress, update tasks, or send instructions.")}</p>
                <strong>{GEMINI_LIVE_DEFAULT_MODEL} · {GEMINI_LIVE_DEFAULT_VOICE}</strong>
                <p>{t("Gemini API Key 与「设置 → 代码编辑器 → 行级 AI 对话」共用。跨会话权限可在插件中调整。", "Gemini shares the API key set in Settings → Code editor → Inline AI Chat. Manage cross-session access in Plugins.")}</p>
                {pluginSettingsLink}
              </> : null}
              {selectedEngine === "openai-api" ? <>
                <div className="local-voice-subscription-account">
                  <span>{apiConfig?.hasKey ? t(`OpenAI API Key 已配置（${apiConfig.keySource === "environment" ? "环境变量" : "钥匙串"}）`, `OpenAI API Key configured (${apiConfig.keySource ?? "saved"})`) : t("尚未配置 OpenAI API Key", "OpenAI API Key not configured")}</span>
                  <input
                    type="password"
                    aria-label="OpenAI API Key"
                    placeholder="sk-..."
                    value={apiKeyDraft}
                    onChange={(event) => setApiKeyDraft(event.target.value)}
                  />
                  <button type="button" disabled={apiKeyBusy || !apiKeyDraft.trim()} onClick={() => {
                    setApiKeyBusy(true); setApiNotice("");
                    void window.moshi.invoke<VoiceConfig>(voiceChannels.saveKey, { key: apiKeyDraft.trim() })
                      .then((config) => { setApiConfig(config); setApiKeyDraft(""); setApiNotice(tLive("API Key 已保存到钥匙串。", "API Key saved to keychain.")); })
                      .catch((reason) => setApiNotice(formatError(reason)))
                      .finally(() => setApiKeyBusy(false));
                  }}>{t("保存 Key", "Save key")}</button>
                  {apiConfig?.keySource === "keychain" ? <button type="button" disabled={apiKeyBusy} onClick={() => {
                    setApiKeyBusy(true); setApiNotice("");
                    void window.moshi.invoke<VoiceConfig>(voiceChannels.deleteKey)
                      .then((config) => { setApiConfig(config); setApiNotice(tLive("已移除保存的 API Key。", "Removed saved API Key.")); })
                      .catch((reason) => setApiNotice(formatError(reason)))
                      .finally(() => setApiKeyBusy(false));
                  }}>{t("清除", "Clear")}</button> : null}
                  {apiNotice ? <p role="status">{apiNotice}</p> : null}
                </div>
                {reasoningField}
              </> : null}
              {selectedEngine === "subscription" ? <>
                <p>{t("直接用 Codex 听和说。对本机项目的操作沿用 Codex 审批；远程项目支持只读调研。记录保留在当前讨论。", "Listen and speak directly with Codex. Local project actions follow Codex approvals; remote projects support read-only research. Transcripts stay in this discussion.")}</p>
                <div className="local-voice-subscription-account">
                  <span>{subscriptionLoading ? t("正在检查登录状态…", "Checking sign-in status…") : subscriptionConfig?.subscription.signedIn ? t(`ChatGPT 已登录${subscriptionConfig.subscription.plan ? ` · ${subscriptionConfig.subscription.plan}` : ""}`, `Signed in to ChatGPT${subscriptionConfig.subscription.plan ? ` · ${subscriptionConfig.subscription.plan}` : ""}`) : subscriptionConfig?.subscription.error ? voiceSettingsText(subscriptionConfig.subscription.error, lang) : t("尚未登录 ChatGPT", "Not signed in to ChatGPT")}</span>
                  {!subscriptionConfig?.subscription.signedIn ? <button type="button" disabled={subscriptionLoading} onClick={() => {
                    setSubscriptionLoading(true);
                    void window.moshi.invoke(voiceChannels.login).then(() => setSubscriptionNotice(tLive("请在浏览器完成登录，然后刷新状态。", "Finish signing in via your browser, then refresh status.")))
                      .catch((reason) => setSubscriptionNotice(formatError(reason))).finally(() => setSubscriptionLoading(false));
                  }}>{t("登录", "Sign in")}</button> : null}
                  <button type="button" disabled={subscriptionLoading} onClick={() => setCodexModelsRefresh((value) => value + 1)}>
                    {t("刷新状态", "Refresh status")}
                  </button>
                </div>
                <div className="local-voice-subscription-voice">
                  <label>{t("Codex 音色", "Codex voice")}<select aria-label={t("Codex 音色", "Codex voice")} value={subscriptionConfig?.selectedVoice ?? ""}
                    disabled={subscriptionLoading || talking || !subscriptionConfig?.subscription.signedIn || !subscriptionConfig.voices?.length}
                    onChange={(event) => void selectSubscriptionVoice(event.target.value || null)}>
                    <option value="">{t("默认", "Default")}{subscriptionConfig?.defaultVoice ? ` · ${subscriptionConfig.defaultVoice}` : ""}</option>
                    {subscriptionConfig?.voices?.map((voice) => <option key={voice.id} value={voice.id}>{voice.label}</option>)}
                  </select></label>
                  <button type="button" className="local-voice-preview" disabled={subscriptionLoading || talking || !subscriptionConfig?.subscription.signedIn || !subscriptionConfig.voices?.length}
                    onClick={() => void previewSubscriptionVoice()}>{subscriptionAuditionStatus === "idle" ? t("试听音色", "Preview voice") : subscriptionAuditionStatus === "loading" ? t("停止试听 · 连接中", "Stop preview · Connecting") : t("停止试听", "Stop preview")}</button>
                  {!subscriptionLoading && subscriptionConfig?.subscription.signedIn && !subscriptionConfig.voices?.length ? <p>{t("暂时无法获取 Codex 音色，请刷新状态后重试。", "Could not load Codex voices. Refresh status and try again.")}</p> : null}
                  {talking ? <p>{t("结束当前通话后可切换音色。", "End the current call to change the voice.")}</p> : null}
                </div>
                {subscriptionNotice ? <p role="status">{subscriptionNotice}</p> : null}
                {codexModelField}
                {reasoningField}
                <p>{t("仅显示当前模型支持的档位。自动沿用 Codex 设置或模型默认值。", "Only supported levels are shown. Auto follows Codex settings or the model default.")}</p>
              </> : null}
            </section>
            {selectedEngine === "local" ? <>
            <section>
              <div className="local-voice-settings__heading"><h3>{t("对话后端", "Chat backend")}</h3><span>{t("下一轮生效", "Applies next turn")}</span></div>
              <label>{t("选择后端", "Backend")}<select value={settings.backend} onChange={(event) => { const backend = event.target.value as LocalVoiceBackend; const effort = settings.reasoningEffort; setSettings({ ...settings, backend, reasoningEffort: backend === "ollama" && !["auto", "low", "medium", "high"].includes(String(effort)) || backend === "claude" && !["auto", "low", "medium", "high", "xhigh", "max"].includes(String(effort)) ? "auto" : effort }); setSettingsNotice(t("有未保存的修改。", "Unsaved changes.")); }}><option value="ollama">{t("本地兼容模型", "Local compatible model")}</option><option value="codex">{t("Codex（当前登录）", "Codex (signed in)")}</option><option value="claude">{t("Claude（本机登录）", "Claude (local login)")}</option></select></label>
              {settings.backend === "ollama" ? <><label>{t("接口地址", "Endpoint URL")}<input aria-label={t("模型接口地址", "Model endpoint URL")} value={settings.localModelUrl ?? ""} onChange={(event) => { setSettings({ ...settings, localModelUrl: event.target.value }); setSettingsNotice(t("有未保存的修改。", "Unsaved changes.")); }} placeholder={DEFAULT_LOCAL_MODEL_URL} /></label><label>{t("模型名称", "Model name")}<input aria-label={t("本地模型名称", "Local model name")} value={settings.localModel ?? ""} onChange={(event) => { setSettings({ ...settings, localModel: event.target.value }); setSettingsNotice(t("有未保存的修改。", "Unsaved changes.")); }} placeholder={OLLAMA_DISCUSSION_MODEL} /></label></> : null}
              {settings.backend === "codex" ? codexModelField : null}
              {reasoningField}
              <p>{settings.backend === "ollama" ? t("本机 Ollama 的自动档在语音通话中优先快速回答；需要深入分析时可选择更高档位。其他兼容服务按模型能力运行。", "Auto prioritizes fast replies for local Ollama during voice calls; choose a higher level for deeper analysis. Other compatible servers run according to model capability.") : settings.backend === "codex" ? t("仅显示所选 Codex 模型支持的档位；自动沿用当前档位，不支持时使用模型默认值。", "Shows only levels supported by the selected Codex model. Auto follows your current level or falls back to the model default.") : t("使用 Claude CLI 的思考深度。", "Uses Claude CLI's reasoning effort setting.")}</p>
            </section>
            <section>
              <div className="local-voice-settings__heading"><h3>{t("语音输入", "Voice input")}</h3><span>{voiceInputStatus}</span></div>
              <div className="local-voice-recognition-model">
                <label>{t("识别模型（MLX Whisper）", "Recognition model (MLX Whisper)")}<input aria-label={t("语音识别模型", "Speech recognition model")} value={settings.recognitionModel ?? ""}
                  onChange={(event) => { setSettings({ ...settings, recognitionModel: event.target.value }); setSettingsNotice(t("有未保存的修改；下次通话生效。", "Unsaved changes. Save to apply on your next call.")); }}
                  placeholder={t("留空使用语音服务的默认模型", "Leave blank to use the service default model")} /></label>
                <button type="button" onClick={() => { setSettings({ ...settings, recognitionModel: undefined }); setSettingsNotice(t("已恢复默认识别模型；保存后下次通话生效。", "Restored default recognition model. Save to apply on your next call.")); }}>{t("恢复默认", "Reset")}</button>
              </div>
              <p>{t("可填写本地 MLX Whisper 模型目录的绝对路径，或语音服务缓存中的 Hugging Face 模型 ID。留空沿用默认模型，保存后下次通话生效。", "Enter the absolute path to a local MLX Whisper model directory, or a cached Hugging Face model ID. Leave blank for the default; save to apply next call.")}</p>
              <div className="local-voice-correction-heading">
                <strong>{t("自动纠错", "Auto-correction")}</strong>
                <button type="button" role="switch" className="local-voice-speaker-toggle" aria-label={t("语音自动纠错", "Voice auto-correction")} aria-checked={settings.autoCorrection !== false}
                  onClick={() => { setSettings({ ...settings, autoCorrection: settings.autoCorrection === false }); setSettingsNotice(t("有未保存的修改；下次通话生效。", "Unsaved changes. Save to apply on your next call.")); }}>
                  <span className="local-voice-speaker-toggle__track"><span /></span>
                  <span>{settings.autoCorrection === false ? t("已关闭", "Off") : t("已开启", "On")}</span>
                </button>
              </div>
              <p>{t("说话时先显示识别文字，再持续用本地模型纠错并更新字幕；停顿后校对最终文本，再发送给对话后端。校对不可用时保留原文。", "Shows live speech recognition first, refines captions with the local model as you speak, and proofreads the final text before sending it to the chat backend. Falls back to raw text if unavailable.")}</p>
              <div className="local-voice-dictionary">
                <label>{t("常用技术词", "Custom terms")}<textarea aria-label={t("语音识别常用词", "Speech recognition custom terms")} maxLength={RECOGNITION_TERMS_LIMIT} rows={2} value={settings.recognitionTerms ?? ""} onChange={(event) => { setSettings({ ...settings, recognitionTerms: event.target.value }); setSettingsNotice(t("有未保存的修改；下次通话生效。", "Unsaved changes. Save to apply on your next call.")); }} placeholder={t("例如 TypeScript、PostgreSQL、项目名", "e.g. TypeScript, PostgreSQL, project name")} /></label>
                <button type="button" onClick={() => dictionaryInputRef.current?.click()}>{t("导入词典文件", "Import dictionary")}</button>
                <input ref={dictionaryInputRef} type="file" accept=".txt,.csv,text/plain,text/csv" aria-label={t("选择词典文件", "Choose dictionary file")} hidden onChange={(event) => void importRecognitionDictionary(event)} />
              </div>
              <p>{t(`TXT 每行一个词；CSV 读取首列。最多 ${RECOGNITION_TERMS_LIMIT} 字，保存后下次通话生效。`, `One term per line for TXT; first column for CSV. Up to ${RECOGNITION_TERMS_LIMIT} characters; save to apply on your next call.`)}</p>
            </section>
            <section>
              <div className="local-voice-speaker-heading">
                <h3>{t("只听我的声音", "Listen only to my voice")}</h3>
                <button type="button" role="switch" className="local-voice-speaker-toggle" aria-label={t("只听我的声音", "Listen only to my voice")} aria-checked={!!speakerStatus?.enabled}
                  disabled={speakerBusy || loading || !call || !speakerStatus?.available || speakerStatus.enrolling}
                  onClick={() => void (speakerStatus?.enrolled ? controlSpeaker(speakerStatus.enabled ? "disable" : "enable") : beginSpeakerEnrollment())}>
                  <span className="local-voice-speaker-toggle__track"><span /></span>
                  <span>{speakerStatus?.enabled ? t("已开启", "On") : t("已关闭", "Off")}</span>
                </button>
              </div>
              <p>{speakerStatus?.available === false ? t("本地声纹模型尚未安装。", "Local voiceprint model is not installed yet.") : speakerStatus?.enrolling ? t(`正在录制第 ${speakerStatus.samples + 1} / ${speakerStatus.requiredSamples} 段`, `Recording sample ${speakerStatus.samples + 1} of ${speakerStatus.requiredSamples}`) : speakerStatus?.enabled ? t("只识别与你声纹匹配的语音。", "Only recognizes speech matching your voiceprint.") : speakerStatus?.enrolled ? t("声纹已保存在本机，可随时切换。", "Voiceprint is saved locally and can be toggled anytime.") : speakerStatus ? t("点击开关，开始通话并录制 3 段声纹。", "Toggle on to start a call and record 3 voice samples.") : t("正在读取本地声纹状态…", "Checking local voiceprint status…")}</p>
              {speakerStatus?.available && (!speakerStatus.enrolled || speakerStatus.enrolling) ? (
                <div className="local-voice-speaker-prompt" aria-live={speakerStatus.enrolling ? "polite" : "off"}>
                  <span>{speakerStatus.enrolling ? t(`第 ${Math.min(speakerStatus.samples + 1, prompts.length)} 段 · 请朗读`, `Sample ${Math.min(speakerStatus.samples + 1, prompts.length)} · Read aloud`) : t("录制时请朗读", "Read aloud while recording")}</span>
                  <p>{prompts[Math.min(speakerStatus.samples, prompts.length - 1)]}</p>
                  <small>{t("每段至少说 2 秒，说完稍作停顿，系统会自动进入下一段。", "Speak for at least 2 seconds, then pause briefly to advance to the next sample.")}</small>
                </div>
              ) : null}
              <div className="local-voice-speaker-actions">
                <button type="button" disabled={speakerBusy || loading || !call || !speakerStatus?.available} onClick={() => void (speakerStatus?.enrolling ? controlSpeaker("cancel") : beginSpeakerEnrollment())}>{speakerStatus?.enrolling ? t("取消录制", "Cancel recording") : speakerStatus?.enrolled ? t("重新录制", "Re-record") : t("录制我的声纹", "Record my voiceprint")}</button>
                {speakerStatus?.enrolled && !speakerStatus.enrolling ? <button type="button" disabled={speakerBusy} onClick={() => {
                  void (async () => {
                    if (await confirmAction({ message: t("删除本机保存的声纹？删除后需要重新录制。", "Delete your locally saved voiceprint? You will need to record it again."), danger: true })) {
                      await controlSpeaker("delete");
                    }
                  })();
                }}>{t("删除声纹", "Delete voiceprint")}</button> : null}
              </div>
              {!speakerStatus?.enrolled && speakerStatus?.available && !liveKit.connected ? <p>{t("仅保存本地声纹特征，不保存录音。", "Only voiceprint features are saved locally; audio recordings are not stored.")}</p> : null}
              {liveKit.connected && !canCaptureSpeaker && !speakerStatus?.enrolling ? <p>{t("录制前请切回语音输入并打开麦克风。", "Switch back to voice input and unmute your microphone before recording.")}</p> : null}
              {speakerStatus?.error || speakerError ? <p role="alert">{voiceSettingsText(speakerStatus?.error || speakerError, lang)}</p> : null}
            </section>
            <section>
              <div className="local-voice-settings__heading"><h3>{t("语音输出", "Voice output")}</h3></div>
              <QwenRuntimeSettings language={lang} active={visible && view === "settings"} disabled={talking} onMode={setQwenMode} onStatus={publishQwenRuntime} onVoices={setCustomVoices} onHealth={() => void client.health().then(setHealth).catch(() => undefined)} />
              <label>{t("角色音色", "Voice")}<select value={settings.voice} onChange={(event) => { setSettings({ ...settings, voice: event.target.value as LocalVoiceRole }); setSettingsNotice(t("有未保存的修改。", "Unsaved changes.")); }}><optgroup label={t("预置音色", "Preset voices")}>{Object.entries(voiceNames).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</optgroup><optgroup label={t("自定义克隆", "Custom cloned")}>{settings.voice.startsWith("custom_") && !customVoices.some((voice) => voice.id === settings.voice) ? <option value={settings.voice} disabled>{settings.voice}{t("（当前服务不可用）", " (unavailable)")}</option> : null}{customVoices.map((voice) => <option key={voice.id} value={voice.id}>{voice.label}</option>)}</optgroup></select></label>
              <details className="local-voice-import">
                <summary>{t("添加自定义音色", "Add custom voice")}<ChevronDownIcon /></summary>
                <div className="local-voice-import__fields">
                  <label>{t("新音色名称", "New voice name")}<input aria-label={t("新音色名称", "New voice name")} maxLength={30} value={voiceLabel} onChange={(event) => setVoiceLabel(event.target.value)} placeholder={t("给音色起个名字", "Name this voice")} /></label>
                  <label>{t("录音对应的文字", "Transcript of recording")}<input aria-label={t("录音对应的文字", "Transcript of recording")} maxLength={300} value={voiceReferenceText} onChange={(event) => setVoiceReferenceText(event.target.value)} placeholder={t("逐字填写录音里说的话", "Type the exact words spoken in the recording")} /></label>
                  <button type="button" disabled={importingVoice || !voiceLabel.trim() || !voiceReferenceText.trim() || !localVoiceReady} onClick={() => void importCustomVoice()}>{importingVoice ? t("正在导入…", "Importing…") : t("选择 WAV 并添加", "Choose WAV and add")}</button>
                </div>
              </details>
              <button className="local-voice-preview" type="button" disabled={talking || busy || !localVoiceReady} onClick={() => void previewVoice()}>{status === "speaking" ? t("正在试听", "Playing preview") : t("试听当前音色", "Preview current voice")}</button>
            </section>
            <section><h3>{t("文字兼容播放", "Text playback compatibility")}</h3><p>{t("用于文字回复和音色试听；麦克风通话不受影响。", "Used for text replies and voice previews; microphone calls are not affected.")}</p><label>{t("缓冲策略", "Buffer strategy")}<select value={settings.playback} onChange={(event) => { setSettings({ ...settings, playback: event.target.value as LocalVoicePlayback }); setSettingsNotice(t("有未保存的修改。", "Unsaved changes.")); }}><option value="realtime">{t("实时 · 首段到达即播放", "Realtime · Play as soon as first chunk arrives")}</option><option value="fast">{t("快速 · 约 2 秒起声", "Fast · ~2s start delay")}</option><option value="steady">{t("稳定 · 约 4 秒起声", "Steady · ~4s start delay")}</option></select></label></section>
            <section>
              <h3>{t("权限、跨会话授权与本地运行时", "Permissions, cross-session access, and local runtime")}</h3>
              <p>
                Gemini Live {featureStatus(geminiLiveEnabled)} · {t("跨会话只读", "Cross-session reads")} {featureStatus(crossSessionReadEnabled)} · {t("动作写操作", "Write actions")} {featureStatus(writeActionsEnabled)}
              </p>
              {pluginSettingsLink}
            </section>
            </> : null}
          </div>
          <div className="local-voice-settings__footer"><span>{settingsNotice || t("保存后，下一轮回答使用新设置。", "After saving, the next reply uses the new settings.")}</span><button type="button" onClick={saveSettings}>{t("保存设置", "Save settings")}</button></div>
        </section>

        <section className="local-voice-review" hidden={view !== "review"}>
          <button className="local-voice-back" type="button" onClick={() => setView("live")}><BackIcon />{t("继续讨论", "Continue discussion")}</button>
          <div><h3>{t("整理结论并带回", "Summarize and send back")}</h3><p>{t("检查并编辑后填入原终端；不会自动发送或按回车。", "Review and edit before inserting into the terminal; it will not auto-send or press Enter.")}</p></div>
          <textarea value={review} aria-label={t("讨论结论", "Discussion summary")} onChange={(event) => { setReview(event.target.value); setReviewCopied(false); }} />
          <div className="local-voice-review__actions"><button type="button" disabled={!review.trim()} onClick={() => {
            void navigator.clipboard.writeText(review).then(() => setReviewCopied(true))
              .catch(() => setError(tLive("复制失败，请选中文本后手动复制。", "Copy failed. Select the text and copy manually.")));
          }}>{reviewCopied ? t("已复制", "Copied") : t("复制", "Copy")}</button><button type="button" disabled={sendingBack || !review.trim() || !call?.context.source} onClick={() => {
            const sessionId = call?.context.source?.sessionId;
            if (!sessionId) return;
            setSendingBack(true); setError("");
            void onSendBack(sessionId, review).catch((reason) => setError(formatError(reason))).finally(() => setSendingBack(false));
          }}>{sendingBack ? t("正在填入…", "Inserting…") : t("填入原终端", "Insert into terminal")}</button></div>
          {error ? <p className="local-voice-review__error" role="alert">{error}</p> : null}
        </section>
      </div>
    </section>
    </VoiceLanguageContext.Provider>
  );
}

function Icon({ children }: { children: React.ReactNode }): React.JSX.Element { return <svg viewBox="0 0 24 24" aria-hidden="true">{children}</svg>; }
function HistoryIcon(): React.JSX.Element { return <Icon><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/></Icon>; }
function TrashIcon(): React.JSX.Element { return <Icon><path d="M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13M10 10v7M14 10v7"/></Icon>; }
function NewDiscussionIcon(): React.JSX.Element { return <Icon><path d="M12 4v16M4 12h16"/></Icon>; }
function SettingsIcon(): React.JSX.Element { return <Icon><path d="M4 6h10M18 6h2M4 12h2M10 12h10M4 18h7M15 18h5"/><circle cx="16" cy="6" r="2"/><circle cx="8" cy="12" r="2"/><circle cx="13" cy="18" r="2"/></Icon>; }
function RefreshIcon(): React.JSX.Element { return <Icon><path d="M20 11a8 8 0 1 1-2.3-5.7M20 4v7h-7"/></Icon>; }
function ClosePanelIcon(): React.JSX.Element { return <Icon><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16m8-5-3-3 3-3"/></Icon>; }
function EndCallIcon(): React.JSX.Element { return <Icon><rect x="6.5" y="6.5" width="11" height="11" rx="2" /></Icon>; }
function PhoneIcon(): React.JSX.Element { return <Icon><path d="M5 4h4l2 5-2.5 1.5a15 15 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2C10 20 4 14 3 6a2 2 0 0 1 2-2z"/></Icon>; }
function VoiceIcon(): React.JSX.Element { return <Icon><path d="M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4"/></Icon>; }
function LinkIcon(): React.JSX.Element { return <Icon><path d="M10 13a5 5 0 0 0 7.5.5l2-2a5 5 0 0 0-7-7l-1 1M14 11a5 5 0 0 0-7.5-.5l-2 2a5 5 0 0 0 7 7l1-1"/></Icon>; }
function ReturnIcon(): React.JSX.Element { return <Icon><path d="M7 17 17 7M8 7h9v9"/></Icon>; }
function ShieldIcon(): React.JSX.Element { return <Icon><path d="M12 3 4 6v6c0 4 3 7 8 9 5-2 8-5 8-9V6l-8-3Z"/><path d="m9 12 2 2 4-4"/></Icon>; }
function MicIcon(): React.JSX.Element { return <Icon><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M6 10v2a6 6 0 0 0 12 0v-2M12 18v3"/></Icon>; }
function ArrowIcon(): React.JSX.Element { return <Icon><path d="m7 11 5-5 5 5M12 6v12"/></Icon>; }
function ChevronDownIcon(): React.JSX.Element { return <Icon><path d="m6 9 6 6 6-6"/></Icon>; }
function CloseIcon(): React.JSX.Element { return <Icon><path d="M6 6l12 12M18 6 6 18"/></Icon>; }
function BackIcon(): React.JSX.Element { return <Icon><path d="m15 18-6-6 6-6"/></Icon>; }
