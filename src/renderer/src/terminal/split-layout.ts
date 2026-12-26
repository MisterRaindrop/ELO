/*
 * The split tree and its rules follow Orca (https://github.com/stablyai/orca):
 * src/shared/workspace-layout/terminal-tab-types.ts, and the close-successor and divider rules of
 * src/renderer/src/lib/pane-manager/pane-layout. Dropping a pane on another's edge follows its pane
 * drag (pane-drag-pointer.ts: the edge nearest the pointer; pane-drag-reorder.ts: the drops that
 * change nothing; pane-tree-ops.ts: insertPaneNextTo). Orca does them on the DOM; here they are pure.
 *
 * MIT License
 *
 * Copyright (c) 2026 Lovecast Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import type { TerminalSplitDirection, TerminalSplitLayout, TerminalSplitNode } from "../../../shared/contracts";

export type { TerminalSplitDirection, TerminalSplitLayout, TerminalSplitNode };

/** Which side of the pane a split puts the new one: "vertical" is a side-by-side split. */
export type PaneDirection = "left" | "right" | "up" | "down";

/** A pane's place as fractions of the tab's area. */
export interface PaneRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** A divider between the two halves of one split; `path` finds the split from the root. */
export interface SplitDivider {
  path: Array<"first" | "second">;
  direction: TerminalSplitDirection;
  /** The whole split's area; the divider sits at `ratio` across it. */
  area: PaneRect;
  ratio: number;
}

/** Orca's smallest pane, in pixels. */
export const minPanePx = 50;
const defaultRatio = 0.5;

export function leafIds(node: TerminalSplitNode): string[] {
  return node.type === "leaf" ? [node.leafId] : [...leafIds(node.first), ...leafIds(node.second)];
}

/** Splits `leafId`, putting `newLeafId` right of it (vertical) or below it (horizontal). */
export function splitLeaf(node: TerminalSplitNode, leafId: string, newLeafId: string, direction: TerminalSplitDirection): TerminalSplitNode {
  return insertLeaf(node, leafId, newLeafId, direction === "vertical" ? "right" : "down");
}

/** Splits `leafId` in half, putting `newLeafId` on its `side` (Orca's insertPaneNextTo). */
export function insertLeaf(node: TerminalSplitNode, leafId: string, newLeafId: string, side: PaneDirection): TerminalSplitNode {
  if (node.type === "leaf") {
    if (node.leafId !== leafId) return node;
    const added: TerminalSplitNode = { type: "leaf", leafId: newLeafId };
    const addedFirst = side === "left" || side === "up";
    return {
      type: "split",
      direction: side === "left" || side === "right" ? "vertical" : "horizontal",
      first: addedFirst ? added : node,
      second: addedFirst ? node : added,
      ratio: defaultRatio,
    };
  }
  const first = insertLeaf(node.first, leafId, newLeafId, side);
  const second = first === node.first ? insertLeaf(node.second, leafId, newLeafId, side) : node.second;
  return first === node.first && second === node.second ? node : { ...node, first, second };
}

/**
 * The side of a pane a drop at `point` takes: the edge nearest it, measured across the pane's own
 * width and height (Orca's pane drag; ties go up, down, left, right in that order).
 */
export function paneDropSide(rect: PaneRect, point: { x: number; y: number }): PaneDirection {
  if (!(rect.width > 0 && rect.height > 0)) return "right";
  const x = (point.x - rect.left) / rect.width;
  const y = (point.y - rect.top) / rect.height;
  const distances: Array<[PaneDirection, number]> = [["up", y], ["down", 1 - y], ["left", x], ["right", 1 - x]];
  return distances.reduce((nearest, entry) => (entry[1] < nearest[1] ? entry : nearest))[0];
}

/**
 * Whether dropping `sourceLeafId` on `side` of `targetLeafId` leaves the tree as it is: the same
 * pane, or the two already halves of one split with the source on that side (Orca's isPaneDropNoOp).
 */
