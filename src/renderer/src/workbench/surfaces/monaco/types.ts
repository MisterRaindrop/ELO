import type {
  Language,
  RemoteDirectoryListing,
  RemoteGitChange,
  RemoteGitCommitFile,
} from "../../../../../shared/contracts";
import type {
  CodePopoutLogSource,
  CodeSurfaceTransfer,
  CodeTransferReceipt,
  PersistedCodeTabSpec,
  GitLabLogTarget,
  SurfaceSymbolLocation,
} from "../../../../../shared/surface-workbench";
import type { GitSidebarState } from "../../GitSidebar";
import type { ReviewCommentSide } from "../CodeReviewCommentsStore";
import type { InlineAiTarget } from "../MonacoInlineAiBox";

export type { CodeSurfaceTransfer, CodeViewState, PersistedCodeTabSpec, TransferredDraft } from "../../../../../shared/surface-workbench";

export interface MonacoCodeOpenTarget {
  nonce: number;
  path: string;
  line?: number;
  mode?: "source" | "diff";
  revision?: string;
  baseRevision?: string;
  openSidebarView?: "git";
}

export interface MonacoCodeSurfaceProps {
  hostId?: string;
  hostName?: string;
  workspacePath?: string;
  active?: boolean;
  targetSessionName?: string;
  gitLabPopout?: { source?: CodePopoutLogSource; fill(prompt: string, target: GitLabLogTarget): Promise<void> };
  language: Language;
  colorScheme: "dark" | "light";
  openTarget?: MonacoCodeOpenTarget | null;
  gitState?: GitSidebarState;
  onRefreshGit?(): void;
  onReadRemoteDirectory(path: string, signal?: AbortSignal): Promise<RemoteDirectoryListing>;
  onSendToSession?(prompt: string, reviewReceiptId?: string): Promise<void>;
  onOpenInVSCode?(path: string): Promise<void>;
  onOpenSettings?(page: "codeEditor" | "shortcuts"): void;
  onOpenGlobalSearch?(query?: string): void;
  transfer?: CodeSurfaceTransfer;
  transferring?: boolean;
  autoSaveOnUnload?: boolean;
  onTransferResult?(receipt: CodeTransferReceipt): void;
  onRegisterFlushDirty?(flush: () => Promise<CodeSurfaceTransfer>): void;
}

export type EditorMode = "source" | "diff";
export type DiffLayout = "split" | "inline";
export type SidebarViewId = "files" | "search" | "git" | "plugins" | "todo" | "outline" | "git-graph";
export type SidebarPanelView = Exclude<SidebarViewId, "git-graph">;
export type GitViewMode = "list" | "tree";
export type GitSortMode = "path" | "name" | "status";

export interface GitOutputEntry {
  id: number;
  time: string;
  cmd: string;
  ok: boolean;
  text: string;
}

export interface GitChangeTreeDirNode {
  kind: "dir";
  name: string;
  relPath: string;
  children: GitChangeTreeNode[];
  fileCount: number;
}

export interface GitChangeTreeFileNode {
  kind: "file";
  name: string;
  change: RemoteGitChange;
}

export type GitChangeTreeNode = GitChangeTreeDirNode | GitChangeTreeFileNode;

export interface SidebarViewCatalogItem {
  id: SidebarViewId;
  label: { "zh-CN": string; en: string };
  shortcut?: string;
}

export const SIDEBAR_VIEW_CATALOG: readonly SidebarViewCatalogItem[] = [
  { id: "files", label: { "zh-CN": "文件", en: "Explorer" }, shortcut: "⇧⌘E" },
  { id: "search", label: { "zh-CN": "搜索", en: "Search" }, shortcut: "⇧⌘F" },
  { id: "git", label: { "zh-CN": "源码管理", en: "Source Control" }, shortcut: "⌃⇧G" },
  { id: "plugins", label: { "zh-CN": "扩展", en: "Extensions" }, shortcut: "⇧⌘X" },
  { id: "todo", label: { "zh-CN": "待办事项", en: "TODO Tree" } },
  { id: "outline", label: { "zh-CN": "代码大纲", en: "CodeMap Outline" } },
  { id: "git-graph", label: { "zh-CN": "提交图", en: "Git Graph" } },
] as const;

