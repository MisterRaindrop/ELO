import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import {
  defaultWindowSnapShotSettings,
  type CapturedWindowSnapShot,
  type SnapShotPermission,
  type SnapShotPermissionStatus,
  type WindowSnapShotSettings,
} from "../../../shared/window-snapshots";
import {
  cleanSnapShotError,
  resolveSnapShotClient,
  SnapShotCaptureChip,
  type SnapShotClient,
  type SnapShotInvoke,
} from "../chat/SnapShotCaptureChip";
import {
  SettingsGroupCard,
  SettingsRowControl,
  SettingsSwitchRowControl,
} from "./orca-settings-controls";
import "./snapshot-settings.css";

export const SNAP_SHOT_SHORTCUT_PRESETS = [
  "DoubleShift",
  "Alt+Shift+S",
  "CmdOrCtrl+Shift+2",
] as const;

export const OPEN_PERMISSION_SETTINGS_CHANNEL = "window-snapshots:open-permission-settings";

export type SnapShotPermissionSettingsKind = "screen" | "accessibility";

type ShortcutChoice = (typeof SNAP_SHOT_SHORTCUT_PRESETS)[number] | "custom";

export interface SnapShotSettingsClient extends SnapShotClient {
  openPermissionSettings?(kind: SnapShotPermissionSettingsKind): Promise<unknown> | unknown;
}

export interface SnapShotSettingsSectionProps {
  language?: Language;
  client?: Partial<SnapShotSettingsClient>;
  invoke?: SnapShotInvoke;
  onSettingsChange?: (settings: WindowSnapShotSettings) => void;
}

const copy = {
  "zh-CN": {
    title: "窗口快照 (Window SnapShots)",
    description: "通过快捷键快速截取前台应用窗口并提取界面辅助文本，一键附加到对话草稿。",
    permissionsLabel: "系统权限状态",
    screenRecording: "屏幕录制",
    accessibility: "辅助功能",
    refreshPermissions: "刷新权限",
    permStatus: {
      granted: "已授权",
      denied: "已拒绝",
      "not-determined": "未决定",
      unsupported: "不支持",
    } satisfies Record<SnapShotPermission, string>,
    guidanceScreen:
      "需要在系统设置 › 隐私与安全性 › 屏幕录制 中勾选本应用，才能捕获窗口画面。",
    guidanceAccessibility:
      "如需同时提取应用内文本，请在系统设置 › 隐私与安全性 › 辅助功能 中授权本应用。",
    openScreenSettings: "打开屏幕录制设置",
    openAccessibilitySettings: "打开辅助功能设置",
    enableLabel: "启用窗口快照",
    enableDesc: "允许通过快捷键或按钮捕获其他应用的前台窗口。",
    shortcutLabel: "触发快捷键",
    shortcutDesc: "选择预设快捷键或输入自定义组合键。",
    shortcutDoubleShiftNote:
      "提示：macOS 全局热键注册需要使用标准修饰组合键（例如 Alt+Shift+S 或 CmdOrCtrl+Shift+2）才能在后台触发捕获。",
    shortcutCustomOption: "自定义…",
    shortcutCustomInputLabel: "自定义快捷键",
    shortcutCustomPlaceholder: "例如 CmdOrCtrl+Shift+9",
    saveShortcut: "应用",
    includeAppTextLabel: "包含应用辅助文本 (Accessibility)",
    includeAppTextDesc: "捕获窗口时尝试提取界面文字（上限 8 KB，自动跳过密码框）。",
    playSoundLabel: "播放捕获提示音",
    playSoundDesc: "截取窗口快照时播放轻快门提示音。",
    showFlashLabel: "显示屏幕闪光反馈",
    showFlashDesc: "截取完成后显示短暂视觉闪光确认。",
    testCaptureLabel: "测试捕获",
    testCaptureDesc: "立即捕获当前前台非本应用窗口并预览生成结果。",
    testCaptureButton: "测试捕获前台窗口",
    capturing: "正在捕获…",
    noWindowCaptured: "未找到可捕获的前台窗口（请先打开另一个应用窗口，并确认已启用快照）。",
    unavailable: "当前环境未连接窗口快照服务。",
  },
  en: {
    title: "Window SnapShots",
    description:
      "Capture the frontmost app window with optional Accessibility text and attach it directly to your prompt.",
    permissionsLabel: "Platform permissions",
    screenRecording: "Screen Recording",
    accessibility: "Accessibility",
    refreshPermissions: "Refresh",
    permStatus: {
      granted: "Granted",
      denied: "Denied",
      "not-determined": "Not determined",
      unsupported: "Unsupported",
    } satisfies Record<SnapShotPermission, string>,
    guidanceScreen:
      "Enable Screen Recording in System Settings › Privacy & Security › Screen Recording to capture window thumbnails.",
    guidanceAccessibility:
      "Grant Accessibility permission in System Settings › Privacy & Security › Accessibility to include on-screen app text.",
    openScreenSettings: "Open Screen Recording Settings",
    openAccessibilitySettings: "Open Accessibility Settings",
    enableLabel: "Enable SnapShots",
    enableDesc: "Allow capturing the frontmost external app window via shortcut or trigger button.",
    shortcutLabel: "Capture shortcut",
    shortcutDesc: "Choose a preset trigger or define a custom accelerator.",
    shortcutDoubleShiftNote:
      "Note: macOS global hotkey registration requires a standard modifier chord (e.g., Alt+Shift+S or CmdOrCtrl+Shift+2) for background capture.",
    shortcutCustomOption: "Custom…",
    shortcutCustomInputLabel: "Custom shortcut",
    shortcutCustomPlaceholder: "e.g. CmdOrCtrl+Shift+9",
    saveShortcut: "Apply",
    includeAppTextLabel: "Include App Accessibility Text",
    includeAppTextDesc: "Extract up to 8 KB of visible UI text alongside the screenshot (skips password fields).",
    playSoundLabel: "Play Capture Sound",
    playSoundDesc: "Play a subtle shutter sound when capturing a window snapshot.",
    showFlashLabel: "Show Screen Flash",
    showFlashDesc: "Briefly flash visual confirmation when a window snapshot is taken.",
    testCaptureLabel: "Test capture",
    testCaptureDesc: "Capture the frontmost external window now and preview the resulting chip.",
    testCaptureButton: "Test Capture Frontmost Window",
    capturing: "Capturing…",
    noWindowCaptured: "No capturable frontmost window was returned.",
    unavailable: "Window SnapShots service is unavailable in this environment.",
  },
} as const;

