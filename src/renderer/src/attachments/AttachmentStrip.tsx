import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ATTACHMENT_MAX_ITEMS,
  ATTACHMENT_MAX_PREVIEW_BYTES,
  fileExtension,
  formatAttachmentDuration,
  formatAttachmentSize,
  type AttachmentCategory,
  type ComposerAttachment,
} from "../../../shared/attachments";
import type { Language } from "../../../shared/contracts";
import { ImageLightbox } from "../components/ImageLightbox";
import { defaultAttachmentClient, type AttachmentClientApi } from "./attachment-client";
import { truncateFilenamePreservingExt } from "./drop-utils";
import "./attachments.css";

export interface AttachmentStripProps {
  items: readonly ComposerAttachment[];
  language: Language;
  disabled?: boolean;
  visible?: boolean;
  maxItems?: number;
  onRemove(id: string): void;
  onCancel?(id: string): void;
  onRetry?(id: string): void;
  getLocalFile?(id: string): File | undefined;
  client?: Partial<AttachmentClientApi>;
}

const stripCopy = {
  "zh-CN": {
    imageCount: (count: number, max: number) => `${count} / ${max} 张图片`,
    attachmentCount: (count: number, max: number) => `${count} / ${max} 个附件`,
    uploadingSummary: (count: number) => `正在上传 ${count} 项…`,
    removeImage: "移去图片",
    removeAttachment: "移去附件",
    cancelUpload: "取消上传",
    retry: "重试",
    previewImage: "放大查看图片",
    previewVideo: "预览视频",
    previewAudio: "预览音频",
    previewFolder: "查看文件夹内容",
    openFile: "打开文件",
    image: "图片",
    items: (n: number) => `${n} 项`,
    remoteReady: (path: string) => `已上传至远端：${path}`,
    expired: "已失效，请重选",
    closePreview: "关闭预览",
    openSystemPlayer: "用系统播放器打开",
    revealInFinder: "在 Finder 中打开",
    openLocally: "用默认应用打开",
    videoTooLarge: "视频体积较大，建议使用系统播放器打开观看。",
    previewUnavailable: "当前无法内置预览，可使用系统应用打开。",
    folderContents: "目录预览",
    folderEmpty: "该文件夹暂无可展示条目。",
    moreEntries: (n: number) => `还有 ${n} 项…`,
    loadingPreview: "正在加载预览…",
  },
  en: {
    imageCount: (count: number, max: number) => `${count} / ${max} images`,
    attachmentCount: (count: number, max: number) => `${count} / ${max} attachments`,
    uploadingSummary: (count: number) => `Uploading ${count}…`,
    removeImage: "Remove image",
    removeAttachment: "Remove attachment",
    cancelUpload: "Cancel upload",
    retry: "Retry",
    previewImage: "Preview image",
    previewVideo: "Preview video",
    previewAudio: "Preview audio",
    previewFolder: "Inspect folder contents",
    openFile: "Open file",
    image: "Image",
    items: (n: number) => `${n} ${n === 1 ? "item" : "items"}`,
    remoteReady: (path: string) => `Uploaded to remote: ${path}`,
    expired: "Expired — re-attach",
    closePreview: "Close preview",
    openSystemPlayer: "Open in system player",
    revealInFinder: "Reveal in Finder",
    openLocally: "Open with default app",
    videoTooLarge: "This video is large; open it with your system player for smooth playback.",
    previewUnavailable: "Inline preview unavailable. Open it with the default app instead.",
    folderContents: "Folder preview",
    folderEmpty: "No entries to preview in this folder.",
    moreEntries: (n: number) => `+${n} more…`,
    loadingPreview: "Loading preview…",
  },
} as const;

function badgeTextForFile(item: Pick<ComposerAttachment, "category" | "name">): string {
  const ext = fileExtension(item.name).toUpperCase();
  if (ext && ext.length <= 5) return ext;
  switch (item.category) {
    case "pdf": return "PDF";
    case "audio": return "AUD";
    case "font": return "Aa";
    case "code": return "</>";
    case "archive": return "ZIP";
    case "spreadsheet": return "XLS";
    case "document": return "DOC";
    default: return "FILE";
  }
}

function categoryToneClass(category: AttachmentCategory): string {
  return `att-badge--${category}`;
}

function FolderGlyph(): React.JSX.Element {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.5 7.5a2 2 0 0 1 2-2h4.2l2 2.2h6.8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />
    </svg>
  );
}

function FilmGlyph(): React.JSX.Element {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="5" width="18" height="14" rx="2.5" />
      <path d="M7 5v14M17 5v14M3 9.5h4M3 14.5h4M17 9.5h4M17 14.5h4" />
    </svg>
  );
}

function PlayGlyph(): React.JSX.Element {
  return (
    <svg width="8" height="8" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M7 5.5v13l11-6.5z" />
    </svg>
  );
}

