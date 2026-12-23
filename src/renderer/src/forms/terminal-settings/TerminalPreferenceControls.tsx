// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// From src/renderer/src/components/settings/terminal/TerminalInteractionSection.tsx and TerminalAdvancedSection.tsx.
import { useEffect, useState } from "react";
import { terminalSettingsChannels } from "../../../../shared/settings/terminal-channels";
import { TERMINAL_DEFAULT_WORD_SEPARATOR } from "../../terminal/terminal-contrast";
import { defaultTerminalPreferences, terminalPreferenceRanges } from "../../terminal/terminal-preferences";
import type { DisplayPageProps } from "../display-page-props";
import {
  SettingsGroupCard,
  SettingsNumberStepper,
  SettingsRowControl,
  SettingsSegmented,
  SettingsSliderCard,
  SettingsSwitchRowControl,
} from "../orca-settings-controls";

const numbers = {
  terminalFontWeight: ["字重", "Font weight"],
  terminalFontWeightBold: ["粗体字重", "Bold font weight"],
  terminalLineHeight: ["终端行高", "Terminal line height"],
  terminalCursorOpacity: ["光标不透明度", "Cursor opacity"],
  terminalPadding: ["终端内边距", "Terminal padding"],
  terminalInactivePaneDim: ["非活动窗格变暗", "Inactive pane dimming"],
  terminalDividerThickness: ["分隔线粗细", "Divider thickness"],
  terminalScrollSensitivity: ["普通滚动速度", "Normal scroll speed"],
  terminalFastScrollSensitivity: ["快速滚动速度", "Fast scroll speed"],
  terminalTuiScrollSensitivity: ["TUI 滚动速度", "TUI scroll speed"],
  terminalScrollback: ["自定义回滚行数", "Custom scrollback"],
} as const;

const SCROLLBACK_PRESETS = [2_000, 5_000, 10_000, 25_000, 50_000] as const;

function formatPresetRows(rows: number): string {
  return rows % 1_000 === 0 ? `${rows / 1_000}k` : String(rows);
}

function NumberControl({ setting, ...props }: DisplayPageProps & { setting: keyof typeof numbers }): React.JSX.Element {
  const { language, value, onChange } = props;
  const label = numbers[setting][language === "zh-CN" ? 0 : 1];
  const [min, max, step] = terminalPreferenceRanges[setting];
  return (
    <SettingsNumberStepper
      label={label}
      value={value[setting]}
      min={min}
      max={max}
      step={step}
      onChange={(next) => onChange({ ...value, [setting]: next })}
    />
  );
}

