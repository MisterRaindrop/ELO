import { Fragment, useRef, useState, type DragEvent } from "react";
import type { Language, SessionRecord } from "../../../shared/contracts";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { endSessionDrag, startSessionDrag } from "../terminal/session-drag";
import { ChevronIcon, FolderIcon, GripDotsIcon, MoreIcon } from "../shell/icons";
import type { SidebarFolderView } from "./folders";
import { type FlatFolder, type FlatSection, type FlatProjectGroup, type FlatProjectItem, isFlatItemSelected } from "./flat-project-groups";
import "./flat-project-list.css";

/** Default number of recent conversations visible per project before folding older idle rows (aligned with Antigravity Desktop). */
export const DEFAULT_MAX_VISIBLE_ITEMS_PER_GROUP = 5;

export interface FlatProjectListProps {
  groups: readonly FlatProjectGroup[];
  language: Language;
  folders?: readonly FlatFolder[];
  machines?: readonly SidebarFolderView[];
  sections?: readonly FlatSection[];
  hideMainCheckout?: boolean;
  sessionState?(session: SessionRecord): string;
  onFolderMenu?(folderKey: string, x: number, y: number): void;
  onMoveHost?(id: string, target: string, edge: "before" | "after"): void;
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

const hostStates = {
  en: { online: "Online", connecting: "Connecting", syncing: "Syncing", offline: "Offline", disconnected: "Disconnected" },
  "zh-CN": { online: "在线", connecting: "连接中", syncing: "同步中", offline: "离线", disconnected: "已断开" },
};

const statusLabels = {
  en: { working: "Working", waiting: "Waiting", unread: "Unread" },
  "zh-CN": { working: "工作中", waiting: "等待处理", unread: "未读" },
};

export function FlatProjectList(props: FlatProjectListProps) {
  const { groups, language, isGroupCollapsed, onToggleGroup, onNewSession } = props;
  const [collapsedKeys, setCollapsedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedItemGroups, setExpandedItemGroups] = useState<ReadonlySet<string>>(() => new Set());
  const [showIdle, setShowIdle] = useState(false);
  const dragging = useRef<string | undefined>(undefined);
  const [drop, setDrop] = useState<{ id: string; edge: "before" | "after" }>();
  const isCollapsed = (key: string) => isGroupCollapsed?.(key) ?? collapsedKeys.has(key);
  const machines = props.machines ?? [];
  const hostNames = new Map(machines.map((machine) => [machine.id, machine.name]));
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
    if (item.kind === "directory") onNewSession({ hostId: item.hostId, directory: item.directoryPath });
    if (item.kind === "worktree" && item.worktree) {
      onNewSession({ hostId: item.hostId, directory: item.worktree.entry.path, fromWorktree: true });
    }
  }

