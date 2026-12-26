import { reviewWasSubmitted, subscribeReviewDelivery } from "./review-delivery";
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import {
  BackSymbol,
  BranchSymbol,
  CheckSymbol,
  ChevronSymbol,
  CloseSymbol,
  CommitSymbol,
  DiffSymbol,
  DocumentSymbol,
  ImageSymbol,
  MarkdownSymbol,
  PlusSymbol,
  TerminalSymbol,
} from "./symbols";

import {
  ipcChannels,
  type HostWorkbenchState,
  type Language,
  type PreparedRemoteFileDrag,
  type RemoteDirectoryEntry,
  type RemoteDirectoryListing,
  type RemoteFileDownloadResult,
  type RemoteEntriesUploadResult,
  type RemoteGitChange,
  type RemoteGitCommit,
  type RemoteGitCommitFile,
  type WorkbenchEntryRef,
  type WorkbenchItemRecord,
  type WorkbenchReviewComment,
} from "../../../shared/contracts";
import { useFocusScope } from "../focus-scope";
import { lazyPage, PageBoundary } from "../app/PageBoundary";
import type { WorkbenchDocumentState } from "./DocumentViewer";
import { GitGraphViewer } from "./GitGraphViewer";
import { GitSidebar, type GitSidebarState } from "./GitSidebar";
import { RemoteExplorer, type RemoteExplorerState } from "./RemoteExplorer";
import { ReviewSidebar, type ReviewTarget } from "./ReviewSidebar";
import {
  addWorkbenchItemToStack,
  activateWorkbenchEntry,
  closeWorkbenchEntry,
  closeWorkbenchStackItem,
  moveEntryToPane,
  setToolSidebar,
  stackWorkbenchItems,
  toggleWorkbenchSplit,
} from "./workbench-state";
import { InlineTextEdit } from "../InlineTextEdit";
import "./WorkbenchShell.css";

const DocumentViewer = lazyPage(() => import("./DocumentViewer").then((m) => ({ default: m.DocumentViewer })));

interface WorkbenchShellProps {
  state?: HostWorkbenchState;
  hostName?: string;
  language: Language;
  loading: boolean;
  terminalContent: ReactNode;
  explorerState?: RemoteExplorerState;
  gitState?: GitSidebarState;
  gitDirectoryOptions?: string[];
  documents?: Record<string, WorkbenchDocumentState>;
  onBrowseDirectory?(path?: string): void;
  onReadRemoteDirectory?(path: string): Promise<RemoteDirectoryListing>;
  onRefreshExplorer?(): void;
  onOpenRemoteFile?(entry: RemoteDirectoryEntry): void;
  onUploadRemoteFiles?(files: File[], remoteDirectory: string): Promise<void>;
  onUploadRemoteEntries?(remoteDirectory: string): Promise<RemoteEntriesUploadResult>;
  onDownloadRemoteFile?(entry: RemoteDirectoryEntry): Promise<RemoteFileDownloadResult>;
  onDeleteRemoteEntry?(entry: RemoteDirectoryEntry): Promise<void>;
  onPrepareRemoteFileDrag?(entry: RemoteDirectoryEntry): Promise<PreparedRemoteFileDrag>;
  onStartRemoteFileDrag?(token: string): void;
  onOpenInVSCode?(path: string): Promise<void>;
  onInspectGit?(directory: string): void;
  onRefreshGit?(): void;
  onLoadMoreGit?(): void;
  onSelectGitBranch?(ref?: string): void;
  onOpenGitChange?(change: RemoteGitChange): void;
  onOpenGitGraph?(commit?: RemoteGitCommit): void;
  onSelectGitGraphCommit?(item: WorkbenchItemRecord, commit: RemoteGitCommit): void;
  onOpenGitCommitFile?(item: WorkbenchItemRecord, commit: RemoteGitCommit, file: RemoteGitCommitFile): void;
  onRefreshDocument?(item: WorkbenchItemRecord): void;
  reviewSessionName?: string;
  reviewSessionConnected?: boolean;
  onSendReviewToSession?(sessionId: string, prompt: string, reviewReceiptId?: string): Promise<void>;
  onChange(state: HostWorkbenchState): void;
  voiceContent?: ReactNode;
  hideActivityBar?: boolean;
}

