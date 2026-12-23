import type React from "react";
import { useState } from "react";
import { ipcChannels, type Language } from "../../../shared/contracts";
import {
  defaultWindowSnapShotSettings,
  formatSnapShotForPrompt,
  windowSnapshotChannels,
  type CapturedWindowSnapShot,
  type SnapShotPermissionStatus,
  type SnapShotWindow,
  type WindowSnapShotSettings,
} from "../../../shared/window-snapshots";
import "./snapshot-capture-chip.css";

export type SnapShotInvoke = <T = unknown>(channel: string, payload?: unknown) => Promise<T>;

export interface SnapShotClient {
  getSettings(): Promise<WindowSnapShotSettings>;
  setSettings(patch: Partial<WindowSnapShotSettings>): Promise<WindowSnapShotSettings>;
  checkPermissions(): Promise<SnapShotPermissionStatus>;
  listWindows(): Promise<SnapShotWindow[]>;
  captureFrontmost(): Promise<CapturedWindowSnapShot | null>;
  captureWindow(windowId: string): Promise<CapturedWindowSnapShot | null>;
}

interface ElectronApiLike {
  invoke?: SnapShotInvoke;
  windowSnapshots?: Partial<SnapShotClient>;
}

export function resolveSnapShotInvoke(invoke?: SnapShotInvoke): SnapShotInvoke | undefined {
  if (invoke) return invoke;
  if (typeof window === "undefined") return undefined;
  const electronApi = (window as unknown as { electronAPI?: ElectronApiLike }).electronAPI;
  if (typeof electronApi?.invoke === "function") {
    return (channel, payload) => electronApi.invoke!(channel, payload);
  }
  if (typeof window.moshi?.invoke === "function") {
    return (channel, payload) => window.moshi.invoke(channel, payload);
  }
  return undefined;
}

export function resolveSnapShotClient(
  client?: Partial<SnapShotClient>,
  invoke?: SnapShotInvoke,
): SnapShotClient | undefined {
  const caller = resolveSnapShotInvoke(invoke);
  const apiDirect =
    typeof window !== "undefined"
      ? (window as unknown as { electronAPI?: ElectronApiLike }).electronAPI?.windowSnapshots
      : undefined;

  const hasAny = Boolean(client || apiDirect || caller);
  if (!hasAny) return undefined;

  const fallbackInvoke = <T,>(channel: string, payload?: unknown): Promise<T> => {
    if (!caller) {
      return Promise.reject(new Error(`Window SnapShots IPC unavailable for ${channel}`));
    }
    return caller<T>(channel, payload);
  };

  return {
    getSettings: () =>
      client?.getSettings?.()
      ?? apiDirect?.getSettings?.()
      ?? (caller
        ? caller<WindowSnapShotSettings>(windowSnapshotChannels.getSettings)
        : Promise.resolve({ ...defaultWindowSnapShotSettings })),
    setSettings: (patch) =>
      client?.setSettings?.(patch)
      ?? apiDirect?.setSettings?.(patch)
      ?? fallbackInvoke<WindowSnapShotSettings>(windowSnapshotChannels.setSettings, patch),
    checkPermissions: () =>
      client?.checkPermissions?.()
      ?? apiDirect?.checkPermissions?.()
      ?? fallbackInvoke<SnapShotPermissionStatus>(windowSnapshotChannels.checkPermissions),
    listWindows: () =>
      client?.listWindows?.()
      ?? apiDirect?.listWindows?.()
      ?? fallbackInvoke<SnapShotWindow[]>(windowSnapshotChannels.listWindows),
    captureFrontmost: () =>
      client?.captureFrontmost?.()
      ?? apiDirect?.captureFrontmost?.()
      ?? fallbackInvoke<CapturedWindowSnapShot | null>(windowSnapshotChannels.captureFrontmost),
    captureWindow: (windowId) =>
      client?.captureWindow?.(windowId)
      ?? apiDirect?.captureWindow?.(windowId)
      ?? fallbackInvoke<CapturedWindowSnapShot | null>(windowSnapshotChannels.captureWindow, { windowId }),
  };
}

