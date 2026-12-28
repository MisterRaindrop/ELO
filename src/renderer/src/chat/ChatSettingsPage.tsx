// 设置 › 聊天界面, after Orca's Chat UI page (https://github.com/stablyai/orca,
// src/renderer/src/components/settings/chat/ChatSettingsSection.tsx, AppearanceChatSection.tsx,
// ChatTurnActivitySetting.tsx, ChatBehaviorSetting.tsx).
// Default open mode (Chat vs CLI) and per-agent overrides now live in 设置 › AI 能力 › Agent Client;
// this page owns all Chat UI appearance, turn activity, behavior, and naming settings.
// Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
import { useEffect, useState } from "react";
import { terminalAgent } from "../../../shared/agent-catalog";
import type { Language } from "../../../shared/contracts";
import { appearanceChannels } from "../../../shared/settings/appearance-channels";
import {
  SettingsFontAutocomplete,
  SettingsGroupCard,
  SettingsNumberStepper,
  SettingsRowControl,
  SettingsSegmented,
  SettingsSwitchRowControl,
} from "../forms/orca-settings-controls";
import { SnapShotSettingsSection } from "../forms/SnapShotSettingsSection";
import type { SnapShotInvoke } from "./SnapShotCaptureChip";
import {
  chatAgents,
  chatCodeFontSizeRange,
  chatContrastRange,
  chatFontSizeRange,
  chatIdleStopChoices,
  chatIdleStopRange,
  defaultChatSettings,
  chatSettings,
  setChatSettings,
  useChatSettings,
  type ChatAgent,
  type ChatSettings,
  type ChatSurface,
  type ChatWidthMode,
} from "./chat-settings";
import "./chat-view.css";

