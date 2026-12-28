// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import type { ResolvedFileLink } from "../terminal/FileLinkProvider";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import type { Language } from "../../../shared/contracts";
import { activateFloatingTab, floatingPanes, mapFloatingNode, moveFloatingTab, splitFloatingPane, type FloatingNode, type FloatingNote, type FloatingPane, type FloatingSettings, type FloatingSnapshot, type FloatingTab, type FloatingTabKind, type FloatingWorkspace as Workspace } from "../../../shared/floating-workspace";
import { floatingShortcut, type FloatingShortcut } from "../../../shared/floating-workspace-shortcuts";
import { floatingWorkspaceChannels as ch } from "../../../shared/settings/floating-workspace-channels";
import type { ColorScheme, DisplaySettings } from "../display-settings";
import { sessionsToPark } from "../terminal/terminal-parking";
import { floatingNoteDraft, floatingSettingsChanged, flushFloatingNote, invokeFloating } from "./client";
import { floatingCopy } from "./copy";
import { anchorBounds, clampBounds, defaultBounds, maximizeBounds, resizeBounds, resolveBounds, panelViewport, panelMetrics, defaultTrigger, clampTrigger, keepTriggerClear, keepPanelClear, type Bounds, type Viewport } from "./geometry";
import { persistViewState, readViewState, viewport, type FloatingViewState } from "./view-state";
import { lazyPage, PageBoundary } from "../app/PageBoundary";
import { FloatingBrowserView } from "./FloatingBrowserView";
import { useBrowserSurfaces } from "./use-browser-surfaces";
import { useFloatingDefaultAgent } from "./use-floating-default-agent";
import { useFloatingKeepClear } from "./use-floating-keep-clear";
import { useSettledViewport } from "./use-settled-viewport";
import { useFloatingFocus } from "./use-floating-focus";
import { FloatingDialog } from "./FloatingDialog";
import { AgentGlyph } from "../shell/icons";
import { FloatingIcon } from "./FloatingIcon";
import { FloatingEmptyState, FloatingShortcutKeys, type EmptyAction } from "./FloatingEmptyState";
import { FloatingMenu, type FloatingMenuState } from "./FloatingMenu";
import { FloatingTabStrip } from "./FloatingTabStrip";
import "./floating-workspace.css";

interface Props { language: Language; terminalSettings?: DisplaySettings; colorScheme?: ColorScheme; onOpenFile?: (link: ResolvedFileLink) => void; onOpenWebLink?: (url: string) => void }
interface Rect { left: number; top: number; width: number; height: number }
function layoutRects(node: FloatingNode, rect: Rect = { left: 0, top: 0, width: 100, height: 100 }): Array<{ node: FloatingNode; rect: Rect }> {
  if (node.type === "pane") return [{ node, rect }];
  const vertical = node.direction === "vertical"; const size = (vertical ? rect.width : rect.height) * node.ratio;
  const first = vertical ? { ...rect, width: size } : { ...rect, height: size };
  const second = vertical ? { ...rect, left: rect.left + size, width: rect.width - size } : { ...rect, top: rect.top + size, height: rect.height - size };
  return [{ node, rect }, ...layoutRects(node.first, first), ...layoutRects(node.second, second)];
}
function rectStyle(rect: Rect): CSSProperties { return { left: `${rect.left}%`, top: `${rect.top}%`, width: `${rect.width}%`, height: `${rect.height}%` }; }
const macPlatform = (): boolean => !navigator.platform || /Mac|iPhone|iPad/u.test(navigator.platform);

const FloatingTerminalView = lazyPage(() => import("./FloatingTerminalView")
  .then((m) => ({ default: m.FloatingTerminalView })));
const FloatingNoteView = lazyPage(() => import("./FloatingNoteView")
  .then((m) => ({ default: m.FloatingNoteView })));
const FloatingWorkspaceSettingsPage = lazyPage(() => import("./FloatingWorkspaceSettingsPage")
  .then((m) => ({ default: m.FloatingWorkspaceSettingsPage })));

function workspaceLayout(view: FloatingViewState, settings: FloatingSettings | undefined, preview: Bounds | undefined, size: Viewport, protectedRects: Bounds[]) {
  const status = document.querySelector<HTMLElement>("[data-floating-workspace-status-slot]");
  const statusAvailable = status && !status.closest("[hidden],[inert],[aria-hidden=true]");
  const prefersStatus = settings?.triggerLocation === "status-bar" && statusAvailable;
  const available = panelViewport(size, !view.maximized && !prefersStatus);
  const bounds = preview ?? (view.maximized ? maximizeBounds(available) : view.boundsSource === "default" ? keepPanelClear(defaultBounds(available), protectedRects, available) : resolveBounds(view.bounds, available));
  const open = settings?.enabled === true && view.open;
  const triggerObstacles = open ? [bounds, ...protectedRects] : protectedRects;
  const defaultPoint = defaultTrigger(size);
  const triggerPoint = keepTriggerClear(view.trigger ?? defaultPoint, triggerObstacles, size);
  // When the panel and composer occupy the right-hand workspace, the only free
  // floating position can be inside the sidebar. Park an automatic launcher in
  // the status bar instead; explicitly dragged positions remain user-owned.
  const statusSlot = statusAvailable && (view.maximized || prefersStatus || (!view.trigger && triggerPoint.x < size.width / 2))
    ? status : null;
  const docked = (open && view.maximized) || Boolean(statusSlot);
  // An unobstructed default follows the window in CSS, without publishing viewport
  // dimensions to React. Keep explicit coordinates for user and keep-clear placement.
  const triggerStyle: CSSProperties = !view.trigger && triggerPoint.x === defaultPoint.x && triggerPoint.y === defaultPoint.y
    ? { right: size.width - triggerPoint.x - panelMetrics.triggerSize, ...(size.width < 440 ? { top: triggerPoint.y } : { bottom: size.height - triggerPoint.y - panelMetrics.triggerSize }) }
    : { left: triggerPoint.x, top: triggerPoint.y };
  const signature = JSON.stringify([open ? bounds : null, settings?.enabled && !docked ? triggerStyle : null, Boolean(statusSlot)]);
  return { available, bounds, triggerPoint, triggerObstacles, triggerStyle, docked, statusSlot, signature };
}

