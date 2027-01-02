import { useMemo } from "react";
import type { Language } from "../../../shared/contracts";
import { UkMenu, type UkMenuItem, type UkMenuSection } from "../menu/UkMenu";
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
    menu: "终端菜单",
    copy: "复制",
    paste: "粘贴",
    selectAll: "全选",
    openLink: "打开链接",
    copyLink: "复制链接",
    searchWeb: "搜索",
    find: "查找",
    clear: "清屏",
    splitRight: "向右分屏",
    splitDown: "向下分屏",
  },
  en: {
    menu: "Terminal menu",
    copy: "Copy",
    paste: "Paste",
    selectAll: "Select All",
    openLink: "Open Link",
    copyLink: "Copy Link Address",
    searchWeb: "Search Web for Selection",
    find: "Find…",
    clear: "Clear Buffer",
    splitRight: "Split Right",
    splitDown: "Split Down",
  },
} as const;

const findAliases: Record<TerminalContextMenuAction, string> = {
  copy: "fz copy",
  paste: "zt paste",
  selectAll: "qx all",
  openLink: "dklj open",
  copyLink: "fzlj link",
  searchWeb: "ss search",
  find: "cz find",
  clear: "qp clear",
  splitRight: "xyfp split",
  splitDown: "xxfp split",
};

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

/**
 * Window-level terminal context menu (M6 3-zone edit -> open -> end, M8 hide unavailable,
 * M13/Z6 text actions, M15/M17/M18 via UkMenu).
 */
export function TerminalContextMenu({
  x,
  y,
  language,
  selectionText,
  hoveredLink,
  canSplitRight,
  canSplitDown,
  onAction,
  onDismiss,
}: TerminalContextMenuProps): React.JSX.Element {
  const t = copy[language === "zh-CN" ? "zh-CN" : "en"];
  const selection = selectionText.trim();
  const selectedWebUrl = resolveContextMenuWebLink(selection);
  const hasLinkAction = Boolean(hoveredLink || selectedWebUrl);

  const sections = useMemo<UkMenuSection[]>(() => {
    const makeItem = (action: TerminalContextMenuAction, shortcut?: string): UkMenuItem => ({
      id: `terminal.${action}`,
      label: t[action],
      find: findAliases[action],
      shortcut,
      icon: (
        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
          <path d={iconPaths[action]} />
        </svg>
      ),
      onSelect: () => onAction(action),
    });

    // Zone 1 (edit / text actions): M8 hide Copy when there is no selection.
    const editItems: UkMenuItem[] = [
      ...(selectionText ? [makeItem("copy", "⌘C")] : []),
      makeItem("paste", "⌘V"),
      makeItem("selectAll", "⌘A"),
    ];

    // Zone 2 (open / links, search, find, split).
    const openItems: UkMenuItem[] = [
      ...(hasLinkAction ? [makeItem("openLink"), makeItem("copyLink")] : []),
      ...(selection && !selectedWebUrl ? [makeItem("searchWeb")] : []),
      makeItem("find", "⌘F"),
      ...(canSplitRight ? [makeItem("splitRight", "⌘D")] : []),
      ...(canSplitDown ? [makeItem("splitDown", "⇧⌘D")] : []),
    ];

    // Zone 3 (end / clear buffer last).
    const endItems: UkMenuItem[] = [makeItem("clear", "⌘K")];

    return [
      { id: "edit", items: editItems },
      { id: "open", items: openItems },
      { id: "end", items: endItems },
    ];
  }, [t, selectionText, selection, selectedWebUrl, hasLinkAction, canSplitRight, canSplitDown, onAction]);

  return (
    <UkMenu
      open
      label={t.menu}
      className="terminal-context-menu"
      point={{ x, y }}
      initialFocus="first"
      returnFocus={false}
      sections={sections}
      onClose={(reason) => {
        if (reason === "select") return;
        onDismiss(reason === "escape" || reason === "tab");
      }}
    />
  );
}
