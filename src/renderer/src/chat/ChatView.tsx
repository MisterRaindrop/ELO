/*
 * A conversation shown as chat, after Orca's native chat (https://github.com/stablyai/orca,
 * src/renderer/src/components/native-chat: the transcript, its tool lines and question cards, the
 * composer and its stop button). It only ever sees a ChatFeed, so a chat over an Agent in a
 * terminal and a structured chat show the same way.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type DragEvent,
  type ReactNode,
} from "react";
import { agentLabel } from "./agent-label";
import { isImeComposing } from "../feel/feel-primitives";
import { deriveChatViewInputFromFeed, view as projectChatStateView } from "./chat-state-view";
import { terminalAgent } from "../../../shared/agent-catalog";
import type { ComposerAttachment } from "../../../shared/attachments";
import type { CheckpointDiffResult, CheckpointRestoreResult } from "../../../shared/checkpoints";
import type { ClipboardImageData, Language, NewSessionPermission } from "../../../shared/contracts";
import { ipcChannels } from "../../../shared/contracts";
import { MAX_ATTACHED_IMAGES } from "../../../shared/image-limits";
import type { PromptLinkDraft } from "../../../shared/prompt-links";
import type { ProviderQuotaSnapshot } from "../../../shared/rate-limits";
import { hasActiveRunningItems } from "../../../shared/structured-chat";
import { formatSnapShotForPrompt, type CapturedWindowSnapShot } from "../../../shared/window-snapshots";
import {
  AttachmentDropOverlay,
  AttachmentStrip,
  buildOutgoingAttachments,
  ComposerContextMenu,
  dataUrlToChatImage,
  getPathForDroppedFile,
  isNativeOsFileDrag,
  MessageAttachments,
  useComposerAttachments,
} from "../attachments";
import { RichText } from "../bot/ExecutionViews";
import { PlusIcon, SendIcon, StopIcon } from "../bot/workspace/workspace-icons";
import { ComposerIdleScene } from "../composer-idle-scene";
import { useFocusScope } from "../focus-scope";
import { AgentGlyph, MicroChevronIcon, MicroSteerIcon } from "../shell/icons";
import type {
  ChatArtifact,
  ChatContextUsage,
  ChatEvent,
  ChatFeed,
  ChatImage,
  ChatInteractionAnswer,
  ChatPlanStep,
  ChatRunningItem,
  ChatRunningSummary,
  ChatSlashCommand,
  ChatSnapshot,
  QueuedChatMessage,
} from "./chat-feed";
import { ChatFileOpener, resolveChatFilePath } from "./chat-file-links";
import { ChatArtifactCard } from "./ChatArtifactCard";
import { ChatContextRing } from "./ChatContextRing";
import { ChatDictationButton, type DictationAdapter } from "./ChatDictationButton";
import { ChatDiffView } from "./ChatDiffView";
import { ChatFindBar } from "./ChatFindBar";
import { ChatInteractionDock } from "./ChatInteractionDock";
import { ChatLiveStatusBar } from "./ChatLiveStatusBar";
import { ChatMentionMenu, extractMentionToken } from "./ChatMentionMenu";
import { ComposerMenus, type ComposerMenuHandle } from "./composer-menus";
import { ChatPermissionPicker } from "./ChatPermissionPicker";
import { ChatPlanDock, StepPlanChip } from "./ChatPlanDock";
import { ChatRunningItemDrawer } from "./ChatRunningItemDrawer";
import { ChatTurnDiffPanel } from "./ChatTurnDiffPanel";
import { ChatTurnRail } from "./ChatTurnRail";
import { deriveChatTurns, type ChatTurnNode } from "./chat-turns";
import {
  buildSlashCandidates,
  ChatSlashMenu,
  completesSlashCommand,
  extractSlashQuery,
  type SlashMenuCandidate,
} from "./ChatSlashMenu";
import { fitStructuredChatImage, type StructuredChatFileMatch } from "./structured-chat-feed";
import { appendChatDraftText, chatDraft, getSideChatParentDraftKey } from "./chat-draft";
import { TurnActivityCard } from "./TurnActivityCard";
import { ChatMessageActions, type RewindOutcome } from "./ChatMessageActions";
import { ChatMarkdownContent, extractMcpAppFromToolOutput, type McpAppChatHandlers } from "./ChatMarkdownContent";
import { McpAppCard } from "./McpAppCard";
import { SnapShotCaptureChip, type SnapShotClient, type SnapShotInvoke } from "./SnapShotCaptureChip";
import { ChatQueueBar } from "./ChatQueueBar";
import { ChatRecoveryBar } from "./ChatRecoveryBar";
import { CitationChips } from "./CitationChips";
import { CitationSelectionBar } from "./CitationSelectionBar";
import { GuestMessageRequestBar } from "./GuestMessageRequestBar";
import { GuestShareModal, type GuestLinkTransport, type PendingGuestMessage } from "./GuestShareModal";
import {
  CopyPromptLinkButton,
  PromptLinkBanner,
  extractIncomingPromptLinkFromLocation,
  parseIncomingPromptLinkValue,
} from "./PromptLinkBanner";
import { formatPromptWithCitations, type ChatCitation } from "./message-citation";
import { getSharedPromptStashStore, PromptStashBar } from "./PromptStashBar";
import type { PromptStashEntry, PromptStashStore } from "./prompt-stash";
import {
  buildEventToRowKeyMap,
  buildProcessSegments,
  computeTurnEndRowKeys,
  PROCESS_TAIL_VISIBLE_ITEMS,
  findActiveStreamingAssistantId,
  formatCollapsedProcessSegment,
  isToolRowFailed,
  latestTurnStartIndex,
  projectChatRows,
  rowKey,
  summarizeProcessRow,
  processSteps,
  toolFileTarget,
  toolInlineDiff,
  toolInputText,
  toolSummary,
  type ChatRow,
  type ToolChatRow,
  type ProcessRow,
} from "./chat-rows";
import { useVirtualRows } from "./use-virtual-rows";
import "./chat-view.css";
import "./chat-process-row.css";

/** How the chat sets its text (外观 › 对话文字, 设置 › 聊天界面). */
export interface ChatAppearance {
  fontFamily?: string;
  fontSize: number;
  codeFontSize?: number;
  lineHeight: number;
  /** Maximum reading width of a message, independent of the composer. */
  width: number;
  /** 50 softer … 100 the window's own text colours … 150 sharpest. */
  contrast: number;
  composerSpellcheck?: boolean;
  scrollToLatestOnSend?: boolean;
  /** 匹配终端外观: the terminal's font and colours instead of the window's. */
  terminal?: { fontFamily: string; fontSize: number; background: string; foreground: string };
}

export interface ChatViewProps {
  feed: ChatFeed;
  language: Language;
  /** Reads only while shown; hidden, the feed stops and the view keeps what it showed. */
  visible?: boolean;
  /** Takes the keyboard (its message box) when it shows, or when this becomes true. */
  takeFocus?: boolean;
  /** Selecting a pending question from Activity reveals the prompt, including on an already open tab. */
  revealPromptRequest?: number;
  onPromptRevealed?(request: number): void;
  appearance?: ChatAppearance;
  composerControls?: ReactNode;
  /** Offered for a prompt that only the terminal can answer. */
  onOpenTerminal?(): void;
  /** Forks a compacted side chat (`/side`, `/btw`, header button, or message row action) without stopping this chat. */
  onForkSideChat?(options: { question?: string; upToEventId?: string }): void | Promise<void>;
  /** Opens a side-ask quick chat prefilled with a quoted text selection (`⌘E`). */
  onSideAsk?(citation: ChatCitation): void;
  /** Hands off compacted context to a fresh structured chat or terminal session. */
  onHandoff?(targetMode: "chat" | "terminal"): void | Promise<void>;
  /** Continues this structured chat in a terminal session. */
  onContinueInTerminal?(): void | Promise<void>;
  /** Continues this terminal session in a structured chat. */
  onContinueInChat?(): void | Promise<void>;
  /** Optional permission change handler when the feed itself does not expose `feed.setPermission` (e.g. Terminal-backed Chat promoting to Structured Chat). */
  onPermissionChange?(permission: NewSessionPermission): Promise<void>;
  permissionChangePending?: boolean;
  /** Optional overrides for checkpoint diff / restore (primarily for testing). */
  fetchCheckpointDiff?(checkpointId: string): Promise<CheckpointDiffResult>;
  restoreCheckpoint?(checkpointId: string): Promise<CheckpointRestoreResult>;
  /** Optional PromptStashStore override (defaults to the shared localStorage-backed store). */
  stashStore?: PromptStashStore;
  /** Thread identifier used for Guest Links & Prompt Links (defaults to feed.draftKey). */
  threadId?: string;
  /** Optional environment identifier for thread-targeted prompt links. */
  environmentId?: string;
  /** Optional repository identifier included in copied prompt links. */
  repo?: string;
  /** Injectable Guest Link API transport for Electron or tests. */
  guestLinkTransport?: GuestLinkTransport;
  /** Optional base URL used when formatting guest share links. */
  guestShareBaseUrl?: string;
  /** Controlled list of pending guest messages for this thread. */
  pendingGuestMessages?: readonly PendingGuestMessage[];
  /** Called after the owner approves a pending guest message. */
  onApproveGuestMessage?(message: PendingGuestMessage): void | Promise<void>;
  /** Called after the owner dismisses a pending guest message. */
  onDismissGuestMessage?(message: PendingGuestMessage): void | Promise<void>;
  /** Optional incoming elo:// prompt link or parsed draft to surface in PromptLinkBanner. */
  initialPromptLink?: string | PromptLinkDraft | null;
  /** Optional MCP App bridge handler overrides for inline McpAppCard instances. */
  mcpAppHandlers?: McpAppChatHandlers;
  /** Optional Window SnapShot client/invoke override for composer capture button. */
  snapShotClient?: Partial<SnapShotClient>;
  snapShotInvoke?: SnapShotInvoke;
  /** Optional provider quota snapshot for the current agent (shown in the composer tools). */
  accountQuota?: ProviderQuotaSnapshot;
  /** Opens the usage & quota view in Settings. */
  onOpenQuota?(): void;
  /** Shows the legacy top action bar (side chat / handoff / share). Defaults to true for standalone views. */
  showHeader?: boolean;
  /** Incrementing request token that opens the GuestShareModal from an external trigger (e.g. sidebar menu). */
  openShareRequest?: number;
  onShareOpened?(request: number): void;
  /** Workspace working directory used to shorten tool paths and shell wrappers. */
  cwd?: string;
  /** Target host ID for staging/uploading composer attachments (optional for backwards compatibility). */
  hostId?: string;
  /** Target host display name shown in drag-and-drop overlay for remote hosts. */
  hostName?: string;
  /** True when the chat runs on a remote SSH/Daemon/Uplink host rather than this Mac. */
  isRemoteHost?: boolean;
  /** Optional handler to pull context from the embedded right-side browser surface. */
  onAttachBrowserContext?(): void | Promise<void>;
  /** Opens a file from a message, tool row or artifact review. */
  onOpenFile?(filePath: string, line?: number): void;
  /** Workspace file search handler for `@` file mentions. */
  onSearchFiles?(query: string): Promise<{ files: StructuredChatFileMatch[] }>;
  /** Optional dictation adapter override for Composer voice dictation (defaults to browser Web Speech API). */
  dictationAdapter?: DictationAdapter;
}

const MAX_DISCLOSURE_ENTRIES = 500;
const disclosureMapsByKey = new Map<string, Map<string, boolean>>();
const disclosureMapsByFeed = new WeakMap<ChatFeed, Map<string, boolean>>();

function getDisclosureStore(feed: ChatFeed): Map<string, boolean> {
  if (feed.draftKey) {
    let map = disclosureMapsByKey.get(feed.draftKey);
    if (!map) {
      map = new Map();
      disclosureMapsByKey.set(feed.draftKey, map);
    }
    return map;
  }
  let map = disclosureMapsByFeed.get(feed);
  if (!map) {
    map = new Map();
    disclosureMapsByFeed.set(feed, map);
  }
  return map;
}

