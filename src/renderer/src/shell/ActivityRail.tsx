import { useId, useLayoutEffect, useRef, useState, type ComponentPropsWithRef, type CSSProperties, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import type { Language } from "../../../shared/contracts";
import { Presence } from "../Presence";
import { HistoryIcon } from "../search/HistoryIcon";
import { CalendarClockIcon, CommandIcon, GearIcon, HelpIcon, KeyboardIcon, PhoneIcon, PluginEntryIcon, WorktreeBoardIcon } from "./icons";
import "./activity-rail.css";

export interface ActivityRailPluginItem {
  id: string;
  title: string;
  icon?: string;
  badge: number;
  active: boolean;
  onOpen(): void;
}

export interface ActivityRailProps {
  language: Language;
  homeActive: boolean;
  boardOpen: boolean;
  searchActive: boolean;
  autopilotActive: boolean;
  autopilotBadge: number;
  pluginItems: readonly ActivityRailPluginItem[];
  sidebarVisible: boolean;
  onSelectHome(): void;
  onToggleBoard(): void;
  onOpenSearch(): void;
  onOpenAutomation(): void;
  onOpenPhone(): void;
  onOpenAutopilot(): void;
  onOpenSettings(): void;
  onOpenCommandPalette(): void;
}

const copy = {
  "zh-CN": {
    home: "主页",
    board: "工作区看板",
    search: "对话搜索",
    automation: "自动化",
    phone: "手机端",
    settings: "设置",
    help: "帮助",
    shortcuts: "快捷键",
    palette: "命令面板",
    shortcutList: [
      ["⌘K", "搜索与命令"],
      ["⇧⌘B", "工作区看板"],
      ["⇧⌘F", "对话搜索"],
      ["⌘D", "向右分屏"],
      ["⌘⇧D", "向下分屏"],
      ["⌘W", "关闭分格或标签"],
      ["⌘⌥ 方向键", "在分格间移动"],
      ["⌘⇧⏎", "放大或还原分格"],
      ["⌘[  ⌘]", "后退、前进（鼠标侧键、触控板两指左右滑也行）"],
      ["⌥⌘R", "运行中心"],
    ],
  },
  en: {
    home: "Home",
    board: "Workspace board",
    search: "Session search",
    automation: "Automation",
    phone: "Phone",
    settings: "Settings",
    help: "Help",
    shortcuts: "Keyboard shortcuts",
    palette: "Command palette",
    shortcutList: [
      ["⌘K", "Search and commands"],
      ["⇧⌘B", "Workspace board"],
      ["⇧⌘F", "Session search"],
      ["⌘D", "Split right"],
      ["⌘⇧D", "Split down"],
      ["⌘W", "Close pane or tab"],
      ["⌘⌥ arrows", "Move between panes"],
      ["⌘⇧⏎", "Expand or restore a pane"],
      ["⌘[  ⌘]", "Back, forward (also mouse side buttons, two-finger swipe)"],
      ["⌥⌘R", "Runtime center"],
    ],
  },
} as const;

type Popover = "help" | "shortcuts";

function popoverStyle(anchor: HTMLButtonElement, kind: Popover): CSSProperties {
  const margin = 8;
  const rect = anchor.getBoundingClientRect();
  const width = Math.min(kind === "help" ? 230 : 300, window.innerWidth - margin * 2);
  const bottom = window.innerHeight - rect.top + 6;
  // Carry the skin tokens across the body portal, outside the layout that defines them.
  const skin = window.getComputedStyle(anchor);
  return {
    left: Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin)),
    bottom,
    width,
    maxHeight: Math.max(0, rect.top - 6 - margin),
    "--skin-card": skin.getPropertyValue("--skin-card"),
    "--skin-border": skin.getPropertyValue("--skin-border"),
    "--skin-text": skin.getPropertyValue("--skin-text"),
    "--skin-muted": skin.getPropertyValue("--skin-muted"),
    "--skin-accent": skin.getPropertyValue("--skin-accent"),
  } as CSSProperties;
}

function moveHelpMenuFocus(event: KeyboardEvent<HTMLDivElement>): void {
  const items = Array.from(event.currentTarget.querySelectorAll("button"));
  const current = items.findIndex((item) => item === document.activeElement);
  let next: number;
  switch (event.key) {
    case "ArrowDown": next = (current + 1) % items.length; break;
    case "ArrowUp": next = (current + items.length - 1) % items.length; break;
    case "Home": next = 0; break;
    case "End": next = items.length - 1; break;
    default: return;
  }
  event.preventDefault();
  items[next]?.focus();
}

type RailButtonProps = Omit<ComponentPropsWithRef<"button">, "onClick"> & {
  label: string;
  badge?: number;
  language?: Language;
  onClick(): void;
};

function RailButton({ label, title, badge = 0, language, children, onClick, ...props }: RailButtonProps): React.JSX.Element {
  const name = badge > 0 ? (language === "zh-CN" ? `${label}（${badge}）` : `${label} (${badge})`) : label;
  return (
    <button {...props} type="button" className="activity-rail__button" aria-label={name} title={title ?? name} onClick={() => onClick()}>
      {children}
      {badge > 0 && <span className="activity-rail__badge" aria-hidden="true">{badge > 99 ? "99+" : badge}</span>}
    </button>
  );
}

