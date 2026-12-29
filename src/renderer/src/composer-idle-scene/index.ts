export { ComposerIdleScene, type ComposerIdleSceneProps } from "./ComposerIdleScene";
export { ComposerIdleSceneSettingsSection } from "./ComposerIdleSceneSettingsSection";
export {
  COMPOSER_IDLE_SCENE_STORAGE_KEY,
  DEFAULT_COMPOSER_IDLE_DELAY_MS,
  defaultIdleScenePreferences,
  readIdleScenePreferences,
  setIdleScenePreferences,
  useIdleScenePreferences,
} from "./preferences";
export {
  DEFAULT_IDLE_SCENE_THEME_ID,
  getIdleSceneTheme,
  listIdleSceneThemes,
  resolveIdleSceneTheme,
} from "./registry";
export type {
  IdleSceneColorMode,
  IdleScenePreferences,
  IdleSceneRenderer,
  IdleSceneSky,
  IdleSceneSurfaceSize,
  IdleSceneTheme,
} from "./types";
