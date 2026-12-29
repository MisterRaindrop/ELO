import type { Language } from "../../../shared/contracts";
import {
  SettingsGroupCard,
  SettingsRowControl,
  SettingsSegmented,
  SettingsSwitchRowControl,
} from "../forms/orca-settings-controls";
import { IdleSceneCanvas } from "./ComposerIdleScene";
import { COMPOSER_IDLE_DELAY_CHOICES_MS, setIdleScenePreferences, useIdleScenePreferences } from "./preferences";
import { listIdleSceneThemes, resolveIdleSceneTheme } from "./registry";
import "./composer-idle-scene.css";

/**
 * Self-contained settings card for Settings › Appearance.
 * Keeps all idle-scene configuration isolated from AppearancePage and shared contracts.
 */
export function ComposerIdleSceneSettingsSection({ language }: { language: Language }): React.JSX.Element {
  const zh = language === "zh-CN";
  const preferences = useIdleScenePreferences();
  const themes = listIdleSceneThemes();
  const activeTheme = resolveIdleSceneTheme(preferences.themeId);
  const idleSeconds = Math.round(preferences.idleDelayMs / 1000);

  return (
    <SettingsGroupCard
      title={zh ? "输入栏空闲动画" : "Composer idle scene"}
      description={
        zh
          ? `聊天输入栏为空且持续 ${idleSeconds} 秒无操作时，播放轻量主题小动画；点击或开始输入后自动淡出。`
          : `Play a lightweight ambient animation after an empty chat composer sits idle for ${idleSeconds} seconds. Fades out as soon as you click or type.`
      }
    >
      <SettingsSwitchRowControl
        label={zh ? "启用输入栏空闲动画" : "Enable composer idle scene"}
        description={
          zh
            ? "纯代码生成、零额外素材，窗口隐藏或开启系统减少动态效果时自动暂停。"
            : "Procedurally rendered in canvas and automatically paused when hidden or when reduced motion is enabled."
        }
        checked={preferences.enabled}
        onChange={(enabled) => setIdleScenePreferences({ enabled })}
      />

      {preferences.enabled ? (
        <>
          <SettingsRowControl
            label={zh ? "触发等待时长" : "Idle delay"}
            description={
              zh
                ? "输入栏为空且无键盘或鼠标操作多久后显示动画。"
                : "How long an empty composer stays idle before the scene fades in."
            }
            control={
              <SettingsSegmented
                ariaLabel={zh ? "触发等待时长" : "Idle delay"}
                value={String(preferences.idleDelayMs)}
                onChange={(raw) => setIdleScenePreferences({ idleDelayMs: Number(raw) })}
                options={COMPOSER_IDLE_DELAY_CHOICES_MS.map((ms) => ({
                  value: String(ms),
                  label: zh ? `${ms / 1000} 秒` : `${ms / 1000}s`,
                }))}
              />
            }
          />

          <div className="orca-settings-block orca-settings-row__copy composer-idle-themes">
            <strong>{zh ? "动画主题" : "Scene theme"}</strong>
            <SettingsSegmented
              ariaLabel={zh ? "空闲动画主题" : "Composer idle scene theme"}
              value={activeTheme.id}
              onChange={(themeId) => setIdleScenePreferences({ themeId })}
              options={themes.map((theme) => ({
                value: theme.id,
                label: theme.label[language],
              }))}
            />
            <small>{activeTheme.description[language]}</small>
          </div>

          <div
            className="composer-idle-preview-stage"
            style={{ paddingTop: activeTheme.skyHeadroom }}
            aria-label={zh ? "空闲动画实时预览" : "Live preview of composer idle scene"}
          >
            <div className="composer-idle-preview">
              <span className="composer-idle-preview__placeholder">
                {zh ? "输入消息开始对话…" : "Type a prompt to start chatting…"}
              </span>
              <div className="composer-idle-preview__toolbar" aria-hidden="true">
                <div className="composer-idle-preview__pills">
                  <span className="composer-idle-preview__pill" />
                  <span className="composer-idle-preview__pill composer-idle-preview__pill--wide" />
                </div>
                <span className="composer-idle-preview__send" />
              </div>
              <div
                className="composer-idle-scene"
                data-active="true"
                data-idle-theme={activeTheme.surfaceTone}
                data-theme-id={activeTheme.id}
                aria-hidden="true"
              >
                <IdleSceneCanvas theme={activeTheme} playing />
              </div>
            </div>
          </div>
        </>
      ) : null}
    </SettingsGroupCard>
  );
}
