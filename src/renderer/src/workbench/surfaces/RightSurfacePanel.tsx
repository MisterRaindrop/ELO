import { FLOATING_LOCAL_HOST_ID } from "../../../../shared/floating-workspace";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  DEFAULT_BROWSER_PROFILE_ID,
  type BrowserAgentPayload,
  type BrowserDiagnosticsSummary,
  type BrowserElementCapture,
} from "../../../../shared/browser-agent-loop";
import type {
  BrowserSignInImportOffer,
  BrowserSignInImportOfferEventItem,
} from "../../../../shared/browser-cookies/types";
import {
  ipcChannels,
  type Language,
  type PreparedRemoteFileDrag,
  type RemoteDirectoryEntry,
  type RemoteDirectoryListing,
  type RemoteEntriesUploadResult,
  type RemoteFileDownloadResult,
} from "../../../../shared/contracts";
import {
  resolveBrowserAddressInput,
  surfaceWorkbenchChannels as ch,
  type CodePopoutPayload,
  type CodeSurfaceTransfer,
  type RightSurfaceKind,
  type SurfaceHtmlPreviewResult,
  type SurfaceSearchResult,
  type SurfaceSnapEdge,
  type SurfaceTunnelResolveResult,
  type SurfaceWorkbenchEvent,
} from "../../../../shared/surface-workbench";
import type { GitSidebarState } from "../GitSidebar";
import { RemoteExplorer, type RemoteExplorerState } from "../RemoteExplorer";
import type { MarkdownDropPoint, MarkdownPopoutOpen, MarkdownRestore } from "../../../../shared/markdown-popout";
import type { MarkdownTransfer } from "../../markdown/document-controller";
import type { MarkdownFlush } from "../../markdown/MarkdownDocumentView";
import { fromWindowTransfer, toWindowTransfer } from "../../markdown/transfer";
import { showToast } from "../../Toasts";
import { MarkdownTransferBoundary } from "./MarkdownTransferBoundary";
import { LazyCodeSurface } from "./LazyCodeSurface";
import type { MonacoCodeOpenTarget } from "./monaco/types";
import type { DeviceClient } from "./DevicePanel";
import { SurfaceBrowserTab, type BrowserWebRuntimeState } from "./SurfaceBrowserTab";
import { useSurfaceWebviews } from "./use-surface-webviews";
import { CornersExpandIcon, CornersRestoreIcon, PanelRightFilledIcon } from "../../shell/icons";
import "./RightSurfacePanel.css";

const LazyMarkdownDocument = lazy(() => import("../../markdown/MarkdownDocumentView")
  .then(({ MarkdownDocumentView }) => ({ default: MarkdownDocumentView })));
const LazyDevicePanel = lazy(() => import("./DevicePanel")
  .then(({ DevicePanel }) => ({ default: DevicePanel })));
export type SurfaceDockMode = "right" | "left" | "top" | "bottom" | "floating";
type SurfaceDockEdge = Exclude<SurfaceDockMode, "floating">;

export const SURFACE_DOCK_MODE_STORAGE_KEY = "moshi-hub.surface-dock-mode.v1";

const VALID_SURFACE_DOCK_MODES: readonly SurfaceDockMode[] = [
  "right",
  "left",
  "top",
  "bottom",
  "floating",
];

export function readSurfaceDockMode(): SurfaceDockMode {
  if (typeof window === "undefined") return "right";
  try {
    const raw = window.localStorage.getItem(SURFACE_DOCK_MODE_STORAGE_KEY);
    if (raw && (VALID_SURFACE_DOCK_MODES as readonly string[]).includes(raw)) {
      return raw as SurfaceDockMode;
    }
  } catch {
    // Ignore storage failures
  }
  return "right";
}

export function saveSurfaceDockMode(mode: SurfaceDockMode): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SURFACE_DOCK_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage failures
  }
}

interface FloatingRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const MIN_FLOAT_WIDTH = 440;
const MIN_FLOAT_HEIGHT = 320;

function createInitialFloatRect(): FloatingRect {
  if (typeof window === "undefined") {
    return { x: 240, y: 80, width: 640, height: 520 };
  }
  const width = Math.min(720, Math.max(MIN_FLOAT_WIDTH, Math.round(window.innerWidth * 0.52)));
  const height = Math.min(580, Math.max(MIN_FLOAT_HEIGHT, Math.round(window.innerHeight * 0.68)));
  const x = Math.max(16, window.innerWidth - width - 32);
  const y = Math.max(52, Math.round((window.innerHeight - height) / 2));
  return { x, y, width, height };
}

function clampFloatRect(rect: FloatingRect): FloatingRect {
  if (typeof window === "undefined") return rect;
  const maxWidth = Math.max(MIN_FLOAT_WIDTH, window.innerWidth - 24);
  const maxHeight = Math.max(MIN_FLOAT_HEIGHT, window.innerHeight - 60);
  const width = Math.min(maxWidth, Math.max(MIN_FLOAT_WIDTH, Math.round(rect.width)));
  const height = Math.min(maxHeight, Math.max(MIN_FLOAT_HEIGHT, Math.round(rect.height)));
  const maxX = Math.max(12, window.innerWidth - width - 12);
  const maxY = Math.max(44, window.innerHeight - height - 12);
  const x = Math.min(maxX, Math.max(12, Math.round(rect.x)));
  const y = Math.min(maxY, Math.max(44, Math.round(rect.y)));
  if (x === rect.x && y === rect.y && width === rect.width && height === rect.height) return rect;
  return { x, y, width, height };
}

function detectSnapEdge(clientX: number, clientY: number, rect: DOMRect): SurfaceDockEdge | null {
  if (
    clientX < rect.left - 32 ||
    clientX > rect.right + 32 ||
    clientY < rect.top - 32 ||
    clientY > rect.bottom + 32
  ) {
    return null;
  }
  const distTop = clientY - rect.top;
  const distBottom = rect.bottom - clientY;
  const distLeft = clientX - rect.left;
  const distRight = rect.right - clientX;

  const candidates: Array<{ edge: SurfaceDockEdge; ratio: number }> = [];
  if (distTop <= 52) candidates.push({ edge: "top", ratio: Math.max(0, distTop) / 52 });
  if (distBottom <= 52) candidates.push({ edge: "bottom", ratio: Math.max(0, distBottom) / 52 });
  if (distLeft <= 56) candidates.push({ edge: "left", ratio: Math.max(0, distLeft) / 56 });
  if (distRight <= 56) candidates.push({ edge: "right", ratio: Math.max(0, distRight) / 56 });

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.ratio - b.ratio);
  return candidates[0].edge;
}

export type WorkbenchSurfaceKind = RightSurfaceKind | "devices";

export interface SurfaceOpenIntent {
  nonce: number;
  hostId?: string;
  kind: Exclude<WorkbenchSurfaceKind, "launcher">;
  url?: string;
  filePath?: string;
  line?: number;
  folderPath?: string;
  query?: string;
  openSidebarView?: "git";
}

interface SurfaceTabItem {
  id: string;
  kind: WorkbenchSurfaceKind;
  title: string;
  // Browser tab state
  displayUrl?: string;
  targetUrl?: string;
  tunneled?: boolean;
  tunnelHostId?: string;
  tunnelRemotePort?: number;
  profileId?: string;
  // Markdown tab state
  filePath?: string;
  fileHostId?: string;
  workspaceRoot?: string;
  targetLine?: number;
  targetHeading?: string;
  targetNonce?: number;
  restore?: MarkdownRestore;
}

export interface RightSurfacePanelProps {
  /** Session/chat identity. Retained instances keep editor, preview and tunnel state together. */
  scopeKey?: string;
  retainedScopeKeys?: readonly string[];
  visible?: boolean;
  open: boolean;
  onOpenChange(open: boolean): void;
  onRevealScope?(scope: string): void;
  onRouteMarkdownReturn?(scope: string): string;
  onMarkdownIntentHandled?(scope: string, nonce: number): void;
  dockingEnabled?: boolean;
  dockMode?: SurfaceDockMode;
  onDockModeChange?(mode: SurfaceDockMode): void;
  onOutwardStateChange?(state: { expanded: boolean; panelWidth: number }): void;
  hostId?: string;
  hostName?: string;
  targetSessionName?: string;
  gitLabLogSource?: CodePopoutPayload["gitLabLogSource"];
  isLocalHost?: boolean;
  workspacePath?: string;
  language: Language;
  colorScheme: "dark" | "light";
  intent?: SurfaceOpenIntent | null;
  explorerState?: RemoteExplorerState;
  gitState?: GitSidebarState;
  onRefreshGit?(): void;
  onSendToSession?(prompt: string, reviewReceiptId?: string): Promise<void>;
  onSendBrowserContext?(payload: BrowserAgentPayload): Promise<void>;
  onBrowseDirectory(path?: string): void;
  onReadRemoteDirectory(path: string, signal?: AbortSignal): Promise<RemoteDirectoryListing>;
  onRefreshExplorer(): void;
  onOpenFileInWorkbench(entry: RemoteDirectoryEntry): void;
  onOpenFileAtLine(path: string, line?: number): void;
  onUploadRemoteFiles(files: File[], remoteDirectory: string): Promise<void>;
  onUploadRemoteEntries(remoteDirectory: string): Promise<RemoteEntriesUploadResult>;
  onDownloadRemoteFile(entry: RemoteDirectoryEntry): Promise<RemoteFileDownloadResult>;
  onDeleteRemoteEntry(entry: RemoteDirectoryEntry): Promise<void>;
  onPrepareRemoteFileDrag(entry: RemoteDirectoryEntry): Promise<PreparedRemoteFileDrag>;
  onStartRemoteFileDrag(token: string): void;
  onOpenInExternalBrowser(url: string): void;
  onOpenInVSCode?(path: string): Promise<void>;
  onOpenSettingsPage?(page: "codeEditor" | "shortcuts"): void;
  deviceClient?: DeviceClient;
}