export function TerminalInteractionSection(props: DisplayPageProps): React.JSX.Element {
  const { language, value, onChange } = props;
  const zh = language === "zh-CN";
  return (
    <SettingsGroupCard
      title={zh ? "终端交互" : "Terminal interaction"}
      description={zh ? "终端窗格的滚动、鼠标和剪贴板行为。" : "Scrolling, mouse, and clipboard behavior for terminal panes."}
    >
      <div className="orca-settings-block">
        <div className="orca-settings-group__head">
          <div>
            <strong style={{ fontSize: 13, fontWeight: 550 }}>{zh ? "滚动速度" : "Scroll speed"}</strong>
            <p className="orca-settings-group__desc">
              {zh
                ? "调整滚轮输入在回滚和支持鼠标的终端应用中的手感"
                : "Adjust how wheel input feels in scrollback and in mouse-aware terminal apps."}
            </p>
          </div>
          <button
            type="button"
            className="settings-button settings-button--small"
            onClick={() => onChange({
              ...value,
              terminalScrollSensitivity: defaultTerminalPreferences.terminalScrollSensitivity,
              terminalFastScrollSensitivity: defaultTerminalPreferences.terminalFastScrollSensitivity,
              terminalTuiScrollSensitivity: defaultTerminalPreferences.terminalTuiScrollSensitivity,
            })}
          >
            {zh ? "↺ 重置" : "↺ Reset"}
          </button>
        </div>
        <div className="orca-slider-grid">
          <SettingsSliderCard
            label={zh ? "普通" : "Normal"}
            ariaLabel={zh ? "普通滚动速度" : "Normal scroll speed"}
            description={zh ? "回滚滚轮倍数" : "Scrollback wheel multiplier."}
            value={value.terminalScrollSensitivity}
            min={terminalPreferenceRanges.terminalScrollSensitivity[0]}
            max={terminalPreferenceRanges.terminalScrollSensitivity[1]}
            step={terminalPreferenceRanges.terminalScrollSensitivity[2]}
            suffix="x"
            onChange={(next) => onChange({ ...value, terminalScrollSensitivity: next })}
          />
          <SettingsSliderCard
            label={zh ? "快速" : "Fast"}
            ariaLabel={zh ? "快速滚动速度" : "Fast scroll speed"}
            description={zh ? "按住修饰键滚动时的额外倍数" : "Extra multiplier while scrolling with a modifier key."}
            value={value.terminalFastScrollSensitivity}
            min={terminalPreferenceRanges.terminalFastScrollSensitivity[0]}
            max={terminalPreferenceRanges.terminalFastScrollSensitivity[1]}
            step={terminalPreferenceRanges.terminalFastScrollSensitivity[2]}
            suffix="x"
            onChange={(next) => onChange({ ...value, terminalFastScrollSensitivity: next })}
          />
          <SettingsSliderCard
            label="TUI"
            ariaLabel={zh ? "TUI 滚动速度" : "TUI scroll speed"}
            description={zh ? "面向全屏终端应用的离散滚轮报告" : "Discrete wheel reports for full-screen terminal apps."}
            value={value.terminalTuiScrollSensitivity}
            min={terminalPreferenceRanges.terminalTuiScrollSensitivity[0]}
            max={terminalPreferenceRanges.terminalTuiScrollSensitivity[1]}
            step={terminalPreferenceRanges.terminalTuiScrollSensitivity[2]}
            suffix="x"
            onChange={(next) => onChange({ ...value, terminalTuiScrollSensitivity: next })}
          />
        </div>
      </div>

      <SettingsSwitchRowControl
        label={zh ? "输入时滚动到底部" : "Scroll to bottom on input"}
        description={zh ? "向上滚动时键入或粘贴会跳至最新输出。关闭此项可保持当前位置。" : "Typing or pasting while scrolled up jumps to the latest output. Turn off to keep your place."}
        checked={value.terminalScrollOnInput}
        onChange={(checked) => onChange({ ...value, terminalScrollOnInput: checked })}
      />

      <SettingsSwitchRowControl
        label={zh ? "右键单击粘贴" : "Right-click to paste"}
        description={zh ? "右键点击粘贴剪贴板内容，按住 Control 键点击打开上下文菜单" : "Right-click pastes the clipboard. Control-click opens the context menu."}
        checked={value.terminalRightClickPaste}
        onChange={(checked) => onChange({ ...value, terminalRightClickPaste: checked })}
      />

      <SettingsSwitchRowControl
        label={zh ? "焦点跟随鼠标" : "Focus follows mouse"}
        description={zh ? "将鼠标悬停在终端窗格上即可将其激活，无需单击" : "Hovering a terminal pane activates it without needing to click."}
        checked={value.terminalFocusFollowsMouse}
        onChange={(checked) => onChange({ ...value, terminalFocusFollowsMouse: checked })}
      />

      <SettingsSwitchRowControl
        label={zh ? "选中即复制" : "Copy on select"}
        description={zh ? "自动将你在终端中选中的文字复制到剪贴板。" : "Automatically copy text you select in a terminal to the clipboard."}
        checked={value.terminalCopyOnSelect}
        onChange={(checked) => onChange({ ...value, terminalCopyOnSelect: checked })}
      />

      <SettingsSwitchRowControl
        label={zh ? "复制时去掉行首空白" : "Trim gutter on copy"}
        description={zh ? "去掉 Agent 输出左侧的公共缩进，使复制的文字不带多余前导空格。" : "Drop the shared left gutter agent output is painted behind when copying."}
        checked={value.terminalTrimGutter}
        onChange={(checked) => onChange({ ...value, terminalTrimGutter: checked })}
      />

      <SettingsSwitchRowControl
        label={zh ? "允许 TUI 写入剪贴板 (OSC 52)" : "Allow TUI clipboard writes (OSC 52)"}
        description={zh ? "允许终端内程序（tmux、Neovim、fzf、SSH 等）向系统剪贴板写入内容（仅写入，不允许读取）。" : "Let programs in the terminal (tmux, Neovim, fzf, SSH) write to your system clipboard (write-only)."}
        checked={value.terminalAllowOsc52Clipboard}
        onChange={(checked) => onChange({ ...value, terminalAllowOsc52Clipboard: checked })}
      />
    </SettingsGroupCard>
  );
}

