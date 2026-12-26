import { FLOATING_LOCAL_HOST_ID } from "../../../../shared/floating-workspace";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { LazyGfmMarkdown } from "../../components/LazyGfmMarkdown";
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
  type RemoteFileContent,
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
import { LazyCodeSurface } from "./LazyCodeSurface";
import type { MonacoCodeOpenTarget } from "./monaco/types";
import type { DeviceClient } from "./DevicePanel";
import { SurfaceBrowserTab, type BrowserWebRuntimeState } from "./SurfaceBrowserTab";
import { useSurfaceWebviews } from "./use-surface-webviews";
import "./RightSurfacePanel.css";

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
}

export interface RightSurfacePanelProps {
  /** Session/chat identity. Retained instances keep editor, preview and tunnel state together. */
  scopeKey?: string;
  retainedScopeKeys?: readonly string[];
  visible?: boolean;
  open: boolean;
  onOpenChange(open: boolean): void;
  dockMode?: SurfaceDockMode;
  onDockModeChange?(mode: SurfaceDockMode): void;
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
    preview: "渲染预览",
    split: "双栏对照",
    source: "源码",
    toc: "目录",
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
    preview: "Preview",
    split: "Split",
    source: "Source",
    toc: "Outline",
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

function isMarkdownPath(path: string): boolean {
  return /\.(?:md|markdown|mdx)$/iu.test(path);
}

function extractHeadings(markdown: string): Array<{ level: number; text: string }> {
  const headings: Array<{ level: number; text: string }> = [];
  for (const line of markdown.split("\n")) {
    const match = /^(#{1,3})\s+(.+?)\s*#*$/u.exec(line.trim());
    if (match) headings.push({ level: match[1].length, text: match[2] });
  }
  return headings;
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
      if (event.type === "code-popout-changed") {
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
  }, []);

  const scopes = useRef(new Map<string, RightSurfacePanelProps>());
  // Move active scope to MRU position and enforce a bounded LRU cache so visiting dozens of
  // sessions does not keep dozens of live Monaco editors mounted in hidden DOM subtrees.
  scopes.current.delete(key);
  scopes.current.set(key, props);
  if (props.retainedScopeKeys) {
    for (const cachedKey of scopes.current.keys()) {
      if (cachedKey !== "unselected" && cachedKey !== key && !props.retainedScopeKeys.includes(cachedKey)) {
        scopes.current.delete(cachedKey);
      }
    }
  }
  const maxRetainedScopes = 4;
  if (scopes.current.size > maxRetainedScopes) {
    for (const cachedKey of [...scopes.current.keys()]) {
      if (scopes.current.size <= maxRetainedScopes) break;
      if (cachedKey === key || cachedKey === codePopoutOwner) continue;
      scopes.current.delete(cachedKey);
    }
  }
  return <>{[...scopes.current].map(([scope, cached]) => {
    const active = scope === key;
    const visible = active && props.visible !== false;
    return <div key={scope} hidden={!active} style={{ display: active ? "contents" : "none" }}>
      <ScopedRightSurfacePanel
        {...cached}
        scopeKey={scope}
        visible={visible}
        ownsWebviews={active}
        codePoppedOut={scope === codePopoutOwner}
        codePopoutOwnerRef={codePopoutOwnerRef}
        externalSnapEdge={visible ? externalSnapEdge : null}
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
  codePoppedOut,
  codePopoutOwnerRef,
  externalSnapEdge,
  subscribeToSurfaceEvents,
  onOpenChange,
  dockMode: dockModeProp,
  onDockModeChange,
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
  codePoppedOut: boolean;
  codePopoutOwnerRef: React.RefObject<string | null>;
  externalSnapEdge: SurfaceSnapEdge | null;
  subscribeToSurfaceEvents(scope: string, listener: (event: SurfaceWorkbenchEvent) => void): () => void;
}): React.JSX.Element {
  const t = copy[language];
  const panelRef = useRef<HTMLElement | null>(null);
  const dockMenuRef = useRef<HTMLDivElement | null>(null);
  const resizeDragRef = useRef<{
    pointerId: number;
    axis: "horizontal" | "vertical";
    edge: SurfaceDockEdge;
    startX: number;
    startY: number;
    startSize: number;
  } | null>(null);
  const floatResizeRef = useRef<{
    pointerId: number;
    handle: "right" | "bottom" | "corner";
    startX: number;
    startY: number;
    startRect: FloatingRect;
  } | null>(null);
  const dockDragCleanupRef = useRef<(() => void) | null>(null);

  const [localDockMode, setLocalDockMode] = useState<SurfaceDockMode>(readSurfaceDockMode);
  const dockMode: SurfaceDockMode = dockModeProp ?? localDockMode;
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
  const [dragPopoutReady, setDragPopoutReady] = useState(false);
  const [snapEdge, setSnapEdge] = useState<SurfaceDockEdge | null>(null);
  const [dockMenuOpen, setDockMenuOpen] = useState(false);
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
    (kind: WorkbenchSurfaceKind, opts?: { hostId?: string; url?: string; filePath?: string; line?: number; folderPath?: string; openSidebarView?: "git" }) => void
  >(() => undefined);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const lastDockedModeRef = useRef<SurfaceDockEdge>(lastDockedMode);
  lastDockedModeRef.current = lastDockedMode;

  const commitDockMode = useCallback((next: SurfaceDockMode): void => {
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
  }, [onDockModeChange]);

  const commitDockModeRef = useRef(commitDockMode);
  commitDockModeRef.current = commitDockMode;

  useEffect(() => {
    if (dockMode !== "floating") {
      setLastDockedMode(dockMode);
    }
  }, [dockMode]);

  useEffect(() => {
    if (!visible || !open) return;
    const onResize = (): void => {
      setFloatRect((prev) => clampFloatRect(prev));
      setHeight((prev) => Math.max(220, Math.min(Math.max(280, window.innerHeight - 160), prev)));
    };
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [open, visible]);

  useEffect(() => {
    if (!dockMenuOpen) return;
    const onPointerDown = (event: PointerEvent): void => {
      if (dockMenuRef.current && !dockMenuRef.current.contains(event.target as Node)) {
        setDockMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setDockMenuOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [dockMenuOpen]);

  useLayoutEffect(() => {
    if (visible && open) return () => dockDragCleanupRef.current?.();
  }, [visible, open, codePoppedOut]);

  const handleTabbarPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || !visibleRef.current) return;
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
    const originRect = panel.getBoundingClientRect();
    const currentFloat = clampFloatRect(floatRectRef.current);
    const floatWidth = originMode === "floating" ? originRect.width : currentFloat.width;
    const floatHeight = originMode === "floating" ? originRect.height : currentFloat.height;
    const grabOffsetX = originMode === "floating"
      ? event.clientX - originRect.left
      : Math.min(Math.max(48, event.clientX - originRect.left), Math.max(48, floatWidth - 150));
    const grabOffsetY = Math.min(28, Math.max(8, event.clientY - originRect.top));

    let active = false;
    let detached = originMode === "floating";
    const prevUserSelect = document.body.style.userSelect;

    const classifyDrop = ({ clientX, clientY }: PointerEvent, distance: number) => {
      if (isCodeTab && (clientX < 0 || clientX > window.innerWidth || clientY < 0 || clientY > window.innerHeight)) {
        return { edge: null, popout: true };
      }
      const workbench = panel.closest<HTMLElement>(".workspace__workbench");
      const edge = workbench ? detectSnapEdge(clientX, clientY, workbench.getBoundingClientRect()) : null;
      return { edge, popout: isCodeTab && originMode !== "floating" && edge === null && distance > 48 };
    };

    const cleanup = (): void => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onCaptureEnd);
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
        setDockMenuOpen(false);
        setMaximized(false);
        setDraggingDock(true);
      }

      if (!isCodeTab && !detached) {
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
      if (dist <= 6 || (!isCodeTab && !detached)) return;
      const { edge, popout } = classifyDrop(upEvent, dist);
      if (popout) {
        openCodePopoutRef.current({ screenX: upEvent.screenX, screenY: upEvent.screenY }, originMode === "floating");
      } else if (edge) {
        commitDockMode(edge);
      }
    };

    const onCaptureEnd = (captureEvent: PointerEvent): void => {
      if (captureEvent.pointerId === pointerId) cleanup();
    };

    dockDragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onCaptureEnd);
    window.addEventListener("blur", cleanup);
    window.addEventListener("lostpointercapture", onCaptureEnd, true);
    try {
      captureEl.setPointerCapture?.(pointerId);
    } catch {
      // Fall back to window listeners.
    }
  }, [commitDockMode, dockMode]);

  const startFloatResize = useCallback((
    handle: "right" | "bottom" | "corner",
    event: React.PointerEvent<HTMLDivElement>,
  ): void => {
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    floatResizeRef.current = {
      pointerId: event.pointerId,
      handle,
      startX: event.clientX,
      startY: event.clientY,
      startRect: { ...floatRectRef.current },
    };
    setResizing(true);
  }, []);

  const moveFloatResize = useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
    const drag = floatResizeRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    const maxW = Math.max(MIN_FLOAT_WIDTH, window.innerWidth - drag.startRect.x - 12);
    const maxH = Math.max(MIN_FLOAT_HEIGHT, window.innerHeight - drag.startRect.y - 12);
    const nextWidth = drag.handle === "bottom"
      ? drag.startRect.width
      : Math.min(maxW, Math.max(MIN_FLOAT_WIDTH, Math.round(drag.startRect.width + dx)));
    const nextHeight = drag.handle === "right"
      ? drag.startRect.height
      : Math.min(maxH, Math.max(MIN_FLOAT_HEIGHT, Math.round(drag.startRect.height + dy)));
    const nextRect: FloatingRect = {
      ...drag.startRect,
      width: nextWidth,
      height: nextHeight,
    };
    floatRectRef.current = nextRect;
    setFloatRect(nextRect);
  }, []);

  const endFloatResize = useCallback((event: React.PointerEvent<HTMLDivElement>): void => {
    const drag = floatResizeRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    floatResizeRef.current = null;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setResizing(false);
  }, []);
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

  // Markdown state
  const [mdMode, setMdMode] = useState<"preview" | "split" | "source">("preview");
  const [mdDocs, setMdDocs] = useState<Record<string, { loading: boolean; error?: string; content?: string }>>({});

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

  const handleRegisterFlushCodeDirty = useCallback((flush: () => Promise<CodeSurfaceTransfer>): void => {
    flushCodeDirtyRef.current = flush;
  }, []);

  const openCodePopout = useCallback((coords?: { screenX: number; screenY: number }, restoreDock = false): void => {
    if (!visibleRef.current || popoutOpeningRef.current) return;
    setDockMenuOpen(false);
    setMaximized(false);
    const payload: CodePopoutPayload = {
      ownerScopeKey: scopeKey,
      dockEdge: dockMode === "floating" ? lastDockedModeRef.current : dockMode,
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
  }, [codePopoutOwnerRef, colorScheme, dockMode, gitLabLogSource, hostId, hostName, language, codeOpenTarget?.line, codeOpenTarget?.path, scopeKey, targetSessionName, width, workspacePath]);
  openCodePopoutRef.current = openCodePopout;

  const dockCodePopout = useCallback((): void => {
    void window.moshi
      ?.invoke(ch.codePopoutDock, { dockEdge: lastDockedModeRef.current })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    return subscribeToSurfaceEvents(scopeKey, (event) => {
      if (event.type === "web-state") {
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
        if (event.dockEdge) {
          commitDockModeRef.current(event.dockEdge);
          openOrFocusSurfaceRef.current("code", {
            filePath: event.activeFilePath,
            line: event.activeLine,
          });
        } else if (event.activeFilePath) {
          setCodeOpenTarget({
            nonce: Date.now() + Math.random(),
            path: event.activeFilePath,
            line: event.activeLine,
            mode: "source",
          });
        }
      }
    });
  }, [hostId, scopeKey, subscribeToSurfaceEvents]);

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

  const loadMarkdownFile = useCallback(async (filePath: string, fileHostId = hostId): Promise<void> => {
    if (!fileHostId || !filePath) return;
    const key = JSON.stringify([fileHostId, filePath]);
    setMdDocs((prev) => ({ ...prev, [key]: { loading: true, content: prev[key]?.content } }));
    try {
      const res = await window.moshi.invoke<RemoteFileContent>(fileHostId === FLOATING_LOCAL_HOST_ID ? ch.localFileRead : ipcChannels.remoteFileRead, {
        hostId: fileHostId,
        path: filePath,
      });
      if (res.kind !== "text") {
        setMdDocs((prev) => ({
          ...prev,
          [key]: { loading: false, error: language === "zh-CN" ? "该文件不是可预览文本。" : "File is not previewable text." },
        }));
        return;
      }
      setMdDocs((prev) => ({ ...prev, [key]: { loading: false, content: res.content ?? "" } }));
    } catch (error) {
      setMdDocs((prev) => ({
        ...prev,
        [key]: { loading: false, error: error instanceof Error ? error.message : String(error) },
      }));
    }
  }, [hostId, language]);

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
    opts?: { hostId?: string; url?: string; filePath?: string; line?: number; folderPath?: string; openSidebarView?: "git" },
  ): void => {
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
      const fileHostId = opts?.hostId ?? hostId;
      if (filePath) {
        const existing = tabs.find((tab) => tab.kind === "markdown" && tab.filePath === filePath && tab.fileHostId === fileHostId);
        if (existing) {
          setActiveTabId(existing.id);
          void loadMarkdownFile(filePath, fileHostId);
          return;
        }
      }
      const id = nextTabId("md");
      const title = filePath ? (filePath.split("/").pop() || "Markdown") : "Markdown";
      setTabs((prev) => [...prev.filter((tab) => tab.kind !== "launcher"), { id, kind: "markdown", title, filePath, fileHostId }]);
      setActiveTabId(id);
      if (filePath) void loadMarkdownFile(filePath, fileHostId);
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
  }, [loadMarkdownFile, navigateBrowserTab, onOpenChange, t.code, t.devices, t.files, t.openSurface, t.search, tabs, hostId, explorerState, onBrowseDirectory, workspacePath]);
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
  }, [intent, openOrFocusSurface]);

  const closeTab = useCallback((tab: SurfaceTabItem): void => {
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
  }, [activeTabId, t.openSurface, releaseTunnel]);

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

  const isCodeCollapsedForPopout = codePoppedOut && activeTab?.kind === "code";

  // Sync native Electron WebContentsView bounds with active DOM slot
  const activeTabIsHtmlPreview = Boolean(activeTab && browserPreviews.current.has(activeTab.id));
  const webviewPaused = resizing || draggingDock || dockMenuOpen;
  const syncRevision = [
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
    webviewPaused ? "paused" : "live",
    maximized ? "max" : "norm",
    open ? "open" : "closed",
  ].join(":");
  useSurfaceWebviews(panelRef, visible && open && !isCodeCollapsedForPopout, syncRevision, webviewPaused, ownsWebviews);

  const hasCodeTab = tabs.some((tab) => tab.kind === "code");
  const keepCodeMounted = (hasCodeTab && !codePoppedOut) || !!dockTransfer;
  const isCollapsed = !open || isCodeCollapsedForPopout;
  useLayoutEffect(() => {
    if (isCollapsed || !ownsWebviews || (dockMode !== "right" && dockMode !== "left")) return;
    const workbench = panelRef.current?.closest<HTMLElement>(".workspace__workbench");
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
    if (isCollapsed || !visible) return;
    panelRef.current?.querySelector(".right-surface-tab--active")
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [activeTab?.id, isCollapsed, visible, width, maximized, dockMode]);

  const activePoppedOut = Boolean(activeTab && poppedOutIds[activeTab.id]);
  const isFloating = dockMode === "floating";
  const popoutLabel = activeTab?.kind === "code"
    ? (codePoppedOut ? t.dock : t.dockStandaloneWindow)
    : (isFloating || activePoppedOut ? t.dock : t.popout);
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
      {visible && visibleSnapEdge ? createPortal(
        <div
          className={`right-surface-dropzone right-surface-dropzone--${visibleSnapEdge}`}
          aria-hidden="true"
        >
          <span className="right-surface-dropzone__pill">{snapLabel(visibleSnapEdge)}</span>
        </div>, document.body
      ) : null}

      {isCollapsed ? (
        isCodeCollapsedForPopout || codePoppedOut ? (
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
        ) : (
          <button
            type="button"
            className={`right-surface-edge-handle right-surface-edge-handle--${collapsedEdge}`}
            title={t.expandPanel}
            data-tooltip={language === "zh-CN" ? "展开工作台" : "Expand workbench"}
            aria-label={t.expandPanel}
            onClick={() => onOpenChange(true)}
          >
            {collapsedEdge === "right" ? (
              <ChevronLeftIcon />
            ) : collapsedEdge === "left" ? (
              <ChevronRightIcon />
            ) : collapsedEdge === "bottom" ? (
              <ChevronUpIcon />
            ) : (
              <ChevronDownIcon />
            )}
          </button>
        )
      ) : null}

      {!isCollapsed && draggingDock && dragPopoutReady ? (
        <div className="right-surface-popout-hint" aria-hidden="true">
          <span className="right-surface-dropzone__pill">{t.releaseToPopout}</span>
        </div>
      ) : null}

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
          onPointerDown={(event) => {
            event.preventDefault();
            event.stopPropagation();
            event.currentTarget.setPointerCapture?.(event.pointerId);
            resizeDragRef.current = {
              pointerId: event.pointerId,
              axis: isHorizontalDock ? "horizontal" : "vertical",
              edge: dockMode,
              startX: event.clientX,
              startY: event.clientY,
              startSize: isHorizontalDock ? height : width,
            };
            setResizing(true);
          }}
          onPointerMove={(event) => {
            const drag = resizeDragRef.current;
            if (!drag || drag.pointerId !== event.pointerId) return;
            if (drag.axis === "horizontal") {
              const delta = drag.edge === "bottom" ? drag.startY - event.clientY : event.clientY - drag.startY;
              const maxHeight = Math.max(280, window.innerHeight - 160);
              setHeight(Math.max(220, Math.min(maxHeight, drag.startSize + delta)));
            } else {
              const delta = drag.edge === "right" ? drag.startX - event.clientX : event.clientX - drag.startX;
              const next = Math.max(minWidth, Math.min(maxWidth, drag.startSize + delta));
              if (next !== width) setDesiredWidth(next);
            }
          }}
          onPointerUp={(event) => {
            const drag = resizeDragRef.current;
            if (!drag || drag.pointerId !== event.pointerId) return;
            resizeDragRef.current = null;
            if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
              event.currentTarget.releasePointerCapture(event.pointerId);
            }
            setResizing(false);
          }}
          onPointerCancel={(event) => {
            const drag = resizeDragRef.current;
            if (!drag || drag.pointerId !== event.pointerId) return;
            resizeDragRef.current = null;
            if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
              event.currentTarget.releasePointerCapture(event.pointerId);
            }
            setResizing(false);
          }}
        />
      ) : null}

      {!isCollapsed || keepCodeMounted ? (
      <aside
        ref={panelRef}
        className={`right-surface-panel right-surface-panel--dock-${dockMode}${
          draggingDock ? " right-surface-panel--dragging" : ""
        }${maximized ? " right-surface-panel--maximized" : ""}`}
        style={isCollapsed ? { display: "none" } : panelStyle}
        hidden={isCollapsed}
        aria-hidden={isCollapsed || undefined}
        aria-label="Surface Workbench Panel"
      >
        {!isCollapsed ? (
        <div
          className="right-surface-tabbar"
          onPointerDown={handleTabbarPointerDown}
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
                data-tab-kind={tab.kind}
                className={`right-surface-tab${tab.id === activeTab?.id ? " right-surface-tab--active" : ""}`}
                role="tab"
                title={tab.kind === "launcher" ? t.launcher : tab.displayUrl ?? tab.filePath ?? tab.title}
                aria-selected={tab.id === activeTab?.id}
                onClick={() => {
                  if (suppressTabClickRef.current) {
                    suppressTabClickRef.current = false;
                    return;
                  }
                  setActiveTabId(tab.id);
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
          <div className="right-surface-dock-wrap" ref={dockMenuRef}>
            <button
              type="button"
              className={`right-surface-icon-btn${dockMenuOpen ? " right-surface-icon-btn--active" : ""}`}
              title={t.dockPosition}
              aria-label={t.dockPosition}
              aria-haspopup="menu"
              aria-expanded={dockMenuOpen}
              onClick={() => setDockMenuOpen((prev) => !prev)}
            >
              <DockLayoutIcon mode={dockMode} />
            </button>

            {dockMenuOpen ? (
              <div className="right-surface-dock-menu" role="menu" aria-label={t.dockPosition}>
                {dockOptions.slice(0, 4).map((opt) => (
                  <button
                    key={opt.mode}
                    type="button"
                    role="menuitemradio"
                    aria-checked={dockMode === opt.mode}
                    className={`right-surface-dock-menu__item${dockMode === opt.mode ? " right-surface-dock-menu__item--active" : ""}`}
                    onClick={() => {
                      setDockMenuOpen(false);
                      commitDockMode(opt.mode);
                    }}
                  >
                    <DockLayoutIcon mode={opt.mode} />
                    <span className="right-surface-dock-menu__label">{opt.label}</span>
                    {dockMode === opt.mode ? <span className="right-surface-dock-menu__check">✓</span> : null}
                  </button>
                ))}
                <div className="right-surface-dock-menu__divider" role="separator" />
                {(() => {
                  const opt = dockOptions[4];
                  const isCodeActive = activeTab?.kind === "code";
                  const itemActive = isCodeActive ? codePoppedOut : dockMode === opt.mode;
                  return (
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={itemActive}
                      className={`right-surface-dock-menu__item${itemActive ? " right-surface-dock-menu__item--active" : ""}`}
                      onClick={() => {
                        setDockMenuOpen(false);
                        if (isCodeActive) {
                          openCodePopout();
                        } else {
                          commitDockMode(opt.mode);
                        }
                      }}
                    >
                      <DockLayoutIcon mode={opt.mode} />
                      <span className="right-surface-dock-menu__label">
                        {isCodeActive ? t.dockStandaloneWindow : opt.label}
                      </span>
                      {itemActive ? <span className="right-surface-dock-menu__check">✓</span> : null}
                    </button>
                  );
                })()}
              </div>
            ) : null}
          </div>

          <button
            type="button"
            className={`right-surface-icon-btn${
              (activeTab?.kind === "code" ? codePoppedOut : isFloating || activePoppedOut)
                ? " right-surface-icon-btn--active"
                : ""
            }`}
            title={popoutLabel}
            aria-label={popoutLabel}
            onClick={() => {
              if (activeTab?.kind === "code") {
                if (codePoppedOut) {
                  dockCodePopout();
                } else {
                  openCodePopout();
                }
                return;
              }
              if (activePoppedOut && activeTab) {
                void window.moshi.invoke(ch.webDock, { id: activeTab.id });
                return;
              }
              if (isFloating) {
                commitDockMode(lastDockedMode);
              } else {
                commitDockMode("floating");
              }
            }}
          >
            {activeTab?.kind !== "code" && isFloating ? <DockBackIcon /> : <PopoutIcon />}
          </button>

          <button
            type="button"
            className={`right-surface-icon-btn${maximized ? " right-surface-icon-btn--active" : ""}`}
            title={maximized ? t.restore : t.maximize}
            aria-label={maximized ? t.restore : t.maximize}
            onClick={() => setMaximized((prev) => !prev)}
          >
            <MaximizeIcon />
          </button>

          <button
            type="button"
            className="right-surface-icon-btn"
            title={t.collapsePanel}
            data-tooltip={language === "zh-CN" ? "收起工作台" : "Collapse workbench"}
            aria-label={t.collapsePanel}
            onClick={() => {
              setMaximized(false);
              setDockMenuOpen(false);
              onOpenChange(false);
            }}
          >
            {dockMode === "left" ? (
              <ChevronLeftIcon />
            ) : dockMode === "bottom" ? (
              <ChevronDownIcon />
            ) : dockMode === "top" ? (
              <ChevronUpIcon />
            ) : (
              <ChevronRightIcon />
            )}
          </button>
        </div>
      </div>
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
        ) : activeTab?.kind === "markdown" ? (
          <MarkdownSurfaceBody
            filePath={activeTab.filePath}
            doc={activeTab.filePath ? mdDocs[JSON.stringify([activeTab.fileHostId, activeTab.filePath])] : undefined}
            mode={mdMode}
            onModeChange={setMdMode}
            onRefresh={() => activeTab.filePath && void loadMarkdownFile(activeTab.filePath, activeTab.fileHostId)}
            t={t}
          />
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
                            openOrFocusSurface("markdown", { filePath: group.path });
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
              onPointerDown={(event) => startFloatResize("right", event)}
              onPointerMove={moveFloatResize}
              onPointerUp={endFloatResize}
              onPointerCancel={endFloatResize}
            />
            <div
              className="right-surface-float-resize right-surface-float-resize--bottom"
              aria-hidden="true"
              onPointerDown={(event) => startFloatResize("bottom", event)}
              onPointerMove={moveFloatResize}
              onPointerUp={endFloatResize}
              onPointerCancel={endFloatResize}
            />
            <div
              className="right-surface-float-resize right-surface-float-resize--corner"
              aria-hidden="true"
              onPointerDown={(event) => startFloatResize("corner", event)}
              onPointerMove={moveFloatResize}
              onPointerUp={endFloatResize}
              onPointerCancel={endFloatResize}
            />
          </>
        ) : null}
      </aside>
      ) : null}
    </>
  );
}