const copy = {
  "zh-CN": {
    openSurface: "打开工作台视图",
    launcher: "工作台",
    code: "Code",
    codeHint: "Monaco 轻量内核 · Git / Cursor 行级 AI",
    browser: "Browser",
    browserHint: "内嵌网页 · SSH 穿透",
    previewReclaim: "预览闲置回收后，重新打开会重置滚动位置。",
    files: "Files",
    filesHint: "文件树 · 上传下载",
    markdown: "Markdown",
    markdownHint: "文档渲染 · 目录",
    search: "Global Search",
    searchHint: "rg 全仓搜索",
    devices: "Devices",
    devicesHint: "iOS 模拟器 · Android ADB 镜像",
    expandPanel: "展开 Surface 工作台",
    collapsePanel: "收起 Surface 面板",
    resizePanel: "调整面板尺寸",
    resizingWidth: "正在调整尺寸…",
    draggingDock: "拖动到窗口边缘停靠，或松手保持独立小窗口…",
    maximize: "最大化",
    restore: "还原尺寸",
    popout: "拆分为独立小窗口",
    dock: "停靠回侧栏",
    dockPosition: "停靠位置",
    dockRight: "停靠右侧",
    dockLeft: "停靠左侧",
    dockTop: "停靠顶部",
    dockBottom: "停靠底部",
    dockFloating: "独立小窗口",
    dockStandaloneWindow: "独立系统小窗口",
    openInWindow: "在独立窗口中打开",
    returnToSidebar: "返回侧边栏",
    releaseToOpen: "松手在独立窗口中打开",
    releaseToPopout: "松手拆分为独立系统小窗口",
    codePoppedOutHandle: "Code 已在独立窗口打开 · 停靠回主窗口",
    snapTop: "松手停靠到顶部",
    snapBottom: "松手停靠到底部",
    snapLeft: "松手停靠到左侧",
    snapRight: "松手停靠到右侧",
    poppedOutTitle: "当前视图已在独立小窗口中打开",
    poppedOutHint: "你可以自由拖动到其他显示器查看，关闭独立窗口或点击下方按钮即可无缝停靠回侧栏。",
    openExternal: "系统浏览器打开",
    back: "后退",
    forward: "前进",
    reload: "刷新",
    matchCase: "区分大小写",
    regex: "正则匹配",
    closeTab: "关闭标签页",
    tunneledBadge: "SSH 穿透",
    noMarkdown: "从终端点击 .md 路径，或在 Files 中双击任意 Markdown 文件即可在此预览。",
    searchPlaceholder: "输入关键词跨文件搜索（rg / git grep）…",
    searchDir: "搜索目录",
    searchDirPlaceholder: "输入要搜索的目录路径…",
    browseDir: "选择目录",
    resetDir: "当前目录",
    searching: "搜索中…",
    noMatches: "没有匹配结果",
  },
  en: {
    openSurface: "Open a surface",
    launcher: "Workbench",
    code: "Code",
    codeHint: "Monaco IDE · Git & inline AI",
    browser: "Browser",
    browserHint: "In-app web · SSH tunnel",
    previewReclaim: "Reopening a reclaimed preview resets its scroll position.",
    files: "Files",
    filesHint: "Explorer · transfers",
    markdown: "Markdown",
    markdownHint: "Preview · outline",
    search: "Global Search",
    searchHint: "rg workspace search",
    devices: "Devices",
    devicesHint: "iOS Simulator · Android ADB mirror",
    expandPanel: "Expand surface workbench",
    collapsePanel: "Collapse surface panel",
    resizePanel: "Resize surface panel",
    resizingWidth: "Resizing…",
    draggingDock: "Drag to a window edge to dock, or release to float…",
    maximize: "Maximize",
    restore: "Restore",
    popout: "Pop out into floating window",
    dock: "Dock back to sidebar",
    dockPosition: "Dock position",
    dockRight: "Dock Right",
    dockLeft: "Dock Left",
    dockTop: "Dock Top",
    dockBottom: "Dock Bottom",
    dockFloating: "Floating Window",
    dockStandaloneWindow: "Standalone OS Window",
    openInWindow: "Open in Separate Window",
    returnToSidebar: "Return to Sidebar",
    releaseToOpen: "Release to open in a separate window",
    releaseToPopout: "Drop to pop out into standalone window",
    codePoppedOutHandle: "Code open in standalone window · Dock back",
    snapTop: "Release to dock to Top",
    snapBottom: "Release to dock to Bottom",
    snapLeft: "Release to dock to Left",
    snapRight: "Release to dock to Right",
    poppedOutTitle: "Open in a standalone window",
    poppedOutHint: "Move it freely across displays. Close the window or click below to dock it right back.",
    openExternal: "Open externally",
    back: "Back",
    forward: "Forward",
    reload: "Reload",
    matchCase: "Match case",
    regex: "Regex",
    closeTab: "Close tab",
    tunneledBadge: "SSH Tunnel",
    noMarkdown: "Click a .md link in the terminal or double-click a Markdown file in Files to preview it here.",
    searchPlaceholder: "Search across files (rg / git grep)…",
    searchDir: "Directory",
    searchDirPlaceholder: "Directory path to search…",
    browseDir: "Browse",
    resetDir: "Reset",
    searching: "Searching…",
    noMatches: "No matches found",
  },
} as const;

function nextTabId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

function markdownKey(hostId: string, path: string) {
  return JSON.stringify([hostId, path.split("/").filter(part => part && part !== ".")]);
}

export function isMarkdownPath(path: string): boolean {
  return /\.(?:md|markdown|mdx)$/iu.test(path);
}

