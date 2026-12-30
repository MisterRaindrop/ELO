import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { Language } from "../../../shared/contracts";
import type { SettingsPage } from "../forms/settings-catalog";
import {
  CalendarClockIcon, CommandIcon, FloatingChatIcon, FloatingOrbIcon, GearIcon, KeyboardIcon, LogOutIcon, PaperPlaneIcon, SmileCircleIcon, UserCircleIcon,
} from "./icons";

export interface AccountMenuPopoverProps {
  id?: string;
  language: Language;
  userName: string;
  avatarDataUrl?: string;
  avatarColor?: string;
  onlineHostsCount: number;
  triggerRef: RefObject<HTMLElement | null>;
  onOpenFloatingChat(): void;
  onOpenCommandPalette?(): void;
  onToggleVoiceCompanionOrb?(): void;
  voiceOrbActive?: boolean;
  onOpenSettings(page?: SettingsPage): void;
  onDisconnectAllRemoteHosts?(): void;
  onClose(): void;
}

export function computeInitials(name: string): string {
  const words = name.trim().toUpperCase().split(/\s+/u);
  if (words.length === 1) return Array.from(words[0]).slice(0, 2).join("") || "EL";
  return Array.from(words[0])[0] + Array.from(words[words.length - 1])[0];
}

const MARGIN = 8;
const GAP = 6;
const menuBounds: CSSProperties = {
  maxWidth: `calc(100vw - ${2 * MARGIN}px)`,
  maxHeight: `calc(100vh - ${2 * MARGIN}px)`,
  overflowY: "auto",
};

export function AccountMenuPopover({
  id, language, userName, avatarDataUrl, avatarColor, onlineHostsCount, triggerRef,
  onOpenFloatingChat, onOpenCommandPalette, onToggleVoiceCompanionOrb, voiceOrbActive, onOpenSettings, onDisconnectAllRemoteHosts, onClose,
}: AccountMenuPopoverProps): React.JSX.Element {
  const zh = language === "zh-CN";
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<CSSProperties>({});
  const summary = onlineHostsCount
    ? (zh ? `${onlineHostsCount} 主机在线` : `${onlineHostsCount} ${onlineHostsCount === 1 ? "host" : "hosts"} online`)
    : (zh ? "本地就绪" : "Local ready");

  useLayoutEffect(() => {
    const reposition = (): void => {
      const rect = triggerRef.current?.getBoundingClientRect();
      const menu = menuRef.current;
      if (!rect || !menu) return;
      // Layout dimensions stay stable during the pop-in scale animation.
      const width = menu.offsetWidth || 266;
      setPosition({
        left: Math.max(MARGIN, Math.min(rect.left, window.innerWidth - width - MARGIN)),
        bottom: Math.max(MARGIN, Math.min(window.innerHeight - rect.top + GAP, window.innerHeight - menu.scrollHeight - MARGIN)),
      });
    };
    reposition();
    menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus({ preventScroll: true });
    window.addEventListener("resize", reposition);
    return () => window.removeEventListener("resize", reposition);
  }, [triggerRef]);

  useLayoutEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (!(target instanceof Node) || menuRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      triggerRef.current?.focus({ preventScroll: true });
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose, triggerRef]);

  const item = (icon: ReactNode, label: string, action: (() => void) | undefined, trailing?: ReactNode): React.JSX.Element => (
    <button
      type="button"
      role="menuitem"
      className="account-popover__item"
      aria-label={label}
      disabled={!action}
      onClick={() => { onClose(); action?.(); }}
    >
      <span className="account-popover__item-left">
        {icon}
        <span className="account-popover__item-label">{label}</span>
      </span>
      {trailing}
    </button>
  );

  return createPortal(
    <div
      id={id}
      ref={menuRef}
      className="account-popover"
      role="menu"
      aria-label={zh ? "账户与设置" : "Account and settings"}
      style={{ ...menuBounds, ...position }}
      onKeyDown={(event) => {
        if (event.key === "Tab") {
          triggerRef.current?.focus({ preventScroll: true });
          onClose();
          return;
        }
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) || event.metaKey || event.ctrlKey || event.altKey) return;
        const navItems = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(
          '.account-popover__header:not(:disabled), [role="menuitem"]:not(:disabled)',
        )];
        if (!navItems.length) return;
        event.preventDefault();
        const current = navItems.indexOf(document.activeElement as HTMLButtonElement);
        const next = event.key === "Home" ? 0
          : event.key === "End" ? navItems.length - 1
            : event.key === "ArrowDown" ? (current + 1) % navItems.length
              : current <= 0 ? navItems.length - 1 : current - 1;
        navItems[next]?.focus({ preventScroll: true });
      }}
    >
      <button
        type="button"
        className="account-popover__header"
        onClick={() => { onClose(); onOpenSettings("profile"); }}
      >
        <span
          className="account-popover__avatar"
          aria-hidden="true"
          style={!avatarDataUrl && avatarColor ? { background: avatarColor } : undefined}
        >
          {avatarDataUrl
            ? <img className="account-popover__avatar-img" src={avatarDataUrl} alt="" />
            : computeInitials(userName)}
        </span>
        <span className="account-popover__identity" style={{ display: "grid" }}>
          <span className="account-popover__username">{userName}</span>
          <span className="account-popover__summary">{summary}</span>
        </span>
      </button>
      <hr className="account-popover__sep" />
      <div className="account-popover__group">
        {item(<FloatingChatIcon size={16} />, zh ? "浮动 Chat 窗口" : "Floating Chat window", onOpenFloatingChat,
          <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            <kbd className="account-popover__shortcut">⌘;</kbd>
            <kbd className="account-popover__shortcut">⌥Space</kbd>
          </span>)}
        {onToggleVoiceCompanionOrb && item(
          <FloatingOrbIcon size={16} />,
          zh ? (voiceOrbActive ? "隐藏桌面悬浮语音球" : "桌面悬浮语音球") : (voiceOrbActive ? "Hide floating voice orb" : "Floating voice orb"),
          onToggleVoiceCompanionOrb,
        )}
        {item(<CalendarClockIcon size={16} />, zh ? "自动化" : "Automations", () => onOpenSettings("automation"))}
        {item(<PaperPlaneIcon size={16} />, zh ? "手机端配对与共享" : "Mobile pairing & sharing", () => onOpenSettings("phone"))}
        {item(<SmileCircleIcon size={16} />, zh ? "个性化" : "Personalization", () => onOpenSettings("appearance"))}
        {item(<UserCircleIcon size={16} />, zh ? "个人资料与账户" : "Profile & accounts", () => onOpenSettings("profile"))}
        {item(<GearIcon size={16} />, zh ? "设置" : "Settings", () => onOpenSettings("hosts"),
          <kbd className="account-popover__shortcut">⌘,</kbd>)}
      </div>
      <hr className="account-popover__sep" />
      <div className="account-popover__group">
        {onOpenCommandPalette && item(<CommandIcon size={16} />, zh ? "命令面板" : "Command palette", onOpenCommandPalette,
          <kbd className="account-popover__shortcut">⌘K</kbd>)}
        {item(<KeyboardIcon size={16} />, zh ? "键盘快捷键" : "Keyboard shortcuts", () => onOpenSettings("shortcuts"))}
        {item(<LogOutIcon size={16} />, zh ? "断开全部远端连接" : "Disconnect remote hosts", onDisconnectAllRemoteHosts)}
      </div>
    </div>,
    document.body,
  );
}
