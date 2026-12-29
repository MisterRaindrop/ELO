import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { terminalAgentLabel } from "../../../shared/agent-catalog";
import type { ReasoningEffort } from "../../../shared/bot-contracts";
import type { Language, SidebarProjectDirectory } from "../../../shared/contracts";
import {
  DAILY_CHAT_MAX_TITLE_CHARS, isNativeDailyChatDriver, type DailyChatCreateAndSendResponse, type DailyChatModelOption,
  type DailyChatPermission, type DailyChatPromotedTarget, type DailyChatSummary, type DailyChatTargetBinding,
} from "../../../shared/daily-chat";
import { MAX_ATTACHED_IMAGES } from "../../../shared/image-limits";
import { formatSnapShotForPrompt, type CapturedWindowSnapShot } from "../../../shared/window-snapshots";
import { ChatView, ComposerTools, type ChatViewProps } from "../chat/ChatView";
import { ComposerIdleScene } from "../composer-idle-scene";
import { SnapShotCaptureChip } from "../chat/SnapShotCaptureChip";
import { chatDraft } from "../chat/chat-draft";
import type { ChatImage } from "../chat/chat-feed";
import { fitStructuredChatImage } from "../chat/structured-chat-feed";
import type { SettingsPage } from "../forms/settings-catalog";
import { InlineTextEdit } from "../InlineTextEdit";
import { MenuItem, PermissionIcon } from "../session/new-session-menu";
import { ChevronIcon, CloseIcon, MoreIcon } from "../shell/icons";
import { createDailyChatFeed } from "./daily-chat-feed";
import { dailyChatAccountLabels, dailyChatModelLabel, DailyChatModelPicker, DailyChatPopover, isSelectableDailyChatModel } from "./DailyChatModelPicker";
import { PromoteDailyChatDialog, type DailyChatPromoteHost } from "./PromoteDailyChatDialog";
import { dailyChatError, dailyChatOverlaySkin, type DailyChatDraft, type DailyChats } from "./use-daily-chats";
import "./daily-chat.css";

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const IMAGE_TYPES = /^image\/(?:png|jpeg|gif|webp)$/u;

const copy = {
  "zh-CN": {
    newChat: "新聊天", welcome: "今天想聊些什么？", message: "输入消息", rename: "重命名",
    firstMessage: (target: string) => `说说想聊什么，会作为第一条消息发给 ${target}`,
    promote: "转入项目工作区…", promoted: "已转入", view: "查看",
    actions: "更多操作", pin: "置顶", unpin: "取消置顶", remove: "删除",
    confirmRemove: (title: string) => `删除「${title}」？这会删除 ELO 内的聊天记录和临时目录。Agent 的原生日志可能仍保留。`,
    permission: "权限", permissions: { "read-only": "只读", "approve-each": "按次审批", full: "完全访问" },
    permissionNotes: {
      "read-only": "可以读取文件，写入和执行命令受限。", "approve-each": "写入或执行命令前，逐次征求你的批准。",
      full: "不经沙箱和审批，允许直接读写文件与执行命令。",
    },
    apiChat: "API 对话", sendTitle: "发送（⏎）",
    send: "发送", sending: "发送中…", newline: "⏎ 发送 · ⇧⏎ 换行", dismiss: "忽略中断回合",
    removeImage: "移除图片", image: "图片", imageFailed: "无法读取图片", imageLarge: "每张图片最多 20 MB",
    imageLimit: `一次最多 ${MAX_ATTACHED_IMAGES} 张图片`, imagesUnsupported: "当前模型不支持图片，请移除图片或选择其他模型。",
  },
  en: {
    newChat: "New chat", welcome: "What would you like to chat about?", message: "Write a message", rename: "Rename",
    firstMessage: (target: string) => `Write a message to start chatting with ${target}`,
    promote: "Move to project workspace…", promoted: "Moved to", view: "View",
    actions: "More actions", pin: "Pin", unpin: "Unpin", remove: "Delete",
    confirmRemove: (title: string) => `Delete “${title}”? This removes the chat history and scratch directory in ELO. The Agent may retain its own logs.`,
    permission: "Permissions", permissions: { "read-only": "Read only", "approve-each": "Approve each time", full: "Full access" },
    permissionNotes: {
      "read-only": "Read files with edits and commands restricted.", "approve-each": "Ask before each edit or command.",
      full: "Run commands and edit files directly without prompts or sandbox.",
    },
    apiChat: "API chat", sendTitle: "Send (⏎)",
    send: "Send", sending: "Sending…", newline: "⏎ send · ⇧⏎ new line", dismiss: "Dismiss interrupted turn",
    removeImage: "Remove image", image: "Image", imageFailed: "Could not read the image", imageLarge: "Each image must be 20 MB or smaller",
    imageLimit: `Attach up to ${MAX_ATTACHED_IMAGES} images`, imagesUnsupported: "Choose a model that supports images or remove the attachments.",
  },
};

