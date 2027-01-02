import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { terminalAgentLabel } from "../../../shared/agent-catalog";
import type { ComposerAttachment } from "../../../shared/attachments";
import type { ReasoningEffort } from "../../../shared/bot-contracts";
import {
  ipcChannels,
  type ClipboardImageData,
  type Language,
  type SidebarProjectDirectory,
} from "../../../shared/contracts";
import {
  DAILY_CHAT_MAX_TITLE_CHARS,
  isNativeDailyChatDriver,
  resolveDailyChatModel,
  type DailyChatCreateAndSendResponse,
  type DailyChatModelOption,
  type DailyChatPermission,
  type DailyChatPromotedTarget,
  type DailyChatSummary,
  type DailyChatTargetBinding,
} from "../../../shared/daily-chat";
import { coreHostId } from "../../../shared/execution-contracts";
import { MAX_ATTACHED_IMAGES } from "../../../shared/image-limits";
import { formatSnapShotForPrompt, type CapturedWindowSnapShot } from "../../../shared/window-snapshots";
import {
  AttachmentDropOverlay,
  AttachmentStrip,
  buildOutgoingAttachments,
  getPathForDroppedFile,
  isNativeOsFileDrag,
  useComposerAttachments,
  type UseComposerAttachmentsOptions,
} from "../attachments";
import { SendIcon } from "../bot/workspace/workspace-icons";
import { ChatView, ComposerTools, type ChatViewProps } from "../chat/ChatView";
import { confirmAction } from "../components/ConfirmSheet";
import { ComposerIdleScene } from "../composer-idle-scene";
import { SnapShotCaptureChip } from "../chat/SnapShotCaptureChip";
import { chatDraft } from "../chat/chat-draft";
import type { ChatImage } from "../chat/chat-feed";
import { fitStructuredChatImage } from "../chat/structured-chat-feed";
import { isImeComposing } from "../feel/feel-primitives";
import type { SettingsPage } from "../forms/settings-catalog";
import { InlineTextEdit } from "../InlineTextEdit";
import { reducedMotion } from "../motion";
import { MenuItem, PermissionIcon } from "../session/new-session-menu";
import { ChevronIcon, MoreIcon } from "../shell/icons";
import { createDailyChatFeed } from "./daily-chat-feed";
import {
  dailyChatAccountLabels,
  dailyChatModelLabel,
  DailyChatModelPicker,
  DailyChatPopover,
  isSelectableDailyChatModel,
} from "./DailyChatModelPicker";
import { PromoteDailyChatDialog, type DailyChatPromoteHost } from "./PromoteDailyChatDialog";
import { dailyChatError, dailyChatOverlaySkin, type DailyChatDraft, type DailyChats } from "./use-daily-chats";
import "./daily-chat.css";

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const IMAGE_TYPES = /^image\/(?:png|jpeg|gif|webp)$/u;
const FIRST_SEND_HANDOFF_TTL_MS = 1500;
const FIRST_SEND_HANDOFF_PENDING_MS = 120;
const FIRST_SEND_HANDOFF_DURATION_MS = 190;
const FIRST_SEND_HANDOFF_EASING = "cubic-bezier(0.23, 1, 0.32, 1)";
const FIRST_SEND_HANDOFF_MIN_DELTA_PX = 4;

interface FirstSendHandoff {
  chatId: string;
  fromBottom: number;
  capturedAt: number;
}

let pendingFirstSendHandoff: FirstSendHandoff | null = null;

function clearFirstSendHandoff(): void {
  pendingFirstSendHandoff = null;
}

function handoffMotionAllowed(): boolean {
  return !reducedMotion() && document.documentElement.dataset.reduceEffects !== "true";
}

function isValidFirstSendHandoff(record: FirstSendHandoff | null, chatId: string): record is FirstSendHandoff {
  if (!record || record.chatId !== chatId) return false;
  if (!handoffMotionAllowed()) return false;
  return Date.now() - record.capturedAt <= FIRST_SEND_HANDOFF_TTL_MS;
}

function captureFirstSendHandoff(chatId: string, composer: HTMLElement | null): void {
  if (!composer || !composer.isConnected || !handoffMotionAllowed()) {
    clearFirstSendHandoff();
    return;
  }
  const { bottom } = composer.getBoundingClientRect();
  if (!Number.isFinite(bottom)) {
    clearFirstSendHandoff();
    return;
  }
  pendingFirstSendHandoff = {
    chatId,
    fromBottom: bottom,
    capturedAt: Date.now(),
  };
}

function consumeFirstSendHandoff(chatId: string): FirstSendHandoff | null {
  const record = pendingFirstSendHandoff;
  pendingFirstSendHandoff = null;
  return isValidFirstSendHandoff(record, chatId) ? record : null;
}

export function resetDailyChatHandoffForTests(): void {
  clearFirstSendHandoff();
}

