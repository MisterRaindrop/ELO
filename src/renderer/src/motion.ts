import { useSyncExternalStore } from "react";

const query = "(prefers-reduced-motion: reduce)";
export function reducedMotion(): boolean {
  return document.documentElement.dataset.reduceEffects === "true" || Boolean(window.matchMedia?.(query).matches);
}

function subscribe(listener: () => void) {
  const media = window.matchMedia?.(query);
  const observer = new MutationObserver(listener);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-reduce-effects"] });
  media?.addEventListener?.("change", listener);
  return () => {
    observer.disconnect();
    media?.removeEventListener?.("change", listener);
  };
}

export function useReducedMotion(): boolean {
  return useSyncExternalStore(subscribe, reducedMotion, () => false);
}