export function FloatingWorkspace({ language, terminalSettings, colorScheme, onOpenFile, onOpenWebLink }: Props): React.JSX.Element | null {
  const t = floatingCopy[language]; const [snapshot, setSnapshot] = useState<FloatingSnapshot>(); const [view, setView] = useState(readViewState);
  const [, setLayoutVersion] = useState(0); const [preview, setPreview] = useState<Bounds>(); const [error, setError] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false); const [notes, setNotes] = useState<FloatingNote[] | null>(null);
  const [renaming, setRenaming] = useState<string>(); const [name, setName] = useState(""); const [menu, setMenu] = useState<FloatingMenuState>();
  const [closingNotes, setClosingNotes] = useState<ReadonlySet<string>>(new Set());
  const [closeRequest, setCloseRequest] = useState<string[]>();
  const [parkedTerminals, setParkedTerminals] = useState<Set<string>>(() => new Set());
  const hiddenTerminalSince = useRef<Map<string, number>>(new Map());
  const root = useRef<HTMLDivElement>(null); const body = useRef<HTMLDivElement>(null); const snapshotRef = useRef(snapshot); snapshotRef.current = snapshot;
  const viewRef = useRef(view); viewRef.current = view;
  const alive = useRef(true); const queue = useRef<Promise<unknown>>(Promise.resolve()); const priorFocus = useRef<HTMLElement | null>(null);
  const dragged = useRef<string | null>(null); const gestureCleanup = useRef<(() => void) | null>(null); const movedTrigger = useRef(false);
  const menuRef = useRef(menu); menuRef.current = menu;
  const measurements = useRef<{ size: Viewport; protectedRects: Bounds[] }>(undefined);
  if (!measurements.current) measurements.current = { size: viewport(), protectedRects: [] };
  const layoutInputs = useRef({ view, settings: snapshot?.settings, preview }); layoutInputs.current = { view, settings: snapshot?.settings, preview };
  const { available, bounds, triggerStyle, docked, statusSlot, signature } = workspaceLayout(view, snapshot?.settings, preview, measurements.current.size, measurements.current.protectedRects);
  const layoutSignature = useRef(signature); layoutSignature.current = signature;
  const refreshViewport = useCallback((protectedRects: Bounds[]) => {
    const size = viewport(); measurements.current = { size, protectedRects };
    const { view, settings, preview } = layoutInputs.current;
    const next = workspaceLayout(view, settings, preview, size, protectedRects).signature;
    // Compare before calling a setter: returning the old state from an updater can
    // still cause a Profiler commit after another state update on this component.
    if (next === layoutSignature.current) return;
    layoutSignature.current = next; setLayoutVersion((version) => version + 1);
  }, []);
  const boardSlot = useFloatingKeepClear(refreshViewport);
  const workspace = snapshot?.workspace;
  const open = snapshot?.settings.enabled === true && view.open;
  const settled = useSettledViewport();
  const defaultAgent = useFloatingDefaultAgent(open);
  const dismissMenu = useCallback((restore: boolean): void => {
    if (restore) (menu?.opener ?? root.current)?.focus({ preventScroll: true });
    setMenu(undefined);
  }, [menu]);
  const openMenu = (id: string, event: React.MouseEvent<HTMLElement>, below = false): void => {
    event.preventDefault(); event.stopPropagation(); const rect = event.currentTarget.getBoundingClientRect();
    setMenu({ id, point: below ? { x: rect.left, y: rect.bottom + 6 } : { x: event.clientX, y: event.clientY }, opener: event.currentTarget });
  };
  useEffect(() => { persistViewState(view); }, [view]);
  useLayoutEffect(() => { if (menuRef.current) setMenu(undefined); }, [open, view.maximized, bounds.left, bounds.top, bounds.width, bounds.height]);
  useEffect(() => {
    alive.current = true;
    void invokeFloating<FloatingSnapshot>(ch.get).then((value) => { if (alive.current && value?.settings && value.workspace) { snapshotRef.current = value; setSnapshot(value); } }).catch(() => { if (alive.current) setError(true); });
    const resize = (): void => { if (menuRef.current) setMenu(undefined); }; window.addEventListener("resize", resize);
    const settings = (event: Event): void => { const value = (event as CustomEvent<FloatingSettings>).detail; setSnapshot((current) => current ? { ...current, settings: value } : current); };
    window.addEventListener(floatingSettingsChanged, settings);
    return () => { alive.current = false; gestureCleanup.current?.(); window.removeEventListener("resize", resize); window.removeEventListener(floatingSettingsChanged, settings); };
  }, []);
  const act = useCallback((work: (current: FloatingSnapshot) => Promise<FloatingSnapshot | null>): Promise<FloatingSnapshot | null> => {
    const result = queue.current.catch(() => undefined).then(async () => {
      const current = snapshotRef.current; if (!current) return null;
      const next = await work(current);
      if (next && alive.current) { snapshotRef.current = next; setSnapshot(next); setError(false); }
      return next;
    });
    queue.current = result;
    void result.catch(() => { if (alive.current) setError(true); }); return result;
  }, []);
  const save = useCallback((change: (state: Workspace) => Workspace) => act((current) => invokeFloating<FloatingSnapshot>(ch.save, change(current.workspace))), [act]);
  const create = useCallback((kind: FloatingTabKind, agent?: "claude" | "codex") => act(() => invokeFloating<FloatingSnapshot>(ch.create, { kind, agent })), [act]);
  const show = useCallback((value: boolean): void => {
    if (value && !viewRef.current.open) priorFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (value && measurements.current) measurements.current.size = viewport();
    setView((current) => ({ ...current, open: value }));
    if (!value) { void invokeFloating(ch.browserSync, []).catch(() => undefined); priorFocus.current?.focus({ preventScroll: true }); }
  }, []);
  const toggle = useCallback(() => show(!open), [open, show]);
  const activePane = workspace ? floatingPanes(workspace.layout).find((p) => p.id === workspace.focusedPaneId) ?? floatingPanes(workspace.layout)[0] : undefined;
  const active = workspace?.tabs.find((tab) => tab.id === activePane?.activeTabId);
  const overlayOpen = settingsOpen || notes !== null || Boolean(renaming) || Boolean(closeRequest);
  const overlayRef = useRef(false); overlayRef.current = overlayOpen || Boolean(menu);
  const { claim, focusSurface } = useFloatingFocus(root, open, active?.id, overlayOpen || Boolean(menu));
  const dismissDialog = (): void => { setSettingsOpen(false); setNotes(null); setRenaming(undefined); setCloseRequest(undefined); };
  const title = (tab: FloatingTab): string => ["terminal", "browser", "markdown"].includes(tab.title) ? t[tab.title as FloatingTabKind] : tab.title;
  const close = useCallback((ids: string[], confirmed = false): void => {
    if (!confirmed && snapshotRef.current?.workspace.tabs.some((tab) => ids.includes(tab.id) && tab.kind === "terminal")) { setCloseRequest(ids); return; }
    const tabs = snapshotRef.current?.workspace.tabs ?? [];
    for (const id of ids) {
      let saveAgain = false;
      const closeTab = () => act(async (current) => {
        if (!alive.current || !current.workspace.tabs.some((tab) => tab.id === id)) return null;
        // An input may have arrived while waiting behind another workspace
        // mutation. Check immediately before dispatching the close IPC.
        if (floatingNoteDraft(id)) { saveAgain = true; return null; }
        return invokeFloating<FloatingSnapshot>(ch.close, { id });
      });
      if (tabs.find((tab) => tab.id === id)?.kind !== "markdown") {
        void closeTab().catch(() => undefined);
        continue;
      }
      // Never hold the workspace mutation queue while a note waits for disk.
      // Freeze only that editor until close is acknowledged or fails.
      setClosingNotes((previous) => new Set(previous).add(id));
      const saveAndClose = async (): Promise<void> => {
        do {
          saveAgain = false;
          await flushFloatingNote(id);
          await closeTab();
        } while (saveAgain);
      };
      void saveAndClose().catch(() => undefined).finally(() => {
        if (alive.current) setClosingNotes((previous) => {
          const next = new Set(previous);
          next.delete(id);
          return next;
        });
      });
    }
  }, [act]);
  const split = useCallback((direction: "vertical" | "horizontal"): void => {
    void act(async (current) => {
      const pane = floatingPanes(current.workspace.layout).find((p) => p.id === current.workspace.focusedPaneId);
      if (!pane?.activeTabId) return current;
      const next = await invokeFloating<FloatingSnapshot>(ch.create, { kind: "terminal" });
      const id = next.workspace.tabs.find((tab) => !current.workspace.tabs.some((old) => old.id === tab.id))?.id;
      // Creation selects the new tab. Restore the source before moving only the new
      // terminal into its split, so an inactive note cannot replace the source.
      const restored = activateFloatingTab(next.workspace, pane.activeTabId);
      return id ? invokeFloating<FloatingSnapshot>(ch.save, splitFloatingPane(restored, id, direction, crypto.randomUUID(), pane.id)) : next;
    }).catch(() => undefined);
  }, [act]);
  const openNotes = useCallback((): void => { void invokeFloating<FloatingNote[]>(ch.notes).then(setNotes).catch(() => setError(true)); }, []);
  const startRename = (tab: FloatingTab): void => { setRenaming(tab.id); setName(title(tab)); setMenu(undefined); };
  const actions = useRef<(action: FloatingShortcut) => void>(() => undefined);
  actions.current = (action) => {
    // Native browser shortcuts can arrive between the persisted focus update and React's paint.
    const workspace = snapshotRef.current?.workspace;
    const activePane = workspace ? floatingPanes(workspace.layout).find((pane) => pane.id === workspace.focusedPaneId) : undefined;
    const active = workspace?.tabs.find((tab) => tab.id === activePane?.activeTabId);
    if (action === "toggle") { toggle(); return; }
    if (action === "maximize") { if (!open) show(true); setView((current) => ({ ...current, maximized: !current.maximized })); return; }
    if (["terminal", "browser", "markdown"].includes(action)) { void create(action as FloatingTabKind).catch(() => undefined); return; }
    if (action === "agent" || action === "claude" || action === "codex") { void create("terminal", action === "codex" ? "codex" : "claude").catch(() => undefined); return; }
    if (action === "open-markdown") { openNotes(); return; }
    if (action === "close") { if (active) close([active.id]); else show(false); return; }
    if (action === "rename") { if (active) startRename(active); return; }
    if (action === "split-right" || action === "split-down") { split(action === "split-right" ? "vertical" : "horizontal"); return; }
    if (action === "browser-split-right") {
      void act(async (current) => {
        const source = floatingPanes(current.workspace.layout).find((pane) => pane.id === current.workspace.focusedPaneId);
        const next = await invokeFloating<FloatingSnapshot>(ch.create, { kind: "browser" });
        const restored = source?.activeTabId ? activateFloatingTab(next.workspace, source.activeTabId) : next.workspace;
        return invokeFloating<FloatingSnapshot>(ch.save, splitFloatingPane(restored, next.workspace.tabs.at(-1)!.id, "vertical", crypto.randomUUID(), source?.id));
      }).catch(() => undefined); return;
    }
    if (action === "focus-url" && active?.kind === "browser") { root.current?.querySelector<HTMLInputElement>(`[data-floating-url='${active.id}']`)?.focus(); return; }
    if (action === "reload" && active?.kind === "browser") { void invokeFloating(ch.browserAction, { id: active.id, action: "reload" }).catch(() => setError(true)); return; }
    if (!workspace) return;
    if (action.startsWith("focus-") && activePane) {
      const rects = layoutRects(workspace.layout).filter((entry) => entry.node.type === "pane"); const own = rects.find((r) => r.node.id === activePane.id)!;
      const direction = action.slice(6); const cx = own.rect.left + own.rect.width / 2; const cy = own.rect.top + own.rect.height / 2;
      const next = rects.filter((r) => r.node.id !== activePane.id).map((r) => ({ ...r, dx: r.rect.left + r.rect.width / 2 - cx, dy: r.rect.top + r.rect.height / 2 - cy })).filter((r) => direction === "left" ? r.dx < 0 : direction === "right" ? r.dx > 0 : direction === "up" ? r.dy < 0 : r.dy > 0).sort((a, b) => Math.hypot(a.dx, a.dy) - Math.hypot(b.dx, b.dy))[0];
      if (next) void save((s) => ({ ...s, focusedPaneId: next.node.id })).catch(() => undefined); return;
    }
    const tabs = action.endsWith("-same") ? workspace.tabs.filter((tab) => tab.kind === active?.kind) : action.endsWith("-terminal") ? workspace.tabs.filter((tab) => tab.kind === "terminal") : workspace.tabs;
    const index = tabs.findIndex((tab) => tab.id === active?.id);
    if (action === "move-left" || action === "move-right") { if (active && activePane) void save((s) => moveFloatingTab(s, active.id, activePane.id, Math.max(0, activePane.tabs.indexOf(active.id) + (action === "move-left" ? -1 : 1)))).catch(() => undefined); return; }
    const next = action.startsWith("index-") ? tabs[Number(action.slice(6))] : action.startsWith("next") || action.startsWith("previous") ? tabs[(index + (action.startsWith("next") ? 1 : tabs.length - 1)) % tabs.length] : undefined;
    if (next) void save((s) => activateFloatingTab(s, next.id)).catch(() => undefined);
  };
  useEffect(() => {
    const keydown = (event: KeyboardEvent): void => {
      if (!snapshotRef.current?.settings.enabled || event.defaultPrevented || event.isComposing) return;
      const target = event.target instanceof Element ? event.target : null;
      const inside = Boolean(viewRef.current.open && target && root.current?.contains(target));
      const action = floatingShortcut(event, { mac: macPlatform(), inside, browser: Boolean(target?.closest(".floating-browser")) }); if (!action) return;
      if (document.querySelector("[aria-modal='true']") || target?.closest("[role=menu]")) return;
      event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation();
      if (!event.repeat) actions.current(action);
    };
    // Child effects install before App's shell effects. Keep this listener stable across visibility
    // changes so panel-owned chords are claimed before the shell and xterm see them.
    window.addEventListener("keydown", keydown, true); return () => window.removeEventListener("keydown", keydown, true);
  }, []);
  useEffect(() => window.moshi.onFloatingWorkspace?.((event) => {
    const canOwnInput = (): boolean => snapshotRef.current?.settings.enabled === true && viewRef.current.open && !overlayRef.current && !document.querySelector("[aria-modal='true']");
    if (event.type === "shortcut" && canOwnInput()) {
      claim();
      void save((s) => activateFloatingTab(s, event.id)).then(() => { if (canOwnInput()) actions.current(event.action); }).catch(() => undefined);
    }
    if (event.type === "focus" && canOwnInput()) { claim(); void save((s) => activateFloatingTab(s, event.id)).catch(() => undefined); }
    if (event.type === "browser-state") {
      const tab = snapshotRef.current?.workspace.tabs.find((t) => t.id === event.id); if (tab?.url === event.url || !tab) return;
      void save((s) => ({ ...s, tabs: s.tabs.map((t) => t.id === event.id ? { ...t, url: event.url } : t) })).catch(() => undefined);
    }
  }), [save, claim]);
  useBrowserSurfaces(root, open, workspace, overlayOpen || Boolean(menu), bounds, Boolean(preview));

  // Park hidden floating terminal xterm views so closed/background tabs release GPU/WebGL memory while PTYs stay alive.
  useEffect(() => {
    const tabs = workspace?.tabs ?? [];
    const terminalTabs = tabs.filter((tab) => tab.kind === "terminal");
    const activeIds = new Set<string>();
    if (open && workspace) {
      for (const pane of floatingPanes(workspace.layout)) {
        if (pane.activeTabId) activeIds.add(pane.activeTabId);
      }
    }
    const now = Date.now();
    const validIds = new Set(terminalTabs.map((tab) => tab.id));
    for (const key of hiddenTerminalSince.current.keys()) {
      if (!validIds.has(key)) hiddenTerminalSince.current.delete(key);
    }
    for (const tab of terminalTabs) {
      if (activeIds.has(tab.id)) hiddenTerminalSince.current.delete(tab.id);
      else if (!hiddenTerminalSince.current.has(tab.id)) hiddenTerminalSince.current.set(tab.id, now);
    }
    setParkedTerminals((current) => {
      let changed = false;
      const next = new Set(current);
      for (const id of next) {
        if (!validIds.has(id) || activeIds.has(id)) {
          next.delete(id);
          changed = true;
        }
      }
      return changed ? next : current;
    });

    const parkOpts = terminalSettings?.performanceMode
      ? { delayMs: 30_000, limit: 2 }
      : { delayMs: 120_000, limit: 4 };
    const evaluateParking = (): void => {
      const tickNow = Date.now();
      setParkedTerminals((current) => {
        const candidates = terminalTabs.map((tab) => ({
          sessionId: tab.id,
          connected: true,
          active: activeIds.has(tab.id),
          parked: current.has(tab.id),
          hiddenSince: hiddenTerminalSince.current.get(tab.id),
        }));
        const toPark = sessionsToPark(candidates, tickNow, parkOpts);
        if (!toPark.length) return current;
        const next = new Set(current);
        for (const id of toPark) next.add(id);
        return next;
      });
    };
    evaluateParking();
    if (hiddenTerminalSince.current.size === 0) return;
    const timer = window.setInterval(evaluateParking, 2_000);
    return () => window.clearInterval(timer);
  }, [open, workspace, terminalSettings?.performanceMode]);

  const gesture = (event: ReactPointerEvent, move: (dx: number, dy: number) => void, finish?: () => void): void => {
    if (event.button !== 0) return;
    setMenu(undefined);
    event.preventDefault(); event.currentTarget.setPointerCapture?.(event.pointerId); const x = event.clientX; const y = event.clientY;
    gestureCleanup.current?.();
    const update = (e: PointerEvent): void => move(e.clientX - x, e.clientY - y);
    const end = (): void => { finish?.(); cleanup(); };
    const cleanup = (): void => { window.removeEventListener("pointermove", update); window.removeEventListener("pointerup", end); window.removeEventListener("pointercancel", end); gestureCleanup.current = null; };
    window.addEventListener("pointermove", update); window.addEventListener("pointerup", end); window.addEventListener("pointercancel", end); gestureCleanup.current = cleanup;
  };
  const boundsGesture = (event: ReactPointerEvent, edge?: string): void => {
    if (view.maximized) return; const start = bounds; let staged = start;
    gesture(event, (dx, dy) => { staged = edge ? resizeBounds(start, edge, dx, dy, available) : clampBounds({ ...start, left: start.left + dx, top: start.top + dy }, available); setPreview(staged); }, () => { setView((v) => ({ ...v, bounds: anchorBounds(staged, viewport()), boundsSource: "user" })); setPreview(undefined); });
  };
  if (!snapshot?.settings.enabled) return null;
  const slot = statusSlot ?? (open && view.maximized ? null : boardSlot);
  const inBoard = Boolean(slot && slot === boardSlot);
  const triggerClass = inBoard ? "floating-workspace-toggle--board"
    : docked ? "status-bar__item floating-workspace-toggle--status" : "floating-workspace-toggle";
  const trigger = <button type="button" className={triggerClass} aria-label={t.toggle} aria-expanded={open} data-floating-toggle aria-controls="moshi-floating-workspace" title={`${t.title} · ${macPlatform() ? "⌘⌥A" : "Ctrl+Alt+A"}`} style={!docked && !slot ? triggerStyle : undefined} onClick={() => { if (!movedTrigger.current) toggle(); movedTrigger.current = false; }} onContextMenu={(e) => openMenu("trigger", e)} onPointerDown={(e) => {
    movedTrigger.current = false;
    if (docked || slot) { e.preventDefault(); return; }
    const size = viewport();
    const { triggerPoint, triggerObstacles } = workspaceLayout(viewRef.current, snapshotRef.current?.settings, undefined, size, measurements.current?.protectedRects ?? []);
    let staged = triggerPoint;
    gesture(e, (dx, dy) => { if (Math.hypot(dx, dy) >= 4) movedTrigger.current = true; if (movedTrigger.current) { staged = clampTrigger({ x: triggerPoint.x + dx, y: triggerPoint.y + dy }, size); setView((v) => ({ ...v, trigger: staged })); } }, () => { if (movedTrigger.current) setView((v) => ({ ...v, trigger: keepTriggerClear(staged, triggerObstacles, size) })); });
  }}><FloatingIcon name="workspace" />{statusSlot && snapshot.settings.triggerLocation === "status-bar" ? <span>{t.title}</span> : null}</button>;
  const focusPane = (paneId: string): void => { if (snapshotRef.current?.workspace.focusedPaneId !== paneId) void save((s) => ({ ...s, focusedPaneId: paneId })).catch(() => undefined); };
  const rects = workspace ? layoutRects(workspace.layout) : [];
  const mod = macPlatform() ? "⌘" : "Ctrl";
  const shift = macPlatform() ? "⇧" : "Shift";
  const emptyActions: EmptyAction[] = [
    { label: t.newTerminal, icon: "terminal", keys: [mod, "T"], run: () => { void create("terminal").catch(() => undefined); } },
    { label: t.newNote, icon: "markdown", keys: [shift, mod, "M"], run: () => { void create("markdown").catch(() => undefined); } },
    { label: t.openNote, icon: "markdown", keys: [shift, mod, "O"], run: openNotes },
    { label: t.newBrowser, icon: "browser", keys: [shift, mod, "B"], run: () => { void create("browser").catch(() => undefined); } },
    { label: t.minimize, icon: "minus", keys: [mod, "W"], run: () => show(false) },
  ];
  return <>
    {slot ? createPortal(trigger, slot) : !docked ? trigger : null}
    <div ref={root} id="moshi-floating-workspace" role="region" onPointerDownCapture={claim} onFocusCapture={claim} aria-label={t.title} aria-hidden={!open} inert={!open} tabIndex={-1} data-floating-workspace-panel data-maximized={view.maximized} className={`floating-workspace${open ? " is-open" : ""}`} style={{ left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height, visibility: open ? "visible" : "hidden", pointerEvents: open ? undefined : "none" }}>
      <div className="floating-workspace__surface">
      <div className="floating-workspace__titlebar" onPointerDown={(e) => { if (!(e.target as Element).closest("button,input,textarea,select,[role=tab],[data-floating-no-drag]")) boundsGesture(e); }} onDoubleClick={(e) => { if (!(e.target as Element).closest("button,input,[role=tab],[data-floating-no-drag]")) setView((v) => ({ ...v, maximized: !v.maximized })); }}>
        <FloatingTabStrip tabs={workspace?.tabs ?? []} activeId={active?.id} t={t} title={title} width={bounds.width} dragged={dragged}
          activate={(id) => { void save((s) => activateFloatingTab(s, id)).catch(() => undefined); }} close={(id) => close([id])} rename={startRename}
          reorder={(id, target, after) => { if (id === target) return; void save((s) => { const pane = floatingPanes(s.layout).find((p) => p.tabs.includes(target)); if (!pane) return s; const remaining = pane.tabs.filter((t) => t !== id); return moveFloatingTab(s, id, pane.id, remaining.indexOf(target) + (after ? 1 : 0)); }).catch(() => undefined); }}
          context={(tab, event) => openMenu(tab.id, event)} />
        <button type="button" className="floating-workspace__new-tab" aria-label={t.newTab} aria-haspopup="menu" aria-expanded={menu?.id === "new"} title={t.newTab} onClick={(e) => openMenu("new", e, true)}><FloatingIcon name="plus" /></button>
        <span className="floating-workspace__grab" aria-hidden="true" />
        <div className="floating-workspace__controls">
          {open && view.maximized && !slot ? trigger : null}
          {defaultAgent && <button type="button" aria-label={t[defaultAgent]} title={t[defaultAgent]} onClick={() => { void create("terminal", defaultAgent).catch(() => undefined); }}><AgentGlyph agent={defaultAgent} /></button>}
          <button type="button" aria-label={t.settings} title={t.settings} onClick={() => setSettingsOpen(true)}><FloatingIcon name="settings" /></button>
          <button type="button" aria-label={view.maximized ? t.restore : t.maximize} aria-pressed={view.maximized} title={`${view.maximized ? t.restore : t.maximize} · ${mod}+${shift}+Enter`} onClick={() => setView((v) => ({ ...v, maximized: !v.maximized }))}><FloatingIcon name={view.maximized ? "restore" : "maximize"} /></button>
          <button type="button" aria-label={t.hide} title={`${t.minimize} · ${mod}+W`} onClick={() => show(false)}><FloatingIcon name="minus" /></button>
        </div>
      </div>
      {error && <p className="floating-workspace__error" role="alert">{t.error}</p>}
      <div className="floating-workspace__body" ref={body}>
        {!workspace?.tabs.length && <FloatingEmptyState actions={emptyActions} t={t} focus={focusSurface} />}
        {workspace?.tabs.map((tab) => {
          const entry = rects.find(({ node }) => node.type === "pane" && node.tabs.includes(tab.id)); if (!entry || entry.node.type !== "pane") return null;
          const pane = entry.node; const visible = pane.activeTabId === tab.id;
          return <div key={tab.id} className={`floating-workspace__pane${workspace.focusedPaneId === pane.id ? " is-focused" : ""}`} style={{ ...rectStyle(entry.rect), display: visible ? undefined : "none" }} aria-hidden={!visible} inert={!visible} data-floating-pane={pane.id} onPointerDownCapture={() => focusPane(pane.id)} onFocusCapture={() => focusPane(pane.id)} onDragOver={(e) => { if (dragged.current) e.preventDefault(); }} onDrop={(e) => { e.preventDefault(); if (dragged.current) { const id = dragged.current; void save((s) => moveFloatingTab(s, id, pane.id, pane.tabs.length)).catch(() => undefined); dragged.current = null; } }}>
            <PageBoundary language={language} label={title(tab)} visible={open && visible}>
              {tab.kind === "terminal" ? (
                !settled ? <div className="floating-terminal__loading" role="status">{t.loading}</div>
                  : parkedTerminals.has(tab.id) && !(open && visible) ? <div className="floating-terminal__loading" data-floating-terminal-parked="true" />
                  : <FloatingTerminalView id={tab.id} active={open && visible} focused={workspace.focusedPaneId === pane.id}
                      language={language} settings={terminalSettings} colorScheme={colorScheme} onOpenFile={onOpenFile} onOpenWebLink={onOpenWebLink} />
              ) : tab.kind === "browser" ? (
                <FloatingBrowserView id={tab.id} url={tab.url ?? "about:blank"} t={t} active={open && visible && workspace.focusedPaneId === pane.id} />
              ) : (
                <FloatingNoteView id={tab.id} closing={closingNotes.has(tab.id)} t={t} directory={snapshot.notesDirectory}
                  active={open && visible && workspace.focusedPaneId === pane.id} />
              )}
            </PageBoundary>
          </div>;
        })}
        {rects.filter((entry) => entry.node.type === "pane" && !entry.node.tabs.length && workspace?.tabs.length).map(({ node, rect }) => <div key={node.id} className="floating-workspace__pane floating-workspace__empty-pane" style={rectStyle(rect)} onClick={() => focusPane(node.id)} onDragOver={(e) => { if (dragged.current) e.preventDefault(); }} onDrop={(e) => { e.preventDefault(); if (dragged.current) { const id = dragged.current; void save((s) => moveFloatingTab(s, id, node.id, 0)).catch(() => undefined); dragged.current = null; } }}>{t.empty}</div>)}
        {rects.filter((entry) => entry.node.type === "split").map(({ node, rect }) => {
          if (node.type !== "split") return null; const vertical = node.direction === "vertical";
          return <div key={node.id} role="separator" aria-label={t.resize} aria-orientation={vertical ? "vertical" : "horizontal"} aria-valuenow={Math.round(node.ratio * 100)} tabIndex={0} title={t.keyboardResize} className={`floating-workspace__divider ${vertical ? "is-vertical" : "is-horizontal"}`} style={vertical ? { left: `${rect.left + rect.width * node.ratio}%`, top: `${rect.top}%`, height: `${rect.height}%` } : { left: `${rect.left}%`, top: `${rect.top + rect.height * node.ratio}%`, width: `${rect.width}%` }} onKeyDown={(e) => { if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return; e.preventDefault(); const ratio = node.ratio + (["ArrowLeft", "ArrowUp"].includes(e.key) ? -0.05 : 0.05); void save((s) => ({ ...s, layout: mapFloatingNode(s.layout, (n) => n.id === node.id && n.type === "split" ? { ...n, ratio: Math.max(.15, Math.min(.85, ratio)) } : n) })).catch(() => undefined); }} onPointerDown={(e) => {
            const area = body.current?.getBoundingClientRect(); if (!area) return;
            let ratio = node.ratio;
            gesture(e, (dx, dy) => { ratio = Math.max(.15, Math.min(.85, node.ratio + (vertical ? dx / (area.width * rect.width / 100) : dy / (area.height * rect.height / 100)))); if (snapshotRef.current) { const s = snapshotRef.current; setSnapshot({ ...s, workspace: { ...s.workspace, layout: mapFloatingNode(s.workspace.layout, (n) => n.id === node.id && n.type === "split" ? { ...n, ratio } : n) } }); } }, () => { void save((s) => ({ ...s, layout: mapFloatingNode(s.layout, (n) => n.id === node.id && n.type === "split" ? { ...n, ratio } : n) })).catch(() => undefined); });
          }} />;
        })}
      </div>
      </div>
      {!view.maximized && ["n", "ne", "e", "se", "s", "sw", "w", "nw"].map((edge) => <div key={edge} className={`floating-workspace__resize floating-workspace__resize--${edge}`} data-resize-edge={edge} onPointerDown={(e) => boundsGesture(e, edge)} />)}
    </div>
    {menu && <FloatingMenu state={menu} dismiss={dismissMenu}>
      {menu.id === "trigger" ? <>
        <button role="menuitem" onClick={() => { void act(() => invokeFloating<FloatingSnapshot>(ch.settings, { triggerLocation: snapshot.settings.triggerLocation === "status-bar" ? "floating-button" : "status-bar" })).catch(() => undefined); dismissMenu(false); }}>{snapshot.settings.triggerLocation === "status-bar" ? t.moveToFloating : t.moveToStatus}</button>
        <button role="menuitem" onClick={() => { setView((v) => ({ ...v, maximized: false, trigger: null, boundsSource: "default", bounds: anchorBounds(defaultBounds(available), viewport()) })); dismissMenu(true); }}>{t.reset}</button>
        <button role="menuitem" onClick={() => { setSettingsOpen(true); dismissMenu(false); }}>{t.settings}</button>
        <hr /><button role="menuitem" onClick={() => { void act(() => invokeFloating<FloatingSnapshot>(ch.settings, { enabled: false })).catch(() => undefined); dismissMenu(false); }}>{t.disable}</button>
      </> : menu.id === "new" ? <>
        {emptyActions.slice(0, 4).map((action) => <button key={action.label} role="menuitem" onClick={() => { dismissMenu(false); action.run(); }}><FloatingIcon name={action.icon} /><span>{action.label}</span><FloatingShortcutKeys keys={action.keys} /></button>)}
        <hr />
        <button role="menuitem" disabled={!active} onClick={() => { split("vertical"); dismissMenu(false); }}><FloatingIcon name="split-right" /><span>{t.splitRight}</span><FloatingShortcutKeys keys={[mod, "D"]} /></button>
        <button role="menuitem" disabled={!active} onClick={() => { split("horizontal"); dismissMenu(false); }}><FloatingIcon name="split-down" /><span>{t.splitDown}</span><FloatingShortcutKeys keys={[shift, mod, "D"]} /></button>
        <hr />{(["claude", "codex"] as const).map((agent) => <button key={agent} role="menuitem" onClick={() => { void create("terminal", agent).catch(() => undefined); dismissMenu(false); }}><AgentGlyph agent={agent} /><span>{t[agent]}</span></button>)}
      </> : (() => {
        const tab = workspace?.tabs.find((tab) => tab.id === menu.id); if (!tab || !workspace) return null;
        const index = workspace.tabs.indexOf(tab);
        return <><button role="menuitem" onClick={() => startRename(tab)}>{t.rename}</button>
          <button role="menuitem" onClick={() => { close([tab.id]); dismissMenu(false); }}>{t.close}</button>
          <button role="menuitem" disabled={workspace.tabs.length < 2} onClick={() => { close(workspace.tabs.filter((t) => t.id !== tab.id).map((t) => t.id)); dismissMenu(false); }}>{t.closeOthers}</button>
          <button role="menuitem" disabled={index === 0} onClick={() => { close(workspace.tabs.slice(0, index).map((t) => t.id)); dismissMenu(false); }}>{t.closeLeft}</button>
          <button role="menuitem" disabled={index === workspace.tabs.length - 1} onClick={() => { close(workspace.tabs.slice(index + 1).map((t) => t.id)); dismissMenu(false); }}>{t.closeRight}</button>
          <hr /><button role="menuitem" onClick={() => { void save((s) => activateFloatingTab(s, tab.id)).then(() => split("vertical")).catch(() => undefined); dismissMenu(false); }}>{t.splitRight}</button>
          <button role="menuitem" onClick={() => { void save((s) => activateFloatingTab(s, tab.id)).then(() => split("horizontal")).catch(() => undefined); dismissMenu(false); }}>{t.splitDown}</button>
          {tab.kind === "browser" && <button role="menuitem" onClick={() => { void act(async (current) => { const next = await invokeFloating<FloatingSnapshot>(ch.create, { kind: "browser" }); return invokeFloating<FloatingSnapshot>(ch.save, { ...next.workspace, tabs: next.workspace.tabs.map((t) => t.id === next.workspace.tabs.at(-1)?.id ? { ...t, url: current.workspace.tabs.find((t) => t.id === tab.id)?.url } : t) }); }).catch(() => undefined); dismissMenu(false); }}>{t.duplicate}</button>}</>;
      })()}
    </FloatingMenu>}
    {overlayOpen && <FloatingDialog dismiss={dismissDialog} title={settingsOpen ? t.settings : notes !== null ? t.notes : renaming ? t.rename : t.close}>
      {settingsOpen ? <PageBoundary language={language} label={t.settings}><FloatingWorkspaceSettingsPage language={language} /></PageBoundary> : notes !== null ? <><h3>{t.notes}</h3>{notes.length ? notes.map((note) => <button key={note.id} type="button" onClick={() => { void act(() => invokeFloating<FloatingSnapshot>(ch.openNote, { id: note.id })).then(() => setNotes(null)).catch(() => undefined); }}>{["markdown"].includes(note.title) ? t.markdown : note.title}</button>) : <p>{t.noNotes}</p>}<button type="button" onClick={() => { void act(() => invokeFloating<FloatingSnapshot | null>(ch.openDocument)).then(() => setNotes(null)).catch(() => undefined); }}>{t.importNote}</button></> : renaming ? <form onSubmit={(e) => { e.preventDefault(); const id = renaming; void save((s) => ({ ...s, tabs: s.tabs.map((tab) => tab.id === id ? { ...tab, title: name.trim() || tab.kind } : tab) })).then(() => setRenaming(undefined)).catch(() => undefined); }}><label>{t.tabName}<input aria-label={t.tabName} autoFocus value={name} maxLength={200} onChange={(e) => setName(e.target.value)} /></label><button type="submit">{t.save}</button></form> : <><p>{t.confirmClose}</p><button type="button" onClick={() => { close(closeRequest!, true); setCloseRequest(undefined); }}>{t.confirm}</button></>}
      <button type="button" onClick={dismissDialog}>{settingsOpen ? t.done : t.cancel}</button>
    </FloatingDialog>}
  </>;
}
