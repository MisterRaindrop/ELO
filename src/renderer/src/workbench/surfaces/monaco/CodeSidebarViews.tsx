import React from "react";
import {
  formatShortcutCombo,
  type CodeEditorSettings,
} from "../../../../../shared/code-editor-settings";
import type { Language, RemoteGitCommit } from "../../../../../shared/contracts";
import type {
  LspDiagnosticItem,
  LspServerStatusEntry,
  SurfaceGitBlameResult,
  SurfaceGitCompareFile,
  SurfaceGitStashEntry,
  SurfaceSearchFileGroup,
  SurfaceSearchResult,
  SurfaceTodoItem,
} from "../../../../../shared/surface-workbench";
import { CodeDiffReviewBar } from "../CodeDiffReviewBar";
import { ReviewGuidePanel } from "../ReviewGuidePanel";
import {
  formatReviewCommentLocation,
  type LocalReviewComment,
} from "../CodeReviewCommentsStore";
import type { CodeWorkbenchPlugin } from "../CodeWorkbenchPluginRegistry";
import { FileTypeIcon } from "../code-file-icons";
import type { OutlineSymbol } from "../monaco-setup";
import { formatRelativeTime, outlineKindTag, type MonacoCodeCopy } from "./copy";
import { getBaseName } from "./helpers";
import {
  ChevronIcon,
  ExpandDiagonalIcon,
  RefreshIcon,
  SparkleIcon,
} from "./icons";
import {
  GRAPH_LANE_COLORS,
  type GitOutputEntry,
  type JumpLocation,
  type OpenFileTab,
  type SidebarViewId,
} from "./types";

export interface CodeSearchSidebarProps {
  t: MonacoCodeCopy;
  language: Language;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  searchQuery: string;
  wholeWord: boolean;
  searchCaseSensitive: boolean;
  searchRegex: boolean;
  replaceOpen: boolean;
  replacement: string;
  searchInclude: string;
  searchExclude: string;
  searchLoading: boolean;
  searchError: string | null;
  searchResult: SurfaceSearchResult | null;
  filteredSearchGroups: SurfaceSearchFileGroup[];
  filteredSearchMatchCount: number;
  onSearchQueryChange(value: string): void;
  onToggleWholeWord(): void;
  onToggleCaseSensitive(): void;
  onToggleRegex(): void;
  onToggleReplaceOpen(): void;
  onReplacementChange(value: string): void;
  onSearchIncludeChange(value: string): void;
  onSearchExcludeChange(value: string): void;
  onRunSearch(): void;
  onReplaceMatches(filePath?: string): void;
  onNavigate(location: JumpLocation, pushHistory?: boolean): void;
}

