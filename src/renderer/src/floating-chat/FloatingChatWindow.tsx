import { resolveDailyChatModel } from "../../../shared/daily-chat";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import type { ReasoningEffort } from "../../../shared/bot-contracts";
import type { Language } from "../../../shared/contracts";
import {
  isNativeDailyChatDriver,
  type DailyChatModelOption,
  type DailyChatTargetBinding,
} from "../../../shared/daily-chat";
import { workspaceHistoryState } from "../app/workspace-helpers";
import { MessageAttachments } from "../attachments";
import { RichText } from "../bot/ExecutionViews";
import { ChatInteractionDock } from "../chat/ChatInteractionDock";
import { ChatMarkdownContent } from "../chat/ChatMarkdownContent";
import type { ChatSnapshot } from "../chat/chat-feed";
import { createDailyChatFeed } from "../daily-chat/daily-chat-feed";
import {
  dailyChatAccountLabels,
  DailyChatModelPicker,
  isSelectableDailyChatModel,
} from "../daily-chat/DailyChatModelPicker";
import { dailyChatError, type DailyChats } from "../daily-chat/use-daily-chats";
import { isImeComposing } from "../feel/feel-primitives";
import type { SettingsPage } from "../forms/settings-catalog";
import { ArrowUpIcon, CloseIcon, ExpandIcon, GripDotsIcon, PlusIcon } from "../shell/icons";
import "./floating-chat.css";

export interface FloatingChatContext {
  hostName?: string;
  repo?: string;
  branch?: string;
}

export interface FloatingChatBounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface FloatingChatWindowProps {
  open: boolean;
  suppressed?: boolean;
  language: Language;
  dailyChats: DailyChats;
  workContext?: FloatingChatContext;
  rightDrawerOpen?: boolean;
  /** Prefills the composer draft (e.g. from text-selection "Ask on side") and focuses it. */
  prefillRequest?: { id: number; text: string };
  onClose(): void;
  onOpenSettings(page: SettingsPage): void;
}

const copy = {
  "zh-CN": {
    newChat: "新对话",
    expand: "放大 / 还原",
    close: "关闭 (⌘;)",
    resize: "拖拽调整悬浮窗大小",
    empty: "借用当前上下文临时提问，不打断主执行流。",
    hint: "按住顶部标题栏可任意拖动位置，右下角可自由拉伸大小。",
    message: "输入消息",
    placeholder: "借用当前上下文提问…",
    send: "发送",
    latest: "回到最新",
    openMain: "在主聊天中打开",
    reply: "等待回答",
    sending: "正在发送…",
    working: "正在工作…",
    processing: "正在处理",
    waiting: "等待你在 Chat 中回答",
    stop: "停止",
    stopping: "正在停止…",
    stopped: "已中断这一轮",
  },
  en: {
    newChat: "New chat",
    expand: "Expand / Restore",
    close: "Close (⌘;)",
    resize: "Drag to resize",
    empty: "Ask a quick side question with current workspace context without interrupting the main flow.",
    hint: "Drag the header to move anywhere, or resize from the bottom-right corner.",
    message: "Write a message",
    placeholder: "Ask a question…",
    send: "Send",
    latest: "Jump to latest",
    openMain: "Open in main chat",
    reply: "Awaiting reply",
    sending: "Sending…",
    working: "Working…",
    processing: "Working…",
    waiting: "Waiting for your reply in Chat",
    stop: "Stop",
    stopping: "Stopping…",
    stopped: "Turn stopped",
  },
};

const FLOATING_RE_STICK_PX = 25;
const FLOATING_SHOW_LATEST_PX = 100;

function hasSelectionInside(container: HTMLElement | null): boolean {
  if (!container) return false;
  const selection = container.ownerDocument.getSelection?.();
  return Boolean(
    selection &&
      !selection.isCollapsed &&
      (container.contains(selection.anchorNode) || container.contains(selection.focusNode)),
  );
}

export function clampFloatingChatBounds(
  bounds: FloatingChatBounds,
  viewportW: number,
  viewportH: number,
): FloatingChatBounds {
  const width = Math.max(320, Math.min(bounds.width, viewportW - 32));
  const height = Math.max(270, Math.min(bounds.height, viewportH - 32));
  const left = Math.max(16, Math.min(bounds.left, viewportW - width - 16));
  const top = Math.max(16, Math.min(bounds.top, viewportH - height - 16));
  return { left, top, width, height };
}

