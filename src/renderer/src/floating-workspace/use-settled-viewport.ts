// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { useEffect, useState } from "react";
/** Fit restored TUIs only after two stable frames; continuous resizing is capped at 300 ms. */
export function useSettledViewport(): boolean {
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    let frame = 0; let stable = 0; let previous = { width: window.innerWidth, height: window.innerHeight };
    const finish = (): void => { cancelAnimationFrame(frame); clearTimeout(cap); setSettled(true); };
    const cap = window.setTimeout(finish, 300);
    const step = (): void => {
      const next = { width: window.innerWidth, height: window.innerHeight };
      stable = next.width === previous.width && next.height === previous.height ? stable + 1 : 0; previous = next;
      if (stable >= 2) finish(); else frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => { clearTimeout(cap); cancelAnimationFrame(frame); };
  }, []);
  return settled;
}
