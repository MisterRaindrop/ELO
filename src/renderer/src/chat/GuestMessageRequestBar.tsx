import { useState } from "react";
import type { Language } from "../../../shared/contracts";
import type {
  GuestAttachmentMeta,
  GuestLinkTransport,
  PendingGuestMessage,
} from "./GuestShareModal";

export interface GuestMessageRequestBarProps {
  pendingMessages: readonly PendingGuestMessage[];
  language: Language;
  transport?: Pick<GuestLinkTransport, "approveMessage" | "dismissMessage">;
  onApproveMessage?(message: PendingGuestMessage): void | Promise<void>;
  onDismissMessage?(message: PendingGuestMessage): void | Promise<void>;
}

const copy = {
  "zh-CN": {
    region: "待审核访客消息",
    heading: (count: number) => `访客消息请求 (${count})`,
    notice: "访客消息不会自动执行，请审阅后再决定是否发送。",
    defaultAuthor: "访客",
    approve: "批准并发送",
    approving: "批准中…",
    dismiss: "忽略",
    dismissing: "忽略中…",
    attachments: (count: number, size: string) => `${count} 个附件 · ${size}`,
  },
  en: {
    region: "Guest message approval requests",
    heading: (count: number) => `Guest message request${count === 1 ? "" : "s"} (${count})`,
    notice: "Guest messages never auto-execute. Review before sending.",
    defaultAuthor: "Guest",
    approve: "Approve & Send",
    approving: "Approving…",
    dismiss: "Dismiss",
    dismissing: "Dismissing…",
    attachments: (count: number, size: string) =>
      `${count} attachment${count === 1 ? "" : "s"} · ${size}`,
  },
} as const;

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function summarizeAttachments(
  attachments: readonly GuestAttachmentMeta[],
  language: Language,
): { summary: string; names: string } | null {
  if (attachments.length === 0) return null;
  const totalBytes = attachments.reduce((sum, item) => sum + Math.max(0, item.sizeBytes), 0);
  const t = copy[language] ?? copy.en;
  return {
    summary: t.attachments(attachments.length, formatBytes(totalBytes)),
    names: attachments.map((item) => item.name).join(", "),
  };
}

function formatMessageTime(receivedAt: number, language: Language): string {
  if (!Number.isFinite(receivedAt) || receivedAt <= 0) return "";
  return new Date(receivedAt).toLocaleTimeString(language === "zh-CN" ? "zh-CN" : "en-US", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function GuestMessageRequestBar({
  pendingMessages,
  language,
  transport,
  onApproveMessage,
  onDismissMessage,
}: GuestMessageRequestBarProps): React.JSX.Element | null {
  const t = copy[language] ?? copy.en;
  const [busyState, setBusyState] = useState<{ id: string; action: "approve" | "dismiss" } | null>(null);
  const [error, setError] = useState("");

  if (pendingMessages.length === 0) return null;

  const handleApprove = async (message: PendingGuestMessage): Promise<void> => {
    setBusyState({ id: message.id, action: "approve" });
    setError("");
    try {
      const approved = transport ? await transport.approveMessage(message.id) : { ...message, status: "approved" as const };
      await onApproveMessage?.(approved);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusyState(null);
    }
  };

  const handleDismiss = async (message: PendingGuestMessage): Promise<void> => {
    setBusyState({ id: message.id, action: "dismiss" });
    setError("");
    try {
      const dismissed = transport ? await transport.dismissMessage(message.id) : { ...message, status: "dismissed" as const };
      await onDismissMessage?.(dismissed);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusyState(null);
    }
  };

  return (
    <section
      className="guest-request-bar"
      aria-label={t.region}
      data-testid="guest-message-request-bar"
    >
      <header className="guest-request-bar__head">
        <div className="guest-request-bar__title">
          <span className="guest-request-bar__dot" aria-hidden="true" />
          <strong>{t.heading(pendingMessages.length)}</strong>
          <span className="guest-request-bar__notice">{t.notice}</span>
        </div>
      </header>

      {error ? (
        <p className="guest-request-bar__error" role="alert">
          {error}
        </p>
      ) : null}

      <ul className="guest-request-bar__list">
        {pendingMessages.map((message) => {
          const author = message.authorName?.trim() || t.defaultAuthor;
          const time = formatMessageTime(message.receivedAt, language);
          const attachmentInfo = summarizeAttachments(message.attachments, language);
          const isBusy = busyState?.id === message.id;
          const anyBusy = busyState !== null;

          return (
            <li
              key={message.id}
              className="guest-request-bar__item"
              data-testid={`guest-request-item-${message.id}`}
            >
              <div className="guest-request-bar__body">
                <div className="guest-request-bar__meta">
                  <span className="guest-request-bar__author">{author}</span>
                  {time ? <time className="guest-request-bar__time">{time}</time> : null}
                  {attachmentInfo ? (
                    <span
                      className="guest-request-bar__attachments"
                      title={attachmentInfo.names}
                      data-testid={`guest-request-attachments-${message.id}`}
                    >
                      {attachmentInfo.summary}
                    </span>
                  ) : null}
                </div>
                {message.text ? (
                  <p className="guest-request-bar__text">{message.text}</p>
                ) : null}
              </div>

              <div className="guest-request-bar__actions">
                <button
                  type="button"
                  className="guest-request-bar__btn guest-request-bar__btn--approve"
                  disabled={anyBusy}
                  onClick={() => void handleApprove(message)}
                >
                  {isBusy && busyState.action === "approve" ? t.approving : t.approve}
                </button>
                <button
                  type="button"
                  className="guest-request-bar__btn guest-request-bar__btn--dismiss"
                  disabled={anyBusy}
                  onClick={() => void handleDismiss(message)}
                >
                  {isBusy && busyState.action === "dismiss" ? t.dismissing : t.dismiss}
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
