import type { BrowserElementCapture } from "./browser-agent-loop";
import type { BrowserSignInImportOffer } from "./browser-cookies/types";
import type { InlineAiProvider, LspLanguageId } from "./code-editor-settings";
import type { Language } from "./contracts";

export type SurfaceSnapEdge = "left" | "right" | "top" | "bottom";

export interface SurfaceGitActionResult {
  ok: boolean;
  output: string;
}

export interface SurfaceGitCheckoutRequest {
  hostId: string;
  repositoryPath: string;
  branch: string;
}

export interface SurfaceGitCreateBranchRequest {
  hostId: string;
  repositoryPath: string;
  name: string;
  startPoint?: string;
}

export interface SurfaceGitStashRequest {
  hostId: string;
  repositoryPath: string;
  message?: string;
}

export interface SurfaceGitGenerateCommitMsgRequest {
  hostId: string;
  repositoryPath: string;
  provider: InlineAiProvider;
  model?: string;
  baseUrl?: string;
}

/** Captured at popout creation. The ordinary manual paste target continues to follow focus. */
export interface CodePopoutLogSource {
  hostId: string;
  sessionId: string;
  sessionName: string;
  directory: string;
}

export interface GitLabLogTarget {
  sourceDirectory: string;
  hostId: string;
  sessionId: string;
  repositoryPath: string;
}

export interface TransferredDraft {
  hostId?: string;
  path: string;
  content: string;
  savedContent: string;
  deleted: boolean;
  conflicted?: boolean;
}

export interface CodeSurfaceTransfer {
  id: string;
  time: number;
  hostId?: string;
  workspacePath?: string;
  tabs: (PersistedCodeTabSpec & { id: string; hostId?: string; loaded?: boolean })[];
  activeTabId: string | null;
  split?: {
    tabIds: string[];
    secondaryOnlyIds: string[];
    activeTabId: string | null;
    ratio: number;
    focused: boolean;
    views: [string, CodeViewState][];
  };
  drafts: TransferredDraft[];
}

export type CodeViewState = { lineNumber: number; column: number; scrollTop: number; scrollLeft?: number };
export interface PersistedCodeTabSpec {
  viewState?: CodeViewState;
  kind: "file" | "git-graph" | "commit-review";
  selectedHash?: string | null;
  compareHash?: string | null;
  repositoryPath?: string;
  originalRelativePath?: string;
  subject?: string;
  authorName?: string;
  authoredAt?: string;
  path?: string;
  mode?: "source" | "diff";
  revision?: string;
  baseRevision?: string;
}

export interface CodeTransferReceipt {
  id: string;
  restored: boolean;
}

export interface CodePopoutPayload {
  transfer?: CodeSurfaceTransfer;
  ownerScopeKey?: string;
  snapDockingEnabled?: boolean;
  dockEdge?: SurfaceSnapEdge;
  gitLabLogSource?: CodePopoutLogSource;
  hostId?: string;
  hostName?: string;
  workspacePath?: string;
  targetSessionName?: string;
  language: Language;
  colorScheme: "dark" | "light";
  activeFilePath?: string;
  activeLine?: number;
  screenX?: number;
  screenY?: number;
  width?: number;
  height?: number;
}

export interface CodePopoutDockRequest {
  transfer?: CodeSurfaceTransfer;
  dockEdge?: SurfaceSnapEdge;
  activeFilePath?: string;
  activeLine?: number;
}

export interface CodeSendToAgentRequest {
  gitLabLogTarget?: GitLabLogTarget;
  prompt: string;
  reviewReceiptId?: string;
  focusMain?: boolean;
}

export type RightSurfaceKind =
  | "launcher"
  | "browser"
  | "code"
  | "files"
  | "markdown"
  | "search";

export type EmbeddedCodeEngine = "openvscode-server" | "code-server" | "code-serve-web";

export interface EmbeddedCodeEnsureRequest {
  hostId: string;
  folderPath?: string;
  theme?: "dark" | "light";
}

export interface EmbeddedCodeEnsureResult {
  url: string;
  baseUrl: string;
  engine: EmbeddedCodeEngine;
  hostId: string;
  folderPath?: string;
  isRemote: boolean;
  localPort: number;
  remotePort?: number;
}

export interface SurfaceHtmlPreviewRequest {
  hostId: string;
  filePath: string;
}

export interface SurfaceHtmlPreviewResult {
  url: string;
  title: string;
  filePath: string;
}