const copy = {
  "zh-CN": {
    movedTitle: "默认打开方式已移至「AI 能力 › Agent Client」",
    movedHint: "在「AI 能力 › Agent Client」里统一设置全局默认打开方式（聊天或终端）以及各个智能体的独立打开模式。",
    currentMode: (enabled: boolean) => `当前默认：${enabled ? "聊天界面" : "终端 CLI"}`,
    perAgentSummary: (names: string, surface: ChatSurface) => `${names} 单独设为${surface === "chat" ? "聊天" : "CLI"}`,
    openAgents: "前往 Agent Client 设置",
    appearance: "外观",
    matchTerminal: "匹配终端外观",
    matchTerminalHint: "聊天用终端的字体、字号和颜色（设置 › 外观），以后改终端主题也会跟着变。",
    contrast: "对比度",
    contrastHint: "聊天文字相对背景的明暗。100 是窗口本身的颜色。",
    contrastByTerminal: "匹配终端外观时由终端主题决定。",
    softer: "柔和",
    sharper: "清晰",
    chatFont: "聊天字体",
    chatFontHint: "留空使用界面默认字体。",
    textSize: "正文字号",
    codeTextSize: "代码字号",
    width: "对话宽度",
    widthHint: "居中的对话内容和输入框共用此最大宽度。",
    compact: "紧凑",
    standard: "标准",
    wide: "宽",
    full: "全宽",
    resetAppearance: "重置外观",
    resetAppearanceHint: "将聊天的字体、字号、宽度和对比度恢复默认值。",
    reset: "重置",
    turnActivity: "回合活动",
    turnActivityHint: "在助手回复下方显示本轮操作摘要。",
    turnDiffs: "代码变更摘要",
    turnDiffsHint: "在回复下显示工具确认修改的文件和累计增删行数，点开可审阅当时的补丁。",
    openedPrs: "已打开的 Pull Request",
    openedPrsHint: "在回合中创建了 PR 时显示对应卡片。",
    ciResults: "CI 检查结果",
    ciResultsHint: "在聊天中内联展示 CI 检查结果行。",
    inlineVisuals: "内联视觉内容",
    inlineVisualsHint: "允许 Agent 在聊天回复中直接绘制图表与内联视觉卡片。",
    behavior: "行为",
    queueFollowUps: "工作时排队发送后续消息",
    queueFollowUpsHint: "Agent 正在回复时继续输入的消息会按顺序排队发送。",
    scrollOnSend: "发送时自动滚动到底部",
    scrollOnSendHint: "发出新消息时自动滚动到最新对话位置。",
    markNewMessages: "标记新消息",
    markNewMessagesHint: "在未读的新回复前显示分隔标记。",
    linkPreviews: "链接预览",
    linkPreviewsHint: "悬停网页链接时展示摘要预览。",
    spellcheck: "输入框拼写检查",
    spellcheckHint: "在聊天输入框中启用系统拼写检查和文本替换。",
    promptSuggestions: "提示词建议",
    promptSuggestionsHint: "在回复结束后展示下一步快捷操作建议。",
    idleStop: "空闲自动停止",
    idleStopHint: "无新消息超过指定时长后自动停止闲置的聊天进程以节省内存（0 表示从不，支持任意自定义分钟数）。",
    idleNever: "从不",
    idleCustom: "自定义",
    idleMinutesUnit: "分钟",
    idleCustomAria: "自定义空闲自动停止分钟数",
    shellEnv: "继承登录 Shell 环境变量",
    shellEnvHint: "启动结构化聊天 Agent 时继承本机登录 Shell 的完整环境变量（PATH、代理等）。",
    chatNames: "对话名称",
    autoName: "自动命名对话",
    autoNameHint: "首轮回复完成后，向当前对话模型发送首轮摘录以自动生成简洁标题。",
  },
  en: {
    movedTitle: "Default open mode moved to AI › Agent Client",
    movedHint: "Choose whether agents open as Chat or Terminal CLI globally, or override individual agents, in AI capabilities › Agent Client.",
    currentMode: (enabled: boolean) => `Current default: ${enabled ? "Chat UI" : "Terminal CLI"}`,
    perAgentSummary: (names: string, surface: ChatSurface) => `${names} set to ${surface === "chat" ? "Chat" : "CLI"}`,
    openAgents: "Open Agent Client settings",
    appearance: "Appearance",
    matchTerminal: "Match terminal interface",
    matchTerminalHint: "The chat uses the terminal's font, size, and colors (Settings › Appearance).",
    contrast: "Contrast",
    contrastHint: "How bright chat text is against the background. 100 is the window's own colors.",
    contrastByTerminal: "Set by the terminal theme while matching the terminal.",
    softer: "Softer",
    sharper: "Sharper",
    chatFont: "Chat font",
    chatFontHint: "Leave empty to use the default IDE font.",
    textSize: "Text size",
    codeTextSize: "Code text size",
    width: "Chat width",
    widthHint: "The centered conversation and composer share this maximum width.",
    compact: "Compact",
    standard: "Standard",
    wide: "Wide",
    full: "Full",
    resetAppearance: "Reset appearance",
    resetAppearanceHint: "Restore chat font, sizes, width, and contrast to defaults.",
    reset: "Reset",
    turnActivity: "Turn activity",
    turnActivityHint: "Summaries shown under assistant replies.",
    turnDiffs: "Turn diff summary",
    turnDiffsHint: "Show files and cumulative edit counts confirmed by tools. Expand a reply’s diff to review the recorded patch.",
    openedPrs: "Opened pull requests",
    openedPrsHint: "Show a card under turns that opened a pull request.",
    ciResults: "CI result lines",
    ciResultsHint: "Show CI check result lines inline in chat.",
    inlineVisuals: "Inline visuals",
    inlineVisualsHint: "Allow agents to render diagrams and inline visual cards in chat.",
    behavior: "Behavior",
    queueFollowUps: "Queue follow-up messages",
    queueFollowUpsHint: "Queue messages you send while the agent is still working.",
    scrollOnSend: "Scroll to latest on send",
    scrollOnSendHint: "Jump to the bottom of the conversation when sending a message.",
    markNewMessages: "Mark new messages",
    markNewMessagesHint: "Show a divider before newly arrived messages.",
    linkPreviews: "Link previews",
    linkPreviewsHint: "Preview web links on hover.",
    spellcheck: "Composer spellcheck",
    spellcheckHint: "Enable system spellcheck and text replacement in the chat composer.",
    promptSuggestions: "Prompt suggestions",
    promptSuggestionsHint: "Show quick follow-up prompt suggestions after a turn.",
    idleStop: "Idle stop",
    idleStopHint: "Automatically stop idle chat processes after inactivity to save memory (0 disables; any custom minutes allowed).",
    idleNever: "Never",
    idleCustom: "Custom",
    idleMinutesUnit: "min",
    idleCustomAria: "Custom idle stop minutes",
    shellEnv: "Inherit login shell environment",
    shellEnvHint: "Pass full login shell environment variables (PATH, proxies) to chat agents.",
    chatNames: "Chat names",
    autoName: "Name chats automatically",
    autoNameHint: "After the first reply, sends a short excerpt of the first turn to the chat's model to generate a concise title.",
  },
} as const;