const labels = {
  "zh-CN": {
    explorer: "资源管理器",
    git: "Git",
    review: "Review",
    voice: "语音讨论",
    hide: "隐藏侧栏",
    hideActivity: "隐藏工具栏",
    showActivity: "显示工具栏",
    dock: "切换侧栏位置",
    split: "打开双分栏",
    unsplit: "取消分栏",
    loading: "正在恢复主机工作区…",
    noHost: "选择一个 Session 开始工作",
    noHostHint: "工作区按主机保存；同一主机切换 Session 时，文档和布局保持不变。",
    emptyPane: "此分栏还没有打开内容",
    emptyPaneHint: "从资源管理器双击文件，或把已有标签拖到这里。",
    close: "关闭",
    closeRight: "关闭右侧标签",
    closeAll: "关闭此分栏全部标签",
    unstack: "取消堆栈",
    stack: "标签堆栈",
    renameStack: "双击修改堆栈名称",
    openInVSCode: "在 VS Code 中打开",
    openingVSCode: "正在打开…",
    openVSCodeFailed: "无法打开 VS Code",
    copyPathHint: "双击复制完整路径；拖动可选取部分文字",
    pathCopied: "已复制完整路径",
    pathCopyFailed: "复制路径失败",
  },
  en: {
    explorer: "Explorer",
    git: "Git",
    review: "Review",
    voice: "Voice",
    hide: "Hide sidebar",
    hideActivity: "Hide activity bar",
    showActivity: "Show activity bar",
    dock: "Move sidebar",
    split: "Open split editor",
    unsplit: "Close split editor",
    loading: "Restoring Host workbench…",
    noHost: "Choose a Session to start",
    noHostHint: "Workspaces are saved by Host. Documents and layout stay put when Sessions change.",
    emptyPane: "Nothing is open in this pane",
    emptyPaneHint: "Double-click a file in Explorer, or drag an existing tab here.",
    close: "Close",
    closeRight: "Close tabs to the right",
    closeAll: "Close all tabs in this pane",
    unstack: "Unstack tabs",
    stack: "Tab stack",
    renameStack: "Double-click to rename stack",
    openInVSCode: "Open in VS Code",
    openingVSCode: "Opening…",
    openVSCodeFailed: "Unable to open VS Code",
    copyPathHint: "Double-click to copy the full path; drag to select part of it",
    pathCopied: "Full path copied",
    pathCopyFailed: "Could not copy path",
  },
} as const;

interface MenuState {
  paneId: string;
  entryId: string;
  x: number;
  y: number;
}