export interface SurfaceTunnelResolveRequest {
  hostId: string;
  url: string;
}

export interface SurfaceTunnelResolveResult {
  originalUrl: string;
  targetUrl: string;
  tunneled: boolean;
  hostId: string;
  hostName?: string;
  remotePort?: number;
  localPort?: number;
}

export interface SurfaceWebBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SurfaceWebSyncItem {
  id: string;
  kind: "browser" | "code";
  url: string;
  bounds: SurfaceWebBounds;
  reclaimPolicy?: "ephemeral-preview" | "stateful-interactive";
  profileId?: string;
}

export interface SurfaceWebActionRequest {
  id: string;
  action: "navigate" | "back" | "forward" | "reload" | "focus";
  url?: string;
}

export interface SurfaceWebPopoutRequest {
  id: string;
  title?: string;
}

export interface SurfaceWindowAdjustRequest {
  expanded: boolean;
  panelWidth: number;
}

export interface SurfaceWindowAdjustResult {
  expanded: boolean;
  appliedDeltaWidth: number;
}

export interface SurfaceSearchRequest {
  hostId: string;
  rootPath: string;
  query: string;
  caseSensitive?: boolean;
  regex?: boolean;
  wholeWord?: boolean;
  includeGlobs?: string[];
  excludeGlobs?: string[];
  maxResults?: number;
}

export interface SurfaceSearchReplaceRequest extends SurfaceSearchRequest {
  replacement: string;
  /** Optional list of specific absolute file paths (and optional line numbers) to restrict replacement */
  targetFiles?: Array<{ path: string; lines?: number[] }>;
  dryRun?: boolean;
}

export interface SurfaceSearchReplaceResult {
  filesChanged: number;
  replacements: number;
  changedPaths: string[];
  errors?: Array<{ path: string; error: string }>;
}

export interface SurfaceWorkspaceWatchRequest {
  hostId: string;
  rootPath: string;
  openFiles?: string[];
}

export interface MarkdownDocumentRequest {
  hostId: string;
  filePath: string;
}

interface MarkdownFileInfo {
  path: string;
  canonicalPath: string;
  sizeBytes: number;
  modifiedAt?: number;
  diskVersion: string;
}

/** The editor sees LF text without the UTF-8 signature. Versions describe the on-disk file. */
export type MarkdownDocumentResult = MarkdownFileInfo & {
  eol: "lf" | "crlf";
  hasBom: boolean;
} & (
  | { kind: "text"; content: string }
  | { kind: "binary" }
  | { kind: "too-large"; limitBytes: number }
);

export interface MarkdownSaveRequest extends MarkdownDocumentRequest {
  content: string;
  /** Omit for creation. Existing documents require a baseline or explicit overwrite. */
  expectedDiskVersion?: string;
  forceOverwrite?: boolean;
}

export type MarkdownSaveResult =
  | ({ ok: true } & MarkdownFileInfo)
  | { ok: false; kind: "conflict"; conflict: true; diskVersion: string; diskContent: string | null; modifiedAt?: number }
  | { ok: false; kind: "too-large"; limitBytes: number; sizeBytes: number }
  | { ok: false; kind: "binary" };

export interface MarkdownAssetRequest {
  hostId: string;
  documentPath: string;
  workspaceRoot?: string;
  src: string;
  allowRemote?: boolean;
}

export interface MarkdownAssetResult {
  mime: string;
  base64: string;
  sizeBytes: number;
  resolvedPath: string;
}

export interface MarkdownWatchRequest extends MarkdownDocumentRequest {
  subscriberId: string;
}

export interface MarkdownWatchResult {
  diskVersion: string;
}

export type MarkdownDocumentChangedEvent = MarkdownWatchRequest & MarkdownWatchResult & {
  type: "markdown-doc-changed";
};

export interface SurfaceFileCreateRequest {
  hostId: string;
  path: string;
  content?: string;
}

export interface SurfaceDirCreateRequest {
  hostId: string;
  path: string;
}

export interface SurfaceEntryRenameRequest {
  hostId: string;
  oldPath: string;
  newPath: string;
}

export interface SurfaceEntryDeleteRequest {
  hostId: string;
  path: string;
  useTrash?: boolean;
}

export interface SurfaceRevealPathRequest {
  hostId: string;
  path: string;
}

export interface SurfaceGitHunkRequest {
  hostId: string;
  repositoryPath: string;
  relativePath: string;
  patch: string;
}

