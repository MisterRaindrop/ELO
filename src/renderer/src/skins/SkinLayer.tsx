import { useEffect, useMemo, useRef, useState } from "react";
import type { SkinResource, SkinTuning } from "../../../shared/skins";
import { skinArtwork } from "./skin-art";
import { AtmosphereEffect, useReducedMotion } from "./AtmosphereEffect";
import { AnimatedWallpaper } from "./AnimatedWallpaper";

export function SkinLayer({ skin, tuning, suspended = false, terminalEffects = false, onAnimationError }: { skin: SkinResource; tuning: SkinTuning; suspended?: boolean; terminalEffects?: boolean; onAnimationError?(message: string): void }): React.JSX.Element {
  const image = useMemo(() => skinArtwork(skin), [skin]);
  const wallpaper = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  const [failure, setFailure] = useState<{ id: string; message: string } | null>(null);
  const animationFailed = (message: string): void => { setFailure({ id: skin.id, message }); onAnimationError?.(message); };
  useEffect(() => {
    const element = wallpaper.current;
    if (!element || skin.source.kind === "animation" || reduced || suspended || !tuning.pointerMotion) return;
    const parent = element.parentElement!;
    let frame = 0, x = 0, y = 0;
    const move = (event: PointerEvent): void => {
      if (event.pointerType === "touch") return;
      const rect = parent.getBoundingClientRect();
      x = (event.clientX - rect.left) / rect.width - .5;
      y = (event.clientY - rect.top) / rect.height - .5;
      if (!frame) frame = requestAnimationFrame(() => { element.style.transform = `translate(${x * 10}px, ${y * 8}px) scale(1.035)`; frame = 0; });
    };
    const leave = (): void => { cancelAnimationFrame(frame); frame = 0; element.style.transform = ""; };
    parent.addEventListener("pointermove", move, { passive: true }); parent.addEventListener("pointerleave", leave);
    return () => { leave(); parent.removeEventListener("pointermove", move); parent.removeEventListener("pointerleave", leave); };
  }, [reduced, suspended, tuning.pointerMotion, skin.source.kind]);
  return <>
    <div ref={wallpaper} className="skin-wallpaper" style={{ backgroundImage: `url("${image}")` }} aria-hidden="true">
      {skin.source.kind === "animation" && <AnimatedWallpaper source={skin.source} playing={tuning.backgroundPlaying && !reduced && !suspended} onError={animationFailed} />}
    </div>
    <div className="skin-veil" aria-hidden="true" />
    <AtmosphereEffect tuning={tuning} suspended={suspended} terminalEffects={terminalEffects} />
    {!onAnimationError && !suspended && skin.source.kind === "animation" && failure?.id === skin.id && <span role="status" className="skin-background-fallback">背景动图已退回静态封面 / Showing animation poster. {failure.message}</span>}
  </>;
}
