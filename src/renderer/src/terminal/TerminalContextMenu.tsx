import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { focusedMenu, useFocusScope } from "../focus-scope";
import { createPortal } from "react-dom";
import type { Language } from "../../../shared/contracts";
import { normalizeCopiedWrappedUrl } from "./WrappedWebLinkProvider";

export type TerminalContextMenuAction =
  | "copy"
  | "paste"
  | "selectAll"
  | "openLink"
  | "copyLink"
  | "searchWeb"
  | "find"
  | "clear"
  | "splitRight"
  | "splitDown";

export interface TerminalContextMenuLink {
  kind: "url" | "file";
  copyText: string;
}

interface TerminalContextMenuProps {
  x: number;
  y: number;
  language: Language;
  selectionText: string;
  hoveredLink?: TerminalContextMenuLink;
  canSplitRight: boolean;
  canSplitDown: boolean;
  onAction: (action: TerminalContextMenuAction) => void;
  onDismiss: (restoreFocus: boolean) => void;
}

const copy = {
  "zh-CN": {
    menu: "终端菜单", copy: "复制", paste: "粘贴", selectAll: "全选", openLink: "打开链接", copyLink: "复制链接地址",
    searchWeb: "在浏览器中搜索", find: "查找…", clear: "清空缓冲区", splitRight: "向右分屏", splitDown: "向下分屏",
  },
  en: {
    menu: "Terminal menu", copy: "Copy", paste: "Paste", selectAll: "Select All", openLink: "Open Link", copyLink: "Copy Link Address",
    searchWeb: "Search Web for Selection", find: "Find…", clear: "Clear Buffer", splitRight: "Split Right", splitDown: "Split Down",
  },
} as const;

const iconPaths: Record<TerminalContextMenuAction, string> = {
  copy: "M5.5 4.5h6v7h-6z M8.5 4.5v-2h5v6h-2",
  paste: "M5 3.5H3.5v10h9v-10H11 M6 2.5h4v3H6z",
  selectAll: "M5 2.5H2.5V5 M11 2.5h2.5V5 M2.5 11v2.5H5 M13.5 11v2.5H11 M5.5 5.5h5v5h-5z",
  openLink: "M9 2.5h4.5V7 M13 3 7 9 M7 3.5H3.5v10h10V10",
  copyLink: "M6.5 9.5l3-3 M5.2 7.3 3.8 8.7a2.1 2.1 0 1 0 3 3l1.4-1.4 M10.8 8.7l1.4-1.4a2.1 2.1 0 1 0-3-3L7.8 5.7",
  searchWeb: "M11.5 7a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0 M10.5 10.5l3 3",
  find: "M11.5 7a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0 M10.5 10.5l3 3",
  clear: "M2.5 4.5h11 M6 4.5v-2h4v2 M4.5 4.5l.5 9h6l.5-9 M7 7v4 M9 7v4",
  splitRight: "M2.5 2.5h11v11h-11z M8 2.5v11 M10 6l2 2-2 2",
  splitDown: "M2.5 2.5h11v11h-11z M2.5 8h11 M6 10l2 2 2-2",
};

function isWebLink(text: string): boolean {
  if (!/^https?:\/\/\S+$/iu.test(text)) return false;
  try {
    const url = new URL(text);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** Recognizes both single-line and soft/hard-wrapped HTTP(S) URLs in a terminal selection. */
export function resolveContextMenuWebLink(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (isWebLink(trimmed)) return trimmed;
  return normalizeCopiedWrappedUrl(trimmed);
}

/** A window-level menu: pane overflow and terminal skins cannot clip or recolor it. */
export function TerminalContextMenu({
  x, y, language, selectionText, hoveredLink, canSplitRight, canSplitDown, onAction, onDismiss,
}: TerminalContextMenuProps): React.JSX.Element {
  const t = copy[language === "zh-CN" ? "zh-CN" : "en"];
  const menuRef = useRef<HTMLDivElement>(null);
  // Xterm must restore its own input, or hand it to Find / the new split.
  useFocusScope(menuRef, { kind: "menu", initialFocus: false, returnFocus: false, onEscape: () => onDismiss(true) });
  const [position, setPosition] = useState({ left: x, top: y });
  const selection = selectionText.trim();
  const selectedWebUrl = resolveContextMenuWebLink(selection);
  const hasLinkAction = Boolean(hoveredLink || selectedWebUrl);
  type Item = { action: TerminalContextMenuAction; shortcut?: string; disabled?: boolean };
  const linkGroup: Item[] = [
    ...(hasLinkAction ? [{ action: "openLink" } satisfies Item, { action: "copyLink" } satisfies Item] : []),
    ...(selection && !selectedWebUrl ? [{ action: "searchWeb" } satisfies Item] : []),
  ];
  const groups: Item[][] = [
    [{ action: "copy", shortcut: "⌘C", disabled: !selectionText }, { action: "paste", shortcut: "⌘V" }, { action: "selectAll", shortcut: "⌘A" }],
    ...(linkGroup.length > 0 ? [linkGroup] : []),
    [{ action: "find", shortcut: "⌘F" }, { action: "clear", shortcut: "⌘K" }],
    [...(canSplitRight ? [{ action: "splitRight", shortcut: "⌘D" } satisfies Item] : []),
      ...(canSplitDown ? [{ action: "splitDown", shortcut: "⇧⌘D" } satisfies Item] : [])],
  ];

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const { width, height } = menu.getBoundingClientRect();
    setPosition({
      left: Math.max(8, Math.min(x, window.innerWidth - width - 8)),
      top: Math.max(8, Math.min(y, window.innerHeight - height - 8)),
    });
    menu.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, [x, y, selectionText, hoveredLink?.kind, hoveredLink?.copyText, canSplitRight, canSplitDown, language]);

  useEffect(() => {
    const outside = (event: Event): void => {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target)) onDismiss(false);
    };
    const dismiss = (): void => onDismiss(false);
    const keyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || focusedMenu() !== menuRef.current) return;
      if (event.key === "Tab") {
        event.preventDefault();
        event.stopPropagation();
        onDismiss(true);
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
        const index = items.findIndex((item) => item === document.activeElement);
        const next = index < 0 ? (event.key === "ArrowDown" ? 0 : items.length - 1)
          : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        items[next]?.focus();
      }
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("mousedown", outside, true);
    document.addEventListener("keydown", keyDown, true);
    window.addEventListener("blur", dismiss);
    window.addEventListener("resize", dismiss);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("mousedown", outside, true);
      document.removeEventListener("keydown", keyDown, true);
      window.removeEventListener("blur", dismiss);
      window.removeEventListener("resize", dismiss);
    };
  }, [onDismiss]);

  return createPortal(
    <div ref={menuRef} className="terminal-context-menu" role="menu" aria-label={t.menu} style={position}
      onContextMenu={(event) => event.preventDefault()} onKeyDown={(event) => { if (event.key !== "Escape") event.stopPropagation(); }}>
      {groups.filter((group) => group.length > 0).map((group, index) => <Fragment key={group[0].action}>
        {index > 0 ? <div className="terminal-context-menu__divider" role="separator" /> : null}
        {group.map(({ action, shortcut, disabled }) => (
          <button key={action} type="button" role="menuitem" tabIndex={-1} disabled={disabled} aria-label={t[action]}
            onClick={() => onAction(action)}>
            <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d={iconPaths[action]} /></svg>
            <span>{t[action]}</span>
            {shortcut ? <kbd aria-hidden="true">{shortcut}</kbd> : null}
          </button>
        ))}
      </Fragment>)}
    </div>, document.body,
  );
}