export interface SurfaceGitCommitOpRequest {
  hostId: string;
  repositoryPath: string;
  revision: string;
  mode?: "soft" | "mixed" | "hard";
}

export interface SurfaceGitTagRequest {
  hostId: string;
  repositoryPath: string;
  name: string;
  revision?: string;
  message?: string;
}

export interface SurfaceGitBranchOpRequest {
  hostId: string;
  repositoryPath: string;
  branch: string;
  newName?: string;
  force?: boolean;
}

export interface SurfaceGitStashEntry {
  ref: string;
  index: number;
  message: string;
  date: string;
  branch?: string;
}

export interface SurfaceGitStashRefRequest {
  hostId: string;
  repositoryPath: string;
  stashRef: string;
}

export interface SurfaceGitWorktreeEntry {
  path: string;
  head: string;
  branch?: string;
  bare?: boolean;
  detached?: boolean;
}

export interface SurfaceGitLogSearchRequest {
  hostId: string;
  repositoryPath: string;
  query: string;
  mode?: "message" | "author" | "code";
  branch?: string;
  limit?: number;
}

export interface SurfaceGitLogSearchCommit {
  hash: string;
  shortHash: string;
  parents: string[];
  authorName: string;
  authorDate: string;
  subject: string;
  refs: string[];
}

export interface LspServerStatusEntry {
  language: LspLanguageId;
  serverName: string;
  command: string | null;
  available: boolean;
  state: "idle" | "starting" | "running" | "error" | "unavailable";
  error?: string;
  installHint: string;
}

export interface LspWorkspaceRequest {
  hostId: string;
  rootPath: string;
  language?: LspLanguageId;
  customPaths?: Partial<Record<LspLanguageId, string>>;
  compileCommandsPath?: string;
}

export interface LspDocumentSyncRequest {
  hostId: string;
  rootPath: string;
  path: string;
  languageId: string;
  version: number;
  text: string;
  action: "open" | "change" | "save" | "close";
  customPaths?: Partial<Record<LspLanguageId, string>>;
  compileCommandsPath?: string;
}

export interface LspPositionRequest {
  hostId: string;
  rootPath: string;
  path: string;
  languageId: string;
  line: number;
  column: number;
  newName?: string;
  customPaths?: Partial<Record<LspLanguageId, string>>;
  compileCommandsPath?: string;
}

export interface LspCompletionItem {
  label: string;
  kind?: number;
  detail?: string;
  documentation?: string;
  insertText?: string;
  insertTextFormat?: number;
  sortText?: string;
  filterText?: string;
  range?: { startLine: number; startColumn: number; endLine: number; endColumn: number };
  additionalTextEdits?: LspTextEdit[];
}

export interface LspHoverResult {
  contents: string;
  range?: { startLine: number; startColumn: number; endLine: number; endColumn: number };
}

export interface LspDiagnosticItem {
  path: string;
  relativePath: string;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  severity: "error" | "warning" | "info" | "hint";
  message: string;
  source?: string;
  code?: string;
}

export interface LspTextEdit {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  newText: string;
}

export interface LspRenamePreview {
  editsByFile: Array<{
    path: string;
    relativePath: string;
    edits: LspTextEdit[];
  }>;
  totalEdits: number;
}

export interface LspFormatRequest {
  hostId: string;
  rootPath: string;
  path: string;
  languageId: string;
  tabSize: number;
  insertSpaces: boolean;
  range?: { startLine: number; startColumn: number; endLine: number; endColumn: number };
  customPaths?: Partial<Record<LspLanguageId, string>>;
}

export interface InlineAiTestRequest {
  provider: InlineAiProvider;
  model?: string;
  baseUrl?: string;
  apiKeyOverride?: string;
}

export interface InlineAiTestResult {
  ok: boolean;
  latencyMs: number;
  model: string;
  message: string;
}

export interface InlineAiListModelsResult {
  models: string[];
  error?: string;
}

export interface SurfaceSearchMatch {
  line: number;
  column: number;
  text: string;
}

export interface SurfaceSearchFileGroup {
  path: string;
  relativePath: string;
  matches: SurfaceSearchMatch[];
}

export interface SurfaceSearchResult {
  engine: "rg" | "git-grep" | "grep";
  rootPath: string;
  groups: SurfaceSearchFileGroup[];
  totalMatches: number;
  truncated: boolean;
  durationMs: number;
}