const copy = {
  "zh-CN": {
    newChat: "新聊天",
    welcome: "今天想聊些什么？",
    message: "输入消息",
    rename: "重命名",
    firstMessage: (target: string) => `说说想聊什么，会作为第一条消息发给 ${target}`,
    promote: "转入项目工作区…",
    promoted: "已转入",
    view: "查看",
    actions: "更多操作",
    pin: "置顶",
    unpin: "取消置顶",
    remove: "删除",
    confirmRemove: (title: string) =>
      `删除「${title}」？这会删除 ELO 内的聊天记录和临时目录。Agent 的原生日志可能仍保留。`,
    permission: "权限",
    permissions: { "read-only": "只读", "approve-each": "按次审批", full: "完全访问" },
    permissionNotes: {
      "read-only": "可以读取文件，写入和执行命令受限。",
      "approve-each": "写入或执行命令前，逐次征求你的批准。",
      full: "不经沙箱和审批，允许直接读写文件与执行命令。",
    },
    apiChat: "API 对话",
    sendTitle: "发送（⏎）",
    send: "发送",
    sending: "发送中…",
    newline: "⏎ 发送 · ⇧⏎ 换行",
    dismiss: "忽略中断回合",
    image: "图片",
    imageFailed: "无法读取图片",
    imageLarge: "每张图片最多 20 MB",
    attachmentFailed: "附件未准备好，请重试或移除后再发送。",
    imageLimit: `一次最多 ${MAX_ATTACHED_IMAGES} 张图片`,
    imagesUnsupported: "当前模型不支持图片，请移除图片或选择其他模型。",
  },
  en: {
    newChat: "New chat",
    welcome: "What would you like to chat about?",
    message: "Write a message",
    rename: "Rename",
    firstMessage: (target: string) => `Write a message to start chatting with ${target}`,
    promote: "Move to project workspace…",
    promoted: "Moved to",
    view: "View",
    actions: "More actions",
    pin: "Pin",
    unpin: "Unpin",
    remove: "Delete",
    confirmRemove: (title: string) =>
      `Delete “${title}”? This removes the chat history and scratch directory in ELO. The Agent may retain its own logs.`,
    permission: "Permissions",
    permissions: { "read-only": "Read only", "approve-each": "Approve each time", full: "Full access" },
    permissionNotes: {
      "read-only": "Read files with edits and commands restricted.",
      "approve-each": "Ask before each edit or command.",
      full: "Run commands and edit files directly without prompts or sandbox.",
    },
    apiChat: "API chat",
    sendTitle: "Send (⏎)",
    send: "Send",
    sending: "Sending…",
    newline: "⏎ send · ⇧⏎ new line",
    dismiss: "Dismiss interrupted turn",
    image: "Image",
    imageFailed: "Could not read the image",
    imageLarge: "Each image must be 20 MB or smaller",
    attachmentFailed: "An attachment is not ready. Retry or remove it before sending.",
    imageLimit: `Attach up to ${MAX_ATTACHED_IMAGES} images`,
    imagesUnsupported: "Choose a model that supports images or remove the attachments.",
  },
};

const permissions: DailyChatPermission[] = ["read-only", "approve-each", "full"];

function chatWidthStyle(appearance: ChatViewProps["appearance"]): CSSProperties | undefined {
  if (appearance?.width == null) return undefined;
  return { "--chat-width": `${Math.max(480, appearance.width)}px` } as CSSProperties;
}

type ViewOptions = Pick<
  ChatViewProps,
  "language" | "visible" | "takeFocus" | "appearance" | "revealPromptRequest" | "onPromptRevealed" | "onSideAsk"
>;

interface CommonProps extends ViewOptions {
  dailyChats: DailyChats;
  sidebarToggle?: ReactNode;
  onOpenSettings(page: SettingsPage): void;
}

type DraftProps = CommonProps & {
  draftId: string;
  summary?: never;
  /** The caller compares this draft id with the active route before navigating. */
  onDraftSent(draftId: string, result: DailyChatCreateAndSendResponse): void;
};

type ConversationProps = CommonProps & {
  draftId?: never;
  summary: DailyChatSummary;
  hosts?: readonly DailyChatPromoteHost[];
  projects?: readonly SidebarProjectDirectory[];
  onPromote?(chatId: string): void;
  onOpenTarget?(target: DailyChatPromotedTarget): void;
};

export type DailyChatWorkspaceProps = DraftProps | ConversationProps;

export function DailyChatWorkspace(props: DailyChatWorkspaceProps): React.JSX.Element {
  return props.summary ? <Conversation key={props.summary.id} {...props} /> : <Draft key={props.draftId} {...props} />;
}

function Header({
  sidebarToggle,
  children,
  action,
}: {
  sidebarToggle?: ReactNode;
  children: ReactNode;
  action?: ReactNode;
}): React.JSX.Element {
  return (
    <header className="workspace__titlebar daily-chat__header">
      {sidebarToggle}
      <div className="daily-chat__header-title">{children}</div>
      {action}
    </header>
  );
}

function effortFor(model: DailyChatModelOption | undefined, preferred: ReasoningEffort): ReasoningEffort {
  return model?.capabilities.supportsEffort && model.capabilities.supportedEfforts.includes(preferred)
    ? preferred
    : "auto";
}

function bindingWithEffort(model: DailyChatModelOption, effort: ReasoningEffort): DailyChatTargetBinding {
  return model.binding.kind === "cli"
    ? { ...model.binding, effort: model.capabilities.supportsEffort ? effort : undefined }
    : model.binding;
}

