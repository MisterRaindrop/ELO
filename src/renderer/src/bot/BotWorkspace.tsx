import { getCachedModelOptions, loadModelOptions, subscribeModelOptions } from "../lib/model-catalog-store";
import { findModelOption } from "../../../shared/agent-launch-selection";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { botRunsOnBackends } from "./bot-runs-on";
import { createPortal } from "react-dom";
import { Presence } from "../Presence";
import { AgentGlyph } from "../shell/icons";
import { isTerminalAgentId } from "../../../shared/agent-catalog";
import { showToast } from "../Toasts";
import { confirmAction, confirmActionWithOption } from "../components/ConfirmSheet";
import { ImageLightbox, type LightboxImage } from "../components/ImageLightbox";
import { ipcChannels, type BoardStageRecord, type HostSnapshot, type Language, type TaskRecord } from "../../../shared/contracts";
import {
  MAX_CONVERSATION_MESSAGES,
  MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_MESSAGE,
  type BotConversationRecord,
  type BotMessageRecord,
  type BotMessageReplyTo,
  type BotRecord,
  type BotScheduleRecord,
  type BotStatus,
  type BotWorkspaceSnapshot,
  type BrainModelOption,
  type BrainProvider,
  type ConversationWorkspace,
  type GroupBoardEntry,
  type GroupStopResult,
  type LeadLevel,
  type MessageAttachment,
  type QueuedBotMessage,
  type ReasoningEffort,
  type SendBotMessageInput,
  type ThreadSummary,
  botChannels,
  brainProviders,
  handoffStateLabels,
  isBrainProvider,
} from "../../../shared/bot-contracts";
import {
  avatarFromFile,
  recentAvatarImages,
  rememberAvatarImage,
} from "./avatars";
import { activeLanguage } from "../locale";
import {
  agentBackendLabel,
  coreHostId,
  executionChannels,
  executionModeForMessage,
  isActiveExecution,
  type AgentBackendDescription,
  type AgentRuntimeEvent,
  type ApprovalRecord,
  type ExecutionRecord,
  type ExecutionReport,
  type TakeoverTarget,
} from "../../../shared/execution-contracts";
import { ipcBotClient, newClientMessageId, readLegacyBotWorkspace, type BotClient } from "./bot-client";
import type { BotProfileSection } from "./BotProfilePanel";
import { BotTurnCard } from "./transcript/BotTurnCard";
import { projectBotTurn } from "./transcript/bot-turn-projector";
import { BotQueuedTray } from "./queue/BotQueuedTray";
import { githubEnterpriseHost, NewBotDialog, type NewBotDialogProps } from "./NewBotDialog";
import { connectorChannels, type ConnectorsOverview } from "../../../shared/bot-connectors";
import { chatConnectorChannels, type ChatConnectorsOverview } from "../../../shared/chat-connectors";
import { botTemplate, templateText } from "../../../shared/bot-templates";
import type { RepoRuleDraft, RepoRuleEvent, RepoRuleRecord } from "../../../shared/repo-rules";
import { isLocalHost } from "../../../shared/session-keeper";
import type { BotItemsPanelProps } from "./items/BotItemsPanel";
import { overlayRoot } from "../overlay-root";
import { ComposerIdleScene } from "../composer-idle-scene";
import { executionLocation, ExecutionStrip, LeadDialog, leadLevelCopy, liveTmuxNotes, prepareMarkdown, RuntimeCenterDialog, ScheduleDialog, TakeoverPicker, takeoverOptions, type TakeoverOption } from "./ExecutionViews";
import { resolveTargets, useLiveTmux } from "./live-tmux";
import { attachmentRoom, clipFileText, readTextFile } from "./attachments";
import { restingOffset, swipeGestureEndMs, SwipeTracker } from "./swipe-gesture";
import { fitImageFile } from "./fit-image";
import {
  foldProcess, keyBelongsToFocus, keyCombo, readThreadPrefs, readThreadSelection, reviewThread, TaskLinkDialog, ThreadBar, ThreadCard, ThreadSettingsDialog,
  useThreads, writeThreadPrefs, writeThreadSelection, type ThreadAction, type ThreadPrefs,
} from "./TaskThreads";
import { useBotItemsPanel } from "./items/use-bot-items-panel";
// ---- Group rooms (./group): approval dock, replies and quick replies, members, peer answers, Stop.
import { GroupApprovalDock } from "./group/GroupApprovalDock";
import { GroupMembersDialog, type GroupMembersSave } from "./group/GroupMembersDialog";
// ---- Bot sharing and computers (bot/sharing)
import { GroupMachinesLine } from "./group/GroupMachinesLine";
import { useBotComputerPins } from "./sharing/bot-computer-pins";
// ---- end Bot sharing and computers
import { GroupReplyMark } from "./group/GroupReplyMark";
import { dockEntries, quickReplies, replyQuote, roomIds, roomWork, type QuickReply } from "./group/group-room";
import "./group/group-room.css";
import { openBotWorkerSession, useBotSidePanel } from "./panel/use-bot-side-panel";
import { BotSidebarTree, type BotSidebarConversationRow, type BotSidebarTreeProps } from "./sidebar/BotSidebarTree";
import { useBotSidebarArrangement } from "./sidebar/use-bot-sidebar-arrangement";
import {
  FIRST_PAINT_ROWS,
  FRESH_REPLY_MS,
  MAX_THREADS,
  MESSAGE_PAGE_SIZE,
  PASTED_IMAGE_TYPES,
  SIDEBAR_REFRESH_DELAY_MS,
  attachmentLabelEn,
  attachmentLabelZh,
  botEfforts,
  brainModel,
  brainProviderLabel,
  chatConnectionStatus,
  defaultAvatar,
  downloadExecutionReport,
  effortLabels,
  emptySnapshot,
  errorText,
  handoffStateLabelsEn,
  isChatProcessing,
  mentionAt,
  progressLabel,
  readActiveConversationId,
  readBytes,
  statusLabel,
  threadStatusLabelsEn,
  threadStatusLabelsZh,
  timeLabel,
  validSnapshot,
  workspaceLabel,
  workspaceTitle,
  writeActiveConversationId,
  type BotContact,
  type BotDraft,
  type BotSidebarSummary,
  type ComposerAttachment,
} from "./workspace/workspace-helpers";
import {
  ApprovalIcon,
  BotAvatar,
  ChatBubblesIcon,
  CheckIcon,
  ChecklistIcon,
  ChevronDownIcon,
  CloseIcon,
  ColumnsIcon,
  ComposeIcon,
  EllipsisIcon,
  FolderIcon,
  GearIcon,
  InfoIcon,
  PaperclipIcon,
  PencilIcon,
  PeopleIcon,
  PlusIcon,
  SendIcon,
  ServerIcon,
  StopIcon,
  TerminalIcon,
  TrashIcon,
} from "./workspace/workspace-icons";
import { MessageRow, type MessageRowActions } from "./workspace/BotMessageRow";
import { WorkspaceItemsPanel, WorkspacePicker } from "./workspace/WorkspacePanels";
import {
  BotEditorDialog,
  GroupBoardDialog,
  HostAttachmentDialog,
  NewChatDialog,
  RenameGroupDialog,
} from "./workspace/BotDialogs";
import "./bot-workspace.css";
import "./bot.css";

export { botEfforts, mentionAt, type BotSidebarSummary };

interface BotWorkspaceProps {
  tasks: readonly TaskRecord[];
  stages: readonly BoardStageRecord[];
  hosts: readonly HostSnapshot[];
  client?: BotClient;
  /** Opens this conversation (e.g. from a notification click); `request` changes for every click. */
  focusRequest?: { conversationId: string; request: number; reveal?: boolean };
  /** Called once the focus request was applied, so a later remount does not apply it again. */
  onFocusHandled?(): void;
  /**
   * The app's sidebar, where the conversation list and the new-chat button go. Without it the
   * workspace draws its own sidebar.
   */
  sidebar?: { list: HTMLElement | null; actions: HTMLElement | null };
  sidebarToggle?: ReactNode;
  /** False while the app shows a terminal: the chat is hidden but the list stays in the sidebar. */
  active?: boolean;
  /** The user picked something in the list, so the app should show the chat. */
  onActivate?(): void;
  /** What the sidebar shows about the Bot group, and Core's state for the footer. */
  onSummaryChange?(summary: BotSidebarSummary): void;
  onSummaryReady?(ready: boolean): void;
  /** The conversation (or task thread) shown changed; the app records it for back / forward. */
  onConversationChange?(conversationId: string | undefined): void;
  /** ⌘K or ⌥⌘R asked for the 运行中心; `request` changes every time, `toggle` closes it when open. */
  runtimeCenterRequest?: { request: number; toggle?: boolean };
  onRuntimeCenterHandled?(): void;
  /** The app's language, for the items panel (the rest of the Bot views are Chinese). */
  language?: Language;
  /** Opens a terminal session (a Bot's worker); false when the sidebar does not have it. */
  onOpenSession?(hostId: string, sessionId: string): boolean;
  onOpenDiff?(target: { cwd?: string; filePath?: string; hostId?: string; branch?: string }): void;
  onOpenFile?(target: { filePath: string; cwd?: string; hostId?: string; line?: number }): void;
}

