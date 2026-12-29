import { winterActivities, winterMixTheme } from "./themes/winter-mix";
import type { IdleSceneTheme } from "./types";

/**
 * Pluggable theme registry for composer idle scenes.
 * To add a new seasonal/ambient theme later, add a file under `./themes/` and register it here.
 */
const registeredThemes: readonly IdleSceneTheme[] = [winterMixTheme, ...winterActivities];

export const DEFAULT_IDLE_SCENE_THEME_ID = winterMixTheme.id;

export function listIdleSceneThemes(): readonly IdleSceneTheme[] {
  return registeredThemes;
}

export function getIdleSceneTheme(themeId: string): IdleSceneTheme | undefined {
  return registeredThemes.find((theme) => theme.id === themeId);
}

export function resolveIdleSceneTheme(themeId?: string): IdleSceneTheme {
  if (themeId) {
    const matched = getIdleSceneTheme(themeId);
    if (matched) return matched;
  }
  return winterMixTheme;
}
