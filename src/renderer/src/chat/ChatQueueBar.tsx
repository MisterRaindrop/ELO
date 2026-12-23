import { useState } from "react";
import { terminalAgent } from "../../../shared/agent-catalog";
import type { Language } from "../../../shared/contracts";
import type { QueuedChatMessage } from "../../../shared/structured-chat";

export interface ChatQueueBarProps {
  queuedMessages?: readonly QueuedChatMessage[];
  queuePaused?: boolean;
  queuePauseReason?: string;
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
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState("");
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  if (!queuedMessages || queuedMessages.length === 0) return null;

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
    <section className={`chat-queue${queuePaused ? " chat-queue--paused" : ""}`} aria-label={t.region}>
      <header className="chat-queue__head">
        <div className="chat-queue__title">
          <strong>{t.heading(queuedMessages.length)}</strong>
          {queuePaused ? (
            <span className="chat-queue__paused-badge" role="status">
              {queuePauseReason || t.paused}
            </span>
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
            <button
              type="button"
              className="chat-queue__btn"
              disabled={busy}
              onClick={() => void runAction(onSendAll)}
            >
              {t.sendAll}
            </button>
          ) : null}
        </div>
      </header>

      {error ? <p className="chat-queue__error" role="alert">{error}</p> : null}

      <ol className="chat-queue__list">
        {queuedMessages.map((item, index) => {
          const isEditing = editingId === item.id;
          const isDragOver = dragOverId === item.id && draggingId !== item.id;
          return (
            <li
              key={item.id}
              className={`chat-queue__item${isDragOver ? " chat-queue__item--drag-over" : ""}${draggingId === item.id ? " chat-queue__item--dragging" : ""}`}
              draggable={Boolean(onReorder) && !isEditing && !busy}
              onDragStart={(event) => {
                setDraggingId(item.id);
                event.dataTransfer?.setData("text/plain", item.id);
              }}
              onDragOver={(event) => {
                if (!onReorder || !draggingId || draggingId === item.id) return;
                event.preventDefault();
                setDragOverId(item.id);
              }}
              onDragLeave={() => {
                if (dragOverId === item.id) setDragOverId(null);
              }}
              onDrop={(event) => {
                event.preventDefault();
                const sourceId = draggingId || event.dataTransfer?.getData("text/plain");
                setDraggingId(null);
                setDragOverId(null);
                if (sourceId && sourceId !== item.id && onReorder) {
                  void runAction(() => onReorder(sourceId, index));
                }
              }}
              onDragEnd={() => {
                setDraggingId(null);
                setDragOverId(null);
              }}
            >
              <span className="chat-queue__index" aria-hidden="true">{index + 1}</span>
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
                        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                        if (event.key === "Escape") {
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
                    <span className="chat-queue__text" title={item.text}>{item.text}</span>
                    {item.target ? (
                      <small className="chat-queue__target-badge">
                        → {terminalAgent(item.target.agent)?.label ?? item.target.agent}
                        {item.target.model ? ` · ${item.target.model}` : ""}
                      </small>
                    ) : null}
                    {item.imageCount > 0 ? <small className="chat-queue__images">{t.images(item.imageCount)}</small> : null}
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
                        ↑
                      </button>
                      <button
                        type="button"
                        className="chat-queue__icon-btn"
                        aria-label={t.moveDown}
                        title={t.moveDown}
                        disabled={busy || index === queuedMessages.length - 1}
                        onClick={() => void runAction(() => onReorder(item.id, index + 1))}
                      >
                        ↓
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
    </section>
  );
}
