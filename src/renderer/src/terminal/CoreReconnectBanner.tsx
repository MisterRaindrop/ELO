import type { CSSProperties, JSX } from "react";
import type { Language } from "../../../shared/contracts";
import type { CoreConnectionState } from "../useMoshiState";

export interface CoreReconnectBannerProps {
  /** Current connection state to `elo-core`. Renders nothing when `"connected"`. */
  state: CoreConnectionState;
  /** Active UI language (`zh-CN` or `en`). */
  language: Language;
  /** Current reconnect attempt counter (1-based when actively retrying). */
  attempt?: number;
  /** Disables the manual retry action while an explicit retry request is in flight. */
  retrying?: boolean;
  /** Optional short diagnostic detail shown in disconnected/reconnecting states. */
  reason?: string;
  /** Manual retry handler invoked when the user clicks the retry/reconnect button. */
  onRetry?: () => void;
  /** Optional extra class name for host layout integration. */
  className?: string;
}

const bannerBaseStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "12px",
  padding: "6px 12px",
  fontSize: "12px",
  lineHeight: 1.4,
  color: "var(--mac-text, inherit)",
  background: "var(--mac-elevated, rgba(32, 34, 38, 0.92))",
  borderBottom: "1px solid var(--mac-separator-strong, rgba(255, 255, 255, 0.12))",
};

const contentStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: "8px",
  minWidth: 0,
  flex: 1,
};

const dotBaseStyle: CSSProperties = {
  width: "8px",
  height: "8px",
  borderRadius: "999px",
  flexShrink: 0,
};

const detailStyle: CSSProperties = {
  color: "var(--mac-secondary, rgba(160, 168, 178, 0.9))",
  marginLeft: "4px",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

const buttonStyle: CSSProperties = {
  height: "24px",
  padding: "0 10px",
  border: 0,
  borderRadius: "var(--mac-radius-sm, 6px)",
  color: "var(--mac-text, inherit)",
  background: "var(--mac-card, rgba(255, 255, 255, 0.08))",
  boxShadow: "inset 0 0 0 1px var(--mac-separator-strong, rgba(255, 255, 255, 0.16))",
  font: "inherit",
  fontSize: "12px",
  fontWeight: 500,
  cursor: "pointer",
  flexShrink: 0,
};

/**
 * Non-intrusive bilingual status banner displayed above terminal panes when `elo-core`
 * restarts, reconnects, or loses connectivity. Renders nothing while connected.
 */
export function CoreReconnectBanner({
  state,
  language,
  attempt = 0,
  retrying = false,
  reason,
  onRetry,
  className,
}: CoreReconnectBannerProps): JSX.Element | null {
  if (state === "connected") return null;

  const zh = language === "zh-CN";
  const isDisconnected = state === "disconnected";
  const hasAttempt = Number.isFinite(attempt) && attempt > 0;
  const trimmedReason = reason?.trim() ? reason.trim() : undefined;

  const headline = isDisconnected
    ? zh
      ? "核心服务连接已断开，终端订阅已暂停。"
      : "Disconnected from core service. Terminal subscriptions are paused."
    : zh
      ? "核心服务正在重启，正在自动重连并恢复终端订阅…"
      : "Core service is restarting — reconnecting and restoring terminal subscriptions…";

  const attemptBadge = hasAttempt
    ? zh
      ? `第 ${Math.floor(attempt)} 次尝试`
      : `Attempt ${Math.floor(attempt)}`
    : undefined;

  const buttonLabel = retrying
    ? zh
      ? "正在重连…"
      : "Reconnecting…"
    : isDisconnected
      ? zh
        ? "重新连接"
        : "Reconnect"
      : zh
        ? "立即重试"
        : "Retry now";

  const dotColor = isDisconnected
    ? "var(--mac-danger, #f87171)"
    : "var(--mac-accent, #fbbf24)";

  return (
    <div
      className={["core-reconnect-banner", `core-reconnect-banner--${state}`, className].filter(Boolean).join(" ")}
      data-core-connection-state={state}
      role={isDisconnected ? "alert" : "status"}
      aria-live={isDisconnected ? "assertive" : "polite"}
      style={bannerBaseStyle}
    >
      <div className="core-reconnect-banner__content" style={contentStyle}>
        <span
          className="core-reconnect-banner__indicator"
          aria-hidden="true"
          style={{ ...dotBaseStyle, background: dotColor }}
        />
        <span className="core-reconnect-banner__message">{headline}</span>
        {attemptBadge && (
          <span className="core-reconnect-banner__attempt" style={detailStyle}>
            ({attemptBadge})
          </span>
        )}
        {trimmedReason && (
          <span className="core-reconnect-banner__reason" style={detailStyle} title={trimmedReason}>
            · {trimmedReason}
          </span>
        )}
      </div>
      {onRetry && (
        <button
          type="button"
          className="core-reconnect-banner__retry"
          disabled={retrying}
          onClick={onRetry}
          style={{ ...buttonStyle, opacity: retrying ? 0.55 : 1 }}
        >
          {buttonLabel}
        </button>
      )}
    </div>
  );
}