export function RightSurfacePanel(props: RightSurfacePanelProps): React.JSX.Element {
  // One publisher belongs to the active workspace, including scopes created after popout.
  useEffect(() => {
    if (!window.BroadcastChannel) return;
    const channel = new BroadcastChannel(ch.codePopoutState);
    const publish = () => channel.postMessage({ type: "target-session", targetSessionName: props.targetSessionName });
    channel.onmessage = ({ data }) => { if (data?.type === "request-target") publish(); };
    publish();
    return () => channel.close();
  }, [props.targetSessionName]);
  const key = props.scopeKey ?? "unselected";
  const activeKey = useRef(key);
  activeKey.current = key;
  const [codePopoutOwner, setCodePopoutOwner] = useState<string | null>(null);
  const codePopoutOwnerRef = useRef<string | null>(null);
  const [externalSnapEdge, setExternalSnapEdge] = useState<SurfaceSnapEdge | null>(null);
  const markdownWindows = useRef(new Set<string>());
  const [returns, setReturns] = useState<MarkdownRestore[]>([]);
  const [routed, setRouted] = useState<{ requestId: string; scope: string }>();
  const pending = returns[0];
  const finishReturn = useCallback((requestId: string) => {
    setReturns(current => current.filter(item => item.requestId !== requestId));
  }, []);
  // Serialize navigation, including concurrent returns to different sessions.
  // A scope evicted by the LRU is recreated by App before it gets the draft.
  useEffect(() => {
    if (!pending || routed?.requestId === pending.requestId) return;
    const scope = props.onRouteMarkdownReturn?.(pending.ownerScopeKey) ?? pending.ownerScopeKey;
    if (!props.onRouteMarkdownReturn) {
      props.onRevealScope?.(scope);
      props.onOpenChange(true);
    }
    setRouted({ requestId: pending.requestId, scope });
  }, [pending, routed, props.onRouteMarkdownReturn, props.onRevealScope, props.onOpenChange]);
  const scopeListeners = useRef(new Map<string, (event: SurfaceWorkbenchEvent) => void>());
  const subscribeToSurfaceEvents = useCallback((scope: string, listener: (event: SurfaceWorkbenchEvent) => void) => {
    scopeListeners.current.set(scope, listener);
    return () => { scopeListeners.current.delete(scope); };
  }, []);

  useEffect(() => {
    let receivedPopoutChange = false;
    let cancelled = false;
    const setOwner = (owner: string | null) => {
      codePopoutOwnerRef.current = owner;
      setCodePopoutOwner(owner);
    };
    const unsubscribe = window.moshi?.onSurfaceWorkbench?.((event) => {
      if (event.type === "markdown-popout-restore") {
        setReturns(current => [...current, event]);
      } else if (event.type === "markdown-popout-cancel") {
        finishReturn(event.requestId);
        for (const listener of scopeListeners.current.values()) listener(event);
      } else if (event.type === "markdown-popout-changed") {
        const id = markdownKey(event.hostId, event.filePath);
        if (event.open) markdownWindows.current.add(id);
        else markdownWindows.current.delete(id);
      } else if (event.type === "code-popout-changed") {
        receivedPopoutChange = true;
        const owner = event.ownerScopeKey ?? codePopoutOwnerRef.current ?? activeKey.current;
        setOwner(event.open ? owner : null);
        setExternalSnapEdge(null);
        if (!event.open) scopeListeners.current.get(owner)?.(event);
      } else if (event.type === "code-popout-restore" || event.type === "code-popout-cancel") {
        const owner = event.ownerScopeKey ?? codePopoutOwnerRef.current;
        const listener = owner ? scopeListeners.current.get(owner) : undefined;
        if (listener) listener(event);
        else if (event.type === "code-popout-restore") {
          void window.moshi.invoke(ch.codePopoutReady, { id: event.transfer.id, restored: false }).catch(() => undefined);
        }
      } else if (event.type === "code-popout-snap-preview") {
        setExternalSnapEdge(event.edge);
      } else if (
        event.type === "web-state" ||
        event.type === "popout-changed" ||
        event.type === "web-diagnostics-summary" ||
        event.type === "web-element-picked"
      ) {
        for (const listener of scopeListeners.current.values()) listener(event);
      }
    });
    const initialScopeKey = activeKey.current;
    void window.moshi
      ?.invoke<{ open: boolean; payload?: CodePopoutPayload }>(ch.codePopoutState)
      .then((res) => {
        if (!cancelled && !receivedPopoutChange && res?.open) {
          setOwner(res.payload?.ownerScopeKey ?? initialScopeKey);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [finishReturn]);

  const dirtyDocuments = useRef(new Map<string, Set<string>>());
  const scopes = useRef(new Map<string, RightSurfacePanelProps>());
  // Move active scope to MRU position and enforce a bounded LRU cache so visiting dozens of
  // sessions does not keep dozens of live Monaco editors mounted in hidden DOM subtrees.
  scopes.current.delete(key);
  scopes.current.set(key, props);
  if (props.retainedScopeKeys) {
    for (const cachedKey of scopes.current.keys()) {
      if (cachedKey !== "unselected" && cachedKey !== key && !props.retainedScopeKeys.includes(cachedKey)) {
        scopes.current.delete(cachedKey);
        dirtyDocuments.current.delete(cachedKey);
      }
    }
  }
  const maxRetainedScopes = 4;
  if (scopes.current.size > maxRetainedScopes) {
    for (const cachedKey of [...scopes.current.keys()]) {
      if (scopes.current.size <= maxRetainedScopes) break;
      if ((pending && cachedKey === routed?.scope) || cachedKey === key || cachedKey === codePopoutOwner || dirtyDocuments.current.get(cachedKey)?.size) continue;
      scopes.current.delete(cachedKey);
    }
  }
  return <>{[...scopes.current].map(([scope, cached]) => {
    const active = scope === key;
    const visible = active && props.visible !== false;
    const isOpenAndVisible = active && Boolean(cached.open);
    return <div key={scope} hidden={!active} data-surface-panel-open={isOpenAndVisible ? "true" : undefined} style={{ display: active ? "contents" : "none" }}>
      <ScopedRightSurfacePanel
        {...cached}
        dockingEnabled={props.dockingEnabled}
        onRevealScope={props.onRevealScope}
        scopeKey={scope}
        visible={visible}
        dirtyDocuments={dirtyDocuments.current}
        markdownWindows={markdownWindows.current}
        markdownReturn={routed?.scope === scope && routed.requestId === pending?.requestId ? pending : undefined}
        finishReturn={finishReturn}
        ownsWebviews={active}
        codePoppedOut={scope === codePopoutOwner}
        codePopoutOwnerRef={codePopoutOwnerRef}
        externalSnapEdge={visible && props.dockingEnabled ? externalSnapEdge : null}
        subscribeToSurfaceEvents={subscribeToSurfaceEvents}
      />
    </div>;
  })}</>;
}

function ScopedRightSurfacePanel({
  scopeKey,
  open,
  visible = true,
  ownsWebviews,
  dirtyDocuments, markdownWindows, markdownReturn, finishReturn,
  codePoppedOut,
  codePopoutOwnerRef,
  externalSnapEdge,
  subscribeToSurfaceEvents,
  onOpenChange,
  onRevealScope,
  onMarkdownIntentHandled,
  dockingEnabled = false,
  dockMode: dockModeProp,
  onDockModeChange,
  onOutwardStateChange,
  hostId,
  hostName,
  targetSessionName,
  gitLabLogSource,
  isLocalHost = false,
  workspacePath,
  language,
  colorScheme,
  intent,
  explorerState,
  gitState,
  onRefreshGit,
  onSendToSession,
  onSendBrowserContext,
  onBrowseDirectory,
  onReadRemoteDirectory,
  onRefreshExplorer,
  onUploadRemoteFiles,
  onUploadRemoteEntries,
  onDownloadRemoteFile,
  onDeleteRemoteEntry,
  onPrepareRemoteFileDrag,
  onStartRemoteFileDrag,
  onOpenInExternalBrowser,
  onOpenInVSCode,
  onOpenSettingsPage,
  deviceClient,
}: RightSurfacePanelProps & {
  scopeKey: string;
  ownsWebviews: boolean;
  dirtyDocuments: Map<string, Set<string>>;
  markdownWindows: Set<string>;
  markdownReturn?: MarkdownRestore;
  finishReturn(requestId: string): void;
  codePoppedOut: boolean;
  codePopoutOwnerRef: React.RefObject<string | null>;
  externalSnapEdge: SurfaceSnapEdge | null;
  subscribeToSurfaceEvents(scope: string, listener: (event: SurfaceWorkbenchEvent) => void): () => void;
}): React.JSX.Element {
  const t = copy[language];
  const panelRef = useRef<HTMLElement | null>(null);
  const dockMenuRef = useRef<HTMLDivElement | null>(null);
  const resizeDragRef = useRef<({
    edge: SurfaceDockEdge;
    startSize: number;
  } | {
    handle: "right" | "bottom" | "corner";
    startRect: FloatingRect;
  }) & {
    pointerId: number;
    startX: number;
    startY: number;
    x: number;
    y: number;
    frame?: number;
  } | null>(null);
  const dockDragCleanupRef = useRef<(() => void) | null>(null);

  const [localDockMode, setLocalDockMode] = useState<SurfaceDockMode>(readSurfaceDockMode);
  const dockMode: SurfaceDockMode = dockingEnabled ? dockModeProp ?? localDockMode : "right";
  const [lastDockedMode, setLastDockedMode] = useState<SurfaceDockEdge>(
    () => (dockMode === "floating" ? "right" : dockMode),
  );
  const [desiredWidth, setDesiredWidth] = useState(560);
  const [workbenchWidth, setWorkbenchWidth] = useState<number>();
  // Keep the requested size across sidebar drags and temporary window resizes.
  const effectiveWorkbenchWidth = workbenchWidth
    ?? (typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : undefined);
  const maxWidth = effectiveWorkbenchWidth === undefined ? 1200
    : Math.max(0, Math.min(1200, Math.floor(Math.min(effectiveWorkbenchWidth * 0.65, effectiveWorkbenchWidth - 260))));
  const minWidth = Math.min(240, maxWidth);
  const width = Math.min(desiredWidth, maxWidth);
  const [height, setHeight] = useState(340);
  const [floatRect, setFloatRect] = useState<FloatingRect>(createInitialFloatRect);
  const floatRectRef = useRef<FloatingRect>(floatRect);
  floatRectRef.current = floatRect;

  const [resizing, setResizing] = useState(false);
  const [draggingDock, setDraggingDock] = useState(false);
  const [dragFilename, setDragFilename] = useState<string>();
  const openMarkdownRef = useRef<(id: string, drop?: MarkdownDropPoint, snapshot?: MarkdownTransfer) => void>(() => undefined);
  const [dragPopoutReady, setDragPopoutReady] = useState(false);
  const popoutHintRef = useRef<HTMLDivElement>(null);
  const hintTransform = useRef("");
  const [snapEdge, setSnapEdge] = useState<SurfaceDockEdge | null>(null);
  const [dockMenuPos, setDockMenuPos] = useState<{ x: number; y: number; tabId: string } | null>(null);
  const [maximized, setMaximized] = useState(false);

  const suppressTabClickRef = useRef(false);
  const activeTabKindRef = useRef<WorkbenchSurfaceKind | undefined>(undefined);
  const flushCodeDirtyRef = useRef<(() => Promise<CodeSurfaceTransfer>) | null>(null);
  const [dockTransfer, setDockTransfer] = useState<CodeSurfaceTransfer>();
  const [openingPopout, setOpeningPopout] = useState(false);
  const [transferFailed, setTransferFailed] = useState(false);
  const popoutOpeningRef = useRef(false);
  const openCodePopoutRef = useRef<(coords?: { screenX: number; screenY: number }, restoreDock?: boolean) => void>(() => undefined);
  const openOrFocusSurfaceRef = useRef<
    (kind: WorkbenchSurfaceKind, opts?: { hostId?: string; url?: string; filePath?: string; line?: number; heading?: string; folderPath?: string; openSidebarView?: "git" }) => void
  >(() => undefined);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const lastDockedModeRef = useRef<SurfaceDockEdge>(lastDockedMode);
  lastDockedModeRef.current = lastDockedMode;

  const commitDockMode = useCallback((next: SurfaceDockMode): void => {
    if (!dockingEnabled) return;
    if (next !== "floating") {
      setLastDockedMode(next);
    } else {
      setMaximized(false);
      setFloatRect((prev) => clampFloatRect(prev));
    }
    if (onDockModeChange) {
      onDockModeChange(next);
    } else {
      setLocalDockMode(next);
      saveSurfaceDockMode(next);
    }
  }, [dockingEnabled, onDockModeChange]);

  const commitDockModeRef = useRef(commitDockMode);
  commitDockModeRef.current = commitDockMode;

  useEffect(() => {
    if (dockingEnabled && dockMode !== "floating") {
      setLastDockedMode(dockMode);
    }
  }, [dockingEnabled, dockMode]);

  useEffect(() => {
    if (!dockingEnabled || !visible || !open) return;
    const onResize = (): void => {
      setFloatRect((prev) => clampFloatRect(prev));
      setHeight((prev) => Math.max(220, Math.min(Math.max(280, window.innerHeight - 160), prev)));
    };
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [dockingEnabled, open, visible]);

  useEffect(() => {
    if (!dockMenuPos) return;
    const onPointerDown = (event: PointerEvent): void => {
      if (dockMenuRef.current && !dockMenuRef.current.contains(event.target as Node)) {
        setDockMenuPos(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setDockMenuPos(null);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [dockMenuPos]);

  useLayoutEffect(() => {
    setDockMenuPos(null);
    if (visible && open) return () => dockDragCleanupRef.current?.();
  }, [visible, open, codePoppedOut, dockingEnabled]);

  useLayoutEffect(() => {
    if (dragPopoutReady && popoutHintRef.current) popoutHintRef.current.style.transform = hintTransform.current;
  }, [dragPopoutReady]);

  const handleTabbarPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || !visibleRef.current) return;
    suppressTabClickRef.current = false;
    const target = event.target as HTMLElement | null;
    if (
      target?.closest(
        ".right-surface-tab__close, .right-surface-actions, .right-surface-icon-btn, .right-surface-dock-menu, input, select, textarea",
      )
    ) {
      return;
    }
    const panel = panelRef.current;
    if (!panel) return;
    dockDragCleanupRef.current?.();

    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;
    const originMode = dockMode;
    const grabbedTabEl = target?.closest<HTMLElement>(".right-surface-tab");
    // Capture on the tab itself so a click below the drag threshold still selects it.
    const captureEl = grabbedTabEl ?? event.currentTarget;
    const grabbedTabKind = grabbedTabEl?.dataset.tabKind as WorkbenchSurfaceKind | undefined;
    const isCodeTab = grabbedTabKind ? grabbedTabKind === "code" : activeTabKindRef.current === "code";
    const mdId = grabbedTabKind === "markdown" && grabbedTabEl?.dataset.markdownFile ? grabbedTabEl.dataset.tabId : undefined;
    if (grabbedTabKind === "markdown" && !mdId) return;
    if (!mdId && !dockingEnabled && (!isCodeTab || codePoppedOut)) return;
    const direct = !dockingEnabled || !!mdId;
    const tabRect = grabbedTabEl?.getBoundingClientRect();
    const tabbarRect = event.currentTarget.getBoundingClientRect();
    const originRect = panel.getBoundingClientRect();
    const currentFloat = clampFloatRect(floatRectRef.current);
    const floatWidth = originMode === "floating" ? originRect.width : currentFloat.width;
    const floatHeight = originMode === "floating" ? originRect.height : currentFloat.height;
    const grabOffsetX = originMode === "floating"
      ? event.clientX - originRect.left
      : Math.min(Math.max(48, event.clientX - originRect.left), Math.max(48, floatWidth - 150));
    const grabOffsetY = Math.min(28, Math.max(8, event.clientY - originRect.top));

    let active = false;
    let detached = !mdId && originMode === "floating";
    const prevUserSelect = document.body.style.userSelect;

    const classifyDrop = ({ clientX, clientY }: PointerEvent, distance: number) => {
      if ((isCodeTab || mdId) && (clientX < 0 || clientX > window.innerWidth || clientY < 0 || clientY > window.innerHeight)) {
        return { edge: null, popout: true };
      }
      if (direct) {
        const outsideBar = clientY < tabbarRect.top || clientY > tabbarRect.bottom;
        return { edge: null, popout: outsideBar && Math.abs(clientY - startY) > 40 };
      }
      const workbench = panel.closest<HTMLElement>(".workspace__workbench, .workspace");
      const edge = workbench ? detectSnapEdge(clientX, clientY, workbench.getBoundingClientRect()) : null;
      return { edge, popout: isCodeTab && originMode !== "floating" && edge === null && distance > 48 };
    };

    const cleanup = (): void => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onCaptureEnd);
      window.removeEventListener("keydown", onDragKeyDown, true);
      window.removeEventListener("blur", cleanup);
      window.removeEventListener("lostpointercapture", onCaptureEnd, true);
      dockDragCleanupRef.current = null;
      if (captureEl.hasPointerCapture?.(pointerId)) {
        try {
          captureEl.releasePointerCapture(pointerId);
        } catch {
          // Ignore release errors if element unmounted
        }
      }
      if (active) {
        document.body.style.userSelect = prevUserSelect;
        if (detached) setFloatRect((prev) => clampFloatRect(prev));
      }
      setDraggingDock(false);
      setDragFilename(undefined);
      setDragPopoutReady(false);
      setSnapEdge(null);
    };

    const onPointerMove = (moveEvent: PointerEvent): void => {
      if (moveEvent.pointerId !== pointerId) return;
      const dist = Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY);

      if (!active) {
        if (dist <= 6) return;
        active = true;
        document.body.style.userSelect = "none";
        setDockMenuPos(null);
        if (!direct) setMaximized(false);
        setDragFilename(grabbedTabEl?.dataset.markdownFile);
        setDraggingDock(true);
      }

      if (!isCodeTab && !mdId && !detached) {
        if (dist <= 24) return;
        detached = true;
        commitDockMode("floating");
      }

      if (detached) {
        const movedRect: FloatingRect = {
          x: Math.max(-floatWidth + 120, Math.min(window.innerWidth - 120, Math.round(moveEvent.clientX - grabOffsetX))),
          y: Math.max(36, Math.min(window.innerHeight - 40, Math.round(moveEvent.clientY - grabOffsetY))),
          width: Math.round(floatWidth),
          height: Math.round(floatHeight),
        };
        floatRectRef.current = movedRect;
        setFloatRect(movedRect);
      }
      const { edge, popout } = classifyDrop(moveEvent, dist);
      if (direct && popout) {
        // Follow the pointer without rendering the workbench on every move.
        const x = moveEvent.clientX + 14;
        const y = moveEvent.clientY + 14;
        hintTransform.current = `translate3d(clamp(8px, ${x}px, 100vw - 100% - 8px), clamp(8px, ${y}px, 100vh - 100% - 8px), 0)`;
        if (popoutHintRef.current) popoutHintRef.current.style.transform = hintTransform.current;
      }
      setSnapEdge(edge);
      setDragPopoutReady(popout);
    };

    const onPointerUp = (upEvent: PointerEvent): void => {
      if (upEvent.pointerId !== pointerId) return;
      cleanup();
      if (!visibleRef.current) return;
      const dist = Math.hypot(upEvent.clientX - startX, upEvent.clientY - startY);
      if (active || dist > 6) {
        suppressTabClickRef.current = true;
        window.setTimeout(() => {
          suppressTabClickRef.current = false;
        }, 0);
      }
      if (dist <= 6 || (!isCodeTab && !mdId && !detached)) return;
      const { edge, popout } = classifyDrop(upEvent, dist);
      if (popout && mdId && tabRect) {
        openMarkdownRef.current(mdId, {
          screenX: upEvent.screenX, screenY: upEvent.screenY, grabOffsetX: startX - tabRect.left, grabOffsetY: startY - tabRect.top,
        });
      } else if (popout) {
        openCodePopoutRef.current({ screenX: upEvent.screenX, screenY: upEvent.screenY }, originMode === "floating");
      } else if (edge) {
        commitDockMode(edge);
      }
    };

    const onCaptureEnd = (captureEvent: PointerEvent): void => {
      if (captureEvent.pointerId === pointerId) cleanup();
    };

    const onDragKeyDown = (keyEvent: KeyboardEvent): void => {
      if (keyEvent.key !== "Escape") return;
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      suppressTabClickRef.current = true;
      cleanup();
    };

    dockDragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onCaptureEnd);
    window.addEventListener("keydown", onDragKeyDown, true);
    window.addEventListener("blur", cleanup);
    window.addEventListener("lostpointercapture", onCaptureEnd, true);
    try {
      captureEl.setPointerCapture?.(pointerId);
    } catch {
      // Fall back to window listeners.
    }
  }, [codePoppedOut, commitDockMode, dockingEnabled, dockMode]);

  useLayoutEffect(() => () => {
    const drag = resizeDragRef.current;
    if (!drag) return;
    if (drag.frame !== undefined) cancelAnimationFrame(drag.frame);
    resizeDragRef.current = null;
    setResizing(false);
  }, [open, visible, dockMode, codePoppedOut]);

  function startResize(event: React.PointerEvent<HTMLDivElement>, handle?: "right" | "bottom" | "corner") {
    if (resizeDragRef.current || event.button !== 0 || (!handle && dockMode === "floating")) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const { pointerId, clientX: x, clientY: y } = event;
    const start = { pointerId, startX: x, startY: y, x, y };
    if (handle) {
      resizeDragRef.current = { ...start, handle, startRect: floatRectRef.current };
    } else if (dockMode !== "floating") {
      resizeDragRef.current = { ...start, edge: dockMode, startSize: isHorizontalDock ? height : width };
    }
    setResizing(true);
  }

  function applyResize() {
    const drag = resizeDragRef.current;
    if (!drag) return;
    drag.frame = undefined;
    const dx = drag.x - drag.startX;
    const dy = drag.y - drag.startY;
    if ("edge" in drag) {
      if (drag.edge === "top" || drag.edge === "bottom") {
        const next = drag.startSize + (drag.edge === "bottom" ? -dy : dy);
        setHeight(Math.max(220, Math.min(Math.max(280, window.innerHeight - 160), next)));
      } else {
        const next = Math.max(minWidth, Math.min(maxWidth, drag.startSize + (drag.edge === "right" ? -dx : dx)));
        if (next !== width) setDesiredWidth(next);
      }
      return;
    }
    const { startRect, handle } = drag;
    const maxW = Math.max(MIN_FLOAT_WIDTH, window.innerWidth - startRect.x - 12);
    const maxH = Math.max(MIN_FLOAT_HEIGHT, window.innerHeight - startRect.y - 12);
    const nextRect = {
      ...startRect,
      width: handle === "bottom" ? startRect.width : Math.min(maxW, Math.max(MIN_FLOAT_WIDTH, Math.round(startRect.width + dx))),
      height: handle === "right" ? startRect.height : Math.min(maxH, Math.max(MIN_FLOAT_HEIGHT, Math.round(startRect.height + dy))),
    };
    floatRectRef.current = nextRect;
    setFloatRect(nextRect);
  }

  function moveResize(event: React.PointerEvent<HTMLDivElement>) {
    const drag = resizeDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    drag.x = event.clientX;
    drag.y = event.clientY;
    drag.frame ??= requestAnimationFrame(applyResize);
  }

  function endResize(event: React.PointerEvent<HTMLDivElement>) {
    const drag = resizeDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (drag.frame !== undefined) cancelAnimationFrame(drag.frame);
    // Cancellation and capture loss may carry no coordinates. Keep the last queued move then.
    if (Number.isFinite(event.clientX) && Number.isFinite(event.clientY)
      && (event.type === "pointerup" || event.clientX || event.clientY)) {
      drag.x = event.clientX;
      drag.y = event.clientY;
    }
    applyResize();
    resizeDragRef.current = null;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setResizing(false);
  }

  const resizeHandlers = {
    onPointerMove: moveResize, onPointerUp: endResize, onPointerCancel: endResize, onLostPointerCapture: endResize,
  };

  const [tabs, setTabs] = useState<SurfaceTabItem[]>([
    { id: "launcher-init", kind: "launcher", title: t.openSurface },
  ]);
  const [activeTabId, setActiveTabId] = useState<string>("launcher-init");
  const [webStates, setWebStates] = useState<Record<string, BrowserWebRuntimeState>>({});
  const [poppedOutIds, setPoppedOutIds] = useState<Record<string, boolean>>({});
  const [diagnosticsByTab, setDiagnosticsByTab] = useState<Record<string, BrowserDiagnosticsSummary>>({});
  const [pickedCapturesByTab, setPickedCapturesByTab] = useState<Record<string, BrowserElementCapture | null>>({});
  const [signInOffersByTab, setSignInOffersByTab] = useState<Record<string, BrowserSignInImportOffer | null>>({});
  const [addressDraft, setAddressDraft] = useState("");
  const [browserError, setBrowserError] = useState<string | null>(null);
  const [codeOpenTarget, setCodeOpenTarget] = useState<MonacoCodeOpenTarget | null>(null);
  const browserNavigations = useRef(new Map<string, symbol>());
  const browserTunnels = useRef(new Map<string, SurfaceTunnelResolveResult>());
  const browserPreviews = useRef(new Map<string, string>());
  const releasePreview = (url: string | undefined): void => {
    if (url) void window.moshi.invoke(ch.htmlPreviewRelease, { url }).catch(() => undefined);
  };
  const mounted = useRef(true);
  const releaseTunnel = useCallback((tunnel: SurfaceTunnelResolveResult | undefined): void => {
    if (tunnel?.tunneled && tunnel.remotePort) {
      void window.moshi.invoke(ch.tunnelRelease, { hostId: tunnel.hostId, remotePort: tunnel.remotePort }).catch(() => undefined);
    }
  }, []);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // StrictMode immediately mounts the same effects again.
      queueMicrotask(() => {
        if (mounted.current) return;
        for (const id of browserNavigations.current.keys()) void window.moshi.invoke(ch.webClose, { id }).catch(() => undefined);
        browserNavigations.current.clear();
        for (const tunnel of browserTunnels.current.values()) releaseTunnel(tunnel);
        browserTunnels.current.clear();
        for (const url of browserPreviews.current.values()) releasePreview(url);
        browserPreviews.current.clear();
      });
    };
  }, [releaseTunnel]);

  // Search state
  const [searchQuery, setSearchQuery] = useState("");
  const [searchDir, setSearchDir] = useState(workspacePath ?? "");
  const [searchDirCustom, setSearchDirCustom] = useState(false);
  const [searchCase, setSearchCase] = useState(false);
  const [searchRegex, setSearchRegex] = useState(false);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchResult, setSearchResult] = useState<SurfaceSearchResult | null>(null);

  useEffect(() => {
    if (!searchDirCustom) {
      setSearchDir(workspacePath ?? "");
    }
  }, [workspacePath, searchDirCustom]);

  const activeTab = useMemo(
    () => tabs.find((tab) => tab.id === activeTabId) ?? tabs[0],
    [tabs, activeTabId],
  );
  activeTabKindRef.current = activeTab?.kind;

  const markdownFlushes = useRef(new Map<string, MarkdownFlush>());
  const moving = useRef(new Set<string>());
  const [movingIds, setMovingIds] = useState<string[]>([]);
  const [released, setReleased] = useState<string[]>([]);
  const restoring = useRef(new Set<string>());
  const failMove = () => showToast(language === "en"
    ? "Could not move the document. Your edits are still here. Try again."
    : "文档未移交，修改已保留，请重试。");
  openMarkdownRef.current = (id, drop, snapshot) => {
    const tab = tabs.find(item => item.id === id);
    if (!tab?.filePath || !tab.fileHostId || tab.restore || moving.current.has(id)) return;
    const flush = markdownFlushes.current.get(id);
    if (!flush || flush.busy()) return failMove();
    const payload: MarkdownPopoutOpen = {
      ownerScopeKey: scopeKey, ownerTabId: id, hostId: tab.fileHostId, filePath: tab.filePath,
      workspaceRoot: tab.workspaceRoot, colorScheme, language, drop, transfer: toWindowTransfer(snapshot ?? flush()),
    };
    moving.current.add(id);
    setMovingIds([...moving.current]);
    void window.moshi.invoke<{ open: boolean; reused?: boolean }>(ch.markdownPopoutOpen, payload).then(result => {
      if (!result?.open) return failMove();
      // Another scope may already have a different unsaved draft of this file.
      if (result.reused && payload.transfer.dirty) return failMove();
      if (mounted.current) setReleased(previous => [...previous, id]);
    }).catch(failMove).finally(() => {
      moving.current.delete(id);
      if (mounted.current) setMovingIds([...moving.current]);
    });
  };

  // Commit against the latest tab order, even if other tabs changed during IPC.
  useLayoutEffect(() => {
    if (!released.length) return;
    const ids = dirtyDocuments.get(scopeKey);
    for (const id of released) ids?.delete(id);
    if (!ids?.size) dirtyDocuments.delete(scopeKey);
    const remaining = tabs.filter(item => !released.includes(item.id));
    setReleased([]);
    if (remaining.length === tabs.length) return;
    if (!remaining.length) {
      const id = nextTabId("launcher");
      setTabs([{ id, kind: "launcher", title: t.openSurface }]);
      setActiveTabId(id);
      if (!dockingEnabled) onOpenChange(false);
      return;
    }
    if (released.includes(activeTabId)) {
      const index = tabs.findIndex(item => item.id === activeTabId);
      const previous = tabs.slice(0, index).reverse().find(item => !released.includes(item.id));
      setActiveTabId(previous?.id ?? remaining[0].id);
    }
    setTabs(remaining);
  }, [released, tabs, activeTabId, dirtyDocuments, scopeKey, t.openSurface, dockingEnabled, onOpenChange]);

  const receipt = useCallback((restore: MarkdownRestore, restored: boolean) => {
    const { windowId, requestId } = restore;
    if (restoring.current.has(requestId)) return;
    restoring.current.add(requestId);
    void window.moshi.invoke<boolean>(ch.markdownPopoutRestored, { windowId, requestId, restored })
      .then(ok => {
        if (!ok || !restored) {
          setReleased(prev => [...prev, restore.ownerTabId]);
        } else {
          setTabs(prev => prev.map(tab => tab.restore?.requestId === requestId ? { ...tab, restore: undefined } : tab));
        }
      }).catch(() => setReleased(prev => [...prev, restore.ownerTabId]))
      .finally(() => { restoring.current.delete(requestId); finishReturn(requestId); });
  }, [finishReturn]);

  useLayoutEffect(() => {
    if (!markdownReturn || !ownsWebviews || !open || restoring.current.has(markdownReturn.requestId)) return;
    const { filePath, hostId: fileHostId, ownerTabId: id, workspaceRoot: root } = markdownReturn;
    if (tabs.some(tab => tab.restore?.requestId === markdownReturn.requestId)) return;
    const same = tabs.find(tab => tab.kind === "markdown" && tab.fileHostId === fileHostId && tab.filePath === filePath);
    if (tabs.some(tab => tab.id === id) || (same && dirtyDocuments.get(scopeKey)?.has(same.id))) {
      void window.moshi.invoke(ch.markdownPopoutRestored, {
        windowId: markdownReturn.windowId, requestId: markdownReturn.requestId, restored: false,
      }).catch(() => undefined);
      finishReturn(markdownReturn.requestId);
      return;
    }
    setTabs([...tabs.filter(item => item.kind !== "launcher" && item !== same), {
      id, kind: "markdown", filePath, fileHostId, workspaceRoot: root,
      title: filePath.split("/").pop() || "Markdown", restore: markdownReturn,
    }]);
    setActiveTabId(id);
  }, [markdownReturn, ownsWebviews, open, tabs, dirtyDocuments, scopeKey, finishReturn]);

  const handleRegisterFlushCodeDirty = useCallback((flush: () => Promise<CodeSurfaceTransfer>): void => {
    flushCodeDirtyRef.current = flush;
  }, []);

  const openCodePopout = useCallback((coords?: { screenX: number; screenY: number }, restoreDock = false): void => {
    if (!visibleRef.current || popoutOpeningRef.current) return;
    setDockMenuPos(null);
    const payload: CodePopoutPayload = {
      ownerScopeKey: scopeKey,
      snapDockingEnabled: dockingEnabled,
      ...(dockingEnabled ? { dockEdge: dockMode === "floating" ? lastDockedModeRef.current : dockMode } : {}),
      ...(gitLabLogSource ? { gitLabLogSource } : {}),
      hostId,
      hostName,
      targetSessionName,
      workspacePath,
      language,
      colorScheme,
      activeFilePath: codeOpenTarget?.path,
      activeLine: codeOpenTarget?.line,
      width: Math.max(820, width),
      height: 680,
      ...coords,
    };
    // The main process focuses the existing window without replacing its workspace.
    if (codePopoutOwnerRef.current !== null) {
      void window.moshi?.invoke(ch.codePopoutOpen, payload).catch(() => undefined);
      return;
    }
    setMaximized(false);
    void (async () => {
      popoutOpeningRef.current = true;
      setOpeningPopout(true);
      setTransferFailed(false);
      try {
        payload.transfer = await flushCodeDirtyRef.current?.();
        if (!visibleRef.current || !panelRef.current) return;
        const res = await window.moshi?.invoke<{ open: boolean }>(ch.codePopoutOpen, payload);
        if (!res?.open) setTransferFailed(true);
        if (res?.open && restoreDock && visibleRef.current && mounted.current &&
            (codePopoutOwnerRef.current === null || codePopoutOwnerRef.current === scopeKey)) {
          commitDockModeRef.current(lastDockedModeRef.current);
        }
      } catch {
        setTransferFailed(true);
      } finally {
        popoutOpeningRef.current = false;
        setOpeningPopout(false);
      }
    })();
  }, [codePopoutOwnerRef, colorScheme, dockingEnabled, dockMode, gitLabLogSource, hostId, hostName, language, codeOpenTarget?.line, codeOpenTarget?.path, scopeKey, targetSessionName, width, workspacePath]);
  openCodePopoutRef.current = openCodePopout;

  const dockCodePopout = useCallback((): void => {
    void window.moshi
      ?.invoke(ch.codePopoutDock, dockingEnabled ? { dockEdge: lastDockedModeRef.current } : {})
      .catch(() => undefined);
  }, [dockingEnabled]);

  useEffect(() => {
    return subscribeToSurfaceEvents(scopeKey, (event) => {
      if (event.type === "markdown-popout-cancel") {
        const cancelled = tabs.find(tab => tab.restore?.requestId === event.requestId);
        if (cancelled) setReleased(prev => [...prev, cancelled.id]);
      } else if (event.type === "web-state") {
        if (!browserNavigations.current.has(event.id)) return;
        setWebStates((prev) => ({
          ...prev,
          [event.id]: {
            url: event.url,
            title: event.title,
            back: event.back,
            forward: event.forward,
            loading: event.loading,
            failed: event.failed,
            failureCode: event.failureCode,
            failureDescription: event.failureDescription,
            failedUrl: event.failedUrl,
          },
        }));
      } else if (event.type === "popout-changed") {
        if (!browserNavigations.current.has(event.id)) return;
        setPoppedOutIds((prev) => ({ ...prev, [event.id]: event.poppedOut }));
      } else if (event.type === "web-diagnostics-summary") {
        if (!browserNavigations.current.has(event.id)) return;
        setDiagnosticsByTab((prev) => ({
          ...prev,
          [event.id]: {
            id: event.id,
            consoleErrorCount: event.consoleErrorCount,
            consoleWarningCount: event.consoleWarningCount,
            networkErrorCount: event.networkErrorCount,
          },
        }));
      } else if (event.type === "web-element-picked") {
        if (!browserNavigations.current.has(event.id)) return;
        setPickedCapturesByTab((prev) => ({ ...prev, [event.id]: event.capture }));
      } else if (event.type === "web-sign-in-import-offer") {
        if (!browserNavigations.current.has(event.id)) return;
        setSignInOffersByTab((prev) => ({ ...prev, [event.id]: event.offer }));
      } else if (event.type === "code-popout-restore") {
        if (event.transfer.hostId !== hostId) {
          void window.moshi.invoke(ch.codePopoutReady, { id: event.transfer.id, restored: false }).catch(() => undefined);
          return;
        }
        setDockTransfer(event.transfer);
      } else if (event.type === "code-popout-cancel") {
        setDockTransfer(current => current?.id === event.id ? undefined : current);
      } else if (event.type === "code-popout-changed" && !event.open) {
        setDockTransfer(undefined);
        if (event.reason === "return" || (event.reason === undefined && event.dockEdge)) {
          onRevealScope?.(scopeKey);
          if (event.dockEdge) commitDockModeRef.current(event.dockEdge);
          openOrFocusSurfaceRef.current("code", {
            filePath: event.activeFilePath,
            line: event.activeLine,
          });
        } else if (event.reason === undefined && event.activeFilePath) {
          setCodeOpenTarget({
            nonce: Date.now() + Math.random(),
            path: event.activeFilePath,
            line: event.activeLine,
            mode: "source",
          });
        }
      }
    });
  }, [hostId, onRevealScope, scopeKey, subscribeToSurfaceEvents, tabs]);

  useEffect(() => {
    void window.moshi
      ?.invoke<BrowserSignInImportOfferEventItem[]>(ch.webSignInOfferList)
      .then((items) => {
        if (!mounted.current || !Array.isArray(items) || items.length === 0) return;
        setSignInOffersByTab((prev) => {
          const next = { ...prev };
          for (const item of items) {
            if (browserNavigations.current.has(item.tabId)) next[item.tabId] = item.offer;
          }
          return next;
        });
      })
      .catch(() => undefined);
  }, []);

  // Sync address bar when active browser tab changes or guest navigates/redirects.
  const activeBrowserLiveUrl =
    activeTab?.kind === "browser" && !activeTab.tunneled && !activeTab.filePath
      ? webStates[activeTab.id]?.url
      : undefined;
  useEffect(() => {
    if (activeTab?.kind === "browser") {
      setAddressDraft(activeBrowserLiveUrl || activeTab.displayUrl || "");
      setBrowserError(null);
    }
  }, [activeTab?.id, activeTab?.displayUrl, activeBrowserLiveUrl]);

  const navigateBrowserTab = useCallback(async (tabId: string, rawUrl: string, context?: { filePath?: string; hostId?: string }): Promise<void> => {
    const trimmed = rawUrl.trim();
    if (!trimmed) return;
    const navigation = Symbol();
    browserNavigations.current.set(tabId, navigation);
    const normalized = resolveBrowserAddressInput(trimmed);
    setBrowserError(null);
    setWebStates((prev) => {
      const existing = prev[tabId];
      if (!existing?.failed) return prev;
      return {
        ...prev,
        [tabId]: {
          ...existing,
          failed: false,
          failureCode: undefined,
          failureDescription: undefined,
          failedUrl: undefined,
          loading: true,
        },
      };
    });
    try {
      const fileHostId = context?.hostId ?? hostId ?? FLOATING_LOCAL_HOST_ID;
      const html = context?.filePath ? await window.moshi.invoke<SurfaceHtmlPreviewResult>(ch.htmlPreview, { hostId: fileHostId, filePath: context.filePath }) : undefined;
      const resolved: SurfaceTunnelResolveResult = html
        ? { originalUrl: html.filePath, targetUrl: html.url, tunneled: false, hostId: fileHostId }
        : await window.moshi.invoke<SurfaceTunnelResolveResult>(ch.tunnelResolve, { hostId: fileHostId, url: normalized });
      if (!mounted.current || browserNavigations.current.get(tabId) !== navigation) {
        releaseTunnel(resolved);
        releasePreview(html?.url);
        return;
      }
      releasePreview(browserPreviews.current.get(tabId));
      if (html) browserPreviews.current.set(tabId, html.url);
      else browserPreviews.current.delete(tabId);
      releaseTunnel(browserTunnels.current.get(tabId));
      if (resolved.tunneled) browserTunnels.current.set(tabId, resolved);
      else browserTunnels.current.delete(tabId);
      // Declare the preview before publishing the slot for the native view.
      const load = window.moshi.invoke(ch.webAction, {
        id: tabId,
        action: html ? "navigate-preview" : "navigate",
        url: resolved.targetUrl,
      }).catch(() => undefined);
      setTabs((prev) => prev.map((tab) =>
        tab.id === tabId
          ? {
              ...tab,
              title: html?.title ?? shortUrlTitle(resolved.originalUrl),
              displayUrl: resolved.originalUrl,
              targetUrl: resolved.targetUrl,
              tunneled: resolved.tunneled,
              tunnelHostId: resolved.tunneled ? resolved.hostId : undefined,
              tunnelRemotePort: resolved.remotePort,
            }
          : tab,
      ));
      await load;
    } catch (error) {
      if (mounted.current && browserNavigations.current.get(tabId) === navigation) setBrowserError(error instanceof Error ? error.message : String(error));
    }
  }, [hostId, releaseTunnel]);

  const openOrFocusSurface = useCallback((
    kind: WorkbenchSurfaceKind,
    opts?: { hostId?: string; url?: string; filePath?: string; line?: number; heading?: string; folderPath?: string; openSidebarView?: "git" },
  ): void => {
    if (kind === "markdown" && opts?.filePath) {
      const targetHostId = opts.hostId ?? hostId ?? FLOATING_LOCAL_HOST_ID;
      const key = markdownKey(targetHostId, opts.filePath);
      if (markdownWindows.has(key)) {
        void window.moshi.invoke<boolean>(ch.markdownPopoutFocus, {
          hostId: targetHostId, filePath: opts.filePath, line: opts.line,
        }).then(focused => {
          if (focused || !mounted.current) return;
          markdownWindows.delete(key);
          openOrFocusSurfaceRef.current(kind, opts);
        }).catch(() => undefined);
        return;
      }
    }
    if (kind === "code" && codePopoutOwnerRef.current === scopeKey) {
      openCodePopoutRef.current();
      return;
    }
    onOpenChange(true);
    if (kind === "launcher") {
      const existing = tabs.find((tab) => tab.kind === "launcher");
      if (existing) {
        setActiveTabId(existing.id);
        return;
      }
      const id = nextTabId("launcher");
      setTabs((prev) => [...prev, { id, kind: "launcher", title: t.openSurface }]);
      setActiveTabId(id);
      return;
    }

    if (kind === "code") {
      if (opts?.filePath || opts?.openSidebarView) {
        setCodeOpenTarget({
          nonce: Date.now() + Math.random(),
          path: opts.filePath ?? "",
          line: opts.line,
          mode: "source",
          ...(opts.openSidebarView ? { openSidebarView: opts.openSidebarView } : {}),
        });
      }
      const existing = tabs.find((tab) => tab.kind === "code");
      if (existing) {
        setActiveTabId(existing.id);
        return;
      }
      const id = nextTabId("code");
      const newTab: SurfaceTabItem = {
        id,
        kind: "code",
        title: t.code,
      };
      setTabs((prev) => [...prev.filter((tab) => tab.kind !== "launcher"), newTab]);
      setActiveTabId(id);
      return;
    }

    if (kind === "browser") {
      const initialUrl = opts?.filePath ?? opts?.url;
      const id = nextTabId("browser");
      const newTab: SurfaceTabItem = {
        id,
        kind: "browser",
        title: opts?.filePath?.split("/").pop() ?? (initialUrl ? shortUrlTitle(initialUrl) : t.browser),
        displayUrl: initialUrl,
        fileHostId: opts?.hostId ?? hostId,
        filePath: opts?.filePath,
      };
      setTabs((prev) => [...prev.filter((tab) => tab.kind !== "launcher"), newTab]);
      setActiveTabId(id);
      if (initialUrl) {
        void navigateBrowserTab(id, initialUrl, { filePath: opts?.filePath, hostId: opts?.hostId });
      }
      return;
    }

    if (kind === "markdown") {
      const filePath = opts?.filePath;
      const fileHostId = opts?.hostId ?? hostId ?? FLOATING_LOCAL_HOST_ID;
      if (filePath) {
        const existing = tabs.find((tab) => tab.kind === "markdown" && tab.filePath === filePath && tab.fileHostId === fileHostId);
        if (existing) {
          setActiveTabId(existing.id);
          if (opts?.line || opts?.heading) setTabs(prev => prev.map(tab => tab.id === existing.id
            ? { ...tab, targetLine: opts.line, targetHeading: opts.heading, targetNonce: (tab.targetNonce ?? 0) + 1 } : tab));
          return;
        }
      }
      const id = nextTabId("md");
      const title = filePath ? (filePath.split("/").pop() || "Markdown") : "Markdown";
      setTabs((prev) => [...prev.filter((tab) => tab.kind !== "launcher"), {
        id, kind: "markdown", title, filePath, fileHostId, targetLine: opts?.line, targetHeading: opts?.heading,
        workspaceRoot: fileHostId === hostId ? workspacePath : undefined,
      }]);
      setActiveTabId(id);
      return;
    }

    if (kind === "files" && hostId && (opts?.folderPath || (!explorerState?.listing && !explorerState?.loading && !explorerState?.error))) {
      onBrowseDirectory(opts?.folderPath ?? workspacePath);
    }
    const existing = tabs.find((tab) => tab.kind === kind);
    if (existing) {
      setActiveTabId(existing.id);
      return;
    }
    const id = nextTabId(kind);
    const title = kind === "files" ? t.files : kind === "devices" ? t.devices : t.search;
    setTabs((prev) => [...prev.filter((tab) => tab.kind !== "launcher"), { id, kind, title }]);
    setActiveTabId(id);
  }, [markdownWindows, codePopoutOwnerRef, scopeKey, navigateBrowserTab, onOpenChange, t.code, t.devices, t.files, t.openSurface, t.search, tabs, hostId, explorerState, onBrowseDirectory, workspacePath]);
  openOrFocusSurfaceRef.current = openOrFocusSurface;

  // Handle terminal links and other external open intents.
  const lastIntentNonce = useRef<number>(0);
  useEffect(() => {
    if (!intent || intent.nonce === lastIntentNonce.current) return;
    lastIntentNonce.current = intent.nonce;
    if (intent.query) setSearchQuery(intent.query);
    openOrFocusSurface(intent.kind, {
      hostId: intent.hostId,
      url: intent.url,
      filePath: intent.filePath,
      line: intent.line,
      folderPath: intent.folderPath,
      openSidebarView: intent.openSidebarView,
    });
    // Recreating a scope after LRU eviction must not replay an old detach/focus intent.
    if (intent.kind === "markdown") onMarkdownIntentHandled?.(scopeKey, intent.nonce);
  }, [intent, openOrFocusSurface, onMarkdownIntentHandled, scopeKey]);

  const closeTab = useCallback((tab: SurfaceTabItem): void => {
    if (moving.current.has(tab.id) || tab.restore) return;
    const dirty = dirtyDocuments.get(scopeKey);
    if (dirty?.has(tab.id)) {
      if (!window.confirm(language === "zh-CN" ? "放弃未保存的修改并关闭文档？" : "Discard unsaved changes and close this document?")) return;
      dirty.delete(tab.id);
      if (!dirty.size) dirtyDocuments.delete(scopeKey);
    }
    if (tab.kind === "browser") {
      browserNavigations.current.delete(tab.id);
      releasePreview(browserPreviews.current.get(tab.id));
      browserPreviews.current.delete(tab.id);
      releaseTunnel(browserTunnels.current.get(tab.id));
      browserTunnels.current.delete(tab.id);
      setDiagnosticsByTab((prev) => {
        if (!(tab.id in prev)) return prev;
        const { [tab.id]: _removed, ...rest } = prev;
        return rest;
      });
      setPickedCapturesByTab((prev) => {
        if (!(tab.id in prev)) return prev;
        const { [tab.id]: _removed, ...rest } = prev;
        return rest;
      });
      void window.moshi.invoke(ch.webClose, { id: tab.id }).catch(() => undefined);
    }
    setTabs((prev) => {
      const idx = prev.findIndex((item) => item.id === tab.id);
      const remaining = prev.filter((item) => item.id !== tab.id);
      if (remaining.length === 0) {
        const fallback: SurfaceTabItem = { id: nextTabId("launcher"), kind: "launcher", title: t.openSurface };
        setActiveTabId(fallback.id);
        return [fallback];
      }
      if (activeTabId === tab.id) {
        setActiveTabId(remaining[Math.max(0, idx - 1)].id);
      }
      return remaining;
    });
  }, [activeTabId, t.openSurface, releaseTunnel, dirtyDocuments, scopeKey, language]);

  const runSearch = useCallback(async (): Promise<void> => {
    const effectiveRoot = searchDir.trim() || workspacePath;
    if (!hostId || !effectiveRoot || !searchQuery.trim()) return;
    setSearchLoading(true);
    setSearchError(null);
    try {
      const result = await window.moshi.invoke<SurfaceSearchResult>(ch.searchRun, {
        hostId,
        rootPath: effectiveRoot,
        query: searchQuery.trim(),
        caseSensitive: searchCase,
        regex: searchRegex,
      });
      setSearchResult(result);
    } catch (error) {
      setSearchError(error instanceof Error ? error.message : String(error));
    } finally {
      setSearchLoading(false);
    }
  }, [hostId, searchCase, searchDir, searchQuery, searchRegex, workspacePath]);

  // Launcher single-key shortcuts when launcher is active
  useEffect(() => {
    if (!visible || !open || activeTab?.kind !== "launcher") return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      const key = event.key.toLowerCase();
      if (key === "c") { event.preventDefault(); openOrFocusSurface("code"); }
      else if (key === "b") { event.preventDefault(); openOrFocusSurface("browser"); }
      else if (key === "f") { event.preventDefault(); openOrFocusSurface("files"); }
      else if (key === "m") { event.preventDefault(); openOrFocusSurface("markdown"); }
      else if (key === "g") { event.preventDefault(); openOrFocusSurface("search"); }
      else if (key === "d") { event.preventDefault(); openOrFocusSurface("devices"); }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeTab?.kind, open, visible, openOrFocusSurface]);

  // Wait for the confirmed owner. A failed handoff must leave the editor and tab intact.
  useLayoutEffect(() => {
    if (dockingEnabled || !codePoppedOut || activeTab?.kind !== "code") return;
    const index = tabs.indexOf(activeTab);
    const neighbor = tabs[index - 1] ?? tabs[index + 1];
    if (neighbor) {
      setActiveTabId(neighbor.id);
    } else {
      const id = nextTabId("launcher");
      setTabs([{ id, kind: "launcher", title: t.openSurface }]);
      setActiveTabId(id);
      onOpenChange(false);
    }
  }, [activeTab, codePoppedOut, dockingEnabled, onOpenChange, t.openSurface, tabs]);

  const isCodeCollapsedForPopout = dockingEnabled && codePoppedOut && activeTab?.kind === "code";

  // Sync native Electron WebContentsView bounds with active DOM slot
  const activeTabIsHtmlPreview = Boolean(activeTab && browserPreviews.current.has(activeTab.id));
  const webviewPaused = resizing || draggingDock || Boolean(dockMenuPos);
  const syncRevision = webviewPaused ? "paused" : [
    activeTab?.id ?? "",
    activeTab?.targetUrl ?? "",
    activeTab?.profileId ?? DEFAULT_BROWSER_PROFILE_ID,
    activeTabIsHtmlPreview ? "ephemeral-preview" : "stateful-interactive",
    Boolean(activeTab && poppedOutIds[activeTab.id]),
    codePoppedOut ? "code-pop" : "code-in",
    dockMode,
    dockMode === "floating"
      ? `${Math.round(floatRect.x)},${Math.round(floatRect.y)},${Math.round(floatRect.width)},${Math.round(floatRect.height)}`
      : dockMode === "top" || dockMode === "bottom"
        ? `h:${height}`
        : `w:${width}`,
    maximized ? "max" : "norm",
    open ? "open" : "closed",
  ].join(":");
  useSurfaceWebviews(panelRef, visible && open && !isCodeCollapsedForPopout, syncRevision, webviewPaused, ownsWebviews);

  const hasCodeTab = tabs.some((tab) => tab.kind === "code");
  const keepCodeMounted = (hasCodeTab && !codePoppedOut) || !!dockTransfer;
  const isCollapsed = !open || isCodeCollapsedForPopout;
  const isRightExpanded = !isCollapsed && dockMode === "right";
  useEffect(() => {
    if (!ownsWebviews || !onOutwardStateChange) return;
    if (resizing && isRightExpanded) return;
    onOutwardStateChange({ expanded: isRightExpanded, panelWidth: desiredWidth });
  }, [ownsWebviews, onOutwardStateChange, isRightExpanded, desiredWidth, resizing]);
  useLayoutEffect(() => {
    if (isCollapsed || !ownsWebviews || (dockMode !== "right" && dockMode !== "left")) return;
    const workbench = panelRef.current?.closest<HTMLElement>(".workspace__workbench, .workspace");
    if (!workbench) return;
    const measure = (): void => {
      const available = workbench.getBoundingClientRect().width;
      if (available > 0) setWorkbenchWidth(available);
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(workbench);
    return () => observer.disconnect();
  }, [isCollapsed, ownsWebviews, dockMode]);

  useLayoutEffect(() => {
    if (isCollapsed || !visible || resizing) return;
    panelRef.current?.querySelector(".right-surface-tab--active")
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [activeTab?.id, isCollapsed, visible, width, maximized, dockMode, resizing]);

  const activePoppedOut = Boolean(activeTab && poppedOutIds[activeTab.id]);
  const isFloating = dockMode === "floating";
  const menuTab = dockMenuPos && tabs.find(tab => tab.id === dockMenuPos.tabId);
  const menuPoppedOut = menuTab?.kind === "code" ? codePoppedOut : Boolean(menuTab && poppedOutIds[menuTab.id]);
  const markdownMenu = menuTab?.kind === "markdown" && !!menuTab.filePath && !!menuTab.fileHostId;
  const menuReturns = menuPoppedOut || (!markdownMenu && menuTab?.kind !== "code" && isFloating);
  const popoutLabel = dockingEnabled && !markdownMenu
    ? (menuReturns ? t.dock : menuTab?.kind === "code" ? t.dockStandaloneWindow : t.popout)
    : (menuReturns ? t.returnToSidebar : t.openInWindow);
  const isHorizontalDock = dockMode === "top" || dockMode === "bottom";
  const collapsedEdge: SurfaceDockEdge = isFloating ? "right" : dockMode;
  const effectiveSnapEdge: SurfaceDockEdge | null =
    (draggingDock ? snapEdge : null) ?? externalSnapEdge;
  const visibleSnapEdge: SurfaceDockEdge | null = isCollapsed ? externalSnapEdge : effectiveSnapEdge;

  useEffect(() => {
    if (!keepCodeMounted) {
      flushCodeDirtyRef.current = null;
    }
  }, [keepCodeMounted]);

  const snapLabel = (edge: SurfaceDockEdge): string => {
    switch (edge) {
      case "top":
        return t.snapTop;
      case "bottom":
        return t.snapBottom;
      case "left":
        return t.snapLeft;
      case "right":
        return t.snapRight;
    }
  };

  const panelStyle: React.CSSProperties | undefined = maximized
    ? undefined
    : isFloating
      ? {
          left: `${floatRect.x}px`,
          top: `${floatRect.y}px`,
          width: `${floatRect.width}px`,
          height: `${floatRect.height}px`,
        }
      : isHorizontalDock
        ? { height: `${height}px` }
        : { width: `${width}px` };

  const dockOptions: Array<{ mode: SurfaceDockMode; label: string }> = [
    { mode: "right", label: t.dockRight },
    { mode: "left", label: t.dockLeft },
    { mode: "top", label: t.dockTop },
    { mode: "bottom", label: t.dockBottom },
    { mode: "floating", label: t.dockFloating },
  ];

  return (
    <>
      {visible && dockingEnabled && visibleSnapEdge ? createPortal(
        <div
          className={`right-surface-dropzone right-surface-dropzone--${visibleSnapEdge}`}
          aria-hidden="true"
        >
          <span className="right-surface-dropzone__pill">{snapLabel(visibleSnapEdge)}</span>
        </div>, document.body
      ) : null}

      {dockingEnabled && isCollapsed && codePoppedOut ? (
          <button
            type="button"
            className={`right-surface-edge-handle right-surface-edge-handle--${collapsedEdge} right-surface-edge-handle--popped`}
            title={t.codePoppedOutHandle}
            data-tooltip={language === "zh-CN" ? "停靠回主窗口" : "Dock to main window"}
            aria-label={t.codePoppedOutHandle}
            onClick={dockCodePopout}
          >
            <span className="right-surface-edge-handle__dot" aria-hidden="true" />
            <DockBackIcon />
          </button>
      ) : null}

      {visible && !isCollapsed && draggingDock && dragPopoutReady && (dockingEnabled && !dragFilename ? (
        <div className="right-surface-popout-hint" aria-hidden="true">
          <span className="right-surface-dropzone__pill">{t.releaseToPopout}</span>
        </div>
      ) : createPortal(
        <div ref={popoutHintRef} className="right-surface-detach-hint" aria-hidden="true">
          <PopoutIcon /> {dragFilename && <strong>{dragFilename}</strong>} {t.releaseToOpen}
        </div>, document.body
      ))}

      {!isCollapsed && !maximized && !isFloating ? (
        <div
          className={`right-surface-resizer ${
            isHorizontalDock ? "right-surface-resizer--horizontal" : "right-surface-resizer--vertical"
          }${resizing ? " right-surface-resizer--dragging" : ""}`}
          role="separator"
          aria-orientation={isHorizontalDock ? "horizontal" : "vertical"}
          aria-label={t.resizePanel}
          aria-valuemin={isHorizontalDock ? 220 : minWidth}
          aria-valuemax={
            isHorizontalDock
              ? Math.max(280, typeof window !== "undefined" ? window.innerHeight - 160 : 720)
              : maxWidth
          }
          aria-valuenow={isHorizontalDock ? height : width}
          onPointerDown={(event) => startResize(event)}
          {...resizeHandlers}
        />
      ) : null}

      {!isCollapsed || keepCodeMounted ? (
      <aside
        ref={panelRef}
        className={`right-surface-panel right-surface-panel--dock-${dockMode}${
          dockingEnabled && !dragFilename && draggingDock ? " right-surface-panel--dragging" : ""
        }${maximized ? " right-surface-panel--maximized" : ""}`}
        style={isCollapsed ? { display: "none" } : panelStyle}
        hidden={isCollapsed}
        aria-hidden={isCollapsed || undefined}
        aria-label="Surface Workbench Panel"
      >
        {!isCollapsed ? (
        <div
          className={`right-surface-tabbar${dockingEnabled ? "" : " right-surface-tabbar--fixed"}`}
          onPointerDown={handleTabbarPointerDown}
          onContextMenu={(event) => {
            event.preventDefault();
            const tabId = (event.target as Element).closest<HTMLElement>(".right-surface-tab")?.dataset.tabId;
            const tab = tabId ? tabs.find(item => item.id === tabId) : activeTab;
            if (!tab || (!dockingEnabled && tab.kind !== "code" && !(tab.kind === "markdown" && tab.filePath && tab.fileHostId))) {
              setDockMenuPos(null);
              return;
            }
            const maxX = Math.max(8, window.innerWidth - 200);
            const maxY = Math.max(8, window.innerHeight - (dockingEnabled ? 240 : 48));
            setDockMenuPos({
              tabId: tab.id,
              x: Math.min(Math.max(8, event.clientX), maxX),
              y: Math.min(Math.max(8, event.clientY), maxY),
            });
          }}
        >
          {activeTab?.kind !== "launcher" ? (
            <button
              type="button"
              className="right-surface-icon-btn"
              title={t.openSurface}
              data-tooltip={language === "zh-CN" ? "新建标签页" : "New tab"}
              aria-label={t.openSurface}
              onClick={() => openOrFocusSurface("launcher")}
            >
              <PlusIcon />
            </button>
          ) : null}

          <div className="right-surface-tabs" role="tablist">
            {tabs.map((tab) => (
              <div
                key={tab.id}
                data-tab-id={tab.id}
                data-tab-kind={tab.kind}
                data-markdown-file={tab.kind === "markdown" && tab.filePath && tab.fileHostId ? tab.title : undefined}
                className={`right-surface-tab${tab.id === activeTab?.id ? " right-surface-tab--active" : ""}`}
                role="tab"
                title={tab.kind === "launcher" ? t.launcher : tab.displayUrl ?? tab.filePath ?? tab.title}
                aria-selected={tab.id === activeTab?.id}
                onClick={() => {
                  if (suppressTabClickRef.current) {
                    suppressTabClickRef.current = false;
                    return;
                  }
                  if (tab.kind === "code" && codePoppedOut) openCodePopout();
                  else if (tab.kind === "markdown" && tab.filePath && tab.fileHostId && !tab.restore &&
                    markdownWindows.has(markdownKey(tab.fileHostId, tab.filePath))) {
                    openOrFocusSurface("markdown", { hostId: tab.fileHostId, filePath: tab.filePath });
                  } else setActiveTabId(tab.id);
                }}
              >
                <SurfaceIcon kind={tab.kind} />
                <span className="right-surface-tab__label" title={tab.kind === "launcher" ? t.launcher : tab.displayUrl ?? tab.filePath ?? tab.title}>
                  {tab.kind === "launcher" ? t.launcher : tab.title}
                </span>
                {tab.kind !== "launcher" || tabs.length > 1 ? (
                  <button
                    type="button"
                    className="right-surface-tab__close"
                    aria-label={language === "zh-CN" ? "关闭" : "Close"}
                    title={t.closeTab}
                    onClick={(event) => {
                      event.stopPropagation();
                      closeTab(tab);
                    }}
                  >
                    ×
                  </button>
                ) : null}
              </div>
            ))}
          </div>

        <div className="right-surface-actions">
          <button
            type="button"
            className={`right-surface-icon-btn${maximized ? " right-surface-icon-btn--active" : ""}`}
            title={maximized ? t.restore : t.maximize}
            aria-label={maximized ? t.restore : t.maximize}
            aria-pressed={maximized}
            onClick={() => setMaximized((prev) => !prev)}
          >
            {maximized ? <CornersRestoreIcon size={16} /> : <CornersExpandIcon size={16} />}
          </button>

          <button
            type="button"
            className="right-surface-icon-btn right-surface-icon-btn--panel-on"
            title={t.collapsePanel}
            data-tooltip={language === "zh-CN" ? "收起工作台" : "Collapse workbench"}
            aria-label={language === "zh-CN" ? "右侧 Surface 工作台" : "Right Surface Workbench"}
            aria-pressed={true}
            onClick={() => {
              setMaximized(false);
              setDockMenuPos(null);
              onOpenChange(false);
            }}
          >
            <PanelRightFilledIcon size={16} />
          </button>
        </div>
      </div>
        ) : null}

      {visible && !isCollapsed && dockMenuPos && menuTab ? createPortal(
        <div
          ref={dockMenuRef}
          className="right-surface-dock-menu right-surface-dock-menu--context"
          role="menu"
          aria-label={dockingEnabled ? t.dockPosition : markdownMenu ? menuTab.title : t.code}
          style={{ left: `${dockMenuPos.x}px`, top: `${dockMenuPos.y}px` }}
        >
          {dockingEnabled && dockOptions.slice(0, 4).map((opt) => (
            <button
              key={opt.mode}
              type="button"
              role="menuitemradio"
              aria-checked={dockMode === opt.mode}
              className={`right-surface-dock-menu__item${dockMode === opt.mode ? " right-surface-dock-menu__item--active" : ""}`}
              onClick={() => {
                setDockMenuPos(null);
                commitDockMode(opt.mode);
              }}
            >
              <DockLayoutIcon mode={opt.mode} />
              <span className="right-surface-dock-menu__label">{opt.label}</span>
              {dockMode === opt.mode ? <span className="right-surface-dock-menu__check" aria-hidden="true">✓</span> : null}
            </button>
          ))}
          {dockingEnabled && <div className="right-surface-dock-menu__divider" role="separator" />}
          <button
            type="button"
            role="menuitem"
            className={`right-surface-dock-menu__item${dockingEnabled && menuReturns ? " right-surface-dock-menu__item--active" : ""}`}
            title={popoutLabel}
            onClick={() => {
              setDockMenuPos(null);
              if (markdownMenu) {
                openMarkdownRef.current(menuTab.id);
              } else if (menuTab.kind === "code") {
                if (codePoppedOut) dockCodePopout();
                else openCodePopout();
              } else if (menuPoppedOut) {
                void window.moshi.invoke(ch.webDock, { id: menuTab.id });
              } else {
                commitDockMode(isFloating ? lastDockedMode : "floating");
              }
            }}
          >
            {menuReturns ? <DockBackIcon /> : <PopoutIcon />}
            <span className="right-surface-dock-menu__label">{popoutLabel}</span>
            {dockingEnabled && menuReturns ? <span className="right-surface-dock-menu__check" aria-hidden="true">✓</span> : null}
          </button>
        </div>,
        document.body,
      ) : null}

      <div className="right-surface-stage">
        {transferFailed && activeTab?.kind === "code" && (
          <div role="alert">{language === "zh-CN" ? "无法弹出编辑器，更改仍在此窗口。" : "Could not open the editor window. Your edits are still here."}</div>
        )}
        {keepCodeMounted ? (
          <div
            className="right-surface-monaco-host"
            hidden={isCollapsed || activeTab?.kind !== "code"}
            inert={openingPopout || !!dockTransfer}
          >
            <LazyCodeSurface
              transfer={dockTransfer}
              transferring={!!dockTransfer}
              onTransferResult={receipt => { void window.moshi.invoke(ch.codePopoutReady, receipt).catch(() => undefined); }}
              active={visible && !isCollapsed && !openingPopout && activeTab?.kind === "code"}
              hostId={hostId}
              hostName={hostName}
              targetSessionName={targetSessionName}
              workspacePath={workspacePath}
              language={language}
              colorScheme={colorScheme}
              openTarget={codeOpenTarget}
              gitState={gitState}
              onRefreshGit={onRefreshGit}
              onReadRemoteDirectory={onReadRemoteDirectory}
              onSendToSession={onSendToSession}
              onOpenInVSCode={onOpenInVSCode}
              onOpenSettings={onOpenSettingsPage}
              onOpenGlobalSearch={(q?: string) => {
                if (q) setSearchQuery(q);
                openOrFocusSurface("search");
              }}
              onRegisterFlushDirty={handleRegisterFlushCodeDirty}
            />
          </div>
        ) : null}

        {tabs.map(tab => {
          if (tab.kind !== "markdown" || !tab.filePath || !tab.fileHostId) return null;
          const active = visible && !isCollapsed && activeTab?.id === tab.id;
          const restore = tab.restore;
          return <MarkdownTransferBoundary key={tab.id} onFailure={() => { if (restore) receipt(restore, false); }}
            fallback={active ? <div className="right-surface-placeholder" role="alert">
              {language === "en" ? "Could not load the document." : "文档加载失败。"}
            </div> : null}>
            <Suspense fallback={active ? <div className="right-surface-placeholder" aria-busy="true"><div className="right-surface-spinner" /></div> : null}>
            <LazyMarkdownDocument hostId={tab.fileHostId} filePath={tab.filePath} workspaceRoot={tab.workspaceRoot}
              language={language} colorScheme={colorScheme} active={active} targetLine={tab.targetLine} targetNonce={tab.targetNonce}
              targetHeading={tab.targetHeading} onOpenExternal={onOpenInExternalBrowser}
              onOpenDocument={target => openOrFocusSurface("markdown", { ...target, hostId: tab.fileHostId })}
              transferring={movingIds.includes(tab.id) || !!restore}
              initialTransfer={restore ? fromWindowTransfer(restore.transfer) : undefined}
              onRequestPopout={snapshot => openMarkdownRef.current(tab.id, undefined, snapshot)}
              onRegisterFlushState={flush => {
                if (!flush) { markdownFlushes.current.delete(tab.id); return; }
                markdownFlushes.current.set(tab.id, flush);
                if (restore) queueMicrotask(() => {
                  if (markdownFlushes.current.get(tab.id) === flush) receipt(restore, true);
                });
              }}
              onDirtyChange={dirty => {
                const ids = dirtyDocuments.get(scopeKey) ?? new Set<string>();
                if (dirty) ids.add(tab.id);
                else ids.delete(tab.id);
                if (ids.size) dirtyDocuments.set(scopeKey, ids);
                else dirtyDocuments.delete(scopeKey);
              }} />
            </Suspense>
          </MarkdownTransferBoundary>;
        })}
        {isCollapsed ? null : activeTab?.kind === "launcher" ? (
          <div className="right-surface-launcher">
            <div className="right-surface-launcher__box">
              <div className="right-surface-launcher__title">{t.openSurface}</div>
              <button type="button" className="right-surface-launcher__row" onClick={() => openOrFocusSurface("code")}>
                <SurfaceIcon kind="code" />
                <span className="right-surface-launcher__name">{t.code}</span>
                <span className="right-surface-launcher__hint">{t.codeHint}</span>
                <span className="right-surface-kbd">C</span>
              </button>
              <button type="button" className="right-surface-launcher__row" onClick={() => openOrFocusSurface("browser")}>
                <SurfaceIcon kind="browser" />
                <span className="right-surface-launcher__name">{t.browser}</span>
                <span className="right-surface-launcher__hint">{t.browserHint}</span>
                <span className="right-surface-kbd">B</span>
              </button>
              <button type="button" className="right-surface-launcher__row" onClick={() => openOrFocusSurface("files")}>
                <SurfaceIcon kind="files" />
                <span className="right-surface-launcher__name">{t.files}</span>
                <span className="right-surface-launcher__hint">{t.filesHint}</span>
                <span className="right-surface-kbd">F</span>
              </button>
              <button type="button" className="right-surface-launcher__row" onClick={() => openOrFocusSurface("markdown")}>
                <SurfaceIcon kind="markdown" />
                <span className="right-surface-launcher__name">{t.markdown}</span>
                <span className="right-surface-launcher__hint">{t.markdownHint}</span>
                <span className="right-surface-kbd">M</span>
              </button>
              <button type="button" className="right-surface-launcher__row" onClick={() => openOrFocusSurface("search")}>
                <SurfaceIcon kind="search" />
                <span className="right-surface-launcher__name">{t.search}</span>
                <span className="right-surface-launcher__hint">{t.searchHint}</span>
                <span className="right-surface-kbd">G</span>
              </button>
              <button type="button" className="right-surface-launcher__row" onClick={() => openOrFocusSurface("devices")}>
                <SurfaceIcon kind="devices" />
                <span className="right-surface-launcher__name">{t.devices}</span>
                <span className="right-surface-launcher__hint">{t.devicesHint}</span>
                <span className="right-surface-kbd">D</span>
              </button>
            </div>
          </div>
        ) : activeTab?.kind === "browser" ? (
          <SurfaceBrowserTab
            tabId={activeTab.id}
            displayUrl={activeTab.displayUrl}
            targetUrl={activeTab.targetUrl}
            tunneled={activeTab.tunneled}
            hostName={hostName}
            fileHostId={activeTab.fileHostId}
            filePath={activeTab.filePath}
            isHtmlPreview={activeTabIsHtmlPreview}
            profileId={activeTab.profileId ?? DEFAULT_BROWSER_PROFILE_ID}
            onProfileChange={(nextProfileId) => {
              setTabs((prev) =>
                prev.map((tab) => (tab.id === activeTab.id ? { ...tab, profileId: nextProfileId } : tab)),
              );
            }}
            addressDraft={addressDraft}
            onAddressDraftChange={setAddressDraft}
            onNavigate={(url, context) => navigateBrowserTab(activeTab.id, url, context)}
            webState={webStates[activeTab.id]}
            poppedOut={activePoppedOut}
            browserError={browserError}
            draggingDock={draggingDock}
            resizing={resizing}
            language={language}
            diagnosticsSummary={diagnosticsByTab[activeTab.id]}
            pickedCapture={pickedCapturesByTab[activeTab.id] ?? null}
            onClearPickedCapture={() =>
              setPickedCapturesByTab((prev) => ({ ...prev, [activeTab.id]: null }))
            }
            signInOffer={signInOffersByTab[activeTab.id] ?? null}
            onDismissSignInOffer={(offerId) =>
              setSignInOffersByTab((prev) =>
                prev[activeTab.id]?.offerId === offerId ? { ...prev, [activeTab.id]: null } : prev,
              )
            }
            onOpenInExternalBrowser={onOpenInExternalBrowser}
            onSendToAgent={
              onSendBrowserContext ??
              (onSendToSession ? (payload) => onSendToSession(payload.prompt) : undefined)
            }
          />
        ) : activeTab?.kind === "files" ? (
          <div className="right-surface-files-wrap">
            <RemoteExplorer
              key={hostId ?? "local"}
              state={explorerState}
              initialPath={workspacePath}
              isLocalHost={isLocalHost}
              language={language}
              onNavigate={onBrowseDirectory}
              onReadDirectory={onReadRemoteDirectory}
              onRefresh={onRefreshExplorer}
              onOpenFile={(entry) => {
                if (isMarkdownPath(entry.path)) {
                  openOrFocusSurface("markdown", { filePath: entry.path });
                } else {
                  openOrFocusSurface("code", { filePath: entry.path });
                }
              }}
              onUploadFiles={onUploadRemoteFiles}
              onUploadEntries={onUploadRemoteEntries}
              onDownloadFile={onDownloadRemoteFile}
              onDeleteEntry={onDeleteRemoteEntry}
              onPrepareFileDrag={onPrepareRemoteFileDrag}
              onStartFileDrag={onStartRemoteFileDrag}
            />
          </div>
        ) : activeTab?.kind === "markdown" && !activeTab.filePath ? (
          <div className="right-surface-placeholder"><p>{t.noMarkdown}</p></div>
        ) : activeTab?.kind === "devices" ? (
          <Suspense
            fallback={
              <div className="right-surface-placeholder" aria-busy="true">
                <div className="right-surface-spinner" />
              </div>
            }
          >
            <LazyDevicePanel language={language} deviceClient={deviceClient} />
          </Suspense>
        ) : activeTab?.kind === "search" ? (
          <div className="right-surface-search">
            <div className="right-surface-search__inner">
              <form
                className="right-surface-search__card"
                onSubmit={(event) => {
                  event.preventDefault();
                  void runSearch();
                }}
              >
                <div className="right-surface-search__row">
                  <input
                    className="right-surface-search__input"
                    placeholder={t.searchPlaceholder}
                    value={searchQuery}
                    onChange={(event) => setSearchQuery(event.target.value)}
                    autoFocus
                  />
                  <button
                    type="button"
                    className={`right-surface-btn${searchCase ? " right-surface-btn--primary" : ""}`}
                    onClick={() => setSearchCase((prev) => !prev)}
                    title={t.matchCase}
                    aria-label={t.matchCase}
                    aria-pressed={searchCase}
                  >
                    Aa
                  </button>
                  <button
                    type="button"
                    className={`right-surface-btn${searchRegex ? " right-surface-btn--primary" : ""}`}
                    onClick={() => setSearchRegex((prev) => !prev)}
                    title={t.regex}
                    aria-label={t.regex}
                    aria-pressed={searchRegex}
                  >
                    .*
                  </button>
                  <button type="submit" className="right-surface-btn right-surface-btn--primary" disabled={searchLoading}>
                    {searchLoading ? t.searching : "Search"}
                  </button>
                </div>

                <div className="right-surface-search__row">
                  <span className="right-surface-search__dir-label">
                    <SurfaceIcon kind="files" />
                    <span>{t.searchDir}</span>
                  </span>
                  <input
                    className="right-surface-search__dir-input"
                    value={searchDir}
                    placeholder={t.searchDirPlaceholder}
                    onChange={(event) => {
                      const next = event.target.value;
                      setSearchDir(next);
                      setSearchDirCustom(next.trim() !== (workspacePath ?? "").trim());
                    }}
                  />
                  {isLocalHost ? (
                    <button
                      type="button"
                      className="right-surface-btn"
                      onClick={() => {
                        const defaultPath = searchDir.trim() || workspacePath;
                        void window.moshi
                          .invoke<string | null>(
                            ipcChannels.localDirectoryPick,
                            defaultPath ? { defaultPath } : undefined,
                          )
                          .then((picked) => {
                            if (picked) {
                              setSearchDir(picked);
                              setSearchDirCustom(picked.trim() !== (workspacePath ?? "").trim());
                            }
                          })
                          .catch(() => undefined);
                      }}
                    >
                      {t.browseDir}
                    </button>
                  ) : null}
                  {searchDirCustom && workspacePath ? (
                    <button
                      type="button"
                      className="right-surface-btn"
                      onClick={() => {
                        setSearchDir(workspacePath);
                        setSearchDirCustom(false);
                      }}
                    >
                      {t.resetDir}
                    </button>
                  ) : null}
                </div>
              </form>

              {searchResult ? (
                <div className="right-surface-search__meta">
                  <span className="right-surface-pill">{searchResult.engine} · {searchResult.durationMs}ms</span>
                  <span>{searchResult.totalMatches} matches in {searchResult.groups.length} files</span>
                </div>
              ) : null}

              {searchError ? <div className="right-surface-search__error">{searchError}</div> : null}

              <div className="right-surface-search__results">
                {searchResult?.groups.map((group) => (
                  <div className="right-surface-search__group" key={group.path}>
                    <div className="right-surface-search__group-head">
                      <span>{group.relativePath}</span>
                      <span>{group.matches.length}</span>
                    </div>
                    {group.matches.map((hit, idx) => (
                      <button
                        type="button"
                        key={`${hit.line}:${idx}`}
                        className="right-surface-search__hit"
                        onClick={() => {
                          if (isMarkdownPath(group.path)) {
                            openOrFocusSurface("markdown", { filePath: group.path, line: hit.line });
                          } else {
                            openOrFocusSurface("code", { filePath: group.path, line: hit.line });
                          }
                        }}
                      >
                        <span style={{ width: 32, flexShrink: 0, color: "var(--mac-tertiary)" }}>:{hit.line}</span>
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{hit.text}</span>
                      </button>
                    ))}
                  </div>
                ))}
                {searchResult && searchResult.groups.length === 0 ? (
                  <div className="right-surface-placeholder"><p>{t.noMatches}</p></div>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}
      </div>

        {!isCollapsed && isFloating && !maximized ? (
          <>
            <div
              className="right-surface-float-resize right-surface-float-resize--right"
              aria-hidden="true"
              onPointerDown={(event) => startResize(event, "right")}
              {...resizeHandlers}
            />
            <div
              className="right-surface-float-resize right-surface-float-resize--bottom"
              aria-hidden="true"
              onPointerDown={(event) => startResize(event, "bottom")}
              {...resizeHandlers}
            />
            <div
              className="right-surface-float-resize right-surface-float-resize--corner"
              aria-hidden="true"
              onPointerDown={(event) => startResize(event, "corner")}
              {...resizeHandlers}
            />
          </>
        ) : null}
      </aside>
      ) : null}
    </>
  );
}

function shortUrlTitle(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.host + (parsed.pathname && parsed.pathname !== "/" ? parsed.pathname : "");
  } catch {
    return rawUrl.slice(0, 32);
  }
}

function SurfaceIcon({ kind }: { kind: WorkbenchSurfaceKind }): React.JSX.Element {
  switch (kind) {
    case "browser":
      return <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" /><path d="M3 12h18" /><path d="M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" /></svg>;
    case "code":
      return <svg viewBox="0 0 24 24"><polyline points="16 18 22 12 16 6" /><polyline points="8 6 2 12 8 18" /></svg>;
    case "files":
      return <svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></svg>;
    case "markdown":
      return <svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /><line x1="8" y1="13" x2="16" y2="13" /><line x1="8" y1="17" x2="13" y2="17" /></svg>;
    case "search":
      return <svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>;
    case "devices":
      return <svg viewBox="0 0 24 24"><rect x="6" y="2" width="12" height="20" rx="2.5" /><line x1="12" y1="18" x2="12.01" y2="18" /></svg>;
    default:
      return <svg viewBox="0 0 24 24" aria-hidden="true">{[3, 13].flatMap(x => [3, 13].map(y => <rect key={`${x}-${y}`} x={x} y={y} width="8" height="8" rx="2" />))}</svg>;
  }
}

function PlusIcon(): React.JSX.Element {
  return <svg viewBox="0 0 24 24"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>;
}

function PopoutIcon(): React.JSX.Element {
  return <svg viewBox="0 0 24 24"><path d="M15 3h6v6" /><path d="M10 14 21 3" /><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" /></svg>;
}

function DockLayoutIcon({ mode }: { mode: SurfaceDockMode }): React.JSX.Element {
  switch (mode) {
    case "left":
      return (
        <svg viewBox="0 0 24 24">
          <rect x="3" y="4" width="18" height="16" rx="2.5" />
          <line x1="9.5" y1="4" x2="9.5" y2="20" />
          <rect x="4.7" y="5.7" width="3.2" height="12.6" rx="0.8" fill="currentColor" stroke="none" opacity="0.35" />
        </svg>
      );
    case "top":
      return (
        <svg viewBox="0 0 24 24">
          <rect x="3" y="4" width="18" height="16" rx="2.5" />
          <line x1="3" y1="10" x2="21" y2="10" />
          <rect x="4.7" y="5.6" width="14.6" height="2.8" rx="0.8" fill="currentColor" stroke="none" opacity="0.35" />
        </svg>
      );
    case "bottom":
      return (
        <svg viewBox="0 0 24 24">
          <rect x="3" y="4" width="18" height="16" rx="2.5" />
          <line x1="3" y1="14" x2="21" y2="14" />
          <rect x="4.7" y="15.6" width="14.6" height="2.8" rx="0.8" fill="currentColor" stroke="none" opacity="0.35" />
        </svg>
      );
    case "floating":
      return (
        <svg viewBox="0 0 24 24">
          <rect x="3" y="4" width="18" height="16" rx="2.5" opacity="0.45" />
          <rect x="8.5" y="7.5" width="10" height="9" rx="1.8" />
        </svg>
      );
    case "right":
    default:
      return (
        <svg viewBox="0 0 24 24">
          <rect x="3" y="4" width="18" height="16" rx="2.5" />
          <line x1="14.5" y1="4" x2="14.5" y2="20" />
          <rect x="16.1" y="5.7" width="3.2" height="12.6" rx="0.8" fill="currentColor" stroke="none" opacity="0.35" />
        </svg>
      );
  }
}

function DockBackIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24">
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <line x1="14.5" y1="4" x2="14.5" y2="20" />
      <polyline points="9.5 9 12.5 12 9.5 15" />
      <line x1="6.5" y1="12" x2="12.5" y2="12" />
    </svg>
  );
}