export interface SurfaceFileWriteRequest {
  hostId: string;
  path: string;
  content: string;
}

export interface SurfaceFileWriteResult {
  path: string;
  size: number;
  modifiedAt: number;
}

export interface SurfaceGitFilePairRequest {
  originalRelativePath?: string;
  hostId: string;
  repositoryPath: string;
  relativePath: string;
  revision?: string;
  baseRevision?: string;
}

export interface SurfaceGitCompareRequest {
  hostId: string;
  repositoryPath: string;
  fromRevision: string;
  toRevision: string;
}

export interface SurfaceGitCompareFile {
  originalPath?: string;
  additions?: number;
  deletions?: number;
  isBinary?: boolean;
  status: string;
  path: string;
}

export interface SurfaceGitFilePairResult {
  repositoryPath: string;
  relativePath: string;
  absolutePath: string;
  original: string;
  modified: string;
  staged?: string;
  hasStagedBlob?: boolean;
  isNew: boolean;
  isDeleted: boolean;
  isBinary: boolean;
  revision?: string;
}

export interface SurfaceGitMutationRequest {
  hostId: string;
  repositoryPath: string;
  relativePath?: string;
}

export interface SurfaceGitCommitRequest {
  hostId: string;
  repositoryPath: string;
  message: string;
}

export interface SurfaceGitCommitResult {
  ok: boolean;
  output: string;
}

export interface SurfaceGitBlameRequest {
  hostId: string;
  repositoryPath: string;
  relativePath: string;
  line: number;
}

export interface SurfaceGitBlameResult {
  commit: string;
  shortHash: string;
  author: string;
  authorTime: number;
  summary: string;
  uncommitted: boolean;
}

export interface SurfaceGitGutterRequest {
  hostId: string;
  repositoryPath: string;
  relativePath: string;
}

export interface SurfaceGitGutterResult {
  added: number[];
  modified: number[];
  deleted: number[];
}

export interface SurfaceGitFileHistoryRequest {
  hostId: string;
  repositoryPath: string;
  relativePath: string;
  limit?: number;
}

export interface SurfaceGitFileHistoryEntry {
  revision: string;
  shortRevision: string;
  author: string;
  date: string;
  subject: string;
}

export interface SurfaceFileListRequest {
  hostId: string;
  rootPath: string;
  limit?: number;
}

export interface SurfaceFileListResult {
  rootPath: string;
  files: string[];
  truncated: boolean;
}

export interface SurfaceTodoScanRequest {
  hostId: string;
  rootPath: string;
  tags?: string[];
  maxResults?: number;
}

export interface SurfaceTodoItem {
  path: string;
  relativePath: string;
  line: number;
  tag: string;
  text: string;
}

export interface SurfaceSymbolDefRequest {
  hostId: string;
  rootPath: string;
  symbol: string;
  currentFilePath?: string;
  importSpecifier?: string;
}

export interface SurfaceSymbolLocation {
  path: string;
  relativePath: string;
  line: number;
  column: number;
  preview: string;
  kind: "definition" | "import" | "reference";
}

export interface SurfaceSymbolDefResult {
  symbol: string;
  locations: SurfaceSymbolLocation[];
  durationMs: number;
}

export interface WorkspaceIndexRequest {
  hostId: string;
  rootPath: string;
  rebuild?: boolean;
}

export interface WorkspaceIndexStatus {
  state: "idle" | "indexing" | "ready" | "error";
  symbolCount: number;
  fileCount: number;
  engine: "ctags" | "scanner";
  durationMs: number;
  error?: string;
}

export interface WorkspaceSymbol extends SurfaceSymbolLocation {
  name: string;
  symbolKind: string;
}

export interface WorkspaceSymbolsRequest extends WorkspaceIndexRequest {
  query: string;
  limit?: number;
}

export interface SwitchHeaderSourceRequest extends WorkspaceIndexRequest {
  path: string;
}

export interface InlineAiSecretStatusEntry {
  configured: boolean;
  source: "keychain" | "env" | "none";
}

export type InlineAiSecretStatusMap = Record<InlineAiProvider, InlineAiSecretStatusEntry>;

export interface InlineAiHistoryTurn {
  role: "user" | "assistant";
  content: string;
}