export function cleanSnapShotError(reason: unknown): string {
  const raw = reason instanceof Error ? reason.message : String(reason);
  return raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");
}

const copy = {
  "zh-CN": {
    inspect: "查看详情",
    collapse: "收起",
    remove: "移除快照",
    axCaptured: "含辅助文本",
    axTruncated: "文本已截断",
    axTimeout: "辅助文本超时",
    axDenied: "未授权辅助功能",
    axUnavailable: "无辅助文本",
    promptPreview: "Prompt 附件预览",
    copyPrompt: "复制上下文",
    copiedPrompt: "已复制",
    captureButton: "捕获前台窗口",
    capturing: "捕获中…",
    noWindow: "未找到可捕获的前台窗口。",
    unavailable: "当前环境不支持窗口快照。",
  },
  en: {
    inspect: "Inspect",
    collapse: "Hide",
    remove: "Remove snapshot",
    axCaptured: "AX Text",
    axTruncated: "Truncated",
    axTimeout: "AX Timeout",
    axDenied: "AX Denied",
    axUnavailable: "No AX Text",
    promptPreview: "Prompt attachment preview",
    copyPrompt: "Copy context",
    copiedPrompt: "Copied",
    captureButton: "Capture Frontmost Window",
    capturing: "Capturing…",
    noWindow: "No capturable frontmost window was found.",
    unavailable: "Window SnapShots are unavailable in this environment.",
  },
} as const;

export interface SnapShotCaptureChipProps {
  snapshot: CapturedWindowSnapShot;
  language?: Language;
  note?: string;
  compact?: boolean;
  defaultExpanded?: boolean;
  onRemove?: (snapshotId: string) => void;
  onCopyPrompt?: (formattedPrompt: string) => void | Promise<void>;
}

/** Compact chip/card for displaying and inspecting a captured window snapshot in a draft or preview. */
export function SnapShotCaptureChip({
  snapshot,
  language = "zh-CN",
  note,
  compact = false,
  defaultExpanded = false,
  onRemove,
  onCopyPrompt,
}: SnapShotCaptureChipProps): React.JSX.Element {
  const t = copy[language === "en" ? "en" : "zh-CN"];
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [copied, setCopied] = useState(false);

  const hasAccessibilityText = Boolean(snapshot.accessibilityText?.trim());
  const formattedPrompt = formatSnapShotForPrompt(snapshot, note);

  const fallbackBadgeLabel = (() => {
    if (hasAccessibilityText) return null;
    if (snapshot.fallbackReason === "accessibility_timeout") return t.axTimeout;
    if (snapshot.fallbackReason === "accessibility_denied") return t.axDenied;
    if (snapshot.fallbackReason === "accessibility_unavailable") return t.axUnavailable;
    return null;
  })();

  const handleCopyPrompt = async (): Promise<void> => {
    try {
      if (onCopyPrompt) {
        await onCopyPrompt(formattedPrompt);
      } else if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(formattedPrompt);
      } else if (typeof window !== "undefined" && window.moshi?.invoke) {
        await window.moshi.invoke(ipcChannels.clipboardWriteText, { text: formattedPrompt });
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard write is best-effort.
    }
  };

  return (
    <div className="snapshot-chip-wrap" data-testid="snapshot-capture-chip">
      <div className={`snapshot-chip${compact ? " snapshot-chip--compact" : ""}`}>
        <button
          type="button"
          className="snapshot-chip__thumb-btn"
          aria-expanded={expanded}
          aria-label={`${t.inspect}: ${snapshot.appName} ${snapshot.windowTitle}`}
          onClick={() => setExpanded((current) => !current)}
        >
          <img
            className="snapshot-chip__thumb"
            src={snapshot.imageDataUrl}
            alt={`${snapshot.appName} — ${snapshot.windowTitle}`}
          />
        </button>

        <button
          type="button"
          className="snapshot-chip__body"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
        >
          <span className="snapshot-chip__title-row">
            <span className="snapshot-chip__app">{snapshot.appName}</span>
            <span className="snapshot-chip__window" title={snapshot.windowTitle}>
              {snapshot.windowTitle}
            </span>
          </span>
          <span className="snapshot-chip__meta">
            <span className="snapshot-chip__dims">
              {snapshot.width} × {snapshot.height}
            </span>
            {hasAccessibilityText ? (
              <span className="snapshot-chip__badge">{t.axCaptured}</span>
            ) : null}
            {snapshot.accessibilityTruncated ? (
              <span className="snapshot-chip__badge snapshot-chip__badge--warn">{t.axTruncated}</span>
            ) : null}
            {fallbackBadgeLabel ? (
              <span className="snapshot-chip__badge snapshot-chip__badge--muted">
                {fallbackBadgeLabel}
              </span>
            ) : null}
          </span>
        </button>

        <div className="snapshot-chip__actions">
          <button
            type="button"
            className="snapshot-chip__icon-btn"
            aria-expanded={expanded}
            onClick={() => setExpanded((current) => !current)}
          >
            {expanded ? t.collapse : t.inspect}
          </button>
          {onRemove ? (
            <button
              type="button"
              className="snapshot-chip__icon-btn snapshot-chip__remove-btn"
              aria-label={t.remove}
              title={t.remove}
              onClick={() => onRemove(snapshot.id)}
            >
              ×
            </button>
          ) : null}
        </div>
      </div>

      {expanded ? (
        <div className="snapshot-chip__details" data-testid="snapshot-capture-details">
          <img
            className="snapshot-chip__preview-img"
            src={snapshot.imageDataUrl}
            alt={`${snapshot.appName} — ${snapshot.windowTitle}`}
          />
          <div className="snapshot-chip__ax-head">
            <span>{t.promptPreview}</span>
            <button
              type="button"
              className="snapshot-chip__icon-btn"
              onClick={() => void handleCopyPrompt()}
            >
              {copied ? t.copiedPrompt : t.copyPrompt}
            </button>
          </div>
          <pre className="snapshot-chip__ax-pre">{formattedPrompt}</pre>
        </div>
      ) : null}
    </div>
  );
}

