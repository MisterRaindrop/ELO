import { FLOATING_LOCAL_HOST_ID } from "../../../shared/floating-workspace";
import { surfaceWorkbenchChannels } from "../../../shared/surface-workbench";
import { TerminalLinkGesture, type TerminalHoveredLink } from "./terminal-link-interaction";
import { classifyTerminalOscLinkTarget } from "../../../shared/orca/terminal/links/terminal-osc-link-target";
import { getBuiltinOscLinkProvider, Osc8LinkProvider, registerOsc8LinkProvider } from "./Osc8LinkProvider";
import { snapCellBoundary, terminalCellSize } from "./terminal-cells";
import { terminalSettingsChannels } from "../../../shared/settings/terminal-channels";
import {
  parseOsc52ClipboardWrite,
  resolveTerminalMinimumContrastRatio,
  TERMINAL_DEFAULT_WORD_SEPARATOR,
} from "./terminal-contrast";
import { normalizeTerminalPreferences, type TerminalPreferences } from "./terminal-preferences";
import { createPortal } from "react-dom";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon, type ISearchOptions } from "@xterm/addon-search";
import { Terminal, type ILink, type ILinkProvider, type IMarker } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent } from "react";
import {
  ipcChannels,
  type Language,
  type TerminalChunk,
  type TerminalExitListener,
  type TerminalHistoryPageRequest,
  type TerminalHistoryPageResponse,
} from "../../../shared/contracts";
import {
  AttachmentDropOverlay,
  cleanAttachmentError,
  defaultAttachmentClient,
  getPathForDroppedFile,
  isNativeOsFileDrag,
} from "../attachments";
import type { ColorScheme, TerminalGpuMode, TerminalLigaturesMode } from "../display-settings";
import { canFocusTerminal } from "../focus-scope";
import { agentHistoryPage, agentHistoryText, type AgentHistoryPage } from "./agent-history";
import { ImeInputGuard } from "./ImeInputGuard";
import { attachImeCompositionLayout } from "./ime-composition-layout";
import { attachImeTrace } from "./ime-trace";
import { ScreenHistory } from "./ScreenHistory";
import { AlternateScreenCapture } from "./AlternateScreenCapture";
import { captureScrollIntent, restoreScrollIntent, type ScrollIntent } from "./scroll-intent";
import { LiveRedrawGuard } from "./live-redraw-guard";
import { ReleasedTerminalSelection } from "./released-terminal-selection";
import { isImeComposing } from "../feel/feel-primitives";
import { TERMINAL_RESIZE_DELAY } from "./terminal-keep-alive";
import { TerminalFrameWriter } from "./TerminalFrameWriter";
import { hasTerminalGap, TerminalRecovery, type TerminalDeliveryStatus } from "./terminal-recovery";
import { TerminalResizeController } from "./TerminalResizeController";
import {
  attachSynchronizedOutput,
  holdSnapshotViewport,
  paintTerminalNow,
  resumeTerminalRenderer,
  syncTerminalViewport,
  terminalViewport,
  type SynchronizedOutputGate,
} from "./synchronized-output";
import { attachXtermFontMetrics, notifyXtermFontMetricsChanged } from "./xterm-font-metrics";
import {
  resolveTerminalFontFamily,
  resolveTerminalTheme,
  type TerminalColorOverrides,
  type TerminalCustomTheme,
  type TerminalFontId,
  type TerminalThemeId,
} from "./terminal-appearance";
import { resolveCopiedWebLink, WrappedWebLinkProvider } from "./WrappedWebLinkProvider";
import { applyTerminalSkin, type TerminalSkinAppearance } from "./terminal-skin";
import { modernUnicodeWidths } from "../../../shared/unicode-widths";
import { followTerminalSkinCells } from "./terminal-skin-cells";
import {
  dropGpuRenderer,
  gpuCanvasDevicePixels,
  gpuRendererState,
  hideGpuRenderer,
  markGpuRendererShown,
  refreshGpuFontMetrics,
  repaint,
  showGpuRenderer,
} from "./terminal-gpu";
import { attachInlineImages, attachLigatures, ligaturesEnabled } from "./terminal-addons";
import { TerminalSearch } from "./TerminalSearch";
import {
  resolveContextMenuWebLink,
  TerminalContextMenu,
  type TerminalContextMenuAction,
  type TerminalContextMenuLink,
} from "./TerminalContextMenu";
import { pasteTooLarge, shellEscapePath, terminalPasteData } from "./terminal-paste";
import { FileLinkProvider, type ResolvedFileLink } from "./FileLinkProvider";
import { CommandMarks } from "./command-marks";
import { WheelReportPacer } from "./WheelReportPacer";
import { PageWheelRoute } from "./page-wheel-route";
import { mouseEncodingOf, traceTerminal } from "./terminal-debug";
import "./TerminalView.css";

type Unsubscribe = () => void;

export interface TerminalViewProps {
  connectionId: string | null;
  historySource?: { hostId: string; sessionId: string };
  pasteImageHostId?: string;
  /** True when this terminal connects to a remote host (dropped files upload before inserting paths). */
  isRemoteHost?: boolean;
  /** Target host display name for remote drop overlay & upload tray. */
  hostName?: string;
  /** Called before staging/uploading a clipboard image; returning false blocks the paste. */
  onBeforePasteImage?: () => boolean;
  /** Host whose files the terminal's paths name; with `onOpenFile`, ⌘-click opens them. */
  fileLinkHostId?: string;
  /** Directory relative paths in the terminal start from (a tmux session's pane directory wins). */
  fileLinkCwd?: string;
  fileLinkSessionId?: string;
  onOpenFile?: (link: ResolvedFileLink) => void;
  onOpenWebLink?: (url: string) => void;
  onSplitRight?: () => void;
  onSplitDown?: () => void;
  /** On mount, draw an existing connection. A lost live view must be parked before requesting its mirror. */
  restoreFromMirror?: boolean | "park-first";
  /** Workspace delivery was parked but its xterm grid may have stayed mounted. */
  deliveryParked?: boolean;
  parkedScroll?: React.RefObject<{ connectionId: string; intent: ScrollIntent } | undefined>;
  /** Foreground according to the owner of the subscription, including overlays hiding the tab. */
  recoveryActive?: boolean;
  /** Floating views use a stable daemon reattach callback instead of workspace mirror IPC. */
  onReattach?: () => Promise<void>;
  subscriptionGeneration?: number;
  reconnectPaused?: boolean;
  subscribeData: (listener: (chunk: TerminalChunk) => void, connectionId: string | null) => Unsubscribe;
  subscribeExit?: (listener: TerminalExitListener) => Unsubscribe;
  /**
   * Keys, pastes and reports for the program. `binary`: each character of `data` is one byte to
   * send as is, never UTF-8 encoded (xterm's X10-encoded mouse reports, whose coordinates past
   * column 95 are bytes 0x80-0xFF).
   */
  onInput: (connectionId: string, data: string, options?: { binary?: boolean }) => void;
  onResize: (connectionId: string, columns: number, rows: number) => void;
  onClose?: (connectionId: string) => void;
  onReady?: (columns: number, rows: number) => void;
  onExit?: (connectionId: string) => void;
  onContextReader?: (reader: (() => string) | null) => void;
  /** Whether the program in front takes a bracketed paste; reliable only without tmux in between. */
  onPasteCapability?: (reader: (() => boolean) | null) => void;
  onPageWheelProbe?: () => Promise<boolean>;
  className?: string;
  style?: CSSProperties;
  closeOnUnmount?: boolean;
  scrollback?: number;
  /** Shared with the workbench and floating terminal; absent fields retain current behaviour. */
  terminalSettings?: Partial<TerminalPreferences>;
  active?: boolean;
  /**
   * Whether this view takes the keyboard when it shows, mounts or connects. A split tab shows
   * several views at once; only its focused pane takes it. Becoming true while shown takes it.
   */
  takeFocus?: boolean;
  colorScheme?: ColorScheme;
  terminalTheme?: TerminalThemeId;
  terminalThemeDark?: string;
  terminalThemeLight?: string;
  terminalUseSeparateLightTheme?: boolean;
  terminalCustomThemes?: readonly TerminalCustomTheme[];
  terminalColorOverrides?: TerminalColorOverrides;
  terminalColorOverridesLight?: TerminalColorOverrides;
  terminalFont?: TerminalFontId;
  terminalFontFamily?: string;
  terminalFontSize?: number;
  terminalGpu?: TerminalGpuMode;
  terminalLigatures?: TerminalLigaturesMode;
  terminalInlineImages?: boolean;
  skinAppearance?: TerminalSkinAppearance;
  language?: Language;
}

const mouseTrackingReset = "\x1b[?9l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1006l\x1b[?1015l\x1b[?1016l";
const reconnectInitialDelayMs = 1_200;
const reconnectRetryDelayMs = 5_000;
/** How long a failed image paste stays in the corner. */
export const pasteErrorMs = 6_000;
const selectionEdgeSizePx = 28;
const selectionEdgeScrollIntervalMs = 70;
const doubleClickIntervalMs = 400;
const doubleClickDistancePx = 5;
type PermanentReconnectIssue = "private-key" | "tmux-session" | "private-key-and-tmux";

const reconnectCopy = {
  "zh-CN": {
    paused: "已停止自动重连",
    retry: "手动重试",
    "private-key": "SSH 私钥配置无效，请编辑主机认证后重试。",
    "tmux-session": "远端 tmux 会话已经不存在，请重新选择 tmux 会话。",
    "private-key-and-tmux": "SSH 私钥配置无效，而且远端 tmux 会话已经不存在。请编辑主机认证并重新选择 tmux 会话。",
  },
  en: {
    paused: "Automatic reconnect paused",
    retry: "Retry",
    "private-key": "The SSH private-key configuration is invalid. Edit the host authentication and retry.",
    "tmux-session": "The remote tmux session no longer exists. Choose another tmux session.",
    "private-key-and-tmux":
      "The SSH private-key configuration is invalid and the remote tmux session no longer exists. Edit the host and choose another tmux session.",
  },
} as const;

// The WebGL atlas is shared by all panes in this renderer process.
let gpuPixelRatio = typeof window === "undefined" ? 1 : window.devicePixelRatio;

function renderService(terminal: Terminal) {
  return (
    terminal as Terminal & {
      _core?: {
        _renderService?: {
          dimensions?: { device?: { canvas?: { width: number; height: number } } };
          handleDevicePixelRatioChange?(): void;
          handleResize?(cols: number, rows: number): void;
        };
      };
    }
  )._core?._renderService;
}

// Chromium can deliver device-pixel-content-box at the previous display scale after xterm
// has fitted. WebGL then changes the backing store but keeps the original glyph projection.
// Watch only that canvas's two size attributes, never terminal output or cursor movement.
function watchCanvasScale(terminal: Terminal): () => void {
  const canvas = terminal.element?.querySelector<HTMLCanvasElement>(".xterm-screen > canvas:not([class])");
  if (!canvas) return () => {};
  const check = (): void => {
    if (!canvas.isConnected) return;
    const service = renderService(terminal);
    const expected = service?.dimensions?.device?.canvas;
    if (!expected?.width || !expected.height) return;
    const tolerance = Math.ceil(window.devicePixelRatio);
    if (Math.abs(canvas.width - expected.width) <= tolerance && Math.abs(canvas.height - expected.height) <= tolerance)
      return;
    service?.handleResize?.(terminal.cols, terminal.rows);
    // Ignore synchronous writes from our own correction.
    observer.takeRecords();
  };
  const observer = new MutationObserver(check);
  observer.observe(canvas, { attributes: true, attributeFilter: ["width", "height"] });
  check();
  return () => observer.disconnect();
}

/**
 * xterm 5.5 computes `viewport.scrollBarWidth` only once in Viewport's constructor
 * (`offsetWidth - scrollArea.offsetWidth || 15`). A terminal opened while hidden
 * (`display: none`) permanently gets the 15 px fallback, while one remounted while
 * visible measures the real CSS scrollbar (10 px), shifting FitAddon by a column
 * and sending a spurious SIGWINCH on unpark. Refresh it from live layout before fit.
 */
function syncViewportScrollBarWidth(terminal: Terminal): number | undefined {
  const viewport = (
    terminal as Terminal & {
      _core?: { viewport?: { scrollBarWidth?: number; _viewportElement?: HTMLElement; _scrollArea?: HTMLElement } };
    }
  )._core?.viewport;
  if (!viewport) return undefined;
  const outer = viewport._viewportElement;
  const inner = viewport._scrollArea;
  if (outer && inner) {
    const width = outer.offsetWidth - inner.offsetWidth;
    if (width > 0 && viewport.scrollBarWidth !== width) viewport.scrollBarWidth = width;
  }
  return viewport.scrollBarWidth;
}

function resetTerminalViewport(terminal: Terminal): void {
  // FitAddon skips resize on an unchanged grid. Revalidate the canvas on scale-only changes.
  const service = renderService(terminal);
  service?.handleDevicePixelRatioChange?.();
  if (gpuRendererState(terminal) === "none") {
    terminal.clearTextureAtlas?.();
  } else if (gpuPixelRatio !== window.devicePixelRatio) {
    // Clearing one WebGL terminal invalidates its siblings' glyphs without their models.
    gpuPixelRatio = window.devicePixelRatio;
    refreshGpuFontMetrics();
  } else {
    service?.handleResize?.(terminal.cols, terminal.rows);
  }
}

/** The offset in `content` of `column` on the last line equal to `screenLine`, ignoring trailing spaces. */
export function findHistoryLineOffset(content: string, screenLine: string, column: number): number | undefined {
  const needle = screenLine.trimEnd();
  if (!needle) return undefined;
  let offset = 0;
  let found: number | undefined;
  for (const line of content.split("\n")) {
    if (line.trimEnd() === needle) found = offset + Math.min(column, line.length);
    offset += line.length + 1;
  }
  return found;
}

function screenPagesHeading(language: Language): string {
  return language === "zh-CN"
    ? "── 本次连接显示过的全屏页面 ──"
    : "── Full-screen pages seen during this connection ──";
}

interface HistoryQuery {
  term: string;
  options?: ISearchOptions;
}

interface LayeredSnapshot {
  connectionId: string;
  snapshotId: string;
  cut?: IMarker;
}

function historyMatches(text: string, { term, options }: HistoryQuery): { start: number; end: number; row: number }[] {
  const pattern = options?.regex ? term : term.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const regex = new RegExp(pattern, options?.caseSensitive ? "g" : "gi");
  let offset = 0;
  return text.split("\n").flatMap((line, row) => {
    const matches = Array.from(line.matchAll(regex), (match) => ({
      start: offset + match.index,
      end: offset + match.index + match[0].length,
      row,
    }));
    offset += line.length + 1;
    return matches;
  });
}

/** A held drag that left the live screen and continues in the history panel. */
interface HistoryDrag {
  anchorLine: string;
  anchorColumn: number;
  /** Rows at the edge the pointer reached, nearest the edge first, to place the other end. */
  edgeLines: { text: string; column: number }[];
  clientX: number;
  clientY: number;
  active: boolean;
}

interface ScreenPoint {
  line: number;
  column: number;
}
interface FullScreenSelection {
  anchor: ScreenPoint;
  cursor: ScreenPoint;
  originX: number;
  originY: number;
  pointerX: number;
  pointerY: number;
  dragging: boolean;
  holding: boolean;
  releasedText?: string;
  pageTimer?: number;
  pageDirection: number;
  connectionId: string | null;
}

function openExternalLink(event: MouseEvent, uri: string): void {
  event.preventDefault();
  void window.moshi.invoke(ipcChannels.externalOpen, { url: uri }).catch(() => undefined);
}

function disposeTerminalSafely(terminal: Terminal): void {
  const viewport = terminalViewport(terminal);
  if (viewport) {
    if (viewport._refreshAnimationFrame != null) {
      cancelAnimationFrame(viewport._refreshAnimationFrame);
      viewport._refreshAnimationFrame = null;
    }
    // xterm 5.5 leaves the viewport's constructor timer and reset frame queued.
    // Those callbacks must be inert once disposal clears the renderer.
    viewport.syncScrollArea = () => undefined;
    viewport._innerRefresh = () => undefined;
  }
  terminal.dispose();
}

