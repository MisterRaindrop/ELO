/*
 * A conversation shown as chat, after Orca's native chat (https://github.com/stablyai/orca,
 * src/renderer/src/components/native-chat: the transcript, its tool lines and question cards, the
 * composer and its stop button). It only ever sees a ChatFeed, so a chat over an Agent in a
 * terminal and a structured chat show the same way.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { terminalAgent } from "../../../shared/agent-catalog";
import type { CheckpointDiffResult, CheckpointRestoreResult } from "../../../shared/checkpoints";
import type { Language, NewSessionPermission } from "../../../shared/contracts";
import { ipcChannels } from "../../../shared/contracts";
import { MAX_ATTACHED_IMAGES } from "../../../shared/image-limits";
import type { PromptLinkDraft } from "../../../shared/prompt-links";
import type { ProviderQuotaSnapshot } from "../../../shared/rate-limits";
import { formatSnapShotForPrompt, type CapturedWindowSnapShot } from "../../../shared/window-snapshots";
import { RichText } from "../bot/ExecutionViews";
import { PaperclipIcon, PlusIcon, SendIcon, StopIcon } from "../bot/workspace/workspace-icons";
import { ImageLightbox } from "../components/ImageLightbox";
import { AgentGlyph } from "../shell/icons";
import type { ChatContextUsage, ChatEvent, ChatFeed, ChatPrompt, ChatSlashCommand, ChatSnapshot } from "./chat-feed";
import { ChatContextRing } from "./ChatContextRing";
import { ChatDictationButton, type DictationAdapter } from "./ChatDictationButton";
import { ChatDiffView } from "./ChatDiffView";
import { ChatFindBar } from "./ChatFindBar";
import { ChatMentionMenu, extractMentionToken } from "./ChatMentionMenu";
import { ChatPermissionPicker } from "./ChatPermissionPicker";
import { ChatPlanDock } from "./ChatPlanDock";
import { buildSlashCandidates, ChatSlashMenu, extractSlashQuery, type SlashMenuCandidate } from "./ChatSlashMenu";
import type { StructuredChatFileMatch } from "./structured-chat-feed";
import { chatDraft } from "./chat-draft";
import { TurnActivityCard } from "./TurnActivityCard";
import { ChatMessageActions, type RewindOutcome } from "./ChatMessageActions";
import { ChatMarkdownContent, extractMcpAppFromToolOutput, type McpAppChatHandlers } from "./ChatMarkdownContent";
import { McpAppCard } from "./McpAppCard";
import {
  SnapShotCaptureButton,
  SnapShotCaptureChip,
  type SnapShotClient,
  type SnapShotInvoke,
} from "./SnapShotCaptureChip";
import { ChatQueueBar } from "./ChatQueueBar";
import { ChatRecoveryBar } from "./ChatRecoveryBar";
import { CitationChips } from "./CitationChips";
import { CitationSelectionBar } from "./CitationSelectionBar";
import { GuestMessageRequestBar } from "./GuestMessageRequestBar";
import {
  GuestShareModal,
  type GuestLinkTransport,
  type PendingGuestMessage,
} from "./GuestShareModal";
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
  projectChatRows,
  rowKey,
  summarizeToolRun,
  toolFileTarget,
  toolInlineDiff,
  toolInputText,
  toolSummary,
  type ChatRow,
  type ToolChatRow,
  type ToolRunRow,
} from "./chat-rows";
import { useVirtualRows } from "./use-virtual-rows";
import "./chat-view.css";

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
  /** Called when the user clicks a file target in a tool row to open/preview it. */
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
    typeof candidate.id === "string"
    && candidate.id.trim().length > 0
    && typeof candidate.appName === "string"
    && typeof candidate.windowTitle === "string"
    && typeof candidate.width === "number"
    && Number.isFinite(candidate.width)
    && typeof candidate.height === "number"
    && Number.isFinite(candidate.height)
    && typeof candidate.capturedAt === "number"
    && Number.isFinite(candidate.capturedAt)
    && typeof candidate.imageDataUrl === "string"
    && candidate.imageDataUrl.length > 0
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
  return /^\/clear$/iu.test(raw.trim());
}

/** Rows drawn at first and added per 「加载更早的消息」; older ones wait above. */
const PAGE_ROWS = 150;
const TOP = "\u0000top";
const IMAGE_TYPES = /^image\/(?:png|jpeg|gif|webp)$/u;
const MAX_IMAGES = MAX_ATTACHED_IMAGES;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

const copy = {
  "zh-CN": {
    region: "聊天", earlier: "加载更早的消息", loadingEarlier: "正在加载…",
    working: "正在工作…", waiting: "等你回答", starting: "正在连接 Agent…", stopped: "Agent 已停止", unavailable: "无法显示聊天",
    empty: "还没有对话。", emptyHint: "在下面输入消息开始。", latest: "回到最新",
    placeholder: (agent: string) => `给 ${agent} 发消息`, send: "发送", stop: "停止", stopping: "正在停止…", sending: "发送中…",
    newline: "⏎ 发送 · ⇧⏎ 换行", removeImage: "移去图片", previewImage: "放大查看图片", image: "图片",
    add: "附件与工具", attachImage: "添加图片",
    imageCount: (count: number) => `${count} / ${MAX_IMAGES} 张图片`,
    submit: "提交", openTerminal: "切到终端", thinking: "思考过程", result: "工具输出", input: "输入", output: "输出", failed: "失败",
    tooManyImages: `一次最多 ${MAX_IMAGES} 张图片`, imageTooLarge: "图片超过 20 MB",
    retryPrevious: "重试上一条", discardPrevious: "丢弃上一条",
    multi: "可多选", ownAnswer: "或者写下你的回答…", ownReply: "或者告诉 Agent 该怎么做（会拒绝这一步）…", reply: "回复",
    sideChat: "侧聊", handoff: "压缩交接", continueInTerminal: "在终端继续", continueInChat: "在聊天继续",
    steerNow: "插队发送", sideHint: "⏎ 新建侧聊（不打断当前对话）", clearHint: "⏎ 清空上下文并开始新阶段（保留历史记录）",
    draftStashed: "草稿已暂存", draftRestored: "已恢复草稿",
    share: "分享", reconnect: "重新连接", reconnecting: "正在连接…",
    permissionRestartNotice: "权限已修改，需重新连接当前 Agent 后生效。",
    pendingSubmissionNotice: "上一条消息的送达状态尚未确认，请核对上方记录后再决定是否继续。",
    openFile: "打开文件", earlierSteps: (count: number) => `前 ${count} 步已折叠`,
    approvedBadge: "已批准", deniedBadge: "已拒绝",
  },
  en: {
    region: "Chat", earlier: "Load earlier messages", loadingEarlier: "Loading…",
    working: "Working…", waiting: "Waiting for you", starting: "Connecting to the Agent…", stopped: "The Agent stopped", unavailable: "The chat cannot be shown",
    empty: "No conversation yet.", emptyHint: "Type a message below to start.", latest: "Jump to latest",
    placeholder: (agent: string) => `Message ${agent}`, send: "Send", stop: "Stop", stopping: "Stopping…", sending: "Sending…",
    newline: "⏎ send · ⇧⏎ new line", removeImage: "Remove image", previewImage: "Preview image", image: "Image",
    add: "Attachments and tools", attachImage: "Attach image",
    imageCount: (count: number) => `${count} / ${MAX_IMAGES} images`,
    submit: "Submit", openTerminal: "Show terminal", thinking: "Thinking", result: "Tool output", input: "Input", output: "Output", failed: "failed",
    tooManyImages: `At most ${MAX_IMAGES} images at a time`, imageTooLarge: "The image is over 20 MB",
    retryPrevious: "Retry previous message", discardPrevious: "Discard previous message",
    multi: "Choose any", ownAnswer: "Or write your own answer…", ownReply: "Or tell the Agent what to do instead (refuses this step)…", reply: "Reply",
    sideChat: "Side chat", handoff: "Handoff", continueInTerminal: "Continue in terminal", continueInChat: "Continue in chat",
    steerNow: "Steer now", sideHint: "⏎ Fork side chat (parent keeps running)", clearHint: "⏎ Clear agent context epoch (keeps visual history)",
    draftStashed: "Draft stashed", draftRestored: "Draft restored",
    share: "Share", reconnect: "Reconnect", reconnecting: "Reconnecting…",
    permissionRestartNotice: "Permission changed; reconnect the Agent to apply.",
    pendingSubmissionNotice: "Previous message delivery is unconfirmed. Check the transcript before retrying.",
    openFile: "Open file", earlierSteps: (count: number) => `${count} earlier step${count === 1 ? "" : "s"} collapsed`,
    approvedBadge: "Approved", deniedBadge: "Denied",
  },
} as const;