export function AttachmentStrip({
  items,
  language,
  disabled = false,
  visible = true,
  maxItems = ATTACHMENT_MAX_ITEMS,
  onRemove,
  onCancel,
  onRetry,
  getLocalFile,
  client: clientOverrides,
}: AttachmentStripProps): React.JSX.Element | null {
  const t = stripCopy[language === "en" ? "en" : "zh-CN"];
  const client = useMemo(
    () => ({ ...defaultAttachmentClient, ...clientOverrides }),
    [clientOverrides],
  );

  const imageItems = useMemo(
    () => items.filter((item) => item.kind === "image" && Boolean(item.previewUrl)),
    [items],
  );
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [previewModalItem, setPreviewModalItem] = useState<ComposerAttachment | null>(null);

  useEffect(() => {
    if (!visible) {
      setLightboxIndex(null);
      setPreviewModalItem(null);
    }
  }, [visible]);

  useEffect(() => {
    if (previewModalItem && !items.some((item) => item.id === previewModalItem.id)) {
      setPreviewModalItem(null);
    }
  }, [items, previewModalItem]);

  if (!items.length) return null;

  const allImages = items.every((item) => item.kind === "image");
  const uploadingCount = items.filter((item) => item.status === "uploading").length;

  const handleCardActivate = (item: ComposerAttachment): void => {
    if (item.kind === "image" && item.previewUrl) {
      const idx = imageItems.findIndex((candidate) => candidate.id === item.id);
      if (idx >= 0) {
        setLightboxIndex(idx);
        return;
      }
    }
    if (item.kind === "video" || item.kind === "folder" || item.kind === "audio") {
      setPreviewModalItem(item);
      return;
    }
    if (item.localPath) {
      void client.openLocal({ localPath: item.localPath });
    }
  };

  return (
    <div className="att-strip" data-testid="attachment-strip">
      <div className="att-strip__meta">
        <span className="att-strip__count">
          {allImages ? t.imageCount(items.length, maxItems) : t.attachmentCount(items.length, maxItems)}
        </span>
        {uploadingCount > 0 ? (
          <span className="att-strip__uploading">{t.uploadingSummary(uploadingCount)}</span>
        ) : null}
      </div>

      <div className="att-strip__list">
        {items.map((item) => {
          const isUploading = item.status === "uploading";
          const isError = item.status === "error";
          const isExpired = item.status === "expired";
          const isRemoteReady = item.status === "ready" && item.remote === true && Boolean(item.stagedPath);
          const pct = typeof item.progress === "number" ? Math.max(0, Math.min(100, Math.round(item.progress))) : undefined;
          const removeLabel = isUploading
            ? t.cancelUpload
            : item.kind === "image"
              ? t.removeImage
              : t.removeAttachment;
          const cardTooltip = isError
            ? (item.error || item.name)
            : isRemoteReady
              ? t.remoteReady(item.stagedPath!)
              : item.largeWarning
                ? `${item.name} — ${item.largeWarning}`
                : item.localPath ?? item.name;

          const cardClass = [
            "att-card",
            `att-card--${item.kind === "image" ? "image" : item.kind === "video" ? "video" : item.kind === "folder" ? "folder" : "file"}`,
            isUploading ? "att-card--uploading" : "",
            isError ? "att-card--error" : "",
            isExpired ? "att-card--expired" : "",
          ].filter(Boolean).join(" ");

          return (
            <div
              key={item.id}
              className={cardClass}
              data-testid={`attachment-card-${item.kind}`}
              data-attachment-id={item.id}
              data-status={item.status}
              data-remote={item.remote ? "true" : undefined}
              title={cardTooltip}
            >
              {item.kind === "image" ? (
                <button
                  type="button"
                  className="att-card__hit att-card__hit--image"
                  aria-label={`${t.previewImage}: ${item.name || t.image}`}
                  onClick={() => handleCardActivate(item)}
                >
                  {item.previewUrl ? (
                    <img src={item.previewUrl} alt={item.name || t.image} className="att-card__img" />
                  ) : (
                    <span className="att-card__placeholder-badge">{badgeTextForFile(item)}</span>
                  )}
                </button>
              ) : item.kind === "video" ? (
                <button
                  type="button"
                  className="att-card__hit att-card__hit--video"
                  aria-label={`${t.previewVideo}: ${item.name}`}
                  onClick={() => handleCardActivate(item)}
                >
                  {item.previewUrl ? (
                    <img src={item.previewUrl} alt={item.name} className="att-card__img" />
                  ) : (
                    <span className="att-card__video-fallback"><FilmGlyph /></span>
                  )}
                  <span className="att-card__play-badge" aria-hidden="true"><PlayGlyph /></span>
                  {item.durationMs ? (
                    <span className="att-card__duration">{formatAttachmentDuration(item.durationMs)}</span>
                  ) : null}
                </button>
              ) : item.kind === "folder" ? (
                <button
                  type="button"
                  className="att-card__hit att-card__hit--chip"
                  aria-label={`${t.previewFolder}: ${item.name}`}
                  onClick={() => handleCardActivate(item)}
                >
                  <span className="att-badge att-badge--folder"><FolderGlyph /></span>
                  <span className="att-card__info">
                    <span className="att-card__name">
                      {item.name}
                      {item.largeWarning ? <span className="att-card__warn-dot" title={item.largeWarning}>!</span> : null}
                    </span>
                    <span className="att-card__sub">
                      {isError
                        ? (item.error || "Error")
                        : isExpired
                          ? t.expired
                          : [
                            item.entryCount !== undefined ? t.items(item.entryCount) : "",
                            item.sizeBytes > 0 ? formatAttachmentSize(item.sizeBytes) : "",
                          ].filter(Boolean).join(" · ") || "Folder"}
                    </span>
                  </span>
                </button>
              ) : (
                <button
                  type="button"
                  className="att-card__hit att-card__hit--chip"
                  aria-label={`${item.kind === "audio" ? t.previewAudio : t.openFile}: ${item.name}`}
                  onClick={() => handleCardActivate(item)}
                >
                  <span className={`att-badge ${categoryToneClass(item.category)}`}>
                    {badgeTextForFile(item)}
                  </span>
                  <span className="att-card__info">
                    <span className="att-card__name">{truncateFilenamePreservingExt(item.name, 15)}</span>
                    <span className="att-card__sub">
                      {isError
                        ? (item.error || "Error")
                        : isExpired
                          ? t.expired
                          : [
                            item.sizeBytes > 0 ? formatAttachmentSize(item.sizeBytes) : "",
                            item.durationMs ? formatAttachmentDuration(item.durationMs) : "",
                          ].filter(Boolean).join(" · ") || item.category.toUpperCase()}
                    </span>
                  </span>
                </button>
              )}

              {isUploading ? (
                <>
                  {pct !== undefined ? (
                    <span className="att-card__pct" data-testid="attachment-progress-pct">{pct}%</span>
                  ) : null}
                  <span className="att-card__progress-track" aria-hidden="true">
                    <span
                      className="att-card__progress-fill"
                      style={{ width: `${Math.max(8, pct ?? 15)}%` }}
                    />
                  </span>
                </>
              ) : null}

              {isRemoteReady ? (
                <span
                  className="att-card__remote-dot"
                  data-testid="attachment-remote-ready"
                  title={t.remoteReady(item.stagedPath!)}
                  aria-label={t.remoteReady(item.stagedPath!)}
                />
              ) : null}

              {isError && onRetry ? (
                <button
                  type="button"
                  className="att-card__retry"
                  disabled={disabled}
                  onClick={(event) => {
                    event.stopPropagation();
                    onRetry(item.id);
                  }}
                >
                  {t.retry}
                </button>
              ) : null}

              <button
                type="button"
                className="att-card__remove"
                disabled={disabled && !isUploading}
                aria-label={removeLabel}
                title={removeLabel}
                onClick={(event) => {
                  event.stopPropagation();
                  if (isUploading && onCancel) {
                    onCancel(item.id);
                  } else {
                    onRemove(item.id);
                  }
                }}
              >
                ×
              </button>
            </div>
          );
        })}
      </div>

      {visible && lightboxIndex !== null && imageItems.length > 0 ? (
        <ImageLightbox
          images={imageItems.map((img) => ({
            src: img.previewUrl!,
            name: img.name || t.image,
            alt: img.name || t.image,
          }))}
          index={lightboxIndex}
          language={language}
          onIndexChange={setLightboxIndex}
          onClose={() => setLightboxIndex(null)}
        />
      ) : null}

      {visible && previewModalItem ? (
        <AttachmentPreviewModal
          item={previewModalItem}
          language={language}
          localFile={getLocalFile?.(previewModalItem.id)}
          client={client}
          onClose={() => setPreviewModalItem(null)}
        />
      ) : null}
    </div>
  );
}

