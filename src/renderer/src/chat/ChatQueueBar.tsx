import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { terminalAgent } from "../../../shared/agent-catalog";
import type { Language } from "../../../shared/contracts";
import type { QueuedChatMessage } from "../../../shared/structured-chat";
import { isImeComposing } from "../feel/feel-primitives";
import { GripDotsIcon } from "../shell/icons";

function prefersReducedMotion(): boolean {
  if (typeof document !== "undefined" && document.documentElement.dataset.reduceEffects === "true") return true;
  return typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

export interface ChatQueueBarProps {
  queuedMessages?: readonly QueuedChatMessage[];
  queuePaused?: boolean;
  queuePauseReason?: string;
  queueStatus?: string | null;
  supportsSteer?: boolean;
  language: Language;
  onReorder?(id: string, toIndex: number): Promise<void>;
  onEdit?(id: string, text: string): Promise<void>;
  onRemove?(id: string): Promise<void>;
  onSteer?(id: string): Promise<void>;
  onSendAll?(): Promise<void>;
  onResume?(): Promise<void>;
}

const copy = {
  "zh-CN": {
    region: "待发消息队列",
    heading: (count: number) => `排队中 (${count})`,
    paused: "队列已暂停",
    resume: "恢复队列",
    sendAll: "合并全部发送",
    steer: "立即插队",
    edit: "编辑",
    save: "保存",
    cancel: "取消",
    remove: "删除",
    moveUp: "上移",
    moveDown: "下移",
    images: (count: number) => `附图 ${count} 张`,
    editLabel: "编辑排队消息",
  },
  en: {
    region: "Queued follow-up messages",
    heading: (count: number) => `Queued (${count})`,
    paused: "Queue paused",
    resume: "Resume queue",
    sendAll: "Send all",
    steer: "Steer now",
    edit: "Edit",
    save: "Save",
    cancel: "Cancel",
    remove: "Delete",
    moveUp: "Move up",
    moveDown: "Move down",
    images: (count: number) => `${count} image${count === 1 ? "" : "s"}`,
    editLabel: "Edit queued message",
  },
} as const;

export function ChatQueueBar({
  queuedMessages,
  queuePaused = false,
  queuePauseReason,
  queueStatus,
  supportsSteer = false,
  language,
  onReorder,
  onEdit,
  onRemove,
  onSteer,
  onSendAll,
  onResume,
}: ChatQueueBarProps): React.JSX.Element | null {
  const t = copy[language] ?? copy["zh-CN"];
  const [expanded, setExpanded] = useState(true);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState("");
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState<{ id: string; edge: "before" | "after" } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const listRef = useRef<HTMLOListElement | null>(null);
  const itemRefs = useRef(new Map<string, HTMLLIElement>());
  const prevPositionsRef = useRef(new Map<string, number>());
  const prevOrderRef = useRef<string[]>([]);
  const animationsRef = useRef(new Map<string, Animation>());
  const orderKey = queuedMessages?.map((item) => item.id).join("\u0000") ?? "";

  useEffect(
    () => () => {
      for (const anim of animationsRef.current.values()) anim.cancel();
      animationsRef.current.clear();
    },
    [],
  );

  useLayoutEffect(() => {
    const items = queuedMessages ?? [];
    if (items.length === 0) {
      for (const anim of animationsRef.current.values()) anim.cancel();
      animationsRef.current.clear();
      prevPositionsRef.current.clear();
      prevOrderRef.current = [];
      return;
    }

    for (const anim of animationsRef.current.values()) anim.cancel();
    animationsRef.current.clear();

    const listTop = listRef.current?.getBoundingClientRect().top ?? 0;
    const nextPositions = new Map<string, number>();
    const nextOrder: string[] = [];
    for (const item of items) {
      nextOrder.push(item.id);
      const el = itemRefs.current.get(item.id);
      if (el) nextPositions.set(item.id, el.getBoundingClientRect().top - listTop);
    }

    const prevOrder = prevOrderRef.current;
    const prevPositions = prevPositionsRef.current;
    const reduced = prefersReducedMotion();
    if (!reduced && prevOrder.length > 0 && prevPositions.size > 0) {
      const orderChanged = prevOrder.length !== nextOrder.length || prevOrder.some((id, idx) => nextOrder[idx] !== id);
      if (orderChanged) {
        for (const item of items) {
          const el = itemRefs.current.get(item.id);
          const prevTop = prevPositions.get(item.id);
          const nextTop = nextPositions.get(item.id);
          if (!el || prevTop === undefined || nextTop === undefined) continue;
          const deltaY = prevTop - nextTop;
          if (Math.abs(deltaY) <= 0.5 || typeof el.animate !== "function") continue;
          const anim = el.animate([{ transform: `translateY(${deltaY}px)` }, { transform: "translateY(0)" }], {
            duration: 150,
            easing: "cubic-bezier(0.16, 1, 0.3, 1)",
          });
          animationsRef.current.set(item.id, anim);
          const clear = () => {
            if (animationsRef.current.get(item.id) === anim) animationsRef.current.delete(item.id);
          };
          anim.onfinish = clear;
          anim.oncancel = clear;
        }
      }
    }

    prevPositionsRef.current = nextPositions;
    prevOrderRef.current = nextOrder;
  }, [orderKey]);

  if (!queuedMessages || queuedMessages.length === 0) return null;

  const isExpanded = expanded || editingId !== null;

  const computeDropEdge = (element: HTMLElement, clientY: number): "before" | "after" => {
    const rect = element.getBoundingClientRect();
    if (rect.height > 0 && clientY < rect.top + rect.height / 2) return "before";
    return "after";
  };

  const runAction = async (action: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  const commitEdit = async (id: string): Promise<void> => {
    if (!onEdit) return;
    await runAction(async () => {
      await onEdit(id, editingText);
      setEditingId(null);
      setEditingText("");
    });
  };

  return (
    <section
      className={`chat-queue${queuePaused ? " chat-queue--paused" : ""}${!isExpanded ? " chat-queue--collapsed" : ""}`}
      data-testid="queued-messages-card"
      aria-label={t.region}
    >
      <header className="chat-queue__head">
        <div className="chat-queue__title">
          <button
            type="button"
            className="chat-queue__toggle"
            data-testid="queue-toggle"
            aria-expanded={isExpanded}
            onClick={() => {
              if (editingId !== null) return;
              setExpanded((value) => !value);
            }}
          >
            <span className="chat-queue__chevron" aria-hidden="true">
              {isExpanded ? "▾" : "▸"}
            </span>
            <strong>{t.heading(queuedMessages.length)}</strong>
          </button>
          {queuePaused ? (
            <span className="chat-queue__paused-badge" role="status">
              {queuePauseReason || t.paused}
            </span>
          ) : queueStatus ? (
            <span className="chat-queue__status">{queueStatus}</span>
          ) : null}
        </div>
        <div className="chat-queue__head-actions">
          {queuePaused && onResume ? (
            <button
              type="button"
              className="chat-queue__btn chat-queue__btn--primary"
              disabled={busy}
              onClick={() => void runAction(onResume)}
            >
              {t.resume}
            </button>
          ) : null}
          {onSendAll && (queuedMessages.length >= 2 || queuePaused) ? (
            <button type="button" className="chat-queue__btn" disabled={busy} onClick={() => void runAction(onSendAll)}>
              {t.sendAll}
            </button>
          ) : null}
        </div>
      </header>

      {error ? (
        <p className="chat-queue__error" role="alert">
          {error}
        </p>
      ) : null}

      {isExpanded ? (
        <ol className="chat-queue__list" ref={listRef}>
          {queuedMessages.map((item, index) => {
            const isEditing = editingId === item.id;
            const isDragOver = dragOver?.id === item.id && draggingId !== item.id;
            return (
              <li
                key={item.id}
                data-chat="queue"
                ref={(node) => {
                  if (node) itemRefs.current.set(item.id, node);
                  else itemRefs.current.delete(item.id);
                }}
                className={`chat-queue__item${isDragOver ? " chat-queue__item--drag-over" : ""}${draggingId === item.id ? " chat-queue__item--dragging" : ""}`}
                data-drop-edge={isDragOver ? dragOver.edge : undefined}
                draggable={Boolean(onReorder) && !isEditing && !busy}
                onDragStart={(event) => {
                  setDraggingId(item.id);
                  if (event.dataTransfer) {
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData("text/plain", item.id);
                  }
                }}
                onDragOver={(event) => {
                  if (!onReorder || !draggingId || draggingId === item.id) return;
                  event.preventDefault();
                  if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
                  const edge = computeDropEdge(event.currentTarget, event.clientY);
                  if (dragOver?.id !== item.id || dragOver.edge !== edge) {
                    setDragOver({ id: item.id, edge });
                  }
                }}
                onDragLeave={(event) => {
                  if (dragOver?.id !== item.id) return;
                  const related = event.relatedTarget;
                  if (related instanceof Node && event.currentTarget.contains(related)) return;
                  setDragOver(null);
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  const sourceId = draggingId || event.dataTransfer?.getData("text/plain");
                  const edge =
                    dragOver?.id === item.id ? dragOver.edge : computeDropEdge(event.currentTarget, event.clientY);
                  setDraggingId(null);
                  setDragOver(null);
                  if (!sourceId || sourceId === item.id || !onReorder) return;
                  const sourceIndex = queuedMessages.findIndex((candidate) => candidate.id === sourceId);
                  const insertionSlot = edge === "before" ? index : index + 1;
                  const toIndex =
                    sourceIndex >= 0 ? (sourceIndex < insertionSlot ? insertionSlot - 1 : insertionSlot) : index;
                  if (sourceIndex >= 0 && toIndex === sourceIndex) return;
                  void runAction(() => onReorder(sourceId, toIndex));
                }}
                onDragEnd={() => {
                  setDraggingId(null);
                  setDragOver(null);
                }}
              >
                {onReorder && !isEditing ? (
                  <span className="chat-queue__grip" aria-hidden="true">
                    <GripDotsIcon size={12} />
                  </span>
                ) : null}
                <span className="chat-queue__index" aria-hidden="true">
                  {index + 1}
                </span>
                <div className="chat-queue__body">
                  {isEditing ? (
                    <div className="chat-queue__editor">
                      <textarea
                        className="chat-queue__input"
                        aria-label={t.editLabel}
                        rows={2}
                        value={editingText}
                        disabled={busy}
                        onChange={(event) => setEditingText(event.target.value)}
                        onKeyDown={(event) => {
                          if (isImeComposing(event)) return;
                          if (event.key === "Escape") {
                            event.preventDefault();
                            event.stopPropagation();
                            setEditingId(null);
                            setEditingText("");
                          } else if (event.key === "Enter" && !event.shiftKey) {
                            event.preventDefault();
                            if (busy || (!editingText.trim() && item.imageCount === 0)) return;
                            void commitEdit(item.id);
                          }
                        }}
                      />
                      <div className="chat-queue__editor-actions">
                        <button
                          type="button"
                          className="chat-queue__btn chat-queue__btn--primary"
                          disabled={busy || (!editingText.trim() && item.imageCount === 0)}
                          onClick={() => void commitEdit(item.id)}
                        >
                          {t.save}
                        </button>
                        <button
                          type="button"
                          className="chat-queue__btn"
                          disabled={busy}
                          onClick={() => {
                            setEditingId(null);
                            setEditingText("");
                          }}
                        >
                          {t.cancel}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <span className="chat-queue__text" title={item.text}>
                        {item.text}
                      </span>
                      {item.target ? (
                        <small className="chat-queue__target-badge">
                          → {terminalAgent(item.target.agent)?.label ?? item.target.agent}
                          {item.target.model ? ` · ${item.target.model}` : ""}
                        </small>
                      ) : null}
                      {item.imageCount > 0 ? (
                        <small className="chat-queue__images">{t.images(item.imageCount)}</small>
                      ) : null}
                    </>
                  )}
                </div>

                {!isEditing ? (
                  <div className="chat-queue__item-actions">
                    {onReorder && queuedMessages.length > 1 ? (
                      <>
                        <button
                          type="button"
                          className="chat-queue__icon-btn"
                          aria-label={t.moveUp}
                          title={t.moveUp}
                          disabled={busy || index === 0}
                          onClick={() => void runAction(() => onReorder(item.id, index - 1))}
                        >
                          <svg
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
                            <path d="M8 12.5V3.5M4.5 7 8 3.5 11.5 7" />
                          </svg>
                        </button>
                        <button
                          type="button"
                          className="chat-queue__icon-btn"
                          aria-label={t.moveDown}
                          title={t.moveDown}
                          disabled={busy || index === queuedMessages.length - 1}
                          onClick={() => void runAction(() => onReorder(item.id, index + 1))}
                        >
                          <svg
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
                      </>
                    ) : null}
                    {onSteer ? (
                      <button
                        type="button"
                        className={`chat-queue__btn${supportsSteer ? " chat-queue__btn--accent" : ""}`}
                        disabled={busy}
                        onClick={() => void runAction(() => onSteer(item.id))}
                      >
                        {t.steer}
                      </button>
                    ) : null}
                    {onEdit ? (
                      <button
                        type="button"
                        className="chat-queue__btn"
                        disabled={busy}
                        onClick={() => {
                          setEditingId(item.id);
                          setEditingText(item.text);
                        }}
                      >
                        {t.edit}
                      </button>
                    ) : null}
                    {onRemove ? (
                      <button
                        type="button"
                        className="chat-queue__btn chat-queue__btn--danger"
                        aria-label={t.remove}
                        title={t.remove}
                        disabled={busy}
                        onClick={() => void runAction(() => onRemove(item.id))}
                      >
                        {t.remove}
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ol>
      ) : null}
    </section>
  );
}