export function CodeSearchSidebar({
  t,
  language,
  searchInputRef,
  searchQuery,
  wholeWord,
  searchCaseSensitive,
  searchRegex,
  replaceOpen,
  replacement,
  searchInclude,
  searchExclude,
  searchLoading,
  searchError,
  searchResult,
  filteredSearchGroups,
  filteredSearchMatchCount,
  onSearchQueryChange,
  onToggleWholeWord,
  onToggleCaseSensitive,
  onToggleRegex,
  onToggleReplaceOpen,
  onReplacementChange,
  onSearchIncludeChange,
  onSearchExcludeChange,
  onRunSearch,
  onReplaceMatches,
  onNavigate,
}: CodeSearchSidebarProps): React.JSX.Element {
  const menuLabel = (zh: string, en: string) => (language === "zh-CN" ? zh : en);

  return (
    <div className="monaco-code__drawer-pane">
      <div className="monaco-code__section-head">
        <span className="monaco-code__section-title">{t.sidebarSearch.toUpperCase()}</span>
        <button
          type="button"
          className="monaco-code__icon-btn monaco-code__icon-btn--xs"
          title={t.refresh}
          aria-label={t.refresh}
          disabled={!searchQuery.trim() || searchLoading}
          onClick={onRunSearch}
        >
          <RefreshIcon />
        </button>
      </div>

      <div className="monaco-code__search-form">
        <div className="monaco-code__search-input-wrap">
          <input
            ref={searchInputRef}
            type="text"
            className="monaco-code__search-input"
            value={searchQuery}
            placeholder={t.searchPlaceholder}
            onChange={(e) => onSearchQueryChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                onRunSearch();
              }
            }}
          />
          <div className="monaco-code__search-flags">
            <button
              type="button"
              className={`monaco-code__search-flag${wholeWord ? " active" : ""}`}
              aria-pressed={wholeWord}
              title={menuLabel("全字匹配", "Whole word")}
              aria-label={menuLabel("全字匹配", "Whole word")}
              onClick={onToggleWholeWord}
            >
              ab
            </button>
            <button
              type="button"
              className={`monaco-code__search-flag${searchCaseSensitive ? " active" : ""}`}
              title={t.searchCase}
              aria-label={t.searchCase}
              data-tooltip={menuLabel("区分大小写", "Match case")}
              onClick={onToggleCaseSensitive}
            >
              Aa
            </button>
            <button
              type="button"
              className={`monaco-code__search-flag${searchRegex ? " active" : ""}`}
              title={t.searchRegex}
              aria-label={t.searchRegex}
              data-tooltip={menuLabel("正则匹配", "Regex")}
              onClick={onToggleRegex}
            >
              .*
            </button>
          </div>
        </div>

        <button
          className="monaco-code__replace-toggle"
          aria-expanded={replaceOpen}
          onClick={onToggleReplaceOpen}
        >
          <ChevronIcon open={replaceOpen} />
          {menuLabel("替换", "Replace")}
        </button>
        {replaceOpen && (
          <div className="monaco-code__inline-bar">
            <input
              placeholder={menuLabel("替换…", "Replace…")}
              value={replacement}
              onChange={(e) => onReplacementChange(e.target.value)}
            />
            <button
              disabled={!searchQuery.trim() || searchLoading}
              onClick={() => onReplaceMatches()}
            >
              {menuLabel("全部替换", "Replace All")}
            </button>
          </div>
        )}
        <label className="monaco-code__search-field">
          <span>{t.searchIncludeLabel}</span>
          <input
            type="text"
            value={searchInclude}
            placeholder={t.searchIncludePlaceholder}
            onChange={(e) => onSearchIncludeChange(e.target.value)}
          />
        </label>

        <label className="monaco-code__search-field">
          <span>{t.searchExcludeLabel}</span>
          <input
            type="text"
            value={searchExclude}
            placeholder={t.searchExcludePlaceholder}
            onChange={(e) => onSearchExcludeChange(e.target.value)}
          />
        </label>
      </div>

      {searchResult ? (
        <div className="monaco-code__search-meta">
          {t.searchSummary(filteredSearchMatchCount, filteredSearchGroups.length, searchResult.durationMs)}
        </div>
      ) : null}

      <div className="monaco-code__search-results">
        {!searchQuery.trim() ? (
          <div className="monaco-code__drawer-empty">{t.searchHint}</div>
        ) : searchLoading ? (
          <div className="monaco-code__drawer-empty">{t.loading}</div>
        ) : searchError ? (
          <div className="monaco-code__drawer-empty">{searchError}</div>
        ) : filteredSearchGroups.length === 0 ? (
          <div className="monaco-code__drawer-empty">{t.searchNoResults}</div>
        ) : (
          filteredSearchGroups.map((group) => {
            const base = getBaseName(group.relativePath);
            const dir = group.relativePath.includes("/")
              ? group.relativePath.slice(0, group.relativePath.lastIndexOf("/"))
              : "";
            return (
              <div key={group.path} className="monaco-code__search-group">
                <div className="monaco-code__search-file" title={group.relativePath}>
                  <FileTypeIcon name={base} />
                  <span className="monaco-code__search-fname">{base}</span>
                  {dir ? <span className="monaco-code__search-fdir">{dir}</span> : null}
                  {replaceOpen && (
                    <button
                      className="monaco-code__git-mini-btn"
                      onClick={() => onReplaceMatches(group.path)}
                    >
                      {menuLabel("替换此文件", "Replace in File")}
                    </button>
                  )}
                  <span className="monaco-code__count-badge">{group.matches.length}</span>
                </div>
                {group.matches.map((m, idx) => (
                  <button
                    key={`${group.path}:${m.line}:${m.column}:${idx}`}
                    type="button"
                    className="monaco-code__search-hit"
                    onClick={() => onNavigate({ path: group.path, line: m.line, mode: "source" }, true)}
                  >
                    <span className="monaco-code__search-ln">{m.line}</span>
                    <span className="monaco-code__search-txt">{m.text.trim()}</span>
                  </button>
                ))}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

export interface CodePluginsSidebarProps {
  t: MonacoCodeCopy;
  language: Language;
  plugins: readonly CodeWorkbenchPlugin[];
  settings: CodeEditorSettings;
  onUpdateSettings(next: CodeEditorSettings): void;
  onOpenProblems(): void;
  onActivateSidebarView(id: SidebarViewId): void;
  onOpenGitGraph(): void;
}

export function CodePluginsSidebar({
  t,
  language,
  plugins,
  settings,
  onUpdateSettings,
  onOpenProblems,
  onActivateSidebarView,
  onOpenGitGraph,
}: CodePluginsSidebarProps): React.JSX.Element {
  const openLabel = language === "zh-CN" ? "打开" : "Open";

  return (
    <div className="monaco-code__drawer-pane">
      <div className="monaco-code__section-head">
        <span className="monaco-code__section-title">{t.pluginsTitle}</span>
      </div>

      <div className="monaco-code__plugins-list">
        {plugins.map((plugin) => {
          const key = plugin.settingKey;
          return (
            <div key={plugin.id} className="monaco-code__plugin-card monaco-code__plugin-card--row">
              <span className="monaco-code__plugin-icon" aria-hidden="true">
                {plugin.icon}
              </span>
              <div className="monaco-code__plugin-meta">
                <div className="monaco-code__plugin-name">{plugin.name[language]}</div>
                <div className="monaco-code__plugin-desc">{plugin.description[language]}</div>
              </div>
              {key && (
                <button
                  type="button"
                  role="switch"
                  aria-label={plugin.name[language]}
                  title={plugin.name[language]}
                  aria-checked={settings[key]}
                  className={`monaco-code__switch${settings[key] ? " is-on" : ""}`}
                  onClick={() => onUpdateSettings({ ...settings, [key]: !settings[key] })}
                >
                  <span className="monaco-code__switch-thumb" />
                </button>
              )}
              {plugin.openActionId && (
                <button
                  type="button"
                  className="monaco-code__btn"
                  disabled={key && !settings[key]}
                  onClick={() => {
                    if (plugin.openActionId === "problems") onOpenProblems();
                    else if (plugin.openActionId === "todo") onActivateSidebarView("todo");
                    else onOpenGitGraph();
                  }}
                >
                  {openLabel}
                </button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export interface CodeTodoSidebarProps {
  t: MonacoCodeCopy;
  todos: SurfaceTodoItem[];
  todosLoading: boolean;
  onRefresh(): void;
  onNavigate(location: JumpLocation, pushHistory?: boolean): void;
}

export function CodeTodoSidebar({
  t,
  todos,
  todosLoading,
  onRefresh,
  onNavigate,
}: CodeTodoSidebarProps): React.JSX.Element {
  return (
    <div className="monaco-code__drawer-pane">
      <div className="monaco-code__section-head">
        <span className="monaco-code__section-title">
          {t.todoViewTitle}
          {todos.length > 0 ? ` (${todos.length})` : ""}
        </span>
        <div className="monaco-code__section-actions">
          <button
            type="button"
            className="monaco-code__icon-btn monaco-code__icon-btn--xs"
            title={t.refresh}
            aria-label={t.refresh}
            disabled={todosLoading}
            onClick={onRefresh}
          >
            <RefreshIcon />
          </button>
        </div>
      </div>
      <div className="monaco-code__standalone-list">
        {todosLoading ? (
          <div className="monaco-code__drawer-empty">{t.loading}</div>
        ) : todos.length === 0 ? (
          <div className="monaco-code__drawer-empty">{t.noTodos}</div>
        ) : (
          todos.map((item, idx) => (
            <button
              key={`${item.path}:${item.line}:${idx}`}
              type="button"
              className="monaco-code__todo-row"
              title={`${item.relativePath}:${item.line}`}
              onClick={() => onNavigate({ path: item.path, line: item.line, mode: "source" }, true)}
            >
              <div className="monaco-code__todo-top">
                <span className="monaco-code__todo-tag">{item.tag}</span>
                <span className="monaco-code__todo-loc">
                  {getBaseName(item.relativePath)}:{item.line}
                </span>
              </div>
              <div className="monaco-code__todo-text">{item.text}</div>
            </button>
          ))
        )}
      </div>
    </div>
  );
}

export interface CodeOutlineSidebarProps {
  t: MonacoCodeCopy;
  activeFileTab: OpenFileTab | null;
  outlineSymbols: OutlineSymbol[];
  onRevealLine(line: number): void;
}

export function CodeOutlineSidebar({
  t,
  activeFileTab,
  outlineSymbols,
  onRevealLine,
}: CodeOutlineSidebarProps): React.JSX.Element {
  return (
    <div className="monaco-code__drawer-pane">
      <div className="monaco-code__section-head">
        <span className="monaco-code__section-title">
          {t.outlineViewTitle}
          {outlineSymbols.length > 0 ? ` (${outlineSymbols.length})` : ""}
        </span>
        {activeFileTab ? (
          <span className="monaco-code__meta-lang" title={activeFileTab.path}>
            {activeFileTab.name}
          </span>
        ) : null}
      </div>
      <div className="monaco-code__standalone-list">
        {!activeFileTab ? (
          <div className="monaco-code__drawer-empty">{t.noActiveFile}</div>
        ) : outlineSymbols.length === 0 ? (
          <div className="monaco-code__drawer-empty">{t.noOutline}</div>
        ) : (
          outlineSymbols.map((sym, idx) => (
            <button
              key={`${sym.name}:${sym.line}:${idx}`}
              type="button"
              className="monaco-code__outline-row"
              onClick={() => onRevealLine(sym.line)}
            >
              <span className={`monaco-code__sym-badge monaco-code__sym-badge--${sym.kind}`}>
                {sym.detail ?? outlineKindTag(sym.kind)}
              </span>
              <span className="monaco-code__outline-name">{sym.name}</span>
              <span className="monaco-code__outline-ln">:{sym.line}</span>
            </button>
          ))
        )}
      </div>
    </div>
  );
}

export interface CodeGitAuxSectionsProps {
  t: MonacoCodeCopy;
  language: Language;
  reviewHostId: string;
  reviewRepoPath?: string;
  repositoryPath?: string;
  targetSessionName?: string;
  canSendToSession: boolean;
  reviewComments: LocalReviewComment[];
  changedSentComments: LocalReviewComment[];
  gitLabFill?: (prompt: string) => Promise<void>;
  gitLabSessionName?: string;
  gitLabTargetUnavailable: boolean;
  gitReviewCommentsOpen: boolean;
  gitAgentReviewOpen: boolean;
  gitGraphMiniOpen: boolean;
  stashesOpen: boolean;
  stashes: SurfaceGitStashEntry[];
  stashDetail: { ref: string; files: SurfaceGitCompareFile[] } | null;
  gitBusyKey: string | null;
  gitOutputOpen: boolean;
  gitOutputLog: GitOutputEntry[];
  recentMiniCommits: RemoteGitCommit[];
  onToggleReviewCommentsOpen(): void;
  onToggleAgentReviewOpen(): void;
  onToggleGraphMiniOpen(): void;
  onToggleStashesOpen(): void;
  onCloseGitOutput(): void;
  onClearGitOutput(): void;
  onPackReviewCommentsToAgent(): Promise<void>;
  onResolveChangedSent(): void;
  onNotify(text: string, tone?: "ok" | "warn"): void;
  onJumpToReviewComment(comment: LocalReviewComment): void;
  onToggleReviewCommentResolved(comment: LocalReviewComment): void;
  onDeleteReviewComment(id: string): void;
  onAgentReviewFindIssues(): void;
  onOpenGuideStop?(filePath: string, startLine?: number): void;
  onSendToSession?(prompt: string): Promise<void>;
  onOpenGitGraphTab(): void;
  onInspectStash(ref: string): void;
  onApplyStash(entry: SurfaceGitStashEntry, action: "Apply" | "Pop" | "Drop"): void;
}

export function CodeGitAuxSections({
  t,
  language,
  reviewHostId,
  reviewRepoPath,
  repositoryPath,
  targetSessionName,
  canSendToSession,
  reviewComments,
  changedSentComments,
  gitLabFill,
  gitLabSessionName,
  gitLabTargetUnavailable,
  gitReviewCommentsOpen,
  gitAgentReviewOpen,
  gitGraphMiniOpen,
  stashesOpen,
  stashes,
  stashDetail,
  gitBusyKey,
  gitOutputOpen,
  gitOutputLog,
  recentMiniCommits,
  onToggleReviewCommentsOpen,
  onToggleAgentReviewOpen,
  onToggleGraphMiniOpen,
  onToggleStashesOpen,
  onCloseGitOutput,
  onClearGitOutput,
  onPackReviewCommentsToAgent,
  onResolveChangedSent,
  onNotify,
  onJumpToReviewComment,
  onToggleReviewCommentResolved,
  onDeleteReviewComment,
  onAgentReviewFindIssues,
  onOpenGuideStop,
  onSendToSession,
  onOpenGitGraphTab,
  onInspectStash,
  onApplyStash,
}: CodeGitAuxSectionsProps): React.JSX.Element {
  const menuLabel = (zh: string, en: string) => (language === "zh-CN" ? zh : en);

  return (
    <>
      {/* Section 1.5: REVIEW COMMENTS */}
      <div className="monaco-code__git-sec">
        <div className="monaco-code__section-head">
          <button
            type="button"
            className="monaco-code__section-toggle"
            onClick={onToggleReviewCommentsOpen}
          >
            <ChevronIcon open={gitReviewCommentsOpen} />
            <span className="monaco-code__section-title">
              REVIEW COMMENTS ({reviewComments.length})
            </span>
          </button>
        </div>
        {gitReviewCommentsOpen ? (
          <div className="monaco-code__review-sidebar">
            <CodeDiffReviewBar
              compact
              hostId={reviewHostId}
              repositoryPath={reviewRepoPath}
              language={language}
              targetSessionName={targetSessionName}
              canSendToSession={canSendToSession}
              comments={reviewComments}
              changedSentComments={changedSentComments}
              onPackAndFillToAgent={onPackReviewCommentsToAgent}
              onFillAgent={gitLabFill}
              gitLabSessionName={gitLabSessionName}
              gitLabTargetUnavailable={gitLabTargetUnavailable}
              onResolveChangedSent={onResolveChangedSent}
              onNotify={onNotify}
            />
            {reviewComments.length === 0 ? (
              <div className="monaco-code__drawer-empty">
                {language === "zh-CN"
                  ? "在 Diff 视图点击行号左侧 + 添加审查批注"
                  : "Click + in the Diff gutter to add inline review comments"}
              </div>
            ) : (
              <div className="monaco-code__review-sidebar-list">
                {reviewComments
                  .slice()
                  .sort((a, b) => {
                    const rank = { pending: 0, filled: 1, submitted: 2, resolved: 3 } as const;
                    const diff = rank[a.status] - rank[b.status];
                    if (diff !== 0) return diff;
                    return b.createdAt - a.createdAt;
                  })
                  .map((comment) => (
                    <div
                      key={comment.id}
                      className={`monaco-code__review-sidebar-item monaco-code__review-sidebar-item--${comment.status}`}
                    >
                      <button
                        type="button"
                        className="monaco-code__review-sidebar-jump"
                        title={`${formatReviewCommentLocation(comment)}\n${comment.body}`}
                        onClick={() => onJumpToReviewComment(comment)}
                      >
                        <span
                          className={`monaco-code__review-dot monaco-code__review-dot--${comment.status}`}
                          aria-hidden="true"
                        />
                        <span className="monaco-code__review-sidebar-loc">
                          {formatReviewCommentLocation(comment)}
                        </span>
                        <span className="monaco-code__review-sidebar-body">{comment.body}</span>
                      </button>
                      <div className="monaco-code__review-sidebar-acts">
                        <button
                          type="button"
                          className="monaco-code__icon-btn monaco-code__icon-btn--xs"
                          title={
                            comment.status === "resolved"
                              ? language === "zh-CN"
                                ? "重新打开"
                                : "Reopen"
                              : language === "zh-CN"
                                ? "标记已解决"
                                : "Mark resolved"
                          }
                          aria-label={
                            comment.status === "resolved"
                              ? menuLabel("重新打开", "Reopen")
                              : menuLabel("标记已解决", "Mark resolved")
                          }
                          onClick={() => onToggleReviewCommentResolved(comment)}
                        >
                          {comment.status === "resolved" ? "↺" : "✓"}
                        </button>
                        <button
                          type="button"
                          className="monaco-code__icon-btn monaco-code__icon-btn--xs"
                          title={language === "zh-CN" ? "删除批注" : "Delete comment"}
                          aria-label={language === "zh-CN" ? "删除批注" : "Delete comment"}
                          onClick={() => onDeleteReviewComment(comment.id)}
                        >
                          ×
                        </button>
                      </div>
                    </div>
                  ))}
              </div>
            )}
          </div>
        ) : null}
      </div>

      {/* Section 2: AGENT REVIEW */}
      <div className="monaco-code__git-sec">
        <div className="monaco-code__section-head">
          <button
            type="button"
            className="monaco-code__section-toggle"
            onClick={onToggleAgentReviewOpen}
          >
            <ChevronIcon open={gitAgentReviewOpen} />
            <span className="monaco-code__section-title">{t.agentReviewTitle}</span>
          </button>
        </div>
        {gitAgentReviewOpen ? (
          <div className="monaco-code__agent-review">
            <p className="monaco-code__agent-review-desc">{t.agentReviewDesc}</p>
            <button
              type="button"
              className="monaco-code__btn monaco-code__agent-review-btn"
              onClick={onAgentReviewFindIssues}
            >
              <SparkleIcon />
              <span>{t.findIssues}</span>
            </button>
            {reviewHostId && (reviewRepoPath || repositoryPath) ? (
              <ReviewGuidePanel
                compact
                hostId={reviewHostId}
                repositoryPath={(reviewRepoPath || repositoryPath)!}
                language={language}
                onOpenStop={onOpenGuideStop}
                onSendToSession={onSendToSession}
              />
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Section 3: Compact GRAPH */}
      <div className="monaco-code__git-sec monaco-code__git-sec--graph">
        <div className="monaco-code__section-head">
          <button
            type="button"
            className="monaco-code__section-toggle"
            onClick={onToggleGraphMiniOpen}
          >
            <ChevronIcon open={gitGraphMiniOpen} />
            <span className="monaco-code__section-title">{t.graphTitle}</span>
          </button>
          <button
            type="button"
            className="monaco-code__icon-btn monaco-code__icon-btn--xs"
            title={t.openFullGraph}
            aria-label={t.openFullGraph}
            onClick={onOpenGitGraphTab}
          >
            <ExpandDiagonalIcon />
          </button>
        </div>
        {gitGraphMiniOpen ? (
          <div className="monaco-code__mini-graph">
            {recentMiniCommits.length === 0 ? (
              <div className="monaco-code__drawer-empty">
                {repositoryPath ? t.loading : t.notGitRepo}
              </div>
            ) : (
              recentMiniCommits.map((commit, idx) => {
                const dotColor = GRAPH_LANE_COLORS[idx % GRAPH_LANE_COLORS.length];
                const firstRef = commit.refs?.[0]?.replace(/^HEAD -> /u, "");
                return (
                  <button
                    key={commit.hash}
                    type="button"
                    className="monaco-code__mini-commit"
                    title={`${commit.shortHash} · ${commit.subject} (${commit.authorName})`}
                    onClick={onOpenGitGraphTab}
                  >
                    <span className="monaco-code__mini-rail" aria-hidden="true">
                      <span
                        className="monaco-code__mini-dot"
                        style={{ backgroundColor: dotColor }}
                      />
                    </span>
                    <span className="monaco-code__mini-subj">{commit.subject}</span>
                    {firstRef ? <span className="monaco-code__mini-ref">{firstRef}</span> : null}
                  </button>
                );
              })
            )}
          </div>
        ) : null}
      </div>

      <section className="monaco-code__git-sec">
        <button
          className="monaco-code__accordion-head"
          aria-expanded={stashesOpen}
          onClick={onToggleStashesOpen}
        >
          <ChevronIcon open={stashesOpen} /> STASHES
        </button>
        {stashesOpen && (
          <div className="monaco-code__git-sec-body">
            {!stashes.length && (
              <div className="monaco-code__drawer-empty">{menuLabel("暂无储藏", "No stashes")}</div>
            )}
            {stashes.map((entry) => (
              <div key={entry.ref} className="monaco-code__stash">
                <button
                  className="monaco-code__stash-title"
                  title={entry.message}
                  onClick={() => onInspectStash(entry.ref)}
                >
                  {entry.ref} · {entry.message}
                </button>
                <div className="monaco-code__inline-bar">
                  {(["Apply", "Pop", "Drop"] as const).map((action) => (
                    <button
                      key={action}
                      disabled={!!gitBusyKey}
                      onClick={() => onApplyStash(entry, action)}
                    >
                      {action}
                    </button>
                  ))}
                </div>
                {stashDetail?.ref === entry.ref &&
                  stashDetail.files.map((file) => (
                    <div className="monaco-code__detail-row" key={file.path}>
                      {file.status} · {file.path}
                    </div>
                  ))}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Section 4: Collapsible Git Output Drawer */}
      {gitOutputOpen ? (
        <div className="monaco-code__git-sec monaco-code__git-sec--output">
          <div className="monaco-code__section-head">
            <span className="monaco-code__section-title">{t.gitOutputTitle}</span>
            <div className="monaco-code__section-actions">
              {gitOutputLog.length > 0 ? (
                <button
                  type="button"
                  className="monaco-code__git-mini-btn"
                  onClick={onClearGitOutput}
                >
                  {t.clear}
                </button>
              ) : null}
              <button
                type="button"
                className="monaco-code__tab-close"
                title={t.close}
                aria-label={t.close}
                onClick={onCloseGitOutput}
              >
                ×
              </button>
            </div>
          </div>
          <div className="monaco-code__git-output-body">
            {gitOutputLog.length === 0 ? (
              <div className="monaco-code__drawer-empty">{t.gitOutputEmpty}</div>
            ) : (
              gitOutputLog
                .slice()
                .reverse()
                .map((entry) => (
                  <div
                    key={entry.id}
                    className={`monaco-code__git-output-entry${
                      entry.ok ? "" : " monaco-code__git-output-entry--err"
                    }`}
                  >
                    <div className="monaco-code__git-output-cmd">
                      <span>$ {entry.cmd}</span>
                      <span className="monaco-code__git-output-time">{entry.time}</span>
                    </div>
                    <pre className="monaco-code__git-output-text">{entry.text}</pre>
                  </div>
                ))
            )}
          </div>
        </div>
      ) : null}
    </>
  );
}

export interface CodeStatusFooterProps {
  t: MonacoCodeCopy;
  language: Language;
  problemsOpen: boolean;
  allDiagnostics: LspDiagnosticItem[];
  activeServer?: LspServerStatusEntry;
  indexLabel: string;
  currentBlame: SurfaceGitBlameResult | null;
  activeFileTab: OpenFileTab | null;
  quickOpenShortcutText: string;
  inlineAiShortcutText: string;
  addCtxShortcutText: string;
  findReferencesShortcut: string;
  cursorPos: { line: number; col: number };
  hostName?: string;
  onToggleProblems(): void;
  onOpenEditorSettings(): void;
  onOpenBlameCommit(tab: OpenFileTab, commit: string): void;
}

export function CodeStatusFooter({
  t,
  language,
  problemsOpen,
  allDiagnostics,
  activeServer,
  indexLabel,
  currentBlame,
  activeFileTab,
  quickOpenShortcutText,
  inlineAiShortcutText,
  addCtxShortcutText,
  findReferencesShortcut,
  cursorPos,
  hostName,
  onToggleProblems,
  onOpenEditorSettings,
  onOpenBlameCommit,
}: CodeStatusFooterProps): React.JSX.Element {
  const problems = language === "zh-CN" ? "问题" : "Problems";
  const indexStatus = activeServer ? `LSP: ${activeServer.serverName}` : indexLabel;
  const position = activeFileTab ? `Ln ${cursorPos.line}, Col ${cursorPos.col}` : hostName ?? "";
  return (
    <div className="monaco-code__footer">
      <div className="monaco-code__footer-left">
        <button
          type="button"
          className="monaco-code__index-status"
          aria-label={problems}
          title={problems}
          aria-expanded={problemsOpen}
          onClick={onToggleProblems}
        >
          ⊗ {allDiagnostics.filter((d) => d.severity === "error").length}　⚠{" "}
          {allDiagnostics.filter((d) => d.severity === "warning").length}
        </button>
        <button
          type="button"
          className="monaco-code__index-status"
          title={`${indexStatus} · ${t.codeSettingsMenu}`}
          onClick={onOpenEditorSettings}
        >
          {indexStatus}
        </button>
        {currentBlame && activeFileTab ? (
          <button
            type="button"
            className="monaco-code__blame-pill"
            disabled={currentBlame.uncommitted}
            title={
              currentBlame.uncommitted
                ? t.uncommitted
                : `${currentBlame.shortHash} · ${currentBlame.author} · ${currentBlame.summary}`
            }
            onClick={() => {
              if (!currentBlame.uncommitted && activeFileTab) {
                onOpenBlameCommit(activeFileTab, currentBlame.commit);
              }
            }}
          >
            {currentBlame.uncommitted
              ? `• ${t.uncommitted}`
              : `• ${currentBlame.author} · ${formatRelativeTime(currentBlame.authorTime, language)} · ${currentBlame.shortHash}`}
          </button>
        ) : (
          <span className="monaco-code__footer-hint">
            {`${quickOpenShortcutText} Open · ${inlineAiShortcutText} Chat · ${addCtxShortcutText} Add to Agent · ${formatShortcutCombo(findReferencesShortcut)} Refs`}
          </span>
        )}
      </div>
      <span className="monaco-code__footer-pos" title={position}>{position}</span>
    </div>
  );
}
