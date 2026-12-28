import { useFocusScope } from "../focus-scope";
// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Header toolbar for the Workspace Board: title, multi-select count, live search field, filter
// popover (sleeping/main/detached/sort/project filter), and status column customization menu.
import React, { useEffect, useRef, useState, type ReactNode } from "react";
import type { Language } from "../../../shared/contracts";
import {
  MAX_WORKSPACE_STATUSES,
  type WorkspaceBoardDisplaySettings,
  type WorkspaceBoardFilters,
  type WorkspaceBoardSortBy,
  type WorkspaceStatusColorId,
  type WorkspaceStatusDefinition,
  type WorkspaceStatusIconId,
} from "../../../shared/worktrees";
import { AgentGlyph, CloseIcon, FolderIcon, GearIcon, PlusIcon, SearchIcon } from "../shell/icons";
import type { WorkspaceBoardItem, WorkspaceBoardRepoOption } from "./board-projection";
import {
  formatWorkspaceStatusColorLabel,
  formatWorkspaceStatusIconLabel,
  getWorkspaceStatusVisual,
  WORKSPACE_STATUS_COLOR_OPTIONS,
  WORKSPACE_STATUS_ICON_OPTIONS,
  WorkspaceStatusIcon,
} from "./status-visuals";

const copy = {
  "zh-CN": {
    title: "工作区看板",
    selectedCount: (count: number) => `已选 ${count} 项`,
    searchPlaceholder: "搜索工作区",
    clearSearch: "清除搜索",
    tooLong: "过长",
    filter: "筛选工作区",
    sortLabel: "排序方式",
    sortRecent: "最近活跃",
    sortManual: "手动排序",
    sortName: "名称",
    showAllWorkspaces: "显示全部工作区",
    hideSleeping: "隐藏休眠中的工作区",
    hideMain: "隐藏主 checkout",
    hideDetached: "隐藏游离 HEAD",
    projects: "项目仓库",
    selectAll: "全选",
    clear: "清除",
    resetFilters: "重置筛选",
    boardSettings: "工作区看板设置",
    display: "显示内容",
    directoryPath: "目录显示",
    directoryDepth: ["仅 Worktree", "1 级", "2 级", "3 级"],
    showHost: "显示主机",
    showSummary: "卡片内显示工作总结",
    statuses: "状态列",
    color: "颜色",
    icon: "图标",
    moveLeft: "向左移动",
    moveRight: "向右移动",
    removeStatus: "删除状态",
    addStatus: "添加状态",
    addColumn: "新增状态列",
    addMenu: "添加",
    addAllToBoard: "全部加入看板",
    addAllWithCount: (count: number) => `全部加入看板 (${count})`,
    newTask: "新建任务",
    addProject: "添加本地项目",
    pickExisting: "选择已有任务加入",
    pickPlaceholder: "搜索任务或项目",
    noMoreToAdd: "全部任务已在看板中",
    appearance: "自定义颜色与图标",
    close: "收起工作区看板",
  },
  en: {
    title: "Workspace board",
    selectedCount: (count: number) => `${count} selected`,
    searchPlaceholder: "Search workspaces",
    clearSearch: "Clear search",
    tooLong: "Too long",
    filter: "Filter workspaces",
    sortLabel: "Sort by",
    sortRecent: "Recent activity",
    sortManual: "Manual order",
    sortName: "Name",
    showAllWorkspaces: "Show all workspaces",
    hideSleeping: "Hide sleeping",
    hideMain: "Hide default branch",
    hideDetached: "Hide detached HEAD",
    projects: "Projects",
    selectAll: "Select all",
    clear: "Clear",
    resetFilters: "Reset filters",
    boardSettings: "Workspace board settings",
    display: "Display",
    directoryPath: "Folder path",
    directoryDepth: ["Worktree only", "1 level", "2 levels", "3 levels"],
    showHost: "Show host",
    showSummary: "Show task summary on cards",
    statuses: "Statuses",
    color: "Color",
    icon: "Icon",
    moveLeft: "Move left",
    moveRight: "Move right",
    removeStatus: "Remove status",
    addStatus: "Add status",
    addColumn: "Add column",
    addMenu: "Add",
    addAllToBoard: "Add all to board",
    addAllWithCount: (count: number) => `Add all to board (${count})`,
    newTask: "New task",
    addProject: "Add local project",
    pickExisting: "Add existing tasks",
    pickPlaceholder: "Filter tasks or projects",
    noMoreToAdd: "All tasks are on the board",
    appearance: "Customize appearance",
    close: "Close workspace board",
  },
} as const;

