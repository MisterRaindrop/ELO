import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { isStructuredChatAgentId, structuredChatPermissions } from "../../../shared/agent-catalog";
import type { Language, NewSessionPermission } from "../../../shared/contracts";
import { ComposerMenus } from "./composer-menus";
import { ApprovalIcon, ChevronDownIcon } from "../bot/workspace/workspace-icons";
import { useFocusScope } from "../focus-scope";
import { MicroCheckIcon } from "../shell/icons";

export interface ChatPermissionPickerProps {
  agent: string;
  permission: NewSessionPermission;
  language: Language;
  disabled?: boolean;
  onChange(permission: NewSessionPermission): Promise<void>;
  onError?(message: string): void;
}

const COPY = {
  "zh-CN": {
    ariaLabel: "权限模式",
    menuLabel: "选择对话权限模式",
    labels: {
      default: "默认",
      "read-only": "只读",
      auto: "Auto",
      full: "完全访问",
    } as Record<NewSessionPermission, string>,
    descriptions: {
      default: "每次工具调用都询问确认",
      "read-only": "允许读取和搜索，阻止写入或修改命令",
      auto: "自动放行读取、工作区内编辑与低风险命令，高风险操作询问",
      full: "自动跳过所有工具权限确认",
    } as Record<NewSessionPermission, string>,
  },
  en: {
    ariaLabel: "Permission mode",
    menuLabel: "Choose chat permission mode",
    labels: {
      default: "Default",
      "read-only": "Read only",
      auto: "Auto",
      full: "Full access",
    } as Record<NewSessionPermission, string>,
    descriptions: {
      default: "Ask for approval before tools run",
      "read-only": "Allow reads and searches, block edits and mutating commands",
      auto: "Auto-approve reads, workspace edits, and low-risk commands; ask on high risk",
      full: "Skip all tool permission confirmations",
    } as Record<NewSessionPermission, string>,
  },
} as const;

function PermissionIcon({ permission }: { permission: NewSessionPermission }): React.JSX.Element {
  if (permission === "full") {
    return (
      <svg aria-hidden="true" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <path d="M8.8 1.8 3.6 8.6h4l-.4 5.6 5.2-6.8h-4l.4-5.6Z" />
      </svg>
    );
  }
  if (permission === "read-only") {
    return (
      <svg aria-hidden="true" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <rect x="3.5" y="7" width="9" height="6.5" rx="1.5" />
        <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
      </svg>
    );
  }
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M8 2 3 4.2v3.6c0 3 2.1 5.3 5 6.2 2.9-.9 5-3.2 5-6.2V4.2L8 2Z" />
      {permission === "auto" ? <path d="m6 8.2 1.4 1.4L10.3 6.6" /> : null}
    </svg>
  );
}

export function ChatPermissionPicker({
  agent,
  permission,
  language,
  disabled = false,
  onChange,
  onError,
}: ChatPermissionPickerProps): React.JSX.Element {
  const t = COPY[language];
  const menus = useContext(ComposerMenus);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [menuLayout, setMenuLayout] = useState<{ below: boolean; maxHeight?: number; shiftX: number }>({
    below: false,
    shiftX: 0,
  });
  const rootRef = useRef<HTMLDivElement>(null);
  const localTriggerRef = useRef<HTMLButtonElement>(null);
  const triggerRef = menus?.permission ?? localTriggerRef;
  const menuRef = useRef<HTMLDivElement>(null);

  const options: NewSessionPermission[] = isStructuredChatAgentId(agent)
    ? structuredChatPermissions(agent)
    : ["default", "read-only", "auto", "full"];

  const closeMenu = useCallback((): void => {
    setOpen(false);
  }, []);

  useFocusScope(menuRef, {
    kind: "menu",
    enabled: open,
    initialFocus: "first",
    returnFocus: triggerRef,
    onEscape: closeMenu,
  });

  useLayoutEffect(() => {
    if (!open) {
      setMenuLayout({ below: false, shiftX: 0 });
      return;
    }
    const triggerEl = triggerRef.current;
    const menuEl = menuRef.current;
    if (!triggerEl || !menuEl || typeof window === "undefined") return;
    const triggerRect = triggerEl.getBoundingClientRect();
    const menuRect = menuEl.getBoundingClientRect();
    const menuHeight = menuEl.scrollHeight || menuEl.offsetHeight || menuRect.height;
    const viewportHeight = window.innerHeight || 0;
    const viewportWidth = window.innerWidth || 0;
    if (viewportHeight <= 0 || (triggerRect.top === 0 && triggerRect.bottom === 0 && menuHeight === 0)) return;
    const spaceAbove = Math.max(0, triggerRect.top - 12);
    const spaceBelow = Math.max(0, viewportHeight - triggerRect.bottom - 12);
    const below = menuHeight > spaceAbove && spaceBelow > spaceAbove;
    const available = below ? spaceBelow : spaceAbove;
    const maxHeight = available > 0 && available < 340 ? Math.max(120, Math.floor(available)) : undefined;
    let shiftX = 0;
    if (viewportWidth > 0 && menuRect.width > 0) {
      if (menuRect.right > viewportWidth - 8) shiftX = Math.round(viewportWidth - 8 - menuRect.right);
      else if (menuRect.left < 8) shiftX = Math.round(8 - menuRect.left);
    }
    setMenuLayout({ below, maxHeight, shiftX });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent): void => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
    };
  }, [open]);

  const select = async (next: NewSessionPermission): Promise<void> => {
    setOpen(false);
    if (next === permission || busy) return;
    setBusy(true);
    try {
      await onChange(next);
    } catch (error) {
      onError?.(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="chat-permission-picker" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="chat-permission-picker__trigger"
        aria-label={`${t.ariaLabel}: ${t.labels[permission]}`}
        aria-haspopup="menu"
        aria-expanded={open}
        title={`${t.labels[permission]} · ${t.descriptions[permission]}`}
        disabled={disabled || busy}
        onClick={() => setOpen((value) => !value)}
      >
        <ApprovalIcon />
        <span>{t.labels[permission]}</span>
        <ChevronDownIcon />
      </button>
      {open ? (
        <div
          ref={menuRef}
          className={`chat-permission-picker__menu${menuLayout.below ? " chat-permission-picker__menu--below" : ""}`}
          data-placement={menuLayout.below ? "below" : "above"}
          role="menu"
          aria-label={t.menuLabel}
          style={{
            ...(menuLayout.maxHeight ? { maxHeight: `${menuLayout.maxHeight}px` } : {}),
            ...(menuLayout.shiftX ? { transform: `translateX(${menuLayout.shiftX}px)` } : {}),
          }}
        >
          {options.map((level) => {
            const active = level === permission;
            return (
              <button
                key={level}
                type="button"
                role="menuitemradio"
                aria-checked={active}
                className={`chat-permission-picker__item${active ? " chat-permission-picker__item--active" : ""}`}
                onClick={() => void select(level)}
              >
                <span className={`chat-permission-picker__item-icon chat-permission-picker__item-icon--${level}`}>
                  <PermissionIcon permission={level} />
                </span>
                <span className="chat-permission-picker__item-body">
                  <strong>{t.labels[level]}</strong>
                  <small>{t.descriptions[level]}</small>
                </span>
                {active ? (
                  <span className="chat-permission-picker__check" aria-hidden="true">
                    <MicroCheckIcon size={12} />
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
