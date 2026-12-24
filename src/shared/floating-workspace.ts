// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import type { BrowserSignInImportOffer } from "./browser-cookies/types";
import type { TerminalChunk } from "./contracts";

export const FLOATING_LOCAL_HOST_ID = "moshi-floating-local";
// A local scratch workspace: no selected-host identity or credentials cross this contract.
export type FloatingTabKind = "terminal" | "browser" | "markdown";
export interface FloatingTab { id: string; kind: FloatingTabKind; title: string; url?: string; agent?: "claude" | "codex" }
export interface FloatingPane { type: "pane"; id: string; tabs: string[]; activeTabId: string | null }
export interface FloatingSplit { type: "split"; id: string; direction: "vertical" | "horizontal"; ratio: number; first: FloatingNode; second: FloatingNode }
export type FloatingNode = FloatingPane | FloatingSplit;
export interface FloatingWorkspace { version: 1; tabs: FloatingTab[]; layout: FloatingNode; focusedPaneId: string }
export interface FloatingSettings { enabled: boolean; directory: string; triggerLocation: "floating-button" | "status-bar" }
export interface FloatingSnapshot { settings: FloatingSettings; workspace: FloatingWorkspace; notesDirectory: string }
export interface FloatingNote { id: string; title: string }
export type FloatingWorkspaceEvent =
  | ({ type: "terminal-data" } & TerminalChunk)
  | { type: "terminal-exit"; connectionId: string }
  | { type: "browser-state"; id: string; url: string; title: string; back: boolean; forward: boolean; loading: boolean; failed?: boolean }
  | { type: "browser-sign-in-import-offer"; id: string; offer: BrowserSignInImportOffer | null }
  | { type: "shortcut"; id: string; action: import("./floating-workspace-shortcuts").FloatingShortcut }
  | { type: "focus"; id: string };
export const defaultFloatingSettings: FloatingSettings = { enabled: true, directory: "", triggerLocation: "floating-button" };
export const floatingId = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9_-]{1,100}$/u.test(value);