const FilterIcon = (): React.JSX.Element => (
  <svg aria-hidden="true" viewBox="0 0 24 24" width={15} height={15} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 6h18M7 12h10M10 18h4" />
  </svg>
);

const ArrowUpIcon = (): React.JSX.Element => (
  <svg aria-hidden="true" viewBox="0 0 24 24" width={13} height={13} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="m18 15-6-6-6 6" />
  </svg>
);

const ArrowDownIcon = (): React.JSX.Element => (
  <svg aria-hidden="true" viewBox="0 0 24 24" width={13} height={13} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="m6 9 6 6 6-6" />
  </svg>
);

const TrashIcon = (): React.JSX.Element => (
  <svg aria-hidden="true" viewBox="0 0 24 24" width={13} height={13} fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
  </svg>
);

const DisplayFolderIcon = (): React.JSX.Element => (
  <svg aria-hidden="true" viewBox="0 0 24 24" width={14} height={14} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H10l2 2h6.5A2.5 2.5 0 0 1 21 9.5v7A2.5 2.5 0 0 1 18.5 19h-13A2.5 2.5 0 0 1 3 16.5z" />
  </svg>
);

const DisplayHostIcon = (): React.JSX.Element => (
  <svg aria-hidden="true" viewBox="0 0 24 24" width={14} height={14} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="4" width="18" height="12" rx="2" />
    <path d="M8 20h8M12 16v4" />
  </svg>
);

const DisplaySummaryIcon = (): React.JSX.Element => (
  <svg aria-hidden="true" viewBox="0 0 24 24" width={14} height={14} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M4 6h16M4 12h16M4 18h10" />
  </svg>
);

const AddColumnIcon = (): React.JSX.Element => (
  <svg aria-hidden="true" viewBox="0 0 24 24" width={14} height={14} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="4" width="7" height="16" rx="1.5" />
    <rect x="14" y="4" width="7" height="16" rx="1.5" />
  </svg>
);

const AddAllIcon = (): React.JSX.Element => (
  <svg aria-hidden="true" viewBox="0 0 24 24" width={14} height={14} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <path d="M9 12h6M12 9v6" />
  </svg>
);

export interface WorkspaceBoardHeaderProps {
  language: Language;
  sidebarToggle?: ReactNode;
  selectedCount: number;
  query: string;
  isFiltering: boolean;
  isTooLarge: boolean;
  matchCount: number;
  totalCount: number;
  sortBy: WorkspaceBoardSortBy;
  filters: WorkspaceBoardFilters | undefined;
  display?: WorkspaceBoardDisplaySettings;
  availableRepos: readonly WorkspaceBoardRepoOption[];
  statuses: readonly WorkspaceStatusDefinition[];
  addableItems?: readonly WorkspaceBoardItem[];
  addAllCount?: number;
  onQueryChange(query: string): void;
  onClearQuery(): void;
  onSortByChange(sortBy: WorkspaceBoardSortBy): void;
  onFiltersChange(filters: WorkspaceBoardFilters | undefined): void;
  onDisplayChange?(display: WorkspaceBoardDisplaySettings): void;
  onRenameStatus(statusId: string, label: string): void;
  onChangeStatusColor(statusId: string, color: WorkspaceStatusColorId): void;
  onChangeStatusIcon(statusId: string, icon: WorkspaceStatusIconId): void;
  onMoveStatus(statusId: string, direction: -1 | 1): void;
  onRemoveStatus(statusId: string): void;
  onAddStatus(): void;
  onAddAllToBoard?(): void;
  onAddItemToBoard?(key: string): void;
  onNewTask?(): void;
  onAddProject?(): void;
  onClose(): void;
}