export function defaultFloatingChatBounds(
  viewportW: number,
  viewportH: number,
  rightDrawerOpen = false,
): FloatingChatBounds {
  const width = 396;
  const height = 372;
  const drawerOffset = rightDrawerOpen && viewportW > 980 ? 260 : 64;
  const left = Math.max(310, viewportW - width - drawerOffset);
  const top = Math.max(64, Math.min(88, viewportH - height - 96));
  return clampFloatingChatBounds({ left, top, width, height }, viewportW, viewportH);
}

function fitWindow(bounds: FloatingChatBounds): FloatingChatBounds {
  return clampFloatingChatBounds(bounds, window.innerWidth, window.innerHeight);
}

type Gesture = { mode: "move" | "e" | "s" | "se"; id: number; x: number; y: number; start: FloatingChatBounds };

function useFloatingGeometry(visible: boolean, rightDrawerOpen: boolean) {
  const [bounds, setBounds] = useState<FloatingChatBounds>();
  const [restore, setRestore] = useState<FloatingChatBounds>();
  const [gesture, setGesture] = useState<Gesture>();

  useLayoutEffect(() => {
    if (!visible) return;
    // Only the first opening uses the drawer position. Later openings keep the user's coordinates.
    const resize = (): void =>
      setBounds((current) =>
        current
          ? fitWindow(current)
          : defaultFloatingChatBounds(window.innerWidth, window.innerHeight, rightDrawerOpen),
      );
    resize();
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, [visible, rightDrawerOpen]);

  useLayoutEffect(() => {
    if (!gesture) return;
    if (!visible) {
      setGesture(undefined);
      return;
    }
    const { mode, id, x, y, start } = gesture;
    const move = (event: PointerEvent): void => {
      if (event.pointerId !== id) return;
      const dx = event.clientX - x;
      const dy = event.clientY - y;
      setBounds(
        fitWindow(
          mode === "move"
            ? { ...start, left: start.left + dx, top: start.top + dy }
            : {
                ...start,
                width: start.width + (mode.includes("e") ? dx : 0),
                height: start.height + (mode.includes("s") ? dy : 0),
              },
        ),
      );
    };
    const end = (event: PointerEvent): void => {
      if (event.pointerId === id) setGesture(undefined);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
    };
  }, [gesture, visible]);

  const begin = (event: ReactPointerEvent, mode: Gesture["mode"]): void => {
    if (!bounds || gesture || event.button !== 0 || (event.target as Element).closest("[data-no-drag]")) return;
    event.preventDefault();
    setGesture({ mode, id: event.pointerId, x: event.clientX, y: event.clientY, start: bounds });
  };
  const toggleExpand = (): void => {
    if (!bounds) return;
    setRestore(restore ? undefined : bounds);
    setBounds(
      fitWindow(restore ?? { left: bounds.left - 80, top: Math.max(48, bounds.top - 24), width: 540, height: 480 }),
    );
  };
  const className = gesture
    ? `floating-chat floating-chat--${gesture.mode === "move" ? "dragging" : "resizing"}`
    : "floating-chat";
  return { bounds, className, begin, toggleExpand, expanded: Boolean(restore) };
}

function contextPrefix({ hostName, repo, branch }: FloatingChatContext = {}): string {
  const location = [hostName, repo].filter(Boolean).join(" / ");
  const context = [location, branch && `(branch: ${branch})`].filter(Boolean).join(" ");
  return context ? `[Current workspace context: ${context.replace(/[\r\n]+/gu, " ")}]\n\n` : "";
}

function supportedEffort(model: DailyChatModelOption, preferred: ReasoningEffort): ReasoningEffort {
  return model.capabilities.supportsEffort && model.capabilities.supportedEfforts.includes(preferred)
    ? preferred
    : "auto";
}

interface FloatingThread {
  draftId: string;
  draft: string;
  sending: boolean;
  stopping?: boolean;
  clientMessageId?: string;
  error?: string;
  first?: { chatId: string; prefix: string; prompt: string };
}

function freshThread(): FloatingThread {
  return { draftId: crypto.randomUUID(), draft: "", sending: false };
}

function renderMarkdown(text: string, key: string): React.JSX.Element {
  return <RichText key={key} text={text} />;
}

// Keep the transcript out of pointer-move and draft updates.
const FloatingMessages = memo(function FloatingMessages({
  language,
  first,
  snapshot,
  error,
  jumpLatestRequest,
  onShowLatestChange,
}: {
  language: Language;
  first?: FloatingThread["first"];
  snapshot?: ChatSnapshot;
  error?: string;
  jumpLatestRequest: number;
  onShowLatestChange(show: boolean): void;
}) {
  const messages = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const [following, setFollowing] = useState(true);
  const meta = useRef({
    lastTop: 0,
    lastHeight: 0,
    lastView: 0,
    touchY: undefined as number | undefined,
    selectionFrozen: false,
  });
  let firstUser: ChatSnapshot["events"][number] | undefined;
  let lastUserId: string | undefined;
  let awaitingReply = Boolean(first && !snapshot?.hasEarlier);
  for (const event of snapshot?.events ?? []) {
    if (event.kind === "user") {
      firstUser ??= event;
      lastUserId = event.id;
      awaitingReply = true;
    } else if (event.kind === "assistant" && event.text.trim()) {
      awaitingReply = false;
    }
  }
  const working = snapshot?.status === "working" && awaitingReply;

  const note = useCallback(
    (el: HTMLDivElement, isFollowing = pinned.current): void => {
      meta.current.lastTop = el.scrollTop;
      meta.current.lastHeight = el.scrollHeight;
      meta.current.lastView = el.clientHeight;
      const gap = Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop);
      onShowLatestChange(!isFollowing && gap > FLOATING_SHOW_LATEST_PX);
    },
    [onShowLatestChange],
  );

  const pinToBottom = useCallback(
    (el: HTMLDivElement | null): void => {
      if (!el) return;
      if (hasSelectionInside(el)) {
        note(el, pinned.current);
        return;
      }
      el.scrollTop = el.scrollHeight;
      note(el, pinned.current);
    },
    [note],
  );

  const detach = useCallback(
    (el: HTMLDivElement): void => {
      if (!pinned.current || el.scrollHeight <= el.clientHeight + 2) return;
      pinned.current = false;
      setFollowing(false);
      el.style.overflowAnchor = "auto";
      note(el, false);
    },
    [note],
  );

  useLayoutEffect(() => {
    pinned.current = true;
    setFollowing(true);
    onShowLatestChange(false);
  }, [first, lastUserId, onShowLatestChange]);

  useLayoutEffect(() => {
    if (jumpLatestRequest === 0) return;
    pinned.current = true;
    setFollowing(true);
    onShowLatestChange(false);
    pinToBottom(messages.current);
  }, [jumpLatestRequest, onShowLatestChange, pinToBottom]);

  useLayoutEffect(() => {
    const el = messages.current;
    if (!el) return;
    if (pinned.current) pinToBottom(el);
    else note(el, false);
  }, [snapshot?.events, first, error, working, pinToBottom, note]);

  useEffect(() => {
    const onSelectionChange = (): void => {
      const el = messages.current;
      if (!el) return;
      if (hasSelectionInside(el)) {
        meta.current.selectionFrozen = true;
      } else if (meta.current.selectionFrozen) {
        meta.current.selectionFrozen = false;
        if (pinned.current) pinToBottom(el);
      }
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, [pinToBottom]);

  const turns = useMemo(() => {
    const list: Array<{
      key: string;
      user?: { id: string; text: string; attachments?: ChatSnapshot["events"][number]["attachments"] };
      assistants: Array<ChatSnapshot["events"][number]>;
    }> = [];
    if (first && !firstUser && !snapshot?.hasEarlier) {
      list.push({
        key: `first:${first.chatId}`,
        user: { id: `first:${first.chatId}`, text: first.prompt },
        assistants: [],
      });
    }
    for (const event of snapshot?.events ?? []) {
      if (event.kind === "user") {
        const text =
          first && event === firstUser && event.text === first.prefix + first.prompt ? first.prompt : event.text;
        list.push({
          key: `turn:${event.id}`,
          user: { id: event.id, text, attachments: event.attachments },
          assistants: [],
        });
      } else if (event.kind === "assistant") {
        const current = list.at(-1);
        if (current) current.assistants.push(event);
        else list.push({ key: `turn:${event.id}`, assistants: [event] });
      }
    }
    return list;
  }, [first, firstUser, snapshot?.events, snapshot?.hasEarlier]);

  return (
    <div
      className="floating-chat__messages"
      data-chat="scroller"
      role="log"
      ref={messages}
      style={{ overflowAnchor: following ? "none" : "auto" }}
      onWheel={(event) => {
        if (event.deltaY < 0 && event.currentTarget.scrollHeight > event.currentTarget.clientHeight + 2) {
          detach(event.currentTarget);
        }
      }}
      onTouchStart={(event) => {
        meta.current.touchY = event.touches[0]?.clientY;
      }}
      onTouchMove={(event) => {
        const y = event.touches[0]?.clientY;
        if (meta.current.touchY !== undefined && y !== undefined && y > meta.current.touchY) {
          detach(event.currentTarget);
        }
        meta.current.touchY = y;
      }}
      onKeyDown={(event) => {
        if (event.key === "PageUp" || event.key === "ArrowUp" || event.key === "Home") detach(event.currentTarget);
      }}
      onScroll={({ currentTarget }) => {
        const { scrollTop, scrollHeight, clientHeight } = currentTarget;
        const { lastTop, lastHeight, lastView } = meta.current;
        const gap = Math.max(0, scrollHeight - clientHeight - scrollTop);
        const hadLayout = lastHeight > 0;
        const shrunkOrResized = hadLayout && (scrollHeight < lastHeight || (lastView > 0 && clientHeight !== lastView));
        if (pinned.current) {
          if (
            !shrunkOrResized &&
            gap > FLOATING_RE_STICK_PX &&
            (!hadLayout || scrollTop < lastTop || scrollHeight === lastHeight)
          ) {
            pinned.current = false;
            setFollowing(false);
            currentTarget.style.overflowAnchor = "auto";
          }
        } else if (
          gap <= FLOATING_RE_STICK_PX &&
          (!hadLayout || (scrollTop > lastTop && scrollHeight === lastHeight))
        ) {
          pinned.current = true;
          setFollowing(true);
          currentTarget.style.overflowAnchor = "none";
        }
        note(currentTarget, pinned.current);
      }}
    >
      {!first ? (
        <div className="floating-chat__empty">
          <span>{copy[language].empty}</span>
          <span className="floating-chat__empty-hint">{copy[language].hint}</span>
        </div>
      ) : null}
      {turns.map((turn, idx) => {
        const isLatest = idx === turns.length - 1;
        return (
          <div key={turn.key} className="floating-chat__turn" data-chat="turn" data-latest={isLatest ? "" : undefined}>
            {turn.user ? (
              <div className="floating-chat__msg--user">
                <div className="floating-chat__bubble-user" data-chat="mine">
                  {turn.user.text ? <RichText text={turn.user.text} /> : null}
                  {turn.user.attachments?.length ? (
                    <MessageAttachments attachments={turn.user.attachments} language={language} />
                  ) : null}
                </div>
              </div>
            ) : null}
            {turn.assistants.map((event) => (
              <div key={event.id} className="floating-chat__msg--assistant">
                {event.model ? <div className="floating-chat__msg-meta">{event.model}</div> : null}
                <div className="floating-chat__bubble-assistant">
                  <ChatMarkdownContent content={event.text} language={language} renderMarkdown={renderMarkdown} />
                </div>
              </div>
            ))}
            {isLatest && working ? (
              <div className="floating-chat__working" data-chat="tail" data-live="true">
                {copy[language].processing}
              </div>
            ) : null}
          </div>
        );
      })}
      {turns.length === 0 && working ? (
        <div className="floating-chat__working" data-chat="tail" data-live="true">
          {copy[language].processing}
        </div>
      ) : null}
      {error ? (
        <p className="floating-chat__error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
});

export function FloatingChatWindow({
  open,
  suppressed,
  language,
  dailyChats,
  workContext,
  rightDrawerOpen = false,
  prefillRequest,
  onClose,
  onOpenSettings,
}: FloatingChatWindowProps): React.JSX.Element | null {
  const visible = open && !suppressed;
  const { bounds, className, begin, toggleExpand, expanded } = useFloatingGeometry(visible, rightDrawerOpen);
  const t = copy[language];
  const { client, defaults, models, modelsLoading, modelsError, loadModels, createAndSend, updateDefaults } =
    dailyChats;
  const [selection, setSelection] = useState(defaults);
  const [thread, setThread] = useState(freshThread);
  const [snapshot, setSnapshot] = useState<ChatSnapshot>();
  const [showLatest, setShowLatest] = useState(false);
  const [jumpLatestRequest, setJumpLatestRequest] = useState(0);
  const dialogRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasShownRef = useRef(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const stopAfterSend = useRef(new Set<string>());
  const bindingOverride = useRef<DailyChatTargetBinding>(undefined);
  const chatId = thread.first?.chatId;
  const feed = useMemo(
    () => (chatId ? createDailyChatFeed(chatId, client, () => bindingOverride.current) : undefined),
    [chatId, client],
  );
  const accountLabels = useMemo(() => dailyChatAccountLabels(models, language), [models, language]);
  const { model, matched, embeddedEffort } = resolveDailyChatModel(models ?? [], selection.modelId);
  const effort = model && matched ? supportedEffort(model, embeddedEffort ?? selection.effort) : "auto";
  const busy =
    thread.sending ||
    thread.stopping ||
    (feed && !snapshot) ||
    snapshot?.status === "starting" ||
    snapshot?.status === "working" ||
    snapshot?.status === "waiting";
  const error = thread.error || snapshot?.cannotSend || snapshot?.reason;
  const canSend =
    !busy &&
    !snapshot?.cannotSend &&
    snapshot?.status !== "unavailable" &&
    model &&
    isSelectableDailyChatModel(model) &&
    Boolean(thread.draft.trim());

  useEffect(() => {
    if (visible) void loadModels().catch(() => {});
  }, [loadModels, visible]);
  useEffect(() => {
    if (visible && feed) return feed.subscribe(setSnapshot);
  }, [visible, feed]);
  const appliedPrefillRef = useRef<number>(0);
  useEffect(() => {
    if (!prefillRequest || prefillRequest.id === appliedPrefillRef.current) return;
    appliedPrefillRef.current = prefillRequest.id;
    const text = prefillRequest.text;
    if (!text) return;
    setThread((current) => ({
      ...current,
      draft: current.draft.trim() ? `${current.draft.trimEnd()}\n\n${text}` : text,
    }));
  }, [prefillRequest]);
  const shown = visible && Boolean(bounds);
  useLayoutEffect(() => {
    if (shown && !wasShownRef.current) {
      wasShownRef.current = true;
      const active = document.activeElement;
      previousFocusRef.current = active instanceof HTMLElement && !dialogRef.current?.contains(active) ? active : null;
    } else if (!shown && wasShownRef.current) {
      wasShownRef.current = false;
      const target = previousFocusRef.current;
      previousFocusRef.current = null;
      if (!suppressed && target?.isConnected) {
        const active = document.activeElement;
        if (!active || active === document.body) {
          target.focus({ preventScroll: true });
        }
      }
    }
  }, [shown, suppressed]);
  useLayoutEffect(
    () => () => {
      const target = previousFocusRef.current;
      previousFocusRef.current = null;
      if (wasShownRef.current && target?.isConnected) {
        const active = document.activeElement;
        if (!active || active === document.body) {
          target.focus({ preventScroll: true });
        }
      }
    },
    [],
  );
  useLayoutEffect(() => {
    if (!shown) return;
    const el = input.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    if (prefillRequest && el.value.length > 0) {
      el.setSelectionRange(el.value.length, el.value.length);
    }
  }, [shown, thread.draftId, prefillRequest]);

  if (!visible || !bounds) return null;

  const selectModel = (selected: DailyChatModelOption, preferred: ReasoningEffort): void => {
    const next = { modelId: selected.id, effort: supportedEffort(selected, preferred) };
    setSelection(next);
    updateDefaults(next);
  };
  const newChat = (): void => {
    // Carry unsent text verbatim, but never copy an in-flight delivery into the next draft.
    setThread({ ...freshThread(), draft: !thread.sending && thread.draft.trim() ? thread.draft : "" });
    setSnapshot(undefined);
  };
  const update = (changes: Partial<FloatingThread>): void =>
    setThread((current) => (current.draftId === thread.draftId ? { ...current, ...changes } : current));
  const stop = async (interrupt: () => Promise<void>): Promise<void> => {
    try {
      await interrupt();
      update({ stopping: false });
    } catch (reason) {
      update({ stopping: false, error: dailyChatError(reason) });
    }
  };
  const requestStop = (): void => {
    update({ stopping: true, error: undefined });
    // The first chat ID only exists after acceptance. Do not interrupt the previous turn.
    if (thread.sending) stopAfterSend.current.add(thread.draftId);
    else if (feed) void stop(() => feed.stop());
  };
  const send = async (): Promise<void> => {
    if (!canSend || !model) return;
    input.current?.focus({ preventScroll: true });
    const prompt = thread.draft;
    const binding =
      model.binding.kind === "cli"
        ? { ...model.binding, effort: model.capabilities.supportsEffort ? effort : undefined }
        : model.binding;
    update({ sending: true, error: undefined });
    try {
      if (feed) {
        bindingOverride.current = binding;
        await feed.send(prompt);
        if (stopAfterSend.current.has(thread.draftId)) void stop(() => feed.stop());
      } else {
        const prefix = contextPrefix(workContext);
        const clientMessageId = thread.clientMessageId ?? crypto.randomUUID();
        update({ clientMessageId });
        const { chat, turnId } = await createAndSend({
          draftId: thread.draftId,
          clientMessageId,
          binding,
          text: prefix + prompt,
          ...(isNativeDailyChatDriver(model.driver) ? { permission: "read-only" } : {}),
        });
        update({ first: { chatId: chat.id, prefix, prompt } });
        if (stopAfterSend.current.has(thread.draftId)) void stop(() => client.stop({ chatId: chat.id, turnId }));
      }
      update({ draft: "", sending: false, clientMessageId: undefined });
    } catch (reason) {
      update({ sending: false, stopping: false, error: dailyChatError(reason) });
    } finally {
      stopAfterSend.current.delete(thread.draftId);
    }
  };

  const context = [workContext?.repo, workContext?.branch && `⎇ ${workContext.branch}`].filter(Boolean).join(" · ");
  const openMainChat = (): void => {
    if (!chatId) return;
    const state = workspaceHistoryState({ mode: "terminal", dailyChat: { chatId } });
    window.history.pushState(state, "");
    window.dispatchEvent(new PopStateEvent("popstate", { state }));
    onClose();
  };
  const status = thread.stopping
    ? t.stopping
    : thread.sending
      ? t.sending
      : snapshot?.prompt
        ? t.reply
        : snapshot?.status === "waiting"
          ? t.waiting
          : t.working;
  return createPortal(
    <div
      ref={dialogRef}
      className={className}
      role="dialog"
      aria-modal="false"
      aria-label="Chat"
      data-no-swipe-navigation=""
      style={bounds}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented || isImeComposing(event)) return;
        event.preventDefault();
        event.stopPropagation();
        if (!snapshot?.prompt) onClose();
      }}
    >
      <div
        className="floating-chat__header"
        data-floating-chat-handle=""
        style={{ touchAction: "none" }}
        onPointerDown={(event) => begin(event, "move")}
        onDoubleClick={(event) => {
          if (!(event.target as Element).closest("[data-no-drag]")) toggleExpand();
        }}
      >
        <div className="floating-chat__title-group">
          <GripDotsIcon size={12} className="floating-chat__grip" />
          <span className="floating-chat__title">Chat</span>
          {context ? (
            <span className="floating-chat__context-pill" title={context}>
              {context}
            </span>
          ) : null}
        </div>
        <div className="floating-chat__actions" data-no-drag="true">
          <button
            type="button"
            className="floating-chat__icon-btn"
            title={t.newChat}
            aria-label={t.newChat}
            onClick={newChat}
          >
            <PlusIcon size={13} />
          </button>
          <button
            type="button"
            className="floating-chat__icon-btn"
            title={t.expand}
            aria-label={t.expand}
            aria-pressed={expanded}
            onClick={toggleExpand}
          >
            <ExpandIcon size={12} />
          </button>
          <button
            type="button"
            className="floating-chat__icon-btn"
            title={t.close}
            aria-label={t.close}
            onClick={onClose}
          >
            <CloseIcon size={12} />
          </button>
        </div>
      </div>
      <FloatingMessages
        language={language}
        first={thread.first}
        snapshot={snapshot}
        error={error}
        jumpLatestRequest={jumpLatestRequest}
        onShowLatestChange={setShowLatest}
      />
      {snapshot?.prompt && feed ? (
        <div className="floating-chat__interaction">
          <ChatInteractionDock
            key={snapshot.prompt.id}
            prompt={snapshot.prompt}
            agent={snapshot.agent}
            language={language}
            compact
            onAnswer={(id, optionIds, text, structured) => feed.answer(id, optionIds, text, structured)}
          />
        </div>
      ) : null}
      <form
        className="floating-chat__composer-wrap"
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        {showLatest ? (
          <button
            type="button"
            className="chat-view__latest"
            data-chat="latest"
            data-show=""
            data-live={snapshot?.status === "working" ? "true" : undefined}
            onClick={() => setJumpLatestRequest((count) => count + 1)}
          >
            {snapshot?.status === "working" ? <span className="chat-view__latest-dot" aria-hidden="true" /> : null}
            <span>{t.latest}</span>
          </button>
        ) : null}
        <div className="floating-chat__composer" style={{ containerType: "inline-size" }}>
          <textarea
            className="floating-chat__input"
            data-chat="composer"
            ref={input}
            rows={2}
            aria-label={t.message}
            placeholder={t.placeholder}
            value={thread.draft}
            readOnly={thread.sending}
            onChange={(event) =>
              setThread({ ...thread, draft: event.target.value, clientMessageId: undefined, error: undefined })
            }
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey || isImeComposing(event)) return;
              event.preventDefault();
              void send();
            }}
          />
          <div className="floating-chat__toolbar">
            <div className="floating-chat__pickers">
              <DailyChatModelPicker
                language={language}
                models={models}
                accountLabels={accountLabels}
                selected={model}
                effort={effort}
                loading={modelsLoading}
                error={modelsError}
                disabled={busy}
                onOpenSettings={onOpenSettings}
                onRefresh={() => {
                  void loadModels(true).catch(() => {});
                }}
                onSelect={(selected) => selectModel(selected, effort)}
                onEffort={(next) => {
                  if (model) selectModel(model, next);
                }}
              />
            </div>
            {busy ? (
              <>
                {(snapshot?.prompt || snapshot?.status === "waiting") && chatId ? (
                  <button type="button" className="floating-chat__open-main" onClick={openMainChat}>
                    {t.openMain}
                  </button>
                ) : null}
                <span className="floating-chat__status" role="status">
                  <span className="new-session__spinner" aria-hidden="true" />
                  {status}
                </span>
                <button
                  key="stop"
                  type="button"
                  data-chat="stop"
                  className="floating-chat__stop"
                  disabled={thread.stopping}
                  onClick={requestStop}
                >
                  <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                    <rect width="10" height="10" rx="2" fill="currentColor" />
                  </svg>
                  {t.stop}
                </button>
              </>
            ) : (
              <>
                {snapshot?.status === "stopped" && !error ? (
                  <span className="floating-chat__status" role="status">
                    {t.stopped}
                  </span>
                ) : null}
                <button
                  key="send"
                  type="submit"
                  data-chat="send"
                  className="floating-chat__send"
                  title={t.send}
                  aria-label={t.send}
                  disabled={!canSend}
                >
                  <ArrowUpIcon size={14} />
                </button>
              </>
            )}
          </div>
        </div>
      </form>
      {(["e", "s", "se"] as const).map((edge) => (
        <div
          key={edge}
          className={`floating-chat__resize-${edge}`}
          data-floating-chat-handle=""
          style={{ touchAction: "none" }}
          title={edge === "se" ? t.resize : undefined}
          onPointerDown={(event) => begin(event, edge)}
        >
          {edge === "se" ? (
            <svg
              width="10"
              height="10"
              viewBox="0 0 12 12"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <path d="M10 4 4 10M10 8 8 10" />
            </svg>
          ) : null}
        </div>
      ))}
    </div>,
    document.body,
  );
}