export function isPaneDropNoOp(root: TerminalSplitNode, sourceLeafId: string, targetLeafId: string, side: PaneDirection): boolean {
  if (sourceLeafId === targetLeafId) return true;
  const walk = (node: TerminalSplitNode): boolean => {
    if (node.type === "leaf") return false;
    const { first, second } = node;
    if (first.type === "leaf" && second.type === "leaf") {
      const sourceFirst = first.leafId === sourceLeafId && second.leafId === targetLeafId;
      const sourceSecond = first.leafId === targetLeafId && second.leafId === sourceLeafId;
      if (sourceFirst || sourceSecond) {
        // Across the split (above a side-by-side pair, say) the drop makes a new split.
        if ((side === "left" || side === "right") !== (node.direction === "vertical")) return false;
        return side === "right" || side === "down" ? sourceSecond : sourceFirst;
      }
    }
    return walk(first) || walk(second);
  };
  return walk(root);
}

/** The tree without `leafId`, its sibling taking the split's place; undefined when nothing is left. */
export function removeLeaf(node: TerminalSplitNode, leafId: string): TerminalSplitNode | undefined {
  if (node.type === "leaf") return node.leafId === leafId ? undefined : node;
  const first = removeLeaf(node.first, leafId);
  const second = removeLeaf(node.second, leafId);
  if (!first) return second;
  if (!second) return first;
  return first === node.first && second === node.second ? node : { ...node, first, second };
}

/**
 * The pane that takes over the focus when `leafId` closes: the one touching the edge it frees, as
 * Orca picks it. An orthogonal split touches that edge with every child; reading order breaks the tie.
 */
export function closeSuccessor(root: TerminalSplitNode, leafId: string): string | undefined {
  const walk = (node: TerminalSplitNode): string | undefined | null => {
    if (node.type === "leaf") return null;
    const firstIsClosed = node.first.type === "leaf" && node.first.leafId === leafId;
    const secondIsClosed = node.second.type === "leaf" && node.second.leafId === leafId;
    if (firstIsClosed || secondIsClosed) {
      let sibling = firstIsClosed ? node.second : node.first;
      while (sibling.type === "split") {
        sibling = sibling.direction === node.direction && !firstIsClosed ? sibling.second : sibling.first;
      }
      return sibling.leafId;
    }
    const inFirst = walk(node.first);
    return inFirst !== null ? inFirst : walk(node.second);
  };
  return walk(root) ?? undefined;
}

/** Sets the ratio of the split at `path`, keeping both sides at least `minPanePx` of `sizePx`. */
export function setRatio(node: TerminalSplitNode, path: SplitDivider["path"], ratio: number, sizePx?: number): TerminalSplitNode {
  if (node.type === "leaf") return node;
  if (path.length === 0) {
    const clamped = clampRatio(ratio, sizePx);
    return clamped === (node.ratio ?? defaultRatio) ? node : { ...node, ratio: clamped };
  }
  const [step, ...rest] = path;
  const child = setRatio(node[step], rest, ratio, sizePx);
  return child === node[step] ? node : { ...node, [step]: child };
}

function clampRatio(ratio: number, sizePx?: number): number {
  // Orca: a split too small for two minima splits evenly rather than going negative.
  const min = sizePx && sizePx > 0 ? Math.min(minPanePx, sizePx / 2) / sizePx : 0.05;
  const value = Number.isFinite(ratio) ? ratio : defaultRatio;
  return Math.min(Math.max(value, min), 1 - min);
}

/** Every split back to half and half. */
export function equalize(node: TerminalSplitNode): TerminalSplitNode {
  if (node.type === "leaf") return node;
  return { ...node, ratio: defaultRatio, first: equalize(node.first), second: equalize(node.second) };
}

/** Where each pane sits, as fractions of the tab's area. */
export function paneRects(node: TerminalSplitNode, area: PaneRect = { left: 0, top: 0, width: 1, height: 1 }): Record<string, PaneRect> {
  const rects: Record<string, PaneRect> = Object.create(null);
  function visit(current: TerminalSplitNode, bounds: PaneRect): void {
    if (current.type === "leaf") {
      rects[current.leafId] = bounds;
      return;
    }
    const [first, second] = splitArea(bounds, current.direction, current.ratio ?? defaultRatio);
    visit(current.first, first);
    visit(current.second, second);
  }
  visit(node, area);
  return rects;
}

export function dividers(node: TerminalSplitNode, area: PaneRect = { left: 0, top: 0, width: 1, height: 1 }, path: SplitDivider["path"] = []): SplitDivider[] {
  if (node.type === "leaf") return [];
  const ratio = node.ratio ?? defaultRatio;
  const [first, second] = splitArea(area, node.direction, ratio);
  return [
    { path, direction: node.direction, area, ratio },
    ...dividers(node.first, first, [...path, "first"]),
    ...dividers(node.second, second, [...path, "second"]),
  ];
}

