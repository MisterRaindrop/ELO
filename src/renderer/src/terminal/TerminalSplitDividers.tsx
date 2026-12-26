import { useEffect, useRef, type CSSProperties } from "react";
import type { TerminalSplitNode } from "../../../shared/contracts";
import { dividers, setRatio, type PaneRect, type SplitDivider } from "./split-layout";
import "./terminal-split.css";

/** Half the visible line between panes (Orca draws it 3px wide). */
export const paneGapPx = 1.5;

const percent = (value: number): string => `${(value * 100).toFixed(4)}%`;

/** Where a pane goes in its tab, leaving room for the dividers on its inner edges. */
export function paneStyle(rect: PaneRect, thickness = paneGapPx * 2): CSSProperties {
  const gap = thickness / 2;
  const inner = { left: rect.left > 1e-6, top: rect.top > 1e-6, right: rect.left + rect.width < 1 - 1e-6, bottom: rect.top + rect.height < 1 - 1e-6 };
  const shrink = (a: boolean, b: boolean): number => (a ? gap : 0) + (b ? gap : 0);
  return {
    position: "absolute",
    left: `calc(${percent(rect.left)} + ${inner.left ? gap : 0}px)`,
    top: `calc(${percent(rect.top)} + ${inner.top ? gap : 0}px)`,
    width: `calc(${percent(rect.width)} - ${shrink(inner.left, inner.right)}px)`,
    height: `calc(${percent(rect.height)} - ${shrink(inner.top, inner.bottom)}px)`,
  };
}

/**
 * The lines between a split tab's panes. Dragging one moves it (each side keeps 50px, as in Orca);
 * double-clicking it splits that space evenly again. `onChange` gets one preview per frame with
 * `done` false, then the final tree with `done` true.
 */
export function TerminalSplitDividers({ root, onChange, thickness = paneGapPx * 2 }: {
  thickness?: number;
  root: TerminalSplitNode;
  onChange(root: TerminalSplitNode, done: boolean): void;
}): React.JSX.Element {
  const layerRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef(root);
  rootRef.current = root;
  /** Ends a drag under way; the lines can go away mid-drag (a pane expanded, the tab switched). */
  const endDragRef = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => endDragRef.current?.(), []);

  const startDrag = (event: React.PointerEvent<HTMLDivElement>, divider: SplitDivider): void => {
    if (event.button !== 0 || endDragRef.current) return;
    const layer = layerRef.current;
    if (!layer) return;
    event.preventDefault();
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    const bounds = layer.getBoundingClientRect();
    const vertical = divider.direction === "vertical";
    const start = vertical ? bounds.left + divider.area.left * bounds.width : bounds.top + divider.area.top * bounds.height;
    const size = vertical ? divider.area.width * bounds.width : divider.area.height * bounds.height;
    let latest = rootRef.current;
    let ratio: number | undefined;
    let frame: number | undefined;
    const apply = (): boolean => {
      if (ratio === undefined) return false;
      const next = setRatio(latest, divider.path, ratio, size);
      ratio = undefined;
      if (next === latest) return false;
      latest = next;
      return true;
    };
    const move = (moveEvent: PointerEvent): void => {
      if (size <= 0 || moveEvent.pointerId !== event.pointerId) return;
      const position = vertical ? moveEvent.clientX : moveEvent.clientY;
      ratio = (position - start) / size;
      if (frame === undefined) {
        frame = requestAnimationFrame(() => {
          frame = undefined;
          if (apply()) onChange(latest, false);
        });
      }
    };
    const finish = (): void => {
      if (endDragRef.current !== finish) return;
      endDragRef.current = undefined;
      if (frame !== undefined) cancelAnimationFrame(frame);
      apply();
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", finish);
      handle.removeEventListener("pointercancel", finish);
      handle.removeEventListener("lostpointercapture", finish);
      if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
      document.body.classList.remove("terminal-split-dragging", "terminal-split-dragging--vertical");
      onChange(latest, true);
    };
    document.body.classList.add("terminal-split-dragging");
    if (vertical) document.body.classList.add("terminal-split-dragging--vertical");
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", finish);
    handle.addEventListener("pointercancel", finish);
    handle.addEventListener("lostpointercapture", finish);
    endDragRef.current = finish;
  };

  return (
    <div className="terminal-split-dividers" ref={layerRef} style={{ "--mh-terminal-divider-thickness": `${thickness}px` } as CSSProperties}>
      {dividers(root).map((divider) => {
        const vertical = divider.direction === "vertical";
        const { area, ratio } = divider;
        const style: CSSProperties = vertical
          ? { left: percent(area.left + area.width * ratio), top: percent(area.top), height: percent(area.height) }
          : { top: percent(area.top + area.height * ratio), left: percent(area.left), width: percent(area.width) };
        return (
          <div
            key={divider.path.join("/") || "root"}
            className={`terminal-split-divider terminal-split-divider--${divider.direction}`}
            style={style}
            role="separator"
            aria-orientation={vertical ? "vertical" : "horizontal"}
            onPointerDown={(event) => startDrag(event, divider)}
            onDoubleClick={() => onChange(setRatio(rootRef.current, divider.path, 0.5), true)}
          />
        );
      })}
    </div>
  );
}