  const menus = { directory: props.onDirectoryMenu, session: props.onSessionMenu, chat: props.onChatMenu, worktree: props.onWorktreeMenu };
  function renderRow(item: FlatProjectItem, showLocation = false) {
    const checkout = item.checkout ?? item.worktree?.entry;
    const hideBranch = props.hideMainCheckout && checkout?.main;
    const state = item.session && item.status === "idle" ? props.sessionState?.(item.session) : undefined;
    const main = checkout?.main && !hideBranch ? (zh ? "主 checkout" : "Main checkout") : undefined;
    const dirty = checkout?.status?.dirty ? (zh ? "有未提交的改动" : "Uncommitted changes") : undefined;
    const location = showLocation ? [hostNames.get(item.hostId), item.directoryPath].filter(Boolean).join(" · ") : undefined;
    const locationLabel = showLocation ? [item.directoryPath.split("/").at(-1), hostNames.get(item.hostId)].filter(Boolean).join(" · ") : undefined;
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
        aria-description={state}
        title={item.tooltip ?? [item.title, location, main, dirty, state].filter(Boolean).join("\n")}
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
        {location ? (
          <span className="flat-project-row__identity">
            <span className="flat-project-row__title">{item.title}</span>
            <span className="flat-project-row__location" title={location}>{locationLabel}</span>
          </span>
        ) : <span className="flat-project-row__title">{item.title}</span>}
        <span className="flat-project-row__meta">
          {dirty && <span className="flat-project-row__dirty" role="img" aria-label={dirty} title={dirty} />}
          {main && <span className="flat-project-row__main" title={main} aria-label={main}>{zh ? "主" : "Main"}</span>}
          {!hideBranch && item.branch && <span className="flat-project-row__branch" title={item.branch}>⎇ {item.branch}</span>}
          {state && <span className="flat-project-row__state" aria-hidden="true">{state}</span>}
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
    const collapsed = isCollapsed(group.key);
    const split = Math.max(group.repo.lastIndexOf("/"), group.repo.lastIndexOf("\\"));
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
            <span className="flat-project-group__repo" data-tooltip={group.directoryPath}>
              {split > 0 && <span className="flat-project-group__prefix">{group.repo.slice(0, split + 1)}</span>}
              <span className="flat-project-group__leaf">{split > 0 ? group.repo.slice(split + 1) : group.repo}</span>
            </span>
            <span className="flat-project-group__host" title={group.hostName}>{host}</span>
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
            {visibleItems.map((item) => renderRow(item))}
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

  function renderFolderHeader(key: string, name: string, count: number, machine?: SidebarFolderView) {
    const onlyIdle = machine && count > 0 && !byHost.has(machine.id);
    const open = !onlyIdle && !isCollapsed(key);
    const toggle = () => {
      if (onlyIdle) setShowIdle(true);
      if (!onlyIdle || isCollapsed(key)) toggleGroup(key);
    };
    const state = machine?.host?.runtimeState;
    const canDrag = Boolean(machine && machines.length > 1 && props.onMoveHost);
    const menuLabel = machine ? (zh ? "主机操作" : "Host actions") : (zh ? "文件夹操作" : "Folder actions");
    const edgeOf = (event: DragEvent<HTMLDivElement>) => {
      const rect = event.currentTarget.getBoundingClientRect();
      return event.clientY < rect.top + rect.height / 2 ? "before" : "after";
    };
    return (
      <div
        className="flat-folder__header"
        data-drop={machine && drop?.id === machine.id ? drop.edge : undefined}
        onContextMenu={(event) => {
          if (!props.onFolderMenu) return;
          event.preventDefault();
          props.onFolderMenu(key, event.clientX, event.clientY);
        }}
        onDragOver={(event) => {
          if (!machine || !dragging.current || machine.id === dragging.current) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          const edge = edgeOf(event);
          if (drop?.id !== machine.id || edge !== drop.edge) setDrop({ id: machine.id, edge });
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDrop(undefined);
        }}
        onDrop={(event) => {
          if (!machine || !dragging.current || machine.id === dragging.current) return;
          event.preventDefault();
          props.onMoveHost?.(dragging.current, machine.id, edgeOf(event));
          dragging.current = undefined;
          setDrop(undefined);
        }}
      >
        {canDrag && machine && (
          <span
            className="flat-folder__grip" draggable
            title={zh ? "拖动调整主机顺序" : "Drag to reorder hosts"}
            onDragStart={(event) => {
              dragging.current = machine.id;
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData("application/x-elo-host", machine.id);
            }}
            onDragEnd={() => { dragging.current = undefined; setDrop(undefined); }}
          ><GripDotsIcon /></span>
        )}
        <button type="button" className="flat-folder__toggle" aria-expanded={open} onClick={toggle}>
          {machine ? <ChevronIcon size={13} open={open} /> : <FolderIcon size={14} />}
          <span className="flat-folder__name" data-tooltip={name}>{name}</span>
          {state && <span className="flat-folder__state" data-state={state}>{hostStates[language][state]}</span>}
          <span className="flat-folder__count">{count}</span>
        </button>
        {props.onFolderMenu && (
          <button type="button" className="flat-folder__menu" aria-label={`${menuLabel} · ${name}`}
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              props.onFolderMenu?.(key, rect.left, rect.bottom);
            }}>
            <MoreIcon size={15} />
          </button>
        )}
      </div>
    );
  }

  const hasActive = groups.some((group) => group.active);
  const byHost = new Map<string, FlatProjectGroup[]>();
  const projectCounts = new Map<string, number>();
  let idleCount = 0;
  for (const group of groups) {
    projectCounts.set(group.hostId, (projectCounts.get(group.hostId) ?? 0) + 1);
    const idle = props.foldIdleGroups !== false && !group.active && (hasActive || !group.items.length);
    if (idle) {
      idleCount++;
      if (!showIdle) continue;
    }
    const bucket = byHost.get(group.hostId);
    if (bucket) bucket.push(group);
    else byHost.set(group.hostId, [group]);
  }
  return (
    <div className="flat-projects">
      {props.folders?.map((folder) => (
        <section className="flat-folder" key={folder.key} data-folder-key={folder.key} aria-label={folder.name}>
          {renderFolderHeader(folder.key, folder.name, folder.items.length + folder.groups.length)}
          {!isCollapsed(folder.key) && <>
            {folder.items.map((item) => renderRow(item, true))}
            {folder.groups.map(renderGroup)}
          </>}
        </section>
      ))}
      {props.sections ? props.sections.map(({ key, label, items }) => (
        <div key={key} className="flat-project-group__items">
          {label && <div className="sidebar-status-group__header"><span>{label}</span><span>{items.length}</span></div>}
          {items.map((item) => renderRow(item, true))}
        </div>
      )) : machines.length ? machines.map((machine) => {
        const projects = byHost.get(machine.id) ?? [];
        return (
          <Fragment key={machine.key}>
            {renderFolderHeader(machine.key, machine.name, projectCounts.get(machine.id) ?? 0, machine)}
            {!isCollapsed(machine.key) && projects.map(renderGroup)}
          </Fragment>
        );
      }) : [...byHost.values()].flat().map(renderGroup)}
      {idleCount > 0 && (
        <button type="button" className="flat-projects__idle-toggle" aria-expanded={showIdle}
          onClick={() => setShowIdle((value) => !value)}>
          {showIdle
            ? zh ? "⌄ 收起静默项目" : "⌄ Hide silent projects"
            : zh ? `▸ 展开其余 ${idleCount} 个静默项目...` : `▸ Show ${idleCount} silent projects...`}
        </button>
      )}
      {!groups.length && !props.sections?.length && !props.folders?.length && (
        <div className="flat-projects__guidance">
          <div className="flat-projects__empty">{zh ? "暂无项目" : "No projects"}</div>
          <small>{zh ? "点击上方「+」添加工作区，或选择「新建任务」。" : "Use + above to add a workspace, or choose New task."}</small>
        </div>
      )}
    </div>
  );
}
