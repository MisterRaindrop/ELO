// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// From src/renderer/src/components/settings/appearance/AppearancePane.tsx, AppearanceInterfaceSection.tsx,
// and AppearanceWindowSidebarSection.tsx. Custom appearance (Skin Studio) is now a bundled plugin under Settings › Plugins.
import { useEffect, useMemo, useState } from "react";
import type { Language } from "../../../shared/contracts";
import { appearanceChannels } from "../../../shared/settings/appearance-channels";
import {
  defaultDisplaySettings,
  messageTextRanges,
  uiZoomRange,
  type AppThemeSlotMode,
  type AppearancePreference,
  type EditorThemeSlotMode,
  type StatusBarVisibilitySettings,
} from "../display-settings";
import {
  DEFAULT_USAGE_FORMAT_PLACEHOLDER,
  renderUsageFormatTemplate,
  sampleUsageFormatValues,
} from "../shell/usage-format-template";
import type { DisplayPageProps } from "./display-page-props";
import {
  SettingsDisclosure,
  SettingsFontAutocomplete,
  SettingsGroupCard,
  SettingsNumberStepper,
  SettingsRowControl,
  SettingsSegmented,
  SettingsSwitchRowControl,
} from "./orca-settings-controls";
import { TerminalAppearanceSection } from "./TerminalAppearanceSection";
import { ComposerIdleSceneSettingsSection } from "../composer-idle-scene";
import "./appearance-settings.css";

const DEFAULT_UI_FONTS = ["Geist", "SF Pro Text", "Inter", "PingFang SC", "Helvetica Neue", "IBM Plex Sans"];
const DEFAULT_MONO_FONTS = ["SF Mono", "JetBrains Mono", "Maple Mono", "Fira Code", "MesloLGS NF", "Cascadia Code", "Geist Mono", "Menlo"];

