import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { directoryErrorMessage } from "../RemoteExplorer";
import {
  CODE_SHORTCUT_ACTIONS,
  CODE_SHORTCUT_LABELS,
  formatShortcutCombo,
  loadCodeEditorSettings,
  matchesCodeShortcut,
  saveCodeEditorSettings,
  subscribeCodeEditorSettings,
  type CodeEditorSettings,
} from "../../../../shared/code-editor-settings";
import {
  ipcChannels,
  type AppSnapshot,
  type Language,
  type RemoteDirectoryEntry,
  type RemoteDirectoryListing,
  type RemoteFileContent,
  type RemoteGitChange,
  type RemoteGitCommitFile,
  type RemoteGitStatus,
} from "../../../../shared/contracts";
import {
  surfaceWorkbenchChannels as ch,
  type CodePopoutLogSource,
  type GitLabLogTarget,
  type LspCompletionItem,
  type LspDiagnosticItem,
  type LspDocumentSyncRequest,
  type LspHoverResult,
  type LspPositionRequest,
  type LspRenamePreview,
  type LspServerStatusEntry,
  type LspTextEdit,
  type SurfaceGitCompareFile,
  type SurfaceGitStashEntry,
  type SurfaceGitWorktreeEntry,
  type SurfaceSearchReplaceResult,
  type WorkspaceIndexStatus,
  type WorkspaceSymbol,
  type SurfaceFileListResult,
  type SurfaceFileWriteResult,
  type SurfaceGitActionResult,
  type SurfaceGitBlameResult,
  type SurfaceGitCommitResult,
  type SurfaceGitFileHistoryEntry,
  type SurfaceGitFilePairResult,
  type SurfaceGitGutterResult,
  type SurfaceSearchResult,
  type SurfaceSymbolDefResult,
  type SurfaceSymbolLocation,
  type SurfaceTodoItem,
} from "../../../../shared/surface-workbench";
import type { GitSidebarState } from "../GitSidebar";
import { isLocalHost } from "../../../../shared/session-keeper";
import { CodeCommandPalette, type CodePaletteCommand } from "./CodeCommandPalette";
import { CodeMergeConflictBar, parseMergeConflicts, resolveMergeConflict } from "./CodeMergeConflictBar";
import { CodeProblemsPanel } from "./CodeProblemsPanel";
import { CodePeekReferencesView } from "./CodePeekReferencesView";
import { BUILTIN_CODE_PLUGINS, CodePluginRegistry } from "./CodeWorkbenchPluginRegistry";
import { CodeCascadingMenu, type CodeMenuItem } from "./CodeCascadingMenu";
import { FileTypeIcon } from "./code-file-icons";
import { CodeCommitReviewTab, type CommitReviewRequest } from "./CodeCommitReviewTab";
import { CodeGitGraphTab } from "./CodeGitGraphTab";
import { CodeDiffReviewBar } from "./CodeDiffReviewBar";
import {
  prReviewChannels,
  type HumanEditedRange,
  type RepoAttributionSnapshot,
} from "../../../../shared/pr-review";
import {
  addReviewComment,
  buildLocalReviewBatchPrompt,
  detectChangedReviewComments,
  reviewStatusLabel,
  formatReviewCommentLocation,
  loadReviewComments,
  markReviewCommentsStatus,
  normalizeRelativeReviewPath,
  removeReviewComment,
  subscribeReviewComments,
  updateReviewComment,
  type LocalReviewComment,
  type ReviewCommentSide,
} from "./CodeReviewCommentsStore";
import { MonacoInlineAiBox, type InlineAiTarget } from "./MonacoInlineAiBox";
import { buildContextualHunkPatch, originalLineForModifiedLine } from "./git-hunks";
import { prunePeekModelCache } from "./peek-model-cache";
import {
  MOSHI_DARK_THEME,
  MOSHI_LIGHT_THEME,
  detectMonacoLanguage,
  ensureMonacoSetup,
  extractCodeOutline,
  monaco,
  type OutlineSymbol,
} from "./monaco-setup";
import { popoutGitLabLogTarget } from "./gitlab-log-target";
import "./MonacoCodeSurface.css";
import {
  GIT_GRAPH_TAB_ID,
  GIT_SORT_MODE_STORAGE_KEY,
  GIT_VIEW_MODE_STORAGE_KEY,
  MONACO_FONT_FAMILY,
  SIDEBAR_VIEW_CATALOG,
  SIDEBAR_VIEW_ID_SET,
  entryDragType,
  tabDragType,
  type CodeSurfaceTransfer,
  type CodeViewState,
  type DiffLayout,
  type DiffReviewComposerState,
  type EditorMode,
  type ExplorerEdit,
  type GitChangeTreeNode,
  type GitOutputEntry,
  type GitPanel,
  type GitSortMode,
  type GitViewMode,
  type InlineAiSessionState,
  type JumpLocation,
  type MonacoCodeOpenTarget,
  type MonacoCodeSurfaceProps,
  type OpenCommitReviewTab,
  type OpenFileTab,
  type OpenGitGraphTab,
  type OpenTab,
  type SelectionSnapshot,
  type SidebarPanelView,
  type SidebarViewId,
  type SymbolPickerState,
  type TransferredDraft,
} from "./monaco/types";
import {
  commitReviewTitle,
  formatRelativeTime,
  monacoCodeCopy as copy,
  outlineKindTag,
} from "./monaco/copy";
import { pruneHiddenModels, touchLruKey } from "./monaco/model-lru";
import {
  applyDiagnostics,
  bufferText,
  buildGitChangeTree,
  diskSnapshots,
  editorRange,
  extractSymbolAndImport,
  fuzzyScore,
  getBaseName,
  getBufferKey,
  getGitBadge,
  getRelativePath,
  getSourceModelKey,
  getWorkspaceSessionStorageKey,
  isEditableInputElement,
  isFileTab,
  isPathWithinWorkspaceRoot,
  joinPosix,
  loadPersistedWorkspaceSession,
  loadStoredGitSortMode,
  loadStoredGitViewMode,
  lspCompletionKind,
  makeTabId,
  normalizePath,
  parentDirectory,
  persistedCodeTab,
  readSurfaceTransfer,
  replaceBufferText,
  savePersistedWorkspaceSession,
  serverLanguageFor,
  sortDirectoryEntries,
  sortGitChanges,
  splitGlobs,
} from "./monaco/helpers";
import {
  BranchIcon,
  ChevronDownIcon,
  ChevronIcon,
  CodeFileIcon,
  CollapseFoldersIcon,
  CommitGraphIcon,
  DiffSwitchIcon,
  InlineDiffIcon,
  ListViewIcon,
  MoreDotsIcon,
  PinIcon,
  RefreshIcon,
  ReviewCommentIcon,
  SidebarIcon,
  SparkleIcon,
  SplitEditorIcon,
  TodoCheckIcon,
  TreeViewIcon,
  renderSidebarViewIcon,
} from "./monaco/icons";
import {
  DiffReviewComposerOverlay,
  DiskComparison,
  GoToLineModal,
  QuickOpenModal,
  StoredCommitReviewTab,
  SymbolOutlineModal,
  WorkspaceSymbolsDialog,
} from "./monaco/CodeModals";
import {
  CodeGitAuxSections,
  CodeOutlineSidebar,
  CodePluginsSidebar,
  CodeSearchSidebar,
  CodeStatusFooter,
  CodeTodoSidebar,
} from "./monaco/CodeSidebarViews";
import { classifyRichViewerKind, RichFileViewerHost } from "../viewers";

export type { MonacoCodeOpenTarget, MonacoCodeSurfaceProps };

const codePlugins = new CodePluginRegistry(BUILTIN_CODE_PLUGINS);

export function MonacoCodeSurface({
  hostId,
  hostName,
  targetSessionName,
  gitLabPopout,
  workspacePath,
  active = true,
  language,
  colorScheme,
  openTarget,
  gitState,
  onRefreshGit,
  onReadRemoteDirectory,
  onSendToSession,
  onOpenInVSCode,
  onOpenSettings,
  onOpenGlobalSearch,
  transfer,
  transferring = false,
  onTransferResult,
  autoSaveOnUnload = false,
  onRegisterFlushDirty,
}: MonacoCodeSurfaceProps): React.JSX.Element {
  const t = copy[language] ?? copy["zh-CN"];

  // Settings live sync
  const [settings, setSettings] = useState<CodeEditorSettings>(() => loadCodeEditorSettings());
  const settingsRef = useRef<CodeEditorSettings>(settings);
  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  useEffect(() => {
    return subscribeCodeEditorSettings((next) => {
      setSettings(next);
    });
  }, []);

  const updateSettings = useCallback((next: CodeEditorSettings) => {
    const saved = saveCodeEditorSettings(next);
    setSettings(saved);
  }, []);

  // Resizable Cursor sidebar with customizable pinned views + `⌄` popover
  const surfaceRef = useRef<HTMLDivElement>(null);
  const [drawerOpen, setDrawerOpen] = useState(true);
  const revealNarrowEditor = useCallback(() => {
    const width = surfaceRef.current?.clientWidth;
    if (width && width < 460) setDrawerOpen(false);
  }, []);
  const [drawerWidth, setDrawerWidth] = useState(244);
  const [sidebarView, setSidebarView] = useState<SidebarPanelView>("files");
  const sidebarViewRef = useRef<SidebarPanelView>(sidebarView);
  sidebarViewRef.current = sidebarView;
  const [sidebarViewsMenuOpen, setSidebarViewsMenuOpen] = useState(false);
  const sidebarViewsMenuRef = useRef<HTMLDivElement | null>(null);
  const [dirListings, setDirListings] = useState<Record<string, RemoteDirectoryEntry[]>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const expandedDirsRef = useRef<Record<string, boolean>>(expandedDirs);
  useEffect(() => {
    expandedDirsRef.current = expandedDirs;
  }, [expandedDirs]);
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [treeErrors, setTreeErrors] = useState<Record<string, string>>({});

  // Stable callback refs & workspace key ref (prevents directory tree auto-collapse on parent re-renders!)
  const onReadRemoteDirectoryRef = useRef(onReadRemoteDirectory);
  onReadRemoteDirectoryRef.current = onReadRemoteDirectory;
  const onRefreshGitRef = useRef(onRefreshGit);
  onRefreshGitRef.current = onRefreshGit;
  const workspacePathRef = useRef<string | undefined>(workspacePath);
  workspacePathRef.current = workspacePath;
  const openTargetRef = useRef<MonacoCodeOpenTarget | null | undefined>(openTarget);
  openTargetRef.current = openTarget;
  const lastWorkspaceKeyRef = useRef<string | null>(null);
  const restoredWorkspaceKeyRef = useRef<string | null>(null);
  const [restoredWorkspaceKey, setRestoredWorkspaceKey] = useState<string | null>(null);

  // Explorer bottom accordions (OUTLINE + Timeline)
  const [outlineAccordionOpen, setOutlineAccordionOpen] = useState(false);
  const [timelineAccordionOpen, setTimelineAccordionOpen] = useState(false);

  // Search sidebar state (Cursor Image 1 style)
  const [searchQuery, setSearchQuery] = useState("");
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [replacement, setReplacement] = useState("");
  const searchGeneration = useRef(0);
  const [searchRegex, setSearchRegex] = useState(false);
  const [searchInclude, setSearchInclude] = useState("");
  const [searchExclude, setSearchExclude] = useState("");
  const [searchResult, setSearchResult] = useState<SurfaceSearchResult | null>(null);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  // Git sidebar state (Cursor Image 2/4/5 style)
  const [localGitSnapshot, setLocalGitSnapshot] = useState<{ hostId: string; rootPath: string; status: RemoteGitStatus } | null>(null);
  const [gitLoading, setGitLoading] = useState(false);
  const [commitMessage, setCommitMessage] = useState("");
  const [committing, setCommitting] = useState(false);
  const [gitBusyKey, setGitBusyKey] = useState<string | null>(null);
  const [confirmDiscardKey, setConfirmDiscardKey] = useState<string | null>(null);
  const [gitChangesOpen, setGitChangesOpen] = useState(true);
  const [gitReviewCommentsOpen, setGitReviewCommentsOpen] = useState(true);
  const [gitAgentReviewOpen, setGitAgentReviewOpen] = useState(true);
  const [gitGraphMiniOpen, setGitGraphMiniOpen] = useState(true);
  const [gitViewMode, setGitViewMode] = useState<GitViewMode>(loadStoredGitViewMode);
  const [gitSortMode, setGitSortMode] = useState<GitSortMode>(loadStoredGitSortMode);
  const [gitCollapsedDirs, setGitCollapsedDirs] = useState<Record<string, boolean>>({});
  const [gitMenuOpen, setGitMenuOpen] = useState(false);
  const gitMenuRef = useRef<HTMLDivElement | null>(null);
  const [gitGeneratingMsg, setGitGeneratingMsg] = useState(false);
  const [gitInlinePanel, setGitInlinePanel] = useState<GitPanel | null>(null);
  const [gitOperand, setGitOperand] = useState("");
  const [stashesOpen, setStashesOpen] = useState(false);
  const [stashes, setStashes] = useState<SurfaceGitStashEntry[]>([]);
  const [stashDetail, setStashDetail] = useState<{ ref: string; files: SurfaceGitCompareFile[] } | null>(null);
  const [tags, setTags] = useState<string[]>([]);
  const [worktrees, setWorktrees] = useState<SurfaceGitWorktreeEntry[]>([]);
  const [gitListVersion, setGitListVersion] = useState(0);
  const [gitBranchFilter, setGitBranchFilter] = useState("");
  const [gitNewBranchName, setGitNewBranchName] = useState("");
  const [gitOutputOpen, setGitOutputOpen] = useState(false);
  const [gitOutputLog, setGitOutputLog] = useState<GitOutputEntry[]>([]);

  useEffect(() => {
    try {
      window.localStorage.setItem(GIT_VIEW_MODE_STORAGE_KEY, gitViewMode);
    } catch {
      // ignore storage errors
    }
  }, [gitViewMode]);

  useEffect(() => {
    try {
      window.localStorage.setItem(GIT_SORT_MODE_STORAGE_KEY, gitSortMode);
    } catch {
      // ignore storage errors
    }
  }, [gitSortMode]);

  // Timeline (active file Git history)
  const [fileHistory, setFileHistory] = useState<SurfaceGitFileHistoryEntry[]>([]);
  const [fileHistoryLoading, setFileHistoryLoading] = useState(false);

  // Plugins > TODO Tree state
  const [todos, setTodos] = useState<SurfaceTodoItem[]>([]);
  const [todosLoading, setTodosLoading] = useState(false);

  // Open tabs, active tab, Split Editor, More Actions dropdown
  const [tabs, setTabs] = useState<OpenTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [rawSourceTabIds, setRawSourceTabIds] = useState<Record<string, boolean>>({});
  const [diffLayout, setDiffLayout] = useState<DiffLayout>("split");
  const [savingTabId, setSavingTabId] = useState<string | null>(null);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);

  // Secondary Split Editor (`◫`)
  const [splitOpen, setSplitOpen] = useState(false);
  const [secondaryOnlyIds, setSecondaryOnlyIds] = useState<string[]>([]);
  const [secondaryTabIds, setSecondaryTabIds] = useState<string[]>([]);
  const [activeSecondaryTabId, setActiveSecondaryTabId] = useState<string | null>(null);
  const focusedGroup = useRef<"primary" | "secondary">("primary");
  const pendingSecondaryReveal = useRef<{ id: string; line: number; column: number } | null>(null);
  const [draggingTab, setDraggingTab] = useState(false);
  const activeSecondaryIdRef = useRef(activeSecondaryTabId);
  activeSecondaryIdRef.current = activeSecondaryTabId;
  const focusSecondary = useCallback((id: string | null) => {
    if (id) setSecondaryTabIds(ids => ids.includes(id) ? ids : [...ids, id]);
    setActiveSecondaryTabId(id);
  }, []);
  const [splitRatio, setSplitRatio] = useState(0.54);
  const splitContainerRef = useRef<HTMLDivElement | null>(null);
  const secondaryEditorHostRef = useRef<HTMLDivElement | null>(null);
  const secondaryCodeEditorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const secondaryDiffEditorRef = useRef<monaco.editor.IStandaloneDiffEditor | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [problemsOpen, setProblemsOpen] = useState(false);
  const [diagnostics, setDiagnostics] = useState<Record<string, LspDiagnosticItem[]>>({});
  const diagnosticsRef = useRef(diagnostics);
  diagnosticsRef.current = diagnostics;
  const [statuses, setStatuses] = useState<LspServerStatusEntry[]>([]);
  const [renameProposal, setRenameProposal] = useState<{ request: LspPositionRequest; preview: LspRenamePreview } | null>(null);
  const [explorerEdit, setExplorerEdit] = useState<ExplorerEdit | null>(null);
  const [contextMenu, setContextMenu] = useState<{ anchor: HTMLElement; items: Array<CodeMenuItem | null> } | null>(null);
  const closeContextMenu = useCallback(() => setContextMenu(null), []);
  const [localHostId, setLocalHostId] = useState<string>();
  const [closingIds, setClosingIds] = useState<string[]>([]);
  const [diskConflicts, setDiskConflicts] = useState<Record<string, true>>({});
  const movingBuffers = useRef(new Set<string>());
  const blockedSaves = useRef(new Set<string>());
  const retiredTabs = useRef(new Map<string, OpenFileTab>());
  const movedTabs = useRef(new Set<string>());
  const closingBuffers = useRef(new Set<string>());
  const pendingDiskReads = useRef(new Map<string, symbol>());
  const recentWrites = useRef(new Map<string, { at: number; content: string }>());
  const [diskComparison, setDiskComparison] = useState<{ key: string; text: string } | null>(null);
  const views = useRef(new Map<string, CodeViewState>());
  const persistTimer = useRef<number | undefined>(undefined);
  const persistView = useRef<() => void>(() => {});
  const acknowledgedTransfer = useRef<string | null>(null);
  const modelEdited = useRef<(key: string, model: monaco.editor.ITextModel) => void>(() => {});
  const syncSaved = useRef<(key: string, content: string) => void>(() => {});
  const [conflictIndex, setConflictIndex] = useState(0);
  const actionError = (err: unknown) => showToast(err instanceof Error ? err.message : String(err), "warn");

  // Navigation history
  const [backStack, setBackStack] = useState<JumpLocation[]>([]);
  const [forwardStack, setForwardStack] = useState<JumpLocation[]>([]);

  // Overlays / Pickers
  const [symbolPicker, setSymbolPicker] = useState<SymbolPickerState | null>(null);
  const [quickOpenOpen, setQuickOpenOpen] = useState(false);
  const [quickOpenQuery, setQuickOpenQuery] = useState("");
  const [quickOpenFiles, setQuickOpenFiles] = useState<string[]>([]);
  const [quickOpenLoading, setQuickOpenLoading] = useState(false);
  const [quickOpenIndex, setQuickOpenIndex] = useState(0);

  const [workspaceSymbolsOpen, setWorkspaceSymbolsOpen] = useState(false);
  const [workspaceSymbolQuery, setWorkspaceSymbolQuery] = useState("");
  const [workspaceSymbolResults, setWorkspaceSymbolResults] = useState<Array<WorkspaceSymbol & { hostId: string }>>([]);
  const [workspaceSymbolIndex, setWorkspaceSymbolIndex] = useState(0);
  const [indexStatus, setIndexStatus] = useState<WorkspaceIndexStatus | null>(null);
  const navigationModelsRef = useRef(new Map<string, { hostId: string; path: string }>());
  const navigationContextRef = useRef({ hostId, rootPath: workspacePath });
  const navigationActionsRef = useRef<Record<string, () => void>>({});

  const [symbolModalOpen, setSymbolModalOpen] = useState(false);
  const [symbolModalQuery, setSymbolModalQuery] = useState("");
  const [symbolModalIndex, setSymbolModalIndex] = useState(0);

  const [goToLineOpen, setGoToLineOpen] = useState(false);
  const [goToLineValue, setGoToLineValue] = useState("");

  // Cursor-style Inline AI (`⌘K`)
  const [inlineAi, setInlineAi] = useState<InlineAiSessionState | null>(null);
  const [inlineAiTopPx, setInlineAiTopPx] = useState<number>(24);
  const inlineAiHeightRef = useRef<number>(46);
  const viewZoneIdRef = useRef<string | null>(null);
  const viewZoneEditorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const viewZoneTopRef = useRef<number | null>(null);
  const projectRulesRef = useRef<{ root: string; content: string } | null>(null);

  // Diff Inline Review Comments state & Monaco viewZone/decoration refs
  const [loadedReviewComments, setReviewComments] = useState<LocalReviewComment[]>([]);
  const reviewCommentsRef = useRef<LocalReviewComment[]>([]);
  const [changedSentIds, setChangedSentIds] = useState<string[]>([]);
  const [diffThreadsExpanded, setDiffThreadsExpanded] = useState(true);
  const [diffReviewComposer, setDiffReviewComposer] = useState<DiffReviewComposerState | null>(null);
  const [diffReviewBody, setDiffReviewBody] = useState("");
  const [reviewComposerPos, setReviewComposerPos] = useState<{ top: number; left: number; width: number }>({
    top: 24,
    left: 24,
    width: 440,
  });
  const reviewZoneIdRef = useRef<string | null>(null);
  const reviewZoneEditorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const reviewZoneTopRef = useRef<number | null>(null);
  const diffModCommentDecosRef = useRef<string[]>([]);
  const diffOrigCommentDecosRef = useRef<string[]>([]);
  const diffModHoverDecosRef = useRef<string[]>([]);
  const diffOrigHoverDecosRef = useRef<string[]>([]);
  const pendingAutoOpenFirstGitDiffRef = useRef<boolean>(false);

  // Selection hover pill (near selected line)
  const [selection, setSelection] = useState<SelectionSnapshot | null>(null);
  const [selectionPillPos, setSelectionPillPos] = useState<{ top: number; left: number } | null>(null);

  // Cursor position & Inline Blame
  const [cursorPos, setCursorPos] = useState<{ line: number; col: number }>({ line: 1, col: 1 });
  const [currentBlame, setCurrentBlame] = useState<SurfaceGitBlameResult | null>(null);

  // Toast
  const [toast, setToast] = useState<{ id: number; text: string; tone?: "ok" | "warn" } | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback((text: string, tone: "ok" | "warn" = "ok") => {
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    setToast({ id: Date.now(), text, tone });
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2400);
  }, []);

  // Monaco & runtime refs
  const editorHostRef = useRef<HTMLDivElement | null>(null);
  const codeEditorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const diffEditorRef = useRef<monaco.editor.IStandaloneDiffEditor | null>(null);
  const sourceModelsRef = useRef<Map<string, monaco.editor.ITextModel>>(new Map());
  const sourceModelDisposablesRef = useRef<Map<string, monaco.IDisposable>>(new Map());
  const peekPreviewModelKeysRef = useRef<string[]>([]);
  const originalModelsRef = useRef<Map<string, monaco.editor.ITextModel>>(new Map());
  const pendingRevealRef = useRef<{ tabId: string; line: number; column?: number } | null>(null);
  const flashDecorationsRef = useRef<string[]>([]);
  const gutterDecorationsRef = useRef<string[]>([]);
  const aiAttrSourceDecosRef = useRef<string[]>([]);
  const aiAttrDiffDecosRef = useRef<string[]>([]);
  const pendingHumanEditsRef = useRef<
    Map<string, { hostId: string; repositoryPath: string; relativePath: string; ranges: HumanEditedRange[]; timer?: number }>
  >(new Map());
  const recordHumanChangeRef = useRef<
    (modelKey: string, changes: readonly monaco.editor.IModelContentChange[]) => void
  >(() => undefined);
  const [showAiAttribution, setShowAiAttribution] = useState(true);
  const [repoAttribution, setRepoAttribution] = useState<RepoAttributionSnapshot | null>(null);
  const blameDecorationsRef = useRef<string[]>([]);
  const blameTimerRef = useRef<number | null>(null);
  const autoSaveTimersRef = useRef<Map<string, number>>(new Map());
  const saveQueuesRef = useRef<Map<string, Promise<void>>>(new Map());
  const lastSavedContentRef = useRef<Map<string, string>>(new Map());
  const hostIdRef = useRef<string | undefined>(hostId);
  hostIdRef.current = hostId;
  const prevHostIdRef = useRef<string | undefined>(hostId);
  const fileListCacheRef = useRef<{ key: string; files: string[] } | null>(null);
  const tabsRef = useRef<OpenTab[]>(tabs);
  const returnTabById = useRef(new Map<string, string>());
  const graphSelections = useRef(new Map<string, { selectedHash?: string | null; compareHash?: string | null }>());
  const activeTabIdRef = useRef<string | null>(activeTabId);
  const splitOpenRef = useRef<boolean>(splitOpen);
  const lastOpenNonceRef = useRef<number | null>(null);

  useEffect(() => {
    tabsRef.current = tabs;
  }, [tabs]);

  useEffect(() => {
    activeTabIdRef.current = activeTabId;
  }, [activeTabId]);

  useEffect(() => {
    splitOpenRef.current = splitOpen;
  }, [splitOpen]);

  const activeTab = useMemo(
    () => tabs.find((item) => item.id === activeTabId) ?? null,
    [tabs, activeTabId],
  );
  const activeFileTab = isFileTab(activeTab) ? activeTab : null;

  const primaryTabs = useMemo(() => tabs.filter(tab => !secondaryOnlyIds.includes(tab.id)), [tabs, secondaryOnlyIds]);
  useEffect(() => {
    if (!splitOpen) { setSecondaryOnlyIds(ids => ids.length ? [] : ids); focusedGroup.current = "primary"; }
  }, [splitOpen]);
  const fileTabs = useMemo(() => tabs.filter(isFileTab), [tabs]);
  const secondaryTab = useMemo(
    () => fileTabs.find((item) => item.id === activeSecondaryTabId) ?? null,
    [fileTabs, activeSecondaryTabId],
  );

  // Close More Actions / Sidebar Views / Git Actions popovers on outside click or Escape
  useEffect(() => {
    if (!moreMenuOpen && !sidebarViewsMenuOpen && !gitMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      const targetNode = e.target as Node;
      if (moreMenuOpen && moreMenuRef.current && !moreMenuRef.current.contains(targetNode)) {
        setMoreMenuOpen(false);
      }
      if (
        sidebarViewsMenuOpen &&
        sidebarViewsMenuRef.current &&
        !sidebarViewsMenuRef.current.contains(targetNode)
      ) {
        setSidebarViewsMenuOpen(false);
      }
      if (gitMenuOpen && gitMenuRef.current && !gitMenuRef.current.contains(targetNode) && !(e.target as Element).closest("[data-code-cascade]")) {
        setGitMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMoreMenuOpen(false);
        setSidebarViewsMenuOpen(false);
        setGitMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [gitMenuOpen, moreMenuOpen, sidebarViewsMenuOpen]);

  // Boot Monaco once
  useEffect(() => {
    ensureMonacoSetup();
  }, []);

  // Sync Monaco theme
  useEffect(() => {
    ensureMonacoSetup();
    monaco.editor.setTheme(colorScheme === "dark" ? MOSHI_DARK_THEME : MOSHI_LIGHT_THEME);
  }, [colorScheme]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      if (blameTimerRef.current) window.clearTimeout(blameTimerRef.current);
      for (const timerId of autoSaveTimersRef.current.values()) {
        window.clearTimeout(timerId);
      }
      autoSaveTimersRef.current.clear();
      saveQueuesRef.current.clear();
      lastSavedContentRef.current.clear();
      if (diffEditorRef.current) {
        diffEditorRef.current.setModel(null);
        diffEditorRef.current.dispose();
        diffEditorRef.current = null;
      }
      if (codeEditorRef.current) {
        codeEditorRef.current.setModel(null);
        codeEditorRef.current.dispose();
        codeEditorRef.current = null;
      }
      secondaryDiffEditorRef.current?.setModel(null);
      secondaryCodeEditorRef.current?.setModel(null);
      window.clearTimeout(persistTimer.current);
      for (const d of sourceModelDisposablesRef.current.values()) d.dispose();
      sourceModelDisposablesRef.current.clear();
      for (const m of sourceModelsRef.current.values()) m.dispose();
      for (const m of originalModelsRef.current.values()) m.dispose();
      sourceModelsRef.current.clear();
      originalModelsRef.current.clear();
    };
  }, []);

  const effectiveGitStatus: RemoteGitStatus | null = useMemo(() => {
    if (localGitSnapshot && localGitSnapshot.hostId === hostId && localGitSnapshot.rootPath === workspacePath) return localGitSnapshot.status;
    if (gitState?.status && (!workspacePath || gitState.status.directory === workspacePath)) return gitState.status;
    return null;
  }, [localGitSnapshot, gitState?.status, hostId, workspacePath]);

  const gitChanges = effectiveGitStatus?.changes ?? [];

  const { stagedChanges, unstagedChanges } = useMemo(() => {
    const staged: RemoteGitChange[] = [];
    const unstaged: RemoteGitChange[] = [];
    for (const c of gitChanges) {
      const idx = c.indexStatus.trim();
      const wt = c.worktreeStatus.trim();
      if (idx && idx !== "?") staged.push(c);
      if (wt || idx === "?") unstaged.push(c);
    }
    return {
      stagedChanges: sortGitChanges(staged, gitSortMode, "staged"),
      unstagedChanges: sortGitChanges(unstaged, gitSortMode, "unstaged"),
    };
  }, [gitChanges, gitSortMode]);

  const stagedChangeTree = useMemo(
    () => (gitViewMode === "tree" ? buildGitChangeTree(stagedChanges, gitSortMode, "staged") : []),
    [gitSortMode, gitViewMode, stagedChanges],
  );

  const unstagedChangeTree = useMemo(
    () => (gitViewMode === "tree" ? buildGitChangeTree(unstagedChanges, gitSortMode, "unstaged") : []),
    [gitSortMode, gitViewMode, unstagedChanges],
  );

  // Map abs file path -> git badge, plus set of dirty parent folders for Explorer tree indicators
  const { gitFileBadgeMap, gitDirtyFolders } = useMemo(() => {
    const badgeMap = new Map<string, { code: string; tone: "mod" | "add" | "del" | "untracked" }>();
    const dirtyDirs = new Set<string>();
    const repoRoot = effectiveGitStatus?.repositoryPath;
    if (!repoRoot) return { gitFileBadgeMap: badgeMap, gitDirtyFolders: dirtyDirs };
    const normRepo = normalizePath(repoRoot);
    for (const change of gitChanges) {
      const abs = normalizePath(joinPosix(normRepo, change.path));
      const wt = change.worktreeStatus.trim();
      const idx = change.indexStatus.trim();
      const badge = getGitBadge(change, wt || idx === "?" ? "unstaged" : "staged");
      badgeMap.set(abs, badge);
      // Mark all ancestor directories inside repo
      let cur = abs;
      while (cur.length > normRepo.length) {
        const slash = cur.lastIndexOf("/");
        if (slash <= 0) break;
        cur = cur.slice(0, slash);
        dirtyDirs.add(cur);
      }
    }
    return { gitFileBadgeMap: badgeMap, gitDirtyFolders: dirtyDirs };
  }, [effectiveGitStatus?.repositoryPath, gitChanges]);

  // Refactor #6: Silence missing CLAUDE.md / AGENTS.md log noise!
  // Wait for root dirListings[normRoot] to load, then ONLY invoke remoteFileRead if present!
  useEffect(() => {
    if (!hostId || !workspacePath) return;
    const normRoot = normalizePath(workspacePath);
    if (projectRulesRef.current?.root === normRoot) return;
    const rootEntries = dirListings[normRoot];
    if (!rootEntries) return; // Wait until root directory listing is loaded

    const existingCandidates = ["CLAUDE.md", "AGENTS.md"].filter((candidate) =>
      rootEntries.some((entry) => entry.kind !== "directory" && entry.name === candidate),
    );
    if (existingCandidates.length === 0) {
      projectRulesRef.current = { root: normRoot, content: "" };
      return;
    }

    let cancelled = false;
    void (async () => {
      for (const candidate of existingCandidates) {
        try {
          const res = await window.moshi.invoke<RemoteFileContent>(ipcChannels.remoteFileRead, {
            hostId,
            path: joinPosix(normRoot, candidate),
          });
          if (!cancelled && res.kind === "text" && res.content?.trim()) {
            projectRulesRef.current = { root: normRoot, content: res.content.slice(0, 3200) };
            return;
          }
        } catch {
          // ignore read error
        }
      }
      if (!cancelled) {
        projectRulesRef.current = { root: normRoot, content: "" };
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [dirListings, hostId, workspacePath]);

  // Stable loadDirectory helper (uses ref so parent re-renders never change identity!)
  const loadDirectory = useCallback(async (dirPath: string, options?: { silent?: boolean }) => {
    const normalized = normalizePath(dirPath);
    const scope = lastWorkspaceKeyRef.current;
    setLoadingDirs((prev) => ({ ...prev, [normalized]: true }));
    try {
      const listing = await onReadRemoteDirectoryRef.current(normalized);
      if (scope !== lastWorkspaceKeyRef.current) return;
      const sorted = sortDirectoryEntries(listing.entries ?? []);
      setDirListings((prev) => ({ ...prev, [normalized]: sorted }));
      setTreeErrors((prev) => {
        if (!prev[normalized]) return prev;
        const next = { ...prev };
        delete next[normalized];
        return next;
      });
    } catch (err) {
      if (scope === lastWorkspaceKeyRef.current && !options?.silent) {
        const reason = err instanceof Error ? err.message : String(err);
        setTreeErrors((prev) => ({ ...prev, [normalized]: reason || "Directory read failed" }));
      }
    } finally {
      if (scope === lastWorkspaceKeyRef.current) setLoadingDirs((prev) => ({ ...prev, [normalized]: false }));
    }
  }, []);

  // Stable Inspect Git helper (uses ref so parent re-renders never change identity!)
  const refreshGitStatus = useCallback(
    async (notifyParent = false, opts?: { historyRef?: string; appendOffset?: number }) => {
      if (notifyParent) onRefreshGitRef.current?.();
      if (!hostId || !workspacePath) return;
      setGitLoading(true);
      try {
        const status = await window.moshi.invoke<RemoteGitStatus>(ipcChannels.remoteGitInspect, {
          hostId,
          directory: workspacePath,
          historyRef: opts?.historyRef,
          historyOffset: opts?.appendOffset,
        });
        if (hostId !== hostIdRef.current || workspacePath !== workspacePathRef.current) return;
        if (opts?.appendOffset && opts.appendOffset > 0) {
          setLocalGitSnapshot((prev) => {
            if (!prev || prev.hostId !== hostId || prev.rootPath !== workspacePath) return { hostId, rootPath: workspacePath, status };
            const seen = new Set(prev.status.commits.map((c) => c.hash));
            const extra = status.commits.filter((c) => !seen.has(c.hash));
            return {
              hostId, rootPath: workspacePath,
              status: { ...status, commits: [...prev.status.commits, ...extra] },
            };
          });
        } else {
          setLocalGitSnapshot({ hostId, rootPath: workspacePath, status });
        }
      } catch {
        // Ignore if not a git repo or disconnected
      } finally {
        if (hostId === hostIdRef.current && workspacePath === workspacePathRef.current) setGitLoading(false);
      }
    },
    [hostId, workspacePath],
  );

  // Helper to get active standalone code editor (source or diff modified)
  const getActiveCodeEditor = useCallback((): monaco.editor.IStandaloneCodeEditor | null => {
    return codeEditorRef.current ?? diffEditorRef.current?.getModifiedEditor() ?? null;
  }, []);

  const pruneStaleModels = useCallback(() => {
    const protectedSourceKeys = new Set<string>();
    const protectedOriginalKeys = new Set<string>();
    for (const tab of tabsRef.current) {
      if (isFileTab(tab)) {
        protectedSourceKeys.add(getSourceModelKey(tab));
        protectedOriginalKeys.add(tab.id);
      }
    }
    const activeModel = codeEditorRef.current?.getModel();
    const secondaryModel = secondaryCodeEditorRef.current?.getModel();
    const diffMod = diffEditorRef.current?.getModifiedEditor()?.getModel();
    const diffOrig = diffEditorRef.current?.getOriginalEditor()?.getModel();
    const secDiffMod = secondaryDiffEditorRef.current?.getModifiedEditor()?.getModel();
    const secDiffOrig = secondaryDiffEditorRef.current?.getOriginalEditor()?.getModel();
    for (const [key, m] of sourceModelsRef.current) {
      if (m === activeModel || m === secondaryModel || m === diffMod || m === secDiffMod) protectedSourceKeys.add(key);
    }
    for (const [key, m] of originalModelsRef.current) {
      if (m === diffOrig || m === secDiffOrig) protectedOriginalKeys.add(key);
    }
    const estimateBytes = (m: monaco.editor.ITextModel): number =>
      m.isDisposed() ? 0 : m.getValueLength() * 2;

    pruneHiddenModels(sourceModelsRef.current, {
      protectedKeys: protectedSourceKeys,
      maxHiddenCount: 8,
      maxHiddenBytes: 12 * 1024 * 1024,
      estimateBytes,
      onEvict: (key, model) => {
        sourceModelDisposablesRef.current.get(key)?.dispose();
        sourceModelDisposablesRef.current.delete(key);
        if (!model.isDisposed()) model.dispose();
      },
    });
    pruneHiddenModels(originalModelsRef.current, {
      protectedKeys: protectedOriginalKeys,
      maxHiddenCount: 6,
      maxHiddenBytes: 8 * 1024 * 1024,
      estimateBytes,
      onEvict: (_key, model) => {
        if (!model.isDisposed()) model.dispose();
      },
    });
  }, []);

  useEffect(() => {
    pruneStaleModels();
  }, [tabs, activeTabId, activeSecondaryTabId, pruneStaleModels]);

  const getOrCreateSourceModel = useCallback(
    (modelKey: string, content: string, lang: string): monaco.editor.ITextModel => {
      ensureMonacoSetup();
      const existing = sourceModelsRef.current.get(modelKey);
      if (existing && !existing.isDisposed()) {
        touchLruKey(sourceModelsRef.current, modelKey, existing);
        if (existing.getLanguageId() !== lang) {
          monaco.editor.setModelLanguage(existing, lang);
        }
        return existing;
      }
      const safeKey = encodeURIComponent(modelKey).replace(/%2F/g, "/");
      const uri = monaco.Uri.parse(`moshi-src://workspace/${safeKey.replace(/^\/+/u, "")}`);
      const already = monaco.editor.getModel(uri);
      const model =
        already && !already.isDisposed()
          ? already
          : monaco.editor.createModel(content, lang, uri);
      if (!already) diskSnapshots.set(model, { version: model.getVersionId(), text: content });
      model.updateOptions({ tabSize: settingsRef.current.tabSize });
      touchLruKey(sourceModelsRef.current, modelKey, model);
      sourceModelDisposablesRef.current.get(modelKey)?.dispose();
      sourceModelDisposablesRef.current.set(
        modelKey,
        model.onDidChangeContent((event) => {
          if (!event.isFlush) {
            modelEdited.current(modelKey, model);
            recordHumanChangeRef.current(modelKey, event.changes);
          }
        }),
      );
      if (diagnosticsRef.current[modelKey]) applyDiagnostics(model, diagnosticsRef.current[modelKey]);
      pruneStaleModels();
      return model;
    },
    [pruneStaleModels],
  );

  const getOrCreateOriginalModel = useCallback(
    (tabId: string, content: string, lang: string): monaco.editor.ITextModel => {
      ensureMonacoSetup();
      const existing = originalModelsRef.current.get(tabId);
      if (existing && !existing.isDisposed()) {
        touchLruKey(originalModelsRef.current, tabId, existing);
        if (existing.getValue() !== content) {
          existing.setValue(content);
        }
        if (existing.getLanguageId() !== lang) {
          monaco.editor.setModelLanguage(existing, lang);
        }
        return existing;
      }
      const safeKey = encodeURIComponent(tabId).replace(/%2F/g, "/");
      const uri = monaco.Uri.parse(`moshi-orig://workspace/${safeKey.replace(/^\/+/u, "")}`);
      const already = monaco.editor.getModel(uri);
      const model =
        already && !already.isDisposed()
          ? already
          : monaco.editor.createModel(content, lang, uri);
      if (already && already.getValue() !== content) {
        already.setValue(content);
      }
      touchLruKey(originalModelsRef.current, tabId, model);
      pruneStaleModels();
      return model;
    },
    [pruneStaleModels],
  );

  const revealLineInEditor = useCallback(
    (lineNumber: number, column = 1) => {
      const editor = getActiveCodeEditor();
      if (!editor) return;
      const model = editor.getModel();
      if (!model) return;
      const safeLine = Math.max(1, Math.min(lineNumber, model.getLineCount()));
      editor.revealLineInCenter(safeLine);
      editor.setPosition({ lineNumber: safeLine, column: Math.min(Math.max(1, column), model.getLineMaxColumn(safeLine)) });
      editor.focus();

      const prevDecos = flashDecorationsRef.current;
      const nextDecos = editor.deltaDecorations(prevDecos, [
        {
          range: new monaco.Range(safeLine, 1, safeLine, 1),
          options: {
            isWholeLine: true,
            className: "monaco-code-line-flash",
          },
        },
      ]);
      flashDecorationsRef.current = nextDecos;
      window.setTimeout(() => {
        if (editor.getModel()) {
          flashDecorationsRef.current = editor.deltaDecorations(flashDecorationsRef.current, []);
        }
      }, 1400);
    },
    [getActiveCodeEditor],
  );

  // Source-mode Git Gutter fetcher
  const refreshGitGutter = useCallback(
    async (tab: OpenFileTab | null) => {
      const ed = codeEditorRef.current;
      if (!ed) return;
      const tabHostId = tab?.hostId ?? hostId;
      if (
        !settingsRef.current.showGitGutter ||
        !tab ||
        tab.mode !== "source" ||
        tab.revision ||
        !tabHostId ||
        !tab.repositoryPath ||
        !tab.relativePath ||
        tab.relativePath.startsWith("/")
      ) {
        gutterDecorationsRef.current = ed.deltaDecorations(gutterDecorationsRef.current, []);
        return;
      }

      try {
        const res = await window.moshi.invoke<SurfaceGitGutterResult>(ch.gitGutter, {
          hostId: tabHostId,
          repositoryPath: normalizePath(tab.repositoryPath),
          relativePath: tab.relativePath,
        });
        if (activeTabIdRef.current !== tab.id || !codeEditorRef.current) return;
        const model = codeEditorRef.current.getModel();
        if (!model) return;
        const maxLine = model.getLineCount();
        const decos: monaco.editor.IModelDeltaDecoration[] = [];
        for (const ln of res.added ?? []) {
          if (ln >= 1 && ln <= maxLine) {
            decos.push({
              range: new monaco.Range(ln, 1, ln, 1),
              options: { isWholeLine: true, linesDecorationsClassName: "moshi-git-gutter-add" },
            });
          }
        }
        for (const ln of res.modified ?? []) {
          if (ln >= 1 && ln <= maxLine) {
            decos.push({
              range: new monaco.Range(ln, 1, ln, 1),
              options: { isWholeLine: true, linesDecorationsClassName: "moshi-git-gutter-mod" },
            });
          }
        }
        for (const ln of res.deleted ?? []) {
          const safe = Math.max(1, Math.min(ln, maxLine));
          decos.push({
            range: new monaco.Range(safe, 1, safe, 1),
            options: { isWholeLine: true, linesDecorationsClassName: "moshi-git-gutter-del" },
          });
        }
        gutterDecorationsRef.current = codeEditorRef.current.deltaDecorations(
          gutterDecorationsRef.current,
          decos,
        );
      } catch {
        if (codeEditorRef.current) {
          gutterDecorationsRef.current = codeEditorRef.current.deltaDecorations(
            gutterDecorationsRef.current,
            [],
          );
        }
      }
    },
    [hostId],
  );

  // Open or focus Full-Tab `Git Graph`
  const openGitGraphTabWithOptions = useCallback(
    (activate = true) => {
      setTabs((prev) => {
        if (prev.some((tab) => tab.id === GIT_GRAPH_TAB_ID)) return prev;
        return [...prev, { id: GIT_GRAPH_TAB_ID, kind: "git-graph", name: "Git Graph" }];
      });
      if (activate) {
        revealNarrowEditor();
        setActiveTabId(GIT_GRAPH_TAB_ID);
        setSymbolPicker(null);
        setSelection(null);
        setSelectionPillPos(null);
        setInlineAi(null);
        setCurrentBlame(null);
      }
      void refreshGitStatus(false);
    },
    [refreshGitStatus, revealNarrowEditor],
  );

  const openGitGraphTab = useCallback(() => {
    openGitGraphTabWithOptions(true);
  }, [openGitGraphTabWithOptions]);

  // Open file (supports source, working-tree diff, commit diff, and two-commit baseRevision diff)
  const openFile = useCallback(
    async (
      rawPath: string,
      options?: {
        hostId?: string;
        mode?: EditorMode;
        line?: number;
        column?: number;
        revision?: string;
        baseRevision?: string;
        repositoryPath?: string;
        relativePath?: string;
        originalRelativePath?: string;
        forceReloadDiff?: boolean;
        discardLocalEdits?: boolean;
        openInSecondaryOnly?: boolean;
        draft?: TransferredDraft;
        activate?: boolean;
      },
    ) => {
      const filePath = normalizePath(rawPath);
      const tabHostId = options?.hostId ?? hostId;
      const revision = options?.revision?.trim() || undefined;
      const baseRevision = options?.baseRevision?.trim() || undefined;
      const requestedMode: EditorMode = revision ? "diff" : (options?.mode ?? "source");
      const bufferKey = getBufferKey(tabHostId, filePath);
      const tabId = makeTabId(filePath, requestedMode, revision, baseRevision, tabHostId);
      const fileLang = detectMonacoLanguage(filePath);
      const fileName = getBaseName(filePath);
      const repoPath = options?.repositoryPath ?? effectiveGitStatus?.repositoryPath ?? workspacePath;
      const relPath =
        options?.relativePath ??
        (repoPath ? getRelativePath(filePath, repoPath) : getRelativePath(filePath, workspacePath));
      const modelKey = revision ? tabId : bufferKey;
      const shouldActivate = options?.activate ?? true;
      if (shouldActivate) revealNarrowEditor();

      if (options?.line && !options?.openInSecondaryOnly && shouldActivate) {
        pendingRevealRef.current = { tabId, line: options.line, column: options.column };
      }

      if (options?.openInSecondaryOnly) {
        if (options.line) pendingSecondaryReveal.current = { id: tabId, line: options.line, column: options.column ?? 1 };
        focusSecondary(tabId);
      } else if (shouldActivate) {
        focusedGroup.current = "primary";
        setActiveTabId(tabId);
        setSymbolPicker(null);
        setSelection(null);
        setSelectionPillPos(null);
        setInlineAi(null);
        setCurrentBlame(null);
      }

      const existing = tabsRef.current.find(
        (item): item is OpenFileTab => item.kind === "file" && item.id === tabId,
      );
      if (options?.openInSecondaryOnly && !existing) setSecondaryOnlyIds(ids => ids.includes(tabId) ? ids : [...ids, tabId]);
      else if (!options?.openInSecondaryOnly && shouldActivate) setSecondaryOnlyIds(ids => ids.filter(id => id !== tabId));

      if (existing) {
        const needsDiffFetch =
          requestedMode === "diff" &&
          (!existing.diffLoaded || options?.forceReloadDiff || options?.discardLocalEdits);
        const needsSourceFetch =
          requestedMode === "source" &&
          ((!existing.sourceLoaded && !existing.diffLoaded) || Boolean(options?.discardLocalEdits));

        setTabs((prev) =>
          prev.map((item) =>
            item.kind === "file" && item.id === tabId
              ? {
                  ...item,
                  hostId: item.hostId ?? tabHostId,
                  mode: requestedMode,
                  loading: needsDiffFetch || needsSourceFetch ? true : item.loading,
                  error: undefined,
                }
              : item,
          ),
        );

        if (!needsDiffFetch && !needsSourceFetch) {
          if (options?.openInSecondaryOnly && options.line) {
            const ed = secondaryCodeEditorRef.current ?? secondaryDiffEditorRef.current?.getModifiedEditor();
            if (ed?.getModel() === sourceModelsRef.current.get(modelKey) && ed) {
              ed.setPosition({ lineNumber: options.line, column: options.column ?? 1 });
              ed.revealLineInCenter(options.line); pendingSecondaryReveal.current = null;
            }
          }
          if (options?.line && !options?.openInSecondaryOnly && shouldActivate) {
            window.requestAnimationFrame(() => revealLineInEditor(options.line!, options.column));
          }
          return;
        }
      } else {
        const existingSibling = !revision
          ? tabsRef.current.find(
              (item): item is OpenFileTab =>
                item.kind === "file" &&
                !item.revision &&
                getBufferKey(item.hostId, item.path) === bufferKey,
            )
          : undefined;
        const cachedModel = !revision ? sourceModelsRef.current.get(modelKey) : undefined;
        const cachedVal =
          cachedModel && !cachedModel.isDisposed() ? bufferText(cachedModel) : undefined;
        const seedSaved = existingSibling?.savedContent ?? lastSavedContentRef.current.get(bufferKey) ?? "";
        const seedContent = cachedVal ?? existingSibling?.content ?? "";
        const seedDirty = Boolean(
          !revision &&
            !options?.discardLocalEdits &&
            (existingSibling?.dirty ||
              (cachedVal !== undefined && existingSibling !== undefined && cachedVal !== seedSaved)),
        );

        const draft = !revision ? options?.draft : undefined;
        if (draft) {
          lastSavedContentRef.current.set(bufferKey, draft.savedContent);
          // Recovery after a window close still requires a disk check. A live
          // transfer carries the actual conflict state of the source buffer.
          if (draft.conflicted !== false) {
            blockedSaves.current.add(bufferKey);
            setDiskConflicts(prev => ({ ...prev, [bufferKey]: true }));
          }
          getOrCreateSourceModel(bufferKey, draft.content, fileLang);
        }
        const placeholder: OpenFileTab = {
          originalRelativePath: options?.originalRelativePath,
          id: tabId,
          kind: "file",
          hostId: tabHostId,
          path: filePath,
          name: fileName,
          language: fileLang,
          mode: requestedMode,
          revision,
          baseRevision,
          content: draft?.content ?? (seedDirty ? seedContent : ""),
          savedContent: draft?.savedContent ?? (seedDirty ? seedSaved : ""),
          originalContent: "",
          dirty: !!draft || seedDirty,
          loading: !draft || requestedMode === "diff",
          isDeleted: draft?.deleted,
          sourceLoaded: !!draft,
          diffLoaded: false,
          repositoryPath: repoPath,
          relativePath: relPath,
        };
        setTabs((prev) => (prev.some((item) => item.id === tabId) ? prev : [...prev, placeholder]));
        if (draft && requestedMode === "source") return;
      }

      if (!tabHostId) {
        setTabs((prev) =>
          prev.map((item) =>
            item.kind === "file" && item.id === tabId
              ? { ...item, loading: false, error: "Host not connected" }
              : item,
          ),
        );
        return;
      }

      const inspectExistingDirtyBuffer = (): {
        hasDirty: boolean;
        liveContent: string | null;
        savedContent: string | undefined;
      } => {
        if (revision || options?.discardLocalEdits) {
          return { hasDirty: false, liveContent: null, savedContent: undefined };
        }
        const siblings = tabsRef.current.filter(
          (tItem): tItem is OpenFileTab =>
            tItem.kind === "file" &&
            !tItem.revision &&
            getBufferKey(tItem.hostId, tItem.path) === bufferKey,
        );
        const dirtySibling = siblings.find((tItem) => tItem.dirty);
        const loadedSibling = siblings.find((tItem) => tItem.sourceLoaded || tItem.diffLoaded);
        const srcModel = sourceModelsRef.current.get(modelKey);
        const liveVal = srcModel && !srcModel.isDisposed() ? bufferText(srcModel) : null;
        const knownSaved =
          dirtySibling?.savedContent ??
          loadedSibling?.savedContent ??
          lastSavedContentRef.current.get(bufferKey);
        const hasDirty =
          Boolean(dirtySibling) ||
          (liveVal !== null && knownSaved !== undefined && liveVal !== knownSaved);
        return {
          hasDirty,
          liveContent: liveVal ?? dirtySibling?.content ?? null,
          savedContent: knownSaved,
        };
      };

      if (requestedMode === "diff") {
        try {
          if (!repoPath || relPath.startsWith("/")) {
            throw new Error("NOT_IN_REPO");
          }
          const pair = await window.moshi.invoke<SurfaceGitFilePairResult>(ch.gitFilePair, {
            hostId: tabHostId,
            repositoryPath: normalizePath(repoPath),
            relativePath: relPath,
            originalRelativePath: options?.originalRelativePath,
            revision,
            baseRevision,
          });
          const bufferState = inspectExistingDirtyBuffer();
          if (!revision && !bufferState.hasDirty) {
            lastSavedContentRef.current.set(bufferKey, pair.modified);
          }
          setTabs((prev) => {
            const prevSiblings = !revision
              ? prev.filter(
                  (tItem): tItem is OpenFileTab =>
                    tItem.kind === "file" &&
                    !tItem.revision &&
                    getBufferKey(tItem.hostId, tItem.path) === bufferKey,
                )
              : [];
            const prevDirtyTab = prevSiblings.find((tItem) => tItem.dirty);
            const prevLoadedTab = prevSiblings.find((tItem) => tItem.sourceLoaded || tItem.diffLoaded);
            const srcModel = sourceModelsRef.current.get(modelKey);
            const liveVal = srcModel && !srcModel.isDisposed() ? bufferText(srcModel) : null;
            const prevKnownSaved =
              prevDirtyTab?.savedContent ??
              prevLoadedTab?.savedContent ??
              bufferState.savedContent;
            const preserveDirty =
              !revision &&
              !options?.discardLocalEdits &&
              (bufferState.hasDirty ||
                Boolean(prevDirtyTab) ||
                (liveVal !== null && prevKnownSaved !== undefined && liveVal !== prevKnownSaved && liveVal !== pair.modified));

            return prev.map((item) => {
              if (item.kind !== "file") return item;
              if (item.id === tabId) {
                const nextSaved = preserveDirty ? (prevKnownSaved ?? pair.modified) : pair.modified;
                const nextContent = preserveDirty
                  ? (liveVal ?? prevDirtyTab?.content ?? bufferState.liveContent ?? item.content)
                  : pair.modified;
                const pairBin = pair as SurfaceGitFilePairResult & {
                  originalBase64?: string;
                  modifiedBase64?: string;
                };
                return {
                  ...item,
                  hostId: item.hostId ?? tabHostId,
                  loading: false,
                  error: undefined,
                  isBinary: pair.isBinary,
                  isTooLarge: false,
                  isNew: pair.isNew,
                  isDeleted: pair.isDeleted,
                  originalBinaryBase64: pairBin.originalBase64 ?? item.originalBinaryBase64,
                  modifiedBinaryBase64: pairBin.modifiedBase64 ?? item.modifiedBinaryBase64,
                  originalContent: pair.original,
                  savedContent: nextSaved,
                  content: nextContent,
                  dirty: preserveDirty ? nextContent !== nextSaved : false,
                  diffLoaded: true,
                  sourceLoaded: true,
                  repositoryPath: pair.repositoryPath,
                  relativePath: pair.relativePath,
                  revision: pair.revision ?? revision,
                  baseRevision,
                };
              }
              if (
                !revision &&
                !item.revision &&
                getBufferKey(item.hostId, item.path) === bufferKey &&
                !preserveDirty
              ) {
                return {
                  ...item,
                  savedContent: pair.modified,
                  content: pair.modified,
                  dirty: false,
                };
              }
              return item;
            });
          });
          const srcModel = sourceModelsRef.current.get(modelKey);
          if (
            srcModel &&
            !srcModel.isDisposed() &&
            (revision || !bufferState.hasDirty) &&
            bufferText(srcModel) !== pair.modified
          ) {
            replaceBufferText(srcModel, pair.modified);
          }
          return;
        } catch (err) {
          if (revision) {
            setTabs((prev) =>
              prev.map((item) =>
                item.kind === "file" && item.id === tabId
                  ? { ...item, loading: false, error: err instanceof Error ? err.message : String(err) }
                  : item,
              ),
            );
            return;
          }
          // Working-tree fallback: compare against last saved disk content
          try {
            const currentTab = tabsRef.current.find(
              (item): item is OpenFileTab => item.kind === "file" && item.id === tabId,
            );
            const bufferState = inspectExistingDirtyBuffer();
            let diskText = bufferState.savedContent ?? currentTab?.savedContent ?? "";
            let isBinary = false;
            let isTooLarge = false;
            if (!currentTab?.sourceLoaded && !bufferState.hasDirty) {
              const res = await window.moshi.invoke<RemoteFileContent>(ipcChannels.remoteFileRead, {
                hostId: tabHostId,
                path: filePath,
              });
              isBinary = res.kind === "binary";
              isTooLarge = res.kind === "too-large";
              diskText = res.content ?? "";
            }
            const latestBufferState = inspectExistingDirtyBuffer();
            if (!latestBufferState.hasDirty) {
              lastSavedContentRef.current.set(bufferKey, diskText);
            }
            setTabs((prev) => {
              const prevSiblings = prev.filter(
                (tItem): tItem is OpenFileTab =>
                  tItem.kind === "file" &&
                  !tItem.revision &&
                  getBufferKey(tItem.hostId, tItem.path) === bufferKey,
              );
              const prevDirtyTab = prevSiblings.find((tItem) => tItem.dirty);
              const srcModel = sourceModelsRef.current.get(modelKey);
              const liveVal = srcModel && !srcModel.isDisposed() ? bufferText(srcModel) : null;
              const prevKnownSaved = prevDirtyTab?.savedContent ?? latestBufferState.savedContent ?? diskText;
              const preserveDirty =
                !options?.discardLocalEdits &&
                (latestBufferState.hasDirty ||
                  Boolean(prevDirtyTab) ||
                  (liveVal !== null && liveVal !== prevKnownSaved));

              return prev.map((item) =>
                item.kind === "file" && item.id === tabId
                  ? {
                      ...item,
                      hostId: item.hostId ?? tabHostId,
                      loading: false,
                      error: undefined,
                      isBinary,
                      isTooLarge,
                      originalContent: prevKnownSaved,
                      savedContent: prevKnownSaved,
                      content: preserveDirty
                        ? (liveVal ?? prevDirtyTab?.content ?? latestBufferState.liveContent ?? item.content)
                        : diskText,
                      dirty: preserveDirty
                        ? (liveVal ?? prevDirtyTab?.content ?? latestBufferState.liveContent ?? item.content) !==
                          prevKnownSaved
                        : false,
                      diffLoaded: true,
                      sourceLoaded: true,
                    }
                  : item,
              );
            });
            showToast(t.diffFallbackSaved, "warn");
          } catch (readErr) {
            setTabs((prev) =>
              prev.map((item) =>
                item.kind === "file" && item.id === tabId
                  ? {
                      ...item,
                      loading: false,
                      error: readErr instanceof Error ? readErr.message : String(readErr),
                    }
                  : item,
              ),
            );
          }
          return;
        }
      }

      // Source mode load
      try {
        const res = await window.moshi.invoke<RemoteFileContent>(ipcChannels.remoteFileRead, {
          hostId: tabHostId,
          path: filePath,
        });
        const text = res.content ?? "";
        const bufferState = inspectExistingDirtyBuffer();
        if (!bufferState.hasDirty) {
          lastSavedContentRef.current.set(bufferKey, text);
        }
        setTabs((prev) => {
          const prevSiblings = prev.filter(
            (tItem): tItem is OpenFileTab =>
              tItem.kind === "file" &&
              !tItem.revision &&
              getBufferKey(tItem.hostId, tItem.path) === bufferKey,
          );
          const prevDirtyTab = prevSiblings.find((tItem) => tItem.dirty);
          const prevLoadedTab = prevSiblings.find((tItem) => tItem.sourceLoaded || tItem.diffLoaded);
          const srcModel = sourceModelsRef.current.get(modelKey);
          const liveVal = srcModel && !srcModel.isDisposed() ? bufferText(srcModel) : null;
          const prevKnownSaved =
            prevDirtyTab?.savedContent ??
            prevLoadedTab?.savedContent ??
            bufferState.savedContent;
          const preserveDirty =
            !options?.discardLocalEdits &&
            (bufferState.hasDirty ||
              Boolean(prevDirtyTab) ||
              (liveVal !== null && prevKnownSaved !== undefined && liveVal !== prevKnownSaved && liveVal !== text));

          return prev.map((item) => {
            if (item.kind !== "file") return item;
            if (item.id === tabId) {
              const nextSaved = preserveDirty ? (prevKnownSaved ?? text) : text;
              const nextContent = preserveDirty
                ? (liveVal ?? prevDirtyTab?.content ?? bufferState.liveContent ?? item.content)
                : text;
              const resBin = res as RemoteFileContent & { base64?: string; binaryBase64?: string };
              return {
                ...item,
                hostId: item.hostId ?? tabHostId,
                loading: false,
                error: undefined,
                isBinary: res.kind === "binary",
                isTooLarge: res.kind === "too-large",
                binaryBase64: resBin.base64 ?? resBin.binaryBase64 ?? item.binaryBase64,
                content: nextContent,
                savedContent: nextSaved,
                dirty: preserveDirty ? nextContent !== nextSaved : false,
                sourceLoaded: true,
              };
            }
            if (
              !item.revision &&
              getBufferKey(item.hostId, item.path) === bufferKey &&
              !preserveDirty
            ) {
              return {
                ...item,
                savedContent: text,
                content: text,
                dirty: false,
              };
            }
            return item;
          });
        });
        const srcModel = sourceModelsRef.current.get(modelKey);
        if (srcModel && !srcModel.isDisposed() && !bufferState.hasDirty && bufferText(srcModel) !== text) {
          replaceBufferText(srcModel, text);
        }
      } catch (err) {
        setTabs((prev) =>
          prev.map((item) =>
            item.kind === "file" && item.id === tabId
              ? {
                  ...item,
                  loading: false,
                  error: err instanceof Error ? err.message : String(err),
                }
              : item,
          ),
        );
      }
    },
    [effectiveGitStatus?.repositoryPath, focusSecondary, getOrCreateSourceModel, hostId, revealLineInEditor, revealNarrowEditor, showToast, t.diffFallbackSaved, workspacePath],
  );

  // Open a commit file from CodeGitGraphTab (supports two-commit baseRevision!)
  const openCommitDiffTab = useCallback(
    (relativePath: string, revision: string, baseRevision?: string, originalPath?: string, scope?: { hostId?: string; repositoryPath: string }) => {
      const tabHostId = scope?.hostId ?? hostId;
      const repoPath = scope?.repositoryPath ?? effectiveGitStatus?.repositoryPath ?? workspacePath;
      if (!repoPath) return;
      const absPath = joinPosix(repoPath, relativePath);
      const diffId = makeTabId(normalizePath(absPath), "diff", revision, baseRevision, tabHostId);
      if (activeTabIdRef.current && activeTabIdRef.current !== diffId) returnTabById.current.set(diffId, activeTabIdRef.current);
      const openInSecondary =
        splitOpenRef.current && activeTabIdRef.current === GIT_GRAPH_TAB_ID;
      void openFile(absPath, {
        hostId: tabHostId,
        mode: "diff",
        revision,
        baseRevision,
        repositoryPath: repoPath,
        relativePath,
        originalRelativePath: originalPath,
        forceReloadDiff: true,
        openInSecondaryOnly: openInSecondary,
      });
    },
    [effectiveGitStatus?.repositoryPath, hostId, openFile, workspacePath],
  );

  const openCommitReviewTab = useCallback((request: CommitReviewRequest) => {
    const repositoryPath = effectiveGitStatus?.repositoryPath ?? workspacePath;
    if (!repositoryPath) return;
    const id = JSON.stringify(["commit-review", hostId, repositoryPath, request.revision, request.baseRevision]);
    if (activeTabIdRef.current && activeTabIdRef.current !== id) returnTabById.current.set(id, activeTabIdRef.current);
    setTabs(previous => previous.some(tab => tab.id === id) ? previous : [...previous, {
      id, kind: "commit-review", name: commitReviewTitle(language, request.revision, request.baseRevision),
      hostId, repositoryPath, revision: request.revision, baseRevision: request.baseRevision,
      subject: request.subject, authorName: request.authorName, authoredAt: request.authoredAt, initialFiles: request.files,
    }]);
    setActiveTabId(id);
  }, [effectiveGitStatus?.repositoryPath, workspacePath, hostId, language]);

  const graphRepositoryPath = effectiveGitStatus?.repositoryPath;
  const graphScopeKey = JSON.stringify([hostId, graphRepositoryPath]);
  const graphTab = tabs.find((tab): tab is OpenGitGraphTab => tab.kind === "git-graph");
  const graphSelection = graphSelections.current.get(graphScopeKey) ??
    (graphTab?.hostId === hostId && graphTab?.repositoryPath === graphRepositoryPath ? graphTab : undefined);
  const updateGraphSelection = useCallback((selectedHash: string | null, compareHash: string | null) => {
    if (!graphRepositoryPath) return;
    graphSelections.current.set(graphScopeKey, { selectedHash, compareHash });
    setTabs(previous => {
      const tab = previous.find(tab => tab.kind === "git-graph");
      if (tab?.selectedHash === selectedHash && tab.compareHash === compareHash && tab.hostId === hostId && tab.repositoryPath === graphRepositoryPath) return previous;
      return previous.map(tab => tab.kind === "git-graph" ? { ...tab, hostId, repositoryPath: graphRepositoryPath, selectedHash, compareHash } : tab);
    });
  }, [graphScopeKey, hostId, graphRepositoryPath]);

  const refreshGraph = useCallback(() => { void refreshGitStatus(true); }, [refreshGitStatus]);
  const selectGraphBranch = useCallback((ref?: string) => { void refreshGitStatus(false, { historyRef: ref }); }, [refreshGitStatus]);
  const loadMoreGraph = useCallback(() => { void refreshGitStatus(false, {
    historyRef: effectiveGitStatus?.historyRef, appendOffset: effectiveGitStatus?.commits.length ?? 0,
  }); }, [refreshGitStatus, effectiveGitStatus?.historyRef, effectiveGitStatus?.commits.length]);
  const openGraphWorkingFile = useCallback((relative: string) => {
    const root = effectiveGitStatus?.repositoryPath ?? workspacePath;
    if (root) void openFile(joinPosix(root, relative), { openInSecondaryOnly: splitOpen });
  }, [effectiveGitStatus?.repositoryPath, workspacePath, openFile, splitOpen]);

  const openFileRef = useRef(openFile);
  openFileRef.current = openFile;
  const openGitGraphTabWithOptionsRef = useRef(openGitGraphTabWithOptions);
  openGitGraphTabWithOptionsRef.current = openGitGraphTabWithOptions;

  // Auto-load workspacePath, restore persisted workspace session, and inspect Git ONLY when hostId::root actually changes!
  useEffect(() => {
    if (!workspacePath && !transfer) return;
    const root = normalizePath(workspacePath ?? "/");
    const key = `${hostId ?? "local"}::${root}`;
    if (lastWorkspaceKeyRef.current === key) return;
    lastWorkspaceKeyRef.current = key;
    restoredWorkspaceKeyRef.current = null;
    fileListCacheRef.current = null;
    projectRulesRef.current = null;

    const saved = workspacePath ? loadPersistedWorkspaceSession(hostId, root) : null;
    const recovery = transfer ?? readSurfaceTransfer(getWorkspaceSessionStorageKey(hostId, root) + "::transfer");
    const drafts = new Map(recovery?.drafts.map(draft => [getBufferKey(draft.hostId ?? hostId, draft.path), draft]));
    const nextExpanded: Record<string, boolean> = { [root]: true };
    const dirsToLoad = new Set<string>([root]);

    if (saved) {
      setSidebarView(saved.sidebarView);
      for (const dir of saved.expandedDirs) {
        const normDir = normalizePath(dir);
        if (!isPathWithinWorkspaceRoot(normDir, root)) continue;
        nextExpanded[normDir] = true;
        dirsToLoad.add(normDir);
      }
    }

    setDirListings({}); setLoadingDirs({}); setTreeErrors({}); setLocalGitSnapshot(null);
    setExpandedDirs(nextExpanded);
    if (workspacePath) {
      void loadDirectory(root);
      for (const dir of dirsToLoad) {
        if (dir !== root) void loadDirectory(dir, { silent: true });
      }
      void refreshGitStatus(false);
    }

    const restoredTabs = transfer?.tabs ?? saved?.tabs ?? [];
    if (restoredTabs.length > 0) {
      const pendingTarget = openTargetRef.current;
      // Pop-out / dock requests can carry the original jump target after the user has switched tabs.
      if (pendingTarget && (transfer || (recovery && Date.now() - recovery.time < 30000))) lastOpenNonceRef.current = pendingTarget.nonce;
      const hasPendingOpenTarget = Boolean(
        (pendingTarget?.path || pendingTarget?.openSidebarView === "git") &&
          lastOpenNonceRef.current !== pendingTarget.nonce,
      );
      restoredTabs.forEach((spec, idx) => {
        const tabHostId = transfer?.tabs[idx].hostId ?? hostId;
        const shouldActivate = !hasPendingOpenTarget && (transfer ? transfer.tabs[idx].id === transfer.activeTabId : idx === saved?.activeIndex);
        if (spec.kind === "git-graph") {
          openGitGraphTabWithOptionsRef.current(shouldActivate);
          setTabs(previous => previous.map(tab => tab.kind === "git-graph" ? { ...tab, hostId: tabHostId, repositoryPath: spec.repositoryPath ?? root, selectedHash: spec.selectedHash, compareHash: spec.compareHash } : tab));
        } else if (spec.kind === "commit-review" && spec.repositoryPath && spec.revision) {
          const id = JSON.stringify(["commit-review", tabHostId, spec.repositoryPath, spec.revision, spec.baseRevision]);
          setTabs(previous => previous.some(tab => tab.id === id) ? previous : [...previous, {
            id, kind: "commit-review", hostId: tabHostId, repositoryPath: spec.repositoryPath!, revision: spec.revision!,
            baseRevision: spec.baseRevision, subject: spec.subject, authorName: spec.authorName, authoredAt: spec.authoredAt,
            name: commitReviewTitle(language, spec.revision!, spec.baseRevision),
          }]);
          returnTabById.current.set(id, GIT_GRAPH_TAB_ID);
          if (shouldActivate) setActiveTabId(id);
        } else if (spec.kind === "file" && spec.path) {
          if (spec.viewState) views.current.set(makeTabId(spec.path, spec.mode ?? "source", spec.revision, spec.baseRevision, tabHostId), spec.viewState);
          void openFileRef.current(spec.path, {
            hostId: tabHostId,
            mode: spec.mode,
            draft: drafts.get(getBufferKey(tabHostId, spec.path)),
            revision: spec.revision,
            baseRevision: spec.baseRevision,
            repositoryPath: spec.repositoryPath,
            originalRelativePath: spec.originalRelativePath,
            activate: shouldActivate,
          });
        }
      });
    }

    if (transfer?.split) {
      const split = transfer.split;
      setSplitOpen(true);
      setSplitRatio(split.ratio);
      setSecondaryTabIds(split.tabIds);
      setSecondaryOnlyIds(split.secondaryOnlyIds);
      setActiveSecondaryTabId(split.activeTabId);
      focusedGroup.current = split.focused ? "secondary" : "primary";
      for (const [id, view] of split.views) views.current.set("secondary:" + id, view);
    }
    if (!transfer) {
      for (const draft of drafts.values()) {
        if (!restoredTabs.some(spec => spec.path === draft.path && !spec.revision))
          void openFileRef.current(draft.path, { hostId, draft, activate: false });
      }
    }
    setRestoredWorkspaceKey(key);
  }, [workspacePath, hostId, loadDirectory, refreshGitStatus]);

  // React to openTarget prop (including openSidebarView === "git")
  useEffect(() => {
    if (!openTarget) return;
    if (!openTarget.path && openTarget.openSidebarView !== "git") return;
    if (lastOpenNonceRef.current === openTarget.nonce) return;
    lastOpenNonceRef.current = openTarget.nonce;

    if (openTarget.openSidebarView === "git") {
      setDrawerOpen(true);
      setSidebarView("git");
      void refreshGitStatus(false);
    }

    if (openTarget.path) {
      pendingAutoOpenFirstGitDiffRef.current = false;
      void openFile(openTarget.path, {
        mode: openTarget.mode ?? "source",
        line: openTarget.line,
        revision: openTarget.revision,
        baseRevision: openTarget.baseRevision,
        forceReloadDiff: openTarget.mode === "diff" || Boolean(openTarget.revision),
      });
    } else if (openTarget.openSidebarView === "git") {
      const repoRoot = effectiveGitStatus?.repositoryPath;
      const firstChange = gitChanges[0];
      if (repoRoot && firstChange) {
        pendingAutoOpenFirstGitDiffRef.current = false;
        void openFile(joinPosix(repoRoot, firstChange.path), {
          mode: "diff",
          repositoryPath: repoRoot,
          relativePath: firstChange.path,
          forceReloadDiff: true,
        });
      } else {
        pendingAutoOpenFirstGitDiffRef.current = true;
      }
    }
  }, [openTarget, openFile, refreshGitStatus, effectiveGitStatus?.repositoryPath, gitChanges]);

  // Complete deferred auto-open of first changed file when Git status arrives
  useEffect(() => {
    if (!pendingAutoOpenFirstGitDiffRef.current) return;
    const repoRoot = effectiveGitStatus?.repositoryPath;
    if (repoRoot && gitChanges.length > 0) {
      pendingAutoOpenFirstGitDiffRef.current = false;
      const firstChange = gitChanges[0];
      void openFile(joinPosix(repoRoot, firstChange.path), {
        mode: "diff",
        repositoryPath: repoRoot,
        relativePath: firstChange.path,
        forceReloadDiff: true,
      });
    } else if (!gitLoading && effectiveGitStatus) {
      pendingAutoOpenFirstGitDiffRef.current = false;
    }
  }, [effectiveGitStatus, gitChanges, gitLoading, openFile]);

  // Persist workspace UI session (tabs, active tab, expanded folders, sidebar view) after initial restore completes
  useEffect(() => {
    if (!workspacePath) return;
    const key = `${hostId ?? "local"}::${normalizePath(workspacePath)}`;
    if (restoredWorkspaceKey !== key) return;
    restoredWorkspaceKeyRef.current = key;
    savePersistedWorkspaceSession(
      hostId,
      workspacePath,
      tabs,
      activeTabId,
      expandedDirs,
      sidebarView,
      views.current,
    );
  }, [hostId, workspacePath, restoredWorkspaceKey, tabs, activeTabId, expandedDirs, sidebarView]);

  // Save a specific or active file (serialized per hostId::path buffer queue)
  const saveFileByTabId = useCallback(
    async (targetTabId: string, silent = false, failTransfer = false) => {
      const initialTab = tabsRef.current.find(
        (item): item is OpenFileTab => item.kind === "file" && item.id === targetTabId,
      );
      if (
        !initialTab ||
        initialTab.loading ||
        initialTab.isBinary ||
        initialTab.isTooLarge ||
        initialTab.revision ||
        initialTab.isDeleted
      ) {
        return;
      }

      const targetHostId = initialTab.hostId ?? hostIdRef.current;
      if (!targetHostId) return;

      const bufferKey = getBufferKey(targetHostId, initialTab.path);
      const prevQueue = saveQueuesRef.current.get(bufferKey) ?? Promise.resolve();

      const runSave = async (): Promise<void> => {
        if ((silent && (!settingsRef.current.autoSave || closingBuffers.current.has(bufferKey))) || blockedSaves.current.has(bufferKey) || pendingDiskReads.current.has(bufferKey) || movingBuffers.current.has(bufferKey)) return;
        const pendingTimer = autoSaveTimersRef.current.get(bufferKey);
        if (pendingTimer !== undefined) {
          window.clearTimeout(pendingTimer);
          autoSaveTimersRef.current.delete(bufferKey);
        }

        const latestTab =
          tabsRef.current.find(
            (item): item is OpenFileTab => item.kind === "file" && item.id === targetTabId,
          ) ??
          tabsRef.current.find(
            (item): item is OpenFileTab =>
              item.kind === "file" &&
              !item.revision &&
              getBufferKey(item.hostId ?? hostIdRef.current, item.path) === bufferKey,
          );

        if (
          !latestTab ||
          latestTab.loading ||
          latestTab.isBinary ||
          latestTab.isTooLarge ||
          latestTab.revision ||
          latestTab.isDeleted
        ) {
          return;
        }

        const liveModel = sourceModelsRef.current.get(bufferKey);
        const contentToSave =
          liveModel && !liveModel.isDisposed() ? bufferText(liveModel) : latestTab.content;
        const knownSaved = lastSavedContentRef.current.get(bufferKey) ?? latestTab.savedContent;

        if (contentToSave === knownSaved) {
          if (latestTab.dirty) {
            setTabs((prev) =>
              prev.map((item) =>
                item.kind === "file" &&
                !item.revision &&
                getBufferKey(item.hostId ?? hostIdRef.current, item.path) === bufferKey
                  ? { ...item, content: contentToSave, savedContent: knownSaved, dirty: false }
                  : item,
              ),
            );
          }
          return;
        }

        setSavingTabId(targetTabId);
        try {
          recentWrites.current.set(bufferKey, { at: Date.now(), content: contentToSave });
          await window.moshi.invoke<SurfaceFileWriteResult>(ch.fileWrite, {
            hostId: targetHostId,
            path: latestTab.path,
            content: contentToSave,
          });
          const pendingHuman = pendingHumanEditsRef.current.get(bufferKey);
          if (pendingHuman && pendingHuman.ranges.length > 0) {
            if (pendingHuman.timer) window.clearTimeout(pendingHuman.timer);
            pendingHumanEditsRef.current.delete(bufferKey);
            void window.moshi
              ?.invoke(prReviewChannels.attributionRecordHuman, {
                hostId: pendingHuman.hostId,
                repositoryPath: pendingHuman.repositoryPath,
                relativePath: pendingHuman.relativePath,
                editedRanges: pendingHuman.ranges,
              })
              .catch(() => undefined);
          }
          recentWrites.current.set(bufferKey, { at: Date.now(), content: contentToSave });
          lastSavedContentRef.current.set(bufferKey, contentToSave);
          syncSaved.current(bufferKey, contentToSave);
          const modelAfter = sourceModelsRef.current.get(bufferKey);
          const currentAfterWrite =
            modelAfter && !modelAfter.isDisposed() ? bufferText(modelAfter) : contentToSave;
          const stillDirty = currentAfterWrite !== contentToSave;

          setTabs((prev) =>
            prev.map((item) =>
              item.kind === "file" &&
              !item.revision &&
              getBufferKey(item.hostId ?? hostIdRef.current, item.path) === bufferKey
                ? {
                    ...item,
                    content: currentAfterWrite,
                    savedContent: contentToSave,
                    dirty: stillDirty,
                  }
                : item,
            ),
          );

          if (stillDirty && settingsRef.current.autoSave && !autoSaveTimersRef.current.has(bufferKey)) {
            const retryTimer = window.setTimeout(() => {
              autoSaveTimersRef.current.delete(bufferKey);
              void saveFileByTabId(targetTabId, true);
            }, 900);
            autoSaveTimersRef.current.set(bufferKey, retryTimer);
          }

          if (!silent) {
            showToast(`${t.saved} · ${latestTab.name}`, "ok");
          }
          if (targetHostId === hostIdRef.current) {
            void refreshGitStatus(true);
          }
          void refreshGitGutter(latestTab);
        } catch (err) {
          recentWrites.current.delete(bufferKey);
          showToast(`${t.saveFailed}: ${err instanceof Error ? err.message : String(err)}`, "warn");
          if (failTransfer) throw err;
        } finally {
          setSavingTabId((prev) => (prev === targetTabId ? null : prev));
        }
      };

      const nextQueue = prevQueue.catch(() => undefined).then(runSave);
      saveQueuesRef.current.set(bufferKey, nextQueue);
      const cleanup = () => {
        if (saveQueuesRef.current.get(bufferKey) === nextQueue) {
          saveQueuesRef.current.delete(bufferKey);
        }
      };
      nextQueue.then(cleanup, cleanup);
      await nextQueue;
    },
    [refreshGitGutter, refreshGitStatus, showToast, t.saveFailed, t.saved],
  );

  const flushDirtyTabs = useCallback(
    async (onlyHostId?: string, forTransfer = false): Promise<void> => {
      const seenBuffers = new Set<string>();
      const tasks: Promise<void>[] = [];

      for (const [bufferKey, timerId] of autoSaveTimersRef.current.entries()) {
        if (onlyHostId && !bufferKey.startsWith(`${onlyHostId}::`)) continue;
        window.clearTimeout(timerId);
        autoSaveTimersRef.current.delete(bufferKey);
      }

      for (const item of tabsRef.current) {
        if (
          item.kind !== "file" ||
          item.loading ||
          item.isBinary ||
          item.isTooLarge ||
          item.revision ||
          item.isDeleted
        ) {
          continue;
        }
        const tabHostId = item.hostId ?? hostIdRef.current;
        if (!tabHostId) continue;
        if (onlyHostId && tabHostId !== onlyHostId) continue;

        const bufferKey = getBufferKey(tabHostId, item.path);
        if (seenBuffers.has(bufferKey)) continue;
        seenBuffers.add(bufferKey);

        const liveModel = sourceModelsRef.current.get(bufferKey);
        const knownSaved = lastSavedContentRef.current.get(bufferKey) ?? item.savedContent;
        const isLiveDirty =
          item.dirty ||
          (liveModel !== undefined && !liveModel.isDisposed() && bufferText(liveModel) !== knownSaved);

        if (isLiveDirty && settingsRef.current.autoSave) {
          tasks.push(saveFileByTabId(item.id, true, forTransfer));
        } else {
          const inFlight = saveQueuesRef.current.get(bufferKey);
          if (inFlight) {
            tasks.push(inFlight);
          }
        }
      }

      for (const [bufferKey, inFlight] of saveQueuesRef.current.entries()) {
        if (seenBuffers.has(bufferKey)) continue;
        if (onlyHostId && !bufferKey.startsWith(`${onlyHostId}::`)) continue;
        tasks.push(inFlight);
      }

      if (tasks.length > 0) {
        const results = await Promise.allSettled(tasks);
        for (const result of results) {
          if (forTransfer && result.status === "rejected") throw result.reason;
        }
      }
    },
    [saveFileByTabId],
  );

  const persistCurrentWorkspaceSession = useCallback((): void => {
    const currentWorkspace = workspacePathRef.current;
    if (!currentWorkspace) return;
    const currentKey = `${hostIdRef.current ?? "local"}::${normalizePath(currentWorkspace)}`;
    if (restoredWorkspaceKeyRef.current !== currentKey) return;
    savePersistedWorkspaceSession(
      hostIdRef.current,
      currentWorkspace,
      tabsRef.current,
      activeTabIdRef.current,
      expandedDirsRef.current,
      sidebarViewRef.current,
      views.current,
    );
  }, []);

  persistView.current = persistCurrentWorkspaceSession;

  modelEdited.current = (key, model) => {
    const owner = tabsRef.current.find((tab): tab is OpenFileTab => isFileTab(tab) && !tab.revision && getSourceModelKey(tab) === key);
    if (!owner) return;
    const content = bufferText(model);
    setTabs(prev => prev.map(tab => isFileTab(tab) && !tab.revision && getSourceModelKey(tab) === key
      ? { ...tab, content, dirty: content !== (lastSavedContentRef.current.get(key) ?? tab.savedContent) } : tab));
    window.clearTimeout(autoSaveTimersRef.current.get(key));
    if (settingsRef.current.autoSave && !blockedSaves.current.has(key) && !closingBuffers.current.has(key)) {
      autoSaveTimersRef.current.set(key, window.setTimeout(() => {
        autoSaveTimersRef.current.delete(key);
        void saveFileByTabId(owner.id, true);
      }, 900));
    }
  };

  const captureTransfer = useCallback((): CodeSurfaceTransfer => {
    const record = (id: string | null, ed?: monaco.editor.IStandaloneCodeEditor | null, secondary = false) => {
      const position = ed?.getPosition();
      if (!id || !ed || !position) return;
      const tab = tabsRef.current.find(item => item.id === id);
      if (!isFileTab(tab) || sourceModelsRef.current.get(getSourceModelKey(tab)) !== ed.getModel()) return;
      views.current.set(secondary ? "secondary:" + id : id, {
        lineNumber: position.lineNumber, column: position.column, scrollTop: ed.getScrollTop(), scrollLeft: ed.getScrollLeft(),
      });
    };
    record(activeTabIdRef.current, getActiveCodeEditor());
    if (splitOpenRef.current) record(activeSecondaryIdRef.current,
      secondaryCodeEditorRef.current ?? secondaryDiffEditorRef.current?.getModifiedEditor(), true);
    persistCurrentWorkspaceSession();

    const drafts = new Map<string, TransferredDraft>();
    for (const tab of tabsRef.current) {
      if (!isFileTab(tab) || tab.revision) continue;
      const key = getSourceModelKey(tab);
      if (drafts.has(key)) continue;
      const model = sourceModelsRef.current.get(key);
      const content = model && !model.isDisposed() ? bufferText(model) : tab.content;
      const savedContent = lastSavedContentRef.current.get(key) ?? tab.savedContent;
      if (content !== savedContent && (tab.sourceLoaded || tab.diffLoaded || tab.dirty)) {
        drafts.set(key, { hostId: tab.hostId, path: tab.path, content, savedContent, deleted: !!tab.isDeleted,
          conflicted: blockedSaves.current.has(key) });
      }
    }
    return {
      id: crypto.randomUUID(), time: Date.now(), hostId: hostIdRef.current, workspacePath: workspacePathRef.current,
      drafts: [...drafts.values()],
      tabs: tabsRef.current.map(tab => ({
        ...persistedCodeTab(tab, views.current), id: tab.id, hostId: tab.hostId,
        loaded: isFileTab(tab) && !tab.loading && !tab.error,
      })),
      activeTabId: activeTabIdRef.current,
      split: splitOpenRef.current ? {
        tabIds: secondaryTabIds, secondaryOnlyIds, activeTabId: activeSecondaryIdRef.current,
        ratio: splitRatio, focused: focusedGroup.current === "secondary",
        views: secondaryTabIds.flatMap(id => {
          const view = views.current.get("secondary:" + id);
          return view ? [[id, view] as [string, CodeViewState]] : [];
        }),
      } : undefined,
    };
  }, [getActiveCodeEditor, persistCurrentWorkspaceSession, secondaryOnlyIds, secondaryTabIds, splitRatio]);

  const prepareTransfer = useCallback(async (): Promise<CodeSurfaceTransfer> => {
    // Await existing manual saves too. Only auto-save may initiate a new write.
    await flushDirtyTabs(undefined, true);
    return captureTransfer();
  }, [flushDirtyTabs, captureTransfer]);

  useEffect(() => {
    const onUnload = (event: BeforeUnloadEvent) => {
      // An explicit handoff already has a receiver. Only ordinary window closes
      // need a recovery copy in local storage.
      if (transferring) return;
      try {
        const snapshot = captureTransfer();
        if (snapshot.workspacePath) {
          const drafts = snapshot.drafts.filter(draft => draft.hostId === snapshot.hostId)
            .map(draft => ({ ...draft, conflicted: true }));
          window.localStorage.setItem(getWorkspaceSessionStorageKey(snapshot.hostId, snapshot.workspacePath) + "::transfer",
            JSON.stringify({ time: snapshot.time, drafts }));
        }
        if (autoSaveOnUnload && settingsRef.current.autoSave) void flushDirtyTabs();
      } catch (error) {
        event.preventDefault();
        event.returnValue = true;
        showToast(String(error), "warn");
      }
    };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [autoSaveOnUnload, captureTransfer, flushDirtyTabs, showToast, transferring]);

  useEffect(() => {
    onRegisterFlushDirty?.(prepareTransfer);
  }, [onRegisterFlushDirty, prepareTransfer]);

  // Flush any pending dirty buffers on the OLD host before switching hosts
  useEffect(() => {
    const prevHost = prevHostIdRef.current;
    if (prevHost && prevHost !== hostId) {
      void flushDirtyTabs(prevHost);
    }
    prevHostIdRef.current = hostId;
  }, [hostId, flushDirtyTabs]);

  const focusedTabId = useCallback(() => focusedGroup.current === "secondary" && splitOpenRef.current
    ? activeSecondaryIdRef.current : activeTabIdRef.current, []);
  const commandEditor = useCallback(() => focusedGroup.current === "secondary" && splitOpenRef.current
    ? secondaryCodeEditorRef.current ?? secondaryDiffEditorRef.current?.getModifiedEditor() ?? null : getActiveCodeEditor(), [getActiveCodeEditor]);
  const saveActiveFile = useCallback(async () => {
    const id = focusedTabId();
    if (id && id !== GIT_GRAPH_TAB_ID) await saveFileByTabId(id, false);
  }, [focusedTabId, saveFileByTabId]);

  // Navigation jump history
  const navigateToLocation = useCallback(
    (target: JumpLocation, pushCurrentToBack = true) => {
      const currentId = activeTabIdRef.current;
      const currentTab = tabsRef.current.find(
        (item): item is OpenFileTab => item.kind === "file" && item.id === currentId,
      );
      if (pushCurrentToBack && currentTab) {
        const activeEditor = getActiveCodeEditor();
        const currentLine = activeEditor?.getPosition()?.lineNumber ?? 1;
        setBackStack((prev) => [
          ...prev.slice(-39),
          {
            hostId: currentTab.hostId,
            path: currentTab.path,
            line: currentLine,
            mode: currentTab.mode,
            revision: currentTab.revision,
            baseRevision: currentTab.baseRevision,
          },
        ]);
        setForwardStack([]);
      }
      setSymbolPicker(null);
      void openFile(target.path, {
        hostId: target.hostId ?? hostIdRef.current,
        mode: target.mode,
        line: target.line,
        column: target.column,
        revision: target.revision,
        baseRevision: target.baseRevision,
        openInSecondaryOnly: splitOpenRef.current && focusedGroup.current === "secondary",
      });
    },
    [getActiveCodeEditor, openFile],
  );

  const handleGoBack = useCallback(() => {
    if (backStack.length === 0) return;
    const prevTarget = backStack[backStack.length - 1];
    const currentTab = tabsRef.current.find(
      (item): item is OpenFileTab => item.kind === "file" && item.id === activeTabIdRef.current,
    );
    const currentLine = getActiveCodeEditor()?.getPosition()?.lineNumber ?? 1;

    setBackStack((prev) => prev.slice(0, -1));
    if (currentTab) {
      setForwardStack((prev) => [
        ...prev.slice(-39),
        {
          hostId: currentTab.hostId,
          path: currentTab.path,
          line: currentLine,
          mode: currentTab.mode,
          revision: currentTab.revision,
          baseRevision: currentTab.baseRevision,
        },
      ]);
    }
    void openFile(prevTarget.path, {
      hostId: prevTarget.hostId,
      mode: prevTarget.mode,
      line: prevTarget.line,
      revision: prevTarget.revision,
      baseRevision: prevTarget.baseRevision,
    });
  }, [backStack, getActiveCodeEditor, openFile]);

  const handleGoForward = useCallback(() => {
    if (forwardStack.length === 0) return;
    const nextTarget = forwardStack[forwardStack.length - 1];
    const currentTab = tabsRef.current.find(
      (item): item is OpenFileTab => item.kind === "file" && item.id === activeTabIdRef.current,
    );
    const currentLine = getActiveCodeEditor()?.getPosition()?.lineNumber ?? 1;

    setForwardStack((prev) => prev.slice(0, -1));
    if (currentTab) {
      setBackStack((prev) => [
        ...prev.slice(-39),
        {
          hostId: currentTab.hostId,
          path: currentTab.path,
          line: currentLine,
          mode: currentTab.mode,
          revision: currentTab.revision,
          baseRevision: currentTab.baseRevision,
        },
      ]);
    }
    void openFile(nextTarget.path, {
      hostId: nextTarget.hostId,
      mode: nextTarget.mode,
      line: nextTarget.line,
      revision: nextTarget.revision,
      baseRevision: nextTarget.baseRevision,
    });
  }, [forwardStack, getActiveCodeEditor, openFile]);

  // Go-to-Definition (F12 / Cmd+Click)
  const lspDocs = useRef(new Map<string, {
    request: LspDocumentSyncRequest; sent: string; timer?: number; queue: Promise<void>;
  }>());
  const lspQueues = useRef(new Map<string, Promise<void>>());
  const sendDocument = useCallback((doc: NonNullable<ReturnType<typeof lspDocs.current.get>>, action: LspDocumentSyncRequest["action"], text = doc.request.text) => {
    window.clearTimeout(doc.timer);
    doc.timer = undefined;
    doc.sent = text;
    doc.request = { ...doc.request, action, version: doc.request.version + 1, text };
    const payload = doc.request;
    const key = JSON.stringify([payload.hostId, payload.rootPath, payload.path]);
    const previous = lspQueues.current.get(key) ?? Promise.resolve();
    doc.queue = previous.then(() => window.moshi.invoke<void>(ch.lspDocumentSync, payload)).catch(() => {});
    lspQueues.current.set(key, doc.queue);
    const queued = doc.queue;
    void queued.then(() => { if (lspQueues.current.get(key) === queued) lspQueues.current.delete(key); });
    return doc.queue;
  }, []);
  const lspConfigKey = JSON.stringify([settings.lspCustomPaths, settings.lspCompileCommandsPath]);
  useEffect(() => {
    setRenameProposal(null);
    setDiagnostics({});
    setStatuses([]);
    if (!hostId || !workspacePath || !settings.lspEnabled) return;
    let cancelled = false;
    void window.moshi?.invoke<LspServerStatusEntry[]>(ch.lspStatus, {
      hostId, rootPath: normalizePath(workspacePath), customPaths: settings.lspCustomPaths, compileCommandsPath: settings.lspCompileCommandsPath,
    }).then(status => { if (!cancelled && status) setStatuses(status); }).catch(() => {});
    return () => {
      cancelled = true;
      for (const [key, doc] of lspDocs.current) {
        void sendDocument(doc, "close");
        const model = sourceModelsRef.current.get(key);
        if (model && !model.isDisposed()) applyDiagnostics(model, []);
      }
      lspDocs.current.clear();
    };
  }, [hostId, workspacePath, settings.lspEnabled, lspConfigKey, sendDocument]);
  useEffect(() => {
    if (!hostId || !workspacePath || !settings.lspEnabled) return;
    const opened = new Set<string>();
    for (const tab of fileTabs) {
      if (tab.hostId !== hostId || tab.revision || tab.isBinary || tab.isTooLarge || tab.isDeleted ||
          !(tab.sourceLoaded || tab.diffLoaded) || !isPathWithinWorkspaceRoot(tab.path, workspacePath)) continue;
      const key = getSourceModelKey(tab);
      if (opened.has(key)) continue;
      opened.add(key);
      const doc = lspDocs.current.get(key);
      if (!doc) {
        const request: LspDocumentSyncRequest = { hostId, rootPath: normalizePath(workspacePath), path: tab.path,
          languageId: tab.language, version: 0, action: "open", text: tab.content,
          customPaths: settings.lspCustomPaths, compileCommandsPath: settings.lspCompileCommandsPath };
        const entry = { request, sent: tab.content, queue: Promise.resolve() };
        lspDocs.current.set(key, entry);
        void sendDocument(entry, "open");
      } else if (doc.request.text !== tab.content) {
        doc.request = { ...doc.request, text: tab.content };
        window.clearTimeout(doc.timer);
        doc.timer = window.setTimeout(() => void sendDocument(doc, "change"), 180);
      }
    }
    for (const [key, doc] of lspDocs.current) if (!opened.has(key)) {
      void sendDocument(doc, "close");
      lspDocs.current.delete(key);
    }
  }, [fileTabs, hostId, workspacePath, settings.lspEnabled, lspConfigKey, sendDocument]);
  syncSaved.current = (key, content) => {
    const doc = lspDocs.current.get(key);
    if (doc) void sendDocument(doc, "save", content);
  };
  const lspRequest = useCallback(async (model: monaco.editor.ITextModel, pos?: monaco.IPosition) => {
    const meta = navigationModelsRef.current.get(model.uri.toString());
    if (!meta || !settingsRef.current.lspEnabled || meta.hostId !== hostIdRef.current) return null;
    const doc = lspDocs.current.get(getBufferKey(meta.hostId, meta.path));
    if (!doc || !workspacePathRef.current || doc.request.rootPath !== normalizePath(workspacePathRef.current)) return null;
    const text = bufferText(model);
    if (doc.sent !== text) await sendDocument(doc, "change", text);
    else await doc.queue;
    if (!settingsRef.current.lspEnabled || doc !== lspDocs.current.get(getBufferKey(meta.hostId, meta.path))) return null;
    const { hostId, path, rootPath, languageId, compileCommandsPath, customPaths } = doc.request;
    return { hostId, path, rootPath, languageId, compileCommandsPath, customPaths,
      line: pos?.lineNumber ?? 1, column: pos?.column ?? 1 };
  }, [sendDocument]);
  const lookupSymbol = useCallback(async (model: monaco.editor.ITextModel, position: monaco.Position, references: boolean,
    context: { hostId: string; rootPath: string; currentFilePath: string; symbol: string; importSpecifier?: string }) => {
    const started = performance.now();
    const req = await lspRequest(model, position);
    if (req) {
      const locations = await window.moshi.invoke<SurfaceSymbolLocation[]>(references ? ch.lspReferences : ch.lspDefinition, req).catch(() => []);
      if (locations?.length) return { locations, durationMs: Math.round(performance.now() - started), symbol: context.symbol };
    }
    return window.moshi.invoke<SurfaceSymbolDefResult>(references ? ch.symbolRefs : ch.symbolDefs, context);
  }, [lspRequest]);
  const triggerGoToDefinition = useCallback(
    async (editor: monaco.editor.ICodeEditor, position: monaco.Position) => {
      const currentTab = tabsRef.current.find(
        (item): item is OpenFileTab => item.kind === "file" && item.id === focusedTabId(),
      );
      const tabHostId = currentTab?.hostId ?? hostId;
      const rootPath = workspacePath || effectiveGitStatus?.repositoryPath;
      if (!tabHostId || !rootPath || !currentTab) return;
      const model = editor.getModel();
      if (!model) return;

      const { symbol, importSpecifier } = extractSymbolAndImport(model, position);
      if (!symbol && !importSpecifier) return;

      try {
        const result = await lookupSymbol(model, position, false, {
          hostId: tabHostId,
          rootPath: normalizePath(rootPath),
          symbol,
          currentFilePath: currentTab.path,
          importSpecifier,
        });

        if (navigationContextRef.current.hostId !== tabHostId || navigationContextRef.current.rootPath !== rootPath) return;
        let candidates = result.locations ?? [];
        const filtered = candidates.filter(
          (loc) =>
            !(normalizePath(loc.path) === normalizePath(currentTab.path) && loc.line === position.lineNumber),
        );
        if (filtered.length > 0) candidates = filtered;

        if (candidates.length === 0) {
          showToast(t.noDefFound(symbol || importSpecifier || ""), "warn");
          return;
        }
        if (candidates.length === 1) {
          navigateToLocation(
            { hostId: tabHostId, path: candidates[0].path, line: candidates[0].line, column: candidates[0].column, mode: "source" },
            true,
          );
          return;
        }
        const label = symbol || importSpecifier || "";
        setSymbolPicker({
          title: t.defPickerTitle(label, candidates.length),
          symbol: label,
          hostId: tabHostId,
          locations: candidates,
          durationMs: result.durationMs,
        });
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), "warn");
      }
    },
    [effectiveGitStatus?.repositoryPath, hostId, lookupSymbol, navigateToLocation, showToast, t, workspacePath],
  );

  // Find All References (`⌃G`)
  const triggerFindReferences = useCallback(async () => {
    const ed = commandEditor();
    const currentTab = tabsRef.current.find(
      (item): item is OpenFileTab => item.kind === "file" && item.id === focusedTabId(),
    );
    const tabHostId = currentTab?.hostId ?? hostId;
    const rootPath = workspacePath || effectiveGitStatus?.repositoryPath;
    if (!ed || !tabHostId || !rootPath || !currentTab) return;
    const model = ed.getModel();
    const pos = ed.getPosition();
    if (!model || !pos) return;
    const { symbol } = extractSymbolAndImport(model, pos);
    if (!symbol) return;

    try {
      const result = await lookupSymbol(model, pos, true, {
        hostId: tabHostId,
        rootPath: normalizePath(rootPath),
        symbol,
        currentFilePath: currentTab.path,
      });
      if (navigationContextRef.current.hostId !== tabHostId || navigationContextRef.current.rootPath !== rootPath) return;
      const locs = result.locations ?? [];
      if (locs.length === 0) {
        showToast(t.noRefsFound(symbol), "warn");
        return;
      }
      setSymbolPicker({
        title: t.refsPickerTitle(symbol, locs.length),
        symbol,
        hostId: tabHostId,
        locations: locs,
        durationMs: result.durationMs,
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "warn");
    }
  }, [effectiveGitStatus?.repositoryPath, commandEditor, focusedTabId, hostId, lookupSymbol, showToast, t, workspacePath]);

  // Diff Hunk Navigation (`⌥F5` / `⇧⌥F5`)
  const navigateDiffHunk = useCallback(
    (direction: "next" | "prev") => {
      const diffEd = diffEditorRef.current;
      if (!diffEd) return;
      const changes = diffEd.getLineChanges();
      if (!changes || changes.length === 0) {
        showToast(t.noHunks, "warn");
        return;
      }
      const modEd = diffEd.getModifiedEditor();
      const curLine = modEd.getPosition()?.lineNumber ?? 1;
      const targetLines = changes
        .map((c) => Math.max(1, c.modifiedStartLineNumber || c.originalStartLineNumber || 1))
        .sort((a, b) => a - b);

      let chosen: number;
      if (direction === "next") {
        chosen = targetLines.find((ln) => ln > curLine) ?? targetLines[0];
      } else {
        const before = targetLines.filter((ln) => ln < curLine);
        chosen = before.length > 0 ? before[before.length - 1] : targetLines[targetLines.length - 1];
      }

      modEd.revealLineInCenter(chosen);
      modEd.setPosition({ lineNumber: chosen, column: 1 });
      modEd.focus();
    },
    [showToast, t.noHunks],
  );

  // Close tab (safely keeps shared working-tree model alive if another tab uses the same path)
  const removeTab = useCallback((tabId: string) => {
    setInlineAi((prev) => (prev?.tabId === tabId ? null : prev));
    const closingTab = tabsRef.current.find((item) => item.id === tabId);
    if (isFileTab(closingTab)) retiredTabs.current.set(tabId, closingTab);
    const next = tabsRef.current.filter(item => item.id !== tabId);
    const idx = tabsRef.current.findIndex(item => item.id === tabId);
    const returnId = returnTabById.current.get(tabId);
    returnTabById.current.delete(tabId);
    const returnTab = next.find(tab => tab.id === returnId);
    setActiveTabId(active => active === tabId ? returnTab?.id ?? next[Math.min(idx, next.length - 1)]?.id ?? null : active);
    setActiveSecondaryTabId(active => active === tabId ? secondaryTabIds.find(id => id !== tabId) ?? null : active);
    setSecondaryTabIds(ids => ids.filter(id => id !== tabId));
    setTabs(prev => prev.filter(tab => tab.id !== tabId));
  }, [secondaryTabIds]);

  const isBufferDirty = useCallback((tab: OpenFileTab) => {
    if (tab.revision) return false;
    const key = getSourceModelKey(tab);
    const model = sourceModelsRef.current.get(key);
    return model && !model.isDisposed()
      ? bufferText(model) !== (lastSavedContentRef.current.get(key) ?? tab.savedContent)
      : tab.content !== (lastSavedContentRef.current.get(key) ?? tab.savedContent);
  }, []);

  const closingGroup = useRef<"primary" | "secondary">("primary");
  const closeGroupTab = useCallback((id: string, group: "primary" | "secondary") => {
    if (splitOpen && secondaryTabIds.includes(id) && !secondaryOnlyIds.includes(id)) {
      if (group === "secondary") {
        setSecondaryTabIds(ids => ids.filter(tabId => tabId !== id));
        setActiveSecondaryTabId(active => active === id ? secondaryTabIds.find(tabId => tabId !== id) ?? null : active);
      } else {
        setSecondaryOnlyIds(ids => [...ids, id]);
      }
      return;
    }
    setSecondaryOnlyIds(ids => ids.filter(tabId => tabId !== id));
    removeTab(id);
  }, [removeTab, secondaryOnlyIds, secondaryTabIds, splitOpen]);
  useEffect(() => {
    if ((activeTabId || primaryTabs.length) && !primaryTabs.some(tab => tab.id === activeTabId)) setActiveTabId(primaryTabs.at(-1)?.id ?? null);
  }, [primaryTabs, activeTabId]);
  useEffect(() => {
    if (!secondaryTabIds.includes(activeSecondaryTabId ?? "") && (activeSecondaryTabId || secondaryTabIds.length))
      setActiveSecondaryTabId(secondaryTabIds[0] ?? null);
  }, [activeSecondaryTabId, secondaryTabIds]);
  const requestClose = useCallback((ids: string[], group: "primary" | "secondary" = "primary") => {
    closingGroup.current = group;
    closingBuffers.current.clear();
    const dirty: string[] = [];
    for (const id of ids) {
      const tab = tabsRef.current.find(item => item.id === id);
      if (isFileTab(tab) && (tab.dirty || isBufferDirty(tab))) {
        dirty.push(id);
        const key = getSourceModelKey(tab);
        closingBuffers.current.add(key);
        window.clearTimeout(autoSaveTimersRef.current.get(key));
        autoSaveTimersRef.current.delete(key);
      } else closeGroupTab(id, group);
    }
    setClosingIds(dirty);
  }, [isBufferDirty, closeGroupTab]);

  const closeTab = useCallback((id: string, event?: React.MouseEvent) => {
    event?.stopPropagation();
    requestClose([id]);
  }, [requestClose]);

  async function confirmClose(save: boolean) {
    const tab = tabsRef.current.find(item => item.id === closingIds[0]);
    if (isFileTab(tab)) {
      if (save) {
        await saveFileByTabId(tab.id);
        if (isBufferDirty(tab)) return;
      } else {
        const key = getSourceModelKey(tab);
        window.clearTimeout(autoSaveTimersRef.current.get(key));
        autoSaveTimersRef.current.delete(key);
      }
      closeGroupTab(tab.id, closingGroup.current);
    }
    if (isFileTab(tab)) closingBuffers.current.delete(getSourceModelKey(tab));
    setClosingIds(ids => ids.slice(1));
  }

  // Toggle Split Editor (`◫`)
  const handleToggleSplit = useCallback(() => {
    if (!splitOpen && !activeSecondaryTabId) {
      focusSecondary(activeFileTab?.id ?? tabsRef.current.find(isFileTab)?.id ?? null);
    }
    setSplitOpen(!splitOpen);
  }, [activeFileTab, activeSecondaryTabId, focusSecondary, splitOpen]);

  const appendGitOutput = useCallback((cmd: string, ok: boolean, text: string) => {
    const now = new Date();
    const time = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}:${String(now.getSeconds()).padStart(2, "0")}`;
    setGitOutputLog((prev) => [
      ...prev.slice(-24),
      {
        id: Date.now() + Math.floor(Math.random() * 1000),
        time,
        cmd,
        ok,
        text: text.trim() || (ok ? "OK" : "Failed"),
      },
    ]);
  }, []);

  // Git Mutations (Stage, Unstage, Discard, Commit)
  const refreshOpenDisk = useRef<(path: string) => Promise<void>>(async () => {});
  const runGitMutation = useCallback(
    async (
      action: "stage" | "unstage" | "discard",
      relativePath?: string,
      repositoryPathOverride?: string,
    ) => {
      const repoPath = repositoryPathOverride ?? effectiveGitStatus?.repositoryPath;
      if (!hostId || !repoPath) return;
      const busyKey = `${action}:${relativePath ?? "*"}`;
      const cmdLabel =
        action === "stage"
          ? `git add ${relativePath ?? "-A"}`
          : action === "unstage"
            ? `git reset HEAD ${relativePath ?? ""}`.trim()
            : `git discard ${relativePath ?? ""}`.trim();
      setGitBusyKey(busyKey);
      try {
        const channel =
          action === "stage" ? ch.gitStage : action === "unstage" ? ch.gitUnstage : ch.gitDiscard;
        await window.moshi.invoke(channel, {
          hostId,
          repositoryPath: normalizePath(repoPath),
          relativePath,
        });
        setConfirmDiscardKey(null);
        appendGitOutput(cmdLabel, true, "Done");
        showToast(
          action === "stage" ? t.stagedOk : action === "unstage" ? t.unstagedOk : t.discardedOk,
          "ok",
        );
        await refreshGitStatus(true);
        if (action === "discard" && relativePath) {
          const abs = normalizePath(joinPosix(repoPath, relativePath));
          const targetBufferKey = getBufferKey(hostId, abs);
          const openedTabs = tabsRef.current.filter(
            (item): item is OpenFileTab =>
              item.kind === "file" &&
              !item.revision &&
              getBufferKey(item.hostId, item.path) === targetBufferKey,
          );
          await refreshOpenDisk.current(abs);
          for (const opened of openedTabs.filter(tab => tab.mode === "diff")) {
            void openFile(abs, {
              hostId,
              mode: opened.mode,
              repositoryPath: repoPath,
              relativePath,
              forceReloadDiff: true,
              activate: false,
            });
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        appendGitOutput(cmdLabel, false, msg);
        showToast(msg, "warn");
      } finally {
        setGitBusyKey(null);
      }
    },
    [appendGitOutput, effectiveGitStatus?.repositoryPath, hostId, openFile, refreshGitStatus, showToast, t],
  );

  const handleGitCommit = useCallback(async () => {
    const repoPath = effectiveGitStatus?.repositoryPath;
    const msg = commitMessage.trim();
    if (!hostId || !repoPath || !msg || committing) return;
    setCommitting(true);
    try {
      const res = await window.moshi.invoke<SurfaceGitCommitResult>(ch.gitCommit, {
        hostId,
        repositoryPath: normalizePath(repoPath),
        message: msg,
      });
      if (res.ok) {
        setCommitMessage("");
        appendGitOutput("git commit", true, res.output || t.committed);
        showToast(t.committed, "ok");
        await refreshGitStatus(true);
      } else {
        appendGitOutput("git commit", false, res.output || "Commit failed");
        showToast(res.output || "Commit failed", "warn");
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      appendGitOutput("git commit", false, errMsg);
      showToast(errMsg, "warn");
    } finally {
      setCommitting(false);
    }
  }, [appendGitOutput, commitMessage, committing, effectiveGitStatus?.repositoryPath, hostId, refreshGitStatus, showToast, t.committed]);

  // Extended Git Actions: Pull, Push, Fetch, Amend, Undo Last Commit, Stash Push/Pop
  const runGitAction = useCallback(
    async (
      kind: "pull" | "push" | "fetch" | "sync" | "amend" | "undo" | "stash-push" | "stash-pop",
    ) => {
      const repoPath = effectiveGitStatus?.repositoryPath;
      if (!hostId || !repoPath || gitBusyKey) return;
      setGitMenuOpen(false);
      setGitBusyKey(`action:${kind}`);
      const cmdMap: Record<typeof kind, string> = {
        pull: "git pull --ff-only",
        push: "git push",
        fetch: "git fetch --all --prune",
        sync: "git pull --ff-only && git push",
        amend: "git commit --amend",
        undo: "git reset --soft HEAD~1",
        "stash-push": "git stash push -u",
        "stash-pop": "git stash pop",
      };
      const cmdLabel = cmdMap[kind];
      try {
        let res: SurfaceGitActionResult;
        const normRepo = normalizePath(repoPath);
        if (kind === "sync") {
          res = await window.moshi.invoke<SurfaceGitActionResult>(ch.gitPull, { hostId, repositoryPath: normRepo });
          if (res.ok) {
            const push = await window.moshi.invoke<SurfaceGitActionResult>(ch.gitPush, { hostId, repositoryPath: normRepo });
            res = { ok: push.ok, output: [res.output, push.output].join("\n") };
          }
        } else if (kind === "pull") {
          res = await window.moshi.invoke<SurfaceGitActionResult>(ch.gitPull, {
            hostId,
            repositoryPath: normRepo,
          });
        } else if (kind === "push") {
          res = await window.moshi.invoke<SurfaceGitActionResult>(ch.gitPush, {
            hostId,
            repositoryPath: normRepo,
          });
        } else if (kind === "fetch") {
          res = await window.moshi.invoke<SurfaceGitActionResult>(ch.gitFetch, {
            hostId,
            repositoryPath: normRepo,
          });
        } else if (kind === "amend") {
          res = await window.moshi.invoke<SurfaceGitActionResult>(ch.gitCommitAmend, {
            hostId,
            repositoryPath: normRepo,
            message: commitMessage.trim(),
          });
          if (res.ok && commitMessage.trim()) setCommitMessage("");
        } else if (kind === "undo") {
          res = await window.moshi.invoke<SurfaceGitActionResult>(ch.gitUndoLastCommit, {
            hostId,
            repositoryPath: normRepo,
          });
        } else if (kind === "stash-push") {
          res = await window.moshi.invoke<SurfaceGitActionResult>(ch.gitStashPush, {
            hostId,
            repositoryPath: normRepo,
            message: commitMessage.trim() || undefined,
          });
        } else {
          res = await window.moshi.invoke<SurfaceGitActionResult>(ch.gitStashPop, {
            hostId,
            repositoryPath: normRepo,
          });
        }
        appendGitOutput(cmdLabel, res.ok, res.output || "OK");
        const firstLine = res.output?.split(/\r?\n/u).find((l) => l.trim())?.trim();
        showToast(firstLine ? `${cmdLabel.split(" ")[1]} · ${firstLine.slice(0, 48)}` : `${cmdLabel} ✓`, "ok");
        await refreshGitStatus(true);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        appendGitOutput(cmdLabel, false, errMsg);
        showToast(errMsg.split(/\r?\n/u)[0] || errMsg, "warn");
      } finally {
        setGitBusyKey(null);
      }
    },
    [appendGitOutput, commitMessage, effectiveGitStatus?.repositoryPath, gitBusyKey, hostId, refreshGitStatus, showToast],
  );

  const handleGitCheckout = useCallback(
    async (branch: string) => {
      const repoPath = effectiveGitStatus?.repositoryPath;
      const trimmed = branch.trim();
      if (!hostId || !repoPath || !trimmed || gitBusyKey) return;
      setGitBusyKey(`checkout:${trimmed}`);
      const cmdLabel = `git checkout ${trimmed}`;
      try {
        const res = await window.moshi.invoke<SurfaceGitActionResult>(ch.gitCheckout, {
          hostId,
          repositoryPath: normalizePath(repoPath),
          branch: trimmed,
        });
        appendGitOutput(cmdLabel, res.ok, res.output || `Switched to ${trimmed}`);
        showToast(`Checkout · ${trimmed}`, "ok");
        setGitInlinePanel(null);
        setGitBranchFilter("");
        await refreshGitStatus(true);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        appendGitOutput(cmdLabel, false, errMsg);
        showToast(errMsg.split(/\r?\n/u)[0] || errMsg, "warn");
      } finally {
        setGitBusyKey(null);
      }
    },
    [appendGitOutput, effectiveGitStatus?.repositoryPath, gitBusyKey, hostId, refreshGitStatus, showToast],
  );

  const handleGitCreateBranch = useCallback(async () => {
    const repoPath = effectiveGitStatus?.repositoryPath;
    const name = gitNewBranchName.trim();
    if (!hostId || !repoPath || !name || gitBusyKey) return;
    setGitBusyKey(`branch:${name}`);
    const cmdLabel = `git checkout -b ${name}`;
    try {
      const res = await window.moshi.invoke<SurfaceGitActionResult>(ch.gitCreateBranch, {
        hostId,
        repositoryPath: normalizePath(repoPath),
        name,
      });
      appendGitOutput(cmdLabel, res.ok, res.output || `Created ${name}`);
      showToast(`Branch · ${name}`, "ok");
      setGitNewBranchName("");
      setGitInlinePanel(null);
      await refreshGitStatus(true);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      appendGitOutput(cmdLabel, false, errMsg);
      showToast(errMsg.split(/\r?\n/u)[0] || errMsg, "warn");
    } finally {
      setGitBusyKey(null);
    }
  }, [appendGitOutput, effectiveGitStatus?.repositoryPath, gitBusyKey, gitNewBranchName, hostId, refreshGitStatus, showToast]);

  const handleGenerateCommitMessage = useCallback(async () => {
    const repoPath = effectiveGitStatus?.repositoryPath;
    if (!hostId || !repoPath || gitGeneratingMsg) return;
    const cur = settingsRef.current;
    const provider = cur.inlineAiProvider;
    setGitGeneratingMsg(true);
    try {
      const res = await window.moshi.invoke<{ message: string }>(ch.gitGenerateCommitMsg, {
        hostId,
        repositoryPath: normalizePath(repoPath),
        provider,
        model: cur.inlineAiModels[provider] || undefined,
        baseUrl: cur.inlineAiBaseUrls[provider] || undefined,
      });
      if (res?.message?.trim()) {
        setCommitMessage(res.message.trim());
        appendGitOutput(`ai commit-msg (${provider})`, true, res.message.trim());
        showToast(t.gitAiGenerated, "ok");
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      appendGitOutput(`ai commit-msg (${provider})`, false, errMsg);
      showToast(errMsg.split(/\r?\n/u)[0] || errMsg, "warn");
    } finally {
      setGitGeneratingMsg(false);
    }
  }, [appendGitOutput, effectiveGitStatus?.repositoryPath, gitGeneratingMsg, hostId, showToast, t.gitAiGenerated]);

  // Pinned sidebar views helpers
  const pinnedSidebarViewIds = useMemo<SidebarViewId[]>(() => {
    const valid = (settings.pinnedSidebarViews ?? []).filter((id): id is SidebarViewId =>
      SIDEBAR_VIEW_ID_SET.has(id),
    );
    return valid.length > 0 ? valid : ["files", "search", "git", "plugins"];
  }, [settings.pinnedSidebarViews]);

  const togglePinnedSidebarView = useCallback(
    (viewId: SidebarViewId) => {
      const current = pinnedSidebarViewIds;
      const isPinned = current.includes(viewId);
      if (isPinned) {
        if (current.length <= 1) {
          showToast(t.minOnePinned, "warn");
          return;
        }
        updateSettings({
          ...settingsRef.current,
          pinnedSidebarViews: current.filter((id) => id !== viewId),
        });
      } else {
        updateSettings({
          ...settingsRef.current,
          pinnedSidebarViews: [...current, viewId],
        });
      }
    },
    [pinnedSidebarViewIds, showToast, t.minOnePinned, updateSettings],
  );

  const activateSidebarView = useCallback(
    (viewId: SidebarViewId) => {
      setSidebarViewsMenuOpen(false);
      if (viewId === "git-graph") {
        openGitGraphTab();
        return;
      }
      setSidebarView(viewId);
      if (viewId === "search") {
        window.requestAnimationFrame(() => searchInputRef.current?.focus());
      } else if (viewId === "git") {
        void refreshGitStatus(false);
      }
    },
    [openGitGraphTab, refreshGitStatus],
  );

  // Send prompt to Agent session helper
  const dispatchToSession = useCallback(
    async (prompt: string, successMessage?: string, reviewReceiptId?: string) => {
      if (!onSendToSession) {
        showToast(t.noSession, "warn");
        return false;
      }
      try {
        if (reviewReceiptId) await onSendToSession(prompt, reviewReceiptId);
        else await onSendToSession(prompt);
        showToast(successMessage ?? t.sentToSession, "ok");
        return true;
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), "warn");
        return false;
      }
    },
    [onSendToSession, showToast, t.noSession, t.sentToSession],
  );

  // Agent Review > Find Issues handler
  const handleAgentReviewFindIssues = useCallback(async () => {
    if (gitChanges.length === 0) {
      showToast(t.findIssuesNoChanges, "warn");
      return;
    }
    const branch = effectiveGitStatus?.branch || "HEAD";
    const stagedLines = stagedChanges.map((c) => `  - [${c.indexStatus.trim() || "M"}] ${c.path}`);
    const unstagedLines = unstagedChanges.map((c) => {
      const code = c.indexStatus.trim() === "?" ? "?" : c.worktreeStatus.trim() || "M";
      return `  - [${code}] ${c.path}`;
    });
    const sections: string[] = [];
    if (stagedLines.length > 0) {
      sections.push(`Staged (${stagedLines.length}):\n${stagedLines.join("\n")}`);
    }
    if (unstagedLines.length > 0) {
      sections.push(`Unstaged (${unstagedLines.length}):\n${unstagedLines.join("\n")}`);
    }
    const prompt =
      language === "zh-CN"
        ? `请对照 HEAD/main 审查当前分支 \`${branch}\` 的以下变更，重点找出潜在 Bug、回归风险、边界条件遗漏、安全或性能问题，并按严重程度给出具体修改建议：\n\n${sections.join("\n\n")}`
        : `Please review the current working tree changes on branch \`${branch}\` against HEAD/main. Focus on potential bugs, regressions, edge cases, security/performance issues, and provide concrete fixes ordered by severity:\n\n${sections.join("\n\n")}`;
    await dispatchToSession(prompt, t.findIssuesSent);
  }, [
    dispatchToSession,
    effectiveGitStatus?.branch,
    gitChanges.length,
    language,
    showToast,
    stagedChanges,
    t.findIssuesNoChanges,
    t.findIssuesSent,
    unstagedChanges,
  ]);

  // Embedded Sidebar Search (`ch.searchRun`)
  const runSidebarSearch = useCallback(
    async (queryText: string, caseSensitive: boolean, regex: boolean) => {
      const rootPath = workspacePath || effectiveGitStatus?.repositoryPath;
      const generation = ++searchGeneration.current;
      const trimmed = queryText.trim();
      if (!trimmed || !hostId || !rootPath) {
        setSearchResult(null);
        setSearchError(null);
        setSearchLoading(false);
        return;
      }
      setSearchLoading(true);
      setSearchError(null);
      try {
        const res = await window.moshi.invoke<SurfaceSearchResult>(ch.searchRun, {
          hostId,
          rootPath: normalizePath(rootPath),
          query: trimmed,
          caseSensitive,
          regex, wholeWord, includeGlobs: splitGlobs(searchInclude), excludeGlobs: splitGlobs(searchExclude),
          maxResults: 250,
        });
        if (generation === searchGeneration.current) setSearchResult(res);
      } catch (err) {
        if (generation !== searchGeneration.current) return;
        setSearchError(err instanceof Error ? err.message : String(err));
        setSearchResult(null);
      } finally {
        if (generation === searchGeneration.current) setSearchLoading(false);
      }
    },
    [effectiveGitStatus?.repositoryPath, hostId, workspacePath, wholeWord, searchInclude, searchExclude],
  );

  useEffect(() => {
    if (!drawerOpen || sidebarView !== "search") return;
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      setSearchResult(null);
      setSearchError(null);
      return;
    }
    const timer = window.setTimeout(() => {
      void runSidebarSearch(searchQuery, searchCaseSensitive, searchRegex);
    }, 240);
    return () => { searchGeneration.current++; window.clearTimeout(timer); };
  }, [drawerOpen, runSidebarSearch, searchCaseSensitive, searchQuery, searchRegex, sidebarView]);

  const filteredSearchGroups = searchResult?.groups ?? [];
  const filteredSearchMatchCount = useMemo(
    () => filteredSearchGroups.reduce((acc, g) => acc + g.matches.length, 0),
    [filteredSearchGroups],
  );

  // Load current file history when Explorer > Timeline accordion is expanded
  const loadFileHistory = useCallback(async () => {
    const tab = tabsRef.current.find(
      (item): item is OpenFileTab => item.kind === "file" && item.id === activeTabIdRef.current,
    );
    const tabHostId = tab?.hostId ?? hostId;
    const repoPath = tab?.repositoryPath ?? effectiveGitStatus?.repositoryPath;
    if (!tabHostId || !tab || !repoPath) {
      setFileHistory([]);
      return;
    }
    const rel = tab.relativePath ?? getRelativePath(tab.path, repoPath);
    if (rel.startsWith("/")) {
      setFileHistory([]);
      return;
    }
    setFileHistoryLoading(true);
    try {
      const list = await window.moshi.invoke<SurfaceGitFileHistoryEntry[]>(ch.gitFileHistory, {
        hostId: tabHostId,
        repositoryPath: normalizePath(repoPath),
        relativePath: rel,
        limit: 30,
      });
      setFileHistory(list ?? []);
    } catch {
      setFileHistory([]);
    } finally {
      setFileHistoryLoading(false);
    }
  }, [effectiveGitStatus?.repositoryPath, hostId]);

  useEffect(() => {
    if (drawerOpen && sidebarView === "files" && timelineAccordionOpen) {
      void loadFileHistory();
    }
  }, [drawerOpen, sidebarView, timelineAccordionOpen, activeTabId, loadFileHistory]);

  // Load TODO scan when Plugins > TODO Tree is opened
  const loadTodos = useCallback(async () => {
    const rootPath = workspacePath || effectiveGitStatus?.repositoryPath;
    if (!hostId || !rootPath) return;
    setTodosLoading(true);
    try {
      const items = await window.moshi.invoke<SurfaceTodoItem[]>(ch.todoScan, {
        hostId,
        rootPath: normalizePath(rootPath),
        tags: settingsRef.current.todoTags,
        maxResults: 120,
      });
      setTodos(items ?? []);
    } catch {
      setTodos([]);
    } finally {
      setTodosLoading(false);
    }
  }, [effectiveGitStatus?.repositoryPath, hostId, workspacePath]);

  useEffect(() => {
    if (drawerOpen && sidebarView === "todo") {
      void loadTodos();
    }
  }, [drawerOpen, sidebarView, settings.todoTags, loadTodos]);

  // Active file Outline symbols
  const outlineSymbols = useMemo(() => {
    if (!activeFileTab || activeFileTab.loading || activeFileTab.isBinary || activeFileTab.isTooLarge) {
      return [];
    }
    return extractCodeOutline(activeFileTab.content, activeFileTab.language);
  }, [activeFileTab]);

  // Inline Blame fetcher (debounced 260ms on cursor line change)
  const triggerLineBlame = useCallback(
    (editor: monaco.editor.IStandaloneCodeEditor, lineNumber: number, tab: OpenFileTab) => {
      if (blameTimerRef.current) {
        window.clearTimeout(blameTimerRef.current);
        blameTimerRef.current = null;
      }
      blameDecorationsRef.current = editor.deltaDecorations(blameDecorationsRef.current, []);
      setCurrentBlame(null);

      const tabHostId = tab.hostId ?? hostId;
      if (
        !settingsRef.current.showInlineBlame ||
        tab.mode !== "source" ||
        tab.revision ||
        !tabHostId ||
        !tab.repositoryPath ||
        !tab.relativePath ||
        tab.relativePath.startsWith("/")
      ) {
        return;
      }

      blameTimerRef.current = window.setTimeout(() => {
        void (async () => {
          try {
            const res = await window.moshi.invoke<SurfaceGitBlameResult | null>(ch.gitBlame, {
              hostId: tabHostId,
              repositoryPath: normalizePath(tab.repositoryPath!),
              relativePath: tab.relativePath!,
              line: lineNumber,
            });
            if (!res || activeTabIdRef.current !== tab.id || !codeEditorRef.current) return;
            const curLine = codeEditorRef.current.getPosition()?.lineNumber;
            if (curLine !== lineNumber) return;
            const model = codeEditorRef.current.getModel();
            if (!model || lineNumber > model.getLineCount()) return;
            const maxCol = model.getLineMaxColumn(lineNumber);
            const relTime = res.uncommitted ? "" : formatRelativeTime(res.authorTime, language);
            const summaryText = res.uncommitted
              ? t.uncommitted
              : `${res.author}${relTime ? ` · ${relTime}` : ""}${res.summary ? ` · ${res.summary}` : ""}`;
            setCurrentBlame(res);
            blameDecorationsRef.current = codeEditorRef.current.deltaDecorations(
              blameDecorationsRef.current,
              [
                {
                  range: new monaco.Range(lineNumber, maxCol, lineNumber, maxCol),
                  options: {
                    after: {
                      content: `   • ${summaryText.slice(0, 92)}`,
                      inlineClassName: "moshi-git-blame-inline",
                    },
                  },
                },
              ],
            );
          } catch {
            // ignore blame errors
          }
        })();
      }, 260);
    },
    [hostId, language, t.uncommitted],
  );

  const inWorkspace = useCallback((tab: OpenFileTab) => !!workspacePath && tab.hostId === hostId &&
    !tab.revision && isPathWithinWorkspaceRoot(tab.path, workspacePath), [hostId, workspacePath]);
  const watchPaths = JSON.stringify([...new Set(fileTabs.filter(inWorkspace).map(tab => tab.path))].sort());
  useEffect(() => {
    if (!hostId || !workspacePath) return;
    const rootPath = normalizePath(workspacePath);
    void window.moshi?.invoke(ch.workspaceWatchStart, { hostId, rootPath, openFiles: JSON.parse(watchPaths) }).catch(() => {});
  }, [hostId, workspacePath, watchPaths]);
  useEffect(() => {
    if (!hostId || !workspacePath) return;
    const rootPath = normalizePath(workspacePath);
    return () => { void window.moshi?.invoke(ch.workspaceWatchStop, { hostId, rootPath }).catch(() => {}); };
  }, [hostId, workspacePath]);

  const setDiskConflict = useCallback((key: string, blocked: boolean) => {
    if (blocked) blockedSaves.current.add(key);
    else blockedSaves.current.delete(key);
    setDiskConflicts(prev => {
      if (Boolean(prev[key]) === blocked) return prev;
      const next = { ...prev };
      if (blocked) next[key] = true;
      else delete next[key];
      return next;
    });
    if (!blocked) setDiskComparison(prev => prev?.key === key ? null : prev);
  }, []);

  const reloadDisk = useCallback(async (path: string, intent: "watch" | "refresh" | "load" | "compare" = "refresh") => {
    const key = getBufferKey(hostId, path);
    const findTab = () => tabsRef.current.find((tab): tab is OpenFileTab => isFileTab(tab) && inWorkspace(tab) && tab.path === path);
    const initial = findTab();
    if (!initial || movingBuffers.current.has(key)) return;
    const request = Symbol();
    pendingDiskReads.current.set(key, request);
    const initialModel = sourceModelsRef.current.get(key);
    const originalValue = initialModel ? bufferText(initialModel) : initial.content;
    const currentWorkspaceMatches = () => hostId === hostIdRef.current && workspacePath === workspacePathRef.current;
    const current = () => pendingDiskReads.current.get(key) === request && currentWorkspaceMatches();
    try {
      await saveQueuesRef.current.get(key);
      const read = await window.moshi.invoke<RemoteFileContent>(ipcChannels.remoteFileRead, { hostId, path });
      const tab = findTab();
      if (!current() || !tab) return;
      const model = sourceModelsRef.current.get(key);
      const disk = read.content ?? "";
      const echo = recentWrites.current.get(key);
      if (intent === "watch" && echo && Date.now() - echo.at <= 1200 && read.kind === "text" &&
          disk === echo.content && disk === lastSavedContentRef.current.get(key)) return;
      if (intent === "compare") {
        if (read.kind !== "text") throw new Error("Cannot compare a non-text file");
        setDiskComparison({ key, text: disk });
        return;
      }
      const live = model ? bufferText(model) : tab.content;
      if ((intent !== "load" || originalValue !== live) && (tab.dirty || isBufferDirty(tab) || blockedSaves.current.has(key))) {
        if (disk !== (lastSavedContentRef.current.get(key) ?? tab.savedContent) || read.kind !== "text" || intent === "load") {
          setDiskConflict(key, true);
          if (read.kind === "text") {
            // Undo and Keep My Edits must compare against the latest disk version.
            lastSavedContentRef.current.set(key, disk);
            setTabs(prev => prev.map(item => isFileTab(item) && !item.revision && getSourceModelKey(item) === key
              ? { ...item, savedContent: disk, dirty: item.content !== disk } : item));
          }
        }
        return;
      }
      const editors = [codeEditorRef.current, diffEditorRef.current?.getModifiedEditor(), secondaryCodeEditorRef.current, secondaryDiffEditorRef.current?.getModifiedEditor()];
      const positions = editors.filter(ed => ed && ed.getModel() === model).map(ed => ({ ed: ed!, pos: ed!.getPosition(), scroll: ed!.getScrollTop() }));
      lastSavedContentRef.current.set(key, disk);
      if (model && !model.isDisposed() && bufferText(model) !== disk) {
        replaceBufferText(model, disk);
        positions.forEach(({ ed, pos, scroll }) => { if (pos) ed.setPosition(pos); ed.setScrollTop(scroll); });
      }
      setDiskConflict(key, false);
      setTabs(prev => prev.map(item => isFileTab(item) && !item.revision && getSourceModelKey(item) === key
        ? { ...item, content: disk, savedContent: disk, dirty: false, error: undefined, isDeleted: false,
            isBinary: read.kind === "binary", isTooLarge: read.kind === "too-large", sourceLoaded: true } : item));
      if (read.kind === "text") {
        const repoRootForReview = reviewRepoPathRef.current;
        if (repoRootForReview && hostId === reviewHostIdRef.current) {
          const relForReview = getRelativePath(path, repoRootForReview);
          if (relForReview && !relForReview.startsWith("/")) {
            scanChangedSentCommentsRef.current(relForReview, disk);
          }
        }
      }
    } catch (error) {
      if (!current()) return;
      const tab = findTab();
      if (tab && isBufferDirty(tab)) setDiskConflict(key, true);
      if (intent !== "watch") showToast(String(error), "warn");
    } finally {
      if (pendingDiskReads.current.get(key) === request) {
        pendingDiskReads.current.delete(key);
        const tab = findTab();
        if (currentWorkspaceMatches() && tab && settingsRef.current.autoSave && isBufferDirty(tab) && !blockedSaves.current.has(key)) {
          void saveFileByTabId(tab.id, true);
        }
      }
    }
  }, [hostId, workspacePath, inWorkspace, isBufferDirty, setDiskConflict, saveFileByTabId, showToast]);

  refreshOpenDisk.current = reloadDisk;

  useEffect(() => window.moshi?.onSurfaceWorkbench?.(event => {
    if (!workspacePath || !("rootPath" in event) || event.hostId !== hostId || normalizePath(event.rootPath) !== normalizePath(workspacePath)) return;
    if (event.type === "lsp-diagnostics" && settingsRef.current.lspEnabled) {
      const key = getBufferKey(hostId, event.path);
      setDiagnostics(prev => ({ ...prev, [key]: event.diagnostics }));
      const model = sourceModelsRef.current.get(key);
      if (model && !model.isDisposed()) applyDiagnostics(model, event.diagnostics);
    } else if (event.type === "lsp-status" && settingsRef.current.lspEnabled) {
      setStatuses(event.statuses);
    } else if (event.type === "workspace-fs-changed") {
      if (event.gitChanged) {
        void refreshGitStatus(false);
        setGitListVersion(v => v + 1);
        const active = tabsRef.current.find(tab => tab.id === activeTabIdRef.current);
        if (isFileTab(active) && inWorkspace(active)) {
          void refreshGitGutter(active);
          const ed = codeEditorRef.current;
          if (ed) triggerLineBlame(ed, ed.getPosition()?.lineNumber ?? 1, active);
        }
      }
      fileListCacheRef.current = null;
      const dirs = new Set<string>();
      if (event.gitChanged && !event.changedPaths.length) {
        for (const [dir, expanded] of Object.entries(expandedDirsRef.current)) if (expanded) dirs.add(dir);
      }
      for (const path of event.changedPaths) {
        for (let dir = path; isPathWithinWorkspaceRoot(dir, event.rootPath); dir = parentDirectory(dir)) {
          if (expandedDirsRef.current[dir]) dirs.add(dir);
          if (dir === normalizePath(event.rootPath)) break;
        }
        void reloadDisk(path, "watch");
      }
      for (const dir of dirs) void loadDirectory(dir, { silent: true });
    }
  }), [hostId, workspacePath, inWorkspace, loadDirectory, refreshGitGutter, refreshGitStatus, reloadDisk, triggerLineBlame]);

  // Compute Cursor-style floating selection pill coordinates directly near selected code line
  const computeSelectionPillPosition = useCallback(
    (editor: monaco.editor.IStandaloneCodeEditor, sel: monaco.Selection) => {
      const host = editorHostRef.current;
      if (!host) return null;
      const startPos = editor.getScrolledVisiblePosition(sel.getStartPosition());
      const endPos = editor.getScrolledVisiblePosition(sel.getEndPosition());
      if (!startPos && !endPos) return null;

      // Offset if inside a split diff modified editor
      let offsetLeft = 0;
      let offsetTop = 0;
      const edDom = editor.getDomNode();
      if (edDom && host) {
        const hostRect = host.getBoundingClientRect();
        const edRect = edDom.getBoundingClientRect();
        offsetLeft = edRect.left - hostRect.left;
        offsetTop = edRect.top - hostRect.top;
      }

      const hostW = host.clientWidth || 500;
      const hostH = host.clientHeight || 400;
      const pillW = 228;
      const pillH = 28;

      const anchor = startPos ?? endPos!;
      let rawTop = offsetTop + anchor.top - pillH - 6;
      if (rawTop < 6 && endPos) {
        rawTop = offsetTop + endPos.top + endPos.height + 6;
      }
      const clampedTop = Math.max(6, Math.min(rawTop, Math.max(6, hostH - pillH - 8)));
      const rawLeft = offsetLeft + anchor.left;
      const clampedLeft = Math.max(12, Math.min(rawLeft, Math.max(12, hostW - pillW - 12)));
      return { top: Math.round(clampedTop), left: Math.round(clampedLeft) };
    },
    [],
  );

  // Mount & synchronize primary Monaco Editor / DiffEditor
  const activeRichViewerKind = activeFileTab ? classifyRichViewerKind(activeFileTab.path) : null;
  const activeRichViewerActive = Boolean(
    activeFileTab &&
      activeRichViewerKind &&
      !rawSourceTabIds[activeFileTab.id] &&
      !activeFileTab.loading &&
      !activeFileTab.error &&
      !activeFileTab.isTooLarge &&
      (activeRichViewerKind === "image" || activeRichViewerKind === "pdf" || activeFileTab.mode === "source"),
  );
  const toggleActiveRawSource = useCallback(() => {
    if (!activeFileTab) return;
    const id = activeFileTab.id;
    setRawSourceTabIds((prev) => ({ ...prev, [id]: !prev[id] }));
  }, [activeFileTab]);

  const handleRichViewerDirtyChange = useCallback(
    (tab: OpenFileTab, dirty: boolean, nextText: string) => {
      const bufferKey = getBufferKey(tab.hostId ?? hostIdRef.current, tab.path);
      const model = sourceModelsRef.current.get(bufferKey);
      if (model && !model.isDisposed() && bufferText(model) !== nextText) {
        replaceBufferText(model, nextText);
      }
      setTabs((prev) =>
        prev.map((item) =>
          item.kind === "file" &&
          !item.revision &&
          getBufferKey(item.hostId ?? hostIdRef.current, item.path) === bufferKey
            ? { ...item, content: nextText, dirty }
            : item,
        ),
      );
    },
    [],
  );

  const handleRichViewerSaveText = useCallback(
    async (tab: OpenFileTab, nextText: string) => {
      const targetHostId = tab.hostId ?? hostIdRef.current;
      if (!targetHostId || tab.revision) return;
      const bufferKey = getBufferKey(targetHostId, tab.path);
      setSavingTabId(tab.id);
      try {
        recentWrites.current.set(bufferKey, { at: Date.now(), content: nextText });
        await window.moshi.invoke<SurfaceFileWriteResult>(ch.fileWrite, {
          hostId: targetHostId,
          path: tab.path,
          content: nextText,
        });
        recentWrites.current.set(bufferKey, { at: Date.now(), content: nextText });
        lastSavedContentRef.current.set(bufferKey, nextText);
        syncSaved.current(bufferKey, nextText);
        const model = sourceModelsRef.current.get(bufferKey);
        if (model && !model.isDisposed() && bufferText(model) !== nextText) {
          replaceBufferText(model, nextText);
        }
        setTabs((prev) =>
          prev.map((item) =>
            item.kind === "file" &&
            !item.revision &&
            getBufferKey(item.hostId ?? hostIdRef.current, item.path) === bufferKey
              ? { ...item, content: nextText, savedContent: nextText, dirty: false }
              : item,
          ),
        );
        showToast(`${t.saved} · ${tab.name}`, "ok");
        if (targetHostId === hostIdRef.current) {
          void refreshGitStatus(true);
        }
      } catch (err) {
        recentWrites.current.delete(bufferKey);
        showToast(`${t.saveFailed}: ${err instanceof Error ? err.message : String(err)}`, "warn");
        throw err;
      } finally {
        setSavingTabId((cur) => (cur === tab.id ? null : cur));
      }
    },
    [refreshGitStatus, showToast, t.saveFailed, t.saved],
  );

  const activeTabReady = Boolean(
    activeFileTab &&
      !activeRichViewerActive &&
      !activeFileTab.loading &&
      !activeFileTab.error &&
      !activeFileTab.isBinary &&
      !activeFileTab.isTooLarge,
  );
  const activeTabPath = activeFileTab?.path ?? null;
  const activeTabHostId = activeFileTab?.hostId;
  const activeTabMode = activeFileTab?.mode ?? "source";
  const activeTabLanguage = activeFileTab?.language ?? "plaintext";
  const activeTabOriginal = activeFileTab?.originalContent ?? "";
  const activeTabContent = activeFileTab?.content ?? "";
  const activeTabRevision = activeFileTab?.revision;
  const activeTabBaseRevision = activeFileTab?.baseRevision;
  const activeDeleted = Boolean(activeFileTab?.isDeleted);

  useEffect(() => {
    const container = editorHostRef.current;
    if (!container || !activeTabReady || !activeTabPath || !activeTabId || !activeFileTab) {
      if (diffEditorRef.current) {
        diffEditorRef.current.setModel(null);
        diffEditorRef.current.dispose();
        diffEditorRef.current = null;
      }
      if (codeEditorRef.current) {
        codeEditorRef.current.setModel(null);
        codeEditorRef.current.dispose();
        codeEditorRef.current = null;
      }
      return;
    }

    ensureMonacoSetup();
    const disposables: monaco.IDisposable[] = [];
    const theme = colorScheme === "dark" ? MOSHI_DARK_THEME : MOSHI_LIGHT_THEME;
    const curSettings = settingsRef.current;
    const isReadOnly = Boolean(activeTabRevision) || activeDeleted;
    const modelKey = getSourceModelKey(activeFileTab);


    const attachCommonListeners = (
      ed: monaco.editor.IStandaloneCodeEditor,
      model: monaco.editor.ITextModel,
      isSource: boolean,
    ) => {
      const storeView = () => {
        const position = ed.getPosition();
        if (!position) return;
        views.current.set(activeTabId, { lineNumber: position.lineNumber, column: position.column, scrollTop: ed.getScrollTop(), scrollLeft: ed.getScrollLeft() });
        window.clearTimeout(persistTimer.current);
        persistTimer.current = window.setTimeout(() => persistView.current(), 180);
      };
      const prior = views.current.get(activeTabId);
      if (prior) { ed.setPosition(prior); ed.setScrollTop(prior.scrollTop); if (prior.scrollLeft) ed.setScrollLeft(prior.scrollLeft); }
      disposables.push(ed.onDidChangeCursorPosition(storeView), ed.onDidScrollChange(storeView));
      let lastBlameLine = -1;
      disposables.push(
        ed.onDidChangeCursorPosition((ev) => {
          setCursorPos({ line: ev.position.lineNumber, col: ev.position.column });
          if (isSource && ev.position.lineNumber !== lastBlameLine) {
            lastBlameLine = ev.position.lineNumber;
            triggerLineBlame(ed, ev.position.lineNumber, activeFileTab);
          }
        }),
      );

      const syncSelectionState = () => {
        const sel = ed.getSelection();
        if (!sel || sel.isEmpty()) {
          setSelection(null);
          setSelectionPillPos(null);
          return;
        }
        const selectedText = model.getValueInRange(sel);
        if (!selectedText.trim()) {
          setSelection(null);
          setSelectionPillPos(null);
          return;
        }
        setSelection({
          path: activeTabPath,
          relativePath: getRelativePath(activeTabPath, workspacePath),
          language: activeTabLanguage,
          startLine: sel.startLineNumber,
          endLine:
            sel.endColumn === 1 && sel.endLineNumber > sel.startLineNumber
              ? sel.endLineNumber - 1
              : sel.endLineNumber,
          text: selectedText,
        });
        setSelectionPillPos(computeSelectionPillPosition(ed, sel));
      };

      disposables.push(ed.onDidChangeCursorSelection(syncSelectionState));
      disposables.push(
        ed.onDidScrollChange(() => {
          const sel = ed.getSelection();
          if (sel && !sel.isEmpty()) {
            setSelectionPillPos(computeSelectionPillPosition(ed, sel));
          }
        }),
      );
      disposables.push(
        ed.onDidLayoutChange(() => {
          const sel = ed.getSelection();
          if (sel && !sel.isEmpty()) {
            setSelectionPillPos(computeSelectionPillPosition(ed, sel));
          }
        }),
      );

      const ctrl = monaco.KeyMod.CtrlCmd;
      const shift = monaco.KeyMod.Shift;
      const alt = monaco.KeyMod.Alt;
      const macCtrl = monaco.KeyMod.WinCtrl;
      const zh = language === "zh-CN";
      const actions = [
        ["definition", zh ? "转到定义" : "Go to Definition", monaco.KeyCode.F12, "navigation", 1],
        ["peekReferences", zh ? "转到引用" : "Go to References", macCtrl | monaco.KeyCode.KeyG, "navigation", 2],
        ["references", zh ? "查找所有引用" : "Find All References", alt | shift | monaco.KeyCode.F12, "navigation", 3],
        ["agent", "Add to Agent", ctrl | monaco.KeyCode.KeyL, "1_agent", 1],
        ["chat", "Chat", ctrl | monaco.KeyCode.KeyK, "1_agent", 2],
        ["header", zh ? "切换标头/源" : "Switch Header/Source", alt | monaco.KeyCode.KeyO, "2_symbols", 1],
        ["symbols", zh ? "转到编辑器中的符号…" : "Go to Symbol in Editor…", ctrl | shift | monaco.KeyCode.KeyO, "2_symbols", 2],
        ["workspace", zh ? "转到工作区中的符号…" : "Go to Symbol in Workspace…", ctrl | monaco.KeyCode.KeyT, "2_symbols", 3],
        ["history", "Git: View File History", alt | monaco.KeyCode.KeyH, "3_git", 1],
      ] as const;
      const cpp = ed.createContextKey("moshiHeaderSource", /\.(?:c|cpp|cc|cxx|cu|m|mm|h|hpp|hh|hxx|cuh)$/iu.test(activeTabPath));
      disposables.push({ dispose: () => cpp.reset() });
      for (const [id, label, key, group, order] of actions) disposables.push(ed.addAction({
        id: `moshi.${id}`, label, keybindings: [key], contextMenuGroupId: group, contextMenuOrder: order,
        ...(id === "header" ? { precondition: "moshiHeaderSource" } : {}),
        run: () => navigationActionsRef.current[id]?.(),
      }));
      disposables.push(
        ed.addAction({
          id: "moshi.addReviewComment",
          label: zh ? "添加审查批注" : "Add Review Comment",
          contextMenuGroupId: "1_agent",
          contextMenuOrder: 0,
          run: () => navigationActionsRef.current.addReviewComment?.(),
        }),
      );

    };

    const sourceModel = getOrCreateSourceModel(modelKey, activeTabContent, activeTabLanguage);
    if (!activeTabRevision && (activeTabHostId ?? hostIdRef.current)) navigationModelsRef.current.set(sourceModel.uri.toString(), { hostId: (activeTabHostId ?? hostIdRef.current)!, path: activeTabPath });

    if (activeTabMode === "source") {
      if (diffEditorRef.current) {
        diffEditorRef.current.setModel(null);
        diffEditorRef.current.dispose();
        diffEditorRef.current = null;
      }

      let editor = codeEditorRef.current;
      if (!editor) {
        editor = monaco.editor.create(container, {
          model: sourceModel,
          theme,
          automaticLayout: true,
          minimap: { enabled: false },
          fontSize: curSettings.fontSize,
          lineHeight: Math.round(curSettings.fontSize * 1.54),
          fontFamily: MONACO_FONT_FAMILY,
          scrollBeyondLastLine: false,
          smoothScrolling: true,
          renderLineHighlight: "line",
          renderWhitespace: curSettings.renderWhitespace,
          padding: { top: 8, bottom: 28 },
          cursorBlinking: "smooth",
          bracketPairColorization: { enabled: true },
          tabSize: curSettings.tabSize,
          wordWrap: "off",
          glyphMargin: false,
          lineDecorationsWidth: 10,
        });
        codeEditorRef.current = editor;
      } else if (editor.getModel() !== sourceModel) {
        editor.setModel(sourceModel);
      }
      editor.updateOptions({ readOnly: isReadOnly });
      attachCommonListeners(editor, sourceModel, true);
      void refreshGitGutter(activeFileTab);
      const curPos = editor.getPosition();
      if (curPos) triggerLineBlame(editor, curPos.lineNumber, activeFileTab);
    } else {
      if (codeEditorRef.current) {
        codeEditorRef.current.setModel(null);
        codeEditorRef.current.dispose();
        codeEditorRef.current = null;
      }

      const originalModel = getOrCreateOriginalModel(activeTabId, activeTabOriginal, activeTabLanguage);
      let diffEd = diffEditorRef.current;
      if (!diffEd) {
        diffEd = monaco.editor.createDiffEditor(container, {
          theme,
          automaticLayout: true,
          renderSideBySide: diffLayout === "split",
          readOnly: isReadOnly,
          originalEditable: false,
          enableSplitViewResizing: true,
          hideUnchangedRegions: { enabled: curSettings.diffHideUnchanged },
          ignoreTrimWhitespace: curSettings.diffIgnoreTrimWhitespace,
          minimap: { enabled: false },
          fontSize: curSettings.fontSize,
          lineHeight: Math.round(curSettings.fontSize * 1.54),
          fontFamily: MONACO_FONT_FAMILY,
          scrollBeyondLastLine: false,
          smoothScrolling: true,
          renderLineHighlight: "line",
          renderWhitespace: curSettings.renderWhitespace,
          padding: { top: 8, bottom: 28 },
        });
        diffEditorRef.current = diffEd;
      } else {
        diffEd.updateOptions({
          readOnly: isReadOnly,
          hideUnchangedRegions: { enabled: curSettings.diffHideUnchanged },
          ignoreTrimWhitespace: curSettings.diffIgnoreTrimWhitespace,
        });
      }
      diffEd.setModel({ original: originalModel, modified: sourceModel });
      const enableReviewGutter = true;
      const diffModEditor = diffEd.getModifiedEditor();
      const diffOrigEditor = diffEd.getOriginalEditor();
      diffModEditor.updateOptions({ glyphMargin: enableReviewGutter });
      diffOrigEditor.updateOptions({ glyphMargin: enableReviewGutter });
      attachCommonListeners(diffModEditor, sourceModel, false);

      if (enableReviewGutter) {
        const attachDiffGutterReview = (
          ed: monaco.editor.IStandaloneCodeEditor,
          side: ReviewCommentSide,
          hoverDecosRef: React.MutableRefObject<string[]>,
        ) => {
          let hoveredLine = -1;
          const setHoverLine = (line: number) => {
            if (line === hoveredLine) return;
            hoveredLine = line;
            if (line < 1 || !ed.getModel()) {
              hoverDecosRef.current = ed.deltaDecorations(hoverDecosRef.current, []);
              return;
            }
            hoverDecosRef.current = ed.deltaDecorations(hoverDecosRef.current, [
              {
                range: new monaco.Range(line, 1, line, 1),
                options: {
                  glyphMarginClassName: "monaco-code__diff-add-glyph",
                  glyphMarginHoverMessage: {
                    value: language === "zh-CN" ? "点击添加审查批注" : "Click to add review comment",
                  },
                },
              },
            ]);
          };

          disposables.push(
            ed.onMouseMove((ev) => {
              const tType = ev.target.type;
              const line = ev.target.position?.lineNumber ?? -1;
              if (
                line >= 1 &&
                (tType === monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN ||
                  tType === monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS ||
                  tType === monaco.editor.MouseTargetType.GUTTER_LINE_DECORATIONS ||
                  tType === monaco.editor.MouseTargetType.CONTENT_TEXT ||
                  tType === monaco.editor.MouseTargetType.CONTENT_EMPTY)
              ) {
                setHoverLine(line);
              } else {
                setHoverLine(-1);
              }
            }),
            ed.onMouseLeave(() => setHoverLine(-1)),
            ed.onMouseDown((ev) => {
              if (
                ev.target.type === monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN &&
                ev.target.position?.lineNumber
              ) {
                const clickedLine = ev.target.position.lineNumber;
                const sel = ed.getSelection();
                let startLine = clickedLine;
                let endLine = clickedLine;
                if (sel && !sel.isEmpty()) {
                  const selEnd =
                    sel.endColumn === 1 && sel.endLineNumber > sel.startLineNumber
                      ? sel.endLineNumber - 1
                      : sel.endLineNumber;
                  if (clickedLine >= sel.startLineNumber && clickedLine <= selEnd) {
                    startLine = sel.startLineNumber;
                    endLine = selEnd;
                  }
                }
                openDiffReviewComposerRef.current(side, startLine, endLine);
              }
            }),
            {
              dispose: () => {
                if (ed.getModel()) {
                  hoverDecosRef.current = ed.deltaDecorations(hoverDecosRef.current, []);
                }
              },
            },
          );
        };

        attachDiffGutterReview(diffModEditor, "modified", diffModHoverDecosRef);
        attachDiffGutterReview(diffOrigEditor, "original", diffOrigHoverDecosRef);
      }
    }

    if (pendingRevealRef.current && pendingRevealRef.current.tabId === activeTabId) {
      const target = pendingRevealRef.current;
      pendingRevealRef.current = null;
      window.requestAnimationFrame(() => revealLineInEditor(target.line, target.column));
    }

    return () => {
      for (const d of disposables) d.dispose();
    };
    // Intentionally excludes activeTabContent to avoid re-binding on every keystroke
  }, [
    activeTabId,
    activeTabHostId,
    activeTabPath,
    activeTabMode,
    activeTabReady,
    activeTabLanguage,
    activeTabOriginal,
    activeTabRevision,
    activeTabBaseRevision,
    activeDeleted,
    colorScheme,
    computeSelectionPillPosition,
    getOrCreateOriginalModel,
    getOrCreateSourceModel,
    refreshGitGutter,
    revealLineInEditor,
    saveFileByTabId,
    triggerGoToDefinition,
    triggerLineBlame,
    workspacePath,
  ]);

  // Both groups edit the same host-bound working model with independent cursors.
  const secondaryReady = Boolean(splitOpen && secondaryTab && !secondaryTab.loading && !secondaryTab.error &&
    !secondaryTab.isBinary && !secondaryTab.isTooLarge);
  const secondaryOriginal = secondaryTab?.originalContent;
  useEffect(() => {
    const container = secondaryEditorHostRef.current;
    if (!secondaryReady || !container || !secondaryTab) return;
    const tab = secondaryTab;
    const model = getOrCreateSourceModel(getSourceModelKey(tab), tab.content, tab.language);
    if (tab.hostId && !tab.revision) navigationModelsRef.current.set(model.uri.toString(), { hostId: tab.hostId, path: tab.path });
    const options = {
      automaticLayout: true, readOnly: !!tab.revision || !!tab.isDeleted, minimap: { enabled: false },
      fontSize: settingsRef.current.fontSize, fontFamily: MONACO_FONT_FAMILY, scrollBeyondLastLine: false,
    };
    const diff = tab.mode === "diff" ? monaco.editor.createDiffEditor(container, { ...options, renderSideBySide: false }) : null;
    const ed = diff?.getModifiedEditor() ?? monaco.editor.create(container, { ...options, model });
    if (diff) diff.setModel({ original: getOrCreateOriginalModel(tab.id, tab.originalContent, tab.language), modified: model });
    secondaryDiffEditorRef.current = diff;
    secondaryCodeEditorRef.current = diff ? null : ed;
    const view = views.current.get("secondary:" + tab.id) ?? views.current.get(tab.id);
    if (view) { ed.setPosition(view); ed.setScrollTop(view.scrollTop); if (view.scrollLeft) ed.setScrollLeft(view.scrollLeft); }
    const pending = pendingSecondaryReveal.current;
    if (pending?.id === tab.id) {
      ed.setPosition({ lineNumber: pending.line, column: pending.column }); ed.revealLineInCenter(pending.line);
      pendingSecondaryReveal.current = null;
    }
    return () => {
      const pos = ed.getPosition();
      if (pos) views.current.set("secondary:" + tab.id, { lineNumber: pos.lineNumber, column: pos.column, scrollTop: ed.getScrollTop(), scrollLeft: ed.getScrollLeft() });
      const editor = diff ?? ed;
      editor.setModel(null);
      editor.dispose();
      secondaryDiffEditorRef.current = null;
      secondaryCodeEditorRef.current = null;
    };
    // The shared model delivers edits without rebuilding the secondary editor.
  }, [secondaryReady, activeSecondaryTabId, secondaryOriginal, secondaryTab?.isDeleted, getOrCreateOriginalModel, getOrCreateSourceModel]);

  // Ack only committed tabs and live buffers. Loading the document or merely
  // parsing the payload does not mean it is safe to release the source window.
  useEffect(() => {
    if (!transfer || !onTransferResult || acknowledgedTransfer.current === transfer.id || !restoredWorkspaceKey) return;
    const finish = (restored: boolean) => {
      acknowledgedTransfer.current = transfer.id;
      onTransferResult({ id: transfer.id, restored });
    };
    const byId = new Map(tabs.map(tab => [tab.id, tab]));
    for (const spec of transfer.tabs) {
      const tab = byId.get(spec.id);
      if (!tab) return finish(false);
      if (isFileTab(tab) && spec.loaded) {
        if (tab.loading) return;
        if (tab.error) return finish(false);
      }
    }
    for (const draft of transfer.drafts) {
      const key = getBufferKey(draft.hostId ?? hostId, draft.path);
      const tab = fileTabs.find(item => getSourceModelKey(item) === key && item.dirty);
      if (tab?.loading) return;
      if (!tab || tab.error || tab.savedContent !== draft.savedContent || tab.content !== draft.content) return finish(false);
      // Before commit the hidden-model cache could evict an inactive draft.
      // The committed tabs now protect all their models.
      const model = getOrCreateSourceModel(key, draft.content, tab.language);
      if (bufferText(model) !== draft.content) return finish(false);
      lastSavedContentRef.current.set(key, draft.savedContent);
    }
    finish(true);
  }, [transfer, onTransferResult, restoredWorkspaceKey, hostId, tabs, fileTabs, getOrCreateSourceModel]);

  // Live-apply CodeEditorSettings to Monaco without recreating editors
  useEffect(() => {
    const lineHeight = Math.round(settings.fontSize * 1.54);
    const secondary = secondaryCodeEditorRef.current ?? secondaryDiffEditorRef.current?.getModifiedEditor();
    secondary?.updateOptions({ fontSize: settings.fontSize, lineHeight, renderWhitespace: settings.renderWhitespace });
    secondary?.getModel()?.updateOptions({ tabSize: settings.tabSize });
    secondaryDiffEditorRef.current?.updateOptions({ hideUnchangedRegions: { enabled: settings.diffHideUnchanged }, ignoreTrimWhitespace: settings.diffIgnoreTrimWhitespace });
    if (codeEditorRef.current) {
      codeEditorRef.current.updateOptions({
        fontSize: settings.fontSize,
        lineHeight,
        tabSize: settings.tabSize,
        renderWhitespace: settings.renderWhitespace,
      });
      codeEditorRef.current.getModel()?.updateOptions({ tabSize: settings.tabSize });
      if (!settings.showGitGutter) {
        gutterDecorationsRef.current = codeEditorRef.current.deltaDecorations(
          gutterDecorationsRef.current,
          [],
        );
      } else if (activeFileTab) {
        void refreshGitGutter(activeFileTab);
      }
      if (!settings.showInlineBlame) {
        blameDecorationsRef.current = codeEditorRef.current.deltaDecorations(
          blameDecorationsRef.current,
          [],
        );
        setCurrentBlame(null);
      }
    }
    if (diffEditorRef.current) {
      diffEditorRef.current.updateOptions({
        fontSize: settings.fontSize,
        lineHeight,
        renderWhitespace: settings.renderWhitespace,
        hideUnchangedRegions: { enabled: settings.diffHideUnchanged },
        ignoreTrimWhitespace: settings.diffIgnoreTrimWhitespace,
      });
      diffEditorRef.current.getModifiedEditor().updateOptions({
        fontSize: settings.fontSize,
        lineHeight,
        tabSize: settings.tabSize,
        renderWhitespace: settings.renderWhitespace,
      });
      diffEditorRef.current.getModifiedEditor().getModel()?.updateOptions({ tabSize: settings.tabSize });
    }
  }, [
    activeTabId,
    activeTabReady,
    refreshGitGutter,
    settings.diffHideUnchanged,
    settings.diffIgnoreTrimWhitespace,
    settings.fontSize,
    settings.renderWhitespace,
    settings.showGitGutter,
    settings.showInlineBlame,
    settings.tabSize,
  ]);

  // Live diff layout update
  useEffect(() => {
    if (diffEditorRef.current) {
      diffEditorRef.current.updateOptions({ renderSideBySide: diffLayout === "split" });
    }
  }, [diffLayout]);

  // Inline Review Comments store, decorations, composer viewZone, and batch fill
  const reviewHostId = activeFileTab?.hostId ?? hostId ?? "local";
  const reviewHostIdRef = useRef<string>(reviewHostId);
  reviewHostIdRef.current = reviewHostId;
  const reviewRepoPath = activeFileTab?.repositoryPath ?? effectiveGitStatus?.repositoryPath ?? workspacePath;
  const popoutLogTarget = popoutGitLabLogTarget(gitLabPopout?.source, reviewHostId, reviewRepoPath, effectiveGitStatus);
  const gitLabFill = gitLabPopout
    ? popoutLogTarget ? (prompt: string) => gitLabPopout.fill(prompt, popoutLogTarget) : undefined
    : onSendToSession;
  const reviewRepoPathRef = useRef<string | undefined>(reviewRepoPath);
  reviewRepoPathRef.current = reviewRepoPath;
  const reviewComments = useMemo(() => loadedReviewComments.filter(comment => comment.hostId === reviewHostId &&
    reviewRepoPath && normalizePath(comment.repositoryPath) === normalizePath(reviewRepoPath)),
  [loadedReviewComments, reviewHostId, reviewRepoPath]);
  reviewCommentsRef.current = reviewComments;

  useEffect(() => {
    if (!reviewRepoPath) {
      setReviewComments([]);
      setChangedSentIds([]);
      return;
    }
    setReviewComments(loadReviewComments(reviewHostId, reviewRepoPath));
    setChangedSentIds([]);
    return subscribeReviewComments(reviewHostId, reviewRepoPath, (next) => {
      if (reviewHostIdRef.current === reviewHostId && reviewRepoPathRef.current === reviewRepoPath) {
        setReviewComments(next);
      }
    });
  }, [reviewHostId, reviewRepoPath]);

  useEffect(() => {
    const sentIdSet = new Set(
      reviewComments.filter((item) => (item.status === "filled" || item.status === "submitted")).map((item) => item.id),
    );
    setChangedSentIds((prev) => {
      const filtered = prev.filter((id) => sentIdSet.has(id));
      return filtered.length === prev.length ? prev : filtered;
    });
  }, [reviewComments]);

  const scanChangedSentComments = useCallback((relPath: string, currentText: string) => {
    const normRel = normalizeRelativeReviewPath(relPath);
    if (!normRel) return;
    const all = reviewCommentsRef.current;
    const fileSentIds = new Set(
      all
        .filter((c) => (c.status === "filled" || c.status === "submitted") && normalizeRelativeReviewPath(c.relativePath) === normRel)
        .map((c) => c.id),
    );
    if (fileSentIds.size === 0) return;
    const changed = detectChangedReviewComments(all, normRel, currentText);
    const changedSet = new Set(changed.map((c) => c.id));
    setChangedSentIds((prev) => {
      const kept = prev.filter((id) => !fileSentIds.has(id));
      const next = [...kept, ...changedSet];
      if (next.length === prev.length && next.every((id, idx) => id === prev[idx])) {
        return prev;
      }
      return next;
    });
  }, []);

  const scanChangedSentCommentsRef = useRef(scanChangedSentComments);
  scanChangedSentCommentsRef.current = scanChangedSentComments;

  const activeReviewRelativePath = useMemo(() => {
    if (!activeFileTab) return undefined;
    if (activeFileTab.relativePath && !activeFileTab.relativePath.startsWith("/")) {
      return normalizeRelativeReviewPath(activeFileTab.relativePath);
    }
    if (reviewRepoPath) {
      const rel = getRelativePath(activeFileTab.path, reviewRepoPath);
      if (rel && !rel.startsWith("/")) return normalizeRelativeReviewPath(rel);
    }
    return undefined;
  }, [activeFileTab, reviewRepoPath]);

  const activeFileReviewComments = useMemo(() => {
    if (!activeReviewRelativePath) return [];
    return reviewComments
      .filter((item) => normalizeRelativeReviewPath(item.relativePath) === activeReviewRelativePath)
      .slice()
      .sort((a, b) => a.startLine - b.startLine || a.createdAt - b.createdAt);
  }, [activeReviewRelativePath, reviewComments]);

  const changedSentComments = useMemo(() => {
    if (changedSentIds.length === 0) return [];
    const set = new Set(changedSentIds);
    return reviewComments.filter((item) => (item.status === "filled" || item.status === "submitted") && set.has(item.id));
  }, [changedSentIds, reviewComments]);

  useEffect(() => {
    if (!activeTabReady || !activeFileTab || activeFileTab.mode !== "diff" || activeFileTab.revision) return;
    if (!activeReviewRelativePath) return;
    scanChangedSentComments(activeReviewRelativePath, activeFileTab.content);
  }, [activeFileTab, activeReviewRelativePath, activeTabReady, scanChangedSentComments]);

  const openDiffReviewComposer = useCallback(
    (
      side: ReviewCommentSide = "modified",
      explicitStartLine?: number,
      explicitEndLine?: number,
      editingComment?: LocalReviewComment,
    ) => {
      const tab = tabsRef.current.find(
        (item): item is OpenFileTab => item.kind === "file" && item.id === activeTabIdRef.current,
      );
      if (!tab) return;
      const targetEd =
        tab.mode === "diff"
          ? side === "original"
            ? diffEditorRef.current?.getOriginalEditor()
            : diffEditorRef.current?.getModifiedEditor()
          : codeEditorRef.current;
      if (!targetEd) return;
      const model = targetEd.getModel();
      if (!model) return;

      const tabHostId = editingComment?.hostId ?? tab.hostId ?? reviewHostIdRef.current;
      const repoRoot = editingComment?.repositoryPath ?? tab.repositoryPath ?? reviewRepoPathRef.current;
      if (!repoRoot) return;
      const relPath =
        tab.relativePath && !tab.relativePath.startsWith("/")
          ? normalizeRelativeReviewPath(tab.relativePath)
          : normalizeRelativeReviewPath(getRelativePath(tab.path, repoRoot));

      const lineCount = Math.max(1, model.getLineCount());
      let startLine = explicitStartLine ?? 1;
      let endLine = explicitEndLine ?? startLine;

      if (explicitStartLine === undefined) {
        const sel = targetEd.getSelection();
        if (sel && !sel.isEmpty()) {
          startLine = sel.startLineNumber;
          endLine =
            sel.endColumn === 1 && sel.endLineNumber > sel.startLineNumber
              ? sel.endLineNumber - 1
              : sel.endLineNumber;
        } else {
          const cur = targetEd.getPosition()?.lineNumber ?? 1;
          startLine = cur;
          endLine = cur;
        }
      }

      startLine = Math.max(1, Math.min(startLine, lineCount));
      endLine = Math.max(startLine, Math.min(endLine, lineCount));

      const codeSnippet =
        editingComment?.codeSnippet ??
        model.getValueInRange(
          new monaco.Range(startLine, 1, endLine, model.getLineMaxColumn(endLine)),
        );

      let baselineModifiedSnippet = editingComment?.baselineModifiedSnippet;
      if (side === "original" && baselineModifiedSnippet === undefined && tab.mode === "diff") {
        const modModel = diffEditorRef.current?.getModifiedEditor()?.getModel();
        if (modModel) {
          const modLines = modModel.getLineCount();
          if (startLine <= modLines) {
            const clampedEnd = Math.min(endLine, modLines);
            baselineModifiedSnippet = modModel.getValueInRange(
              new monaco.Range(startLine, 1, clampedEnd, modModel.getLineMaxColumn(clampedEnd)),
            );
          } else {
            baselineModifiedSnippet = "";
          }
        }
      }

      setInlineAi(null);
      setSelection(null);
      setSelectionPillPos(null);
      setDiffReviewBody(editingComment?.body ?? "");
      setDiffReviewComposer({
        nonce: Date.now(),
        tabId: tab.id,
        hostId: tabHostId,
        repositoryPath: repoRoot,
        relativePath: relPath,
        side,
        startLine,
        endLine,
        codeSnippet,
        ...(baselineModifiedSnippet !== undefined ? { baselineModifiedSnippet } : {}),
        editingCommentId: editingComment?.id,
        initialBody: editingComment?.body,
      });
    },
    [],
  );

  const openDiffReviewComposerRef = useRef(openDiffReviewComposer);
  openDiffReviewComposerRef.current = openDiffReviewComposer;

  const syncReviewComposerPos = useCallback(
    (editor: monaco.editor.IStandaloneCodeEditor, afterLine: number, explicitZoneTop?: number) => {
      const host = editorHostRef.current;
      if (!host) return;
      const hostRect = host.getBoundingClientRect();
      const edDom = editor.getDomNode();
      const edRect = edDom?.getBoundingClientRect();
      const offsetLeft = edRect ? Math.max(0, edRect.left - hostRect.left) : 0;
      const offsetTop = edRect ? edRect.top - hostRect.top : 0;
      const edWidth = edRect?.width ?? host.clientWidth ?? 520;
      const hostH = host.clientHeight || 480;
      const boxH = 146;
      const width = Math.max(260, Math.min(480, edWidth - 36));
      const left = Math.max(12, Math.min(offsetLeft + 24, Math.max(12, (host.clientWidth || 520) - width - 12)));
      const zoneTop = explicitZoneTop ?? reviewZoneTopRef.current;
      const lineHeight = editor.getOption(monaco.editor.EditorOption.lineHeight) || 20;
      const rawTop =
        zoneTop !== null
          ? offsetTop + zoneTop + 4
          : offsetTop + editor.getTopForLineNumber(afterLine) + lineHeight - editor.getScrollTop() + 4;
      const maxTop = Math.max(8, hostH - Math.min(boxH, hostH - 16) - 8);
      const top = Math.max(8, Math.min(rawTop, maxTop));
      setReviewComposerPos({ top: Math.round(top), left: Math.round(left), width: Math.round(width) });
    },
    [],
  );

  useEffect(() => {
    const clearReviewZone = () => {
      const prevEd = reviewZoneEditorRef.current;
      const prevId = reviewZoneIdRef.current;
      if (prevEd && prevId) {
        try {
          prevEd.changeViewZones((acc) => acc.removeZone(prevId));
        } catch {
          // ignore if editor disposed
        }
      }
      reviewZoneEditorRef.current = null;
      reviewZoneIdRef.current = null;
      reviewZoneTopRef.current = null;
    };

    if (!diffReviewComposer || diffReviewComposer.tabId !== activeTabId || !activeTabReady) {
      clearReviewZone();
      return;
    }

    const targetEd =
      activeTabMode === "diff"
        ? diffReviewComposer.side === "original"
          ? diffEditorRef.current?.getOriginalEditor()
          : diffEditorRef.current?.getModifiedEditor()
        : codeEditorRef.current;
    if (!targetEd) {
      clearReviewZone();
      return;
    }

    clearReviewZone();
    const spacer = document.createElement("div");
    spacer.className = "monaco-code__review-viewzone-spacer";

    targetEd.changeViewZones((accessor) => {
      reviewZoneIdRef.current = accessor.addZone({
        afterLineNumber: diffReviewComposer.endLine,
        heightInPx: 154,
        domNode: spacer,
        onDomNodeTop: (top) => {
          reviewZoneTopRef.current = top;
          syncReviewComposerPos(targetEd, diffReviewComposer.endLine, top);
        },
      });
      reviewZoneEditorRef.current = targetEd;
    });

    targetEd.revealLineInCenterIfOutsideViewport(diffReviewComposer.endLine);
    syncReviewComposerPos(targetEd, diffReviewComposer.endLine);

    const d1 = targetEd.onDidScrollChange(() =>
      syncReviewComposerPos(targetEd, diffReviewComposer.endLine),
    );
    const d2 = targetEd.onDidLayoutChange(() =>
      syncReviewComposerPos(targetEd, diffReviewComposer.endLine),
    );

    return () => {
      d1.dispose();
      d2.dispose();
      clearReviewZone();
    };
  }, [activeTabId, activeTabMode, activeTabReady, diffLayout, diffReviewComposer, syncReviewComposerPos]);

  // Render glyph margin badges & line tints for existing review comments in Working Tree Diff
  useEffect(() => {
    const diffEd = diffEditorRef.current;
    if (!diffEd) return;
    const modEd = diffEd.getModifiedEditor();
    const origEd = diffEd.getOriginalEditor();

    if (!activeTabReady || activeTabMode !== "diff") {
      if (modEd.getModel()) {
        diffModCommentDecosRef.current = modEd.deltaDecorations(diffModCommentDecosRef.current, []);
      }
      if (origEd.getModel()) {
        diffOrigCommentDecosRef.current = origEd.deltaDecorations(diffOrigCommentDecosRef.current, []);
      }
      return;
    }

    const buildDecos = (
      ed: monaco.editor.IStandaloneCodeEditor,
      side: ReviewCommentSide,
    ): monaco.editor.IModelDeltaDecoration[] => {
      const model = ed.getModel();
      if (!model) return [];
      const maxLine = model.getLineCount();
      return activeFileReviewComments
        .filter((c) => c.side === side)
        .map((comment) => {
          const start = Math.max(1, Math.min(comment.startLine, maxLine));
          const end = Math.max(start, Math.min(comment.endLine, maxLine));
          const statusLabel = reviewStatusLabel(comment.status, language);
          return {
            range: new monaco.Range(start, 1, end, 1),
            options: {
              isWholeLine: true,
              className: `monaco-code__diff-comment-line--${comment.status}`,
              glyphMarginClassName: `monaco-code__diff-comment-glyph monaco-code__diff-comment-glyph--${comment.status}`,
              glyphMarginHoverMessage: {
                value: `**[${statusLabel}] L${start}${end > start ? `–${end}` : ""}**\n\n${comment.body}`,
              },
            },
          };
        });
    };

    diffModCommentDecosRef.current = modEd.deltaDecorations(
      diffModCommentDecosRef.current,
      buildDecos(modEd, "modified"),
    );
    diffOrigCommentDecosRef.current = origEd.deltaDecorations(
      diffOrigCommentDecosRef.current,
      buildDecos(origEd, "original"),
    );
  }, [
    activeFileReviewComments,
    activeTabId,
    activeTabMode,
    activeTabReady,
    activeTabRevision,
    diffLayout,
    language,
  ]);

  const handleSubmitDiffReviewComment = useCallback(() => {
    if (!diffReviewComposer) return;
    const targetHostId = diffReviewComposer.hostId || reviewHostId;
    const targetRepoPath = diffReviewComposer.repositoryPath || reviewRepoPath;
    if (!targetRepoPath) return;
    const trimmed = diffReviewBody.trim();
    if (!trimmed) return;
    const matchesActiveStore =
      targetHostId === reviewHostId &&
      Boolean(reviewRepoPath) &&
      normalizePath(targetRepoPath) === normalizePath(reviewRepoPath!);
    if (diffReviewComposer.editingCommentId) {
      const next = updateReviewComment(
        targetHostId,
        targetRepoPath,
        diffReviewComposer.editingCommentId,
        { body: trimmed },
      );
      if (matchesActiveStore) setReviewComments(next);
      showToast(language === "zh-CN" ? "已更新审查批注" : "Updated review comment", "ok");
    } else {
      const { comments: next } = addReviewComment(targetHostId, targetRepoPath, {
        relativePath: diffReviewComposer.relativePath,
        side: diffReviewComposer.side,
        startLine: diffReviewComposer.startLine,
        endLine: diffReviewComposer.endLine,
        codeSnippet: diffReviewComposer.codeSnippet,
        ...(diffReviewComposer.baselineModifiedSnippet !== undefined
          ? { baselineModifiedSnippet: diffReviewComposer.baselineModifiedSnippet }
          : {}),
        body: trimmed,
      });
      if (matchesActiveStore) setReviewComments(next);
      setDiffThreadsExpanded(true);
      showToast(
        language === "zh-CN" ? "已加入待发批注队列" : "Added to review comment queue",
        "ok",
      );
    }
    setDiffReviewComposer(null);
    setDiffReviewBody("");
  }, [diffReviewBody, diffReviewComposer, language, reviewHostId, reviewRepoPath, showToast]);

  const handlePackReviewCommentsToAgent = useCallback(async () => {
    if (!reviewRepoPath) return;
    const pending = reviewCommentsRef.current.filter((item) => item.status === "pending");
    if (pending.length === 0) return;
    const prompt = buildLocalReviewBatchPrompt(pending, reviewRepoPath);
    if (!prompt) return;
    const sessionLabel = targetSessionName || "Agent";
    const successMsg =
      language === "zh-CN"
        ? `已将 ${pending.length} 条审查批注填入 ${sessionLabel} 输入框，检查后按 Enter 执行`
        : `Filled ${pending.length} review comments into ${sessionLabel} input — check and press Enter`;
    const receiptId = crypto.randomUUID();
    const ok = await dispatchToSession(prompt, successMsg, receiptId);
    if (ok) {
      const next = markReviewCommentsStatus(
        reviewHostId,
        reviewRepoPath,
        pending.map((item) => item.id),
        "filled",
        receiptId,
      );
      if (reviewHostIdRef.current === reviewHostId && reviewRepoPathRef.current === reviewRepoPath) {
        setReviewComments(next);
      }
    }
  }, [dispatchToSession, language, reviewHostId, reviewRepoPath, targetSessionName]);

  const handleResolveChangedSent = useCallback(() => {
    if (!reviewRepoPath || changedSentComments.length === 0) return;
    const ids = changedSentComments.map((item) => item.id);
    const next = markReviewCommentsStatus(reviewHostId, reviewRepoPath, ids, "resolved");
    setReviewComments(next);
    setChangedSentIds((prev) => prev.filter((id) => !ids.includes(id)));
    showToast(
      language === "zh-CN"
        ? `已将 ${ids.length} 条批注手动标为已解决`
        : `Marked ${ids.length} review comments as manually resolved`,
      "ok",
    );
  }, [changedSentComments, language, reviewHostId, reviewRepoPath, showToast]);

  const handleToggleReviewCommentResolved = useCallback(
    (comment: LocalReviewComment) => {
      const targetHostId = comment.hostId || reviewHostId;
      const targetRepoPath = comment.repositoryPath || reviewRepoPath;
      if (!targetRepoPath) return;
      const nextStatus = comment.status === "resolved" ? "pending" : "resolved";
      const next = updateReviewComment(targetHostId, targetRepoPath, comment.id, {
        status: nextStatus,
      });
      if (targetHostId === reviewHostId && reviewRepoPath && normalizePath(targetRepoPath) === normalizePath(reviewRepoPath)) {
        setReviewComments(next);
      }
    },
    [reviewHostId, reviewRepoPath],
  );

  const handleDeleteReviewComment = useCallback(
    (commentId: string) => {
      const target = reviewCommentsRef.current.find((item) => item.id === commentId);
      const targetHostId = target?.hostId || reviewHostId;
      const targetRepoPath = target?.repositoryPath || reviewRepoPath;
      if (!targetRepoPath) return;
      const next = removeReviewComment(targetHostId, targetRepoPath, commentId);
      if (targetHostId === reviewHostId && reviewRepoPath && normalizePath(targetRepoPath) === normalizePath(reviewRepoPath)) {
        setReviewComments(next);
      }
      setDiffReviewComposer((prev) => (prev?.editingCommentId === commentId ? null : prev));
    },
    [reviewHostId, reviewRepoPath],
  );

  const handleJumpToReviewComment = useCallback(
    (comment: LocalReviewComment) => {
      const root = comment.repositoryPath || reviewRepoPath;
      if (!root) return;
      const absPath = joinPosix(root, comment.relativePath);
      void openFile(absPath, {
        hostId: comment.hostId || reviewHostId,
        mode: "diff",
        line: comment.startLine,
        repositoryPath: root,
        relativePath: comment.relativePath,
        forceReloadDiff: true,
      });
    },
    [openFile, reviewHostId, reviewRepoPath],
  );

  const handleOpenGuideStop = useCallback(
    (filePath: string, startLine?: number) => {
      const root = reviewRepoPath;
      if (!root) return;
      const rel = filePath.replace(/^\.\//u, "").replace(/^\/+/u, "");
      const absPath = joinPosix(root, rel);
      void openFile(absPath, {
        hostId: reviewHostId,
        mode: "diff",
        line: startLine ?? 1,
        repositoryPath: root,
        relativePath: rel,
        forceReloadDiff: true,
      });
    },
    [openFile, reviewHostId, reviewRepoPath],
  );

  recordHumanChangeRef.current = (modelKey, changes) => {
    if (!changes.length) return;
    const matchedTab = tabsRef.current.find(
      (item): item is OpenFileTab =>
        item.kind === "file"
        && !item.revision
        && getBufferKey(item.hostId ?? hostIdRef.current, item.path) === modelKey,
    );
    const repo = matchedTab?.repositoryPath ?? effectiveGitStatus?.repositoryPath ?? workspacePath;
    const hId = matchedTab?.hostId ?? hostIdRef.current;
    if (!matchedTab || !repo || !hId) return;
    const rel = matchedTab.relativePath ?? getRelativePath(matchedTab.path, repo);
    if (!rel || rel.startsWith("/")) return;
    const mapped: HumanEditedRange[] = changes.map((change) => {
      const oldLines = change.range.endLineNumber - change.range.startLineNumber + 1;
      const newLines = change.text.split("\n").length;
      const startLine = Math.max(1, change.range.startLineNumber);
      const endLine = Math.max(startLine, startLine + newLines - 1);
      return { startLine, endLine, lineDelta: newLines - oldLines };
    });
    const prev = pendingHumanEditsRef.current.get(modelKey);
    if (prev?.timer) window.clearTimeout(prev.timer);
    const mergedRanges = [...(prev?.ranges ?? []), ...mapped];
    const entry = {
      hostId: hId,
      repositoryPath: normalizePath(repo),
      relativePath: rel,
      ranges: mergedRanges,
      timer: window.setTimeout(() => {
        pendingHumanEditsRef.current.delete(modelKey);
        void window.moshi
          ?.invoke(prReviewChannels.attributionRecordHuman, {
            hostId: hId,
            repositoryPath: normalizePath(repo),
            relativePath: rel,
            editedRanges: mergedRanges,
          })
          .catch(() => undefined);
      }, 450),
    };
    pendingHumanEditsRef.current.set(modelKey, entry);
  };

  useEffect(() => {
    if (!reviewHostId || !reviewRepoPath) {
      setRepoAttribution(null);
      return;
    }
    const normalizedRepo = normalizePath(reviewRepoPath);
    let active = true;
    void window.moshi
      ?.invoke<RepoAttributionSnapshot>(prReviewChannels.attributionRepoGet, {
        hostId: reviewHostId,
        repositoryPath: normalizedRepo,
      })
      .then((snap) => {
        if (active && snap) setRepoAttribution(snap);
      })
      .catch(() => undefined);
    const off = window.moshi?.onPrReviewEvent?.((event) => {
      if (
        event.type === "attribution-updated"
        && event.hostId === reviewHostId
        && event.repositoryPath === normalizedRepo
      ) {
        setRepoAttribution(event.snapshot);
      }
    });
    return () => {
      active = false;
      off?.();
    };
  }, [reviewHostId, reviewRepoPath]);

  const activeFileRelativePath = activeFileTab
    ? activeFileTab.relativePath ?? (reviewRepoPath ? getRelativePath(activeFileTab.path, reviewRepoPath) : undefined)
    : undefined;
  const activeFileAttribution =
    activeFileRelativePath && repoAttribution ? repoAttribution.files[activeFileRelativePath] : undefined;
  const displayAiRatio =
    activeFileAttribution && activeFileAttribution.aiLines + activeFileAttribution.humanLines > 0
      ? activeFileAttribution.aiRatio
      : repoAttribution && repoAttribution.aiLines + repoAttribution.humanLines > 0
        ? repoAttribution.aiRatio
        : 0;

  useEffect(() => {
    const buildDecos = (model: monaco.editor.ITextModel | null): monaco.editor.IModelDeltaDecoration[] => {
      if (!showAiAttribution || !activeFileAttribution || !model || model.isDisposed()) return [];
      const maxLine = model.getLineCount();
      const decos: monaco.editor.IModelDeltaDecoration[] = [];
      for (const range of activeFileAttribution.ranges) {
        if (range.origin !== "ai") continue;
        const start = Math.max(1, Math.min(range.startLine, maxLine));
        const end = Math.max(start, Math.min(range.endLine, maxLine));
        const span = range.endLine > range.startLine ? `L${range.startLine}–L${range.endLine}` : `L${range.startLine}`;
        decos.push({
          range: new monaco.Range(start, 1, end, 1),
          options: {
            isWholeLine: true,
            linesDecorationsClassName: "moshi-ai-attr-gutter",
            hoverMessage: { value: `AI (${range.agent ?? "agent"}) · ${span}` },
          },
        });
      }
      return decos;
    };

    const sourceEd = codeEditorRef.current;
    if (sourceEd) {
      aiAttrSourceDecosRef.current = sourceEd.deltaDecorations(
        aiAttrSourceDecosRef.current,
        activeFileTab?.mode === "source" ? buildDecos(sourceEd.getModel()) : [],
      );
    }
    const diffModEd = diffEditorRef.current?.getModifiedEditor();
    if (diffModEd) {
      aiAttrDiffDecosRef.current = diffModEd.deltaDecorations(
        aiAttrDiffDecosRef.current,
        activeFileTab?.mode === "diff" ? buildDecos(diffModEd.getModel()) : [],
      );
    }
  }, [activeFileAttribution, activeFileTab?.id, activeFileTab?.mode, showAiAttribution]);

  // Manage Monaco IViewZone spacer + position sync for Inline AI Box (`⌘K`)
  const syncInlineAiTop = useCallback(
    (editor: monaco.editor.IStandaloneCodeEditor, afterLine: number, explicitZoneTop?: number) => {
      const host = editorHostRef.current;
      const hostRect = host?.getBoundingClientRect();
      const edRect = editor.getDomNode()?.getBoundingClientRect();
      const offsetTop = hostRect && edRect ? edRect.top - hostRect.top : 0;
      const hostH = host?.clientHeight ?? 480;
      const boxH = inlineAiHeightRef.current || 46;
      const zoneTop = explicitZoneTop ?? viewZoneTopRef.current;
      const lineHeight = editor.getOption(monaco.editor.EditorOption.lineHeight) || 20;
      const rawTop =
        zoneTop !== null
          ? offsetTop + zoneTop + 4
          : offsetTop + editor.getTopForLineNumber(afterLine) + lineHeight - editor.getScrollTop() + 4;
      const maxTop = Math.max(8, hostH - Math.min(boxH, hostH - 16) - 8);
      const clamped = Math.max(8, Math.min(rawTop, maxTop));
      setInlineAiTopPx(Math.round(clamped));
    },
    [],
  );

  useEffect(() => {
    const clearZone = () => {
      const prevEd = viewZoneEditorRef.current;
      const prevId = viewZoneIdRef.current;
      if (prevEd && prevId) {
        try {
          prevEd.changeViewZones((acc) => acc.removeZone(prevId));
        } catch {
          // editor may have been disposed
        }
      }
      viewZoneEditorRef.current = null;
      viewZoneIdRef.current = null;
      viewZoneTopRef.current = null;
    };

    if (!inlineAi || inlineAi.tabId !== activeTabId) {
      clearZone();
      inlineAiHeightRef.current = 46;
      return;
    }

    const editor = getActiveCodeEditor();
    if (!editor) return;

    clearZone();
    inlineAiHeightRef.current = 46;
    const spacer = document.createElement("div");
    spacer.className = "monaco-ai-viewzone-spacer";

    editor.changeViewZones((accessor) => {
      viewZoneIdRef.current = accessor.addZone({
        afterLineNumber: inlineAi.target.endLine,
        heightInPx: inlineAiHeightRef.current + 12,
        domNode: spacer,
        onDomNodeTop: (top) => {
          viewZoneTopRef.current = top;
          syncInlineAiTop(editor, inlineAi.target.endLine, top);
        },
      });
      viewZoneEditorRef.current = editor;
    });

    editor.revealLineInCenterIfOutsideViewport(inlineAi.target.endLine);
    syncInlineAiTop(editor, inlineAi.target.endLine);

    const d1 = editor.onDidScrollChange(() => syncInlineAiTop(editor, inlineAi.target.endLine));
    const d2 = editor.onDidLayoutChange(() => syncInlineAiTop(editor, inlineAi.target.endLine));

    return () => {
      d1.dispose();
      d2.dispose();
      clearZone();
    };
  }, [activeTabId, getActiveCodeEditor, inlineAi, syncInlineAiTop]);

  const handleInlineAiHeightChange = useCallback(
    (height: number) => {
      const clampedH = Math.max(44, Math.min(height, 440));
      if (Math.abs(clampedH - inlineAiHeightRef.current) < 4) return;
      inlineAiHeightRef.current = clampedH;
      const ed = viewZoneEditorRef.current;
      const zoneId = viewZoneIdRef.current;
      if (ed && zoneId && inlineAi) {
        try {
          ed.changeViewZones((acc) => {
            acc.removeZone(zoneId);
            const spacer = document.createElement("div");
            spacer.className = "monaco-ai-viewzone-spacer";
            viewZoneIdRef.current = acc.addZone({
              afterLineNumber: inlineAi.target.endLine,
              heightInPx: clampedH + 12,
              domNode: spacer,
              onDomNodeTop: (top) => {
                viewZoneTopRef.current = top;
                syncInlineAiTop(ed, inlineAi.target.endLine, top);
              },
            });
          });
          syncInlineAiTop(ed, inlineAi.target.endLine);
        } catch {
          // ignore if disposed
        }
      }
    },
    [inlineAi, syncInlineAiTop],
  );

  // Open Inline AI Box (`⌘K`) for current selection or current line
  const openInlineAiBox = useCallback(
    (opts?: { mode?: "ask" | "edit"; prompt?: string; autoRun?: boolean }) => {
      const tab = tabsRef.current.find(
        (item): item is OpenFileTab => item.kind === "file" && item.id === activeTabIdRef.current,
      );
      const ed = getActiveCodeEditor();
      if (!tab || !ed) return;
      const model = ed.getModel();
      if (!model) return;

      const sel = ed.getSelection();
      const lineCount = model.getLineCount();
      let startLine: number;
      let endLine: number;
      if (sel && !sel.isEmpty()) {
        startLine = sel.startLineNumber;
        endLine =
          sel.endColumn === 1 && sel.endLineNumber > sel.startLineNumber
            ? sel.endLineNumber - 1
            : sel.endLineNumber;
      } else {
        const curLine = ed.getPosition()?.lineNumber ?? 1;
        startLine = curLine;
        endLine = curLine;
      }

      const fullRange = new monaco.Range(
        startLine,
        1,
        endLine,
        model.getLineMaxColumn(endLine),
      );
      const selectedCode = model.getValueInRange(fullRange);
      const ctxStart = Math.max(1, startLine - 20);
      const ctxEnd = Math.min(lineCount, endLine + 20);
      const surroundingCode = model.getValueInRange(
        new monaco.Range(ctxStart, 1, ctxEnd, model.getLineMaxColumn(ctxEnd)),
      );

      setDiffReviewComposer(null);
      setInlineAi({
        nonce: Date.now(),
        tabId: tab.id,
        target: {
          path: tab.path,
          relativePath: getRelativePath(tab.path, workspacePath),
          language: tab.language,
          startLine,
          endLine,
          selectedCode,
          surroundingCode,
        },
        initialMode: opts?.mode ?? settingsRef.current.inlineAiDefaultMode,
        initialPrompt: opts?.prompt,
        autoRun: opts?.autoRun,
      });
    },
    [getActiveCodeEditor, workspacePath],
  );

  // Apply Inline AI Edit natively via executeEdits (so Cmd+Z undo works!)
  const handleApplyInlineAiEdit = useCallback(
    (editedCode: string): boolean => {
      if (!inlineAi) return false;
      const ed = getActiveCodeEditor();
      if (!ed) return false;
      const model = ed.getModel();
      if (!model) return false;

      const normEol = (text: string) => text.replace(/\r\n/gu, "\n");
      const expected = normEol(inlineAi.target.selectedCode);
      const lineCount = model.getLineCount();
      const startLine = Math.max(1, Math.min(inlineAi.target.startLine, lineCount));
      const endLine = Math.max(startLine, Math.min(inlineAi.target.endLine, lineCount));
      let range = new monaco.Range(startLine, 1, endLine, model.getLineMaxColumn(endLine));

      if (normEol(model.getValueInRange(range)) !== expected) {
        const expectedLines = expected.split("\n");
        const spanLen = expectedLines.length;
        const matches: number[] = [];
        for (let line = 1; line + spanLen - 1 <= lineCount; line += 1) {
          const candidateRange = new monaco.Range(
            line,
            1,
            line + spanLen - 1,
            model.getLineMaxColumn(line + spanLen - 1),
          );
          if (normEol(model.getValueInRange(candidateRange)) === expected) {
            matches.push(line);
            if (matches.length > 1) break;
          }
        }
        if (matches.length === 1) {
          const matchedStart = matches[0];
          const matchedEnd = matchedStart + spanLen - 1;
          range = new monaco.Range(matchedStart, 1, matchedEnd, model.getLineMaxColumn(matchedEnd));
        } else {
          showToast(
            language === "zh-CN"
              ? "目标代码已变更，为防止覆盖错误行已取消应用"
              : "Target code changed since request; edit was not applied",
            "warn",
          );
          return false;
        }
      }

      ed.pushUndoStop();
      ed.executeEdits("moshi-inline-ai", [
        {
          range,
          text: editedCode,
          forceMoveMarkers: true,
        },
      ]);
      ed.pushUndoStop();
      ed.focus();
      showToast(t.editApplied, "ok");
      return true;
    },
    [getActiveCodeEditor, inlineAi, language, showToast, t.editApplied],
  );

  // Paste current selection / line directly into Agent input (`⌘L` / `Add to Agent`)
  const addCurrentToContextCapsules = useCallback(() => {
    const tab = tabsRef.current.find(
      (item): item is OpenFileTab => item.kind === "file" && item.id === activeTabIdRef.current,
    );
    const ed = getActiveCodeEditor();
    if (!tab || !ed) return;
    const model = ed.getModel();
    if (!model) return;

    const sel = ed.getSelection();
    let startLine: number;
    let endLine: number;
    let text: string;
    if (sel && !sel.isEmpty()) {
      startLine = sel.startLineNumber;
      endLine =
        sel.endColumn === 1 && sel.endLineNumber > sel.startLineNumber
          ? sel.endLineNumber - 1
          : sel.endLineNumber;
      text = model.getValueInRange(sel);
    } else {
      const ln = ed.getPosition()?.lineNumber ?? 1;
      startLine = ln;
      endLine = ln;
      text = model.getLineContent(ln);
    }
    if (!text.trim()) return;

    const rel = getRelativePath(tab.path, workspacePath);
    const range = startLine === endLine ? `${rel}:${startLine}` : `${rel}:${startLine}-${endLine}`;
    const body = `\`${range}\`\n\`\`\`${tab.language}\n${text}\n\`\`\``;
    setSelection(null);
    setSelectionPillPos(null);
    void dispatchToSession(body, `${t.sentToSession} · ${getBaseName(tab.path)}:${startLine}`);
  }, [dispatchToSession, getActiveCodeEditor, t.sentToSession, workspacePath]);

  // Quick Open (`⌘P`) fetcher & filter
  const openQuickOpenModal = useCallback(async () => {
    setSymbolModalOpen(false);
    setGoToLineOpen(false);
    setSymbolPicker(null);
    setQuickOpenQuery("");
    setQuickOpenIndex(0);
    setQuickOpenOpen(true);

    const rootPath = workspacePath || effectiveGitStatus?.repositoryPath;
    if (!hostId || !rootPath) return;
    const cacheKey = `${hostId}:${normalizePath(rootPath)}`;
    if (fileListCacheRef.current?.key === cacheKey) {
      setQuickOpenFiles(fileListCacheRef.current.files);
      return;
    }
    setQuickOpenLoading(true);
    try {
      const res = await window.moshi.invoke<SurfaceFileListResult>(ch.fileList, {
        hostId,
        rootPath: normalizePath(rootPath),
        limit: 5000,
      });
      const list = res.files ?? [];
      fileListCacheRef.current = { key: cacheKey, files: list };
      setQuickOpenFiles(list);
    } catch {
      setQuickOpenFiles([]);
    } finally {
      setQuickOpenLoading(false);
    }
  }, [effectiveGitStatus?.repositoryPath, hostId, workspacePath]);

  const filteredQuickOpen = useMemo(() => {
    if (!quickOpenOpen) return [];
    const q = quickOpenQuery.trim();
    if (!q) return quickOpenFiles.slice(0, 60);
    const scored: Array<{ file: string; score: number }> = [];
    for (const f of quickOpenFiles) {
      const s = fuzzyScore(q, f);
      if (s > 0) scored.push({ file: f, score: s });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, 60).map((item) => item.file);
  }, [quickOpenFiles, quickOpenOpen, quickOpenQuery]);

  const filteredModalSymbols = useMemo(() => {
    if (!symbolModalOpen) return [];
    const q = symbolModalQuery.trim().toLowerCase();
    if (!q) return outlineSymbols.slice(0, 80);
    return outlineSymbols.filter((sym) => sym.name.toLowerCase().includes(q)).slice(0, 80);
  }, [outlineSymbols, symbolModalOpen, symbolModalQuery]);

  // Close popovers on Escape
  useEffect(() => {
    if (!symbolPicker && !quickOpenOpen && !symbolModalOpen && !goToLineOpen && !workspaceSymbolsOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSymbolPicker(null);
        setQuickOpenOpen(false);
        setSymbolModalOpen(false);
        setGoToLineOpen(false);
        setWorkspaceSymbolsOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [goToLineOpen, quickOpenOpen, symbolModalOpen, symbolPicker, workspaceSymbolsOpen]);

  navigationContextRef.current = { hostId, rootPath: workspacePath || effectiveGitStatus?.repositoryPath };
  const refreshIndex = useCallback(async (rebuild = false) => {
    const context = navigationContextRef.current;
    if (!context.hostId || !context.rootPath) return;
    try {
      const status = await window.moshi.invoke<WorkspaceIndexStatus>(ch.codeIndexStatus, { ...context, rebuild });
      if (navigationContextRef.current.hostId === context.hostId && navigationContextRef.current.rootPath === context.rootPath) setIndexStatus(status);
    } catch { /* A transient disconnect is retried by the status poll. */ }
  }, []);
  const indexState = indexStatus?.state;
  useEffect(() => {
    setIndexStatus(null);
    setSymbolPicker(null);
    setWorkspaceSymbolsOpen(false);
  }, [hostId, workspacePath, effectiveGitStatus?.repositoryPath]);
  useEffect(() => {
    if (!active) return;
    void refreshIndex();
    const intervalMs = indexState === "ready" ? 30_000 : 1_500;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void refreshIndex();
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [active, hostId, workspacePath, effectiveGitStatus?.repositoryPath, indexState, refreshIndex]);
  useEffect(() => {
    if (!workspaceSymbolsOpen) return;
    let cancelled = false;
    const outside = (event: MouseEvent) => { if (!(event.target as Element).closest(".monaco-code__workspace-symbols")) setWorkspaceSymbolsOpen(false); };
    window.addEventListener("mousedown", outside);
    const timer = window.setTimeout(() => {
      const context = navigationContextRef.current;
      if (!context.hostId || !context.rootPath) return;
      void window.moshi.invoke<WorkspaceSymbol[]>(ch.codeWorkspaceSymbols, { ...context, query: workspaceSymbolQuery, limit: 100 }).then((results) => {
        if (!cancelled) { setWorkspaceSymbolResults(results.map((symbol) => ({ ...symbol, hostId: context.hostId! }))); setWorkspaceSymbolIndex(0); }
      }).catch(() => { if (!cancelled) setWorkspaceSymbolResults([]); });
    }, 120);
    return () => { cancelled = true; window.clearTimeout(timer); window.removeEventListener("mousedown", outside); };
  }, [workspaceSymbolsOpen, workspaceSymbolQuery, indexStatus?.state, indexStatus?.symbolCount]);

  navigationActionsRef.current = {
    definition: () => { const ed = commandEditor(); const pos = ed?.getPosition(); if (ed && pos) void triggerGoToDefinition(ed, pos); },
    peekReferences: () => { void getActiveCodeEditor()?.getAction("editor.action.referenceSearch.trigger")?.run(); },
    references: () => { void triggerFindReferences(); },
    agent: addCurrentToContextCapsules,
    chat: () => openInlineAiBox(),
    addReviewComment: () => openDiffReviewComposer("modified"),
    header: () => {
      const context = navigationContextRef.current;
      const tab = tabsRef.current.find((tab): tab is OpenFileTab => tab.kind === "file" && tab.id === activeTabIdRef.current);
      if (!context.hostId || !context.rootPath || !tab || tab.hostId !== context.hostId) return;
      void window.moshi.invoke<string | null>(ch.codeSwitchHeaderSource, { ...context, path: tab.path }).then((path) => {
        if (navigationContextRef.current.hostId === context.hostId && navigationContextRef.current.rootPath === context.rootPath && path) navigateToLocation({ hostId: context.hostId, path, line: 1, mode: "source" });
      }).catch((err) => showToast(String(err), "warn"));
    },
    symbols: () => { setSymbolModalQuery(""); setSymbolModalIndex(0); setSymbolModalOpen(true); },
    workspace: () => { setWorkspaceSymbolQuery(""); setWorkspaceSymbolResults([]); setQuickOpenOpen(false); setSymbolModalOpen(false); setGoToLineOpen(false); setSymbolPicker(null); setWorkspaceSymbolsOpen(true); },
    history: () => { setDrawerOpen(true); setSidebarView("files"); setTimelineAccordionOpen(true); void loadFileHistory(); },
  };

  const runningLanguages = statuses.filter(server => server.state === "running").map(server => server.language).sort().join(",");
  useEffect(() => {
    const running = new Set(runningLanguages.split(","));
    const owns = (model: monaco.editor.ITextModel) => {
      const meta = navigationModelsRef.current.get(model.uri.toString());
      const context = navigationContextRef.current;
      return meta && meta.hostId === context.hostId && context.rootPath ? { ...context, ...meta } : null;
    };
    const provide = async (model: monaco.editor.ITextModel, position: monaco.Position, references: boolean, token: monaco.CancellationToken, includeDeclaration = true): Promise<monaco.languages.Location[]> => {
      const context = owns(model);
      if (!context || !context.rootPath) return [];
      const { symbol, importSpecifier } = extractSymbolAndImport(model, position);
      if (!symbol && !importSpecifier) return [];
      const result = await lookupSymbol(model, position, references, { hostId: context.hostId, rootPath: context.rootPath, currentFilePath: context.path, symbol, importSpecifier }).catch(() => null);
      if (!result || token.isCancellationRequested || navigationContextRef.current.hostId !== context.hostId || navigationContextRef.current.rootPath !== context.rootPath) return [];
      const locations: monaco.languages.Location[] = [];
      const byFile = new Map<string, SurfaceSymbolLocation[]>();
      for (const loc of result.locations.filter((loc) => includeDeclaration || loc.kind !== "definition")) byFile.set(loc.path, [...(byFile.get(loc.path) ?? []), loc]);
      // Bound concurrency on SSH. Always reuse an existing host-bound buffer;
      // never replace a dirty model with disk content fetched for Peek.
      const evictPeekPreviewModels = (maxKeep: number) => {
        const openKeys = new Set(
          tabsRef.current
            .filter((tab): tab is OpenFileTab => tab.kind === "file")
            .map((tab) => getSourceModelKey(tab)),
        );
        const resultKeys = new Set([...byFile.keys()].map(path => getBufferKey(context.hostId, path)));
        const { retained, evicted } = prunePeekModelCache(peekPreviewModelKeysRef.current, openKeys, resultKeys, maxKeep);
        peekPreviewModelKeysRef.current = retained;
        for (const oldestKey of evicted) {
          const stale = sourceModelsRef.current.get(oldestKey);
          if (stale) {
            navigationModelsRef.current.delete(stale.uri.toString());
            if (!stale.isDisposed()) stale.dispose();
            sourceModelsRef.current.delete(oldestKey);
          }
        }
      };
      const files = [...byFile];
      for (let i = 0; i < files.length; i += 6) {
        if (token.isCancellationRequested) break;
        await Promise.all(files.slice(i, i + 6).map(async ([path, matches]) => {
          const key = getBufferKey(context.hostId, path);
          let target = sourceModelsRef.current.get(key);
          if (!target || target.isDisposed()) {
            const read = await window.moshi.invoke<RemoteFileContent>(ipcChannels.remoteFileRead, { hostId: context.hostId, path }).catch(() => null);
            if (!read || read.kind === "binary" || read.kind === "too-large" || token.isCancellationRequested || navigationContextRef.current.hostId !== context.hostId || navigationContextRef.current.rootPath !== context.rootPath) return;
            target = getOrCreateSourceModel(key, read.content ?? "", detectMonacoLanguage(path));
            const openKeys = new Set(
              tabsRef.current
                .filter((tab): tab is OpenFileTab => tab.kind === "file")
                .map((tab) => getSourceModelKey(tab)),
            );
            if (!openKeys.has(key)) {
              peekPreviewModelKeysRef.current = [
                ...peekPreviewModelKeysRef.current.filter((k) => k !== key),
                key,
              ];
            }
          }
          navigationModelsRef.current.set(target.uri.toString(), { hostId: context.hostId, path });
          for (const loc of matches) locations.push({ uri: target.uri, range: new monaco.Range(loc.line, loc.column, loc.line, loc.column + symbol.length) });
        }));
      }
      evictPeekPreviewModels(12);
      return token.isCancellationRequested ? [] : locations;
    };
    const disposables: monaco.IDisposable[] = [];
    for (const lang of ["c", "cpp", "objective-c", "objective-cpp", "cuda-cpp", "java", "python", "go", "rust", "typescript", "javascript", "typescriptreact", "javascriptreact", "csharp", "php", "ruby", "swift", "kotlin"]) {
      const selector = { language: lang, scheme: "moshi-src", exclusive: settings.lspEnabled && running.has(serverLanguageFor(lang)) };
      disposables.push(monaco.languages.registerDefinitionProvider(selector, { provideDefinition: (model, position, token) => provide(model, position, false, token) }));
      if (settings.lspEnabled) {
        disposables.push(monaco.languages.registerCompletionItemProvider(selector, {
          triggerCharacters: [".", ":", ">"],
          async provideCompletionItems(model, position, _context, token) {
            const req = await lspRequest(model, position);
            if (!req || token.isCancellationRequested) return;
            const items = await window.moshi.invoke<LspCompletionItem[]>(ch.lspCompletion, req).catch(() => []);
            if (token.isCancellationRequested || !items?.length) return;
            const word = model.getWordUntilPosition(position);
            const range = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn);
            return { suggestions: items.map(item => ({
              label: item.label, detail: item.detail, documentation: item.documentation, sortText: item.sortText, filterText: item.filterText,
              kind: lspCompletionKind(item.kind), insertText: item.insertText ?? item.label,
              insertTextRules: item.insertTextFormat === 2 ? monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet : undefined,
              range: item.range ? editorRange(item.range) : range,
              additionalTextEdits: item.additionalTextEdits?.map(edit => ({ range: editorRange(edit), text: edit.newText })),
            })) };
          },
        }), monaco.languages.registerHoverProvider(selector, {
          async provideHover(model, position, token) {
            const req = await lspRequest(model, position);
            if (!req || token.isCancellationRequested) return;
            const result = await window.moshi.invoke<LspHoverResult | null>(ch.lspHover, req).catch(() => null);
            if (result && !token.isCancellationRequested) return { contents: [{ value: result.contents }], range: result.range && editorRange(result.range) };
          },
        }), monaco.languages.registerDocumentFormattingEditProvider(selector, {
          displayName: "ELO LSP",
          async provideDocumentFormattingEdits(model, options, token) {
            const req = await lspRequest(model);
            if (!req || token.isCancellationRequested) return;
            const edits = await window.moshi.invoke<LspTextEdit[]>(ch.lspFormat, { ...req, ...options }).catch(() => []);
            return token.isCancellationRequested ? [] : edits.map(edit => ({ range: editorRange(edit), text: edit.newText }));
          },
        }), monaco.languages.registerRenameProvider(selector, {
          async provideRenameEdits(model, position, newName, token) {
            const req = await lspRequest(model, position);
            if (!req || token.isCancellationRequested) return;
            const request = { ...req, newName };
            const preview = await window.moshi.invoke<LspRenamePreview | null>(ch.lspRenamePreview, request);
            if (!preview?.totalEdits || token.isCancellationRequested || hostIdRef.current !== req.hostId ||
                normalizePath(workspacePathRef.current ?? "") !== req.rootPath) return;
            setRenameProposal({ request, preview });
            return { edits: [] };
          },
        }));
      }
      disposables.push(monaco.languages.registerReferenceProvider(selector, { provideReferences: (model, position, context, token) => provide(model, position, true, token, context.includeDeclaration) }));
    }
    disposables.push(monaco.editor.registerEditorOpener({ openCodeEditor: (_source, resource, selection) => {
      const target = navigationModelsRef.current.get(resource.toString());
      if (!target || target.hostId !== navigationContextRef.current.hostId) return false;
      const line = selection ? ("lineNumber" in selection ? selection.lineNumber : selection.startLineNumber) : 1;
      const column = selection ? ("column" in selection ? selection.column : selection.startColumn) : 1;
      navigateToLocation({ ...target, line, column, mode: "source" });
      return true;
    } }));
    return () => { for (const disposable of disposables) disposable.dispose(); };
  }, [getOrCreateSourceModel, navigateToLocation, lookupSymbol, lspRequest, settings.lspEnabled, runningLanguages]);

  // Settings-driven VS Code shortcuts capture handler (Refactor #7)
  const handleSurfaceKeyDownCapture = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const native = e.nativeEvent;
      if (native.isComposing) return;
      if (matchesCodeShortcut(native, "Meta+Shift+P")) {
        e.preventDefault(); e.stopPropagation(); setPaletteOpen(true); return;
      }
      const inSecondary = (e.target as Element).closest(".monaco-code__split-secondary");
      if (inSecondary) {
        if (activeSecondaryTabId && matchesCodeShortcut(native, settingsRef.current.shortcuts.closeTab)) {
          e.preventDefault(); e.stopPropagation(); requestClose([activeSecondaryTabId], "secondary"); return;
        }
        if (matchesCodeShortcut(native, settingsRef.current.shortcuts.saveFile) && activeSecondaryTabId) {
          e.preventDefault(); e.stopPropagation(); void saveFileByTabId(activeSecondaryTabId);
        }
        return;
      }
      const inFormInput = isEditableInputElement(e.target) && !(e.target as Element).closest(".monaco-editor .inputarea");
      const sc = settingsRef.current.shortcuts;

      // Always allow Save File
      if (matchesCodeShortcut(native, sc.saveFile)) {
        e.preventDefault();
        e.stopPropagation();
        void saveActiveFile();
        return;
      }

      if (inFormInput) return;
      if (matchesCodeShortcut(native, "Alt+Shift+F")) {
        e.preventDefault(); e.stopPropagation();
        void getActiveCodeEditor()?.getAction("editor.action.formatDocument")?.run(); return;
      }
      let navigationAction: string | undefined;
      if (native.metaKey && !native.altKey && !native.shiftKey && native.code === "KeyT") navigationAction = "workspace";
      if (native.altKey && !native.metaKey && native.code === "KeyO") navigationAction = "header";
      if (native.altKey && !native.metaKey && native.code === "KeyH") navigationAction = "history";
      if (native.altKey && native.shiftKey && native.key === "F12") navigationAction = "references";
      if (native.ctrlKey && !native.metaKey && !native.shiftKey && native.code === "KeyG") navigationAction = "peekReferences";
      if (navigationAction) { e.preventDefault(); e.stopPropagation(); navigationActionsRef.current[navigationAction]?.(); return; }

      if (matchesCodeShortcut(native, sc.inlineAi)) {
        e.preventDefault();
        e.stopPropagation();
        openInlineAiBox();
        return;
      }

      if (matchesCodeShortcut(native, sc.addToContext)) {
        e.preventDefault();
        e.stopPropagation();
        addCurrentToContextCapsules();
        return;
      }

      if (matchesCodeShortcut(native, sc.quickOpen)) {
        e.preventDefault();
        e.stopPropagation();
        void openQuickOpenModal();
        return;
      }

      if (matchesCodeShortcut(native, sc.goToSymbol)) {
        e.preventDefault();
        e.stopPropagation();
        setQuickOpenOpen(false);
        setGoToLineOpen(false);
        setSymbolModalQuery("");
        setSymbolModalIndex(0);
        setSymbolModalOpen(true);
        return;
      }

      if (matchesCodeShortcut(native, sc.goToLine)) {
        e.preventDefault();
        e.stopPropagation();
        setQuickOpenOpen(false);
        setSymbolModalOpen(false);
        setGoToLineValue(String(cursorPos.line));
        setGoToLineOpen(true);
        return;
      }

      if (matchesCodeShortcut(native, sc.findReferences)) {
        e.preventDefault();
        e.stopPropagation();
        void triggerFindReferences();
        return;
      }

      if (matchesCodeShortcut(native, sc.goToDefinition)) {
        e.preventDefault();
        e.stopPropagation();
        const ed = getActiveCodeEditor();
        const pos = ed?.getPosition();
        if (ed && pos) void triggerGoToDefinition(ed, pos);
        return;
      }

      if (matchesCodeShortcut(native, sc.navigateBack)) {
        e.preventDefault();
        e.stopPropagation();
        handleGoBack();
        return;
      }

      if (matchesCodeShortcut(native, sc.navigateForward)) {
        e.preventDefault();
        e.stopPropagation();
        handleGoForward();
        return;
      }

      if (matchesCodeShortcut(native, sc.nextDiff)) {
        e.preventDefault();
        e.stopPropagation();
        navigateDiffHunk("next");
        return;
      }

      if (matchesCodeShortcut(native, sc.prevDiff)) {
        e.preventDefault();
        e.stopPropagation();
        navigateDiffHunk("prev");
        return;
      }

      if (matchesCodeShortcut(native, sc.toggleSidebar)) {
        e.preventDefault();
        e.stopPropagation();
        setDrawerOpen((v) => !v);
        return;
      }

      if (matchesCodeShortcut(native, sc.closeTab)) {
        if (activeTabIdRef.current) {
          e.preventDefault();
          e.stopPropagation();
          closeTab(activeTabIdRef.current);
        }
        return;
      }

      if (matchesCodeShortcut(native, sc.globalSearch)) {
        e.preventDefault();
        e.stopPropagation();
        const ed = getActiveCodeEditor();
        const sel = ed?.getSelection();
        const model = ed?.getModel();
        const selText =
          sel && !sel.isEmpty() && model ? model.getValueInRange(sel).split("\n")[0].trim() : undefined;
        if (onOpenGlobalSearch) {
          onOpenGlobalSearch(selText);
        } else {
          setDrawerOpen(true);
          setSidebarView("search");
          if (selText) setSearchQuery(selText);
          window.requestAnimationFrame(() => searchInputRef.current?.focus());
        }
      }
    },
    [
      addCurrentToContextCapsules,
      activeSecondaryTabId,
      requestClose,
      saveFileByTabId,
      closeTab,
      cursorPos.line,
      getActiveCodeEditor,
      handleGoBack,
      handleGoForward,
      navigateDiffHunk,
      onOpenGlobalSearch,
      openInlineAiBox,
      openQuickOpenModal,
      saveActiveFile,
      triggerFindReferences,
      triggerGoToDefinition,
    ],
  );

  // Resizable sidebar drag handler
  const startDrawerResize = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      const startX = e.clientX;
      const startW = drawerWidth;
      const onMove = (ev: MouseEvent) => {
        const nextW = Math.max(190, Math.min(380, startW + (ev.clientX - startX)));
        setDrawerWidth(nextW);
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    [drawerWidth],
  );

  // Resizable split-editor divider drag handler
  const startSplitResize = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const container = splitContainerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const onMove = (ev: MouseEvent) => {
      if (rect.width <= 0) return;
      const ratio = (ev.clientX - rect.left) / rect.width;
      setSplitRatio(Math.max(0.28, Math.min(0.75, ratio)));
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }, []);

  // Tree folder toggle
  const toggleFolder = useCallback(
    (dirPath: string) => {
      const normalized = normalizePath(dirPath);
      setExpandedDirs((prev) => {
        const nextOpen = !prev[normalized];
        if (nextOpen && !dirListings[normalized] && !loadingDirs[normalized]) {
          void loadDirectory(normalized);
        }
        return { ...prev, [normalized]: nextOpen };
      });
    },
    [dirListings, loadDirectory, loadingDirs],
  );

  const menuLabel = (zh: string, en: string) => language === "zh-CN" ? zh : en;
  const scopeCurrent = () => hostId === hostIdRef.current && workspacePath === workspacePathRef.current;
  const [selectedEntry, setSelectedEntry] = useState<string>();
  const treeRoot = useRef<HTMLDivElement>(null);
  const [locatePath, setLocatePath] = useState<string>();
  useEffect(() => {
    if (!locatePath || sidebarView !== "files") return;
    const row = Array.from(treeRoot.current?.querySelectorAll<HTMLButtonElement>("[data-entry]") ?? [])
      .find(button => button.dataset.entry === locatePath);
    if (row) { row.scrollIntoView({ block: "nearest" }); row.focus(); setLocatePath(undefined); }
  }, [dirListings, expandedDirs, drawerOpen, sidebarView, locatePath]);
  useEffect(() => {
    setExplorerEdit(null); setContextMenu(null); setSelectedEntry(undefined); setLocatePath(undefined);
    setStashes([]); setTags([]); setWorktrees([]);
    closingBuffers.current.clear();
    setClosingIds([]); setDiskComparison(null); setGitInlinePanel(null); setStashDetail(null);
    setLocalHostId(undefined);
    let live = true;
    if (hostId) void window.moshi?.invoke<AppSnapshot>(ipcChannels.snapshotGet).then(snapshot => {
      const record = snapshot?.hosts.find(entry => entry.host.id === hostId)?.host;
      if (live && record && isLocalHost(record, window.moshi.localUser)) setLocalHostId(hostId);
    }).catch(() => {});
    return () => { live = false; };
  }, [hostId, workspacePath]);
  useEffect(() => {
    if (!contextMenu) return;
    const outside = (event: MouseEvent) => { if (!(event.target as Element).closest("[data-code-cascade]")) closeContextMenu(); };
    window.addEventListener("mousedown", outside);
    return () => window.removeEventListener("mousedown", outside);
  }, [contextMenu, closeContextMenu]);
  const ownedTreePath = (path: string) => !!workspacePath && path !== normalizePath(workspacePath) && isPathWithinWorkspaceRoot(path, workspacePath);
  function revealTree(path: string) {
    if (!workspacePath || !ownedTreePath(path)) return;
    setDrawerOpen(true); setSidebarView("files"); setSelectedEntry(path);
    const parents: Record<string, boolean> = {};
    for (let dir = parentDirectory(path); isPathWithinWorkspaceRoot(dir, workspacePath); dir = parentDirectory(dir)) {
      parents[dir] = true;
      if (!dirListings[dir]) void loadDirectory(dir);
      if (dir === normalizePath(workspacePath)) break;
    }
    setExpandedDirs(prev => ({ ...prev, ...parents }));
    setLocatePath(path);
  }
  // Release models only after both editor groups have detached during the committed render.
  useEffect(() => {
    for (const [id, tab] of retiredTabs.current) {
      if (tabs.some(open => open.id === id)) { retiredTabs.current.delete(id); continue; }
      const key = getSourceModelKey(tab);
      if (!fileTabs.some(open => getSourceModelKey(open) === key)) {
        const model = sourceModelsRef.current.get(key);
        if (model && !model.isDisposed() && !model.isAttachedToEditor()) {
          navigationModelsRef.current.delete(model.uri.toString());
          model.dispose();
          sourceModelsRef.current.delete(key);
        }
        lastSavedContentRef.current.delete(key);
        blockedSaves.current.delete(key);
        pendingDiskReads.current.delete(key);
        recentWrites.current.delete(key);
        window.clearTimeout(autoSaveTimersRef.current.get(key));
        autoSaveTimersRef.current.delete(key);
        setDiskConflicts(prev => {
          if (!prev[key]) return prev;
          const next = { ...prev }; delete next[key]; return next;
        });
      }
      const original = originalModelsRef.current.get(id);
      if (original && !original.isDisposed() && !original.isAttachedToEditor()) {
        original.dispose(); originalModelsRef.current.delete(id);
      }
      retiredTabs.current.delete(id);
    }
    for (const id of movedTabs.current) {
      const tab = fileTabs.find(open => open.id === id);
      if (!tab) continue;
      movedTabs.current.delete(id);
      if (tab.loading) void openFile(tab.path, { hostId: tab.hostId, mode: tab.mode, activate: false, forceReloadDiff: tab.mode === "diff" });
      else if (settingsRef.current.autoSave && tab.dirty && !tab.isDeleted) void saveFileByTabId(id, true);
    }
  }, [tabs, fileTabs, openFile, saveFileByTabId]);
  async function moveOrDelete(oldPath: string, newPath?: string) {
    if (!hostId || !ownedTreePath(oldPath) || (newPath && (!ownedTreePath(newPath) || isPathWithinWorkspaceRoot(newPath, oldPath)))) return;
    if (!newPath && !window.confirm(menuLabel("删除 ", "Delete ") + oldPath + "?")) return;
    const affected = (tab: OpenTab): tab is OpenFileTab => isFileTab(tab) && tab.hostId === hostId && !tab.revision && isPathWithinWorkspaceRoot(tab.path, oldPath);
    const files = tabsRef.current.filter(affected);
    if (newPath && tabsRef.current.some(tab => isFileTab(tab) && !tab.revision && tab.hostId === hostId &&
        !isPathWithinWorkspaceRoot(tab.path, oldPath) && isPathWithinWorkspaceRoot(tab.path, newPath)))
      throw new Error(menuLabel("目标路径已有打开的文件", "The destination already has an open buffer"));
    const keys = new Set(files.map(getSourceModelKey));
    if ([...keys].some(key => movingBuffers.current.has(key))) return;
    for (const key of keys) {
      movingBuffers.current.add(key);
      pendingDiskReads.current.delete(key);
      window.clearTimeout(autoSaveTimersRef.current.get(key)); autoSaveTimersRef.current.delete(key);
    }
    try {
      await Promise.all([...keys].map(key => saveQueuesRef.current.get(key)));
      await window.moshi.invoke(newPath ? ch.entryRename : ch.entryDelete,
        newPath ? { hostId, oldPath, newPath } : { hostId, path: oldPath, useTrash: true });
      const moved = new Map<string, OpenFileTab>();
      for (const tab of tabsRef.current.filter(affected)) {
        const key = getSourceModelKey(tab);
        const sourceModel = sourceModelsRef.current.get(key);
        const content = sourceModel ? bufferText(sourceModel) : tab.content;
        const savedContent = lastSavedContentRef.current.get(key) ?? tab.savedContent;
        if (!newPath) { moved.set(tab.id, { ...tab, content, savedContent, dirty: content !== savedContent, isDeleted: true }); continue; }
        const path = newPath + tab.path.slice(oldPath.length);
        const id = makeTabId(path, tab.mode, undefined, undefined, tab.hostId);
        const nextKey = getBufferKey(tab.hostId, path);
        lastSavedContentRef.current.set(nextKey, savedContent);
        const cached = sourceModelsRef.current.get(nextKey);
        if (cached && !cached.isDisposed()) replaceBufferText(cached, content);
        moved.set(tab.id, { ...tab, id, path, name: getBaseName(path), content, savedContent, dirty: content !== savedContent,
          loading: !tab.sourceLoaded && !tab.diffLoaded, language: detectMonacoLanguage(path), relativePath: getRelativePath(path, tab.repositoryPath ?? workspacePath) });
        const view = views.current.get(tab.id);
        if (view) views.current.set(id, view);
        if (blockedSaves.current.has(key)) { setDiskConflict(nextKey, true); setDiskConflict(key, false); }
        retiredTabs.current.set(tab.id, tab);
        movedTabs.current.add(id);
      }
      setTabs(prev => prev.map(tab => moved.get(tab.id) ?? tab));
      const newId = (id: string | null) => id ? moved.get(id)?.id ?? id : null;
      setActiveTabId(newId); setActiveSecondaryTabId(newId);
      setSecondaryTabIds(ids => ids.map(id => newId(id)!));
      setSecondaryOnlyIds(ids => ids.map(id => newId(id)!));
      fileListCacheRef.current = null;
      if (scopeCurrent()) {
        void loadDirectory(parentDirectory(oldPath));
        if (newPath) { void loadDirectory(parentDirectory(newPath)); revealTree(newPath); }
        void refreshGitStatus(false);
      }
    } catch (error) {
      for (const tab of files) if (settingsRef.current.autoSave && isBufferDirty(tab) && !autoSaveTimersRef.current.has(getSourceModelKey(tab))) {
        const key = getSourceModelKey(tab);
        autoSaveTimersRef.current.set(key, window.setTimeout(() => { autoSaveTimersRef.current.delete(key); void saveFileByTabId(tab.id, true); }, 900));
      }
      throw error;
    } finally {
      for (const key of keys) movingBuffers.current.delete(key);
    }
  }
  async function submitExplorerEdit(edit: ExplorerEdit) {
    if (!hostId || !workspacePath) return;
    const name = edit.value;
    if (!name.trim() || name === "." || name === ".." || /[\/\0\n\r]/u.test(name)) throw new Error(menuLabel("请输入有效名称", "Enter a valid name"));
    const path = joinPosix(edit.kind === "rename" ? parentDirectory(edit.path) : edit.path, name);
    if (edit.kind === "rename") {
      if (edit.path !== path) await moveOrDelete(edit.path, path);
    } else {
      await window.moshi.invoke(edit.kind === "file" ? ch.fileCreate : ch.dirCreate, { hostId, path });
      if (!scopeCurrent()) return;
      fileListCacheRef.current = null;
      await loadDirectory(edit.path);
      revealTree(path);
      if (edit.kind === "file") void openFile(path);
    }
    setExplorerEdit(null);
  }
  const copyPath = (path: string) => { void navigator.clipboard.writeText(path).catch(actionError); };
  function explorerMenu(event: React.MouseEvent<HTMLButtonElement>, path: string, dir: boolean) {
    event.preventDefault(); setSelectedEntry(path);
    const parent = dir ? path : parentDirectory(path);
    setContextMenu({ anchor: event.currentTarget, items: [
      { label: menuLabel("新建文件", "New File"), action: () => setExplorerEdit({ kind: "file", path: parent, value: "" }) },
      { label: menuLabel("新建文件夹", "New Folder"), action: () => setExplorerEdit({ kind: "folder", path: parent, value: "" }) },
      { label: menuLabel("重命名", "Rename"), action: () => setExplorerEdit({ kind: "rename", path, value: getBaseName(path) }) },
      { label: menuLabel("删除", "Delete"), action: () => void moveOrDelete(path).catch(actionError) }, null,
      { label: menuLabel("复制路径", "Copy Path"), action: () => copyPath(path) },
      { label: menuLabel("复制相对路径", "Copy Relative Path"), action: () => copyPath(getRelativePath(path, workspacePath)) },
      { label: menuLabel("在此文件夹中搜索", "Find in Folder"), action: () => {
        setSearchInclude(parent === workspacePath ? "" : getRelativePath(parent, workspacePath) + "/**");
        activateSidebarView("search");
      } },
      ...(localHostId === hostId && hostId ? [{ label: menuLabel("在 Finder 中显示", "Reveal in Finder"),
        action: () => void window.moshi.invoke(ch.revealInFinder, { hostId, path }).catch(actionError) }] : []),
    ] });
  }
  function tabEvents(tab: OpenTab, group: "primary" | "secondary" = "primary") {
    return {
      draggable: true,
      onDragEnd: () => setDraggingTab(false),
      onDragStart: (event: React.DragEvent) => { setDraggingTab(isFileTab(tab)); event.dataTransfer.setData(tabDragType, tab.id); event.dataTransfer.effectAllowed = "copyMove"; },
      onDragOver: (event: React.DragEvent) => { if (event.dataTransfer.types.includes(tabDragType)) event.preventDefault(); },
      onDrop: (event: React.DragEvent) => {
        const id = event.dataTransfer.getData(tabDragType);
        if (!id || id === tab.id) return;
        event.preventDefault(); event.stopPropagation(); setDraggingTab(false);
        if (group === "secondary") {
          if (!secondaryTabIds.includes(id)) { if (fileTabs.some(item => item.id === id)) focusSecondary(id); return; }
          setSecondaryTabIds(ids => { const next = [...ids]; next.splice(ids.indexOf(tab.id), 0, next.splice(ids.indexOf(id), 1)[0]); return next; });
          return;
        }
        setSecondaryOnlyIds(ids => ids.filter(tabId => tabId !== id));
        setTabs(prev => {
          const from = prev.findIndex(item => item.id === id), to = prev.findIndex(item => item.id === tab.id);
          if (from < 0 || to < 0) return prev;
          const next = [...prev]; next.splice(to, 0, next.splice(from, 1)[0]); return next;
        });
      },
      onContextMenu: (event: React.MouseEvent<HTMLElement>) => {
        event.preventDefault();
        const members = group === "primary" ? primaryTabs : secondaryTabIds.flatMap(id => fileTabs.filter(item => item.id === id));
        const index = members.findIndex(item => item.id === tab.id);
        setContextMenu({ anchor: event.currentTarget, items: [
          { label: menuLabel("关闭", "Close"), action: () => requestClose([tab.id], group) },
          { label: menuLabel("关闭其他", "Close Others"), action: () => requestClose(members.filter(item => item.id !== tab.id).map(item => item.id), group) },
          { label: menuLabel("关闭右侧", "Close to the Right"), action: () => requestClose(members.slice(index + 1).map(item => item.id), group) },
          { label: menuLabel("关闭已保存", "Close Saved"), action: () => requestClose(members.filter(item => !isFileTab(item) || (!item.dirty && !isBufferDirty(item))).map(item => item.id), group) },
          ...(isFileTab(tab) ? [null,
            { label: menuLabel("复制路径", "Copy Path"), action: () => copyPath(tab.path) },
            { label: menuLabel("复制相对路径", "Copy Relative Path"), action: () => copyPath(getRelativePath(tab.path, workspacePath)) },
            { label: menuLabel("在文件树中定位", "Reveal in Explorer"), disabled: tab.hostId !== hostId, action: () => revealTree(tab.path) },
          ] : []),
        ] });
      },
    };
  }
  const secondaryDrop = {
    onDragOver: (event: React.DragEvent) => { if (event.dataTransfer.types.includes(tabDragType)) event.preventDefault(); },
    onDrop: (event: React.DragEvent) => {
      const id = event.dataTransfer.getData(tabDragType);
      if (fileTabs.some(tab => tab.id === id)) { event.preventDefault(); setDraggingTab(false); setSplitOpen(true); focusSecondary(id); }
    },
  };
  function folderDrop(dir: string) {
    return {
      onDragOver: (event: React.DragEvent) => { if (event.dataTransfer.types.includes(entryDragType)) event.preventDefault(); },
      onDrop: (event: React.DragEvent) => {
        const data = event.dataTransfer.getData(entryDragType);
        if (!data) return;
        event.preventDefault(); event.stopPropagation();
        try {
          const entry = JSON.parse(data);
          if (entry.hostId === hostId && entry.root === workspacePath && typeof entry.path === "string" && ownedTreePath(entry.path))
            void moveOrDelete(entry.path, joinPosix(dir, getBaseName(entry.path))).catch(actionError);
        } catch { /* Ignore drags from unrelated surfaces. */ }
      },
    };
  }

  // Recursive file tree renderer with 1px indent guides & Git M/A/? indicators
  const renderTreeNodes = (dirPath: string, depth: number): React.JSX.Element[] => {
    const normalized = normalizePath(dirPath);
    if (treeErrors[normalized]) {
      return [
        <div key={`${normalized}::__error`} className="monaco-code__drawer-empty" role="alert">
          <p>{directoryErrorMessage(treeErrors[normalized], language)}</p>
          <button type="button" className="monaco-code__btn" title={normalized} disabled={loadingDirs[normalized]}
            onClick={() => void loadDirectory(normalized)}>{menuLabel("重试", "Retry")}</button>
        </div>,
      ];
    }
    const entries = dirListings[normalized];
    if (!entries) return [];

    const nodes: React.JSX.Element[] = [];
    for (const entry of entries) {
      const entryPath = normalizePath(entry.path);
      const isDir = entry.kind === "directory";
      const isExpanded = Boolean(expandedDirs[entryPath]);
      const isLoading = Boolean(loadingDirs[entryPath]);
      const isSelected = entryPath === selectedEntry || Boolean(
        activeFileTab && activeFileTab.path === entryPath && activeFileTab.mode === "source" && !activeFileTab.revision,
      );
      const gitBadge = !isDir ? gitFileBadgeMap.get(entryPath) : undefined;
      const hasDirtyChild = isDir && gitDirtyFolders.has(entryPath);

      nodes.push(
        <button
          key={entryPath}
          type="button"
          className={`monaco-code__tree-row${isSelected ? " monaco-code__tree-row--active" : ""}${
            gitBadge ? ` monaco-code__tree-row--git-${gitBadge.tone}` : ""
          }`}
          style={{ paddingLeft: `${8 + depth * 14}px` }}
          title={entry.path}
          data-entry={entryPath}
          draggable
          onDragStart={event => { event.dataTransfer.setData(entryDragType, JSON.stringify({ hostId, root: workspacePath, path: entryPath })); event.dataTransfer.effectAllowed = "move"; }}
          {...(isDir ? folderDrop(entryPath) : {})}
          onContextMenu={event => explorerMenu(event, entryPath, isDir)}
          onClick={() => {
            setSelectedEntry(entryPath);
            if (isDir) {
              toggleFolder(entryPath);
            } else {
              void openFile(entryPath, { mode: "source", openInSecondaryOnly: splitOpen && focusedGroup.current === "secondary" });
            }
          }}
        >
          {depth > 0 ? (
            <span className="monaco-code__tree-guides" aria-hidden="true">
              {Array.from({ length: depth }, (_, i) => (
                <span
                  key={i}
                  className="monaco-code__tree-guide"
                  style={{ left: `${13 + i * 14}px` }}
                />
              ))}
            </span>
          ) : null}
          <span className="monaco-code__tree-twist">
            {isDir ? <ChevronIcon open={isExpanded} /> : null}
          </span>
          <span className={`monaco-code__tree-icon${isDir ? " monaco-code__tree-icon--dir" : ""}`}>
            <FileTypeIcon name={entry.name} isDir={isDir} open={isExpanded} />
          </span>
          <span className="monaco-code__tree-name">{entry.name}</span>
          {isLoading ? (
            <span className="monaco-code__tree-spin" />
          ) : gitBadge ? (
            <span className={`monaco-code__tree-git monaco-code__tree-git--${gitBadge.tone}`}>
              {gitBadge.code}
            </span>
          ) : hasDirtyChild ? (
            <span className="monaco-code__tree-dirty-dot" />
          ) : null}
        </button>,
      );

      if (isDir && isExpanded) {
        const childEntries = dirListings[entryPath];
        if (!treeErrors[entryPath] && childEntries && childEntries.length === 0 && !isLoading) {
          nodes.push(
            <div
              key={`${entryPath}::__empty`}
              className="monaco-code__tree-empty"
              style={{ paddingLeft: `${28 + depth * 14}px` }}
            >
              {t.emptyDir}
            </div>,
          );
        } else {
          nodes.push(...renderTreeNodes(entryPath, depth + 1));
        }
      }
    }
    return nodes;
  };

  const rootNormalized = workspacePath ? normalizePath(workspacePath) : null;
  const breadcrumbParts = useMemo(() => {
    if (!activeFileTab) return [];
    const rel = getRelativePath(activeFileTab.path, workspacePath);
    return rel.split("/").filter(Boolean);
  }, [activeFileTab, workspacePath]);

  const activeIsWorkingTreeGitDiff = Boolean(
    activeFileTab &&
      activeFileTab.mode === "diff" &&
      !activeFileTab.revision &&
      activeFileTab.repositoryPath &&
      activeFileTab.relativePath &&
      !activeFileTab.relativePath.startsWith("/"),
  );

  const activeFileHasGitChange = Boolean(
    activeFileTab && !activeFileTab.revision && gitFileBadgeMap.has(normalizePath(activeFileTab.path)),
  );

  const closeGitMenu = useCallback(() => setGitMenuOpen(false), []);
  const activeGitChange = gitChanges.find(change => change.path === activeFileTab?.relativePath);
  const gitUnavailable = !hostId || !effectiveGitStatus?.repositoryPath || Boolean(gitBusyKey);
  const gitActionItem = (label: string, kind: Parameters<typeof runGitAction>[0]): CodeMenuItem => ({ label, disabled: gitUnavailable, action: () => { void runGitAction(kind); } });
  const checkoutItem: CodeMenuItem = { label: menuLabel("签出到...", "Checkout to..."), disabled: gitUnavailable, action: () => { setGitChangesOpen(true); setGitBranchFilter(""); setGitInlinePanel("checkout"); } };
  const gitPanelNames = {
    "delete-branch": menuLabel("删除分支", "Delete Branch"), "rename-branch": menuLabel("重命名分支", "Rename Branch"),
    merge: menuLabel("合并分支", "Merge Branch"), rebase: menuLabel("变基到分支", "Rebase onto Branch"),
    tags: menuLabel("标记", "Tags"), worktrees: menuLabel("工作树", "Worktrees"),
  };
  const gitMenuItems: Array<CodeMenuItem | null> = [
    { label: menuLabel("查看和排序", "View & Sort"), children: [
      ...(["list", "tree"] as const).map((mode) => ({ label: mode === "list" ? t.gitViewList : t.gitViewTree, checked: gitViewMode === mode, action: () => setGitViewMode(mode) })), null,
      ...(["path", "name", "status"] as const).map((mode) => ({ label: mode === "path" ? t.gitSortPath : mode === "name" ? t.gitSortName : t.gitSortStatus, checked: gitSortMode === mode, action: () => setGitSortMode(mode) })),
    ] }, null,
    gitActionItem(menuLabel("拉取", "Pull"), "pull"), gitActionItem(menuLabel("推送", "Push"), "push"), checkoutItem, gitActionItem(menuLabel("抓取", "Fetch"), "fetch"), null,
    { label: menuLabel("提交", "Commit"), children: [
      { label: menuLabel("提交", "Commit"), disabled: gitUnavailable || committing || !commitMessage.trim() || !stagedChanges.length, action: () => { void handleGitCommit(); } },
      gitActionItem(t.gitCommitAmend, "amend"), gitActionItem(t.gitUndoLastCommit, "undo"),
    ] },
    { label: menuLabel("更改", "Changes"), children: [
      { label: t.gitStageAllChanges, disabled: gitUnavailable || !unstagedChanges.length, action: () => { void runGitMutation("stage"); } },
      { label: t.gitUnstageAllChanges, disabled: gitUnavailable || !stagedChanges.length, action: () => { void runGitMutation("unstage"); } },
      { label: menuLabel("放弃所有未暂存更改", "Discard All Unstaged Changes"), disabled: gitUnavailable || !unstagedChanges.length, action: () => {
        if (window.confirm(menuLabel("放弃所有未暂存更改？此操作无法撤销。", "Discard all unstaged changes? This cannot be undone."))) {
          void (async () => { for (const change of unstagedChanges) await runGitMutation("discard", change.path); })();
        }
      } },
    ] },
    { label: menuLabel("拉取，推送", "Pull, Push"), children: [gitActionItem(menuLabel("同步 (拉取并推送)", "Sync (Pull then Push)"), "sync"), gitActionItem(menuLabel("拉取", "Pull"), "pull"), gitActionItem(menuLabel("推送", "Push"), "push"), gitActionItem(menuLabel("抓取", "Fetch"), "fetch")] },
    { label: menuLabel("分支", "Branch"), children: [{ label: menuLabel("创建分支...", "Create Branch..."), disabled: gitUnavailable, action: () => { setGitChangesOpen(true); setGitNewBranchName(""); setGitInlinePanel("new-branch"); } }, checkoutItem,
      ...(["delete-branch", "rename-branch", "merge", "rebase"] as const).map(panel => ({ label: gitPanelNames[panel], disabled: gitUnavailable, action: () => showGitPanel(panel) })),
    ] },
    ...(["tags", "worktrees"] as const).map(panel => ({ label: gitPanelNames[panel], children: [{ label: gitPanelNames[panel] + "…", disabled: gitUnavailable, action: () => showGitPanel(panel) }] })),
    { label: menuLabel("远程", "Remote"), children: [gitActionItem(menuLabel("抓取所有远程", "Fetch All Remotes"), "fetch")] },
    { label: menuLabel("存储", "Stash"), children: [gitActionItem(t.gitStashPush, "stash-push"), gitActionItem(t.gitStashPop, "stash-pop")] }, null,
    { label: "Show Commit Graph", action: openGitGraphTab }, { label: "Visualize Repository History", action: openGitGraphTab }, null,
    { label: menuLabel("显示 GIT 输出", "Show Git Output"), checked: gitOutputOpen, action: () => setGitOutputOpen((value) => !value) },
  ];

  const repo = effectiveGitStatus?.repositoryPath;
  function showGitPanel(panel: keyof typeof gitPanelNames) {
    setGitChangesOpen(true); setGitOperand(""); setGitNewBranchName(""); setGitInlinePanel(panel);
  }
  useEffect(() => {
    if (sidebarView !== "git" || !hostId || !repo) return;
    let active = true;
    const payload = { hostId, repositoryPath: repo };
    const failed = (err: unknown) => { if (active) showToast(String(err), "warn"); };
    if (stashesOpen) {
      void window.moshi.invoke<SurfaceGitStashEntry[]>(ch.gitStashList, payload).then(list => { if (active) setStashes(list); }).catch(failed);
    }
    if (gitInlinePanel === "tags") void window.moshi.invoke<string[]>(ch.gitTagList, payload).then(list => { if (active) setTags(list); }).catch(failed);
    if (gitInlinePanel === "worktrees") void window.moshi.invoke<SurfaceGitWorktreeEntry[]>(ch.gitWorktreeList, payload).then(list => { if (active) setWorktrees(list); }).catch(failed);
    return () => { active = false; };
  }, [hostId, repo, sidebarView, gitInlinePanel, stashesOpen, gitListVersion, showToast, effectiveGitStatus]);
  const gitOperationPending = useRef(false);
  async function withGitOperation(label: string, run: () => Promise<SurfaceGitActionResult>) {
    if (!hostId || !repo || gitBusyKey || gitOperationPending.current) return;
    gitOperationPending.current = true;
    setGitBusyKey(label);
    try {
      const result = await run();
      if (!result.ok) throw new Error(result.output);
      appendGitOutput(label, true, result.output);
    } catch (error) {
      appendGitOutput(label, false, String(error));
      throw error;
    } finally {
      if (scopeCurrent()) {
        setStashDetail(null); setGitListVersion(v => v + 1);
        await refreshGitStatus(true);
      }
      gitOperationPending.current = false;
      setGitBusyKey(null);
    }
  }
  function gitOperation(channel: string, payload: Record<string, string>, label: string) {
    return withGitOperation(label, () => window.moshi.invoke<SurfaceGitActionResult>(channel, { hostId, repositoryPath: repo, ...payload }));
  }
  const stashInspection = useRef(0);
  async function inspectStash(ref: string) {
    const request = ++stashInspection.current;
    if (stashDetail?.ref === ref) { setStashDetail(null); return; }
    const files = await window.moshi.invoke<SurfaceGitCompareFile[]>(ch.gitStashShow, { hostId, repositoryPath: repo, stashRef: ref });
    if (scopeCurrent() && request === stashInspection.current) setStashDetail({ ref, files });
  }
  async function applyStash(entry: SurfaceGitStashEntry, action: "Apply" | "Pop" | "Drop") {
    if (!hostId || !repo || gitBusyKey) return;
    if (action === "Drop" && !window.confirm("Drop " + entry.ref + " · " + entry.message + "?")) return;
    const payload = { hostId, repositoryPath: repo, stashRef: entry.ref };
    const checkSelection = async () => {
      const entries = await window.moshi.invoke<SurfaceGitStashEntry[]>(ch.gitStashList, payload);
      if (!scopeCurrent() || !entries.some(item => item.ref === entry.ref && item.date === entry.date && item.message === entry.message))
        throw new Error(menuLabel("储藏列表已变化，请重新选择", "The stash list changed. Review the selected entry."));
    };
    await withGitOperation(action + " " + entry.ref, async () => {
      await checkSelection();
      if (action === "Drop") return window.moshi.invoke<SurfaceGitActionResult>(ch.gitStashDrop, payload);
      if (action === "Pop" && entry.index === 0) return window.moshi.invoke<SurfaceGitActionResult>(ch.gitStashPop, payload);
      const applied = await window.moshi.invoke<SurfaceGitActionResult>(ch.gitStashApply, payload);
      // Pop supports only the latest entry. Drop an older selected ref after its successful application.
      if (action === "Apply" || !applied.ok) return applied;
      await checkSelection();
      return window.moshi.invoke<SurfaceGitActionResult>(ch.gitStashDrop, payload);
    });
  }
  async function editDiskFiles(paths: string[], apply: () => Promise<{ changedPaths: string[] }>) {
    if (!hostId || !scopeCurrent()) return;
    const keys = paths.map(path => getBufferKey(hostId, path));
    if (keys.some(key => movingBuffers.current.has(key))) throw new Error(menuLabel("文件操作进行中", "File operation in progress"));
    keys.forEach(key => movingBuffers.current.add(key));
    let refreshPaths: string[] = [];
    try {
      await Promise.all(keys.map(key => saveQueuesRef.current.get(key)));
      const dirty = tabsRef.current.filter(isFileTab).find(tab => !tab.revision && keys.includes(getSourceModelKey(tab)) && isBufferDirty(tab));
      if (dirty) throw new Error(menuLabel("请先保存更改 · ", "Save changes first · ") + dirty.name);
      if (!scopeCurrent()) return;
      refreshPaths = paths;
      const result = await apply();
      refreshPaths = result.changedPaths;
    } finally {
      keys.forEach(key => movingBuffers.current.delete(key));
      if (scopeCurrent()) await Promise.all(refreshPaths.map(path => reloadDisk(path)));
    }
  }
  async function replaceMatches(file?: string) {
    if (!hostId || !workspacePath || !searchQuery.trim()) return;
    const request = { hostId, rootPath: normalizePath(workspacePath), query: searchQuery.trim(), caseSensitive: searchCaseSensitive,
      regex: searchRegex, wholeWord, includeGlobs: splitGlobs(searchInclude), excludeGlobs: splitGlobs(searchExclude),
      replacement, targetFiles: file ? [{ path: file }] : undefined };
    const preview = await window.moshi.invoke<SurfaceSearchReplaceResult>(ch.searchReplace, { ...request, dryRun: true });
    if (!scopeCurrent()) return;
    if (preview.errors?.length) throw new Error(preview.errors.map(item => item.path + " · " + item.error).join("\n"));
    if (!preview.replacements) { showToast(t.searchNoResults); return; }
    if (!window.confirm(menuLabel(`替换 ${preview.filesChanged} 个文件中的 ${preview.replacements} 处匹配？`,
      `Replace ${preview.replacements} matches in ${preview.filesChanged} files?`))) return;
    await editDiskFiles(preview.changedPaths, async () => {
      const result = await window.moshi.invoke<SurfaceSearchReplaceResult>(ch.searchReplace, { ...request, targetFiles: preview.changedPaths.map(path => ({ path })) });
      if (result.errors?.length) showToast(result.errors.map(item => item.path + " · " + item.error).join("\n"), "warn");
      return result;
    });
    if (scopeCurrent()) void runSidebarSearch(searchQuery, searchCaseSensitive, searchRegex);
  }
  async function confirmRename() {
    if (!renameProposal || !scopeCurrent()) return;
    const { request, preview } = renameProposal;
    if (request.hostId !== hostId || request.rootPath !== normalizePath(workspacePath ?? "")) return;
    const latest = await window.moshi.invoke<LspRenamePreview | null>(ch.lspRenamePreview, request);
    if (!scopeCurrent()) return;
    if (!latest?.totalEdits) { setRenameProposal(null); throw new Error(menuLabel("没有可应用的修改", "No edits to apply")); }
    if (JSON.stringify(latest.editsByFile) !== JSON.stringify(preview.editsByFile)) {
      setRenameProposal({ request, preview: latest });
      throw new Error(menuLabel("修改已变化，请复核预览", "Edits changed. Review the updated preview."));
    }
    await editDiskFiles(preview.editsByFile.map(item => item.path), () =>
      window.moshi.invoke<{ changedPaths: string[] }>(ch.lspRenameApply, request));
    setRenameProposal(null);
  }
  async function mutateHunk(channel: typeof ch.gitStageHunk | typeof ch.gitUnstageHunk | typeof ch.gitRevertHunk) {
    const tab = activeFileTab;
    const line = diffEditorRef.current?.getModifiedEditor().getPosition()?.lineNumber ?? 1;
    if (!tab || !tab.hostId || !tab.repositoryPath || !tab.relativePath || isBufferDirty(tab)) return;
    setGitBusyKey(channel);
    try {
      const request = { hostId: tab.hostId, repositoryPath: tab.repositoryPath, relativePath: tab.relativePath };
      const pair = await window.moshi.invoke<SurfaceGitFilePairResult>(ch.gitFilePair, request);
      if (pair.original !== tab.originalContent || pair.modified !== tab.savedContent) {
        await reloadDisk(tab.path);
        await openFile(tab.path, { ...request, mode: "diff", forceReloadDiff: true, activate: false });
        throw new Error(menuLabel("差异已更新，请重新选择变更块", "Diff changed. Select the hunk again."));
      }
      const stagedText = pair.hasStagedBlob ? (pair.staged ?? "") : "";
      const patch =
        channel === ch.gitUnstageHunk
          ? buildContextualHunkPatch(tab.relativePath, pair.original, stagedText, originalLineForModifiedLine(stagedText, pair.modified, line), {
              isNew: pair.isNew,
              isDeleted: !pair.hasStagedBlob && !pair.isNew,
            })
          : buildContextualHunkPatch(tab.relativePath, stagedText, tab.content, line, {
              isNew: !pair.hasStagedBlob,
              isDeleted: pair.isDeleted,
            });
      if (!patch) throw new Error(t.noHunks);
      if (channel === ch.gitRevertHunk && !window.confirm(menuLabel("撤销当前块？", "Revert the current hunk?"))) return;
      if (isBufferDirty(tab)) return;
      await editDiskFiles([tab.path], async () => {
        await window.moshi.invoke(channel, { ...request, patch });
        return { changedPaths: channel === ch.gitRevertHunk ? [tab.path] : [] };
      });
      if (scopeCurrent()) {
        await refreshGitStatus(true);
        await openFile(tab.path, { hostId: tab.hostId, mode: "diff", repositoryPath: tab.repositoryPath, relativePath: tab.relativePath, forceReloadDiff: true, activate: false });
      }
    } finally { setGitBusyKey(null); }
  }
  const conflicts = useMemo(() => {
    if (activeTabRevision || !activeTabReady || !activeFileTab || !activeTabContent.includes("<<<<<<<")) return [];
    const model = sourceModelsRef.current.get(getSourceModelKey(activeFileTab));
    return parseMergeConflicts(model && !model.isDisposed() ? model.getValue() : activeTabContent);
  }, [activeTabRevision, activeTabReady, activeFileTab, activeTabContent]);
  const activeConflictIndex = Math.max(0, Math.min(conflictIndex, conflicts.length - 1));
  useEffect(() => { setConflictIndex(0); }, [activeTabId]);
  useEffect(() => {
    const model = getActiveCodeEditor()?.getModel();
    if (!model || !conflicts.length) return;
    const ids = model.deltaDecorations([], conflicts.flatMap(block => [
      { range: new monaco.Range(block.startLine, 1, block.sepLine - 1, 1), options: { isWholeLine: true, className: "monaco-code__current-block" } },
      { range: new monaco.Range(block.sepLine, 1, block.endLine, 1), options: { isWholeLine: true, className: "monaco-code__incoming-block" } },
    ]));
    return () => { if (!model.isDisposed()) model.deltaDecorations(ids, []); };
  }, [activeTabId, conflicts, getActiveCodeEditor]);
  const inlineAiShortcutText = formatShortcutCombo(settings.shortcuts.inlineAi);
  const addCtxShortcutText = formatShortcutCombo(settings.shortcuts.addToContext);
  const saveShortcutText = formatShortcutCombo(settings.shortcuts.saveFile);
  const quickOpenShortcutText = formatShortcutCombo(settings.shortcuts.quickOpen);

  const recentMiniCommits = useMemo(
    () => (effectiveGitStatus?.commits ?? []).slice(0, 10),
    [effectiveGitStatus?.commits],
  );

  // Render a single Git change row (shared between List and Tree views)
  const renderGitChangeFileRow = (
    change: RemoteGitChange,
    section: "staged" | "unstaged",
    repoRoot: string,
    opts?: { inTree?: boolean; depth?: number },
  ): React.JSX.Element => {
    const absPath = joinPosix(repoRoot, change.path);
    const badge = getGitBadge(change, section);
    const name = getBaseName(change.path);
    const dir =
      !opts?.inTree && change.path.includes("/")
        ? change.path.slice(0, change.path.lastIndexOf("/"))
        : "";
    const isSelected = Boolean(
      activeFileTab &&
        activeFileTab.path === normalizePath(absPath) &&
        activeFileTab.mode === "diff" &&
        !activeFileTab.revision,
    );
    const discardKey = `${section}:${change.path}`;
    const padLeft = opts?.inTree ? 8 + (opts.depth ?? 0) * 14 + 14 : 8;

    return (
      <div
        key={`${section}:${change.path}`}
        className={`monaco-code__change-row${isSelected ? " monaco-code__change-row--active" : ""}`}
      >
        <button
          type="button"
          className="monaco-code__change-main"
          style={opts?.inTree ? { paddingLeft: `${padLeft}px` } : undefined}
          title={change.path}
          onClick={() =>
            void openFile(absPath, {
              mode: "diff",
              repositoryPath: repoRoot,
              relativePath: change.path,
              forceReloadDiff: true,
            })
          }
        >
          <FileTypeIcon name={name} />
          <span className="monaco-code__change-meta">
            <span className="monaco-code__change-name">{name}</span>
            {dir ? <span className="monaco-code__change-dir">{dir}</span> : null}
          </span>
          <span className={`monaco-code__tree-git monaco-code__tree-git--${badge.tone}`}>
            {badge.code}
          </span>
        </button>
        <div className="monaco-code__change-actions">
          {section === "staged" ? (
            <button
              type="button"
              className="monaco-code__change-act-btn"
              title={t.unstageFile} aria-label={t.unstageFile}
              disabled={Boolean(gitBusyKey)}
              onClick={() => void runGitMutation("unstage", change.path)}
            >
              −
            </button>
          ) : (
            <>
              {confirmDiscardKey === discardKey ? (
                <button
                  type="button"
                  className="monaco-code__change-act-btn monaco-code__change-act-btn--danger"
                  title={t.confirmDiscard} aria-label={t.confirmDiscard}
                  disabled={Boolean(gitBusyKey)}
                  onClick={() => void runGitMutation("discard", change.path)}
                >
                  ✓
                </button>
              ) : (
                <button
                  type="button"
                  className="monaco-code__change-act-btn"
                  title={t.discardFile} aria-label={t.discardFile}
                  disabled={Boolean(gitBusyKey)}
                  onClick={() => setConfirmDiscardKey(discardKey)}
                >
                  ↺
                </button>
              )}
              <button
                type="button"
                className="monaco-code__change-act-btn"
                title={t.stageFile} aria-label={t.stageFile}
                disabled={Boolean(gitBusyKey)}
                onClick={() => void runGitMutation("stage", change.path)}
              >
                +
              </button>
            </>
          )}
        </div>
      </div>
    );
  };

  // Recursive Git Tree View renderer (with compacted folder chains & folder-level Stage/Unstage!)
  const renderGitTreeNodes = (
    nodes: GitChangeTreeNode[],
    section: "staged" | "unstaged",
    repoRoot: string,
    depth = 0,
  ): React.JSX.Element[] => {
    const elements: React.JSX.Element[] = [];
    for (const node of nodes) {
      if (node.kind === "file") {
        elements.push(
          renderGitChangeFileRow(node.change, section, repoRoot, { inTree: true, depth }),
        );
        continue;
      }
      const dirKey = `${section}::${node.relPath}`;
      const isOpen = !gitCollapsedDirs[dirKey];
      elements.push(
        <div key={dirKey} className="monaco-code__change-row monaco-code__change-row--dir">
          <button
            type="button"
            className="monaco-code__change-main"
            style={{ paddingLeft: `${8 + depth * 14}px` }}
            title={node.relPath}
            onClick={() =>
              setGitCollapsedDirs((prev) => ({
                ...prev,
                [dirKey]: !prev[dirKey],
              }))
            }
          >
            <span className="monaco-code__tree-twist">
              <ChevronIcon open={isOpen} />
            </span>
            <FileTypeIcon name={node.name} isDir open={isOpen} />
            <span className="monaco-code__change-name monaco-code__change-name--dir">
              {node.name}
            </span>
            <span className="monaco-code__count-badge">{node.fileCount}</span>
          </button>
          <div className="monaco-code__change-actions">
            {section === "staged" ? (
              <button
                type="button"
                className="monaco-code__change-act-btn"
                title={t.gitUnstageFolder} aria-label={t.gitUnstageFolder}
                disabled={Boolean(gitBusyKey)}
                onClick={() => void runGitMutation("unstage", node.relPath)}
              >
                −
              </button>
            ) : (
              <button
                type="button"
                className="monaco-code__change-act-btn"
                title={t.gitStageFolder} aria-label={t.gitStageFolder}
                disabled={Boolean(gitBusyKey)}
                onClick={() => void runGitMutation("stage", node.relPath)}
              >
                +
              </button>
            )}
          </div>
        </div>,
      );
      if (isOpen) {
        elements.push(...renderGitTreeNodes(node.children, section, repoRoot, depth + 1));
      }
    }
    return elements;
  };

  const visibleSidebarTabs = useMemo<SidebarViewId[]>(() => {
    const list = [...pinnedSidebarViewIds];
    if (!list.includes(sidebarView)) {
      list.push(sidebarView);
    }
    return list;
  }, [pinnedSidebarViewIds, sidebarView]);

  const filteredGitBranches = useMemo(() => {
    const all = effectiveGitStatus?.branches ?? [];
    const q = gitBranchFilter.trim().toLowerCase();
    if (!q) return all;
    return all.filter((b) => b.toLowerCase().includes(q));
  }, [effectiveGitStatus?.branches, gitBranchFilter]);

  const allDiagnostics = useMemo(() => Object.values(diagnostics).flat(), [diagnostics]);
  const serverLanguage = serverLanguageFor(activeTabLanguage);
  const activeServer = statuses.find(status => status.language === serverLanguage && status.state === "running");
  const indexLabel = indexStatus?.state === "indexing" ? menuLabel("索引中…", "Indexing…") :
    indexStatus?.state === "error" ? menuLabel("索引失败", "Index error") : indexStatus
    ? menuLabel("索引 ", "Index ") + Intl.NumberFormat("en", { notation: "compact" }).format(indexStatus.symbolCount) + menuLabel(" 符号", " symbols")
    : menuLabel("工作区索引", "Workspace index");
  const openEditorSettings = () => { if (onOpenSettings) onOpenSettings("codeEditor"); else void window.moshi.invoke(ch.codeOpenSettings, { page: "codeEditor" }).catch(actionError); };
  const paletteActions = {
    inlineAi: () => openInlineAiBox(), addToContext: addCurrentToContextCapsules, quickOpen: openQuickOpenModal,
    goToSymbol: navigationActionsRef.current.symbols, goToLine: () => { setGoToLineValue(String(cursorPos.line)); setGoToLineOpen(true); },
    findReferences: triggerFindReferences, goToDefinition: navigationActionsRef.current.definition,
    navigateBack: handleGoBack, navigateForward: handleGoForward,
    nextDiff: () => navigateDiffHunk("next"), prevDiff: () => navigateDiffHunk("prev"),
    toggleSidebar: () => setDrawerOpen(v => !v), closeTab: () => { const id = focusedTabId(); if (id) requestClose([id], focusedGroup.current); },
    globalSearch: () => { setDrawerOpen(true); activateSidebarView("search"); }, saveFile: saveActiveFile,
  };
  const paletteCommands: CodePaletteCommand[] = [
    ...CODE_SHORTCUT_ACTIONS.map(id => ({ id, title: CODE_SHORTCUT_LABELS[id][language], shortcut: settings.shortcuts[id],
      category: menuLabel("编辑器", "Editor"), run: paletteActions[id] })),
    ...SIDEBAR_VIEW_CATALOG.map(view => ({ id: "view-" + view.id, category: menuLabel("视图", "View"), title: view.label[language],
      run: () => { setDrawerOpen(true); activateSidebarView(view.id); } })),
    ...gitMenuItems.flatMap((group, index) => group ? (group.children ?? [group]).flatMap((item, i) => item?.action
      ? [{ id: "git-" + index + "-" + i, category: "Git", title: item.label, disabled: item.disabled,
        run: () => { setDrawerOpen(true); setSidebarView("git"); item.action?.(); } }] : []) : []),
    { id: "rename", category: "LSP", title: menuLabel("重命名符号", "Rename Symbol"), shortcut: "F2", disabled: !settings.lspEnabled || !commandEditor(),
      run: () => void commandEditor()?.getAction("editor.action.rename")?.run() },
    { id: "format", category: "LSP", title: menuLabel("格式化文档", "Format Document"), shortcut: "Alt+Shift+F", disabled: !commandEditor(),
      run: () => void commandEditor()?.getAction("editor.action.formatDocument")?.run() },
    { id: "problems", category: "LSP", title: menuLabel("问题面板", "Problems"), run: () => setProblemsOpen(v => !v) },
    { id: "workspace-symbols", title: menuLabel("工作区符号", "Workspace Symbols"), shortcut: "Meta+T", run: navigationActionsRef.current.workspace },
    { id: "split", title: t.splitEditor, run: handleToggleSplit },
    { id: "replace", title: menuLabel("在文件中替换", "Replace in Files"), run: () => { paletteActions.globalSearch(); setReplaceOpen(true); } },
    { id: "reindex", title: menuLabel("重建工作区索引", "Rebuild Workspace Index"), run: () => void refreshIndex(true) },
    { id: "settings", title: t.codeSettingsMenu, run: openEditorSettings },
  ];
  const renderDiskBanner = (tab: OpenFileTab | null) => {
    if (!tab || !inWorkspace(tab)) return null;
    const key = getSourceModelKey(tab);
    if (!diskConflicts[key]) return null;
    const model = sourceModelsRef.current.get(key);
    return <>
      <div className="monaco-code__inline-bar monaco-code__notice" role="alert">
        <strong>{menuLabel("磁盘文件已更改", "File changed on disk")} · {tab.name}</strong>
        <button onClick={() => void reloadDisk(tab.path, "load")}>{menuLabel("加载磁盘新版", "Load Disk Version")}</button>
        <button onClick={() => {
          setDiskConflict(key, false);
          if (settings.autoSave) void saveFileByTabId(tab.id, true);
        }}>{menuLabel("保留当前编辑", "Keep My Edits")}</button>
        <button onClick={() => diskComparison?.key === key ? setDiskComparison(null) : void reloadDisk(tab.path, "compare")}>
          {menuLabel("对比差异 (Diff)", "Compare Diff")}</button>
      </div>
      {diskComparison?.key === key && model && !model.isDisposed() && <DiskComparison disk={diskComparison.text} model={model}/>}
    </>;
  };
  const closingTab = tabs.find(tab => tab.id === closingIds[0]);
  const renderTabLabelSuffix = (tab: OpenFileTab): string | null => {
    if (tab.baseRevision && tab.revision) {
      return `(${tab.baseRevision.slice(0, 7)}↔${tab.revision.slice(0, 7)})`;
    }
    if (tab.revision) {
      return `(@${tab.revision.slice(0, 8)})`;
    }
    if (tab.mode === "diff") {
      return `(${t.workingTreeTag})`;
    }
    return null;
  };

  return (
    <div
      ref={surfaceRef}
      className="monaco-code monaco-code-surface"
      data-color-scheme={colorScheme}
      onKeyDownCapture={handleSurfaceKeyDownCapture}
    >
      <CodeCommandPalette open={paletteOpen} language={language} commands={paletteCommands} onClose={() => setPaletteOpen(false)} />
      {contextMenu && <CodeCascadingMenu anchor={contextMenu.anchor} items={contextMenu.items} onClose={closeContextMenu} />}
      {/* Main Split Body (Left 4-Icon Sidebar + Right Editor Stage) */}
      <div className="monaco-code__body">
        {drawerOpen ? (
          <aside
            className="monaco-code__drawer"
            style={{ "--code-drawer-width": `${drawerWidth}px` } as React.CSSProperties}
          >
            {/* Cursor Centered Sidebar Top Icons + `⌄` Views & Mini-Plugins Popover with Pin 📌 */}
            <div ref={sidebarViewsMenuRef} className="monaco-code__sidebar-tabs-wrap">
              <div className="monaco-code__sidebar-tabs" role="tablist">
                {visibleSidebarTabs.map((viewId) => {
                  const meta = SIDEBAR_VIEW_CATALOG.find((item) => item.id === viewId);
                  if (!meta) return null;
                  const isActive =
                    viewId === "git-graph"
                      ? activeTab?.kind === "git-graph"
                      : sidebarView === viewId;
                  const isTempUnpinned = !pinnedSidebarViewIds.includes(viewId);
                  const labelText = meta.label[language] ?? meta.label["zh-CN"];
                  return (
                    <button
                      key={viewId}
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      className={`monaco-code__sidebar-tab${isActive ? " active" : ""}${
                        isTempUnpinned ? " monaco-code__sidebar-tab--temp" : ""
                      }`}
                      title={meta.shortcut ? `${labelText} (${meta.shortcut})` : labelText}
                      aria-label={labelText}
                      onClick={() => activateSidebarView(viewId)}
                    >
                      {renderSidebarViewIcon(viewId)}
                      {viewId === "git" && gitChanges.length > 0 ? (
                        <span className="monaco-code__sidebar-badge">{gitChanges.length}</span>
                      ) : null}
                    </button>
                  );
                })}
                <button
                  type="button"
                  className={`monaco-code__sidebar-tab monaco-code__sidebar-tab--chevron${
                    sidebarViewsMenuOpen ? " active" : ""
                  }`}
                  title={t.moreViews} aria-label={t.moreViews}
                  aria-haspopup="menu"
                  aria-expanded={sidebarViewsMenuOpen}
                  onClick={() => setSidebarViewsMenuOpen((v) => !v)}
                >
                  <ChevronDownIcon />
                </button>
              </div>

              {sidebarViewsMenuOpen ? (
                <div className="monaco-code__views-popover" role="menu">
                  {SIDEBAR_VIEW_CATALOG.map((item) => {
                    const isPinned = pinnedSidebarViewIds.includes(item.id);
                    const isActive =
                      item.id === "git-graph"
                        ? activeTab?.kind === "git-graph"
                        : sidebarView === item.id;
                    const labelText = item.label[language] ?? item.label["zh-CN"];
                    return (
                      <div
                        key={item.id}
                        className={`monaco-code__views-item${isActive ? " active" : ""}`}
                      >
                        <button
                          type="button"
                          role="menuitem"
                          className="monaco-code__views-item-main"
                          onClick={() => activateSidebarView(item.id)}
                        >
                          <span className="monaco-code__views-item-ico">
                            {renderSidebarViewIcon(item.id)}
                          </span>
                          <span className="monaco-code__views-item-label">{labelText}</span>
                          {item.shortcut ? (
                            <kbd className="monaco-code__views-item-kbd">{item.shortcut}</kbd>
                          ) : null}
                        </button>
                        <button
                          type="button"
                          className={`monaco-code__views-pin-btn${isPinned ? " is-pinned" : ""}`}
                          title={isPinned ? t.unpinView : t.pinView} aria-label={isPinned ? t.unpinView : t.pinView}
                          aria-pressed={isPinned}
                          onClick={(e) => {
                            e.stopPropagation();
                            togglePinnedSidebarView(item.id);
                          }}
                        >
                          <PinIcon filled={isPinned} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>

            {/* Sidebar 1: Explorer (Files + Bottom Pinned OUTLINE & Timeline Accordions) */}
            {sidebarView === "files" ? (
              <div className="monaco-code__drawer-pane">
                <div className="monaco-code__section-head" {...(rootNormalized ? folderDrop(rootNormalized) : {})}>
                  <span className="monaco-code__section-title" title={workspacePath ?? ""}>
                    {rootNormalized ? getBaseName(rootNormalized).toUpperCase() : t.noWorkspace}
                  </span>
                  {rootNormalized ? (
                    <div className="monaco-code__section-actions">
                      {(["file", "folder"] as const).map(kind => <button key={kind} type="button" className="monaco-code__icon-btn monaco-code__icon-btn--xs"
                        title={kind === "file" ? menuLabel("新建文件", "New File") : menuLabel("新建文件夹", "New Folder")}
                        aria-label={kind === "file" ? menuLabel("新建文件", "New File") : menuLabel("新建文件夹", "New Folder")}
                        onClick={() => setExplorerEdit({ kind, path: rootNormalized, value: "" })}>{kind === "file" ? "+📄" : "+📁"}</button>)}
                      <button
                        type="button"
                        className="monaco-code__icon-btn monaco-code__icon-btn--xs"
                        title={t.refresh} aria-label={t.refresh}
                        onClick={() => {
                          fileListCacheRef.current = null;
                          const dirsToReload = new Set<string>([rootNormalized]);
                          for (const [dir, isOpen] of Object.entries(expandedDirsRef.current)) {
                            if (isOpen) dirsToReload.add(dir);
                          }
                          for (const dir of dirsToReload) {
                            void loadDirectory(dir);
                          }
                          void refreshGitStatus(false);
                        }}
                      >
                        <RefreshIcon />
                      </button>
                      <button
                        type="button"
                        className="monaco-code__icon-btn monaco-code__icon-btn--xs"
                        title={t.collapseAll} aria-label={t.collapseAll}
                        onClick={() => setExpandedDirs({ [rootNormalized]: true })}
                      >
                        <CollapseFoldersIcon />
                      </button>
                    </div>
                  ) : null}
                </div>

                {explorerEdit && <form className="monaco-code__inline-bar" onSubmit={event => {
                  event.preventDefault(); void submitExplorerEdit(explorerEdit).catch(actionError);
                }}>
                  <input autoFocus key={explorerEdit.path + explorerEdit.kind} onFocus={event => event.target.select()} value={explorerEdit.value}
                    placeholder={explorerEdit.kind === "folder" ? menuLabel("文件夹名", "Folder name") : menuLabel("文件名", "File name")}
                    aria-label={menuLabel("名称", "Name")} onChange={event => setExplorerEdit({ ...explorerEdit, value: event.target.value })}
                    onKeyDown={event => { if (event.key === "Escape") setExplorerEdit(null); }} />
                  <button type="submit" title={menuLabel("确认名称", "Confirm name")} aria-label={menuLabel("确认名称", "Confirm name")} disabled={!explorerEdit.value.trim()}>↵</button>
                  <button type="button" onClick={() => setExplorerEdit(null)} aria-label={t.close} title={t.close}>×</button>
                </form>}
                <div className="monaco-code__tree" ref={treeRoot}>
                  {!rootNormalized ? (
                    <div className="monaco-code__drawer-empty">{t.noWorkspace}</div>
                  ) : loadingDirs[rootNormalized] && !dirListings[rootNormalized] ? (
                    <div className="monaco-code__drawer-empty">{t.loading}</div>
                  ) : (
                    renderTreeNodes(rootNormalized, 0)
                  )}
                </div>

                {/* Bottom Pinned Collapsible Accordions: OUTLINE & Timeline */}
                <div className="monaco-code__accordions">
                  <div className={`monaco-code__accordion${outlineAccordionOpen ? " is-open" : ""}`}>
                    <button
                      type="button"
                      className="monaco-code__accordion-head"
                      onClick={() => setOutlineAccordionOpen((v) => !v)}
                    >
                      <ChevronIcon open={outlineAccordionOpen} />
                      <span className="monaco-code__accordion-title">{t.outlineTitle}</span>
                      {outlineSymbols.length > 0 ? (
                        <span className="monaco-code__count-badge">{outlineSymbols.length}</span>
                      ) : null}
                    </button>
                    {outlineAccordionOpen ? (
                      <div className="monaco-code__accordion-body">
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
                              onClick={() => revealLineInEditor(sym.line)}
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
                    ) : null}
                  </div>

                  <div className={`monaco-code__accordion${timelineAccordionOpen ? " is-open" : ""}`}>
                    <button
                      type="button"
                      className="monaco-code__accordion-head"
                      onClick={() => setTimelineAccordionOpen((v) => !v)}
                    >
                      <ChevronIcon open={timelineAccordionOpen} />
                      <span className="monaco-code__accordion-title">{t.timelineTitle}</span>
                      {fileHistory.length > 0 ? (
                        <span className="monaco-code__count-badge">{fileHistory.length}</span>
                      ) : null}
                    </button>
                    {timelineAccordionOpen ? (
                      <div className="monaco-code__accordion-body">
                        {!activeFileTab ? (
                          <div className="monaco-code__drawer-empty">{t.noActiveFile}</div>
                        ) : fileHistoryLoading ? (
                          <div className="monaco-code__drawer-empty">{t.loading}</div>
                        ) : fileHistory.length === 0 ? (
                          <div className="monaco-code__drawer-empty">{t.noFileHistory}</div>
                        ) : (
                          fileHistory.map((entry) => {
                            const isRevActive = activeFileTab.revision === entry.revision;
                            return (
                              <button
                                key={entry.revision}
                                type="button"
                                className={`monaco-code__history-row${
                                  isRevActive ? " monaco-code__history-row--active" : ""
                                }`}
                                onClick={() =>
                                  void openFile(activeFileTab.path, {
                                    mode: "diff",
                                    revision: entry.revision,
                                    repositoryPath: activeFileTab.repositoryPath,
                                    relativePath: activeFileTab.relativePath,
                                    forceReloadDiff: true,
                                  })
                                }
                              >
                                <div className="monaco-code__history-top">
                                  <code className="monaco-code__history-hash">{entry.shortRevision}</code>
                                  <span className="monaco-code__history-date">{entry.date.slice(0, 10)}</span>
                                </div>
                                <div className="monaco-code__history-subj">{entry.subject}</div>
                                <div className="monaco-code__history-author">{entry.author}</div>
                              </button>
                            );
                          })
                        )}
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>
            ) : null}

            {/* Sidebar 2: Search (Cursor Image 1 Style!) */}
            {sidebarView === "search" ? (
              <CodeSearchSidebar
                t={t}
                language={language}
                searchInputRef={searchInputRef}
                searchQuery={searchQuery}
                wholeWord={wholeWord}
                searchCaseSensitive={searchCaseSensitive}
                searchRegex={searchRegex}
                replaceOpen={replaceOpen}
                replacement={replacement}
                searchInclude={searchInclude}
                searchExclude={searchExclude}
                searchLoading={searchLoading}
                searchError={searchError}
                searchResult={searchResult}
                filteredSearchGroups={filteredSearchGroups}
                filteredSearchMatchCount={filteredSearchMatchCount}
                onSearchQueryChange={setSearchQuery}
                onToggleWholeWord={() => setWholeWord((v) => !v)}
                onToggleCaseSensitive={() => setSearchCaseSensitive((v) => !v)}
                onToggleRegex={() => setSearchRegex((v) => !v)}
                onToggleReplaceOpen={() => setReplaceOpen((v) => !v)}
                onReplacementChange={setReplacement}
                onSearchIncludeChange={setSearchInclude}
                onSearchExcludeChange={setSearchExclude}
                onRunSearch={() => void runSidebarSearch(searchQuery, searchCaseSensitive, searchRegex)}
                onReplaceMatches={(filePath) => void replaceMatches(filePath).catch(actionError)}
                onNavigate={navigateToLocation}
              />
            ) : null}

            {/* Sidebar 3: Source Control (Git — Cursor Image 2/4/5 Complete Toolbar & Menu!) */}
            {sidebarView === "git" ? (
              <div className="monaco-code__drawer-pane monaco-code__git-pane">
                {/* Section 1: CHANGES */}
                <div className={`monaco-code__git-sec monaco-code__git-sec--grow${gitChangesOpen ? " is-open" : ""}`}>
                  <div className="monaco-code__section-head monaco-code__section-head--git">
                    <button
                      type="button"
                      className="monaco-code__section-toggle"
                      onClick={() => setGitChangesOpen((v) => !v)}
                    >
                      <ChevronIcon open={gitChangesOpen} />
                      <span className="monaco-code__section-title">{t.changesTitle}</span>
                      {gitChanges.length > 0 ? (
                        <span className="monaco-code__count-badge">{gitChanges.length}</span>
                      ) : null}
                    </button>
                    <div className="monaco-code__section-actions">
                      <button
                        type="button"
                        className={`monaco-code__icon-btn monaco-code__icon-btn--xs${
                          gitViewMode === "tree" ? " monaco-code__icon-btn--active" : ""
                        }`}
                        title={gitViewMode === "tree" ? t.gitViewList : t.gitViewTree}
                        aria-label={gitViewMode === "tree" ? t.gitViewList : t.gitViewTree}
                        onClick={() => setGitViewMode((v) => (v === "list" ? "tree" : "list"))}
                      >
                        {gitViewMode === "tree" ? <TreeViewIcon /> : <ListViewIcon />}
                      </button>
                      <button
                        type="button"
                        className="monaco-code__icon-btn monaco-code__icon-btn--xs"
                        title={gitGeneratingMsg ? t.gitAiGenerating : t.gitAiCommitMsg}
                        aria-label={gitGeneratingMsg ? t.gitAiGenerating : t.gitAiCommitMsg}
                        disabled={gitGeneratingMsg || !effectiveGitStatus?.repositoryPath}
                        onClick={() => void handleGenerateCommitMessage()}
                      >
                        {gitGeneratingMsg ? <span className="monaco-code__tree-spin" /> : <SparkleIcon />}
                      </button>
                      <button
                        type="button"
                        className="monaco-code__icon-btn monaco-code__icon-btn--xs"
                        title={t.openGitGraph} aria-label={t.openGitGraph}
                        onClick={openGitGraphTab}
                      >
                        <BranchIcon />
                      </button>
                      <button
                        type="button"
                        className="monaco-code__icon-btn monaco-code__icon-btn--xs"
                        title={t.refresh} aria-label={t.refresh}
                        disabled={gitLoading}
                        onClick={() => void refreshGitStatus(true)}
                      >
                        <RefreshIcon />
                      </button>
                      <div ref={gitMenuRef} className="monaco-code__git-menu-wrap">
                        <button
                          type="button"
                          className={`monaco-code__icon-btn monaco-code__icon-btn--xs${
                            gitMenuOpen ? " monaco-code__icon-btn--active" : ""
                          }`}
                          title={t.gitMoreActions} aria-label={t.gitMoreActions}
                          aria-haspopup="menu"
                          aria-expanded={gitMenuOpen}
                          onClick={() => setGitMenuOpen((v) => !v)}
                        >
                          <MoreDotsIcon />
                        </button>

                        {gitMenuOpen && gitMenuRef.current ? <CodeCascadingMenu
                          anchor={gitMenuRef.current} items={gitMenuItems} onClose={closeGitMenu}
                        /> : null}
                      </div>
                    </div>
                  </div>

                  {gitChangesOpen ? (
                    <div className="monaco-code__git-sec-body">
                      {gitInlinePanel && gitInlinePanel !== "checkout" && gitInlinePanel !== "new-branch" &&
                        <div className="monaco-code__git-inline-panel">
                          <div className="monaco-code__git-inline-head"><strong>{gitPanelNames[gitInlinePanel]}</strong>
                            <button className="monaco-code__tab-close" onClick={() => setGitInlinePanel(null)} aria-label={t.close} title={t.close}>×</button></div>
                          {gitInlinePanel === "worktrees" ? worktrees.map(item => <div key={item.path} className="monaco-code__detail-row">
                            <b>{item.branch ?? item.head.slice(0, 8)}</b><span>{item.path}</span></div>)
                          : gitInlinePanel === "tags" ? <>
                            <form className="monaco-code__inline-bar" onSubmit={event => { event.preventDefault();
                              void gitOperation(ch.gitCreateTag, { name: gitOperand.trim() }, "Create tag").then(() => setGitOperand("")).catch(actionError); }}>
                              <input placeholder={menuLabel("标记名", "Tag name")} value={gitOperand} onChange={e => setGitOperand(e.target.value)} />
                              <button disabled={!gitOperand.trim() || !!gitBusyKey}>{menuLabel("创建", "Create")}</button></form>
                            {tags.map(name => <div className="monaco-code__inline-bar" key={name}><span>{name}</span>
                              <button disabled={!!gitBusyKey} onClick={() => { if (window.confirm("Delete tag " + name + "?"))
                                void gitOperation(ch.gitDeleteTag, { name }, "Delete tag").catch(actionError); }}>{menuLabel("删除", "Delete")}</button></div>)}
                          </> : <form className="monaco-code__inline-bar" onSubmit={event => {
                            event.preventDefault();
                            const channel = { "delete-branch": ch.gitDeleteBranch, "rename-branch": ch.gitRenameBranch, merge: ch.gitMergeBranch, rebase: ch.gitRebaseBranch }[gitInlinePanel];
                            void gitOperation(channel, { branch: gitOperand, newName: gitNewBranchName.trim() }, gitPanelNames[gitInlinePanel])
                              .then(() => setGitInlinePanel(null)).catch(actionError);
                          }}><select value={gitOperand} onChange={e => setGitOperand(e.target.value)}>
                            <option value="">{menuLabel("选择分支", "Select branch")}</option>
                            {(effectiveGitStatus?.branches ?? []).map(branch => <option key={branch}>{branch}</option>)}</select>
                            {gitInlinePanel === "rename-branch" && <input placeholder={menuLabel("新名称", "New name")} value={gitNewBranchName} onChange={e => setGitNewBranchName(e.target.value)}/>}
                            <button disabled={!!gitBusyKey || !gitOperand || (gitInlinePanel === "rename-branch" && !gitNewBranchName.trim())}>{gitPanelNames[gitInlinePanel]}</button>
                          </form>}
                        </div>}
                      {/* Inline Branch Checkout Picker */}
                      {gitInlinePanel === "checkout" ? (
                        <div className="monaco-code__git-inline-panel">
                          <div className="monaco-code__git-inline-head">
                            <span>{t.gitCheckoutBranch}</span>
                            <button
                              type="button"
                              className="monaco-code__tab-close"
                              title={t.close}
                              aria-label={t.close}
                              onClick={() => setGitInlinePanel(null)}
                            >
                              ×
                            </button>
                          </div>
                          <input
                            type="text"
                            autoFocus
                            className="monaco-code__git-inline-input"
                            value={gitBranchFilter}
                            placeholder={t.gitCheckoutPlaceholder}
                            onChange={(e) => setGitBranchFilter(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Escape") setGitInlinePanel(null);
                              if (e.key === "Enter" && filteredGitBranches[0]) {
                                void handleGitCheckout(filteredGitBranches[0]);
                              }
                            }}
                          />
                          <div className="monaco-code__git-branch-list">
                            {filteredGitBranches.length === 0 ? (
                              <div className="monaco-code__drawer-empty">{t.gitNoBranches}</div>
                            ) : (
                              filteredGitBranches.map((branch) => {
                                const isCurrent = branch === effectiveGitStatus?.branch;
                                return (
                                  <button
                                    key={branch}
                                    type="button"
                                    className={`monaco-code__git-branch-item${
                                      isCurrent ? " is-current" : ""
                                    }`}
                                    disabled={Boolean(gitBusyKey)}
                                    onClick={() => void handleGitCheckout(branch)}
                                  >
                                    <BranchIcon />
                                    <span className="monaco-code__git-branch-name">{branch}</span>
                                    {isCurrent ? (
                                      <span className="monaco-code__menu-check">✓</span>
                                    ) : null}
                                  </button>
                                );
                              })
                            )}
                          </div>
                        </div>
                      ) : null}

                      {/* Inline New Branch Input */}
                      {gitInlinePanel === "new-branch" ? (
                        <div className="monaco-code__git-inline-panel">
                          <div className="monaco-code__git-inline-head">
                            <span>{t.gitNewBranch}</span>
                            <button
                              type="button"
                              className="monaco-code__tab-close"
                              title={t.close}
                              aria-label={t.close}
                              onClick={() => setGitInlinePanel(null)}
                            >
                              ×
                            </button>
                          </div>
                          <div className="monaco-code__git-inline-row">
                            <input
                              type="text"
                              autoFocus
                              className="monaco-code__git-inline-input"
                              value={gitNewBranchName}
                              placeholder={t.gitNewBranchPlaceholder}
                              onChange={(e) => setGitNewBranchName(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Escape") setGitInlinePanel(null);
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  void handleGitCreateBranch();
                                }
                              }}
                            />
                            <button
                              type="button"
                              className="monaco-code__btn monaco-code__btn--primary"
                              disabled={!gitNewBranchName.trim() || Boolean(gitBusyKey)}
                              onClick={() => void handleGitCreateBranch()}
                            >
                              {t.gitCreateBranchBtn}
                            </button>
                          </div>
                        </div>
                      ) : null}

                      {effectiveGitStatus?.repositoryPath ? (
                        <div className="monaco-code__commit-box">
                          <textarea
                            rows={2}
                            value={commitMessage}
                            placeholder={t.commitPlaceholder}
                            onChange={(e) => setCommitMessage(e.target.value)}
                            onKeyDown={(e) => {
                              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                                e.preventDefault();
                                void handleGitCommit();
                              }
                            }}
                          />
                          <button
                            type="button"
                            className="monaco-code__btn monaco-code__btn--primary monaco-code__commit-submit"
                            disabled={committing || !commitMessage.trim() || stagedChanges.length === 0}
                            onClick={() => void handleGitCommit()}
                          >
                            {committing
                              ? t.committing
                              : `✓ ${t.commitBtn}${stagedChanges.length > 0 ? ` (${stagedChanges.length})` : ""}`}
                          </button>
                        </div>
                      ) : null}

                      <div className="monaco-code__changes">
                        {gitLoading && !effectiveGitStatus ? (
                          <div className="monaco-code__drawer-empty">{t.loading}</div>
                        ) : !effectiveGitStatus?.repositoryPath ? (
                          <div className="monaco-code__drawer-empty">{t.notGitRepo}</div>
                        ) : gitChanges.length === 0 ? (
                          <div className="monaco-code__drawer-empty">{t.noChanges}</div>
                        ) : (
                          <>
                            {stagedChanges.length > 0 ? (
                              <div className="monaco-code__git-group">
                                <div className="monaco-code__git-group-head">
                                  <span>
                                    {t.stagedTitle} ({stagedChanges.length})
                                  </span>
                                  <button
                                    type="button"
                                    className="monaco-code__git-mini-btn"
                                    disabled={Boolean(gitBusyKey)}
                                    onClick={() => void runGitMutation("unstage")}
                                  >
                                    {t.unstageAll}
                                  </button>
                                </div>
                                {gitViewMode === "tree"
                                  ? renderGitTreeNodes(
                                      stagedChangeTree,
                                      "staged",
                                      effectiveGitStatus.repositoryPath,
                                    )
                                  : stagedChanges.map((change) =>
                                      renderGitChangeFileRow(
                                        change,
                                        "staged",
                                        effectiveGitStatus.repositoryPath!,
                                      ),
                                    )}
                              </div>
                            ) : null}

                            {unstagedChanges.length > 0 ? (
                              <div className="monaco-code__git-group">
                                <div className="monaco-code__git-group-head">
                                  <span>
                                    {t.unstagedTitle} ({unstagedChanges.length})
                                  </span>
                                  <button
                                    type="button"
                                    className="monaco-code__git-mini-btn"
                                    disabled={Boolean(gitBusyKey)}
                                    onClick={() => void runGitMutation("stage")}
                                  >
                                    {t.stageAll}
                                  </button>
                                </div>
                                {gitViewMode === "tree"
                                  ? renderGitTreeNodes(
                                      unstagedChangeTree,
                                      "unstaged",
                                      effectiveGitStatus.repositoryPath,
                                    )
                                  : unstagedChanges.map((change) =>
                                      renderGitChangeFileRow(
                                        change,
                                        "unstaged",
                                        effectiveGitStatus.repositoryPath!,
                                      ),
                                    )}
                              </div>
                            ) : null}
                          </>
                        )}
                      </div>
                    </div>
                  ) : null}
                </div>

                <CodeGitAuxSections
                  t={t}
                  language={language}
                  reviewHostId={reviewHostId}
                  reviewRepoPath={reviewRepoPath}
                  repositoryPath={effectiveGitStatus?.repositoryPath}
                  targetSessionName={targetSessionName}
                  canSendToSession={Boolean(onSendToSession)}
                  reviewComments={reviewComments}
                  changedSentComments={changedSentComments}
                  gitLabFill={gitLabFill}
                  gitLabSessionName={gitLabPopout ? gitLabPopout.source?.sessionName : targetSessionName}
                  gitLabTargetUnavailable={Boolean(gitLabPopout && !popoutLogTarget)}
                  gitReviewCommentsOpen={gitReviewCommentsOpen}
                  gitAgentReviewOpen={gitAgentReviewOpen}
                  gitGraphMiniOpen={gitGraphMiniOpen}
                  stashesOpen={stashesOpen}
                  stashes={stashes}
                  stashDetail={stashDetail}
                  gitBusyKey={gitBusyKey}
                  gitOutputOpen={gitOutputOpen}
                  gitOutputLog={gitOutputLog}
                  recentMiniCommits={recentMiniCommits}
                  onToggleReviewCommentsOpen={() => setGitReviewCommentsOpen((v) => !v)}
                  onToggleAgentReviewOpen={() => setGitAgentReviewOpen((v) => !v)}
                  onToggleGraphMiniOpen={() => setGitGraphMiniOpen((v) => !v)}
                  onToggleStashesOpen={() => setStashesOpen((v) => !v)}
                  onCloseGitOutput={() => setGitOutputOpen(false)}
                  onClearGitOutput={() => setGitOutputLog([])}
                  onPackReviewCommentsToAgent={handlePackReviewCommentsToAgent}
                  onResolveChangedSent={handleResolveChangedSent}
                  onNotify={showToast}
                  onJumpToReviewComment={handleJumpToReviewComment}
                  onToggleReviewCommentResolved={handleToggleReviewCommentResolved}
                  onDeleteReviewComment={handleDeleteReviewComment}
                  onAgentReviewFindIssues={() => void handleAgentReviewFindIssues()}
                  onOpenGuideStop={handleOpenGuideStop}
                  onSendToSession={onSendToSession ? async (prompt) => { await dispatchToSession(prompt); } : undefined}
                  onOpenGitGraphTab={openGitGraphTab}
                  onInspectStash={(ref) => void inspectStash(ref).catch(actionError)}
                  onApplyStash={(entry, action) => void applyStash(entry, action).catch(actionError)}
                />
              </div>
            ) : null}

            {/* Sidebar 4: Mini-Plugins / Extensions */}
            {sidebarView === "plugins" ? (
              <CodePluginsSidebar
                t={t}
                language={language}
                plugins={codePlugins.list()}
                settings={settings}
                onUpdateSettings={updateSettings}
                onOpenProblems={() => setProblemsOpen(true)}
                onActivateSidebarView={activateSidebarView}
                onOpenGitGraph={openGitGraphTab}
              />
            ) : null}

            {/* Sidebar 5: Dedicated TODO Tree View */}
            {sidebarView === "todo" ? (
              <CodeTodoSidebar
                t={t}
                todos={todos}
                todosLoading={todosLoading}
                onRefresh={() => void loadTodos()}
                onNavigate={navigateToLocation}
              />
            ) : null}

            {/* Sidebar 6: Dedicated Full-Height CodeMap Outline View */}
            {sidebarView === "outline" ? (
              <CodeOutlineSidebar
                t={t}
                activeFileTab={activeFileTab}
                outlineSymbols={outlineSymbols}
                onRevealLine={revealLineInEditor}
              />
            ) : null}

            {/* Drag resize handle */}
            <div
              className="monaco-code__drawer-resizer"
              role="separator"
              aria-orientation="vertical"
              onMouseDown={startDrawerResize}
            />
          </aside>
        ) : null}

        {/* Main Editor Stage */}
        <div className="monaco-code__main">
          {/* ONE Clean Cursor / VS Code Tab Bar (34px) */}
          <div className="monaco-code__tabbar">
            <button
              type="button"
              className={`monaco-code__icon-btn monaco-code__tabbar-toggle${
                drawerOpen ? " monaco-code__icon-btn--active" : ""
              }`}
              title={`${t.toggleSidebar} (${formatShortcutCombo(settings.shortcuts.toggleSidebar)})`} aria-label={`${t.toggleSidebar} (${formatShortcutCombo(settings.shortcuts.toggleSidebar)})`}
              onClick={() => setDrawerOpen((v) => !v)}
            >
              <SidebarIcon />
            </button>

            <div className="monaco-code__tabs-strip" role="tablist">
              {primaryTabs.map((tab) => {
                const isActive = tab.id === activeTabId;
                if (tab.kind === "git-graph" || tab.kind === "commit-review") {
                  return (
                    <div
                      key={tab.id}
                      role="tab"
                      {...tabEvents(tab)}
                      aria-selected={isActive}
                      className={`monaco-code__tab monaco-code__tab--graph${
                        isActive ? " monaco-code__tab--active" : ""
                      }`}
                      title={tab.kind === "commit-review" ? tab.subject ?? tab.name : "Git Graph"}
                      onClick={() => {
                        focusedGroup.current = "primary"; setActiveTabId(tab.id);
                        setSymbolPicker(null);
                        setSelection(null);
                        setSelectionPillPos(null);
                        setInlineAi(null);
                      }}
                      onMouseDown={(e) => {
                        if (e.button === 1) {
                          e.preventDefault();
                          closeTab(tab.id);
                        }
                      }}
                    >
                      <span className="monaco-code__tab-graph-ico">
                        {tab.kind === "commit-review" ? <TodoCheckIcon /> : <BranchIcon />}
                      </span>
                      <span className="monaco-code__tab-name">{tab.name}</span>
                      <button
                        type="button"
                        className="monaco-code__tab-close"
                        title={t.close} aria-label={t.close}
                        onClick={(e) => closeTab(tab.id, e)}
                      >
                        ×
                      </button>
                    </div>
                  );
                }

                const suffix = renderTabLabelSuffix(tab);
                return (
                  <div
                    key={tab.id}
                    role="tab"
                    {...tabEvents(tab)}
                    aria-selected={isActive}
                    className={`monaco-code__tab${isActive ? " monaco-code__tab--active" : ""}`}
                    title={suffix ? `${tab.path} ${suffix}` : tab.path}
                    onClick={() => {
                      focusedGroup.current = "primary"; setActiveTabId(tab.id);
                      setSymbolPicker(null);
                      setSelection(null);
                      setSelectionPillPos(null);
                      setInlineAi(null);
                    }}
                    onMouseDown={(e) => {
                      if (e.button === 1) {
                        e.preventDefault();
                        closeTab(tab.id);
                      }
                    }}
                  >
                    <FileTypeIcon name={tab.name} />
                    <span className="monaco-code__tab-name">{tab.name}</span>
                    {suffix ? <span className="monaco-code__tab-suffix">{suffix}</span> : null}
                    {tab.dirty ? <span className="monaco-code__dirty-dot" title={menuLabel("未保存", "Unsaved")} /> : null}
                    <button
                      type="button"
                      className="monaco-code__tab-close"
                      title={t.close} aria-label={t.close}
                      onClick={(e) => closeTab(tab.id, e)}
                    >
                      ×
                    </button>
                  </div>
                );
              })}
            </div>

            {/* Far Right: ONLY 2 Clean Minimal Icon Buttons (◫ Split Editor + ⋯ More Actions) */}
            <div className="monaco-code__tabbar-actions">
              <button
                type="button"
                className={`monaco-code__icon-btn${splitOpen ? " monaco-code__icon-btn--active" : ""}`}
                title={t.splitEditor} aria-label={t.splitEditor}
                {...secondaryDrop}
                onClick={handleToggleSplit}
              >
                <SplitEditorIcon />
              </button>

              <div ref={moreMenuRef} className="monaco-code__more-wrap">
                <button
                  type="button"
                  className={`monaco-code__icon-btn${moreMenuOpen ? " monaco-code__icon-btn--active" : ""}`}
                  title={t.moreActions} aria-label={t.moreActions}
                  aria-haspopup="menu"
                  aria-expanded={moreMenuOpen}
                  onClick={() => setMoreMenuOpen((v) => !v)}
                >
                  <MoreDotsIcon />
                </button>

                {moreMenuOpen ? (
                  <div className="monaco-code__more-menu" role="menu">
                    <button type="button" className="monaco-code__menu-item" role="menuitem" onClick={() => { setMoreMenuOpen(false); setPaletteOpen(true); }}>{menuLabel("命令面板", "Command Palette")}<kbd>⇧⌘P</kbd></button>
                    {activeFileTab && !activeFileTab.revision ? (
                      <button
                        type="button"
                        role="menuitem"
                        className="monaco-code__menu-item"
                        disabled={!activeFileTab.dirty || savingTabId === activeFileTab.id}
                        onClick={() => {
                          setMoreMenuOpen(false);
                          void saveActiveFile();
                        }}
                      >
                        <span>{t.saveFile}</span>
                        <kbd>{saveShortcutText}</kbd>
                      </button>
                    ) : null}

                    <button
                      type="button"
                      role="menuitem"
                      className="monaco-code__menu-item"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        openGitGraphTab();
                      }}
                    >
                      <span>{t.openGitGraph}</span>
                      <span className="monaco-code__menu-tag">⑂</span>
                    </button>

                    {activeFileTab && !activeFileTab.revision ? (
                      <button
                        type="button"
                        role="menuitem"
                        className="monaco-code__menu-item"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          const nextMode: EditorMode = activeFileTab.mode === "diff" ? "source" : "diff";
                          void openFile(activeFileTab.path, {
                            mode: nextMode,
                            repositoryPath: activeFileTab.repositoryPath,
                            relativePath: activeFileTab.relativePath,
                            forceReloadDiff: nextMode === "diff",
                          });
                        }}
                      >
                        <span>{activeFileTab.mode === "diff" ? t.switchToSource : t.switchToDiff}</span>
                      </button>
                    ) : null}

                    <div className="monaco-code__menu-sep" />

                    <button
                      type="button"
                      role="menuitem"
                      className="monaco-code__menu-item"
                      onClick={() => {
                        setDiffLayout((prev) => (prev === "split" ? "inline" : "split"));
                        setMoreMenuOpen(false);
                      }}
                    >
                      <span>{diffLayout === "split" ? t.diffInline : t.diffSplit}</span>
                      <span className="monaco-code__menu-tag">
                        {diffLayout === "split" ? "Split" : "Inline"}
                      </span>
                    </button>

                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={settings.diffHideUnchanged}
                      className="monaco-code__menu-item"
                      onClick={() =>
                        updateSettings({ ...settings, diffHideUnchanged: !settings.diffHideUnchanged })
                      }
                    >
                      <span>{t.hideUnchanged}</span>
                      <span className="monaco-code__menu-check">
                        {settings.diffHideUnchanged ? "✓" : ""}
                      </span>
                    </button>

                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={settings.diffIgnoreTrimWhitespace}
                      className="monaco-code__menu-item"
                      onClick={() =>
                        updateSettings({
                          ...settings,
                          diffIgnoreTrimWhitespace: !settings.diffIgnoreTrimWhitespace,
                        })
                      }
                    >
                      <span>{t.ignoreWhitespace}</span>
                      <span className="monaco-code__menu-check">
                        {settings.diffIgnoreTrimWhitespace ? "✓" : ""}
                      </span>
                    </button>

                    {onOpenInVSCode || onOpenSettings ? <div className="monaco-code__menu-sep" /> : null}

                    {onOpenInVSCode ? (
                      <button
                        type="button"
                        role="menuitem"
                        className="monaco-code__menu-item"
                        disabled={!activeFileTab?.path && !workspacePath}
                        onClick={() => {
                          setMoreMenuOpen(false);
                          const target = activeFileTab?.path ?? workspacePath;
                          if (target) void onOpenInVSCode(target);
                        }}
                      >
                        <span>{t.openInVsCode}</span>
                        <span className="monaco-code__menu-tag">↗</span>
                      </button>
                    ) : null}

                    {onOpenSettings ? (
                      <button
                        type="button"
                        role="menuitem"
                        className="monaco-code__menu-item"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          onOpenSettings("codeEditor");
                        }}
                      >
                        <span>{t.codeSettingsMenu}</span>
                        <span className="monaco-code__menu-tag">⚙</span>
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>
          </div>

          {/* Slim Breadcrumbs Row (24px) — shown for File / Diff tabs */}
          {activeFileTab ? (
            <div className="monaco-code__breadcrumbs">
              <div className="monaco-code__crumb-path">
                {breadcrumbParts.map((part, idx) => (
                  <React.Fragment key={`${part}-${idx}`}>
                    {idx > 0 ? <span className="monaco-code__crumb-sep">›</span> : null}
                    <span className={idx === breadcrumbParts.length - 1 ? "monaco-code__crumb-leaf" : ""}>
                      {part}
                    </span>
                  </React.Fragment>
                ))}
                {activeFileTab.mode === "diff" ? (
                  <span className="monaco-code__crumb-diff-range">
                    {activeFileTab.baseRevision && activeFileTab.revision
                      ? `(${activeFileTab.baseRevision.slice(0, 7)} ↔ ${activeFileTab.revision.slice(0, 7)})`
                      : activeFileTab.revision
                        ? `(@${activeFileTab.revision.slice(0, 8)})`
                        : `(HEAD ↔ ${t.workingTreeTag})`}
                  </span>
                ) : null}
              </div>

              <div className="monaco-code__crumb-actions">
                <button
                  type="button"
                  className="monaco-code__crumb-mode-btn"
                  title={language === "zh-CN" ? "在当前行添加审查批注（打包发给 Agent）" : "Add review comment at current line"}
                  onClick={() => openDiffReviewComposer("modified")}
                >
                  <ReviewCommentIcon />
                  <span>
                    {language === "zh-CN" ? "批注" : "Review"}
                    {reviewComments.filter((c) => c.status === "pending").length > 0
                      ? ` (${reviewComments.filter((c) => c.status === "pending").length})`
                      : ""}
                  </span>
                </button>
                {activeFileTab.mode === "diff" ? (
                  <>
                    <button
                      type="button"
                      className="monaco-code__icon-btn monaco-code__icon-btn--xs"
                      title={`${t.prevHunk} (${formatShortcutCombo(settings.shortcuts.prevDiff)})`} aria-label={`${t.prevHunk} (${formatShortcutCombo(settings.shortcuts.prevDiff)})`}
                      onClick={() => navigateDiffHunk("prev")}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="monaco-code__icon-btn monaco-code__icon-btn--xs"
                      title={`${t.nextHunk} (${formatShortcutCombo(settings.shortcuts.nextDiff)})`} aria-label={`${t.nextHunk} (${formatShortcutCombo(settings.shortcuts.nextDiff)})`}
                      onClick={() => navigateDiffHunk("next")}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      className="monaco-code__icon-btn monaco-code__icon-btn--xs"
                      title={diffLayout === "split" ? t.diffInline : t.diffSplit}
                      aria-label={diffLayout === "split" ? t.diffInline : t.diffSplit}
                      onClick={() => setDiffLayout((v) => (v === "split" ? "inline" : "split"))}
                    >
                      {diffLayout === "split" ? <InlineDiffIcon /> : <DiffSwitchIcon />}
                    </button>
                    {activeIsWorkingTreeGitDiff ? (
                      <>
                        <button
                          type="button"
                          className="monaco-code__icon-btn monaco-code__icon-btn--xs"
                          title={t.stageFile} aria-label={t.stageFile}
                          disabled={Boolean(gitBusyKey)}
                          onClick={() =>
                            void runGitMutation(
                              "stage",
                              activeFileTab.relativePath,
                              activeFileTab.repositoryPath,
                            )
                          }
                        >
                          +
                        </button>
                        {confirmDiscardKey === `crumb:${activeFileTab.relativePath}` ? (
                          <button
                            type="button"
                            className="monaco-code__icon-btn monaco-code__icon-btn--xs monaco-code__icon-btn--danger"
                            title={t.confirmDiscard} aria-label={t.confirmDiscard}
                            disabled={Boolean(gitBusyKey)}
                            onClick={() =>
                              void runGitMutation(
                                "discard",
                                activeFileTab.relativePath,
                                activeFileTab.repositoryPath,
                              )
                            }
                          >
                            ✓
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="monaco-code__icon-btn monaco-code__icon-btn--xs"
                            title={t.discardFile} aria-label={t.discardFile}
                            disabled={Boolean(gitBusyKey)}
                            onClick={() => setConfirmDiscardKey(`crumb:${activeFileTab.relativePath}`)}
                          >
                            ↺
                          </button>
                        )}
                        <button
                          type="button"
                          className="monaco-code__icon-btn monaco-code__icon-btn--xs"
                          title={t.switchToSource} aria-label={t.switchToSource}
                          onClick={() =>
                            void openFile(activeFileTab.path, {
                              mode: "source",
                              repositoryPath: activeFileTab.repositoryPath,
                              relativePath: activeFileTab.relativePath,
                            })
                          }
                        >
                          <CodeFileIcon />
                        </button>
                      </>
                    ) : activeFileTab.revision ? (
                      <button
                        type="button"
                        className="monaco-code__icon-btn monaco-code__icon-btn--xs"
                        title={t.backToWorkspace} aria-label={t.backToWorkspace}
                        onClick={() =>
                          void openFile(activeFileTab.path, {
                            hostId: activeFileTab.hostId,
                            mode: "diff",
                            revision: undefined,
                            repositoryPath: activeFileTab.repositoryPath,
                            relativePath: activeFileTab.relativePath,
                            forceReloadDiff: true,
                          })
                        }
                      >
                        ↩
                      </button>
                    ) : null}
                  </>
                ) : activeFileHasGitChange ? (
                  <button
                    type="button"
                    className="monaco-code__icon-btn monaco-code__icon-btn--xs"
                    title={t.switchToDiff} aria-label={t.switchToDiff}
                    onClick={() =>
                      void openFile(activeFileTab.path, {
                        hostId: activeFileTab.hostId,
                        mode: "diff",
                        repositoryPath: activeFileTab.repositoryPath,
                        relativePath: activeFileTab.relativePath,
                        forceReloadDiff: true,
                      })
                    }
                  >
                    <DiffSwitchIcon />
                  </button>
                ) : null}
                {activeRichViewerKind &&
                (activeRichViewerKind === "image" || activeRichViewerKind === "pdf" || activeFileTab.mode === "source") ? (
                  <button
                    type="button"
                    className="monaco-code__btn"
                    onClick={toggleActiveRawSource}
                  >
                    {activeRichViewerActive
                      ? menuLabel("查看源码", "View Raw Source")
                      : menuLabel("富文本视图", "Rich View")}
                  </button>
                ) : null}
                <span className="monaco-code__meta-lang">{activeFileTab.language}</span>
              </div>
            </div>
          ) : null}

          {closingTab && <div className="monaco-code__inline-bar monaco-code__notice" role="alertdialog" aria-label={menuLabel("关闭未保存文件", "Close unsaved file")}>
            <strong>{closingTab.name} · {menuLabel("有未保存的更改", "Unsaved changes")}</strong>
            <button disabled={!!savingTabId || (isFileTab(closingTab) && (closingTab.isDeleted || diskConflicts[getSourceModelKey(closingTab)]))}
              onClick={() => void confirmClose(true)}>{menuLabel("保存并关闭", "Save and Close")}</button>
            <button disabled={!!savingTabId} onClick={() => void confirmClose(false)}>{menuLabel("放弃更改", "Discard Changes")}</button>
            <button onClick={() => {
              closingBuffers.current.clear(); setClosingIds([]);
              if (settings.autoSave) for (const id of closingIds) void saveFileByTabId(id, true);
            }}>{menuLabel("取消", "Cancel")}</button>
          </div>}
          {renameProposal && <div className="monaco-code__inline-bar monaco-code__notice" role="region" aria-label={menuLabel("重命名预览", "Rename Preview")}>
            <strong>{menuLabel("重命名为 ", "Rename to ")}{renameProposal.request.newName}</strong>
            <details><summary>{renameProposal.preview.editsByFile.length} {menuLabel("个文件", "files")} · {renameProposal.preview.totalEdits} {menuLabel("处修改", "edits")}</summary>
              {renameProposal.preview.editsByFile.map(file => <div key={file.path}>{file.relativePath} · {file.edits.length}</div>)}</details>
            <button onClick={() => void confirmRename().catch(actionError)}>{menuLabel("应用", "Apply")}</button><button onClick={() => setRenameProposal(null)}>{menuLabel("取消", "Cancel")}</button>
          </div>}
          {renderDiskBanner(activeFileTab)}
          {activeFileTab?.isDeleted && <div className="monaco-code__inline-bar monaco-code__notice">{menuLabel("文件已删除", "File deleted")} · {activeFileTab.name}</div>}
          {activeFileTab && !activeFileTab.revision && <CodeMergeConflictBar language={language} conflicts={conflicts} activeIndex={activeConflictIndex}
            onNavigate={index => { setConflictIndex(index); revealLineInEditor(conflicts[index].startLine); }}
            onResolve={choice => {
              const ed = getActiveCodeEditor();
              const model = ed?.getModel();
              if (!ed || !model) return;
              const before = model.getValue();
              const block = conflicts[activeConflictIndex];
              const after = resolveMergeConflict(before, block, choice);
              if (after === before) return;
              const end = block.endLine < model.getLineCount() ? new monaco.Position(block.endLine + 1, 1) : model.getFullModelRange().getEndPosition();
              const start = new monaco.Position(block.startLine, 1);
              const text = after.slice(model.getOffsetAt(start), after.length - (before.length - model.getOffsetAt(end)));
              ed.pushUndoStop(); ed.executeEdits("moshi.resolveConflict", [{ range: monaco.Range.fromPositions(start, end), text }]); ed.pushUndoStop();
            }}
            onAskAgent={onSendToSession ? block => void dispatchToSession(menuLabel("请解决合并冲突", "Resolve merge conflict") + " · " +
              activeFileTab.path + " L" + block.startLine + "–" + block.endLine + "\n" + activeFileTab.content.split(/\r?\n/u).slice(block.startLine - 1, block.endLine).join("\n")) : undefined}
          />}
          {(activeFileTab?.mode === "diff" || reviewComments.length > 0) && activeFileTab ? (
            <>
              <CodeDiffReviewBar
                hostId={reviewHostId}
                repositoryPath={reviewRepoPath}
                language={language}
                targetSessionName={targetSessionName}
                canSendToSession={Boolean(onSendToSession)}
                comments={reviewComments}
                changedSentComments={changedSentComments}
                activeFileCommentCount={activeFileReviewComments.length}
                threadsExpanded={diffThreadsExpanded}
                onToggleThreads={() => setDiffThreadsExpanded((v) => !v)}
                onPackAndFillToAgent={handlePackReviewCommentsToAgent}
                onFillAgent={gitLabFill}
                onSendToSession={onSendToSession ? async (prompt) => { await dispatchToSession(prompt); } : undefined}
                onOpenGuideStop={handleOpenGuideStop}
                aiRatio={displayAiRatio}
                showAiAttribution={showAiAttribution}
                onToggleAiAttribution={() => setShowAiAttribution((v) => !v)}
                gitLabSessionName={gitLabPopout ? gitLabPopout.source?.sessionName : targetSessionName}
                gitLabTargetUnavailable={Boolean(gitLabPopout && !popoutLogTarget)}
                onResolveChangedSent={handleResolveChangedSent}
                onNotify={showToast}
              />
              {diffThreadsExpanded && activeFileReviewComments.length > 0 ? (
                <div
                  className="monaco-code__review-threads"
                  aria-label={language === "zh-CN" ? "当前文件审查批注" : "File review comments"}
                >
                  {activeFileReviewComments.map((comment) => {
                    const lineText =
                      comment.endLine > comment.startLine
                        ? `L${comment.startLine}–${comment.endLine}`
                        : `L${comment.startLine}`;
                    const statusLabel = reviewStatusLabel(comment.status, language);
                    return (
                      <div
                        key={comment.id}
                        className={`monaco-code__review-thread monaco-code__review-thread--${comment.status}`}
                      >
                        <button
                          type="button"
                          className="monaco-code__review-thread-line"
                          onClick={() => revealLineInEditor(comment.startLine)}
                        >
                          {lineText}
                          {comment.side === "original" ? " · HEAD" : ""}
                        </button>
                        <span
                          className={`monaco-code__review-status monaco-code__review-status--${comment.status}`}
                        >
                          {statusLabel}
                        </span>
                        <span className="monaco-code__review-thread-body">{comment.body}</span>
                        <div className="monaco-code__review-thread-actions">
                          <button
                            type="button"
                            className="monaco-code__review-mini-btn"
                            onClick={() =>
                              openDiffReviewComposer(
                                comment.side,
                                comment.startLine,
                                comment.endLine,
                                comment,
                              )
                            }
                          >
                            {language === "zh-CN" ? "编辑" : "Edit"}
                          </button>
                          <button
                            type="button"
                            className="monaco-code__review-mini-btn"
                            onClick={() => handleToggleReviewCommentResolved(comment)}
                          >
                            {comment.status === "resolved"
                              ? language === "zh-CN"
                                ? "重新打开"
                                : "Reopen"
                              : language === "zh-CN"
                                ? "标记已解决"
                                : "Resolve"}
                          </button>
                          <button
                            type="button"
                            className="monaco-code__review-mini-btn monaco-code__review-mini-btn--danger"
                            onClick={() => handleDeleteReviewComment(comment.id)}
                          >
                            {language === "zh-CN" ? "删除" : "Delete"}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : null}
              {activeIsWorkingTreeGitDiff ? (
                <div className="monaco-code__inline-bar monaco-code__hunks" aria-label="Diff hunks">
                  {([[ch.gitStageHunk, menuLabel("暂存当前块", "Stage Hunk")], [ch.gitUnstageHunk, menuLabel("取消暂存块", "Unstage Hunk")],
                    [ch.gitRevertHunk, menuLabel("撤销当前块", "Revert Hunk")]] as const).map(([channel, title]) =>
                      <button key={channel} disabled={!!gitBusyKey || activeFileTab.dirty || !activeTabReady || !inWorkspace(activeFileTab) || !activeGitChange ||
                        (channel === ch.gitUnstageHunk ? !activeGitChange.indexStatus.trim() || activeGitChange.indexStatus.trim() === "?" : !activeGitChange.worktreeStatus.trim() && activeGitChange.indexStatus.trim() !== "?")}
                        onClick={() => void mutateHunk(channel).catch(actionError)}>{title}</button>)}
                </div>
              ) : null}
            </>
          ) : null}
          {/* Editor Split Stage */}
          <div ref={splitContainerRef} className="monaco-code__split-stage">
            {/* Primary Editor Viewport */}
            <div
              className="monaco-code__viewport"
              onFocusCapture={() => { focusedGroup.current = "primary"; }}
              onPointerDownCapture={() => { focusedGroup.current = "primary"; }}
              style={splitOpen ? { flex: `0 0 ${(splitRatio * 100).toFixed(2)}%` } : undefined}
            >
              {draggingTab && !splitOpen && <div className="monaco-code__split-drop" {...secondaryDrop}>{t.splitEditor}</div>}
              {/* Full-Tab Git Graph View */}
              {tabs.some(tab => tab.kind === "git-graph") ? (
                <div className={`monaco-code__git-graph-stage${activeTab?.kind !== "git-graph" ? " monaco-code__git-graph-stage--hidden" : ""}`} aria-hidden={activeTab?.kind !== "git-graph"} inert={activeTab?.kind !== "git-graph"}>
                  <CodeGitGraphTab
                    isActive={activeTab?.kind === "git-graph"}
                    initialSelectedHash={graphSelection?.selectedHash}
                    initialCompareHash={graphSelection?.compareHash}
                    onSelectionChange={updateGraphSelection}
                    onReviewCommit={openCommitReviewTab}
                    hostId={hostId}
                    repositoryPath={graphRepositoryPath}
                    status={effectiveGitStatus ?? undefined}
                    language={language}
                    loading={gitLoading}
                    onRefresh={refreshGraph}
                    onSelectBranch={selectGraphBranch}
                    onLoadMore={loadMoreGraph}
                    onOpenWorkingFile={openGraphWorkingFile}
                    onOpenCommitFile={openCommitDiffTab}
                  />
                </div>
              ) : null}

              {tabs.filter((tab): tab is OpenCommitReviewTab => tab.kind === "commit-review").map(tab => (
                <div key={tab.id} className={`monaco-code__git-graph-stage${activeTabId !== tab.id ? " monaco-code__git-graph-stage--hidden" : ""}`} aria-hidden={activeTabId !== tab.id} inert={activeTabId !== tab.id}>
                  <StoredCommitReviewTab tab={tab} language={language} isActive={activeTabId === tab.id} onOpenCommitFile={openCommitDiffTab} />
                </div>
              ))}

              {/* Monaco Host */}
              <div
                ref={editorHostRef}
                className={`monaco-code__editor-host${
                  activeTabReady ? "" : " monaco-code__editor-host--hidden"
                }`}
              />

              {/* Rich File Viewer Stage (PDF, CSV/TSV Table, Image / Image Diff) */}
              {activeRichViewerActive && activeFileTab && activeRichViewerKind ? (
                <div className="monaco-code__editor-host" data-testid="rich-viewer-stage">
                  <RichFileViewerHost
                    kind={activeRichViewerKind}
                    tab={activeFileTab}
                    hostId={hostId}
                    language={language}
                    saving={savingTabId === activeFileTab.id}
                    onSaveText={(nextText) => handleRichViewerSaveText(activeFileTab, nextText)}
                    onDirtyChange={(dirty, nextText) => handleRichViewerDirtyChange(activeFileTab, dirty, nextText)}
                    onOpenExternal={() => {
                      const targetHostId = activeFileTab.hostId ?? hostId;
                      if (!targetHostId) return;
                      void window.moshi?.invoke(ch.revealInFinder, { hostId: targetHostId, path: activeFileTab.path }).catch(() => undefined);
                    }}
                    onViewRawSource={toggleActiveRawSource}
                  />
                </div>
              ) : null}

              {/* Empty / Loading / Error states */}
              {!activeTab ? (
                <div className="monaco-code__empty">
                  <h3>{t.emptyTitle}</h3>
                  <p>{t.emptyHint}</p>
                  <div className="monaco-code__empty-keys">
                    <button
                      type="button"
                      className="monaco-code__btn"
                      onClick={() => void openQuickOpenModal()}
                    >
                      {quickOpenShortcutText} {t.sidebarFiles}
                    </button>
                    <button
                      type="button"
                      className="monaco-code__btn"
                      onClick={openGitGraphTab}
                    >
                      <BranchIcon />
                      <span>Git Graph</span>
                    </button>
                  </div>
                </div>
              ) : activeFileTab?.loading ? (
                <div className="monaco-code__empty">
                  <div className="monaco-code__spinner" />
                  <p>{t.loading}</p>
                </div>
              ) : activeFileTab?.error ? (
                <div className="monaco-code__empty">
                  <p>{activeFileTab.error}</p>
                </div>
              ) : activeRichViewerActive ? null : activeFileTab?.isBinary ? (
                <div className="monaco-code__empty">
                  <p>{t.binaryFile}</p>
                </div>
              ) : activeFileTab?.isTooLarge ? (
                <div className="monaco-code__empty">
                  <p>{t.tooLargeFile}</p>
                </div>
              ) : null}

              {/* Floating Toast Notification */}
              {toast ? (
                <div className={`monaco-code__toast-float monaco-code__toast--${toast.tone ?? "ok"}`}>
                  {toast.text}
                </div>
              ) : null}

              {/* Cursor-Style Line-Level Inline AI Box (`⌘K`) */}
              {inlineAi && inlineAi.tabId === activeTabId && activeTabReady ? (
                <MonacoInlineAiBox
                  key={inlineAi.nonce}
                  language={language}
                  settings={settings}
                  onUpdateSettings={updateSettings}
                  targetSessionName={targetSessionName}
                  target={inlineAi.target}
                  initialMode={inlineAi.initialMode}
                  initialPrompt={inlineAi.initialPrompt}
                  autoRun={inlineAi.autoRun}
                  projectRules={projectRulesRef.current?.content || undefined}
                  topPx={inlineAiTopPx}
                  canEdit={!activeFileTab?.revision}
                  onApplyEdit={handleApplyInlineAiEdit}
                  onClose={() => {
                    setInlineAi(null);
                    getActiveCodeEditor()?.focus();
                  }}
                  onSendToTerminal={onSendToSession}
                  onOpenSettings={onOpenSettings}
                  onHeightChange={handleInlineAiHeightChange}
                />
              ) : null}

              {/* Diff Inline Review Comment Composer (anchored via Monaco IViewZone spacer) */}
              {diffReviewComposer && diffReviewComposer.tabId === activeTabId && activeTabReady ? (
                <DiffReviewComposerOverlay
                  composer={diffReviewComposer}
                  position={reviewComposerPos}
                  body={diffReviewBody}
                  language={language}
                  t={t}
                  onBodyChange={setDiffReviewBody}
                  onClose={() => {
                    setDiffReviewComposer(null);
                    setDiffReviewBody("");
                    getActiveCodeEditor()?.focus();
                  }}
                  onSubmit={handleSubmitDiffReviewComment}
                />
              ) : null}

              {/* Cursor Selection Hover Pill — positioned near selected line & HIDDEN whenever inlineAi or review composer is open! */}
              {selection && selectionPillPos && activeTabReady && !inlineAi && !diffReviewComposer ? (
                <div
                  className="monaco-code__selection-pill"
                  style={{ top: `${selectionPillPos.top}px`, left: `${selectionPillPos.left}px` }}
                  onMouseDown={(e) => e.preventDefault()}
                >
                  {activeFileTab ? (
                    <>
                      <button
                        type="button"
                        className="monaco-code__pill-btn monaco-code__pill-btn--review"
                        onClick={() =>
                          openDiffReviewComposer("modified", selection.startLine, selection.endLine)
                        }
                      >
                        <span>+ Comment</span>
                      </button>
                      <span className="monaco-code__pill-sep" aria-hidden="true" />
                    </>
                  ) : null}
                  <button
                    type="button"
                    className="monaco-code__pill-btn"
                    onClick={addCurrentToContextCapsules}
                  >
                    <span>Add to Agent</span>
                    <kbd>{addCtxShortcutText}</kbd>
                  </button>
                  <span className="monaco-code__pill-sep" aria-hidden="true" />
                  <button
                    type="button"
                    className="monaco-code__pill-btn monaco-code__pill-btn--chat"
                    onClick={() => openInlineAiBox()}
                  >
                    <span>Chat</span>
                    <kbd>{inlineAiShortcutText}</kbd>
                  </button>
                </div>
              ) : null}

              {/* Quick Open Modal (`⌘P`) */}
              {quickOpenOpen ? (
                <QuickOpenModal
                  query={quickOpenQuery}
                  selectedIndex={quickOpenIndex}
                  loading={quickOpenLoading}
                  filteredFiles={filteredQuickOpen}
                  rootPath={workspacePath || effectiveGitStatus?.repositoryPath}
                  t={t}
                  onQueryChange={setQuickOpenQuery}
                  onSelectedIndexChange={setQuickOpenIndex}
                  onClose={() => setQuickOpenOpen(false)}
                  onNavigate={navigateToLocation}
                />
              ) : null}

              {/* Symbol Outline Modal (`⇧⌘O`) */}
              {symbolModalOpen ? (
                <SymbolOutlineModal
                  query={symbolModalQuery}
                  selectedIndex={symbolModalIndex}
                  filteredSymbols={filteredModalSymbols}
                  t={t}
                  onQueryChange={setSymbolModalQuery}
                  onSelectedIndexChange={setSymbolModalIndex}
                  onClose={() => setSymbolModalOpen(false)}
                  onRevealLine={revealLineInEditor}
                />
              ) : null}

              {/* Go to Line Modal (`⌥L`) */}
              {goToLineOpen ? (
                <GoToLineModal
                  value={goToLineValue}
                  t={t}
                  onValueChange={setGoToLineValue}
                  onClose={() => setGoToLineOpen(false)}
                  onRevealLine={revealLineInEditor}
                />
              ) : null}

              {workspaceSymbolsOpen ? (
                <WorkspaceSymbolsDialog
                  language={language}
                  query={workspaceSymbolQuery}
                  selectedIndex={workspaceSymbolIndex}
                  results={workspaceSymbolResults}
                  indexStatus={indexStatus}
                  onQueryChange={setWorkspaceSymbolQuery}
                  onSelectedIndexChange={setWorkspaceSymbolIndex}
                  onClose={() => setWorkspaceSymbolsOpen(false)}
                  onNavigate={navigateToLocation}
                />
              ) : null}

            </div>

            {/* Secondary Split Editor Pane (`◫`) */}
            {splitOpen ? (
              <>
                <div
                  className="monaco-code__split-resizer"
                  role="separator"
                  aria-orientation="vertical"
                  onMouseDown={startSplitResize}
                />
                <div className="monaco-code__split-secondary" {...secondaryDrop}
                  onFocusCapture={() => { focusedGroup.current = "secondary"; }} onPointerDownCapture={() => { focusedGroup.current = "secondary"; }}>
                  <div className="monaco-code__split-head">
                    <div className="monaco-code__group-tabs" role="tablist" aria-label={t.splitEditor}>
                      {secondaryTabIds.map(id => {
                        const tab = fileTabs.find(item => item.id === id);
                        if (!tab) return null;
                        return <div key={id} className="monaco-code__group-tab" {...tabEvents(tab, "secondary")}>
                          <button type="button" role="tab" aria-selected={id === activeSecondaryTabId}
                            onClick={() => focusSecondary(id)} title={tab.path}><FileTypeIcon name={tab.name}/>{tab.name}{tab.dirty ? " •" : ""}</button>
                          <button type="button" className="monaco-code__tab-close" aria-label={t.close + " " + tab.name} title={t.close + " " + tab.name} onClick={() => requestClose([id], "secondary")}>×</button>
                        </div>;
                      })}
                    </div>
                    <button
                      type="button"
                      className="monaco-code__tab-close"
                      title={t.closeSplit} aria-label={t.closeSplit}
                      onClick={() => setSplitOpen(false)}
                    >
                      ×
                    </button>
                  </div>
                  {secondaryTab?.id !== activeTabId && renderDiskBanner(secondaryTab)}
                  <div className="monaco-code__split-body">
                    <div
                      ref={secondaryEditorHostRef}
                      className={`monaco-code__editor-host${
                        secondaryReady ? "" : " monaco-code__editor-host--hidden"
                      }`}
                    />
                    {!secondaryTab ? (
                      <div className="monaco-code__empty">
                        <p>{t.splitEmptyHint}</p>
                      </div>
                    ) : secondaryTab.loading ? (
                      <div className="monaco-code__empty">
                        <div className="monaco-code__spinner" />
                      </div>
                    ) : secondaryTab.error ? (
                      <div className="monaco-code__empty">
                        <p>{secondaryTab.error}</p>
                      </div>
                    ) : null}
                  </div>
                </div>
              </>
            ) : null}
          </div>

          {/* VS Code Style Inline Peek References / Definitions View (`⌥⇧F12` / `⌃G` / `F12`) */}
          {symbolPicker ? (
            <CodePeekReferencesView
              title={symbolPicker.title}
              symbol={symbolPicker.symbol}
              hostId={symbolPicker.hostId ?? hostId ?? ""}
              locations={symbolPicker.locations}
              durationMs={symbolPicker.durationMs}
              language={language}
              colorScheme={colorScheme}
              fontSize={settings.fontSize}
              tabSize={settings.tabSize}
              workspacePath={workspacePath}
              getOpenContent={(filePath) => {
                const resolvedHostId = symbolPicker.hostId ?? hostId;
                const key = getBufferKey(resolvedHostId, filePath);
                const liveModel = sourceModelsRef.current.get(key);
                if (liveModel && !liveModel.isDisposed()) return liveModel.getValue();
                const openTab = tabsRef.current.find(
                  (item): item is OpenFileTab =>
                    item.kind === "file" && !item.revision && item.hostId === resolvedHostId && normalizePath(item.path) === normalizePath(filePath),
                );
                return openTab && !openTab.loading && !openTab.isBinary ? openTab.content : null;
              }}
              onJump={(loc) => {
                setSymbolPicker(null);
                navigateToLocation(
                  { hostId: symbolPicker.hostId, path: loc.path, line: loc.line, column: loc.column, mode: "source" },
                  true,
                );
              }}
              onClose={() => {
                setSymbolPicker(null);
                getActiveCodeEditor()?.focus();
              }}
            />
          ) : null}

          {problemsOpen && <CodeProblemsPanel language={language} diagnostics={allDiagnostics} activeFilePath={activeTabPath ?? undefined}
            onClose={() => setProblemsOpen(false)} onJump={item => navigateToLocation({ hostId, path: item.path, line: item.startLine, column: item.startColumn, mode: "source" })}
            onAskAgentFix={onSendToSession ? item => void dispatchToSession(`${item.path}:${item.startLine}:${item.startColumn}\n${item.message}`) : undefined} />}
        </div>
      </div>
      {/* Compact Status Footer with Clickable Blame Pill */}
      <CodeStatusFooter
        t={t}
        language={language}
        problemsOpen={problemsOpen}
        allDiagnostics={allDiagnostics}
        activeServer={activeServer}
        indexLabel={indexLabel}
        currentBlame={currentBlame}
        activeFileTab={activeFileTab}
        quickOpenShortcutText={quickOpenShortcutText}
        inlineAiShortcutText={inlineAiShortcutText}
        addCtxShortcutText={addCtxShortcutText}
        findReferencesShortcut={settings.shortcuts.findReferences}
        cursorPos={cursorPos}
        hostName={hostName}
        onToggleProblems={() => { revealNarrowEditor(); setProblemsOpen((v) => !v); }}
        onOpenEditorSettings={openEditorSettings}
        onOpenBlameCommit={(tab, commit) => {
          void openFile(tab.path, {
            mode: "diff",
            revision: commit,
            repositoryPath: tab.repositoryPath,
            relativePath: tab.relativePath,
            forceReloadDiff: true,
          });
        }}
      />
    </div>
  );
}
