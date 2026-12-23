// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// From src/renderer/src/components/settings/terminal/TerminalPane.tsx and TerminalRenderingSection.tsx.
import { useContext, useEffect, useRef, useState } from "react";
import { terminalSettingsChannels, type TerminalDaemonDiagnostic } from "../../../shared/settings/terminal-channels";
import type { DisplaySettings } from "../display-settings";
import {
  LIGHT_BG_MIN_CONTRAST,
  MAX_TERMINAL_CONTRAST_RATIO,
  MIN_TERMINAL_CONTRAST_RATIO,
  normalizeTerminalMinimumContrastRatio,
} from "../terminal/terminal-contrast";
import type { DisplayPageProps } from "./display-page-props";
import {
  SettingsDisclosure,
  SettingsGroupCard,
  SettingsNumberStepper,
  SettingsRowControl,
  SettingsSegmented,
  SettingsSwitchRowControl,
} from "./orca-settings-controls";
import { AgentHibernationSection } from "./AgentHibernationSection";
import { EngineRolloutSection } from "./terminal-settings/EngineRolloutSection";
import { TerminalAdvancedSection, TerminalInteractionSection } from "./terminal-settings/TerminalPreferenceControls";
import { TerminalSessionsSection, TerminalSettingsContext } from "./terminal-settings/TerminalSessionsSection";
import "./terminal-settings/terminal-settings.css";

type ContrastMode = "auto" | "off" | "custom";

function syncShellConfig(defaultShell: string, defaultShellArgs?: string[]): void {
  void window.moshi?.invoke(terminalSettingsChannels.shellConfigSet, {
    defaultShell,
    ...(defaultShellArgs !== undefined ? { defaultShellArgs } : {}),
  }).catch(() => undefined);
}

