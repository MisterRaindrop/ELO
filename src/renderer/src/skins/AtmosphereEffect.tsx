import { useEffect, useRef } from "react";
import type { SkinTuning } from "../../../shared/skins";
import { createParticle, drawParticle, particleCount, stepParticle, type AtmosphereParticle } from "./atmosphere";
import { seeded } from "./skin-art";

import { useReducedMotion } from "../motion";
export { useReducedMotion };

export function AtmosphereEffect({ tuning, suspended = false, terminalEffects = false }: { tuning: SkinTuning; suspended?: boolean; terminalEffects?: boolean }): React.JSX.Element | null {
  const back = useRef<HTMLCanvasElement>(null), front = useRef<HTMLCanvasElement>(null);
  const particles = useRef<AtmosphereParticle[]>([]), previousEffect = useRef(tuning.effect);
  const particleRandom = useRef(seeded(7046));
  const reduced = useReducedMotion();
  const lastPaint = useRef(-Infinity);
  const active = tuning.effect !== "none";
  useEffect(() => {
    const effect = tuning.effect;
    if (effect === "none") { particles.current = []; previousEffect.current = effect; particleRandom.current = seeded(7046); return; }
    if (!back.current || !front.current) return;
    if (previousEffect.current !== effect) { particles.current = []; previousEffect.current = effect; particleRandom.current = seeded(7046); }
    const canvases = [back.current, front.current];
    const contexts = canvases.map((canvas) => canvas.getContext("2d"));
    if (!contexts[0] || !contexts[1]) return;
    const parent = back.current.parentElement!;
    let width = 0, height = 0, bounds = { left: 0, top: 0 } as DOMRect;
    let frame: number | undefined, last: number | undefined;
    let visible = true, focused = document.hasFocus(), stopped = false;
    let dirty = true, imeNodesChanged = true;
    let pointer: { x: number; y: number } | null = null;
    let masks: DOMRect[] = [];
    if (suspended || reduced || !tuning.playing) {
      contexts.forEach((ctx, index) => ctx!.clearRect(0, 0, canvases[index].width, canvases[index].height));
      return;
    }
    const canDraw = (): boolean => !stopped && focused && visible && !document.hidden;
    const paint = (dt: number): void => {
      contexts.forEach((ctx) => ctx!.clearRect(0, 0, width, height));
      for (const particle of particles.current) {
        stepParticle(effect, particle, dt, width, height, tuning.wind, tuning.pointerMotion ? pointer : null);
        drawParticle(contexts[particle.near ? 1 : 0]!, effect, particle);
      }
      // Terminals are masked by default, but can opt into immersive effects.
      // Code, diffs, IME text and notices remain protected in either mode.
      masks.forEach((rect) => contexts[1]!.clearRect(rect.left - bounds.left, rect.top - bounds.top, rect.width, rect.height));
    };
    // Resize, IME, scrolling, mutation and animation share a single 30 Hz paint gate.
    // Keep its timestamp across React effects (dragging a tuning slider can re-run them).
    const tick = (time: number): void => {
      frame = undefined;
      if (!canDraw()) return;
      if (time - lastPaint.current >= 1000 / 30) {
        if (dirty) {
          dirty = false;
          if (imeNodesChanged) { observeImeNodes(); imeNodesChanged = false; }
          measure();
        }
        if (width <= 0 || height <= 0) { last = undefined; return; }
        paint(last === undefined ? 0 : (time - last) / 1000);
        lastPaint.current = last = time;
      }
      frame = requestAnimationFrame(tick);
    };
    const scheduleMaskRefresh = (): void => {
      dirty = true;
      if (!canDraw()) {
        if (frame !== undefined) cancelAnimationFrame(frame);
        frame = last = undefined;
      } else if (frame === undefined) {
        frame = requestAnimationFrame(tick);
      }
    };
    const measure = (): void => {
      const oldWidth = width, oldHeight = height;
      bounds = parent.getBoundingClientRect(); width = bounds.width; height = bounds.height;
      if (oldWidth > 0 && oldHeight > 0 && width > 0 && height > 0
        && (oldWidth !== width || oldHeight !== height)) {
        last = undefined;
        for (const particle of particles.current) {
          particle.x *= width / oldWidth; particle.y *= height / oldHeight;
          particle.homeX *= width / oldWidth; particle.homeY *= height / oldHeight;
        }
      }
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      canvases.forEach((canvas, index) => {
        if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
          canvas.width = Math.round(width * dpr); canvas.height = Math.round(height * dpr);
          contexts[index]!.setTransform(dpr, 0, 0, dpr, 0, 0);
        }
      });
      if (width <= 0 || height <= 0) return;
      const count = particleCount(effect, tuning.density);
      if (particles.current.length > count) particles.current.length = count;
      while (particles.current.length < count) particles.current.push(createParticle(effect, particleRandom.current, width, height));
      const protectedAreas = ".workbench-code, .workbench-side-diff, .dialog-card, .composition-view.active, .mh-composition-overlay.active, .terminal-view__reconnect-notice, .terminal-error";
      masks = [...parent.querySelectorAll(terminalEffects ? protectedAreas : `.xterm, ${protectedAreas}`)].map((node) => node.getBoundingClientRect());
    };
    const move = (event: PointerEvent): void => { if (canDraw() && event.pointerType !== "touch") pointer = { x: event.clientX - bounds.left, y: event.clientY - bounds.top }; };
    const leave = (): void => { pointer = null; };
    const observer = new ResizeObserver(scheduleMaskRefresh);
    observer.observe(parent);
    const intersection = typeof IntersectionObserver === "function" ? new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      scheduleMaskRefresh();
    }) : null;
    intersection?.observe(parent);
    const observedImeNodes = new WeakSet<Element>();
    const imeMutations = new MutationObserver(scheduleMaskRefresh);
    const observeImeNodes = (): void => {
      parent.querySelectorAll(".composition-view, .mh-composition-overlay").forEach((node) => {
        if (observedImeNodes.has(node)) return;
        observedImeNodes.add(node);
        imeMutations.observe(node, {
          attributes: true,
          attributeFilter: ["class", "style", "data-clamped"],
          childList: true,
          characterData: true,
          subtree: true,
        });
      });
    };
    const highChurnContent = ".xterm-rows, .monaco-editor, .chat-messages, .bot-messages";
    const mutations = new MutationObserver((records) => {
      for (let i = 0; i < records.length; i += 1) {
        const target = records[i].target;
        if (target instanceof Element && target.closest(highChurnContent)) continue;
        imeNodesChanged = true;
        scheduleMaskRefresh();
        return;
      }
    });
    mutations.observe(parent, { childList: true, subtree: true });
    // IME activation can change only a class, with no child-list mutation.
    // Refresh after xterm handles composition without watching every cell style.
    parent.addEventListener("compositionstart", scheduleMaskRefresh);
    parent.addEventListener("compositionupdate", scheduleMaskRefresh);
    parent.addEventListener("compositionend", scheduleMaskRefresh);
    parent.addEventListener("pointermove", move, { passive: true }); parent.addEventListener("pointerleave", leave);
    // Scrolling anywhere inside (a chat, a terminal) moves the protected areas: measure once a frame, not per event.
    window.addEventListener("resize", scheduleMaskRefresh); parent.addEventListener("scroll", scheduleMaskRefresh, true);
    const focus = () => { focused = true; scheduleMaskRefresh(); };
    const blur = () => { focused = false; scheduleMaskRefresh(); };
    window.addEventListener("focus", focus);
    window.addEventListener("blur", blur);
    document.addEventListener("visibilitychange", scheduleMaskRefresh);
    scheduleMaskRefresh();
    return () => {
      stopped = true;
      if (frame !== undefined) cancelAnimationFrame(frame);
      observer.disconnect(); intersection?.disconnect(); mutations.disconnect(); imeMutations.disconnect();
      parent.removeEventListener("compositionstart", scheduleMaskRefresh);
      parent.removeEventListener("compositionupdate", scheduleMaskRefresh);
      parent.removeEventListener("compositionend", scheduleMaskRefresh);
      parent.removeEventListener("pointermove", move); parent.removeEventListener("pointerleave", leave);
      window.removeEventListener("resize", scheduleMaskRefresh); parent.removeEventListener("scroll", scheduleMaskRefresh, true);
      window.removeEventListener("focus", focus);
      window.removeEventListener("blur", blur);
      document.removeEventListener("visibilitychange", scheduleMaskRefresh);
    };
  }, [tuning.effect, tuning.playing, tuning.density, tuning.wind, tuning.pointerMotion, reduced, suspended, terminalEffects]);
  if (!active) return null;
  return <><canvas ref={back} className="skin-petals skin-petals--back" data-effect={tuning.effect} aria-hidden="true" /><canvas ref={front} className="skin-petals skin-petals--front" data-effect={tuning.effect} aria-hidden="true" /></>;
}
