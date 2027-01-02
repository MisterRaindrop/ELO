import { deletionLabel, useDeletingWorktrees } from "../cleanup/worktree-jobs";
import { worktreeKey } from "./worktree-groups";
import { Fragment, type DragEvent, type MouseEvent, useContext, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Language, SessionRecord } from "../../../shared/contracts";
import { withTerminalActivity } from "../../../shared/session-turn-state";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { SessionRuntimeContext, useSessionActivity } from "../app/session-runtime";
import { cloudProjectLabel, CloudSessionBadge } from "../app/WorkspaceTitlebar";
import { ChevronIcon, CloudIcon, FolderIcon, GripDotsIcon, MicroBranchIcon, MicroCloudIcon, MoreIcon } from "../shell/icons";
import { endSessionDrag, startSessionDrag } from "../terminal/session-drag";
import { chatBoardKey, sessionBoardKey } from "../workspace-board/board-projection";
import {
  endSidebarWorktreeDrag, startSidebarProjectDrag, startSidebarTaskDrag, startSidebarWorktreeDrag,
} from "../workspace-board/sidebar-drag-bridge";
import { formatCompactRelativeTime, useMinuteClock } from "./compact-time";
import type { SidebarFolderView } from "./folders";
import {
  type FlatFolder, type FlatSection, type FlatItemStatus, type FlatProjectGroup, type FlatProjectItem,
  isFlatItemSelected, isLive, sessionRowStatus,
} from "./flat-project-groups";
import "./flat-project-list.css";

/** Default number of recent conversations visible per project before folding older idle rows (aligned with Antigravity Desktop). */
export const DEFAULT_MAX_VISIBLE_ITEMS_PER_GROUP = 5;

const MAX_BRANCH_DISPLAY_CHARS = 22;

/** Middle-truncates long branch names while preserving prefix and suffix identifier. */
export function truncateBranchMiddle(branch: string, maxLength = MAX_BRANCH_DISPLAY_CHARS): string {
  if (branch.length <= maxLength) return branch;
  const suffixLen = Math.min(8, Math.floor((maxLength - 1) / 2));
  const prefixLen = maxLength - 1 - suffixLen;
  return `${branch.slice(0, prefixLen)}…${branch.slice(-suffixLen)}`;
}