const permissions: DailyChatPermission[] = ["read-only", "approve-each", "full"];

function chatWidthStyle(appearance: ChatViewProps["appearance"]): CSSProperties | undefined {
  if (appearance?.width == null) return undefined;
  return { "--chat-width": `${Math.max(480, appearance.width)}px` } as CSSProperties;
}

type ViewOptions = Pick<ChatViewProps, "language" | "visible" | "takeFocus" | "appearance" | "revealPromptRequest" | "onPromptRevealed" | "onSideAsk">;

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
  return props.summary
    ? <Conversation key={props.summary.id} {...props} />
    : <Draft key={props.draftId} {...props} />;
}

function Header({ sidebarToggle, children, action }: { sidebarToggle?: ReactNode; children: ReactNode; action?: ReactNode }): React.JSX.Element {
  return (
    <header className="workspace__titlebar daily-chat__header">
      {sidebarToggle}
      <div className="daily-chat__header-title">{children}</div>
      {action}
    </header>
  );
}

function selectableDefault(models: readonly DailyChatModelOption[]): DailyChatModelOption | undefined {
  return models.find((model) => model.status === "ready" && model.isDefault)
    ?? models.find((model) => model.status === "ready")
    ?? models.find(isSelectableDailyChatModel);
}

function effortFor(model: DailyChatModelOption | undefined, preferred: ReasoningEffort): ReasoningEffort {
  return model?.capabilities.supportsEffort && model.capabilities.supportedEfforts.includes(preferred) ? preferred : "auto";
}

function bindingWithEffort(model: DailyChatModelOption, effort: ReasoningEffort): DailyChatTargetBinding {
  return model.binding.kind === "cli"
    ? { ...model.binding, effort: model.capabilities.supportsEffort ? effort : undefined }
    : model.binding;
}

