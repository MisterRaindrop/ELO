import { useState } from "react";
import type { Language, SessionRecord } from "../../../shared/contracts";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { endSessionDrag, startSessionDrag } from "../terminal/session-drag";
import { type FlatProjectGroup, type FlatProjectItem, isFlatItemSelected } from "./flat-project-groups";
import "./flat-project-list.css";

/** Default number of recent conversations visible per project before folding older idle rows (aligned with Antigravity Desktop). */
export const DEFAULT_MAX_VISIBLE_ITEMS_PER_GROUP = 5;

export interface FlatProjectListProps {
  groups: readonly FlatProjectGroup[];
  language: Language;
  selectedSessionId?: string;
  activeChatId?: string;
  foldIdleGroups?: boolean;
  /** Max rows visible per project group before folding older idle rows (defaults to 5; <= 0 or Infinity disables folding). */
  maxVisibleItemsPerGroup?: number;
  isGroupCollapsed?(key: string): boolean;
  onToggleGroup?(key: string): void;
  onNewSession(context: { hostId: string; directory: string; fromWorktree?: boolean }): void;
  onSelectSession(session: SessionRecord): void;
  onSelectChat(chat: StructuredChatSummary): void;
  onDirectoryMenu?(directoryKey: string, x: number, y: number): void;
  onSessionMenu?(sessionId: string, x: number, y: number): void;
  onChatMenu?(chatId: string, x: number, y: number): void;
  onWorktreeMenu?(worktreeKey: string, x: number, y: number): void;
}

const statusLabels = {
  en: { working: "Working", waiting: "Waiting", unread: "Unread" },
  "zh-CN": { working: "工作中", waiting: "等待处理", unread: "未读" },
};