export function TerminalView({
  connectionId,
  historySource,
  pasteImageHostId,
  isRemoteHost = false,
  hostName,
  onBeforePasteImage,
  restoreFromMirror,
  deliveryParked,
  parkedScroll,
  onReattach,
  subscriptionGeneration,
  fileLinkHostId,
  fileLinkCwd,
  fileLinkSessionId,
  onOpenFile,
  onOpenWebLink,
  onSplitRight,
  onSplitDown,
  reconnectPaused = false,
  subscribeData,
  subscribeExit,
  onInput,
  onResize,
  onClose,
  onReady,
  onExit,
  onContextReader,
  onPasteCapability,
  onPageWheelProbe,
  className,
  style,
  closeOnUnmount = true,
  scrollback: scrollbackOverride,
  terminalSettings,
  active = true,
  recoveryActive = active,
  takeFocus = true,
  colorScheme = "dark",
  terminalTheme = "follow-window",
  terminalThemeDark,
  terminalThemeLight,
  terminalUseSeparateLightTheme,
  terminalCustomThemes,
  terminalColorOverrides,
  terminalColorOverridesLight,
  terminalFont = "system-mono",
  terminalFontFamily,
  terminalFontSize = 13,
  terminalGpu = "auto",
  terminalLigatures = "auto",
  terminalInlineImages = true,
  skinAppearance,
  language = "zh-CN",
}: TerminalViewProps): React.JSX.Element {
  const preferences = normalizeTerminalPreferences(terminalSettings ?? {});
  const preferencesRef = useRef(preferences);
  preferencesRef.current = preferences;
  const [autoOptionIsMeta, setAutoOptionIsMeta] = useState(false);
  const autoOptionRef = useRef(autoOptionIsMeta);
  autoOptionRef.current = autoOptionIsMeta;
  useEffect(() => {
    if (preferences.terminalMacOptionAsAlt !== "auto") return;
    let cancelled = false;
    const probe = (): void => {
      void window.moshi
        ?.invoke(terminalSettingsChannels.optionAuto)
        .then((allowed) => {
          if (!cancelled) setAutoOptionIsMeta(allowed === true);
        })
        .catch(() => {
          if (!cancelled) setAutoOptionIsMeta(false);
        });
    };
    probe();
    window.addEventListener("focus", probe);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", probe);
    };
  }, [preferences.terminalMacOptionAsAlt]);
  const scrollback = scrollbackOverride ?? preferences.terminalScrollback;
  const resolvedTheme = useMemo(() => {
    const theme = applyTerminalSkin(
      resolveTerminalTheme(terminalTheme, colorScheme, {
        darkTheme: terminalThemeDark,
        lightTheme: terminalThemeLight,
        useSeparateLightTheme: terminalUseSeparateLightTheme,
        customThemes: terminalCustomThemes,
        colorOverridesDark: terminalColorOverrides,
        colorOverridesLight: terminalColorOverridesLight,
      }),
      skinAppearance,
    );
    const cursor = theme.cursor;
    return {
      ...theme,
      cursor:
        cursor && preferences.terminalCursorOpacity !== 1 && /^#[0-9a-f]{6}$/i.test(cursor)
          ? `${cursor}${Math.round(preferences.terminalCursorOpacity * 255)
              .toString(16)
              .padStart(2, "0")}`
          : cursor,
    };
  }, [
    terminalTheme,
    terminalThemeDark,
    terminalThemeLight,
    terminalUseSeparateLightTheme,
    terminalCustomThemes,
    terminalColorOverrides,
    terminalColorOverridesLight,
    colorScheme,
    skinAppearance,
    preferences.terminalCursorOpacity,
  ]);
  const resolvedFontFamily = resolveTerminalFontFamily(terminalFont, terminalFontFamily);
  const [showLatest, setShowLatest] = useState(false);
  const [scrollbarActive, setScrollbarActive] = useState(false);
  const [reconnectIssue, setReconnectIssue] = useState<PermanentReconnectIssue>();
  const interruptedConnectionRef = useRef<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyText, setHistoryText] = useState("");
  const [screenPages, setScreenPages] = useState("");
  const [showScreenPages, setShowScreenPages] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [historyHasGap, setHistoryHasGap] = useState(false);
  const [historyDragMode, setHistoryDragMode] = useState(false);
  // The Agent's own record, when the pane runs one: full-screen Agents leave tmux almost no scrollback.
  const [historyAgent, setHistoryAgent] = useState<Extract<AgentHistoryPage, { available: true }> | null>(null);
  const [historyEarlierLoading, setHistoryEarlierLoading] = useState(false);
  const [historyFeedback, setHistoryFeedback] = useState("");
  const [layeredSnapshot, setLayeredSnapshot] = useState<LayeredSnapshot | null>(null);
  const [historyLayered, setHistoryLayered] = useState(false);
  const [historyPage, setHistoryPage] = useState<(TerminalHistoryPageResponse & { connectionId: string }) | null>(null);
  const [liveSearchQuery, setLiveSearchQuery] = useState<HistoryQuery | null>(null);
  const [historyQuery, setHistoryQuery] = useState<HistoryQuery | null>(null);
  const [historyMatchIndex, setHistoryMatchIndex] = useState(-1);
  const matches = useMemo(
    () => (historyQuery ? historyMatches(historyText, historyQuery) : []),
    [historyText, historyQuery],
  );
  const [pasteError, setPasteError] = useState("");
  const [recentImages, setRecentImages] = useState<string[]>([]);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const dragDepthRef = useRef(0);
  const [terminalUploads, setTerminalUploads] = useState<
    Array<{
      jobId: string;
      localPath: string;
      name: string;
      progress: number;
      status: "uploading" | "error";
      error?: string;
    }>
  >([]);
  const cancelledUploadJobsRef = useRef(new Set<string>());
  const uploadJobCounterRef = useRef(0);
  const pasteTextRef = useRef<(text: string) => void>(() => undefined);
  const terminalMountedRef = useRef(true);
  useEffect(() => {
    terminalMountedRef.current = true;
    return () => {
      terminalMountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    const unsub = defaultAttachmentClient.onProgress((event) => {
      if (!terminalMountedRef.current) return;
      setTerminalUploads((current) => {
        let changed = false;
        const next = current.map((item) => {
          if (item.jobId !== event.jobId || item.status !== "uploading") return item;
          changed = true;
          return { ...item, progress: Math.max(0, Math.min(100, Math.round(event.progress))) };
        });
        return changed ? next : current;
      });
    });
    return unsub;
  }, []);
  useEffect(() => {
    if (!active) {
      dragDepthRef.current = 0;
      setIsDraggingFiles(false);
    }
  }, [active]);
  const [hidePointer, setHidePointer] = useState(false);
  const [notice, setNotice] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    selectionText: string;
    hoveredLink?: TerminalContextMenuLink;
    onAction: (action: TerminalContextMenuAction) => void;
  } | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const restoreMarksRef = useRef<((marks: NonNullable<TerminalChunk["snapshotCommandMarks"]>) => void) | null>(null);
  const historyCutRef = useRef<IMarker | undefined>(undefined);
  const resetGenerationRef = useRef(0);
  // A paste notice is about the paste just tried; it goes on its own, as well as on a click.
  useEffect(() => {
    if (!pasteError) return;
    const timer = window.setTimeout(() => setPasteError(""), pasteErrorMs);
    return () => window.clearTimeout(timer);
  }, [pasteError]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 2_500);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const containerRef = useRef<HTMLDivElement>(null);
  // The same slot stays mounted across single, split and expanded layouts.
  const [historySlot, setHistorySlot] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const pane = containerRef.current?.closest(".terminal-workspace");
    setHistorySlot(pane?.querySelector<HTMLElement>("[data-terminal-history-slot]") ?? null);
  }, []);
  const historyTextareaRef = useRef<HTMLTextAreaElement>(null);
  const historyPreRef = useRef<HTMLPreElement>(null);
  const historyPanelRef = useRef<HTMLElement>(null);
  const historyOpenRef = useRef(false);
  const earlierSelectionRef = useRef<{
    start: number;
    end: number;
    direction: HTMLTextAreaElement["selectionDirection"];
    fromBottom: number;
  } | null>(null);
  const historyDragRef = useRef<HistoryDrag | null>(null);
  const historyRequestRef = useRef(0);
  const screenHistoryRef = useRef(new ScreenHistory());
  const historySourceEnabledRef = useRef(!!historySource);
  const terminalRef = useRef<Terminal | null>(null);
  const writerRef = useRef<TerminalFrameWriter | null>(null);
  const recoveryRef = useRef<TerminalRecovery | null>(null);
  const [deliveryStatus, setDeliveryStatus] = useState<TerminalDeliveryStatus>("live");
  const parkedDelivery = useRef<string | null>(null);
  const processExited = useRef(false);
  const composing = useRef(false);
  // Only an existing connection on the first mount needs to hide xterm's empty grid.
  const [restoring, setRestoring] = useState(() => !!restoreFromMirror && !!connectionId);
  const synchronizedOutputRef = useRef<SynchronizedOutputGate | null>(null);
  const liveRedrawGuardRef = useRef<LiveRedrawGuard | null>(null);
  const resizeRef = useRef<TerminalResizeController | null>(null);
  const fitRef = useRef<{ closeOnUnmount: boolean } | null>(null);
  const snapshotTerminalRef = useRef<Terminal | null>(null);
  const activationGeneration = useRef(0);
  const restoreActivationRef = useRef<(() => void) | null>(null);
  const leftAtRef = useRef<IMarker | undefined>(undefined);
  const hiddenIntentRef = useRef<ScrollIntent | undefined>(undefined);
  const scrollGeneration = useRef(0);
  const adjustingViewportRef = useRef(false);
  const connectionIdRef = useRef(connectionId);
  const currentSnapshot = layeredSnapshot?.connectionId === connectionId ? layeredSnapshot : null;
  const previousConnectionIdRef = useRef<string | null>(null);
  const recentOutputRef = useRef("");
  const scrollbarHideTimerRef = useRef<number | undefined>(undefined);
  const callbacksRef = useRef({
    onInput,
    onResize,
    onClose,
    onReady,
    onExit,
    onContextReader,
    onPasteCapability,
    onBeforePasteImage,
    onOpenFile,
    onOpenWebLink,
    onSplitRight,
    onSplitDown,
  });
  const pageWheelProbeRef = useRef(onPageWheelProbe);
  const activeRef = useRef(active);
  activeRef.current = active;
  const takeFocusRef = useRef(takeFocus);
  takeFocusRef.current = takeFocus;
  const pageWheelRouteRef = useRef<PageWheelRoute | null>(null);
  pageWheelRouteRef.current ??= new PageWheelRoute();
  const pageWheelRoute = pageWheelRouteRef.current;
  /** Asks the page-wheel probe again for the view in front (set while it is shown). */
  const askPageWheelRef = useRef<() => void>(() => undefined);
  /** The wheel over this connection's full-screen program pages it (see PageWheelRoute). */
  const pagesOnWheel = (): boolean =>
    Boolean(connectionIdRef.current && pageWheelProbeRef.current && pageWheelRoute.pages);
  const pasteImageHostIdRef = useRef(pasteImageHostId);
  const fileLinkHostIdRef = useRef(fileLinkHostId);
  fileLinkHostIdRef.current = fileLinkHostId;
  const fileLinkCwdRef = useRef(fileLinkCwd);
  fileLinkCwdRef.current = fileLinkCwd;
  const fileLinkSessionIdRef = useRef(fileLinkSessionId);
  fileLinkSessionIdRef.current = fileLinkSessionId;
  const cancelFullScreenSelectionRef = useRef<() => void>(() => undefined);
  const linkGestureRef = useRef<TerminalLinkGesture | null>(null);
  const imeInputGuardRef = useRef<ImeInputGuard | null>(null);
  const scrollbarBoundsRef = useRef<{ at: number; right: number } | undefined>(undefined);

  connectionIdRef.current = connectionId;
  callbacksRef.current = {
    onInput,
    onResize,
    onClose,
    onReady,
    onExit,
    onContextReader,
    onPasteCapability,
    onBeforePasteImage,
    onOpenFile,
    onOpenWebLink,
    onSplitRight,
    onSplitDown,
  };
  pageWheelProbeRef.current = onPageWheelProbe;
  pasteImageHostIdRef.current = pasteImageHostId;
  historySourceEnabledRef.current = !!historySource;

  useEffect(() => {
    setContextMenu(null);
    linkGestureRef.current?.reset();
  }, [connectionId, active, preferences.terminalRightClickPaste]);

  const readHistoryPage = (snapshot: Pick<LayeredSnapshot, "connectionId" | "snapshotId">, cursor?: string) => {
    const input: TerminalHistoryPageRequest = { ...snapshot, cursor, lines: 1_000 };
    return window.moshi.invoke<TerminalHistoryPageResponse>(ipcChannels.terminalHistoryPage, input);
  };
  const expiredHistory = language === "zh-CN" ? "历史快照已过期" : "The history snapshot expired";
  const openHistory = async (dragMode = false, snapshot?: LayeredSnapshot, query?: HistoryQuery): Promise<void> => {
    if (!historySource && !snapshot) return;
    const request = ++historyRequestRef.current;
    if (!dragMode) historyDragRef.current = null;
    setHistoryDragMode(dragMode);
    historyOpenRef.current = true;
    earlierSelectionRef.current = null;
    setHistoryFeedback("");
    setHistoryEarlierLoading(false);
    setHistoryOpen(true);
    setHistoryLoading(true);
    setHistoryText("");
    setScreenPages(dragMode ? "" : screenHistoryRef.current.text);
    setShowScreenPages(false);
    setHistoryError("");
    setHistoryHasGap(false);
    setHistoryAgent(null);
    setHistoryLayered(!!snapshot);
    setHistoryPage(null);
    setHistoryQuery(null);
    setHistoryMatchIndex(-1);
    try {
      if (snapshot) {
        const { connectionId, snapshotId, cut } = snapshot;
        // Read the normal buffer at open time, before a page request or a redraw can
        // change the tail. The alternate screen has no history in this coordinate space.
        const buffer = terminalRef.current?.buffer.normal;
        const liveLines = Array.from(
          { length: buffer?.length ?? 0 },
          (_, line) => buffer?.getLine(line)?.translateToString(true) ?? "",
        );
        setHistoryHasGap(!cut || cut.isDisposed || cut.line < 0 || cut.line >= liveLines.length);
        const pages: string[] = [];
        let cursor: string | undefined;
        let page: TerminalHistoryPageResponse;
        do {
          page = await readHistoryPage({ connectionId, snapshotId }, cursor);
          if (historyRequestRef.current !== request) return;
          if (page.staleSnapshot) {
            setLayeredSnapshot((current) => (current?.snapshotId === snapshotId ? null : current));
            setHistoryError(expiredHistory);
            return;
          }
          pages.push(page.lines.join("\n"));
          if (page.nextCursor !== null && page.nextCursor === cursor) {
            setHistoryError(expiredHistory);
            return;
          }
          cursor = page.nextCursor ?? undefined;
        } while (query && cursor !== undefined);
        setHistoryPage({ ...page, connectionId });
        setHistoryText([...pages.reverse(), liveLines.join("\n")].join("\n"));
        setHistoryQuery(query ?? null);
        return;
      }
      // Dragging past the screen edge continues in screen lines, so only the button reads the record.
      if (!dragMode) {
        const page = agentHistoryPage(
          await window.moshi.invoke(ipcChannels.agentHistory, historySource).catch(() => undefined),
        );
        if (historyRequestRef.current !== request) return;
        const record = page.available && agentHistoryText(page.events, language);
        if (page.available && record) {
          setHistoryAgent(page);
          setHistoryText(record);
          return;
        }
      }
      const text = await window.moshi.invoke(ipcChannels.tmuxCaptureHistory, historySource);
      if (historyRequestRef.current === request) {
        const captured = screenHistoryRef.current.text;
        const tmuxText = typeof text === "string" ? text.trimEnd() : "";
        // Only a drag needs a single coordinate space spanning both sources. In the
        // reader, copying the backend's history must not append the same screen twice.
        setHistoryText(
          dragMode && captured
            ? [tmuxText, screenPagesHeading(language), captured].filter(Boolean).join("\n\n")
            : tmuxText || captured,
        );
      }
    } catch (error) {
      if (historyRequestRef.current === request) {
        const captured = screenHistoryRef.current.text;
        if (!snapshot && captured) {
          setHistoryText(captured);
        } else {
          setHistoryError(error instanceof Error ? error.message : String(error));
        }
      }
    } finally {
      if (historyRequestRef.current === request) setHistoryLoading(false);
    }
  };
  const loadEarlierHistory = async (): Promise<void> => {
    const current = historyAgent;
    if (!historySource || !current || current.start <= 0 || historyEarlierLoading) return;
    const request = historyRequestRef.current;
    const target = historyTextareaRef.current;
    setHistoryEarlierLoading(true);
    try {
      const page = agentHistoryPage(
        await window.moshi.invoke(ipcChannels.agentHistory, {
          ...historySource,
          end: current.start,
          identity: current.identity,
        }),
      );
      if (historyRequestRef.current !== request) return;
      // Another record answered (the Agent restarted): what is shown stays as it was.
      if (!page.available || page.identity !== current.identity) {
        setHistoryAgent({ ...current, start: 0 });
        return;
      }
      const textarea = historyTextareaRef.current === target ? target : null;
      const events = [...page.events, ...current.events];
      const nextText = agentHistoryText(events, language);
      if (textarea) {
        // Earlier tool calls may absorb results from the current page. Keep the reader's
        // existing text intact in that case so a selection still identifies the same bytes.
        const text = nextText.endsWith(textarea.value)
          ? nextText
          : [agentHistoryText(page.events, language), textarea.value].filter(Boolean).join("\n\n");
        const offset = text.length - textarea.value.length;
        earlierSelectionRef.current = {
          start: offset + textarea.selectionStart,
          end: offset + textarea.selectionEnd,
          direction: textarea.selectionDirection,
          fromBottom: textarea.scrollHeight - textarea.scrollTop,
        };
        setHistoryText(text);
      } else {
        setHistoryText(nextText);
      }
      setHistoryAgent({ ...page, events });
    } catch (error) {
      if (historyRequestRef.current === request) setHistoryFeedback(String(error));
    } finally {
      if (historyRequestRef.current === request) setHistoryEarlierLoading(false);
    }
  };
  const loadEarlierMirrorHistory = async (): Promise<void> => {
    if (!historyPage?.nextCursor || historyPage.connectionId !== connectionId || historyEarlierLoading) return;
    const { snapshotId, nextCursor } = historyPage;
    const request = historyRequestRef.current;
    setHistoryEarlierLoading(true);
    try {
      const page = await readHistoryPage({ connectionId, snapshotId }, nextCursor);
      if (historyRequestRef.current !== request) return;
      setHistoryPage({ ...page, connectionId });
      if (page.staleSnapshot) {
        setLayeredSnapshot((current) => (current?.snapshotId === page.snapshotId ? null : current));
        setHistoryFeedback(expiredHistory);
        return;
      }
      const prefix = page.lines.join("\n") + "\n";
      const textarea = historyTextareaRef.current;
      if (textarea)
        earlierSelectionRef.current = {
          start: prefix.length + textarea.selectionStart,
          end: prefix.length + textarea.selectionEnd,
          direction: textarea.selectionDirection,
          fromBottom: textarea.scrollHeight - textarea.scrollTop,
        };
      setHistoryText((text) => prefix + text);
    } catch (error) {
      if (historyRequestRef.current === request) setHistoryFeedback(String(error));
    } finally {
      if (historyRequestRef.current === request) setHistoryEarlierLoading(false);
    }
  };
  const closeHistory = (): void => {
    historyRequestRef.current += 1;
    historyOpenRef.current = false;
    earlierSelectionRef.current = null;
    if (historyDragRef.current) historyDragRef.current.active = false;
    historyDragRef.current = null;
    setHistoryOpen(false);
    requestAnimationFrame(() => {
      if (!historyOpenRef.current && activeRef.current && takeFocusRef.current && canFocusTerminal())
        terminalRef.current?.focus();
    });
  };
  const copyHistory = async (): Promise<void> => {
    const textarea = historyTextareaRef.current;
    const selection = window.getSelection();
    const pre = historyPreRef.current;
    const text = textarea
      ? textarea.value.slice(textarea.selectionStart, textarea.selectionEnd) || textarea.value
      : selection && pre?.contains(selection.anchorNode) && pre.contains(selection.focusNode)
        ? selection.toString()
        : "";
    const zh = language === "zh-CN";
    if (!text) {
      setHistoryFeedback(zh ? "请先选中要复制的文字" : "Select some text to copy");
      return;
    }
    const request = historyRequestRef.current;
    try {
      await window.moshi.invoke(ipcChannels.clipboardWriteText, { text });
      if (historyRequestRef.current === request) setHistoryFeedback(zh ? "已复制到剪贴板" : "Copied to clipboard");
    } catch {
      if (historyRequestRef.current === request)
        setHistoryFeedback(zh ? "复制失败，请重试" : "Copy failed. Try again.");
    }
  };
  const openHistoryRef = useRef(openHistory);
  openHistoryRef.current = openHistory;

  useEffect(() => {
    historyRequestRef.current += 1;
    setLiveSearchQuery(null);
    setHistoryLoading(false);
    setHistoryEarlierLoading(false);
    return () => {
      historyRequestRef.current += 1;
    };
  }, [connectionId, historySource?.hostId, historySource?.sessionId]);

  useEffect(() => {
    historyOpenRef.current = false;
    earlierSelectionRef.current = null;
    cancelFullScreenSelectionRef.current();
    screenHistoryRef.current = new ScreenHistory();
    if (historyDragRef.current) historyDragRef.current.active = false;
    historyDragRef.current = null;
    setHistoryOpen(false);
    setHistoryText("");
    setScreenPages("");
    setShowScreenPages(false);
    setHistoryError("");
    setHistoryAgent(null);
  }, [historySource?.hostId, historySource?.sessionId]);

  useLayoutEffect(() => {
    const saved = earlierSelectionRef.current;
    const textarea = historyTextareaRef.current;
    if (!saved || !textarea) return;
    earlierSelectionRef.current = null;
    textarea.setSelectionRange(saved.start, saved.end, saved.direction ?? undefined);
    textarea.scrollTop = textarea.scrollHeight - saved.fromBottom;
  }, [historyText, historyAgent]);

  useLayoutEffect(() => {
    const textarea = historyTextareaRef.current;
    if (historyLoading || showScreenPages || !historyQuery || !textarea || matches.length === 0) return;
    const match = matches[historyMatchIndex < 0 ? matches.length - 1 : historyMatchIndex];
    if (!match) return;
    textarea.setSelectionRange(match.start, match.end);
    textarea.scrollTop = (textarea.scrollHeight * match.row) / historyText.split("\n").length;
  }, [historyLoading, showScreenPages, historyQuery, matches, historyMatchIndex, historyText]);

  const acknowledge = (connectionId: string, chars: number, epoch: number): void => {
    window.moshi.send(ipcChannels.terminalAck, { connectionId, chars, epoch });
  };
  // xterm emits the same synchronous viewport request for a saved position and
  // for keyboard navigation. Our own corrections must leave the guard armed.
  const adjustViewport = (move: () => void): void => {
    adjustingViewportRef.current = true;
    try {
      move();
    } finally {
      adjustingViewportRef.current = false;
    }
  };
  const noteUserScroll = (): void => {
    if (adjustingViewportRef.current) return;
    scrollGeneration.current++;
    liveRedrawGuardRef.current?.onUserScroll();
  };
  const syncRedrawnViewport = (terminal: Terminal, intent?: ScrollIntent): void => {
    if (intent) adjustViewport(() => restoreScrollIntent(terminal, intent));
    const current = terminal.buffer.active;
    const reading = current.viewportY < current.baseY;
    setShowLatest(reading);
    // RIS and ED 3 both discard old markers. An activation still pending needs a new one.
    leftAtRef.current?.dispose();
    const pending = !activeRef.current || !!restoreActivationRef.current;
    leftAtRef.current =
      pending && reading ? terminal.registerMarker(current.viewportY - current.baseY - current.cursorY) : undefined;
    hiddenIntentRef.current = pending ? captureScrollIntent(terminal) : undefined;
  };
  const focusView = (): void => {
    if (!canFocusTerminal()) return;
    if (!historyOpenRef.current) terminalRef.current?.focus();
    else {
      const panel = historyPanelRef.current;
      if (panel && (document.activeElement === panel || !panel.contains(document.activeElement))) {
        (historyTextareaRef.current ?? historyPreRef.current ?? panel).focus();
      }
    }
  };
  // The menu owns keyboard input until its portal unmounts. Restore after its
  // layout cleanup, and never steal focus back from a split or another modal.
  const menuFocus = useRef<"terminal" | "find" | null>(null);
  useLayoutEffect(() => {
    if (contextMenu || !menuFocus.current) return;
    const target = menuFocus.current;
    menuFocus.current = null;
    if (!activeRef.current || !canFocusTerminal()) return;
    if (target === "terminal") focusView();
    else containerRef.current?.parentElement?.querySelector<HTMLInputElement>(".terminal-search input")?.focus();
  }, [contextMenu]);
  const focusShownView = (): void => {
    if (!activeRef.current || !takeFocusRef.current) return;
    const focused = document.activeElement;
    if (!historyOpenRef.current) {
      if (restoreActivationRef.current || focused === terminalRef.current?.textarea) return;
      const searchEl = containerRef.current?.parentElement?.querySelector(".terminal-search");
      if (searchEl?.contains(focused)) return;
    }
    for (const popup of document.querySelectorAll("[aria-modal='true'], dialog[open], .terminal-context-menu")) {
      if (popup !== historyPanelRef.current && popup.contains(focused)) return;
    }
    focusView();
  };
  useLayoutEffect(() => {
    if (historyOpen && activeRef.current && takeFocusRef.current) focusView();
  }, [historyOpen, historyLoading, showScreenPages]);

  // The record opens at its newest end, where the Agent is now.
  useEffect(() => {
    const textarea = historyTextareaRef.current;
    if (
      historyOpen &&
      !historyLoading &&
      (historyAgent || (historyPage && !historyQuery)) &&
      !showScreenPages &&
      textarea
    ) {
      textarea.scrollTop = textarea.scrollHeight;
    }
    // Only when it is first shown: loading earlier pages keeps the reader's place.
  }, [historyOpen, historyLoading, historyAgent?.identity, showScreenPages]);

  useEffect(() => {
    // A drag that reached the edge of a tmux screen carries on here: select from
    // where it started to where the pointer is, scrolling while it holds at an edge.
    const pre = historyPreRef.current;
    const drag = historyDragRef.current;
    if (!historyOpen || !historyDragMode || historyLoading || historyError || !pre || !drag) return;
    if (!activeRef.current || !takeFocusRef.current) return;
    const node = pre.firstChild;
    if (!node || node.nodeType !== Node.TEXT_NODE) return;
    if (canFocusTerminal()) pre.focus();
    // The pages shown during this connection follow tmux's history and repeat the screen the drag
    // started on, so look in tmux's part first: a match there is the line the user pressed on.
    const pagesAt = historyText.indexOf(`\n\n${screenPagesHeading(language)}\n\n`);
    const sections = pagesAt > 0 ? [historyText.slice(0, pagesAt), historyText] : [historyText];
    let anchor: number | undefined;
    let edge: number | undefined;
    for (const section of sections) {
      anchor = findHistoryLineOffset(section, drag.anchorLine, drag.anchorColumn);
      if (anchor === undefined) continue;
      edge = drag.edgeLines
        .map((line) => findHistoryLineOffset(section, line.text, line.column))
        .find((offset) => offset !== undefined);
      break;
    }
    if (anchor === undefined) {
      // A full-screen program can draw what tmux never kept. Selecting a guessed
      // range would copy the wrong text, so leave the choice to the user.
      drag.active = false;
      return;
    }
    window.getSelection()?.setBaseAndExtent(node, anchor, node, edge ?? anchor);
    // Show the line the pointer reached at the edge it left by. Scrolling anywhere else would let
    // the first scroll event move the selection's end to whatever line sits under the pointer.
    // Its line-height is `normal`, so measure a line from the content rather than the style.
    const lineHeight = pre.scrollHeight / historyText.split("\n").length || 20;
    const reached = historyText.slice(0, edge ?? anchor).split("\n").length - 1;
    pre.scrollTop =
      drag.clientY < pre.getBoundingClientRect().top + pre.clientHeight / 2
        ? reached * lineHeight
        : (reached + 1) * lineHeight - pre.clientHeight;

    const caretAt = (x: number, y: number): number | undefined => {
      const bounds = pre.getBoundingClientRect();
      if (!bounds.width || !bounds.height) return undefined;
      const range = document.caretRangeFromPoint?.(
        Math.max(bounds.left + 1, Math.min(bounds.right - 1, x)),
        Math.max(bounds.top + 1, Math.min(bounds.bottom - 1, y)),
      );
      return range?.startContainer === node ? range.startOffset : undefined;
    };
    const directionAt = (y: number): number => {
      const bounds = pre.getBoundingClientRect();
      return y <= bounds.top + selectionEdgeSizePx ? -1 : y >= bounds.bottom - selectionEdgeSizePx ? 1 : 0;
    };
    let direction = drag.active ? directionAt(drag.clientY) : 0;
    const extend = (): void => {
      if (!drag.active || !activeRef.current || !takeFocusRef.current) return;
      const end = caretAt(drag.clientX, drag.clientY);
      if (end !== undefined) window.getSelection()?.setBaseAndExtent(node, anchor, node, end);
    };
    const follow = (event: MouseEvent): void => {
      if (!drag.active) return;
      direction = directionAt(event.clientY);
      extend();
    };
    const timer = window.setInterval(() => {
      if (!drag.active || !direction) return;
      const before = pre.scrollTop;
      pre.scrollTop += direction * lineHeight * 2;
      if (pre.scrollTop !== before) extend();
    }, selectionEdgeScrollIntervalMs);
    document.addEventListener("mousemove", follow, true);
    pre.addEventListener("scroll", extend);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("mousemove", follow, true);
      pre.removeEventListener("scroll", extend);
    };
  }, [historyDragMode, historyError, historyLoading, historyOpen, historyText, language]);

  const revealScrollbar = (): void => {
    setScrollbarActive(true);
    if (scrollbarHideTimerRef.current !== undefined) {
      window.clearTimeout(scrollbarHideTimerRef.current);
    }
    scrollbarHideTimerRef.current = window.setTimeout(() => {
      scrollbarHideTimerRef.current = undefined;
      setScrollbarActive(false);
    }, 1_000);
  };

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const linkGesture = new TerminalLinkGesture();
    linkGestureRef.current = linkGesture;
    let preservingHoverSelection = false;
    let selectionDragActive = false;
    const openWebLink = (uri: string, event?: MouseEvent): void => {
      if (callbacksRef.current.onOpenWebLink) {
        event?.preventDefault();
        callbacksRef.current.onOpenWebLink(uri);
        return;
      }
      if (event) openExternalLink(event, uri);
      else void window.moshi.invoke(ipcChannels.externalOpen, { url: uri }).catch(() => undefined);
    };
    const resolveFileLinks = (paths: string[], cwd: string | undefined): Promise<Record<string, string>> => {
      const hostId = fileLinkHostIdRef.current;
      if (!hostId || !callbacksRef.current.onOpenFile) return Promise.resolve({});
      return window.moshi.invoke<Record<string, string>>(
        hostId === FLOATING_LOCAL_HOST_ID
          ? surfaceWorkbenchChannels.localFileResolveLinks
          : ipcChannels.remoteFileResolveLinks,
        { hostId, sessionId: fileLinkSessionIdRef.current, cwd, paths },
      );
    };
    const resolveAndOpenFilePath = (
      pathText: string,
      line?: number | null,
      column?: number | null,
      directAbsoluteFallback = false,
    ): void => {
      const onOpenFile = callbacksRef.current.onOpenFile;
      if (!onOpenFile) return;
      const hostId = fileLinkHostIdRef.current;
      const sessionId = fileLinkSessionIdRef.current;
      const location = {
        ...(line ? { line } : {}),
        ...(column ? { column } : {}),
      };
      if (!hostId) {
        if (directAbsoluteFallback) onOpenFile({ absolutePath: pathText, ...location });
        return;
      }
      void resolveFileLinks([pathText], fileLinkCwdRef.current)
        .then((found) => {
          if (fileLinkHostIdRef.current !== hostId || fileLinkSessionIdRef.current !== sessionId) return;
          const absolutePath = found?.[pathText];
          if (!absolutePath) return;
          callbacksRef.current.onOpenFile?.({ absolutePath, ...location });
        })
        .catch(() => undefined);
    };
    const classifyOscLink = (uri: string) =>
      classifyTerminalOscLinkTarget(uri, { windowsPathsFirst: false, allowUncHost: false });
    const activateOscLink = (event: MouseEvent | undefined, uri: string): void => {
      const target = classifyOscLink(uri);
      if (!target) return;
      if (target.kind === "url") {
        openWebLink(target.url, event);
        return;
      }
      if (!callbacksRef.current.onOpenFile) return;
      event?.preventDefault();
      if (target.kind === "file-url") {
        resolveAndOpenFilePath(target.target.filePath, target.target.line, target.target.column, true);
        return;
      }
      resolveAndOpenFilePath(target.link.pathText, target.link.line, target.link.column, false);
    };
    const hoverOscLink = (uri: string): void => {
      const target = classifyOscLink(uri);
      if (!target) return;
      if (target.kind === "url") {
        linkGesture.hover({ kind: "url", url: target.url, open: () => openWebLink(target.url) });
        return;
      }
      if (!callbacksRef.current.onOpenFile) return;
      const displayText = target.kind === "file-url" ? target.target.filePath : target.link.displayText;
      linkGesture.hover({
        kind: "file",
        displayText,
        copyText: uri,
        open: () => activateOscLink(undefined, uri),
      });
    };
    const terminal = new Terminal({
      // Needed only for terminal.unicode below; no other proposed API is used.
      allowProposedApi: true,
      // xterm requires this before open(). Keep it enabled even while the skin
      // is off so later toggles can update the existing terminal in place.
      allowTransparency: true,
      rescaleOverlappingGlyphs: true,
      minimumContrastRatio: skinAppearance
        ? 4.5
        : resolveTerminalMinimumContrastRatio(
            resolvedTheme.background,
            colorScheme,
            preferences.terminalMinimumContrastRatio,
          ),
      wordSeparator: preferences.terminalWordSeparator || TERMINAL_DEFAULT_WORD_SEPARATOR,
      convertEol: false,
      fontWeight: preferences.terminalFontWeight,
      fontWeightBold: preferences.terminalFontWeightBold,
      lineHeight: preferences.terminalLineHeight,
      cursorStyle: preferences.terminalCursorStyle,
      cursorBlink: preferences.terminalCursorBlink,
      scrollSensitivity: preferences.terminalScrollSensitivity,
      fastScrollSensitivity: preferences.terminalFastScrollSensitivity,
      macOptionIsMeta:
        preferences.terminalMacOptionAsAlt === "both" ||
        (preferences.terminalMacOptionAsAlt === "auto" && autoOptionIsMeta),
      macOptionClickForcesSelection: true,
      scrollOnUserInput: preferences.terminalScrollOnInput,
      fontFamily: resolvedFontFamily,
      fontSize: terminalFontSize,
      linkHandler: {
        allowNonHttpProtocols: true,
        hover: (_event, uri) => hoverOscLink(uri),
        leave: () => linkGesture.leave(),
        activate: (event, uri) => {
          if (!linkGesture.canActivate(event)) return;
          activateOscLink(event, uri);
        },
      },
      scrollback,
      theme: resolvedTheme,
    });
    const builtinOscProvider = getBuiltinOscLinkProvider(terminal);
    // Measure characters the way tmux does, so emoji take the cells tmux reserved for them.
    terminal.unicode.register(modernUnicodeWidths);
    terminal.unicode.activeVersion = modernUnicodeWidths.version;
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    // Feed saved OSC 133 marks to the same handler as live shell marks, with a
    // marker offset into the replayed buffer. No parser writes are needed.
    let commandMarkHandler: ((data: string) => boolean | Promise<boolean>) | undefined;
    let markerOffset = 0;
    const commandTerminal = {
      get buffer() {
        return terminal.buffer;
      },
      scrollToBottom: () => terminal.scrollToBottom(),
      scrollToLine: (line: number) => terminal.scrollToLine(line),
      registerMarker: (offset: number) => terminal.registerMarker(markerOffset + offset),
      parser: {
        registerOscHandler: (id: number, handler: typeof commandMarkHandler) => {
          commandMarkHandler = handler;
          return terminal.parser.registerOscHandler(id, handler!);
        },
      },
    } as Terminal;
    let commandMarks = new CommandMarks(commandTerminal);
    const resetMarks = terminal.parser.registerEscHandler({ final: "c" }, () => {
      // RIS replaces the xterm buffers without disposing their markers.
      commandMarks.dispose();
      commandMarks = new CommandMarks(commandTerminal);
      historyCutRef.current?.dispose();
      historyCutRef.current = undefined;
      return false;
    });
    restoreMarksRef.current = (marks) => {
      const { baseY, cursorY, length } = terminal.buffer.normal;
      for (const { line, mark } of marks) {
        if (length + line < 0) continue;
        markerOffset = length + line - baseY - cursorY;
        commandMarkHandler?.(mark);
      }
      markerOffset = 0;
    };
    const search = new SearchAddon();
    terminal.loadAddon(search);
    const find = (direction: "findNext" | "findPrevious", term: string, options?: ISearchOptions): boolean => {
      const found = search[direction](term, options);
      setLiveSearchQuery({ term, options });
      return found;
    };
    searchAddonRef.current = {
      findNext: (term: string, options?: ISearchOptions) => find("findNext", term, options),
      findPrevious: (term: string, options?: ISearchOptions) => find("findPrevious", term, options),
      onDidChangeResults: search.onDidChangeResults.bind(search),
      clearDecorations: () => {
        search.clearDecorations();
        setLiveSearchQuery(null);
      },
    } as SearchAddon;
    const wrapProviderHover = (
      provider: ILinkProvider,
      toTarget: (link: ILink) => TerminalHoveredLink,
    ): ILinkProvider => ({
      provideLinks(bufferLineNumber, callback) {
        provider.provideLinks(bufferLineNumber, (links) => {
          callback(
            links?.map((link) => ({
              ...link,
              hover: (event, text) => {
                link.hover?.(event, text);
                linkGesture.hover(toTarget(link));
              },
              leave: (event, text) => {
                link.leave?.(event, text);
                linkGesture.leave();
              },
            })),
          );
        });
      },
    });
    const webLinks = terminal.registerLinkProvider(
      wrapProviderHover(
        new WrappedWebLinkProvider(terminal, (event, uri) => openWebLink(uri, event), linkGesture),
        (link) => ({ kind: "url", url: link.text, open: () => openWebLink(link.text) }),
      ),
    );
    const fileLinks = terminal.registerLinkProvider(
      wrapProviderHover(
        new FileLinkProvider(
          terminal,
          resolveFileLinks,
          () => fileLinkCwdRef.current,
          (link) => callbacksRef.current.onOpenFile?.(link),
          linkGesture,
        ),
        (link) => ({
          kind: "file",
          displayText: link.text,
          copyText: link.text,
          open: () => {
            linkGesture.reset();
            link.activate(new MouseEvent("click", { button: 0, cancelable: true }), link.text);
          },
        }),
      ),
    );
    const osc8Links = registerOsc8LinkProvider(
      terminal,
      new Osc8LinkProvider(terminal, {
        acceptUri: (uri) => {
          const target = classifyOscLink(uri);
          if (!target) return false;
          return target.kind === "url" || Boolean(callbacksRef.current.onOpenFile);
        },
        hover: (_event, uri) => hoverOscLink(uri),
        leave: () => linkGesture.leave(),
        activate: (event, uri) => {
          if (!linkGesture.canActivate(event)) return;
          activateOscLink(event, uri);
        },
      }),
      builtinOscProvider,
    );
    terminal.open(container);
    const viewportElement = terminal.element?.querySelector<HTMLElement>(".xterm-viewport");
    if (viewportElement) viewportElement.style.scrollbarGutter = "stable";
    const workspace = deliveryParked !== undefined;
    type XtermCoreInternals = {
      coreMouseService?: { triggerMouseEvent?: (event: unknown) => boolean };
      _selectionService?: { _enabled?: boolean; disable?: () => void };
      viewport?: {
        onRequestScrollLines?(listener: (event: { amount: number }) => void): { dispose(): void };
        _ignoreNextScrollEvent?: boolean;
      };
    };
    const xtermCore = (terminal as Terminal & { _core?: XtermCoreInternals })._core;
    const coreMouseService = xtermCore?.coreMouseService;
    const originalTriggerMouseEvent = coreMouseService?.triggerMouseEvent;
    let mouseReportMuteDepth = 0;
    let stdinDisabledBeforeMute = false;
    if (coreMouseService && typeof originalTriggerMouseEvent === "function") {
      // Suppress only mouse reports while muted, leaving focus-in (\x1b[I) and typing
      // intact and avoiding optionsService.onOptionChange (no WebGL atlas refreshes).
      coreMouseService.triggerMouseEvent = (event) => {
        if (mouseReportMuteDepth > 0) return false;
        return originalTriggerMouseEvent.call(coreMouseService, event);
      };
    }
    const pushMouseReportMute = (): (() => void) => {
      if (mouseReportMuteDepth === 0 && !originalTriggerMouseEvent) {
        stdinDisabledBeforeMute = terminal.options.disableStdin ?? false;
        terminal.options.disableStdin = true;
      }
      mouseReportMuteDepth += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        mouseReportMuteDepth -= 1;
        if (mouseReportMuteDepth === 0 && !originalTriggerMouseEvent) {
          terminal.options.disableStdin = stdinDisabledBeforeMute;
        }
      };
    };
    // In xterm 5.5, TUIs that re-assert an already active mouse protocol (e.g. \x1b[?1003h)
    // unconditionally fire onProtocolChange -> SelectionService.disable(), clearing any
    // local selection and detaching active drag listeners mid-drag.
    const selectionService = xtermCore?._selectionService;
    const originalDisableSelection = selectionService?.disable;
    if (selectionService && typeof originalDisableSelection === "function") {
      selectionService.disable = () => {
        if (selectionService._enabled === false) return;
        if (selectionDragActive) {
          selectionService._enabled = false;
          return;
        }
        originalDisableSelection.call(selectionService);
      };
    }
    let handleParsedOutput = (): void => undefined;
    const screenCapture = new AlternateScreenCapture(terminal);
    const synchronizedOutput = attachSynchronizedOutput(
      terminal,
      () => handleParsedOutput(),
      () => screenCapture.invalidate(),
    );
    synchronizedOutputRef.current = synchronizedOutput ?? null;
    const fullScreenSelectionLayer = document.createElement("div");
    fullScreenSelectionLayer.className = "terminal-view__selection-layer";
    container.append(fullScreenSelectionLayer);
    let fullScreenSelection: FullScreenSelection | undefined;
    const releasedSelection = new ReleasedTerminalSelection(terminal);
    const selectionChange = terminal.onSelectionChange?.(() => releasedSelection.syncNativeSelection());
    const captureVisibleScreen = (force = true): number | undefined => {
      if (synchronizedOutput?.active || !historySourceEnabledRef.current || terminal.buffer.active.type !== "alternate")
        return;
      const history = screenHistoryRef.current;
      const cursorRow = fullScreenSelection && fullScreenSelection.cursor.line - history.currentPageStart;
      const anchorRow =
        fullScreenSelection && cursorRow !== undefined && cursorRow >= 0 && cursorRow < history.currentPageLength
          ? fullScreenSelection.anchor.line - history.currentPageStart
          : undefined;
      return screenCapture.capture(history, anchorRow, force || Boolean(fullScreenSelection));
    };
    let refreshFullScreenSelection = (_shift: number): void => undefined;
    handleParsedOutput = (): void => {
      if (synchronizedOutput?.active) return;
      if (fullScreenSelection && terminal.buffer.active.type !== "alternate") cancelFullScreenSelectionRef.current();
      releasedSelection.restore();
      const shift = captureVisibleScreen(false);
      if (shift !== undefined) refreshFullScreenSelection(shift);
    };
    const parsedOutput = terminal.onWriteParsed(handleParsedOutput);
    const imeTrace =
      import.meta.env.DEV && terminal.textarea
        ? attachImeTrace(container, terminal.textarea, () => ({
            connectionId: connectionIdRef.current ?? undefined,
            cursorX: terminal.buffer.active.cursorX,
            cursorY: terminal.buffer.active.cursorY,
            viewportY: terminal.buffer.active.viewportY,
            baseY: terminal.buffer.active.baseY,
          }))
        : undefined;
    const imeInputGuard = terminal.textarea
      ? new ImeInputGuard(
          container,
          terminal.textarea,
          Date.now,
          imeTrace ? () => imeTrace.record("guard-cleared") : undefined,
        )
      : undefined;
    imeInputGuardRef.current = imeInputGuard ?? null;
    const imeCompositionLayout = attachImeCompositionLayout(terminal, container);
    terminalRef.current = terminal;
    const liveRedrawGuard = new LiveRedrawGuard(() => {
      if (terminalRef.current !== terminal) return;
      const intent = captureScrollIntent(terminal);
      const generation = scrollGeneration.current;
      const release = synchronizedOutputRef.current?.holdReplay();
      return {
        restore() {
          if (terminalRef.current !== terminal || generation !== scrollGeneration.current) return;
          syncRedrawnViewport(terminal, intent);
        },
        release() {
          release?.();
        },
      };
    });
    liveRedrawGuardRef.current = liveRedrawGuard;
    if (activeRef.current) liveRedrawGuard.arm();
    const writer = new TerminalFrameWriter(
      (text, parsed, replay) => {
        const buffer = terminal.buffer.active;
        const generation = scrollGeneration.current;
        const followingLatest = buffer.viewportY === buffer.baseY;
        terminal.write(text, () => {
          if (terminalRef.current === terminal) {
            if (pageWheelProbeRef.current && pageWheelRouteRef.current?.observe(terminal.buffer.active.type)) {
              askPageWheelRef.current();
            }
            // A replay or live redraw restores its viewport once, after the last slice.
            if (!replay && !liveRedrawGuard.active) {
              const current = terminal.buffer.active;
              if (followingLatest && generation === scrollGeneration.current && current.viewportY !== current.baseY) {
                adjustViewport(() => terminal.scrollToBottom());
              }
              setShowLatest(current.viewportY < current.baseY);
            }
          }
          // Finishing a snapshot may restore a scroll marker above the current viewport.
          parsed();
        });
      },
      acknowledge,
      // Workspace output always goes through the frame scheduler. Only a
      // standalone terminal may use the immediate focused-echo fast path.
      () => (!activeRef.current ? "background" : !workspace && takeFocusRef.current ? "focused" : "visible"),
      () => !workspace && liveRedrawGuard.active,
    );
    writerRef.current = writer;
    const untrace = import.meta.env.DEV
      ? traceTerminal(terminal, () => ({ connectionId: connectionIdRef.current, pagesOnWheel: pagesOnWheel() }))
      : undefined;
    callbacksRef.current.onPasteCapability?.(() => terminal.modes.bracketedPasteMode);
    callbacksRef.current.onContextReader?.(() => {
      const buffer = terminal.buffer.active;
      if (buffer.type === "alternate" && screenHistoryRef.current.lineCount > 0) {
        return screenHistoryRef.current.text.slice(-16_000);
      }
      const lines: string[] = [];
      for (let row = Math.max(0, buffer.length - 350); row < buffer.length; row += 1) {
        const line = buffer.getLine(row);
        if (line) lines.push(line.translateToString(true, 0, terminal.cols));
      }
      return lines.join("\n").slice(-16_000);
    });

    let fontRevision = 0;
    let reportedGrid: { id: string; cols: number; rows: number } | undefined;
    const resize = new TerminalResizeController({
      container: {
        get clientWidth() {
          return activeRef.current ? container.clientWidth : 0;
        },
        get clientHeight() {
          return activeRef.current ? container.clientHeight : 0;
        },
      },
      terminal,
      fit: () => {
        syncViewportScrollBarWidth(terminal);
        fit.fit();
      },
      resetViewport: () => resetTerminalViewport(terminal),
      metricsKey: () => {
        const scrollBarWidth = syncViewportScrollBarWidth(terminal);
        const cell = terminalCellSize(terminal, { width: 0, height: 0 });
        const { fontFamily, fontSize, fontWeight, fontWeightBold, lineHeight, scrollback } = terminal.options;
        const { terminalPaddingX, terminalPaddingY } = preferencesRef.current;
        return [
          fontRevision,
          fontFamily,
          fontSize,
          fontWeight,
          fontWeightBold,
          lineHeight,
          scrollback === 0,
          scrollBarWidth ?? "",
          cell.width,
          cell.height,
          terminalPaddingX,
          terminalPaddingY,
          gpuRendererState(terminal) !== "none",
          window.devicePixelRatio,
        ].join("\0");
      },
      connectionId: () => connectionIdRef.current,
      onResize: (id, cols, rows) => {
        if (workspace && reportedGrid?.id === id && reportedGrid.cols === cols && reportedGrid.rows === rows) return;
        reportedGrid = { id, cols, rows };
        liveRedrawGuard.arm();
        callbacksRef.current.onResize(id, cols, rows);
      },
      onReady: (...args) => {
        if (!processExited.current) callbacksRef.current.onReady?.(...args);
      },
    });
    resizeRef.current = resize;
    fitRef.current = { closeOnUnmount };
    const detachFontMetrics = attachXtermFontMetrics(terminal, () => {
      fontRevision += 1;
      resize.sync();
    });

    // onData also carries automatic replies to the PTY, e.g. a cursor position report.
    // Only actual keyboard input, IME commits and pastes dismiss the user's selection.
    const dismissTypedSelection = (): void => cancelFullScreenSelectionRef.current();
    const noteUserInput = (): void => {
      dismissTypedSelection();
      if (!preferencesRef.current.terminalScrollOnInput) return;
      // A partial replay can already be at the bottom. xterm then emits no scroll
      // event, but the user's input still supersedes the pre-reset reading anchor.
      noteUserScroll();
      hiddenIntentRef.current = undefined;
      leftAtRef.current?.dispose();
      leftAtRef.current = undefined;
      if (terminal.buffer.active.viewportY < terminal.buffer.active.baseY) terminal.scrollToBottom();
    };
    const startComposition = (): void => {
      composing.current = true;
    };
    const endComposition = (): void => {
      composing.current = false;
    };
    container.addEventListener("compositionstart", startComposition, true);
    container.addEventListener("compositionend", endComposition, true);
    const keyInput = terminal.onKey(noteUserInput);
    const textInput = (event: Event): void => {
      const { data, isComposing } = event as InputEvent;
      if (data && !isComposing) noteUserInput();
    };
    container.addEventListener("input", textInput, true);
    container.addEventListener("compositionend", textInput, true);
    const input = terminal.onData((data) => {
      if (preservingHoverSelection || composing.current || processExited.current) return;
      if (preferencesRef.current.terminalMouseHideWhileTyping) setHidePointer(true);
      const activeConnectionId = connectionIdRef.current;
      const forward = Boolean(activeConnectionId) && (imeInputGuard === undefined || imeInputGuard.shouldForward(data));
      imeTrace?.record(forward ? "sent" : "held-back", JSON.stringify(data));
      if (forward && activeConnectionId) callbacksRef.current.onInput(activeConnectionId, data);
    });
    const osc52 = terminal.parser.registerOscHandler(52, (data) => {
      if (!preferencesRef.current.terminalAllowOsc52Clipboard) return true;
      const decoded = parseOsc52ClipboardWrite(data);
      if (decoded !== undefined) {
        void window.moshi?.invoke(ipcChannels.clipboardWriteText, { text: decoded }).catch(() => undefined);
      }
      return true;
    });
    // A program that turned mouse tracking on without SGR encoding (1006) gets X10 reports, which
    // xterm sends here rather than through onData. They are not typing, so the IME guard is skipped.
    const binaryInput = terminal.onBinary((data) => {
      if (preservingHoverSelection) return;
      const activeConnectionId = connectionIdRef.current;
      if (activeConnectionId) callbacksRef.current.onInput(activeConnectionId, data, { binary: true });
    });
    const wheelPacer = new WheelReportPacer();
    const pacedWheelReports = new WeakSet<WheelEvent>();
    terminal.attachCustomWheelEventHandler((event) => {
      const mouseMode = terminal.modes.mouseTrackingMode;
      if (!pacedWheelReports.has(event))
        terminal.options.scrollSensitivity =
          terminal.buffer.active.type === "alternate" || !["none", "x10"].includes(mouseMode)
            ? preferencesRef.current.terminalTuiScrollSensitivity
            : preferencesRef.current.terminalScrollSensitivity;
      // When neither scrollback nor a mouse protocol handles wheel motion, xterm
      // falls back to cursor keys. In tmux those keys can reach a shell and recall history.
      // Do not infer this from output: tmux redraws/status updates obscure prompts.
      if (
        (terminal.buffer.active.type === "alternate" || terminal.options.scrollback === 0) &&
        (mouseMode === "none" || mouseMode === "x10")
      ) {
        event.preventDefault();
        return false;
      }
      // Only tmux scrolls five lines per report; vim, htop or less over a plain shell keep xterm's own pace.
      if (
        pacedWheelReports.has(event) ||
        !historySourceEnabledRef.current ||
        mouseMode === "none" ||
        mouseMode === "x10" ||
        event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL ||
        event.shiftKey ||
        !terminal.element
      )
        return true;
      // The program reads wheel reports (tmux with mouse on). Send our own, paced to the travel;
      // xterm takes a one-line event as exactly one report.
      const rowHeight =
        (terminal.element.querySelector(".xterm-screen")?.getBoundingClientRect().height ?? 0) / terminal.rows;
      const count = wheelPacer.reports(
        (event.deltaY / (rowHeight || 16)) *
          preferencesRef.current.terminalTuiScrollSensitivity *
          (event.altKey ? preferencesRef.current.terminalFastScrollSensitivity : 1),
        event.timeStamp,
      );
      for (let sent = 0; sent < Math.abs(count); sent += 1) {
        const report = new WheelEvent("wheel", {
          deltaY: Math.sign(count),
          deltaMode: WheelEvent.DOM_DELTA_LINE,
          clientX: event.clientX,
          clientY: event.clientY,
          bubbles: true,
          cancelable: true,
        });
        pacedWheelReports.add(report);
        // The pacer already applied speed. xterm otherwise scales the synthetic report a second time.
        const sensitivity = terminal.options.scrollSensitivity;
        terminal.options.scrollSensitivity = 1;
        try {
          terminal.element.dispatchEvent(report);
        } finally {
          terminal.options.scrollSensitivity = sensitivity;
        }
      }
      return false;
    });
    let selectionGestureActive = false;
    let selectionPointer: MouseEventInit | undefined;
    let selectionScrollDirection = 0;
    let selectionStartX = 0;
    let selectionStartY = 0;
    let selectionScrollTimer: number | undefined;
    const replayedSelectionMoves = new WeakSet<MouseEvent>();
    let lastPageWheelAt = 0;
    let lastPageWheelDirection = 0;
    const pointAt = (clientX: number, clientY: number): ScreenPoint | undefined => {
      const screen = container.querySelector<HTMLElement>(".xterm-screen");
      const bounds = screen?.getBoundingClientRect();
      const history = screenHistoryRef.current;
      if (!bounds?.height || !bounds.width || !history.currentPageLength) return;
      const cell = terminalCellSize(terminal, bounds);
      const row = Math.max(
        0,
        Math.min(history.currentPageLength - 1, Math.floor((clientY - bounds.top) / cell.height)),
      );
      const column = snapCellBoundary(
        terminal.buffer.active.getLine(terminal.buffer.active.viewportY + row),
        (clientX - bounds.left) / cell.width,
        terminal.cols,
      );
      return { line: history.currentPageStart + row, column };
    };
    const drawFullScreenSelection = (): void => {
      fullScreenSelectionLayer.replaceChildren();
      const selection = fullScreenSelection;
      if (!selection?.dragging) return;
      const screen = container.querySelector<HTMLElement>(".xterm-screen");
      const bounds = screen?.getBoundingClientRect();
      if (!bounds?.height || !bounds.width) return;
      const containerBounds = container.getBoundingClientRect();
      const [first, last] =
        selection.anchor.line < selection.cursor.line ||
        (selection.anchor.line === selection.cursor.line && selection.anchor.column <= selection.cursor.column)
          ? [selection.anchor, selection.cursor]
          : [selection.cursor, selection.anchor];
      const { width: cellWidth, height: cellHeight } = terminalCellSize(terminal, bounds);
      const history = screenHistoryRef.current;
      const pageStart = history.currentPageStart;
      if (
        selection.releasedText !== undefined &&
        (last.line < pageStart ||
          first.line >= pageStart + history.currentPageLength ||
          history.selectedText(first.line, first.column, last.line, last.column) !== selection.releasedText)
      )
        return;
      for (let row = 0; row < screenHistoryRef.current.currentPageLength; row += 1) {
        const line = pageStart + row;
        if (line < first.line || line > last.line) continue;
        const bufferLine = terminal.buffer.active.getLine(terminal.buffer.active.viewportY + row);
        const from = snapCellBoundary(bufferLine, line === first.line ? first.column : 0, terminal.cols, "start");
        const to = snapCellBoundary(bufferLine, line === last.line ? last.column : terminal.cols, terminal.cols, "end");
        if (to <= from) continue;
        const highlight = document.createElement("div");
        highlight.style.left = `${bounds.left - containerBounds.left + from * cellWidth}px`;
        highlight.style.top = `${bounds.top - containerBounds.top + row * cellHeight}px`;
        highlight.style.width = `${(to - from) * cellWidth}px`;
        highlight.style.height = `${cellHeight}px`;
        fullScreenSelectionLayer.append(highlight);
      }
    };
    refreshFullScreenSelection = (shift) => {
      if (!fullScreenSelection) return;
      fullScreenSelection.anchor.line += shift;
      fullScreenSelection.cursor.line += shift;
      if (fullScreenSelection.dragging && fullScreenSelection.holding) {
        const point = pointAt(fullScreenSelection.pointerX, fullScreenSelection.pointerY);
        if (point) fullScreenSelection.cursor = point;
      }
      drawFullScreenSelection();
    };
    const stopFullScreenPageTurn = (): void => {
      if (fullScreenSelection?.pageTimer !== undefined) {
        window.clearInterval(fullScreenSelection.pageTimer);
        fullScreenSelection.pageTimer = undefined;
      }
    };
    const finishFullScreenDrag = (event: MouseEvent): void => {
      if (event.button !== 0) return;
      if (fullScreenSelection) {
        fullScreenSelection.holding = false;
        fullScreenSelection.releasedText = fullScreenCopyText();
      }
      stopFullScreenPageTurn();
      document.removeEventListener("mousemove", moveFullScreenDrag, true);
      document.removeEventListener("mouseup", finishFullScreenDrag, true);
      window.removeEventListener("blur", cancelFullScreenSelection);
      if (!fullScreenSelection?.dragging) cancelFullScreenSelection();
    };
    const cancelFullScreenSelection = (): void => {
      stopFullScreenPageTurn();
      fullScreenSelection = undefined;
      fullScreenSelectionLayer.replaceChildren();
      document.removeEventListener("mousemove", moveFullScreenDrag, true);
      document.removeEventListener("mouseup", finishFullScreenDrag, true);
      window.removeEventListener("blur", cancelFullScreenSelection);
    };
    cancelFullScreenSelectionRef.current = () => {
      cancelFullScreenSelection();
      releasedSelection.clear();
    };
    const turnFullScreenPage = (): void => {
      const selection = fullScreenSelection;
      const activeConnectionId = connectionIdRef.current;
      if (
        !selection?.dragging ||
        !selection.holding ||
        !selection.pageDirection ||
        !activeConnectionId ||
        !pagesOnWheel()
      )
        return;
      if (selection.connectionId !== activeConnectionId) {
        cancelFullScreenSelection();
        return;
      }
      const shift = captureVisibleScreen();
      if (shift !== undefined) refreshFullScreenSelection(shift);
      screenHistoryRef.current.expectMovement(selection.pageDirection < 0 ? "up" : "down");
      callbacksRef.current.onInput(activeConnectionId, selection.pageDirection < 0 ? "\x1b[5~" : "\x1b[6~");
    };
    const moveFullScreenDrag = (event: MouseEvent): void => {
      const selection = fullScreenSelection;
      if (!selection) return;
      selection.pointerX = event.clientX;
      selection.pointerY = event.clientY;
      if (!selection.dragging) {
        if (Math.hypot(event.clientX - selection.originX, event.clientY - selection.originY) < 4) return;
        selection.dragging = true;
        terminal.clearSelection();
      }
      event.stopPropagation();
      const point = pointAt(event.clientX, event.clientY);
      if (point) selection.cursor = point;
      drawFullScreenSelection();
      const bounds = container.querySelector<HTMLElement>(".xterm-screen")?.getBoundingClientRect();
      const direction =
        bounds && event.clientY < bounds.top + selectionEdgeSizePx
          ? -1
          : bounds && event.clientY > bounds.bottom - selectionEdgeSizePx
            ? 1
            : 0;
      if (selection.pageDirection === direction) return;
      stopFullScreenPageTurn();
      selection.pageDirection = direction;
      if (direction) selection.pageTimer = window.setInterval(turnFullScreenPage, 300);
    };
    const startFullScreenSelection = (event: MouseEvent): boolean => {
      if (
        event.altKey ||
        event.detail >= 2 ||
        !pagesOnWheel() ||
        terminal.buffer.active.type !== "alternate" ||
        !["none", "x10"].includes(terminal.modes.mouseTrackingMode)
      )
        return false;
      captureVisibleScreen();
      const point = pointAt(event.clientX, event.clientY);
      if (!point) return false;
      cancelFullScreenSelection();
      fullScreenSelection = {
        anchor: point,
        cursor: point,
        originX: event.clientX,
        originY: event.clientY,
        pointerX: event.clientX,
        pointerY: event.clientY,
        dragging: false,
        holding: true,
        pageDirection: 0,
        connectionId: connectionIdRef.current,
      };
      document.addEventListener("mousemove", moveFullScreenDrag, true);
      document.addEventListener("mouseup", finishFullScreenDrag, true);
      window.addEventListener("blur", cancelFullScreenSelection);
      return true;
    };
    const fullScreenCopyText = (): string | undefined => {
      const selection = fullScreenSelection;
      if (!selection?.dragging) return;
      if (selection.releasedText !== undefined) return selection.releasedText;
      return (
        screenHistoryRef.current.selectedText(
          selection.anchor.line,
          selection.anchor.column,
          selection.cursor.line,
          selection.cursor.column,
        ) || undefined
      );
    };
    const routePageWheel = (event: WheelEvent): void => {
      const activeConnectionId = connectionIdRef.current;
      if (!activeConnectionId || !pagesOnWheel() || terminal.buffer.active.type !== "alternate") return;
      if (event.ctrlKey || event.metaKey || !["none", "x10"].includes(terminal.modes.mouseTrackingMode)) return;
      if (selectionGestureActive || (fullScreenSelection?.holding && fullScreenSelection.dragging)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      const direction = Math.sign(event.deltaY);
      if (!direction) return;
      const now = Date.now();
      const speed =
        preferencesRef.current.terminalTuiScrollSensitivity *
        (event.altKey ? preferencesRef.current.terminalFastScrollSensitivity : 1);
      if (direction === lastPageWheelDirection && now - lastPageWheelAt < Math.max(12, 120 / speed)) return;
      lastPageWheelAt = now;
      lastPageWheelDirection = direction;
      captureVisibleScreen();
      screenCapture.invalidate();
      screenHistoryRef.current.expectMovement(direction < 0 ? "up" : "down");
      callbacksRef.current.onInput(activeConnectionId, direction < 0 ? "\x1b[5~" : "\x1b[6~");
    };
    container.addEventListener("wheel", routePageWheel, { capture: true, passive: false });
    // xterm reports a scroll for every line of output, thousands a second in a flood. Handle them
    // once a frame, and show the scroller only when the user moves the view, as macOS does: not
    // while output simply appends at the bottom.
    let scrollFrame: number | undefined;
    let scrollPending = false;
    let lastViewportY = terminal.buffer.active.viewportY;
    let lastWheelAt = -Infinity;
    const noteWheel = (event: WheelEvent): void => {
      lastWheelAt = performance.now();
      if (!event.deltaY || event.ctrlKey || event.metaKey || terminal.buffer.active.type !== "normal") return;
      const interrupted = liveRedrawGuard.active;
      noteUserScroll();
      // The hold's final scrollTop and xterm's wheel delta can share one DOM
      // scroll event. Let xterm consume that first user movement as well.
      const viewport = xtermCore?.viewport;
      if (interrupted && !synchronizedOutput?.active && viewport?._ignoreNextScrollEvent) {
        viewport._ignoreNextScrollEvent = false;
      }
    };
    container.addEventListener("wheel", noteWheel, { capture: true, passive: true });
    const handleScrollFrame = (): void => {
      scrollPending = false;
      scrollFrame = undefined;
      if (liveRedrawGuard.active) return;
      const buffer = terminal.buffer.active;
      const away = buffer.viewportY < buffer.baseY;
      setShowLatest(away);
      const moved = buffer.viewportY !== lastViewportY;
      lastViewportY = buffer.viewportY;
      if (moved) releasedSelection.restore();
      if (moved && (away || performance.now() - lastWheelAt < 400)) revealScrollbar();
      if (selectionGestureActive && selectionPointer) {
        const replay = new MouseEvent("mousemove", { bubbles: true, buttons: 1, ...selectionPointer });
        replayedSelectionMoves.add(replay);
        document.dispatchEvent(replay);
      }
    };
    const scheduleScrollFrame = (): void => {
      if (scrollPending || liveRedrawGuard.active) return;
      scrollPending = true;
      scrollFrame = requestAnimationFrame(handleScrollFrame);
    };
    // In xterm 5.5 native scrollbar drags suppress onScroll, while parsing a line
    // emits it even if the reader hasn't moved. Viewport requests distinguish the two.
    const viewportScroll = xtermCore?.viewport?.onRequestScrollLines?.(({ amount }) => {
      if (!amount || adjustingViewportRef.current || terminal.buffer.active.type !== "normal") return;
      noteUserScroll();
      // A user can navigate after the replay but before the pane's first measured fit.
      if (restoreActivationRef.current) syncRedrawnViewport(terminal);
      scheduleScrollFrame();
    });
    const scroll = terminal.onScroll(() => {
      const buffer = terminal.buffer.active;
      if (buffer.type === "alternate") screenCapture.invalidate();
      else if (!viewportScroll && buffer.viewportY < buffer.baseY) noteUserScroll();
      scheduleScrollFrame();
    });
    const selectedCopyText = (): string | undefined => {
      const fullScreenText = fullScreenCopyText();
      const selection = terminal.getSelection();
      const text =
        fullScreenText ||
        releasedSelection.copyText ||
        (selection ? (resolveCopiedWebLink(terminal, selection) ?? selection) : undefined);
      return text && preferencesRef.current.terminalTrimGutter ? text.replace(/^[ \t]+/gm, "") : text;
    };
    const writeClipboard = (text: string): void => {
      // A tmux/full-screen selection is drawn by xterm, not by the DOM. Write it
      // through Electron so Command-C works even without a browser text selection.
      void window.moshi.invoke(ipcChannels.clipboardWriteText, { text }).catch(() => undefined);
    };
    const handleCopy = (event: ClipboardEvent): void => {
      const text = selectedCopyText();
      if (!text) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.clipboardData) {
        event.clipboardData.setData("text/plain", text);
      }
      writeClipboard(text);
    };
    let selectionStartedHere = false;
    const isContextMouseDown = (event: MouseEvent): boolean =>
      event.button === 2 || (event.button === 0 && event.ctrlKey && !event.metaKey && !event.altKey);
    const beginCopySelection = (event: MouseEvent): void => {
      if (event.button !== 0 || (!preferencesRef.current.terminalRightClickPaste && isContextMouseDown(event))) return;
      releasedSelection.clear();
      selectionStartedHere = true;
    };
    const copyAfterSelection = (event: MouseEvent): void => {
      const own = selectionStartedHere;
      selectionStartedHere = false;
      if (!own || event.button !== 0 || !activeRef.current) return;
      if (!fullScreenSelection?.dragging) releasedSelection.remember();
      if (!preferencesRef.current.terminalCopyOnSelect) return;
      const text = selectedCopyText();
      if (text) writeClipboard(text);
    };
    const pasteClipboardText = (): void => {
      const connection = connectionIdRef.current;
      if (!connection) return;
      void navigator.clipboard
        ?.readText()
        .then((text) => {
          if (connectionIdRef.current === connection && typeof text === "string") pasteText(text);
        })
        .catch(() => undefined);
    };
    const rightClickPaste = (event: MouseEvent): void => {
      if (!preferencesRef.current.terminalRightClickPaste) return;
      event.preventDefault();
      pasteClipboardText();
    };
    const handleContextMenu = (event: MouseEvent): void => {
      if (preferencesRef.current.terminalRightClickPaste) return;
      event.preventDefault();
      // xterm's contextmenu handler moves/selects its textarea for the browser menu.
      event.stopPropagation();
      const selectionText = selectedCopyText() ?? "";
      const hoveredLink = linkGesture.hoveredLink;
      const selectedWebUrl = resolveContextMenuWebLink(selectionText);
      const menuHoveredLink: TerminalContextMenuLink | undefined = hoveredLink
        ? {
            kind: hoveredLink.kind,
            copyText:
              hoveredLink.kind === "url"
                ? (hoveredLink.copyText ?? hoveredLink.url)
                : (hoveredLink.copyText ?? hoveredLink.displayText),
          }
        : undefined;
      setContextMenu({
        x: event.clientX,
        y: event.clientY,
        selectionText,
        hoveredLink: menuHoveredLink,
        onAction: (action) => {
          switch (action) {
            case "copy": {
              const text = selectedCopyText() || selectionText;
              if (text) writeClipboard(text);
              break;
            }
            case "paste":
              pasteClipboardText();
              break;
            case "selectAll":
              dismissTypedSelection();
              terminal.selectAll();
              break;
            case "find":
              dismissTypedSelection();
              setSearchOpen(true);
              break;
            case "clear":
              dismissTypedSelection();
              terminal.clear();
              break;
            case "splitRight":
              callbacksRef.current.onSplitRight?.();
              break;
            case "splitDown":
              callbacksRef.current.onSplitDown?.();
              break;
            case "openLink":
              if (hoveredLink) {
                if (hoveredLink.kind === "url") {
                  if (hoveredLink.open) hoveredLink.open();
                  else openWebLink(hoveredLink.url);
                } else {
                  hoveredLink.open();
                }
              } else if (selectedWebUrl) {
                openWebLink(selectedWebUrl);
              }
              break;
            case "copyLink":
              if (menuHoveredLink) writeClipboard(menuHoveredLink.copyText);
              else if (selectedWebUrl) writeClipboard(selectedWebUrl);
              break;
            case "searchWeb":
              void window.moshi
                .invoke(ipcChannels.externalOpen, {
                  url: `https://www.google.com/search?q=${encodeURIComponent(selectionText.trim().slice(0, 500))}`,
                })
                .catch(() => undefined);
              break;
          }
        },
      });
    };
    const preserveContextSelection = (event: MouseEvent): void => {
      if (!isContextMouseDown(event) || preferencesRef.current.terminalRightClickPaste) return;
      // xterm 5.5 SelectionService ignores button 2, but its mouse reporter sends it to
      // TUIs, and macOS Control-click arrives as button 0 + ctrlKey before contextmenu.
      // Keep both normal, Shift-right-click and Control-click local, before our primary
      // router can cancel a selection or the app can redraw it away.
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    // xterm supports one Option policy at a time; update it before its keyboard translator runs.
    const optionSides = new Set<string>();
    const optionKey = (event: KeyboardEvent): void => {
      // Leave the browser's candidate selection alone. A compositionend
      // commit still reaches xterm and the existing IME deduplication guard.
      if (isImeComposing(event) || composing.current) {
        event.stopImmediatePropagation();
        return;
      }
      if (processExited.current && event.key === "Enter" && event.type === "keydown" && !event.repeat) {
        event.stopImmediatePropagation();
        event.preventDefault();
        if (!connectionIdRef.current && callbacksRef.current.onReady) {
          processExited.current = false;
          callbacksRef.current.onReady(terminal.cols, terminal.rows);
        }
        return;
      }
      if (
        event.type === "keydown" &&
        preferencesRef.current.terminalJisYenToBackslash &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        (event.key === "¥" || event.code === "IntlYen")
      ) {
        const activeConnectionId = connectionIdRef.current;
        if (activeConnectionId) {
          event.preventDefault();
          event.stopPropagation();
          noteUserInput();
          callbacksRef.current.onInput(activeConnectionId, "\\");
          return;
        }
      }
      if (event.code === "AltLeft" || event.code === "AltRight") {
        if (event.type === "keyup") optionSides.delete(event.code);
        else optionSides.add(event.code);
      }
      const mode = preferencesRef.current.terminalMacOptionAsAlt;
      terminal.options.macOptionIsMeta =
        mode === "both" ||
        (mode === "auto" && autoOptionRef.current) ||
        (mode === "left" && optionSides.has("AltLeft")) ||
        (mode === "right" && optionSides.has("AltRight"));
    };
    const resetOption = (): void => {
      optionSides.clear();
      terminal.options.macOptionIsMeta =
        preferencesRef.current.terminalMacOptionAsAlt === "both" ||
        (preferencesRef.current.terminalMacOptionAsAlt === "auto" && autoOptionRef.current);
    };
    container.addEventListener("keydown", optionKey, true);
    container.addEventListener("keyup", optionKey, true);
    window.addEventListener("blur", resetOption);
    container.addEventListener("mousedown", preserveContextSelection, true);
    container.addEventListener("mousedown", beginCopySelection, true);
    document.addEventListener("mouseup", copyAfterSelection);
    container.addEventListener("contextmenu", handleContextMenu, true);
    container.addEventListener("contextmenu", rightClickPaste);
    const handleFindKeyDown = (event: KeyboardEvent): void => {
      if (!event.metaKey || event.altKey || event.shiftKey || event.ctrlKey || event.key.toLowerCase() !== "f") return;
      event.preventDefault();
      event.stopPropagation();
      dismissTypedSelection();
      setSearchOpen(true);
    };
    // ⌘↑/⌘↓ step between the prompts a shell started by Moshi marks; ⌘⇧C copies one command's output.
    const handleCommandKeyDown = (event: KeyboardEvent): void => {
      if (!event.metaKey || event.altKey || event.ctrlKey || commandMarks.count === 0) return;
      const key = event.key.toLowerCase();
      if (!event.shiftKey && (key === "arrowup" || key === "arrowdown")) {
        event.preventDefault();
        event.stopPropagation();
        commandMarks.step(key === "arrowup" ? "previous" : "next");
      } else if (event.shiftKey && key === "c") {
        const output = commandMarks.outputText();
        if (output === undefined) return;
        event.preventDefault();
        event.stopPropagation();
        writeClipboard(output);
        const lines = output ? output.split("\n").length : 0;
        setNotice(
          language === "zh-CN" ? `已复制命令输出（${lines} 行）` : `Copied the command's output (${lines} lines)`,
        );
      }
    };
    const handleCopyKeyDown = (event: KeyboardEvent): void => {
      // Control-C remains the terminal interrupt; Command-C copies on macOS.
      if (!event.metaKey || event.altKey || event.shiftKey || event.key.toLowerCase() !== "c") return;
      const text = selectedCopyText();
      if (!text) return;
      event.preventDefault();
      event.stopPropagation();
      writeClipboard(text);
    };
    const pasteImage = async (fallbackControlV: boolean, expectImage = !fallbackControlV): Promise<void> => {
      const activeConnectionId = connectionIdRef.current;
      const hostId = pasteImageHostIdRef.current;
      if (!activeConnectionId || !hostId) return;
      if (callbacksRef.current.onBeforePasteImage?.() === false) return;
      try {
        const path = await window.moshi.invoke(ipcChannels.terminalPasteImage, {
          hostId,
          connectionId: activeConnectionId,
        });
        if (connectionIdRef.current !== activeConnectionId) return;
        if (typeof path === "string" && path.startsWith("/")) {
          setPasteError("");
          if (preferencesRef.current.terminalDroppedImagesPreview) {
            setRecentImages((current) => [path, ...current.filter((item) => item !== path)].slice(0, 3));
          }
          // A local path may hold spaces (a temporary directory under a user name with one).
          pasteText(shellEscapePath(path));
        } else if (fallbackControlV) {
          noteUserInput();
          callbacksRef.current.onInput(activeConnectionId, "\x16");
        } else if (expectImage) {
          setPasteError(language === "zh-CN" ? "剪贴板中没有可用的图片" : "No image found on the clipboard");
        }
      } catch (error) {
        if (connectionIdRef.current === activeConnectionId) {
          setPasteError(error instanceof Error ? error.message : String(error));
        }
      }
    };
    // Pasted text goes out here rather than through xterm's own paste, which frames it as is: ESC
    // inside the text could end the bracketed paste early and run the rest.
    const pasteText = (text: string): void => {
      if (!connectionIdRef.current || !text) return;
      if (pasteTooLarge(text)) {
        setPasteError(
          language === "zh-CN" ? "粘贴内容超过 16 MB，没有发送" : "The paste is over 16 MB and was not sent",
        );
        return;
      }
      noteUserInput();
      const bracketed = terminal.modes.bracketedPasteMode && terminal.options.ignoreBracketedPasteMode !== true;
      terminal.input(terminalPasteData(text, bracketed), true);
    };
    pasteTextRef.current = pasteText;
    const handlePaste = (event: ClipboardEvent): void => {
      if (!connectionIdRef.current) return;
      const types = Array.from(event.clipboardData?.types ?? []);
      const files = Array.from(event.clipboardData?.files ?? []);
      const hasImage =
        types.some((type) => type.startsWith("image/")) || files.some((file) => file.type.startsWith("image/"));
      const text = event.clipboardData?.getData?.("text/plain") ?? "";
      if (!hasImage || !pasteImageHostIdRef.current) {
        if (text) {
          event.preventDefault();
          event.stopImmediatePropagation();
          pasteText(text);
          return;
        }
        if (!pasteImageHostIdRef.current || files.length > 0 || types.some((type) => type !== "Files")) return;
        // Native clipboard formats Chromium does not surface in clipboardData (WeChat JPEG, TIFF).
        event.preventDefault();
        event.stopImmediatePropagation();
        void pasteImage(false, false);
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      void pasteImage(false);
    };
    const handleImageShortcut = (event: KeyboardEvent): void => {
      if (
        !pasteImageHostIdRef.current ||
        !connectionIdRef.current ||
        !event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey ||
        event.key.toLowerCase() !== "v"
      )
        return;
      event.preventDefault();
      event.stopImmediatePropagation();
      void pasteImage(true);
    };
    let replayingMouseDown = false;
    let pendingMouseDown: MouseEvent | undefined;
    let lastClick: { x: number; y: number; time: number } | undefined;
    let dispatchingSelectionMove = false;
    const stopSelectionGesture = (): void => {
      selectionGestureActive = false;
      selectionDragActive = false;
      document.removeEventListener("mousemove", routeSelectionDragMove, true);
      selectionPointer = undefined;
      selectionScrollDirection = 0;
      if (selectionScrollTimer !== undefined) window.clearInterval(selectionScrollTimer);
      selectionScrollTimer = undefined;
      document.removeEventListener("mousemove", trackSelectionPointer, true);
      document.removeEventListener("mouseup", endSelectionDrag, true);
      window.removeEventListener("blur", stopSelectionGesture);
    };
    const scrollSelectionAtEdge = (): void => {
      if (selectionGestureActive && selectionScrollDirection && terminal.buffer.active.type === "normal") {
        terminal.scrollLines(selectionScrollDirection);
      }
    };
    // Moving toward an edge and reaching its band. A press already inside that band (the prompt
    // above tmux's status line, the first rows) must leave the screen, so a small wobble while
    // selecting a word there stays on the live terminal.
    const headsPastEdge = (y: number, bounds: DOMRect): boolean => {
      const towardTop = y < selectionStartY && y <= bounds.top + selectionEdgeSizePx;
      const towardBottom = y > selectionStartY && y >= bounds.bottom - selectionEdgeSizePx;
      if (towardTop) return selectionStartY > bounds.top + selectionEdgeSizePx || y < bounds.top;
      if (towardBottom) return selectionStartY < bounds.bottom - selectionEdgeSizePx || y > bounds.bottom;
      return false;
    };
    const trackSelectionPointer = (event: MouseEvent): void => {
      if (!selectionGestureActive || replayedSelectionMoves.has(event)) return;
      selectionPointer = {
        clientX: event.clientX,
        clientY: event.clientY,
        altKey: event.altKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        shiftKey: event.shiftKey,
      };
      const bounds = container.querySelector<HTMLElement>(".xterm-screen")?.getBoundingClientRect();
      if (
        bounds &&
        bounds.height > 0 &&
        bounds.width > 0 &&
        terminal.buffer.active.type === "alternate" &&
        historySourceEnabledRef.current &&
        !historyDragRef.current &&
        Math.abs(event.clientY - selectionStartY) >= 4 &&
        headsPastEdge(event.clientY, bounds)
      ) {
        // The vertical edge alone decides, so a drag leaving the window diagonally still continues.
        beginHistoryDrag(event, bounds);
        return;
      }
      // xterm already scrolls while the pointer is outside the screen. Only
      // help within the edge band, or both timers would accelerate the drag.
      selectionScrollDirection =
        bounds &&
        bounds.height > 0 &&
        Math.hypot(event.clientX - selectionStartX, event.clientY - selectionStartY) >= 4 &&
        terminal.buffer.active.type === "normal"
          ? event.clientY >= bounds.top && event.clientY < bounds.top + selectionEdgeSizePx
            ? -1
            : event.clientY <= bounds.bottom && event.clientY > bounds.bottom - selectionEdgeSizePx
              ? 1
              : 0
          : 0;
      if (selectionScrollDirection && selectionScrollTimer === undefined) {
        selectionScrollTimer = window.setInterval(scrollSelectionAtEdge, selectionEdgeScrollIntervalMs);
      } else if (!selectionScrollDirection && selectionScrollTimer !== undefined) {
        window.clearInterval(selectionScrollTimer);
        selectionScrollTimer = undefined;
      }
    };
    const trackHistoryDrag = (event: MouseEvent): void => {
      const drag = historyDragRef.current;
      if (!drag?.active) return;
      drag.clientX = event.clientX;
      drag.clientY = event.clientY;
      // The drag now belongs to the history panel: keep it from xterm's selection
      // and from the remote program's mouse reports.
      event.stopPropagation();
      event.preventDefault();
    };
    const endHistoryDrag = (event?: MouseEvent): void => {
      if (event && event.button !== 0) return;
      if (historyDragRef.current) historyDragRef.current.active = false;
      document.removeEventListener("mousemove", trackHistoryDrag, true);
      document.removeEventListener("mouseup", endHistoryDrag, true);
      window.removeEventListener("blur", cancelHistoryDrag);
    };
    const cancelHistoryDrag = (): void => endHistoryDrag();
    const beginHistoryDrag = (event: MouseEvent, bounds: DOMRect): void => {
      // tmux keeps the alternate screen's scrollback, not xterm. Carry the drag
      // into a read-only copy of that history instead of sending the program keys.
      const buffer = terminal.buffer.active;
      const rowAt = (y: number): number =>
        Math.max(0, Math.min(terminal.rows - 1, Math.floor(((y - bounds.top) / bounds.height) * terminal.rows)));
      const lineAt = (row: number): string => buffer.getLine(row)?.translateToString(true, 0, terminal.cols) ?? "";
      const cellAt = (x: number): number =>
        Math.max(0, Math.min(terminal.cols, Math.round(((x - bounds.left) / bounds.width) * terminal.cols)));
      // Wide characters take two cells but one string position.
      const columnAt = (row: number, x: number): number =>
        buffer.getLine(row)?.translateToString(false, 0, cellAt(x)).length ?? cellAt(x);
      const anchorRow = rowAt(selectionStartY);
      const edgeRow = rowAt(event.clientY);
      const inward = event.clientY < selectionStartY ? 1 : -1;
      historyDragRef.current = {
        anchorLine: lineAt(anchorRow),
        anchorColumn: columnAt(anchorRow, selectionStartX),
        // A blank or status row at the edge may not be in tmux's history; fall back inward.
        edgeLines: Array.from({ length: 4 }, (_, offset) => {
          const row = Math.max(0, Math.min(terminal.rows - 1, edgeRow + offset * inward));
          return { text: lineAt(row), column: columnAt(row, event.clientX) };
        }),
        clientX: event.clientX,
        clientY: event.clientY,
        active: true,
      };
      stopSelectionGesture();
      terminal.clearSelection();
      document.addEventListener("mousemove", trackHistoryDrag, true);
      document.addEventListener("mouseup", endHistoryDrag, true);
      window.addEventListener("blur", cancelHistoryDrag);
      void openHistoryRef.current(true);
    };
    const startSelectionGesture = (x: number, y: number): void => {
      if (selectionGestureActive) return;
      selectionGestureActive = true;
      selectionStartX = x;
      selectionStartY = y;
      document.addEventListener("mousemove", trackSelectionPointer, true);
      document.addEventListener("mouseup", endSelectionDrag, true);
      window.addEventListener("blur", stopSelectionGesture);
    };
    const routeSelectionDragMove = (event: MouseEvent): void => {
      if (!selectionDragActive || dispatchingSelectionMove || event.target === document) return;
      // Feed xterm's document-level selection listener without also reporting
      // this movement to the remote program's drag/any-motion mouse handler.
      event.stopPropagation();
      dispatchingSelectionMove = true;
      const releaseMute = pushMouseReportMute();
      try {
        const replay = new MouseEvent("mousemove", {
          bubbles: true,
          buttons: event.buttons || 1,
          clientX: event.clientX,
          clientY: event.clientY,
          altKey: event.altKey,
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey,
          shiftKey: event.shiftKey,
        });
        replayedSelectionMoves.add(replay);
        document.dispatchEvent(replay);
      } finally {
        releaseMute();
        dispatchingSelectionMove = false;
      }
    };
    const endSelectionDrag = (event: MouseEvent): void => {
      if (event.button !== 0) return;
      selectionDragActive = false;
      document.removeEventListener("mousemove", routeSelectionDragMove, true);
      stopSelectionGesture();
    };
    const startSelectionDrag = (x: number, y: number): void => {
      selectionDragActive = true;
      startSelectionGesture(x, y);
      document.addEventListener("mousemove", routeSelectionDragMove, true);
    };
    const replayMouseDown = (event: MouseEvent, forceSelection: boolean, detail = event.detail || 1): void => {
      const target = event.target;
      if (!(target instanceof Element) || !target.isConnected) return;
      if (forceSelection) startSelectionDrag(event.clientX, event.clientY);
      replayingMouseDown = true;
      try {
        target.dispatchEvent(
          new MouseEvent("mousedown", {
            bubbles: true,
            cancelable: true,
            button: event.button,
            buttons: event.buttons || 1,
            detail,
            clientX: event.clientX,
            clientY: event.clientY,
            altKey: forceSelection || event.altKey,
            ctrlKey: event.ctrlKey,
            metaKey: event.metaKey,
            shiftKey: event.shiftKey,
          }),
        );
      } finally {
        replayingMouseDown = false;
      }
    };
    const clearPendingMouseDown = (): void => {
      pendingMouseDown = undefined;
      document.removeEventListener("mousemove", handlePendingMouseMove, true);
      document.removeEventListener("mouseup", handlePendingMouseUp, true);
    };
    const handlePendingMouseMove = (event: MouseEvent): void => {
      const press = pendingMouseDown;
      if (!press) return;
      // Some macOS drag events report buttons=0 while the primary button is held.
      if (Math.hypot(event.clientX - press.clientX, event.clientY - press.clientY) < 4) return;
      clearPendingMouseDown();
      lastClick = undefined;
      // xterm's forced-selection modifier is consumed locally even while tmux owns the mouse.
      // Replay before routing this move to xterm's document-level selection listener.
      replayMouseDown(press, true);
      routeSelectionDragMove(event);
      // The pointer tracker was added during this event, so it would miss it: a
      // fast drag can reach the screen's edge on its very first move.
      trackSelectionPointer(event);
    };
    const handlePendingMouseUp = (event: MouseEvent): void => {
      if (event.button !== 0) return;
      const press = pendingMouseDown;
      clearPendingMouseDown();
      if (press) {
        // Let the original mouseup reach xterm after its remote mousedown handler is installed.
        replayMouseDown(press, false);
        lastClick = { x: press.clientX, y: press.clientY, time: Date.now() };
      }
    };
    let linkPress: MouseEvent | undefined;
    let muteLinkRelease = false;
    const pendingMouseMutes = new Set<() => void>();
    const muteMouseReport = (type: "mousedown" | "mouseup"): void => {
      const releaseMute = pushMouseReportMute();
      let restored = false;
      let timer: number | undefined;
      const restore = (): void => {
        if (restored) return;
        restored = true;
        if (timer !== undefined) window.clearTimeout(timer);
        pendingMouseMutes.delete(restore);
        document.removeEventListener(type, restore);
        releaseMute();
      };
      // Keep Linkifier2's original event, while preventing the TUI from redrawing
      // the link or clearing a selection in response to a remote mouse report.
      // Never use queueMicrotask: Chromium drains microtasks between individual
      // listeners of a trusted DOM event, before xterm's bubble listener runs.
      pendingMouseMutes.add(restore);
      document.addEventListener(type, restore, { once: true });
      timer = window.setTimeout(restore, 0);
    };
    const moveLinkPress = (event: MouseEvent): void => {
      linkGesture.move(event);
      if (!linkPress || linkGesture.canActivate(event)) return;
      const press = linkPress;
      linkPress = undefined;
      // The original press reached Linkifier2. Only a drag needs a forced local selection.
      replayMouseDown(press, true);
      routeSelectionDragMove(event);
      trackSelectionPointer(event);
    };
    const endLinkPress = (event: MouseEvent): void => {
      if (event.button !== 0) return;
      linkGesture.end(event);
      if (muteLinkRelease) muteMouseReport("mouseup");
      muteLinkRelease = false;
      linkPress = undefined;
      document.removeEventListener("mousemove", moveLinkPress, true);
      document.removeEventListener("mouseup", endLinkPress, true);
    };
    const resetLinkGesture = (): void => {
      linkGesture.reset();
      muteLinkRelease = false;
      linkPress = undefined;
      document.removeEventListener("mousemove", moveLinkPress, true);
      document.removeEventListener("mouseup", endLinkPress, true);
    };
    const handleContainerMouseLeave = (): void => {
      if (!linkPress) linkGesture.leave();
    };
    const routePrimaryMouseDown = (event: MouseEvent): void => {
      if (!replayingMouseDown && event.button === 0) linkGesture.begin(event);
      if (
        !replayingMouseDown &&
        event.button === 0 &&
        !event.altKey &&
        !event.ctrlKey &&
        (linkGesture.hovered || event.metaKey)
      ) {
        cancelFullScreenSelection();
        terminal.clearSelection();
        muteLinkRelease = linkGesture.hovered;
        if (muteLinkRelease) muteMouseReport("mousedown");
        linkPress = event;
        document.addEventListener("mousemove", moveLinkPress, true);
        document.addEventListener("mouseup", endLinkPress, true);
        return;
      }
      if (
        event.button === 0 &&
        event.target instanceof Element &&
        event.target.closest(".xterm-screen") &&
        startFullScreenSelection(event)
      )
        return;
      if (fullScreenSelection) cancelFullScreenSelection();
      if (event.button === 0 && event.altKey && terminal.modes.mouseTrackingMode !== "none") {
        startSelectionDrag(event.clientX, event.clientY);
      }
      if (
        replayingMouseDown ||
        event.button !== 0 ||
        event.altKey ||
        terminal.modes.mouseTrackingMode === "none" ||
        !(event.target instanceof Element) ||
        !event.target.closest(".xterm-screen")
      ) {
        if (
          event.button === 0 &&
          terminal.modes.mouseTrackingMode === "none" &&
          event.target instanceof Element &&
          event.target.closest(".xterm-screen")
        ) {
          startSelectionGesture(event.clientX, event.clientY);
        }
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      // Some host/event paths reset detail to 1 for each press. Keep the
      // second press local so tmux cannot interpret it as DoubleClick1Pane
      // and enter copy mode instead of selecting a word in xterm.
      const previousClick = lastClick;
      const isDoubleClick =
        event.detail >= 2 ||
        Boolean(
          previousClick &&
            Date.now() - previousClick.time <= doubleClickIntervalMs &&
            Math.hypot(event.clientX - previousClick.x, event.clientY - previousClick.y) <= doubleClickDistancePx,
        );
      if (isDoubleClick) {
        lastClick = { x: event.clientX, y: event.clientY, time: Date.now() };
        replayMouseDown(event, true, event.detail >= 2 ? event.detail : 2);
        return;
      }
      clearPendingMouseDown();
      cancelFullScreenSelection();
      stopSelectionGesture();
      pendingMouseDown = event;
      document.addEventListener("mousemove", handlePendingMouseMove, true);
      document.addEventListener("mouseup", handlePendingMouseUp, true);
    };
    let releaseHoverMute: (() => void) | undefined;
    let hoverRestoreTimer: number | undefined;
    const finishHoverMove = (): void => {
      if (hoverRestoreTimer !== undefined) {
        window.clearTimeout(hoverRestoreTimer);
        hoverRestoreTimer = undefined;
      }
      const release = releaseHoverMute;
      releaseHoverMute = undefined;
      preservingHoverSelection = false;
      release?.();
    };
    const preserveSelectionOnMouseMove = (event: MouseEvent): void => {
      // Keep Linkifier2's hover detection running, but discard any-motion reports that
      // would count as remote input and clear a retained local selection.
      const shouldPreserve =
        !selectionDragActive &&
        !pendingMouseDown &&
        event.buttons === 0 &&
        terminal.modes.mouseTrackingMode === "any" &&
        terminal.hasSelection();
      if (!shouldPreserve) return;
      if (!preservingHoverSelection) {
        preservingHoverSelection = true;
        releaseHoverMute = pushMouseReportMute();
      }
      // Use a macrotask fallback instead of queueMicrotask: Chromium drains microtasks
      // between individual listeners of a trusted mousemove, which would unmute stdin
      // before xterm's bubble listener runs and let the hover report wipe the selection.
      if (hoverRestoreTimer === undefined) hoverRestoreTimer = window.setTimeout(finishHoverMove, 0);
    };
    container.addEventListener("copy", handleCopy, true);
    container.addEventListener("keydown", handleCopyKeyDown, true);
    container.addEventListener("keydown", handleFindKeyDown, true);
    container.addEventListener("keydown", handleCommandKeyDown, true);
    container.addEventListener("keydown", handleImageShortcut, true);
    container.addEventListener("paste", handlePaste, true);
    container.addEventListener("mousedown", routePrimaryMouseDown, true);
    container.addEventListener("mousemove", preserveSelectionOnMouseMove, true);
    container.addEventListener("mousemove", finishHoverMove);
    container.addEventListener("mouseleave", handleContainerMouseLeave);
    const linkResizeReset = terminal.onResize?.(() => {
      screenCapture.invalidate();
      resetLinkGesture();
    });
    window.addEventListener("blur", resetLinkGesture);
    window.addEventListener("resize", resetLinkGesture);
    let dragTimer: number | undefined;
    const resizeObserver = new ResizeObserver(([entry]) => {
      if (!entry || !activeRef.current) return;
      const { width, height } = entry.contentRect;
      resize.observe(width, height);
      if (!workspace) return;
      // Keep activation, snapshot resizing and font fitting on the existing
      // controller. Settle a workspace drag at 100ms, cancelling its longer
      // standalone timer. SessionTerminalView deduplicates the final PTY grid.
      window.clearTimeout(dragTimer);
      if (width > 0 && height > 0) {
        dragTimer = window.setTimeout(() => {
          if (activeRef.current && connectionIdRef.current) resize.sync(false, true);
        }, TERMINAL_RESIZE_DELAY);
      }
    });
    resizeObserver.observe(container);

    let resolutionQuery: MediaQueryList | undefined;
    let watchedPixelRatio = window.devicePixelRatio;

    const scheduleViewportRefit = (): void => {
      // Share one trailing update with ResizeObserver. Fitting xterm on every
      // frame but delaying only the PTY notification still corrupts redraws.
      if (watchedPixelRatio !== window.devicePixelRatio) watchResolution();
      resize.schedule(true);
    };

    const handleVisibilityChange = (): void => {
      if (document.visibilityState === "visible") {
        scheduleViewportRefit();
        if (activeRef.current) {
          syncTerminalViewport(terminal);
          if (!paintTerminalNow(terminal)) repaint(terminal);
        }
      } else {
        writer.flush();
      }
    };
    const watchResolution = (): void => {
      resolutionQuery?.removeEventListener?.("change", scheduleViewportRefit);
      watchedPixelRatio = window.devicePixelRatio;
      if (typeof window.matchMedia !== "function") {
        resolutionQuery = undefined;
        return;
      }
      resolutionQuery = window.matchMedia(`(resolution: ${watchedPixelRatio}dppx)`);
      resolutionQuery.addEventListener?.("change", scheduleViewportRefit);
    };

    watchResolution();
    // Chromium viewport emulation can change scale without firing either browser event.
    const scaleCheck = terminal.onRender?.(() => {
      if (watchedPixelRatio !== window.devicePixelRatio) scheduleViewportRefit();
    });
    window.addEventListener("resize", scheduleViewportRefit);
    window.addEventListener("focus", scheduleViewportRefit);
    window.visualViewport?.addEventListener("resize", scheduleViewportRefit);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    // A freshly opened terminal becomes available after its first layout effect.
    restoreActivationRef.current?.();

    return () => {
      detachFontMetrics();
      const hidden = hiddenIntentRef.current;
      if (parkedScroll && connectionIdRef.current && hidden?.mode === "reading") {
        parkedScroll.current = { connectionId: connectionIdRef.current, intent: hidden };
      }
      writerRef.current = null;
      liveRedrawGuardRef.current = null;
      liveRedrawGuard.dispose();
      resize.dispose();
      writer.dispose();
      window.removeEventListener("resize", scheduleViewportRefit);
      window.removeEventListener("focus", scheduleViewportRefit);
      window.visualViewport?.removeEventListener("resize", scheduleViewportRefit);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      scaleCheck?.dispose();
      resolutionQuery?.removeEventListener?.("change", scheduleViewportRefit);
      window.clearTimeout(dragTimer);
      resizeObserver.disconnect();
      clearPendingMouseDown();
      stopSelectionGesture();
      endHistoryDrag();
      finishHoverMove();
      for (const restore of [...pendingMouseMutes]) restore();
      if (coreMouseService && originalTriggerMouseEvent) coreMouseService.triggerMouseEvent = originalTriggerMouseEvent;
      if (selectionService && originalDisableSelection) selectionService.disable = originalDisableSelection;
      document.removeEventListener("mousemove", routeSelectionDragMove, true);
      container.removeEventListener("keydown", optionKey, true);
      container.removeEventListener("keyup", optionKey, true);
      window.removeEventListener("blur", resetOption);
      container.removeEventListener("mousedown", beginCopySelection, true);
      document.removeEventListener("mouseup", copyAfterSelection);
      container.removeEventListener("mousedown", preserveContextSelection, true);
      container.removeEventListener("contextmenu", handleContextMenu, true);
      container.removeEventListener("contextmenu", rightClickPaste);
      container.removeEventListener("copy", handleCopy, true);
      container.removeEventListener("keydown", handleCopyKeyDown, true);
      container.removeEventListener("keydown", handleFindKeyDown, true);
      container.removeEventListener("keydown", handleCommandKeyDown, true);
      resetMarks.dispose();
      commandMarks.dispose();
      restoreMarksRef.current = null;
      historyCutRef.current?.dispose();
      historyCutRef.current = undefined;
      setLayeredSnapshot(null);
      container.removeEventListener("keydown", handleImageShortcut, true);
      container.removeEventListener("paste", handlePaste, true);
      container.removeEventListener("mousedown", routePrimaryMouseDown, true);
      container.removeEventListener("mousemove", preserveSelectionOnMouseMove, true);
      container.removeEventListener("mousemove", finishHoverMove);
      container.removeEventListener("mouseleave", handleContainerMouseLeave);
      window.removeEventListener("blur", resetLinkGesture);
      window.removeEventListener("resize", resetLinkGesture);
      linkResizeReset?.dispose();
      linkGesture.reset();
      linkGestureRef.current = null;
      document.removeEventListener("mousemove", moveLinkPress, true);
      document.removeEventListener("mouseup", endLinkPress, true);
      container.removeEventListener("wheel", routePageWheel, true);
      container.removeEventListener("wheel", noteWheel, true);
      if (scrollFrame !== undefined) cancelAnimationFrame(scrollFrame);
      input.dispose();
      keyInput.dispose();
      container.removeEventListener("input", textInput, true);
      container.removeEventListener("compositionstart", startComposition, true);
      container.removeEventListener("compositionend", endComposition, true);
      container.removeEventListener("compositionend", textInput, true);
      osc52.dispose();
      binaryInput.dispose();
      cancelFullScreenSelection();
      releasedSelection.clear();
      selectionChange?.dispose();
      cancelFullScreenSelectionRef.current = () => undefined;
      fullScreenSelectionLayer.remove();
      parsedOutput.dispose();
      screenCapture.dispose();
      synchronizedOutput?.dispose();
      if (synchronizedOutputRef.current === synchronizedOutput) synchronizedOutputRef.current = null;
      imeCompositionLayout.dispose();
      imeInputGuard?.dispose();
      imeInputGuardRef.current = null;
      imeTrace?.dispose();
      viewportScroll?.dispose();
      scroll.dispose();
      osc8Links.dispose();
      webLinks.dispose();
      fileLinks.dispose();
      fit.dispose();
      search.dispose();
      searchAddonRef.current = null;
      // An open search bar would keep driving this disposed addon after a rebuild.
      setSearchOpen(false);
      setContextMenu(null);
      // Dropping WebGL restores the DOM renderer while xterm is still alive.
      dropGpuRenderer(terminal);
      untrace?.();
      disposeTerminalSafely(terminal);
      terminalRef.current = null;
      pasteTextRef.current = () => undefined;
      callbacksRef.current.onContextReader?.(null);
      callbacksRef.current.onPasteCapability?.(null);
      resizeRef.current = null;
      fitRef.current = null;
      snapshotTerminalRef.current = null;
      leftAtRef.current?.dispose();
      leftAtRef.current = undefined;
      hiddenIntentRef.current = undefined;
      if (scrollbarHideTimerRef.current !== undefined) {
        window.clearTimeout(scrollbarHideTimerRef.current);
        scrollbarHideTimerRef.current = undefined;
      }
      const activeConnectionId = connectionIdRef.current;
      if (closeOnUnmount && activeConnectionId) callbacksRef.current.onClose?.(activeConnectionId);
    };
  }, [closeOnUnmount]);

  // Whether the window is on screen. Electron reports a minimized or hidden window (and on macOS a
  // fully covered one) as a hidden page, unless background throttling is off, which Moshi keeps on.
  const [pageVisible, setPageVisible] = useState(() => document.visibilityState !== "hidden");
  useEffect(() => {
    const update = (): void => setPageVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);

  // While shown, ask now and every few seconds whether the wheel pages the program in front.
  useEffect(() => {
    if (!active || !pageVisible || !connectionId) return;
    const ask = (): void => {
      const reader = pageWheelProbeRef.current;
      if (reader) pageWheelRoute.ask(reader);
    };
    ask();
    const timer = window.setInterval(ask, 4_000);
    askPageWheelRef.current = ask;
    return () => {
      window.clearInterval(timer);
      askPageWheelRef.current = () => undefined;
      // Hidden (another tab, or the window minimized), or another connection: the program may
      // change unseen (inside tmux the screen stays alternate when it exits), so paging waits for
      // a probe asked after it is shown again; answers to probes asked before are ignored.
      pageWheelRoute.expire();
    };
  }, [active, pageVisible, connectionId]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) return;
    terminal.options.theme = resolvedTheme;
    terminal.options.minimumContrastRatio = skinAppearance
      ? 4.5
      : resolveTerminalMinimumContrastRatio(
          resolvedTheme.background,
          colorScheme,
          preferences.terminalMinimumContrastRatio,
        );
    terminal.options.wordSeparator = preferences.terminalWordSeparator || TERMINAL_DEFAULT_WORD_SEPARATOR;
    terminal.options.fontFamily = resolvedFontFamily;
    terminal.options.fontSize = terminalFontSize;
    terminal.options.fontWeight = preferences.terminalFontWeight;
    terminal.options.fontWeightBold = preferences.terminalFontWeightBold;
    terminal.options.lineHeight = preferences.terminalLineHeight;
    terminal.options.cursorStyle = preferences.terminalCursorStyle;
    terminal.options.cursorBlink = preferences.terminalCursorBlink;
    terminal.options.scrollOnUserInput = preferences.terminalScrollOnInput;
    terminal.options.scrollback = scrollback;
    terminal.options.scrollSensitivity = preferences.terminalScrollSensitivity;
    terminal.options.fastScrollSensitivity = preferences.terminalFastScrollSensitivity;
    terminal.options.macOptionIsMeta =
      preferences.terminalMacOptionAsAlt === "both" ||
      (preferences.terminalMacOptionAsAlt === "auto" && autoOptionIsMeta);
    const animationFrame = requestAnimationFrame(() => {
      resizeRef.current?.sync(true);
    });
    return () => cancelAnimationFrame(animationFrame);
  }, [
    closeOnUnmount,
    resolvedFontFamily,
    resolvedTheme,
    terminalFontSize,
    skinAppearance,
    colorScheme,
    scrollback,
    preferences.terminalFontWeight,
    preferences.terminalFontWeightBold,
    preferences.terminalLineHeight,
    preferences.terminalCursorStyle,
    preferences.terminalCursorBlink,
    preferences.terminalScrollOnInput,
    preferences.terminalScrollSensitivity,
    preferences.terminalFastScrollSensitivity,
    preferences.terminalMacOptionAsAlt,
    autoOptionIsMeta,
    preferences.terminalPadding,
    preferences.terminalPaddingX,
    preferences.terminalPaddingY,
    preferences.terminalMinimumContrastRatio,
    preferences.terminalWordSeparator,
  ]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (terminal) notifyXtermFontMetricsChanged(terminal);
  }, [resolvedFontFamily, terminalFontSize, preferences.terminalFontWeight, preferences.terminalFontWeightBold]);

  useEffect(() => {
    const terminal = terminalRef.current,
      container = containerRef.current;
    if (!terminal || !container || !skinAppearance) return;
    return followTerminalSkinCells(terminal, container, skinAppearance.base);
  }, [skinAppearance, closeOnUnmount, scrollback]);

  // WebGL for the terminal in front, kept for a while once it goes to the background (see
  // terminal-gpu). A skin needs the DOM renderer: it clears dark cell backgrounds span by span so
  // the art shows through, which a canvas cannot do; GPU off in settings drops it too.
  const gpuMode = skinAppearance || terminalGpu === "off" ? "drop" : active ? "show" : "keep";
  const gpuShownInLayoutRef = useRef(false);
  const gpuHiddenByCleanupRef = useRef(false);
  useLayoutEffect(() => {
    const terminal = terminalRef.current;
    if (gpuMode !== "show" || !terminal) {
      gpuShownInLayoutRef.current = false;
      return;
    }
    // Unpause xterm's RenderService and claim/attach WebGL before activation fit and
    // before Frame 0 composites, so evicted WebGL tabs never flash a blank canvas.
    resumeTerminalRenderer(terminal);
    markGpuRendererShown(terminal);
    gpuHiddenByCleanupRef.current = false;
    let stopWatching: (() => void) | undefined;
    showGpuRenderer(
      terminal,
      () => {
        stopWatching?.();
        if (!activeRef.current) return;
        resizeRef.current?.rendererChanged();
        stopWatching = watchCanvasScale(terminal);
      },
      terminalGpu === "on",
    );
    // A retained renderer can resume without an attach callback.
    stopWatching ??= watchCanvasScale(terminal);
    gpuShownInLayoutRef.current = true;
    return () => {
      stopWatching?.();
    };
  }, [gpuMode, terminalGpu, closeOnUnmount]);
  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) return;
    if (gpuMode === "drop") {
      dropGpuRenderer(terminal);
      return;
    }
    if (gpuMode === "keep") return;
    let stopWatching: (() => void) | undefined;
    if (gpuShownInLayoutRef.current) {
      gpuShownInLayoutRef.current = false;
      if (gpuHiddenByCleanupRef.current) {
        gpuHiddenByCleanupRef.current = false;
        markGpuRendererShown(terminal);
      }
    } else {
      showGpuRenderer(
        terminal,
        () => {
          stopWatching?.();
          if (!activeRef.current) return;
          resizeRef.current?.rendererChanged();
          stopWatching = watchCanvasScale(terminal);
        },
        terminalGpu === "on",
      );
      // A retained renderer can resume without an attach callback.
      stopWatching ??= watchCanvasScale(terminal);
    }
    return () => {
      stopWatching?.();
      gpuHiddenByCleanupRef.current = true;
      hideGpuRenderer(terminal, gpuCanvasDevicePixels(terminal));
    };
  }, [gpuMode, terminalGpu, closeOnUnmount]);

  const ligatures = ligaturesEnabled(terminalLigatures, resolvedFontFamily);
  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal || !ligatures) return;
    return attachLigatures(terminal, () => repaint(terminal));
  }, [ligatures, resolvedFontFamily, closeOnUnmount, scrollback]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal || !terminalInlineImages) return;
    return attachInlineImages(terminal);
  }, [terminalInlineImages, closeOnUnmount, scrollback]);

  // Keep the same recovery attempt (and retry budget) across floating connection changes.
  const recoverySource = connectionId && (onReattach ?? connectionId);
  useEffect(() => {
    setDeliveryStatus("live");
    if (!recoverySource) return;
    const recovery = new TerminalRecovery(recoverySource, subscriptionGeneration, (next) => {
      if (next === "degraded") setRestoring(false);
      // Do not flash a warning on a normal remount. Once degraded, keep the
      // warning visible through a manual retry until xterm applies the reset.
      setDeliveryStatus((current) => (next === "restoring" && current === "live" ? current : next));
    });
    recovery.setActive(recoveryActive);
    recoveryRef.current = recovery;
    return () => {
      recovery.dispose();
      recoveryRef.current = null;
    };
  }, [recoverySource, subscriptionGeneration]);

  useEffect(() => {
    recoveryRef.current?.setActive(recoveryActive);
  }, [recoveryActive]);

  // App delegates the redraw of a parked delivery to the view. A retained
  // grid does not remount, so resume that delivery explicitly, once.
  useEffect(() => {
    if (deliveryParked && !recoveryActive) parkedDelivery.current = connectionId;
    if (parkedDelivery.current !== connectionId) parkedDelivery.current = null;
    if (!deliveryParked && recoveryActive && parkedDelivery.current) {
      parkedDelivery.current = null;
      recoveryRef.current?.restore(false);
    }
  }, [connectionId, deliveryParked, recoveryActive]);

  useEffect(
    () =>
      subscribeData((chunk) => {
        const terminal = terminalRef.current;
        const writer = writerRef.current;
        const discarded = !terminal || !writer || chunk.connectionId !== connectionIdRef.current;
        const hidden = document.visibilityState === "hidden";
        if ((discarded || hidden) && chunk.ack) acknowledge(chunk.connectionId, chunk.ack.chars, chunk.ack.epoch);
        if (discarded) return;
        // Preserve the received tail for exit diagnostics, even if the last write is waiting for a frame.
        if (chunk.data.length >= 4_096) recentOutputRef.current = chunk.data.slice(-4_096);
        else {
          const recent = recentOutputRef.current;
          recentOutputRef.current = (recent.length >= 8_192 ? recent.slice(-4_096) : recent) + chunk.data;
        }
        const onResult = recoveryRef.current?.receive(chunk);
        const packet = hidden && chunk.ack ? { ...chunk, ack: undefined } : chunk;
        if (!chunk.reset) {
          liveRedrawGuardRef.current?.inspectChunk(chunk.data);
          writer.enqueue(packet, undefined, (parsed) => {
            onResult?.(parsed);
            liveRedrawGuardRef.current?.onChunkParsed(writer.hasMoreQueued);
          });
          return;
        }

        liveRedrawGuardRef.current?.onReset();
        if (activeRef.current) liveRedrawGuardRef.current?.arm();
        const generation = ++resetGenerationRef.current;
        let finishSnapshot: (() => void) | undefined;
        let releaseReplay: (() => void) | undefined;
        let intent: ScrollIntent | undefined;
        let replayScrollGeneration: number;
        let finished = false;
        writer.enqueue(
          { ...packet, data: "\x18\x1bc" + chunk.data },
          {
            progress() {
              recoveryRef.current?.parsedSlice(chunk);
            },
            before() {
              if (terminalRef.current !== terminal) return;
              // A warm snapshot may start long after activation consumed its marker. Read the
              // current viewport here so intervening user navigation wins, even on a late reset.
              const parked = parkedScroll?.current;
              intent =
                parked?.connectionId === chunk.connectionId && !scrollGeneration.current
                  ? parked.intent
                  : (hiddenIntentRef.current ?? captureScrollIntent(terminal));
              replayScrollGeneration = scrollGeneration.current;
              snapshotTerminalRef.current = terminal;
              releaseReplay = holdSnapshotViewport(terminal, synchronizedOutputRef.current ?? undefined);
              const size = chunk.snapshotSize;
              const resize = resizeRef.current;
              if (!size || !resize) return;
              // xterm may still own a write from before the page was hidden.
              terminal.write("", () => {
                if (finished || terminalRef.current !== terminal) return;
                if (replayScrollGeneration !== scrollGeneration.current) {
                  intent = captureScrollIntent(terminal);
                  replayScrollGeneration = scrollGeneration.current;
                }
                finishSnapshot = resize.beginSnapshot(size.columns, size.rows);
              });
            },
            after(parsed) {
              finished = true;
              try {
                if (
                  parsed &&
                  !hasTerminalGap(chunk) &&
                  terminalRef.current === terminal &&
                  connectionIdRef.current === chunk.connectionId
                ) {
                  if (chunk.snapshotCommandMarks) restoreMarksRef.current?.(chunk.snapshotCommandMarks);
                  if (resetGenerationRef.current === generation) {
                    if (chunk.restoreLayer === "viewport" && chunk.snapshotId && chunk.hasOlderHistory !== false) {
                      const normal = terminal.buffer.normal;
                      // The marker follows reflow and is disposed when the first replayed row is trimmed.
                      const cut =
                        terminal.buffer.active.type === "normal" && normal.length >= (chunk.snapshotTailLines ?? 1)
                          ? terminal.registerMarker(-normal.baseY - normal.cursorY)
                          : undefined;
                      historyCutRef.current = cut;
                      setLayeredSnapshot({ connectionId: chunk.connectionId, snapshotId: chunk.snapshotId, cut });
                    } else {
                      setLayeredSnapshot(null);
                    }
                  }
                  if (import.meta.env.DEV) {
                    console.debug("[terminal] redrawn from the main process's mirror", {
                      connectionId: chunk.connectionId,
                      mouseTracking: terminal.modes.mouseTrackingMode,
                      mouseEncoding: mouseEncodingOf(terminal),
                    });
                  }
                } else if (
                  resetGenerationRef.current === generation &&
                  connectionIdRef.current === chunk.connectionId
                ) {
                  setLayeredSnapshot(null);
                }
                finishSnapshot?.();
                if (snapshotTerminalRef.current === terminal) snapshotTerminalRef.current = null;
                if (
                  parsed &&
                  intent &&
                  terminalRef.current === terminal &&
                  connectionIdRef.current === chunk.connectionId
                ) {
                  if (parkedScroll) parkedScroll.current = undefined;
                  syncRedrawnViewport(
                    terminal,
                    replayScrollGeneration === scrollGeneration.current ? intent : undefined,
                  );
                }
                if (intent && writerRef.current === writer) restoreActivationRef.current?.();
              } finally {
                releaseReplay?.();
                releaseReplay = undefined;
                if (writerRef.current === writer && connectionIdRef.current === chunk.connectionId) {
                  if (activeRef.current && terminalRef.current === terminal) liveRedrawGuardRef.current?.arm();
                  setRestoring(false);
                }
              }
            },
          },
          onResult,
        );
      }, connectionId),
    [connectionId, subscribeData],
  );

  useEffect(() => {
    if (!subscribeExit) return;
    return subscribeExit((exitedConnectionId, reason, exitCode?: number) => {
      if (exitedConnectionId !== connectionIdRef.current) return;
      liveRedrawGuardRef.current?.onReset();
      setRestoring(false);
      recoveryRef.current?.dispose();
      recoveryRef.current = null;
      setDeliveryStatus("live");
      resetGenerationRef.current += 1;
      historyCutRef.current?.dispose();
      historyCutRef.current = undefined;
      setLayeredSnapshot(null);
      const interrupted = reason !== undefined && reason !== "process-exit";
      interruptedConnectionRef.current = interrupted ? exitedConnectionId : null;
      processExited.current = reason === "process-exit";
      const code = Number.isInteger(exitCode)
        ? language === "zh-CN"
          ? `（代码 ${exitCode}）`
          : ` (code ${exitCode})`
        : "";
      const prompt = language === "zh-CN" ? `已退出${code}，按回车重新打开` : `Exited${code}. Press Enter to reopen`;
      const message =
        reason === "route-changed"
          ? "[Switching connection route…]"
          : interrupted
            ? "[Connection interrupted. Reconnecting…]"
            : processExited.current && callbacksRef.current.onReady
              ? prompt
              : "[Terminal session ended]";
      // Only legacy SSH/tmux exits need to infer a permanent error from terminal text.
      const issue = reason ? undefined : detectPermanentReconnectIssue(recentOutputRef.current.slice(-4_096));
      if (issue) setReconnectIssue(issue);
      writerRef.current?.enqueue({
        connectionId: exitedConnectionId,
        data: `${mouseTrackingReset}\r\n\x1b[38;5;244m${message}\x1b[0m\r\n${
          issue ? `\x1b[38;5;214m[${reconnectCopy[language].paused}] ${reconnectCopy[language][issue]}\x1b[0m\r\n` : ""
        }`,
      });
      callbacksRef.current.onExit?.(exitedConnectionId);
    });
  }, [language, subscribeExit]);

  useEffect(() => {
    // A new connection (e.g. after editing the host or picking another tmux
    // session) supersedes the paused-reconnect notice from the old one.
    if (connectionId) setReconnectIssue(undefined);
  }, [connectionId]);

  useEffect(() => {
    const previousConnectionId = previousConnectionIdRef.current;
    if (previousConnectionId !== connectionId) imeInputGuardRef.current?.reset();
    if (previousConnectionId && previousConnectionId !== connectionId) cancelFullScreenSelectionRef.current();
    if (closeOnUnmount && previousConnectionId && previousConnectionId !== connectionId) {
      callbacksRef.current.onClose?.(previousConnectionId);
    }
    previousConnectionIdRef.current = connectionId;
    recentOutputRef.current = "";

    const terminal = terminalRef.current;
    if (!terminal) return;
    if (!connectionId) {
      if (reconnectIssue || reconnectPaused || processExited.current) return;
      let reconnectTimer: number | undefined;
      let announced = interruptedConnectionRef.current === previousConnectionId;
      const retry = (): void => {
        if (!announced && previousConnectionId) {
          writerRef.current?.enqueue({
            connectionId: previousConnectionId,
            data: "\r\n\x1b[38;5;244m[Reconnecting…]\x1b[0m\r\n",
          });
          announced = true;
        }
        resizeRef.current?.retry();
        reconnectTimer = window.setTimeout(retry, reconnectRetryDelayMs);
      };
      reconnectTimer = window.setTimeout(retry, previousConnectionId ? reconnectInitialDelayMs : reconnectRetryDelayMs);
      return () => {
        if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer);
      };
    }
    resizeRef.current?.sync(true);
    adjustViewport(() => terminal.scrollToBottom());
    setShowLatest(false);
    focusShownView();
  }, [closeOnUnmount, connectionId, reconnectIssue, reconnectPaused]);

  // Clear the old hold before activation or subscription can arm the new connection.
  useLayoutEffect(() => {
    if (previousConnectionIdRef.current === connectionId) return;
    composing.current = false;
    if (connectionId) processExited.current = false;
    liveRedrawGuardRef.current?.onReset();
    // openDaemonPty may resize a stale-grid daemon PTY right before attaching, so
    // an incoming SIGWINCH clear-scrollback redraw can arrive right after initial open.
    if (connectionId && activeRef.current) liveRedrawGuardRef.current?.arm();
    if (previousConnectionIdRef.current) setRestoring(false);
  }, [connectionId]);

  useEffect(() => {
    if (!restoring) return;
    // Timeout only while waiting for a missing snapshot. Never expose a
    // partially parsed replay, even on a slow machine.
    const timer = window.setTimeout(() => {
      if (!snapshotTerminalRef.current) setRestoring(false);
    }, 5_000);
    return () => window.clearTimeout(timer);
  }, [restoring]);

  const wasMasked = useRef(restoring);
  useLayoutEffect(() => {
    // A visibility-hidden textarea cannot receive focus during activation.
    // Respect any other control the user focused while waiting for the mirror.
    if (wasMasked.current && !restoring && document.activeElement === document.body) focusShownView();
    wasMasked.current = restoring;
  }, [restoring]);

  // A remounted view fits the pane and subscribes to output before requesting the snapshot.
  useEffect(() => {
    if (!restoreFromMirror || !connectionId) return;
    const recovery = recoveryRef.current;
    if (!recovery) {
      setRestoring(false);
      return;
    }
    try {
      recovery.restore(restoreFromMirror === "park-first");
    } catch {
      // Asynchronous IPC failures already reach degraded through TerminalRecovery's retries.
      recovery.degrade();
    }
  }, []);

  // Keep the creation effect's dependencies in this effect and in the fitRef checks below.
  // Layout runs before passive cleanup, so a rebuild must leave restoreActivationRef pending
  // until the new terminal opens.
  useLayoutEffect(() => {
    if (!active) {
      // Remember a place up in the scrollback, as Terminal.app does when you switch tabs. A marker,
      // not a line number: output in the background drops old lines off a full scrollback.
      if (hiddenIntentRef.current || snapshotTerminalRef.current) return;
      const terminal = terminalRef.current;
      const buffer = terminal?.buffer.active;
      if (terminal) hiddenIntentRef.current = captureScrollIntent(terminal);
      leftAtRef.current =
        terminal && buffer && buffer.viewportY < buffer.baseY
          ? terminal.registerMarker(buffer.viewportY - buffer.baseY - buffer.cursorY)
          : undefined;
      return;
    }
    liveRedrawGuardRef.current?.arm();
    const generation = ++activationGeneration.current;
    let observer: ResizeObserver | undefined;
    const disconnect = (): void => {
      observer?.disconnect();
      observer = undefined;
    };
    const isCurrent = (): boolean => activeRef.current && activationGeneration.current === generation;
    const restore = (width: number, height: number): void => {
      const terminal = terminalRef.current;
      const resize = resizeRef.current;
      const fit = fitRef.current;
      if (!isCurrent() || !terminal || !resize || fit?.closeOnUnmount !== closeOnUnmount) return;
      // Replay can span xterm write slices. Its source grid is needed until the snapshot finishes.
      if (snapshotTerminalRef.current === terminal) return;
      restoreActivationRef.current = null;
      // Unpause xterm's RenderService before fit so resizes and paints are not deferred
      // until IntersectionObserver fires asynchronously after the first frame.
      resumeTerminalRenderer(terminal);
      // xterm measures missing cell metrics on a same-size resize if it was opened while hidden.
      terminal.resize(terminal.cols, terminal.rows);
      // Fit the local grid now, and let the resize controller report the settled grid to the PTY.
      resize.activate(width, height);
      const marker = leftAtRef.current;
      const intent = hiddenIntentRef.current;
      leftAtRef.current = undefined;
      hiddenIntentRef.current = undefined;
      // A marker whose line fell off the top is disposed: go to the oldest line left.
      const line = marker ? (marker.isDisposed ? 0 : marker.line) : undefined;
      marker?.dispose();
      adjustViewport(() => {
        if (line !== undefined && line < terminal.buffer.active.baseY) terminal.scrollToLine(line);
        else if (!marker && intent?.mode === "reading") restoreScrollIntent(terminal, intent);
        else terminal.scrollToBottom();
      });
      // Repair any DOM scrollTop dropped while hidden and paint synchronously before Frame 0.
      syncTerminalViewport(terminal);
      if (!paintTerminalNow(terminal)) repaint(terminal);
      setShowLatest(terminal.buffer.active.viewportY < terminal.buffer.active.baseY);
      focusShownView();
    };
    const restoreWhenVisible = (): void => {
      const container = containerRef.current;
      if (!isCurrent() || !container || fitRef.current?.closeOnUnmount !== closeOnUnmount) return;
      const { width, height } = container.getBoundingClientRect();
      if (width > 0 && height > 0) {
        disconnect();
        restore(width, height);
      } else if (!observer) {
        const pending = new ResizeObserver(([entry]) => {
          if (observer !== pending || !entry || entry.contentRect.width <= 0 || entry.contentRect.height <= 0) return;
          disconnect();
          restore(entry.contentRect.width, entry.contentRect.height);
        });
        observer = pending;
        observer.observe(container);
      }
    };
    restoreActivationRef.current = restoreWhenVisible;
    restoreWhenVisible();
    return () => {
      activationGeneration.current += 1;
      disconnect();
      restoreActivationRef.current = null;
    };
  }, [active, closeOnUnmount]);

  useEffect(() => {
    focusShownView();
    // Only a change of focus moves the keyboard; showing the view is the effect above's.
  }, [takeFocus]);

  const historyLabel = currentSnapshot
    ? searchOpen && liveSearchQuery
      ? language === "zh-CN"
        ? "在完整历史中搜索"
        : "Search full history"
      : language === "zh-CN"
        ? "查看完整历史"
        : "View full history"
    : language === "zh-CN"
      ? "历史复制"
      : "Copy history";
  const historyButton =
    currentSnapshot || historySource ? (
      <button
        className="terminal-view__history-open"
        type="button"
        aria-label={historyLabel}
        title={historyLabel}
        aria-expanded={historyOpen}
        onClick={() => {
          const query = currentSnapshot && searchOpen ? (liveSearchQuery ?? undefined) : undefined;
          if (query) setSearchOpen(false);
          void openHistory(false, currentSnapshot ?? undefined, query);
        }}
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M3 4v5h5M3 9a9 9 0 1 1 .6 7M12 7v5l3 2" />
        </svg>
        <span>{historyLabel}</span>
      </button>
    ) : null;
  const classes = [
    "terminal-view-shell",
    skinAppearance ? "terminal-view-shell--skin" : "",
    scrollbarActive ? "terminal-view-shell--scrollbar-active" : "",
    hidePointer && preferences.terminalMouseHideWhileTyping ? "terminal-view-shell--hide-cursor" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");
  const terminalStyle = {
    ...style,
    "--mh-terminal-background": resolvedTheme.background ?? "#111113",
    "--mh-terminal-foreground": resolvedTheme.foreground ?? "#dcdce0",
    "--mh-terminal-ime-background": skinAppearance?.base ?? resolvedTheme.background ?? "#111113",
    "--mh-terminal-skin-surface": skinAppearance?.surface,
    "--mh-terminal-font-family": resolvedFontFamily,
    "--mh-terminal-font-size": `${terminalFontSize}px`,
    "--mh-terminal-padding":
      preferences.terminalPaddingY === preferences.terminalPaddingX
        ? `${preferences.terminalPaddingX}px`
        : `${preferences.terminalPaddingY}px ${preferences.terminalPaddingX}px`,
    "--mh-terminal-bg-opacity": String(preferences.terminalBackgroundOpacity),
    "--mh-terminal-cursor-opacity": String(preferences.terminalCursorOpacity),
  } as CSSProperties;
  const stageRemoteTerminalPaths = async (paths: readonly string[]): Promise<void> => {
    const activeConnectionId = connectionIdRef.current;
    const targetHostId = pasteImageHostIdRef.current ?? fileLinkHostIdRef.current;
    if (!activeConnectionId || !targetHostId) {
      setPasteError(
        language === "zh-CN" ? "终端尚未连接，无法上传文件" : "Terminal is not connected; cannot upload files",
      );
      return;
    }
    const jobs = paths.map((localPath) => {
      uploadJobCounterRef.current += 1;
      const name = localPath.replace(/\/+$/u, "").split(/[\\/]/u).pop() || localPath;
      return {
        jobId: `term-drop-${Date.now().toString(36)}-${uploadJobCounterRef.current}`,
        localPath,
        name,
      };
    });
    setTerminalUploads((current) => [
      ...current,
      ...jobs.map((job) => ({ ...job, progress: 0, status: "uploading" as const })),
    ]);

    const results = await Promise.all(
      jobs.map(async (job) => {
        try {
          const res = await defaultAttachmentClient.stage({
            jobId: job.jobId,
            hostId: targetHostId,
            localPath: job.localPath,
            includeInlineImage: false,
          });
          if (!terminalMountedRef.current || cancelledUploadJobsRef.current.has(job.jobId)) {
            cancelledUploadJobsRef.current.delete(job.jobId);
            return null;
          }
          if (!res?.stagedPath) {
            throw new Error(language === "zh-CN" ? "未能上传文件到远端主机" : "Failed to upload file to remote host");
          }
          setTerminalUploads((current) => current.filter((item) => item.jobId !== job.jobId));
          return res.stagedPath;
        } catch (reason) {
          if (!terminalMountedRef.current || cancelledUploadJobsRef.current.has(job.jobId)) {
            cancelledUploadJobsRef.current.delete(job.jobId);
            return null;
          }
          const err = cleanAttachmentError(reason);
          setTerminalUploads((current) =>
            current.map((item) => (item.jobId === job.jobId ? { ...item, status: "error", error: err } : item)),
          );
          return null;
        }
      }),
    );

    if (!terminalMountedRef.current || connectionIdRef.current !== activeConnectionId) return;
    const stagedPaths = results.filter((p): p is string => Boolean(p));
    if (stagedPaths.length > 0) {
      pasteTextRef.current(stagedPaths.map(shellEscapePath).join(" "));
    }
  };

  const cancelTerminalUpload = (jobId: string): void => {
    cancelledUploadJobsRef.current.add(jobId);
    setTerminalUploads((current) => current.filter((item) => item.jobId !== jobId));
    void defaultAttachmentClient.cancel({ jobId });
  };

  const retryTerminalUpload = (jobId: string, localPath: string): void => {
    setTerminalUploads((current) => current.filter((item) => item.jobId !== jobId));
    void stageRemoteTerminalPaths([localPath]);
  };

  const handleTerminalDragEnter = (event: DragEvent<HTMLDivElement>): void => {
    if (!isNativeOsFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current += 1;
    setIsDraggingFiles(true);
  };
  const handleTerminalDragOver = (event: DragEvent<HTMLDivElement>): void => {
    if (!isNativeOsFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "copy";
    if (!isDraggingFiles) setIsDraggingFiles(true);
  };
  const handleTerminalDragLeave = (event: DragEvent<HTMLDivElement>): void => {
    if (!isDraggingFiles || !isNativeOsFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setIsDraggingFiles(false);
  };
  const handleTerminalDrop = (event: DragEvent<HTMLDivElement>): void => {
    if (!isNativeOsFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = 0;
    setIsDraggingFiles(false);
    const files = Array.from(event.dataTransfer.files ?? []);
    const paths = files.map(getPathForDroppedFile).filter((p): p is string => Boolean(p));
    if (!paths.length) return;
    if (!connectionIdRef.current) {
      setPasteError(language === "zh-CN" ? "终端尚未连接" : "Terminal is not connected");
      return;
    }
    if (!isRemoteHost) {
      pasteTextRef.current(paths.map(shellEscapePath).join(" "));
      return;
    }
    void stageRemoteTerminalPaths(paths);
  };

  return (
    <div
      className={classes}
      style={terminalStyle}
      onDragEnter={handleTerminalDragEnter}
      onDragOver={handleTerminalDragOver}
      onDragLeave={handleTerminalDragLeave}
      onDrop={handleTerminalDrop}
      onMouseMove={(event) => {
        if (hidePointer) setHidePointer(false);
        const now = performance.now();
        // Throttle layout reads while still checking the last move into the gutter.
        if (!scrollbarBoundsRef.current || now - scrollbarBoundsRef.current.at >= 50) {
          scrollbarBoundsRef.current = { at: now, right: event.currentTarget.getBoundingClientRect().right };
        }
        if (scrollbarBoundsRef.current.right - event.clientX <= 28) revealScrollbar();
      }}
    >
      <AttachmentDropOverlay
        active={isDraggingFiles}
        language={language}
        isRemoteHost={isRemoteHost}
        hostName={hostName}
        hint={
          isRemoteHost
            ? language === "zh-CN"
              ? `松开后上传至 ${hostName || "远端主机"} 并插入路径`
              : `Drop to upload to ${hostName || "remote host"} and insert paths`
            : language === "zh-CN"
              ? "松开以插入文件或文件夹路径"
              : "Drop to insert file or folder paths"
        }
      />
      {preferences.terminalDroppedImagesPreview && recentImages.length > 0 ? (
        <div
          className="terminal-view__recent-images"
          aria-label={language === "zh-CN" ? "最近的图片" : "Recent images"}
        >
          {recentImages.map((imagePath) => {
            const name = imagePath.split("/").pop() ?? imagePath;
            return (
              <span key={imagePath} className="terminal-view__recent-image-chip" title={imagePath}>
                <span>{name}</span>
                <button
                  type="button"
                  aria-label={language === "zh-CN" ? `移除 ${name}` : `Dismiss ${name}`}
                  title={language === "zh-CN" ? `移除 ${name}` : `Dismiss ${name}`}
                  data-tooltip={language === "zh-CN" ? "移除图片" : "Dismiss image"}
                  onClick={() => setRecentImages((current) => current.filter((item) => item !== imagePath))}
                >
                  ×
                </button>
              </span>
            );
          })}
        </div>
      ) : null}
      <div
        ref={containerRef}
        className={restoring ? "terminal-view terminal-view--restoring" : "terminal-view"}
        style={{ visibility: restoring ? "hidden" : undefined }}
        aria-label="Terminal"
        inert={historyOpen}
      />
      {deliveryStatus !== "live" ? (
        <div className="terminal-view__recovery" role="alert">
          <span>{language === "zh-CN" ? "终端画面可能不完整" : "Terminal output may be incomplete"}</span>
          <button
            type="button"
            disabled={deliveryStatus === "restoring"}
            onClick={() => recoveryRef.current?.restore(true)}
          >
            {deliveryStatus === "restoring"
              ? language === "zh-CN"
                ? "正在同步…"
                : "Resyncing…"
              : language === "zh-CN"
                ? "重新同步"
                : "Resync"}
          </button>
        </div>
      ) : null}
      {contextMenu ? (
        <TerminalContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          language={language}
          selectionText={contextMenu.selectionText}
          hoveredLink={contextMenu.hoveredLink}
          canSplitRight={!!onSplitRight}
          canSplitDown={!!onSplitDown}
          onDismiss={(restoreFocus) => {
            menuFocus.current = restoreFocus ? "terminal" : null;
            setContextMenu(null);
          }}
          onAction={(action) => {
            menuFocus.current =
              action === "find" ? "find" : action === "splitRight" || action === "splitDown" ? null : "terminal";
            setContextMenu(null);
            contextMenu.onAction(action);
          }}
        />
      ) : null}
      {searchOpen && searchAddonRef.current ? (
        <TerminalSearch
          search={searchAddonRef.current}
          language={language}
          onClose={() => {
            setSearchOpen(false);
            focusView();
          }}
        />
      ) : null}
      {pasteError ? (
        <div className="terminal-view__paste-error" role="alert" onClick={() => setPasteError("")}>
          {pasteError}
        </div>
      ) : null}
      {notice ? (
        <div className="terminal-view__notice" role="status">
          {notice}
        </div>
      ) : null}
      {terminalUploads.length > 0 ? (
        <div className="terminal-view__upload-tray" data-testid="terminal-upload-tray" role="status">
          {terminalUploads.map((item) => (
            <div key={item.jobId} className={`terminal-view__upload-item${item.status === "error" ? " is-error" : ""}`}>
              <div className="terminal-view__upload-row">
                <span className="terminal-view__upload-name" title={item.localPath}>
                  {item.name}
                </span>
                {item.status === "uploading" ? (
                  <>
                    <span className="terminal-view__upload-pct">{item.progress}%</span>
                    <button
                      type="button"
                      className="terminal-view__upload-btn"
                      aria-label={language === "zh-CN" ? `取消上传 ${item.name}` : `Cancel upload ${item.name}`}
                      onClick={() => cancelTerminalUpload(item.jobId)}
                    >
                      ×
                    </button>
                  </>
                ) : (
                  <>
                    <span className="terminal-view__upload-err" title={item.error}>
                      {item.error}
                    </span>
                    <button
                      type="button"
                      className="terminal-view__upload-btn terminal-view__upload-btn--retry"
                      onClick={() => retryTerminalUpload(item.jobId, item.localPath)}
                    >
                      {language === "zh-CN" ? "重试" : "Retry"}
                    </button>
                    <button
                      type="button"
                      className="terminal-view__upload-btn"
                      aria-label={language === "zh-CN" ? "关闭" : "Dismiss"}
                      onClick={() =>
                        setTerminalUploads((current) => current.filter((candidate) => candidate.jobId !== item.jobId))
                      }
                    >
                      ×
                    </button>
                  </>
                )}
              </div>
              {item.status === "uploading" ? (
                <div className="terminal-view__upload-track" aria-hidden="true">
                  <div className="terminal-view__upload-fill" style={{ width: `${Math.max(8, item.progress)}%` }} />
                </div>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
      {historyButton && (historySlot ? createPortal(historyButton, historySlot) : historyButton)}
      {historyOpen && historyDragMode ? (
        <section
          ref={historyPanelRef}
          tabIndex={-1}
          className={`terminal-view__history terminal-view__history--selection${historyLoading ? " terminal-view__history--pending" : ""}`}
          role="region"
          aria-label={language === "zh-CN" ? "终端历史复制" : "Terminal history copy"}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              closeHistory();
            }
            if (event.metaKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "c") {
              event.preventDefault();
              void copyHistory();
            }
          }}
        >
          <div className="terminal-view__history-actions">
            <small role="status">
              {historyFeedback ||
                (language === "zh-CN"
                  ? "继续拖动可以选到更早或更晚的输出"
                  : "Keep dragging to reach earlier or later output")}
            </small>
            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={copyHistory}
              disabled={historyLoading || !!historyError || !historyText}
            >
              {language === "zh-CN" ? "复制选中" : "Copy selection"}
            </button>
            <button
              type="button"
              onClick={closeHistory}
              aria-label={language === "zh-CN" ? "返回实时终端" : "Back to live terminal"}
            >
              {language === "zh-CN" ? "返回实时" : "Back to live"}
            </button>
          </div>
          {historyLoading ? (
            <p role="status">{language === "zh-CN" ? "正在读取历史…" : "Loading history…"}</p>
          ) : historyError ? (
            <p role="alert">{historyError}</p>
          ) : (
            <pre
              ref={historyPreRef}
              tabIndex={0}
              role="textbox"
              aria-readonly="true"
              aria-label={language === "zh-CN" ? "tmux 历史内容" : "Tmux history content"}
            >
              {historyText}
            </pre>
          )}
        </section>
      ) : historyOpen ? (
        <section
          ref={historyPanelRef}
          tabIndex={-1}
          className="terminal-view__history"
          role="dialog"
          aria-modal="true"
          aria-label={language === "zh-CN" ? "终端历史复制" : "Terminal history copy"}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              closeHistory();
            }
            if (event.key !== "Tab") return;
            const controls = event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), textarea");
            const first = controls[0];
            const last = controls[controls.length - 1];
            const focused = document.activeElement;
            if (event.shiftKey && (focused === first || focused === event.currentTarget)) {
              event.preventDefault();
              last?.focus();
            } else if (!event.shiftKey && focused === last) {
              event.preventDefault();
              first?.focus();
            }
          }}
        >
          <header>
            <div>
              <strong>
                {showScreenPages
                  ? language === "zh-CN"
                    ? "本次连接的全屏画面"
                    : "Full-screen output"
                  : historyAgent
                    ? language === "zh-CN"
                      ? "Agent 对话记录"
                      : "Agent conversation"
                    : language === "zh-CN"
                      ? "终端历史"
                      : "Terminal history"}
              </strong>
              <span>
                {language === "zh-CN" ? "选中要复制的范围；未选中时复制全部" : "Select a range to copy, or copy all"}
              </span>
            </div>
            <button
              type="button"
              onClick={closeHistory}
              aria-label={language === "zh-CN" ? "关闭历史" : "Close history"}
              title={language === "zh-CN" ? "关闭历史" : "Close history"}
            >
              ×
            </button>
          </header>
          {historyHasGap && !showScreenPages ? (
            <p role="alert">
              {language === "zh-CN"
                ? "终端滚动缓冲区已裁掉部分输出，保存的历史与当前输出之间有缺失。"
                : "The terminal scrollback limit removed some output. There is a gap between saved history and current output."}
            </p>
          ) : null}
          {historyLoading ? (
            <p role="status">{language === "zh-CN" ? "正在读取历史…" : "Loading history…"}</p>
          ) : historyError ? (
            <p role="alert">{historyError}</p>
          ) : (
            <>
              {screenPages && screenPages !== historyText ? (
                <button
                  type="button"
                  className="terminal-view__history-earlier"
                  onClick={() => {
                    setShowScreenPages(!showScreenPages);
                    setHistoryFeedback("");
                  }}
                >
                  {showScreenPages
                    ? language === "zh-CN"
                      ? "返回历史记录"
                      : "Back to history"
                    : language === "zh-CN"
                      ? "查看本次全屏画面"
                      : "View full-screen output"}
                </button>
              ) : null}
              {!showScreenPages && historyAgent && historyAgent.start > 0 ? (
                <button
                  className="terminal-view__history-earlier"
                  type="button"
                  onClick={() => void loadEarlierHistory()}
                  disabled={historyEarlierLoading}
                >
                  {historyEarlierLoading
                    ? language === "zh-CN"
                      ? "正在读取更早的记录…"
                      : "Loading earlier…"
                    : language === "zh-CN"
                      ? "加载更早的记录"
                      : "Load earlier"}
                </button>
              ) : null}
              {!showScreenPages && historyPage?.nextCursor && historyPage.connectionId === connectionId ? (
                <button
                  className="terminal-view__history-earlier"
                  type="button"
                  onClick={() => void loadEarlierMirrorHistory()}
                  disabled={historyEarlierLoading}
                >
                  {historyEarlierLoading
                    ? language === "zh-CN"
                      ? "正在读取更早的记录…"
                      : "Loading earlier…"
                    : language === "zh-CN"
                      ? "加载更早的记录"
                      : "Load earlier"}
                </button>
              ) : null}
              {!showScreenPages && historyQuery ? (
                <div className="terminal-view__history-actions">
                  <small role="status">
                    {matches.length
                      ? `${historyQuery.term} · ${historyMatchIndex < 0 ? matches.length : historyMatchIndex + 1}/${matches.length}`
                      : language === "zh-CN"
                        ? "无结果"
                        : "No results"}
                  </small>
                  <button
                    type="button"
                    disabled={matches.length < 2}
                    onClick={() =>
                      setHistoryMatchIndex(
                        (index) => ((index < 0 ? matches.length - 1 : index) + matches.length - 1) % matches.length,
                      )
                    }
                  >
                    {language === "zh-CN" ? "上一个" : "Previous match"}
                  </button>
                  <button
                    type="button"
                    disabled={matches.length < 2}
                    onClick={() => setHistoryMatchIndex((index) => (index + 1) % matches.length)}
                  >
                    {language === "zh-CN" ? "下一个" : "Next match"}
                  </button>
                </div>
              ) : null}
              <textarea
                key={showScreenPages ? "pages" : "record"}
                ref={historyTextareaRef}
                className={!showScreenPages && historyAgent ? "terminal-view__history-record" : undefined}
                readOnly
                wrap={!showScreenPages && historyAgent ? "soft" : "off"}
                value={showScreenPages ? screenPages : historyText}
                placeholder={language === "zh-CN" ? "暂无可复制的历史" : "No history to copy yet"}
                aria-label={
                  showScreenPages
                    ? language === "zh-CN"
                      ? "全屏画面内容"
                      : "Full-screen output content"
                    : historyAgent
                      ? language === "zh-CN"
                        ? "Agent 对话记录内容"
                        : "Agent conversation content"
                      : historyLayered
                        ? language === "zh-CN"
                          ? "终端历史内容"
                          : "Terminal history content"
                        : language === "zh-CN"
                          ? "tmux 历史内容"
                          : "Tmux history content"
                }
              />
            </>
          )}
          <footer>
            <small role="status">
              {historyFeedback ||
                (showScreenPages
                  ? language === "zh-CN"
                    ? "本次连接中显示过的全屏输出"
                    : "Full-screen output seen during this connection"
                  : historyAgent
                    ? language === "zh-CN"
                      ? `来自 ${historyAgent.agent === "codex" ? "Codex" : "Claude Code"} 自己的会话记录，比终端历史完整。`
                      : `From ${historyAgent.agent === "codex" ? "Codex" : "Claude Code"}'s own session record, more complete than the terminal's.`
                    : language === "zh-CN"
                      ? "终端保留的历史输出"
                      : "Output retained by the terminal.")}
            </small>
            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={copyHistory}
              disabled={historyLoading || !!historyError || !historyText}
            >
              {language === "zh-CN" ? "复制选中 / 全部" : "Copy selection / all"}
            </button>
            {historyLayered && historySource ? (
              <button type="button" onClick={() => void openHistory()}>
                {language === "zh-CN" ? "历史复制" : "Copy history"}
              </button>
            ) : null}
          </footer>
        </section>
      ) : null}
      {reconnectIssue ? (
        <div className="terminal-view__reconnect-notice" role="alert">
          <strong>{reconnectCopy[language].paused}</strong>
          <span>{reconnectCopy[language][reconnectIssue]}</span>
          <button
            type="button"
            onClick={() => {
              setReconnectIssue(undefined);
              writerRef.current?.enqueue({
                connectionId: connectionIdRef.current ?? "",
                data: `\r\n\x1b[38;5;244m[${reconnectCopy[language].retry}…]\x1b[0m\r\n`,
              });
              resizeRef.current?.retry();
            }}
          >
            {reconnectCopy[language].retry}
          </button>
        </div>
      ) : null}
      {showLatest ? (
        <button
          className="terminal-view__latest"
          type="button"
          aria-label={language === "zh-CN" ? "滚动到最新输出" : "Scroll to latest output"}
          title={language === "zh-CN" ? "最新输出" : "Latest output"}
          onClick={() => {
            noteUserScroll();
            terminalRef.current?.scrollToBottom();
            focusView();
            setShowLatest(false);
          }}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" width="15" height="15">
            <path d="M12 5v14M6 13l6 6 6-6" />
          </svg>
        </button>
      ) : null}
    </div>
  );
}

function stripTerminalSequences(value: string): string {
  return value
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/gu, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, "")
    .replace(/\x1b[@-_]/gu, "");
}

function detectPermanentReconnectIssue(value: string): PermanentReconnectIssue | undefined {
  const plain = stripTerminalSequences(value);
  const privateKey = /UNPROTECTED PRIVATE KEY FILE|bad permissions/iu.test(plain);
  const missingTmux = /can't find session\s*:/iu.test(plain);
  if (privateKey && missingTmux) return "private-key-and-tmux";
  if (missingTmux) return "tmux-session";
  if (privateKey) return "private-key";
  return undefined;
}
