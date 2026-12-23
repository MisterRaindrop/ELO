import { useId, useRef, useState } from "react";
import type { QueuedBotMessage } from "../../../../shared/bot-contracts";
import type { Language } from "../../../../shared/contracts";
import { agentBackendLabel } from "../../../../shared/execution-contracts";
import { activeLanguage } from "../../locale";
import "./bot-queue-tray.css";

export interface BotQueuedTrayProps {
  items: readonly QueuedBotMessage[];
  canSteer?: boolean;
  busyId?: string;
  language?: Language;
  onUpdate(id: string, expectedRevision: number, text: string): Promise<void> | void;
  onCancel(id: string, expectedRevision: number): Promise<void> | void;
  onMove?(id: string, beforeId: string | null, expectedRevision: number): Promise<void> | void;
  onSendNow?(id: string, expectedRevision: number): Promise<void> | void;
  onResume?(): Promise<void> | void;
}

interface QueueEdit {
  id: string;
  revision: number;
  text: string;
}

const stateLabelsZh = {
  sending: "发送中…",
  paused: "已暂停",
  unconfirmed: "结果未确认",
};

const stateLabelsEn = {
  sending: "Sending…",
  paused: "Paused",
  unconfirmed: "Unconfirmed",
};

/** Mount after the active turns and immediately before the composer. */
export function BotQueuedTray({
  items, canSteer = false, busyId, language, onUpdate, onCancel, onMove, onSendNow, onResume,
}: BotQueuedTrayProps): React.JSX.Element | null {
  const en = activeLanguage(language) === "en";
  const stateLabels = en ? stateLabelsEn : stateLabelsZh;
  const listId = useId();
  const [collapsed, setCollapsed] = useState(false);
  const [edit, setEdit] = useState<QueueEdit | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const operationInFlight = useRef(false);

  if (items.length === 0) return null;

  // The persisted order is authoritative; never mutate the caller's snapshot.
  const ordered = [...items].sort((a, b) => a.order - b.order);
  const editing = ordered.some((item) => item.id === edit?.id) ? edit : null;
  const pausedItems = ordered.filter((item) => item.state === "paused" || item.state === "unconfirmed");
  const pauseReasons = [...new Set(pausedItems.map((item) => item.pauseReason?.trim() || (
    item.state === "unconfirmed"
      ? (en ? "The previous message's delivery could not be confirmed. Confirm before continuing." : "上一条消息的发送结果未确认，请确认后继续。")
      : (en ? "The queue paused after an error in the previous turn." : "上一轮执行出现错误，队列已暂停。")
  )))];

  const run = async (action: () => Promise<void> | void, onSuccess?: () => void): Promise<void> => {
    if (operationInFlight.current) return;
    operationInFlight.current = true;
    setPending(true);
    setError("");
    try {
      await action();
      onSuccess?.();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      operationInFlight.current = false;
      setPending(false);
    }
  };

  const save = (item: QueuedBotMessage): void => {
    if (!editing || pending || item.id === busyId || item.state === "sending" || item.state === "cancelled") return;
    if (!editing.text.trim() && !item.attachments?.length) return;
    const draft = editing;
    // Keep the revision captured when editing began, so concurrent updates cannot be overwritten.
    void run(() => onUpdate(draft.id, draft.revision, draft.text), () => setEdit(null));
  };

  return (
    <section className="bot-queue-tray" role="region" aria-label={en ? "Queued messages" : "待发送消息队列"} aria-busy={pending}>
      <header className="bot-queue-tray__header">
        <button
          className="bot-queue-tray__toggle"
          type="button"
          aria-expanded={!collapsed}
          aria-controls={listId}
          disabled={editing !== null}
          title={collapsed ? (en ? "Expand queued messages" : "展开待发送消息") : (en ? "Collapse queued messages" : "收起待发送消息")}
          onClick={() => setCollapsed(!collapsed)}
        >
          <span className="bot-queue-tray__chevron" aria-hidden="true">{collapsed ? "▸" : "▾"}</span>
          <span>{en ? `Queued (${ordered.length})` : `待发送（${ordered.length} 条）`}</span>
          <span className="bot-queue-tray__toggle-hint" aria-hidden="true">{collapsed ? (en ? "Expand" : "展开") : (en ? "Collapse" : "收起")}</span>
        </button>
      </header>

      {pausedItems.length > 0 ? (
        <div className="bot-queue-tray__warning" role="status">
          <div>
            <strong>{en ? "Queue paused" : "队列已暂停"}</strong>
            {pauseReasons.map((reason) => <p key={reason}>{reason}</p>)}
          </div>
          <button type="button" disabled={!onResume || pending || Boolean(busyId) || editing !== null} onClick={() => {
            if (onResume) void run(onResume);
          }}>{en ? "Resume queue" : "继续队列"}</button>
        </div>
      ) : null}

      <ol id={listId} className="bot-queue-tray__list" hidden={collapsed}>
        {ordered.map((item, index) => {
          const label = agentBackendLabel(item.targetAgentId);
          const agentLabel = label === "Claude" ? "Claude Code" : label;
          const isEditing = editing?.id === item.id;
          const locked = pending || item.id === busyId || item.state === "sending" || item.state === "cancelled";
          const actionsDisabled = locked || editing !== null;
          const stateLabel = item.state in stateLabels ? stateLabels[item.state as keyof typeof stateLabels] : null;
          return (
            <li key={item.id} className="bot-queue-tray__item" aria-label={en ? `Queued message ${index + 1}, ${agentLabel}` : `第 ${index + 1} 条待发送消息，${agentLabel}`}>
              <span className="bot-queue-tray__order" aria-hidden="true">{index + 1}</span>
              <div className="bot-queue-tray__body">
                <div className="bot-queue-tray__meta">
                  <span className="bot-queue-tray__agent">{agentLabel}</span>
                  {stateLabel ? <span className={`bot-queue-tray__state bot-queue-tray__state--${item.state}`}>{stateLabel}</span> : null}
                </div>
                {isEditing ? (
                  <div className="bot-queue-tray__editor">
                    <textarea
                      autoFocus
                      aria-label={en ? `Edit queued message ${index + 1}` : `编辑第 ${index + 1} 条待发送消息`}
                      rows={3}
                      value={editing.text}
                      disabled={locked}
                      onChange={(event) => setEdit({ ...editing, text: event.target.value })}
                      onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing) return;
                        if (event.key === "Escape" && !pending) {
                          event.preventDefault();
                          event.stopPropagation();
                          setEdit(null);
                          setError("");
                        } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                          event.preventDefault();
                          event.stopPropagation();
                          save(item);
                        }
                      }}
                    />
                    <div className="bot-queue-tray__edit-actions">
                      <span className="bot-queue-tray__shortcut">{en ? "⌘ / Ctrl + Enter to save · Esc to cancel" : "⌘ / Ctrl + Enter 保存 · Esc 取消"}</span>
                      <button type="button" disabled={pending} onClick={() => { setEdit(null); setError(""); }}>{en ? "Cancel" : "取消"}</button>
                      <button className="bot-queue-tray__primary" type="button" disabled={locked || (!editing.text.trim() && !item.attachments?.length)} onClick={() => save(item)}>{en ? "Save" : "保存"}</button>
                    </div>
                  </div>
                ) : <p className="bot-queue-tray__preview">{item.text}</p>}
                <div className="bot-queue-tray__actions">
                  <button type="button" disabled={actionsDisabled} onClick={() => {
                    setError("");
                    setEdit({ id: item.id, revision: item.revision, text: item.text });
                  }}>{en ? "Edit" : "编辑"}</button>
                  {onMove && ordered.length > 1 ? <>
                    <button type="button" disabled={actionsDisabled || index === 0 || ordered[index - 1]?.state === "sending" || ordered[index - 1]?.id === busyId} onClick={() => {
                      const previous = ordered[index - 1];
                      if (previous) void run(() => onMove(item.id, previous.id, item.revision));
                    }}>{en ? "Move up" : "上移"}</button>
                    <button type="button" disabled={actionsDisabled || index === ordered.length - 1 || ordered[index + 1]?.state === "sending" || ordered[index + 1]?.id === busyId} onClick={() => {
                      // Removing this row shifts the next row left; insert before the one after it.
                      void run(() => onMove(item.id, ordered[index + 2]?.id ?? null, item.revision));
                    }}>{en ? "Move down" : "下移"}</button>
                  </> : null}
                  {onSendNow && (item.state === "queued" || item.state === "unconfirmed") ? (
                    <button className="bot-queue-tray__send" type="button" disabled={actionsDisabled} onClick={() => void run(() => onSendNow(item.id, item.revision))}>
                      {item.state === "unconfirmed" ? (en ? "Resend" : "重新发送") : canSteer ? (en ? "Steer current turn" : "补充当前轮") : (en ? "Send now" : "立即发送")}
                    </button>
                  ) : null}
                  <button className="bot-queue-tray__delete" type="button" disabled={actionsDisabled} onClick={() => void run(() => onCancel(item.id, item.revision))}>{en ? "Delete" : "删除"}</button>
                </div>
              </div>
            </li>
          );
        })}
      </ol>
      {error ? <p className="bot-queue-tray__error" role="alert">{en ? `Action failed: ${error}` : `操作失败：${error}`}</p> : null}
    </section>
  );
}
