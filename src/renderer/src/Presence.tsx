import { reducedMotion } from "./motion";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

/** Whether closing should animate: not when the user asked for less motion, nor where there is no media query (tests). */
function animatesExit(): boolean {
  if (typeof window.matchMedia !== "function") return false;
  return !reducedMotion();
}

/**
 * Keeps a menu or sheet on screen for `ms` after `open` turns false, showing what it showed last,
 * so CSS can play its exit (`[data-presence="closing"]`). While it leaves it is inert: no clicks,
 * keys or focus reach it. The same element stays mounted from open to closing, so the entry
 * animation does not replay; opening again before it has gone starts a fresh one.
 */
export function Presence({ open, ms = 100, keepLive = false, children }: { open: boolean; ms?: number; keepLive?: boolean; children: ReactNode }): React.JSX.Element | null {
  const [shown, setShown] = useState(open);
  const [generation, setGeneration] = useState(0);
  const last = useRef<ReactNode>(children);
  if (open || keepLive) last.current = children;
  // Opening shows at once, in this render; reopening a leaving copy mounts a new one.
  if (open && !shown) setShown(true);
  const wasOpen = useRef(open);
  if (open && !wasOpen.current && shown) setGeneration((value) => value + 1);
  wasOpen.current = open;

  useLayoutEffect(() => {
    if (open || !shown) return;
    if (!animatesExit()) {
      setShown(false);
      return;
    }
    const timer = window.setTimeout(() => setShown(false), ms);
    return () => window.clearTimeout(timer);
  }, [open, shown, ms]);

  if (!open && !shown) return null;
  return (
    <div className="presence" key={generation} data-presence={open ? "open" : "closing"} inert={!open}>
      {open || keepLive ? children : last.current}
    </div>
  );
}