export function AppearancePage({
  language,
  value,
  onChange,
  onLanguageChange,
}: DisplayPageProps & {
  onLanguageChange(language: Language): void;
}): React.JSX.Element {
  const zh = language === "zh-CN";
  const [fonts, setFonts] = useState<{ ui: string[]; mono: string[] }>({ ui: DEFAULT_UI_FONTS, mono: DEFAULT_MONO_FONTS });

  useEffect(() => {
    let active = true;
    void window.moshi?.invoke<{ ui?: string[]; mono?: string[] }>(appearanceChannels.fontsList).then((res) => {
      if (active && res && Array.isArray(res.ui) && Array.isArray(res.mono)) {
        setFonts({ ui: res.ui, mono: res.mono });
      }
    }).catch(() => undefined);
    return () => { active = false; };
  }, []);

  const setZoom = (nextPercent: number): void => {
    const clamped = Math.min(uiZoomRange.max, Math.max(uiZoomRange.min, Math.round(nextPercent / uiZoomRange.step) * uiZoomRange.step));
    onChange({ ...value, uiZoomPercent: clamped });
    void window.moshi?.invoke(appearanceChannels.uiZoomSet, { zoomPercent: clamped }).catch(() => undefined);
  };

  const updateStatusBarFlag = (key: keyof StatusBarVisibilitySettings, checked: boolean): void => {
    onChange({
      ...value,
      statusBarVisibility: { ...value.statusBarVisibility, [key]: checked },
    });
  };

  const usagePreview = useMemo(() => {
    const template = value.statusBarUsageFormat.trim();
    if (!template) return null;
    return renderUsageFormatTemplate(template, sampleUsageFormatValues(value.statusBarUsageDisplay));
  }, [value.statusBarUsageFormat, value.statusBarUsageDisplay]);

  const usagePlaceholders: readonly [string, string][] = zh
    ? [
        ["{provider}", "提供商名称"],
        ["{plan}", "套餐（Codex）"],
        ["{5h} {7d} {30d}", "时间窗口的已用或剩余百分比"],
        ["{5h.reset}", "距重置的时间，例如 3h 15m"],
        ["{5h.resetAt}", "重置时刻，例如 20:50"],
        ["{buckets}", "模型分组用量"],
        ["[ … ]", "其中的占位符为空时省略该组"],
      ]
    : [
        ["{provider}", "provider name"],
        ["{plan}", "plan (Codex)"],
        ["{5h} {7d} {30d}", "window used or remaining percentage"],
        ["{5h.reset}", "time until reset, e.g. 3h 15m"],
        ["{5h.resetAt}", "reset clock time, e.g. 20:50"],
        ["{buckets}", "named model pools"],
        ["[ … ]", "dropped when a placeholder inside is empty"],
      ];

  const statusBarToggles: ReadonlyArray<{ key: keyof StatusBarVisibilitySettings; labelZh: string; labelEn: string; descZh: string; descEn: string }> = [
    { key: "claude", labelZh: "Claude 使用情况", labelEn: "Claude usage", descZh: "在状态栏显示 Claude 额度与钩子状态", descEn: "Show Claude quota and hook status in the status bar." },
    { key: "codex", labelZh: "Codex 使用情况", labelEn: "Codex usage", descZh: "在状态栏显示 Codex 额度与钩子状态", descEn: "Show Codex quota and hook status in the status bar." },
    { key: "otherAgents", labelZh: "其他已安装 Agent 用量", labelEn: "Other installed Agents", descZh: "在状态栏显示其他已安装或活跃的 Agent（如 Gemini、OpenCode、Cursor、Antigravity 等）", descEn: "Show other installed or active catalog Agents in the status bar." },
    { key: "remoteHosts", labelZh: "远程主机", labelEn: "Remote hosts", descZh: "在状态栏显示已连接的 SSH 和远程主机数量", descEn: "Show configured SSH and remote host count in the status bar." },
    { key: "terminals", labelZh: "活跃终端计数", labelEn: "Open terminals", descZh: "在状态栏显示当前打开的终端数量", descEn: "Show open terminal count in the status bar." },
    { key: "core", labelZh: "ELO Core 状态", labelEn: "ELO Core status", descZh: "在状态栏显示本机 Bot Core 运行状态", descEn: "Show local ELO Core status in the status bar." },
    { key: "knowledge", labelZh: "知识库状态", labelEn: "Knowledge base", descZh: "启用知识库插件时在状态栏显示最近收集状态", descEn: "Show recent knowledge collection status when the plugin is enabled." },
  ];

  return (
    <div className="orca-settings-stack">
      <SettingsGroupCard title={zh ? "界面" : "Interface"}>
        <SettingsRowControl
          label={zh ? "主题" : "Theme"}
          description={zh ? "“系统”会在 macOS 外观变化时自动切换。" : "System automatically follows changes to the macOS appearance."}
          control={
            <SettingsSegmented<AppearancePreference>
              ariaLabel={zh ? "窗口外观" : "Appearance"}
              value={value.appearance}
              onChange={(appearance) => onChange({ ...value, appearance })}
              options={[
                { value: "system", label: zh ? "系统" : "System" },
                { value: "dark", label: zh ? "深色" : "Dark" },
                { value: "light", label: zh ? "浅色" : "Light" },
              ]}
            />
          }
        />

        <SettingsRowControl
          label={zh ? "浅色主题" : "Light theme"}
          control={
            <select
              aria-label={zh ? "浅色主题" : "Light theme"}
              value={value.appThemeLight}
              onChange={(event) => onChange({ ...value, appThemeLight: event.currentTarget.value as AppThemeSlotMode })}
            >
              <option value="built-in">{zh ? "内置" : "Built-in"}</option>
              <option value="match-terminal">{zh ? "匹配终端" : "Match terminal"}</option>
            </select>
          }
        />

        <SettingsRowControl
          label={zh ? "深色主题" : "Dark theme"}
          control={
            <select
              aria-label={zh ? "深色主题" : "Dark theme"}
              value={value.appThemeDark}
              onChange={(event) => onChange({ ...value, appThemeDark: event.currentTarget.value as AppThemeSlotMode })}
            >
              <option value="built-in">{zh ? "内置" : "Built-in"}</option>
              <option value="match-terminal">{zh ? "匹配终端" : "Match terminal"}</option>
            </select>
          }
        />

        <SettingsRowControl
          label={zh ? "浅色编辑器主题" : "Light editor theme"}
          description={zh ? "应用使用浅色主题时的代码查看器、差异视图和文档颜色。" : "Code viewer, diff, and document colors while the app is light."}
          control={
            <select
              aria-label={zh ? "浅色编辑器主题" : "Light editor theme"}
              value={value.editorThemeLight}
              onChange={(event) => onChange({ ...value, editorThemeLight: event.currentTarget.value as EditorThemeSlotMode })}
            >
              <option value="same-as-app">{zh ? "与应用主题相同" : "Same as app theme"}</option>
              <option value="github-light">GitHub Light</option>
              <option value="one-light">One Light</option>
              <option value="solarized-light">Solarized Light</option>
            </select>
          }
        />

        <SettingsRowControl
          label={zh ? "深色编辑器主题" : "Dark editor theme"}
          description={zh ? "应用使用深色主题时的代码查看器、差异视图和文档颜色。" : "Code viewer, diff, and document colors while the app is dark."}
          control={
            <select
              aria-label={zh ? "深色编辑器主题" : "Dark editor theme"}
              value={value.editorThemeDark}
              onChange={(event) => onChange({ ...value, editorThemeDark: event.currentTarget.value as EditorThemeSlotMode })}
            >
              <option value="same-as-app">{zh ? "与应用主题相同" : "Same as app theme"}</option>
              <option value="one-dark">One Dark</option>
              <option value="tokyo-night">Tokyo Night</option>
              <option value="dracula">Dracula</option>
              <option value="catppuccin-mocha">Catppuccin Mocha</option>
            </select>
          }
        />

        <SettingsRowControl
          label={zh ? "语言" : "Language"}
          control={
            <select
              aria-label={zh ? "界面语言" : "Interface language"}
              value={language}
              onChange={(event) => onLanguageChange(event.currentTarget.value as Language)}
            >
              <option value="zh-CN">简体中文</option>
              <option value="en">English</option>
            </select>
          }
        />

        <SettingsRowControl
          label={zh ? "用户界面缩放" : "UI zoom"}
          description={zh ? "⌘= / ⌘- 当不在终端窗格中时" : "⌘= / ⌘- when not in a terminal pane."}
          control={
            <div className="appearance-zoom-controls">
              <button
                type="button"
                className="orca-stepper__btn"
                aria-label={zh ? "缩小界面" : "Zoom out"}
                disabled={value.uiZoomPercent <= uiZoomRange.min}
                onClick={() => setZoom(value.uiZoomPercent - uiZoomRange.step)}
              >
                −
              </button>
              <span className="appearance-zoom-value">{value.uiZoomPercent}%</span>
              <button
                type="button"
                className="orca-stepper__btn"
                aria-label={zh ? "放大界面" : "Zoom in"}
                disabled={value.uiZoomPercent >= uiZoomRange.max}
                onClick={() => setZoom(value.uiZoomPercent + uiZoomRange.step)}
              >
                +
              </button>
              <button
                type="button"
                className="settings-button settings-button--small"
                disabled={value.uiZoomPercent === 100}
                onClick={() => setZoom(100)}
              >
                {zh ? "↺ 重置" : "↺ Reset"}
              </button>
            </div>
          }
        />

        <SettingsRowControl
          label={zh ? "IDE 字体" : "IDE font"}
          control={
            <SettingsFontAutocomplete
              ariaLabel={zh ? "IDE 字体" : "IDE font"}
              value={value.appFontFamily}
              placeholder="Geist"
              suggestions={fonts.ui}
              onChange={(appFontFamily) => onChange({ ...value, appFontFamily })}
            />
          }
        />

        <SettingsSwitchRowControl
          label={zh ? "高性能模式（关闭毛玻璃与透明窗口）" : "High performance mode (opaque window)"}
          description={
            zh
              ? "关闭 macOS 透明窗口与毛玻璃合成层、禁用大面积模糊与皮肤粒子动画，并收紧隐藏终端与 WebGL 缓存预算。开启后立即生效，方便实时对比流畅度与 GPU 内存。"
              : "Disable macOS window vibrancy, blur layers, and particle animations while tightening hidden terminal and WebGL budgets. Applies immediately."
          }
          checked={value.performanceMode}
          onChange={(performanceMode) => onChange({ ...value, performanceMode })}
        />

        <SettingsDisclosure label={zh ? "高级" : "Advanced"}>
          <SettingsSwitchRowControl
            label={zh ? "标题栏应用名称" : "Titlebar app name"}
            checked={value.showTitlebarAppName}
            onChange={(showTitlebarAppName) => onChange({ ...value, showTitlebarAppName })}
          />
          <SettingsSwitchRowControl
            label={zh ? "减少视觉动效" : "Reduce visual effects"}
            description={zh ? "减少界面过渡动画与毛玻璃模糊，提升响应速度。" : "Reduce interface animations and blur effects."}
            checked={value.reduceVisualEffects}
            onChange={(reduceVisualEffects) => onChange({ ...value, reduceVisualEffects })}
          />
          <div className="orca-settings-block">
            <div className="orca-settings-group__head">
              <div>
                <strong style={{ fontSize: 13 }}>{zh ? "对话文字" : "Conversation text"}</strong>
                <p className="orca-settings-group__desc">{zh ? "Bot 对话与聊天消息的字号、行距和最大行宽。" : "Font size, line height, and max line width for messages."}</p>
              </div>
              <button
                type="button"
                className="settings-button settings-button--small"
                disabled={
                  value.messageFontSize === defaultDisplaySettings.messageFontSize &&
                  value.messageLineHeight === defaultDisplaySettings.messageLineHeight &&
                  value.messageWidth === defaultDisplaySettings.messageWidth
                }
                onClick={() => onChange({
                  ...value,
                  messageFontSize: defaultDisplaySettings.messageFontSize,
                  messageLineHeight: defaultDisplaySettings.messageLineHeight,
                  messageWidth: defaultDisplaySettings.messageWidth,
                })}
              >
                {zh ? "恢复默认" : "Reset"}
              </button>
            </div>
            <div className="display-settings__message-controls">
              {([
                ["messageFontSize", zh ? "字号" : "Size", messageTextRanges.fontSize, (n: number) => `${n}px`],
                ["messageLineHeight", zh ? "行距" : "Line height", messageTextRanges.lineHeight, (n: number) => n.toFixed(2)],
                ["messageWidth", zh ? "行宽" : "Width", messageTextRanges.width, (n: number) => `${n}px`],
              ] as const).map(([key, label, range, format]) => (
                <label key={key}>
                  <span>{label}</span>
                  <span className="display-settings__font-size">
                    <input
                      type="range"
                      aria-label={label}
                      min={range.min}
                      max={range.max}
                      step={range.step}
                      value={value[key]}
                      onChange={(event) => onChange({ ...value, [key]: Number(event.currentTarget.value) })}
                    />
                    <output>{format(value[key])}</output>
                  </span>
                </label>
              ))}
            </div>
            <p
              className="display-settings__message-sample"
              style={{ fontSize: `${value.messageFontSize}px`, lineHeight: String(value.messageLineHeight), maxWidth: `${value.messageWidth}px` }}
            >
              {zh
                ? "把构建日志里那条报错收拢成一句话，再顺手确认变更范围有没有波及别的模块。"
                : "Summarize the build error in one sentence and verify the fix didn't affect neighboring modules."}
            </p>
          </div>
        </SettingsDisclosure>
      </SettingsGroupCard>

      <ComposerIdleSceneSettingsSection language={language} />

      <TerminalAppearanceSection
        language={language}
        value={value}
        onChange={onChange}
        monoFontSuggestions={fonts.mono}
      />

      <SettingsGroupCard
        title={zh ? "窗口与侧边栏" : "Window & sidebar"}
        description={zh ? "侧边栏、状态栏和文件浏览器" : "Sidebar, status bar, and file explorer"}
      >
        <SettingsRowControl
          alignTop
          label={zh ? "左侧边栏外观" : "Left sidebar appearance"}
          description={zh ? "保持左侧边栏默认样式，或为其叠加自定义着色。" : "Keep the left sidebar default or apply a subtle surface tint."}
          control={
            <SettingsSegmented
              ariaLabel={zh ? "左侧边栏外观" : "Left sidebar appearance"}
              value={value.leftSidebarAppearanceMode}
              onChange={(leftSidebarAppearanceMode) => onChange({ ...value, leftSidebarAppearanceMode })}
              options={[
                { value: "default", label: zh ? "默认" : "Default" },
                { value: "tinted", label: zh ? "着色" : "Tinted" },
              ]}
            />
          }
        />
        {value.leftSidebarAppearanceMode === "tinted" ? (
          <div className="appearance-tint-controls">
            <SettingsRowControl
              label={zh ? "侧边栏着色颜色" : "Sidebar tint"}
              control={
                <input
                  type="color"
                  aria-label={zh ? "侧边栏着色颜色" : "Sidebar tint"}
                  value={value.leftSidebarTintColor}
                  onChange={(event) => onChange({ ...value, leftSidebarTintColor: event.currentTarget.value })}
                />
              }
            />
            <SettingsNumberStepper
              label={zh ? "着色强度" : "Tint strength"}
              value={value.leftSidebarTintOpacity}
              min={0}
              max={0.4}
              step={0.01}
              suffix="0-0.4"
              onChange={(leftSidebarTintOpacity) => onChange({ ...value, leftSidebarTintOpacity })}
            />
          </div>
        ) : null}

        <div className="orca-settings-subhead">
          <h4>{zh ? "状态栏" : "Status bar"}</h4>
        </div>

        <SettingsSwitchRowControl
          label={zh ? "显示经典底部状态栏" : "Show classic bottom status bar"}
          description={zh
            ? "默认关闭（额度与主机状态已收口至侧栏左下角圆环），需要常驻底部信息条时可开启"
            : "Off by default (quota & host status live in the sidebar footer ring). Enable to restore the classic bottom bar."}
          checked={value.showClassicStatusBar}
          onChange={(showClassicStatusBar) => onChange({ ...value, showClassicStatusBar })}
        />

        <SettingsRowControl
          label={zh ? "用量百分比" : "Usage percentage"}
          description={zh ? "选择以已用或剩余百分比显示提供商限额" : "Choose whether provider limits show used or remaining percentage."}
          control={
            <SettingsSegmented
              ariaLabel={zh ? "用量百分比" : "Usage percentage"}
              value={value.statusBarUsageDisplay}
              onChange={(statusBarUsageDisplay) => onChange({ ...value, statusBarUsageDisplay })}
              options={[
                { value: "used", label: zh ? "已用" : "Used" },
                { value: "remaining", label: zh ? "剩余" : "Remaining" },
              ]}
            />
          }
        />

        <div className="orca-settings-block">
          <div className="orca-settings-group__head">
            <div>
              <strong style={{ fontSize: 13 }}>{zh ? "用量格式" : "Usage format"}</strong>
              <p className="orca-settings-group__desc">{zh ? "使用占位符自定义各提供商的用量在状态栏中的显示方式。" : "Customize how provider usage renders in the status bar with placeholders."}</p>
            </div>
            {value.statusBarUsageFormat.trim() ? (
              <button
                type="button"
                className="settings-button settings-button--small"
                onClick={() => onChange({ ...value, statusBarUsageFormat: "" })}
              >
                {zh ? "重置" : "Reset"}
              </button>
            ) : null}
          </div>
          <input
            type="text"
            className="mono"
            aria-label={zh ? "用量格式" : "Usage format"}
            spellCheck={false}
            placeholder={DEFAULT_USAGE_FORMAT_PLACEHOLDER}
            value={value.statusBarUsageFormat}
            onChange={(event) => onChange({ ...value, statusBarUsageFormat: event.currentTarget.value })}
          />
          <div className="settings-hint">
            <strong>{zh ? "预览：" : "Preview: "}</strong>
            {usagePreview !== null
              ? <span className="mono">{usagePreview}</span>
              : (zh ? "留空以使用 ELO 的内置格式。" : "Leave empty to use ELO's built-in format.")}
          </div>
          <dl className="appearance-usage-legend">
            {usagePlaceholders.map(([token, label]) => (
              <div key={token} style={{ display: "contents" }}>
                <dt>{token}</dt>
                <dd>{label}</dd>
              </div>
            ))}
          </dl>
        </div>

        {statusBarToggles.map((item) => (
          <SettingsSwitchRowControl
            key={item.key}
            label={zh ? item.labelZh : item.labelEn}
            description={zh ? item.descZh : item.descEn}
            checked={value.statusBarVisibility[item.key]}
            onChange={(checked) => updateStatusBarFlag(item.key, checked)}
          />
        ))}

        <SettingsDisclosure label={zh ? "高级" : "Advanced"}>
          <SettingsSwitchRowControl
            label={zh ? "显示 Git 忽略的文件" : "Show Git-ignored files"}
            description={zh ? "在文件浏览器中显示匹配 .gitignore 的文件。" : "Show files matched by .gitignore in the file explorer."}
            checked={value.showGitIgnoredFiles}
            onChange={(showGitIgnoredFiles) => onChange({ ...value, showGitIgnoredFiles })}
          />
        </SettingsDisclosure>
      </SettingsGroupCard>
    </div>
  );
}
