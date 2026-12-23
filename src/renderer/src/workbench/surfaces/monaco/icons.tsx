import React from "react";
import type { SidebarViewId } from "./types";

/* Monochrome 1.55px SVG icons aligned with Cursor / VS Code / Moshi Hub */
export function SidebarIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="11" rx="2" />
      <path d="M6 2.5v11" />
    </svg>
  );
}

export function ExplorerIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2.5 4.2A1.2 1.2 0 0 1 3.7 3h3l1.2 1.4h4.4a1.2 1.2 0 0 1 1.2 1.2v6.2A1.2 1.2 0 0 1 12.3 13H3.7a1.2 1.2 0 0 1-1.2-1.2V4.2Z" />
    </svg>
  );
}

export function SearchIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="7.1" cy="7.1" r="4.3" />
      <path d="m10.5 10.5 3.1 3.1" />
    </svg>
  );
}

export function BranchIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="4.5" cy="3.8" r="1.5" />
      <circle cx="4.5" cy="12.2" r="1.5" />
      <circle cx="11.5" cy="6.2" r="1.5" />
      <path d="M4.5 5.3v5.4M11.5 7.7c0 2.4-2.2 2.9-7 2.9" />
    </svg>
  );
}

export function PluginsIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <rect x="2.2" y="2.2" width="4.8" height="4.8" rx="1" />
      <rect x="2.2" y="9" width="4.8" height="4.8" rx="1" />
      <rect x="9" y="9" width="4.8" height="4.8" rx="1" />
      <rect x="9.5" y="1.8" width="4.5" height="4.5" rx="1" />
    </svg>
  );
}

export function SplitEditorIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="11" rx="1.8" />
      <path d="M8 2.5v11" />
    </svg>
  );
}

export function MoreDotsIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="3.5" cy="8" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="8" cy="8" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="12.5" cy="8" r="1.1" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function ChevronIcon({ open }: { open: boolean }): React.JSX.Element {
  return (
    <svg
      viewBox="0 0 16 16"
      aria-hidden="true"
      className={`monaco-code__chevron${open ? " monaco-code__chevron--open" : ""}`}
    >
      <path d="M6 4.2 10 8l-4 3.8" />
    </svg>
  );
}

export function RefreshIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M13 8a5 5 0 1 1-1.4-3.5" />
      <path d="M13 3.2v2.7h-2.7" />
    </svg>
  );
}

export function CollapseFoldersIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3 4.5h10M5.2 7.5 8 10l2.8-2.5M5.2 12.2 8 9.8l2.8 2.4" />
    </svg>
  );
}

export function ExpandDiagonalIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M9.5 2.8h3.7v3.7M13.2 2.8 8.8 7.2M6.5 13.2H2.8V9.5M2.8 13.2l4.4-4.4" />
    </svg>
  );
}

export function SparkleIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8 2.2 9.4 6.2 13.5 7.5 9.4 8.8 8 12.8 6.6 8.8 2.5 7.5 6.6 6.2Z" />
    </svg>
  );
}

export function DiffSwitchIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <rect x="2" y="3" width="5" height="10" rx="1" />
      <rect x="9" y="3" width="5" height="10" rx="1" />
    </svg>
  );
}

export function InlineDiffIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2.5 4.2h11M2.5 8h11M2.5 11.8h7.5" />
    </svg>
  );
}

export function CodeFileIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M5.5 5 2.5 8l3 3M10.5 5l3 3-3 3M8.8 3.6l-1.6 8.8" />
    </svg>
  );
}

export function ReviewCommentIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2.6 3.8A1.4 1.4 0 0 1 4 2.4h8a1.4 1.4 0 0 1 1.4 1.4v5.8A1.4 1.4 0 0 1 12 11H6.6L3.8 13.4V11H4a1.4 1.4 0 0 1-1.4-1.4Z" />
      <path d="M5.4 5.8h5.2M5.4 8h3.4" />
    </svg>
  );
}

export function ChevronDownIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M4.2 6.2 8 10l3.8-3.8" />
    </svg>
  );
}

export function PinIcon({ filled }: { filled?: boolean }): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M5.6 2.8h4.8l-.7 3.6 1.8 1.8v1.2H8.6v3.8l-.6.8-.6-.8V9.4H4.5V8.2l1.8-1.8-.7-3.6Z"
        fill={filled ? "currentColor" : "none"}
      />
    </svg>
  );
}

export function TodoCheckIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <rect x="2.5" y="2.5" width="11" height="11" rx="2" />
      <path d="m5.2 8.1 1.9 1.9 3.7-4" />
    </svg>
  );
}

export function OutlineListIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3 4h10M5.5 8h7.5M5.5 12h7.5" />
      <circle cx="3.2" cy="8" r="0.8" fill="currentColor" stroke="none" />
      <circle cx="3.2" cy="12" r="0.8" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function CommitGraphIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="4.5" cy="3.5" r="1.4" />
      <circle cx="4.5" cy="12.5" r="1.4" />
      <circle cx="11.5" cy="8" r="1.4" />
      <path d="M4.5 4.9v6.2M4.5 6.5c2 0 3.2 1.5 5.6 1.5M4.5 9.5c2 0 3.2-1.5 5.6-1.5" />
    </svg>
  );
}

export function ListViewIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3 4.2h10M3 8h10M3 11.8h10" />
    </svg>
  );
}

export function TreeViewIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3 3.5h5M4.5 3.5v8.5M4.5 7.8h3.5M8 7.8h5M4.5 12h3.5M8 12h5" />
    </svg>
  );
}

export function renderSidebarViewIcon(id: SidebarViewId): React.JSX.Element {
  switch (id) {
    case "files":
      return <ExplorerIcon />;
    case "search":
      return <SearchIcon />;
    case "git":
      return <BranchIcon />;
    case "plugins":
      return <PluginsIcon />;
    case "todo":
      return <TodoCheckIcon />;
    case "outline":
      return <OutlineListIcon />;
    case "git-graph":
      return <CommitGraphIcon />;
  }
}