function conversationModel(
  binding: DailyChatTargetBinding, effort: ReasoningEffort, models: readonly DailyChatModelOption[] = [],
): DailyChatModelOption {
  const match = models.find(({ binding: candidate }) => {
    if (candidate.provider !== binding.provider || (candidate.model ?? "") !== (binding.model ?? "")) return false;
    return binding.kind === "cli"
      ? candidate.kind === "cli" && candidate.accountId === binding.accountId
      : candidate.kind === "api" && candidate.endpointFingerprint === binding.endpointFingerprint && candidate.endpointHost === binding.endpointHost;
  });
  if (match) {
    if (effort === "auto" || match.capabilities.supportedEfforts.includes(effort)) return match;
    return {
      ...match,
      capabilities: {
        ...match.capabilities, supportsEffort: true, supportedEfforts: [...match.capabilities.supportedEfforts, effort],
      },
    };
  }

  const driver = binding.kind === "cli" ? binding.provider : "api";
  const native = isNativeDailyChatDriver(driver);
  const provider = terminalAgentLabel(binding.provider) ?? binding.provider;
  const model = binding.model ?? "";
  const supportsEffort = native || driver === "antigravity" || effort !== "auto";
  const id = JSON.stringify(binding.kind === "cli"
    ? [binding.provider, binding.accountId, model]
    : [binding.kind, binding.provider, binding.endpointFingerprint, model]);
  return {
    id, driver, provider: binding.provider, providerLabel: provider, providerLabelEn: provider,
    model, label: model || provider, binding, status: "unavailable",
    capabilities: {
      supportsEffort, supportedEfforts: supportsEffort ? [effort] : [],
      supportsImages: native || driver === "api", supportsTools: native, resumeMode: native ? "native" : "local-jsonl",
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

function DraftImage({ file, name, remove, disabled, onRemove }: {
  file: File; name: string; remove: string; disabled: boolean; onRemove(): void;
}): React.JSX.Element {
  const [url, setUrl] = useState("");
  useEffect(() => {
    const preview = URL.createObjectURL(file);
    setUrl(preview);
    return () => URL.revokeObjectURL(preview);
  }, [file]);
  return (
    <span className="daily-chat-draft__image">
      {url ? <img src={url} alt={name} /> : null}
      <button type="button" aria-label={`${remove} · ${name}`} title={remove} disabled={disabled} onClick={onRemove}><CloseIcon size={12} /></button>
    </span>
  );
}

function PermissionPicker({ language, permission, disabled, onSelect }: {
  language: Language;
  permission: DailyChatPermission;
  disabled: boolean;
  onSelect(value: DailyChatPermission): void;
}): React.JSX.Element {
  const t = copy[language];
  return (
    <DailyChatPopover kind="permission" label={t.permission}
      triggerLabel={`${t.permission} · ${t.permissions[permission]}`} disabled={disabled}
      trigger={<>
        <PermissionIcon value={permission} />
        <span>{t.permissions[permission]}</span>
        <ChevronIcon size={12} open />
      </>}>
      {(close) => permissions.map((value) => (
        <MenuItem key={value} checked={permission === value} icon={<PermissionIcon value={value} />} sub={t.permissionNotes[value]}
          onSelect={() => { onSelect(value); close(); }}>
          {t.permissions[value]}
        </MenuItem>
      ))}
    </DailyChatPopover>
  );
}

interface ComposerDraft extends DailyChatDraft {
  snapshots?: readonly CapturedWindowSnapShot[];
}

function Draft({
  dailyChats, draftId, language, visible = true, takeFocus, sidebarToggle, onOpenSettings, onDraftSent, appearance,
}: DraftProps): React.JSX.Element {
  const t = copy[language];
  const { drafts, defaults, models, modelsLoading, modelsError, loadModels, createAndSend, updateDefaults } = dailyChats;
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [initialDraft] = useState<DailyChatDraft>(() => ({
    draftText: "", images: [], modelId: defaults.modelId, effort: defaults.effort, permission: "read-only", sending: false,
  }));
  const getDraft = (): ComposerDraft => drafts.get(draftId) ?? initialDraft;
  const draft = useSyncExternalStore(drafts.subscribe, getDraft);
  const [toolError, setToolError] = useState("");

  useLayoutEffect(() => {
    if (!drafts.get(draftId)) drafts.set(draftId, initialDraft);
  }, [drafts, draftId, initialDraft]);
  useEffect(() => {
    if (visible) void loadModels().catch(() => {});
  }, [loadModels, visible]);
  useLayoutEffect(() => {
    if (visible && takeFocus && !draft.sending) textarea.current?.focus();
  }, [visible, takeFocus, draft.sending]);

  const model = models?.find((option) => option.id === draft.modelId) ?? selectableDefault(models ?? []);
  const effort = effortFor(model, draft.modelId === model?.id ? draft.effort : "auto");
  const native = model && isNativeDailyChatDriver(model.driver);
  const accountLabels = useMemo(() => dailyChatAccountLabels(models, language), [models, language]);
  const account = model && accountLabels.get(model.id);
  const imagesUnsupported = Boolean(model && draft.images.length && !model.capabilities.supportsImages);
  const canSend = Boolean(model && isSelectableDailyChatModel(model) && !draft.sending && !imagesUnsupported
    && (draft.draftText.trim() || draft.images.length || draft.snapshots?.length));
  const update = (changes: Partial<ComposerDraft>): void => {
    const latest = getDraft();
    if (!latest.sending) drafts.set(draftId, { ...latest, clientMessageId: undefined, error: undefined, ...changes });
  };
  const attach = (files: File[]): void => {
    const { images } = getDraft();
    const fitting = files.filter((file) => file.size <= MAX_IMAGE_BYTES);
    const room = MAX_ATTACHED_IMAGES - images.length;
    setToolError(fitting.length > room ? t.imageLimit : fitting.length < files.length ? t.imageLarge : "");
    const added = fitting.slice(0, room).map((file) => ({ id: crypto.randomUUID(), file }));
    if (added.length) update({ images: [...images, ...added] });
    textarea.current?.focus({ preventScroll: true });
  };
  const selectModel = (selected: DailyChatModelOption, preferred: ReasoningEffort): void => {
    const next = { modelId: selected.id, effort: effortFor(selected, preferred) };
    update(next);
    updateDefaults(next);
  };

  const send = async (): Promise<void> => {
    if (!canSend || !model) return;
    const current = getDraft();
    if (current.sending) return;
    const clientMessageId = current.clientMessageId ?? crypto.randomUUID();
    const binding = bindingWithEffort(model, effort);
    setToolError("");
    drafts.set(draftId, { ...current, sending: true, error: undefined, clientMessageId });
    let result: DailyChatCreateAndSendResponse;
    try {
      const images = await Promise.all(current.images.map(async ({ file }) => (
        fitStructuredChatImage(await readImage(file, t.image, t.imageFailed))
      )));
      const snapshots = current.snapshots?.map((snapshot) => formatSnapShotForPrompt(snapshot)) ?? [];
      result = await createAndSend({
        draftId, clientMessageId, binding, text: [current.draftText, ...snapshots].filter(Boolean).join("\n\n"),
        ...(native ? { permission: current.permission } : {}),
        ...(images.length ? { images } : {}),
      });
    } catch (reason) {
      drafts.set(draftId, { ...current, sending: false, clientMessageId, error: dailyChatError(reason) });
      return;
    }
    drafts.set(draftId);
    onDraftSent(draftId, result);
  };

  return (
    <section className="daily-chat" hidden={!visible} style={chatWidthStyle(appearance)}>
      <Header sidebarToggle={sidebarToggle}><h1>{t.newChat}</h1></Header>
      <div className="new-session__page daily-chat-draft">
        <div className="daily-chat-draft__content">
          <h2 className="new-session__heading">{t.welcome}</h2>
          <form className="new-session__composer daily-chat-draft__composer" onSubmit={(event) => { event.preventDefault(); void send(); }}>
            {draft.snapshots?.length ? (
              <div className="chat-composer__snapshots">
                {draft.snapshots.map((snapshot) => (
                  <SnapShotCaptureChip key={snapshot.id} snapshot={snapshot} language={language} compact
                    onRemove={draft.sending ? undefined : (id) => update({ snapshots: draft.snapshots?.filter((item) => item.id !== id) })} />
                ))}
              </div>
            ) : null}
            {draft.images.length ? (
              <div className="daily-chat-draft__images">
                {draft.images.map(({ id, file }) => (
                  <DraftImage key={id} file={file} name={file.name || t.image} remove={t.removeImage} disabled={draft.sending}
                    onRemove={() => { setToolError(""); update({ images: draft.images.filter((image) => image.id !== id) }); }} />
                ))}
              </div>
            ) : null}
            <textarea ref={textarea} aria-label={t.message} placeholder={model ? t.firstMessage(dailyChatModelLabel(model, language)) : t.message}
              rows={3} value={draft.draftText}
              disabled={draft.sending} spellCheck={appearance?.composerSpellcheck ?? true}
              onChange={(event) => update({ draftText: event.target.value })}
              onPaste={(event) => {
                const files = Array.from(event.clipboardData.files).filter((file) => IMAGE_TYPES.test(file.type));
                if (!files.length) return;
                event.preventDefault();
                attach(files);
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey || event.nativeEvent.isComposing) return;
                event.preventDefault();
                void send();
              }} />
            <div className="new-session__composer-bar daily-chat-draft__toolbar">
              <ComposerTools language={language} disabled={draft.sending || !visible} onAttach={attach}
                onCaptured={(snapshot) => {
                  if (!drafts.get(draftId)) return;
                  const snapshots = getDraft().snapshots ?? [];
                  if (!snapshots.some((item) => item.id === snapshot.id)) update({ snapshots: [...snapshots, snapshot] });
                  textarea.current?.focus({ preventScroll: true });
                }}
                onTranscript={(spoken) => {
                  const text = getDraft().draftText;
                  update({ draftText: text.trim() ? `${text.trimEnd()} ${spoken}` : spoken });
                  textarea.current?.focus({ preventScroll: true });
                }}
                onError={setToolError} />
              <DailyChatModelPicker language={language} models={models} accountLabels={accountLabels} selected={model}
                effort={effort} loading={modelsLoading} error={modelsError}
                disabled={draft.sending || !visible} onOpenSettings={onOpenSettings} onRefresh={() => { void loadModels(true).catch(() => {}); }}
                onSelect={(selected) => selectModel(selected, effort)}
                onEffort={(next) => { if (model) selectModel(model, next); }} />
              <button type="submit" className="new-session__send" disabled={!canSend}
                aria-label={t.send} title={t.sendTitle} aria-busy={draft.sending}>
                {draft.sending ? <span className="new-session__spinner" aria-hidden="true" /> : (
                  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
                    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7" /></svg>
                )}
              </button>
              <span className="daily-chat-draft__send-status" role="status">{draft.sending ? t.sending : ""}</span>
            </div>
            {draft.error || toolError || imagesUnsupported ? (
              <p className="daily-chat__error" role="alert">{draft.error || toolError || t.imagesUnsupported}</p>
            ) : null}
            <ComposerIdleScene
              eligible={
                visible
                && !draft.sending
                && !draft.draftText.trim()
                && draft.images.length === 0
                && !(draft.snapshots?.length)
              }
            />
          </form>
          <div className="new-session__options daily-chat-draft__options">
            {native ? (
              <PermissionPicker language={language} permission={draft.permission} disabled={draft.sending || !visible}
                onSelect={(permission) => update({ permission })} />
            ) : null}
            {account ? <span className="daily-chat-draft__meta" title={account}><span>{account}</span></span> : null}
            {model?.binding.kind === "api" ? (
              <span className="daily-chat-draft__meta" title={model.binding.endpointHost}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
                  strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M7 18a4 4 0 1 1 .8-7.9A5.5 5.5 0 0 1 18.5 12a3 3 0 0 1-.5 6Z" /></svg>
                <span>{t.apiChat} · {model.binding.endpointHost}</span>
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
  dailyChats, summary, language, visible = true, takeFocus, appearance, revealPromptRequest, onPromptRevealed, onSideAsk,
  sidebarToggle, hosts = [], projects = [], onPromote, onOpenTarget, onOpenSettings,
}: ConversationProps): React.JSX.Element {
  const t = copy[language];
  const {
    client, models, modelsLoading, modelsError, loadModels, updateDefaults, rename, pin, delete: remove,
    promotePreview, promoteExecute,
  } = dailyChats;
  const bindingOverride = useRef<DailyChatTargetBinding>(undefined);
  const [selectedBinding, setSelectedBinding] = useState<DailyChatTargetBinding>();
  const permissionOverride = useRef<DailyChatPermission>(undefined);
  const [selectedPermission, setSelectedPermission] = useState<DailyChatPermission>();
  const feed = useMemo(() => createDailyChatFeed(summary.id, {
    ...client,
    send: (request) => {
      const permission = permissionOverride.current;
      return client.send(permission ? { ...request, permission } : request);
    },
  }, () => bindingOverride.current), [summary.id, client]);
  const draft = useMemo(() => chatDraft(feed), [feed]);
  const sending = useSyncExternalStore(draft.subscribe, () => draft.getSnapshot().sending);
  const [renaming, setRenaming] = useState(false);
  const [promoteOpen, setPromoteOpen] = useState(false);
  const [working, setWorking] = useState(false);
  const [dismissible, setDismissible] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const [error, setError] = useState("");
  const title = useRef<HTMLButtonElement>(null);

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
    });
  }, [feed, visible]);

  const binding = selectedBinding ?? summary.binding;
  const effort = binding.kind === "cli" ? binding.effort ?? "auto" : "auto";
  const model = conversationModel(binding, effort, models);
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
    try { await action(); } catch (reason) { setError(dailyChatError(reason)); }
  };
  const dismiss = async (): Promise<void> => {
    setDismissing(true);
    await run(async () => feed.recover?.("cancel"));
    setDismissing(false);
  };

  return (
    <section className="daily-chat" hidden={!visible} style={chatWidthStyle(appearance)}>
      <Header sidebarToggle={sidebarToggle} action={visible ? (
        <ConversationMenu language={language} pinned={summary.pinned}
          onPromote={() => onPromote ? onPromote(summary.id) : setPromoteOpen(true)}
          onRename={() => setRenaming(true)} onPin={() => void run(() => pin(summary.id, !summary.pinned))}
          onRemove={() => {
            if (window.confirm(t.confirmRemove(summary.title))) void run(() => remove(summary.id));
          }} />
      ) : null}>
        {renaming ? (
          <InlineTextEdit className="daily-chat__title-edit" label={t.rename} value={summary.title} allowUnchangedSubmit
            returnFocus={() => title.current}
            onSave={(value) => {
              setRenaming(false);
              void run(() => rename(summary.id, value.slice(0, DAILY_CHAT_MAX_TITLE_CHARS)));
            }} onCancel={() => setRenaming(false)} />
        ) : (
          <h1><button ref={title} type="button" className="daily-chat__title" title={`${t.rename} · ${summary.title}`}
            onClick={() => setRenaming(true)}>{summary.title}</button></h1>
        )}
      </Header>
      {error ? <p className="daily-chat__error daily-chat__notice" role="alert">{error}</p> : null}
      {summary.promotedTargets?.length ? (
        <div className="daily-chat__targets">
          {summary.promotedTargets.map((target) => (
            <span key={JSON.stringify([target.kind, target.hostId, target.targetId])} className="daily-chat__badge" title={target.cwd}>
              {t.promoted} {target.label || target.cwd}
              {onOpenTarget ? <> · <button type="button" onClick={() => onOpenTarget(target)}>{t.view}</button></> : null}
            </span>
          ))}
        </div>
      ) : null}
      <ChatView key={feed.draftKey} feed={feed} language={language} visible={visible} takeFocus={takeFocus}
        appearance={appearance} revealPromptRequest={revealPromptRequest} onPromptRevealed={onPromptRevealed} onSideAsk={onSideAsk}
        composerControls={<>
          {native ? (
            <PermissionPicker language={language} permission={selectedPermission ?? summary.permission ?? "read-only"}
              disabled={controlsDisabled} onSelect={setSelectedPermission} />
          ) : null}
          <DailyChatModelPicker language={language} models={models} accountLabels={accountLabels} selected={model}
            effort={effort} loading={modelsLoading} error={modelsError}
            disabled={controlsDisabled} onOpenSettings={onOpenSettings}
            onRefresh={() => { void loadModels(true).catch(() => {}); }}
            onSelect={(selected) => selectModel(selected, effort)} onEffort={(next) => selectModel(model, next)} />
        </>} />
      {dismissible ? (
        <div className="daily-chat__recovery">
          <button type="button" className="daily-chat-button" disabled={dismissing} onClick={() => { void dismiss(); }}>{t.dismiss}</button>
        </div>
      ) : null}
      {visible && promoteOpen ? (
        <PromoteDailyChatDialog chatId={summary.id} language={language} hosts={hosts} projects={projects}
          onPreview={promotePreview} onExecute={promoteExecute} onPromoted={(target) => onOpenTarget?.(target)} onClose={() => setPromoteOpen(false)} />
      ) : null}
    </section>
  );
}