export interface InlineAiRunRequest {
  requestId: string;
  provider: InlineAiProvider;
  model?: string;
  baseUrl?: string;
  mode: "ask" | "edit";
  instruction: string;
  filePath: string;
  relativePath?: string;
  language: string;
  startLine: number;
  endLine: number;
  selectedCode: string;
  surroundingCode?: string;
  projectRules?: string;
  history?: InlineAiHistoryTurn[];
}

export type SurfaceWorkbenchEvent =
  | {
      type: "web-state";
      id: string;
      url: string;
      title: string;
      back: boolean;
      forward: boolean;
      loading: boolean;
      failed?: boolean;
      failureCode?: number;
      failureDescription?: string;
      failedUrl?: string;
    }
  | {
      type: "popout-changed";
      id: string;
      poppedOut: boolean;
    }
  | {
      type: "ai-chunk";
      requestId: string;
      delta: string;
    }
  | {
      type: "ai-done";
      requestId: string;
      fullText: string;
      editedCode?: string;
    }
  | {
      type: "ai-error";
      requestId: string;
      error: string;
    }
  | {
      type: "code-popout-changed";
      open: boolean;
      reason?: "return" | "closed";
      ownerScopeKey?: string;
      dockEdge?: SurfaceSnapEdge;
      activeFilePath?: string;
      activeLine?: number;
    }
  | { type: "code-popout-dock-request"; dockEdge?: SurfaceSnapEdge }
  | { type: "code-popout-restore"; ownerScopeKey?: string; transfer: CodeSurfaceTransfer }
  | { type: "code-popout-cancel"; ownerScopeKey?: string; id: string }
  | {
      type: "code-popout-snap-preview";
      edge: SurfaceSnapEdge | null;
    }
  | (CodeSendToAgentRequest & { type: "send-to-agent"; requestId?: string })
  | {
      type: "open-settings";
      page: "codeEditor" | "shortcuts";
    }
  | import("./markdown-popout").MarkdownRestore
  | import("./markdown-popout").MarkdownWindowChange
  | import("./markdown-popout").MarkdownCancel
  | MarkdownDocumentChangedEvent
  | {
      type: "workspace-fs-changed";
      hostId: string;
      rootPath: string;
      changedPaths: string[];
      gitChanged: boolean;
    }
  | {
      type: "lsp-diagnostics";
      hostId: string;
      rootPath: string;
      path: string;
      diagnostics: LspDiagnosticItem[];
    }
  | {
      type: "lsp-status";
      hostId: string;
      rootPath: string;
      statuses: LspServerStatusEntry[];
    }
  | {
      type: "web-diagnostics-summary";
      id: string;
      consoleErrorCount: number;
      consoleWarningCount: number;
      networkErrorCount: number;
    }
  | {
      type: "web-element-picked";
      id: string;
      capture: BrowserElementCapture;
    }
  | {
      type: "web-sign-in-import-offer";
      id: string;
      offer: BrowserSignInImportOffer | null;
    };