export function floatingBrowserUrl(input: unknown): string | null {
  if (input === "about:blank") return input;
  if (typeof input !== "string" || input.length > 8192) return null;
  try { const url = new URL(input); return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? url.href : null; } catch { return null; }
}
export function emptyFloatingWorkspace(): FloatingWorkspace {
  return { version: 1, tabs: [], layout: { type: "pane", id: "moshi-floating-root", tabs: [], activeTabId: null }, focusedPaneId: "moshi-floating-root" };
}
export function floatingPanes(node: FloatingNode): FloatingPane[] { return node.type === "pane" ? [node] : [...floatingPanes(node.first), ...floatingPanes(node.second)]; }
export function mapFloatingNode(node: FloatingNode, change: (node: FloatingNode) => FloatingNode): FloatingNode {
  return change(node.type === "pane" ? node : { ...node, first: mapFloatingNode(node.first, change), second: mapFloatingNode(node.second, change) });
}
export function normalizeFloatingWorkspace(value: unknown): FloatingWorkspace {
  const empty = emptyFloatingWorkspace();
  if (!value || typeof value !== "object") return empty;
  const raw = value as Partial<FloatingWorkspace>;
  const ids = new Set<string>();
  const tabs: FloatingTab[] = [];
  for (const tab of Array.isArray(raw.tabs) ? raw.tabs.slice(0, 96) : []) {
    if (!tab || !floatingId(tab.id) || ids.has(tab.id) || !["terminal", "browser", "markdown"].includes(tab.kind)) continue;
    const url = tab.kind === "browser" ? floatingBrowserUrl(tab.url ?? "about:blank") : undefined;
    if (url === null) continue;
    ids.add(tab.id);
    tabs.push({ id: tab.id, kind: tab.kind, title: typeof tab.title === "string" ? tab.title.slice(0, 200) : tab.kind, ...(url ? { url } : {}), ...(tab.kind === "terminal" && ["claude", "codex"].includes(tab.agent ?? "") ? { agent: tab.agent } : {}) });
  }
  const placed = new Set<string>(); const nodeIds = new Set<string>();
  const parse = (node: unknown, depth: number): FloatingNode | null => {
    if (!node || typeof node !== "object" || depth > 12) return null;
    const n = node as FloatingNode;
    if (!floatingId(n.id) || nodeIds.has(n.id)) return null;
    nodeIds.add(n.id);
    if (n.type === "pane") {
      const own = (Array.isArray(n.tabs) ? n.tabs : []).filter((id) => { if (!ids.has(id) || placed.has(id)) return false; placed.add(id); return true; });
      return { type: "pane", id: n.id, tabs: own, activeTabId: own.includes(n.activeTabId ?? "") ? n.activeTabId : own[0] ?? null };
    }
    if (n.type !== "split" || !["vertical", "horizontal"].includes(n.direction)) return null;
    const first = parse(n.first, depth + 1); const second = parse(n.second, depth + 1);
    if (!first || !second) return first ?? second;
    return { type: "split", id: n.id, direction: n.direction, ratio: Number.isFinite(n.ratio) ? Math.max(0.15, Math.min(0.85, n.ratio)) : 0.5, first, second };
  };
  let layout = parse(raw.layout, 0) ?? empty.layout;
  const firstId = floatingPanes(layout)[0].id;
  layout = mapFloatingNode(layout, (n) => n.type === "pane" && n.id === firstId ? { ...n, tabs: [...n.tabs, ...tabs.filter((t) => !placed.has(t.id)).map((t) => t.id)], activeTabId: n.activeTabId ?? tabs[0]?.id ?? null } : n);
  return { version: 1, tabs, layout, focusedPaneId: floatingPanes(layout).some((p) => p.id === raw.focusedPaneId) ? raw.focusedPaneId! : firstId };
}
export function addFloatingTab(state: FloatingWorkspace, tab: FloatingTab): FloatingWorkspace {
  const pane = floatingPanes(state.layout).find((p) => p.id === state.focusedPaneId) ?? floatingPanes(state.layout)[0];
  return normalizeFloatingWorkspace({ ...state, tabs: [...state.tabs, tab], layout: mapFloatingNode(state.layout, (n) => n.id === pane.id && n.type === "pane" ? { ...n, tabs: [...n.tabs, tab.id], activeTabId: tab.id } : n) });
}
export function activateFloatingTab(state: FloatingWorkspace, id: string): FloatingWorkspace {
  const pane = floatingPanes(state.layout).find((p) => p.tabs.includes(id));
  return pane ? { ...state, focusedPaneId: pane.id, layout: mapFloatingNode(state.layout, (n) => n.id === pane.id && n.type === "pane" ? { ...n, activeTabId: id } : n) } : state;
}
function collapseEmpty(node: FloatingNode): FloatingNode {
  if (node.type === "pane") return node;
  const first = collapseEmpty(node.first); const second = collapseEmpty(node.second);
  if (first.type === "pane" && !first.tabs.length) return second;
  if (second.type === "pane" && !second.tabs.length) return first;
  return { ...node, first, second };
}
export function closeFloatingTab(state: FloatingWorkspace, id: string): FloatingWorkspace {
  const layout = mapFloatingNode(state.layout, (n) => {
    if (n.type !== "pane") return n;
    const index = n.tabs.indexOf(id); const tabs = n.tabs.filter((t) => t !== id);
    return { ...n, tabs, activeTabId: n.activeTabId === id ? tabs[Math.max(0, index - 1)] ?? tabs[0] ?? null : n.activeTabId };
  });
  return normalizeFloatingWorkspace({ ...state, tabs: state.tabs.filter((t) => t.id !== id), layout: collapseEmpty(layout) });
}
export function moveFloatingTab(state: FloatingWorkspace, id: string, paneId: string, index: number): FloatingWorkspace {
  if (!state.tabs.some((t) => t.id === id) || !floatingPanes(state.layout).some((p) => p.id === paneId)) return state;
  const layout = mapFloatingNode(state.layout, (n) => {
    if (n.type !== "pane") return n;
    const tabs = n.tabs.filter((t) => t !== id);
    if (n.id === paneId) tabs.splice(Math.max(0, index), 0, id);
    return { ...n, tabs, activeTabId: n.id === paneId ? id : n.activeTabId === id ? tabs[0] ?? null : n.activeTabId };
  });
  const target = floatingPanes(layout).find((pane) => pane.id === paneId)!;
  const position = target.tabs.indexOf(id); const following = target.tabs[position + 1]; const preceding = target.tabs[position - 1];
  const tabs = state.tabs.filter((tab) => tab.id !== id);
  const insertion = following ? tabs.findIndex((tab) => tab.id === following) : preceding ? tabs.findIndex((tab) => tab.id === preceding) + 1 : Math.min(state.tabs.findIndex((tab) => tab.id === id), tabs.length);
  tabs.splice(Math.max(0, insertion), 0, state.tabs.find((tab) => tab.id === id)!);
  return normalizeFloatingWorkspace({ ...state, tabs, focusedPaneId: paneId, layout: collapseEmpty(layout) });
}
export function splitFloatingPane(state: FloatingWorkspace, id: string, direction: FloatingSplit["direction"], newPaneId: string, targetPaneId?: string): FloatingWorkspace {
  const source = floatingPanes(state.layout).find((p) => p.tabs.includes(id));
  const target = floatingPanes(state.layout).find((p) => p.id === (targetPaneId ?? source?.id));
  if (!source || !target || !floatingId(newPaneId)) return state;
  const leaf: FloatingPane = { type: "pane", id: newPaneId, tabs: [id], activeTabId: id };
  const removed = mapFloatingNode(state.layout, (n) => n.type === "pane" ? { ...n, tabs: n.tabs.filter((t) => t !== id), activeTabId: n.activeTabId === id ? n.tabs.find((t) => t !== id) ?? null : n.activeTabId } : n);
  const layout = mapFloatingNode(removed, (n) => n.type === "pane" && n.id === target.id ? {
    type: "split", id: `split-${newPaneId}`, direction, ratio: 0.5,
    first: { ...n, tabs: n.tabs.filter((t) => t !== id), activeTabId: n.activeTabId === id ? n.tabs.find((t) => t !== id) ?? null : n.activeTabId }, second: leaf,
  } : n);
  return normalizeFloatingWorkspace({ ...state, layout: target.id === source.id ? layout : collapseEmpty(layout), focusedPaneId: newPaneId });
}
