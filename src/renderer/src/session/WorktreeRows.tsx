// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// A repository's worktrees inside its sidebar folder, after Orca's worktree cards (branch, the
// primary checkout marked, uncommitted changes, ahead/behind, sleeping/pinned/muted/status badges,
// nested parent-child tree with collapsible child count pill, and the agents' activity) and its
// hidden-worktrees card with 显示 (src/renderer/src/components/sidebar). Session rows themselves
// are the sidebar's own: SessionHub renders them.
import { useDeletingWorktrees, deletionLabel } from "../cleanup/worktree-jobs";
import { useMemo, useRef, useState, type ReactNode } from "react";
import { ipcChannels, type Language, type SessionRecord } from "../../../shared/contracts";
import "../menu/uk-menu.css";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import {
  resolveWorkspaceStatusId,
  type WorkspaceStatusDefinition,
  type WorktreeEntry,
} from "../../../shared/worktrees";
import type { SidebarSwipe } from "./use-sidebar-swipe";
import { projectKey } from "./projects";
import { MoreIcon, PlusIcon } from "../shell/icons";
import {
  endSidebarWorktreeDrag,
  getActiveSidebarWorktreeDrag,
  startSidebarWorktreeDrag,
} from "../workspace-board/sidebar-drag-bridge";
import { moveWorktreeIdsWithinGroup } from "../workspace-board/manual-order";
import { getWorkspaceStatusVisual } from "../workspace-board/status-visuals";
import type { WorktreeInvoke } from "./useWorktreeOverviews";
import {
  buildWorktreeTree,
  worktreeAgentState,
  worktreeLabel,
  type SidebarRepoWorktrees,
  type SidebarWorktreeNode,
  type SidebarWorktreeView,
} from "./worktree-groups";
import { BellMinusIcon, MoonIcon, PinIcon, worktreeStatusLabel } from "./WorktreeContextMenu";
import { WorktreeVmBadge, type WorktreeVmBadgeProps } from "./WorktreeVmBadge";
import "./worktrees.css";

const copy = {
  "zh-CN": {
    main: "主 checkout",
    mainHint: "仓库的主 checkout",
    detached: "游离 HEAD",
    dirty: "有未提交的改动",
    ahead: (count: number) => `比上游多 ${count} 个提交`,
    behind: (count: number) => `比上游少 ${count} 个提交`,
    states: { waiting: "等你", working: "工作中", unread: "已完成", failed: "失败" },
    newHere: "在这里新建会话",
    menu: "worktree 操作",
    moshi: "ELO 建的 worktree",
    external: "在 ELO 之外建的 worktree",
    locked: "已被 git 锁定",
    missing: "目录已不存在",
    pinned: "已固定",
    sleeping: "休眠中",
    muted: "已静音通知",
    unread: "未读",
    childrenPill: (count: number) => `${count} 个子项`,
    hidden: (count: number) => `${count} 个隐藏的 worktree`,
    hiddenHint: "在 ELO 之外建的 worktree，里面没有会话；点「显示」放进侧栏",
    foldedEmpty: (count: number) => `${count} 个久未使用的空 worktree`,
    foldedEmptyHint: (days: number) => `超过 ${days} 天无会话且未改动的 worktree；点击展开`,
    show: "显示",
    more: (count: number) => `其余 ${count} 个`,
    settings: "worktree 设置…",
    settingsHint: "这个仓库默认是否通过 Worktree 启动、共享哪些目录、运行什么设置脚本",
  },
  en: {
    main: "Main checkout",
    mainHint: "The repository's main checkout",
    detached: "Detached HEAD",
    dirty: "Uncommitted changes",
    ahead: (count: number) => `${count} commits ahead of upstream`,
    behind: (count: number) => `${count} commits behind upstream`,
    states: { waiting: "Needs you", working: "Working", unread: "Done", failed: "Failed" },
    newHere: "New session here",
    menu: "Worktree actions",
    moshi: "A worktree ELO made",
    external: "A worktree made outside ELO",
    locked: "Locked by git",
    missing: "Its directory is gone",
    pinned: "Pinned",
    sleeping: "Sleeping",
    muted: "Notifications muted",
    unread: "Unread",
    childrenPill: (count: number) => `${count} ${count === 1 ? "child" : "children"}`,
    hidden: (count: number) => `${count} hidden ${count === 1 ? "worktree" : "worktrees"}`,
    hiddenHint: "Worktrees made outside ELO with no session in them; Show puts one in the sidebar",
    foldedEmpty: (count: number) => `${count} stale empty ${count === 1 ? "worktree" : "worktrees"}`,
    foldedEmptyHint: (days: number) => `Worktrees with no sessions and inactive for over ${days}d; click to expand`,
    show: "Show",
    more: (count: number) => `${count} more`,
    settings: "Worktree settings…",
    settingsHint: "Whether new sessions in this repository start in a worktree, which directories they share, and their setup script",
  },
} as const;

