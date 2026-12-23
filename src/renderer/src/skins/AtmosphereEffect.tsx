import { useEffect, useRef, useState } from "react";
import type { SkinTuning } from "../../../shared/skins";
import { createParticle, drawParticle, particleCount, stepParticle, type AtmosphereParticle } from "./atmosphere";
import { seeded } from "./skin-art";

export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false);
  useEffect(() => {
    const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const update = (): void => setReduced(media?.matches ?? false);
    media?.addEventListener?.("change", update);
    return () => media?.removeEventListener?.("change", update);
  }, []);
  return reduced;
}

export function AtmosphereEffect({ tuning, suspended = false, terminalEffects = false }: { tuning: SkinTuning; suspended?: boolean; terminalEffects?: boolean }): React.JSX.Element | null {
  const back = useRef<HTMLCanvasElement>(null), front = useRef<HTMLCanvasElement>(null);
  const particles = useRef<AtmosphereParticle[]>([]), previousEffect = useRef(tuning.effect);
  const particleRandom = useRef(seeded(7046));
  const reduced = useReducedMotion();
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
    let frame = 0, maskFrame = 0, last = 0, visible = true, stopped = false;
    let pointer: { x: number; y: number } | null = null;
    let masks: DOMRect[] = [];
    const canDraw = (): boolean => !stopped && !suspended && !reduced && tuning.playing && visible && !document.hidden;
    const running = (): boolean => width > 0 && height > 0 && canDraw();
    if (!canDraw()) contexts.forEach((ctx, index) => ctx!.clearRect(0, 0, canvases[index].width, canvases[index].height));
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
    const tick = (time: number): void => {
      frame = 0;
      if (!running()) { last = 0; return; }
      if (!last || time - last >= 1000 / 30) { paint(last ? (time - last) / 1000 : 0); last = time; }
      frame = requestAnimationFrame(tick);
    };
    const reconcile = (): void => {
      if (!running()) {
        cancelAnimationFrame(frame); frame = 0; last = 0;
        if (maskFrame) { cancelAnimationFrame(maskFrame); maskFrame = 0; }
      } else if (!frame) frame = requestAnimationFrame(tick);
    };
    const resize = (): void => {
      if (!canDraw()) return;
      const oldWidth = width, oldHeight = height;
      bounds = parent.getBoundingClientRect(); width = bounds.width; height = bounds.height;
      if (oldWidth > 0 && oldHeight > 0 && width > 0 && height > 0
        && (oldWidth !== width || oldHeight !== height)) {
        for (const particle of particles.current) {
          particle.x *= width / oldWidth; particle.y *= height / oldHeight;
          particle.homeX *= width / oldWidth; particle.homeY *= height / oldHeight;
        }
      }
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvases.forEach((canvas, index) => {
        if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
          canvas.width = Math.round(width * dpr); canvas.height = Math.round(height * dpr);
          contexts[index]!.setTransform(dpr, 0, 0, dpr, 0, 0);
        }
      });
      if (width <= 0 || height <= 0) { reconcile(); return; }
      const count = particleCount(effect, tuning.density);
      particles.current = particles.current.slice(0, count);
      while (particles.current.length < count) particles.current.push(createParticle(effect, particleRandom.current, width, height));
      const protectedAreas = ".workbench-code, .workbench-side-diff, .dialog-card, .composition-view.active, .mh-composition-overlay.active, .terminal-view__reconnect-notice, .terminal-error";
      masks = [...parent.querySelectorAll(terminalEffects ? protectedAreas : `.xterm, ${protectedAreas}`)].map((node) => node.getBoundingClientRect());
      paint(0);
      reconcile();
    };
    const move = (event: PointerEvent): void => { if (canDraw() && event.pointerType !== "touch") pointer = { x: event.clientX - bounds.left, y: event.clientY - bounds.top }; };
    const leave = (): void => { pointer = null; };
    const observer = new ResizeObserver(resize); observer.observe(parent);
    const intersection = typeof IntersectionObserver === "function" ? new IntersectionObserver(([entry]) => {
      const wasVisible = visible;
      visible = entry.isIntersecting;
      if (!wasVisible && visible) resize();
      reconcile();
    }) : null;
    intersection?.observe(parent);
    // Coalesce DOM changes (including terminal output); never reallocate the
    // full-screen buffers for every terminal character or application render.
    const scheduleMaskRefresh = (): void => {
      if (!canDraw() || maskFrame) return;
      maskFrame = requestAnimationFrame(() => { maskFrame = 0; if (canDraw()) resize(); });
    };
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
        observeImeNodes();
        scheduleMaskRefresh();
        return;
      }
    });
    mutations.observe(parent, { childList: true, subtree: true });
    observeImeNodes();
    // IME activation can change only a class, with no child-list mutation.
    // Refresh after xterm handles composition without watching every cell style.
    parent.addEventListener("compositionstart", scheduleMaskRefresh);
    parent.addEventListener("compositionupdate", scheduleMaskRefresh);
    parent.addEventListener("compositionend", scheduleMaskRefresh);
    parent.addEventListener("pointermove", move, { passive: true }); parent.addEventListener("pointerleave", leave);
    // Scrolling anywhere inside (a chat, a terminal) moves the protected areas: measure once a frame, not per event.
    window.addEventListener("resize", scheduleMaskRefresh); parent.addEventListener("scroll", scheduleMaskRefresh, true);
    const onVisibilityChange = (): void => { if (!document.hidden) resize(); reconcile(); };
    document.addEventListener("visibilitychange", onVisibilityChange);
    resize(); reconcile();
    return () => {
      stopped = true; cancelAnimationFrame(frame); cancelAnimationFrame(maskFrame); observer.disconnect(); intersection?.disconnect(); mutations.disconnect(); imeMutations.disconnect();
      parent.removeEventListener("compositionstart", scheduleMaskRefresh);
      parent.removeEventListener("compositionupdate", scheduleMaskRefresh);
      parent.removeEventListener("compositionend", scheduleMaskRefresh);
      parent.removeEventListener("pointermove", move); parent.removeEventListener("pointerleave", leave);
      window.removeEventListener("resize", scheduleMaskRefresh); parent.removeEventListener("scroll", scheduleMaskRefresh, true);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [tuning.effect, tuning.playing, tuning.density, tuning.wind, tuning.pointerMotion, reduced, suspended, terminalEffects]);
  if (!active) return null;
  return <><canvas ref={back} className="skin-petals skin-petals--back" data-effect={tuning.effect} aria-hidden="true" /><canvas ref={front} className="skin-petals skin-petals--front" data-effect={tuning.effect} aria-hidden="true" /></>;
}