export function TerminalPage(props: DisplayPageProps & { skinName?: string; onOpenSkinStudio?(): void }): React.JSX.Element {
  const { language, value, onChange } = props;
  const zh = language === "zh-CN";
  const terminalSettings = useContext(TerminalSettingsContext);

  const [systemShell, setSystemShell] = useState("/bin/zsh");
  const [shellValidationError, setShellValidationError] = useState<string | null>(null);
  const [daemonDiagnostics, setDaemonDiagnostics] = useState<TerminalDaemonDiagnostic[] | null>([]);
  useEffect(() => {
    let active = true;
    void window.moshi?.invoke<{ shell?: string }>(terminalSettingsChannels.systemShell).then((res) => {
      if (active && typeof res?.shell === "string" && res.shell.trim()) setSystemShell(res.shell.trim());
    }).catch(() => undefined);
    return () => { active = false; };
  }, []);

  const configuredShell = value.terminalDefaultShell.trim();
  const shellMode: "system" | "custom" = configuredShell ? "custom" : "system";
  const shellArgsMode: "default" | "custom" = value.terminalDefaultShellArgs === undefined ? "default" : "custom";
  const [customShellArgsDraft, setCustomShellArgsDraft] = useState<string[]>((value.terminalDefaultShellArgs ?? []).slice());
  useEffect(() => {
    if (value.terminalDefaultShellArgs !== undefined) setCustomShellArgsDraft(value.terminalDefaultShellArgs);
  }, [value.terminalDefaultShellArgs]);

  const validateShell = async (candidate: string): Promise<void> => {
    const trimmed = candidate.trim();
    const isAbsolute = trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(trimmed);
    if (!isAbsolute || !window.moshi?.invoke) {
      setShellValidationError(null);
      return;
    }
    const exists = await window.moshi.invoke<boolean>(terminalSettingsChannels.shellPathExists, { path: trimmed }).catch(() => true);
    setShellValidationError(
      exists
        ? null
        : zh
          ? `未找到 shell：${trimmed}。请切换到系统 shell 或选择此主机上的可执行文件。`
          : `Shell not found: ${trimmed}. Switch to System shell or choose an executable on this host.`,
    );
  };

  // Color contrast state (Orca's TerminalContrastSetting)
  const contrastValue = normalizeTerminalMinimumContrastRatio(value.terminalMinimumContrastRatio);
  const contrastMode: ContrastMode = contrastValue === undefined ? "auto" : contrastValue === 1 ? "off" : "custom";
  const lastCustomContrast = useRef(LIGHT_BG_MIN_CONTRAST);
  if (contrastMode === "custom" && contrastValue !== undefined) lastCustomContrast.current = contrastValue;

  const setContrastMode = (next: ContrastMode): void => {
    onChange({
      ...value,
      terminalMinimumContrastRatio: next === "auto" ? undefined : next === "off" ? 1 : lastCustomContrast.current,
    });
  };

  return (
    <div className="orca-settings-stack">
      <SettingsGroupCard
        title={zh ? "终端 shell" : "Terminal shell"}
        description={zh ? "选择 ELO 为新本地终端窗格打开的 shell" : "Choose what ELO opens for new local terminal panes."}
      >
        <div className="orca-settings-block">
          <SettingsSegmented
            ariaLabel={zh ? "终端 shell" : "Terminal shell"}
            value={shellMode}
            onChange={(mode) => {
              setShellValidationError(null);
              const nextShell = mode === "system" ? "" : (configuredShell || systemShell);
              const nextArgs = mode === "system" ? undefined : value.terminalDefaultShellArgs;
              onChange({ ...value, terminalDefaultShell: nextShell, terminalDefaultShellArgs: nextArgs });
              syncShellConfig(nextShell, nextArgs);
            }}
            options={[
              { value: "system", label: zh ? `系统 shell (${systemShell})` : `System shell (${systemShell})` },
              { value: "custom", label: zh ? "自定义 shell" : "Custom shell" },
            ]}
          />
          {shellMode === "custom" ? (
            <div className="terminal-shell-custom">
              <input
                type="text"
                className="mono"
                aria-label={zh ? "自定义 shell 可执行文件" : "Custom shell executable"}
                aria-invalid={shellValidationError !== null}
                placeholder="fish, nu, or /bin/zsh"
                value={value.terminalDefaultShell}
                onChange={(event) => {
                  const nextShell = event.currentTarget.value;
                  setShellValidationError(null);
                  onChange({ ...value, terminalDefaultShell: nextShell });
                  syncShellConfig(nextShell, value.terminalDefaultShellArgs);
                }}
                onBlur={() => void validateShell(value.terminalDefaultShell)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void validateShell(value.terminalDefaultShell);
                }}
              />
              <small className="settings-hint">
                {zh
                  ? "输入 PATH 中的 shell 名称或可执行文件路径。ELO 默认以登录 shell 启动它。"
                  : "Enter a shell name on PATH or an executable path. ELO starts it as a login shell by default."}
              </small>
              {shellValidationError ? <p className="orca-settings-error" role="alert">{shellValidationError}</p> : null}
              <SettingsDisclosure label={zh ? "高级" : "Advanced"} defaultOpen={shellArgsMode === "custom"}>
                <div className="orca-settings-block">
                  <SettingsRowControl
                    label={zh ? "Shell 参数" : "Shell arguments"}
                    description={shellArgsMode === "default"
                      ? (zh ? "使用 -l 作为登录 shell 启动。" : "Starts the shell as a login shell with -l.")
                      : (zh ? "每行输入一个参数。留空则不传任何参数。" : "Enter one argument per line. Leave empty to pass no arguments.")}
                    control={
                      <SettingsSegmented
                        ariaLabel={zh ? "Shell 参数模式" : "Shell argument mode"}
                        value={shellArgsMode}
                        onChange={(mode) => {
                          const nextArgs = mode === "default" ? undefined : customShellArgsDraft;
                          onChange({ ...value, terminalDefaultShellArgs: nextArgs });
                          syncShellConfig(value.terminalDefaultShell, nextArgs);
                        }}
                        options={[
                          { value: "default", label: zh ? "-l（默认）" : "-l (default)" },
                          { value: "custom", label: zh ? "自定义参数" : "Custom args" },
                        ]}
                      />
                    }
                  />
                  {shellArgsMode === "custom" ? (
                    <textarea
                      className="mono terminal-shell-args"
                      aria-label={zh ? "Shell 参数（每行一个）" : "Shell arguments, one per line"}
                      spellCheck={false}
                      rows={3}
                      placeholder={"--rcfile\n/path/to/rcfile"}
                      value={customShellArgsDraft.join("\n")}
                      onChange={(event) => {
                        const nextArgs = event.currentTarget.value.split("\n").filter((arg) => arg.length > 0);
                        setCustomShellArgsDraft(nextArgs);
                        onChange({ ...value, terminalDefaultShellArgs: nextArgs });
                        syncShellConfig(value.terminalDefaultShell, nextArgs);
                      }}
                    />
                  ) : null}
                </div>
              </SettingsDisclosure>
            </div>
          ) : null}
        </div>
      </SettingsGroupCard>

      <SettingsGroupCard
        title={zh ? "渲染" : "Rendering"}
        description={zh ? "实时窗格和新窗格的终端渲染器行为" : "Terminal renderer behavior for live panes and new panes."}
      >
        <SettingsRowControl
          label={zh ? "GPU 加速" : "GPU acceleration"}
          description={value.terminalGpu === "off"
            ? (zh ? "已禁用 WebGL；使用 DOM 渲染器以获得最佳兼容性。" : "WebGL disabled; DOM renderer for max compatibility.")
            : value.terminalGpu === "on"
              ? (zh ? "始终为终端窗格优先尝试 WebGL 渲染。" : "WebGL is always attempted for terminal panes.")
              : (zh ? "自动模式会尝试使用 WebGL，并针对不受支持或有风险的渲染器使用 DOM 回退" : "Auto tries WebGL, with DOM fallback for unsupported or risky renderers.")}
          control={
            <SettingsSegmented
              ariaLabel={zh ? "GPU 加速" : "GPU acceleration"}
              value={value.terminalGpu}
              onChange={(option) => onChange({ ...value, terminalGpu: option as DisplaySettings["terminalGpu"] })}
              options={[
                { value: "auto", label: zh ? "自动" : "Auto" },
                { value: "on", label: zh ? "开" : "On" },
                { value: "off", label: zh ? "关" : "Off" },
              ]}
            />
          }
        />

        <SettingsRowControl
          label={zh ? "色彩对比" : "Color contrast"}
          description={contrastMode === "auto"
            ? (zh ? "兼顾可读性与终端主题，推荐使用" : "Balances readability with your terminal theme. Recommended.")
            : contrastMode === "off"
              ? (zh ? "保留终端程序原始颜色，包括暗淡文字与 Powerline 分隔符。" : "Keeps program colors unchanged, including dim text and Powerline separators.")
              : (zh ? "自定义前景文字与背景的最小对比度目标。" : "Choose how much to increase contrast between text and its background.")}
          control={
            <SettingsSegmented
              ariaLabel={zh ? "色彩对比" : "Color contrast"}
              value={contrastMode}
              onChange={setContrastMode}
              options={[
                { value: "auto", label: zh ? "自动" : "Automatic" },
                { value: "off", label: zh ? "关闭" : "Off" },
                { value: "custom", label: zh ? "自定义" : "Custom" },
              ]}
            />
          }
        />
        {contrastMode === "custom" ? (
          <div className="orca-contrast-panel">
            <SettingsNumberStepper
              label={zh ? "对比度目标" : "Contrast target"}
              description={zh ? "更高的值会尽量提高文字对比度，背景色保持不变。" : "Higher values increase contrast where possible. Background colors stay unchanged."}
              value={contrastValue ?? LIGHT_BG_MIN_CONTRAST}
              min={MIN_TERMINAL_CONTRAST_RATIO + 0.1}
              max={MAX_TERMINAL_CONTRAST_RATIO}
              step={0.1}
              suffix=":1"
              onChange={(ratio) => onChange({ ...value, terminalMinimumContrastRatio: ratio })}
            />
            <div className="orca-contrast-slider-row">
              <input
                type="range"
                aria-label={zh ? "对比度目标滑块" : "Contrast target slider"}
                min={MIN_TERMINAL_CONTRAST_RATIO + 0.1}
                max={MAX_TERMINAL_CONTRAST_RATIO}
                step={0.1}
                value={contrastValue ?? LIGHT_BG_MIN_CONTRAST}
                onChange={(event) => onChange({ ...value, terminalMinimumContrastRatio: Number(event.currentTarget.value) })}
              />
              <div className="orca-contrast-slider-labels">
                <span>{zh ? "柔和" : "Subtle"}</span>
                <span>{zh ? "强烈" : "Strong"}</span>
              </div>
            </div>
          </div>
        ) : null}

        <SettingsSwitchRowControl
          label={zh ? "内嵌图像" : "Inline images"}
          description={zh ? "使用 SIXEL、iTerm2 (IIP) 和 Kitty 图形协议直接在终端中显示图片" : "Display images directly in the terminal using SIXEL, iTerm2 (IIP), and Kitty graphics protocols."}
          checked={value.terminalInlineImages}
          onChange={(checked) => onChange({ ...value, terminalInlineImages: checked })}
        />

        <SettingsSwitchRowControl
          label={zh ? "粘贴和拖放的图片预览" : "Pasted and dropped image previews"}
          description={zh ? "粘贴或拖放本地图片后，在窗格标题栏中显示最近的图片" : "Show recent local images in the pane header after you paste or drop them."}
          checked={value.terminalDroppedImagesPreview}
          onChange={(checked) => onChange({ ...value, terminalDroppedImagesPreview: checked })}
        />
      </SettingsGroupCard>

      <TerminalInteractionSection {...props} />
      <TerminalSessionsSection language={language} onDiagnosticsChange={setDaemonDiagnostics} />
      <AgentHibernationSection language={language} />
      <EngineRolloutSection language={language} diagnostics={daemonDiagnostics} invoke={terminalSettings?.invoke} />
      <TerminalAdvancedSection {...props} />
    </div>
  );
}