const BranchGlyph = (): React.JSX.Element => (
  <svg className="sidebar-worktree__glyph" aria-hidden="true" viewBox="0 0 24 24" width={14} height={14} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="6" cy="5" r="2" /><circle cx="6" cy="19" r="2" /><circle cx="18" cy="7" r="2" /><path d="M6 7v10M18 9c0 5-6 4-11 8" />
  </svg>
);

const DisclosureChevron = ({ open }: { open: boolean }): React.JSX.Element => (
  <svg className={`sidebar-worktrees-hidden__chevron${open ? " sidebar-worktrees-hidden__chevron--open" : ""}`} aria-hidden="true" viewBox="0 0 12 12" width={10} height={10} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <path d="M4.25 2.75 7.5 6 4.25 9.25" />
  </svg>
);

/** How many hidden worktrees show before 其余 N 个. */
const HIDDEN_SHOWN = 8;

export interface WorktreeRowsProps {
  language: Language;
  repo: SidebarRepoWorktrees;
  worktreeParents?: Readonly<Record<string, string>>;
  workspaceStatuses?: readonly WorkspaceStatusDefinition[];
  isOpen(key: string): boolean;
  onToggle(key: string): void;
  /** The session the main area shows, and the open chat: a folded row holding one is marked. */
  viewTarget?: string;
  activeChatId?: string;
  unread: ReadonlySet<string>;
  waitingKeys: ReadonlySet<string>;
  /** The sidebar's own session and chat rows, under a worktree at `directoryPath`. */
  renderItems(sessions: readonly SessionRecord[], chats: readonly StructuredChatSummary[], directoryPath: string): ReactNode;
  onNewSession(worktree: SidebarWorktreeView): void;
  onMenu(worktree: SidebarWorktreeView, x: number, y: number): void;
  /** Worktree key whose context menu is currently open, keeping its row highlighted (M13). */
  openMenuKey?: string;
  hideMainCheckout?: boolean;
  swipe?: SidebarSwipe;
  onDelete?(worktree: SidebarWorktreeView): void;
  onWake?(worktree: SidebarWorktreeView): void;
  onReorderWorktrees?(orderedKeys: readonly string[], movedKeys?: readonly string[]): void;
  /** Optional Cloud VM / Hibernation badge state keyed by `worktree.key`. */
  worktreeVms?: Readonly<Record<string, Omit<WorktreeVmBadgeProps, "language">>>;
}