export function TerminalAdvancedSection(props: DisplayPageProps): React.JSX.Element {
  const { language, value, onChange } = props;
  const zh = language === "zh-CN";
  const isPreset = (SCROLLBACK_PRESETS as readonly number[]).includes(value.terminalScrollback);
  const [customScrollback, setCustomScrollback] = useState(!isPreset);
  const [detectedOptionAlt, setDetectedOptionAlt] = useState<boolean | undefined>(undefined);
  const [wordSeparatorDraft, setWordSeparatorDraft] = useState(value.terminalWordSeparator ?? TERMINAL_DEFAULT_WORD_SEPARATOR);

  useEffect(() => {
    const next = value.terminalWordSeparator ?? TERMINAL_DEFAULT_WORD_SEPARATOR;
    if (next !== (wordSeparatorDraft && wordSeparatorDraft !== TERMINAL_DEFAULT_WORD_SEPARATOR ? wordSeparatorDraft : TERMINAL_DEFAULT_WORD_SEPARATOR)) {
      setWordSeparatorDraft(next);
    }
  }, [value.terminalWordSeparator]);

  useEffect(() => {
    if (value.terminalMacOptionAsAlt !== "auto") return;
    let active = true;
    void window.moshi?.invoke<boolean>(terminalSettingsChannels.optionAuto).then((allowed) => {
      if (active) setDetectedOptionAlt(allowed === true);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [value.terminalMacOptionAsAlt]);

  const scrollbackSegmentValue = customScrollback ? "custom" : isPreset ? String(value.terminalScrollback) : "custom";
  const commitWordSeparator = (draft: string): void => {
    setWordSeparatorDraft(draft);
    onChange({
      ...value,
      terminalWordSeparator: draft && draft !== TERMINAL_DEFAULT_WORD_SEPARATOR ? draft : undefined,
    });
  };

  return (
    <SettingsGroupCard
      title={zh ? "高级" : "Advanced"}
      description={zh ? "回滚缓冲、词边界和平台键盘行为。" : "Scrollback, word boundaries, and platform-specific terminal behaviors."}
    >
      <SettingsRowControl
        alignTop={customScrollback}
        label={zh ? "回滚行数" : "Scrollback rows"}
        description={zh
          ? "只设置终端视图的历史；tmux 历史行数需要单独设置。自定义范围：1,000–50,000。"
          : "Sets terminal view history; tmux history is separate. Custom range: 1,000–50,000."}
        control={
          <div className="terminal-scrollback-control">
            <SettingsSegmented
              ariaLabel={zh ? "回滚行数" : "Scrollback rows"}
              value={scrollbackSegmentValue}
              onChange={(selected) => {
                if (selected === "custom") {
                  setCustomScrollback(true);
                  return;
                }
                setCustomScrollback(false);
                onChange({ ...value, terminalScrollback: Number(selected) });
              }}
              options={[
                ...SCROLLBACK_PRESETS.map((preset) => ({ value: String(preset), label: formatPresetRows(preset) })),
                { value: "custom", label: zh ? "自定义" : "Custom" },
              ]}
            />
            {customScrollback ? (
              <div className="orca-inline-controls">
                <input
                  type="number"
                  aria-label={zh ? "自定义回滚行数" : "Custom scrollback"}
                  min={terminalPreferenceRanges.terminalScrollback[0]}
                  max={terminalPreferenceRanges.terminalScrollback[1]}
                  step={100}
                  style={{ width: 96 }}
                  value={value.terminalScrollback}
                  onChange={(event) => {
                    const next = event.currentTarget.valueAsNumber;
                    if (Number.isFinite(next) && next >= 1_000 && next <= 50_000) {
                      onChange({ ...value, terminalScrollback: Math.round(next) });
                    }
                  }}
                />
                <span className="orca-stepper__suffix">{zh ? "行" : "rows"}</span>
              </div>
            ) : null}
          </div>
        }
      />

      <SettingsRowControl
        alignTop
        label={zh ? "词分隔符" : "Word separators"}
        description={zh ? "双击选词时作为边界的字符（包含空格）。" : "Characters treated as word boundaries for double-click selection, including space."}
        control={
          <div className="terminal-word-separator-control">
            <div className="orca-inline-controls">
              <input
                type="text"
                className="mono"
                aria-label={zh ? "词分隔符" : "Word separators"}
                spellCheck={false}
                style={{ width: 180 }}
                value={wordSeparatorDraft}
                onChange={(event) => commitWordSeparator(event.currentTarget.value)}
              />
              {wordSeparatorDraft !== TERMINAL_DEFAULT_WORD_SEPARATOR ? (
                <button
                  type="button"
                  className="settings-button settings-button--small settings-button--ghost"
                  onClick={() => commitWordSeparator(TERMINAL_DEFAULT_WORD_SEPARATOR)}
                >
                  {zh ? "重置" : "Reset"}
                </button>
              ) : null}
            </div>
            {wordSeparatorDraft && !wordSeparatorDraft.includes(" ") ? (
              <p className="orca-settings-warn">
                {zh ? "未包含空格 — 双击将会跨空格选中整段文字。" : "No space included — double-click will select across spaces."}
              </p>
            ) : null}
          </div>
        }
      />

      <SettingsRowControl
        alignTop
        label={zh ? "macOS Option 当 Alt" : "Option as Alt"}
        description={value.terminalMacOptionAsAlt === "auto"
          ? (zh
            ? `自动：${detectedOptionAlt ? "检测到 ABC / 美式布局（发送 Alt/Esc）" : "非美式或未知布局（保留特殊字符输入）"}。`
            : `Auto: ${detectedOptionAlt ? "detected ABC / U.S. (sends Alt/Esc)" : "non-U.S. or unknown layout (composes characters)"}.`)
          : value.terminalMacOptionAsAlt === "both"
            ? (zh ? "左右 Option 键均发送 Alt/Esc 序列。" : "Both Option keys send Alt/Esc sequences.")
            : value.terminalMacOptionAsAlt === "off"
              ? (zh ? "Option 键保留用于输入特殊字符与重音符号。" : "Option composes special characters for your keyboard layout.")
              : (zh
                ? `仅${value.terminalMacOptionAsAlt === "left" ? "左侧" : "右侧"} Option 发送 Alt/Esc，另一侧保留特殊字符输入。`
                : `The ${value.terminalMacOptionAsAlt} Option key sends Alt/Esc; the other composes special characters.`)}
        control={
          <SettingsSegmented
            ariaLabel={zh ? "macOS Option 当 Alt" : "macOS Option as Alt"}
            value={value.terminalMacOptionAsAlt}
            onChange={(mode) => onChange({ ...value, terminalMacOptionAsAlt: mode })}
            options={[
              { value: "auto", label: zh ? "自动" : "Auto" },
              { value: "both", label: zh ? "两侧" : "Both" },
              { value: "left", label: zh ? "左侧" : "Left" },
              { value: "right", label: zh ? "右侧" : "Right" },
              { value: "off", label: zh ? "关闭" : "Off" },
            ]}
          />
        }
      />

      <SettingsSwitchRowControl
        label={zh ? "JIS 日文 ¥ 键转反斜杠 (\\)" : "JIS Yen (¥) to Backslash (\\)"}
        description={zh ? "按下 JIS 键盘上的 ¥ 键时，向终端发送反斜杠 (\\)。" : "Pressing the JIS Yen (¥) key sends a backslash (\\) instead."}
        checked={value.terminalJisYenToBackslash}
        onChange={(checked) => onChange({ ...value, terminalJisYenToBackslash: checked })}
      />
    </SettingsGroupCard>
  );
}