export interface FlatProjectListProps {
  groups: readonly FlatProjectGroup[];
  language: Language;
  folders?: readonly FlatFolder[];
  machines?: readonly SidebarFolderView[];
  sections?: readonly FlatSection[];
  showHost?: boolean;
  hideWorktrees?: boolean;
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

const statusLabels = {
  en: { working: "Working", waiting: "Waiting", unread: "Unread" },
  "zh-CN": { working: "工作中", waiting: "等待处理", unread: "未读" },
};

/** Quiet states a row does not spell out: its time already says how long it has rested. */
const restingStates: ReadonlySet<SessionRecord["runtimeState"]> = new Set(["ready", "idle", "completed"]);

function StatusDot({ status, language }: { status: FlatItemStatus; language: Language }) {
  return status === "idle" ? null : (
    <span role="img" className={`elo-status-dot elo-status-dot--${status}`} aria-label={statusLabels[language][status]} />
  );
}

function SessionRow({ session, fallback, children }: {
  session: SessionRecord;
  fallback: FlatItemStatus;
  children(session: SessionRecord, status: FlatItemStatus): React.JSX.Element;
}) {
  const live = useSessionActivity(session.id);
  if (!live.state && !live.unread) return children(session, fallback);
  const current = withTerminalActivity(session, live.state);
  return children(current, sessionRowStatus(current, live.unread));
}

// A live session can leave the overflow even when its project stays active.
// Only that project's mounted rows need to observe the change.
function createOverflow() {
  const visible = new Set<FlatProjectItem>();
  const listeners = new Set<() => void>();
  let revision = 0;
  return {
    visible,
    get: () => revision,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    update(item: FlatProjectItem, show: boolean) {
      if (visible.has(item) === show) return;
      if (show) visible.add(item);
      else visible.delete(item);
      revision++;
      listeners.forEach((notify) => notify());
    },
  };
}
type Overflow = ReturnType<typeof createOverflow>;

function OverflowRows({ items, overflow, expanded, onToggle, zh, renderRow }: {
  items: FlatProjectItem[];
  overflow: Overflow;
  expanded: boolean;
  onToggle(): void;
  zh: boolean;
  renderRow(item: FlatProjectItem): React.JSX.Element;
}) {
  useSyncExternalStore(overflow.subscribe, overflow.get, overflow.get);
  const hidden = items.length - overflow.visible.size;
  const rows = expanded ? items : items.filter((item) => overflow.visible.has(item));
  return <>
    {rows.map((item) => renderRow(item))}
    {hidden > 0 && (
      <button
        type="button"
        className="flat-project-group__more"
        aria-expanded={expanded}
        aria-label={expanded ? undefined : zh ? `展开其余 ${hidden} 个会话` : `Show ${hidden} more sessions`}
        onClick={onToggle}
      >
        {expanded
          ? zh ? "收起" : "Show less"
          : zh ? `展开其余 ${hidden} 个` : `Show ${hidden} more`}
      </button>
    )}
  </>;
}

// A working → idle change normally affects one row. Repartition only if a project
// actually crosses the silent/active boundary (including currently folded rows).
function useProjectActivity({ groups, folders, selectedSessionId, activeChatId, foldIdleGroups,
  maxVisibleItemsPerGroup: limit = DEFAULT_MAX_VISIBLE_ITEMS_PER_GROUP }: FlatProjectListProps) {
  const store = useContext(SessionRuntimeContext);
  const index = useMemo(() => {
    type Project = { group: FlatProjectGroup; count: number; fold: boolean };
    const bySession = new Map<string, { project: Project; item: FlatProjectItem; counted: boolean; overflow?: Overflow }>();
    const active = new Set<FlatProjectGroup>();
    const overflows = new Map<FlatProjectGroup, Overflow>();
    let version = store?.version;
    const activity = (item: FlatProjectItem) => {
      if (!store || !item.session) return item;
      const live = store.get(item.id);
      if (!live.state && !live.unread) return item;
      const session = withTerminalActivity(item.session, live.state);
      return { ...item, session, status: sessionRowStatus(session, live.unread) };
    };
    const selection = { selectedSessionId, activeChatId };
    const indexGroup = (group: FlatProjectGroup, fold: boolean) => {
      const overflow = limit > 0 && group.items.length > limit ? createOverflow() : undefined;
      if (overflow) overflows.set(group, overflow);
      if (fold && !store && group.active) active.add(group);
      if (!overflow && (!fold || !store)) return;
      const project = { group, count: 0, fold };
      for (const [i, item] of group.items.entries()) {
        // Selection and non-terminal status are fixed until the next props change.
        const selected = isFlatItemSelected(item, selection);
        const current = selected ? item : activity(item);
        const show = selected || current.status !== "idle";
        if (i < limit || show) overflow?.visible.add(item);
        const counted = show || isLive(current);
        if (counted) project.count++;
        const tail = i >= limit ? overflow : undefined;
        if (store && item.session && !selected && (fold || tail)) {
          bySession.set(item.id, { project, item, counted, overflow: tail });
        }
      }
      if (fold && store && project.count) active.add(group);
    };
    for (const group of groups) indexGroup(group, foldIdleGroups !== false);
    for (const folder of folders ?? []) for (const group of folder.groups) indexGroup(group, false);
    let revision = 0;
    const update = (id: string): boolean => {
      const entry = bySession.get(id);
      if (!entry) return false;
      const current = activity(entry.item);
      entry.overflow?.update(entry.item, current.status !== "idle");
      if (!entry.project.fold) return false;
      const counted = current.status !== "idle" || isLive(current);
      if (entry.counted === counted) return false;
      entry.counted = counted;
      const { project } = entry;
      project.count += counted ? 1 : -1;
      if (counted && project.count === 1) active.add(project.group);
      else if (project.count === 0) active.delete(project.group);
      else return false;
      revision++;
      return true;
    };
    return {
      active, overflows,
      get: () => revision,
      subscribe(notify: () => void) {
        if (!store || !bySession.size) return () => {};
        // A concurrent render can yield between constructing the index and subscribing.
        if (version !== store.version) {
          for (const id of bySession.keys()) update(id);
          version = store.version;
        }
        return store.subscribe((id) => {
          version = store.version;
          if (update(id)) notify();
        });
      },
    };
  }, [store, groups, folders, selectedSessionId, activeChatId, foldIdleGroups, limit]);
  useSyncExternalStore(index.subscribe, index.get, index.get);
  return index;
}

// Chromium focuses a button on secondary mousedown, before contextmenu runs. Keep
// the original input as the menu's return target, including Control-click on macOS.
function preserveContextFocus(event: MouseEvent): void {
  if (event.button === 2 || (event.ctrlKey && event.button === 0)) event.preventDefault();
}

// Only the branch handle drags a checkout on an occupied row. Its drag must not
// bubble into the terminal session's separate split-pane drag.
function workspaceDrag(kind: "worktree" | "project", key: string) {
  return {
    draggable: true,
    onDragStart(event: DragEvent) {
      event.stopPropagation();
      if (kind === "project") startSidebarProjectDrag(key, event.dataTransfer);
      else startSidebarWorktreeDrag({ keys: [key] }, event.dataTransfer);
    },
    onDragEnd(event: DragEvent) {
      event.stopPropagation();
      endSidebarWorktreeDrag();
    },
  };
}

function rowDrag(item: FlatProjectItem) {
  if (item.kind === "worktree") return workspaceDrag("worktree", item.id);
  if (item.kind === "directory") return workspaceDrag("project", item.directoryKey);
  if (item.kind === "chat" && item.chat) {
    const taskKey = chatBoardKey(item.hostId, item.chat.id);
    return {
      draggable: true,
      onDragStart(event: DragEvent) {
        startSidebarTaskDrag([taskKey], event.dataTransfer);
      },
      onDragEnd: endSidebarWorktreeDrag,
    };
  }
  if (item.kind !== "session" || !item.session) return { draggable: false };
  const taskKey = sessionBoardKey(item.hostId, item.session.id);
  return {
    draggable: true,
    onDragStart(event: DragEvent) {
      startSessionDrag(event.dataTransfer, item.id);
      startSidebarTaskDrag([taskKey], event.dataTransfer);
    },
    onDragEnd() {
      endSessionDrag();
      endSidebarWorktreeDrag();
    },
  };
}

export function FlatProjectList(props: FlatProjectListProps) {
  const { active, overflows } = useProjectActivity(props);
  const deleting = useDeletingWorktrees();
  const { groups, language, isGroupCollapsed, onToggleGroup, onNewSession } = props;
  const nowMs = useMinuteClock(true);
  const [collapsedKeys, setCollapsedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedItemGroups, setExpandedItemGroups] = useState<ReadonlySet<string>>(() => new Set());
  const [showIdle, setShowIdle] = useState(false);
  const dragging = useRef<string | undefined>(undefined);
  const [draggingHostId, setDraggingHostId] = useState<string>();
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
    if (!item.session) return renderButton(item, showLocation, item.status);
    return <SessionRow key={`session:${item.id}`} session={item.session} fallback={item.status}>
      {(session, status) => renderButton(item, showLocation, status, session)}
    </SessionRow>;
  }

