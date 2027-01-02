import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { Language } from "../../../shared/contracts";
import { isImeComposing } from "../feel/feel-primitives";
import { useFocusScope } from "../focus-scope";
import type { SettingsPage } from "../forms/settings-catalog";
import { createTypeaheadMatcher } from "../menu/menu-engine";
import { swallowOutsidePointerDown } from "../menu/UkMenu";
import {
  CalendarClockIcon, CommandIcon, FloatingChatIcon, FloatingOrbIcon, GearIcon, KeyboardIcon, LogOutIcon, PaperPlaneIcon, SmileCircleIcon, UserCircleIcon,
} from "./icons";
import "../menu/uk-menu.css";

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
  const typeahead = useMemo(createTypeaheadMatcher, []);
  const [position, setPosition] = useState<CSSProperties>({});
  const summary = onlineHostsCount
    ? (zh ? `${onlineHostsCount} 主机在线` : `${onlineHostsCount} ${onlineHostsCount === 1 ? "host" : "hosts"} online`)
    : (zh ? "本地就绪" : "Local ready");

  useFocusScope(menuRef, {
    kind: "menu",
    enabled: true,
    initialFocus: false,
    returnFocus: triggerRef,
    onEscape: onClose,
  });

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
    const first = menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
    if (first) {
      first.dataset.active = "";
      first.focus({ preventScroll: true });
    }
    window.addEventListener("resize", reposition);
    return () => window.removeEventListener("resize", reposition);
  }, [triggerRef]);

  useLayoutEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (!(target instanceof Node) || menuRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      swallowOutsidePointerDown(event);
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || isImeComposing(event)) return;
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

  const setActiveItem = (target: HTMLElement | null): void => {
    const items = menuRef.current?.querySelectorAll<HTMLElement>(".account-popover__header, [role='menuitem']");
    if (!items) return;
    for (const el of items) {
      if (el === target) el.dataset.active = "";
      else el.removeAttribute("data-active");
    }
  };

  const item = (
    icon: ReactNode,
    label: string,
    action: (() => void) | undefined,
    options: { trailing?: ReactNode; find?: string; danger?: boolean } = {},
  ): React.JSX.Element => (
    <button
      type="button"
      role="menuitem"
      className={`account-popover__item uk-menu__item${options.danger && action ? " uk-menu__item--danger" : ""}`}
      aria-label={label}
      data-find={options.find}
      disabled={!action}
      onPointerMove={(event) => {
        if (action && event.pointerType !== "touch") setActiveItem(event.currentTarget);
      }}
      onClick={() => {
        onClose();
        action?.();
      }}
    >
      <span className="account-popover__item-left">
        {icon}
        <span className="account-popover__item-label">{label}</span>
      </span>
      {options.trailing}
    </button>
  );

  return createPortal(
    <div
      id={id}
      ref={menuRef}
      className="account-popover uk-menu"
      role="menu"
      aria-label={zh ? "账户与设置" : "Account and settings"}
      style={{ ...menuBounds, ...position }}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (isImeComposing(event)) return;
        if (event.key === "Tab") {
          event.preventDefault();
          event.stopPropagation();
          triggerRef.current?.focus({ preventScroll: true });
          onClose();
          return;
        }
        if (event.metaKey || event.ctrlKey || event.altKey) return;
        const navItems = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(
          '.account-popover__header:not(:disabled), [role="menuitem"]:not(:disabled)',
        )];
        if (!navItems.length) return;
        const current = navItems.indexOf(document.activeElement as HTMLButtonElement);
        if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
          event.preventDefault();
          event.stopPropagation();
          const next = event.key === "Home" ? 0
            : event.key === "End" ? navItems.length - 1
              : event.key === "ArrowDown" ? (current + 1) % navItems.length
                : current <= 0 ? navItems.length - 1 : current - 1;
          setActiveItem(navItems[next] ?? null);
          navItems[next]?.focus({ preventScroll: true });
        } else if (event.key.length === 1 && !/\s/u.test(event.key)) {
          const next = typeahead.match(
            event.key,
            navItems.map((el) => ({
              label: el.getAttribute("aria-label") ?? el.textContent ?? "",
              find: el.dataset.find,
            })),
            current,
          );
          if (next >= 0) {
            event.preventDefault();
            event.stopPropagation();
            setActiveItem(navItems[next] ?? null);
            navItems[next]?.focus({ preventScroll: true });
          }
        }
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
        <span className="account-popover__identity">
          <span className="account-popover__username">{userName}</span>
          <span className="account-popover__summary">{summary}</span>
        </span>
      </button>
      <hr className="account-popover__sep uk-menu__sep" />
      <div className="account-popover__group">
        {item(<FloatingChatIcon size={16} />, zh ? "浮动 Chat 窗口" : "Floating Chat window", onOpenFloatingChat, {
          find: "fd floating",
          trailing: (
            <span className="account-popover__shortcuts">
              <kbd className="account-popover__shortcut uk-menu__key">⌘;</kbd>
              <kbd className="account-popover__shortcut uk-menu__key">⌥Space</kbd>
            </span>
          ),
        })}
        {onToggleVoiceCompanionOrb && item(
          <FloatingOrbIcon size={16} />,
          zh ? (voiceOrbActive ? "隐藏桌面悬浮语音球" : "桌面悬浮语音球") : (voiceOrbActive ? "Hide floating voice orb" : "Floating voice orb"),
          onToggleVoiceCompanionOrb,
          { find: "yy voice orb" },
        )}
        {item(<CalendarClockIcon size={16} />, zh ? "自动化" : "Automations", () => onOpenSettings("automation"), { find: "zdh" })}
        {item(<PaperPlaneIcon size={16} />, zh ? "手机端配对与共享" : "Mobile pairing & sharing", () => onOpenSettings("phone"), { find: "sj phone" })}
        {item(<SmileCircleIcon size={16} />, zh ? "个性化" : "Personalization", () => onOpenSettings("appearance"), { find: "gxh wg" })}
        {item(<UserCircleIcon size={16} />, zh ? "个人资料与账户" : "Profile & accounts", () => onOpenSettings("profile"), { find: "grzl" })}
        {item(<GearIcon size={16} />, zh ? "设置" : "Settings", () => onOpenSettings("hosts"), {
          find: "sz settings",
          trailing: <kbd className="account-popover__shortcut uk-menu__key">⌘,</kbd>,
        })}
      </div>
      <hr className="account-popover__sep uk-menu__sep" />
      <div className="account-popover__group">
        {onOpenCommandPalette && item(<CommandIcon size={16} />, zh ? "命令面板" : "Command palette", onOpenCommandPalette, {
          find: "mlmb palette",
          trailing: <kbd className="account-popover__shortcut uk-menu__key">⌘K</kbd>,
        })}
        {item(<KeyboardIcon size={16} />, zh ? "键盘快捷键" : "Keyboard shortcuts", () => onOpenSettings("shortcuts"), { find: "kjj shortcuts" })}
        {item(<LogOutIcon size={16} />, zh ? "断开全部远端连接" : "Disconnect remote hosts", onDisconnectAllRemoteHosts, {
          find: "dk disconnect",
          danger: true,
        })}
      </div>
    </div>,
    document.body,
  );
}
