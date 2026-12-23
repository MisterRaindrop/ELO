import { useLayoutEffect, useRef, type RefObject } from "react";

/** How long after a layout transition starts (a group folding) the highlight keeps following its row. */
const FOLLOW_MS = 400;

/** Colour, shadow and opacity transitions leave every row where it is. */
const PAINT_ONLY = /^(?:background|color|border-color|outline|box-shadow|opacity|fill|stroke|text-decoration)/u;

function movesRows(event: TransitionEvent): boolean {
  return !PAINT_ONLY.test(event.propertyName ?? "");
}

function reducedMotion(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * One selection highlight that slides to whichever row is selected, instead of each row painting
 * its own. `glideRef` is an empty element placed first inside `containerRef`; the first selector in
 * `targets` that matches picks the row. The row being covered gets `data-glide-target`, so CSS can
 * drop its own background. A row inside `hiddenWithin` (a folded group, a row slid aside) hides the
 * highlight, and the row keeps its own background. Moving to another row slides; anything else
 * (scrolling, a group folding, rows reordering) follows at once.
 */
export function useGlide(
  containerRef: RefObject<HTMLElement | null>,
  glideRef: RefObject<HTMLElement | null>,
  targets: readonly string[],
  hiddenWithin?: string,
): void {
  const options = useRef({ targets, hiddenWithin });
  options.current = { targets, hiddenWithin };

  useLayoutEffect(() => {
    const container = containerRef.current;
    const glide = glideRef.current;
    if (!container || !glide) return;
    let covered: HTMLElement | undefined;
    let placed = "";
    let lastRadiusTarget: HTMLElement | undefined;
    let lastRadius = "";
    let frame = 0;
    let scrollFrame = 0;
    let followUntil = 0;

    const hide = (): void => {
      covered?.removeAttribute("data-glide-target");
      covered = undefined;
      placed = "";
      lastRadiusTarget = undefined;
      glide.style.opacity = "0";
    };
    const measure = (instant = false): void => {
      const { targets: selectors, hiddenWithin: hiddenSelector } = options.current;
      const target = selectors.map((selector) => container.querySelector<HTMLElement>(selector)).find(Boolean) ?? undefined;
      const box = target?.getBoundingClientRect();
      if (!target || !box || box.height === 0 || (hiddenSelector && target.closest(hiddenSelector))) {
        hide();
        return;
      }
      const shown = glide.style.opacity === "1";
      const slide = !instant && shown && covered !== undefined && covered !== target && !reducedMotion();
      if (covered !== target) covered?.removeAttribute("data-glide-target");
      const origin = container.getBoundingClientRect();
      const x = box.left - origin.left - container.clientLeft + container.scrollLeft;
      const y = box.top - origin.top - container.clientTop + container.scrollTop;
      // Re-measuring the same row where it already is (a row's own background transition, a
      // status tick) must leave a slide in progress alone instead of snapping it to its end.
      const place = `${x},${y},${box.width},${box.height}`;
      if (shown && covered === target && place === placed) return;
      placed = place;
      if (!slide) glide.style.transition = "none";
      glide.style.transform = `translate(${x}px, ${y}px)`;
      glide.style.width = `${box.width}px`;
      glide.style.height = `${box.height}px`;
      if (lastRadiusTarget !== target) {
        lastRadiusTarget = target;
        lastRadius = getComputedStyle(target).borderRadius;
      }
      glide.style.borderRadius = lastRadius;
      glide.style.opacity = "1";
      if (!slide && !instant) {
        // Avoid forcing synchronous reflow during scroll/re-measurement; only flush on initial reveal.
        if (!shown) void glide.offsetWidth;
        glide.style.transition = "";
      }
      covered = target;
      target.setAttribute("data-glide-target", "");
    };
    const follow = (): void => {
      measure();
      frame = performance.now() < followUntil ? requestAnimationFrame(follow) : 0;
    };
    const onScroll = (): void => {
      if (scrollFrame) return;
      scrollFrame = requestAnimationFrame(() => {
        scrollFrame = 0;
        measure(true);
      });
    };
    const onTransition = (event: Event): void => {
      // Only transitions that can move rows; a row's hover colour must not start a per-frame loop.
      if (event.target === glide || !movesRows(event as TransitionEvent)) return;
      followUntil = performance.now() + FOLLOW_MS;
      if (!frame) frame = requestAnimationFrame(follow);
    };
    const onTransitionEnd = (event: Event): void => {
      if (movesRows(event as TransitionEvent)) measure();
    };

    measure();
    const mutations = new MutationObserver(() => measure());
    mutations.observe(container, { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "hidden"] });
    const resizes = typeof ResizeObserver === "function" ? new ResizeObserver(() => measure()) : undefined;
    resizes?.observe(container);
    container.addEventListener("transitionrun", onTransition);
    container.addEventListener("transitionend", onTransitionEnd);
    // Lists scrolling inside the container move their rows without the container noticing.
    container.addEventListener("scroll", onScroll, { capture: true, passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      mutations.disconnect();
      resizes?.disconnect();
      cancelAnimationFrame(frame);
      cancelAnimationFrame(scrollFrame);
      container.removeEventListener("transitionrun", onTransition);
      container.removeEventListener("transitionend", onTransitionEnd);
      container.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
      covered?.removeAttribute("data-glide-target");
    };
  }, [containerRef, glideRef]);
}