function MarkdownSurfaceBody({
  filePath,
  doc,
  mode,
  onModeChange,
  onRefresh,
  t,
}: {
  filePath?: string;
  doc?: { loading: boolean; error?: string; content?: string };
  mode: "preview" | "split" | "source";
  onModeChange(mode: "preview" | "split" | "source"): void;
  onRefresh(): void;
  t: (typeof copy)["zh-CN"] | (typeof copy)["en"];
}): React.JSX.Element {
  const content = doc?.content ?? "";
  const headings = useMemo(() => extractHeadings(content), [content]);

  if (!filePath) {
    return (
      <div className="right-surface-placeholder">
        <p>{t.noMarkdown}</p>
      </div>
    );
  }

  return (
    <>
      <div className="right-surface-subbar">
        <div className="right-surface-seg">
          <button type="button" title={t.preview} aria-pressed={mode === "preview"} className={mode === "preview" ? "active" : ""} onClick={() => onModeChange("preview")}>
            {t.preview}
          </button>
          <button type="button" title={t.split} aria-pressed={mode === "split"} className={mode === "split" ? "active" : ""} onClick={() => onModeChange("split")}>
            {t.split}
          </button>
          <button type="button" title={t.source} aria-pressed={mode === "source"} className={mode === "source" ? "active" : ""} onClick={() => onModeChange("source")}>
            {t.source}
          </button>
        </div>
        <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontFamily: "var(--mac-mono)", fontSize: 11.5, color: "var(--mac-tertiary)" }}>
          {filePath}
        </span>
        <button type="button" className="right-surface-btn" title={t.reload} aria-label={t.reload} onClick={onRefresh}>↻</button>
      </div>

      {doc?.loading && !content ? (
        <div className="right-surface-placeholder"><div className="right-surface-spinner" /></div>
      ) : doc?.error ? (
        <div className="right-surface-placeholder"><p>{doc.error}</p></div>
      ) : (
        <div className="right-surface-md">
          {headings.length > 0 && mode !== "source" ? (
            <nav className="right-surface-md__toc" aria-label={t.toc}>
              <div className="right-surface-md__toc-title">{t.toc}</div>
              {headings.map((h, i) => (
                <div
                  key={`${h.text}-${i}`}
                  className="right-surface-md__toc-item"
                  style={{ paddingLeft: `${6 + (h.level - 1) * 10}px` }}
                  title={h.text}
                >
                  {h.text}
                </div>
              ))}
            </nav>
          ) : null}

          {mode === "source" ? (
            <pre className="right-surface-md__source" style={{ flex: 1, borderRight: 0 }}>{content}</pre>
          ) : mode === "split" ? (
            <div className="right-surface-md__split">
              <pre className="right-surface-md__source">{content}</pre>
              <article className="right-surface-md__body workbench-markdown">
                <LazyGfmMarkdown>{content}</LazyGfmMarkdown>
              </article>
            </div>
          ) : (
            <article className="right-surface-md__body workbench-markdown">
              <LazyGfmMarkdown>{content}</LazyGfmMarkdown>
            </article>
          )}
        </div>
      )}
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

function MaximizeIcon(): React.JSX.Element {
  return <svg viewBox="0 0 24 24"><polyline points="15 3 21 3 21 9" /><polyline points="9 21 3 21 3 15" /><line x1="21" y1="3" x2="14" y2="10" /><line x1="3" y1="21" x2="10" y2="14" /></svg>;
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

function ChevronLeftIcon(): React.JSX.Element {
  return <svg viewBox="0 0 24 24"><polyline points="15 18 9 12 15 6" /></svg>;
}

function ChevronRightIcon(): React.JSX.Element {
  return <svg viewBox="0 0 24 24"><polyline points="9 18 15 12 9 6" /></svg>;
}

function ChevronUpIcon(): React.JSX.Element {
  return <svg viewBox="0 0 24 24"><polyline points="18 15 12 9 6 15" /></svg>;
}

function ChevronDownIcon(): React.JSX.Element {
  return <svg viewBox="0 0 24 24"><polyline points="6 9 12 15 18 9" /></svg>;
}