function setDisclosureEntry(map: Map<string, boolean>, key: string, open: boolean): void {
  if (map.has(key)) map.delete(key);
  map.set(key, open);
  if (map.size > MAX_DISCLOSURE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

const draftCitationsByKey = new Map<string, ChatCitation[]>();
const draftCitationsByFeed = new WeakMap<ChatFeed, ChatCitation[]>();

function readDraftCitations(feed: ChatFeed): ChatCitation[] {
  if (feed.draftKey) return draftCitationsByKey.get(feed.draftKey) ?? [];
  return draftCitationsByFeed.get(feed) ?? [];
}

function writeDraftCitations(feed: ChatFeed, next: ChatCitation[]): void {
  if (feed.draftKey) {
    if (next.length > 0) draftCitationsByKey.set(feed.draftKey, next);
    else draftCitationsByKey.delete(feed.draftKey);
  } else if (next.length > 0) {
    draftCitationsByFeed.set(feed, next);
  } else {
    draftCitationsByFeed.delete(feed);
  }
}

const SIDE_COMMAND = /^\/(?:side|btw)(?:\s+([\s\S]*))?$/iu;
const WINDOW_SNAPSHOT_CAPTURED_CHANNEL = "window-snapshots:captured";
const WINDOW_SNAPSHOT_CAPTURED_DOM_EVENT = "elo:window-snapshot-captured";

function isCapturedWindowSnapShot(value: unknown): value is CapturedWindowSnapShot {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === "string" &&
    candidate.id.trim().length > 0 &&
    typeof candidate.appName === "string" &&
    typeof candidate.windowTitle === "string" &&
    typeof candidate.width === "number" &&
    Number.isFinite(candidate.width) &&
    typeof candidate.height === "number" &&
    Number.isFinite(candidate.height) &&
    typeof candidate.capturedAt === "number" &&
    Number.isFinite(candidate.capturedAt) &&
    typeof candidate.imageDataUrl === "string" &&
    candidate.imageDataUrl.length > 0
  );
}

function extractCapturedWindowSnapShot(payload: unknown): CapturedWindowSnapShot | null {
  if (isCapturedWindowSnapShot(payload)) return payload;
  if (payload && typeof payload === "object" && "snapshot" in payload) {
    const nested = (payload as { snapshot?: unknown }).snapshot;
    if (isCapturedWindowSnapShot(nested)) return nested;
  }
  return null;
}

export function parseSideChatCommand(raw: string): { question: string } | undefined {
  const match = SIDE_COMMAND.exec(raw.trim());
  if (!match) return undefined;
  return { question: (match[1] ?? "").trim() };
}

export function parseClearCommand(raw: string): boolean {
  return /^\/(?:clear|new)$/iu.test(raw.trim());
}

/** Rows drawn at first and added per 「加载更早的消息」; older ones wait above. */
const PAGE_ROWS = 150;
const RE_STICK_THRESHOLD_PX = 25;
const SHOW_LATEST_THRESHOLD_PX = 100;
const FORCE_STOP_MS = 10_000;
const QUEUE_UNDO_TIMEOUT_MS = 5000;
const TOP = "\u0000top";
const IMAGE_TYPES = /^image\/(?:png|jpeg|gif|webp)$/u;
const MAX_IMAGES = MAX_ATTACHED_IMAGES;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

interface RenderedTurnGroup {
  key: string;
  rows: ChatRow[];
  isTurn: boolean;
  isLatest: boolean;
}

function buildRenderedTurnGroups(renderedRows: readonly ChatRow[], latestTurnSplit: number): RenderedTurnGroup[] {
  const groups: RenderedTurnGroup[] = [];
  let current: RenderedTurnGroup | null = null;
  for (let i = 0; i < renderedRows.length; i += 1) {
    const row = renderedRows[i]!;
    const startsTurn = row.kind === "message" && row.event.kind === "user";
    if (startsTurn) {
      current = {
        key: `turn:${rowKey(row)}`,
        rows: [row],
        isTurn: true,
        isLatest: i === latestTurnSplit,
      };
      groups.push(current);
    } else if (current) {
      current.rows.push(row);
    } else {
      current = {
        key: "turn:leading",
        rows: [row],
        isTurn: false,
        isLatest: false,
      };
      groups.push(current);
    }
  }
  return groups;
}

function hasSelectionInside(container: HTMLElement | null): boolean {
  if (!container) return false;
  const selection = container.ownerDocument.getSelection?.();
  return Boolean(
    selection &&
      !selection.isCollapsed &&
      (container.contains(selection.anchorNode) || container.contains(selection.focusNode)),
  );
}

const copy = {
  "zh-CN": {
    region: "聊天",
    earlier: "加载更早的消息",
    loadingEarlier: "正在加载…",
    working: "正在工作…",
    waiting: "等你回答",
    starting: "正在连接 Agent…",
    stopped: "Agent 已停止",
    unavailable: "无法显示聊天",
    empty: "还没有对话。",
    emptyHint: "在下面输入消息开始。",
    latest: "回到最新",
    placeholder: (agent: string) => `给 ${agent} 发消息`,
    send: "发送",
    stop: "停止",
    stopping: "正在停止…",
    forceStop: "强制停止",
    sending: "发送中…",
    stopConfirmTitle: "停止主会话，关联后台任务或子 Agent 可能仍在运行",
    stopConfirmProceed: "确认停止",
    stopConfirmCancel: "取消",
    newline: "⏎ 发送 · ⇧⏎ 换行",
    removeImage: "移去图片",
    previewImage: "放大查看图片",
    image: "图片",
    add: "附件与工具",
    attachImage: "添加图片",
    imageCount: (count: number) => `${count} / ${MAX_IMAGES} 张图片`,
    submit: "提交",
    openTerminal: "切到终端",
    thinking: "思考过程",
    result: "工具输出",
    input: "输入",
    output: "输出",
    failed: "失败",
    tooManyImages: `一次最多 ${MAX_IMAGES} 张图片`,
    imageTooLarge: "图片超过 20 MB",
    retryPrevious: "重试上一条",
    discardPrevious: "丢弃上一条",
    multi: "可多选",
    ownAnswer: "或者写下你的回答…",
    ownReply: "或者告诉 Agent 该怎么做（会拒绝这一步）…",
    reply: "回复",
    sideChat: "侧聊",
    handoff: "压缩交接",
    continueInTerminal: "在终端继续",
    continueInChat: "在聊天继续",
    steerNow: "插队发送",
    sideHint: "⏎ 新建侧聊（不打断当前对话）",
    clearHint: "⏎ 清空上下文并开始新阶段（保留历史记录）",
    draftStashed: "草稿已暂存",
    draftRestored: "已恢复草稿",
    share: "分享",
    reconnect: "重新连接",
    reconnecting: "正在连接…",
    permissionRestartNotice: "权限已修改，需重新连接当前 Agent 后生效。",
    pendingSubmissionNotice: "上一条消息的送达状态尚未确认，请核对上方记录后再决定是否继续。",
    openFile: "打开文件",
    collapsedFailed: (count: number) => `含 ${count} 步失败`,
    approvedBadge: "已批准",
    deniedBadge: "已拒绝",
    stopGuardedHint: "准备中，再点一次停止",
    queueRemovedToast: "已从队列移除",
    undo: "撤销",
  },
  en: {
    region: "Chat",
    earlier: "Load earlier messages",
    loadingEarlier: "Loading…",
    working: "Working…",
    waiting: "Waiting for you",
    starting: "Connecting to the Agent…",
    stopped: "The Agent stopped",
    unavailable: "The chat cannot be shown",
    empty: "No conversation yet.",
    emptyHint: "Type a message below to start.",
    latest: "Jump to latest",
    placeholder: (agent: string) => `Message ${agent}`,
    send: "Send",
    stop: "Stop",
    stopping: "Stopping…",
    forceStop: "Force stop",
    sending: "Sending…",
    stopConfirmTitle: "Stop the main session? Linked background tasks or subagents may keep running.",
    stopConfirmProceed: "Stop session",
    stopConfirmCancel: "Cancel",
    newline: "⏎ send · ⇧⏎ new line",
    removeImage: "Remove image",
    previewImage: "Preview image",
    image: "Image",
    add: "Attachments and tools",
    attachImage: "Attach image",
    imageCount: (count: number) => `${count} / ${MAX_IMAGES} images`,
    submit: "Submit",
    openTerminal: "Show terminal",
    thinking: "Thinking",
    result: "Tool output",
    input: "Input",
    output: "Output",
    failed: "failed",
    tooManyImages: `At most ${MAX_IMAGES} images at a time`,
    imageTooLarge: "The image is over 20 MB",
    retryPrevious: "Retry previous message",
    discardPrevious: "Discard previous message",
    multi: "Choose any",
    ownAnswer: "Or write your own answer…",
    ownReply: "Or tell the Agent what to do instead (refuses this step)…",
    reply: "Reply",
    sideChat: "Side chat",
    handoff: "Handoff",
    continueInTerminal: "Continue in terminal",
    continueInChat: "Continue in chat",
    steerNow: "Steer now",
    sideHint: "⏎ Fork side chat (parent keeps running)",
    clearHint: "⏎ Clear agent context epoch (keeps visual history)",
    draftStashed: "Draft stashed",
    draftRestored: "Draft restored",
    share: "Share",
    reconnect: "Reconnect",
    reconnecting: "Reconnecting…",
    permissionRestartNotice: "Permission changed; reconnect the Agent to apply.",
    pendingSubmissionNotice: "Previous message delivery is unconfirmed. Check the transcript before retrying.",
    openFile: "Open file",
    collapsedFailed: (count: number) => `${count} failed`,
    approvedBadge: "Approved",
    deniedBadge: "Denied",
    stopGuardedHint: "Starting — click again to stop",
    queueRemovedToast: "Removed from queue",
    undo: "Undo",
  },
} as const;

type Copy = (typeof copy)[Language];

export { agentLabel } from "./agent-label";

function agentKind(agent: string): string {
  const catalog = terminalAgent(agent);
  if (catalog) return catalog.id;
  const name = agent.toLowerCase();
  const byLower = terminalAgent(name);
  if (byLower) return byLower.id;
  return name.includes("claude") ? "claude" : name.includes("codex") ? "codex" : "terminal";
}

function chatFontPresetAttr(fontFamily?: string): "inter" | "system" | undefined {
  if (/^\s*(?:"?Inter\b|inter$)/i.test(fontFamily ?? "")) return "inter";
  if (/^\s*(?:-apple-system\b|system$)/i.test(fontFamily ?? "")) return "system";
  return undefined;
}

function prefersReducedMotion(): boolean {
  if (typeof document !== "undefined" && document.documentElement.dataset.reduceEffects === "true") return true;
  return typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

/** The chat's colours and type as CSS variables. */
function appearanceStyle(appearance: ChatAppearance | undefined): CSSProperties {
  if (!appearance) return {};
  const style: Record<string, string> = {
    "--chat-font-size": `${appearance.terminal?.fontSize ?? appearance.fontSize}px`,
    "--chat-line-height": String(appearance.lineHeight),
    "--chat-width": `${Math.max(480, appearance.width)}px`,
  };
  if (appearance.codeFontSize) {
    style["--chat-code-font-size"] = `${appearance.codeFontSize}px`;
  }
  if (appearance.terminal) {
    style["--chat-canvas"] = appearance.terminal.background;
    style["--chat-source"] = appearance.terminal.foreground;
    style["--chat-font"] = appearance.terminal.fontFamily;
    return style as CSSProperties;
  }
  if (appearance.fontFamily) {
    style["--chat-font"] = appearance.fontFamily;
  }
  // Softer mixes the text into the background; sharper takes it toward pure white (black when light).
  const contrast = Math.min(150, Math.max(50, appearance.contrast));
  if (contrast < 100) style["--chat-mix"] = `${Math.round(70 + (contrast - 50) * 0.6)}%`;
  else if (contrast > 100) style["--chat-sharpen"] = `${Math.round((contrast - 100) * 2)}%`;
  return style as CSSProperties;
}

export function ChatView({
  feed,
  language,
  visible = true,
  takeFocus,
  revealPromptRequest,
  onPromptRevealed,
  appearance,
  composerControls,
  onOpenTerminal,
  onForkSideChat,
  onSideAsk,
  onHandoff,
  onContinueInTerminal,
  onContinueInChat,
  fetchCheckpointDiff,
  restoreCheckpoint,
  stashStore,
  threadId,
  environmentId,
  repo,
  guestLinkTransport,
  guestShareBaseUrl,
  pendingGuestMessages,
  onApproveGuestMessage,
  onDismissGuestMessage,
  initialPromptLink,
  mcpAppHandlers,
  snapShotClient,
  snapShotInvoke,
  accountQuota,
  onOpenQuota,
  showHeader = true,
  openShareRequest,
  onShareOpened,
  cwd,
  hostId,
  hostName,
  isRemoteHost,
  onAttachBrowserContext,
  onOpenFile: openFile,
  onSearchFiles,
  dictationAdapter,
  onPermissionChange,
  permissionChangePending,
}: ChatViewProps): React.JSX.Element {
  const onOpenFile = useMemo<ChatViewProps["onOpenFile"]>(
    () => (openFile ? (path, ...location) => openFile(resolveChatFilePath(path, cwd), ...location) : undefined),
    [cwd, openFile],
  );
  const acceptGlobalSnapshots = takeFocus !== false;
  const t = copy[language];
  const [snapshot, setSnapshot] = useState<ChatSnapshot | undefined>(() =>
    visible ? feed.getSnapshot?.() : undefined,
  );
  useEffect(() => {
    if (!visible) return;
    let latest: ChatSnapshot | undefined;
    let frame: number | undefined;
    const cancelFrame = (): void => {
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      frame = undefined;
    };
    const unsubscribe = feed.subscribe((next) => {
      const previous = latest;
      latest = next;
      // Coalesce token replacements only. Prompts, paging and turn boundaries publish immediately.
      if (
        previous?.status === "working" &&
        next.status === "working" &&
        !previous.prompt &&
        !next.prompt &&
        !previous.recovery &&
        !next.recovery &&
        previous.cannotSend === next.cannotSend &&
        previous.hasEarlier === next.hasEarlier &&
        previous.events !== next.events &&
        previous.events.length === next.events.length &&
        previous.events.at(-1)?.id === next.events.at(-1)?.id &&
        typeof window.requestAnimationFrame === "function"
      ) {
        frame ??= window.requestAnimationFrame(() => {
          frame = undefined;
          setSnapshot(latest);
        });
      } else {
        cancelFrame();
        setSnapshot(next);
      }
    });
    return () => {
      cancelFrame();
      unsubscribe();
    };
  }, [feed, visible]);

  const { history, tail } = useMemo(
    () => projectChatRows(snapshot?.events ?? [], snapshot),
    [snapshot?.events, snapshot?.status, snapshot?.activeTurn, snapshot?.lastTurn],
  );
  const rows = useMemo(() => (tail ? [...history, tail] : history), [history, tail]);
  const status = snapshot?.status ?? "starting";
  const hasActiveProcessStatusRole = useMemo(
    () => rows.some((row) => row.kind === "process" && row.placeholder),
    [rows],
  );
  const lastRow = rows.at(-1);
  const hasTrailingActiveProcessRow = status === "working" && lastRow?.kind === "process" && lastRow.running;
  const turnActive = status === "working" || status === "waiting";
  const latestTurnStart = useMemo(() => latestTurnStartIndex(rows), [rows]);
  const latestTurnProcessRowId = useMemo(() => {
    const from = Math.max(0, latestTurnStart);
    for (let i = rows.length - 1; i >= from; i--) {
      const candidate = rows[i];
      if (candidate?.kind === "process" && !candidate.placeholder) return candidate.id;
    }
    return undefined;
  }, [rows, latestTurnStart]);
  const activeInlinePlan = snapshot?.plan?.length ? snapshot.plan : undefined;
  const standaloneLatestPlan = Boolean(activeInlinePlan && !latestTurnProcessRowId);
  const [planExpanded, setPlanExpanded] = useState(() => !Boolean(snapshot?.prompt));
  const collapsedForPromptRef = useRef(false);
  const [runningPopoverOpen, setRunningPopoverOpen] = useState(false);
  const [inspectedRunningItem, setInspectedRunningItem] = useState<ChatRunningItem | null>(null);
  const [stoppingSince, setStoppingSince] = useState<number | null>(null);
  const [stoppingElapsedMs, setStoppingElapsedMs] = useState(0);
  const handleToggleActivePlan = useCallback((next?: boolean): void => {
    collapsedForPromptRef.current = false;
    setPlanExpanded((open) => (typeof next === "boolean" ? next : !open));
  }, []);
  useEffect(() => {
    collapsedForPromptRef.current = false;
    setPlanExpanded(!Boolean(feed.getSnapshot?.()?.prompt));
    setRunningPopoverOpen(false);
    setInspectedRunningItem(null);
    setStoppingSince(null);
    setStoppingElapsedMs(0);
  }, [feed, feed.draftKey]);
  useEffect(() => {
    if (!turnActive) {
      setStoppingSince(null);
      setStoppingElapsedMs(0);
    }
  }, [turnActive]);
  useEffect(() => {
    if (stoppingSince === null || !visible || !turnActive) return;
    const elapsed = Date.now() - stoppingSince;
    if (elapsed >= FORCE_STOP_MS) {
      setStoppingElapsedMs(elapsed);
      return;
    }
    const timer = setTimeout(() => {
      setStoppingElapsedMs(Math.max(FORCE_STOP_MS, Date.now() - stoppingSince));
    }, FORCE_STOP_MS - elapsed);
    return () => clearTimeout(timer);
  }, [stoppingSince, visible, turnActive]);
  const stoppingState = useMemo<boolean | { ms: number } | undefined>(() => {
    if (stoppingSince === null) return undefined;
    return stoppingElapsedMs >= FORCE_STOP_MS ? { ms: stoppingElapsedMs } : true;
  }, [stoppingSince, stoppingElapsedMs]);
  const chatStateView = useMemo(
    () =>
      projectChatStateView(
        deriveChatViewInputFromFeed({ snapshot, language, stopping: stoppingState, can: { voice: false } }),
        language,
      ),
    [snapshot, language, stoppingState],
  );
  useEffect(() => {
    if (!snapshot?.activeTurn?.id) return;
    collapsedForPromptRef.current = false;
    if (!snapshot.prompt) setPlanExpanded(true);
  }, [snapshot?.activeTurn?.id]);
  useEffect(() => {
    if (!visible) {
      setRunningPopoverOpen(false);
      setInspectedRunningItem(null);
    }
  }, [visible]);
  useEffect(() => {
    if (snapshot?.prompt) {
      setPlanExpanded((wasExpanded) => {
        if (wasExpanded) collapsedForPromptRef.current = true;
        return false;
      });
    } else if (collapsedForPromptRef.current) {
      collapsedForPromptRef.current = false;
      setPlanExpanded(true);
    }
  }, [snapshot?.prompt?.id]);
  useEffect(() => {
    if (!snapshot?.runningSummary || snapshot.runningSummary.totalCount === 0) {
      setRunningPopoverOpen(false);
    }
  }, [snapshot?.runningSummary?.totalCount]);

  const tailKey = tail ? rowKey(tail) : undefined;
  const tailKind = tail?.kind;
  const tailEventKind = tail?.kind === "message" ? tail.event.kind : undefined;
  const tailPending = tail?.kind === "message" ? Boolean(tail.event.pending) : false;
  const tailProcessItems = tail?.kind === "process" && tail.items.length > 0 ? tail.items : undefined;

  const historyTurnEnd = useMemo(() => {
    const settledKeys = computeTurnEndRowKeys(history, "working");
    let trailingAssistant: string | undefined;
    for (let i = history.length - 1; i >= 0; i--) {
      const row = history[i]!;
      if (row.kind !== "message") continue;
      if (row.event.kind === "user") break;
      if (row.event.kind === "assistant" && !row.event.pending) {
        trailingAssistant = rowKey(row);
        break;
      }
    }
    return { settledKeys, trailingAssistant };
  }, [history]);
  const turnEndRowKeys = useMemo(() => {
    const settled = status !== "working" && status !== "waiting";
    let extra: string | undefined;
    if (tailKind === "message" && tailEventKind === "user") {
      extra = historyTurnEnd.trailingAssistant;
    } else if (settled) {
      if (tailKind === "message" && tailEventKind === "assistant" && !tailPending) {
        extra = tailKey;
      } else {
        extra = historyTurnEnd.trailingAssistant;
      }
    }
    if (!extra || historyTurnEnd.settledKeys.has(extra)) return historyTurnEnd.settledKeys;
    const next = new Set(historyTurnEnd.settledKeys);
    next.add(extra);
    return next;
  }, [historyTurnEnd, tailKind, tailEventKind, tailKey, tailPending, status]);

  const historyEventToRowKey = useMemo(() => buildEventToRowKeyMap(history), [history]);
  const eventToRowKey = useMemo(() => {
    if (!tailKey) return historyEventToRowKey;
    if (!tailProcessItems) {
      if (historyEventToRowKey.get(tailKey) === tailKey) return historyEventToRowKey;
      const next = new Map(historyEventToRowKey);
      next.set(tailKey, tailKey);
      return next;
    }
    const next = new Map(historyEventToRowKey);
    next.set(tailKey, tailKey);
    for (const item of tailProcessItems) {
      next.set(item.event.id, tailKey);
      if (item.kind === "tool" && item.receiptId) next.set(item.receiptId, tailKey);
      if (item.kind === "tool" && item.result) next.set(item.result.id, tailKey);
    }
    return next;
  }, [historyEventToRowKey, tailKey, tailProcessItems]);

  const historyMessageEvents = useMemo(
    () => history.flatMap((row) => (row.kind === "message" ? [row.event] : [])),
    [history],
  );
  const historyTurns = useMemo(
    () => deriveChatTurns(historyMessageEvents, historyEventToRowKey),
    [historyMessageEvents, historyEventToRowKey],
  );
  const tailUserEvent = tail?.kind === "message" && tail.event.kind === "user" ? tail.event : undefined;
  const tailAssistantEvent =
    status !== "working" && tail?.kind === "message" && tail.event.kind === "assistant" ? tail.event : undefined;
  const turns = useMemo(() => {
    let next: ChatTurnNode[] | undefined;
    if (tailUserEvent && !tailUserEvent.approvalReceipt) {
      const added = deriveChatTurns([tailUserEvent], eventToRowKey)[0];
      if (added) {
        next = [...historyTurns, { ...added, ordinal: historyTurns.length + 1 }];
      }
    } else if (
      tailAssistantEvent &&
      !tailAssistantEvent.approvalReceipt &&
      tailAssistantEvent.text.trim() &&
      historyTurns.length > 0
    ) {
      const last = historyTurns[historyTurns.length - 1]!;
      if (!tailAssistantEvent.turnId || !last.turnId || tailAssistantEvent.turnId === last.turnId) {
        const stubUser: ChatEvent = { id: last.userEventId, kind: "user", text: "x", turnId: last.turnId };
        const summaryMap = new Map([[last.userEventId, last.anchorRowKey]]);
        const tailSummary = deriveChatTurns([stubUser, tailAssistantEvent], summaryMap)[0]?.assistantSummary;
        if (tailSummary && tailSummary !== last.assistantSummary) {
          next = [...historyTurns.slice(0, -1), { ...last, assistantSummary: tailSummary }];
        }
      }
    }
    if (snapshot?.status === "working" || snapshot?.status === "waiting") {
      const list = next ?? historyTurns;
      const activeId = snapshot.activeTurn?.userEventId;
      const activeIdx =
        activeId === undefined ? list.length - 1 : list.findIndex((turn) => turn.userEventId === activeId);
      if (activeIdx >= 0 && list[activeIdx]!.state !== "pending" && list[activeIdx]!.state !== snapshot.status) {
        const target = list[activeIdx]!;
        next = list.slice();
        next[activeIdx] = { ...target, state: snapshot.status };
      }
    }
    return next ?? historyTurns;
  }, [
    historyTurns,
    tailUserEvent,
    tailAssistantEvent,
    eventToRowKey,
    snapshot?.activeTurn?.userEventId,
    snapshot?.status,
  ]);
  const disclosureMap = useMemo(() => getDisclosureStore(feed), [feed, feed.draftKey]);
  const [disclosureVersion, setDisclosureVersion] = useState(0);
  const getRowDisclosure = useCallback(
    (key: string): boolean | undefined => disclosureMap.get(key),
    [disclosureMap, disclosureVersion],
  );
  const disclosureAnchor = useRef<{ key: string; offset: number } | null>(null);
  const setRowDisclosure = useCallback(
    (key: string, open: boolean): void => {
      setDisclosureEntry(disclosureMap, key, open);
      setDisclosureVersion((v) => v + 1);
    },
    [disclosureMap],
  );
  const [reconnecting, setReconnecting] = useState(false);
  const [reconnectError, setReconnectError] = useState("");
  const handleReconnect = useCallback(async (): Promise<void> => {
    if (!feed.reconnect || reconnecting) return;
    setReconnecting(true);
    setReconnectError("");
    try {
      await feed.reconnect();
    } catch (reason) {
      setReconnectError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setReconnecting(false);
    }
  }, [feed, reconnecting]);
  const [firstKey, setFirstKey] = useState<string>();
  const historyIndex = useMemo(
    () => (firstKey && firstKey !== TOP ? history.findIndex((row) => rowKey(row) === firstKey) : -1),
    [firstKey, history],
  );
  const found = historyIndex < 0 && firstKey && tail && firstKey === rowKey(tail) ? history.length : historyIndex;
  const rowCount = history.length + (tail ? 1 : 0);
  const firstIndex = firstKey === TOP ? 0 : found >= 0 ? found : Math.max(0, rowCount - PAGE_ROWS);
  const firstShown = (history[firstIndex] ?? tail) ? rowKey((history[firstIndex] ?? tail)!) : undefined;
  const visibleRows = useMemo(() => rows.slice(firstIndex), [rows, firstIndex]);
  const visibleRowKeys = useMemo(() => visibleRows.map((row) => rowKey(row)), [visibleRows]);

  const latestTurnIndex = useMemo(() => latestTurnStartIndex(visibleRows), [visibleRows]);
  const latestTurnKey = latestTurnIndex >= 0 ? visibleRowKeys[latestTurnIndex] : undefined;

  // Sticky to the bottom: new rows keep it there unless the reader scrolled up.
  const scroller = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const [viewportHeight, setViewportHeight] = useState(0);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!visible || !element) return;
    const measure = () => {
      const height = element.clientHeight;
      if (height > 0) {
        element.style.setProperty("--chat-viewport-h", `${height}px`);
        setViewportHeight(height);
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [visible]);
  const tailReservePx = latestTurnKey && viewportHeight > 0 ? Math.max(0, Math.round(viewportHeight * 0.75 - 50)) : 0;
  const stuck = useRef(true);
  const scrollPlacesRef = useRef(new Map<string | ChatFeed, { following: boolean; scrollTop: number }>());
  const scrollMetaRef = useRef({
    lastTop: 0,
    lastHeight: 0,
    lastView: 0,
    touchY: undefined as number | undefined,
    selectionFrozen: false,
  });
  const pendingGlideRef = useRef<{ armed: boolean; prevTurnKey?: string; prevScrollTop: number }>({
    armed: false,
    prevScrollTop: 0,
  });
  const glideAnimationRef = useRef<Animation | null>(null);
  const cancelGlide = useCallback(() => {
    pendingGlideRef.current.armed = false;
    glideAnimationRef.current?.cancel();
    glideAnimationRef.current = null;
  }, []);
  useLayoutEffect(() => cancelGlide, [feed, feed.draftKey, visible, cancelGlide]);
  const programmaticBottomTop = useRef<number | null>(null);
  const autoPinFrameRef = useRef<number | undefined>(undefined);
  const autoPinTokenRef = useRef(0);
  useEffect(
    () => () => {
      if (autoPinFrameRef.current !== undefined && typeof window !== "undefined") {
        window.cancelAnimationFrame?.(autoPinFrameRef.current);
        autoPinFrameRef.current = undefined;
      }
    },
    [],
  );
  const [following, setFollowing] = useState(true);
  const [showLatest, setShowLatest] = useState(false);
  const noteGeometry = useCallback((element: HTMLDivElement, isFollowing: boolean = stuck.current): void => {
    scrollMetaRef.current.lastTop = element.scrollTop;
    scrollMetaRef.current.lastHeight = element.scrollHeight;
    scrollMetaRef.current.lastView = element.clientHeight;
    const gap = Math.max(0, element.scrollHeight - element.clientHeight - element.scrollTop);
    setShowLatest(!isFollowing && gap > SHOW_LATEST_THRESHOLD_PX);
  }, []);
  const releaseFollow = useCallback(
    (element: HTMLDivElement): void => {
      if (!stuck.current || element.scrollHeight <= element.clientHeight + 2) return;
      cancelGlide();
      autoPinTokenRef.current += 1;
      if (autoPinFrameRef.current !== undefined && typeof window !== "undefined") {
        window.cancelAnimationFrame?.(autoPinFrameRef.current);
        autoPinFrameRef.current = undefined;
      }
      delete element.dataset.eloAutoPin;
      stuck.current = false;
      programmaticBottomTop.current = null;
      element.style.overflowAnchor = "auto";
      setFollowing(false);
      noteGeometry(element, false);
    },
    [cancelGlide, noteGeometry],
  );
  const [earlier, setEarlier] = useState<{ loading: boolean; error?: string }>({ loading: false });
  const [anchor, setAnchor] = useState<{ key: string; offset: number }>();
  const [pendingJumpId, setPendingJumpId] = useState<string | null>(null);
  const {
    window: virtualWindow,
    rowGap,
    onScrollMetrics,
    rowIndexByKey,
    findIndexAtOffset,
  } = useVirtualRows(visibleRowKeys, scroller, column, {
    visible,
    layoutSignature: JSON.stringify([appearance, language]),
    pinTail: following,
    tailReservePx,
    latestTurnKey,
    latestTurnStartIndex: latestTurnIndex >= 0 ? latestTurnIndex : undefined,
    resetKey: feed.draftKey,
    targetKey: pendingJumpId ?? (anchor?.key !== firstShown ? anchor?.key : undefined),
  });
  const renderedRows = useMemo(
    () =>
      virtualWindow.virtualized ? visibleRows.slice(virtualWindow.startIndex, virtualWindow.endIndex) : visibleRows,
    [visibleRows, virtualWindow.virtualized, virtualWindow.startIndex, virtualWindow.endIndex],
  );
  const latestTurnSplit =
    latestTurnIndex >= 0 && virtualWindow.endIndex === visibleRows.length && latestTurnIndex >= virtualWindow.startIndex
      ? latestTurnIndex - virtualWindow.startIndex
      : -1;
  const renderedTurnGroups = useMemo(
    () => buildRenderedTurnGroups(renderedRows, latestTurnSplit),
    [renderedRows, latestTurnSplit],
  );
  // Single scrollTop write path for all automatic scroll adjustments (A11–A13).
  const writeScrollTop = useCallback(
    (element: HTMLDivElement, top: number, notifyMetrics = true): number => {
      element.scrollTop = top;
      const after = element.scrollTop;
      noteGeometry(element, stuck.current);
      if (notifyMetrics && element.clientHeight > 0) onScrollMetrics(after, element.clientHeight);
      return after;
    },
    [noteGeometry, onScrollMetrics],
  );
  const revealElement = useCallback(
    (target: HTMLElement, options?: ScrollIntoViewOptions): void => {
      target.scrollIntoView?.(options);
      const element = scroller.current;
      if (element) noteGeometry(element, stuck.current);
    },
    [noteGeometry],
  );
  const toggleDisclosure = useCallback(
    (key: string, open: boolean): void => {
      const element = scroller.current;
      if (element && !stuck.current) {
        const top = element.getBoundingClientRect().top;
        const first = [...element.querySelectorAll<HTMLElement>("[data-row]")].find(
          (node) => node.getBoundingClientRect().bottom > top,
        );
        if (first?.dataset.row) {
          disclosureAnchor.current = { key: first.dataset.row, offset: first.getBoundingClientRect().top - top };
        }
      }
      setRowDisclosure(key, open);
    },
    [setRowDisclosure],
  );
  useLayoutEffect(() => {
    const saved = disclosureAnchor.current;
    disclosureAnchor.current = null;
    const element = scroller.current;
    if (!saved || !element || stuck.current) return;
    const node = [...element.querySelectorAll<HTMLElement>("[data-row]")].find(
      (candidate) => candidate.dataset.row === saved.key,
    );
    if (node) {
      writeScrollTop(
        element,
        element.scrollTop + node.getBoundingClientRect().top - element.getBoundingClientRect().top - saved.offset,
      );
    }
  }, [disclosureVersion, writeScrollTop]);
  const rowTop = (key: string): number | undefined => {
    const element = [...(scroller.current?.querySelectorAll<HTMLElement>("[data-row]") ?? [])].find(
      (candidate) => candidate.dataset.row === key,
    );
    return element ? element.offsetTop : undefined;
  };
  const pinToBottom = useCallback(
    (element: HTMLDivElement | null): void => {
      if (!element) return;
      if (hasSelectionInside(element)) {
        noteGeometry(element, stuck.current);
        return;
      }
      const before = element.scrollTop;
      const token = ++autoPinTokenRef.current;
      element.dataset.eloAutoPin = "true";
      const after = writeScrollTop(element, element.scrollHeight);
      if (after !== before) programmaticBottomTop.current = after;
      const clearPin = (): void => {
        if (autoPinTokenRef.current === token) delete element.dataset.eloAutoPin;
      };
      if (autoPinFrameRef.current !== undefined && typeof window !== "undefined") {
        window.cancelAnimationFrame?.(autoPinFrameRef.current);
        autoPinFrameRef.current = undefined;
      }
      if (after !== before && typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        autoPinFrameRef.current = window.requestAnimationFrame(() => {
          autoPinFrameRef.current = undefined;
          clearPin();
        });
      } else {
        queueMicrotask(clearPin);
      }
    },
    [noteGeometry, writeScrollTop],
  );
  const toBottom = useCallback((): void => {
    pinToBottom(scroller.current);
  }, [pinToBottom]);
  // The feed can publish the user row before the send acknowledgement.
  const turnOrigin = useRef<{ key?: string; scrollTop: number }>({ scrollTop: 0 });
  const [sentVersion, setSentVersion] = useState(0);
  const previousFeed = useRef(feed);
  const previousVisibleRef = useRef(visible);
  const sessionPlaceKey = feed.draftKey ?? feed;
  const previousPlaceKeyRef = useRef<string | ChatFeed>(sessionPlaceKey);
  useLayoutEffect(() => {
    const element = scroller.current;
    const feedChanged = previousFeed.current !== feed;
    const wasVisible = previousVisibleRef.current;
    if (feedChanged) {
      scrollPlacesRef.current.set(previousPlaceKeyRef.current, {
        following: stuck.current,
        scrollTop:
          wasVisible && element && element.clientHeight > 0 ? element.scrollTop : scrollMetaRef.current.lastTop,
      });
      previousFeed.current = feed;
      previousPlaceKeyRef.current = sessionPlaceKey;
      previousVisibleRef.current = visible;
      cancelGlide();
      programmaticBottomTop.current = null;
      const saved = scrollPlacesRef.current.get(sessionPlaceKey);
      const nextFollowing = saved?.following ?? true;
      stuck.current = nextFollowing;
      setFollowing(nextFollowing);
      setShowLatest(false);
      setFirstKey(undefined);
      setAnchor(undefined);
      if (element) {
        element.style.overflowAnchor = nextFollowing ? "none" : "auto";
        if (visible && !nextFollowing && saved && element.clientHeight > 0) {
          const maxTop = Math.max(0, element.scrollHeight - element.clientHeight);
          writeScrollTop(element, Math.min(maxTop, saved.scrollTop));
        }
      }
      if (visible) {
        const next = feed.getSnapshot?.();
        if (next) setSnapshot(next);
      }
      return;
    }
    previousPlaceKeyRef.current = sessionPlaceKey;
    if (wasVisible && !visible) {
      scrollPlacesRef.current.set(sessionPlaceKey, {
        following: stuck.current,
        scrollTop: scrollMetaRef.current.lastTop,
      });
    } else if (!wasVisible && visible) {
      cancelGlide();
      const saved = scrollPlacesRef.current.get(sessionPlaceKey);
      if (element && saved) {
        stuck.current = saved.following;
        setFollowing(saved.following);
        element.style.overflowAnchor = saved.following ? "none" : "auto";
        if (saved.following) {
          setShowLatest(false);
          if (element.clientHeight > 0) pinToBottom(element);
        } else if (element.clientHeight > 0) {
          const maxTop = Math.max(0, element.scrollHeight - element.clientHeight);
          writeScrollTop(element, Math.min(maxTop, saved.scrollTop));
        }
      }
    }
    previousVisibleRef.current = visible;
  }, [feed, sessionPlaceKey, visible, cancelGlide, pinToBottom, writeScrollTop]);
  useLayoutEffect(() => {
    if (!visible) return;
    const element = scroller.current;
    if (!element) return;
    if (anchor) {
      if (firstShown !== anchor.key) {
        // Rows came in above: the row the reader saw stays where it was.
        const top = rowTop(anchor.key);
        if (top !== undefined) {
          programmaticBottomTop.current = null;
          writeScrollTop(element, top - anchor.offset);
        }
        setAnchor(undefined);
        return;
      }
      // Still loading: hold still. Loaded and nothing came: let go, without moving.
      if (earlier.loading) return;
      setAnchor(undefined);
    }
    if (turnOrigin.current.key !== latestTurnKey) {
      turnOrigin.current = { key: latestTurnKey, scrollTop: element.scrollTop };
    }
    if (!stuck.current) {
      noteGeometry(element, false);
      return;
    }
    pinToBottom(element);
    const pending = pendingGlideRef.current;
    if (!pending.armed || !latestTurnKey || latestTurnKey === pending.prevTurnKey) return;
    const { prevScrollTop } = pending;
    pending.armed = false;
    const delta = element.scrollTop - prevScrollTop;
    const reduced = prefersReducedMotion();
    const content = column.current;
    if (reduced || delta <= 4 || hasSelectionInside(element) || typeof content?.animate !== "function") return;
    glideAnimationRef.current?.cancel();
    const shift = Math.min(delta, element.clientHeight || delta);
    const anim = content.animate([{ transform: `translateY(${shift}px)` }, { transform: "translateY(0)" }], {
      duration: 400,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
    });
    glideAnimationRef.current = anim;
    const clear = () => {
      if (glideAnimationRef.current === anim) glideAnimationRef.current = null;
    };
    anim.onfinish = clear;
    anim.oncancel = clear;
  }, [
    visible,
    visibleRows,
    latestTurnKey,
    sentVersion,
    viewportHeight,
    firstShown,
    snapshot?.prompt?.id,
    snapshot?.status,
    anchor,
    earlier.loading,
    virtualWindow.virtualized,
    virtualWindow.startIndex,
    virtualWindow.endIndex,
    virtualWindow.topSpacerPx,
    virtualWindow.bottomSpacerPx,
    noteGeometry,
    pinToBottom,
    writeScrollTop,
  ]);
  useEffect(() => {
    // The message box growing, an image loading: stay at the bottom if that is where the reader was.
    const element = scroller.current,
      content = column.current;
    if (!visible || !element || !content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (stuck.current && !anchor) pinToBottom(element);
      else noteGeometry(element, stuck.current);
    });
    observer.observe(content);
    observer.observe(element);
    return () => observer.disconnect();
  }, [visible, anchor, noteGeometry, pinToBottom]);
  useEffect(() => {
    if (!visible) return;
    const onSelectionChange = (): void => {
      const element = scroller.current;
      if (!element) return;
      if (hasSelectionInside(element)) {
        scrollMetaRef.current.selectionFrozen = true;
        cancelGlide();
      } else if (scrollMetaRef.current.selectionFrozen) {
        scrollMetaRef.current.selectionFrozen = false;
        if (stuck.current && !anchor) pinToBottom(element);
      }
    };
    const onWake = (): void => {
      const element = scroller.current;
      if (!element || document.visibilityState === "hidden") return;
      if (stuck.current && !anchor) pinToBottom(element);
    };
    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("visibilitychange", onWake);
    window.addEventListener("focus", onWake);
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("visibilitychange", onWake);
      window.removeEventListener("focus", onWake);
    };
  }, [visible, anchor, cancelGlide, pinToBottom]);

  const showEarlier = async (): Promise<void> => {
    const first = firstShown;
    const element = scroller.current;
    const top = first ? rowTop(first) : undefined;
    if (first && element && top !== undefined) {
      cancelGlide();
      stuck.current = false;
      element.style.overflowAnchor = "auto";
      setFollowing(false);
      noteGeometry(element, false);
      setAnchor({ key: first, offset: top - element.scrollTop });
    }
    if (firstIndex > 0) {
      setFirstKey(rowKey(history[Math.max(0, firstIndex - PAGE_ROWS)]!));
      return;
    }
    setFirstKey(TOP);
    setEarlier({ loading: true });
    try {
      await feed.loadEarlier();
      setEarlier({ loading: false });
    } catch (error) {
      setEarlier({ loading: false, error: error instanceof Error ? error.message : String(error) });
    }
  };

  const textarea = useRef<HTMLTextAreaElement>(null);
  const interactionRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (visible && takeFocus) textarea.current?.focus({ preventScroll: true });
  }, [visible, takeFocus]);

  const revealedPrompt = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (
      !visible ||
      !snapshot?.prompt ||
      revealPromptRequest === undefined ||
      revealedPrompt.current === revealPromptRequest
    )
      return;
    const prompt = interactionRef.current ?? scroller.current?.querySelector<HTMLElement>(".chat-prompt");
    if (prompt) {
      revealedPrompt.current = revealPromptRequest;
      revealElement(prompt, { block: "nearest" });
      prompt.focus({ preventScroll: true });
      onPromptRevealed?.(revealPromptRequest);
    }
  }, [visible, snapshot?.prompt?.id, revealPromptRequest, onPromptRevealed, revealElement]);

  const handleEditFromHere = useCallback(
    async (event: ChatEvent, outcome?: RewindOutcome): Promise<void> => {
      if (outcome?.rewindConversation && feed.rewind) {
        await feed.rewind(event.id);
      }
      chatDraft(feed).setText(event.text);
      textarea.current?.focus({ preventScroll: true });
    },
    [feed],
  );

  const handleForkFromMessage = useCallback(
    (event: ChatEvent): void | Promise<void> => {
      return onForkSideChat?.({ upToEventId: event.id });
    },
    [onForkSideChat],
  );

  const parentDraftKey = getSideChatParentDraftKey(feed.draftKey);
  const handleInsertToParentDraft = useMemo(
    () => (parentDraftKey ? (event: ChatEvent) => appendChatDraftText(parentDraftKey, event.text) : undefined),
    [parentDraftKey],
  );

  const [citations, setCitationsState] = useState<ChatCitation[]>(() => readDraftCitations(feed));
  useEffect(() => {
    setCitationsState(readDraftCitations(feed));
  }, [feed, feed.draftKey]);

  const setCitations = useCallback(
    (next: ChatCitation[] | ((current: ChatCitation[]) => ChatCitation[])): void => {
      setCitationsState((current) => {
        const resolved = typeof next === "function" ? next(current) : next;
        writeDraftCitations(feed, resolved);
        return resolved;
      });
    },
    [feed],
  );

  const handleAddCitation = useCallback(
    (citation: ChatCitation): void => {
      setCitations((current) => [...current, citation]);
      textarea.current?.focus({ preventScroll: true });
    },
    [setCitations],
  );

  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flashAnimationRef = useRef<Animation | null>(null);
  useEffect(
    () => () => {
      if (flashTimer.current !== undefined) clearTimeout(flashTimer.current);
      flashAnimationRef.current?.cancel();
      flashAnimationRef.current = null;
    },
    [],
  );

  const pendingItem = useRef<string | undefined>(undefined);
  const pendingJumpStyle = useRef<{ block: ScrollLogicalPosition; flash: boolean }>({ block: "center", flash: true });
  const focusMessageElement = useCallback(
    (
      messageId: string,
      behavior: ScrollBehavior = "smooth",
      options?: { block?: ScrollLogicalPosition; flash?: boolean },
    ): boolean => {
      const item = pendingItem.current;
      const target = [
        ...(scroller.current?.querySelectorAll<HTMLElement>(item ? "[data-run-item]" : "[data-row]") ?? []),
      ].find((candidate) => (item ? candidate.dataset.runItem === item : candidate.dataset.row === messageId));
      if (!target) return false;
      stuck.current = false;
      if (scroller.current) scroller.current.style.overflowAnchor = "auto";
      setFollowing(false);
      const reduced = prefersReducedMotion();
      revealElement(target, { behavior: reduced ? "instant" : behavior, block: options?.block ?? "center" });
      if (options?.flash !== false) {
        flashAnimationRef.current?.cancel();
        flashAnimationRef.current = null;
        if (!reduced && typeof target.animate === "function") {
          const anim = target.animate(
            [
              {
                backgroundColor: "color-mix(in srgb, var(--uk-primary, var(--mac-blue)) 24%, transparent)",
                boxShadow: "0 0 0 2px color-mix(in srgb, var(--uk-primary, var(--mac-blue)) 35%, transparent)",
              },
              {
                backgroundColor: "transparent",
                boxShadow: "0 0 0 0 transparent",
              },
            ],
            { duration: 1200, easing: "ease" },
          );
          flashAnimationRef.current = anim;
          const clearAnim = () => {
            if (flashAnimationRef.current === anim) flashAnimationRef.current = null;
          };
          anim.onfinish = clearAnim;
          anim.oncancel = clearAnim;
        }
        target.classList.add("chat-row--citation-flash");
        if (flashTimer.current !== undefined) clearTimeout(flashTimer.current);
        flashTimer.current = setTimeout(() => {
          target.classList.remove("chat-row--citation-flash");
        }, 1200);
      }
      return true;
    },
    [revealElement],
  );

  const handleJumpToMessage = useCallback(
    (messageId: string, options?: { block?: ScrollLogicalPosition; flash?: boolean }): void => {
      const targetRowKey = eventToRowKey.get(messageId) ?? messageId;
      const index = rows.findIndex((row) => rowKey(row) === targetRowKey);
      if (index < 0) return;
      cancelGlide();
      const style = { block: options?.block ?? "center", flash: options?.flash ?? true };
      pendingJumpStyle.current = style;
      const row = rows[index];
      if (row?.kind === "process") {
        const item = row.items.find(
          (entry) =>
            entry.event.id === messageId ||
            (entry.kind === "tool" && (entry.result?.id === messageId || entry.receiptId === messageId)),
        );
        setRowDisclosure(row.id, true);
        if (item) {
          pendingItem.current = item.event.id;
          setRowDisclosure(item.event.id, true);
          setRowDisclosure(row.id + ":earlier", true);
        }
      } else if (focusMessageElement(targetRowKey, prefersReducedMotion() ? "instant" : "smooth", style)) {
        return;
      }
      if (index < firstIndex) setFirstKey(targetRowKey);
      stuck.current = false;
      if (scroller.current) scroller.current.style.overflowAnchor = "auto";
      setFollowing(false);
      setAnchor(undefined);
      setPendingJumpId(targetRowKey);
    },
    [cancelGlide, eventToRowKey, setRowDisclosure, focusMessageElement, rows, firstIndex],
  );

  const handleJumpToTurn = useCallback(
    (turn: ChatTurnNode): void => {
      handleJumpToMessage(turn.userEventId, { block: "start", flash: false });
    },
    [handleJumpToMessage],
  );

  const handleProceedArtifact = useCallback(
    async (artifact: ChatArtifact): Promise<void> => {
      const text =
        language === "zh-CN" ? `请继续执行方案「${artifact.title}」。` : `Please proceed with "${artifact.title}".`;
      await feed.send(text);
    },
    [feed, language],
  );

  const handleSubmitArtifactFeedback = useCallback(
    async (_artifact: ChatArtifact, formattedFeedback: string): Promise<void> => {
      await feed.send(formattedFeedback);
    },
    [feed],
  );

  const handleAnswerPrompt = useCallback(
    (
      promptId: string,
      optionIds: readonly string[],
      text?: string,
      structured?: ChatInteractionAnswer,
    ): Promise<void> => {
      if (snapshot?.prompt?.interaction && structured !== undefined) {
        return feed.answer(promptId, optionIds, text, structured);
      }
      if (text !== undefined) return feed.answer(promptId, optionIds, text);
      return feed.answer(promptId, optionIds);
    },
    [feed, snapshot?.prompt?.interaction],
  );

  useLayoutEffect(() => {
    if (!visible || !pendingJumpId) return;
    // Do not animate through unmounted rows. Keep the new window after the jump.
    const element = scroller.current;
    if (element && focusMessageElement(pendingJumpId, "instant", pendingJumpStyle.current)) {
      onScrollMetrics(element.scrollTop, element.clientHeight);
    }
    pendingItem.current = undefined;
    setPendingJumpId(null);
  }, [visible, pendingJumpId, focusMessageElement, onScrollMetrics]);

  const [headerBusy, setHeaderBusy] = useState(false);
  const runHeaderAction = useCallback(async (action: () => void | Promise<void>): Promise<void> => {
    setHeaderBusy(true);
    try {
      await action();
    } finally {
      setHeaderBusy(false);
    }
  }, []);

  const effectiveThreadId = threadId ?? feed.draftKey;
  const draftStore = useMemo(() => chatDraft(feed), [feed]);
  const currentDraftText = useSyncExternalStore(draftStore.subscribe, draftStore.getSnapshot).text;

  const [removedQueueUndo, setRemovedQueueUndo] = useState<{ item: QueuedChatMessage; index: number } | null>(null);
  const [undoingQueue, setUndoingQueue] = useState(false);
  const removedQueueUndoTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingQueueRestoreRef = useRef<{
    text: string;
    targetIndex: number;
    previousIds: ReadonlySet<string>;
    expiresAt: number;
  } | null>(null);
  const clearRemovedQueueUndo = useCallback((): void => {
    if (removedQueueUndoTimerRef.current !== undefined) {
      clearTimeout(removedQueueUndoTimerRef.current);
      removedQueueUndoTimerRef.current = undefined;
    }
    setRemovedQueueUndo(null);
  }, []);
  useEffect(
    () => () => {
      if (removedQueueUndoTimerRef.current !== undefined) {
        clearTimeout(removedQueueUndoTimerRef.current);
        removedQueueUndoTimerRef.current = undefined;
      }
    },
    [],
  );
  useEffect(() => {
    clearRemovedQueueUndo();
    pendingQueueRestoreRef.current = null;
  }, [feed, clearRemovedQueueUndo]);

  const restoreRemovedItemToDraft = useCallback(
    (text: string): void => {
      const current = draftStore.getSnapshot().text;
      if (!current.trim()) {
        draftStore.setText(text);
      } else {
        draftStore.setText(`${current}\n${text}`);
      }
      textarea.current?.focus({ preventScroll: true });
    },
    [draftStore],
  );

  const handleRemoveQueueItem = useCallback(
    async (id: string): Promise<void> => {
      if (!feed.queueRemove) return;
      const currentQueue = snapshot?.queuedMessages ?? [];
      const removedIndex = currentQueue.findIndex((entry) => entry.id === id);
      const removedItem = removedIndex >= 0 ? currentQueue[removedIndex] : undefined;
      await feed.queueRemove(id);
      if (removedItem && removedItem.text.trim().length > 0) {
        if (removedQueueUndoTimerRef.current !== undefined) {
          clearTimeout(removedQueueUndoTimerRef.current);
        }
        setRemovedQueueUndo({ item: removedItem, index: removedIndex });
        removedQueueUndoTimerRef.current = setTimeout(() => {
          removedQueueUndoTimerRef.current = undefined;
          setRemovedQueueUndo(null);
        }, QUEUE_UNDO_TIMEOUT_MS);
      }
    },
    [feed, snapshot?.queuedMessages],
  );

  const handleUndoRemovedQueueItem = useCallback(async (): Promise<void> => {
    const entry = removedQueueUndo;
    if (!entry || undoingQueue) return;
    clearRemovedQueueUndo();
    const { item, index } = entry;
    const canRequeueLive =
      (status === "working" || status === "waiting") &&
      !snapshot?.cannotSend &&
      item.imageCount === 0 &&
      item.text.trim().length > 0;
    if (!canRequeueLive) {
      restoreRemovedItemToDraft(item.text);
      return;
    }
    setUndoingQueue(true);
    const currentQueue = snapshot?.queuedMessages ?? [];
    const previousIds = new Set(currentQueue.map((candidate) => candidate.id));
    if (feed.queueReorder && index >= 0 && index < currentQueue.length) {
      pendingQueueRestoreRef.current = {
        text: item.text,
        targetIndex: index,
        previousIds,
        expiresAt: Date.now() + QUEUE_UNDO_TIMEOUT_MS,
      };
    }
    try {
      await feed.send(item.text, [], {
        mode: "queue",
        ...(item.target ? { target: item.target } : {}),
      });
    } catch {
      pendingQueueRestoreRef.current = null;
      restoreRemovedItemToDraft(item.text);
    } finally {
      setUndoingQueue(false);
    }
  }, [
    clearRemovedQueueUndo,
    feed,
    removedQueueUndo,
    restoreRemovedItemToDraft,
    snapshot?.cannotSend,
    snapshot?.queuedMessages,
    status,
    undoingQueue,
  ]);

  useEffect(() => {
    const pending = pendingQueueRestoreRef.current;
    if (!pending || !feed.queueReorder) return;
    if (Date.now() > pending.expiresAt) {
      pendingQueueRestoreRef.current = null;
      return;
    }
    const list = snapshot?.queuedMessages;
    if (!list?.length) return;
    const insertedIndex = list.findIndex((entry) => !pending.previousIds.has(entry.id) && entry.text === pending.text);
    if (insertedIndex < 0) return;
    pendingQueueRestoreRef.current = null;
    const clampedTarget = Math.max(0, Math.min(pending.targetIndex, list.length - 1));
    if (insertedIndex !== clampedTarget) {
      void feed.queueReorder(list[insertedIndex]!.id, clampedTarget).catch(() => undefined);
    }
  }, [feed, snapshot?.queuedMessages]);

  const [guestShareOpen, setGuestShareOpen] = useState(false);
  const handledShareRequest = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!visible) setGuestShareOpen(false);
  }, [visible]);
  useEffect(() => {
    if (!visible || openShareRequest === undefined || handledShareRequest.current === openShareRequest) return;
    handledShareRequest.current = openShareRequest;
    setGuestShareOpen(true);
    onShareOpened?.(openShareRequest);
  }, [visible, openShareRequest, onShareOpened]);

  const [internalPendingGuestMessages, setInternalPendingGuestMessages] = useState<PendingGuestMessage[]>([]);
  const activePendingGuestMessages = pendingGuestMessages ?? internalPendingGuestMessages;

  const [promptLinkDraft, setPromptLinkDraft] = useState<PromptLinkDraft | null>(() => {
    if (initialPromptLink) {
      return typeof initialPromptLink === "string"
        ? parseIncomingPromptLinkValue(initialPromptLink)
        : initialPromptLink;
    }
    if (typeof window !== "undefined") {
      return extractIncomingPromptLinkFromLocation(window.location.search, window.location.hash);
    }
    return null;
  });

  useEffect(() => {
    if (initialPromptLink === undefined) return;
    if (initialPromptLink === null) {
      setPromptLinkDraft(null);
      return;
    }
    setPromptLinkDraft(
      typeof initialPromptLink === "string" ? parseIncomingPromptLinkValue(initialPromptLink) : initialPromptLink,
    );
  }, [initialPromptLink]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handlePromptLinkEvent = (event: Event) => {
      const detail = (event as CustomEvent<string | { url?: string } | PromptLinkDraft>).detail;
      if (typeof detail === "string") {
        const parsed = parseIncomingPromptLinkValue(detail);
        if (parsed) setPromptLinkDraft(parsed);
      } else if (detail && typeof detail === "object") {
        if ("url" in detail && typeof detail.url === "string") {
          const parsed = parseIncomingPromptLinkValue(detail.url);
          if (parsed) setPromptLinkDraft(parsed);
        } else if ("kind" in detail && (detail.kind === "new" || detail.kind === "thread")) {
          setPromptLinkDraft(detail);
        }
      }
    };
    window.addEventListener("elo:prompt-link", handlePromptLinkEvent);
    return () => window.removeEventListener("elo:prompt-link", handlePromptLinkEvent);
  }, []);

  const handleUsePromptLinkDraft = useCallback(
    (draft: PromptLinkDraft): void => {
      const nextText = draft.prompt ?? (draft.pr ? draft.pr : "");
      draftStore.setText(nextText);
      setPromptLinkDraft(null);
      textarea.current?.focus({ preventScroll: true });
    },
    [draftStore],
  );

  const handleApproveGuest = useCallback(
    async (message: PendingGuestMessage): Promise<void> => {
      setInternalPendingGuestMessages((prev) => prev.filter((item) => item.id !== message.id));
      if (onApproveGuestMessage) {
        await onApproveGuestMessage(message);
      } else if (message.text.trim()) {
        await feed.send(message.text, []);
      }
    },
    [feed, onApproveGuestMessage],
  );

  const handleDismissGuest = useCallback(
    async (message: PendingGuestMessage): Promise<void> => {
      setInternalPendingGuestMessages((prev) => prev.filter((item) => item.id !== message.id));
      await onDismissGuestMessage?.(message);
    },
    [onDismissGuestMessage],
  );

  const resolvedMcpAppHandlers = useMemo<McpAppChatHandlers>(() => {
    const getInvoke = (): (<T = unknown>(channel: string, payload?: unknown) => Promise<T>) | undefined => {
      if (typeof window === "undefined") return undefined;
      if (typeof window.moshi?.invoke === "function") {
        return (channel, payload) => window.moshi.invoke(channel, payload);
      }
      const electronApi = (
        window as unknown as {
          electronAPI?: { invoke?: <T = unknown>(channel: string, payload?: unknown) => Promise<T> };
        }
      ).electronAPI;
      if (typeof electronApi?.invoke === "function") {
        return (channel, payload) => electronApi.invoke!(channel, payload);
      }
      return undefined;
    };

    return {
      onCallTool:
        mcpAppHandlers?.onCallTool ??
        (async (request) => {
          const invoker = getInvoke();
          if (!invoker) throw new Error("MCP tool bridge unavailable");
          return invoker("mcp:call-tool", request);
        }),
      onPostMessage:
        mcpAppHandlers?.onPostMessage ??
        (async (text) => {
          if (text.trim()) {
            await feed.send(text, []);
          }
        }),
      onOpenLink:
        mcpAppHandlers?.onOpenLink ??
        (async (url) => {
          const invoker = getInvoke();
          if (!invoker) throw new Error("Link handler unavailable");
          return invoker(ipcChannels.externalOpen, { url });
        }),
      onFetchHtml:
        mcpAppHandlers?.onFetchHtml ??
        (async (descriptor) => {
          const invoker = getInvoke();
          if (!invoker) throw new Error("MCP resource bridge unavailable");
          const html = await invoker<string>("mcp:read-resource", {
            serverName: descriptor.serverName,
            uri: descriptor.resourceUri,
          });
          return typeof html === "string" ? html : "";
        }),
    };
  }, [feed, mcpAppHandlers]);

  const [findOpen, setFindOpen] = useState(false);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const chatDragDepthRef = useRef(0);
  const dropFilesRef = useRef<((files: readonly File[]) => void) | null>(null);
  useEffect(() => {
    if (!visible) {
      setFindOpen(false);
      chatDragDepthRef.current = 0;
      setIsDraggingFiles(false);
    }
  }, [visible]);
  useEffect(() => {
    if (!visible || !acceptGlobalSnapshots || typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f") {
        event.preventDefault();
        setFindOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [visible, acceptGlobalSnapshots]);

  const hasHeader = showHeader;
  const agent = agentLabel(snapshot?.agent ?? "");
  const activeStreamingAssistantId = useMemo(
    () => findActiveStreamingAssistantId(snapshot?.events ?? [], status === "working"),
    [snapshot?.events, status],
  );
  const renderRow = (row: ChatRow) => {
    const key = rowKey(row);
    const isLatestTurnProcess = row.kind === "process" && row.id === latestTurnProcessRowId;
    const inlinePlan =
      row.kind === "process" ? (isLatestTurnProcess ? (activeInlinePlan ?? row.plan) : row.plan) : undefined;
    const inlinePlanActive = Boolean(isLatestTurnProcess && turnActive);
    const inlinePlanWorking = Boolean(isLatestTurnProcess && status === "working");
    return (
      <Row
        key={key}
        row={row}
        inlinePlan={inlinePlan}
        inlinePlanActive={inlinePlanActive}
        inlinePlanWorking={inlinePlanWorking}
        inlinePlanExpanded={inlinePlanActive ? planExpanded : undefined}
        onToggleInlinePlan={inlinePlanActive ? () => handleToggleActivePlan() : undefined}
        isTurnEnd={turnEndRowKeys.has(key)}
        visible={visible}
        t={t}
        language={language}
        cwd={cwd}
        streaming={key === activeStreamingAssistantId}
        stopping={Boolean(stoppingState)}
        disclosureOpen={getRowDisclosure(key)}
        getDisclosure={getRowDisclosure}
        onSetDisclosure={toggleDisclosure}
        onOpenFile={onOpenFile}
        onEditFromHere={handleEditFromHere}
        canRewindConversation={typeof feed.rewind === "function" && status !== "working" && status !== "waiting"}
        onForkFromHere={onForkSideChat ? handleForkFromMessage : undefined}
        onInsertToParentDraft={handleInsertToParentDraft}
        fetchCheckpointDiff={fetchCheckpointDiff}
        restoreCheckpoint={restoreCheckpoint}
        mcpAppHandlers={resolvedMcpAppHandlers}
        canProceedArtifact={!snapshot?.cannotSend && status === "idle"}
        onProceedArtifact={handleProceedArtifact}
        onSubmitArtifactFeedback={handleSubmitArtifactFeedback}
      />
    );
  };
  const earlierAvailable = firstIndex > 0 || Boolean(snapshot?.hasEarlier);
  const handleChatDragEnter = (event: DragEvent<HTMLElement>): void => {
    if (!isNativeOsFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    chatDragDepthRef.current += 1;
    setIsDraggingFiles(true);
  };
  const handleChatDragOver = (event: DragEvent<HTMLElement>): void => {
    if (!isNativeOsFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "copy";
    if (!isDraggingFiles) setIsDraggingFiles(true);
  };
  const handleChatDragLeave = (event: DragEvent<HTMLElement>): void => {
    if (!isDraggingFiles || !isNativeOsFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    chatDragDepthRef.current = Math.max(0, chatDragDepthRef.current - 1);
    if (chatDragDepthRef.current === 0) setIsDraggingFiles(false);
  };
  const handleChatDrop = (event: DragEvent<HTMLElement>): void => {
    if (!isNativeOsFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    chatDragDepthRef.current = 0;
    setIsDraggingFiles(false);
    const files = Array.from(event.dataTransfer.files ?? []);
    if (files.length > 0) dropFilesRef.current?.(files);
  };
  const view = (
    <section
      className={`chat-view${hasHeader ? " chat-view--with-header" : ""}${inspectedRunningItem ? " chat-view--drawer-open" : ""}${virtualWindow.virtualized ? " chat-view--virtual" : ""}`}
      style={appearanceStyle(appearance)}
      data-chat-font={appearance?.terminal ? undefined : chatFontPresetAttr(appearance?.fontFamily)}
      data-matching-terminal={appearance?.terminal ? "true" : undefined}
      aria-label={t.region}
      onDragEnter={handleChatDragEnter}
      onDragOver={handleChatDragOver}
      onDragLeave={handleChatDragLeave}
      onDrop={handleChatDrop}
    >
      <AttachmentDropOverlay
        active={isDraggingFiles}
        language={language}
        isRemoteHost={isRemoteHost}
        hostName={hostName}
      />
      <ChatFindBar
        open={findOpen && visible}
        events={snapshot?.events ?? []}
        navigableEventIds={eventToRowKey}
        language={language}
        onJumpToEvent={handleJumpToMessage}
        onClose={() => {
          setFindOpen(false);
          textarea.current?.focus({ preventScroll: true });
        }}
      />
      {hasHeader ? (
        <header className="chat-view__header">
          {onForkSideChat ? (
            <button
              type="button"
              className="chat-view__header-btn"
              disabled={headerBusy}
              onClick={() => void runHeaderAction(() => onForkSideChat({}))}
            >
              {t.sideChat}
            </button>
          ) : null}
          {onHandoff ? (
            <button
              type="button"
              className="chat-view__header-btn"
              disabled={headerBusy}
              onClick={() => void runHeaderAction(() => onHandoff("chat"))}
            >
              {t.handoff}
            </button>
          ) : null}
          {onContinueInTerminal ? (
            <button
              type="button"
              className="chat-view__header-btn"
              disabled={headerBusy}
              onClick={() => void runHeaderAction(onContinueInTerminal)}
            >
              {t.continueInTerminal}
            </button>
          ) : null}
          {onContinueInChat ? (
            <button
              type="button"
              className="chat-view__header-btn"
              disabled={headerBusy}
              onClick={() => void runHeaderAction(onContinueInChat)}
            >
              {t.continueInChat}
            </button>
          ) : null}
          <CopyPromptLinkButton
            language={language}
            prompt={currentDraftText}
            repo={repo}
            model={snapshot?.model}
            environmentId={environmentId}
            threadId={effectiveThreadId}
          />
          <button
            type="button"
            className="chat-view__header-btn"
            data-testid="chat-share-guest-btn"
            onClick={() => setGuestShareOpen(true)}
          >
            {t.share}
          </button>
        </header>
      ) : null}
      <div
        className="chat-view__scroll"
        data-chat="scroller"
        ref={scroller}
        style={{ overflowAnchor: following ? "none" : "auto" }}
        onPointerDown={(event) => {
          if (event.button !== undefined && event.button !== 0) return;
          const element = event.currentTarget;
          if (!stuck.current || element.scrollHeight <= element.clientHeight + 2) return;
          const target =
            event.target instanceof Element
              ? event.target
              : event.target instanceof Node
                ? event.target.parentElement
                : null;
          if (!target || target === element) return;
          if (target.closest('button, a, summary, input, textarea, [role="button"]')) return;
          if (target.closest(".chat-row")) releaseFollow(element);
        }}
        onWheel={(event) => {
          if (event.deltaY < 0 && event.currentTarget.scrollHeight > event.currentTarget.clientHeight + 2) {
            releaseFollow(event.currentTarget);
          }
        }}
        onTouchStart={(event) => {
          scrollMetaRef.current.touchY = event.touches[0]?.clientY;
        }}
        onTouchMove={(event) => {
          const y = event.touches[0]?.clientY;
          if (scrollMetaRef.current.touchY !== undefined && y !== undefined && y > scrollMetaRef.current.touchY) {
            releaseFollow(event.currentTarget);
          }
          scrollMetaRef.current.touchY = y;
        }}
        onKeyDown={(event) => {
          if (event.key === "PageUp" || event.key === "ArrowUp" || event.key === "Home")
            releaseFollow(event.currentTarget);
        }}
        onScroll={(event) => {
          if (!visible || event.currentTarget.clientHeight <= 0) return;
          const element = event.currentTarget;
          const expectedProgrammatic = programmaticBottomTop.current;
          if (expectedProgrammatic !== null) {
            programmaticBottomTop.current = null;
            if (stuck.current && Math.abs(element.scrollTop - expectedProgrammatic) <= 2) {
              if (element.scrollHeight - element.scrollTop - element.clientHeight >= RE_STICK_THRESHOLD_PX) {
                pinToBottom(element);
              } else {
                noteGeometry(element, true);
                onScrollMetrics(element.scrollTop, element.clientHeight);
              }
              return;
            }
          }
          const { scrollTop, scrollHeight, clientHeight } = element;
          const { lastTop, lastHeight, lastView } = scrollMetaRef.current;
          const gap = Math.max(0, scrollHeight - clientHeight - scrollTop);
          const hadLayout = lastView > 0 && lastHeight > 0;
          const shrunkOrResized = hadLayout && (scrollHeight < lastHeight || clientHeight !== lastView);
          if (stuck.current) {
            if (
              !shrunkOrResized &&
              gap > RE_STICK_THRESHOLD_PX &&
              (!hadLayout || scrollTop < lastTop || (scrollHeight === lastHeight && clientHeight === lastView))
            ) {
              cancelGlide();
              stuck.current = false;
              element.style.overflowAnchor = "auto";
              setFollowing(false);
            }
          } else if (
            gap <= RE_STICK_THRESHOLD_PX &&
            (!hadLayout || (scrollTop > lastTop && scrollHeight === lastHeight && clientHeight === lastView))
          ) {
            stuck.current = true;
            element.style.overflowAnchor = "none";
            setFollowing(true);
          }
          noteGeometry(element, stuck.current);
          onScrollMetrics(scrollTop, clientHeight);
        }}
      >
        <div className="chat-view__column" ref={column}>
          {earlierAvailable ? (
            <div className="chat-view__earlier">
              <button type="button" disabled={earlier.loading} onClick={() => void showEarlier()}>
                {earlier.loading ? t.loadingEarlier : t.earlier}
              </button>
              {earlier.error ? <small role="alert">{earlier.error}</small> : null}
            </div>
          ) : null}
          {rowCount === 0 ? (
            <div className="chat-view__empty">
              <AgentGlyph agent={agentKind(snapshot?.agent ?? "")} size="md" />
              <strong>
                {status === "starting"
                  ? t.starting
                  : status === "unavailable"
                    ? t.unavailable
                    : status === "stopped"
                      ? t.stopped
                      : t.empty}
              </strong>
              <p>{snapshot?.reason ?? (status === "idle" ? t.emptyHint : "")}</p>
              {status === "stopped" && typeof feed.reconnect === "function" ? (
                <button
                  type="button"
                  className="chat-button chat-button--primary"
                  disabled={reconnecting}
                  onClick={() => void handleReconnect()}
                >
                  {reconnecting ? t.reconnecting : t.reconnect}
                </button>
              ) : null}
              {reconnectError ? (
                <p className="chat-prompt__error" role="alert">
                  {reconnectError}
                </p>
              ) : null}
            </div>
          ) : null}
          {virtualWindow.topSpacerPx > 0 ? (
            <div
              className="chat-view__virtual-spacer"
              aria-hidden="true"
              style={{ height: virtualWindow.topSpacerPx, marginBottom: -rowGap }}
            />
          ) : null}
          {renderedTurnGroups.map((group) => {
            if (!group.isTurn) {
              return group.rows.map(renderRow);
            }
            if (group.isLatest) {
              return (
                <div key={group.key} className="chat-turn chat-turn--latest" data-chat="turn" data-latest="">
                  {group.rows.map(renderRow)}
                  {standaloneLatestPlan && activeInlinePlan ? (
                    <div className="chat-inline-plan-standalone">
                      <StepPlanChip
                        plan={activeInlinePlan}
                        language={language}
                        expanded={turnActive ? planExpanded : getRowDisclosure("latest:plan") === true}
                        working={status === "working"}
                        variant="inline"
                        testId={turnActive ? "step-plan-chip" : "inline-step-plan-chip"}
                        onToggle={() => {
                          if (turnActive) handleToggleActivePlan();
                          else toggleDisclosure("latest:plan", getRowDisclosure("latest:plan") !== true);
                        }}
                      />
                      <ChatPlanDock
                        plan={activeInlinePlan}
                        language={language}
                        expanded={turnActive ? planExpanded : getRowDisclosure("latest:plan") === true}
                        working={status === "working"}
                        hideWhenCollapsed
                        variant="inline"
                        testId={turnActive ? "step-plan" : "inline-step-plan"}
                        onExpandedChange={(open) => {
                          if (turnActive) handleToggleActivePlan(open);
                          else toggleDisclosure("latest:plan", open);
                        }}
                      />
                    </div>
                  ) : null}
                  <ChatLiveStatusBar
                    snapshot={snapshot}
                    feed={feed}
                    language={language}
                    visible={visible}
                    hasActiveProcessStatusRole={hasActiveProcessStatusRole}
                    hasTrailingActiveProcessRow={hasTrailingActiveProcessRow}
                    stopping={stoppingState}
                    runningPopoverOpen={runningPopoverOpen}
                    selectedInspectId={inspectedRunningItem?.inspectId}
                    onToggleRunningPopover={() => setRunningPopoverOpen((open) => !open)}
                    onSelectRunningItem={(item) => {
                      setInspectedRunningItem(item);
                      setRunningPopoverOpen(false);
                    }}
                    onCloseRunningPopover={() => setRunningPopoverOpen(false)}
                  />
                </div>
              );
            }
            return (
              <div key={group.key} className="chat-turn" data-chat="turn">
                {group.rows.map(renderRow)}
              </div>
            );
          })}
          {latestTurnSplit < 0 ? (
            <>
              {standaloneLatestPlan && activeInlinePlan ? (
                <div className="chat-inline-plan-standalone">
                  <StepPlanChip
                    plan={activeInlinePlan}
                    language={language}
                    expanded={turnActive ? planExpanded : getRowDisclosure("latest:plan") === true}
                    working={status === "working"}
                    variant="inline"
                    testId={turnActive ? "step-plan-chip" : "inline-step-plan-chip"}
                    onToggle={() => {
                      if (turnActive) handleToggleActivePlan();
                      else toggleDisclosure("latest:plan", getRowDisclosure("latest:plan") !== true);
                    }}
                  />
                  <ChatPlanDock
                    plan={activeInlinePlan}
                    language={language}
                    expanded={turnActive ? planExpanded : getRowDisclosure("latest:plan") === true}
                    working={status === "working"}
                    hideWhenCollapsed
                    variant="inline"
                    testId={turnActive ? "step-plan" : "inline-step-plan"}
                    onExpandedChange={(open) => {
                      if (turnActive) handleToggleActivePlan(open);
                      else toggleDisclosure("latest:plan", open);
                    }}
                  />
                </div>
              ) : null}
              <ChatLiveStatusBar
                snapshot={snapshot}
                feed={feed}
                language={language}
                visible={visible}
                hasActiveProcessStatusRole={hasActiveProcessStatusRole}
                hasTrailingActiveProcessRow={hasTrailingActiveProcessRow}
                stopping={stoppingState}
                runningPopoverOpen={runningPopoverOpen}
                selectedInspectId={inspectedRunningItem?.inspectId}
                onToggleRunningPopover={() => setRunningPopoverOpen((open) => !open)}
                onSelectRunningItem={(item) => {
                  setInspectedRunningItem(item);
                  setRunningPopoverOpen(false);
                }}
                onCloseRunningPopover={() => setRunningPopoverOpen(false)}
              />
            </>
          ) : null}
          {virtualWindow.bottomSpacerPx > 0 ? (
            <div
              className="chat-view__virtual-spacer"
              aria-hidden="true"
              style={{ height: virtualWindow.bottomSpacerPx, marginTop: -rowGap }}
            />
          ) : null}
        </div>
      </div>
      <ChatTurnRail
        turns={turns}
        language={language}
        scrollerRef={scroller}
        rowIndexByKey={rowIndexByKey}
        findIndexAtOffset={findIndexAtOffset}
        onJumpToTurn={handleJumpToTurn}
      />
      <CitationSelectionBar
        containerRef={scroller}
        language={language}
        assistantLabel={agent}
        onCite={handleAddCitation}
        onSideAsk={
          onSideAsk ??
          (onForkSideChat
            ? (citation) => {
                void onForkSideChat({ upToEventId: citation.messageId, question: `> ${citation.quotedText}\n\n` });
              }
            : undefined)
        }
      />
      <footer className="chat-view__dock">
        {showLatest ? (
          <button
            type="button"
            className="chat-view__latest"
            data-chat="latest"
            data-show=""
            data-live={status === "working" ? "true" : undefined}
            onClick={() => {
              stuck.current = true;
              if (scroller.current) scroller.current.style.overflowAnchor = "none";
              setFollowing(true);
              setShowLatest(false);
              toBottom();
            }}
          >
            {status === "working" ? <span className="chat-view__latest-dot" aria-hidden="true" /> : null}
            <span>{t.latest}</span>
            <svg
              className="chat-view__latest-arrow"
              aria-hidden="true"
              width="12"
              height="12"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M8 3.5v9M4.5 9 8 12.5 11.5 9" />
            </svg>
          </button>
        ) : null}
        <StatusLine
          snapshot={snapshot}
          t={t}
          canReconnect={typeof feed.reconnect === "function"}
          reconnecting={reconnecting}
          reconnectError={reconnectError}
          onReconnect={handleReconnect}
        />
        {snapshot?.pendingSubmission ? (
          <div className="chat-view__status chat-view__status--warning" role="status">
            <i aria-hidden="true" />
            <span>{t.pendingSubmissionNotice}</span>
          </div>
        ) : null}
        <ChatTurnDiffPanel turnDiff={snapshot?.turnDiff} language={language} compact={Boolean(snapshot?.prompt)} />
        <ChatRecoveryBar snapshot={snapshot} feed={feed} language={language} />
        <ChatQueueBar
          queuedMessages={snapshot?.queuedMessages}
          queuePaused={snapshot?.queuePaused}
          queuePauseReason={snapshot?.queuePauseReason}
          queueStatus={chatStateView.queue}
          supportsSteer={snapshot?.supportsSteer}
          language={language}
          onReorder={feed.queueReorder ? (id, toIndex) => feed.queueReorder!(id, toIndex) : undefined}
          onEdit={feed.queueEdit ? (id, text) => feed.queueEdit!(id, text) : undefined}
          onRemove={feed.queueRemove ? handleRemoveQueueItem : undefined}
          onSteer={feed.queueSteer ? (id) => feed.queueSteer!(id) : undefined}
          onSendAll={feed.queueSendAll ? () => feed.queueSendAll!() : undefined}
          onResume={feed.queueResume ? () => feed.queueResume!() : undefined}
        />
        {removedQueueUndo ? (
          <div className="chat-view__status chat-queue-undo" role="status">
            <span className="chat-queue-undo__text">
              {t.queueRemovedToast}
              {removedQueueUndo.item.text.trim() ? ` · ${removedQueueUndo.item.text.trim()}` : ""}
            </span>
            <button
              type="button"
              className="chat-status__action chat-queue-undo__btn"
              disabled={undoingQueue}
              onClick={() => void handleUndoRemovedQueueItem()}
            >
              {t.undo}
            </button>
          </div>
        ) : null}
        <GuestMessageRequestBar
          pendingMessages={activePendingGuestMessages}
          language={language}
          transport={guestLinkTransport}
          onApproveMessage={handleApproveGuest}
          onDismissMessage={handleDismissGuest}
        />
        <PromptLinkBanner
          draft={promptLinkDraft}
          language={language}
          onUseDraft={handleUsePromptLinkDraft}
          onDismiss={() => setPromptLinkDraft(null)}
        />
        {snapshot?.prompt ? (
          <ChatInteractionDock
            prompt={snapshot.prompt}
            agent={snapshot.agent}
            language={language}
            pendingCount={snapshot.pendingPromptCount}
            focusRef={interactionRef}
            onAnswer={handleAnswerPrompt}
            onOpenTerminal={onOpenTerminal}
            onOpenFile={onOpenFile}
            dictationAdapter={dictationAdapter}
          />
        ) : null}
        <Composer
          key={feed.draftKey}
          feed={feed}
          snapshot={snapshot}
          t={t}
          language={language}
          visible={visible}
          takeFocus={acceptGlobalSnapshots}
          hostId={hostId}
          agent={agent}
          agentId={snapshot?.agent ?? ""}
          permission={snapshot?.permission ?? "default"}
          contextUsage={snapshot?.contextUsage}
          runningSummary={snapshot?.runningSummary}
          accountQuota={accountQuota}
          onOpenQuota={onOpenQuota}
          onAttachBrowserContext={onAttachBrowserContext}
          dropFilesRef={dropFilesRef}
          draggingFiles={isDraggingFiles}
          status={status}
          cannotSend={snapshot?.cannotSend}
          resumable={snapshot?.resumable === true}
          supportsSteer={snapshot?.supportsSteer === true}
          availableCommands={snapshot?.availableCommands}
          compacting={snapshot?.compacting}
          events={snapshot?.events}
          stoppingState={stoppingState}
          onStoppingChange={(active) => {
            if (active) {
              setStoppingSince((prev) => prev ?? Date.now());
            } else {
              setStoppingSince(null);
              setStoppingElapsedMs(0);
            }
          }}
          hasOpenOverlay={findOpen || guestShareOpen || runningPopoverOpen || Boolean(snapshot?.prompt)}
          onSearchFiles={onSearchFiles}
          onForkSideChat={onForkSideChat}
          dictationAdapter={dictationAdapter}
          onPermissionChange={onPermissionChange}
          permissionChangePending={permissionChangePending}
          textarea={textarea}
          spellCheck={appearance?.composerSpellcheck ?? true}
          composerControls={composerControls}
          citations={citations}
          onCitationsChange={setCitations}
          onJumpToMessage={handleJumpToMessage}
          stashStore={stashStore}
          snapShotClient={snapShotClient}
          snapShotInvoke={snapShotInvoke}
          onSent={
            appearance?.scrollToLatestOnSend !== false
              ? () => {
                  if (previousFeed.current !== feed) return;
                  const alreadyPublished = turnOrigin.current.key !== latestTurnKey;
                  pendingGlideRef.current = {
                    armed: true,
                    prevTurnKey: latestTurnKey,
                    prevScrollTop: alreadyPublished ? turnOrigin.current.scrollTop : (scroller.current?.scrollTop ?? 0),
                  };
                  if (alreadyPublished) setSentVersion((version) => version + 1);
                  stuck.current = true;
                  if (scroller.current) scroller.current.style.overflowAnchor = "none";
                  setFollowing(true);
                  setShowLatest(false);
                  toBottom();
                }
              : undefined
          }
        />
      </footer>
      <GuestShareModal
        open={guestShareOpen && visible}
        threadId={effectiveThreadId ?? "current"}
        language={language}
        transport={guestLinkTransport}
        shareBaseUrl={guestShareBaseUrl}
        onClose={() => setGuestShareOpen(false)}
        onPendingMessagesChange={pendingGuestMessages === undefined ? setInternalPendingGuestMessages : undefined}
      />
      <ChatRunningItemDrawer
        feed={feed}
        item={inspectedRunningItem}
        revision={snapshot?.runningSummary?.revision}
        language={language}
        onClose={() => setInspectedRunningItem(null)}
      />
    </section>
  );
  return <ChatFileOpener.Provider value={onOpenFile}>{view}</ChatFileOpener.Provider>;
}

function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

function StatusLine({
  snapshot,
  t,
  canReconnect,
  reconnecting,
  reconnectError,
  onReconnect,
}: {
  snapshot: ChatSnapshot | undefined;
  t: Copy;
  canReconnect?: boolean;
  reconnecting?: boolean;
  reconnectError?: string;
  onReconnect?: () => void;
}): React.JSX.Element | null {
  const status = snapshot?.status ?? "starting";
  if (snapshot?.permissionPendingRestart && status !== "stopped" && status !== "unavailable") {
    return (
      <div className="chat-view__status chat-view__status--warning" role="status">
        <i aria-hidden="true" />
        <span>{t.permissionRestartNotice}</span>
        {canReconnect && onReconnect ? (
          <button type="button" className="chat-status__action" disabled={reconnecting} onClick={onReconnect}>
            {reconnecting ? t.reconnecting : t.reconnect}
          </button>
        ) : null}
        {reconnectError ? <small role="alert">{reconnectError}</small> : null}
      </div>
    );
  }

  if (status === "working" || (status === "waiting" && snapshot?.prompt)) return null;
  if (status === "idle") {
    // Rows that cannot be read yet, said quietly while the chat can still take a message.
    return snapshot?.reason && snapshot.events.length ? (
      <div className="chat-view__status chat-view__status--note" role="status">
        {snapshot.reason}
      </div>
    ) : null;
  }
  // With no rows the empty state already says it.
  if (!snapshot?.events.length && (status === "starting" || status === "stopped" || status === "unavailable"))
    return null;
  const label =
    status === "waiting"
      ? t.waiting
      : status === "starting"
        ? t.starting
        : status === "stopped"
          ? t.stopped
          : t.unavailable;
  const detail =
    status === "stopped"
      ? snapshot?.reason?.replace(/^(?:Agent\s*)?(?:已停止|stopped)(?:[\s，,。.:：·\-–—]+)?/i, "").trim()
      : status === "unavailable"
        ? snapshot?.reason
        : undefined;
  return (
    <div className={`chat-view__status chat-view__status--${status}`} role="status">
      <i aria-hidden="true" />
      <span>{label}</span>
      {detail ? <small>{detail}</small> : null}
      {status === "stopped" && canReconnect && onReconnect ? (
        <button type="button" className="chat-status__action" disabled={reconnecting} onClick={onReconnect}>
          {reconnecting ? t.reconnecting : t.reconnect}
        </button>
      ) : null}
      {reconnectError ? <small role="alert">{reconnectError}</small> : null}
    </div>
  );
}

type RowProps = {
  row: ChatRow;
  inlinePlan?: readonly ChatPlanStep[];
  inlinePlanActive?: boolean;
  inlinePlanWorking?: boolean;
  inlinePlanExpanded?: boolean;
  onToggleInlinePlan?(): void;
  isTurnEnd?: boolean;
  t: Copy;
  language: Language;
  cwd?: string;
  streaming?: boolean;
  stopping?: boolean;
  visible: boolean;
  disclosureOpen?: boolean;
  getDisclosure?(key: string): boolean | undefined;
  onSetDisclosure?(key: string, open: boolean): void;
  onOpenFile?(filePath: string, line?: number): void;
  onEditFromHere?(event: ChatEvent, outcome?: RewindOutcome): void | Promise<void>;
  canRewindConversation?: boolean;
  onForkFromHere?(event: ChatEvent): void | Promise<void>;
  onInsertToParentDraft?(event: ChatEvent): void;
  fetchCheckpointDiff?(checkpointId: string): Promise<CheckpointDiffResult>;
  restoreCheckpoint?(checkpointId: string): Promise<CheckpointRestoreResult>;
  mcpAppHandlers?: McpAppChatHandlers;
  canProceedArtifact?: boolean;
  onProceedArtifact?(artifact: ChatArtifact): void | Promise<void>;
  onSubmitArtifactFeedback?(artifact: ChatArtifact, formattedFeedback: string): void | Promise<void>;
};
/** Rows are rebuilt on every new event; one is drawn again only when its own events changed. */
const sameRow = (before: RowProps, after: RowProps): boolean => {
  if (
    before.visible !== after.visible ||
    before.t !== after.t ||
    before.language !== after.language ||
    before.cwd !== after.cwd ||
    Boolean(before.isTurnEnd) !== Boolean(after.isTurnEnd) ||
    Boolean(before.streaming) !== Boolean(after.streaming) ||
    before.disclosureOpen !== after.disclosureOpen ||
    before.getDisclosure !== after.getDisclosure ||
    before.onSetDisclosure !== after.onSetDisclosure ||
    before.onOpenFile !== after.onOpenFile ||
    before.onEditFromHere !== after.onEditFromHere ||
    Boolean(before.canRewindConversation) !== Boolean(after.canRewindConversation) ||
    before.onForkFromHere !== after.onForkFromHere ||
    before.onInsertToParentDraft !== after.onInsertToParentDraft ||
    before.fetchCheckpointDiff !== after.fetchCheckpointDiff ||
    before.restoreCheckpoint !== after.restoreCheckpoint ||
    before.mcpAppHandlers !== after.mcpAppHandlers ||
    Boolean(before.canProceedArtifact) !== Boolean(after.canProceedArtifact) ||
    before.onProceedArtifact !== after.onProceedArtifact ||
    before.onSubmitArtifactFeedback !== after.onSubmitArtifactFeedback ||
    before.row.kind !== after.row.kind
  )
    return false;
  if (before.row.kind === "process" && after.row.kind === "process") {
    return (
      before.row === after.row &&
      (!before.row.placeholder || Boolean(before.stopping) === Boolean(after.stopping)) &&
      before.inlinePlan === after.inlinePlan &&
      Boolean(before.inlinePlanActive) === Boolean(after.inlinePlanActive) &&
      Boolean(before.inlinePlanWorking) === Boolean(after.inlinePlanWorking) &&
      before.inlinePlanExpanded === after.inlinePlanExpanded &&
      before.onToggleInlinePlan === after.onToggleInlinePlan
    );
  }
  if (before.row.kind === "artifact" && after.row.kind === "artifact") {
    return before.row.artifact === after.row.artifact && before.row.id === after.row.id;
  }
  if (
    before.row.kind !== "process" &&
    before.row.kind !== "artifact" &&
    after.row.kind !== "process" &&
    after.row.kind !== "artifact"
  ) {
    return before.row.event === after.row.event;
  }
  return false;
};

const renderChatMarkdown = (md: string, key: string): ReactNode => <RichText key={key} text={md} />;
const renderStreamingChatMarkdown = (md: string, key: string): ReactNode => <RichText key={key} text={md} streaming />;

const Row = memo(function Row({
  row,
  inlinePlan,
  inlinePlanActive,
  inlinePlanWorking,
  inlinePlanExpanded,
  onToggleInlinePlan,
  isTurnEnd,
  t,
  language,
  cwd,
  streaming,
  stopping,
  visible,
  disclosureOpen,
  getDisclosure,
  onSetDisclosure,
  onOpenFile,
  onEditFromHere,
  canRewindConversation,
  onForkFromHere,
  onInsertToParentDraft,
  fetchCheckpointDiff,
  restoreCheckpoint,
  mcpAppHandlers,
  canProceedArtifact,
  onProceedArtifact,
  onSubmitArtifactFeedback,
}: RowProps): React.JSX.Element {
  if (row.kind === "process") {
    return (
      <ProcessRowBlock
        visible={visible}
        row={row}
        stopping={stopping}
        inlinePlan={inlinePlan}
        inlinePlanActive={inlinePlanActive}
        inlinePlanWorking={inlinePlanWorking}
        inlinePlanExpanded={inlinePlanExpanded}
        onToggleInlinePlan={onToggleInlinePlan}
        t={t}
        language={language}
        cwd={cwd}
        disclosureOpen={disclosureOpen}
        getDisclosure={getDisclosure}
        onSetDisclosure={onSetDisclosure}
        onOpenFile={onOpenFile}
        mcpAppHandlers={mcpAppHandlers}
      />
    );
  }
  if (row.kind === "artifact") {
    return (
      <div className="chat-row chat-row--artifact" data-row={row.id}>
        <ChatArtifactCard
          artifact={row.artifact}
          language={language}
          canProceed={canProceedArtifact}
          onOpenFile={onOpenFile}
          onProceed={onProceedArtifact}
          onSubmitArtifactFeedback={onSubmitArtifactFeedback}
        />
      </div>
    );
  }
  const key = row.event.id;
  switch (row.kind) {
    case "message":
      return row.event.kind === "user" ? (
        <div className={`chat-row chat-row--user${row.event.pending ? " chat-row--pending" : ""}`} data-row={key}>
          <div className="chat-row__bubble" data-chat="mine">
            {row.event.attachments?.length ? (
              <MessageAttachments attachments={row.event.attachments} language={language} onOpenFile={onOpenFile} />
            ) : null}
            {row.event.text ? <RichText text={row.event.text} /> : null}
          </div>
          {row.event.pending ? <small className="chat-row__meta">{t.sending}</small> : null}
          <ChatMessageActions
            event={row.event}
            language={language}
            canRewindConversation={canRewindConversation}
            onEditFromHere={onEditFromHere}
            onForkFromHere={onForkFromHere}
            fetchCheckpointDiff={fetchCheckpointDiff}
            restoreCheckpoint={restoreCheckpoint}
          />
        </div>
      ) : (
        <div className={`chat-row chat-row--assistant${isTurnEnd ? " chat-row--turn-end" : ""}`} data-row={key}>
          <ChatMarkdownContent
            content={row.event.text}
            language={language}
            renderMarkdown={streaming ? renderStreamingChatMarkdown : renderChatMarkdown}
            mcpAppHandlers={mcpAppHandlers}
          />
          <ChatMessageActions
            event={row.event}
            streaming={streaming}
            variant={isTurnEnd ? "turn-end" : "inline"}
            language={language}
            onForkFromHere={onForkFromHere}
            onInsertToParentDraft={onInsertToParentDraft}
          />
        </div>
      );
    case "result": {
      const mcpDescriptor = extractMcpAppFromToolOutput(row.event.text, row.event.name);
      return (
        <>
          <Disclosure
            rowKey={key}
            className="chat-row--tool"
            controlledOpen={disclosureOpen}
            onToggle={(open) => onSetDisclosure?.(key, open)}
            label={
              <>
                <span className="chat-line__verb">{t.result}</span>
                {row.event.failed ? <span className="chat-line__failed">{t.failed}</span> : null}
              </>
            }
          >
            <pre className={`chat-code${row.event.failed ? " chat-code--failed" : ""}`}>{row.event.text}</pre>
          </Disclosure>
          {mcpDescriptor ? (
            <McpAppCard
              descriptor={mcpDescriptor}
              language={language}
              verifiedReadOnlyTools={mcpAppHandlers?.verifiedReadOnlyTools ?? []}
              onCallTool={mcpAppHandlers?.onCallTool}
              onPostMessage={mcpAppHandlers?.onPostMessage}
              onOpenLink={mcpAppHandlers?.onOpenLink}
              onFetchHtml={mcpAppHandlers?.onFetchHtml}
            />
          ) : null}
        </>
      );
    }
    default:
      return row.event.turnActivity ? (
        <TurnActivityCard rowId={key} activity={row.event.turnActivity} language={language} />
      ) : (
        <div className="chat-row chat-row--notice" data-row={key}>
          {row.event.text}
        </div>
      );
  }
}, sameRow);

function ElapsedClock({ row, visible }: { row: ProcessRow; visible: boolean }): React.JSX.Element | null {
  const [now, setNow] = useState(Date.now);
  const ticking = visible && row.running && !row.waiting && row.startedAt !== undefined;
  useEffect(() => {
    if (!ticking) return;
    const tick = (): void => setNow(Date.now());
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [ticking, row.startedAt]);
  // Retain the last reliable turn clock when the streaming assistant closes this
  // segment before the provider publishes an end time.
  const { startedAt, waitedMs = 0, waiting, waitingSince, running } = row;
  const [lastTiming, setLastTiming] = useState({ startedAt, waitedMs, waiting, waitingSince, running });
  useLayoutEffect(() => {
    if (running || waiting) setLastTiming({ startedAt, waitedMs, waiting, waitingSince, running });
  }, [startedAt, waitedMs, waiting, waitingSince, running]);
  const timing = running || waiting ? row : lastTiming;
  const end = timing.waiting ? (timing.waitingSince ?? now) : (row.endedAt ?? (timing.running ? now : undefined));
  const start = timing.startedAt ?? row.startedAt;
  if (start === undefined || end === undefined) return null;
  const seconds = Math.floor((end - start - (timing.waitedMs ?? 0)) / 1000);
  return seconds >= 0 ? <span className="chat-process__time">{formatElapsed(seconds)}</span> : null;
}

function ProcessRowBlock({
  row,
  stopping,
  inlinePlan,
  inlinePlanActive,
  inlinePlanWorking,
  inlinePlanExpanded: activePlanExpandedProp,
  onToggleInlinePlan,
  t,
  language,
  cwd,
  visible,
  disclosureOpen,
  getDisclosure,
  onSetDisclosure,
  onOpenFile,
  mcpAppHandlers,
}: RowProps & { row: ProcessRow }): React.JSX.Element {
  const expanded = disclosureOpen === true;
  const zh = language === "zh-CN";
  const settled = !row.running && !row.waiting;
  const planDisclosureKey = `${row.id}:plan`;
  const showInlinePlan = Boolean(inlinePlan?.length) && (settled || Boolean(inlinePlanActive));
  const inlinePlanExpanded = inlinePlanActive
    ? Boolean(activePlanExpandedProp)
    : getDisclosure?.(planDisclosureKey) === true;
  const handleTogglePlan = (): void => {
    if (inlinePlanActive && onToggleInlinePlan) onToggleInlinePlan();
    else onSetDisclosure?.(planDisclosureKey, !inlinePlanExpanded);
  };
  const pageKey = row.id + ":earlier";
  const showAll = getDisclosure?.(pageKey) === true;
  // Pin the earliest visible tail step while an expanded running process grows past 12 steps
  // so the step the user is reading is never silently evicted, while preserving chronological
  // failed-step visibility and collapsed span counts.
  const pinnedStartRef = useRef<{ rowId: string; itemId: string } | null>(null);
  if (!expanded || showAll) {
    if (pinnedStartRef.current?.rowId === row.id) pinnedStartRef.current = null;
  } else if (pinnedStartRef.current?.rowId !== row.id && row.items.length > 0) {
    const startIdx = Math.max(0, row.items.length - PROCESS_TAIL_VISIBLE_ITEMS);
    const startItem = row.items[startIdx];
    if (startItem) pinnedStartRef.current = { rowId: row.id, itemId: startItem.event.id };
  }
  const pinnedIndex =
    expanded && !showAll && pinnedStartRef.current?.rowId === row.id
      ? row.items.findIndex((item) => item.event.id === pinnedStartRef.current!.itemId)
      : -1;
  const tailCount =
    pinnedIndex >= 0
      ? Math.max(PROCESS_TAIL_VISIBLE_ITEMS, row.items.length - pinnedIndex)
      : PROCESS_TAIL_VISIBLE_ITEMS;
  const segments = expanded
    ? buildProcessSegments(row.items, {
        showAll,
        tailCount,
        isExpanded: (key) => getDisclosure?.(`${row.id}:${key}`) === true,
      })
    : [];
  const collapsedSegmentCount = segments.reduce((sum, segment) => sum + (segment.kind === "collapsed" ? 1 : 0), 0);
  const summaryText = summarizeProcessRow(row, language, true);
  const singleTool =
    row.toolCount === 1 ? row.items.find((item): item is ToolChatRow => item.kind === "tool") : undefined;
  const rawSingleDetail = singleTool
    ? toolSummary(singleTool.event.name, singleTool.event.text, language, { cwd }).target
    : row.activeDetail;
  const singleDetail =
    rawSingleDetail && rawSingleDetail.length > 48 ? `${rawSingleDetail.slice(0, 47)}…` : rawSingleDetail;
  const detailText =
    row.toolCount > 0
      ? row.toolCount === 1 && singleDetail
        ? singleDetail
        : processSteps(row.toolCount, language)
      : undefined;
  const compressDetail = settled && !expanded && !row.interrupted && !row.waiting && row.failedCount === 0;
  const isRecoveredFailure = row.failedCount > 0 && settled && !row.interrupted && !row.lastToolFailed;
  const failureSummaryText =
    row.failedCount > 0
      ? isRecoveredFailure
        ? zh
          ? `${row.failedCount} 步已恢复`
          : `${row.failedCount} recovered`
        : zh
          ? `${row.failedCount} 步失败`
          : `${row.failedCount} failed`
      : undefined;
  const summaryAccessibleLabel = [summaryText, detailText, failureSummaryText].filter(Boolean).join(" · ");
  const mcpApps = useMemo(() => {
    const cards: Array<{ id: string; descriptor: NonNullable<ReturnType<typeof extractMcpAppFromToolOutput>> }> = [];
    for (const item of row.items) {
      if (item.kind !== "tool" || !item.result?.text) continue;
      const descriptor = extractMcpAppFromToolOutput(item.result.text, item.event.name);
      if (descriptor) cards.push({ id: item.event.id, descriptor });
    }
    return cards;
  }, [row.items]);

  const label = (
    <>
      <span className="chat-process__label">{summaryText}</span>
      <ElapsedClock row={row} visible={visible} />
    </>
  );
  return (
    <div
      className={`chat-row chat-row--process${row.running ? " is-running" : ""}`}
      data-row={row.id}
      data-chat={!row.placeholder ? "step" : undefined}
      data-live={!row.placeholder ? String(row.running) : undefined}
    >
      <div className="chat-process__header">
        {row.placeholder ? (
          <div
            className="chat-process__summary"
            role="status"
            data-chat={stopping ? undefined : "tail"}
            data-live={stopping ? undefined : "true"}
          >
            {label}
          </div>
        ) : (
          <button
            type="button"
            className="chat-process__summary"
            aria-expanded={expanded}
            aria-label={summaryAccessibleLabel}
            title={summaryAccessibleLabel}
            onClick={() => onSetDisclosure?.(row.id, !expanded)}
          >
            {label}
            {settled && !expanded && !compressDetail && detailText ? (
              <span className="chat-process__detail">· {detailText}</span>
            ) : null}
            {failureSummaryText ? (
              isRecoveredFailure ? (
                <span className="chat-process__recovered">· {failureSummaryText}</span>
              ) : (
                <span className="chat-line__failed">{failureSummaryText}</span>
              )
            ) : null}
            <span className="chat-process__arrow" aria-hidden="true">
              <MicroChevronIcon size={12} />
            </span>
          </button>
        )}
        {showInlinePlan ? (
          <StepPlanChip
            plan={inlinePlan}
            language={language}
            expanded={inlinePlanExpanded}
            working={Boolean(inlinePlanWorking)}
            variant="inline"
            testId={inlinePlanActive ? "step-plan-chip" : "inline-step-plan-chip"}
            onToggle={handleTogglePlan}
          />
        ) : null}
      </div>
      {showInlinePlan && inlinePlanExpanded ? (
        <ChatPlanDock
          plan={inlinePlan}
          language={language}
          expanded
          working={Boolean(inlinePlanWorking)}
          hideWhenCollapsed
          variant="inline"
          testId={inlinePlanActive ? "step-plan" : "inline-step-plan"}
          onExpandedChange={(open) => {
            if (inlinePlanActive && onToggleInlinePlan) {
              if (open !== inlinePlanExpanded) onToggleInlinePlan();
            } else {
              onSetDisclosure?.(planDisclosureKey, open);
            }
          }}
        />
      ) : null}
      {segments.length > 0 ? (
        <div className="chat-process__items">
          {detailText ? <div className="chat-process__meta">{detailText}</div> : null}
          {segments.map((segment) => {
            if (segment.kind === "collapsed") {
              const disclosureKey =
                collapsedSegmentCount === 1 && segment.position === "leading" ? pageKey : `${row.id}:${segment.key}`;
              return (
                <button
                  key={segment.key}
                  type="button"
                  className="chat-tool-run__earlier"
                  onClick={() => onSetDisclosure?.(disclosureKey, true)}
                >
                  <span>{formatCollapsedProcessSegment(segment, language)}</span>
                  {segment.failedCount > 0 ? (
                    <span className="chat-line__failed">{t.collapsedFailed(segment.failedCount)}</span>
                  ) : null}
                </button>
              );
            }
            const item = segment.item;
            const itemKey = item.event.id;
            if (item.kind === "thinking") {
              return (
                <Disclosure
                  key={itemKey}
                  rowKey={itemKey}
                  nested
                  className="chat-row--thinking"
                  controlledOpen={getDisclosure?.(itemKey)}
                  onToggle={(open) => onSetDisclosure?.(itemKey, open)}
                  label={<span className="chat-line__verb">{t.thinking}</span>}
                >
                  <div className="chat-row__thinking">
                    <RichText text={item.event.text} />
                  </div>
                </Disclosure>
              );
            }
            return (
              <ToolLine
                key={itemKey}
                row={item}
                t={t}
                language={language}
                cwd={cwd}
                nested
                suppressMcpCard
                controlledOpen={getDisclosure?.(itemKey)}
                onToggle={(open) => onSetDisclosure?.(itemKey, open)}
                onOpenFile={onOpenFile}
                mcpAppHandlers={mcpAppHandlers}
              />
            );
          })}
        </div>
      ) : null}
      {mcpApps.map(({ id, descriptor }) => (
        <McpAppCard
          key={id}
          descriptor={descriptor}
          language={language}
          verifiedReadOnlyTools={mcpAppHandlers?.verifiedReadOnlyTools ?? []}
          onCallTool={mcpAppHandlers?.onCallTool}
          onPostMessage={mcpAppHandlers?.onPostMessage}
          onOpenLink={mcpAppHandlers?.onOpenLink}
          onFetchHtml={mcpAppHandlers?.onFetchHtml}
        />
      ))}
    </div>
  );
}

function ToolLine({
  row,
  t,
  language,
  cwd,
  nested = false,
  suppressMcpCard = false,
  controlledOpen,
  onToggle,
  onOpenFile,
  mcpAppHandlers,
}: {
  row: ToolChatRow;
  t: Copy;
  language: Language;
  cwd?: string;
  nested?: boolean;
  suppressMcpCard?: boolean;
  controlledOpen?: boolean;
  onToggle?(open: boolean): void;
  onOpenFile?(filePath: string, line?: number): void;
  mcpAppHandlers?: McpAppChatHandlers;
}): React.JSX.Element {
  const { verb, target } = toolSummary(row.event.name, row.event.text, language, { cwd });
  const fileTarget = useMemo(
    () => (onOpenFile ? toolFileTarget(row.event.name, row.event.text, cwd) : undefined),
    [onOpenFile, row.event.name, row.event.text, cwd],
  );
  const inlineDiff = useMemo(
    () => toolInlineDiff(row.event.name, row.event.text, cwd),
    [row.event.name, row.event.text, cwd],
  );
  const failed = isToolRowFailed(row);
  const receipt = row.approvalReceipt;
  const mcpDescriptor = useMemo(
    () => (suppressMcpCard ? undefined : extractMcpAppFromToolOutput(row.result?.text, row.event.name)),
    [suppressMcpCard, row.result?.text, row.event.name],
  );
  return (
    <>
      <Disclosure
        rowKey={row.event.id}
        nested={nested}
        className={`chat-row--tool${row.running ? " chat-row--running" : ""}`}
        title={row.event.name}
        controlledOpen={controlledOpen}
        onToggle={onToggle}
        trailing={
          fileTarget && onOpenFile ? (
            <button
              type="button"
              className="chat-line__open-file"
              title={`${t.openFile}: ${fileTarget.displayPath}`}
              aria-label={`${t.openFile}: ${fileTarget.displayPath}`}
              onClick={() => onOpenFile(fileTarget.absolutePath, fileTarget.line)}
            >
              ↗
            </button>
          ) : undefined
        }
        label={
          <>
            <span className="chat-line__verb">{verb}</span>
            {target ? <span className="chat-line__target">{target}</span> : null}
            {receipt ? (
              <span
                className={`chat-line__receipt chat-line__receipt--${receipt.denied ? "denied" : "approved"}`}
                title={receipt.title}
              >
                {receipt.denied ? `✕ ${receipt.answer || t.deniedBadge}` : `✓ ${receipt.answer || t.approvedBadge}`}
              </span>
            ) : null}
            {failed ? <span className="chat-line__failed">{t.failed}</span> : null}
          </>
        }
      >
        <div className="chat-line__detail">
          {inlineDiff ? (
            <ChatDiffView diff={inlineDiff} />
          ) : (
            <>
              <small>{t.input}</small>
              <pre className="chat-code">{toolInputText(row.event.name, row.event.text)}</pre>
            </>
          )}
          {row.result ? (
            <>
              <small>{t.output}</small>
              <pre className={`chat-code${failed ? " chat-code--failed" : ""}`}>{row.result.text || "—"}</pre>
            </>
          ) : null}
        </div>
      </Disclosure>
      {mcpDescriptor ? (
        <McpAppCard
          descriptor={mcpDescriptor}
          language={language}
          onCallTool={mcpAppHandlers?.onCallTool}
          onPostMessage={mcpAppHandlers?.onPostMessage}
          onOpenLink={mcpAppHandlers?.onOpenLink}
          onFetchHtml={mcpAppHandlers?.onFetchHtml}
        />
      ) : null}
    </>
  );
}

/** A one-line row that opens to its detail; the detail is not drawn while closed. */
function Disclosure({
  rowKey: key,
  nested = false,
  className,
  label,
  title,
  trailing,
  controlledOpen,
  onToggle,
  children,
}: {
  rowKey: string;
  nested?: boolean;
  className: string;
  label: React.ReactNode;
  title?: string;
  trailing?: React.ReactNode;
  controlledOpen?: boolean;
  onToggle?(open: boolean): void;
  children: React.ReactNode;
}): React.JSX.Element {
  const [localOpen, setLocalOpen] = useState(false);
  const open = controlledOpen ?? localOpen;
  const toggle = (): void => {
    const next = !open;
    if (onToggle) onToggle(next);
    else setLocalOpen(next);
  };
  return (
    <div
      className={`chat-row chat-row--line ${className}${open ? " chat-row--open" : ""}`}
      data-row={nested ? undefined : key}
      data-run-item={nested ? key : undefined}
      data-chat="step"
    >
      <div className="chat-line-wrap">
        <button type="button" className="chat-line" aria-expanded={open} title={title} onClick={toggle}>
          <svg
            className="chat-line__chevron"
            aria-hidden="true"
            viewBox="0 0 24 24"
            width="12"
            height="12"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="m9 6 6 6-6 6" />
          </svg>
          {label}
        </button>
        {trailing}
      </div>
      {open ? children : null}
    </div>
  );
}

export function ComposerTools({
  language,
  disabled,
  onAttach,
  onPickFiles,
  onPickFolders,
  onMention,
  onSlashCommand,
  onAttachBrowserContext,
  dictationAdapter,
  onTranscript,
  onError,
  contextUsage,
  accountQuota,
  onOpenQuota,
}: {
  language: Language;
  disabled: boolean;
  onAttach(files: File[]): void;
  onPickFiles?(): Promise<boolean> | boolean;
  onPickFolders?(): Promise<boolean> | boolean;
  onMention?(): void;
  onSlashCommand?(): void;
  onAttachBrowserContext?(): void | Promise<void>;
  onCaptured?(snapshot: CapturedWindowSnapShot): void;
  client?: Partial<SnapShotClient>;
  invoke?: SnapShotInvoke;
  dictationAdapter?: DictationAdapter;
  onTranscript(text: string): void;
  onError(message: string): void;
  contextUsage?: ChatContextUsage;
  accountQuota?: ProviderQuotaSnapshot;
  onOpenQuota?(): void;
}): React.JSX.Element {
  const t = copy[language];
  const [open, setOpen] = useState(false);
  const [menuLayout, setMenuLayout] = useState<{ below: boolean; maxHeight?: number; shiftX: number }>({
    below: false,
    shiftX: 0,
  });
  const trigger = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const closeMenu = useCallback((): void => setOpen(false), []);

  useFocusScope(menuRef, {
    kind: "menu",
    enabled: open,
    initialFocus: "first",
    returnFocus: trigger,
    onEscape: closeMenu,
  });

  useLayoutEffect(() => {
    if (!open) {
      setMenuLayout({ below: false, shiftX: 0 });
      return;
    }
    const triggerEl = trigger.current;
    const menuEl = menuRef.current;
    if (!triggerEl || !menuEl || typeof window === "undefined") return;
    const triggerRect = triggerEl.getBoundingClientRect();
    const menuRect = menuEl.getBoundingClientRect();
    const menuHeight = menuEl.scrollHeight || menuEl.offsetHeight || menuRect.height;
    const viewportHeight = window.innerHeight || 0;
    const viewportWidth = window.innerWidth || 0;
    if (viewportHeight <= 0 || (triggerRect.top === 0 && triggerRect.bottom === 0 && menuHeight === 0)) return;
    const spaceAbove = Math.max(0, triggerRect.top - 12);
    const spaceBelow = Math.max(0, viewportHeight - triggerRect.bottom - 12);
    const below = menuHeight > spaceAbove && spaceBelow > spaceAbove;
    const available = below ? spaceBelow : spaceAbove;
    const maxHeight = available > 0 && available < 340 ? Math.max(120, Math.floor(available)) : undefined;
    let shiftX = 0;
    if (viewportWidth > 0 && menuRect.width > 0) {
      if (menuRect.right > viewportWidth - 8) shiftX = Math.round(viewportWidth - 8 - menuRect.right);
      else if (menuRect.left < 8) shiftX = Math.round(8 - menuRect.left);
    }
    setMenuLayout({ below, maxHeight, shiftX });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: Event): void => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", dismiss);
    document.addEventListener("focusin", dismiss);
    return () => {
      document.removeEventListener("mousedown", dismiss);
      document.removeEventListener("focusin", dismiss);
    };
  }, [open]);

  const handlePickFiles = (): void => {
    if (onPickFiles) {
      void Promise.resolve(onPickFiles()).then((handled) => {
        if (!handled) fileInput.current?.click();
      });
    } else {
      fileInput.current?.click();
    }
  };

  return (
    <div className="chat-composer__add" ref={root}>
      <button
        ref={trigger}
        type="button"
        className="chat-control-attach"
        title={t.add}
        aria-label={t.add}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled && !contextUsage && !(accountQuota?.status === "ok" && accountQuota.windows.length)}
        onClick={() => setOpen((value) => !value)}
      >
        <PlusIcon />
      </button>
      <input
        ref={fileInput}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          const allFiles = Array.from(event.target.files ?? []);
          event.target.value = "";
          if (!allFiles.length) return;
          const nativeFiles = allFiles.filter((file) => Boolean(getPathForDroppedFile(file)));
          if (nativeFiles.length > 0) {
            onAttach(allFiles);
            return;
          }
          const images = allFiles.filter((file) => IMAGE_TYPES.test(file.type));
          if (images.length) onAttach(images);
        }}
      />
      {/* Keep the dictation session mounted while the menu closes. Only its live stop control stays inline. */}
      <div
        ref={menuRef}
        role={open ? "menu" : undefined}
        aria-label={open ? t.add : undefined}
        data-placement={open ? (menuLayout.below ? "below" : "above") : undefined}
        style={
          open && (menuLayout.maxHeight || menuLayout.shiftX)
            ? {
                ...(menuLayout.maxHeight ? { maxHeight: `${menuLayout.maxHeight}px` } : {}),
                ...(menuLayout.shiftX ? { transform: `translateX(${menuLayout.shiftX}px)` } : {}),
              }
            : undefined
        }
        className={
          open
            ? `chat-control-menu chat-composer__attachments${menuLayout.below ? " chat-control-menu--below" : ""}`
            : "chat-composer__quick"
        }
      >
        {open ? (
          <ComposerContextMenu
            language={language}
            disabled={disabled}
            onPickFiles={handlePickFiles}
            onPickFolders={
              onPickFolders
                ? () => {
                    void onPickFolders();
                  }
                : undefined
            }
            onMention={onMention}
            onSlashCommand={onSlashCommand}
            onAttachBrowserContext={onAttachBrowserContext}
            onClose={() => setOpen(false)}
          />
        ) : null}
        <ChatDictationButton
          language={language}
          disabled={disabled}
          adapter={dictationAdapter}
          menuOpen={open}
          onStart={() => setOpen(false)}
          onTranscript={onTranscript}
          onError={onError}
        />
        {open ? (
          <ChatContextRing
            usage={contextUsage}
            quota={accountQuota}
            language={language}
            onOpenQuota={
              onOpenQuota
                ? () => {
                    setOpen(false);
                    onOpenQuota();
                  }
                : undefined
            }
          />
        ) : null}
      </div>
    </div>
  );
}

function Composer({
  feed,
  snapshot,
  t,
  language,
  visible,
  takeFocus = true,
  hostId,
  agent,
  agentId,
  permission = "default",
  contextUsage,
  runningSummary,
  accountQuota,
  onOpenQuota,
  onAttachBrowserContext,
  dropFilesRef,
  draggingFiles = false,
  status,
  cannotSend,
  resumable = false,
  supportsSteer = false,
  availableCommands,
  compacting,
  events,
  stoppingState,
  onStoppingChange,
  hasOpenOverlay = false,
  onSearchFiles,
  onForkSideChat,
  dictationAdapter,
  onPermissionChange,
  permissionChangePending,
  textarea,
  spellCheck = true,
  composerControls,
  citations,
  onCitationsChange,
  onJumpToMessage,
  stashStore,
  snapShotClient,
  snapShotInvoke,
  onSent,
}: {
  feed: ChatFeed;
  snapshot?: ChatSnapshot;
  t: Copy;
  language: Language;
  visible: boolean;
  takeFocus?: boolean;
  hostId?: string;
  agent: string;
  agentId: string;
  permission?: NewSessionPermission;
  contextUsage?: ChatContextUsage;
  runningSummary?: ChatRunningSummary;
  accountQuota?: ProviderQuotaSnapshot;
  onOpenQuota?(): void;
  onAttachBrowserContext?(): void | Promise<void>;
  dropFilesRef: React.MutableRefObject<((files: readonly File[]) => void) | null>;
  draggingFiles?: boolean;
  status: ChatSnapshot["status"];
  cannotSend?: string;
  /** Stopped, and a message starts the Agent again (a structured chat). */
  resumable?: boolean;
  supportsSteer?: boolean;
  availableCommands?: readonly ChatSlashCommand[];
  compacting?: boolean;
  events?: readonly ChatEvent[];
  stoppingState?: boolean | { ms: number };
  onStoppingChange?(stopping: boolean): void;
  hasOpenOverlay?: boolean;
  onSearchFiles?(query: string): Promise<{ files: StructuredChatFileMatch[] }>;
  onForkSideChat?(options: { question?: string; upToEventId?: string }): void | Promise<void>;
  dictationAdapter?: DictationAdapter;
  onPermissionChange?(permission: NewSessionPermission): Promise<void>;
  permissionChangePending?: boolean;
  textarea: React.RefObject<HTMLTextAreaElement | null>;
  spellCheck?: boolean;
  composerControls?: ReactNode;
  citations: readonly ChatCitation[];
  onCitationsChange(next: ChatCitation[] | ((current: ChatCitation[]) => ChatCitation[])): void;
  onJumpToMessage(messageId: string): void;
  stashStore?: PromptStashStore;
  snapShotClient?: Partial<SnapShotClient>;
  snapShotInvoke?: SnapShotInvoke;
  onSent?: () => void;
}): React.JSX.Element {
  const store = useMemo(() => chatDraft(feed), [feed]);
  const activeStashStore = useMemo(() => stashStore ?? getSharedPromptStashStore(), [stashStore]);
  const scopeKey = feed.draftKey;
  const {
    text: draft,
    images,
    attachments: draftAttachments,
    sending,
    restoring,
    failed,
    error: deliveryError,
    pendingTarget,
  } = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const displayAgent = pendingTarget?.agent ? agentLabel(pendingTarget.agent) : agent;
  const [capturedSnapshots, setCapturedSnapshots] = useState<CapturedWindowSnapShot[]>([]);
  const appendCapturedSnapshot = useCallback((incoming: CapturedWindowSnapShot): void => {
    setCapturedSnapshots((current) => {
      if (current.some((item) => item.id === incoming.id)) return current;
      return [...current, incoming];
    });
  }, []);
  useEffect(() => {
    if (!visible || !takeFocus || typeof window === "undefined") return;
    const bridge = window as unknown as {
      moshi?: {
        on?: (ch: string, cb: (payload: unknown) => void) => (() => void) | void;
      };
      electronAPI?: {
        on?: (ch: string, cb: (payload: unknown) => void) => (() => void) | void;
      };
    };
    const unsubscribers: Array<() => void> = [];
    const handleIncoming = (payload: unknown, secondArg?: unknown): void => {
      const parsed = extractCapturedWindowSnapShot(payload) ?? extractCapturedWindowSnapShot(secondArg);
      if (parsed) appendCapturedSnapshot(parsed);
    };

    if (typeof bridge.moshi?.on === "function") {
      const unsub = bridge.moshi.on(WINDOW_SNAPSHOT_CAPTURED_CHANNEL, handleIncoming);
      if (typeof unsub === "function") unsubscribers.push(unsub);
    }
    if (typeof bridge.electronAPI?.on === "function" && bridge.electronAPI.on !== bridge.moshi?.on) {
      const unsub = bridge.electronAPI.on(WINDOW_SNAPSHOT_CAPTURED_CHANNEL, handleIncoming);
      if (typeof unsub === "function") unsubscribers.push(unsub);
    }

    const handleDomEvent = (event: Event): void => {
      handleIncoming((event as CustomEvent<unknown>).detail);
    };
    window.addEventListener(WINDOW_SNAPSHOT_CAPTURED_DOM_EVENT, handleDomEvent);
    unsubscribers.push(() => window.removeEventListener(WINDOW_SNAPSHOT_CAPTURED_DOM_EVENT, handleDomEvent));

    return () => {
      for (const unsub of unsubscribers) {
        try {
          unsub();
        } catch {
          // Ignore unsubscribe errors during teardown.
        }
      }
    };
  }, [visible, takeFocus, appendCapturedSnapshot]);
  const [stashOpen, setStashOpen] = useState(false);
  const [stashToast, setStashToast] = useState("");
  const [popupDismissed, setPopupDismissed] = useState(false);
  const [popupIndex, setPopupIndex] = useState(0);
  const [mentionFiles, setMentionFiles] = useState<StructuredChatFileMatch[]>([]);
  const [mentionLoading, setMentionLoading] = useState(false);

  const menuControl = useRef<ComposerMenuHandle>(null);
  const permissionTrigger = useRef<HTMLButtonElement>(null);
  const slashMenuId = useId();
  const slashQuery = useMemo(() => (popupDismissed ? undefined : extractSlashQuery(draft)), [draft, popupDismissed]);
  const chain = useMemo(
    () =>
      slashQuery === undefined
        ? []
        : draft
            .slice(0, draft.lastIndexOf("/"))
            .trim()
            .toLowerCase()
            .split(/\s+/u)
            .filter(Boolean)
            .map((name) => name.slice(1)),
    [draft, slashQuery],
  );
  const slashCandidates = useMemo(
    () =>
      buildSlashCandidates(slashQuery, availableCommands, {
        supportsSideChat: Boolean(onForkSideChat),
        supportsClear: Boolean(feed.clearContext),
        supportsCompact: Boolean(feed.compactContext),
        supportsControls: Boolean(composerControls),
        supportsPermissions: Boolean(onPermissionChange || feed.setPermission),
        supportsRewind: Boolean(feed.rewind),
        supportsQuota: Boolean(onOpenQuota),
        chain,
        language,
      }),
    [
      slashQuery,
      availableCommands,
      onForkSideChat,
      feed,
      composerControls,
      onPermissionChange,
      onOpenQuota,
      chain,
      language,
    ],
  );
  const mentionToken = useMemo(
    () => (!popupDismissed && slashCandidates.length === 0 && onSearchFiles ? extractMentionToken(draft) : undefined),
    [draft, popupDismissed, slashCandidates.length, onSearchFiles],
  );

  useEffect(() => {
    setPopupIndex(0);
  }, [slashQuery, mentionToken?.query]);

  useEffect(() => {
    if (!mentionToken || !onSearchFiles || !visible) {
      setMentionFiles([]);
      setMentionLoading(false);
      return;
    }
    let cancelled = false;
    setMentionLoading(true);
    const timer = setTimeout(() => {
      void onSearchFiles(mentionToken.query).then(
        (res) => {
          if (cancelled) return;
          setMentionFiles(Array.isArray(res?.files) ? res.files : []);
          setMentionLoading(false);
        },
        () => {
          if (cancelled) return;
          setMentionFiles([]);
          setMentionLoading(false);
        },
      );
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [mentionToken?.query, onSearchFiles, visible]);

  const applyMentionFile = useCallback(
    (file: StructuredChatFileMatch): void => {
      if (!mentionToken) return;
      const next = `${draft.slice(0, mentionToken.start)}@${file.relativePath} ${draft.slice(mentionToken.end)}`;
      store.setText(next);
      setPopupDismissed(true);
      textarea.current?.focus({ preventScroll: true });
    },
    [draft, mentionToken, store, textarea],
  );
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    if (!visible) {
      setStashOpen(false);
    }
  }, [visible]);
  const [stopping, setStopping] = useState(false);
  const [stopConfirmOpen, setStopConfirmOpen] = useState(false);
  const [stopGuarded, setStopGuarded] = useState(false);
  const [stopHint, setStopHint] = useState("");
  const stopGuardUntilRef = useRef(0);
  const stopGuardTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const stopHintTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [runningCommand, setRunningCommand] = useState(false);
  const [error, setError] = useState("");
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (toastTimer.current !== undefined) clearTimeout(toastTimer.current);
      if (stopGuardTimer.current !== undefined) clearTimeout(stopGuardTimer.current);
      if (stopHintTimer.current !== undefined) clearTimeout(stopHintTimer.current);
    };
  }, []);
  const armStopGuard = useCallback((): void => {
    stopGuardUntilRef.current = Date.now() + 650;
    setStopGuarded(true);
    setStopHint("");
    if (stopGuardTimer.current !== undefined) clearTimeout(stopGuardTimer.current);
    stopGuardTimer.current = setTimeout(() => {
      if (mountedRef.current) setStopGuarded(false);
    }, 650);
  }, []);
  const showStopHint = useCallback((message: string): void => {
    setStopHint(message);
    if (stopHintTimer.current !== undefined) clearTimeout(stopHintTimer.current);
    stopHintTimer.current = setTimeout(() => {
      if (mountedRef.current) setStopHint("");
    }, 1800);
  }, []);
  const showToast = useCallback((message: string): void => {
    setStashToast(message);
    if (toastTimer.current !== undefined) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => {
      if (mountedRef.current) setStashToast("");
    }, 2400);
  }, []);
  // Match the Bot composer. CSS field-sizing: content handles height natively where supported;
  // keep the synchronous JS fallback for older engines and jsdom.
  useLayoutEffect(() => {
    if (typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("field-sizing", "content")) {
      return;
    }
    const element = textarea.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
  }, [draft, textarea]);

  const sideCommand = onForkSideChat && parseSideChatCommand(draft);
  const clearCommand = Boolean(feed.clearContext) && parseClearCommand(draft);
  const compactCommand = Boolean(feed.compactContext) && /^\/compact(?:\s|$)/iu.test(draft.trim());
  const stopped = status === "stopped" && !resumable;
  const closed = status === "starting" || stopped || status === "unavailable";
  // Nothing can be typed into this Agent from here (none runs, it has no hooks): the box itself is
  // off. While it starts, a first message can be written already. A stopped structured chat takes
  // a message: sending starts its Agent again on the same conversation.
  const readOnly = stopped || status === "unavailable" || (status === "idle" && Boolean(cannotSend));

  const readClipboardFallback = useCallback(async (): Promise<ClipboardImageData | null> => {
    if (typeof window === "undefined" || typeof window.moshi?.invoke !== "function") return null;
    try {
      const res = await window.moshi.invoke<ClipboardImageData | null | undefined>(ipcChannels.clipboardReadImage);
      return res ?? null;
    } catch {
      return null;
    }
  }, []);

  const attachmentsCtrl = useComposerAttachments({
    hostId,
    disabled: readOnly || closed,
    language,
    items: draftAttachments,
    onItemsChange: (updater) => store.setAttachments(updater),
    externalCount: images.length,
    onReadClipboardImage: readClipboardFallback,
    onError: setError,
  });

  useEffect(() => {
    dropFilesRef.current = (files: readonly File[]) => {
      if (readOnly || closed) return;
      setError("");
      void attachmentsCtrl.addDroppedFiles(files);
    };
    return () => {
      dropFilesRef.current = null;
    };
  }, [attachmentsCtrl, closed, dropFilesRef, readOnly]);

  const combinedStripItems = useMemo<ComposerAttachment[]>(() => {
    const legacy: ComposerAttachment[] = images.map((image, idx) => ({
      id: `chat-img:${idx}:${image.preview}`,
      kind: "image",
      category: "image",
      name: image.name || t.image,
      sizeBytes: 0,
      status: "ready",
      previewUrl: image.preview,
    }));
    return [...legacy, ...attachmentsCtrl.attachments];
  }, [images, attachmentsCtrl.attachments, t.image]);

  const hasDraftContent =
    draft.trim() !== "" ||
    images.length > 0 ||
    attachmentsCtrl.attachments.length > 0 ||
    citations.length > 0 ||
    capturedSnapshots.length > 0;
  const composerStateView = useMemo(
    () =>
      projectChatStateView(
        deriveChatViewInputFromFeed({
          snapshot,
          status,
          events,
          runningSummary,
          draft: hasDraftContent,
          stopping: stoppingState ?? (stopping ? true : undefined),
          language,
          can: { voice: false },
        }),
        language,
      ),
    [snapshot, status, events, runningSummary, hasDraftContent, stoppingState, stopping, language],
  );
  const canSend =
    !runningCommand &&
    !compacting &&
    !sending &&
    (sideCommand ? true : !closed && !cannotSend && !restoring && !failed && hasDraftContent);
  const working = status === "working";
  const activeTurn = status === "working" || status === "waiting";
  const showStopButton = composerStateView.slots.includes("stop");
  const showSendButton = composerStateView.slots.includes("send") || composerStateView.slots.includes("send-off");
  const stopInProgress = stopping || Boolean(stoppingState);
  const forceStopAvailable = composerStateView.force;
  const hasActiveBackgroundWork = (runningSummary?.backgroundTaskCount ?? 0) + (runningSummary?.subagentCount ?? 0) > 0;
  useEffect(() => {
    if (!visible || !activeTurn || !hasActiveBackgroundWork) setStopConfirmOpen(false);
  }, [visible, activeTurn, hasActiveBackgroundWork]);
  useEffect(() => {
    if (!activeTurn && stopHint) setStopHint("");
  }, [activeTurn, stopHint]);
  const effectiveSetPermission =
    onPermissionChange ?? (feed.setPermission ? (next: NewSessionPermission) => feed.setPermission!(next) : undefined);
  const showPermissionPicker = typeof effectiveSetPermission === "function";
  const compactHint = language === "zh-CN" ? "⏎ 压缩当前会话上下文" : "⏎ Compact current session context";
  const commandHint = compactCommand ? compactHint : sideCommand ? t.sideHint : clearCommand ? t.clearHint : undefined;
  const note =
    error ||
    deliveryError ||
    stopHint ||
    cannotSend ||
    commandHint ||
    (!readOnly && !composerControls ? t.newline : undefined);

  const applyRestoredStash = useCallback(
    (entry: PromptStashEntry): void => {
      store.setText(entry.text);
      onCitationsChange([...entry.citations]);
      setStashOpen(false);
      showToast(t.draftRestored);
      textarea.current?.focus({ preventScroll: true });
    },
    [store, onCitationsChange, showToast, t.draftRestored, textarea],
  );

  const handleStashShortcut = (): void => {
    if (readOnly) return;
    const hasDraft = draft.trim().length > 0 || citations.length > 0;
    if (hasDraft) {
      const saved = activeStashStore.stash({ text: draft, citations: [...citations], scopeKey });
      if (!saved) return;
      store.setText("");
      onCitationsChange([]);
      setStashOpen(false);
      showToast(t.draftStashed);
      return;
    }
    const entries = activeStashStore.list({ scopeKey });
    if (entries.length === 1) {
      const restored = activeStashStore.popLatest(scopeKey);
      if (restored) applyRestoredStash(restored);
    } else if (entries.length > 1) {
      setStashOpen(true);
    }
  };

  const runLocalCommand = async (text: string): Promise<boolean> => {
    const command = /^\/([^\s]+)(?:\s+([\s\S]*))?$/u.exec(text.trim());
    if (!command) return false;
    const name = command[1]!.toLowerCase();
    const argument = command[2]?.trim();
    const zh = language === "zh-CN";
    let run: () => void | Promise<void>;
    let usesCitations = false;
    if (name === "compact" && feed.compactContext) {
      run = () => feed.compactContext!(argument || undefined);
    } else if (parseClearCommand(text) && feed.clearContext) {
      run = () => feed.clearContext!();
    } else if ((name === "btw" || name === "side") && onForkSideChat) {
      if (!argument) {
        setError(zh ? `请在 /${name} 后面补上问题` : `Add a question after /${name}`);
        return true;
      }
      usesCitations = citations.length > 0;
      run = () =>
        onForkSideChat({ question: usesCitations ? formatPromptWithCitations(argument, citations) : argument });
    } else if (name === "fork" && !argument && onForkSideChat) {
      run = () => onForkSideChat({});
    } else if (name === "rewind" && !argument && feed.rewind) {
      run = () => {
        const last = events?.findLast((row) => row.kind === "user" && !row.pending);
        if (!last) throw new Error(zh ? "还没有可回溯的用户消息" : "No user message to rewind");
        return feed.rewind!(last.id);
      };
    } else if (
      name === "usage" &&
      !argument &&
      onOpenQuota &&
      !availableCommands?.some((cmd) => cmd.name.replace(/^\/+/u, "").toLowerCase() === "usage")
    ) {
      run = onOpenQuota;
    } else if (!argument && (name === "context" || name === "model" || name === "effort") && composerControls) {
      run = () => {
        if (!menuControl.current) throw new Error(zh ? "当前会话没有可用的模型菜单" : "Model menu unavailable");
        menuControl.current.open(name);
      };
    } else if (name === "permissions" && !argument && showPermissionPicker) {
      run = () => {
        const trigger = permissionTrigger.current;
        if (!trigger || trigger.disabled) throw new Error(zh ? "当前无法调整权限" : "Permissions unavailable");
        if (trigger.getAttribute("aria-expanded") !== "true") trigger.click();
        trigger.focus({ preventScroll: true });
      };
    } else {
      return false;
    }
    if (images.length || draftAttachments.length || capturedSnapshots.length || (citations.length && !usesCitations)) {
      setError(zh ? "请先移除附件或引用，再执行此命令" : "Remove attachments or citations before running this command");
      return true;
    }
    setRunningCommand(true);
    setPopupDismissed(true);
    setError("");
    store.setText("");
    if (usesCitations) onCitationsChange([]);
    try {
      await run();
      if (name === "compact" || parseClearCommand(text)) onSent?.();
    } catch (reason) {
      if (!store.getSnapshot().text) store.setText(text);
      if (mountedRef.current) {
        if (usesCitations) onCitationsChange([...citations]);
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      if (mountedRef.current) setRunningCommand(false);
    }
    return true;
  };

  const send = async (retry = false, mode?: "queue" | "steer", submitted = draft): Promise<void> => {
    if (compacting || runningCommand) return;
    if (!retry && submitted.trimStart().startsWith("/") && (await runLocalCommand(submitted))) return;
    if (closed || cannotSend) return;
    setError("");
    if (retry) {
      if ((await store.send(feed, true, mode ? { mode } : undefined)) && mountedRef.current) {
        armStopGuard();
        onSent?.();
      }
      return;
    }

    const hasAttachments =
      attachmentsCtrl.attachments.length > 0 || attachmentsCtrl.hasPendingTasks() || attachmentsCtrl.hasUploading;
    const hasCitationsOrSnapshots = citations.length > 0 || capturedSnapshots.length > 0;

    if (hasAttachments || hasCitationsOrSnapshots) {
      let extraImages: ChatImage[] = [];
      let outgoingAttachments: Awaited<ReturnType<typeof buildOutgoingAttachments>>["attachments"] = [];

      if (hasAttachments) {
        const uploadCheck = await attachmentsCtrl.waitForPendingUploads();
        if (!mountedRef.current) return;
        if (!uploadCheck.ok) {
          setError(uploadCheck.error || (language === "en" ? "Attachment upload failed" : "附件上传失败"));
          return;
        }
        const outgoing = await buildOutgoingAttachments(uploadCheck.items);
        if (!mountedRef.current) return;
        extraImages = [...outgoing.images];
        outgoingAttachments = outgoing.attachments;
      }

      const pendingCitations = [...citations];
      const pendingSnapshots = [...capturedSnapshots];
      if (pendingSnapshots.length > 0) {
        for (const snap of pendingSnapshots) {
          const parsed = dataUrlToChatImage(snap.imageDataUrl, `${snap.appName || "window"}-snapshot.png`);
          if (parsed) {
            try {
              extraImages.push(await fitStructuredChatImage(parsed));
            } catch (reason) {
              if (mountedRef.current) {
                setError(reason instanceof Error ? reason.message : String(reason));
              }
              return;
            }
          }
        }
        if (!mountedRef.current) return;
      }

      const snapshotPrefix = pendingSnapshots.map((snap) => formatSnapShotForPrompt(snap)).join("\n\n");
      const baseText = pendingCitations.length > 0 ? formatPromptWithCitations(submitted, pendingCitations) : submitted;
      const formattedText = snapshotPrefix
        ? baseText.trim()
          ? `${snapshotPrefix}\n\n${baseText}`
          : snapshotPrefix
        : baseText;
      if (pendingCitations.length > 0) onCitationsChange([]);
      if (pendingSnapshots.length > 0) setCapturedSnapshots([]);
      const ok = await store.send(feed, false, {
        ...(mode ? { mode } : {}),
        ...(hasCitationsOrSnapshots ? { formattedText } : {}),
        ...(extraImages.length ? { extraImages } : {}),
        ...(outgoingAttachments.length ? { attachments: outgoingAttachments } : {}),
      });
      if (ok && mountedRef.current) {
        armStopGuard();
        onSent?.();
      } else if (!ok && mountedRef.current && !store.getSnapshot().failed) {
        if (pendingCitations.length > 0) {
          onCitationsChange((current) => (current.length === 0 ? pendingCitations : current));
        }
        if (pendingSnapshots.length > 0) {
          setCapturedSnapshots((current) => (current.length === 0 ? pendingSnapshots : current));
        }
      }
      return;
    }

    if ((await store.send(feed, false, mode ? { mode } : undefined)) && mountedRef.current) {
      armStopGuard();
      onSent?.();
    }
  };
  const applySlashCommand = (cmd: SlashMenuCandidate, tab = false): void => {
    const prefix = draft.slice(0, draft.lastIndexOf("/"));
    const complete = tab || completesSlashCommand(cmd, chain.length > 0);
    const text = `${prefix}/${cmd.name}`;
    setPopupDismissed(true);
    if (complete) {
      store.setText(`${text} `);
      textarea.current?.focus({ preventScroll: true });
    } else {
      const submitted = cmd.exact ? draft : text;
      store.setText(submitted);
      void send(false, undefined, submitted);
    }
  };
  const executeStop = async (): Promise<void> => {
    setStopConfirmOpen(false);
    setStopHint("");
    setStopping(true);
    onStoppingChange?.(true);
    setError("");
    try {
      await feed.stop();
    } catch (reason) {
      onStoppingChange?.(false);
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setStopping(false);
    }
  };
  const stop = async (bypassGuard = false): Promise<void> => {
    if (!bypassGuard && Date.now() < stopGuardUntilRef.current) {
      stopGuardUntilRef.current = 0;
      setStopGuarded(false);
      showStopHint(t.stopGuardedHint);
      return;
    }
    setStopHint("");
    if (hasActiveBackgroundWork && !stopConfirmOpen) {
      setStopConfirmOpen(true);
      return;
    }
    await executeStop();
  };
  const attach = (files: File[]): void => {
    setError("");
    const hasNativePath = files.some((file) => Boolean(getPathForDroppedFile(file)));
    if (hasNativePath) {
      void attachmentsCtrl.addDroppedFiles(files);
      return;
    }
    const fitting = files.filter((file) => {
      if (file.size <= MAX_IMAGE_BYTES) return true;
      setError(t.imageTooLarge);
      return false;
    });
    if (!fitting.length) return;
    try {
      if (!store.addImages(fitting)) setError(t.tooManyImages);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  const insertComposerPrefix = useCallback(
    (token: "@" | "/"): void => {
      const current = store.getSnapshot().text;
      const next =
        token === "/"
          ? current.trim()
            ? `/${current.replace(/^\/+/u, "")}`
            : "/"
          : current && !/\s$/u.test(current)
            ? `${current} @`
            : `${current}@`;
      setPopupDismissed(false);
      store.setText(next);
      textarea.current?.focus({ preventScroll: true });
    },
    [store, textarea],
  );

  return (
    <div className="chat-composer-stack">
      <PromptStashBar
        store={activeStashStore}
        scopeKey={scopeKey}
        language={language}
        open={stashOpen}
        onOpenChange={setStashOpen}
        toast={stashToast}
        hideWhenEmpty
        onRestore={applyRestoredStash}
      />
      {stopConfirmOpen ? (
        <div
          className="chat-stop-confirm"
          data-testid="stop-confirm-bar"
          role="alertdialog"
          aria-label={t.stopConfirmTitle}
          onKeyDown={(event) => {
            if (isImeComposing(event)) return;
            if (event.key === "Escape") {
              event.stopPropagation();
              setStopConfirmOpen(false);
            }
          }}
        >
          <span className="chat-stop-confirm__text">{t.stopConfirmTitle}</span>
          <div className="chat-stop-confirm__actions">
            <button type="button" className="chat-button" disabled={stopping} onClick={() => setStopConfirmOpen(false)}>
              {t.stopConfirmCancel}
            </button>
            <button
              type="button"
              className="chat-button chat-button--danger"
              disabled={stopping}
              onClick={() => void executeStop()}
            >
              {stopping ? t.stopping : t.stopConfirmProceed}
            </button>
          </div>
        </div>
      ) : null}
      {failed ? (
        <div className="chat-composer__failure">
          <small className="chat-composer__failed-message" title={failed.text}>
            {[failed.text, ...failed.images.map((image) => image.name)].filter(Boolean).join(" · ")}
          </small>
          <button
            type="button"
            className="chat-button"
            title={failed.text || failed.images.map((image) => image.name).join(", ")}
            disabled={closed || Boolean(cannotSend) || sending}
            onClick={() => void send(true)}
          >
            {t.retryPrevious}
          </button>
          <button type="button" className="chat-button" onClick={() => store.dismissFailure()}>
            {t.discardPrevious}
          </button>
        </div>
      ) : null}
      <div className={`chat-composer${readOnly ? " chat-composer--off" : ""}`}>
        {!readOnly && slashCandidates.length > 0 ? (
          <ChatSlashMenu
            candidates={slashCandidates}
            selectedIndex={Math.min(popupIndex, slashCandidates.length - 1)}
            language={language}
            id={slashMenuId}
            chained={chain.length > 0}
            onHighlight={setPopupIndex}
            onSelect={applySlashCommand}
          />
        ) : !readOnly && mentionToken ? (
          <ChatMentionMenu
            files={mentionFiles}
            loading={mentionLoading}
            selectedIndex={Math.min(popupIndex, Math.max(0, mentionFiles.length - 1))}
            language={language}
            onSelect={applyMentionFile}
          />
        ) : null}
        <CitationChips
          citations={citations}
          language={language}
          onChange={onCitationsChange}
          onJumpToMessage={onJumpToMessage}
        />
        {capturedSnapshots.length > 0 ? (
          <div className="chat-composer__snapshots" data-testid="chat-composer-snapshots">
            {capturedSnapshots.map((snapshot) => (
              <SnapShotCaptureChip
                key={snapshot.id}
                snapshot={snapshot}
                language={language}
                compact
                onRemove={(snapshotId) => {
                  setCapturedSnapshots((current) => current.filter((item) => item.id !== snapshotId));
                }}
              />
            ))}
          </div>
        ) : null}
        {combinedStripItems.length > 0 ? (
          <AttachmentStrip
            items={combinedStripItems}
            language={language}
            disabled={readOnly || closed}
            visible={visible}
            maxItems={MAX_IMAGES}
            onRemove={(id) => {
              if (id.startsWith("chat-img:")) {
                const idx = Number(id.split(":")[1]);
                const target = images[idx];
                if (target) store.removeImage(target);
              } else {
                attachmentsCtrl.removeAttachment(id);
              }
            }}
            onCancel={(id) => attachmentsCtrl.cancelAttachment(id)}
            onRetry={(id) => attachmentsCtrl.retryAttachment(id)}
            getLocalFile={attachmentsCtrl.getLocalFile}
          />
        ) : null}
        <textarea
          ref={textarea}
          data-chat="composer"
          value={draft}
          rows={1}
          disabled={readOnly}
          spellCheck={spellCheck}
          readOnly={compacting}
          aria-controls={slashCandidates.length ? slashMenuId : undefined}
          aria-activedescendant={
            slashCandidates.length ? `${slashMenuId}-${Math.min(popupIndex, slashCandidates.length - 1)}` : undefined
          }
          placeholder={
            compacting
              ? language === "zh-CN"
                ? "正在压缩上下文…"
                : "Compacting context…"
              : readOnly && cannotSend
                ? cannotSend
                : t.placeholder(displayAgent)
          }
          aria-label={t.placeholder(displayAgent)}
          onChange={(event) => {
            setPopupDismissed(false);
            setError("");
            store.setText(event.target.value);
          }}
          onPaste={(event) => {
            if (readOnly || closed) return;
            const files = [...(event.clipboardData?.files ?? [])];
            const hasNativePath = files.some((file) => Boolean(getPathForDroppedFile(file)));
            const supportedImages = files.filter((file) => IMAGE_TYPES.test(file.type));
            if (!hasNativePath && supportedImages.length > 0 && supportedImages.length === files.length) {
              event.preventDefault();
              attach(supportedImages);
              return;
            }
            setError("");
            attachmentsCtrl.pasteFromClipboard(event.clipboardData, () => event.preventDefault());
          }}
          onKeyDown={(event) => {
            // F22: Never send, autocomplete, or stop while an IME composition is active.
            if (isImeComposing(event)) return;
            if (slashCandidates.length > 0) {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setPopupIndex((i) => (i + 1) % slashCandidates.length);
                return;
              }
              if (event.key === "ArrowUp") {
                event.preventDefault();
                setPopupIndex((i) => (i - 1 + slashCandidates.length) % slashCandidates.length);
                return;
              }
              if (event.key === "Escape") {
                event.preventDefault();
                setPopupDismissed(true);
                return;
              }
              if (
                event.key === "Tab" ||
                (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey)
              ) {
                event.preventDefault();
                applySlashCommand(
                  slashCandidates[Math.min(popupIndex, slashCandidates.length - 1)]!,
                  event.key === "Tab",
                );
                return;
              }
            } else if (mentionToken && mentionFiles.length > 0) {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setPopupIndex((i) => (i + 1) % mentionFiles.length);
                return;
              }
              if (event.key === "ArrowUp") {
                event.preventDefault();
                setPopupIndex((i) => (i - 1 + mentionFiles.length) % mentionFiles.length);
                return;
              }
              if (event.key === "Escape") {
                event.preventDefault();
                setPopupDismissed(true);
                return;
              }
              if (
                event.key === "Tab" ||
                (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey)
              ) {
                event.preventDefault();
                applyMentionFile(mentionFiles[Math.min(popupIndex, mentionFiles.length - 1)]!);
                return;
              }
            }
            if (
              event.key === "Escape" &&
              !event.defaultPrevented &&
              showStopButton &&
              !stopConfirmOpen &&
              !stashOpen &&
              !hasOpenOverlay &&
              (!stopInProgress || forceStopAvailable)
            ) {
              event.preventDefault();
              void stop(true);
              return;
            }
            if (
              (event.metaKey || event.ctrlKey) &&
              !event.altKey &&
              !event.shiftKey &&
              event.key.toLowerCase() === "s"
            ) {
              event.preventDefault();
              handleStashShortcut();
              return;
            }
            // As in the Bot's message box: ⏎ sends, ⇧⏎ starts a new line, and nothing while an input method composes.
            if (event.key !== "Enter" || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return;
            event.preventDefault();
            void send();
          }}
        />
        <ComposerMenus.Provider
          value={{
            controls: menuControl,
            permission: permissionTrigger,
            autocomplete: Boolean(slashCandidates.length || mentionToken),
          }}
        >
          <div className="chat-composer__bar">
            <ComposerTools
              language={language}
              client={snapShotClient}
              invoke={snapShotInvoke}
              disabled={readOnly || closed}
              onAttach={attach}
              onPickFiles={() => {
                setError("");
                return attachmentsCtrl.pickFiles();
              }}
              onPickFolders={() => {
                setError("");
                return attachmentsCtrl.pickFolders();
              }}
              onMention={onSearchFiles ? () => insertComposerPrefix("@") : undefined}
              onSlashCommand={() => insertComposerPrefix("/")}
              onAttachBrowserContext={onAttachBrowserContext}
              onCaptured={(snapshot) => {
                appendCapturedSnapshot(snapshot);
                textarea.current?.focus({ preventScroll: true });
              }}
              dictationAdapter={dictationAdapter}
              onTranscript={(spoken) => {
                const current = store.getSnapshot().text;
                const joined = current.trim() ? `${current.trimEnd()} ${spoken}` : spoken;
                store.setText(joined);
                textarea.current?.focus({ preventScroll: true });
              }}
              onError={setError}
              contextUsage={composerControls ? undefined : contextUsage}
              accountQuota={accountQuota}
              onOpenQuota={onOpenQuota}
            />
            {showPermissionPicker ? (
              <ChatPermissionPicker
                agent={pendingTarget?.agent ?? agentId}
                permission={permission}
                language={language}
                disabled={permissionChangePending || (!onPermissionChange && (stopped || status === "unavailable"))}
                onChange={(next) => effectiveSetPermission!(next)}
                onError={setError}
              />
            ) : null}
            {working && supportsSteer && !sideCommand ? (
              <button
                type="button"
                className="chat-composer__steer"
                aria-label={t.steerNow}
                title={t.steerNow}
                disabled={!canSend}
                onClick={() => void send(false, "steer")}
              >
                <MicroSteerIcon size={13} className="chat-composer__steer-icon" />
                <span>{t.steerNow}</span>
              </button>
            ) : null}
            <div className="chat-composer__spacer">
              {note ? (
                <small
                  className="chat-composer__note"
                  role={error || deliveryError ? "alert" : stopHint ? "status" : undefined}
                  title={note}
                >
                  {note}
                </small>
              ) : null}
            </div>
            {composerControls}
            {showStopButton ? (
              <button
                type="button"
                data-chat="stop"
                data-force={forceStopAvailable ? "true" : undefined}
                className={`chat-composer__stop${stopGuarded ? " chat-composer__stop--guarded" : ""}`}
                aria-label={forceStopAvailable ? t.forceStop : stopInProgress ? t.stopping : t.stop}
                title={forceStopAvailable ? t.forceStop : t.stop}
                disabled={stopInProgress && !forceStopAvailable}
                onClick={() => void stop(forceStopAvailable)}
              >
                <StopIcon />
              </button>
            ) : null}
            {showSendButton ? (
              <button
                type="button"
                data-chat="send"
                className="chat-composer__send"
                aria-label={sending ? t.sending : t.send}
                title={t.send}
                disabled={!canSend}
                onClick={() => void send()}
              >
                <SendIcon />
              </button>
            ) : null}
          </div>
        </ComposerMenus.Provider>
        <ComposerIdleScene
          eligible={
            visible &&
            !readOnly &&
            !activeTurn &&
            status !== "starting" &&
            !hasActiveRunningItems(runningSummary) &&
            !draft.trim() &&
            images.length === 0 &&
            attachmentsCtrl.attachments.length === 0 &&
            capturedSnapshots.length === 0 &&
            citations.length === 0 &&
            slashCandidates.length === 0 &&
            !mentionToken &&
            !draggingFiles
          }
        />
      </div>
    </div>
  );
}