export interface SnapShotCaptureButtonProps {
  language?: Language;
  client?: Partial<SnapShotClient>;
  invoke?: SnapShotInvoke;
  disabled?: boolean;
  label?: string;
  icon?: React.ReactNode;
  onCaptured(snapshot: CapturedWindowSnapShot): void;
  onError?(message: string): void;
}

/** Helper trigger button that captures the frontmost window and returns it for attachment to a draft. */
export function SnapShotCaptureButton({
  language = "zh-CN",
  client,
  invoke,
  disabled = false,
  label,
  icon,
  onCaptured,
  onError,
}: SnapShotCaptureButtonProps): React.JSX.Element {
  const t = copy[language === "en" ? "en" : "zh-CN"];
  const resolved = resolveSnapShotClient(client, invoke);
  const [capturing, setCapturing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleCapture = async (): Promise<void> => {
    if (capturing || disabled) return;
    if (!resolved) {
      setError(t.unavailable);
      onError?.(t.unavailable);
      return;
    }
    setCapturing(true);
    setError(null);
    try {
      const snapshot = await resolved.captureFrontmost();
      if (!snapshot) {
        setError(t.noWindow);
        onError?.(t.noWindow);
        return;
      }
      onCaptured(snapshot);
    } catch (reason) {
      const message = cleanSnapShotError(reason);
      setError(message);
      onError?.(message);
    } finally {
      setCapturing(false);
    }
  };

  return (
    <span className="snapshot-trigger-wrap">
      <button
        type="button"
        className="snapshot-trigger-btn"
        disabled={disabled || capturing}
        onClick={() => void handleCapture()}
      >
        {icon}
        {capturing ? t.capturing : (label ?? t.captureButton)}
      </button>
      {error ? (
        <span className="snapshot-trigger-error" role="alert">
          {error}
        </span>
      ) : null}
    </span>
  );
}
