// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// A structured chat's turn cut short, above the message box: what happened (Moshi's words), the
// button that picks it up (继续, or 重试 for a failed turn), and while Moshi will continue it by
// itself, when, with 现在继续 and 不自动继续 — Orca's interrupted-continue row and usage-limit row.
import { useState } from "react";
import type { Language } from "../../../shared/contracts";
import type { ChatFeed, ChatSnapshot } from "./chat-feed";

const copy = {
  "zh-CN": {
    continue: "继续",
    retry: "重试",
    now: "现在继续",
    cancel: "不自动继续",
    busy: "正在继续…",
    region: "中断的这一轮",
  },
  en: {
    continue: "Continue",
    retry: "Retry",
    now: "Continue now",
    cancel: "Don't continue automatically",
    busy: "Continuing…",
    region: "Cut-off turn",
  },
} as const;

export function ChatRecoveryBar({
  snapshot,
  feed,
  language,
}: {
  snapshot: ChatSnapshot | undefined;
  feed: ChatFeed;
  language: Language;
}): React.JSX.Element | null {
  const t = copy[language] ?? copy["zh-CN"];
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const recovery = snapshot?.recovery;
  if (!recovery || !feed.recover) return null;
  const act = (action: "now" | "cancel"): void => {
    setBusy(true);
    setError("");
    void feed.recover!(action)
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)))
      .finally(() => setBusy(false));
  };
  return (
    <div
      className={`chat-recovery chat-recovery--${recovery.kind}`}
      data-chat="card"
      role="status"
      aria-label={t.region}
    >
      <span className="chat-recovery__text">{recovery.text}</span>
      {error ? (
        <span className="chat-recovery__error" role="alert">
          {error}
        </span>
      ) : null}
      <span className="chat-recovery__actions">
        {recovery.continueAt ? (
          <button type="button" disabled={busy} onClick={() => act("cancel")}>
            {t.cancel}
          </button>
        ) : null}
        <button type="button" className="primary" disabled={busy} onClick={() => act("now")}>
          {busy ? t.busy : recovery.continueAt ? t.now : recovery.action === "retry" ? t.retry : t.continue}
        </button>
      </span>
    </div>
  );
}
