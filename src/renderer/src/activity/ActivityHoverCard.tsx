// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// A thread's hover card (Orca's ActivityThreadHoverCardSummary): where it runs, which Agent, its
// state and when, and the Agent's latest reply, read only when the card opens. A Bot's ask shows
// its whole question instead. It floats beside the sidebar, which would clip it.
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { formatActivityModelLabel, type ActivityPreview } from "../../../shared/activity";
import type { Language } from "../../../shared/contracts";
import { overlayRoot } from "../overlay-root";
import { cachedActivityPreview, loadActivityPreview, previewable } from "./activity-preview";
import { activityAgentLabel, activityStatusLabel, formatActivityTime, type ActivityThread } from "./activity-threads";

const copy = {
  "zh-CN": { latest: "最新回复", loading: "正在读取…", none: "没有读到回复", ago: (text: string) => (text === "刚刚" ? text : `${text}前`) },
  en: { latest: "Latest reply", loading: "Reading…", none: "No reply to show", ago: (text: string) => (text === "now" ? "just now" : `${text} ago`) },
} as const;

const CARD_WIDTH = 300;

export function ActivityHoverCard({ thread, sessionTitle, anchor, language, now }: {
  thread: ActivityThread;
  sessionTitle?: string;
  anchor: DOMRect;
  language: Language;
  now: number;
}): React.JSX.Element {
  const t = copy[language];
  const canPreview = previewable(thread);
  const [preview, setPreview] = useState<ActivityPreview | undefined>(() => (canPreview ? cachedActivityPreview(thread) : undefined));
  useEffect(() => {
    if (!canPreview) return undefined;
    let current = true;
    setPreview(cachedActivityPreview(thread));
    void loadActivityPreview(thread).then((result) => {
      if (current) setPreview(result);
    });
    return () => {
      current = false;
    };
    // A new event of the same thread reads again; nothing else does.
  }, [canPreview, thread.key, thread.event]);

  const ago = formatActivityTime(thread.at, now, language);
  const fitsRight = anchor.right + 8 + CARD_WIDTH <= window.innerWidth - 8;
  const left = fitsRight ? anchor.right + 8 : Math.max(8, anchor.left - CARD_WIDTH - 8);
  const top = Math.max(8, Math.min(anchor.top, window.innerHeight - 220));
  const where = [thread.directoryPath ?? thread.directory, thread.hostName].filter(Boolean).join(" · ");
  const lines = thread.row ? (thread.row.lines?.length ? thread.row.lines : [thread.row.detail]) : [];
  const modelLabel = preview?.available && preview.model ? formatActivityModelLabel(preview.model) : "";
  const agentHead = [activityAgentLabel(thread.agent) || thread.title, modelLabel].filter(Boolean).join(" · ");
  const cardTitle = sessionTitle?.trim() || (preview?.available && preview.title ? preview.title : thread.title);

  return createPortal(
    <div className="activity-hover" role="tooltip" style={{ top, left, width: CARD_WIDTH }}>
      {where ? <div className="activity-hover__where">{where}</div> : null}
      <div className="activity-hover__head">
        <span className="activity-hover__agent">{agentHead}</span>
        <span className={`activity-hover__state activity-hover__state--${thread.status}`}>
          {activityStatusLabel(thread.status, language)}{ago ? ` · ${t.ago(ago)}` : ""}
        </span>
      </div>
      <strong className="activity-hover__title">{cardTitle}</strong>
      <span className="activity-hover__detail">{thread.detail}</span>
      {thread.statusExplanation ? <span className="activity-hover__line">{thread.statusExplanation}</span> : null}
      {lines.map((line, index) => <span key={index} className="activity-hover__line">{line}</span>)}
      {canPreview ? (
        <div className="activity-hover__preview">
          <small>{t.latest}</small>
          <p>{preview === undefined ? t.loading : preview.available ? preview.text : t.none}</p>
        </div>
      ) : null}
    </div>,
    overlayRoot(),
  );
}