export function BotWorkspace({
  tasks,
  stages,
  hosts,
  client: providedClient,
  focusRequest,
  onFocusHandled,
  sidebar,
  sidebarToggle,
  active = true,
  onActivate,
  onSummaryChange,
  onSummaryReady,
  onConversationChange,
  runtimeCenterRequest,
  onRuntimeCenterHandled,
  language,
  onOpenSession,
  onOpenDiff,
  onOpenFile,
}: BotWorkspaceProps): React.JSX.Element {
  const lang = activeLanguage(language);
  const en = lang === "en";
  const attachmentLabel = en ? attachmentLabelEn : attachmentLabelZh;
  const threadStatusLabels = en ? threadStatusLabelsEn : threadStatusLabelsZh;
  const leadLevelLabels = leadLevelCopy(lang);
  const handoffLabels = en ? handoffStateLabelsEn : handoffStateLabels;
  const client = useMemo(() => providedClient ?? ipcBotClient(), [providedClient]);
  const [workspace, setWorkspace] = useState<BotWorkspaceSnapshot>(emptySnapshot);
  const conversationsRef = useRef(workspace.conversations);
  conversationsRef.current = workspace.conversations;
  const [loaded, setLoaded] = useState(false);
  const [sidebarRevisions, setSidebarRevisions] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [connectorStatus, setConnectorStatus] = useState<NewBotDialogProps["connectorStatus"]>();
  const githubHostRead = useRef<Promise<string | undefined>>(undefined);
  const [loadError, setLoadError] = useState<string>();
  const [selectedConversationId, setSelectedConversationId] = useState(readActiveConversationId);
  // A conversation opened from elsewhere, to scroll to and flash in the sidebar list.
  const [revealConversation, setRevealConversation] = useState<{ id: string; request: number }>();
  const [focusThreadError, setFocusThreadError] = useState<{ threadId: string; message: string }>();
  const focusThreadRequestRef = useRef(0);
  const [messages, setMessages] = useState<BotMessageRecord[]>([]);
  const [queuedMessages, setQueuedMessages] = useState<QueuedBotMessage[]>([]);
  const [busyQueueId, setBusyQueueId] = useState<string>();
  const queueRequestRef = useRef(0);
  const queueActionRef = useRef(0);
  const [hasOlderMessages, setHasOlderMessages] = useState(false);
  // Pasted images in the composer, by attachment id, as local previews; and the image shown full size.
  const [imagePreviews, setImagePreviews] = useState<Readonly<Record<string, string>>>({});
  const imagePreviewsRef = useRef(imagePreviews);
  imagePreviewsRef.current = imagePreviews;
  /** Frees the previews of pasted images that left the composer for good (removed, sent, or left behind). */
  const releaseImagePreviews = useCallback((items: readonly MessageAttachment[]): void => {
    const current = imagePreviewsRef.current;
    const gone = items.filter((item) => item.kind === "image" && current[item.id]).map((item) => item.id);
    if (!gone.length) return;
    for (const id of gone) URL.revokeObjectURL(current[id]);
    setImagePreviews((latest) => Object.fromEntries(Object.entries(latest).filter(([id]) => !gone.includes(id))));
  }, []);
  useEffect(() => () => {
    for (const url of Object.values(imagePreviewsRef.current)) URL.revokeObjectURL(url);
  }, []);
  const [openImage, setOpenImage] = useState<{ images: LightboxImage[]; index: number }>();
  useEffect(() => {
    if (!active) setOpenImage(undefined);
  }, [active]);
  // The current task's own messages, shown unfolded at the end of the conversation.
  const [threadMessages, setThreadMessages] = useState<BotMessageRecord[]>([]);
  const [threadHasOlder, setThreadHasOlder] = useState(false);
  // Runs of a task's process messages the user unfolded, by their first message's id.
  const [unfoldedRuns, setUnfoldedRuns] = useState<ReadonlySet<string>>(() => new Set());
  const [fullTimelineView, setFullTimelineView] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [avatarImages, setAvatarImages] = useState<string[]>([]);
  const [avatarImageError, setAvatarImageError] = useState<string>();
  const [newChatOpen, setNewChatOpen] = useState(false);
  const [newChatGroupOnly, setNewChatGroupOnly] = useState(false);
  const [selectedContacts, setSelectedContacts] = useState<string[]>([]);
  const [contactSearch, setContactSearch] = useState("");
  const [groupName, setGroupName] = useState("");
  const [botEditorOpen, setBotEditorOpen] = useState(false);
  const [botProfileTab, setBotProfileTab] = useState<BotProfileSection>();
  // The new-Bot flow: purpose or template, suggested name and soul, identity card.
  const [newBotEntry, setNewBotEntry] = useState<NewBotDialogProps["startAt"]>();
  useEffect(() => {
    if (!newBotEntry) return;
    let cancelled = false;
    setConnectorStatus(undefined);
    githubHostRead.current = client.invoke<ConnectorsOverview>(connectorChannels.overview).then((view) => {
      if (!view?.github || !Array.isArray(view.github.accounts)) return;
      const account = view.github.accounts.find((entry) => entry.active);
      if (!cancelled) setConnectorStatus((current) => ({
        ...current, githubConnected: view.github.ghAvailable && view.github.accounts.length > 0,
        githubAccount: (account ?? view.github.accounts[0])?.user, githubHost: account?.host,
        gitlabHosts: Array.isArray(view.gitlab) ? [...new Set([
          ...view.gitlab.filter((entry) => entry.tokenSaved || entry.source === "glab").map((entry) => entry.host),
          ...(view.gitlabCli?.accounts ?? []).map((entry) => entry.host),
        ])] : undefined,
      }));
      return account?.host;
    }).catch(() => undefined);
    void client.invoke<ChatConnectorsOverview>(chatConnectorChannels.overview).then((view) => {
      if (cancelled || !view) return;
      setConnectorStatus((current) => ({
        ...current,
        slackConnected: chatConnectionStatus(view.slack),
        discordConnected: chatConnectionStatus(view.discord),
        linearConnected: Array.isArray(view.linear) ? view.linear.length > 0 : undefined,
      }));
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [client, newBotEntry]);
  const [savingBot, setSavingBot] = useState(false);
  const savingBotRef = useRef(false);
  const [startingConversation, setStartingConversation] = useState(false);
  const startingConversationRef = useRef(false);
  const [editingBotId, setEditingBotId] = useState<string>();
  const [botDraft, setBotDraft] = useState<BotDraft>({
    name: "",
    avatar: defaultAvatar.animal,
    avatarKind: "animal",
    responsibility: "",
    environment: "本机",
    hostIds: [],
    defaultAgent: "",
    model: "",
    agentModels: {},
    reasoningEffort: "",
  });
  const [conversationMenuOpen, setConversationMenuOpen] = useState(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  /** The `@name` being typed in a group: where its `@` is, the text after it, and the highlighted member. */
  const [mention, setMention] = useState<{ start: number; query: string; index: number }>();
  /** Worktrees nothing refers to, shown in the settings; undefined until loaded. */
  const [renameOpen, setRenameOpen] = useState(false);
  /** Which ACP Agents have an API key saved; the keys themselves never reach the renderer. */
  /** The open group blackboard; undefined while closed. */
  const [board, setBoard] = useState<GroupBoardEntry[]>();
  const [boardLoading, setBoardLoading] = useState(false);
  const [boardError, setBoardError] = useState<string>();
  const boardRequestRef = useRef(0);
  const closeBoard = (): void => {
    boardRequestRef.current += 1;
    setBoard(undefined);
    setBoardError(undefined);
  };
  const loadBoard = (conversationId: string): void => {
    const request = ++boardRequestRef.current;
    setBoard([]);
    setBoardError(undefined);
    setBoardLoading(true);
    void client.invoke<GroupBoardEntry[]>(botChannels.groupBoard, { conversationId })
      .then((entries) => {
        if (boardRequestRef.current !== request || parentIdRef.current !== conversationId) return;
        if (!Array.isArray(entries)) throw new Error(en ? "Group board returned no task list" : "群黑板没有返回任务列表");
        setBoard(entries);
      })
      .catch((error: unknown) => {
        if (boardRequestRef.current === request && parentIdRef.current === conversationId) setBoardError(errorText(error));
      })
      .finally(() => { if (boardRequestRef.current === request) setBoardLoading(false); });
  };
  const [renameDraft, setRenameDraft] = useState("");
  const [composerMenuOpen, setComposerMenuOpen] = useState(false);
  const [composerChoiceMenu, setComposerChoiceMenu] = useState<"approval" | "model" | "effort">();
  const [attachmentType, setAttachmentType] = useState<ComposerAttachment>();
  const [messageDraft, setMessageDraft] = useState("");
  const [takeoverOpen, setTakeoverOpen] = useState(false);
  const [nativeBackends, setNativeBackends] = useState<AgentBackendDescription[]>([]);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [scheduleConversationId, setScheduleConversationId] = useState<string>();
  const [runtimeCenterOpen, setRuntimeCenterOpen] = useState(false);
  const [runtimeEventsError, setRuntimeEventsError] = useState<string>();
  const [runtimeNavigationError, setRuntimeNavigationError] = useState<string>();
  const runtimeEventCacheRef = useRef(new Map<string, AgentRuntimeEvent[]>());
  const runtimeReadIdRef = useRef<string | undefined>(undefined);
  const runtimeNavigationRef = useRef(0);
  const [appliedRuntimeRequest, setAppliedRuntimeRequest] = useState<number>();
  useEffect(() => {
    if (!runtimeCenterRequest) return;
    // Acknowledge only after the dialog has rendered. Until then its error
    // boundary must stay visible even when the Bot workspace itself is hidden.
    if (runtimeCenterRequest.request === appliedRuntimeRequest) {
      onRuntimeCenterHandled?.();
      return;
    }
    setAppliedRuntimeRequest(runtimeCenterRequest.request);
    setRuntimeCenterOpen(!runtimeCenterRequest.toggle || !runtimeCenterOpen);
  }, [appliedRuntimeRequest, onRuntimeCenterHandled, runtimeCenterOpen, runtimeCenterRequest]);
  // Executions with a command in flight; other executions stay usable.
  const [busyExecutions, setBusyExecutions] = useState<ReadonlySet<string>>(() => new Set());
  const [leadOpen, setLeadOpen] = useState(false);
  const [takeoverTargets, setTakeoverTargets] = useState<TakeoverTarget[]>([]);
  /** Native targets of the active single chat whose session the user has in a terminal. */
  const [inTerminal, setInTerminal] = useState<string[]>([]);
  const [terminalCommand, setTerminalCommand] = useState<string>();
  const [terminalCopyState, setTerminalCopyState] = useState<"copying" | "copied" | "failed">("copying");
  const terminalCopyRequestRef = useRef(0);
  const [terminalError, setTerminalError] = useState<{ sessionId: string; message: string }>();
  // Tasks, columns and hosts attached to the next message; removable until sent.
  const [attachments, setAttachments] = useState<MessageAttachment[]>([]);
  // The chips as of the last render (or a file read committed since), for reads that finish later.
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const [readingFiles, setReadingFiles] = useState(false);
  const fileReadsRef = useRef(0);
  const fileQueueRef = useRef<Promise<void>>(Promise.resolve());
  // Right-click menu on a sidebar conversation.
  const [sidebarMenu, setSidebarMenu] = useState<{ conversationId: string; x: number; y: number }>();
  const sidebarMenuRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const menu = sidebarMenuRef.current;
    if (!sidebarMenu || !menu) return;
    const positionMenu = (): void => {
      const { width, height } = menu.getBoundingClientRect();
      menu.style.left = `${Math.max(8, Math.min(sidebarMenu.x, window.innerWidth - width - 8))}px`;
      menu.style.top = `${Math.max(8, Math.min(sidebarMenu.y, window.innerHeight - height - 8))}px`;
    };
    positionMenu();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(positionMenu);
    observer?.observe(menu);
    window.addEventListener("resize", positionMenu);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", positionMenu);
    };
  }, [sidebarMenu]);
  // A sidebar row slid aside to show 编辑 / 删除, as session rows do.
  const [revealedRowId, setRevealedRowId] = useState<string>();
  // Read by the gesture handlers, which outlive a render.
  const revealedRef = useRef<string | undefined>(undefined);
  revealedRef.current = revealedRowId;
  const dragTracker = useRef(new SwipeTracker());
  const dragLast = useRef<{ x: number; y: number } | undefined>(undefined);
  const swipeSuppressClick = useRef(new Set<string>());
  const [conversationListElement, setConversationListElement] = useState<HTMLDivElement | null>(null);
  const [effortOptions, setEffortOptions] = useState<string[]>();
  const [modelLabel, setModelLabel] = useState("Codex");
  const [modelOptions, setModelOptions] = useState<BrainModelOption[]>(() => getCachedModelOptions(client.catalogBridge) ?? []);
  const modelOptionsLoader = useMemo(() => ({ active: false, pending: undefined as Promise<void> | undefined }), [client]);
  const [hostSearch, setHostSearch] = useState("");
  // The takeover picker shows the Bot's default hosts (or attached hosts) unless "all hosts" is chosen.
  const [pickerAllHosts, setPickerAllHosts] = useState(false);
  // Picked tmux sessions that were not Moshi connections yet are being added.
  const [addingSessions, setAddingSessions] = useState(false);
  const takeoverRequestRef = useRef(0);
  const [takeoverError, setTakeoverError] = useState<string>();
  // Chip labels captured when picking; a just-added connection may not be in `hosts` yet.
  const [takeoverLabels, setTakeoverLabels] = useState<Readonly<Record<string, string>>>({});
  // Picked sessions already added as connections in an attempt that failed later; reused on retry.
  const [pickAliases, setPickAliases] = useState<ReadonlyMap<string, string>>(() => new Map());
  // A reply addressed to one execution (its plan or question), picked with "回复".
  const [replyTo, setReplyTo] = useState<string>();
  // The message a reply quotes (a member's message, or the card of the task `executionId` replies to).
  const [quote, setQuote] = useState<BotMessageReplyTo & { executionId?: string }>();
  // The room's members dialog: open, saving, and why the last save failed.
  const [members, setMembers] = useState<{ busy: boolean; error?: string }>();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const messageEndRef = useRef<HTMLDivElement>(null);
  const messagesRef = useRef<HTMLDivElement>(null);
  // The chat follows new content only while the user is at the bottom; scrolling up to read stops it.
  const followRef = useRef(true);
  const [unseen, setUnseen] = useState(false);
  const messageInputRef = useRef<HTMLTextAreaElement>(null);
  // Fall back to the most recent conversation when the stored selection is gone.
  const parentConversationId = workspace.conversations.some((conversation) => conversation.id === selectedConversationId)
    ? selectedConversationId
    : workspace.conversations[0]?.id ?? "";
  // A conversation's task threads; the chat shown is the selected thread's, or the conversation's own.
  // Core reports every thread change, so actions below never write the list themselves.
  const threads = useThreads(client, parentConversationId, loaded);
  const [threadSelection, setThreadSelection] = useState(readThreadSelection);
  const activeThread = threads.find((thread) => thread.id === threadSelection[parentConversationId]);
  const activeConversationId = activeThread?.id ?? parentConversationId;
  const [threadPrefs, setThreadPrefs] = useState(readThreadPrefs);
  const [threadBarOpen, setThreadBarOpen] = useState(false);
  const [threadListOpen, setThreadListOpen] = useState(false);
  const [threadSettingsOpen, setThreadSettingsOpen] = useState(false);
  const [linkMode, setLinkMode] = useState<"task" | "stage">();
  const [threadNotice, setThreadNotice] = useState<string>();
  /** Threads opened before, newest last, for 上一个任务; undefined is the conversation itself. */
  const threadHistoryRef = useRef<Array<string | undefined>>([]);
  const activeIdRef = useRef(activeConversationId);
  const parentIdRef = useRef(parentConversationId);
  const threadIdRef = useRef(activeThread?.id);
  const olderLoadedRef = useRef(false);
  const loadingOlderRef = useRef(false);
  const threadOlderLoadedRef = useRef(false);
  activeIdRef.current = activeConversationId;
  // A remembered task thread shows once the conversation's threads arrive; until then the
  // conversation itself is only a moment's stand-in, not a place to go back to.
  const threadPending = Boolean(threadSelection[parentConversationId]) && !activeThread && threads.length === 0;
  useLayoutEffect(() => {
    if (threadPending || (!loaded && !loadError)) return;
    onConversationChange?.(activeConversationId || undefined);
  }, [activeConversationId, loadError, loaded, onConversationChange, threadPending]);
  parentIdRef.current = parentConversationId;
  threadIdRef.current = activeThread?.id;
  const selectThread = useCallback((parentId: string, threadId: string | undefined): void => {
    setThreadSelection((current) => {
      const { [parentId]: _previous, ...rest } = current;
      const next = threadId ? { ...rest, [parentId]: threadId } : rest;
      writeThreadSelection(next);
      return next;
    });
  }, []);
  const openFocusedThread = useCallback((threadId: string): void => {
    const request = ++focusThreadRequestRef.current;
    setFocusThreadError(undefined);
    void client.invoke<string | null>(botChannels.threadParent, { threadId }).then((parentId) => {
      if (request !== focusThreadRequestRef.current) return;
      if (!parentId) throw new Error(en ? "Could not find the conversation for this task" : "找不到这个任务所属的对话");
      setSelectedConversationId(parentId);
      writeActiveConversationId(parentId);
      selectThread(parentId, threadId);
    }).catch((error: unknown) => {
      if (request === focusThreadRequestRef.current) setFocusThreadError({ threadId, message: errorText(error) });
    });
  }, [client, selectThread]);
  useEffect(() => {
    if (!focusRequest) return;
    const { conversationId, reveal } = focusRequest;
    onFocusHandled?.();
    if (reveal) setRevealConversation({ id: conversationId, request: focusRequest.request });
    // A notification from a task's thread opens that thread in its conversation.
    if (conversationId.startsWith("thread-")) {
      openFocusedThread(conversationId);
      return;
    }
    focusThreadRequestRef.current += 1;
    setFocusThreadError(undefined);
    // The conversation's own chat, as the sidebar opens it: not a task thread it showed last.
    setSelectedConversationId(conversationId);
    selectThread(conversationId, undefined);
  }, [focusRequest, onFocusHandled, openFocusedThread, selectThread]);
  // Pin the fallback, so a Bot posting elsewhere (which reorders the list) does not switch chats under the user.
  useEffect(() => {
    if (parentConversationId && parentConversationId !== selectedConversationId) setSelectedConversationId(parentConversationId);
  }, [parentConversationId, selectedConversationId]);
  useEffect(() => {
    threadHistoryRef.current = [];
    setThreadListOpen(false);
    setThreadNotice(undefined);
    boardRequestRef.current += 1;
    setBoard(undefined);
    setBoardError(undefined);
  }, [parentConversationId]);
  useEffect(() => {
    if (!threadNotice) return;
    const timer = window.setTimeout(() => setThreadNotice(undefined), 4_000);
    return () => window.clearTimeout(timer);
  }, [threadNotice]);

  /** Selects a conversation's own chat, or an exact task already known to belong to it. */
  const setActiveConversationId = useCallback((id: string, threadId?: string): void => {
    focusThreadRequestRef.current += 1;
    setFocusThreadError(undefined);
    setSelectedConversationId(id);
    writeActiveConversationId(id);
    selectThread(id, threadId);
  }, [selectThread]);

  /** 运行中心's 打开对话: shows the chat an execution belongs to, or its task thread inside the parent. */
  const openExecutionConversation = useCallback((execution: ExecutionRecord): void => {
    const request = ++runtimeNavigationRef.current;
    setRuntimeNavigationError(undefined);
    // Into the chat just opened, once it shows; not back to what opened 运行中心.
    const focusComposer = (): void => { requestAnimationFrame(() => requestAnimationFrame(() => messageInputRef.current?.focus())); };
    const { conversationId } = execution;
    const open = (parentId: string): void => {
      if (request !== runtimeNavigationRef.current) return;
      onActivate?.();
      setRuntimeCenterOpen(false);
      setSelectedConversationId(parentId);
      writeActiveConversationId(parentId);
      selectThread(parentId, conversationId.startsWith("thread-") ? conversationId : undefined);
      focusComposer();
    };
    if (!conversationId.startsWith("thread-")) { open(conversationId); return; }
    void client.invoke<string | null>(botChannels.threadParent, { threadId: conversationId }).then((parentId) => {
      if (!parentId) throw new Error(en ? "Could not find the conversation for this task" : "找不到这个任务所属的对话");
      open(parentId);
    }).catch((error: unknown) => {
      if (request === runtimeNavigationRef.current) setRuntimeNavigationError(errorText(error));
    });
  }, [client, onActivate, selectThread]);

  const run = useCallback(async <T,>(action: () => Promise<T>): Promise<T | undefined> => {
    try {
      setActionError(undefined);
      return await action();
    } catch (error) {
      setActionError(errorText(error));
      return undefined;
    }
  }, []);

  const refreshWorkspace = useCallback(async (): Promise<void> => {
    setWorkspace(validSnapshot(await client.snapshot(), en));
  }, [client, en]);

  useEffect(() => {
    let cancelled = false;
    void client.invoke<string>(botChannels.modelLabel)
      .then((label) => {
        if (!cancelled && typeof label === "string" && label.trim()) setModelLabel(label.trim());
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [client]);

  const refreshModelOptions = useCallback((): Promise<void> => {
    // A main-process push can supersede a stalled IPC call in the shared store.
    if (client.catalogBridge) {
      const bridge = client.catalogBridge;
      return loadModelOptions(bridge).then((options) => {
        if (modelOptionsLoader.active) setModelOptions(getCachedModelOptions(bridge) ?? options);
      }).catch(() => undefined);
    }
    if (modelOptionsLoader.pending) return modelOptionsLoader.pending;
    const pending = client.invoke<BrainModelOption[]>(botChannels.modelOptions)
      .then((options) => {
        if (modelOptionsLoader.active && Array.isArray(options)) setModelOptions(options);
      })
      // Keep the last usable catalogue when Core is temporarily unreachable.
      .catch(() => undefined)
      .finally(() => {
        modelOptionsLoader.pending = undefined;
      });
    modelOptionsLoader.pending = pending;
    return pending;
  }, [client, modelOptionsLoader]);

  useEffect(() => {
    modelOptionsLoader.active = true;
    const unsubscribeModels = client.catalogBridge && subscribeModelOptions(client.catalogBridge, setModelOptions);
    const refresh = (): void => { void refreshModelOptions(); };
    refresh();
    window.addEventListener("focus", refresh);
    // Managed Claude/Codex account switches invalidate their quota snapshots.
    const unsubscribeAccounts = window.moshi?.onRateLimitsUpdated?.(refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      unsubscribeAccounts?.();
      unsubscribeModels?.();
      modelOptionsLoader.active = false;
    };
  }, [client, modelOptionsLoader, refreshModelOptions]);

  useEffect(() => {
    if (composerChoiceMenu === "model" || botEditorOpen) void refreshModelOptions();
  }, [botEditorOpen, composerChoiceMenu, refreshModelOptions]);

  // Availability can change while the app runs (a CLI installed or updated), so ask each time the picker or the Bot editor opens.
  useEffect(() => {
    if (!takeoverOpen && !botEditorOpen) return;
    let cancelled = false;
    void client.invoke<AgentBackendDescription[]>(botChannels.agentBackends)
      .then((backends) => {
        if (!cancelled && Array.isArray(backends)) setNativeBackends(backends);
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [botEditorOpen, client, takeoverOpen]);

  const refreshMessages = useCallback(async (conversationId: string): Promise<void> => {
    if (!conversationId) {
      setMessages([]);
      setHasOlderMessages(false);
      return;
    }
    const page = await client.messages({ conversationId, limit: MESSAGE_PAGE_SIZE });
    if (parentIdRef.current !== conversationId) return;
    setMessages((current) => {
      // Keep already loaded older pages when new messages arrive.
      const firstNew = page[0];
      const overlap = firstNew ? current.findIndex((message) => message.id === firstNew.id) : -1;
      return overlap > 0 ? [...current.slice(0, overlap), ...page] : page;
    });
    // Once older pages were loaded, only loading them decides whether more exist.
    if (!olderLoadedRef.current) setHasOlderMessages(page.length === MESSAGE_PAGE_SIZE);
  }, [client]);

  const refreshThreadMessages = useCallback(async (threadId: string): Promise<void> => {
    const page = await client.messages({ conversationId: threadId, limit: MESSAGE_PAGE_SIZE });
    if (threadIdRef.current !== threadId) return;
    setThreadMessages((current) => {
      const firstNew = page[0];
      const overlap = firstNew ? current.findIndex((message) => message.id === firstNew.id) : -1;
      return overlap > 0 ? [...current.slice(0, overlap), ...page] : page;
    });
    if (!threadOlderLoadedRef.current) setThreadHasOlder(page.length === MESSAGE_PAGE_SIZE);
  }, [client]);

  const refreshQueuedMessages = useCallback(async (conversationId: string): Promise<QueuedBotMessage[]> => {
    if (!conversationId || activeIdRef.current !== conversationId) return [];
    const request = ++queueRequestRef.current;
    let items: QueuedBotMessage[] = [];
    try {
      const result = await client.invoke<QueuedBotMessage[]>(botChannels.queueList, { conversationId });
      if (Array.isArray(result)) items = result;
    } catch {
      // Older Core versions and test clients may not serve the persistent queue yet.
    }
    if (activeIdRef.current === conversationId && queueRequestRef.current === request) setQueuedMessages(items);
    return items;
  }, [client]);

  const sendBotMessage = useCallback(async (input: SendBotMessageInput): Promise<BotMessageRecord | QueuedBotMessage> => {
    const message = await client.sendMessage(input);
    void refreshQueuedMessages(input.conversationId);
    return message;
  }, [client, refreshQueuedMessages]);

  const queueAction = async (id: string, channel: string, payload: unknown): Promise<void> => {
    const conversationId = activeConversationId;
    const action = ++queueActionRef.current;
    setBusyQueueId(id);
    try {
      await client.invoke(channel, payload);
    } finally {
      // Keep IPC failures rejected so the tray can show its inline error and preserve edits.
      await refreshQueuedMessages(conversationId);
      if (queueActionRef.current === action) setBusyQueueId(undefined);
    }
  };

  useEffect(() => {
    setQueuedMessages([]);
    setBusyQueueId(undefined);
    if (loaded && activeConversationId) void refreshQueuedMessages(activeConversationId);
    return () => {
      queueRequestRef.current += 1;
      queueActionRef.current += 1;
    };
  }, [activeConversationId, loaded, refreshQueuedMessages]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        await client.importLegacy(readLegacyBotWorkspace());
        const next = validSnapshot(await client.snapshot(), en);
        if (cancelled) return;
        setWorkspace(next);
        setLoaded(true);
      } catch (error) {
        if (!cancelled) setLoadError(errorText(error));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client]);

  useEffect(() => {
    let cancelled = false;
    void client.invoke<string[]>(botChannels.effortOptions)
      .then((options) => {
        if (!cancelled && Array.isArray(options) && options.length) setEffortOptions(options);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [client]);

  const activeWorkspaceRef = useRef(active);
  activeWorkspaceRef.current = active;
  // Autopilot also shows the Bot list via portals, even with the chat hidden.
  const refreshWhileHidden = runtimeCenterOpen || Boolean(sidebar?.list);
  const refreshWhileHiddenRef = useRef(refreshWhileHidden);
  refreshWhileHiddenRef.current = refreshWhileHidden;
  const dirtyWorkspaceWhileHiddenRef = useRef(false);
  const dirtyMessagesWhileHiddenRef = useRef(false);

  useEffect(() => {
    if (!active && !refreshWhileHidden) return;
    if (dirtyWorkspaceWhileHiddenRef.current) {
      dirtyWorkspaceWhileHiddenRef.current = false;
      void refreshWorkspace().catch(() => undefined);
    }
    if (!active || !dirtyMessagesWhileHiddenRef.current) return;
    dirtyMessagesWhileHiddenRef.current = false;
    if (parentIdRef.current) void refreshMessages(parentIdRef.current).catch(() => undefined);
    const threadId = threadIdRef.current;
    if (threadId) void refreshThreadMessages(threadId).catch(() => undefined);
    if (activeIdRef.current) void refreshQueuedMessages(activeIdRef.current);
  }, [active, refreshWhileHidden, refreshMessages, refreshQueuedMessages, refreshThreadMessages, refreshWorkspace]);

  useEffect(() => {
    const affectedBots = new Set<string>();
    let sidebarTimer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = client.onChanged((event) => {
      const ids = new Set(event.conversationIds);
      if (ids.size) {
        for (const id of event.botIds ?? []) affectedBots.add(id);
        // The previous snapshot also covers a Bot just removed from a group.
        for (const conversation of conversationsRef.current) {
          if (ids.has(conversation.id)) for (const id of conversation.memberIds) affectedBots.add(id);
        }
        if (affectedBots.size && sidebarTimer === undefined) {
          sidebarTimer = setTimeout(() => {
            sidebarTimer = undefined;
            const changed = [...affectedBots];
            affectedBots.clear();
            setSidebarRevisions((current) => {
              const next = new Map(current);
              for (const id of changed) next.set(id, (next.get(id) ?? 0) + 1);
              return next;
            });
          }, SIDEBAR_REFRESH_DELAY_MS);
        }
      } else {
        // Workspace-wide notifications can include settings/availability changes.
        void refreshModelOptions();
      }
      if (!activeWorkspaceRef.current && !refreshWhileHiddenRef.current) {
        dirtyWorkspaceWhileHiddenRef.current = true;
        dirtyMessagesWhileHiddenRef.current = true;
        return;
      }
      void refreshWorkspace().catch(() => undefined);
      if (!activeWorkspaceRef.current) {
        dirtyMessagesWhileHiddenRef.current = true;
        return;
      }
      if (ids.has(parentIdRef.current)) void refreshMessages(parentIdRef.current).catch(() => undefined);
      const threadId = threadIdRef.current;
      if (threadId && ids.has(threadId)) void refreshThreadMessages(threadId).catch(() => undefined);
      const conversationId = activeIdRef.current;
      if (!ids.size || ids.has(conversationId)) void refreshQueuedMessages(conversationId);
    });
    return () => {
      unsubscribe();
      clearTimeout(sidebarTimer);
    };
  }, [client, refreshMessages, refreshModelOptions, refreshQueuedMessages, refreshThreadMessages, refreshWorkspace]);

  useEffect(() => {
    setMessages([]);
    setHasOlderMessages(false);
    olderLoadedRef.current = false;
    if (!loaded || !parentConversationId) return;
    void refreshMessages(parentConversationId).catch((error) => setActionError(errorText(error)));
  }, [parentConversationId, loaded, refreshMessages]);

  const activeThreadId = activeThread?.id;
  useEffect(() => {
    setThreadMessages([]);
    setThreadHasOlder(false);
    threadOlderLoadedRef.current = false;
    setUnfoldedRuns(new Set());
    if (!loaded || !activeThreadId) return;
    void refreshThreadMessages(activeThreadId).catch((error) => setActionError(errorText(error)));
  }, [activeThreadId, loaded, refreshThreadMessages]);

  useEffect(() => {
    setConversationMenuOpen(false);
    takeoverRequestRef.current += 1;
    setTakeoverOpen(false);
    setAddingSessions(false);
    setTakeoverError(undefined);
    // Session links belong to a conversation; one-off message attachments do not.
    const linked = workspace.conversations.find((conversation) => conversation.id === parentConversationId)?.linkedTargets ?? [];
    setTakeoverTargets(linked);
    // One-off attachments stay behind with the conversation the user left; their previews are not needed again.
    releaseImagePreviews(attachmentsRef.current);
    setAttachments([]);
    setReplyTo(undefined);
    setQuote(undefined);
  }, [activeConversationId]);

  const loadOlderMessages = async (): Promise<void> => {
    const oldest = messages[0];
    if (!oldest || loadingOlderRef.current) return;
    const conversationId = parentConversationId;
    loadingOlderRef.current = true;
    try {
      const page = await run(() => client.messages({ conversationId, beforeId: oldest.id, limit: MESSAGE_PAGE_SIZE }));
      // The user may have switched conversations while the page was loading.
      if (!page || parentIdRef.current !== conversationId) return;
      olderLoadedRef.current = true;
      // The user asked for the earlier rows: show the whole list, not only the latest ones.
      setFullTimelineView(`${conversationId}|${oldest.conversationId}`);
      setMessages((current) => current[0]?.id === oldest.id ? [...page, ...current] : current);
      setHasOlderMessages(page.length === MESSAGE_PAGE_SIZE);
    } finally {
      loadingOlderRef.current = false;
    }
  };

  const loadOlderThreadMessages = async (): Promise<void> => {
    const oldest = threadMessages[0];
    const threadId = activeThreadId;
    if (!oldest || !threadId || loadingOlderRef.current) return;
    loadingOlderRef.current = true;
    try {
      const page = await run(() => client.messages({ conversationId: threadId, beforeId: oldest.id, limit: MESSAGE_PAGE_SIZE }));
      if (!page || threadIdRef.current !== threadId) return;
      threadOlderLoadedRef.current = true;
      setThreadMessages((current) => current[0]?.id === oldest.id ? [...page, ...current] : current);
      setThreadHasOlder(page.length === MESSAGE_PAGE_SIZE);
    } finally {
      loadingOlderRef.current = false;
    }
  };

  const state = workspace;
  const parentConversation = state.conversations.find(
    (conversation) => conversation.id === parentConversationId,
  );
  // A thread is its conversation under the task's name (Core reads its settings the same way).
  const activeConversation: BotConversationRecord | undefined = parentConversation && activeThread
    ? { ...parentConversation, id: activeThread.id, name: activeThread.title, parentId: parentConversation.id, taskId: activeThread.taskId, lastMessage: undefined, messageCount: 1 }
    : parentConversation;
  useEffect(() => {
    setTerminalCommand(undefined);
    terminalCopyRequestRef.current += 1;
    setTerminalCopyState("copying");
    setTerminalError(undefined);
    if (!activeConversationId) { setInTerminal([]); return; }
    let cancelled = false;
    void client.invoke<string[]>(botChannels.terminalSessions, { conversationId: activeConversationId })
      .then((ids) => { if (!cancelled && Array.isArray(ids)) setInTerminal(ids); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [client, activeConversationId]);

  const activeBot = activeConversation?.kind === "direct"
    ? state.bots.find((bot) => bot.id === activeConversation.memberIds[0])
    : undefined;
  const activeMembers = activeConversation?.memberIds
    .map((id) => state.bots.find((bot) => bot.id === id))
    .filter((bot): bot is BotContact => Boolean(bot)) ?? [];
  const activeLead = activeConversation?.kind === "group"
    ? activeMembers.find((bot) => bot.id === activeConversation.leadBotId)
    : undefined;
  // Where each member of a group room works, when any has a computer of its own (bot/sharing).
  const computerPins = useBotComputerPins(client, activeConversation?.kind === "group" || parentConversation?.kind === "group");
  // Bot items (事项): a toggle in the chat's header and the panel beside the chat.
  const itemsPanel = useBotItemsPanel({
    client, language: lang, conversation: parentConversation, threadIds: threads.map((thread) => thread.id), members: activeMembers, tasks,
    onOpenConversation: (conversationId) => (conversationId.startsWith("thread-") ? openFocusedThread(conversationId) : setActiveConversationId(conversationId)),
  });
  // A Bot's chats with the Agent executions each started, and its activity: a toggle and a panel beside the chat.
  const openPanelConversation = useCallback((conversationId: string): void => {
    if (conversationId.startsWith("thread-")) openFocusedThread(conversationId);
    else setActiveConversationId(conversationId);
  }, [openFocusedThread, setActiveConversationId]);
  const openSchedules = (conversationId = activeConversationId): void => {
    if (conversationId !== activeConversationId) openPanelConversation(conversationId);
    setScheduleConversationId(conversationId);
    setScheduleOpen(true);
  };
  const sidePanel = useBotSidePanel({
    client, language: lang, conversation: parentConversation, members: activeMembers, hosts, onOpenConversation: openPanelConversation,
    onOpenSession, onOpenSchedules: openSchedules, onOpenConnectors: (bot) => openBotSettings(bot, "connectors"),
  });
  const selectedProvider = activeConversation?.brainProvider ?? "codex";
  const modelGroups = useMemo(() => {
    const groups = new Map<BrainProvider, BrainModelOption[]>();
    for (const option of modelOptions) {
      const options = groups.get(option.provider) ?? [];
      options.push(option);
      groups.set(option.provider, options);
    }
    return [...new Set([...brainProviders, ...groups.keys()])]
      .flatMap((provider) => {
        const options = groups.get(provider);
        return options?.length ? [{ provider, options, label: brainProviderLabel(provider, options, en) }] : [];
      });
  }, [en, modelOptions]);
  const selectedModel = brainModel(modelOptions, selectedProvider, activeConversation?.brainModel);
  const selectedModelLabel = (en ? selectedModel?.labelEn ?? selectedModel?.label : selectedModel?.label) ?? (activeConversation?.brainModel || (selectedProvider === "codex" ? modelLabel : brainProviderLabel(selectedProvider, [], en)));
  const selectedEfforts = selectedModel?.supportedEfforts ?? (selectedProvider === "codex" ? effortOptions ?? ["low", "medium"] : []);
  // In a direct chat, what the Bot set for itself is what it uses; the composer shows that instead.
  const botSelectedModel = activeBot?.defaultAgent ? brainModel(modelOptions, activeBot.defaultAgent, activeBot.model) : undefined;
  const botModel = activeBot?.defaultAgent && (isBrainProvider(activeBot.defaultAgent) || modelGroups.some(({ provider }) => provider === activeBot.defaultAgent))
    ? { provider: activeBot.defaultAgent, label: (en ? botSelectedModel?.labelEn ?? botSelectedModel?.label : botSelectedModel?.label)
      ?? (activeBot.model || (en ? `${brainProviderLabel(activeBot.defaultAgent, [], true)} (default)` : `${brainProviderLabel(activeBot.defaultAgent)}（默认）`)) }
    : undefined;
  const modelProvider = botModel?.provider ?? selectedProvider;
  const embedded = findModelOption(modelOptions, modelProvider, botModel ? activeBot?.model : activeConversation?.brainModel)?.embeddedEffort;
  const botEffort = embedded ?? activeBot?.reasoningEffort;
  const filteredBots = state.bots.filter((bot) => {
    const query = contactSearch.trim().toLocaleLowerCase();
    return !query || `${bot.name} ${bot.responsibility}`.toLocaleLowerCase().includes(query);
  });
  const filteredEditorHosts = hosts.filter(({ host }) => {
    const query = hostSearch.trim().toLocaleLowerCase();
    return !query || `${host.displayName} ${host.id}`.toLocaleLowerCase().includes(query);
  });
  const executions = state.executions ?? [];
  const approvals = state.pendingApprovals ?? [];
  const replying = state.replying ?? [];
  // The sidebar Bot group's search and arrangement.
  const arrangement = useBotSidebarArrangement({
    conversations: state.conversations, bots: state.bots, executions, replying, language: lang,
    onOpen: (conversationId) => { onActivate?.(); setActiveConversationId(conversationId); },
  });
  const conversationExecutions = executions.filter((execution) => execution.conversationId === activeConversationId);
  const activeConversationRunningExecutions = conversationExecutions.filter(isActiveExecution);
  const isConversationRunning = activeConversationRunningExecutions.length > 0;
  const conversationHasActiveChat = activeConversationRunningExecutions.some((execution) => execution.mode === "chat");
  const processingChatExecutions = conversationExecutions.filter(isChatProcessing);
  const chatProgressKey = processingChatExecutions
    .map((execution) => `${execution.id}:${execution.state}:${execution.activities?.at(-1)?.seq ?? 0}`)
    .join("|");
  const stripConversationExecutions = conversationExecutions.filter((execution) => execution.mode !== "chat"
    || (execution.state === "waiting_user" && execution.waitingFor === "paused"));
  const botStatus = (bot?: BotContact): BotStatus => {
    const mine = executions.filter((execution) => execution.botId === bot?.id && isActiveExecution(execution));
    if (mine.some((execution) => execution.state === "waiting_user" || execution.state === "waiting_approval")) return "waiting";
    if (mine.length > 0) return "working";
    return replying.some((entry) => entry.botId === bot?.id) ? "replying" : "idle";
  };
  const replyingHere = replying
    .filter((entry) => entry.conversationId === activeConversationId)
    .map((entry) => state.bots.find((bot) => bot.id === entry.botId))
    .filter((bot): bot is BotContact => Boolean(bot));
  const clientInvoke = useCallback(<T,>(channel: string, payload?: unknown) => client.invoke<T>(channel, payload), [client]);
  // Hosts the picker starts with: hosts attached to the message, else the Bot's default hosts.
  const preferredHostIds = useMemo(() => {
    const attached = attachments.filter((item) => item.kind === "host").map((item) => item.id);
    if (attached.length) return attached;
    return activeConversation?.kind === "direct" ? activeBot?.hostIds ?? [] : [];
  }, [activeBot?.hostIds, activeConversation?.kind, attachments]);
  const scopedHosts = useMemo(() => !pickerAllHosts && preferredHostIds.length
    ? hosts.filter(({ host }) => preferredHostIds.includes(host.id))
    : hosts, [hosts, pickerAllHosts, preferredHostIds]);
  // Every host is read when the picker opens, so picks on hosts hidden by the filter are checked too.
  const liveTmux = useLiveTmux(hosts, takeoverOpen, clientInvoke);
  const nativeOptions = useMemo<TakeoverOption[]>(() => takeoverTargets.filter((target) => target.transport === "native").map((target) => ({
    ...target,
    hostName: "ELO Core",
    name: `${agentBackendLabel(target.provider ?? "codex")} · ${target.label ?? target.cwd ?? (en ? "Project" : "项目")}${target.worktree ? (en ? " (isolated worktree)" : "（独立 worktree）") : ""}`,
    detail: target.cwd ?? (en ? "Native Agent" : "原生 Agent"),
  })), [en, takeoverTargets]);
  const sessionOptions = useMemo(() => [...nativeOptions, ...takeoverOptions(scopedHosts, executions, liveTmux, lang)], [executions, lang, nativeOptions, scopedHosts, liveTmux]);
  // All hosts' options, so sessions already picked on a host outside the filter stay picked.
  const allSessionOptions = useMemo(() => [...nativeOptions, ...takeoverOptions(hosts, executions, liveTmux, lang)], [executions, hosts, lang, liveTmux, nativeOptions]);
  // A reply target only makes sense while that task waits for the user.
  useEffect(() => {
    if (replyTo && !executions.some((execution) => execution.id === replyTo && execution.state === "waiting_user" && execution.waitingFor !== "paused")) {
      setReplyTo(undefined);
      // The card's quote leaves with it.
      setQuote((current) => current?.executionId === replyTo ? undefined : current);
    }
  }, [executions, replyTo]);

  /** Plan, question and terminal-choice cards: only the latest one per task carries buttons. */
  const latestCards = useMemo(() => {
    const latest = new Map<string, string>();
    for (const message of [...messages, ...threadMessages]) {
      if (message.meta?.kind === "plan" || message.meta?.kind === "question" || message.meta?.kind === "choice") latest.set(message.meta.executionId, message.id);
      // A held handoff offers "继续派活" only while no later message reports on it.
      if (message.meta?.kind === "handoff") latest.set(`handoff:${message.meta.handoffId}`, message.id);
    }
    return new Set(latest.values());
  }, [messages, threadMessages]);

  /** Projects other chats work in, newest first, for picking one in a click. */
  const recentWorkspaces = useMemo(() => {
    const seen = new Set<string>();
    const result: Array<{ hostId: string; path: string }> = [];
    for (const conversation of state.conversations) {
      const workspace = conversation.workspace;
      if (workspace?.kind !== "project" || !workspace.path) continue;
      const key = `${workspace.hostId}\n${workspace.path}`;
      if (!seen.has(key)) result.push({ hostId: workspace.hostId, path: workspace.path });
      seen.add(key);
    }
    return result.slice(0, 8);
  }, [state.conversations]);

  const recentProjects = useMemo(() => {
    const localHostIds = new Set([coreHostId, ...hosts.filter(({ host }) => isLocalHost(host, window.moshi?.localUser)).map(({ host }) => host.id)]);
    const paths = [
      ...recentWorkspaces.filter((entry) => localHostIds.has(entry.hostId)).map((entry) => entry.path),
      ...hosts.filter(({ host }) => localHostIds.has(host.id)).flatMap(({ sessions }) => sessions.flatMap((session) => session.cwd ? [session.cwd] : [])),
    ];
    return [...new Set(paths)].slice(0, 12).map((path) => ({ label: path.split("/").filter(Boolean).at(-1) ?? path, path }));
  }, [recentWorkspaces, hosts]);

  const finishNewBotSetup = async (created: Parameters<NewBotDialogProps["onCreated"]>[0]): Promise<void> => {
    const githubHost = githubHostRead.current;
    setNewBotEntry(undefined);
    const { setup, templateId } = created;
    // Select only after the snapshot contains the newly created conversation.
    await refreshWorkspace();
    setActiveConversationId(created.conversation.id);
    if (!setup) return;
    const template = botTemplate(templateId);
    try {
      if (setup.workspacePath) await client.invoke(botChannels.setConversationOptions, {
        id: created.conversation.id, workspace: { kind: "project", hostId: coreHostId, path: setup.workspacePath },
      });
      if (setup.repoSlug) {
        const triggers = [...(template?.repoTriggers ?? [])];
        // Existing PR review setup also listens for failed CI checks.
        if (templateId === "pr-review" && !triggers.includes("ci_failed")) triggers.push("ci_failed");
        // The user can submit the dialog before gh finishes reading the active account.
        const host = setup.host ?? (setup.source === "github" ? githubEnterpriseHost(await githubHost) : undefined);
        const draft: RepoRuleDraft = {
          botId: created.bot.id, conversationId: created.conversation.id, source: setup.source ?? "github", repo: setup.repoSlug,
          ...(host ? { host } : {}),
          triggers, enabled: true,
        };
        const rule = await client.invoke<RepoRuleRecord>(botChannels.repoRulesSave, draft);
        if (!rule?.id) throw new Error(en ? "Repository rule failed to save. Please try again in Connectors." : "仓库规则没有保存成功，请在连接器中重试。");
        const specs = template?.schedules;
        if (specs?.length) {
          const conversationId = created.conversation.id;
          const schedules = await client.invoke<BotScheduleRecord[]>(botChannels.scheduleList, { conversationId });
          const repoTarget = `${rule.source === "gitlab" ? "GitLab" : "GitHub"} · ${rule.host}/${rule.repo}`;
          const targetLine = en ? `Target repository: ${repoTarget}` : `目标仓库：${repoTarget}`;
          for (const schedule of schedules) {
            const isTemplateSchedule = specs.some(({ name, prompt }) =>
              (schedule.name === name["zh-CN"] && schedule.prompt === prompt["zh-CN"])
              || (schedule.name === name.en && schedule.prompt === prompt.en));
            if (schedule.conversationId === conversationId && isTemplateSchedule) {
              await client.invoke(botChannels.scheduleSave, { ...schedule, prompt: `${schedule.prompt}\n\n${targetLine}` });
            }
          }
        }
        if (!setup.runTestNow) {
          showToast(en ? "Auto-monitoring enabled" : "已开启自动监听");
          return;
        }
        try {
          const events = await client.invoke<RepoRuleEvent[]>(botChannels.repoRulesRunNow, { id: rule.id });
          const rules = await client.invoke<RepoRuleRecord[]>(botChannels.repoRulesList, { botId: created.bot.id });
          const checked = Array.isArray(rules) ? rules.find((entry) => entry.id === rule.id) : undefined;
          if (checked?.lastError) throw new Error(checked.lastError);
          if (!checked || !Array.isArray(events)) throw new Error(en ? "Could not read check results" : "无法读取检查结果");
          if (!checked.enabled) showToast(en ? "Rule saved; auto-monitoring is disabled" : "已保存规则，自动监听已停用");
          else showToast(events.length
            ? (en ? `Auto-monitoring enabled; matched ${events.length} ${events.length === 1 ? "event" : "events"}` : `已开启自动监听并命中 ${events.length} 条事件`)
            : (en ? "Auto-monitoring enabled; no new events right now" : "已开启自动监听，当前暂无新事件"));
        } catch (error) {
          showToast(en ? `Rule saved, but initial check failed: ${errorText(error)}` : `已保存规则，但首次检查失败：${errorText(error)}`);
        }
      } else if (setup.runTestNow) {
        const trial = templateId === "ci-failures" ? (en ? "CI check" : "CI 检查") : template ? templateText(template.name, lang) : (en ? "code review" : "代码审查");
        await sendBotMessage({ conversationId: created.conversation.id, clientMessageId: newClientMessageId(),
          text: en
            ? `Please run a first ${trial} in ${setup.workspacePath ?? "the current workspace"}, check the current status, and post the results to this chat.`
            : `请在${setup.workspacePath ?? "当前工作区"}试跑第一次${trial}，检查当前状态并把结果发到本对话。` });
        showToast(en ? "Initial test run sent" : "已发送首轮试跑任务");
      }
    } finally {
      await refreshWorkspace();
    }
  };

  const withExecutionLock = (executionId: string, work: () => Promise<unknown>): void => {
    if (busyExecutions.has(executionId)) return;
    setBusyExecutions((current) => new Set(current).add(executionId));
    void run(work)
      .then(() => refreshWorkspace().catch(() => undefined))
      .finally(() => setBusyExecutions((current) => {
        const next = new Set(current);
        next.delete(executionId);
        return next;
      }));
  };

  // One action per execution at a time: a double click must not confirm or approve twice.
  const executionAction = (executionId: string, channel: string, payload: unknown): void => {
    withExecutionLock(executionId, () => client.invoke(channel, payload));
  };

  const confirmCancelExecution = (id: string): void => {
    void confirmAction({
      title: en ? "Cancel task" : "取消任务",
      message: en
        ? "Cancel this task? The Bot will stop driving it; the Agent's current turn will finish."
        : "取消这个任务？Bot 会停止推进，Agent 当前这一轮不受影响。",
      confirmLabel: en ? "Cancel task" : "取消任务",
      cancelLabel: en ? "Keep running" : "继续运行",
      danger: true,
    }).then((confirmed) => {
      if (confirmed) executionAction(id, executionChannels.cancel, id);
    });
  };


  const attachmentOptions = useMemo(() => {
    if (attachmentType === "host") {
      return hosts.map(({ host, sessions }) => ({
        id: host.id,
        title: host.displayName,
        detail: en ? `${sessions.length} ${sessions.length === 1 ? "session" : "sessions"}` : `${sessions.length} 个会话`,
      }));
    }
    return [];
  }, [attachmentType, en, hosts]);

  const programmaticEndTopRef = useRef<number | null>(null);
  const pinMessagesToEnd = (): void => {
    const list = messagesRef.current;
    const before = list?.scrollTop;
    messageEndRef.current?.scrollIntoView?.({ block: "end" });
    if (list) {
      list.scrollTop = list.scrollHeight;
      const after = list.scrollTop;
      if (after !== before) programmaticEndTopRef.current = after;
    }
  };
  const scrollToEnd = (): void => {
    followRef.current = true;
    setUnseen(false);
    pinMessagesToEnd();
  };
  const onMessagesScroll = (): void => {
    const list = messagesRef.current;
    if (!list) return;
    const expectedProgrammatic = programmaticEndTopRef.current;
    if (expectedProgrammatic !== null) {
      programmaticEndTopRef.current = null;
      if (followRef.current && Math.abs(list.scrollTop - expectedProgrammatic) <= 2) {
        if (list.scrollHeight - list.scrollTop - list.clientHeight >= 80) pinMessagesToEnd();
        return;
      }
    }
    followRef.current = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
    if (followRef.current) setUnseen(false);
  };
  const lastMessage = (activeThreadId ? threadMessages : messages).at(-1);
  const shownConversationRef = useRef<string | undefined>(undefined);
  const lastMessageIdRef = useRef<string | undefined>(undefined);
  const revealRef = useRef<{ view?: string; latest: string; fresh: Set<string> }>({ latest: "", fresh: new Set() });
  useLayoutEffect(() => {
    // Opening another conversation or task, or sending a message, goes to the end before paint; progress after it does not.
    const switched = shownConversationRef.current !== activeConversationId;
    const sent = lastMessage?.sender === "me" && lastMessage.id !== lastMessageIdRef.current;
    shownConversationRef.current = activeConversationId;
    lastMessageIdRef.current = lastMessage?.id;
    if (switched || sent || followRef.current) scrollToEnd();
    else setUnseen(true);
  }, [messages.at(-1)?.id, threadMessages.at(-1)?.id, activeConversationId, replyingHere.length, chatProgressKey]);

  useEffect(() => {
    const input = messageInputRef.current;
    if (!input) return;
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
  }, [messageDraft]);

  const anyMenuOpen = conversationMenuOpen || composerMenuOpen || workspaceOpen || Boolean(composerChoiceMenu);
  useEffect(() => {
    if (!anyMenuOpen) return;
    const closeMenus = (): void => {
      setConversationMenuOpen(false);
      setComposerMenuOpen(false);
      setWorkspaceOpen(false);
      setComposerChoiceMenu(undefined);
    };
    const onPointerDown = (event: MouseEvent): void => {
      if (!(event.target as Element | null)?.closest?.("[data-bot-menu-anchor]")) closeMenus();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !event.isComposing) closeMenus();
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [anyMenuOpen]);

  /** Draws a row `x` px aside while the fingers move it; no transition, so it stays under them. */
  const drawSwipe = useCallback((shell: HTMLElement, x: number): void => {
    shell.classList.add("bot-conversation-shell--swiping");
    shell.style.setProperty("--swipe-x", `${x}px`);
    const other = revealedRef.current;
    if (other && other !== shell.dataset.swipeId) setRevealedRowId(undefined);
  }, []);

  /** The fingers are off: the row eases from where it is to open or shut. */
  const settleSwipe = useCallback((shell: HTMLElement, result: { rowId: string; open: boolean } | undefined): void => {
    shell.classList.remove("bot-conversation-shell--swiping");
    if (!result) {
      shell.style.removeProperty("--swipe-x");
      return;
    }
    shell.style.setProperty("--swipe-x", `${restingOffset(result.open)}px`);
    if (result.open) {
      setRevealedRowId(result.rowId);
    } else {
      setRevealedRowId((current) => current === result.rowId ? undefined : current);
    }
  }, []);

  // Once the open row is decided, its class holds the offset the fingers left inline.
  useLayoutEffect(() => {
    conversationListElement?.querySelectorAll<HTMLElement>(".bot-conversation-shell:not(.bot-conversation-shell--swiping)")
      .forEach((shell) => shell.style.removeProperty("--swipe-x"));
  }, [conversationListElement, revealedRowId]);

  // A two-finger sideways swipe moves a row with the fingers; up-and-down still scrolls the list.
  useEffect(() => {
    if (!conversationListElement) return;
    const tracker = new SwipeTracker();
    let moving: HTMLElement | undefined;
    let endTimer: number | undefined;
    const end = (): void => {
      window.clearTimeout(endTimer);
      endTimer = undefined;
      const shell = moving;
      moving = undefined;
      const result = tracker.release(performance.now());
      if (shell) settleSwipe(shell, result);
    };
    const onWheel = (event: WheelEvent): void => {
      if (event.ctrlKey) return;
      const shell = (event.target as Element | null)?.closest?.<HTMLElement>("[data-swipe-id]");
      const id = shell?.dataset.swipeId;
      if (!shell || !id) return;
      if (moving && moving !== shell) end();
      const step = tracker.wheel(id, event.deltaX, event.deltaY, performance.now(), restingOffset(revealedRef.current === id));
      if (step === undefined) return;
      event.preventDefault();
      if (typeof step === "number") {
        moving = shell;
        drawSwipe(shell, step);
      }
      window.clearTimeout(endTimer);
      endTimer = window.setTimeout(end, swipeGestureEndMs);
    };
    conversationListElement.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      conversationListElement.removeEventListener("wheel", onWheel);
      window.clearTimeout(endTimer);
    };
  }, [conversationListElement, drawSwipe, settleSwipe]);

  // Actions slide back on a click anywhere else, Escape, or leaving the window.
  useEffect(() => {
    if (!revealedRowId) return;
    const close = (event: PointerEvent): void => {
      if ((event.target as Element | null)?.closest?.(".bot-conversation-shell--revealed")) return;
      setRevealedRowId(undefined);
    };
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !event.isComposing) setRevealedRowId(undefined);
    };
    const closeOnBlur = (): void => setRevealedRowId(undefined);
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("keydown", closeOnEscape, true);
    window.addEventListener("blur", closeOnBlur);
    return () => {
      window.removeEventListener("pointerdown", close, true);
      window.removeEventListener("keydown", closeOnEscape, true);
      window.removeEventListener("blur", closeOnBlur);
    };
  }, [revealedRowId]);

  const anyDialogOpen = Boolean(openImage || sidebarMenu || newBotEntry || board || attachmentType || linkMode) || newChatOpen || botEditorOpen || renameOpen || takeoverOpen || leadOpen || scheduleOpen || runtimeCenterOpen || threadSettingsOpen;
  useEffect(() => {
    if (!anyDialogOpen) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      // Escape inside an IME only dismisses the candidate window.
      if (event.key !== "Escape" || event.isComposing) return;
      if (openImage) setOpenImage(undefined);
      else if (sidebarMenu) setSidebarMenu(undefined);
      else if (renameOpen) setRenameOpen(false);
      else if (board) closeBoard();
      else if (takeoverOpen) {
        // Sessions being added cannot be called back; the picker closes when they are.
        if (addingSessions) return;
        setTakeoverOpen(false);
        setTakeoverError(undefined);
        setPickAliases(new Map());
      }
      else if (scheduleOpen) setScheduleOpen(false);
      else if (runtimeCenterOpen) { runtimeNavigationRef.current += 1; setRuntimeCenterOpen(false); }
      else if (leadOpen) setLeadOpen(false);
      else if (attachmentType) setAttachmentType(undefined);
      else if (linkMode) setLinkMode(undefined);
      else if (threadSettingsOpen) setThreadSettingsOpen(false);
      else if (botEditorOpen && !savingBotRef.current) setBotEditorOpen(false);
      else if (!startingConversationRef.current) setNewChatOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [addingSessions, anyDialogOpen, attachmentType, board, openImage, botEditorOpen, leadOpen, linkMode, renameOpen, runtimeCenterOpen, scheduleOpen, sidebarMenu, takeoverOpen, threadSettingsOpen]);

  // Task threads: opening one, the review queue's 下一个任务, going back, and the two quick actions.
  const openThread = (threadId: string | undefined, options: { back?: boolean } = {}): void => {
    const current = activeThread?.id;
    if (threadId === current) return;
    if (!options.back) threadHistoryRef.current = [...threadHistoryRef.current, current].slice(-50);
    selectThread(parentConversationId, threadId);
    const thread = threads.find((candidate) => candidate.id === threadId);
    if (thread?.status === "waiting" && thread.unread) void reviewThread(client, thread.id, "read").catch(() => undefined);
  };
  const nextThread = (): void => {
    const head = threads.find((thread) => thread.status === "waiting" && thread.id !== activeThread?.id);
    if (head) {
      // Leaving a task undecided sends it to the end of the queue.
      if (activeThread?.status === "waiting") void reviewThread(client, activeThread.id, "skip").catch(() => undefined);
      openThread(head.id);
      return;
    }
    if (activeThread?.status === "waiting") { setThreadNotice(en ? "Only this task is waiting on you" : "只剩这一个等你决定"); return; }
    const running = threads.filter((thread) => thread.status === "running");
    if (running.length === 0) { setThreadNotice(threads.length ? (en ? "No tasks waiting on you" : "没有等你决定的任务了") : (en ? "No linked tasks yet" : "还没有关联任务")); return; }
    // Nothing has finished: step through the running ones to see how they are doing.
    const target = running[(running.findIndex((thread) => thread.id === activeThread?.id) + 1) % running.length];
    setThreadNotice(en ? `${running.length} still running, none finished yet` : `${running.length} 个都在运行，还没有完成的`);
    openThread(target.id);
  };
  const prevThread = (): void => {
    const history = threadHistoryRef.current;
    while (history.length && history.at(-1) !== undefined && !threads.some((thread) => thread.id === history.at(-1))) history.pop();
    if (!history.length) { setThreadNotice(en ? "No previous task in history" : "前面没有看过的任务了"); return; }
    const target = history.pop();
    openThread(target, { back: true });
  };
  const linkTasks = (taskIds: string[]): void => {
    const parentId = parentConversationId;
    setLinkMode(undefined);
    void run(() => client.invoke<ThreadSummary[]>(botChannels.linkTasks, { conversationId: parentId, taskIds })).then((list) => {
      if (list) setThreadBarOpen(true);
    });
  };
  const updateThreadPrefs = useCallback((prefs: ThreadPrefs): void => {
    setThreadPrefs(prefs);
    writeThreadPrefs(prefs);
  }, []);

  // What the open chat waits for decides the two quick actions; with nothing pending, a task's own.
  const focusComposer = (): void => messageInputRef.current?.focus();
  const viewApproval = approvals.find((approval) => conversationExecutions.some((execution) => execution.id === approval.executionId && execution.state === "waiting_approval"));
  const viewPlan = conversationExecutions.find((execution) => execution.state === "waiting_user" && execution.waitingFor === "plan");
  const viewQuestion = conversationExecutions.find((execution) => execution.state === "waiting_user" && (execution.waitingFor === "question" || execution.waitingFor === "choice"));
  const viewOffer = [...(activeThread ? threadMessages : messages)].reverse().find((message) => message.meta?.kind === "work_offer" && message.meta.state === "open");
  const viewWorktreeClaim = [...(activeThread ? threadMessages : messages)].reverse().find((message) => message.meta?.kind === "worktree_claim" && message.meta.state === "open");
  const viewRunning = processingChatExecutions[0] ?? activeConversationRunningExecutions[0];
  let threadState: { label: string; tone: "waiting" | "running" | "quiet" } | undefined;
  let threadAccept: ThreadAction | undefined;
  let threadRevise: ThreadAction | undefined;
  if (viewApproval) {
    threadState = { label: en ? "Needs approval" : "等你批准", tone: "waiting" };
    threadAccept = { label: en ? "Allow" : "允许", run: () => executionAction(viewApproval.executionId, executionChannels.decideApproval, { approvalId: viewApproval.id, approve: true }) };
    threadRevise = { label: en ? "Deny" : "拒绝", run: () => executionAction(viewApproval.executionId, executionChannels.decideApproval, { approvalId: viewApproval.id, approve: false }) };
  } else if (viewPlan) {
    threadState = { label: en ? "Plan needs confirmation" : "方案等你确认", tone: "waiting" };
    threadAccept = { label: en ? "Confirm plan" : "确认方案", run: () => executionAction(viewPlan.id, executionChannels.confirmPlan, viewPlan.id) };
    threadRevise = { label: en ? "Revise" : "我来改", run: () => { setReplyTo(viewPlan.id); focusComposer(); } };
  } else if (viewOffer) {
    threadState = { label: en ? "Ready to start" : "等你开工", tone: "waiting" };
    threadAccept = { label: en ? "Start" : "开始", run: () => void run(() => client.invoke(botChannels.workOfferAnswer, { messageId: viewOffer.id, accept: true })) };
    threadRevise = { label: en ? "Skip" : "不用", run: () => void run(() => client.invoke(botChannels.workOfferAnswer, { messageId: viewOffer.id, accept: false })) };
  } else if (viewWorktreeClaim) {
    threadState = { label: en ? "Worktree needs confirmation" : "工作区等你认领", tone: "waiting" };
    threadAccept = { label: en ? "Claim worktree" : "认领工作区", run: () => void run(() => client.invoke(botChannels.worktreeClaim, { conversationId: viewWorktreeClaim.conversationId, messageId: viewWorktreeClaim.id, accept: true })) };
    threadRevise = { label: en ? "Dismiss" : "暂不认领", run: () => void run(() => client.invoke(botChannels.worktreeClaim, { conversationId: viewWorktreeClaim.conversationId, messageId: viewWorktreeClaim.id, accept: false })) };
  } else if (viewQuestion) {
    threadState = { label: en ? "Agent asked you" : "Agent 在问你", tone: "waiting" };
    threadAccept = { label: en ? "Answer" : "去回答", run: scrollToEnd };
  } else if (activeThread?.status === "waiting") {
    threadState = { label: en ? "Needs review" : "等你审核", tone: "waiting" };
    threadAccept = {
      label: en ? "Close" : "收尾",
      run: () => void run(async () => {
        const threads = await reviewThread(client, activeThread.id, "close");
        showToast(en ? `Closed "${activeThread.title}"` : `「${activeThread.title}」已收尾`, en ? "Board task card checked off" : "看板上的任务卡已勾选");
        return threads;
      }),
    };
    threadRevise = { label: en ? "Revise" : "再改", run: focusComposer };
  } else if (activeThread?.status === "closed") {
    threadState = { label: en ? "Closed" : "已收尾", tone: "quiet" };
    threadAccept = { label: en ? "Reopen" : "重新打开", run: () => void run(() => reviewThread(client, activeThread.id, "reopen")) };
  } else if (viewRunning) {
    threadState = { label: progressLabel(viewRunning, en), tone: "running" };
  } else if (activeThread) {
    threadState = { label: en ? "Idle" : "空闲", tone: "quiet" };
  }
  const threadShortcutsRef = useRef<Partial<Record<string, () => void>>>({});
  threadShortcutsRef.current = {
    tasks: () => { setThreadBarOpen(true); setThreadListOpen(true); },
    next: nextThread,
    prev: prevThread,
    ...(threadAccept ? { accept: threadAccept.run } : {}),
    ...(threadRevise ? { revise: threadRevise.run } : {}),
  };
  const threadShortcutsOn = threads.length > 0 && !anyDialogOpen && !anyMenuOpen && !threadListOpen;
  useEffect(() => {
    if (!threadShortcutsOn) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || keyBelongsToFocus(event)) return;
      const combo = keyCombo(event);
      const action = Object.entries(threadPrefs.keys).find(([, key]) => key === combo)?.[0];
      const handler = action ? threadShortcutsRef.current[action] : undefined;
      if (!handler) return;
      event.preventDefault();
      handler();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [threadPrefs, threadShortcutsOn]);
  const threadWho = (thread: ThreadSummary): string => {
    const bot = thread.botId ? state.bots.find((candidate) => candidate.id === thread.botId)?.name : undefined;
    const host = !thread.hostId ? undefined : thread.hostId === coreHostId ? (en ? "This Mac" : "本机") : hosts.find(({ host: candidate }) => candidate.id === thread.hostId)?.host.displayName ?? thread.hostId;
    // No execution yet: the Bot is thinking, or answered without starting an Agent.
    return [bot, thread.agent ? agentBackendLabel(thread.agent as never) : undefined, host].filter(Boolean).join(" · ") || (en ? "No Agent started" : "未启动 Agent");
  };

  const openNewBot = (entry: NonNullable<NewBotDialogProps["startAt"]> = "gallery"): void => {
    onActivate?.();
    setNewChatOpen(false);
    setNewBotEntry(entry);
  };

  /** Pictures to offer on the 自定义 tab: this Bot's own, recent ones, then other Bots' pictures. */
  const avatarImageChoices = (current?: string): string[] => [...new Set([
    ...(current ? [current] : []),
    ...recentAvatarImages(),
    ...state.bots.filter((bot) => bot.avatarKind === "image" && bot.avatar).map((bot) => bot.avatar),
  ])].slice(0, 12);

  const chooseAvatarImage = async (file: File): Promise<void> => {
    setAvatarImageError(undefined);
    try {
      const image = await avatarFromFile(file, lang);
      rememberAvatarImage(image);
      setAvatarImages((current) => [image, ...current.filter((item) => item !== image)].slice(0, 12));
      setBotDraft((current) => ({ ...current, avatarKind: "image", avatar: image }));
    } catch (error) {
      setAvatarImageError(errorText(error));
    }
  };

  const openBotSettings = (bot: BotContact, profileTab?: BotProfileSection): void => {
    setHostSearch("");
    setEditingBotId(bot.id);
    setBotProfileTab(profileTab);
    setAvatarImages(bot.avatarKind === "image" ? avatarImageChoices(bot.avatar) : []);
    setAvatarImageError(undefined);
    const saved = findModelOption(modelOptions, bot.defaultAgent ?? "", bot.model);
    setBotDraft({
      name: bot.name,
      avatar: bot.avatar,
      avatarKind: bot.avatarKind,
      avatarColor: bot.avatarColor,
      responsibility: bot.responsibility,
      environment: bot.environment,
      hostIds: bot.hostIds ?? [],
      defaultAgent: bot.defaultAgent ?? "",
      model: saved?.option.id ?? bot.model ?? "",
      agentModels: { ...(bot.agentModels ?? {}) },
      reasoningEffort: saved?.embeddedEffort ?? bot.reasoningEffort ?? "",
    });
    setConversationMenuOpen(false);
    setNewChatOpen(false);
    setSidebarMenu(undefined);
    setBotEditorOpen(true);
  };

  const saveBot = async (): Promise<void> => {
    if (!botDraft.name.trim() || savingBotRef.current) return;
    savingBotRef.current = true;
    setSavingBot(true);
    try {
      const existing = editingBotId ? state.bots.find((bot) => bot.id === editingBotId) : undefined;
      // The environment line shown under the Bot's name follows its default hosts.
      const hostNames = botDraft.hostIds.map((id) => hosts.find(({ host }) => host.id === id)?.host.displayName).filter(Boolean);
      const sameHosts = existing && [...(existing.hostIds ?? [])].sort().join("\n") === [...botDraft.hostIds].sort().join("\n");
      const { defaultAgent, model, agentModels, reasoningEffort, ...fields } = botDraft;
      const savedModels = Object.fromEntries(Object.entries({
        ...agentModels,
        ...(defaultAgent ? { [defaultAgent]: model } : {}),
      }).filter(([, value]) => value !== undefined));
      const draft = {
        ...fields,
        agentModels: Object.keys(savedModels).length ? savedModels : undefined,
        // An explicit empty model clears this Agent's remembered override in Core.
        ...(defaultAgent ? { defaultAgent, model } : {}),
        ...(reasoningEffort ? { reasoningEffort: reasoningEffort as ReasoningEffort } : {}),
        // An unchanged host selection keeps the existing text (older Bots have a free-form one).
        environment: sameHosts ? existing.environment
          : hostNames.length === 0 ? (en ? "Any host" : "不限主机")
            : en
              ? (hostNames.join(", ").length <= 60 ? hostNames.join(", ") : `${hostNames[0]} and ${hostNames.length - 1} more`.slice(0, 200))
              : (hostNames.join("、").length <= 60 ? hostNames.join("、") : `${hostNames[0]} 等 ${hostNames.length} 台主机`.slice(0, 200)),
        ...(existing?.runHostId ? { runHostId: existing.runHostId } : {}),
      };
      if (editingBotId) {
        const saved = await run(() => client.updateBot(editingBotId, draft));
        if (!saved) return;
        setBotEditorOpen(false);
        await refreshWorkspace().catch((error: unknown) => setActionError(errorText(error)));
        return;
      }
      const created = await run(() => client.createBot(draft));
      if (!created) return;
      setBotEditorOpen(false);
      setActiveConversationId(created.conversation.id);
      await refreshWorkspace().catch((error: unknown) => setActionError(errorText(error)));
    } finally {
      savingBotRef.current = false;
      setSavingBot(false);
    }
  };

  const deleteBotById = async (botId: string): Promise<boolean> => {
    const bot = state.bots.find((candidate) => candidate.id === botId);
    if (!bot) return false;
    const confirmed = await confirmAction({
      title: en ? "Delete Bot" : "删除 Bot",
      message: en
        ? `Delete Bot "${bot.name}"? It will be removed from contacts, chats, and group memberships.`
        : `删除 Bot“${bot.name}”？它会从联系人、会话和群聊成员中移除。`,
      confirmLabel: en ? "Delete" : "删除",
      cancelLabel: en ? "Cancel" : "取消",
      danger: true,
    });
    if (!confirmed) return false;
    const done = await run(async () => {
      await client.deleteBot(botId);
      return true;
    });
    if (!done) return false;
    await refreshWorkspace();
    return true;
  };

  const deleteBot = async (): Promise<void> => {
    if (editingBotId && await deleteBotById(editingBotId)) setBotEditorOpen(false);
  };

  const toggleContact = (botId: string): void => {
    setSelectedContacts((current) => current.includes(botId)
      ? current.filter((id) => id !== botId)
      : [...current, botId]);
  };

  const openNewChat = (groupOnly = false): void => {
    onActivate?.();
    setSelectedContacts([]);
    setGroupName("");
    setContactSearch("");
    setNewChatGroupOnly(groupOnly);
    setNewChatOpen(true);
  };

  const canStartConversation = selectedContacts.length >= (newChatGroupOnly ? 2 : 1);
  const startConversation = async (): Promise<void> => {
    if (!canStartConversation || startingConversationRef.current) return;
    startingConversationRef.current = true;
    setStartingConversation(true);
    try {
      const conversation = await run(() => selectedContacts.length === 1
        ? client.openDirect(selectedContacts[0])
        : client.createGroup(groupName.trim(), selectedContacts));
      if (!conversation) return;
      setActiveConversationId(conversation.id);
      setSelectedContacts([]);
      setGroupName("");
      setContactSearch("");
      setNewChatOpen(false);
      await refreshWorkspace().catch((error: unknown) => setActionError(errorText(error)));
    } finally {
      startingConversationRef.current = false;
      setStartingConversation(false);
    }
  };

  const deleteConversation = async (target = parentConversation): Promise<void> => {
    if (!target) return;
    const temp = target.workspace?.kind === "temp" ? target.workspace.path : undefined;
    const { confirmed, checked } = await confirmActionWithOption({
      title: en ? "Delete group chat" : "删除群聊",
      message: en
        ? `Delete group chat "${target.name}"? Local chat history will also be removed.`
        : `删除群聊“${target.name}”？本地聊天记录也会被移除。`,
      confirmLabel: en ? "Delete" : "删除",
      danger: true,
      ...(temp ? {
        checkboxLabel: en
          ? `Also move the temporary workspace to Trash (${temp})`
          : `同时把临时工作区移到废纸篓（${temp}）`,
        checkboxDefaultChecked: false,
      } : {}),
    });
    if (!confirmed) return;
    const conversationId = target.id;
    // Kept unless the user says otherwise: what the Agents made there may be what they wanted.
    const removeWorkspace = Boolean(temp) && checked;
    const done = await run(async () => {
      await client.deleteConversation(conversationId, removeWorkspace);
      return true;
    });
    setConversationMenuOpen(false);
    if (done) await refreshWorkspace();
  };

  /** 编辑 on a sidebar row: a Bot's own settings, or a group's name. */
  const editRow = (conversation: BotConversationRecord): void => {
    setRevealedRowId(undefined);
    setSidebarMenu(undefined);
    onActivate?.();
    const bot = conversation.kind === "direct" ? state.bots.find((candidate) => candidate.id === conversation.memberIds[0]) : undefined;
    if (bot) {
      openBotSettings(bot);
      return;
    }
    if (conversation.kind !== "group") return;
    setActiveConversationId(conversation.id);
    setRenameDraft(conversation.name);
    setRenameOpen(true);
  };

  /** 删除 on a sidebar row: the Bot itself for a direct chat (as in its settings), else the group. */
  const deleteRow = (conversation: BotConversationRecord): void => {
    setRevealedRowId(undefined);
    setSidebarMenu(undefined);
    // Its notice shows under the conversation, so the Bot view comes forward.
    onActivate?.();
    const bot = conversation.kind === "direct" ? state.bots.find((candidate) => candidate.id === conversation.memberIds[0]) : undefined;
    if (bot) void deleteBotById(bot.id);
    else if (conversation.kind === "group") void deleteConversation(conversation);
  };

  const renameConversation = async (): Promise<void> => {
    if (!parentConversation || !renameDraft.trim()) return;
    const conversationId = parentConversation.id;
    const renamed = await run(() => client.renameConversation(conversationId, renameDraft.trim()));
    if (!renamed) return;
    await refreshWorkspace();
    setRenameOpen(false);
  };

  /** Members matching the `@name` being typed: names starting with it first, at most eight. */
  const mentionCandidates = useMemo(() => {
    if (!mention) return [];
    const query = mention.query.toLocaleLowerCase();
    const matching = activeMembers.filter((bot) => bot.name.toLocaleLowerCase().includes(query));
    return [...matching.filter((bot) => bot.name.toLocaleLowerCase().startsWith(query)), ...matching.filter((bot) => !bot.name.toLocaleLowerCase().startsWith(query))].slice(0, 8);
  }, [activeMembers, mention]);

  /** Replaces the `@name` being typed with the member's full `@Name `, leaving the caret after it. */
  const insertMention = (bot: BotContact): void => {
    if (!mention) return;
    const input = messageInputRef.current;
    const caret = mention.start + 1 + mention.query.length;
    const inserted = `@${bot.name} `;
    const next = `${messageDraft.slice(0, mention.start)}${inserted}${messageDraft.slice(caret)}`;
    setMessageDraft(next);
    setMention(undefined);
    requestAnimationFrame(() => {
      input?.focus();
      input?.setSelectionRange(mention.start + inserted.length, mention.start + inserted.length);
    });
  };

  const canSend = (Boolean(messageDraft.trim()) || attachments.some((item) => item.kind === "image")) && !readingFiles;
  const sendMessage = (): void => {
    if (!activeConversation || !canSend) return;
    const conversationId = activeConversation.id;
    // A message of images alone still needs text to store.
    const text = messageDraft.trim() || (en ? "(Image)" : "（图片）");
    const attached = attachments;
    setMessageDraft("");
    setAttachments([]);
    // Sending goes to the end and follows from there, even when a receipt lands right after the message.
    scrollToEnd();
    // Every linked message gets one execution per target. Core serialises
    // executions for the same pane, so all linked Agents receive every message
    // in order even when one Agent finishes its previous turn before another.
    const replyToExecutionId = replyTo;
    setReplyTo(undefined);
    const quoted = quote;
    setQuote(undefined);
    if (!replyToExecutionId && !quoted && takeoverTargets.length > 0) {
      const targets = takeoverTargets;
      // Attached tasks and columns become part of the goal and are linked to the new tasks.
      // Core adds the attachments to the goal and links their tasks; @ routing uses only the typed text.
      void run(() => client.invoke(executionChannels.create, { conversationId, mode: executionModeForMessage(text, attached), clientMessageId: newClientMessageId(), goal: text, targets, ...(attached.length ? { attachments: attached } : {}) }))
        .then((created) => {
          if (created) {
            releaseImagePreviews(attached);
            return refreshWorkspace();
          }
          // Put the draft back only if the user is still in that conversation.
          if (activeIdRef.current !== conversationId || attachmentsRef.current.length > 0 || messageInputRef.current?.value) {
            releaseImagePreviews(attached);
            return undefined;
          }
          setMessageDraft((current) => current || text);
          setAttachments(attached);
          return undefined;
        });
      return;
    }
    void run(() => sendBotMessage({
      conversationId,
      clientMessageId: newClientMessageId(),
      text,
      ...(replyToExecutionId ? { replyToExecutionId } : {}),
      ...(quoted && (!quoted.executionId || quoted.executionId === replyToExecutionId) ? { replyToMessageId: quoted.messageId } : {}),
      ...(attached.length ? { attachments: attached } : {}),
    }))
      .then((message) => {
        if (message) releaseImagePreviews(attached);
        // Restore the draft (and whom it answered) when Core rejected the message so nothing is lost.
        if (message) return;
        // Only restore into an untouched composer in the same conversation.
        if (activeIdRef.current !== conversationId || messageInputRef.current?.value || attachmentsRef.current.length > 0) {
          releaseImagePreviews(attached);
          return;
        }
        setMessageDraft(text);
        setAttachments(attached);
        if (replyToExecutionId) setReplyTo(replyToExecutionId);
        if (quoted) setQuote(quoted);
      });
  };

  const setConversationOption = (option: {
    reasoningEffort?: ReasoningEffort;
    approvalLevel?: LeadLevel;
    brainProvider?: BrainProvider;
    brainModel?: string;
    linkedTargets?: TakeoverTarget[];
    workspace?: ConversationWorkspace | null;
  }): void => {
    if (!activeConversation) return;
    const id = activeConversation.id;
    void run(() => client.invoke(botChannels.setConversationOptions, { id, ...option })).then((saved) => {
      if (saved) return refreshWorkspace();
      return undefined;
    });
  };

  const attachItem = (id: string, title: string): void => {
    if (!attachmentType) return;
    const kind = attachmentType;
    setAttachmentType(undefined);
    // All chips of one message share one budget; a new one gets what is left.
    const current = attachmentsRef.current;
    if (current.some((item) => item.kind === kind && item.id === id)) return;
    if (attachmentRoom(current).slots <= 0) {
      setActionError(en ? "This message already has many attachments. Send it first, then attach more." : "这条消息关联的内容已经很多了，先发送，再关联更多。");
      return;
    }
    const item: MessageAttachment = { kind, id, label: title };
    attachmentsRef.current = [...current, item];
    setAttachments((list) => list.some((entry) => entry.kind === kind && entry.id === id) ? list : [...list, item]);
    messageInputRef.current?.focus();
  };

  /** Pasted or picked images are stored by Core at once; the chip shows the local copy. */
  const attachImages = (files: readonly File[]): void => {
    const conversationId = activeConversationId;
    fileReadsRef.current += 1;
    setReadingFiles(true);
    fileQueueRef.current = fileQueueRef.current
      .then(async () => {
        const refused: string[] = [];
        for (const file of files) {
          if (activeIdRef.current !== conversationId) return;
          const count = attachmentsRef.current.filter((item) => item.kind === "image").length;
          if (count >= MAX_IMAGES_PER_MESSAGE) { refused.push(en ? `Up to ${MAX_IMAGES_PER_MESSAGE} images per message` : `一条消息最多带 ${MAX_IMAGES_PER_MESSAGE} 张图片`); break; }
          // Over Claude's limit, the picture is shrunk to fit rather than refused.
          const fitted = await fitImageFile(file, MAX_IMAGE_BYTES);
          if (!fitted) { refused.push(en ? `Image exceeds ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)} MB even after compression` : `图片超过 ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)} MB，压缩后仍放不下`); continue; }
          if (activeIdRef.current !== conversationId) return;
          const saved = await client.invoke<MessageAttachment>(botChannels.saveImage, { data: await readBytes(fitted, lang) });
          if (activeIdRef.current !== conversationId) return;
          const item: MessageAttachment = { ...saved, label: en ? `Image ${count + 1}` : `图片 ${count + 1}` };
          attachmentsRef.current = [...attachmentsRef.current, item];
          setAttachments((current) => [...current, item]);
          const preview = typeof URL.createObjectURL === "function" ? URL.createObjectURL(fitted) : "";
          if (preview) setImagePreviews((current) => ({ ...current, [item.id]: preview }));
        }
        setActionError(refused.length ? (en ? `Not added: ${[...new Set(refused)].join("; ")}` : `没有添加：${[...new Set(refused)].join("；")}`) : undefined);
        messageInputRef.current?.focus();
      })
      .catch((error: unknown) => setActionError(errorText(error)))
      .finally(() => {
        fileReadsRef.current -= 1;
        if (fileReadsRef.current === 0) setReadingFiles(false);
      });
  };

  // Text files become chips like tasks: their content is what the Bot reads, within the same budget.
  // Picks are read one after another, each against the chips as they are by then.
  const attachFiles = (picked: readonly File[]): void => {
    const images = picked.filter((file) => PASTED_IMAGE_TYPES.test(file.type));
    if (images.length) attachImages(images);
    const files = picked.filter((file) => !images.includes(file));
    if (!files.length) return;
    const conversationId = activeConversationId;
    fileReadsRef.current += 1;
    setReadingFiles(true);
    fileQueueRef.current = fileQueueRef.current
      .then(() => readFiles(files, conversationId))
      .catch((error: unknown) => setActionError(errorText(error)))
      .finally(() => {
        fileReadsRef.current -= 1;
        if (fileReadsRef.current === 0) setReadingFiles(false);
      });
  };
  const readFiles = async (files: readonly File[], conversationId: string | undefined): Promise<void> => {
    const refused: string[] = [];
    let added = false;
    for (const file of files) {
      // Reading takes a moment; files picked for one conversation are never attached to another.
      if (activeIdRef.current !== conversationId) return;
      // Every picked file is its own attachment: same-named files from different folders both count.
      const id = `file:${newClientMessageId()}`;
      const before = attachmentRoom(attachmentsRef.current);
      if (before.slots <= 0 || before.room < 300) {
        refused.push(en ? `"${file.name}": this message already has too much attached content. Send it first, then add more.` : `“${file.name}”：这条消息附带的内容已经很多了，先发送，再添加`);
        continue;
      }
      const text = await readTextFile(file, before.room, lang);
      if (activeIdRef.current !== conversationId) return;
      if (text === undefined) {
        refused.push(en ? `"${file.name}": not a text file or supported image (supports code, logs, Markdown, and PNG, JPEG, GIF, WebP images)` : `“${file.name}”：不是文本或图片（支持代码、日志、Markdown 等文本，以及 PNG、JPEG、GIF、WebP 图片）`);
        continue;
      }
      // Something else may have been attached while the file was read: fit it to what is left now.
      const now = attachmentRoom(attachmentsRef.current);
      if (now.slots <= 0 || now.room < 300) {
        refused.push(en ? `"${file.name}": this message already has too much attached content. Send it first, then add more.` : `“${file.name}”：这条消息附带的内容已经很多了，先发送，再添加`);
        continue;
      }
      const item: MessageAttachment = { kind: "file", id, label: file.name.slice(0, 200), context: clipFileText(text || (en ? "(empty file)" : "（空文件）"), now.room, undefined, lang) };
      attachmentsRef.current = [...attachmentsRef.current, item];
      setAttachments((current) => [...current, item]);
      added = true;
    }
    if (added) messageInputRef.current?.focus();
    setActionError(refused.length ? (en ? `Not added: ${refused.join("; ")}` : `没有添加：${refused.join("；")}`) : undefined);
  };

  // One conversation: its own messages and its tasks by when they last changed; the current task unfolded at the end.
  const timeline: Array<{ kind: "message"; message: BotMessageRecord; at: string } | { kind: "thread"; thread: ThreadSummary; at: string }> = [
    ...messages.map((message) => ({ kind: "message" as const, message, at: message.createdAt })),
    ...threads.filter((thread) => thread.id !== activeThread?.id && (!messages[0] || hasOlderMessages === false || (thread.preview?.createdAt ?? thread.updatedAt) >= messages[0].createdAt))
      .map((thread) => ({ kind: "thread" as const, thread, at: thread.preview?.createdAt ?? thread.updatedAt })),
  ].sort((a, b) => a.at.localeCompare(b.at));

  // Opening a conversation paints its latest rows first and the earlier ones a frame later, so the
  // switch answers at once; the list opens at its end, where the latest rows are.
  const timelineView = `${parentConversationId}|${messages[0]?.conversationId ?? ""}`;
  const partialTimeline = fullTimelineView !== timelineView && timeline.length > FIRST_PAINT_ROWS;
  const shownTimeline = partialTimeline ? timeline.slice(-FIRST_PAINT_ROWS) : timeline;
  const hiddenReplies = partialTimeline
    ? timeline.slice(0, -FIRST_PAINT_ROWS).flatMap((item) => item.kind === "message" && item.message.sender !== "me" && item.message.sender !== "system" ? [item.message.text] : [])
    : [];
  const hiddenRepliesRef = useRef(hiddenReplies);
  hiddenRepliesRef.current = hiddenReplies;
  useEffect(() => {
    if (!partialTimeline) return;
    // Parse the earlier replies while idle, then show them in one cheap commit.
    return prepareMarkdown(hiddenRepliesRef.current, () => setFullTimelineView(timelineView));
  }, [partialTimeline, timelineView]);
  useLayoutEffect(() => {
    // The earlier rows went in above: stay at the end, before the frame shows the list moved.
    if (fullTimelineView === timelineView && followRef.current) pinMessagesToEnd();
  }, [fullTimelineView]);

  // A Bot reply that arrives while its conversation is open fades in paragraph by paragraph. Replies
  // are stored whole, so this only paces the reveal; history, older pages and switching show at once.
  {
    const reveal = revealRef.current;
    const shown = activeThreadId ? threadMessages : messages;
    const latest = shown.at(-1)?.createdAt ?? "";
    // Messages load after a switch: until the shown ones belong to the open conversation, nothing is new.
    const view = `${activeConversationId}|${shown[0]?.conversationId ?? ""}`;
    if (reveal.view !== view) {
      // Coming back to a conversation shows it as it is: what faded in before does not again.
      reveal.view = view;
      reveal.latest = latest;
      reveal.fresh.clear();
    } else {
      for (const message of shown) {
        if (message.sender === "bot" && message.createdAt > reveal.latest && Date.now() - Date.parse(message.createdAt) < FRESH_REPLY_MS) reveal.fresh.add(message.id);
      }
      if (latest > reveal.latest) reveal.latest = latest;
    }
  }

  // Row actions go through a ref, so a row keeps one set of handlers and is skipped while
  // nothing it shows changes: typing or a status tick then leaves a long history alone.
  const rowHandlers = useRef<MessageRowActions>(undefined!);
  rowHandlers.current = {
    openFile: (execution, filePath, line) => {
      const workspace = activeConversation?.workspace;
      const location = execution && executionLocation(execution);
      const hostId = location?.hostId ?? workspace?.hostId;
      const cwd = location?.cwd || (workspace?.hostId === hostId
        ? workspace?.worktree?.cwd || workspace?.worktree?.path || workspace?.path : undefined);
      if (hostId && (cwd || filePath.startsWith("/"))) onOpenFile?.({ hostId, cwd, filePath, line });
    },
    retryHandoff: (conversationId) => void run(() => client.invoke<number>(botChannels.handoffRetry, { conversationId })),
    answerWorkOffer: (messageId, accept) => void run(() => client.invoke(botChannels.workOfferAnswer, { messageId, accept })),
    answerWorktreeClaim: (conversationId, messageId, accept) => void run(() => client.invoke(botChannels.worktreeClaim, { conversationId, messageId, accept })),
    adoptConnectorCli: (conversationId, messageId, offerId, hostTrusted) => void run(() => client.invoke(botChannels.connectorOfferAdoptCli, { conversationId, messageId, offerId, hostTrusted })),
    saveConnectorPat: (conversationId, messageId, offerId, hostTrusted, token) => void run(() => client.invoke(botChannels.connectorOfferSavePat, { conversationId, messageId, offerId, hostTrusted, token })),
    dismissConnectorOffer: (conversationId, messageId, offerId) => void run(() => client.invoke(botChannels.connectorOfferDismiss, { conversationId, messageId, offerId })),
    retryConnectorOffer: (conversationId, messageId, offerId) => void run(() => client.invoke(botChannels.connectorOfferRetry, { conversationId, messageId, offerId })),
    undoMemory: (messageId) => void run(() => client.invoke(botChannels.memoryUndo, { messageId })),
    confirmPlan: (id) => executionAction(id, executionChannels.confirmPlan, id),
    cancel: confirmCancelExecution,
    decide: (message, approvalId, approve, always) => {
      if (message.meta && "executionId" in message.meta && message.meta.executionId) executionAction(message.meta.executionId, executionChannels.decideApproval, { approvalId, approve, ...(always ? { always: true } : {}) });
    },
    choose: (executionId, choiceId, optionIds) => executionAction(executionId, executionChannels.answerChoice, { executionId, choiceId, optionIds }),
    reply: (executionId, message) => {
      setReplyTo(executionId);
      if (message) setQuote({ ...replyQuote(message), executionId });
      messageInputRef.current?.focus();
    },
    quote: (message) => {
      setReplyTo(undefined);
      setQuote(replyQuote(message));
      messageInputRef.current?.focus();
    },
    jump: (messageId) => jumpToMessage(messageId),
    confirmDone: (message, executionId) => withExecutionLock(executionId, () => sendBotMessage({
      conversationId: message.conversationId,
      clientMessageId: newClientMessageId(),
      text: en ? "Confirm done" : "确认完成",
      replyToExecutionId: executionId,
    })),
    answerNative: (executionId, answers) => executionAction(executionId, executionChannels.answerNativeQuestion, { executionId, answers }),
    openImage: (src) => setOpenImage({ images: [{ src, alt: en ? "Pasted image" : "贴进来的图片" }], index: 0 }),
  };
  const rowActions = useMemo<MessageRowActions>(() => ({
    openFile: (...args) => rowHandlers.current.openFile(...args),
    retryHandoff: (...args) => rowHandlers.current.retryHandoff(...args),
    answerWorkOffer: (...args) => rowHandlers.current.answerWorkOffer(...args),
    answerWorktreeClaim: (...args) => rowHandlers.current.answerWorktreeClaim(...args),
    adoptConnectorCli: (...args) => rowHandlers.current.adoptConnectorCli(...args),
    saveConnectorPat: (...args) => rowHandlers.current.saveConnectorPat(...args),
    dismissConnectorOffer: (...args) => rowHandlers.current.dismissConnectorOffer(...args),
    retryConnectorOffer: (...args) => rowHandlers.current.retryConnectorOffer(...args),
    undoMemory: (...args) => rowHandlers.current.undoMemory(...args),
    confirmPlan: (...args) => rowHandlers.current.confirmPlan(...args),
    cancel: (...args) => rowHandlers.current.cancel(...args),
    decide: (...args) => rowHandlers.current.decide(...args),
    choose: (...args) => rowHandlers.current.choose(...args),
    reply: (...args) => rowHandlers.current.reply(...args),
    quote: (...args) => rowHandlers.current.quote(...args),
    jump: (...args) => rowHandlers.current.jump(...args),
    confirmDone: (...args) => rowHandlers.current.confirmDone(...args),
    answerNative: (...args) => rowHandlers.current.answerNative(...args),
    openImage: (...args) => rowHandlers.current.openImage(...args),
  }), []);

  const renderMessage = (message: BotMessageRecord): React.JSX.Element => {
    const meta = message.meta;
    const executionId = meta && "executionId" in meta ? meta.executionId : undefined;
    const approvalId = meta && "approvalId" in meta ? meta.approvalId : undefined;
    const execution = executionId ? executions.find((candidate) => candidate.id === executionId) : undefined;
    const senderBotId = message.senderBotId ?? (meta?.kind === "turn_receipt" ? meta.botId ?? execution?.botId : undefined);
    return (
      <MessageRow
        key={message.id}
        message={message}
        sender={senderBotId ? state.bots.find((bot) => bot.id === senderBotId) : undefined}
        fallbackName={parentConversation?.name}
        latest={latestCards.has(message.id)}
        fresh={revealRef.current.fresh.has(message.id)}
        execution={execution}
        approval={approvalId ? approvals.find((approval) => approval.id === approvalId) : undefined}
        busy={Boolean(executionId && busyExecutions.has(executionId))}
        client={client}
        actions={rowActions}
        canQuote={activeConversation?.kind === "group"}
        bots={message.replyTo || message.meta?.kind === "peer_answer" ? state.bots : undefined}
        language={lang}
      />
    );
  };

  // ---- Group rooms: jump to a quoted message, the dock, Stop, members, quick replies ------------
  const jumpToMessage = (messageId: string): void => {
    const element = [...(messagesRef.current?.querySelectorAll<HTMLElement>("[data-message-id]") ?? [])].find((candidate) => candidate.dataset.messageId === messageId);
    if (!element) {
      setActionError(en ? 'That message is earlier in history. Click "Load earlier messages" above first.' : "这条消息在更早的记录里，先点上方“加载更早的消息”。");
      return;
    }
    followRef.current = false;
    element.scrollIntoView?.({ block: "center", behavior: "smooth" });
    element.classList.add("bot-message--flash");
    window.setTimeout(() => element.classList.remove("bot-message--flash"), 1_400);
  };
  // The group and its task threads, loaded apart from the snapshot: their approvals and work belong to the room.
  const isGroupChat = activeConversation?.kind === "group";
  const groupRoom = isGroupChat ? roomIds(parentConversationId, threads) : [];
  const groupDock = isGroupChat ? dockEntries(groupRoom, executions, approvals, state.bots) : [];
  const groupWork = roomWork(groupRoom, executions, replying);
  const stopGroup = (botId?: string): void => {
    const conversationId = parentConversationId;
    void run(() => client.invoke<GroupStopResult>(botChannels.groupStop, { conversationId, ...(botId ? { botId } : {}) })).then((result) => {
      if (result?.failed.length) setActionError(en
        ? `${result.failed.length} could not be stopped: ${result.failed.map((entry) => entry.message).join("; ")}`
        : `有 ${result.failed.length} 项没能停止：${result.failed.map((entry) => entry.message).join("；")}`);
    });
  };
  const stopActiveConversation = async (): Promise<void> => {
    if (isGroupChat && !activeThread) {
      stopGroup();
      return;
    }
    await Promise.all(activeConversationRunningExecutions.map(({ id }) => run(() => client.invoke(executionChannels.cancel, id))));
    await refreshWorkspace().catch((error) => setActionError(errorText(error)));
  };
  const saveMembers = (value: GroupMembersSave): void => {
    const conversation = parentConversation;
    if (!conversation) return;
    setMembers({ busy: true });
    void (async () => {
      try {
        if (value.name !== conversation.name) await client.invoke(botChannels.renameConversation, { id: conversation.id, name: value.name });
        await client.invoke(botChannels.groupMembers, { conversationId: conversation.id, memberIds: value.memberIds, leadBotId: value.leadBotId ?? null, leadLevel: value.leadLevel });
        setMembers(undefined);
        await refreshWorkspace();
      } catch (error) {
        setMembers({ busy: false, error: errorText(error) });
      }
    })();
  };
  const startGroupThread = (): void => {
    const conversationId = parentConversationId;
    void run(() => client.invoke<BotConversationRecord>(botChannels.groupNewThread, { conversationId })).then(async (created) => {
      if (!created) return;
      await refreshWorkspace();
      setActiveConversationId(created.id);
    });
  };
  const quotedMessage = quote ? [...messages, ...threadMessages].find((message) => message.id === quote.messageId) : undefined;
  const quotedMeta = quotedMessage?.meta;
  const quotedExecution = quotedMeta && "executionId" in quotedMeta ? executions.find((execution) => execution.id === quotedMeta.executionId) : undefined;
  const quoteReplies = quotedMessage && latestCards.has(quotedMessage.id) ? quickReplies(quotedMessage, quotedExecution, lang) : [];
  const sendQuickReply = (reply: QuickReply): void => {
    setQuote(undefined);
    setReplyTo(undefined);
    if (reply.kind === "confirm_plan") executionAction(reply.executionId, executionChannels.confirmPlan, reply.executionId);
    else if (reply.kind === "confirm_done" && quotedMessage) rowHandlers.current.confirmDone(quotedMessage, reply.executionId);
    else if (reply.kind === "native") executionAction(reply.executionId, executionChannels.answerNativeQuestion, { executionId: reply.executionId, answers: { [reply.questionId]: [reply.label] } });
    else if (reply.kind === "choice") executionAction(reply.executionId, executionChannels.answerChoice, { executionId: reply.executionId, choiceId: reply.choiceId, optionIds: [reply.optionId] });
  };

  /** What is happening in one conversation right now: Agents at work and Bots composing a reply. */
  const renderProgress = (conversationId: string): React.JSX.Element[] => [
    ...executions.filter((execution) => execution.conversationId === conversationId && isChatProcessing(execution)).map((execution) => {
        const bot = state.bots.find((candidate) => candidate.id === execution.botId);
        const turn = projectBotTurn({
          execution,
          botName: bot?.name ?? parentConversation?.name,
          pendingApprovals: approvals.filter((approval) => approval.executionId === execution.id),
          language: lang,
        });
        return (
          <BotTurnCard
            key={`progress-${execution.id}`}
            turn={turn}
            language={lang}
            avatar={<BotAvatar bot={bot} size="small" fallback="bot" />}
            stopAction={
              <button
                type="button"
                className="bot-message__quote-action"
                aria-label={isGroupChat ? (en ? `Stop ${bot?.name ?? "this member"}` : `停止 ${bot?.name ?? "这个成员"}`) : (en ? "Stop current turn" : "停止本轮运行")}
                title={isGroupChat ? (en ? "Stop this member's work" : "停止这个成员的工作") : (en ? "Stop current turn" : "停止本轮运行")}
                onClick={() => isGroupChat ? stopGroup(execution.botId) : executionAction(execution.id, executionChannels.cancel, execution.id)}
              >
                <StopIcon size={14} />{en ? "Stop" : "停止"}
              </button>
            }
            onDecideApproval={(approvalId, decision) => executionAction(execution.id, executionChannels.decideApproval, { approvalId, approve: decision !== "deny", ...(decision === "always" ? { always: true } : {}) })}
          />
        );
    }),
    ...replying.filter((entry) => entry.conversationId === conversationId)
      .map((entry) => state.bots.find((bot) => bot.id === entry.botId))
      .filter((bot): bot is BotContact => Boolean(bot))
      .map((bot) => (
<article className="bot-message bot-message--bot bot-message--doc bot-message--typing" key={`typing-${bot.id}`} role="status">
            <BotAvatar bot={bot} size="small" fallback="bot" />
            <div>
              <small className="bot-message__sender">{bot.name}</small>
              <div className="bot-message__bubble"><span className="bot-spinner" aria-hidden="true" /><span className="bot-shimmer">{en ? "Replying…" : "正在回复…"}</span></div>
            </div>
          </article>
      )),
  ];

  // Scroll to and flash a conversation opened from elsewhere, once the sidebar shows it.
  const revealedListId = revealConversation && (state.conversations.some((conversation) => conversation.id === revealConversation.id) ? revealConversation.id : parentConversationId);
  useEffect(() => {
    if (!revealConversation || !revealedListId) return;
    const scroll = window.setTimeout(() => {
      [...(sidebar?.list ?? document).querySelectorAll<HTMLElement>("[data-conversation-id]")].find((element) => element.dataset.conversationId === revealedListId)
        ?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
    }, 0);
    const clear = window.setTimeout(() => setRevealConversation((current) => current === revealConversation ? undefined : current), 1_400);
    return () => {
      window.clearTimeout(scroll);
      window.clearTimeout(clear);
    };
  }, [revealConversation, revealedListId, sidebar?.list]);
  const summaryName = parentConversation?.name;
  const summaryCount = state.conversations.length;
  const summaryReady = loaded && (active || refreshWhileHidden);
  useEffect(() => {
    if (!summaryReady || !onSummaryReady) return;
    onSummaryReady(true);
    return () => onSummaryReady(false);
  }, [onSummaryReady, summaryReady]);
  // Only names and ids, so the summary changes when the list does, not with every message.
  const summaryList = useMemo(() => state.conversations.map((conversation) => `${conversation.id}\u0000${conversation.name}`).join("\u0001"), [state.conversations]);
  useEffect(() => {
    if (onSummaryReady && !summaryReady) return;
    const conversations = conversationsRef.current.map(({ id, name }) => ({ id, name }));
    onSummaryChange?.({
      count: summaryCount,
      ...(summaryName ? { current: summaryName } : {}),
      conversations,
      ok: !loadError,
      status: loadError ? (en ? `Failed to load Bot data: ${loadError}` : `Bot 数据读取失败：${loadError}`) : loaded ? (en ? "Saved to local ELO Core" : "已保存到本机 ELO Core") : (en ? "Loading…" : "正在读取…"),
    });
  }, [en, loadError, loaded, onSummaryChange, onSummaryReady, summaryReady, summaryCount, summaryList, summaryName]);

  const runtimeLabel = useCallback((execution: ExecutionRecord): string | undefined => {
    const conversation = state.conversations.find((candidate) => candidate.id === execution.conversationId);
    const bot = state.bots.find((candidate) => candidate.id === execution.botId);
    if (!conversation) return bot?.name;
    return conversation.kind === "group" && bot ? `${conversation.name} · ${bot.name}` : conversation.name;
  }, [state.bots, state.conversations]);

  const newChatButton = (
    <button
      type="button"
      className="bot-toolbar-button"
      aria-label={en ? "New chat" : "发起新对话"}
      title={en ? "New chat" : "发起新对话"}
      onClick={() => openNewChat()}
    ><ComposeIcon /></button>
  );
  const selectSidebarConversation = (conversationId: string, threadId?: string): void => {
    onActivate?.();
    setActiveConversationId(conversationId, threadId);
    arrangement.opened();
  };
  const sidebarStatus: BotSidebarTreeProps["statusOf"] = (conversation) => {
    const thread = threads.find((entry) => entry.id === conversation.id);
    if (thread) return { label: threadStatusLabels[thread.status], unreadCount: Number(thread.unread),
      tone: thread.status === "running" || thread.status === "waiting" ? thread.status : "idle" };
    if (conversation.kind === "direct" && !conversation.parentId) {
      const bot = state.bots.find((entry) => entry.id === conversation.memberIds[0]);
      if (!bot) return undefined;
      const status = botStatus(bot);
      return { label: statusLabel(status, en), botStatus: status, tone: status === "idle" || status === "waiting" ? status : "running" };
    }
    const running = executions.filter((execution) => execution.conversationId === conversation.id && isActiveExecution(execution));
    if (running.some((execution) => execution.state === "waiting_user" || execution.state === "waiting_approval")) return { tone: "waiting" };
    if (running.length > 0 || replying.some((entry) => entry.conversationId === conversation.id)) return { tone: "running" };
    return undefined;
  };
  const sidebarConversationRow = (conversation: BotConversationRecord, bot: BotRecord | undefined, members: readonly BotRecord[]): BotSidebarConversationRow => {
    const selected = conversation.id === parentConversationId;
    const revealed = revealedRowId === conversation.id;
    const editable = Boolean(bot) || conversation.kind === "group";
    const reorder = arrangement.dragRow(conversation.id);
    const dragTo = (event: React.PointerEvent<HTMLButtonElement>): void => {
      const last = dragLast.current;
      if (!last) return;
      dragLast.current = { x: event.clientX, y: event.clientY };
      const step = dragTracker.current.drag(event.clientX - last.x, event.clientY - last.y, performance.now());
      if (typeof step !== "number") return;
      if (!event.currentTarget.hasPointerCapture?.(event.pointerId)) event.currentTarget.setPointerCapture?.(event.pointerId);
      drawSwipe(event.currentTarget.parentElement!, step);
    };
    return {
      shell: {
        ...reorder,
        className: `bot-conversation-shell${revealed ? " bot-conversation-shell--revealed" : ""}`,
        "data-swipe-id": editable ? conversation.id : undefined,
        onDragStart: (event) => {
          dragLast.current = undefined;
          dragTracker.current.release(performance.now());
          setRevealedRowId(undefined);
          reorder.onDragStart(event);
        },
      },
      button: {
        "data-conversation-id": conversation.id,
        className: `bot-conversation${selected ? active ? " active" : " bot-conversation--current" : ""}${revealConversation && revealedListId === conversation.id ? " bot-conversation--flash" : ""}`,
        title: editable ? (en ? "Swipe or right-click to edit or delete" : "左右滑动或右键可编辑、删除") : undefined,
        onPointerDown: (event) => {
          if (!editable || event.button !== 0) return;
          dragLast.current = { x: event.clientX, y: event.clientY };
          dragTracker.current.press(conversation.id, restingOffset(revealed), performance.now());
        },
        onPointerMove: (event) => {
          if (event.buttons & 1) dragTo(event);
        },
        onPointerCancel: (event) => {
          dragLast.current = undefined;
          if (dragTracker.current.tracking) settleSwipe(event.currentTarget.parentElement!, undefined);
          dragTracker.current.release(performance.now());
        },
        onPointerUp: (event) => {
          if (!dragLast.current) return;
          dragTo(event);
          dragLast.current = undefined;
          const moved = dragTracker.current.tracking;
          const result = dragTracker.current.release(performance.now());
          if (!moved) return;
          swipeSuppressClick.current.add(conversation.id);
          settleSwipe(event.currentTarget.parentElement!, result);
        },
        onClick: (event) => {
          if (swipeSuppressClick.current.delete(conversation.id)) {
            event.preventDefault();
          } else if (revealedRowId) {
            setRevealedRowId(undefined);
            if (revealed) event.preventDefault();
          }
        },
      },
      avatar: <BotAvatar bot={bot} members={conversation.kind === "group" ? members : undefined} />,
      actions: editable ? (
        <div className="bot-conversation__actions" aria-hidden={!revealed}>
          <button type="button" className="bot-conversation__edit" tabIndex={revealed ? 0 : -1} disabled={!revealed} onClick={() => editRow(conversation)}>
            <PencilIcon />{en ? "Edit" : "编辑"}
          </button>
          <button type="button" className="bot-conversation__delete" tabIndex={revealed ? 0 : -1} disabled={!revealed} onClick={() => deleteRow(conversation)}>
            <TrashIcon />{en ? "Delete" : "删除"}
          </button>
        </div>
      ) : undefined,
    };
  };
  const conversationList = (
    <div className="bot-conversation-list" aria-label={en ? "Bot chats" : "Bot 对话"} ref={setConversationListElement}>
      <BotSidebarTree
        client={client} bots={state.bots} conversations={arrangement.conversations}
        active={active} activeConversationId={parentConversationId} activeThreadId={activeThread?.id}
        statusOf={sidebarStatus} refreshByBot={sidebarRevisions}
        arrangement={arrangement} conversationRow={sidebarConversationRow}
        toolbarTarget={sidebar ? sidebar.actions : undefined} toolbarActions={newChatButton}
        hideCreateMenu={Boolean(sidebar)}
        language={lang}
        emptyMessage={loadError ? (en ? `Failed to load Bot data: ${loadError}` : `Bot 数据读取失败：${loadError}`) : loaded ? undefined : (en ? "Loading…" : "正在读取…")}
        onSelectConversation={selectSidebarConversation}
        onOpenWorker={(worker, chat) => {
          if (openBotWorkerSession(worker, onOpenSession)) { arrangement.opened(); return; }
          if (chat.origin !== "thread") { selectSidebarConversation(chat.chatId); return; }
          if (chat.parentId) { selectSidebarConversation(chat.parentId, chat.chatId); return; }
          onActivate?.();
          arrangement.opened();
          openFocusedThread(chat.chatId);
        }}
        onOpenNewFromTemplate={() => openNewBot()}
        onOpenNewBlankBot={() => openNewBot("blank")}
        onOpenNewGroup={() => openNewChat(true)}
        onOpenImportBot={() => openNewBot("import")}
        onEditBot={(bot) => {
          onActivate?.();
          setRevealedRowId(undefined);
          openBotSettings(bot);
        }}
        onContextMenuConversation={(event, conversation) => {
          if (conversation.kind === "direct" && !state.bots.some((bot) => bot.id === conversation.memberIds[0])) return;
          onActivate?.();
          setRevealedRowId(undefined);
          setSidebarMenu({ conversationId: conversation.id, x: event.clientX, y: event.clientY });
        }}
      />
      {focusThreadError ? <div className="bot-action-error" role="alert">{en ? `Failed to open task chat: ${focusThreadError.message}` : `任务对话打开失败：${focusThreadError.message}`} <button type="button" onClick={() => openFocusedThread(focusThreadError.threadId)}>{en ? "Retry" : "重试打开"}</button></div> : null}
    </div>
  );

  const sidebarToggleControl = sidebarToggle ? (
    <div className="bot-workspace__sidebar-toggle">{sidebarToggle}</div>
  ) : null;

  return (
    <main className={`bot-workspace${sidebar ? " bot-workspace--embedded" : ""}`} hidden={!active}>
      {sidebar ? (
        sidebar.list ? createPortal(conversationList, sidebar.list) : null
      ) : (
        <aside className="bot-sidebar">
          <div className="bot-sidebar__titlebar" aria-hidden="true" />
          {conversationList}
        </aside>
      )}

      <section className={activeConversation ? "bot-chat" : "bot-chat bot-chat--empty"}>
        {activeConversation ? (
          <>
            <header className="bot-chat__header">
              <div className="bot-chat__identity">
                {sidebarToggleControl}
                <BotAvatar bot={activeBot} size="small" members={activeConversation.kind === "group" ? activeMembers : undefined} />
                <span>
                  <strong>{parentConversation?.name ?? activeConversation.name}</strong>
                  <small>
                    {activeConversation.kind === "group"
                      ? (en ? `${activeMembers.length} Bots · Lead: ${activeLead ? `${activeLead.name} (${leadLevelLabels[activeConversation.leadLevel].label})` : "Me"}` : `${activeMembers.length} 个 Bot · 主管：${activeLead ? `${activeLead.name}（${leadLevelLabels[activeConversation.leadLevel].label}）` : "我"}`)
                      : (
                        <>
                          <span className={`bot-status-dot bot-status-dot--${botStatus(activeBot)}`} aria-hidden="true" />
                          {`${statusLabel(botStatus(activeBot), en)} · ${activeBot?.responsibility ?? "Bot"}`}
                        </>
                      )}
                  </small>
                </span>
              </div>
              <div className="bot-chat__actions">
                {itemsPanel.toggle}
                {sidePanel.toggle}
                {activeBot ? (
                  <button
                    type="button"
                    className="bot-toolbar-button"
                    aria-label={en ? "Bot settings" : "Bot 设置"}
                    title={en ? "Bot settings" : "Bot 设置"}
                    onClick={() => openBotSettings(activeBot)}
                  ><GearIcon /></button>
                ) : null}
                <div className="bot-conversation-menu" data-bot-menu-anchor>
                  <button
                    type="button"
                    className="bot-toolbar-button"
                    aria-label={en ? "More chat actions" : "更多对话操作"}
                    title={en ? "More chat actions" : "更多对话操作"}
                    aria-expanded={conversationMenuOpen}
                    onClick={() => setConversationMenuOpen((open) => !open)}
                  ><EllipsisIcon /></button>
                  <Presence open={conversationMenuOpen}>{conversationMenuOpen ? (
                    <div className="bot-popover bot-conversation-menu__popover" role="menu">
                      <button type="button" role="menuitem" onClick={() => {
                        openSchedules();
                        setConversationMenuOpen(false);
                      }}><span aria-hidden="true">◷</span>{en ? "Schedules" : "自动推进"}</button>
                      <button type="button" role="menuitem" onClick={() => {
                        setThreadSettingsOpen(true);
                        setConversationMenuOpen(false);
                      }}><span aria-hidden="true">⌘</span>{en ? "Task switcher settings" : "任务切换设置"}</button>
                      {activeConversation.kind === "group" ? (
                        <>
                          <button type="button" role="menuitem" onClick={() => {
                            setMembers({ busy: false });
                            setConversationMenuOpen(false);
                          }}><PeopleIcon />{en ? "Manage members & lead…" : "管理成员和主管…"}</button>
                          <button type="button" role="menuitem" onClick={() => {
                            setConversationMenuOpen(false);
                            startGroupThread();
                          }}><ComposeIcon />{en ? "New topic" : "新话题"}<small className="bot-menu-hint">{en ? "Same members, fresh start" : "同样的成员，从头开始"}</small></button>
                          <button type="button" role="menuitem" onClick={() => {
                            const conversationId = parentConversationId;
                            setConversationMenuOpen(false);
                            loadBoard(conversationId);
                          }}><span aria-hidden="true">▤</span>{en ? "Group board" : "群黑板"}</button>
                          <button type="button" role="menuitem" onClick={() => {
                            setRenameDraft(parentConversation?.name ?? "");
                            setRenameOpen(true);
                            setConversationMenuOpen(false);
                          }}><PencilIcon />{en ? "Rename group chat" : "修改群聊名称"}</button>
                          <div className="bot-menu-separator" role="separator" />
                          <button type="button" role="menuitem" className="danger" onClick={() => void deleteConversation()}><TrashIcon />{en ? "Delete group chat" : "删除群聊"}</button>
                        </>
                      ) : activeBot ? (
                        <button type="button" role="menuitem" onClick={() => openBotSettings(activeBot)}><PencilIcon />{en ? "Edit or delete Bot" : "编辑或删除 Bot"}</button>
                      ) : null}
                    </div>
                  ) : null}</Presence>
                </div>
              </div>
            </header>

            {itemsPanel.panel ? <WorkspaceItemsPanel
              key={parentConversation?.id}
              {...(itemsPanel.panel as React.ReactElement<BotItemsPanelProps>).props}
              onOpenExecution={(id) => {
                const execution = executions.find((entry) => entry.id === id);
                if (execution) { openExecutionConversation(execution); return; }
                void run(async () => {
                  const records = await client.invoke<ExecutionRecord[]>(executionChannels.list, {});
                  const record = Array.isArray(records) ? records.find((entry) => entry.id === id) : undefined;
                  if (!record) throw new Error(en ? "Could not find this execution record; it may have been cleared." : "找不到这个执行记录，可能已被清理。");
                  openExecutionConversation(record);
                });
              }}
              conversations={state.conversations}
              executions={executions}
              onOpenFile={onOpenFile}
              onOpenDiff={onOpenDiff}
            /> : null}
            {sidePanel.panel}
            <div className="bot-messages" aria-live="polite" ref={messagesRef} onScroll={onMessagesScroll}>
              <div className="bot-chat__notice">
                <InfoIcon />
                <span>{en ? "Chats stay on this Mac. Link an Agent session to chat directly; while the Agent is busy, new messages queue in order." : "对话保存在本机。关联 Agent 会话后可直接聊天；Agent 忙碌时，后续消息会按发送顺序排队。"}</span>
              </div>
              {hasOlderMessages ? (
                <button
                  type="button"
                  className="bot-load-more"
                  onClick={() => void loadOlderMessages()}
                >{en ? "Load 50 earlier messages" : "加载更早的 50 条消息"}</button>
              ) : null}
              {messages.length > 0 ? (
                <div className="bot-history-hint">{en ? `Showing ${messages.length} messages (each chat keeps the latest ${MAX_CONVERSATION_MESSAGES.toLocaleString("en-US")})` : `本次显示 ${messages.length} 条，每个对话保留最近 ${MAX_CONVERSATION_MESSAGES.toLocaleString("en-US")} 条`}</div>
              ) : null}
              {loaded && messages.length === 0 && threads.length === 0 && parentConversation?.messageCount === 0 ? (
                <div className="bot-chat-empty">
                  <BotAvatar bot={activeBot} size="large" />
                  <h2>{en ? `Start chatting with ${parentConversation.name}` : `开始和 ${parentConversation.name} 对话`}</h2>
                  <p>{en ? "Describe your goal directly, or link tasks, columns, or hosts first." : "直接说明目标，或先关联 Task、整列任务和主机。"}</p>
                </div>
              ) : null}
              {shownTimeline.map((item) => item.kind === "message" ? renderMessage(item.message) : (
                <ThreadCard
                  key={`thread-${item.thread.id}`}
                  thread={item.thread}
                  who={threadWho}
                  language={lang}
                  onOpen={() => openThread(item.thread.id)}
                />
              ))}
              {renderProgress(parentConversationId)}
              {activeThread ? (
                <section className="bot-thread-focus" aria-label={en ? `Current task: ${activeThread.title}` : `当前任务：${activeThread.title}`}>
                  <div className="bot-thread-focus__label">{en ? `Task "${activeThread.title}"` : `任务「${activeThread.title}」`}</div>
                  {threadHasOlder ? <button type="button" className="bot-load-more" onClick={() => void loadOlderThreadMessages()}>{en ? "Load earlier messages in this task" : "加载这个任务更早的消息"}</button> : null}
                  {foldProcess(threadMessages).map((item) => item.kind === "message" ? renderMessage(item.message) : unfoldedRuns.has(item.messages[0].id) ? item.messages.map(renderMessage) : (
                    <button
                      type="button"
                      className="bot-thread-fold"
                      key={`fold-${item.messages[0].id}`}
                      onClick={() => setUnfoldedRuns((current) => new Set(current).add(item.messages[0].id))}
                    >{en ? `▸ ${item.messages.length} process ${item.messages.length === 1 ? "message" : "messages"}` : `▸ ${item.messages.length} 条过程消息`}</button>
                  ))}
                  {renderProgress(activeThread.id)}
                </section>
              ) : null}
              {unseen ? <button type="button" className="bot-messages__jump" onClick={scrollToEnd}>{en ? "↓ Jump to latest" : "↓ 回到最新"}</button> : null}
              <div ref={messageEndRef} />
            </div>

            <ExecutionStrip
              executions={stripConversationExecutions}
              busyIds={busyExecutions}
              language={lang}
              onPause={(id) => executionAction(id, executionChannels.pause, id)}
              onResume={(id) => executionAction(id, executionChannels.resume, id)}
              onCancel={confirmCancelExecution}
            />

            {activeConversation.kind === "group" ? (
              <div className="bot-group-room-bar">
                <GroupMachinesLine members={activeMembers} pins={computerPins} language={lang} />
                <GroupApprovalDock
                  entries={groupDock}
                  busy={busyExecutions}
                  language={lang}
                  onDecide={(approval, approve) => executionAction(approval.executionId, executionChannels.decideApproval, { approvalId: approval.id, approve })}
                  onShow={(approval) => {
                    const card = [...messages, ...threadMessages].find((message) => message.meta?.kind === "approval" && message.meta.approvalId === approval.id);
                    if (card) jumpToMessage(card.id);
                  }}
                />
                {groupWork.count > 0 ? (
                  <button type="button" className="bot-group-stop" onClick={() => stopGroup()} title={en ? "Stop all ongoing work by group members" : "停止群里所有成员正在进行的工作"}>
                    <span aria-hidden="true" className="bot-group-stop__square" />{en ? `Stop all${groupWork.count > 1 ? ` (${groupWork.count})` : ""}` : `全部停止${groupWork.count > 1 ? `（${groupWork.count}）` : ""}`}
                  </button>
                ) : null}
              </div>
            ) : null}

            <footer className="bot-composer">
              {actionError ? <div className="bot-action-error" role="alert">{actionError}</div> : null}
              {threads.length > 0 ? (
                <ThreadBar
                  threads={threads}
                  activeId={activeThread?.id}
                  conversationName={parentConversation?.name ?? ""}
                  language={lang}
                  expanded={threadBarOpen}
                  onExpandedChange={setThreadBarOpen}
                  listOpen={threadListOpen}
                  onListOpenChange={setThreadListOpen}
                  rows={threadPrefs.rows}
                  keys={threadPrefs.keys}
                  state={threadState}
                  accept={threadAccept}
                  revise={threadRevise}
                  canPrev={threadHistoryRef.current.length > 0}
                  notice={threadNotice}
                  who={threadWho}
                  onOpen={(threadId) => openThread(threadId)}
                  onNext={nextThread}
                  onPrev={prevThread}
                  onLinkMore={() => setLinkMode("task")}
                  onUnlink={(threadId) => void run(() => client.invoke<ThreadSummary[]>(botChannels.unlinkThread, { threadId }))}
                />
              ) : null}
              <BotQueuedTray
                key={activeConversationId}
                items={queuedMessages}
                busyId={busyQueueId}
                language={lang}
                onUpdate={(id, expectedRevision, text) => queueAction(id, botChannels.queueUpdate, { id, expectedRevision, text })}
                onCancel={(id, expectedRevision) => queueAction(id, botChannels.queueCancel, { id, expectedRevision })}
                onMove={(id, beforeId, expectedRevision) => queueAction(id, botChannels.queueMove, { id, expectedRevision, beforeId })}
                onSendNow={(id, expectedRevision) => queueAction(id, botChannels.queueSendNow, { id, expectedRevision })}
                onResume={() => queueAction(activeConversationId, botChannels.queueResume, { conversationId: activeConversationId })}
              />
              <div className="bot-composer__box">
                {quote ? (
                  <GroupReplyMark
                    quote={quote}
                    label={quote.executionId ? executions.find((execution) => execution.id === quote.executionId)?.target : undefined}
                    bots={state.bots}
                    quickReplies={quoteReplies}
                    busy={Boolean(quotedExecution && busyExecutions.has(quotedExecution.id))}
                    language={lang}
                    onJump={jumpToMessage}
                    onHide={() => { setQuote(undefined); setReplyTo(undefined); messageInputRef.current?.focus(); }}
                    onQuickReply={sendQuickReply}
                  />
                ) : replyTo ? (
                  <div className="bot-takeover-chips">
                    <span className="bot-takeover-chip">
                      {en ? `Reply to ${executions.find((execution) => execution.id === replyTo)?.target ?? "task"}` : `回复 ${executions.find((execution) => execution.id === replyTo)?.target ?? "任务"}`}
                      <button type="button" aria-label={en ? "Cancel reply" : "取消回复"} onClick={() => setReplyTo(undefined)}>×</button>
                    </span>
                  </div>
                ) : null}
                {takeoverTargets.length > 0 ? (
                  <div className="bot-takeover-chips">
                    {takeoverTargets.map((target) => {
                      const option = allSessionOptions.find((candidate) => candidate.hostId === target.hostId && candidate.sessionId === target.sessionId);
                      const label = takeoverLabels[`${target.hostId}/${target.sessionId}`] ?? (option ? `${option.hostName} / ${option.name}` : target.sessionId);
                      return (
                        <span key={`${target.hostId}/${target.sessionId}`} className="bot-takeover-chip">
                          {en ? `Linked ${label}` : `接管 ${label}`}
                          {activeConversation?.kind === "direct" && target.transport === "native" ? (
                            inTerminal.includes(target.sessionId) ? (
                              <button type="button" className="bot-takeover-chip__action" title={en ? "After exiting the Agent in your terminal, click here so the Bot resumes the same session" : "在终端里退出 Agent 后点这里，Bot 接着用同一个会话"} onClick={() => {
                                const conversationId = activeConversationId;
                                setTerminalError(undefined);
                                void client.invoke(botChannels.terminalReturn, { conversationId, sessionId: target.sessionId })
                                  .then(() => {
                                    if (activeIdRef.current !== conversationId) return;
                                    setInTerminal((current) => current.filter((id) => id !== target.sessionId));
                                    setTerminalCommand(undefined);
                                  })
                                  .catch((error: unknown) => {
                                    if (activeIdRef.current === conversationId) setTerminalError({ sessionId: target.sessionId, message: errorText(error) });
                                  });
                              }}>{en ? "Return to Bot" : "交还 Bot"}</button>
                            ) : (
                              <button type="button" className="bot-takeover-chip__action" title={en ? "Continue this Agent session in a terminal; the Bot will pause using it meanwhile" : "在终端里接着用这个 Agent 会话；期间 Bot 不会动它"} onClick={() => {
                                void run(() => client.invoke<{ command: string }>(botChannels.terminalContinue, { conversationId: activeConversationId, sessionId: target.sessionId }))
                                  .then((result) => {
                                    if (!result) return;
                                    setInTerminal((current) => [...current, target.sessionId]);
                                    const request = ++terminalCopyRequestRef.current;
                                    setTerminalCommand(result.command);
                                    setTerminalCopyState("copying");
                                    if (!navigator.clipboard?.writeText) { setTerminalCopyState("failed"); return; }
                                    void navigator.clipboard.writeText(result.command)
                                      .then(() => { if (activeIdRef.current === activeConversationId && terminalCopyRequestRef.current === request) setTerminalCopyState("copied"); })
                                      .catch(() => { if (activeIdRef.current === activeConversationId && terminalCopyRequestRef.current === request) setTerminalCopyState("failed"); });
                                  });
                              }}>{en ? "Terminal" : "终端"}</button>
                            )
                          ) : null}
                          {activeConversation?.kind === "direct" && target.transport !== "native" ? (
                            <button type="button" className="bot-takeover-chip__action" title={en ? "Exit the Agent in your terminal first; the Bot will then continue this session natively" : "先在终端退出 Agent；之后由 Bot 用原生方式接着这个会话"} onClick={() => {
                              void run(() => client.invoke<TakeoverTarget>(botChannels.terminalAdopt, { conversationId: activeConversationId, sessionId: target.sessionId }))
                                .then((native) => {
                                  if (!native) return;
                                  setTakeoverTargets((current) => current.map((entry) => entry.hostId === target.hostId && entry.sessionId === target.sessionId ? native : entry));
                                  setTakeoverLabels((current) => ({ ...current, [`${native.hostId}/${native.sessionId}`]: `${en ? "Native" : "原生"} / ${agentBackendLabel(native.provider ?? "codex")} · ${native.label ?? native.cwd ?? (en ? "Project" : "项目")}` }));
                                  void refreshWorkspace();
                                });
                            }}>{en ? "Make native" : "转原生"}</button>
                          ) : null}
                          <button type="button" aria-label={en ? `Unlink ${option?.name ?? label}` : `不接管 ${option?.name ?? label}`} onClick={() => {
                            const next = takeoverTargets.filter((entry) => entry.hostId !== target.hostId || entry.sessionId !== target.sessionId);
                            setTakeoverTargets(next);
                            setConversationOption({ linkedTargets: next });
                          }}>×</button>
                        </span>
                      );
                    })}
                    {terminalError ? <span className="bot-action-error" role="alert">{terminalError.message}</span> : null}
                  </div>
                ) : null}
                {terminalCommand ? (
                  <div className="bot-takeover-chips">
                    <span className="bot-takeover-chip">
                      {terminalCopyState === "copied" ? (en ? "Copied. Run in terminal: " : "已复制，在终端运行：") : terminalCopyState === "copying" ? (en ? "Copying… Run in terminal: " : "正在复制，在终端运行：") : (en ? "Could not copy automatically. Copy and run in terminal: " : "未能自动复制，请手动复制后在终端运行：")}<code>{terminalCommand}</code>
                      <button type="button" aria-label={en ? "Close" : "关闭"} onClick={() => { terminalCopyRequestRef.current += 1; setTerminalCommand(undefined); }}>×</button>
                    </span>
                  </div>
                ) : null}
                {attachments.length > 0 ? (() => {
                  const attachedImageCount = attachments.filter((item) => item.kind === "image").length;
                  return (
                    <div>
                      {attachedImageCount > 0 ? (
                        <div className="bot-takeover-chips__meta">
                          <span className="bot-takeover-chips__count">{en ? `${attachedImageCount} / ${MAX_IMAGES_PER_MESSAGE} images` : `${attachedImageCount} / ${MAX_IMAGES_PER_MESSAGE} 张图片`}</span>
                        </div>
                      ) : null}
                      <div className="bot-takeover-chips">
                        {attachments.map((item) => (
                          <span key={`${item.kind}/${item.id}`} className={`bot-takeover-chip${item.kind === "image" ? " bot-takeover-chip--image" : ""}`}>
                            {item.kind === "image" && imagePreviews[item.id] ? (
                              <button
                                type="button"
                                className="bot-takeover-chip__preview"
                                aria-label={en ? `Preview ${item.label}` : `放大查看 ${item.label}`}
                                title={en ? "Preview image" : "放大查看图片"}
                                onClick={() => {
                                  const composerImages = attachments.flatMap((entry) =>
                                    entry.kind === "image" && imagePreviews[entry.id]
                                      ? [{ id: entry.id, src: imagePreviews[entry.id]!, name: entry.label, alt: entry.label }]
                                      : []);
                                  const clickedIndex = Math.max(0, composerImages.findIndex((entry) => entry.id === item.id));
                                  if (composerImages.length) setOpenImage({ images: composerImages, index: clickedIndex });
                                }}
                              >
                                <img src={imagePreviews[item.id]} alt="" />
                                <span>{item.label}</span>
                              </button>
                            ) : (
                              item.kind === "image" ? item.label : `${attachmentLabel[item.kind]} ${item.label}`
                            )}
                            <button type="button" aria-label={en ? `Remove ${attachmentLabel[item.kind]} ${item.label}` : `去掉${attachmentLabel[item.kind]} ${item.label}`} onClick={() => {
                              setAttachments((current) => current.filter((entry) => entry !== item));
                              releaseImagePreviews([item]);
                            }}>×</button>
                          </span>
                        ))}
                      </div>
                    </div>
                  );
                })() : null}
                {mention && mentionCandidates.length > 0 ? (
                  <div className="bot-popover bot-mention-menu" role="listbox" aria-label={en ? "Mention member" : "提到成员"}>
                    {mentionCandidates.map((bot, index) => (
                      <button type="button" role="option" key={bot.id} aria-selected={index === mention.index}
                        className={index === mention.index ? "selected" : undefined}
                        // Keep the caret in the composer while picking.
                        onMouseDown={(event) => event.preventDefault()}
                        onMouseEnter={() => setMention({ ...mention, index })}
                        onClick={() => insertMention(bot)}>
                        <BotAvatar bot={bot} size="small" />
                        <span><strong>{bot.name}</strong><small>{bot.id === activeConversation.leadBotId ? (en ? "Lead · " : "主管 · ") : ""}{bot.responsibility}</small></span>
                      </button>
                    ))}
                  </div>
                ) : null}
                <textarea
                  ref={messageInputRef}
                  value={messageDraft}
                  rows={1}
                  placeholder={activeThread
                    ? (en ? `Message task "${activeThread.title}"` : `发给任务「${activeThread.title}」`)
                    : conversationHasActiveChat
                    ? (en ? "Continue chatting; messages queue in order while the Agent is busy" : "继续对话；Agent 忙碌时消息会按发送顺序排队")
                    : takeoverTargets.length > 0
                    ? activeConversation.kind === "group"
                      ? (en ? "@ a Bot to discuss; messages without @ go to the lead" : "@ Bot 先讨论需求；不 @ 时由主管接收")
                      : (en ? `Message ${activeConversation.name}; queues automatically while Agent is busy` : `给 ${activeConversation.name} 发消息；Agent 忙碌时会自动排队`)
                    : activeConversation.kind === "group"
                      ? (en ? "@ a Bot to assign work; messages without @ go to the lead" : "@ 某个 Bot 交代事情；不 @ 的消息交给主管")
                      : (en ? `Message ${activeConversation.name}` : `给 ${activeConversation.name} 发消息`)}
                  aria-label={en ? "Message" : "消息"}
                  onChange={(event) => {
                    setMessageDraft(event.target.value);
                    const found = activeConversation.kind === "group" ? mentionAt(event.target.value, event.target.selectionStart ?? event.target.value.length) : undefined;
                    setMention(found ? { ...found, index: 0 } : undefined);
                  }}
                  onBlur={() => setMention(undefined)}
                  onPaste={(event) => {
                    const images = [...event.clipboardData.files].filter((file) => PASTED_IMAGE_TYPES.test(file.type));
                    if (!images.length) return;
                    event.preventDefault();
                    attachImages(images);
                  }}
                  onKeyDown={(event) => {
                    if (mention && mentionCandidates.length > 0 && !event.nativeEvent.isComposing) {
                      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                        event.preventDefault();
                        const step = event.key === "ArrowDown" ? 1 : -1;
                        setMention({ ...mention, index: (mention.index + step + mentionCandidates.length) % mentionCandidates.length });
                        return;
                      }
                      if (event.key === "Enter" || event.key === "Tab") {
                        event.preventDefault();
                        insertMention(mentionCandidates[mention.index] ?? mentionCandidates[0]);
                        return;
                      }
                      if (event.key === "Escape") {
                        event.preventDefault();
                        setMention(undefined);
                        return;
                      }
                    }
                    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      sendMessage();
                    }
                  }}
                />
                <div className="bot-composer__toolbar">
                  <div className="bot-composer__add" data-bot-menu-anchor>
                    <button
                      type="button"
                      className="bot-composer__plus"
                      aria-label={en ? "Attach or link" : "添加关联"}
                      title={en ? "Link tasks, hosts, or files" : "关联任务、主机或文件"}
                      aria-expanded={composerMenuOpen}
                      onClick={() => { setWorkspaceOpen(false); setComposerMenuOpen((open) => !open); }}
                    ><PlusIcon /></button>
                    <Presence open={workspaceOpen}>{workspaceOpen ? (
                      <WorkspacePicker
                        conversation={activeConversation}
                        recent={recentWorkspaces}
                        hosts={hosts.map(({ host }) => ({ id: host.id, name: host.displayName }))}
                        language={lang}
                        onSelect={(workspace) => { setConversationOption({ workspace }); setWorkspaceOpen(false); }}
                        onToggleIsolate={(isolate) => activeConversation.workspace && setConversationOption({ workspace: { ...activeConversation.workspace, isolate: isolate ? undefined : false } })}
                        onPickFolder={() => {
                          setWorkspaceOpen(false);
                          void run(() => client.invoke(botChannels.workspacePick, { conversationId: activeConversation.id })).then((saved) => saved ? refreshWorkspace() : undefined);
                        }}
                        onReveal={() => {
                          setWorkspaceOpen(false);
                          void run(() => client.invoke(botChannels.workspaceReveal, { conversationId: activeConversation.id }));
                        }}
                      />
                    ) : null}</Presence>
                    <Presence open={composerMenuOpen}>{composerMenuOpen ? (
                      <div className="bot-popover bot-composer__menu" role="menu">
                        <button type="button" role="menuitem" title={workspaceTitle(activeConversation.workspace, en)} onClick={() => { setComposerMenuOpen(false); setWorkspaceOpen(true); }}><span aria-hidden="true"><FolderIcon /></span><span><strong>{en ? "Workspace" : "工作区"}</strong><small className="bot-composer__menu-path">{workspaceLabel(activeConversation.workspace, en)}</small></span><span aria-hidden="true" className="bot-composer__menu-more">›</span></button>
                        <div className="bot-menu-separator" role="separator" />
                        <button type="button" role="menuitem" onClick={() => { setPickerAllHosts(false); setTakeoverOpen(true); setComposerMenuOpen(false); }}><span aria-hidden="true"><TerminalIcon /></span><span><strong>{en ? "Take over session" : "接管会话"}</strong><small>{en ? "Link a tmux Agent and chat naturally" : "关联 tmux Agent，像普通聊天一样交流"}</small></span></button>
                        <div className="bot-menu-separator" role="separator" />
                        <button type="button" role="menuitem" onClick={() => { setLinkMode("task"); setComposerMenuOpen(false); }}><span aria-hidden="true"><ChecklistIcon /></span><span><strong>{en ? "Link tasks" : "关联任务"}</strong><small>{en ? "Pick tasks; each runs in its own thread" : "选一个或多个 Task，每个在自己的对话里做"}</small></span></button>
                        <button type="button" role="menuitem" onClick={() => { setLinkMode("stage"); setComposerMenuOpen(false); }}><span aria-hidden="true"><ColumnsIcon /></span><span><strong>{en ? "Link column" : "关联整列"}</strong><small>{en ? "Open a thread for each task in a column" : "一列里的每个 Task 各开一个对话"}</small></span></button>
                        <button type="button" role="menuitem" onClick={() => { setAttachmentType("host"); setComposerMenuOpen(false); }}><span aria-hidden="true"><ServerIcon /></span><span><strong>{en ? "Select host" : "选择主机"}</strong><small>{en ? "Specify execution environment" : "指定执行环境"}</small></span></button>
                        <div className="bot-menu-separator" role="separator" />
                        <button type="button" role="menuitem" onClick={() => { fileInputRef.current?.click(); setComposerMenuOpen(false); }}><span aria-hidden="true"><PaperclipIcon /></span><span><strong>{en ? "Attach file" : "添加文件"}</strong><small>{en ? "Text files for the Bot to read" : "文本文件，内容交给 Bot 阅读"}</small></span></button>
                      </div>
                    ) : null}</Presence>
                  </div>
                  {activeConversation.kind === "direct" ? (
                    <div className="bot-composer__choice" data-bot-menu-anchor>
                      <button type="button" className="bot-composer__permission" title={en ? "Who approves Agent permission requests" : "Agent 请求权限时，由谁负责批准"} aria-label={en ? "Permission mode" : "权限模式"} aria-haspopup="menu" aria-expanded={composerChoiceMenu === "approval"} onClick={() => setComposerChoiceMenu((open) => open === "approval" ? undefined : "approval")}>
                        <ApprovalIcon /><span>{leadLevelLabels[activeConversation.approvalLevel ?? "readonly"].label}</span><ChevronDownIcon />
                      </button>
                      <Presence open={composerChoiceMenu === "approval"}>{composerChoiceMenu === "approval" ? (
                        <div className="bot-popover bot-composer__choice-menu bot-composer__choice-menu--left" role="menu">
                          {(["readonly", "auto", "full"] as const).map((level) => (
                            <button type="button" role="menuitemradio" aria-checked={activeConversation.approvalLevel === level} className={activeConversation.approvalLevel === level ? "selected" : ""} key={level} onClick={() => { setConversationOption({ approvalLevel: level }); setComposerChoiceMenu(undefined); }}>
                              <span><strong>{leadLevelLabels[level].label}</strong><small>{leadLevelLabels[level].detail}</small></span><span aria-hidden="true">{activeConversation.approvalLevel === level ? "✓" : ""}</span>
                            </button>
                          ))}
                        </div>
                      ) : null}</Presence>
                    </div>
                  ) : (
                    <button type="button" className="bot-composer__lead" onClick={() => setLeadOpen(true)}>
                      <ApprovalIcon />
                      <span>{activeLead ? `${activeLead.name} · ${leadLevelLabels[activeConversation.leadLevel].label}` : (en ? "Read-only" : "只读")}</span>
                      <ChevronDownIcon />
                    </button>
                  )}
                  <span className="bot-composer__spacer" />
                  <div className="bot-composer__choice" data-bot-menu-anchor>
                    <button type="button" className="bot-composer__model" title={en ? "Choose model for the Bot" : "选择 Bot 使用的模型"} aria-label={en ? "Model" : "模型"} aria-haspopup="menu" aria-expanded={composerChoiceMenu === "model"} onClick={() => setComposerChoiceMenu((open) => open === "model" ? undefined : "model")}>
                      <span className={`bot-composer__model-mark bot-composer__model-mark--${modelProvider}`} aria-hidden="true">
                        {isTerminalAgentId(modelProvider) ? <AgentGlyph agent={modelProvider} showTitle={false} /> : null}
                      </span>
                      <span>{botModel?.label ?? selectedModelLabel}</span><ChevronDownIcon />
                    </button>
                    <Presence open={composerChoiceMenu === "model"}>{composerChoiceMenu === "model" ? (
                      <div className="bot-popover bot-composer__choice-menu bot-composer__choice-menu--model" role="menu" aria-label={en ? "Model" : "模型"}>
                        {modelGroups.map(({ provider, options, label }) => (
                          <div className="bot-composer__model-group" role="group" aria-label={label} key={provider}>
                            <div className="bot-composer__model-group-head">
                              <span>{label}</span>
                              {options[0].accountLabel ? <span className="bot-composer__model-account">{options[0].accountLabel}</span> : null}
                            </div>
                            {options.map((option) => {
                              const activeModelId = botModel ? botSelectedModel?.id : selectedModel?.id;
                              const picked = modelProvider === provider && (activeModelId ? activeModelId === option.id : Boolean(option.isDefault));
                              const currentEffort = botEffort ?? activeConversation.reasoningEffort;
                              const reset = modelProvider !== provider || (currentEffort !== "auto" && !option.supportedEfforts.includes(currentEffort));
                              const effortReset = reset ? { reasoningEffort: "auto" as const } : embedded ? { reasoningEffort: embedded } : {};
                              return (
                                <button type="button" role="menuitemradio" aria-checked={picked} disabled={Boolean(option.unavailableReason)} className={picked ? "selected" : ""} key={`${provider}/${option.id || "default"}`} onClick={() => {
                                  if (activeBot && activeConversation.kind === "direct" && activeBot.defaultAgent) {
                                    void run(() => client.updateBot(activeBot.id, {
                                      ...activeBot,
                                      defaultAgent: provider,
                                      model: option.isDefault ? "" : option.id,
                                      ...(effortReset.reasoningEffort ? { reasoningEffort: effortReset.reasoningEffort } : {}),
                                    }));
                                  }
                                  setConversationOption({ brainProvider: provider, brainModel: option.id, ...effortReset });
                                  setComposerChoiceMenu(undefined);
                                }}>
                                  <span><span>{en ? (option.labelEn ?? option.label) : option.label}</span>{option.unavailableReason ? <small className="bot-composer__model-unavailable">{option.unavailableReason}</small> : null}</span>
                                  <span aria-hidden="true">{picked ? "✓" : ""}</span>
                                </button>
                              );
                            })}
                          </div>
                        ))}
                      </div>
                    ) : null}</Presence>
                  </div>
                  <div className="bot-composer__choice" data-bot-menu-anchor>
                    <button type="button" className="bot-composer__effort" title={en ? "Choose reasoning effort" : "选择思考深度"} aria-label={en ? "Reasoning effort" : "思考深度"} aria-haspopup="menu" aria-expanded={composerChoiceMenu === "effort"} onClick={() => setComposerChoiceMenu((open) => open === "effort" ? undefined : "effort")}>
                      <span>{effortLabels[lang][botEffort ?? activeConversation.reasoningEffort]}</span><ChevronDownIcon />
                    </button>
                    <Presence open={composerChoiceMenu === "effort"}>{composerChoiceMenu === "effort" ? (
                      <div className="bot-popover bot-composer__choice-menu bot-composer__choice-menu--effort" role="menu" aria-label={en ? "Reasoning effort" : "思考深度"}>
                        {(["auto", ...(botSelectedModel?.supportedEfforts ?? selectedEfforts)] as ReasoningEffort[]).map((effort, index, all) => {
                          if (all.indexOf(effort) !== index) return null;
                          const activeEffort = botEffort ?? activeConversation.reasoningEffort;
                          return (
                            <button type="button" role="menuitemradio" aria-checked={activeEffort === effort} className={activeEffort === effort ? "selected" : ""} key={effort} onClick={() => {
                              if (activeBot && activeConversation.kind === "direct" && (activeBot.reasoningEffort || (botModel && embedded))) {
                                void run(() => client.updateBot(activeBot.id, { ...activeBot, model: botSelectedModel?.id ?? activeBot.model, reasoningEffort: effort }));
                              }
                              setConversationOption({ ...(embedded && !botModel ? { brainModel: selectedModel?.id } : {}), reasoningEffort: effort });
                              setComposerChoiceMenu(undefined);
                            }}>
                              <span>{effortLabels[lang][effort]}</span><span aria-hidden="true">{activeEffort === effort ? "✓" : ""}</span>
                            </button>
                          );
                        })}
                      </div>
                    ) : null}</Presence>
                  </div>
                  {isConversationRunning && (
                    <button type="button" className="bot-send bot-send--stop" aria-label={en ? "Stop current run" : "停止当前运行"} title={en ? "Stop current run" : "停止当前运行"} onClick={stopActiveConversation}>
                      <StopIcon />
                    </button>
                  )}
                  {(!isConversationRunning || canSend) && (
                    <button type="button" className="bot-send" disabled={!canSend} title={readingFiles ? (en ? "Reading files…" : "正在读取文件…") : (en ? "Send message" : "发送消息")} onClick={sendMessage} aria-label={en ? "Send message" : "发送消息"}><SendIcon /></button>
                  )}
                </div>
                <ComposerIdleScene
                  eligible={
                    !messageDraft.trim()
                    && attachments.length === 0
                    && !quote
                    && !replyTo
                    && !mention
                    && !composerMenuOpen
                    && !composerChoiceMenu
                  }
                />
              </div>
              <input
                ref={fileInputRef}
                hidden
                type="file"
                multiple
                onChange={(event) => {
                  const files = [...(event.target.files ?? [])];
                  event.target.value = "";
                  if (files.length > 0) attachFiles(files);
                }}
              />
            </footer>
          </>
        ) : (
          <>
            {sidebarToggleControl ? <header className="bot-workspace__empty-header">{sidebarToggleControl}</header> : null}
            <div className="bot-no-conversation">
              <span className="bot-no-conversation__glyph" aria-hidden="true"><ChatBubblesIcon /></span>
              <h1>{en ? "Choose a Bot to get started" : "选择一个 Bot 开始工作"}</h1>
              <button type="button" onClick={() => openNewChat()}>{en ? "New chat" : "发起新对话"}</button>
            </div>
          </>
        )}
      </section>

      <Presence open={Boolean(sidebarMenu)}>{sidebarMenu ? (
        <div className="bot-context-backdrop" role="presentation" onMouseDown={() => setSidebarMenu(undefined)} onContextMenu={(event) => {
          event.preventDefault();
          setSidebarMenu(undefined);
        }}>
          <div className="bot-popover bot-context-menu" role="menu" ref={sidebarMenuRef} onMouseDown={(event) => event.stopPropagation()}>
            {(() => {
              const conversation = state.conversations.find((candidate) => candidate.id === sidebarMenu.conversationId);
              if (!conversation) return null;
              const group = conversation.kind === "group";
              return (
                <>
                  {arrangement.menuItems(conversation.id, () => setSidebarMenu(undefined))}
                  <button type="button" role="menuitem" onClick={() => editRow(conversation)}><PencilIcon />{group ? (en ? "Rename group chat" : "修改群聊名称") : (en ? "Edit Bot profile" : "编辑 Bot 资料")}</button>
                  <div className="bot-menu-separator" role="separator" />
                  <button type="button" role="menuitem" className="danger" onClick={() => deleteRow(conversation)}><TrashIcon />{group ? (en ? "Delete group chat" : "删除群聊") : (en ? "Delete Bot" : "删除 Bot")}</button>
                </>
              );
            })()}
          </div>
        </div>
      ) : null}</Presence>

      {newChatOpen ? (
        <NewChatDialog
          en={en}
          newChatGroupOnly={newChatGroupOnly}
          contactSearch={contactSearch}
          onContactSearchChange={setContactSearch}
          filteredBots={filteredBots}
          allBots={state.bots}
          selectedContacts={selectedContacts}
          onToggleContact={toggleContact}
          onOpenNewBot={() => openNewBot()}
          onImportBot={() => openNewBot("import")}
          onOpenBotSettings={(bot) => openBotSettings(bot)}
          groupName={groupName}
          onGroupNameChange={setGroupName}
          canStartConversation={canStartConversation}
          startingConversation={startingConversation}
          canDismiss={() => !startingConversationRef.current}
          onClose={() => setNewChatOpen(false)}
          onStart={() => void startConversation()}
        />
      ) : null}

      {newBotEntry ? (
        <NewBotDialog client={client} bots={state.bots} language={lang} connectorStatus={connectorStatus} recentProjects={recentProjects} startAt={newBotEntry}
          onPickRepoFolder={async () => {
            const selected = await client.invoke<string | null>(ipcChannels.localDirectoryPick);
            return typeof selected === "string" && selected ? selected : undefined;
          }}
          onClose={() => setNewBotEntry(undefined)} onCreated={(created) => { void run(() => finishNewBotSetup(created)); }} />
      ) : null}

      {botEditorOpen ? (
        <BotEditorDialog
          en={en}
          lang={lang}
          client={client}
          editingBotId={editingBotId}
          botDraft={botDraft}
          setBotDraft={setBotDraft}
          savingBot={savingBot}
          canDismiss={() => !savingBotRef.current}
          avatarImages={avatarImages}
          setAvatarImages={setAvatarImages}
          avatarImageError={avatarImageError}
          setAvatarImageError={setAvatarImageError}
          avatarImageChoices={avatarImageChoices}
          chooseAvatarImage={chooseAvatarImage}
          modelOptions={modelOptions}
          modelGroups={modelGroups}
          nativeBackends={nativeBackends}
          hosts={hosts}
          filteredEditorHosts={filteredEditorHosts}
          hostSearch={hostSearch}
          setHostSearch={setHostSearch}
          botProfileTab={botProfileTab}
          onClose={() => setBotEditorOpen(false)}
          onDelete={() => void deleteBot()}
          onSave={() => void saveBot()}
        />
      ) : null}

      {board ? (
        <GroupBoardDialog
          en={en}
          board={board}
          boardLoading={boardLoading}
          boardError={boardError}
          handoffLabels={handoffLabels}
          onRetry={() => loadBoard(parentConversationId)}
          onClose={closeBoard}
        />
      ) : null}

      {renameOpen ? (
        <RenameGroupDialog
          en={en}
          renameDraft={renameDraft}
          onRenameDraftChange={setRenameDraft}
          onClose={() => setRenameOpen(false)}
          onSave={() => void renameConversation()}
        />
      ) : null}

      {active && openImage ? (
        <ImageLightbox
          images={openImage.images}
          index={openImage.index}
          language={lang}
          dialogLabel={en ? "Image" : "图片"}
          onIndexChange={(nextIndex) => setOpenImage((current) => current ? { ...current, index: nextIndex } : current)}
          onClose={() => setOpenImage(undefined)}
        />
      ) : null}
      {members && parentConversation?.kind === "group" ? (
        <GroupMembersDialog
          conversation={parentConversation}
          bots={state.bots}
          machines={computerPins}
          busy={members.busy}
          error={members.error}
          language={lang}
          onCancel={() => setMembers(undefined)}
          onSave={saveMembers}
        />
      ) : null}
      {leadOpen && activeConversation?.kind === "group" ? (
        <LeadDialog
          members={activeMembers}
          leadBotId={activeConversation.leadBotId}
          leadLevel={activeConversation.leadLevel}
          language={lang}
          onCancel={() => setLeadOpen(false)}
          onSave={(leadBotId, level) => {
            const conversationId = activeConversation.id;
            void run(() => client.setLead(conversationId, leadBotId, level)).then((saved) => {
              if (!saved) return;
              setLeadOpen(false);
              void refreshWorkspace();
            });
          }}
        />
      ) : null}

      {scheduleOpen && activeConversation && (!scheduleConversationId || scheduleConversationId === activeConversation.id) ? (
        <ScheduleDialog
          key={activeConversation.id}
          conversationId={activeConversation.id}
          language={lang}
          workspaceLabel={workspaceLabel(activeConversation.workspace, en)}
          agentLabel={agentBackendLabel(activeBot?.defaultAgent ?? activeConversation.brainProvider ?? "codex")}
          outputLabel={activeConversation.name}
          schedules={(workspace.schedules ?? []).filter((schedule) => schedule.conversationId === activeConversation.id)}
          onCancel={() => setScheduleOpen(false)}
          onSave={(draft) => void run(() => client.invoke(botChannels.scheduleSave, draft)).then((saved) => {
            if (!saved) return;
            setScheduleOpen(false);
            void refreshWorkspace();
          })}
          onDelete={(id) => {
            void confirmAction({
              title: en ? "Delete schedule" : "删除自动推进计划",
              message: en ? "Delete this schedule?" : "删除这个自动推进计划？",
              confirmLabel: en ? "Delete" : "删除",
              cancelLabel: en ? "Cancel" : "取消",
              danger: true,
            }).then((confirmed) => {
              if (!confirmed) return;
              void run(() => client.invoke(botChannels.scheduleDelete, id)).then(() => refreshWorkspace());
            });
          }}
          onRun={(id) => void run(() => client.invoke(botChannels.scheduleRun, id)).then(() => refreshWorkspace())}
          onResetBreaker={(id) => void run(() => client.invoke(botChannels.scheduleBreakerReset, { scheduleId: id })).then(() => refreshWorkspace())}
        />
      ) : null}

      {/* Outside this <main>: 运行中心 opens from any view, also while a terminal is shown. */}
      {createPortal(<Presence open={runtimeCenterOpen} ms={140}>{runtimeCenterOpen ? (<>
        <RuntimeCenterDialog
          executions={executions}
          schedules={workspace.schedules ?? []}
          runs={workspace.scheduleRuns ?? []}
          approvals={approvals}
          busy={busyExecutions.size > 0}
          language={lang}
          labelOf={runtimeLabel}
          onOpenConversation={openExecutionConversation}
          onOpenDiff={onOpenDiff ? (execution) => {
            setRuntimeCenterOpen(false);
            onOpenDiff(executionLocation(execution));
          } : undefined}
          onResume={(id) => executionAction(id, executionChannels.resume, id)}
          onStop={confirmCancelExecution}
          onDecideApproval={(approval, approve) => executionAction(approval.executionId, executionChannels.decideApproval, { approvalId: approval.id, approve })}
          onCancel={() => { runtimeNavigationRef.current += 1; setRuntimeCenterOpen(false); }}
          onEdit={(id, goal) => void run(() => client.invoke(executionChannels.queueUpdate, { id, goal })).then(() => refreshWorkspace())}
          onMove={(id, beforeId) => void run(() => client.invoke(executionChannels.queueMove, { id, beforeId })).then(() => refreshWorkspace())}
          onRunNext={(id) => void run(() => client.invoke(executionChannels.queueRunNext, id)).then(() => refreshWorkspace())}
          onLoadEvents={async (id) => {
            if (runtimeReadIdRef.current !== id) {
              runtimeReadIdRef.current = id;
              setRuntimeEventsError(undefined);
            }
            try {
              const result = await client.invoke<AgentRuntimeEvent[]>(executionChannels.runtimeEvents, id);
              if (!Array.isArray(result)) throw new Error(en ? "Runtime Center returned no events" : "运行中心没有返回事件列表");
              runtimeEventCacheRef.current.set(id, result);
              if (runtimeReadIdRef.current === id) setRuntimeEventsError(undefined);
              return result;
            } catch (error) {
              if (runtimeReadIdRef.current === id) setRuntimeEventsError(errorText(error));
              return runtimeEventCacheRef.current.get(id) ?? [];
            }
          }}
          onExport={(id, format) => void run(() => client.invoke<ExecutionReport>(executionChannels.exportReport, { id, format })).then((report) => {
            if (report) downloadExecutionReport(report, format);
          })}
        />
        {runtimeEventsError || runtimeNavigationError ? createPortal(
          <p className="bot-action-error" role="alert">{runtimeNavigationError
            ? (en ? `Failed to open task chat: ${runtimeNavigationError}. Try "Open chat" again.` : `打开任务对话失败：${runtimeNavigationError}。请重试“打开对话”。`)
            : (en ? `Failed to load events: ${runtimeEventsError}. Retrying automatically.` : `读取事件失败：${runtimeEventsError}。正在自动重试。`)}</p>,
          document.querySelector(".bot-runtime-center .bot-runtime-events") ?? overlayRoot(),
        ) : null}
      </>) : null}</Presence>, overlayRoot())}

      {takeoverOpen ? (
        <TakeoverPicker
          options={sessionOptions}
          initial={takeoverTargets}
          notes={liveTmuxNotes(scopedHosts, liveTmux, lang)}
          scope={preferredHostIds.length ? {
            all: pickerAllHosts,
            label: attachments.some((item) => item.kind === "host") ? (en ? "Attached hosts only" : "只看关联的主机") : (en ? `${activeBot?.name ?? "Bot"}'s default hosts` : `只看 ${activeBot?.name ?? "Bot"} 的默认主机`),
            onChange: setPickerAllHosts,
          } : undefined}
          busy={addingSessions}
          error={takeoverError}
          aliases={pickAliases}
          known={allSessionOptions}
          language={lang}
          onCancel={() => {
            takeoverRequestRef.current += 1;
            setTakeoverOpen(false);
            setTakeoverError(undefined);
            setPickAliases(new Map());
          }}
          nativeBackends={botRunsOnBackends(nativeBackends)}
          nativeHosts={hosts.map(({ host }) => ({ id: host.id, name: host.displayName }))}
          onCreateNative={(backendId, where) => {
            const conversationId = activeConversationId;
            const request = ++takeoverRequestRef.current;
            setAddingSessions(true);
            setTakeoverError(undefined);
            void client.invoke<TakeoverTarget | undefined>(botChannels.nativeTargetPick, { provider: backendId, ...where })
              .then((target) => {
                if (!target || activeIdRef.current !== conversationId || takeoverRequestRef.current !== request) return;
                const next = [...takeoverTargets.filter((entry) => entry.hostId !== target.hostId || entry.sessionId !== target.sessionId), target];
                setTakeoverTargets(next);
                setTakeoverLabels((current) => ({ ...current, [`${target.hostId}/${target.sessionId}`]: `${target.hostId === coreHostId ? "ELO Core" : (en ? "Remote native" : "远程原生")} / ${agentBackendLabel(target.provider ?? "codex")} · ${target.label ?? target.cwd ?? (en ? "Project" : "项目")}${target.worktree ? (en ? " (isolated worktree)" : "（独立 worktree）") : ""}` }));
                setConversationOption({ linkedTargets: next });
                setTakeoverOpen(false);
                messageInputRef.current?.focus();
              })
              .catch((caught: unknown) => { if (activeIdRef.current === conversationId && takeoverRequestRef.current === request) setTakeoverError(errorText(caught)); })
              .finally(() => { if (takeoverRequestRef.current === request) setAddingSessions(false); });
          }}
          onConfirm={(picked) => {
            const conversationId = activeConversationId;
            const request = ++takeoverRequestRef.current;
            setAddingSessions(true);
            setTakeoverError(undefined);
            void (async () => {
              // One at a time, so sessions added before a failure are kept for the retry.
              const targets: TakeoverTarget[] = [];
              for (const option of picked) {
                if (activeIdRef.current !== conversationId || takeoverRequestRef.current !== request) return undefined;
                const [target] = await resolveTargets([option], clientInvoke, lang);
                if (activeIdRef.current !== conversationId || takeoverRequestRef.current !== request) return undefined;
                if (option.add) setPickAliases((current) => new Map(current).set(`${option.hostId}/${option.sessionId}`, `${target.hostId}/${target.sessionId}`));
                targets.push(target);
              }
              return targets;
            })()
              .then((targets) => {
                if (!targets || activeIdRef.current !== conversationId || takeoverRequestRef.current !== request) return;
                setTakeoverLabels(Object.fromEntries(targets.map((target, index) => [`${target.hostId}/${target.sessionId}`, `${picked[index].hostName} / ${picked[index].name}`])));
                setTakeoverTargets(targets);
                setConversationOption({ linkedTargets: targets });
                setTakeoverOpen(false);
                setPickAliases(new Map());
                messageInputRef.current?.focus();
              })
              .catch((caught: unknown) => { if (activeIdRef.current === conversationId && takeoverRequestRef.current === request) setTakeoverError(errorText(caught)); })
              .finally(() => { if (takeoverRequestRef.current === request) setAddingSessions(false); });
          }}
        />
      ) : null}

      {linkMode ? (
        <TaskLinkDialog
          mode={linkMode}
          tasks={tasks}
          stages={stages}
          linkedTaskIds={new Set(threads.map((thread) => thread.taskId))}
          // Closed threads stay until removed, so they count too.
          max={MAX_THREADS - threads.length}
          language={lang}
          onLink={linkTasks}
          onClose={() => setLinkMode(undefined)}
        />
      ) : null}
      {threadSettingsOpen ? <ThreadSettingsDialog prefs={threadPrefs} language={lang} onChange={updateThreadPrefs} onClose={() => setThreadSettingsOpen(false)} /> : null}

      {attachmentType ? (
        <HostAttachmentDialog
          en={en}
          options={attachmentOptions}
          onSelect={attachItem}
          onClose={() => setAttachmentType(undefined)}
        />
      ) : null}
    </main>
  );
}