export function FlatProjectList(props: FlatProjectListProps) {
  const { groups, language, isGroupCollapsed, onToggleGroup, onNewSession } = props;
  const [collapsedKeys, setCollapsedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedItemGroups, setExpandedItemGroups] = useState<ReadonlySet<string>>(() => new Set());
  const [showIdle, setShowIdle] = useState(false);
  const zh = language === "zh-CN";

  function toggleGroupOverflow(key: string): void {
    setExpandedItemGroups((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function toggleGroup(key: string): void {
    if (!isGroupCollapsed) {
      setCollapsedKeys((previous) => {
        const next = new Set(previous);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });
    }
    onToggleGroup?.(key);
  }

  function select(item: FlatProjectItem): void {
    if (item.kind === "session" && item.session) props.onSelectSession(item.session);
    if (item.kind === "chat" && item.chat) props.onSelectChat(item.chat);
    if (item.kind === "worktree" && item.worktree) {
      onNewSession({ hostId: item.hostId, directory: item.worktree.entry.path, fromWorktree: true });
    }
  }

  const menus = { session: props.onSessionMenu, chat: props.onChatMenu, worktree: props.onWorktreeMenu };
  function renderRow(item: FlatProjectItem) {
    const selected = isFlatItemSelected(item, props);
    const openMenu = menus[item.kind];
    const draggableSession = item.kind === "session" && item.session ? item.session : undefined;
    return (
      <button
        type="button"
        key={`${item.kind}:${item.id}`}
        className={`flat-project-row${selected ? " flat-project-row--active" : ""}`}
        data-session-id={item.session?.id}
        data-chat-id={item.chat?.id}
        data-worktree-key={item.worktree?.key}
        aria-current={selected || undefined}
        title={item.tooltip ?? item.title}
        draggable={Boolean(draggableSession)}
        onDragStart={draggableSession ? (event) => {
          startSessionDrag(event.dataTransfer, draggableSession.id);
        } : undefined}
        onDragEnd={draggableSession ? () => {
          endSessionDrag();
        } : undefined}
        onClick={() => select(item)}
        onContextMenu={(event) => {
          if (!openMenu) return;
          event.preventDefault();
          openMenu(item.id, event.clientX, event.clientY);
        }}
      >
        <span className="flat-project-row__title">{item.title}</span>
        <span className="flat-project-row__meta">
          {item.branch && <span className="flat-project-row__branch" title={item.branch}>⎇ {item.branch}</span>}
          {item.status !== "idle" && (
            <span
              role="img"
              className={`elo-status-dot elo-status-dot--${item.status}`}
              aria-label={statusLabels[language][item.status]}
            />
          )}
        </span>
      </button>
    );
  }

  function renderGroup(group: FlatProjectGroup) {
    const collapsed = isGroupCollapsed?.(group.key) ?? collapsedKeys.has(group.key);
    const host = group.isLocal ? "· local" : `☁ ${group.hostName}`;
    const addLabel = zh ? "在这里新建会话" : "New session here";
    const limit = props.maxVisibleItemsPerGroup ?? DEFAULT_MAX_VISIBLE_ITEMS_PER_GROUP;
    const overflowExpanded = expandedItemGroups.has(group.key);
    let visibleItems = group.items;
    let hiddenCount = 0;
    let canCollapseOverflow = false;
    if (Number.isFinite(limit) && limit > 0 && group.items.length > limit) {
      const compact: FlatProjectItem[] = [];
      for (let i = 0; i < group.items.length; i += 1) {
        const item = group.items[i];
        if (i < limit || isFlatItemSelected(item, props) || item.status !== "idle") {
          compact.push(item);
        }
      }
      const overflowCount = group.items.length - compact.length;
      if (overflowCount > 0) {
        if (overflowExpanded) {
          canCollapseOverflow = true;
        } else {
          visibleItems = compact;
          hiddenCount = overflowCount;
        }
      }
    }
    return (
      <div key={group.key} className="flat-project-group">
        <div
          className="flat-project-group__header"
          onContextMenu={(event) => {
            if (!props.onDirectoryMenu) return;
            event.preventDefault();
            props.onDirectoryMenu(group.directoryKey, event.clientX, event.clientY);
          }}
        >
          <button
            type="button"
            className="flat-project-group__toggle"
            aria-expanded={!collapsed}
            title={group.directoryPath}
            onClick={() => toggleGroup(group.key)}
          >
            <span className="flat-project-group__repo">{group.repo}</span>
            <span className="flat-project-group__host">{host}</span>
            <span className="flat-project-group__chevron" aria-hidden="true">{collapsed ? "▸" : "⌄"}</span>
          </button>
          <button
            type="button"
            className="flat-project-group__add"
            aria-label={`${addLabel} · ${group.repo} ${host}`}
            title={addLabel}
            onClick={() => onNewSession({ hostId: group.hostId, directory: group.directoryPath })}
          >
            +
          </button>
        </div>
        {!collapsed && (
          <div className="flat-project-group__items">
            {visibleItems.map(renderRow)}
            {(hiddenCount > 0 || canCollapseOverflow) && (
              <button
                type="button"
                className="flat-project-group__more"
                aria-expanded={canCollapseOverflow}
                onClick={() => toggleGroupOverflow(group.key)}
              >
                {canCollapseOverflow
                  ? zh ? "⌄ 收起" : "⌄ Show less"
                  : zh ? `▸ 展开其余 ${hiddenCount} 个会话` : `▸ Show ${hiddenCount} more`}
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  if (!groups.length) {
    return <div className="flat-projects__empty">{zh ? "暂无项目" : "No projects"}</div>;
  }

  // When everything is quiet, keep existing rows within reach and fold only empty directories.
  const hasActive = groups.some((group) => group.active);
  const visible: FlatProjectGroup[] = [];
  const idle: FlatProjectGroup[] = [];
  for (const group of groups) {
    if (props.foldIdleGroups === false || group.active || (!hasActive && group.items.length)) visible.push(group);
    else idle.push(group);
  }
  return (
    <div className="flat-projects">
      {visible.map(renderGroup)}
      {showIdle && idle.map(renderGroup)}
      {idle.length > 0 && (
        <button
          type="button"
          className="flat-projects__idle-toggle"
          aria-expanded={showIdle}
          onClick={() => setShowIdle((value) => !value)}
        >
          {showIdle
            ? zh ? "⌄ 收起静默项目" : "⌄ Hide silent projects"
            : zh ? `▸ 展开其余 ${idle.length} 个静默项目...` : `▸ Show ${idle.length} silent projects...`}
        </button>
      )}
    </div>
  );
}