export const surfaceWorkbenchChannels = {
  markdownDocumentRead: "moshi-surface:markdown-document-read",
  markdownDocumentSave: "moshi-surface:markdown-document-save",
  markdownAssetRead: "moshi-surface:markdown-asset-read",
  markdownWatchStart: "moshi-surface:markdown-watch-start",
  markdownWatchStop: "moshi-surface:markdown-watch-stop",
  htmlPreview: "moshi-surface:html-preview",
  htmlPreviewRelease: "moshi-surface:html-preview-release",
  localFileRead: "moshi-surface:local-file-read",
  localFileResolveLinks: "moshi-surface:local-file-resolve-links",
  codeEnsure: "moshi-surface:code-ensure",
  codeStop: "moshi-surface:code-stop",
  tunnelResolve: "moshi-surface:tunnel-resolve",
  tunnelRelease: "moshi-surface:tunnel-release",
  webSync: "moshi-surface:web-sync",
  webAction: "moshi-surface:web-action",
  webClose: "moshi-surface:web-close",
  webPopout: "moshi-surface:web-popout",
  webDock: "moshi-surface:web-dock",
  webCaptureScreenshot: "moshi-surface:web-capture-screenshot",
  webInspectMode: "moshi-surface:web-inspect-mode",
  webToggleDevTools: "moshi-surface:web-toggle-devtools",
  webDiagnosticsGet: "moshi-surface:web-diagnostics-get",
  webDiagnosticsClear: "moshi-surface:web-diagnostics-clear",
  webProfileList: "moshi-surface:web-profile-list",
  webProfileCreate: "moshi-surface:web-profile-create",
  webProfileDelete: "moshi-surface:web-profile-delete",
  webImportCookies: "moshi-surface:web-import-cookies",
  webClearProfileCookies: "moshi-surface:web-clear-profile-cookies",
  webCookieDetectBrowsers: "moshi-surface:web-cookie-detect-browsers",
  webCookieListSourceSites: "moshi-surface:web-cookie-list-source-sites",
  webCookieConfirmAllSites: "moshi-surface:web-cookie-confirm-all-sites",
  webCookieImportFromBrowser: "moshi-surface:web-cookie-import-from-browser",
  webCookieRefreshSource: "moshi-surface:web-cookie-refresh-source",
  webCookieRefresh: "moshi-surface:web-cookie-refresh",
  webSignInOfferList: "moshi-surface:web-sign-in-offer-list",
  webSignInOfferRespond: "moshi-surface:web-sign-in-offer-respond",
  webSignInOfferSetOccluded: "moshi-surface:web-sign-in-offer-set-occluded",
  webCookieSettingsGet: "moshi-surface:web-cookie-settings-get",
  webCookieSettingsSet: "moshi-surface:web-cookie-settings-set",
  webSignInOfferClearDeclined: "moshi-surface:web-sign-in-offer-clear-declined",
  searchRun: "moshi-surface:search-run",
  searchReplace: "moshi-surface:search-replace",
  workspaceWatchStart: "moshi-surface:workspace-watch-start",
  workspaceWatchStop: "moshi-surface:workspace-watch-stop",
  fileWrite: "moshi-surface:file-write",
  fileCreate: "moshi-surface:file-create",
  dirCreate: "moshi-surface:dir-create",
  entryRename: "moshi-surface:entry-rename",
  entryDelete: "moshi-surface:entry-delete",
  revealInFinder: "moshi-surface:reveal-in-finder",
  fileList: "moshi-surface:file-list",
  gitFilePair: "moshi-surface:git-file-pair",
  gitStage: "moshi-surface:git-stage",
  gitUnstage: "moshi-surface:git-unstage",
  gitDiscard: "moshi-surface:git-discard",
  gitStageHunk: "moshi-surface:git-stage-hunk",
  gitUnstageHunk: "moshi-surface:git-unstage-hunk",
  gitRevertHunk: "moshi-surface:git-revert-hunk",
  gitCommit: "moshi-surface:git-commit",
  gitCommitAmend: "moshi-surface:git-commit-amend",
  gitUndoLastCommit: "moshi-surface:git-undo-last-commit",
  gitPull: "moshi-surface:git-pull",
  gitPush: "moshi-surface:git-push",
  gitFetch: "moshi-surface:git-fetch",
  gitCheckout: "moshi-surface:git-checkout",
  gitCreateBranch: "moshi-surface:git-create-branch",
  gitDeleteBranch: "moshi-surface:git-delete-branch",
  gitRenameBranch: "moshi-surface:git-rename-branch",
  gitMergeBranch: "moshi-surface:git-merge-branch",
  gitRebaseBranch: "moshi-surface:git-rebase-branch",
  gitCherryPick: "moshi-surface:git-cherry-pick",
  gitRevertCommit: "moshi-surface:git-revert-commit",
  gitReset: "moshi-surface:git-reset",
  gitCreateTag: "moshi-surface:git-create-tag",
  gitTagList: "moshi-surface:git-tag-list",
  gitDeleteTag: "moshi-surface:git-delete-tag",
  gitStashPush: "moshi-surface:git-stash-push",
  gitStashPop: "moshi-surface:git-stash-pop",
  gitStashList: "moshi-surface:git-stash-list",
  gitStashShow: "moshi-surface:git-stash-show",
  gitStashApply: "moshi-surface:git-stash-apply",
  gitStashDrop: "moshi-surface:git-stash-drop",
  gitWorktreeList: "moshi-surface:git-worktree-list",
  gitLogSearch: "moshi-surface:git-log-search",
  gitGenerateCommitMsg: "moshi-surface:git-generate-commit-msg",
  gitBlame: "moshi-surface:git-blame",
  gitGutter: "moshi-surface:git-gutter",
  gitFileHistory: "moshi-surface:git-file-history",
  gitCompareCommits: "moshi-surface:git-compare-commits",
  symbolDefs: "moshi-surface:symbol-defs",
  codeIndexStatus: "moshi-surface:code-index-status",
  codeWorkspaceSymbols: "moshi-surface:code-workspace-symbols",
  codeSwitchHeaderSource: "moshi-surface:code-switch-header-source",
  symbolRefs: "moshi-surface:symbol-refs",
  todoScan: "moshi-surface:todo-scan",
  lspStatus: "moshi-surface:lsp-status",
  lspRestart: "moshi-surface:lsp-restart",
  lspDocumentSync: "moshi-surface:lsp-document-sync",
  lspDefinition: "moshi-surface:lsp-definition",
  lspReferences: "moshi-surface:lsp-references",
  lspCompletion: "moshi-surface:lsp-completion",
  lspHover: "moshi-surface:lsp-hover",
  lspRenamePreview: "moshi-surface:lsp-rename-preview",
  lspRenameApply: "moshi-surface:lsp-rename-apply",
  lspFormat: "moshi-surface:lsp-format",
  aiSecretStatus: "moshi-surface:ai-secret-status",
  aiSecretSet: "moshi-surface:ai-secret-set",
  aiSecretClear: "moshi-surface:ai-secret-clear",
  aiTestConnection: "moshi-surface:ai-test-connection",
  aiListModels: "moshi-surface:ai-list-models",
  aiInlineRun: "moshi-surface:ai-inline-run",
  aiInlineCancel: "moshi-surface:ai-inline-cancel",
  markdownPopoutOpen: "moshi-surface:markdown-popout-open",
  markdownPopoutFocus: "moshi-surface:markdown-popout-focus",
  markdownPopoutRestored: "moshi-surface:markdown-popout-restored",
  markdownPopoutAppearance: "moshi-surface:markdown-popout-appearance",
  codePopoutOpen: "moshi-surface:code-popout-open",
  codePopoutDock: "moshi-surface:code-popout-dock",
  codePopoutReady: "moshi-surface:code-popout-ready",
  codePopoutState: "moshi-surface:code-popout-state",
  codeSendToAgent: "moshi-surface:code-send-to-agent",
  codeSendToAgentAck: "moshi-surface:code-send-to-agent-ack",
  codeOpenSettings: "moshi-surface:code-open-settings",
  windowAdjust: "moshi-surface:window-adjust",
} as const;

