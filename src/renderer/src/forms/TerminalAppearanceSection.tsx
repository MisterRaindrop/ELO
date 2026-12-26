// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// From src/renderer/src/components/settings/terminal/appearance/TerminalAppearanceSection.tsx.
import { useMemo, useState } from "react";
import { appearanceChannels } from "../../../shared/settings/appearance-channels";
import type { DisplaySettings } from "../display-settings";
import {
  resolveTerminalFontFamily,
  resolveTerminalTheme,
  terminalFontSizeRange,
  terminalPreviewColor,
  terminalThemeOptions,
  type TerminalColorOverrides,
  type TerminalCustomTheme,
} from "../terminal/terminal-appearance";
import { terminalPreferenceRanges } from "../terminal/terminal-preferences";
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
import "./appearance-settings.css";

interface ImportedConfigResponse {
  ok: boolean;
  cancelled?: boolean;
  error?: string;
  sourcePath?: string;
  fontFamily?: string;
  fontSize?: number;
  cursorStyle?: "bar" | "block" | "underline";
  cursorBlink?: boolean;
  backgroundOpacity?: number;
  paddingX?: number;
  paddingY?: number;
  theme?: TerminalCustomTheme;
  summary?: string[];
}

interface ImportedThemesResponse {
  ok: boolean;
  cancelled?: boolean;
  error?: string;
  themes?: TerminalCustomTheme[];
}

const COLOR_OVERRIDE_FIELDS: ReadonlyArray<{ key: keyof TerminalColorOverrides; labelZh: string; labelEn: string }> = [
  { key: "background", labelZh: "背景", labelEn: "Background" },
  { key: "foreground", labelZh: "前景文字", labelEn: "Foreground" },
  { key: "cursor", labelZh: "光标", labelEn: "Cursor" },
  { key: "selectionBackground", labelZh: "选区背景", labelEn: "Selection" },
  { key: "black", labelZh: "黑 (ANSI 0)", labelEn: "Black" },
  { key: "red", labelZh: "红 (ANSI 1)", labelEn: "Red" },
  { key: "green", labelZh: "绿 (ANSI 2)", labelEn: "Green" },
  { key: "yellow", labelZh: "黄 (ANSI 3)", labelEn: "Yellow" },
  { key: "blue", labelZh: "蓝 (ANSI 4)", labelEn: "Blue" },
  { key: "magenta", labelZh: "品红 (ANSI 5)", labelEn: "Magenta" },
  { key: "cyan", labelZh: "青 (ANSI 6)", labelEn: "Cyan" },
  { key: "white", labelZh: "白 (ANSI 7)", labelEn: "White" },
];

const DEFAULT_MONO_SUGGESTIONS = [
  "SF Mono",
  "JetBrains Mono",
  "Maple Mono",
  "Fira Code",
  "MesloLGS NF",
  "Cascadia Code",
  "Geist Mono",
  "Menlo",
  "Monaco",
  "Iosevka",
];

const KNOWN_LIGATURE_FONTS = /fira\s*code|jetbrains\s*mono|maple\s*mono|cascadia|iosevka|victor\s*mono|monaspace|geist\s*mono|fantasque|hack/iu;