function agentDisplayName(agent: ChatAgent): string {
  return terminalAgent(agent).label;
}

function formatIdleStopChoice(minutes: number, language: Language, neverLabel: string): string {
  if (minutes === 0) return neverLabel;
  if (minutes >= 1_440 && minutes % 1_440 === 0) {
    const days = minutes / 1_440;
    return language === "zh-CN" ? `${days} 天（${minutes} 分钟）` : `${days}d (${minutes} min)`;
  }
  if (minutes >= 60 && minutes % 60 === 0) {
    const hours = minutes / 60;
    return language === "zh-CN" ? `${hours} 小时` : `${hours}h`;
  }
  return language === "zh-CN" ? `${minutes} 分钟` : `${minutes} min`;
}

function formatIdleDurationHint(minutes: number, language: Language): string | null {
  if (minutes < 60) return null;
  if (minutes >= 1_440) {
    const days = Math.round((minutes / 1_440) * 10) / 10;
    const prefix = minutes % 1_440 === 0 ? "=" : "≈";
    return language === "zh-CN" ? `${prefix} ${days} 天` : `${prefix} ${days}d`;
  }
  const hours = Math.round((minutes / 60) * 10) / 10;
  const prefix = minutes % 60 === 0 ? "=" : "≈";
  return language === "zh-CN" ? `${prefix} ${hours} 小时` : `${prefix} ${hours}h`;
}