function unavailableModel(binding: DailyChatTargetBinding, effort: ReasoningEffort): DailyChatModelOption {
  const driver = binding.kind === "cli" ? binding.provider : "api";
  const native = isNativeDailyChatDriver(driver);
  const provider = terminalAgentLabel(binding.provider) ?? binding.provider;
  const model = binding.model ?? "";
  const supportsEffort = native || effort !== "auto";
  const id = JSON.stringify(
    binding.kind === "cli"
      ? [binding.provider, binding.accountId, model]
      : [binding.kind, binding.provider, binding.endpointFingerprint, model],
  );
  return {
    id,
    driver,
    provider: binding.provider,
    providerLabel: provider,
    providerLabelEn: provider,
    model,
    label: model || provider,
    binding,
    status: "unavailable",
    capabilities: {
      supportsEffort,
      supportedEfforts: supportsEffort ? [effort] : [],
      supportsImages: native || driver === "api",
      supportsTools: native,
      resumeMode: native ? "native" : "local-jsonl",
    },
  };
}

function readImage(file: File, fallbackName: string, errorMessage: string): Promise<ChatImage> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(errorMessage));
    reader.onload = () => {
      const url = String(reader.result ?? "");
      resolve({ name: file.name || fallbackName, mimeType: file.type, data: url.slice(url.indexOf(",") + 1) });
    };
    reader.readAsDataURL(file);
  });
}

async function readClipboardFallback(): Promise<ClipboardImageData | null> {
  try {
    return (await window.moshi?.invoke<ClipboardImageData | null>(ipcChannels.clipboardReadImage)) ?? null;
  } catch {
    return null;
  }
}

function PermissionPicker({
  language,
  permission,
  disabled,
  onSelect,
}: {
  language: Language;
  permission: DailyChatPermission;
  disabled: boolean;
  onSelect(value: DailyChatPermission): void;
}): React.JSX.Element {
  const t = copy[language];
  return (
    <DailyChatPopover
      kind="permission"
      label={t.permission}
      triggerLabel={`${t.permission} · ${t.permissions[permission]}`}
      disabled={disabled}
      trigger={
        <>
          <PermissionIcon value={permission} />
          <span>{t.permissions[permission]}</span>
          <ChevronIcon size={12} open />
        </>
      }
    >
      {(close) =>
        permissions.map((value) => (
          <MenuItem
            key={value}
            checked={permission === value}
            icon={<PermissionIcon value={value} />}
            sub={t.permissionNotes[value]}
            onSelect={() => {
              onSelect(value);
              close();
            }}
          >
            {t.permissions[value]}
          </MenuItem>
        ))
      }
    </DailyChatPopover>
  );
}

interface ComposerDraft extends DailyChatDraft {
  snapshots?: readonly CapturedWindowSnapShot[];
}