  function renderButton(item: FlatProjectItem, showLocation: boolean, status: FlatItemStatus, session?: SessionRecord) {
    const checkout = item.checkout ?? item.worktree?.entry;
    const job = deleting.get(worktreeKey(item.hostId, checkout?.path ?? item.directoryPath));
    const locked = Boolean(job && !session && !item.chat);
    const hideWorktreeMeta = Boolean(props.hideWorktrees || session?.cloud);
    const hideBranch = hideWorktreeMeta || (props.hideMainCheckout && checkout?.main);
    const state = session && status === "idle" ? props.sessionState?.(session) : undefined;
    const stateLabel = session && !restingStates.has(session.runtimeState) ? state : undefined;
    const main = checkout?.main && !hideBranch ? (zh ? "主 checkout" : "Main checkout") : undefined;
    const dirtyTooltip = !session?.cloud && checkout?.status?.dirty ? (zh ? "有未提交的改动" : "Uncommitted changes") : undefined;
    const dirty = !hideWorktreeMeta ? dirtyTooltip : undefined;
    const project = cloudProjectLabel(session?.cloud);
    const location = showLocation ? [hostNames.get(item.hostId), project ?? item.directoryPath].filter(Boolean).join(" · ") : undefined;
    const locationLabel = showLocation ? [project ?? item.directoryPath.split("/").at(-1), hostNames.get(item.hostId)].filter(Boolean).join(" · ") : undefined;
    const selected = isFlatItemSelected(item, props);
    const openMenu = menus[item.kind];
    const checkoutKey = item.worktree?.key ?? (item.branch ? item.directoryKey : undefined);
    const branch = item.branch || (checkoutKey && (zh ? "工作树" : "Worktree"));
    const dragHint = zh ? "拖动工作树到工作区看板" : "Drag worktree to the workspace board";
    const liveActivityMs = session
      ? Math.max(
          item.activityMs,
          Date.parse(session.lastActivityAt ?? "") || 0,
          session.programStatus?.stateSince ?? 0,
        )
      : item.activityMs;
    const timeLabel = status === "working" ? "now" : formatCompactRelativeTime(liveActivityMs, nowMs);
    return (
      <button
        type="button"
        key={`${item.kind}:${item.id}`}
        className={`flat-project-row${job ? " worktree-deleting" : ""}${selected ? " flat-project-row--active" : ""}`}
        data-session-id={item.session?.id}
        data-chat-id={item.chat?.id}
        data-worktree-key={item.worktree?.key}
        aria-current={selected || undefined}
        disabled={locked}
        aria-description={job ? deletionLabel(job, language) : state}
        title={item.tooltip ?? [item.title, location, main, dirtyTooltip, state].filter(Boolean).join("\n")}
        {...(job ? {} : rowDrag(item))}
        onClick={() => select(item)}
        onMouseDown={openMenu && preserveContextFocus}
        onContextMenu={(event) => {
          if (job || !openMenu) return;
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
        {job ? <span className="worktree-deletion-state" role="status">
          <i className="wtc-spinner" aria-hidden="true" />{deletionLabel(job, language)}
        </span> : <span className="flat-project-row__meta" style={session?.cloud ? { maxWidth: "62%" } : undefined}>
          {session?.cloud ? <CloudSessionBadge cloud={session.cloud} language={language} /> : null}
          {dirty && <span className="flat-project-row__dirty" role="img" aria-label={dirty} title={dirty} />}
          {main && <span className="flat-project-row__main" title={main} aria-label={main}>{zh ? "主" : "Main"}</span>}
          {!hideBranch && branch && checkoutKey && (
            <span
              className="flat-project-row__branch"
              title={`${branch} · ${dragHint}`}
              {...workspaceDrag("worktree", checkoutKey)}
            >
              <MicroBranchIcon size={11} />
              <span className="flat-project-row__branch-text">{truncateBranchMiddle(branch)}</span>
            </span>
          )}
          {stateLabel && <span className="flat-project-row__state" aria-hidden="true">{stateLabel}</span>}
          {timeLabel && <span className="flat-project-row__time" aria-hidden="true">{timeLabel}</span>}
          <StatusDot status={status} language={language} />
        </span>}
      </button>
    );
  }

  /** A local project names its host only in a list it shares with other hosts' projects. */
  function renderGroups(list: readonly FlatProjectGroup[]) {
    const mixedHosts = list.some((group) => group.hostId !== list[0].hostId);
    return list.map((group) => renderGroup(group, mixedHosts));
  }

  function renderGroup(group: FlatProjectGroup, mixedHosts: boolean) {
    const collapsed = isCollapsed(group.key);
    const removing = deleting.has(worktreeKey(group.hostId, group.directoryPath));
    const cloud = group.items[0]?.session?.cloud;
    const cloudProject = cloudProjectLabel(cloud);
    const hint = cloudProject && cloud && cloud.provider !== "unknown" ? cloud.repo ?? group.repo : group.directoryPath;
    const split = cloudProject ? -1 : Math.max(group.repo.lastIndexOf("/"), group.repo.lastIndexOf("\\"));
    const host = group.isLocal ? "· local" : `☁ ${group.hostName}`;
    const addLabel = zh ? "在这里新建会话" : "New session here";
    const overflow = overflows.get(group);
    return (
      <div key={group.key} className="flat-project-group">
        <div
          className="flat-project-group__header"
          onMouseDown={!cloudProject && props.onDirectoryMenu ? preserveContextFocus : undefined}
          onContextMenu={(event) => {
            if (removing || cloudProject || !props.onDirectoryMenu) return;
            event.preventDefault();
            props.onDirectoryMenu(group.directoryKey, event.clientX, event.clientY);
          }}
        >
          <button
            type="button"
            className="flat-project-group__toggle"
            aria-expanded={!collapsed}
            aria-label={cloudProject ? `${group.repo} · ${zh ? "云端项目" : "Cloud project"}` : `${group.repo} ${host}`}
            title={hint}
            {...(!removing && !cloudProject && group.directoryPath ? workspaceDrag("project", group.directoryKey) : {})}
            onClick={() => toggleGroup(group.key)}
          >
            {cloudProject ? <CloudIcon size={16} /> : <FolderIcon size={16} open={!collapsed} />}
            <span className="flat-project-group__repo" data-tooltip={hint}>
              {split > 0 && <span className="flat-project-group__prefix">{group.repo.slice(0, split + 1)}</span>}
              <span className="flat-project-group__leaf">{split > 0 ? group.repo.slice(split + 1) : group.repo}</span>
            </span>
            {cloudProject ? <ChevronIcon size={13} open={!collapsed} />
              : props.showHost && (!group.isLocal || mixedHosts) && (
                <span className="flat-project-group__host" title={group.hostName}>
                  {group.isLocal ? "· local" : <><MicroCloudIcon size={11} /><span className="flat-project-group__host-name">{group.hostName}</span></>}
                </span>
              )}
          </button>
          {!cloudProject && <button
            type="button"
            className="flat-project-group__add"
            disabled={removing}
            aria-label={`${addLabel} · ${group.repo} ${host}`}
            title={`${addLabel} · ${group.repo}`}
            onClick={() => onNewSession({ hostId: group.hostId, directory: group.directoryPath })}
          >
            +
          </button>}
        </div>
        {!collapsed && (
          <div className="flat-project-group__items">
            {overflow ? <OverflowRows
              items={group.items} overflow={overflow} expanded={expandedItemGroups.has(group.key)}
              onToggle={() => toggleGroupOverflow(group.key)} zh={zh} renderRow={renderRow}
            /> : group.items.map((item) => renderRow(item))}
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
    const canDrag = Boolean(machine && machines.length > 1 && props.onMoveHost);
    const menuLabel = machine ? (zh ? "主机操作" : "Host actions") : (zh ? "文件夹操作" : "Folder actions");
    const edgeOf = (event: DragEvent<HTMLDivElement>) => {
      const rect = event.currentTarget.getBoundingClientRect();
      return event.clientY < rect.top + rect.height / 2 ? "before" : "after";
    };
    return (
      <div
        className="flat-folder__header"
        onMouseDown={props.onFolderMenu && preserveContextFocus}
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
          setDraggingHostId(undefined);
          setDrop(undefined);
        }}
      >
        {canDrag && machine && (
          <span
            className="flat-folder__grip"
            draggable
            data-dragging={draggingHostId === machine.id || undefined}
            title={zh ? "拖动调整主机顺序" : "Drag to reorder hosts"}
            onDragStart={(event) => {
              dragging.current = machine.id;
              setDraggingHostId(machine.id);
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData("application/x-elo-host", machine.id);
            }}
            onDragEnd={() => {
              dragging.current = undefined;
              setDraggingHostId(undefined);
              setDrop(undefined);
            }}
          ><GripDotsIcon /></span>
        )}
        <button type="button" className="flat-folder__toggle" aria-expanded={open} onClick={toggle}>
          {machine ? <ChevronIcon size={13} open={open} /> : <FolderIcon size={14} open={open} />}
          <span className="flat-folder__name" data-tooltip={name}>{name}</span>
          {!machine && <span className="flat-folder__count">{count}</span>}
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

  // When everything is quiet, keep existing rows within reach and fold only empty directories.
  const hasActive = active.size > 0;
  const byHost = new Map<string, FlatProjectGroup[]>();
  const projectCounts = new Map<string, number>();
  let idleCount = 0;
  for (const group of groups) {
    projectCounts.set(group.hostId, (projectCounts.get(group.hostId) ?? 0) + 1);
    const idle = props.foldIdleGroups !== false && !active.has(group) && (hasActive || !group.items.length);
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
            {renderGroups(folder.groups)}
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
            {!isCollapsed(machine.key) && renderGroups(projects)}
          </Fragment>
        );
      }) : renderGroups([...byHost.values()].flat())}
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