export const SIDEBAR_VIEW_ID_SET = new Set<string>(SIDEBAR_VIEW_CATALOG.map((item) => item.id));
export const GIT_VIEW_MODE_STORAGE_KEY = "moshi-hub.code-git-view-mode.v1";
export const GIT_SORT_MODE_STORAGE_KEY = "moshi-hub.code-git-sort-mode.v1";
export const WORKSPACE_SESSION_STORAGE_PREFIX = "moshi-hub.code-workspace-session.v1::";
export const MAX_PERSISTED_TABS = 16;

export type ExplorerEdit = { kind: "file" | "folder" | "rename"; path: string; value: string };
export type GitPanel = "checkout" | "new-branch" | "delete-branch" | "rename-branch" | "merge" | "rebase" | "tags" | "worktrees";
export const tabDragType = "application/x-moshi-code-tab";
export const entryDragType = "application/x-moshi-code-entry";

export interface PersistedCodeWorkspaceSession {
  tabs: PersistedCodeTabSpec[];
  activeIndex: number;
  expandedDirs: string[];
  sidebarView: SidebarPanelView;
}

export const GIT_GRAPH_TAB_ID = "__git_graph__";

export interface OpenGitGraphTab {
  hostId?: string;
  repositoryPath?: string;
  id: typeof GIT_GRAPH_TAB_ID;
  kind: "git-graph";
  name: string;
  selectedHash?: string | null;
  compareHash?: string | null;
}

export interface OpenCommitReviewTab {
  id: string;
  kind: "commit-review";
  name: string;
  hostId?: string;
  repositoryPath: string;
  revision: string;
  baseRevision?: string;
  subject?: string;
  authorName?: string;
  authoredAt?: string;
  initialFiles?: RemoteGitCommitFile[];
}

export interface OpenFileTab {
  id: string;
  kind: "file";
  hostId?: string;
  path: string;
  name: string;
  language: string;
  mode: EditorMode;
  revision?: string;
  baseRevision?: string;
  content: string;
  savedContent: string;
  originalContent: string;
  dirty: boolean;
  loading: boolean;
  error?: string;
  isBinary?: boolean;
  isTooLarge?: boolean;
  isNew?: boolean;
  isDeleted?: boolean;
  binaryBase64?: string;
  originalBinaryBase64?: string;
  modifiedBinaryBase64?: string;
  sourceLoaded: boolean;
  diffLoaded: boolean;
  repositoryPath?: string;
  relativePath?: string;
  originalRelativePath?: string;
}

export type OpenTab = OpenFileTab | OpenGitGraphTab | OpenCommitReviewTab;

export interface JumpLocation {
  hostId?: string;
  path: string;
  line: number;
  column?: number;
  mode: EditorMode;
  revision?: string;
  baseRevision?: string;
}

export interface SelectionSnapshot {
  path: string;
  relativePath: string;
  language: string;
  startLine: number;
  endLine: number;
  text: string;
}

export interface SymbolPickerState {
  title: string;
  symbol: string;
  hostId?: string;
  locations: SurfaceSymbolLocation[];
  durationMs: number;
}

export interface InlineAiSessionState {
  nonce: number;
  tabId: string;
  target: InlineAiTarget;
  initialMode: "ask" | "edit";
  initialPrompt?: string;
  autoRun?: boolean;
}

export interface DiffReviewComposerState {
  nonce: number;
  tabId: string;
  hostId: string;
  repositoryPath: string;
  relativePath: string;
  side: ReviewCommentSide;
  startLine: number;
  endLine: number;
  codeSnippet: string;
  baselineModifiedSnippet?: string;
  editingCommentId?: string;
  initialBody?: string;
}

export const MONACO_FONT_FAMILY = '"SF Mono", ui-monospace, Menlo, monospace';
export const NOISE_NAMES = new Set([".DS_Store"]);
export const GRAPH_LANE_COLORS = ["#60a5fa", "#34d399", "#fbbf24", "#c084fc", "#fb7185", "#38bdf8"];