function ConversationMenu({ language, pinned, onPromote, onRename, onPin, onRemove }: {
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
      if (event.target instanceof Node && (menu.current?.contains(event.target) || opener.current?.contains(event.target))) return;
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
      <button type="button" className="workspace__titlebar-button daily-chat__more" ref={opener}
        aria-label={t.actions} title={t.actions} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}><MoreIcon size={16} /></button>
      {open ? createPortal(
        <div id={id} className="daily-chat-menu" role="menu" aria-label={t.actions} ref={menu}
          style={dailyChatOverlaySkin(opener.current)} onKeyDown={(event) => {
            if (event.key === "Escape" || event.key === "Tab") {
              if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); }
              close();
            } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const items = [...event.currentTarget.querySelectorAll("button")];
              const index = items.indexOf(document.activeElement as HTMLButtonElement);
              const step = event.key === "ArrowDown" ? 1 : -1;
              items[(index + step + items.length) % items.length]?.focus();
            }
          }}>
          <button type="button" role="menuitem" onClick={() => { close(); onPromote(); }}>{t.promote}</button>
          <button type="button" role="menuitem" onClick={() => { close(); onRename(); }}>{t.rename}</button>
          <button type="button" role="menuitem" onClick={() => { close(); onPin(); }}>{pinned ? t.unpin : t.pin}</button>
          <button type="button" role="menuitem" className="daily-chat-menu__danger" onClick={() => { close(); onRemove(); }}>{t.remove}</button>
        </div>, document.body,
      ) : null}
    </>
  );
}