function splitArea(area: PaneRect, direction: TerminalSplitDirection, ratio: number): [PaneRect, PaneRect] {
  if (direction === "vertical") {
    const width = area.width * ratio;
    return [{ ...area, width }, { ...area, left: area.left + width, width: area.width - width }];
  }
  const height = area.height * ratio;
  return [{ ...area, height }, { ...area, top: area.top + height, height: area.height - height }];
}

/**
 * The pane next to `leafId` on that side: of the panes sharing the edge, the one overlapping it
 * most, then the one nearest its top-left. Undefined at the tab's edge.
 */
export function neighbor(root: TerminalSplitNode, leafId: string, direction: PaneDirection): string | undefined {
  const rects = paneRects(root);
  const from = rects[leafId];
  if (!from) return undefined;
  const near = (a: number, b: number): boolean => Math.abs(a - b) < 1e-6;
  const horizontal = direction === "left" || direction === "right";
  let best: { id: string; overlap: number; distance: number } | undefined;
  for (const [id, rect] of Object.entries(rects)) {
    if (id === leafId) continue;
    const touches = direction === "right" ? near(rect.left, from.left + from.width)
      : direction === "left" ? near(rect.left + rect.width, from.left)
        : direction === "down" ? near(rect.top, from.top + from.height)
          : near(rect.top + rect.height, from.top);
    if (!touches) continue;
    const overlap = horizontal
      ? Math.min(rect.top + rect.height, from.top + from.height) - Math.max(rect.top, from.top)
      : Math.min(rect.left + rect.width, from.left + from.width) - Math.max(rect.left, from.left);
    if (overlap <= 1e-6) continue;
    const distance = horizontal ? Math.abs(rect.top - from.top) : Math.abs(rect.left - from.left);
    if (!best || overlap > best.overlap + 1e-6 || (near(overlap, best.overlap) && distance < best.distance)) {
      best = { id, overlap, distance };
    }
  }
  return best?.id;
}

/** The layout with `leafId` gone, the focus moved to its successor; undefined when nothing is left. */
export function layoutWithout(layout: TerminalSplitLayout, leafId: string): TerminalSplitLayout | undefined {
  const root = removeLeaf(layout.root, leafId);
  if (!root) return undefined;
  const ids = leafIds(root);
  const activeLeafId = layout.activeLeafId === leafId
    ? closeSuccessor(layout.root, leafId) ?? ids[0]
    : ids.includes(layout.activeLeafId) ? layout.activeLeafId : ids[0];
  return {
    root,
    activeLeafId,
    ...(layout.expandedLeafId && layout.expandedLeafId !== leafId ? { expandedLeafId: layout.expandedLeafId } : {}),
  };
}

/**
 * Who carries on a tab whose own session `leafId` leaves it: the pane taking the focus, or when its
 * session is gone, the first other one still here. `layout` is the tab's layout under that pane, or
 * undefined when one pane is left (a tab that is not split). Undefined when no pane is left.
 */
export function tabHandover(
  layout: TerminalSplitLayout,
  leafId: string,
  isLive: (id: string) => boolean,
): { headId: string; layout?: TerminalSplitLayout } | undefined {
  const next = layoutWithout(layout, leafId);
  const headId = next ? [next.activeLeafId, ...leafIds(next.root)].find(isLive) : undefined;
  if (!next || !headId) return undefined;
  return next.root.type === "split" ? { headId, layout: { ...next, activeLeafId: headId } } : { headId };
}

/**
 * The layouts read from disk merged under `current`, those made before the read: each session ends
 * up in one layout only. What was made meanwhile wins; a read layout gives up any session already
 * held, as when that pane closes (a read tab whose own session is held goes on as the pane taking
 * the focus), and so does a later read layout holding a session an earlier one holds.
 */
