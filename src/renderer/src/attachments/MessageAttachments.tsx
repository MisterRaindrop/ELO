import { useMemo, useState } from "react";
import {
  fileExtension,
  formatAttachmentDuration,
  formatAttachmentSize,
  type MessageAttachmentSummary,
} from "../../../shared/attachments";
import type { Language } from "../../../shared/contracts";
import { ImageLightbox } from "../components/ImageLightbox";
import { defaultAttachmentClient } from "./attachment-client";
import { truncateFilenamePreservingExt } from "./drop-utils";
import "./attachments.css";

export interface MessageAttachmentsProps {
  attachments?: readonly MessageAttachmentSummary[];
  language: Language;
  onOpenFile?(filePath: string, line?: number): void;
}

function chipBadge(item: MessageAttachmentSummary): string {
  const ext = fileExtension(item.name).toUpperCase();
  if (ext && ext.length <= 5) return ext;
  switch (item.category) {
    case "pdf": return "PDF";
    case "audio": return "AUD";
    case "video": return "VID";
    case "font": return "Aa";
    case "code": return "</>";
    case "archive": return "ZIP";
    case "spreadsheet": return "XLS";
    case "document": return "DOC";
    default: return "FILE";
  }
}

export function MessageAttachments({
  attachments,
  language,
  onOpenFile,
}: MessageAttachmentsProps): React.JSX.Element | null {
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const zh = language !== "en";

  const imageSummaries = useMemo(
    () => (attachments ?? []).filter((item) => item.kind === "image" && Boolean(item.thumbnailDataUrl)),
    [attachments],
  );

  if (!attachments || attachments.length === 0) return null;

  const handleOpen = (item: MessageAttachmentSummary): void => {
    if (item.kind === "image" && item.thumbnailDataUrl) {
      const idx = imageSummaries.findIndex((candidate) => candidate.id === item.id);
      if (idx >= 0) {
        setLightboxIndex(idx);
        return;
      }
    }
    if (item.hostPath) {
      if (onOpenFile) {
        onOpenFile(item.hostPath);
      } else {
        void defaultAttachmentClient.openLocal({ localPath: item.hostPath });
      }
    }
  };

  return (
    <div className="msg-att-list" data-testid="message-attachments">
      {attachments.map((item) => {
        const clickable = Boolean((item.kind === "image" && item.thumbnailDataUrl) || item.hostPath);
        const title = item.hostPath ? `${item.name} (${item.hostPath})` : item.name;
        const sizeText = item.sizeBytes > 0 ? formatAttachmentSize(item.sizeBytes) : "";
        const durationText = item.durationMs ? formatAttachmentDuration(item.durationMs) : "";

        if (item.kind === "image" && item.thumbnailDataUrl) {
          return (
            <button
              key={item.id}
              type="button"
              className="msg-att-thumb"
              title={title}
              aria-label={zh ? `查看附件图片 ${item.name}` : `Preview attached image ${item.name}`}
              onClick={() => handleOpen(item)}
            >
              <img src={item.thumbnailDataUrl} alt={item.name} />
            </button>
          );
        }

        if (item.kind === "video" && item.thumbnailDataUrl) {
          return (
            <button
              key={item.id}
              type="button"
              className="msg-att-thumb msg-att-thumb--video"
              title={title}
              disabled={!clickable}
              aria-label={zh ? `打开视频 ${item.name}` : `Open video ${item.name}`}
              onClick={() => handleOpen(item)}
            >
              <img src={item.thumbnailDataUrl} alt={item.name} />
              <span className="msg-att-thumb__play" aria-hidden="true">▶</span>
              {durationText ? <span className="msg-att-thumb__dur">{durationText}</span> : null}
            </button>
          );
        }

        return (
          <button
            key={item.id}
            type="button"
            className={`msg-att-chip msg-att-chip--${item.category}`}
            title={title}
            disabled={!clickable}
            onClick={() => handleOpen(item)}
          >
            <span className={`msg-att-chip__badge att-badge--${item.category}`} aria-hidden="true">
              {item.kind === "folder" ? (
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3.5 7.5a2 2 0 0 1 2-2h4.2l2 2.2h6.8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />
                </svg>
              ) : chipBadge(item)}
            </span>
            <span className="msg-att-chip__text">
              <span className="msg-att-chip__name">{truncateFilenamePreservingExt(item.name, 18)}</span>
              <span className="msg-att-chip__meta">
                {item.kind === "folder"
                  ? [
                    item.entryCount !== undefined
                      ? (zh ? `${item.entryCount} 项` : `${item.entryCount} items`)
                      : "",
                    sizeText,
                  ].filter(Boolean).join(" · ")
                  : [sizeText, durationText].filter(Boolean).join(" · ")}
              </span>
            </span>
          </button>
        );
      })}

      {lightboxIndex !== null && imageSummaries.length > 0 ? (
        <ImageLightbox
          images={imageSummaries.map((img) => ({
            src: img.thumbnailDataUrl!,
            name: img.name,
            alt: img.name,
          }))}
          index={lightboxIndex}
          language={language}
          onIndexChange={setLightboxIndex}
          onClose={() => setLightboxIndex(null)}
        />
      ) : null}
    </div>
  );
}