type Copy = (typeof copy)[Language];

export function agentLabel(agent: string): string {
  const catalog = terminalAgent(agent);
  if (catalog) return catalog.label;
  const name = agent.toLowerCase();
  const byLower = terminalAgent(name);
  if (byLower) return byLower.label;
  return name.includes("claude") ? "Claude Code" : name.includes("codex") ? "Codex" : agent || "Agent";
}

function agentKind(agent: string): string {
  const catalog = terminalAgent(agent);
  if (catalog) return catalog.id;
  const name = agent.toLowerCase();
  const byLower = terminalAgent(name);
  if (byLower) return byLower.id;
  return name.includes("claude") ? "claude" : name.includes("codex") ? "codex" : "terminal";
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
  feed, language, visible = true, takeFocus, revealPromptRequest, onPromptRevealed, appearance, composerControls, onOpenTerminal,
  onForkSideChat, onHandoff, onContinueInTerminal, onContinueInChat, fetchCheckpointDiff, restoreCheckpoint, stashStore,
  threadId, environmentId, repo, guestLinkTransport, guestShareBaseUrl, pendingGuestMessages,
  onApproveGuestMessage, onDismissGuestMessage, initialPromptLink, mcpAppHandlers, snapShotClient, snapShotInvoke,
  accountQuota, onOpenQuota, showHeader = true, openShareRequest, onShareOpened, cwd, onOpenFile, onSearchFiles,
  dictationAdapter, onPermissionChange, permissionChangePending,
}: ChatViewProps): React.JSX.Element {
  const acceptGlobalSnapshots = takeFocus !== false;
  const t = copy[language];
  const [snapshot, setSnapshot] = useState<ChatSnapshot | undefined>(() => (visible ? feed.getSnapshot?.() : undefined));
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
      if (previous?.status === "working" && next.status === "working"
        && !previous.prompt && !next.prompt && !previous.recovery && !next.recovery
        && previous.cannotSend === next.cannotSend && previous.hasEarlier === next.hasEarlier
        && previous.events !== next.events && previous.events.length === next.events.length
        && previous.events.at(-1)?.id === next.events.at(-1)?.id && typeof window.requestAnimationFrame === "function") {
        frame ??= window.requestAnimationFrame(() => {
          frame = undefined;
          setSnapshot(latest);
        });
      } else {
        cancelFrame();
        setSnapshot(next);
      }
    });
    return () => { cancelFrame(); unsubscribe(); };
  }, [feed, visible]);

  const { history, tail } = useMemo(() => projectChatRows(snapshot?.events ?? []), [snapshot?.events]);
  const rows = useMemo(() => (tail ? [...history, tail] : history), [history, tail]);
  const eventToRowKey = useMemo(() => buildEventToRowKeyMap(rows), [rows]);
  const disclosureMap = useMemo(() => getDisclosureStore(feed), [feed, feed.draftKey]);
  const [disclosureVersion, setDisclosureVersion] = useState(0);
  const getRowDisclosure = useCallback((key: string): boolean | undefined => disclosureMap.get(key), [disclosureMap, disclosureVersion]);
  const setRowDisclosure = useCallback((key: string, open: boolean): void => {
    setDisclosureEntry(disclosureMap, key, open);
    setDisclosureVersion((v) => v + 1);
  }, [disclosureMap]);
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
  const historyIndex = useMemo(() => firstKey && firstKey !== TOP
    ? history.findIndex((row) => rowKey(row) === firstKey) : -1, [firstKey, history]);
  const found = historyIndex < 0 && firstKey && tail && firstKey === rowKey(tail) ? history.length : historyIndex;
  const rowCount = history.length + (tail ? 1 : 0);
  const firstIndex = firstKey === TOP ? 0 : found >= 0 ? found : Math.max(0, rowCount - PAGE_ROWS);
  const firstShown = (history[firstIndex] ?? tail) ? rowKey((history[firstIndex] ?? tail)!) : undefined;
  const visibleRows = useMemo(() => rows.slice(firstIndex), [rows, firstIndex]);
  const visibleRowKeys = useMemo(() => visibleRows.map((row) => rowKey(row)), [visibleRows]);

  // Sticky to the bottom: new rows keep it there unless the reader scrolled up.
  const scroller = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  const programmaticBottomTop = useRef<number | null>(null);
  const [awayFromLatest, setAwayFromLatest] = useState(false);
  const [earlier, setEarlier] = useState<{ loading: boolean; error?: string }>({ loading: false });
  const [anchor, setAnchor] = useState<{ key: string; offset: number }>();
  const [pendingJumpId, setPendingJumpId] = useState<string | null>(null);
  const { window: virtualWindow, onScrollMetrics } = useVirtualRows(
    visibleRowKeys,
    scroller,
    column,
    !awayFromLatest,
    pendingJumpId ?? (anchor?.key !== firstShown ? anchor?.key : undefined),
  );
  const renderedRows = useMemo(
    () => (virtualWindow.virtualized ? visibleRows.slice(virtualWindow.startIndex, virtualWindow.endIndex) : visibleRows),
    [visibleRows, virtualWindow.virtualized, virtualWindow.startIndex, virtualWindow.endIndex],
  );
  const rowTop = (key: string): number | undefined => {
    const element = [...scroller.current?.querySelectorAll<HTMLElement>("[data-row]") ?? []].find((candidate) => candidate.dataset.row === key);
    return element ? element.offsetTop : undefined;
  };
  const pinToBottom = useCallback((element: HTMLDivElement | null): void => {
    if (!element) return;
    const before = element.scrollTop;
    element.scrollTop = element.scrollHeight;
    const after = element.scrollTop;
    if (after !== before) programmaticBottomTop.current = after;
    if (element.clientHeight > 0) onScrollMetrics(after, element.clientHeight);
  }, [onScrollMetrics]);
  const toBottom = useCallback((): void => {
    pinToBottom(scroller.current);
  }, [pinToBottom]);
  const previousFeed = useRef(feed);
  useLayoutEffect(() => {
    if (previousFeed.current === feed) return;
    previousFeed.current = feed;
    stuck.current = true;
    programmaticBottomTop.current = null;
    setAwayFromLatest(false);
    setFirstKey(undefined);
    setAnchor(undefined);
    if (visible) {
      const next = feed.getSnapshot?.();
      if (next) setSnapshot(next);
    }
  }, [feed, visible]);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    if (anchor) {
      if (firstShown !== anchor.key) {
        // Rows came in above: the row the reader saw stays where it was.
        const top = rowTop(anchor.key);
        if (top !== undefined) {
          programmaticBottomTop.current = null;
          element.scrollTop = top - anchor.offset;
          onScrollMetrics(element.scrollTop, element.clientHeight);
        }
        setAnchor(undefined);
        return;
      }
      // Still loading: hold still. Loaded and nothing came: let go, without moving.
      if (earlier.loading) return;
      setAnchor(undefined);
    }
    if (stuck.current) pinToBottom(element);
  }, [
    visibleRows,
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
    onScrollMetrics,
    pinToBottom,
  ]);
  useLayoutEffect(() => {
    if (visible && stuck.current) toBottom();
  }, [visible, toBottom]);
  useEffect(() => {
    // The message box growing, an image loading: stay at the bottom if that is where the reader was.
    const element = scroller.current, content = column.current;
    if (!element || !content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (stuck.current && !anchor) pinToBottom(element);
    });
    observer.observe(content);
    observer.observe(element);
    return () => observer.disconnect();
  }, [anchor, pinToBottom]);

  const showEarlier = async (): Promise<void> => {
    const first = firstShown;
    const element = scroller.current;
    const top = first ? rowTop(first) : undefined;
    if (first && element && top !== undefined) {
      stuck.current = false;
      setAwayFromLatest(true);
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
  useEffect(() => {
    if (visible && takeFocus) textarea.current?.focus({ preventScroll: true });
  }, [visible, takeFocus]);

  const revealedPrompt = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!visible || !snapshot?.prompt || revealPromptRequest === undefined || revealedPrompt.current === revealPromptRequest) return;
    const prompt = scroller.current?.querySelector<HTMLElement>(".chat-prompt");
    if (prompt) {
      revealedPrompt.current = revealPromptRequest;
      prompt.scrollIntoView?.({ block: "start" });
      prompt.focus({ preventScroll: true });
      onPromptRevealed?.(revealPromptRequest);
    }
  }, [visible, snapshot?.prompt?.id, revealPromptRequest, onPromptRevealed]);

  const handleEditFromHere = useCallback(async (event: ChatEvent, outcome?: RewindOutcome): Promise<void> => {
    if (outcome?.rewindConversation && feed.rewind) {
      await feed.rewind(event.id);
    }
    chatDraft(feed).setText(event.text);
    textarea.current?.focus({ preventScroll: true });
  }, [feed]);

  const handleForkFromMessage = useCallback((event: ChatEvent): void | Promise<void> => {
    return onForkSideChat?.({ upToEventId: event.id });
  }, [onForkSideChat]);

  const [citations, setCitationsState] = useState<ChatCitation[]>(() => readDraftCitations(feed));
  useEffect(() => {
    setCitationsState(readDraftCitations(feed));
  }, [feed, feed.draftKey]);

  const setCitations = useCallback((next: ChatCitation[] | ((current: ChatCitation[]) => ChatCitation[])): void => {
    setCitationsState((current) => {
      const resolved = typeof next === "function" ? next(current) : next;
      writeDraftCitations(feed, resolved);
      return resolved;
    });
  }, [feed]);

  const handleAddCitation = useCallback((citation: ChatCitation): void => {
    setCitations((current) => [...current, citation]);
    textarea.current?.focus({ preventScroll: true });
  }, [setCitations]);

  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => {
    if (flashTimer.current !== undefined) clearTimeout(flashTimer.current);
  }, []);

  const focusMessageElement = useCallback((messageId: string, behavior: ScrollBehavior = "smooth"): boolean => {
    const target = [...(scroller.current?.querySelectorAll<HTMLElement>("[data-row]") ?? [])]
      .find((candidate) => candidate.dataset.row === messageId);
    if (!target) return false;
    stuck.current = false;
    target.scrollIntoView?.({ behavior, block: "center" });
    target.classList.remove("chat-row--citation-flash");
    void target.offsetWidth;
    target.classList.add("chat-row--citation-flash");
    if (flashTimer.current !== undefined) clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => {
      target.classList.remove("chat-row--citation-flash");
    }, 1200);
    return true;
  }, []);

  const handleJumpToMessage = useCallback((messageId: string): void => {
    const targetRowKey = eventToRowKey.get(messageId) ?? messageId;
    if (targetRowKey !== messageId) {
      setRowDisclosure(targetRowKey, true);
    }
    if (focusMessageElement(targetRowKey)) return;
    const index = rows.findIndex((row) => rowKey(row) === targetRowKey);
    if (index < 0) return;
    if (index < firstIndex) setFirstKey(targetRowKey);
    stuck.current = false;
    setAwayFromLatest(true);
    setAnchor(undefined);
    setPendingJumpId(targetRowKey);
  }, [eventToRowKey, setRowDisclosure, focusMessageElement, rows, firstIndex]);

  useLayoutEffect(() => {
    if (!pendingJumpId) return;
    // Do not animate through unmounted rows. Keep the new window after the jump.
    const element = scroller.current;
    if (element && focusMessageElement(pendingJumpId, "instant")) {
      onScrollMetrics(element.scrollTop, element.clientHeight);
    }
    setPendingJumpId(null);
  }, [pendingJumpId, focusMessageElement, onScrollMetrics]);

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
      typeof initialPromptLink === "string"
        ? parseIncomingPromptLinkValue(initialPromptLink)
        : initialPromptLink,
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

  const handleUsePromptLinkDraft = useCallback((draft: PromptLinkDraft): void => {
    const nextText = draft.prompt ?? (draft.pr ? draft.pr : "");
    draftStore.setText(nextText);
    setPromptLinkDraft(null);
    textarea.current?.focus({ preventScroll: true });
  }, [draftStore]);

  const handleApproveGuest = useCallback(async (message: PendingGuestMessage): Promise<void> => {
    setInternalPendingGuestMessages((prev) => prev.filter((item) => item.id !== message.id));
    if (onApproveGuestMessage) {
      await onApproveGuestMessage(message);
    } else if (message.text.trim()) {
      await feed.send(message.text, []);
    }
  }, [feed, onApproveGuestMessage]);

  const handleDismissGuest = useCallback(async (message: PendingGuestMessage): Promise<void> => {
    setInternalPendingGuestMessages((prev) => prev.filter((item) => item.id !== message.id));
    await onDismissGuestMessage?.(message);
  }, [onDismissGuestMessage]);

  const resolvedMcpAppHandlers = useMemo<McpAppChatHandlers>(() => {
    const getInvoke = (): (<T = unknown>(channel: string, payload?: unknown) => Promise<T>) | undefined => {
      if (typeof window === "undefined") return undefined;
      if (typeof window.moshi?.invoke === "function") {
        return (channel, payload) => window.moshi.invoke(channel, payload);
      }
      const electronApi = (window as unknown as { electronAPI?: { invoke?: <T = unknown>(channel: string, payload?: unknown) => Promise<T> } }).electronAPI;
      if (typeof electronApi?.invoke === "function") {
        return (channel, payload) => electronApi.invoke!(channel, payload);
      }
      return undefined;
    };

    return {
      onCallTool: mcpAppHandlers?.onCallTool ?? (async (request) => {
        const invoker = getInvoke();
        if (!invoker) throw new Error("MCP tool bridge unavailable");
        return invoker("mcp:call-tool", request);
      }),
      onPostMessage: mcpAppHandlers?.onPostMessage ?? (async (text) => {
        if (text.trim()) {
          await feed.send(text, []);
        }
      }),
      onOpenLink: mcpAppHandlers?.onOpenLink ?? (async (url) => {
        const invoker = getInvoke();
        if (!invoker) throw new Error("Link handler unavailable");
        return invoker(ipcChannels.externalOpen, { url });
      }),
      onFetchHtml: mcpAppHandlers?.onFetchHtml ?? (async (descriptor) => {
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
  useEffect(() => {
    if (!visible) setFindOpen(false);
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
  const status = snapshot?.status ?? "starting";
  const agent = agentLabel(snapshot?.agent ?? "");
  const earlierAvailable = firstIndex > 0 || Boolean(snapshot?.hasEarlier);
  return (
    <section className={`chat-view${hasHeader ? " chat-view--with-header" : ""}`} style={appearanceStyle(appearance)} data-matching-terminal={appearance?.terminal ? "true" : undefined} aria-label={t.region}>
      <ChatFindBar
        open={findOpen && visible}
        events={snapshot?.events ?? []}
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
            <button type="button" className="chat-view__header-btn" disabled={headerBusy} onClick={() => void runHeaderAction(() => onForkSideChat({}))}>
              {t.sideChat}
            </button>
          ) : null}
          {onHandoff ? (
            <button type="button" className="chat-view__header-btn" disabled={headerBusy} onClick={() => void runHeaderAction(() => onHandoff("chat"))}>
              {t.handoff}
            </button>
          ) : null}
          {onContinueInTerminal ? (
            <button type="button" className="chat-view__header-btn" disabled={headerBusy} onClick={() => void runHeaderAction(onContinueInTerminal)}>
              {t.continueInTerminal}
            </button>
          ) : null}
          {onContinueInChat ? (
            <button type="button" className="chat-view__header-btn" disabled={headerBusy} onClick={() => void runHeaderAction(onContinueInChat)}>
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
        ref={scroller}
        onScroll={(event) => {
          const element = event.currentTarget;
          const expectedProgrammatic = programmaticBottomTop.current;
          if (expectedProgrammatic !== null) {
            programmaticBottomTop.current = null;
            if (stuck.current && Math.abs(element.scrollTop - expectedProgrammatic) <= 2) {
              if (element.scrollHeight - element.scrollTop - element.clientHeight >= 48) {
                pinToBottom(element);
              } else {
                onScrollMetrics(element.scrollTop, element.clientHeight);
              }
              return;
            }
          }
          const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
          stuck.current = atBottom;
          setAwayFromLatest(!atBottom);
          onScrollMetrics(element.scrollTop, element.clientHeight);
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
              <strong>{status === "starting" ? t.starting : status === "unavailable" ? t.unavailable : status === "stopped" ? t.stopped : t.empty}</strong>
              <p>{snapshot?.reason ?? (status === "idle" ? t.emptyHint : "")}</p>
              {status === "stopped" && typeof feed.reconnect === "function" ? (
                <button type="button" className="chat-button chat-button--primary" disabled={reconnecting} onClick={() => void handleReconnect()}>
                  {reconnecting ? t.reconnecting : t.reconnect}
                </button>
              ) : null}
              {reconnectError ? <p className="chat-prompt__error" role="alert">{reconnectError}</p> : null}
            </div>
          ) : null}
          {virtualWindow.topSpacerPx > 0 ? (
            <div className="chat-view__virtual-spacer" aria-hidden="true" style={{ height: virtualWindow.topSpacerPx }} />
          ) : null}
          {renderedRows.map((row) => {
            const key = rowKey(row);
            return (
              <Row
                key={key}
                row={row}
                t={t}
                language={language}
                cwd={cwd}
                streaming={Boolean(tail && key === rowKey(tail) && status === "working")}
                disclosureOpen={getRowDisclosure(key)}
                getDisclosure={getRowDisclosure}
                onSetDisclosure={setRowDisclosure}
                onOpenFile={onOpenFile}
                onEditFromHere={handleEditFromHere}
                canRewindConversation={typeof feed.rewind === "function" && status !== "working" && status !== "waiting"}
                onForkFromHere={onForkSideChat ? handleForkFromMessage : undefined}
                fetchCheckpointDiff={fetchCheckpointDiff}
                restoreCheckpoint={restoreCheckpoint}
                mcpAppHandlers={resolvedMcpAppHandlers}
              />
            );
          })}
          {virtualWindow.bottomSpacerPx > 0 ? (
            <div className="chat-view__virtual-spacer" aria-hidden="true" style={{ height: virtualWindow.bottomSpacerPx }} />
          ) : null}
          {snapshot?.prompt ? (
            <PromptCard key={snapshot.prompt.id} prompt={snapshot.prompt} t={t}
              onAnswer={(optionIds, text) => text === undefined ? feed.answer(snapshot.prompt!.id, optionIds) : feed.answer(snapshot.prompt!.id, optionIds, text)} onOpenTerminal={onOpenTerminal} />
          ) : null}
        </div>
      </div>
      <CitationSelectionBar
        containerRef={scroller}
        language={language}
        assistantLabel={agent}
        onCite={handleAddCitation}
      />
      <footer className="chat-view__dock">
        {awayFromLatest ? (
          <button type="button" className="chat-view__latest" onClick={() => {
            stuck.current = true;
            setAwayFromLatest(false);
            toBottom();
          }}>{t.latest} ↓</button>
        ) : null}
        <StatusLine
          snapshot={snapshot}
          t={t}
          visible={visible}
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
        <ChatPlanDock plan={snapshot?.plan} language={language} />
        <ChatRecoveryBar snapshot={snapshot} feed={feed} language={language} />
        <ChatQueueBar
          queuedMessages={snapshot?.queuedMessages}
          queuePaused={snapshot?.queuePaused}
          queuePauseReason={snapshot?.queuePauseReason}
          supportsSteer={snapshot?.supportsSteer}
          language={language}
          onReorder={feed.queueReorder ? (id, toIndex) => feed.queueReorder!(id, toIndex) : undefined}
          onEdit={feed.queueEdit ? (id, text) => feed.queueEdit!(id, text) : undefined}
          onRemove={feed.queueRemove ? (id) => feed.queueRemove!(id) : undefined}
          onSteer={feed.queueSteer ? (id) => feed.queueSteer!(id) : undefined}
          onSendAll={feed.queueSendAll ? () => feed.queueSendAll!() : undefined}
          onResume={feed.queueResume ? () => feed.queueResume!() : undefined}
        />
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
        <Composer
          key={feed.draftKey}
          feed={feed}
          t={t}
          language={language}
          visible={visible}
          takeFocus={acceptGlobalSnapshots}
          agent={agent}
          agentId={snapshot?.agent ?? ""}
          permission={snapshot?.permission ?? "default"}
          contextUsage={snapshot?.contextUsage}
          accountQuota={accountQuota}
          onOpenQuota={onOpenQuota}
          status={status}
          cannotSend={snapshot?.cannotSend}
          resumable={snapshot?.resumable === true}
          supportsSteer={snapshot?.supportsSteer === true}
          availableCommands={snapshot?.availableCommands}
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
          onSent={appearance?.scrollToLatestOnSend !== false ? () => {
            stuck.current = true;
            setAwayFromLatest(false);
            toBottom();
          } : undefined}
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
    </section>
  );
}

function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

function StatusLine({
  snapshot, t, visible, canReconnect, reconnecting, reconnectError, onReconnect,
}: {
  snapshot: ChatSnapshot | undefined;
  t: Copy;
  visible: boolean;
  canReconnect?: boolean;
  reconnecting?: boolean;
  reconnectError?: string;
  onReconnect?: () => void;
}): React.JSX.Element | null {
  const status = snapshot?.status ?? "starting";
  const active = status === "working" || status === "waiting";
  const startedAtRef = useRef<number | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    if (!active) {
      startedAtRef.current = null;
      setElapsedSec(0);
      return;
    }
    if (startedAtRef.current === null) {
      startedAtRef.current = Date.now();
    }
    const tick = (): void => {
      if (startedAtRef.current === null) return;
      setElapsedSec(Math.max(0, Math.floor((Date.now() - startedAtRef.current) / 1000)));
    };
    if (!visible) return;
    tick();
    const interval = setInterval(tick, 1_000);
    return () => clearInterval(interval);
  }, [active, visible]);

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

  if (status === "idle") {
    // Rows that cannot be read yet, said quietly while the chat can still take a message.
    return snapshot?.reason && snapshot.events.length ? <div className="chat-view__status chat-view__status--note" role="status">{snapshot.reason}</div> : null;
  }
  // With no rows the empty state already says it.
  if (!snapshot?.events.length && (status === "starting" || status === "stopped" || status === "unavailable")) return null;
  const label = status === "working" ? t.working : status === "waiting" ? t.waiting : status === "starting" ? t.starting : status === "stopped" ? t.stopped : t.unavailable;
  const detail = status === "stopped" || status === "unavailable" ? snapshot?.reason : undefined;
  return (
    <div className={`chat-view__status chat-view__status--${status}`} role="status">
      <i aria-hidden="true" />
      <span>{label}</span>
      {active && elapsedSec >= 1 ? <span className="chat-view__elapsed">{formatElapsed(elapsedSec)}</span> : null}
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
  t: Copy;
  language: Language;
  cwd?: string;
  streaming?: boolean;
  disclosureOpen?: boolean;
  getDisclosure?(key: string): boolean | undefined;
  onSetDisclosure?(key: string, open: boolean): void;
  onOpenFile?(filePath: string, line?: number): void;
  onEditFromHere?(event: ChatEvent, outcome?: RewindOutcome): void | Promise<void>;
  canRewindConversation?: boolean;
  onForkFromHere?(event: ChatEvent): void | Promise<void>;
  fetchCheckpointDiff?(checkpointId: string): Promise<CheckpointDiffResult>;
  restoreCheckpoint?(checkpointId: string): Promise<CheckpointRestoreResult>;
  mcpAppHandlers?: McpAppChatHandlers;
};
/** Rows are rebuilt on every new event; one is drawn again only when its own events changed. */
const sameRow = (before: RowProps, after: RowProps): boolean => {
  if (before.t !== after.t || before.language !== after.language || before.cwd !== after.cwd
    || Boolean(before.streaming) !== Boolean(after.streaming)
    || before.disclosureOpen !== after.disclosureOpen
    || before.getDisclosure !== after.getDisclosure
    || before.onSetDisclosure !== after.onSetDisclosure
    || before.onOpenFile !== after.onOpenFile
    || before.onEditFromHere !== after.onEditFromHere || Boolean(before.canRewindConversation) !== Boolean(after.canRewindConversation)
    || before.onForkFromHere !== after.onForkFromHere
    || before.fetchCheckpointDiff !== after.fetchCheckpointDiff || before.restoreCheckpoint !== after.restoreCheckpoint
    || before.mcpAppHandlers !== after.mcpAppHandlers
    || before.row.kind !== after.row.kind) return false;
  if (before.row.kind === "tool-run" && after.row.kind === "tool-run") {
    if (before.row.id !== after.row.id || before.row.running !== after.row.running
      || before.row.failedCount !== after.row.failedCount || before.row.items.length !== after.row.items.length) return false;
    for (let i = 0; i < before.row.items.length; i += 1) {
      const a = before.row.items[i]!;
      const b = after.row.items[i]!;
      if (a.kind !== b.kind || a.event !== b.event) return false;
      if (a.kind === "tool" && b.kind === "tool" && (a.result !== b.result || a.approvalReceipt !== b.approvalReceipt)) return false;
    }
    return true;
  }
  if (before.row.kind !== "tool-run" && after.row.kind !== "tool-run") {
    return before.row.event === after.row.event
      && (before.row.kind === "tool" ? before.row.result : undefined) === (after.row.kind === "tool" ? after.row.result : undefined)
      && (before.row.kind === "tool" ? before.row.approvalReceipt : undefined) === (after.row.kind === "tool" ? after.row.approvalReceipt : undefined);
  }
  return false;
};

const renderChatMarkdown = (md: string, key: string): ReactNode => <RichText key={key} text={md} />;
const renderStreamingChatMarkdown = (md: string, key: string): ReactNode => <RichText key={key} text={md} streaming />;

const Row = memo(function Row({
  row, t, language, cwd, streaming, disclosureOpen, getDisclosure, onSetDisclosure, onOpenFile,
  onEditFromHere, canRewindConversation, onForkFromHere, fetchCheckpointDiff, restoreCheckpoint, mcpAppHandlers,
}: RowProps): React.JSX.Element {
  if (row.kind === "tool-run") {
    return (
      <ToolRunBlock
        row={row}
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
  const key = row.event.id;
  switch (row.kind) {
    case "message":
      return row.event.kind === "user" ? (
        <div className={`chat-row chat-row--user${row.event.pending ? " chat-row--pending" : ""}`} data-row={key}>
          <div className="chat-row__bubble"><RichText text={row.event.text} /></div>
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
        <div className="chat-row chat-row--assistant" data-row={key}>
          <ChatMarkdownContent
            content={row.event.text}
            language={language}
            renderMarkdown={streaming ? renderStreamingChatMarkdown : renderChatMarkdown}
            mcpAppHandlers={mcpAppHandlers}
          />
          <ChatMessageActions
            event={row.event}
            language={language}
            onForkFromHere={onForkFromHere}
          />
        </div>
      );
    case "tool":
      return (
        <ToolLine
          row={row}
          t={t}
          language={language}
          cwd={cwd}
          controlledOpen={disclosureOpen}
          onToggle={(open) => onSetDisclosure?.(key, open)}
          onOpenFile={onOpenFile}
          mcpAppHandlers={mcpAppHandlers}
        />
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
            label={<><span className="chat-line__verb">{t.result}</span>{row.event.failed ? <span className="chat-line__failed">{t.failed}</span> : null}</>}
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
    case "thinking":
      return (
        <Disclosure
          rowKey={key}
          className="chat-row--thinking"
          controlledOpen={disclosureOpen}
          onToggle={(open) => onSetDisclosure?.(key, open)}
          label={<span className="chat-line__verb">{t.thinking}</span>}
        >
          <div className="chat-row__thinking"><RichText text={row.event.text} /></div>
        </Disclosure>
      );
    default:
      return row.event.turnActivity ? <TurnActivityCard rowId={key} activity={row.event.turnActivity} language={language} />
        : <div className="chat-row chat-row--notice" data-row={key}>{row.event.text}</div>;
  }
}, sameRow);

function ToolRunBlock({
  row,
  t,
  language,
  cwd,
  disclosureOpen,
  getDisclosure,
  onSetDisclosure,
  onOpenFile,
  mcpAppHandlers,
}: {
  row: ToolRunRow;
  t: Copy;
  language: Language;
  cwd?: string;
  disclosureOpen?: boolean;
  getDisclosure?(key: string): boolean | undefined;
  onSetDisclosure?(key: string, open: boolean): void;
  onOpenFile?(filePath: string, line?: number): void;
  mcpAppHandlers?: McpAppChatHandlers;
}): React.JSX.Element {
  const expanded = disclosureOpen === true;
  const livePreview = !expanded && row.running && disclosureOpen !== false;
  const visibleItems = expanded
    ? row.items
    : livePreview
      ? row.items.slice(-3)
      : [];
  const hiddenCount = livePreview ? Math.max(0, row.items.length - visibleItems.length) : 0;
  const summaryText = summarizeToolRun(row, language);
  const mcpApps = useMemo(() => {
    const cards: Array<{ id: string; descriptor: NonNullable<ReturnType<typeof extractMcpAppFromToolOutput>> }> = [];
    for (const item of row.items) {
      if (item.kind !== "tool" || !item.result?.text) continue;
      const descriptor = extractMcpAppFromToolOutput(item.result.text, item.event.name);
      if (descriptor) cards.push({ id: item.event.id, descriptor });
    }
    return cards;
  }, [row.items]);

  return (
    <div
      className={`chat-row chat-row--line chat-row--tool-run${row.running ? " chat-row--running" : ""}${expanded ? " chat-row--open" : ""}`}
      data-row={row.id}
    >
      <button
        type="button"
        className="chat-line chat-line--run-summary"
        aria-expanded={expanded}
        onClick={() => onSetDisclosure?.(row.id, !expanded)}
      >
        <svg className="chat-line__chevron" aria-hidden="true" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="m9 6 6 6-6 6" />
        </svg>
        <span className="chat-line__verb">{summaryText}</span>
        {row.failedCount > 0 ? (
          <span className="chat-line__failed">{row.failedCount} {t.failed}</span>
        ) : null}
      </button>
      {visibleItems.length > 0 ? (
        <div className="chat-tool-run__items">
          {hiddenCount > 0 ? (
            <button
              type="button"
              className="chat-tool-run__earlier"
              onClick={() => onSetDisclosure?.(row.id, true)}
            >
              {t.earlierSteps(hiddenCount)}
            </button>
          ) : null}
          {visibleItems.map((item) => {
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
                  <div className="chat-row__thinking"><RichText text={item.event.text} /></div>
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
  const fileTarget = useMemo(() => (onOpenFile ? toolFileTarget(row.event.name, row.event.text, cwd) : undefined), [onOpenFile, row.event.name, row.event.text, cwd]);
  const inlineDiff = useMemo(() => toolInlineDiff(row.event.name, row.event.text, cwd), [row.event.name, row.event.text, cwd]);
  const failed = row.result?.failed === true;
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
        className={`chat-row--tool${row.result ? "" : " chat-row--running"}`}
        title={row.event.name}
        controlledOpen={controlledOpen}
        onToggle={onToggle}
        trailing={fileTarget && onOpenFile ? (
          <button
            type="button"
            className="chat-line__open-file"
            title={`${t.openFile}: ${fileTarget.displayPath}`}
            aria-label={`${t.openFile}: ${fileTarget.displayPath}`}
            onClick={() => onOpenFile(fileTarget.absolutePath, fileTarget.line)}
          >
            ↗
          </button>
        ) : undefined}
        label={<>
          <span className="chat-line__verb">{verb}</span>
          {target ? <span className="chat-line__target">{target}</span> : null}
          {receipt ? (
            <span className={`chat-line__receipt chat-line__receipt--${receipt.denied ? "denied" : "approved"}`} title={receipt.title}>
              {receipt.denied ? `✕ ${receipt.answer || t.deniedBadge}` : `✓ ${receipt.answer || t.approvedBadge}`}
            </span>
          ) : null}
          {failed ? <span className="chat-line__failed">{t.failed}</span> : null}
        </>}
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
function Disclosure({ rowKey: key, nested = false, className, label, title, trailing, controlledOpen, onToggle, children }: {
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
    >
      <div className="chat-line-wrap">
        <button type="button" className="chat-line" aria-expanded={open} title={title} onClick={toggle}>
          <svg className="chat-line__chevron" aria-hidden="true" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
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

function PromptCard({ prompt, t, onAnswer, onOpenTerminal }: {
  prompt: ChatPrompt;
  t: Copy;
  onAnswer(optionIds: string[], text?: string): Promise<void>;
  onOpenTerminal?(): void;
}): React.JSX.Element {
  const [picked, setPicked] = useState<string[]>([]);
  // A question that takes an answer of the user's own (Claude's "Other", Codex's free-text questions).
  const [own, setOwn] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const answer = async (optionIds: string[], text?: string): Promise<void> => {
    setBusy(true);
    setError("");
    try {
      await onAnswer(optionIds, text);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };
  const question = prompt.kind === "question";
  const detailText = prompt.detail && prompt.detail.trim() !== prompt.title.trim() ? prompt.detail : undefined;
  return (
    <section className={`chat-prompt chat-prompt--${prompt.kind}`} aria-label={prompt.title} tabIndex={-1}>
      <strong className="chat-prompt__title" title={prompt.title}>{prompt.title}</strong>
      {detailText ? <pre className="chat-code chat-prompt__detail">{detailText}</pre> : null}
      {question && prompt.options.length ? (
        <div className="chat-prompt__options" role={prompt.multiSelect ? "group" : "radiogroup"} aria-label={prompt.title}>
          {prompt.multiSelect ? <small>{t.multi}</small> : null}
          {prompt.options.map((option) => {
            const checked = picked.includes(option.id);
            return (
              <label key={option.id} className={checked ? "checked" : ""}>
                <input
                  type={prompt.multiSelect ? "checkbox" : "radio"}
                  name={prompt.id}
                  checked={checked}
                  disabled={busy}
                  onChange={() => setPicked((current) => prompt.multiSelect
                    ? current.includes(option.id) ? current.filter((id) => id !== option.id) : [...current, option.id]
                    : [option.id])}
                />
                <span><b>{option.label}</b>{option.description ? <small>{option.description}</small> : null}</span>
              </label>
            );
          })}
        </div>
      ) : null}
      {prompt.allowsText ? (
        // A question's own answer; for a permission (Claude's), refusing it and saying what to do instead.
        <textarea className="chat-prompt__own" rows={2} value={own} disabled={busy} placeholder={question ? t.ownAnswer : t.ownReply}
          aria-label={question ? t.ownAnswer : t.ownReply} onChange={(event) => setOwn(event.target.value)} />
      ) : null}
      <div className="chat-prompt__actions">
        {question && (prompt.options.length || prompt.allowsText) ? (
          <button type="button" className="chat-button chat-button--primary" disabled={busy || (picked.length === 0 && !own.trim())}
            onClick={() => void answer(picked, own.trim() ? own : undefined)}>{t.submit}</button>
        ) : null}
        {!question ? prompt.options.map((option) => (
          <button key={option.id} type="button" className={`chat-button${option.recommended ? " chat-button--primary" : ""}`} disabled={busy}
            title={option.description} onClick={() => void answer([option.id])}>{option.label}</button>
        )) : null}
        {!question && prompt.allowsText ? (
          <button type="button" className="chat-button" disabled={busy || !own.trim()} onClick={() => void answer([], own)}>{t.reply}</button>
        ) : null}
        {prompt.options.length === 0 && !prompt.allowsText && onOpenTerminal ? (
          <button type="button" className="chat-button chat-button--primary" onClick={onOpenTerminal}>{t.openTerminal}</button>
        ) : null}
      </div>
      {error ? <p className="chat-prompt__error" role="alert">{error}</p> : null}
    </section>
  );
}

export function ComposerTools({
  language, disabled, onAttach, onCaptured, client, invoke, dictationAdapter, onTranscript, onError,
  contextUsage, accountQuota, onOpenQuota,
}: {
  language: Language;
  disabled: boolean;
  onAttach(files: File[]): void;
  onCaptured(snapshot: CapturedWindowSnapShot): void;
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
  const trigger = useRef<HTMLButtonElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);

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

  return (
    <div
      className="chat-composer__add"
      ref={root}
      onKeyDown={(event) => {
        if (open && event.key === "Escape") {
          event.stopPropagation();
          setOpen(false);
          trigger.current?.focus();
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        className="chat-control-attach"
        title={t.add}
        aria-label={t.add}
        aria-expanded={open}
        disabled={disabled && !contextUsage && !(accountQuota?.status === "ok" && accountQuota.windows.length)}
        onClick={() => setOpen((value) => !value)}
      >
        <PlusIcon />
      </button>
      <input
        ref={fileInput}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        multiple
        hidden
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []).filter((file) => IMAGE_TYPES.test(file.type));
          event.target.value = "";
          if (files.length) onAttach(files);
        }}
      />
      {/* Keep the dictation session mounted while the menu closes. Only its live stop control stays inline. */}
      <div className={open ? "chat-control-menu chat-composer__attachments" : "chat-composer__quick"}>
        <div hidden={!open}>
          <button
            type="button"
            className="chat-control-menu__item"
            title={language === "zh-CN" ? "也可直接粘贴图片" : "You can also paste images"}
            disabled={disabled}
            onClick={() => {
              setOpen(false);
              fileInput.current?.click();
            }}
          >
            <PaperclipIcon />{t.attachImage}
          </button>
          <SnapShotCaptureButton
            language={language}
            client={client}
            invoke={invoke}
            disabled={disabled}
            icon={
              <svg className="bot-symbol" aria-hidden="true" viewBox="0 0 24 24" width="16" height="16">
                <rect x="3" y="4" width="18" height="16" rx="3" />
                <path d="M3 9h18M7 6.5h.01M10 6.5h.01" />
              </svg>
            }
            onCaptured={(snapshot) => {
              setOpen(false);
              onCaptured(snapshot);
            }}
          />
        </div>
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
            onOpenQuota={onOpenQuota ? () => { setOpen(false); onOpenQuota(); } : undefined}
          />
        ) : null}
      </div>
    </div>
  );
}

function Composer({
  feed, t, language, visible, takeFocus = true, agent, agentId, permission = "default", contextUsage, accountQuota, onOpenQuota,
  status, cannotSend, resumable = false, supportsSteer = false, availableCommands, onSearchFiles, onForkSideChat,
  dictationAdapter, onPermissionChange, permissionChangePending,
  textarea, spellCheck = true, composerControls, citations, onCitationsChange, onJumpToMessage, stashStore,
  snapShotClient, snapShotInvoke, onSent,
}: {
  feed: ChatFeed;
  t: Copy;
  language: Language;
  visible: boolean;
  takeFocus?: boolean;
  agent: string;
  agentId: string;
  permission?: NewSessionPermission;
  contextUsage?: ChatContextUsage;
  accountQuota?: ProviderQuotaSnapshot;
  onOpenQuota?(): void;
  status: ChatSnapshot["status"];
  cannotSend?: string;
  /** Stopped, and a message starts the Agent again (a structured chat). */
  resumable?: boolean;
  supportsSteer?: boolean;
  availableCommands?: readonly ChatSlashCommand[];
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
  const { text: draft, images, sending, restoring, failed, error: deliveryError, pendingTarget } = useSyncExternalStore(store.subscribe, store.getSnapshot);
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
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  const [stashOpen, setStashOpen] = useState(false);
  const [stashToast, setStashToast] = useState("");
  const [popupDismissed, setPopupDismissed] = useState(false);
  const [popupIndex, setPopupIndex] = useState(0);
  const [mentionFiles, setMentionFiles] = useState<StructuredChatFileMatch[]>([]);
  const [mentionLoading, setMentionLoading] = useState(false);

  const slashQuery = useMemo(() => (popupDismissed ? undefined : extractSlashQuery(draft)), [draft, popupDismissed]);
  const slashCandidates = useMemo(
    () => buildSlashCandidates(slashQuery, availableCommands, {
      supportsSideChat: Boolean(onForkSideChat),
      supportsClear: typeof feed.clearContext === "function",
      language,
    }),
    [slashQuery, availableCommands, onForkSideChat, feed.clearContext, language],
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

  const applySlashCommand = useCallback((cmd: SlashMenuCandidate): void => {
    store.setText(cmd.name === "clear" ? "/clear" : `/${cmd.name} `);
    setPopupDismissed(true);
    textarea.current?.focus({ preventScroll: true });
  }, [store, textarea]);

  const applyMentionFile = useCallback((file: StructuredChatFileMatch): void => {
    if (!mentionToken) return;
    const next = `${draft.slice(0, mentionToken.start)}@${file.relativePath} ${draft.slice(mentionToken.end)}`;
    store.setText(next);
    setPopupDismissed(true);
    textarea.current?.focus({ preventScroll: true });
  }, [draft, mentionToken, store, textarea]);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    if (!visible) {
      setPreviewIndex(null);
      setStashOpen(false);
    }
  }, [visible]);
  const [stopping, setStopping] = useState(false);
  const [stopGuarded, setStopGuarded] = useState(false);
  const stopGuardUntilRef = useRef(0);
  const stopGuardTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [forkingSide, setForkingSide] = useState(false);
  const [clearingContext, setClearingContext] = useState(false);
  const [error, setError] = useState("");
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (toastTimer.current !== undefined) clearTimeout(toastTimer.current);
      if (stopGuardTimer.current !== undefined) clearTimeout(stopGuardTimer.current);
    };
  }, []);
  const armStopGuard = useCallback((): void => {
    stopGuardUntilRef.current = Date.now() + 650;
    setStopGuarded(true);
    if (stopGuardTimer.current !== undefined) clearTimeout(stopGuardTimer.current);
    stopGuardTimer.current = setTimeout(() => {
      if (mountedRef.current) setStopGuarded(false);
    }, 650);
  }, []);
  const showToast = useCallback((message: string): void => {
    setStashToast(message);
    if (toastTimer.current !== undefined) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => {
      if (mountedRef.current) setStashToast("");
    }, 2400);
  }, []);
  // Match the Bot composer. CSS caps the growing textarea at 140px.
  useLayoutEffect(() => {
    const element = textarea.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
  }, [draft, textarea]);

  const sideCommand = onForkSideChat && images.length === 0 ? parseSideChatCommand(draft) : undefined;
  const clearCommand = typeof feed.clearContext === "function" && images.length === 0 && parseClearCommand(draft);
  const stopped = status === "stopped" && !resumable;
  const closed = status === "starting" || stopped || status === "unavailable";
  // Nothing can be typed into this Agent from here (none runs, it has no hooks): the box itself is
  // off. While it starts, a first message can be written already. A stopped structured chat takes
  // a message: sending starts its Agent again on the same conversation.
  const readOnly = stopped || status === "unavailable" || (status === "idle" && Boolean(cannotSend));
  const hasDraftContent = draft.trim() !== "" || images.length > 0 || citations.length > 0 || capturedSnapshots.length > 0;
  const canSend = sideCommand
    ? !forkingSide && !sending
    : clearCommand
      ? !clearingContext && !closed && !cannotSend && !sending
      : !closed && !cannotSend && !sending && !restoring && !failed && hasDraftContent;
  const working = status === "working";
  const activeTurn = status === "working" || status === "waiting";
  const effectiveSetPermission = onPermissionChange
    ?? (feed.setPermission ? (next: NewSessionPermission) => feed.setPermission!(next) : undefined);
  const showPermissionPicker = typeof effectiveSetPermission === "function";
  const defaultNote = readOnly ? "" : sideCommand ? t.sideHint : clearCommand ? t.clearHint : cannotSend || t.newline;
  const note = error || deliveryError || (composerControls == null ? defaultNote : cannotSend);

  const applyRestoredStash = useCallback((entry: PromptStashEntry): void => {
    store.setText(entry.text);
    onCitationsChange([...entry.citations]);
    setStashOpen(false);
    showToast(t.draftRestored);
    textarea.current?.focus({ preventScroll: true });
  }, [store, onCitationsChange, showToast, t.draftRestored, textarea]);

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

  const send = async (retry = false, mode?: "queue" | "steer"): Promise<void> => {
    if (!retry && clearCommand && feed.clearContext) {
      const submitted = draft;
      setClearingContext(true);
      setError("");
      store.setText("");
      try {
        await feed.clearContext();
        onSent?.();
      } catch (reason) {
        if (mountedRef.current) {
          store.setText(submitted);
          setError(reason instanceof Error ? reason.message : String(reason));
        }
      } finally {
        if (mountedRef.current) setClearingContext(false);
      }
      return;
    }
    if (!retry && sideCommand && onForkSideChat) {
      const submitted = draft;
      const submittedCitations = [...citations];
      const question = submittedCitations.length > 0
        ? formatPromptWithCitations(sideCommand.question, submittedCitations)
        : sideCommand.question;
      setForkingSide(true);
      setError("");
      store.setText("");
      if (submittedCitations.length > 0) onCitationsChange([]);
      try {
        await onForkSideChat({ question });
      } catch (reason) {
        if (mountedRef.current) {
          store.setText(submitted);
          if (submittedCitations.length > 0) onCitationsChange(submittedCitations);
          setError(reason instanceof Error ? reason.message : String(reason));
        }
      } finally {
        if (mountedRef.current) setForkingSide(false);
      }
      return;
    }
    if (closed || cannotSend) return;
    setError("");
    setPreviewIndex(null);
    if (!retry && (citations.length > 0 || capturedSnapshots.length > 0)) {
      const pendingCitations = [...citations];
      const pendingSnapshots = [...capturedSnapshots];
      const snapshotPrefix = pendingSnapshots.map((snap) => formatSnapShotForPrompt(snap)).join("\n\n");
      const baseText = pendingCitations.length > 0
        ? formatPromptWithCitations(draft, pendingCitations)
        : draft;
      const formattedText = snapshotPrefix
        ? (baseText.trim() ? `${snapshotPrefix}\n\n${baseText}` : snapshotPrefix)
        : baseText;
      if (pendingCitations.length > 0) onCitationsChange([]);
      if (pendingSnapshots.length > 0) setCapturedSnapshots([]);
      const ok = await store.send(feed, false, { ...(mode ? { mode } : {}), formattedText });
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
    if (await store.send(feed, retry, mode ? { mode } : undefined) && mountedRef.current) {
      armStopGuard();
      onSent?.();
    }
  };
  const stop = async (): Promise<void> => {
    if (Date.now() < stopGuardUntilRef.current) return;
    setStopping(true);
    setError("");
    try {
      await feed.stop();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setStopping(false);
    }
  };
  const attach = (files: File[]): void => {
    setError("");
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
      {failed ? (
        <div className="chat-composer__failure">
          <small className="chat-composer__failed-message" title={failed.text}>{[failed.text, ...failed.images.map((image) => image.name)].filter(Boolean).join(" · ")}</small>
          <button type="button" className="chat-button" title={failed.text || failed.images.map((image) => image.name).join(", ")} disabled={closed || Boolean(cannotSend) || sending} onClick={() => void send(true)}>{t.retryPrevious}</button>
          <button type="button" className="chat-button" onClick={() => store.dismissFailure()}>{t.discardPrevious}</button>
        </div>
      ) : null}
      <div className={`chat-composer${readOnly ? " chat-composer--off" : ""}`}>
        {!readOnly && slashCandidates.length > 0 ? (
          <ChatSlashMenu
            candidates={slashCandidates}
            selectedIndex={Math.min(popupIndex, slashCandidates.length - 1)}
            language={language}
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
        {images.length ? (
        <div className="chat-composer__images-wrap">
          <div className="chat-composer__images-meta">
            <span className="chat-composer__images-count">{t.imageCount(images.length)}</span>
          </div>
          <div className="chat-composer__images">
            {images.map((image, index) => (
              <span key={image.preview} className="chat-composer__image">
                <button
                  type="button"
                  className="chat-composer__image-preview"
                  aria-label={`${t.previewImage}: ${image.name || t.image}`}
                  title={t.previewImage}
                  onClick={() => setPreviewIndex(index)}
                >
                  <img src={image.preview} alt={image.name || t.image} />
                </button>
                <button type="button" className="chat-composer__image-remove" aria-label={t.removeImage} title={t.removeImage}
                  onClick={() => { setPreviewIndex(null); store.removeImage(image); }}>×</button>
              </span>
            ))}
          </div>
        </div>
      ) : null}
      {visible && previewIndex !== null && images.length > 0 ? (
        <ImageLightbox
          images={images.map((image) => ({ src: image.preview, name: image.name || t.image, alt: image.name || t.image }))}
          index={previewIndex}
          language={language}
          onIndexChange={setPreviewIndex}
          onClose={() => setPreviewIndex(null)}
        />
      ) : null}
      <textarea
        ref={textarea}
        value={draft}
        rows={1}
        disabled={readOnly}
        spellCheck={spellCheck}
        placeholder={readOnly && cannotSend ? cannotSend : t.placeholder(displayAgent)}
        aria-label={t.placeholder(displayAgent)}
        onChange={(event) => {
          setPopupDismissed(false);
          store.setText(event.target.value);
        }}
        onPaste={(event) => {
          const files = [...event.clipboardData.files].filter((file) => IMAGE_TYPES.test(file.type));
          if (!files.length) return;
          event.preventDefault();
          attach(files);
        }}
        onKeyDown={(event) => {
          if (!event.nativeEvent.isComposing) {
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
              if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey)) {
                if (event.key === "Enter" && clearCommand) {
                  event.preventDefault();
                  setPopupDismissed(true);
                  void send();
                  return;
                }
                event.preventDefault();
                applySlashCommand(slashCandidates[Math.min(popupIndex, slashCandidates.length - 1)]!);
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
              if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey)) {
                event.preventDefault();
                applyMentionFile(mentionFiles[Math.min(popupIndex, mentionFiles.length - 1)]!);
                return;
              }
            }
          }
          if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "s" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            handleStashShortcut();
            return;
          }
          // As in the Bot's message box: ⏎ sends, ⇧⏎ starts a new line, and nothing while an input method composes.
          if (event.key !== "Enter" || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          void send();
        }}
      />
      <div className="chat-composer__bar">
        <ComposerTools
          language={language}
          client={snapShotClient}
          invoke={snapShotInvoke}
          disabled={readOnly || closed}
          onAttach={attach}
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
          contextUsage={contextUsage}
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
          <button type="button" className="chat-composer__steer" aria-label={t.steerNow} title={t.steerNow} disabled={!canSend} onClick={() => void send(false, "steer")}>
            <span>{t.steerNow}</span>
          </button>
        ) : null}
        <div className="chat-composer__spacer">
          {note ? <small className="chat-composer__note" role={error || deliveryError ? "alert" : undefined} title={note}>{note}</small> : null}
        </div>
        {composerControls}
        {activeTurn ? (
          <button
            type="button"
            className={`chat-composer__stop${stopGuarded ? " chat-composer__stop--guarded" : ""}`}
            aria-label={stopping ? t.stopping : t.stop}
            title={t.stop}
            disabled={stopping}
            onClick={() => void stop()}
          >
            <StopIcon />
          </button>
        ) : null}
        {!activeTurn || hasDraftContent ? (
          <button type="button" className="chat-composer__send" aria-label={sending ? t.sending : t.send} title={t.send} disabled={!canSend} onClick={() => void send()}>
            <SendIcon />
          </button>
        ) : null}
      </div>
      </div>
    </div>
  );
}