export function mergeLoadedLayouts(
  loaded: Readonly<Record<string, TerminalSplitLayout>>,
  current: Readonly<Record<string, TerminalSplitLayout>>,
): Record<string, TerminalSplitLayout> {
  const held = new Set([...Object.keys(current), ...Object.values(current).flatMap((layout) => leafIds(layout.root))]);
  const kept: Record<string, TerminalSplitLayout> = {};
  for (const [key, layout] of Object.entries(loaded)) {
    if (key in current) continue;
    let head = key;
    let rest: TerminalSplitLayout | undefined = layout;
    for (const id of leafIds(layout.root)) {
      if (!rest || !held.has(id)) continue;
      if (id === head) {
        const handover = tabHandover(rest, id, (candidate) => !held.has(candidate));
        head = handover?.headId ?? head;
        rest = handover?.layout;
      } else {
        rest = layoutWithout(rest, id);
      }
    }
    if (!rest || rest.root.type !== "split" || held.has(head)) continue;
    for (const id of [head, ...leafIds(rest.root)]) held.add(id);
    kept[head] = rest;
  }
  return { ...kept, ...current };
}

/** A session dropped on one side of a pane of a terminal tab. */
export interface SessionPaneDrop {
  /** The tab, by its own session. */
  tabId: string;
  /** A pane of the tab: a leaf of its layout, or the tab itself when it is not split. */
  paneId: string;
  sessionId: string;
  side: PaneDirection;
}

/**
 * The tabs' layouts once `drop` is made, keyed by tab as App keeps them: the pane splits in half and
 * the session takes the half on that side, focused. A session that was a pane of a split leaves it,
 * which closes up as when the pane is closed; one heading a split of its own goes alone, the pane
 * taking the focus carrying on that tab (tabHandover, as when a tab's own session closes). Undefined
 * when the drop changes nothing or is refused:
 *
 * - the session is that pane, or the tab's own session;
 * - it would land where it already is (Orca's isPaneDropNoOp);
 * - the tab is one of the session's own panes;
 * - it is on another machine than the tab: a tab's panes are on its machine (⌘D splits there, and a
 *   tab taken over by one of its panes keeps the machine's terminal item), as Orca drops a session
 *   only on a workspace of its own host;
 * - the session or the tab is not among `sessions` (gone).
 *
 * Layouts left behind by a tab whose session is gone stop claiming the session and the pane.
 */
export function moveSessionToPane(
  layouts: Readonly<Record<string, TerminalSplitLayout>>,
  drop: SessionPaneDrop,
  sessions: ReadonlyArray<{ id: string; hostId: string }>,
): Record<string, TerminalSplitLayout> | undefined {
  const { tabId, paneId, sessionId, side } = drop;
  if (sessionId === paneId || sessionId === tabId) return undefined;
  const session = sessions.find((candidate) => candidate.id === sessionId);
  const tab = sessions.find((candidate) => candidate.id === tabId);
  if (!session || !tab || session.hostId !== tab.hostId) return undefined;
  const own = layouts[sessionId];
  const ownSplit = own && own.root.type === "split" ? own : undefined;
  if (ownSplit && leafIds(ownSplit.root).includes(tabId)) return undefined;
  const target = layouts[tabId] ?? { root: { type: "leaf", leafId: tabId }, activeLeafId: tabId };
  const targetIds = leafIds(target.root);
  if (!targetIds.includes(paneId) || isPaneDropNoOp(target.root, sessionId, paneId, side)) return undefined;
  const live = new Set(sessions.map((candidate) => candidate.id));
  const handover = ownSplit ? tabHandover(ownSplit, sessionId, (id) => live.has(id)) : undefined;
  const next: Record<string, TerminalSplitLayout> = {};
  for (const [key, layout] of Object.entries(layouts)) {
    if (key === tabId || key === sessionId) continue;
    const ids = leafIds(layout.root);
    if (!live.has(key)) {
      if (!ids.includes(sessionId) && !ids.includes(paneId)) next[key] = layout;
      continue;
    }
    if (!ids.includes(sessionId)) {
      next[key] = layout;
      continue;
    }
    const rest = layoutWithout(layout, sessionId);
    if (rest && rest.root.type === "split") next[key] = rest;
  }
  if (handover?.layout) next[handover.headId] = handover.layout;
  const root = targetIds.includes(sessionId) ? removeLeaf(target.root, sessionId) : target.root;
  if (!root) return undefined;
  next[tabId] = { root: insertLeaf(root, paneId, sessionId, side), activeLeafId: sessionId };
  return next;
}