function AttachmentPreviewModal({
  item,
  language,
  localFile,
  client,
  onClose,
}: {
  item: ComposerAttachment;
  language: Language;
  localFile?: File;
  client: AttachmentClientApi;
  onClose(): void;
}): React.JSX.Element {
  const t = stripCopy[language === "en" ? "en" : "zh-CN"];
  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const [tooLarge, setTooLarge] = useState(
    (item.kind === "video" || item.kind === "audio") && item.sizeBytes > ATTACHMENT_MAX_PREVIEW_BYTES,
  );
  const [loading, setLoading] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    closeRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  useEffect(() => {
    if (item.kind !== "video" && item.kind !== "audio") return;
    if (item.sizeBytes > ATTACHMENT_MAX_PREVIEW_BYTES) {
      setTooLarge(true);
      return;
    }
    let active = true;
    let ownedBlobUrl: string | undefined;

    if (localFile && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
      ownedBlobUrl = URL.createObjectURL(localFile);
      setMediaUrl(ownedBlobUrl);
      return () => {
        if (ownedBlobUrl) URL.revokeObjectURL(ownedBlobUrl);
      };
    }

    if (item.localPath) {
      setLoading(true);
      void client.readPreview({ localPath: item.localPath }).then((res) => {
        if (!active) return;
        setLoading(false);
        if (res?.tooLarge) {
          setTooLarge(true);
        } else if (res?.dataUrl) {
          setMediaUrl(res.dataUrl);
        }
      });
    }
    return () => {
      active = false;
      if (ownedBlobUrl) URL.revokeObjectURL(ownedBlobUrl);
    };
  }, [client, item.kind, item.localPath, item.sizeBytes, localFile]);

  const handleOpenLocal = (): void => {
    if (!item.localPath) return;
    void client.openLocal({ localPath: item.localPath });
  };

  const remainingEntries = item.entryCount !== undefined && item.sampleEntries
    ? Math.max(0, item.entryCount - item.sampleEntries.length)
    : 0;

  return createPortal(
    <div
      className="att-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={item.name}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="att-modal">
        <header className="att-modal__head">
          <div className="att-modal__title-wrap">
            <strong className="att-modal__title" title={item.name}>{item.name}</strong>
            <span className="att-modal__meta">
              {[
                item.kind === "folder" && item.entryCount !== undefined ? t.items(item.entryCount) : "",
                item.sizeBytes > 0 ? formatAttachmentSize(item.sizeBytes) : "",
                item.durationMs ? formatAttachmentDuration(item.durationMs) : "",
              ].filter(Boolean).join(" · ")}
            </span>
          </div>
          <button
            ref={closeRef}
            type="button"
            className="att-modal__close"
            aria-label={t.closePreview}
            onClick={onClose}
          >
            ×
          </button>
        </header>

        <div className="att-modal__body">
          {item.kind === "video" ? (
            tooLarge ? (
              <div className="att-modal__notice">
                {item.previewUrl ? (
                  <img src={item.previewUrl} alt={item.name} className="att-modal__poster" />
                ) : (
                  <div className="att-modal__big-icon"><FilmGlyph /></div>
                )}
                <p>{t.videoTooLarge}</p>
              </div>
            ) : loading ? (
              <p className="att-modal__loading">{t.loadingPreview}</p>
            ) : mediaUrl ? (
              <video className="att-modal__video" controls playsInline src={mediaUrl} poster={item.previewUrl} />
            ) : (
              <div className="att-modal__notice">
                {item.previewUrl ? <img src={item.previewUrl} alt={item.name} className="att-modal__poster" /> : null}
                <p>{t.previewUnavailable}</p>
              </div>
            )
          ) : item.kind === "audio" ? (
            loading ? (
              <p className="att-modal__loading">{t.loadingPreview}</p>
            ) : mediaUrl ? (
              <audio className="att-modal__audio" controls src={mediaUrl} />
            ) : (
              <p className="att-modal__notice">{t.previewUnavailable}</p>
            )
          ) : (
            <div className="att-modal__folder">
              {item.largeWarning ? <div className="att-modal__warn" role="status">{item.largeWarning}</div> : null}
              <div className="att-modal__section-label">{t.folderContents}</div>
              {item.sampleEntries && item.sampleEntries.length > 0 ? (
                <ul className="att-modal__entries">
                  {item.sampleEntries.map((entry) => (
                    <li key={entry}>{entry}</li>
                  ))}
                  {remainingEntries > 0 ? (
                    <li className="att-modal__entries-more">{t.moreEntries(remainingEntries)}</li>
                  ) : null}
                </ul>
              ) : (
                <p className="att-modal__empty">{t.folderEmpty}</p>
              )}
            </div>
          )}
        </div>

        <footer className="att-modal__foot">
          {item.stagedPath ? (
            <span className="att-modal__path" title={item.stagedPath}>{item.stagedPath}</span>
          ) : item.localPath ? (
            <span className="att-modal__path" title={item.localPath}>{item.localPath}</span>
          ) : <span />}
          {item.localPath ? (
            <button type="button" className="att-modal__action" onClick={handleOpenLocal}>
              {item.kind === "video"
                ? t.openSystemPlayer
                : item.kind === "folder"
                  ? t.revealInFinder
                  : t.openLocally}
            </button>
          ) : null}
        </footer>
      </div>
    </div>,
    document.body,
  );
}
