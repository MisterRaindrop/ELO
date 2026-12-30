import type { Language } from "../../../shared/contracts";
import "./attachments.css";

export interface AttachmentDropOverlayProps {
  active: boolean;
  language: Language;
  isRemoteHost?: boolean;
  hostName?: string;
  cloudTarget?: "Codex" | "AGY";
  /** Optional custom hint text (e.g. terminal path insertion hint). */
  hint?: string;
}

export function AttachmentDropOverlay({
  active,
  language,
  isRemoteHost = false,
  hostName,
  cloudTarget,
  hint,
}: AttachmentDropOverlayProps): React.JSX.Element | null {
  if (!active) return null;
  const zh = language !== "en";

  const title = hint ?? (
    cloudTarget
      ? (zh ? "云端模式仅支持添加图片" : "Cloud mode only supports image attachments")
      : isRemoteHost
        ? (zh
          ? `松开后上传至 ${hostName || "远端主机"} 并添加到对话`
          : `Drop to upload to ${hostName || "remote host"} and attach`)
        : (zh ? "松开以添加文件或文件夹" : "Drop to attach files or folders")
  );

  const sub = cloudTarget
    ? (zh ? "支持 PNG / JPEG / GIF / WebP 图片" : "Supports PNG, JPEG, GIF, or WebP images")
    : isRemoteHost
      ? (zh ? "自动暂存到目标主机 ~/.moshi/attachments/" : "Automatically staged under ~/.moshi/attachments/")
      : (zh ? "支持图片、视频、音频、文档与文件夹" : "Supports images, videos, audio, documents, and folders");

  return (
    <div
      className={`att-drop-overlay${cloudTarget ? " att-drop-overlay--cloud" : isRemoteHost ? " att-drop-overlay--remote" : ""}`}
      data-testid="attachment-drop-overlay"
      aria-live="polite"
    >
      <div className="att-drop-overlay__card">
        <div className="att-drop-overlay__icon" aria-hidden="true">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 16V4" />
            <path d="m7 9 5-5 5 5" />
            <path d="M4 16v2.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V16" />
          </svg>
        </div>
        <div className="att-drop-overlay__title">{title}</div>
        <div className="att-drop-overlay__sub">{sub}</div>
      </div>
    </div>
  );
}