export function TerminalAppearanceSection({
  language,
  value,
  onChange,
  monoFontSuggestions = DEFAULT_MONO_SUGGESTIONS,
}: DisplayPageProps & {
  monoFontSuggestions?: readonly string[];
}): React.JSX.Element {
  const zh = language === "zh-CN";
  const [themeSlot, setThemeSlot] = useState<"dark" | "light">("dark");
  const [themeFilter, setThemeFilter] = useState("");
  const [importStatus, setImportStatus] = useState<string>("");
  const [importError, setImportError] = useState<string>("");

  const activeSlotThemeId = themeSlot === "light" ? value.terminalThemeLight : value.terminalThemeDark;
  const slotOverrides = themeSlot === "light" ? value.terminalColorOverridesLight : value.terminalColorOverrides;
  const resolvedPreview = useMemo(() => resolveTerminalTheme("follow-window", themeSlot, {
    darkTheme: value.terminalThemeDark,
    lightTheme: value.terminalThemeLight,
    useSeparateLightTheme: true,
    customThemes: value.terminalCustomThemes,
    colorOverridesDark: value.terminalColorOverrides,
    colorOverridesLight: value.terminalColorOverridesLight,
  }), [themeSlot, value.terminalThemeDark, value.terminalThemeLight, value.terminalCustomThemes, value.terminalColorOverrides, value.terminalColorOverridesLight]);

  const previewBackground = resolvedPreview.background ?? "#111113";
  const previewColor = (color: string) => terminalPreviewColor(color, previewBackground);
  const effectiveFontFamily = resolveTerminalFontFamily(value.terminalFont, value.terminalFontFamily);
  const currentFontLabel = value.terminalFontFamily || "SF Mono";
  const hasLigatures = KNOWN_LIGATURE_FONTS.test(effectiveFontFamily);

  const selectThemeForSlot = (themeId: string): void => {
    const isBuiltin = terminalThemeOptions.some((opt) => opt.id === themeId);
    const patch: Partial<DisplaySettings> = themeSlot === "light"
      ? { terminalTheme: "follow-window", terminalThemeLight: themeId, terminalUseSeparateLightTheme: true }
      : {
          terminalTheme: !value.terminalUseSeparateLightTheme && isBuiltin ? (themeId as DisplaySettings["terminalTheme"]) : "follow-window",
          terminalThemeDark: themeId,
        };
    onChange({ ...value, ...patch });
  };

  const handleConfigImport = async (format: "ghostty" | "kitty"): Promise<void> => {
    setImportStatus("");
    setImportError("");
    if (!window.moshi?.invoke) return;
    try {
      const res = await window.moshi.invoke<ImportedConfigResponse>(appearanceChannels.terminalConfigImport, { format });
      if (res.cancelled) return;
      if (!res.ok) {
        setImportError(res.error ?? (zh ? "导入失败" : "Import failed"));
        return;
      }
      const next: DisplaySettings = { ...value };
      if (res.fontFamily) next.terminalFontFamily = res.fontFamily;
      if (res.fontSize) next.terminalFontSize = Math.min(terminalFontSizeRange.max, Math.max(terminalFontSizeRange.min, res.fontSize));
      if (res.cursorStyle) next.terminalCursorStyle = res.cursorStyle;
      if (typeof res.cursorBlink === "boolean") next.terminalCursorBlink = res.cursorBlink;
      if (typeof res.backgroundOpacity === "number") next.terminalBackgroundOpacity = res.backgroundOpacity;
      if (typeof res.paddingX === "number") { next.terminalPaddingX = res.paddingX; next.terminalPadding = res.paddingX; }
      if (typeof res.paddingY === "number") next.terminalPaddingY = res.paddingY;
      if (res.theme) {
        const merged = [res.theme, ...next.terminalCustomThemes.filter((t) => t.id !== res.theme!.id)];
        next.terminalCustomThemes = merged;
        next.terminalTheme = "follow-window";
        if (res.theme.mode === "light") next.terminalThemeLight = res.theme.id;
        else next.terminalThemeDark = res.theme.id;
      }
      onChange(next);
      const summary = res.summary?.length ? ` (${res.summary.join(", ")})` : "";
      setImportStatus(zh ? `已从 ${format === "ghostty" ? "Ghostty" : "Kitty"} 导入配置${summary}` : `Imported from ${format === "ghostty" ? "Ghostty" : "Kitty"}${summary}`);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleThemeImport = async (source: "warp" | "yaml"): Promise<void> => {
    setImportStatus("");
    setImportError("");
    if (!window.moshi?.invoke) return;
    try {
      const res = await window.moshi.invoke<ImportedThemesResponse>(appearanceChannels.terminalThemeImport, { source });
      if (res.cancelled) return;
      if (!res.ok || !res.themes?.length) {
        setImportError(res.error ?? (zh ? "未找到可导入的主题文件" : "No importable themes found"));
        return;
      }
      const merged = [...value.terminalCustomThemes];
      for (const theme of res.themes) {
        const idx = merged.findIndex((existing) => existing.id === theme.id);
        if (idx >= 0) merged[idx] = theme;
        else merged.unshift(theme);
      }
      const first = res.themes[0]!;
      onChange({
        ...value,
        terminalTheme: "follow-window",
        terminalCustomThemes: merged,
        ...(first.mode === "light" ? { terminalThemeLight: first.id } : { terminalThemeDark: first.id }),
      });
      setThemeSlot(first.mode);
      setImportStatus(zh ? `已导入 ${res.themes.length} 个主题：${first.name}` : `Imported ${res.themes.length} theme(s): ${first.name}`);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
    }
  };

  const needle = themeFilter.trim().toLocaleLowerCase();
  const slotBuiltinThemes = terminalThemeOptions.filter((theme) => {
    if (theme.mode !== themeSlot) return false;
    if (!needle) return true;
    return theme.labelZh.toLocaleLowerCase().includes(needle) || theme.labelEn.toLocaleLowerCase().includes(needle);
  });
  const slotCustomThemes = value.terminalCustomThemes.filter((theme) => {
    if (theme.mode !== themeSlot) return false;
    if (!needle) return true;
    return theme.name.toLocaleLowerCase().includes(needle);
  });

  const updateColorOverride = (key: keyof TerminalColorOverrides, color: string | undefined): void => {
    const nextOverrides: TerminalColorOverrides = { ...(slotOverrides ?? {}) };
    if (color) nextOverrides[key] = color;
    else delete nextOverrides[key];
    const clean = Object.keys(nextOverrides).length > 0 ? nextOverrides : undefined;
    onChange({
      ...value,
      ...(themeSlot === "light" ? { terminalColorOverridesLight: clean } : { terminalColorOverrides: clean }),
    });
  };

  return (
    <SettingsGroupCard title={zh ? "终端" : "Terminal"}>
      <div className="orca-settings-subhead">
        <h4>{zh ? "终端排版" : "Terminal typography"}</h4>
        <div className="orca-inline-controls">
          <button type="button" className="settings-button settings-button--small" onClick={() => void handleConfigImport("ghostty")}>
            {zh ? "从 Ghostty 导入" : "Import from Ghostty"}
          </button>
          <button type="button" className="settings-button settings-button--small" onClick={() => void handleConfigImport("kitty")}>
            {zh ? "从 Kitty 导入" : "Import from Kitty"}
          </button>
        </div>
      </div>

      {importStatus ? <div className="orca-settings-block"><p className="settings-list__note settings-list__note--ok" style={{ padding: 0 }}>{importStatus}</p></div> : null}
      {importError ? <div className="orca-settings-block"><p className="orca-settings-error" role="alert">{importError}</p></div> : null}

      <SettingsNumberStepper
        label={zh ? "字体大小" : "Font size"}
        value={value.terminalFontSize}
        min={terminalFontSizeRange.min}
        max={terminalFontSizeRange.max}
        step={terminalFontSizeRange.step}
        suffix={zh ? "像素" : "px"}
        onChange={(terminalFontSize) => onChange({ ...value, terminalFontSize })}
      />

      <SettingsRowControl
        label={zh ? "字体家族" : "Font family"}
        description={zh ? "输入任意已安装的等宽字体名称，留空使用默认等宽字体。" : "Enter any installed monospace font name, or leave empty for default."}
        control={
          <SettingsFontAutocomplete
            ariaLabel={zh ? "字体家族" : "Font family"}
            value={value.terminalFontFamily}
            placeholder="SF Mono"
            suggestions={monoFontSuggestions}
            onChange={(terminalFontFamily) => onChange({ ...value, terminalFontFamily })}
          />
        }
      />

      <SettingsDisclosure label={zh ? "高级" : "Advanced"}>
        <SettingsNumberStepper
          label={zh ? "字重" : "Font weight"}
          value={value.terminalFontWeight}
          min={terminalPreferenceRanges.terminalFontWeight[0]}
          max={terminalPreferenceRanges.terminalFontWeight[1]}
          step={terminalPreferenceRanges.terminalFontWeight[2]}
          suffix="100-900"
          onChange={(terminalFontWeight) => onChange({ ...value, terminalFontWeight })}
        />
        <SettingsNumberStepper
          label={zh ? "粗体字重" : "Bold font weight"}
          value={value.terminalFontWeightBold}
          min={terminalPreferenceRanges.terminalFontWeightBold[0]}
          max={terminalPreferenceRanges.terminalFontWeightBold[1]}
          step={terminalPreferenceRanges.terminalFontWeightBold[2]}
          suffix="100-900"
          onChange={(terminalFontWeightBold) => onChange({ ...value, terminalFontWeightBold })}
        />
        <SettingsNumberStepper
          label={zh ? "行高" : "Line height"}
          value={value.terminalLineHeight}
          min={terminalPreferenceRanges.terminalLineHeight[0]}
          max={terminalPreferenceRanges.terminalLineHeight[1]}
          step={terminalPreferenceRanges.terminalLineHeight[2]}
          suffix="1-3"
          onChange={(terminalLineHeight) => onChange({ ...value, terminalLineHeight })}
        />
        <SettingsRowControl
          label={zh ? "字体连字" : "Font ligatures"}
          description={value.terminalLigatures === "on"
            ? (zh ? "始终开启。不含连字的字体将按原样渲染。" : "Always on. Fonts without ligatures render as-is.")
            : value.terminalLigatures === "off"
              ? (zh ? "始终关闭，即使字体包含连字。" : "Always off, even for fonts that ship them.")
              : hasLigatures
                ? (zh ? `自动 — 已为「${currentFontLabel}」启用。` : `Auto — enabled for "${currentFontLabel}".`)
                : (zh ? `自动 — 未对「${currentFontLabel}」启用。` : `Auto — disabled for "${currentFontLabel}".`)}
          control={
            <SettingsSegmented
              ariaLabel={zh ? "字体连字" : "Font ligatures"}
              value={value.terminalLigatures}
              onChange={(terminalLigatures) => onChange({ ...value, terminalLigatures })}
              options={[
                { value: "auto", label: zh ? "自动" : "Auto" },
                { value: "on", label: zh ? "开" : "On" },
                { value: "off", label: zh ? "关" : "Off" },
              ]}
            />
          }
        />
      </SettingsDisclosure>

      <div className="orca-settings-subhead">
        <h4>{zh ? "终端主题" : "Terminal theme"}</h4>
        <div className="orca-inline-controls">
          <button type="button" className="settings-button settings-button--small" onClick={() => void handleThemeImport("warp")}>
            {zh ? "从 Warp 导入" : "Import from Warp"}
          </button>
          <button type="button" className="settings-button settings-button--small" onClick={() => void handleThemeImport("yaml")}>
            {zh ? "从 YAML 导入" : "Import from YAML"}
          </button>
        </div>
      </div>

      <div className="orca-settings-block">
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
          <SettingsSegmented<"dark" | "light">
            ariaLabel={zh ? "主题模式" : "Theme mode"}
            value={themeSlot}
            onChange={setThemeSlot}
            options={[
              { value: "dark", label: zh ? "深色" : "Dark" },
              { value: "light", label: zh ? "浅色" : "Light" },
            ]}
          />
          <input
            type="search"
            aria-label={zh ? "筛选终端主题" : "Filter terminal themes"}
            placeholder={zh ? "搜索主题…" : "Search themes…"}
            value={themeFilter}
            onChange={(event) => setThemeFilter(event.currentTarget.value)}
            style={{ width: 190 }}
          />
        </div>

        <div
          className="appearance-terminal-preview"
          style={{
            background: previewBackground,
            color: previewColor(resolvedPreview.foreground ?? "#dcdce0"),
            fontFamily: effectiveFontFamily,
            fontSize: `${value.terminalFontSize}px`,
            fontWeight: value.terminalFontWeight,
            lineHeight: value.terminalLineHeight,
          }}
        >
          <div>
            <span style={{ color: previewColor(resolvedPreview.green ?? "#30d158") }}>➜</span>{" "}
            <span style={{ color: previewColor(resolvedPreview.cyan ?? "#7dcfff") }}>~/workspace</span>{" "}
            <span style={{ color: previewColor(resolvedPreview.yellow ?? "#e0af68") }}>git:(main)</span>{" "}
            <span>moshi status</span>
          </div>
          <div>
            <span style={{ color: previewColor(resolvedPreview.blue ?? "#7aa2f7") }}>ready</span>{" "}
            <span style={{ color: previewColor(resolvedPreview.magenta ?? "#bb9af7") }}>{"=>"}</span>{" "}
            <span>{zh ? "终端主题实时预览" : "Live terminal theme preview"}</span>
            <span style={{ background: resolvedPreview.cursor ?? "#30d158", color: resolvedPreview.cursorAccent ?? "#111113", marginLeft: 4 }}>{" "}</span>
          </div>
        </div>

        <div className="appearance-theme-grid" role="radiogroup" aria-label={zh ? "终端主题" : "Terminal theme"}>
          {slotCustomThemes.map((theme) => {
            const bg = theme.colors.background ?? (theme.mode === "light" ? "#fbfbfc" : "#111113");
            const fg = theme.colors.foreground ?? (theme.mode === "light" ? "#2a2a30" : "#dcdce0");
            const accent = theme.colors.cursor ?? theme.colors.blue ?? "#30d158";
            const active = activeSlotThemeId === theme.id;
            return (
              <div
                key={theme.id}
                role="radio"
                tabIndex={0}
                aria-checked={active}
                aria-label={theme.name}
                className={`appearance-theme-card${active ? " active" : ""}`}
                onClick={() => selectThemeForSlot(theme.id)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    selectThemeForSlot(theme.id);
                  }
                }}
              >
                <div className="appearance-theme-card__preview" style={{ background: bg, color: fg }}>
                  <span><b style={{ color: accent }}>❯</b> moshi</span>
                  <span className="appearance-theme-card__swatches">
                    <i style={{ background: theme.colors.red ?? "#f7768e" }} />
                    <i style={{ background: theme.colors.green ?? "#9ece6a" }} />
                    <i style={{ background: theme.colors.blue ?? "#7aa2f7" }} />
                    <i style={{ background: theme.colors.yellow ?? "#e0af68" }} />
                  </span>
                </div>
                <span className="appearance-theme-card__name">
                  <span>{theme.name}</span>
                  <button
                    type="button"
                    className="appearance-theme-card__remove"
                    aria-label={zh ? `删除 ${theme.name}` : `Remove ${theme.name}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      const nextCustom = value.terminalCustomThemes.filter((item) => item.id !== theme.id);
                      onChange({
                        ...value,
                        terminalCustomThemes: nextCustom,
                        ...(value.terminalThemeDark === theme.id ? { terminalThemeDark: "moshi-dark" } : {}),
                        ...(value.terminalThemeLight === theme.id ? { terminalThemeLight: "moshi-light" } : {}),
                      });
                    }}
                  >
                    ×
                  </button>
                </span>
              </div>
            );
          })}
          {slotBuiltinThemes.map((theme) => {
            const label = zh ? theme.labelZh : theme.labelEn;
            const active = activeSlotThemeId === theme.id || (value.terminalTheme === theme.id);
            return (
              <button
                key={theme.id}
                type="button"
                role="radio"
                aria-checked={active}
                aria-label={label}
                className={`appearance-theme-card${active ? " active" : ""}`}
                onClick={() => selectThemeForSlot(theme.id)}
              >
                <span className="appearance-theme-card__preview" style={{ background: theme.preview[0], color: theme.preview[2] }}>
                  <span><b style={{ color: theme.preview[1] }}>❯</b> moshi</span>
                  <span className="appearance-theme-card__swatches">
                    <i style={{ background: theme.preview[1] }} />
                    <i style={{ background: theme.preview[2] }} />
                    <i style={{ background: theme.preview[3] }} />
                  </span>
                </span>
                <span className="appearance-theme-card__name">{label}</span>
              </button>
            );
          })}
        </div>
      </div>

      <SettingsDisclosure label={zh ? "高级" : "Advanced"}>
        <div className="orca-settings-subhead"><h4>{zh ? "终端光标" : "Terminal cursor"}</h4></div>
        <SettingsRowControl
          label={zh ? "光标形状" : "Cursor shape"}
          control={
            <SettingsSegmented
              ariaLabel={zh ? "光标形状" : "Cursor shape"}
              value={value.terminalCursorStyle}
              onChange={(terminalCursorStyle) => onChange({ ...value, terminalCursorStyle })}
              options={[
                { value: "bar", label: zh ? "竖线" : "Bar" },
                { value: "block", label: zh ? "方块" : "Block" },
                { value: "underline", label: zh ? "下划线" : "Underline" },
              ]}
            />
          }
        />
        <SettingsSwitchRowControl
          label={zh ? "光标闪烁" : "Blinking cursor"}
          checked={value.terminalCursorBlink}
          onChange={(terminalCursorBlink) => onChange({ ...value, terminalCursorBlink })}
        />
        <SettingsNumberStepper
          label={zh ? "光标不透明度" : "Cursor opacity"}
          value={value.terminalCursorOpacity}
          min={terminalPreferenceRanges.terminalCursorOpacity[0]}
          max={terminalPreferenceRanges.terminalCursorOpacity[1]}
          step={terminalPreferenceRanges.terminalCursorOpacity[2]}
          suffix="0-1"
          onChange={(terminalCursorOpacity) => onChange({ ...value, terminalCursorOpacity })}
        />

        <div className="orca-settings-subhead"><h4>{zh ? "终端窗格与窗口" : "Terminal panes & window"}</h4></div>
        <SettingsNumberStepper
          label={zh ? "非活动窗格变暗" : "Inactive pane dimming"}
          value={value.terminalInactivePaneDim}
          min={terminalPreferenceRanges.terminalInactivePaneDim[0]}
          max={terminalPreferenceRanges.terminalInactivePaneDim[1]}
          step={terminalPreferenceRanges.terminalInactivePaneDim[2]}
          suffix="0-0.8"
          onChange={(terminalInactivePaneDim) => onChange({ ...value, terminalInactivePaneDim })}
        />
        <SettingsNumberStepper
          label={zh ? "分隔线粗细" : "Divider thickness"}
          value={value.terminalDividerThickness}
          min={terminalPreferenceRanges.terminalDividerThickness[0]}
          max={terminalPreferenceRanges.terminalDividerThickness[1]}
          step={terminalPreferenceRanges.terminalDividerThickness[2]}
          suffix="px"
          onChange={(terminalDividerThickness) => onChange({ ...value, terminalDividerThickness })}
        />
        <SettingsNumberStepper
          label={zh ? "背景不透明度" : "Background opacity"}
          value={value.terminalBackgroundOpacity}
          min={terminalPreferenceRanges.terminalBackgroundOpacity[0]}
          max={terminalPreferenceRanges.terminalBackgroundOpacity[1]}
          step={terminalPreferenceRanges.terminalBackgroundOpacity[2]}
          suffix="0.2-1"
          onChange={(terminalBackgroundOpacity) => onChange({ ...value, terminalBackgroundOpacity })}
        />
        <SettingsNumberStepper
          label={zh ? "水平内边距" : "Horizontal padding"}
          value={value.terminalPaddingX}
          min={terminalPreferenceRanges.terminalPaddingX[0]}
          max={terminalPreferenceRanges.terminalPaddingX[1]}
          step={1}
          suffix="px"
          onChange={(terminalPaddingX) => onChange({ ...value, terminalPaddingX, terminalPadding: terminalPaddingX })}
        />
        <SettingsNumberStepper
          label={zh ? "垂直内边距" : "Vertical padding"}
          value={value.terminalPaddingY}
          min={terminalPreferenceRanges.terminalPaddingY[0]}
          max={terminalPreferenceRanges.terminalPaddingY[1]}
          step={1}
          suffix="px"
          onChange={(terminalPaddingY) => onChange({ ...value, terminalPaddingY })}
        />
        <SettingsSwitchRowControl
          label={zh ? "输入时隐藏鼠标" : "Hide mouse while typing"}
          description={zh ? "在终端键入时隐藏鼠标指针，移动鼠标后重新显示。" : "Hide the mouse cursor when typing in the terminal."}
          checked={value.terminalMouseHideWhileTyping}
          onChange={(terminalMouseHideWhileTyping) => onChange({ ...value, terminalMouseHideWhileTyping })}
        />

        <div className="orca-settings-subhead">
          <h4>{zh ? `单色覆写（${themeSlot === "light" ? "浅色" : "深色"}）` : `Color overrides (${themeSlot})`}</h4>
          {slotOverrides ? (
            <button
              type="button"
              className="settings-button settings-button--small settings-button--ghost"
              onClick={() => onChange({
                ...value,
                ...(themeSlot === "light" ? { terminalColorOverridesLight: undefined } : { terminalColorOverrides: undefined }),
              })}
            >
              {zh ? "重置覆写" : "Reset overrides"}
            </button>
          ) : null}
        </div>
        <div className="orca-settings-block">
          <div className="appearance-color-grid">
            {COLOR_OVERRIDE_FIELDS.map((field) => {
              const currentColor = slotOverrides?.[field.key] ?? (resolvedPreview[field.key] as string | undefined) ?? "#111113";
              return (
                <label key={field.key} className="appearance-color-field">
                  <span>{zh ? field.labelZh : field.labelEn}</span>
                  <input
                    type="color"
                    aria-label={zh ? field.labelZh : field.labelEn}
                    value={/^#[0-9a-f]{6}$/iu.test(currentColor) ? currentColor : "#111113"}
                    onChange={(event) => updateColorOverride(field.key, event.currentTarget.value)}
                  />
                </label>
              );
            })}
          </div>
        </div>
      </SettingsDisclosure>
    </SettingsGroupCard>
  );
}