export function ActivityRail({
  language, homeActive, boardOpen, searchActive, autopilotActive, autopilotBadge, pluginItems, sidebarVisible,
  onSelectHome, onToggleBoard, onOpenSearch, onOpenAutomation, onOpenPhone, onOpenAutopilot, onOpenSettings, onOpenCommandPalette,
}: ActivityRailProps): React.JSX.Element {
  const t = copy[language];
  const panelId = useId();
  const headingId = useId();
  const helpButton = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [popover, setPopover] = useState<{ kind: Popover; style: CSSProperties }>();
  const openKind = sidebarVisible ? popover?.kind : undefined;

  function openPopover(kind: Popover): void {
    if (sidebarVisible && helpButton.current) {
      setPopover({ kind, style: popoverStyle(helpButton.current, kind) });
    }
  }

  useLayoutEffect(() => {
    if (!sidebarVisible) setPopover(undefined);
  }, [sidebarVisible]);

  useLayoutEffect(() => {
    if (!openKind) return;
    if (openKind === "help") panel.current?.querySelector("button")?.focus();
    else panel.current?.focus();

    const close = (): void => setPopover(undefined);
    const closeOnOutside = (event: PointerEvent): void => {
      if (!(event.target instanceof Node)) return;
      if (helpButton.current?.contains(event.target) || panel.current?.contains(event.target)) return;
      close();
    };
    const closeOnEscape = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      close();
      helpButton.current?.focus();
    };
    const reposition = (): void => {
      if (helpButton.current) setPopover({ kind: openKind, style: popoverStyle(helpButton.current, openKind) });
    };

    window.addEventListener("pointerdown", closeOnOutside, true);
    window.addEventListener("keydown", closeOnEscape, true);
    window.addEventListener("blur", close);
    window.addEventListener("resize", reposition);
    return () => {
      window.removeEventListener("pointerdown", closeOnOutside, true);
      window.removeEventListener("keydown", closeOnEscape, true);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", reposition);
    };
  }, [openKind]);

  return (
    <nav className="activity-rail" aria-label={language === "zh-CN" ? "主导航" : "Primary navigation"}>
      <div className="activity-rail__traffic-spacer" aria-hidden="true" />
      <div className="activity-rail__primary">
        <RailButton label={t.home} aria-current={homeActive ? "page" : undefined} onClick={onSelectHome}>
          <svg className="activity-rail__line-icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
            <path d="m3 10 9-7 9 7M5 9v11h5v-6h4v6h5V9" />
          </svg>
        </RailButton>
        <RailButton label={t.board} title={`${t.board} ⇧⌘B`} aria-pressed={boardOpen} onClick={onToggleBoard}>
          <WorktreeBoardIcon size={18} />
        </RailButton>
        <RailButton label={t.search} title={`${t.search} ⇧⌘F`} aria-current={searchActive ? "page" : undefined} onClick={onOpenSearch}>
          <HistoryIcon size={18} />
        </RailButton>
        <RailButton label={t.automation} onClick={onOpenAutomation}><CalendarClockIcon size={18} /></RailButton>
        <RailButton label={t.phone} onClick={onOpenPhone}><PhoneIcon size={18} /></RailButton>
        <RailButton label="Autopilot" badge={autopilotBadge} language={language} aria-current={autopilotActive ? "page" : undefined} onClick={onOpenAutopilot}>
          <svg className="activity-rail__line-icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
            <path d="m13 3-8 11h6l-1 7 9-11h-7z" />
          </svg>
        </RailButton>
        {pluginItems.length > 0 && <hr className="activity-rail__divider" />}
        {pluginItems.map((item) => (
          <RailButton key={item.id} label={item.title} badge={item.badge} language={language} aria-current={item.active ? "page" : undefined} onClick={item.onOpen}>
            <PluginEntryIcon icon={item.icon} size={18} />
          </RailButton>
        ))}
      </div>
      <footer className="activity-rail__footer">
        <RailButton label={t.settings} data-sidebar-settings="" onClick={onOpenSettings}><GearIcon size={18} /></RailButton>
        <RailButton
          ref={helpButton}
          label={t.help}
          aria-expanded={Boolean(openKind)}
          aria-haspopup={openKind === "shortcuts" ? "dialog" : "menu"}
          aria-controls={openKind ? panelId : undefined}
          onClick={() => openKind ? setPopover(undefined) : openPopover("help")}
        >
          <HelpIcon size={18} />
        </RailButton>
      </footer>
      {/* Removing Presence when the sidebar hides also cancels any exit animation. */}
      {sidebarVisible && createPortal(
        <Presence open={Boolean(popover)}>
          {popover?.kind === "help" && (
            <div
              ref={panel}
              id={panelId}
              className="activity-rail__popover"
              style={popover.style}
              role="menu"
              aria-label={t.help}
              onKeyDown={(event) => {
                if (event.key === "Tab") {
                  setPopover(undefined);
                  return;
                }
                moveHelpMenuFocus(event);
              }}
            >
              <button type="button" role="menuitem" onClick={() => openPopover("shortcuts")}>
                <KeyboardIcon size={15} /><span>{t.shortcuts}</span>
              </button>
              <button type="button" role="menuitem" onClick={() => { setPopover(undefined); onOpenCommandPalette(); }}>
                <CommandIcon size={15} /><span>{t.palette}</span><kbd>⌘K</kbd>
              </button>
            </div>
          )}
          {popover?.kind === "shortcuts" && (
            <div ref={panel} id={panelId} className="activity-rail__popover" style={popover.style} role="dialog" aria-labelledby={headingId} tabIndex={0}>
              <div id={headingId} className="activity-rail__popover-heading">{t.shortcuts}</div>
              <dl className="activity-rail__shortcuts">
                {t.shortcutList.map(([keys, label]) => (
                  <div key={keys}><dt><kbd>{keys}</kbd></dt><dd>{label}</dd></div>
                ))}
              </dl>
            </div>
          )}
        </Presence>,
        document.body,
      )}
    </nav>
  );
}