export function WorkbenchShell({
  state,
  hostName,
  language,
  loading,
  terminalContent,
  explorerState,
  gitState,
  gitDirectoryOptions = [],
  documents = {},
  onBrowseDirectory = () => undefined,
  onReadRemoteDirectory = async () => {
    throw new Error("Remote directory expansion is unavailable");
  },
  onRefreshExplorer = () => undefined,
  onOpenRemoteFile = () => undefined,
  onUploadRemoteFiles = async () => undefined,
  onUploadRemoteEntries = async () => ({ status: "cancelled" }),
  onDownloadRemoteFile = async () => ({ status: "cancelled" }),
  onDeleteRemoteEntry = async () => undefined,
  onPrepareRemoteFileDrag = async () => {
    throw new Error("Remote file drag is unavailable");
  },
  onStartRemoteFileDrag = () => undefined,
  onOpenInVSCode = async () => undefined,
  onInspectGit = () => undefined,
  onRefreshGit = () => undefined,
  onLoadMoreGit = () => undefined,
  onSelectGitBranch = () => undefined,
  onOpenGitChange = () => undefined,
  onOpenGitGraph = () => undefined,
  onSelectGitGraphCommit = () => undefined,
  onOpenGitCommitFile = () => undefined,
  onRefreshDocument = () => undefined,
  reviewSessionName,
  reviewSessionConnected = false,
  onSendReviewToSession = async () => undefined,
  onChange,
  voiceContent,
  hideActivityBar = false,
}: WorkbenchShellProps): React.JSX.Element {
  const t = labels[language];
  const [draggedItemId, setDraggedItemId] = useState<string>();
  const [menu, setMenu] = useState<MenuState>();
  const menuRef = useRef<HTMLDivElement>(null);
  useFocusScope(menuRef, {
    kind: "menu", enabled: Boolean(menu), initialFocus: "first",
    focusKey: menu?.entryId, onEscape: () => setMenu(undefined),
  });
  useEffect(() => {
    if (!menu) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target)) setMenu(undefined);
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [menu]);
  // The tab stack whose name is being edited in its tab.
  const [renamingStackId, setRenamingStackId] = useState<string>();
  const [sidebarWidth, setSidebarWidth] = useState(state?.toolSidebar.width ?? 300);
  const [resizingSidebar, setResizingSidebar] = useState(false);
  const [reviewItemId, setReviewItemId] = useState<string>();
  const [openingVSCode, setOpeningVSCode] = useState(false);
  const [openVSCodeError, setOpenVSCodeError] = useState<string>();
  const [copyPathNotice, setCopyPathNotice] = useState<{ path: string; message: string; failed?: boolean }>();
  useEffect(() => {
    if (!copyPathNotice) return;
    const timer = window.setTimeout(() => setCopyPathNotice(undefined), 2200);
    return () => window.clearTimeout(timer);
  }, [copyPathNotice]);
  useEffect(() => {
    if (!resizingSidebar && state) setSidebarWidth(state.toolSidebar.width);
  }, [resizingSidebar, state?.hostId, state?.toolSidebar.width]);
  useEffect(() => setReviewItemId(undefined), [state?.hostId]);
  const activeTerminalPaneIndex = useMemo(() => {
    if (!state) return -1;
    return state.panes.findIndex((pane) => {
      const entry = pane.entries.find((candidate) => candidate.id === pane.activeEntryId);
      return entry?.kind === "item"
        && state.items.find((item) => item.id === entry.id)?.kind === "terminal";
    });
  }, [state]);

  const latestWorkbench = useRef(state);
  latestWorkbench.current = state;
  useEffect(() => {
    const updateReceipts = (): void => {
      const current = latestWorkbench.current;
      if (!current) return;
      const comments = current.reviewComments;
      if (!comments?.some(item => item.status === "filled" && reviewWasSubmitted(item.deliveryId))) return;
      onChange({ ...current, reviewComments: comments.map(item => item.status === "filled" && reviewWasSubmitted(item.deliveryId)
        ? { ...item, status: "submitted" } : item) });
    };
    updateReceipts();
    return subscribeReviewDelivery(updateReceipts);
  }, [state, onChange]);

  if (!state) {
    return (
      <section className="workbench-shell workbench-shell--empty">
        <div className="workbench-empty">
          <span aria-hidden="true"><TerminalSymbol /></span>
          <h2>{loading ? t.loading : t.noHost}</h2>
          {!loading ? <p>{t.noHostHint}</p> : null}
        </div>
        <div className="workbench-editor workbench-terminal-cache" key="workbench-editor">
          <div className="workbench-terminal-layer" key="terminal-layer" aria-hidden="true">{terminalContent}</div>
        </div>
      </section>
    );
  }

  const style = {
    "--workbench-split": `${state.layout.ratio * 100}%`,
    "--workbench-sidebar-width": `${sidebarWidth}px`,
  } as CSSProperties;
  const sidebarVisible = state.toolSidebar.mode !== "hidden";
  const effectiveActivityBarHidden = hideActivityBar || state.toolSidebar.activityBarHidden === true;
  // Nothing open but the terminal: no tab row for one tab (documents bring it back).
  const terminalOnly = state.layout.kind === "single" && state.panes.length === 1 && state.panes[0].entries.length === 1
    && state.panes[0].entries[0].kind === "item" && state.items.find((item) => item.id === state.panes[0].entries[0].id)?.kind === "terminal";
  const terminalStyle = terminalPositionStyle(
    activeTerminalPaneIndex,
    state.layout.kind,
    state.layout.ratio,
  );
  const selectedReviewItem = state.items.find((item) => item.id === reviewItemId && item.kind === "git-diff");
  const activeReviewItem = selectedReviewItem ?? state.panes
    .map((pane) => {
      const entry = pane.entries.find((candidate) => candidate.id === pane.activeEntryId);
      return entry ? itemForEntry(state, entry) : undefined;
    })
    .find((item) => item?.kind === "git-diff");
  const reviewTarget: ReviewTarget | undefined = activeReviewItem?.repositoryPath && activeReviewItem.path
    ? {
        repositoryPath: activeReviewItem.repositoryPath,
        path: activeReviewItem.path,
        ...(activeReviewItem.revision ? { revision: activeReviewItem.revision } : {}),
      }
    : undefined;
  const explorerPath = explorerState?.listing?.path
    ?? explorerState?.requestedPath
    ?? state.toolSidebar.explorerPath;
  const gitRoot = gitState?.status?.repositoryPath ?? state.toolSidebar.gitRepositoryPath;
  const projectPath = state.toolSidebar.mode === "review"
    ? reviewTarget?.repositoryPath ?? gitRoot ?? explorerPath
    : state.toolSidebar.mode === "git"
      ? gitRoot ?? explorerPath
      : gitRoot && explorerPath && isPathInside(explorerPath, gitRoot)
        ? gitRoot
        : explorerPath ?? gitRoot;
  const sidebarPath = state.toolSidebar.mode === "explorer"
    ? state.toolSidebar.explorerPath ?? "/"
    : state.toolSidebar.mode === "git"
      ? state.toolSidebar.gitRepositoryPath ?? "—"
      : reviewTarget?.repositoryPath ?? state.toolSidebar.gitRepositoryPath ?? "—";

  const addReviewComment = (
    target: ReviewTarget,
    value: Pick<WorkbenchReviewComment, "body" | "side" | "line" | "context">,
  ): void => {
    const comment: WorkbenchReviewComment = {
      id: createReviewCommentId(),
      repositoryPath: target.repositoryPath,
      path: target.path,
      ...(target.revision ? { revision: target.revision } : {}),
      ...(value.side ? { side: value.side } : {}),
      ...(value.line ? { line: value.line } : {}),
      body: value.body,
      ...(value.context ? { context: value.context } : {}),
      status: "draft",
      createdAt: new Date().toISOString(),
    };
    onChange({ ...state, reviewComments: [...(state.reviewComments ?? []), comment] });
  };
  const deleteReviewComment = (commentId: string): void => {
    onChange({
      ...state,
      reviewComments: (state.reviewComments ?? []).filter((comment) => comment.id !== commentId),
    });
  };
  const toggleReviewComment = (commentId: string): void => {
    onChange({
      ...state,
      reviewComments: (state.reviewComments ?? []).map((comment) => comment.id === commentId
        ? { ...comment, status: comment.status === "resolved" ? "draft" : "resolved" }
        : comment),
    });
  };

  const closeEntries = (paneId: string, entryIds: string[]): void => {
    let next = state;
    for (const entryId of entryIds) next = closeWorkbenchEntry(next, paneId, entryId);
    onChange(next);
    setMenu(undefined);
  };

  const unstack = (paneId: string, entryId: string): void => {
    const stack = state.tabStacks.find((candidate) => candidate.id === entryId);
    const pane = state.panes.find((candidate) => candidate.id === paneId);
    if (!stack || !pane) return;
    const index = pane.entries.findIndex((entry) => entry.id === entryId);
    const entries = [...pane.entries];
    entries.splice(index, 1, ...stack.itemIds.map((id) => ({ kind: "item" as const, id })));
    onChange({
      ...state,
      panes: state.panes.map((candidate) => candidate.id === paneId
        ? { ...candidate, entries, activeEntryId: stack.activeItemId }
        : candidate),
      tabStacks: state.tabStacks.filter((candidate) => candidate.id !== stack.id),
    });
    setMenu(undefined);
  };

  const activateStackItem = (paneId: string, stackId: string, itemId: string): void => {
    onChange({
      ...activateWorkbenchEntry(state, paneId, stackId),
      tabStacks: state.tabStacks.map((stack) => stack.id === stackId
        ? { ...stack, activeItemId: itemId }
        : stack),
    });
    setMenu(undefined);
  };

  const stackName = (stackId: string): string => {
    const stack = state.tabStacks.find((candidate) => candidate.id === stackId);
    return stack?.customName ?? state.items.find((item) => item.id === stack?.itemIds[0])?.title ?? "";
  };
  const renameStack = (stackId: string, nextName: string): void => {
    setRenamingStackId(undefined);
    onChange({
      ...state,
      tabStacks: state.tabStacks.map((candidate) => candidate.id === stackId
        ? { ...candidate, customName: nextName.slice(0, 120) }
        : candidate),
    });
  };

  return (
    <section
      className={`workbench-shell workbench-shell--sidebar-${state.toolSidebar.side}${sidebarVisible ? " workbench-shell--with-sidebar" : ""}${effectiveActivityBarHidden ? " workbench-shell--activity-hidden" : ""}${terminalOnly ? " workbench-shell--terminal-only" : ""}`}
      style={style}
      onClick={() => setMenu(undefined)}
    >
      {hideActivityBar ? null : !effectiveActivityBarHidden ? (
      <div className="workbench-activity" aria-label={language === "zh-CN" ? "工作区工具" : "Workbench tools"}>
        <button
          className={state.toolSidebar.mode === "explorer" ? "active" : ""}
          type="button"
          title={t.explorer}
          aria-label={t.explorer}
          onClick={(event) => {
            event.stopPropagation();
            onChange(setToolSidebar(state, state.toolSidebar.mode === "explorer" ? "hidden" : "explorer"));
          }}
        >
          <FolderIcon />
        </button>
        <button
          className={state.toolSidebar.mode === "git" ? "active" : ""}
          type="button"
          title={t.git}
          aria-label={t.git}
          onClick={(event) => {
            event.stopPropagation();
            onChange(setToolSidebar(state, state.toolSidebar.mode === "git" ? "hidden" : "git"));
          }}
        >
          <GitIcon />
        </button>
        <button
          className={state.toolSidebar.mode === "review" ? "active" : ""}
          type="button"
          title={t.review}
          data-tooltip={language === "zh-CN" ? "审查批注" : "Review comments"}
          aria-label={t.review}
          onClick={(event) => {
            event.stopPropagation();
            onChange(setToolSidebar(state, state.toolSidebar.mode === "review" ? "hidden" : "review"));
          }}
        >
          <ReviewIcon />
        </button>
        {voiceContent ? <button className={state.toolSidebar.mode === "voice" ? "active" : ""} type="button" title={t.voice} aria-label={t.voice} onClick={(event) => {
          event.stopPropagation();
          const next = setToolSidebar(state, state.toolSidebar.mode === "voice" ? "hidden" : "voice");
          onChange({ ...next, toolSidebar: { ...next.toolSidebar, width: Math.max(next.toolSidebar.width, 340) } });
        }}>
          <VoiceIcon />
        </button> : null}
        <span className="workbench-activity__spacer" />
        {sidebarVisible ? (
          <button
            type="button"
            title={t.dock}
            aria-label={t.dock}
            onClick={(event) => {
              event.stopPropagation();
              onChange({
                ...state,
                toolSidebar: {
                  ...state.toolSidebar,
                  side: state.toolSidebar.side === "left" ? "right" : "left",
                },
              });
            }}
          >
            ⇄
          </button>
        ) : null}
        <button
          type="button"
          title={t.hideActivity}
          aria-label={t.hideActivity}
          onClick={(event) => {
            event.stopPropagation();
            onChange({
              ...state,
              toolSidebar: { ...state.toolSidebar, activityBarHidden: true },
            });
          }}
        >
          {/* The rail is at the right edge: hiding it points that way, showing it points back. */}
          <span className="workbench-flip"><BackSymbol size={12} /></span>
        </button>
      </div>
      ) : (
        <button
          className="workbench-activity-reveal"
          type="button"
          title={t.showActivity}
          aria-label={t.showActivity}
          onClick={(event) => {
            event.stopPropagation();
            onChange({
              ...state,
              toolSidebar: { ...state.toolSidebar, activityBarHidden: false },
            });
          }}
        >
          <span className="workbench-flip"><ChevronSymbol expanded={false} /></span>
        </button>
      )}

        <aside className={`workbench-sidebar${state.toolSidebar.mode === "voice" ? " workbench-sidebar--voice" : ""}`} hidden={!sidebarVisible}>
          <div
            className={`workbench-sidebar__resizer workbench-sidebar__resizer--${state.toolSidebar.side}`}
            role="separator"
            aria-label={language === "zh-CN" ? "调整侧栏宽度" : "Resize sidebar"}
            aria-orientation="vertical"
            aria-valuemin={200}
            aria-valuemax={560}
            aria-valuenow={sidebarWidth}
            tabIndex={0}
            onPointerDown={(event) => {
              event.stopPropagation();
              setResizingSidebar(true);
              event.currentTarget.setPointerCapture?.(event.pointerId);
            }}
            onPointerMove={(event) => {
              if (!resizingSidebar) return;
              const shell = event.currentTarget.closest(".workbench-shell")?.getBoundingClientRect();
              if (!shell) return;
              const next = state.toolSidebar.side === "left"
                ? event.clientX - shell.left
                : shell.right - event.clientX - (effectiveActivityBarHidden ? 0 : 42);
              setSidebarWidth(clampWorkbenchSidebarWidth(next));
            }}
            onPointerUp={(event) => {
              if (!resizingSidebar) return;
              const shell = event.currentTarget.closest(".workbench-shell")?.getBoundingClientRect();
              const next = shell
                ? clampWorkbenchSidebarWidth(state.toolSidebar.side === "left"
                  ? event.clientX - shell.left
                  : shell.right - event.clientX - (effectiveActivityBarHidden ? 0 : 42))
                : sidebarWidth;
              setSidebarWidth(next);
              setResizingSidebar(false);
              event.currentTarget.releasePointerCapture?.(event.pointerId);
              onChange({
                ...state,
                toolSidebar: { ...state.toolSidebar, width: next },
              });
            }}
            onPointerCancel={() => {
              setResizingSidebar(false);
              setSidebarWidth(state.toolSidebar.width);
            }}
            onKeyDown={(event) => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
              event.preventDefault();
              const direction = event.key === "ArrowLeft" ? -1 : 1;
              const next = clampWorkbenchSidebarWidth(sidebarWidth + (
                state.toolSidebar.side === "left" ? direction * 20 : direction * -20
              ));
              setSidebarWidth(next);
              onChange({ ...state, toolSidebar: { ...state.toolSidebar, width: next } });
            }}
          />
          {state.toolSidebar.mode !== "voice" ? <>
          <header>
            <span>{state.toolSidebar.mode === "explorer" ? t.explorer : state.toolSidebar.mode === "git" ? t.git : t.review}</span>
            <button
              type="button"
              title={t.hide}
              aria-label={t.hide}
              onClick={() => onChange(setToolSidebar(state, "hidden"))}
            >
              <CloseSymbol />
            </button>
          </header>
          <div className="workbench-sidebar__path">
            <div className="workbench-sidebar__path-heading">
              <strong>{hostName ?? state.hostId}</strong>
              <button
                type="button"
                title={t.openInVSCode}
                aria-label={t.openInVSCode}
                disabled={!projectPath || openingVSCode}
                onClick={() => {
                  if (!projectPath || openingVSCode) return;
                  setOpeningVSCode(true);
                  setOpenVSCodeError(undefined);
                  void onOpenInVSCode(projectPath).catch((error: unknown) => {
                    setOpenVSCodeError(error instanceof Error ? error.message : String(error));
                  }).finally(() => setOpeningVSCode(false));
                }}
              >
                <VsCodeIcon />
                <span>{openingVSCode ? t.openingVSCode : "VS Code"}</span>
              </button>
            </div>
            <span
              className="workbench-sidebar__path-text"
              title={sidebarPath === "—" ? undefined : `${sidebarPath}\n${t.copyPathHint}`}
              onDoubleClick={(event) => {
                if (sidebarPath === "—") return;
                event.preventDefault();
                window.getSelection()?.removeAllRanges();
                void window.moshi.invoke(ipcChannels.clipboardWriteText, { text: sidebarPath })
                  .then(() => setCopyPathNotice({ path: sidebarPath, message: t.pathCopied }))
                  .catch(() => setCopyPathNotice({ path: sidebarPath, message: t.pathCopyFailed, failed: true }));
              }}
            >
              {sidebarPath}
            </span>
            {copyPathNotice?.path === sidebarPath ? <small className={`workbench-sidebar__copy-status${copyPathNotice.failed ? " workbench-sidebar__copy-status--error" : ""}`} role="status">{copyPathNotice.message}</small> : null}
            {openVSCodeError ? (
              <small className="workbench-sidebar__open-error" role="alert">
                {t.openVSCodeFailed}: {openVSCodeError}
              </small>
            ) : null}
          </div>
          {state.toolSidebar.mode === "explorer" ? (
            <RemoteExplorer
              key={state.hostId}
              state={explorerState}
              initialPath={state.toolSidebar.explorerPath}
              language={language}
              onNavigate={onBrowseDirectory}
              onReadDirectory={onReadRemoteDirectory}
              onRefresh={onRefreshExplorer}
              onOpenFile={onOpenRemoteFile}
              onUploadFiles={onUploadRemoteFiles}
              onUploadEntries={onUploadRemoteEntries}
              onDownloadFile={onDownloadRemoteFile}
              onDeleteEntry={onDeleteRemoteEntry}
              onPrepareFileDrag={onPrepareRemoteFileDrag}
              onStartFileDrag={onStartRemoteFileDrag}
            />
          ) : state.toolSidebar.mode === "git" ? (
            <GitSidebar
              state={gitState}
              initialDirectory={state.toolSidebar.gitDirectory}
              explorerPath={state.toolSidebar.explorerPath}
              directoryOptions={gitDirectoryOptions}
              language={language}
              onInspect={onInspectGit}
              onRefresh={onRefreshGit}
              onReadDirectory={onReadRemoteDirectory}
              onOpenChange={onOpenGitChange}
              onOpenGraph={onOpenGitGraph}
              onSelectBranch={onSelectGitBranch}
              hostId={state.hostId}
              sessionName={reviewSessionName}
              sessionConnected={reviewSessionConnected}
              onSendToSession={async (prompt) => {
                // The same path as the Review sidebar's 发送到 Session 输入框: into the linked session's input, not sent.
                if (!state.activeSessionId) {
                  throw new Error(language === "zh-CN" ? "当前工作区没有关联 Session。" : "No Session is linked to this workbench.");
                }
                await onSendReviewToSession(state.activeSessionId, prompt);
              }}
            />
          ) : (
            <ReviewSidebar
              comments={state.reviewComments ?? []}
              target={reviewTarget}
              sessionName={reviewSessionName}
              sessionConnected={reviewSessionConnected}
              language={language}
              onAddGeneralComment={(body) => {
                if (reviewTarget) addReviewComment(reviewTarget, { body });
              }}
              onDeleteComment={deleteReviewComment}
              onToggleResolved={toggleReviewComment}
              onSend={async (commentIds, prompt) => {
                if (!state.activeSessionId) {
                  throw new Error(language === "zh-CN"
                    ? "当前工作区没有关联 Session。"
                    : "No Session is linked to this workbench.");
                }
                const receiptId = crypto.randomUUID();
                await onSendReviewToSession(state.activeSessionId, prompt, receiptId);
                const current = latestWorkbench.current;
                if (!current || state.hostId !== current.hostId) return;
                const sent = new Set(commentIds);
                onChange({
                  ...current,
                  reviewComments: (current.reviewComments ?? []).map((comment) => comment.status === "draft" && sent.has(comment.id)
                    ? { ...comment, status: "filled", deliveryId: receiptId }
                    : comment),
                });
              }}
            />
          )}
          </> : null}
          <div className="workbench-sidebar__voice" hidden={state.toolSidebar.mode !== "voice"}>
            {voiceContent}
          </div>
        </aside>

      <div className="workbench-editor" key="workbench-editor">
        <div className={`workbench-panes workbench-panes--${state.layout.kind}`}>
          {state.panes.map((pane, paneIndex) => {
            const activeEntry = pane.entries.find((entry) => entry.id === pane.activeEntryId);
            const activeItem = activeEntry ? itemForEntry(state, activeEntry) : undefined;
            return (
              <section
                className="workbench-pane"
                key={pane.id}
                data-pane={pane.id}
                onPointerDown={() => {
                  if (activeItem?.kind === "git-diff") setReviewItemId(activeItem.id);
                }}
                onDragOver={(event) => {
                  if (draggedItemId) event.preventDefault();
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  if (!draggedItemId) return;
                  const sourceEntry = state.panes
                    .flatMap((candidate) => candidate.entries)
                    .find((entry) => entry.kind === "item" && entry.id === draggedItemId);
                  if (sourceEntry) onChange(moveEntryToPane(state, draggedItemId, pane.id));
                  setDraggedItemId(undefined);
                }}
              >
                <div className="workbench-tabs" role="tablist" aria-label={`${language === "zh-CN" ? "编辑器分栏" : "Editor pane"} ${paneIndex + 1}`}>
                  {pane.entries.map((entry, entryIndex) => {
                    const item = itemForEntry(state, entry);
                    const stack = entry.kind === "stack"
                      ? state.tabStacks.find((candidate) => candidate.id === entry.id)
                      : undefined;
                    if (!item) return null;
                    const stackItems = stack
                      ? stack.itemIds
                        .map((itemId) => state.items.find((candidate) => candidate.id === itemId))
                        .filter((candidate): candidate is WorkbenchItemRecord => Boolean(candidate))
                      : [];
                    const label = stack?.customName ?? stackItems[0]?.title ?? item.title;
                    return (
                      <div
                        className={`workbench-tab${stack ? " workbench-tab--stack" : ""}${pane.activeEntryId === entry.id ? " active" : ""}`}
                        key={`${entry.kind}:${entry.id}`}
                        draggable={entry.kind === "item" && item.kind !== "terminal"}
                        onDragStart={() => entry.kind === "item" && setDraggedItemId(entry.id)}
                        onDragEnd={() => setDraggedItemId(undefined)}
                        onDragOver={(event) => {
                          if (draggedItemId && item.kind !== "terminal") {
                            event.preventDefault();
                            event.stopPropagation();
                          }
                        }}
                        onDrop={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          if (draggedItemId) {
                            onChange(entry.kind === "stack"
                              ? addWorkbenchItemToStack(state, draggedItemId, entry.id)
                              : stackWorkbenchItems(state, draggedItemId, entry.id));
                          }
                          setDraggedItemId(undefined);
                        }}
                        onMouseDown={(event) => {
                          if (event.button === 2 || (event.button === 0 && event.ctrlKey)) event.preventDefault();
                        }}
                        onContextMenu={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          setMenu({ paneId: pane.id, entryId: entry.id, x: event.clientX, y: event.clientY });
                        }}
                        onAuxClick={(event) => {
                          if (event.button !== 1) return;
                          event.preventDefault();
                          event.stopPropagation();
                          closeEntries(pane.id, [entry.id]);
                        }}
                      >
                        {stack && renamingStackId === stack.id ? (
                          <InlineTextEdit
                            className="workbench-tab__rename"
                            label={language === "zh-CN" ? "堆栈名称" : "Stack name"}
                            value={stackName(stack.id)}
                            returnFocus={() => [...document.querySelectorAll<HTMLElement>(".workbench-tab__main[data-stack-id]")].find((tab) => tab.dataset.stackId === stack.id)}
                            onSave={(name) => renameStack(stack.id, name)}
                            onCancel={() => setRenamingStackId(undefined)}
                          />
                        ) : <button
                          className="workbench-tab__main"
                          type="button"
                          role="tab"
                          data-stack-id={stack?.id}
                          aria-label={label}
                          aria-selected={pane.activeEntryId === entry.id}
                          title={stack ? t.renameStack : item.path ?? label}
                          onClick={(event) => {
                            event.stopPropagation();
                            if (item.kind === "git-diff") setReviewItemId(item.id);
                            if (stack) activateStackItem(pane.id, stack.id, stack.activeItemId);
                            else onChange(activateWorkbenchEntry(state, pane.id, entry.id));
                          }}
                          onDoubleClick={() => stack && setRenamingStackId(stack.id)}
                        >
                          {stack ? (
                            <span className="workbench-tab__stack-preview" aria-hidden="true">
                              {stackItems.slice(0, 3).map((stackItem, stackIndex) => (
                                <span className="workbench-tab__stack-head" data-stack-index={stackIndex} key={stackItem.id}>
                                  <b><ItemIcon item={stackItem} /></b>
                                  <em>{stackItem.title}</em>
                                </span>
                              ))}
                            </span>
                          ) : (
                            <>
                              <span aria-hidden="true"><ItemIcon item={item} /></span>
                              <span>{label}</span>
                            </>
                          )}
                        </button>}
                        <button
                          className="workbench-tab__close"
                          type="button"
                          title={t.close}
                          aria-label={`${t.close} ${label}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            closeEntries(pane.id, [entry.id]);
                          }}
                        >
                          <CloseSymbol size={9} />
                        </button>
                      </div>
                    );
                  })}
                  <span className="workbench-tabs__spacer" />
                  {paneIndex === state.panes.length - 1 ? (
                    (() => {
                      const split = state.layout.kind === "vertical";
                      const actionLabel = split ? t.unsplit : t.split;
                      return (
                        <button
                          className={`workbench-tabs__action${split ? " active" : ""}`}
                          type="button"
                          title={actionLabel}
                          aria-label={actionLabel}
                          aria-pressed={split}
                          onClick={(event) => {
                            event.stopPropagation();
                            onChange(toggleWorkbenchSplit(state));
                          }}
                        >
                          <SplitLayoutIcon split={split} />
                        </button>
                      );
                    })()
                  ) : null}
                </div>
                <div className="workbench-pane__content">
                  {!activeItem ? (
                    <div className="workbench-empty workbench-empty--pane">
                      <span aria-hidden="true"><PlusSymbol size={26} /></span>
                      <h2>{t.emptyPane}</h2>
                      <p>{t.emptyPaneHint}</p>
                    </div>
                  ) : activeItem.kind === "git-graph" ? (
                    <GitGraphViewer
                      status={gitState?.status?.repositoryPath === activeItem.repositoryPath
                        ? gitState?.status
                        : undefined}
                      selectedRevision={activeItem.revision}
                      detail={documents[activeItem.id]?.commit}
                      loading={Boolean(gitState?.loading || documents[activeItem.id]?.loading)}
                      error={documents[activeItem.id]?.error ?? gitState?.error}
                      language={language}
                      onSelectCommit={(commit) => onSelectGitGraphCommit(activeItem, commit)}
                      onOpenFile={(commit, file) => onOpenGitCommitFile(activeItem, commit, file)}
                      onRefresh={onRefreshGit}
                      onLoadMore={onLoadMoreGit}
                      onSelectBranch={onSelectGitBranch}
                    />
                  ) : activeItem.kind !== "terminal" ? (
                    <PageBoundary key={activeItem.id} language={language} label={activeItem.title}>
                      <DocumentViewer
                        item={activeItem}
                        state={documents[activeItem.id]}
                        language={language}
                        onRefresh={() => onRefreshDocument(activeItem)}
                        reviewComments={(state.reviewComments ?? []).filter((comment) => (
                          comment.repositoryPath === activeItem.repositoryPath
                          && comment.path === activeItem.path
                          && (comment.revision ?? "") === (activeItem.revision ?? "")
                        ))}
                        onAddReviewComment={activeItem.repositoryPath && activeItem.path
                          ? (value) => addReviewComment({
                              repositoryPath: activeItem.repositoryPath!,
                              path: activeItem.path!,
                              ...(activeItem.revision ? { revision: activeItem.revision } : {}),
                            }, value)
                          : undefined}
                        onDeleteReviewComment={deleteReviewComment}
                        onToggleReviewComment={toggleReviewComment}
                      />
                    </PageBoundary>
                  ) : null}
                </div>
              </section>
            );
          })}
        </div>

        <div
          className={`workbench-terminal-layer${activeTerminalPaneIndex >= 0 ? " active" : ""}`}
          key="terminal-layer"
          style={terminalStyle}
          aria-hidden={activeTerminalPaneIndex < 0}
        >
          {terminalContent}
        </div>
      </div>

      {menu ? (
        <div
          ref={menuRef}
          tabIndex={-1}
          className="workbench-menu"
          role="menu"
          style={{ left: menu.x, top: menu.y }}
          onClick={(event) => event.stopPropagation()}
        >
          {(() => {
            const pane = state.panes.find((candidate) => candidate.id === menu.paneId);
            const entry = pane?.entries.find((candidate) => candidate.id === menu.entryId);
            const stack = entry?.kind === "stack"
              ? state.tabStacks.find((candidate) => candidate.id === entry.id)
              : undefined;
            if (!pane || !entry) return null;
            return (
              <>
                {stack ? (
                  <div className="workbench-menu__stack">
                    <small>{stack.customName ?? t.stack}</small>
                    {stack.itemIds.map((itemId) => {
                      const item = state.items.find((candidate) => candidate.id === itemId);
                      return item ? (
                        <div className="workbench-menu__member" key={itemId}>
                          <button role="menuitem" type="button" onClick={() => activateStackItem(pane.id, stack.id, itemId)}>
                            <span><ItemIcon item={item} /> {item.title}</span>
                            {stack.activeItemId === itemId ? <b><CheckSymbol /></b> : null}
                          </button>
                          <button
                            role="menuitem"
                            className="workbench-menu__member-close"
                            type="button"
                            title={`${t.close} ${item.title}`}
                            aria-label={`${t.close} ${item.title}`}
                            onClick={() => {
                              onChange(closeWorkbenchStackItem(state, stack.id, item.id));
                              setMenu(undefined);
                            }}
                          >
                            <CloseSymbol size={10} />
                          </button>
                        </div>
                      ) : null;
                    })}
                    <hr />
                    <button role="menuitem" type="button" onClick={() => unstack(pane.id, entry.id)}>{t.unstack}</button>
                  </div>
                ) : null}
                <button role="menuitem" type="button" onClick={() => closeEntries(pane.id, [entry.id])}>{t.close}</button>
                <button
                  role="menuitem"
                  type="button"
                  onClick={() => closeEntries(pane.id, pane.entries.slice(pane.entries.indexOf(entry) + 1).map((candidate) => candidate.id))}
                >
                  {t.closeRight}
                </button>
                <button role="menuitem" type="button" onClick={() => closeEntries(pane.id, pane.entries.map((candidate) => candidate.id))}>{t.closeAll}</button>
              </>
            );
          })()}
        </div>
      ) : null}
    </section>
  );
}

function SplitLayoutIcon({ split }: { split: boolean }): ReactNode {
  return (
    <svg className="workbench-tabs__layout-icon" viewBox="0 0 24 24" aria-hidden="true">
      <rect x="3.5" y="4" width="17" height="16" rx="2" />
      {split ? <line x1="12" y1="4" x2="12" y2="20" /> : null}
    </svg>
  );
}

function itemForEntry(
  state: HostWorkbenchState,
  entry: WorkbenchEntryRef,
): WorkbenchItemRecord | undefined {
  if (entry.kind === "item") return state.items.find((item) => item.id === entry.id);
  const stack = state.tabStacks.find((candidate) => candidate.id === entry.id);
  return stack ? state.items.find((item) => item.id === stack.activeItemId) : undefined;
}

function ItemIcon({ item }: { item: WorkbenchItemRecord }): React.JSX.Element {
  if (item.kind === "terminal") return <TerminalSymbol size={14} />;
  if (item.kind === "markdown-preview") return <MarkdownSymbol size={14} />;
  if (item.kind === "git-diff") return <DiffSymbol size={14} />;
  if (item.kind === "git-graph") return <BranchSymbol size={14} />;
  if (item.kind === "git-commit") return <CommitSymbol size={14} />;
  if (item.kind === "image") return <ImageSymbol size={14} />;
  return <DocumentSymbol size={14} />;
}

function clampWorkbenchSidebarWidth(value: number): number {
  return Math.min(560, Math.max(200, Math.round(value)));
}

function terminalPositionStyle(
  paneIndex: number,
  layout: HostWorkbenchState["layout"]["kind"],
  ratio: number,
): CSSProperties {
  if (paneIndex < 0) return {};
  if (layout === "single") return { left: 0, right: 0 };
  if (paneIndex === 0) return { left: 0, right: `${(1 - ratio) * 100}%` };
  return { left: `${ratio * 100}%`, right: 0 };
}

function FolderIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M3 6.5h6l2 2h10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    </svg>
  );
}

function GitIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="7" cy="5" r="2" /><circle cx="17" cy="8" r="2" /><circle cx="7" cy="19" r="2" />
      <path d="M7 7v10M9 8h4a4 4 0 0 1 4 4v-2" />
    </svg>
  );
}

function ReviewIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M5 5.5h14v10H9l-4 3z" />
      <path d="m9 10 2 2 4-4" />
    </svg>
  );
}

function VoiceIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4" />
    </svg>
  );
}

function VsCodeIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="m16.6 3.5 4 1.9v13.2l-4 1.9L8.8 13.8 4.5 17 2 15.7V8.3L4.5 7l4.3 3.2z" />
      <path d="m16.6 8-4.8 4 4.8 4z" />
    </svg>
  );
}

function isPathInside(path: string, directory: string): boolean {
  const root = directory.replace(/\/+$/u, "") || "/";
  return path === root || root === "/" || path.startsWith(`${root}/`);
}

function createReviewCommentId(): string {
  return globalThis.crypto?.randomUUID?.()
    ?? `review:${Date.now()}:${Math.random().toString(36).slice(2)}`;
}