function Draft({
  dailyChats,
  draftId,
  language,
  visible = true,
  takeFocus,
  sidebarToggle,
  onOpenSettings,
  onDraftSent,
  appearance,
}: DraftProps): React.JSX.Element {
  const t = copy[language];
  const { drafts, defaults, models, modelsLoading, modelsError, loadModels, createAndSend, updateDefaults } =
    dailyChats;
  const composerRef = useRef<HTMLFormElement>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [initialDraft] = useState<DailyChatDraft>(() => ({
    draftText: "",
    images: [],
    attachments: [],
    modelId: defaults.modelId,
    effort: defaults.effort,
    permission: "read-only",
    sending: false,
  }));
  const getDraft = (): ComposerDraft => drafts.get(draftId) ?? initialDraft;
  const draft = useSyncExternalStore(drafts.subscribe, getDraft);
  const [toolError, setToolError] = useState("");
  const dragDepthRef = useRef(0);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const dragging = isDraggingFiles && visible && !draft.sending;
  const resetDrag = useCallback(() => {
    dragDepthRef.current = 0;
    setIsDraggingFiles(false);
  }, []);
  const onItemsChange = useCallback<NonNullable<UseComposerAttachmentsOptions["onItemsChange"]>>(
    (updater) => {
      const latest = drafts.get(draftId);
      if (!latest) return;
      const attachments = typeof updater === "function" ? updater([...latest.attachments]) : updater;
      // Staging may finish after Send was pressed. Keep the ready items even if delivery fails.
      drafts.set(draftId, {
        ...latest,
        attachments,
        error: undefined,
        clientMessageId: latest.sending ? latest.clientMessageId : undefined,
      });
    },
    [drafts, draftId],
  );
  const attachmentsCtrl = useComposerAttachments({
    hostId: coreHostId,
    disabled: draft.sending || !visible,
    language,
    items: draft.attachments,
    onItemsChange,
    externalCount: draft.images.length,
    onReadClipboardImage: readClipboardFallback,
    onError: setToolError,
  });
  const { retryAttachment } = attachmentsCtrl;
  useEffect(() => {
    // The previous composer cancelled its active jobs on unmount.
    for (const item of drafts.get(draftId)?.attachments ?? []) {
      if (item.status === "uploading") retryAttachment(item.id);
    }
  }, [draftId, drafts, retryAttachment]);
  const stripItems = useMemo<ComposerAttachment[]>(
    () => [
      ...draft.images.map(
        ({ id, file, previewUrl }): ComposerAttachment => ({
          id,
          kind: "image",
          category: "image",
          name: file.name || t.image,
          sizeBytes: file.size,
          mimeType: file.type,
          status: "ready",
          previewUrl,
        }),
      ),
      ...attachmentsCtrl.attachments,
    ],
    [draft.images, attachmentsCtrl.attachments, t.image],
  );

  useEffect(() => {
    clearFirstSendHandoff();
  }, [draftId]);

  useEffect(() => {
    if (!visible) clearFirstSendHandoff();
    if (!visible || draft.sending) resetDrag();
  }, [visible, draft.sending, resetDrag]);

  useLayoutEffect(() => {
    if (!drafts.get(draftId)) drafts.set(draftId, initialDraft);
  }, [drafts, draftId, initialDraft]);
  useEffect(() => {
    if (visible) void loadModels().catch(() => {});
  }, [loadModels, visible]);
  useLayoutEffect(() => {
    if (visible && takeFocus && !draft.sending) textarea.current?.focus();
  }, [visible, takeFocus, draft.sending]);

  const { model, matched, embeddedEffort } = resolveDailyChatModel(models ?? [], draft.modelId);
  const effort = effortFor(model, embeddedEffort ?? (matched ? draft.effort : "auto"));
  const native = model && isNativeDailyChatDriver(model.driver);
  const accountLabels = useMemo(() => dailyChatAccountLabels(models, language), [models, language]);
  const account = model && accountLabels.get(model.id);
  const hasImageAttachments =
    draft.images.length > 0 || attachmentsCtrl.attachments.some((item) => item.kind === "image");
  const imagesUnsupported = Boolean(model && hasImageAttachments && !model.capabilities.supportsImages);
  const canSend = Boolean(
    model &&
      isSelectableDailyChatModel(model) &&
      visible &&
      !draft.sending &&
      !imagesUnsupported &&
      (draft.draftText.trim() || stripItems.length || attachmentsCtrl.hasPendingTasks() || draft.snapshots?.length),
  );
  const update = (changes: Partial<ComposerDraft>): void => {
    const latest = getDraft();
    if (!latest.sending) drafts.set(draftId, { ...latest, clientMessageId: undefined, error: undefined, ...changes });
  };
  const attach = (files: File[]): void => {
    if (getDraft().sending || !visible) return;
    setToolError("");
    if (files.some((file) => getPathForDroppedFile(file))) {
      void attachmentsCtrl.addDroppedFiles(files).catch((reason) => setToolError(dailyChatError(reason)));
      return;
    }
    const { images } = getDraft();
    const fitting = files.filter((file) => file.size <= MAX_IMAGE_BYTES);
    const room = Math.max(0, MAX_ATTACHED_IMAGES - images.length - attachmentsCtrl.attachments.length);
    setToolError(fitting.length > room ? t.imageLimit : fitting.length < files.length ? t.imageLarge : "");
    const added = fitting
      .slice(0, room)
      .map((file) => ({ id: crypto.randomUUID(), file, previewUrl: URL.createObjectURL?.(file) }));
    if (added.length) update({ images: [...images, ...added] });
    textarea.current?.focus({ preventScroll: true });
  };
  const selectModel = (selected: DailyChatModelOption, preferred: ReasoningEffort): void => {
    const next = { modelId: selected.id, effort: effortFor(selected, preferred) };
    update(next);
    updateDefaults(next);
  };

  const send = async (): Promise<void> => {
    if (
      !model ||
      !isSelectableDailyChatModel(model) ||
      !visible ||
      imagesUnsupported ||
      (!canSend && !attachmentsCtrl.hasPendingTasks())
    )
      return;
    const current = getDraft();
    if (current.sending) return;
    const clientMessageId = current.clientMessageId ?? crypto.randomUUID();
    const binding = bindingWithEffort(model, effort);
    setToolError("");
    drafts.set(draftId, { ...current, sending: true, error: undefined, clientMessageId });
    let result: DailyChatCreateAndSendResponse;
    try {
      let outgoing: Awaited<ReturnType<typeof buildOutgoingAttachments>> = { images: [], attachments: [] };
      if (attachmentsCtrl.attachments.length || attachmentsCtrl.hasPendingTasks() || attachmentsCtrl.hasUploading) {
        const uploadCheck = await attachmentsCtrl.waitForPendingUploads();
        if (!uploadCheck.ok || uploadCheck.items.some((item) => item.status !== "ready")) {
          throw new Error(uploadCheck.error || t.attachmentFailed);
        }
        if (!model.capabilities.supportsImages && uploadCheck.items.some((item) => item.kind === "image")) {
          throw new Error(t.imagesUnsupported);
        }
        outgoing = await buildOutgoingAttachments(uploadCheck.items);
      }
      const images = await Promise.all([
        ...current.images.map(async ({ file }) =>
          fitStructuredChatImage(await readImage(file, t.image, t.imageFailed)),
        ),
        ...outgoing.images.map((image) => fitStructuredChatImage(image)),
      ]);
      const snapshots = current.snapshots?.map((snapshot) => formatSnapShotForPrompt(snapshot)) ?? [];
      const text = [current.draftText, ...snapshots].filter(Boolean).join("\n\n");
      if (!text.trim() && !images.length && !outgoing.attachments.length) throw new Error(t.attachmentFailed);
      result = await createAndSend({
        draftId,
        clientMessageId,
        binding,
        text,
        ...(native ? { permission: current.permission } : {}),
        ...(images.length ? { images } : {}),
        ...(outgoing.attachments.length ? { attachments: outgoing.attachments } : {}),
      });
    } catch (reason) {
      clearFirstSendHandoff();
      drafts.set(draftId, { ...getDraft(), sending: false, clientMessageId, error: dailyChatError(reason) });
      return;
    }
    if (visibleRef.current && composerRef.current?.isConnected) {
      captureFirstSendHandoff(result.chat.id, composerRef.current);
    } else {
      clearFirstSendHandoff();
    }
    drafts.set(draftId);
    onDraftSent(draftId, result);
  };

  return (
    <section className="daily-chat" hidden={!visible} style={chatWidthStyle(appearance)}>
      <Header sidebarToggle={sidebarToggle}>
        <h1>{t.newChat}</h1>
      </Header>
      <div className="new-session__page daily-chat-draft">
        <div className="daily-chat-draft__content">
          <h2 className="new-session__heading">{t.welcome}</h2>
          <form
            ref={composerRef}
            className="new-session__composer daily-chat-draft__composer"
            data-drop={dragging ? "true" : undefined}
            onDragEnter={(event) => {
              if (!isNativeOsFileDrag(event.dataTransfer)) return;
              event.preventDefault();
              event.stopPropagation();
              if (draft.sending || !visible) return;
              dragDepthRef.current++;
              setIsDraggingFiles(true);
            }}
            onDragOver={(event) => {
              if (!isNativeOsFileDrag(event.dataTransfer)) return;
              event.preventDefault();
              event.stopPropagation();
              event.dataTransfer.dropEffect = draft.sending || !visible ? "none" : "copy";
              if (!draft.sending && visible && !dragDepthRef.current) {
                dragDepthRef.current = 1;
                setIsDraggingFiles(true);
              }
            }}
            onDragLeave={(event) => {
              if (!dragDepthRef.current) return;
              event.preventDefault();
              event.stopPropagation();
              const related = event.relatedTarget;
              if (
                --dragDepthRef.current === 0 ||
                !related ||
                (related instanceof Node && !event.currentTarget.contains(related))
              )
                resetDrag();
            }}
            onDrop={(event) => {
              if (!isNativeOsFileDrag(event.dataTransfer)) return;
              event.preventDefault();
              event.stopPropagation();
              resetDrag();
              if (draft.sending || !visible) return;
              setToolError("");
              void attachmentsCtrl
                .addDroppedFiles(Array.from(event.dataTransfer.files))
                .catch((reason) => setToolError(dailyChatError(reason)));
            }}
            onSubmit={(event) => {
              event.preventDefault();
              void send();
            }}
          >
            <AttachmentDropOverlay active={dragging} language={language} isRemoteHost={false} />
            {draft.snapshots?.length ? (
              <div className="chat-composer__snapshots">
                {draft.snapshots.map((snapshot) => (
                  <SnapShotCaptureChip
                    key={snapshot.id}
                    snapshot={snapshot}
                    language={language}
                    compact
                    onRemove={
                      draft.sending
                        ? undefined
                        : (id) => update({ snapshots: draft.snapshots?.filter((item) => item.id !== id) })
                    }
                  />
                ))}
              </div>
            ) : null}
            {stripItems.length ? (
              <AttachmentStrip
                items={stripItems}
                language={language}
                visible={visible}
                disabled={draft.sending || !visible}
                maxItems={MAX_ATTACHED_IMAGES}
                getLocalFile={attachmentsCtrl.getLocalFile}
                onRemove={(id) => {
                  setToolError("");
                  if (draft.images.some((item) => item.id === id))
                    update({ images: draft.images.filter((item) => item.id !== id) });
                  else attachmentsCtrl.removeAttachment(id);
                }}
                onCancel={attachmentsCtrl.cancelAttachment}
                onRetry={retryAttachment}
              />
            ) : null}
            <textarea
              ref={textarea}
              data-chat="composer"
              aria-label={t.message}
              placeholder={model ? t.firstMessage(dailyChatModelLabel(model, language)) : t.message}
              rows={3}
              value={draft.draftText}
              disabled={draft.sending}
              spellCheck={appearance?.composerSpellcheck ?? true}
              onChange={(event) => update({ draftText: event.target.value })}
              onPaste={(event) => {
                const files = Array.from(event.clipboardData?.files ?? []);
                const hasNativePath = files.some((file) => getPathForDroppedFile(file));
                const supportedImages = files.filter((file) => IMAGE_TYPES.test(file.type));
                if (!hasNativePath && supportedImages.length > 0 && supportedImages.length === files.length) {
                  event.preventDefault();
                  attach(supportedImages);
                  return;
                }
                setToolError("");
                attachmentsCtrl.pasteFromClipboard(event.clipboardData, () => event.preventDefault());
              }}
              onKeyDown={(event) => {
                if (isImeComposing(event)) return;
                if (event.key !== "Enter" || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return;
                event.preventDefault();
                void send();
              }}
            />
            <div className="new-session__composer-bar daily-chat-draft__toolbar">
              <ComposerTools
                language={language}
                disabled={draft.sending || !visible}
                onAttach={attach}
                onPickFiles={() => {
                  setToolError("");
                  return attachmentsCtrl.pickFiles();
                }}
                onPickFolders={() => {
                  setToolError("");
                  return attachmentsCtrl.pickFolders();
                }}
                onCaptured={(snapshot) => {
                  if (!drafts.get(draftId)) return;
                  const snapshots = getDraft().snapshots ?? [];
                  if (!snapshots.some((item) => item.id === snapshot.id))
                    update({ snapshots: [...snapshots, snapshot] });
                  textarea.current?.focus({ preventScroll: true });
                }}
                onTranscript={(spoken) => {
                  const text = getDraft().draftText;
                  update({ draftText: text.trim() ? `${text.trimEnd()} ${spoken}` : spoken });
                  textarea.current?.focus({ preventScroll: true });
                }}
                onError={setToolError}
              />
              <DailyChatModelPicker
                language={language}
                models={models}
                accountLabels={accountLabels}
                selected={model}
                effort={effort}
                loading={modelsLoading}
                error={modelsError}
                disabled={draft.sending || !visible}
                onOpenSettings={onOpenSettings}
                onRefresh={() => {
                  void loadModels(true).catch(() => {});
                }}
                onSelect={(selected) => selectModel(selected, effort)}
                onEffort={(next) => {
                  if (model) selectModel(model, next);
                }}
              />
              <button
                type="submit"
                data-chat="send"
                className="new-session__send"
                disabled={!canSend}
                aria-label={t.send}
                title={t.sendTitle}
                aria-busy={draft.sending}
              >
                {draft.sending ? <span className="new-session__spinner" aria-hidden="true" /> : <SendIcon />}
              </button>
              <span className="daily-chat-draft__send-status" role="status">
                {draft.sending ? t.sending : ""}
              </span>
            </div>
            {draft.error || toolError || imagesUnsupported ? (
              <p className="daily-chat__error" role="alert">
                {draft.error || toolError || t.imagesUnsupported}
              </p>
            ) : null}
            <ComposerIdleScene
              eligible={
                visible &&
                !draft.sending &&
                !draft.draftText.trim() &&
                stripItems.length === 0 &&
                !attachmentsCtrl.hasPendingTasks() &&
                !draft.snapshots?.length &&
                !dragging
              }
            />
          </form>
          <div className="new-session__options daily-chat-draft__options">
            {native ? (
              <PermissionPicker
                language={language}
                permission={draft.permission}
                disabled={draft.sending || !visible}
                onSelect={(permission) => update({ permission })}
              />
            ) : null}
            {account ? (
              <span className="daily-chat-draft__meta" title={account}>
                <span>{account}</span>
              </span>
            ) : null}
            {model?.binding.kind === "api" ? (
              <span className="daily-chat-draft__meta" title={model.binding.endpointHost}>
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M7 18a4 4 0 1 1 .8-7.9A5.5 5.5 0 0 1 18.5 12a3 3 0 0 1-.5 6Z" />
                </svg>
                <span>
                  {t.apiChat} · {model.binding.endpointHost}
                </span>
              </span>
            ) : null}
            <small className="daily-chat-draft__shortcut">{t.newline}</small>
          </div>
        </div>
      </div>
    </section>
  );
}

function Conversation({
  dailyChats,
  summary,
  language,
  visible = true,
  takeFocus,
  appearance,
  revealPromptRequest,
  onPromptRevealed,
  onSideAsk,
  sidebarToggle,
  hosts = [],
  projects = [],
  onPromote,
  onOpenTarget,
  onOpenSettings,
}: ConversationProps): React.JSX.Element {
  const t = copy[language];
  const {
    client,
    models,
    modelsLoading,
    modelsError,
    loadModels,
    updateDefaults,
    rename,
    pin,
    delete: remove,
    promotePreview,
    promoteExecute,
  } = dailyChats;
  const bindingOverride = useRef<DailyChatTargetBinding>(undefined);
  const [selectedBinding, setSelectedBinding] = useState<DailyChatTargetBinding>();
  const permissionOverride = useRef<DailyChatPermission>(undefined);
  const [selectedPermission, setSelectedPermission] = useState<DailyChatPermission>();
  const feed = useMemo(
    () =>
      createDailyChatFeed(
        summary.id,
        {
          ...client,
          send: (request) => {
            const permission = permissionOverride.current;
            return client.send(permission ? { ...request, permission } : request);
          },
        },
        () => bindingOverride.current,
      ),
    [summary.id, client],
  );
  const draft = useMemo(() => chatDraft(feed), [feed]);
  const sending = useSyncExternalStore(draft.subscribe, () => draft.getSnapshot().sending);
  const [renaming, setRenaming] = useState(false);
  const [promoteOpen, setPromoteOpen] = useState(false);
  const [working, setWorking] = useState(false);
  const [dismissible, setDismissible] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const [error, setError] = useState("");
  const title = useRef<HTMLButtonElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const consumedForChatRef = useRef<{ chatId: string; handoff: FirstSendHandoff | null } | null>(null);
  const handoffAnimationRef = useRef<Animation | null>(null);
  const [handoffPending, setHandoffPending] = useState<boolean>(
    () => visible && isValidFirstSendHandoff(pendingFirstSendHandoff, summary.id),
  );

  useLayoutEffect(() => {
    if (consumedForChatRef.current?.chatId !== summary.id) {
      const handoff = visibleRef.current ? consumeFirstSendHandoff(summary.id) : (clearFirstSendHandoff(), null);
      consumedForChatRef.current = { chatId: summary.id, handoff };
    }
    const handoff = consumedForChatRef.current.handoff;
    if (!visibleRef.current || !handoff || !handoffMotionAllowed()) {
      setHandoffPending(false);
      return;
    }
    setHandoffPending(true);
    const composer = sectionRef.current?.querySelector<HTMLElement>(".chat-composer");
    let animation: Animation | null = null;
    if (composer) {
      const nextRect = composer.getBoundingClientRect();
      const deltaY = handoff.fromBottom - nextRect.bottom;
      if (Math.abs(deltaY) > FIRST_SEND_HANDOFF_MIN_DELTA_PX && typeof composer.animate === "function") {
        animation = composer.animate([{ transform: `translateY(${deltaY}px)` }, { transform: "translateY(0)" }], {
          duration: FIRST_SEND_HANDOFF_DURATION_MS,
          easing: FIRST_SEND_HANDOFF_EASING,
        });
        handoffAnimationRef.current = animation;
      }
    }
    return () => {
      animation?.cancel?.();
      if (handoffAnimationRef.current === animation) handoffAnimationRef.current = null;
    };
  }, [summary.id]);

  useEffect(() => {
    if (!visible) {
      handoffAnimationRef.current?.cancel?.();
      handoffAnimationRef.current = null;
      setHandoffPending(false);
    }
  }, [visible]);

  useEffect(() => {
    if (!handoffPending) return;
    if (error || !visible) {
      setHandoffPending(false);
      return;
    }
    const timer = window.setTimeout(() => setHandoffPending(false), FIRST_SEND_HANDOFF_PENDING_MS);
    return () => window.clearTimeout(timer);
  }, [handoffPending, error, visible]);

  useEffect(() => {
    if (visible) void loadModels().catch(() => {});
  }, [loadModels, visible]);
  useEffect(() => {
    if (!visible) {
      setPromoteOpen(false);
      setRenaming(false);
      return;
    }
    return feed.subscribe((snapshot) => {
      setWorking(snapshot.status === "working");
      setDismissible(Boolean(snapshot.recovery && !snapshot.recovery.continueAt));
      if (
        snapshot.events.length > 0 ||
        snapshot.status === "unavailable" ||
        snapshot.status === "stopped" ||
        Boolean(snapshot.reason)
      ) {
        setHandoffPending(false);
      }
    });
  }, [feed, visible]);

  const binding = selectedBinding ?? summary.binding;
  const savedEffort = binding.kind === "cli" ? (binding.effort ?? "auto") : "auto";
  const selection = resolveDailyChatModel(models ?? [], binding);
  const model = selection.model ?? unavailableModel(binding, savedEffort);
  const preferred = selection.model && !selection.matched ? "auto" : savedEffort;
  const effort = effortFor(model, selection.embeddedEffort ?? preferred);
  const native = isNativeDailyChatDriver(model.driver);
  const controlsDisabled = sending || working || summary.status === "working" || !visible;
  useLayoutEffect(() => {
    setSelectedPermission(undefined);
  }, [summary.permission]);
  useLayoutEffect(() => {
    permissionOverride.current = native ? selectedPermission : undefined;
  }, [native, selectedPermission]);
  const accountLabels = useMemo(() => dailyChatAccountLabels(models, language), [models, language]);
  const selectModel = (selected: DailyChatModelOption, preferred: ReasoningEffort): void => {
    const effort = effortFor(selected, preferred);
    const next = bindingWithEffort(selected, effort);
    bindingOverride.current = next;
    setSelectedBinding(next);
    if (!isNativeDailyChatDriver(selected.driver)) setSelectedPermission(undefined);
    updateDefaults({ modelId: selected.id, effort });
  };
  const run = async (action: () => Promise<unknown>): Promise<void> => {
    setError("");
    try {
      await action();
    } catch (reason) {
      setError(dailyChatError(reason));
    }
  };
  const dismiss = async (): Promise<void> => {
    setDismissing(true);
    await run(async () => feed.recover?.("cancel"));
    setDismissing(false);
  };

  return (
    <section
      ref={sectionRef}
      className="daily-chat"
      data-handoff-pending={handoffPending ? "true" : undefined}
      hidden={!visible}
      style={chatWidthStyle(appearance)}
    >
      <Header
        sidebarToggle={sidebarToggle}
        action={
          visible ? (
            <ConversationMenu
              language={language}
              pinned={summary.pinned}
              onPromote={() => (onPromote ? onPromote(summary.id) : setPromoteOpen(true))}
              onRename={() => setRenaming(true)}
              onPin={() => void run(() => pin(summary.id, !summary.pinned))}
              onRemove={() => {
                void confirmAction({
                  message: t.confirmRemove(summary.title),
                  confirmLabel: t.remove,
                  danger: true,
                }).then((confirmed) => {
                  if (confirmed) void run(() => remove(summary.id));
                });
              }}
            />
          ) : null
        }
      >
        {renaming ? (
          <InlineTextEdit
            className="daily-chat__title-edit"
            label={t.rename}
            value={summary.title}
            allowUnchangedSubmit
            returnFocus={() => title.current}
            onSave={(value) => {
              setRenaming(false);
              void run(() => rename(summary.id, value.slice(0, DAILY_CHAT_MAX_TITLE_CHARS)));
            }}
            onCancel={() => setRenaming(false)}
          />
        ) : (
          <h1>
            <button
              ref={title}
              type="button"
              className="daily-chat__title"
              title={`${t.rename} · ${summary.title}`}
              onClick={() => setRenaming(true)}
            >
              {summary.title}
            </button>
          </h1>
        )}
      </Header>
      {error ? (
        <p className="daily-chat__error daily-chat__notice" role="alert">
          {error}
        </p>
      ) : null}
      {summary.promotedTargets?.length ? (
        <div className="daily-chat__targets">
          {summary.promotedTargets.map((target) => (
            <span
              key={JSON.stringify([target.kind, target.hostId, target.targetId])}
              className="daily-chat__badge"
              title={target.cwd}
            >
              {t.promoted} {target.label || target.cwd}
              {onOpenTarget ? (
                <>
                  {" "}
                  ·{" "}
                  <button type="button" onClick={() => onOpenTarget(target)}>
                    {t.view}
                  </button>
                </>
              ) : null}
            </span>
          ))}
        </div>
      ) : null}
      <ChatView
        key={feed.draftKey}
        feed={feed}
        hostId={coreHostId}
        isRemoteHost={false}
        language={language}
        visible={visible}
        takeFocus={takeFocus}
        appearance={appearance}
        revealPromptRequest={revealPromptRequest}
        onPromptRevealed={onPromptRevealed}
        onSideAsk={onSideAsk}
        composerControls={
          <>
            {native ? (
              <PermissionPicker
                language={language}
                permission={selectedPermission ?? summary.permission ?? "read-only"}
                disabled={controlsDisabled}
                onSelect={setSelectedPermission}
              />
            ) : null}
            <DailyChatModelPicker
              language={language}
              models={models}
              accountLabels={accountLabels}
              selected={model}
              effort={effort}
              loading={modelsLoading}
              error={modelsError}
              disabled={controlsDisabled}
              onOpenSettings={onOpenSettings}
              onRefresh={() => {
                void loadModels(true).catch(() => {});
              }}
              onSelect={(selected) => selectModel(selected, effort)}
              onEffort={(next) => selectModel(model, next)}
            />
          </>
        }
      />
      {dismissible ? (
        <div className="daily-chat__recovery">
          <button
            type="button"
            className="daily-chat-button"
            disabled={dismissing}
            onClick={() => {
              void dismiss();
            }}
          >
            {t.dismiss}
          </button>
        </div>
      ) : null}
      {visible && promoteOpen ? (
        <PromoteDailyChatDialog
          chatId={summary.id}
          language={language}
          hosts={hosts}
          projects={projects}
          onPreview={promotePreview}
          onExecute={promoteExecute}
          onPromoted={(target) => onOpenTarget?.(target)}
          onClose={() => setPromoteOpen(false)}
        />
      ) : null}
    </section>
  );
}

function ConversationMenu({
  language,
  pinned,
  onPromote,
  onRename,
  onPin,
  onRemove,
}: {
  language: Language;
  pinned: boolean;
  onPromote(): void;
  onRename(): void;
  onPin(): void;
  onRemove(): void;
}): React.JSX.Element {
  const t = copy[language];
  const id = useId();
  const opener = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  useLayoutEffect(() => {
    if (!open || !opener.current || !menu.current) return;
    const anchor = opener.current.getBoundingClientRect();
    const { width, height } = menu.current.getBoundingClientRect();
    menu.current.style.left = `${Math.max(8, Math.min(anchor.right, window.innerWidth - 8) - width)}px`;
    menu.current.style.top = `${Math.max(8, Math.min(anchor.bottom + 4, window.innerHeight - height - 8))}px`;
    menu.current.querySelector("button")?.focus({ preventScroll: true });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: Event): void => {
      if (event.type === "scroll" && event.target instanceof HTMLElement && event.target.dataset.eloAutoPin === "true")
        return;
      if (
        event.target instanceof Node &&
        (menu.current?.contains(event.target) || opener.current?.contains(event.target))
      )
        return;
      setOpen(false);
    };
    const resize = (): void => setOpen(false);
    document.addEventListener("pointerdown", outside);
    window.addEventListener("scroll", outside, true);
    window.addEventListener("resize", resize);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("scroll", outside, true);
      window.removeEventListener("resize", resize);
    };
  }, [open]);

  const close = (): void => {
    setOpen(false);
    opener.current?.focus({ preventScroll: true });
  };

  return (
    <>
      <button
        type="button"
        className="workspace__titlebar-button daily-chat__more"
        ref={opener}
        aria-label={t.actions}
        title={t.actions}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
      >
        <MoreIcon size={16} />
      </button>
      {open
        ? createPortal(
            <div
              id={id}
              className="daily-chat-menu"
              role="menu"
              aria-label={t.actions}
              ref={menu}
              style={dailyChatOverlaySkin(opener.current)}
              onKeyDown={(event) => {
                if (isImeComposing(event)) return;
                if (event.key === "Escape" || event.key === "Tab") {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                  }
                  close();
                } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  const items = [...event.currentTarget.querySelectorAll("button")];
                  const index = items.indexOf(document.activeElement as HTMLButtonElement);
                  const step = event.key === "ArrowDown" ? 1 : -1;
                  items[(index + step + items.length) % items.length]?.focus();
                }
              }}
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  close();
                  onPromote();
                }}
              >
                {t.promote}
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  close();
                  onRename();
                }}
              >
                {t.rename}
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  close();
                  onPin();
                }}
              >
                {pinned ? t.unpin : t.pin}
              </button>
              <button
                type="button"
                role="menuitem"
                className="daily-chat-menu__danger"
                onClick={() => {
                  close();
                  onRemove();
                }}
              >
                {t.remove}
              </button>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
