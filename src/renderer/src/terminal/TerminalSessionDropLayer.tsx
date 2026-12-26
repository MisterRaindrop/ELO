// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// Dropping a session dragged from the sidebar on the terminal tab in front, after Orca's
// AiVaultSessionDropLayer, with the zones and preview of Orca's pane drag (pane-drag-pointer.ts):
// the pane under the pointer shows the half the session would take, on the edge nearest the
// pointer. A drop the tab refuses shows no preview and the no-drop cursor.
import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { TerminalSplitLayout } from "../../../shared/contracts";
import { paneDropSide, paneRects, type PaneDirection, type PaneRect } from "./split-layout";
import { endSessionDrag, hasSessionDrag, onSessionDragEnd, readSessionDrag } from "./session-drag";
import "./terminal-split.css";

interface DropLayerProps {
  tabId: string;
  layout?: TerminalSplitLayout;
  rects?: Record<string, PaneRect>;
  canDrop(sessionId: string, paneId: string, side: PaneDirection): boolean;
  onDrop(sessionId: string, paneId: string, side: PaneDirection): void;
}

interface DropTarget {
  sessionId: string;
  paneId: string;
  side: PaneDirection;
  rect: PaneRect;
}

const whole: PaneRect = { left: 0, top: 0, width: 1, height: 1 };
/** Drag events keep coming while a drag is under way; a pointer moving this long after the last has none. */
const dragQuietMs = 500;
const percent = (value: number): string => `${(value * 100).toFixed(4)}%`;

/** Where each pane of the tab is, as fractions of it; an expanded pane covers the whole tab. */
function tabPanes(tabId: string, layout: TerminalSplitLayout | undefined): Record<string, PaneRect> {
  if (!layout) return { [tabId]: whole };
  if (layout.expandedLeafId) return { [layout.expandedLeafId]: whole };
  return paneRects(layout.root);
}

/** The half of the pane at `rect` a session dropped on `side` takes (Orca's positionDropOverlay). */
export function dropPreviewStyle(rect: PaneRect, side: PaneDirection): CSSProperties {
  const sideBySide = side === "left" || side === "right";
  return {
    left: percent(rect.left + (side === "right" ? rect.width / 2 : 0)),
    top: percent(rect.top + (side === "down" ? rect.height / 2 : 0)),
    width: percent(sideBySide ? rect.width / 2 : rect.width),
    height: percent(sideBySide ? rect.height : rect.height / 2),
  };
}

/** The pane and side of the tab under the pointer, when the tab takes the dragged session there. */
function findDrop(
  layer: HTMLElement | null,
  { tabId, layout, rects, canDrop }: Pick<DropLayerProps, "tabId" | "layout" | "rects" | "canDrop">,
  event: { clientX: number; clientY: number; dataTransfer: DataTransfer | null },
): DropTarget | undefined {
  const sessionId = readSessionDrag(event.dataTransfer);
  if (!layer || !sessionId) return undefined;
  const bounds = layer.getBoundingClientRect();
  if (bounds.width <= 0 || bounds.height <= 0) return undefined;
  const point = { x: (event.clientX - bounds.left) / bounds.width, y: (event.clientY - bounds.top) / bounds.height };
  const hit = Object.entries(rects ?? tabPanes(tabId, layout)).find(([, rect]) =>
    point.x >= rect.left && point.x <= rect.left + rect.width && point.y >= rect.top && point.y <= rect.top + rect.height);
  if (!hit) return undefined;
  const [paneId, rect] = hit;
  const side = paneDropSide(rect, point);
  return canDrop(sessionId, paneId, side) ? { sessionId, paneId, side, rect } : undefined;
}

const sameTarget = (a: DropTarget | undefined, b: DropTarget | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && a.sessionId === b.sessionId && a.paneId === b.paneId && a.side === b.side
    && a.rect.left === b.rect.left && a.rect.top === b.rect.top && a.rect.width === b.rect.width && a.rect.height === b.rect.height);

/**
 * Over the panes of the tab `tabId`, placed as they are; it takes pointer events only while a
 * session is dragged, so the terminals keep theirs. `canDrop` says whether the tab takes the session
 * on that side of that pane; `onDrop` makes the drop.
 */
export function TerminalSessionDropLayer({ tabId, layout, rects, canDrop, onDrop }: DropLayerProps): React.JSX.Element {
  const layerRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  const draggingRef = useRef(dragging);
  draggingRef.current = dragging;
  const [target, setTarget] = useState<DropTarget>();
  const latest = useRef({ tabId, layout, rects, canDrop, onDrop });
  latest.current = { tabId, layout, rects, canDrop, onDrop };

  useEffect(() => {
    let lastDragAt = 0;
    const clear = (): void => {
      setDragging(false);
      setTarget(undefined);
    };
    const notice = (event: DragEvent): void => {
      if (!hasSessionDrag(event.dataTransfer)) return;
      lastDragAt = Date.now();
      if (!draggingRef.current) setDragging(true);
    };
    // Taken on the way down, before React sees it: Electron can let the layer take the dragover and
    // still skip React's drop handler (as Orca found).
    const drop = (event: DragEvent): void => {
      const layer = layerRef.current;
      if (!hasSessionDrag(event.dataTransfer)) return;
      if (!layer || !(event.target instanceof Node) || !layer.contains(event.target)) {
        // Dropped elsewhere (a sidebar folder, say): that is for whatever is there. The drag is over
        // all the same, and the row it came from may be gone before its dragend.
        window.setTimeout(endSessionDrag, 0);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const found = findDrop(layer, latest.current, event);
      endSessionDrag();
      if (found) latest.current.onDrop(found.sessionId, found.paneId, found.side);
    };
    // A drag whose end never came (cancelled after its row went away) lets go of the panes at the
    // next click, or once the pointer moves with no drag event for a while.
    const pointerDown = (): void => {
      if (draggingRef.current) endSessionDrag();
    };
    const pointerMove = (): void => {
      if (draggingRef.current && Date.now() - lastDragAt > dragQuietMs) endSessionDrag();
    };
    window.addEventListener("dragenter", notice, true);
    window.addEventListener("dragover", notice, true);
    window.addEventListener("drop", drop, true);
    window.addEventListener("dragend", clear, true);
    window.addEventListener("pointerdown", pointerDown, true);
    window.addEventListener("pointermove", pointerMove, true);
    const stopListening = onSessionDragEnd(clear);
    return () => {
      window.removeEventListener("dragenter", notice, true);
      window.removeEventListener("dragover", notice, true);
      window.removeEventListener("drop", drop, true);
      window.removeEventListener("dragend", clear, true);
      window.removeEventListener("pointerdown", pointerDown, true);
      window.removeEventListener("pointermove", pointerMove, true);
      stopListening();
    };
  }, []);

  return (
    <div
      ref={layerRef}
      className={`terminal-session-drop-layer${dragging ? " terminal-session-drop-layer--active" : ""}`}
      aria-hidden="true"
      onDragOver={(event) => {
        if (!hasSessionDrag(event.dataTransfer)) return;
        event.preventDefault();
        event.stopPropagation();
        const found = findDrop(layerRef.current, latest.current, event);
        setTarget((current) => (sameTarget(current, found) ? current : found));
        event.dataTransfer.dropEffect = found ? "move" : "none";
      }}
      onDragLeave={(event) => {
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
        setTarget(undefined);
      }}
    >
      {target ? <div className="terminal-session-drop-preview" style={dropPreviewStyle(target.rect, target.side)} /> : null}
    </div>
  );
}