export function WorkspaceBoardHeader({
  language,
  sidebarToggle,
  selectedCount,
  query,
  isFiltering,
  isTooLarge,
  matchCount,
  totalCount,
  sortBy,
  filters,
  display,
  availableRepos,
  statuses,
  addableItems = [],
  addAllCount = 0,
  onQueryChange,
  onClearQuery,
  onSortByChange,
  onFiltersChange,
  onDisplayChange,
  onRenameStatus,
  onChangeStatusColor,
  onChangeStatusIcon,
  onMoveStatus,
  onRemoveStatus,
  onAddStatus,
  onAddAllToBoard,
  onAddItemToBoard,
  onNewTask,
  onAddProject,
  onClose,
}: WorkspaceBoardHeaderProps): React.JSX.Element {
  const t = copy[language];
  const [openMenu, setOpenMenu] = useState<"add" | "filter" | "settings" | null>(null);
  const [addFilter, setAddFilter] = useState("");
  const [appearanceStatusId, setAppearanceStatusId] = useState<string | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const actionsRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  useFocusScope(popoverRef, {
    kind: "popover", enabled: Boolean(openMenu), initialFocus: "first", focusKey: openMenu ?? undefined,
    onEscape: () => {
      if (appearanceStatusId) setAppearanceStatusId(null);
      else setOpenMenu(null);
    },
  });

  useEffect(() => {
    if (!openMenu) return;
    const handlePointerDown = (event: Event): void => {
      if (actionsRef.current && event.target instanceof Node && !actionsRef.current.contains(event.target)) {
        if (document.activeElement instanceof HTMLInputElement && actionsRef.current.contains(document.activeElement)) {
          document.activeElement.blur();
        }
        setOpenMenu(null);
        setAppearanceStatusId(null);
      }
    };
    window.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("mousedown", handlePointerDown, true);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("mousedown", handlePointerDown, true);
    };
  }, [openMenu]);

  const activeFilterCount = (filters?.hideSleeping ? 1 : 0)
    + (filters?.hideMainCheckout ? 1 : 0)
    + (filters?.hideDetachedHead ? 1 : 0)
    + (filters?.showAllWorkspaces ? 1 : 0)
    + (filters?.repoKeys?.length ? 1 : 0);

  const directoryPathDepth = display?.directoryPathDepth ?? 0;
  const selectedRepoSet = new Set(filters?.repoKeys ?? []);
  const hasText = query !== "";

  const toggleFilterBool = (key: "hideSleeping" | "hideMainCheckout" | "hideDetachedHead" | "showAllWorkspaces"): void => {
    const next: WorkspaceBoardFilters = { ...(filters ?? {}) };
    if (next[key]) delete next[key];
    else next[key] = true;
    onFiltersChange(next);
  };

  const toggleRepoFilter = (repoKey: string): void => {
    const current = filters?.repoKeys ?? [];
    const nextKeys = current.includes(repoKey)
      ? current.filter((id) => id !== repoKey)
      : [...current, repoKey];
    const next: WorkspaceBoardFilters = { ...(filters ?? {}) };
    if (nextKeys.length) next.repoKeys = nextKeys;
    else delete next.repoKeys;
    onFiltersChange(next);
  };

  const filteredAddableItems = addFilter.trim()
    ? addableItems.filter((item) => {
        const needle = addFilter.trim().toLowerCase();
        return item.label.toLowerCase().includes(needle)
          || item.repoName.toLowerCase().includes(needle)
          || (item.branch?.toLowerCase().includes(needle) ?? false);
      })
    : addableItems;

  return (
    <header className="wb-header">
      <div className="wb-header__left">
        {sidebarToggle ? <div className="wb-header__sidebar-toggle">{sidebarToggle}</div> : null}
        <h2 className="wb-header__title">
          <span>{t.title}</span>
          {selectedCount > 1 ? (
            <span className="wb-header__selected-pill">{t.selectedCount(selectedCount)}</span>
          ) : null}
        </h2>
        <div className="wb-search">
          <SearchIcon size={13} className="wb-search__icon" />
          <input
            ref={searchInputRef}
            type="text"
            className="wb-search__input"
            data-testid="board-search-input"
            value={query}
            aria-label={t.searchPlaceholder}
            placeholder={t.searchPlaceholder}
            aria-invalid={isTooLarge || undefined}
            onChange={(event) => onQueryChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
              event.preventDefault();
              event.stopPropagation();
              if (hasText) onClearQuery();
              else onClose();
            }}
          />
          {hasText ? (
            <div className="wb-search__trailing">
              {isTooLarge ? (
                <span className="wb-search__too-long">{t.tooLong}</span>
              ) : isFiltering ? (
                <span className="wb-search__count">{matchCount} / {totalCount}</span>
              ) : null}
              <button
                type="button"
                className="wb-search__clear"
                data-testid="board-search-clear"
                aria-label={t.clearSearch} title={t.clearSearch}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  onClearQuery();
                  searchInputRef.current?.focus();
                }}
              >
                <CloseIcon size={12} />
              </button>
            </div>
          ) : null}
        </div>
      </div>

      <div className="wb-header__actions" ref={actionsRef}>
        <div className="wb-popover-anchor">
          <button
            type="button"
            className={`wb-icon-btn${openMenu === "filter" || activeFilterCount > 0 ? " wb-icon-btn--active" : ""}`}
            aria-label={t.filter}
            aria-expanded={openMenu === "filter"}
            title={t.filter}
            onClick={() => {
              setAppearanceStatusId(null);
              setOpenMenu((current) => (current === "filter" ? null : "filter"));
            }}
          >
            <FilterIcon />
            {activeFilterCount > 0 ? (
              <span className="wb-icon-btn__badge" aria-hidden="true">{activeFilterCount}</span>
            ) : null}
          </button>
          {openMenu === "filter" ? (
            <div ref={popoverRef} className="wb-popover wb-popover--filter" role="dialog" aria-label={t.filter}>
              <div className="wb-popover__section">
                <div className="wb-popover__label">{t.sortLabel}</div>
                <div className="wb-sort-pills" role="radiogroup" aria-label={t.sortLabel}>
                  {(["recent", "manual", "name"] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      role="radio"
                      aria-checked={sortBy === mode}
                      className={`wb-sort-pill${sortBy === mode ? " wb-sort-pill--active" : ""}`}
                      onClick={() => onSortByChange(mode)}
                    >
                      {mode === "recent" ? t.sortRecent : mode === "manual" ? t.sortManual : t.sortName}
                    </button>
                  ))}
                </div>
              </div>
              <hr className="wb-popover__sep" />
              <div className="wb-popover__section">
                <label className="wb-toggle-row">
                  <input type="checkbox" checked={Boolean(filters?.showAllWorkspaces)} onChange={() => toggleFilterBool("showAllWorkspaces")} />
                  <span>{t.showAllWorkspaces}</span>
                </label>
                <label className="wb-toggle-row">
                  <input type="checkbox" checked={Boolean(filters?.hideSleeping)} onChange={() => toggleFilterBool("hideSleeping")} />
                  <span>{t.hideSleeping}</span>
                </label>
                <label className="wb-toggle-row">
                  <input type="checkbox" checked={Boolean(filters?.hideMainCheckout)} onChange={() => toggleFilterBool("hideMainCheckout")} />
                  <span>{t.hideMain}</span>
                </label>
                <label className="wb-toggle-row">
                  <input type="checkbox" checked={Boolean(filters?.hideDetachedHead)} onChange={() => toggleFilterBool("hideDetachedHead")} />
                  <span>{t.hideDetached}</span>
                </label>
              </div>
              {availableRepos.length > 1 ? (
                <>
                  <hr className="wb-popover__sep" />
                  <div className="wb-popover__section">
                    <div className="wb-popover__row-head">
                      <span className="wb-popover__label">{t.projects}</span>
                      <span className="wb-popover__mini-actions">
                        <button
                          type="button"
                          onClick={() => onFiltersChange({ ...(filters ?? {}), repoKeys: availableRepos.map((r) => r.repoKey) })}
                        >
                          {t.selectAll}
                        </button>
                        <button
                          type="button"
                          disabled={selectedRepoSet.size === 0}
                          onClick={() => {
                            const { repoKeys: _old, ...rest } = filters ?? {};
                            onFiltersChange(rest);
                          }}
                        >
                          {t.clear}
                        </button>
                      </span>
                    </div>
                    <div className="wb-repo-filter-list">
                      {availableRepos.map((repo) => (
                        <label key={repo.repoKey} className="wb-toggle-row">
                          <input
                            type="checkbox"
                            checked={selectedRepoSet.has(repo.repoKey)}
                            onChange={() => toggleRepoFilter(repo.repoKey)}
                          />
                          <span className="wb-repo-filter__name" title={repo.repoName}>{repo.repoName}</span>
                          {!repo.isLocal ? <span className="wb-repo-filter__host" title={repo.hostName}>{repo.hostName}</span> : null}
                          <span className="wb-repo-filter__count">{repo.count}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                </>
              ) : null}
              {activeFilterCount > 0 ? (
                <>
                  <hr className="wb-popover__sep" />
                  <button
                    type="button"
                    className="wb-popover__reset"
                    onClick={() => onFiltersChange(undefined)}
                  >
                    {t.resetFilters}
                  </button>
                </>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="wb-popover-anchor">
          <button
            type="button"
            className={`wb-icon-btn${openMenu === "settings" ? " wb-icon-btn--active" : ""}`}
            aria-label={t.boardSettings}
            aria-expanded={openMenu === "settings"}
            title={t.boardSettings}
            onClick={() => {
              setAppearanceStatusId(null);
              setOpenMenu((current) => (current === "settings" ? null : "settings"));
            }}
          >
            <GearIcon size={15} />
          </button>
          {openMenu === "settings" ? (
            <div ref={popoverRef} className="wb-popover wb-popover--settings" role="dialog" aria-label={t.boardSettings}>
              <div className="wb-popover__section wb-display-switches">
                <div className="wb-popover__label">{t.display}</div>
                <label className="wb-switch-row">
                  <span className="wb-switch-row__icon"><DisplayFolderIcon /></span>
                  <span className="wb-switch-row__label">{t.directoryPath}</span>
                  <input
                    type="checkbox"
                    role="switch"
                    aria-label={t.directoryPath}
                    checked={directoryPathDepth > 0}
                    disabled={!onDisplayChange}
                    onChange={(event) => onDisplayChange?.({
                      ...display,
                      directoryPathDepth: event.currentTarget.checked ? (directoryPathDepth > 0 ? directoryPathDepth : 1) : 0,
                    })}
                  />
                </label>
                {directoryPathDepth > 0 ? (
                  <div
                    className="wb-sort-pills wb-depth-subpills"
                    role="radiogroup"
                    aria-label={t.directoryPath}
                  >
                    {([1, 2, 3] as const).map((depth) => (
                      <button
                        key={depth}
                        type="button"
                        role="radio"
                        aria-checked={directoryPathDepth === depth}
                        className={`wb-sort-pill${directoryPathDepth === depth ? " wb-sort-pill--active" : ""}`}
                        disabled={!onDisplayChange}
                        onClick={() => onDisplayChange?.({ ...display, directoryPathDepth: depth })}
                      >
                        {t.directoryDepth[depth]}
                      </button>
                    ))}
                  </div>
                ) : null}
                <label className="wb-switch-row">
                  <span className="wb-switch-row__icon"><DisplayHostIcon /></span>
                  <span className="wb-switch-row__label">{t.showHost}</span>
                  <input
                    type="checkbox"
                    role="switch"
                    aria-label={t.showHost}
                    checked={Boolean(display?.showHost)}
                    disabled={!onDisplayChange}
                    onChange={(event) => onDisplayChange?.({ ...display, showHost: event.currentTarget.checked })}
                  />
                </label>
                <label className="wb-switch-row">
                  <span className="wb-switch-row__icon"><DisplaySummaryIcon /></span>
                  <span className="wb-switch-row__label">{t.showSummary}</span>
                  <input
                    type="checkbox"
                    role="switch"
                    aria-label={t.showSummary}
                    checked={Boolean(display?.showSummary)}
                    disabled={!onDisplayChange}
                    onChange={(event) => onDisplayChange?.({ ...display, showSummary: event.currentTarget.checked })}
                  />
                </label>
              </div>
              <hr className="wb-popover__sep" />
              <div className="wb-popover__label">{t.statuses}</div>
              <div className="wb-status-editor-list">
                {statuses.map((status, index) => {
                  const visual = getWorkspaceStatusVisual(status);
                  const appearanceOpen = appearanceStatusId === status.id;
                  const filteredAddableItems = addFilter.trim()
    ? addableItems.filter((item) => {
        const needle = addFilter.trim().toLowerCase();
        return item.label.toLowerCase().includes(needle)
          || item.repoName.toLowerCase().includes(needle)
          || (item.branch?.toLowerCase().includes(needle) ?? false);
      })
    : addableItems;

  return (
                    <div key={status.id} className="wb-status-editor-item">
                      <div className="wb-status-editor-row">
                        <button
                          type="button"
                          className={`wb-status-appearance-btn${appearanceOpen ? " wb-status-appearance-btn--open" : ""}`}
                          aria-label={`${t.appearance}: ${status.label}`}
                          title={t.appearance}
                          style={{ color: visual.color.accent }}
                          onClick={() => setAppearanceStatusId((cur) => (cur === status.id ? null : status.id))}
                        >
                          <WorkspaceStatusIcon iconId={visual.iconId} size={14} />
                        </button>
                        <input
                          key={`${status.id}:${status.label}`}
                          type="text"
                          className="wb-status-editor-input"
                          defaultValue={status.label}
                          maxLength={32}
                          aria-label={status.label}
                          onBlur={(event) => onRenameStatus(status.id, event.target.value)}
                          onKeyDown={(event) => {
                            event.stopPropagation();
                            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                              event.currentTarget.blur();
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="wb-status-editor-action"
                          disabled={index === 0}
                          aria-label={`${t.moveLeft}: ${status.label}`}
                          title={t.moveLeft}
                          onClick={() => onMoveStatus(status.id, -1)}
                        >
                          <ArrowUpIcon />
                        </button>
                        <button
                          type="button"
                          className="wb-status-editor-action"
                          disabled={index === statuses.length - 1}
                          aria-label={`${t.moveRight}: ${status.label}`}
                          title={t.moveRight}
                          onClick={() => onMoveStatus(status.id, 1)}
                        >
                          <ArrowDownIcon />
                        </button>
                        <button
                          type="button"
                          className="wb-status-editor-action wb-status-editor-action--danger"
                          disabled={statuses.length <= 1}
                          aria-label={`${t.removeStatus}: ${status.label}`}
                          title={t.removeStatus}
                          onClick={() => onRemoveStatus(status.id)}
                        >
                          <TrashIcon />
                        </button>
                      </div>
                      {appearanceOpen ? (
                        <div className="wb-appearance-panel">
                          <div className="wb-appearance-panel__label">{t.color}</div>
                          <div className="wb-appearance-colors">
                            {WORKSPACE_STATUS_COLOR_OPTIONS.map((option) => (
                              <button
                                key={option.id}
                                type="button"
                                className={`wb-appearance-color${visual.color.id === option.id ? " wb-appearance-color--active" : ""}`}
                                aria-label={formatWorkspaceStatusColorLabel(option, language)}
                                title={formatWorkspaceStatusColorLabel(option, language)}
                                onClick={() => onChangeStatusColor(status.id, option.id)}
                              >
                                <span style={{ background: option.accent }} />
                              </button>
                            ))}
                          </div>
                          <div className="wb-appearance-panel__label">{t.icon}</div>
                          <div className="wb-appearance-icons">
                            {WORKSPACE_STATUS_ICON_OPTIONS.map((option) => (
                              <button
                                key={option.id}
                                type="button"
                                className={`wb-appearance-icon${visual.iconId === option.id ? " wb-appearance-icon--active" : ""}`}
                                aria-label={formatWorkspaceStatusIconLabel(option, language)}
                                title={formatWorkspaceStatusIconLabel(option, language)}
                                style={{ color: visual.color.accent }}
                                onClick={() => onChangeStatusIcon(status.id, option.id)}
                              >
                                <WorkspaceStatusIcon iconId={option.id} size={14} />
                              </button>
                            ))}
                          </div>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
              <button
                type="button"
                className="wb-status-add-btn"
                disabled={statuses.length >= MAX_WORKSPACE_STATUSES}
                onClick={onAddStatus}
              >
                <PlusIcon size={13} />
                <span>{t.addStatus}</span>
              </button>
            </div>
          ) : null}
        </div>

        <div className="wb-popover-anchor">
          <button
            type="button"
            className={`wb-icon-btn${openMenu === "add" ? " wb-icon-btn--active" : ""}`}
            data-testid="board-add-menu-btn"
            aria-label={t.addMenu}
            aria-expanded={openMenu === "add"}
            title={t.addMenu}
            onClick={() => {
              setAppearanceStatusId(null);
              setAddFilter("");
              setOpenMenu((current) => (current === "add" ? null : "add"));
            }}
          >
            <PlusIcon size={15} />
          </button>
          {openMenu === "add" ? (
            <div ref={popoverRef} className="wb-popover wb-popover--add" role="dialog" aria-label={t.addMenu}>
              <div className="wb-popover__section wb-add-menu__actions">
                <button
                  type="button"
                  className="wb-add-menu__item"
                  disabled={statuses.length >= MAX_WORKSPACE_STATUSES}
                  onClick={() => {
                    setOpenMenu(null);
                    onAddStatus();
                  }}
                >
                  <AddColumnIcon />
                  <span>{t.addColumn}</span>
                </button>
                {onAddAllToBoard ? (
                  <button
                    type="button"
                    className="wb-add-menu__item"
                    disabled={addAllCount === 0}
                    onClick={() => {
                      setOpenMenu(null);
                      onAddAllToBoard();
                    }}
                  >
                    <AddAllIcon />
                    <span>{addAllCount > 0 ? t.addAllWithCount(addAllCount) : t.addAllToBoard}</span>
                  </button>
                ) : null}
                {onNewTask ? (
                  <button
                    type="button"
                    className="wb-add-menu__item"
                    onClick={() => {
                      setOpenMenu(null);
                      onNewTask();
                    }}
                  >
                    <PlusIcon size={14} />
                    <span>{t.newTask}</span>
                  </button>
                ) : null}
                {onAddProject ? (
                  <button
                    type="button"
                    className="wb-add-menu__item"
                    onClick={() => {
                      setOpenMenu(null);
                      onAddProject();
                    }}
                  >
                    <FolderIcon size={14} />
                    <span>{t.addProject}</span>
                  </button>
                ) : null}
              </div>

              {onAddItemToBoard ? (
                <>
                  <hr className="wb-popover__sep" />
                  <div className="wb-popover__section">
                    <div className="wb-popover__label">{t.pickExisting}</div>
                    {addableItems.length > 5 ? (
                      <div className="wb-add-menu__search">
                        <SearchIcon size={12} className="wb-search__icon" />
                        <input
                          type="text"
                          className="wb-add-menu__search-input"
                          value={addFilter}
                          placeholder={t.pickPlaceholder}
                          aria-label={t.pickPlaceholder}
                          onChange={(event) => setAddFilter(event.target.value)}
                          onKeyDown={(event) => event.stopPropagation()}
                        />
                      </div>
                    ) : null}
                    {filteredAddableItems.length > 0 ? (
                      <div className="wb-add-menu__picker">
                        {filteredAddableItems.map((item) => (
                          <button
                            key={item.key}
                            type="button"
                            className="wb-add-menu__pick-row"
                            title={`${item.label} · ${item.repoName}`}
                            onClick={() => onAddItemToBoard(item.key)}
                          >
                            <span className="wb-add-menu__pick-icon">
                              {item.primaryAgent && item.primaryAgent !== "terminal"
                                ? <AgentGlyph agent={item.primaryAgent} />
                                : <FolderIcon size={13} />}
                            </span>
                            <span className="wb-add-menu__pick-body">
                              <span className="wb-add-menu__pick-title">{item.label}</span>
                              <span className="wb-add-menu__pick-sub">
                                {item.repoName}{item.branch ? ` · ${item.branch}` : ""}
                              </span>
                            </span>
                            <span className="wb-add-menu__pick-plus" aria-hidden="true">
                              <PlusIcon size={12} />
                            </span>
                          </button>
                        ))}
                      </div>
                    ) : (
                      <div className="wb-add-menu__empty">{t.noMoreToAdd}</div>
                    )}
                  </div>
                </>
              ) : null}
            </div>
          ) : null}
        </div>

        <button
          type="button"
          className="wb-icon-btn"
          data-testid="board-close"
          aria-label={t.close}
          title={`${t.close} (Esc)`}
          onClick={onClose}
        >
          <CloseIcon size={15} />
        </button>
      </div>
    </header>
  );
}