/** One row per worktree (the main checkout first), nesting children with vertical tree connectors. */
export function WorktreeRows({
  language,
  repo,
  worktreeParents,
  workspaceStatuses,
  isOpen,
  onToggle,
  viewTarget,
  activeChatId,
  unread,
  waitingKeys,
  renderItems,
  onNewSession,
  onMenu,
  openMenuKey,
  onWake,
  hideMainCheckout,
  swipe,
  onDelete,
  onReorderWorktrees,
  worktreeVms,
}: WorktreeRowsProps): React.JSX.Element {
  const t = copy[language];
  const deleting = useDeletingWorktrees();
  const [collapsedChildren, setCollapsedChildren] = useState<ReadonlySet<string>>(() => new Set());
  const [draggingKey, setDraggingKey] = useState<string | null>(null);
  const [dropIndicator, setDropIndicator] = useState<{ key: string; edge: "before" | "after" } | null>(null);
  const suppressMenuClickKey = useRef<string | null>(null);
  const toggleChildren = (key: string): void => {
    setCollapsedChildren((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  const tree = useMemo(() => buildWorktreeTree(
    hideMainCheckout ? repo.worktrees.filter((item) => !item.entry.main) : repo.worktrees, worktreeParents,
  ), [repo.worktrees, worktreeParents, hideMainCheckout]);

  const renderNode = (
    node: SidebarWorktreeNode,
    depth: number,
    reorderableSiblingKeys: readonly string[],
  ): React.JSX.Element => {
    const { worktree, children, descendantCount } = node;
    const { entry } = worktree;
    const repoDragKey = projectKey(worktree.hostId, repo.path);
    const open = isOpen(worktree.key);
    const childrenExpanded = !collapsedChildren.has(worktree.key);
    const label = worktreeLabel(entry, worktree.details);
    const branchSubtitle = worktree.details?.title && entry.branch ? entry.branch : undefined;
    const count = worktree.sessions.length + worktree.chats.length;
    const current = !open && (worktree.sessions.some((session) => session.id === viewTarget) || worktree.chats.some((chat) => chat.id === activeChatId));
    // Open, its sessions show their own states right below; folded, the most urgent one shows here.
    const state = open ? undefined : worktreeAgentState(worktree, unread) ?? (waitingKeys.has(worktree.key) ? "waiting" : undefined);
    const status = entry.status;
    const kind = entry.main ? t.mainHint : entry.moshi ? t.moshi : t.external;
    const resolvedStatusId = worktree.workflowStatus && worktree.workflowStatus !== "none"
      ? (workspaceStatuses?.length ? resolveWorkspaceStatusId(worktree.workflowStatus, workspaceStatuses) : worktree.workflowStatus)
      : undefined;
    const details = [
      kind,
      branchSubtitle,
      entry.branch ? undefined : t.detached,
      status?.dirty ? t.dirty : undefined,
      status?.ahead ? t.ahead(status.ahead) : undefined,
      status?.behind ? t.behind(status.behind) : undefined,
      worktree.pinned ? t.pinned : undefined,
      worktree.sleeping ? t.sleeping : undefined,
      worktree.muted ? t.muted : undefined,
      resolvedStatusId
        ? worktreeStatusLabel(worktree.workflowStatus!, language, workspaceStatuses)
        : undefined,
      entry.locked ? t.locked : undefined,
      entry.prunable ? t.missing : undefined,
    ].filter(Boolean).join(" · ");
    const tooltip = [entry.path, details, worktree.details?.notes].filter(Boolean).join("\n");
    const job = deleting.get(worktree.key);
    const menuAt = (x: number, y: number): void => {
      if (!job) onMenu(worktree, x, y);
    };
    const customStatusDef = resolvedStatusId
      ? workspaceStatuses?.find((s) => s.id === resolvedStatusId)
      : undefined;
    const customVisual = customStatusDef ? getWorkspaceStatusVisual(customStatusDef) : undefined;
    const isDropBefore = dropIndicator?.key === worktree.key && dropIndicator.edge === "before";
    const isDropAfter = dropIndicator?.key === worktree.key && dropIndicator.edge === "after";
    const isDragging = draggingKey === worktree.key;

    return (
      <section
        key={worktree.key}
        className={`sidebar-folder sidebar-worktree${entry.main ? " sidebar-worktree--main" : entry.moshi ? " sidebar-worktree--moshi" : ""}${open ? " sidebar-folder--open" : ""}${current ? " sidebar-folder--current" : ""}${entry.prunable ? " sidebar-worktree--missing" : ""}${worktree.sleeping ? " sidebar-worktree--sleeping" : ""}${depth > 0 ? " sidebar-worktree--child" : ""}${isDragging ? " sidebar-worktree--dragging" : ""}${isDropBefore ? " sidebar-worktree--drag-before" : ""}${isDropAfter ? " sidebar-worktree--drag-after" : ""}`}
        data-folder-key={worktree.key}
        data-worktree-key={worktree.key}
        data-dragging={isDragging ? "true" : undefined}
        aria-label={entry.main ? `${label} · ${t.main}` : label}
      >
        <div
          className={job ? "sidebar-folder__row worktree-deleting" : "sidebar-folder__row"}
          data-chat="session"
          data-menu-open={openMenuKey === worktree.key || undefined}
          data-dragging={isDragging ? "true" : undefined}
          data-sidebar-swipe={!job && !entry.main && onDelete ? "" : undefined}
          data-swipe-open={!job && !entry.main && onDelete && swipe?.openKey === worktree.key ? "true" : undefined}
          onWheel={!job && !entry.main && onDelete ? (event) => swipe?.onWheel(worktree.key, event) : undefined}
          title={tooltip}
          draggable={!job}
          onDragStart={(event) => {
            if (job) { event.preventDefault(); return; }
            swipe?.close();
            event.stopPropagation();
            setDraggingKey(worktree.key);
            event.dataTransfer.effectAllowed = "move";
            startSidebarWorktreeDrag({ keys: [worktree.key], repoKey: repoDragKey }, event.dataTransfer);
            event.dataTransfer.setData("text/plain", label);
          }}
          onDragOver={(event) => {
            const activeDrag = getActiveSidebarWorktreeDrag();
            if (!onReorderWorktrees || entry.main || !activeDrag || activeDrag.repoKey !== repoDragKey) return;
            if (activeDrag.keys.includes(worktree.key)) return;
            if (!activeDrag.keys.every((key) => reorderableSiblingKeys.includes(key))) return;
            event.preventDefault();
            event.stopPropagation();
            event.dataTransfer.dropEffect = "move";
            const rect = event.currentTarget.getBoundingClientRect();
            const edge = event.clientY < rect.top + rect.height / 2 ? "before" : "after";
            setDropIndicator((cur) => (cur?.key === worktree.key && cur.edge === edge ? cur : { key: worktree.key, edge }));
          }}
          onDragLeave={(event) => {
            const next = event.relatedTarget;
            if (next instanceof Node && event.currentTarget.contains(next)) return;
            setDropIndicator((cur) => (cur?.key === worktree.key ? null : cur));
          }}
          onDrop={(event) => {
            const activeDrag = getActiveSidebarWorktreeDrag();
            if (!onReorderWorktrees || entry.main || !activeDrag || activeDrag.repoKey !== repoDragKey) return;
            if (!activeDrag.keys.every((key) => reorderableSiblingKeys.includes(key))) return;
            event.preventDefault();
            event.stopPropagation();
            const rect = event.currentTarget.getBoundingClientRect();
            const edge = event.clientY < rect.top + rect.height / 2 ? "before" : "after";
            const targetIndex = reorderableSiblingKeys.indexOf(worktree.key);
            if (targetIndex !== -1) {
              const dropIndex = edge === "before" ? targetIndex : targetIndex + 1;
              const reordered = moveWorktreeIdsWithinGroup(reorderableSiblingKeys, activeDrag.keys, dropIndex);
              const changed = reordered.some((key, index) => key !== reorderableSiblingKeys[index]);
              if (changed) {
                onReorderWorktrees(reordered, activeDrag.keys);
              }
            }
            endSidebarWorktreeDrag();
            setDraggingKey(null);
            setDropIndicator(null);
          }}
          onDragEnd={() => {
            endSidebarWorktreeDrag();
            setDraggingKey(null);
            setDropIndicator(null);
          }}
        >
          <button
            type="button"
            className="sidebar-folder__main"
            disabled={Boolean(job)}
            aria-expanded={count ? open : undefined}
            onClick={() => {
              swipe?.close();
              if (worktree.sleeping && onWake) {
                onWake(worktree);
                if (!open) onToggle(worktree.key);
                return;
              }
              onToggle(worktree.key);
            }}
            onContextMenu={(event) => {
              event.preventDefault();
              menuAt(event.clientX, event.clientY);
            }}
          >
            {worktree.manualUnread ? (
              <span className="sidebar-worktree__unread-dot" role="img" aria-label={t.unread} title={t.unread} />
            ) : null}
            <BranchGlyph />
            <span className="sidebar-folder__name sidebar-worktree__name">{label}</span>
            {worktree.pinned ? (
              <span className="sidebar-worktree__badge sidebar-worktree__badge--pin" role="img" aria-label={t.pinned} title={t.pinned}>
                <PinIcon size={11} />
              </span>
            ) : null}
            {worktree.sleeping ? (
              <span className="sidebar-worktree__badge sidebar-worktree__badge--sleep" role="img" aria-label={t.sleeping} title={t.sleeping}>
                <MoonIcon size={11} />
              </span>
            ) : null}
            {worktree.muted ? (
              <span className="sidebar-worktree__badge sidebar-worktree__badge--muted" role="img" aria-label={t.muted} title={t.muted}>
                <BellMinusIcon size={11} />
              </span>
            ) : null}
            {resolvedStatusId ? (
              <span
                className={`sidebar-worktree__status-pill sidebar-worktree__status-pill--${resolvedStatusId}`}
                style={customVisual ? {
                  color: customVisual.color.accent,
                  background: `color-mix(in srgb, ${customVisual.color.accent} 16%, transparent)`,
                } : undefined}
              >
                {worktreeStatusLabel(worktree.workflowStatus!, language, workspaceStatuses)}
              </span>
            ) : null}
            {entry.main ? <span className="sidebar-worktree__tag">{t.main}</span> : null}
            {status?.dirty ? <span className="sidebar-worktree__dirty" role="img" aria-label={t.dirty} title={t.dirty} /> : null}
            {status?.ahead || status?.behind ? (
              <span className="sidebar-worktree__sync" aria-label={[status.ahead ? t.ahead(status.ahead) : "", status.behind ? t.behind(status.behind) : ""].filter(Boolean).join("，")}>
                {status.ahead ? `↑${status.ahead}` : ""}{status.behind ? `↓${status.behind}` : ""}
              </span>
            ) : null}
            {job ? (
              <span role="status" className="worktree-deletion-state"><i className="wtc-spinner" aria-hidden="true" />{deletionLabel(job, language)}</span>
            ) : state ? (
              <span className={`sidebar-session__state sidebar-session__state--${state} sidebar-worktree__state`}>
                <i aria-hidden="true" />
                {t.states[state]}
              </span>
            ) : null}
            {count ? <span className="sidebar-folder__count">{count}</span> : null}
          </button>
          {(worktreeVms?.[worktree.key] ?? worktree.vm) ? (
            <WorktreeVmBadge language={language} {...(worktreeVms?.[worktree.key] ?? worktree.vm)!} />
          ) : null}
          {!job && <span className="sidebar-folder__actions">
            <button type="button" className="sidebar-icon-button" aria-label={`${t.newHere}: ${label}`} title={t.newHere} onClick={() => onNewSession(worktree)}>
              <PlusIcon size={14} />
            </button>
            <button
              type="button"
              className="sidebar-icon-button"
              aria-label={`${t.menu}: ${label}`}
              title={t.menu}
              aria-haspopup="menu"
              aria-expanded={openMenuKey === worktree.key}
              onMouseDown={(event) => {
                if (event.button !== 0 || event.ctrlKey) return;
                event.preventDefault();
                event.stopPropagation();
                suppressMenuClickKey.current = worktree.key;
                const bounds = event.currentTarget.getBoundingClientRect();
                menuAt(bounds.left, bounds.bottom + 4);
              }}
              onClick={(event) => {
                if (suppressMenuClickKey.current === worktree.key) {
                  suppressMenuClickKey.current = null;
                  return;
                }
                const bounds = event.currentTarget.getBoundingClientRect();
                menuAt(bounds.left, bounds.bottom + 4);
              }}
            ><MoreIcon size={14} /></button>
          </span>}
          {!job && !entry.main && onDelete && swipe?.openKey === worktree.key ? <button type="button" className="sidebar-swipe-delete" aria-label={`${language === "zh-CN" ? "删除工作树" : "Delete worktree"}: ${label}`} onClick={(event) => { event.stopPropagation(); swipe.close(); onDelete(worktree); }}>{language === "zh-CN" ? "删除" : "Delete"}</button> : null}
        </div>
        {open && count ? (
          <div className="sidebar-folder__items">
            {renderItems(worktree.sessions, worktree.chats, entry.path)}
          </div>
        ) : null}
        {children.length > 0 ? (
          <div className="sidebar-worktree-children">
            <button
              type="button"
              className="sidebar-worktree__children-pill"
              aria-expanded={childrenExpanded}
              onClick={() => toggleChildren(worktree.key)}
            >
              <span>{t.childrenPill(descendantCount)}</span>
              <span className={`sidebar-worktree__children-caret${childrenExpanded ? " sidebar-worktree__children-caret--open" : ""}`} aria-hidden="true">▾</span>
            </button>
            {childrenExpanded ? (
              <div className="sidebar-worktree-children__list">
                {renderSiblings(children, depth + 1)}
              </div>
            ) : null}
          </div>
        ) : null}
      </section>
    );
  };

  function renderSiblings(nodes: readonly SidebarWorktreeNode[], depth: number): React.JSX.Element[] {
    const pinned: string[] = [];
    const unpinned: string[] = [];
    for (const { worktree } of nodes) {
      if (!worktree.entry.main) (worktree.pinned ? pinned : unpinned).push(worktree.key);
    }
    return nodes.map((node) => renderNode(node, depth, node.worktree.pinned ? pinned : unpinned));
  }

  return <>{renderSiblings(tree, 0)}</>;
}

/** Stale linked worktrees with no sessions/chats, folded under a clickable count row. */
export function FoldedEmptyWorktrees({
  language,
  count,
  days,
  children,
}: {
  language: Language;
  count: number;
  days: number;
  children: ReactNode;
}): React.JSX.Element | null {
  const t = copy[language];
  const [open, setOpen] = useState(false);
  if (count <= 0) return null;
  return (
    <div className="sidebar-unattached sidebar-worktrees-folded-empty" role="group" aria-label={t.foldedEmpty(count)}>
      <button type="button" className="sidebar-worktrees-hidden__toggle" aria-expanded={open} title={t.foldedEmptyHint(days)} onClick={() => setOpen(!open)}>
        <DisclosureChevron open={open} />
        {t.foldedEmpty(count)}
      </button>
      {open ? children : null}
    </div>
  );
}

/** The repository's hidden worktrees: folded under a count, each with 显示. */
export function HiddenWorktrees({ language, hidden, onShow }: { language: Language; hidden: readonly WorktreeEntry[]; onShow(entry: WorktreeEntry): void }): React.JSX.Element | null {
  const t = copy[language];
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState(false);
  if (!hidden.length) return null;
  const shown = all || hidden.length <= HIDDEN_SHOWN + 1 ? hidden : hidden.slice(0, HIDDEN_SHOWN);
  return (
    <div className="sidebar-unattached sidebar-worktrees-hidden" role="group" aria-label={t.hidden(hidden.length)}>
      <button type="button" className="sidebar-worktrees-hidden__toggle" aria-expanded={open} title={t.hiddenHint} onClick={() => setOpen(!open)}>
        <DisclosureChevron open={open} />
        {t.hidden(hidden.length)}
      </button>
      {open ? (
        <>
          {shown.map((entry) => (
            <div key={entry.path} className="sidebar-unattached__row" title={entry.path}>
              <BranchGlyph />
              <span className="sidebar-unattached__name">{worktreeLabel(entry)}</span>
              <span className="sidebar-unattached__note">{entry.path.split("/").filter(Boolean).at(-1)}</span>
              <button type="button" className="sidebar-unattached__attach" aria-label={`${t.show} ${worktreeLabel(entry)}`} onClick={() => onShow(entry)}>{t.show}</button>
            </div>
          ))}
          {shown.length < hidden.length ? (
            <button type="button" className="sidebar-unattached__more" onClick={() => setAll(true)}>{t.more(hidden.length - shown.length)}</button>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

/** 复制路径 / 复制分支名: through the main process's clipboard. */
export function copyText(invoke: WorktreeInvoke, text: string): void {
  void Promise.resolve(invoke(ipcChannels.clipboardWriteText, { text })).catch(() => undefined);
}

/** The repository folder's menu entry for its worktree settings. */
export function worktreeSettingsLabel(language: Language): { label: string; hint: string } {
  return { label: copy[language].settings, hint: copy[language].settingsHint };
}