export function ChatSettingsPage({
  language,
  onOpenAgents,
  invoke,
}: {
  language: Language;
  localHostId?: string;
  onOpenAgents?(): void;
  invoke?: SnapShotInvoke;
}): React.JSX.Element {
  const t = copy[language];
  const settings = useChatSettings();
  const update = (patch: Partial<ChatSettings>): void => setChatSettings({ ...chatSettings(), ...patch });
  const fallback: ChatSurface = settings.enabled ? "chat" : "cli";

  const [fontSuggestions, setFontSuggestions] = useState<string[]>(["Geist", "SF Pro Text", "Inter", "PingFang SC"]);
  const [idleDraft, setIdleDraft] = useState<string>(() => String(settings.idleStopMinutes));

  useEffect(() => {
    setIdleDraft(String(settings.idleStopMinutes));
  }, [settings.idleStopMinutes]);

  const isPresetIdle = (chatIdleStopChoices as readonly number[]).includes(settings.idleStopMinutes);
  const idleDurationHint = formatIdleDurationHint(settings.idleStopMinutes, language);
  const commitIdleDraft = (raw: string): void => {
    const trimmed = raw.trim();
    if (!trimmed) {
      update({ idleStopMinutes: 0 });
      setIdleDraft("0");
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      setIdleDraft(String(settings.idleStopMinutes));
      return;
    }
    const clamped = Math.min(chatIdleStopRange.max, Math.max(chatIdleStopRange.min, Math.round(parsed)));
    update({ idleStopMinutes: clamped });
    setIdleDraft(String(clamped));
  };

  useEffect(() => {
    let active = true;
    void window.moshi?.invoke<{ ui?: string[] }>(appearanceChannels.fontsList).then((res) => {
      if (active && Array.isArray(res?.ui) && res.ui.length) setFontSuggestions(res.ui);
    }).catch(() => undefined);
    return () => { active = false; };
  }, []);

  const overridden = chatAgents.filter((agent) => settings.agents[agent] !== undefined && settings.agents[agent] !== fallback);
  const overrideSurface = overridden.length > 0 ? settings.agents[overridden[0]!] : undefined;
  const separator = language === "zh-CN" ? "、" : ", ";
  const statusSummary = [
    t.currentMode(settings.enabled),
    overridden.length > 0 && overrideSurface
      ? t.perAgentSummary(overridden.map(agentDisplayName).join(separator), overrideSurface)
      : "",
  ].filter(Boolean).join(" · ");

  return (
    <div className="orca-settings-stack chat-settings">
      <div className="settings-box">
        <div className="settings-row chat-settings__launch">
          <span>
            <strong>{t.movedTitle}</strong>
            <small>{t.movedHint}</small>
            <small className="chat-settings__mode-status">{statusSummary}</small>
          </span>
          {onOpenAgents ? (
            <button type="button" className="settings-button" onClick={onOpenAgents}>
              {t.openAgents}
            </button>
          ) : null}
        </div>
      </div>

      <SettingsGroupCard title={t.appearance}>
        <SettingsSwitchRowControl
          label={t.matchTerminal}
          description={t.matchTerminalHint}
          checked={settings.matchTerminal}
          onChange={(matchTerminal) => update({ matchTerminal })}
        />
        <SettingsRowControl
          label={t.contrast}
          description={settings.matchTerminal ? t.contrastByTerminal : t.contrastHint}
          control={
            <span className="chat-settings__contrast">
              <small>{t.softer}</small>
              <input
                type="range"
                aria-label={t.contrast}
                min={chatContrastRange.min}
                max={chatContrastRange.max}
                step={chatContrastRange.step}
                value={settings.contrast}
                disabled={settings.matchTerminal}
                onChange={(event) => update({ contrast: Number(event.currentTarget.value) })}
              />
              <small>{t.sharper}</small>
              <output>{settings.contrast}</output>
            </span>
          }
        />
        <SettingsRowControl
          label={t.chatFont}
          description={settings.matchTerminal ? t.contrastByTerminal : t.chatFontHint}
          control={
            <SettingsFontAutocomplete
              ariaLabel={t.chatFont}
              value={settings.fontFamily}
              placeholder="Geist"
              suggestions={fontSuggestions}
              disabled={settings.matchTerminal}
              onChange={(fontFamily) => update({ fontFamily })}
            />
          }
        />
        <SettingsNumberStepper
          label={t.textSize}
          description={settings.matchTerminal ? t.contrastByTerminal : undefined}
          value={settings.fontSize}
          min={chatFontSizeRange.min}
          max={chatFontSizeRange.max}
          step={chatFontSizeRange.step}
          suffix="px"
          disabled={settings.matchTerminal}
          onChange={(fontSize) => update({ fontSize })}
        />
        <SettingsNumberStepper
          label={t.codeTextSize}
          description={settings.matchTerminal ? t.contrastByTerminal : undefined}
          value={settings.codeFontSize}
          min={chatCodeFontSizeRange.min}
          max={chatCodeFontSizeRange.max}
          step={chatCodeFontSizeRange.step}
          suffix="px"
          disabled={settings.matchTerminal}
          onChange={(codeFontSize) => update({ codeFontSize })}
        />
        <SettingsRowControl
          label={t.width}
          description={t.widthHint}
          control={
            <SettingsSegmented<ChatWidthMode>
              ariaLabel={t.width}
              value={settings.width}
              onChange={(width) => update({ width })}
              options={[
                { value: "compact", label: t.compact },
                { value: "standard", label: t.standard },
                { value: "wide", label: t.wide },
                { value: "full", label: t.full },
              ]}
            />
          }
        />
        <SettingsRowControl
          label={t.resetAppearance}
          description={t.resetAppearanceHint}
          control={
            <button
              type="button"
              className="settings-button settings-button--small"
              onClick={() => update({
                matchTerminal: defaultChatSettings.matchTerminal,
                contrast: defaultChatSettings.contrast,
                fontFamily: defaultChatSettings.fontFamily,
                fontSize: defaultChatSettings.fontSize,
                codeFontSize: defaultChatSettings.codeFontSize,
                width: defaultChatSettings.width,
              })}
            >
              {t.reset}
            </button>
          }
        />
      </SettingsGroupCard>

      <SettingsGroupCard title={t.turnActivity} description={t.turnActivityHint}>
        <SettingsSwitchRowControl
          label={t.turnDiffs}
          description={t.turnDiffsHint}
          checked={settings.showTurnDiffSummary}
          onChange={(showTurnDiffSummary) => update({ showTurnDiffSummary })}
        />
        <SettingsSwitchRowControl
          label={t.openedPrs}
          description={t.openedPrsHint}
          checked={settings.showOpenedPullRequests}
          onChange={(showOpenedPullRequests) => update({ showOpenedPullRequests })}
        />
        <SettingsSwitchRowControl
          label={t.ciResults}
          description={t.ciResultsHint}
          checked={settings.showCiResultLines}
          onChange={(showCiResultLines) => update({ showCiResultLines })}
        />
      </SettingsGroupCard>

      <SettingsGroupCard>
        <SettingsSwitchRowControl
          label={t.inlineVisuals}
          description={t.inlineVisualsHint}
          checked={settings.inlineVisuals}
          onChange={(inlineVisuals) => update({ inlineVisuals })}
        />
      </SettingsGroupCard>

      <SettingsGroupCard title={t.behavior}>
        <SettingsSwitchRowControl
          label={t.queueFollowUps}
          description={t.queueFollowUpsHint}
          checked={settings.queueFollowUps}
          onChange={(queueFollowUps) => update({ queueFollowUps })}
        />
        <SettingsSwitchRowControl
          label={t.scrollOnSend}
          description={t.scrollOnSendHint}
          checked={settings.scrollToLatestOnSend}
          onChange={(scrollToLatestOnSend) => update({ scrollToLatestOnSend })}
        />
        <SettingsSwitchRowControl
          label={t.markNewMessages}
          description={t.markNewMessagesHint}
          checked={settings.markNewMessages}
          onChange={(markNewMessages) => update({ markNewMessages })}
        />
        <SettingsSwitchRowControl
          label={t.linkPreviews}
          description={t.linkPreviewsHint}
          checked={settings.linkPreviews}
          onChange={(linkPreviews) => update({ linkPreviews })}
        />
        <SettingsSwitchRowControl
          label={t.spellcheck}
          description={t.spellcheckHint}
          checked={settings.composerSpellcheck}
          onChange={(composerSpellcheck) => update({ composerSpellcheck })}
        />
        <SettingsSwitchRowControl
          label={t.promptSuggestions}
          description={t.promptSuggestionsHint}
          checked={settings.promptSuggestions}
          onChange={(promptSuggestions) => update({ promptSuggestions })}
        />
        <SettingsRowControl
          label={t.idleStop}
          description={idleDurationHint ? `${t.idleStopHint}（${idleDurationHint}）` : t.idleStopHint}
          control={
            <span style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap", justifyContent: "flex-end" }}>
              <select
                aria-label={t.idleStop}
                value={isPresetIdle ? String(settings.idleStopMinutes) : "custom"}
                onChange={(event) => {
                  const val = event.currentTarget.value;
                  if (val === "custom") {
                    if (settings.idleStopMinutes === 0) {
                      update({ idleStopMinutes: 3_600 });
                      setIdleDraft("3600");
                    }
                    return;
                  }
                  const next = Number(val);
                  update({ idleStopMinutes: next });
                  setIdleDraft(String(next));
                }}
              >
                {chatIdleStopChoices.map((mins) => (
                  <option key={mins} value={String(mins)}>
                    {formatIdleStopChoice(mins, language, t.idleNever)}
                  </option>
                ))}
                <option value="custom">{t.idleCustom}</option>
              </select>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                <input
                  type="number"
                  aria-label={t.idleCustomAria}
                  min={chatIdleStopRange.min}
                  max={chatIdleStopRange.max}
                  step={1}
                  value={idleDraft}
                  style={{ width: 84, textAlign: "right" }}
                  onChange={(event) => {
                    const nextRaw = event.currentTarget.value;
                    setIdleDraft(nextRaw);
                    const parsed = Number(nextRaw);
                    if (nextRaw.trim() !== "" && Number.isFinite(parsed) && parsed >= 0) {
                      const clamped = Math.min(chatIdleStopRange.max, Math.max(chatIdleStopRange.min, Math.round(parsed)));
                      update({ idleStopMinutes: clamped });
                    }
                  }}
                  onBlur={() => commitIdleDraft(idleDraft)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") commitIdleDraft(idleDraft);
                  }}
                />
                <small>{t.idleMinutesUnit}</small>
              </span>
            </span>
          }
        />
        <SettingsSwitchRowControl
          label={t.shellEnv}
          description={t.shellEnvHint}
          checked={settings.inheritShellEnvironment}
          onChange={(inheritShellEnvironment) => update({ inheritShellEnvironment })}
        />
      </SettingsGroupCard>

      <SettingsGroupCard title={t.chatNames}>
        <SettingsSwitchRowControl
          label={t.autoName}
          description={t.autoNameHint}
          checked={settings.autoName}
          onChange={(autoName) => update({ autoName })}
        />
      </SettingsGroupCard>

      <SnapShotSettingsSection language={language} invoke={invoke} />
    </div>
  );
}