export const surfaceWorkbenchInvokeChannels: readonly string[] = Object.values(surfaceWorkbenchChannels);
export const surfaceWorkbenchEventChannel = "moshi-surface:event";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]"]);
const LOCAL_HTTP_SUFFIXES = [".local", ".localhost", ".internal", ".lan", ".home"];

function shouldDefaultToHttpHost(hostWithOptionalPort: string): boolean {
  const lower = hostWithOptionalPort.toLowerCase();
  if (!lower) return true;
  // Bracketed IPv6 literal like [::1] or [::1]:3000
  if (lower.startsWith("[")) return true;
  const host = lower.split(":", 1)[0];
  if (LOOPBACK_HOSTS.has(host)) return true;
  // IPv4 literal like 192.168.1.10 or 10.0.0.2
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(host)) return true;
  // Single-label intranet host (e.g. devbox:3000) or mDNS/LAN suffix
  if (!host.includes(".")) return true;
  return LOCAL_HTTP_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/**
 * Resolves raw user input from a browser address bar into an http(s) URL.
 * Localhost, IP literals, single-label hosts, and LAN suffixes default to `http://`;
 * public multi-label domains default to `https://`.
 */
export function resolveBrowserAddressInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "about:blank" || /^https?:\/\//iu.test(trimmed)) return trimmed;
  const authority = trimmed.split(/[/?#]/u, 1)[0] ?? "";
  return `${shouldDefaultToHttpHost(authority) ? "http" : "https"}://${trimmed}`;
}

export function normalizeSurfaceHttpUrl(raw: string | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed === "about:blank") return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function parseLoopbackHttpUrl(raw: string): {
  protocol: "http:" | "https:";
  port: number;
  pathAndQuery: string;
  hostname: string;
} | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const hostname = parsed.hostname.toLowerCase();
    if (!LOOPBACK_HOSTS.has(hostname)) return null;
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    return {
      protocol: parsed.protocol,
      port,
      pathAndQuery: `${parsed.pathname}${parsed.search}${parsed.hash}`,
      hostname,
    };
  } catch {
    return null;
  }
}

export function isValidSurfaceId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9._:-]{1,96}$/u.test(value);
}