function isPresetShortcut(shortcut: string): shortcut is (typeof SNAP_SHOT_SHORTCUT_PRESETS)[number] {
  return (SNAP_SHOT_SHORTCUT_PRESETS as readonly string[]).includes(shortcut);
}

function resolvePermissionSettingsInvoker(invoke?: SnapShotInvoke): SnapShotInvoke | undefined {
  if (typeof invoke === "function") return invoke;
  if (typeof window === "undefined") return undefined;
  const bridge = window as unknown as {
    moshi?: { invoke?: SnapShotInvoke };
    electronAPI?: { invoke?: SnapShotInvoke };
  };
  if (typeof bridge.moshi?.invoke === "function") {
    return (channel, payload) => bridge.moshi!.invoke!(channel, payload);
  }
  if (typeof bridge.electronAPI?.invoke === "function") {
    return (channel, payload) => bridge.electronAPI!.invoke!(channel, payload);
  }
  return undefined;
}

export function SnapShotSettingsSection({
  language = "zh-CN",
  client,
  invoke,
  onSettingsChange,
}: SnapShotSettingsSectionProps): React.JSX.Element {
  const t = copy[language === "en" ? "en" : "zh-CN"];
  const resolved = useMemo(() => resolveSnapShotClient(client, invoke), [client, invoke]);
  const mountedRef = useRef(true);

  const [settings, setSettings] = useState<WindowSnapShotSettings>({ ...defaultWindowSnapShotSettings });
  const [permissions, setPermissions] = useState<SnapShotPermissionStatus | null>(null);
  const [shortcutChoice, setShortcutChoice] = useState<ShortcutChoice>(
    isPresetShortcut(defaultWindowSnapShotSettings.shortcut)
      ? defaultWindowSnapShotSettings.shortcut
      : "custom",
  );
  const [customShortcutDraft, setCustomShortcutDraft] = useState<string>("");
  const [saving, setSaving] = useState(false);
  const [checkingPerms, setCheckingPerms] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [previewSnapshot, setPreviewSnapshot] = useState<CapturedWindowSnapShot | null>(null);
  const [error, setError] = useState<string | null>(null);

  const applyLoadedSettings = useCallback((loaded: WindowSnapShotSettings) => {
    setSettings(loaded);
    if (isPresetShortcut(loaded.shortcut)) {
      setShortcutChoice(loaded.shortcut);
      setCustomShortcutDraft("");
    } else {
      setShortcutChoice("custom");
      setCustomShortcutDraft(loaded.shortcut);
    }
  }, []);

  const refreshPermissions = useCallback(async () => {
    if (!resolved) return;
    setCheckingPerms(true);
    try {
      const status = await resolved.checkPermissions();
      if (mountedRef.current) setPermissions(status);
    } catch {
      // Keep previous permission state if check fails.
    } finally {
      if (mountedRef.current) setCheckingPerms(false);
    }
  }, [resolved]);

  useEffect(() => {
    mountedRef.current = true;
    if (!resolved) return () => { mountedRef.current = false; };

    void resolved.getSettings()
      .then((loaded) => {
        if (mountedRef.current) applyLoadedSettings(loaded);
      })
      .catch(() => undefined);

    void resolved.checkPermissions()
      .then((status) => {
        if (mountedRef.current) setPermissions(status);
      })
      .catch(() => undefined);

    return () => {
      mountedRef.current = false;
    };
  }, [applyLoadedSettings, resolved]);

  const updateSettings = async (patch: Partial<WindowSnapShotSettings>): Promise<void> => {
    const optimistic: WindowSnapShotSettings = { ...settings, ...patch };
    setSettings(optimistic);
    setError(null);
    if (!resolved) {
      onSettingsChange?.(optimistic);
      return;
    }
    setSaving(true);
    try {
      const updated = await resolved.setSettings(patch);
      if (mountedRef.current) {
        applyLoadedSettings(updated);
        onSettingsChange?.(updated);
      }
    } catch (reason) {
      if (mountedRef.current) {
        setError(cleanSnapShotError(reason));
      }
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const handleShortcutSelect = (nextChoice: ShortcutChoice): void => {
    setShortcutChoice(nextChoice);
    if (nextChoice === "custom") {
      setCustomShortcutDraft(isPresetShortcut(settings.shortcut) ? "" : settings.shortcut);
      return;
    }
    void updateSettings({ shortcut: nextChoice });
  };

  const commitCustomShortcut = (): void => {
    const trimmed = customShortcutDraft.trim();
    if (!trimmed) return;
    void updateSettings({ shortcut: trimmed });
  };

  const handleTestCapture = async (): Promise<void> => {
    if (capturing) return;
    if (!resolved) {
      setError(t.unavailable);
      return;
    }
    setCapturing(true);
    setError(null);
    try {
      const captured = await resolved.captureFrontmost();
      if (!mountedRef.current) return;
      if (!captured) {
        setError(t.noWindowCaptured);
        return;
      }
      setPreviewSnapshot(captured);
    } catch (reason) {
      if (mountedRef.current) setError(cleanSnapShotError(reason));
    } finally {
      if (mountedRef.current) setCapturing(false);
    }
  };

  const handleOpenPermissionSettings = useCallback(
    async (kind: SnapShotPermissionSettingsKind): Promise<void> => {
      try {
        if (typeof client?.openPermissionSettings === "function") {
          await client.openPermissionSettings(kind);
          return;
        }
        const invoker = resolvePermissionSettingsInvoker(invoke);
        if (!invoker) return;
        await invoker(OPEN_PERMISSION_SETTINGS_CHANNEL, { kind });
      } catch {
        // Best-effort deep-link: never throw if unavailable in this runtime.
      }
    },
    [client, invoke],
  );

  const isMacPlatform = permissions?.platform === "darwin";
  const needsScreenGuidance =
    permissions?.screenRecording === "denied" || permissions?.screenRecording === "not-determined";
  const needsAxGuidance =
    permissions?.accessibility === "denied" || permissions?.accessibility === "not-determined";
  const showDoubleShiftNote = settings.shortcut === "DoubleShift";

  return (
    <div className="snapshot-settings" data-testid="snapshot-settings-section">
      <SettingsGroupCard title={t.title} description={t.description}>
        {permissions ? (
          <div className="orca-settings-block snapshot-permissions">
            <div className="snapshot-permissions__row">
              <div
                className="snapshot-permissions__pills"
                role="group"
                aria-label={t.permissionsLabel}
              >
                <span
                  className={`snapshot-perm-pill snapshot-perm-pill--${permissions.screenRecording}`}
                  data-testid="snapshot-perm-screen"
                >
                  <span className="snapshot-perm-pill__dot" aria-hidden="true" />
                  <span>{t.screenRecording}</span>
                  <span className="snapshot-perm-pill__status">
                    {t.permStatus[permissions.screenRecording]}
                  </span>
                </span>
                <span
                  className={`snapshot-perm-pill snapshot-perm-pill--${permissions.accessibility}`}
                  data-testid="snapshot-perm-accessibility"
                >
                  <span className="snapshot-perm-pill__dot" aria-hidden="true" />
                  <span>{t.accessibility}</span>
                  <span className="snapshot-perm-pill__status">
                    {t.permStatus[permissions.accessibility]}
                  </span>
                </span>
              </div>
              <button
                type="button"
                className="settings-button settings-button--small"
                disabled={checkingPerms}
                onClick={() => void refreshPermissions()}
              >
                {t.refreshPermissions}
              </button>
            </div>
            {needsScreenGuidance ? (
              <div className="snapshot-permissions__guidance" role="status">
                <span>{t.guidanceScreen}</span>
                {isMacPlatform ? (
                  <button
                    type="button"
                    className="settings-button settings-button--small snapshot-permissions__deeplink"
                    data-testid="snapshot-open-screen-settings"
                    onClick={() => void handleOpenPermissionSettings("screen")}
                  >
                    {t.openScreenSettings}
                  </button>
                ) : null}
              </div>
            ) : null}
            {needsAxGuidance ? (
              <div className="snapshot-permissions__guidance" role="status">
                <span>{t.guidanceAccessibility}</span>
                {isMacPlatform ? (
                  <button
                    type="button"
                    className="settings-button settings-button--small snapshot-permissions__deeplink"
                    data-testid="snapshot-open-accessibility-settings"
                    onClick={() => void handleOpenPermissionSettings("accessibility")}
                  >
                    {t.openAccessibilitySettings}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        <SettingsSwitchRowControl
          label={t.enableLabel}
          description={t.enableDesc}
          checked={settings.enabled}
          disabled={saving}
          onChange={(enabled) => void updateSettings({ enabled })}
        />

        <SettingsRowControl
          label={t.shortcutLabel}
          description={t.shortcutDesc}
          control={
            <div className="snapshot-shortcut-controls">
              <select
                aria-label={t.shortcutLabel}
                value={shortcutChoice}
                disabled={saving}
                onChange={(event) => handleShortcutSelect(event.currentTarget.value as ShortcutChoice)}
              >
                {SNAP_SHOT_SHORTCUT_PRESETS.map((preset) => (
                  <option key={preset} value={preset}>
                    {preset}
                  </option>
                ))}
                <option value="custom">{t.shortcutCustomOption}</option>
              </select>
              {shortcutChoice === "custom" ? (
                <span className="snapshot-shortcut-custom">
                  <input
                    type="text"
                    aria-label={t.shortcutCustomInputLabel}
                    placeholder={t.shortcutCustomPlaceholder}
                    value={customShortcutDraft}
                    disabled={saving}
                    onChange={(event) => setCustomShortcutDraft(event.currentTarget.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") commitCustomShortcut();
                    }}
                  />
                  <button
                    type="button"
                    className="settings-button settings-button--small"
                    disabled={saving || !customShortcutDraft.trim()}
                    onClick={commitCustomShortcut}
                  >
                    {t.saveShortcut}
                  </button>
                </span>
              ) : null}
            </div>
          }
        />

        {showDoubleShiftNote ? (
          <p className="snapshot-shortcut-note" data-testid="snapshot-shortcut-note" role="note">
            {t.shortcutDoubleShiftNote}
          </p>
        ) : null}

        <SettingsSwitchRowControl
          label={t.includeAppTextLabel}
          description={t.includeAppTextDesc}
          checked={settings.includeAppText}
          disabled={saving}
          onChange={(includeAppText) => void updateSettings({ includeAppText })}
        />

        <SettingsSwitchRowControl
          label={t.playSoundLabel}
          description={t.playSoundDesc}
          checked={settings.playSound}
          disabled={saving}
          onChange={(playSound) => void updateSettings({ playSound })}
        />

        <SettingsSwitchRowControl
          label={t.showFlashLabel}
          description={t.showFlashDesc}
          checked={settings.showFlash}
          disabled={saving}
          onChange={(showFlash) => void updateSettings({ showFlash })}
        />

        <div className="orca-settings-block snapshot-test-block">
          <div className="snapshot-test-row">
            <div className="orca-settings-row__copy">
              <strong>{t.testCaptureLabel}</strong>
              <small>{t.testCaptureDesc}</small>
            </div>
            <button
              type="button"
              className="settings-button"
              disabled={capturing}
              onClick={() => void handleTestCapture()}
            >
              {capturing ? t.capturing : t.testCaptureButton}
            </button>
          </div>

          {error ? (
            <p className="snapshot-settings__error" role="alert">
              {error}
            </p>
          ) : null}

          {previewSnapshot ? (
            <SnapShotCaptureChip
              snapshot={previewSnapshot}
              language={language}
              onRemove={() => setPreviewSnapshot(null)}
            />
          ) : null}
        </div>
      </SettingsGroupCard>
    </div>
  );
}
