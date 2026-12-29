// Per-agent detail subpage for 设置 › Agent Client, opened when clicking an Agent row.
import { useState } from "react";
import { agentPermissions, isStructuredChatAgentId, type TerminalAgentId, type TerminalAgentSpec } from "../../../shared/agent-catalog";
import {
  formatEnv,
  type AgentLaunchDefault,
  type AgentLaunchDefaults,
} from "../../../shared/agent-launch-defaults";
import type { BrainModelOption } from "../../../shared/bot-contracts";
import type { Language, NewSessionEffort, NewSessionPermission } from "../../../shared/contracts";
import { setAgentSurface, useChatSettings, type ChatAgent, type ChatSurface } from "../chat/chat-settings";
import { AgentGlyph } from "../shell/icons";
import { findLaunchModel, launchModelEfforts, launchModelOptions } from "./agent-launch-models";

export type AgentTextField = "model" | "commandOverride" | "extraArgs" | "env";

export interface AgentDetailSubpageProps {
  language: Language;
  agent: TerminalAgentSpec;
  defaults: AgentLaunchDefaults;
  globalPermission?: NewSessionPermission;
  installed?: boolean;
  hostId?: string;
  hostName?: string;
  models: readonly BrainModelOption[];
  customModelOpen: boolean;
  onToggleCustomModel(open: boolean): void;
  drafts: Readonly<Record<string, string>>;
  fieldErrors: Readonly<Record<string, string>>;
  onEditField(field: AgentTextField, text: string): void;
  onCommitField(field: AgentTextField): void;
  onUpdateAgent(patch: Partial<AgentLaunchDefault>): void;
  onToggleDefault(): void;
  onResetAgent(): void;
  onOpenGuide(): void;
  onCopyInstall(command: string): Promise<boolean>;
  onInstallAgent?(input: { hostId: string; agent: TerminalAgentSpec }): Promise<void>;
  onBack?(): void;
}

const copy = {
  "zh-CN": {
    back: "← 返回 Agent Client 列表",
    guide: "安装说明",
    defaultBadge: "默认",
    general: "基本设置",
    enabled: "启用",
    enabledHint: "停用后不会出现在新建会话选择器里。",
    defaultAgent: "默认 Agent Client",
    defaultAgentHint: "新建会话时优先选中的 Agent Client。",
    makeDefault: "设为默认",
    clearDefault: "取消默认",
    openMode: "默认打开方式",
    openModeHint: (globalIsChat: boolean) => `跟随全局当前为${globalIsChat ? "聊天" : "终端"}；已打开的会话随时可用 ⇧⌘J 切换。`,
    followGlobal: "跟随全局",
    chat: "聊天",
    cli: "CLI",
    newDefaults: "新建会话默认值",
    newHint: "模型、思考深度和权限用于新建会话，可在开始前更改。Auto 使用 Claude Code 自己的 auto 模式。",
    everyLaunch: "每次启动",
    everyHint: "启动命令、额外参数和环境变量用于每次从新建会话启动或恢复的终端 Agent。",
    custom: "自定义…",
    customModel: "自定义模型 ID",
    fallback: "内置兜底列表",
    localModels: "本机模型列表",
    savedModel: "已保存",
    model: "模型",
    modelPlaceholder: "留空用 CLI 自己的默认",
    noModel: "启动时不能选模型",
    effort: "思考深度",
    effortDefault: "默认",
    efforts: { low: "低", medium: "中", high: "高", xhigh: "很高", max: "最高" } as Record<NewSessionEffort, string>,
    permission: "权限",
    followGlobalPermission: (label: string) => `跟随全局（当前：${label}）`,
    permissions: { default: "默认（不加参数）", "read-only": "只读", auto: "Auto", full: "完全访问" } as Record<NewSessionPermission, string>,
    command: "启动命令",
    commandHint: "留空用内置命令。路径带空格时加引号；命令和参数每次启动都生效。",
    extraArgs: "额外参数",
    extraArgsHint: "每次启动都加在命令后面，像在 shell 里一样用引号把带空格的参数括起来。",
    env: "环境变量",
    envHint: "只给这个 Agent，写成 NAME=value，多个用空格隔开。",
    envPrivate: "保存后隐藏所有值；保留占位符可保留原值，删除变量可清除。",
    noHooks: "这个 Agent 不向 ELO 报告状态；会话显示“状态未知”。",
    installTitle: "安装",
    install: "安装命令（请在终端运行）",
    installTarget: (hostName: string) => `将在 ${hostName} 上安装`,
    installInTerminal: "在终端自动安装",
    installingInTerminal: "正在启动终端…",
    installGuideOnly: "请在官方文档查看安装步骤。",
    copyCommand: "复制命令",
    copied: "已复制",
    reset: "恢复默认",
  },
  en: {
    back: "← Back to Agent Client list",
    guide: "Installation guide",
    defaultBadge: "Default",
    general: "General",
    enabled: "Enabled",
    enabledHint: "Disabled agents are hidden from the new-session picker.",
    defaultAgent: "Default Agent Client",
    defaultAgentHint: "Preselected Agent Client when starting a new session.",
    makeDefault: "Set as default",
    clearDefault: "Clear default",
    openMode: "Default open mode",
    openModeHint: (globalIsChat: boolean) => `Following global currently opens in ${globalIsChat ? "Chat" : "Terminal"}; open sessions can switch anytime with ⇧⌘J.`,
    followGlobal: "Follow global",
    chat: "Chat",
    cli: "CLI",
    newDefaults: "New-session defaults",
    newHint: "Model, thinking and permissions seed new sessions and can be changed before starting. Auto uses Claude Code's own auto mode.",
    everyLaunch: "Every launch",
    everyHint: "Command, extra arguments and environment apply whenever a terminal Agent starts or resumes through new sessions.",
    custom: "Custom…",
    customModel: "Custom model ID",
    fallback: "Bundled fallback list",
    localModels: "Local model catalog",
    savedModel: "Saved",
    model: "Model",
    modelPlaceholder: "Empty for the CLI's own default",
    noModel: "No model choice at launch",
    effort: "Thinking",
    effortDefault: "Default",
    efforts: { low: "Low", medium: "Medium", high: "High", xhigh: "XHigh", max: "Max" } as Record<NewSessionEffort, string>,
    permission: "Permissions",
    followGlobalPermission: (label: string) => `Follow global (currently: ${label})`,
    permissions: { default: "Default (no flag)", "read-only": "Read only", auto: "Auto", full: "Full access" } as Record<NewSessionPermission, string>,
    command: "Launch command",
    commandHint: "Empty for the built-in command. Quote paths with spaces; command and arguments apply at every launch.",
    extraArgs: "Extra arguments",
    extraArgsHint: "Added to every launch; quote an argument with spaces as in a shell.",
    env: "Environment",
    envHint: "For this Agent only, as NAME=value words separated by spaces.",
    envPrivate: "All values are hidden after saving; keep placeholders to retain values or remove a variable to clear it.",
    noHooks: "This Agent does not report its state to ELO; sessions show “Status unknown”.",
    installTitle: "Installation",
    install: "Install command (run in a terminal)",
    installTarget: (hostName: string) => `Install on ${hostName}`,
    installInTerminal: "Install in terminal",
    installingInTerminal: "Opening terminal…",
    installGuideOnly: "See the official guide for installation instructions.",
    copyCommand: "Copy command",
    copied: "Copied",
    reset: "Reset",
  },
} as const;

function isChatAgentId(id: TerminalAgentId): id is ChatAgent {
  return isStructuredChatAgentId(id);
}

export function AgentDetailSubpage({
  language,
  agent,
  defaults,
  globalPermission,
  installed,
  hostId,
  hostName,
  models,
  customModelOpen,
  onToggleCustomModel,
  drafts,
  fieldErrors,
  onEditField,
  onCommitField,
  onUpdateAgent,
  onToggleDefault,
  onResetAgent,
  onOpenGuide,
  onCopyInstall,
  onInstallAgent,
  onBack,
}: AgentDetailSubpageProps): React.JSX.Element {
  const t = copy[language];
  const chat = useChatSettings();
  const [copied, setCopied] = useState(false);
  const [installing, setInstalling] = useState(false);

  const entry = defaults.agents[agent.id];
  const effectiveGlobalPermission = globalPermission ?? defaults.defaultPermission;
  const hasGlobalPermission = Boolean(effectiveGlobalPermission && effectiveGlobalPermission !== "default");
  const isDefault = defaults.defaultAgent === agent.id;
  const modelOptions = launchModelOptions(agent, models);
  const match = findLaunchModel(agent, entry?.model, modelOptions);
  const savedEffort = match?.embeddedEffort ?? entry?.effort;
  const efforts = launchModelEfforts(agent, entry?.model, modelOptions);
  const levels = agentPermissions(agent.id);
  const chatAgentId: ChatAgent | undefined = isChatAgentId(agent.id) ? agent.id : undefined;
  const chatCapable = chatAgentId !== undefined;
  const surfaceChoice: "follow" | ChatSurface = chatAgentId ? (chat.agents[chatAgentId] ?? "follow") : "cli";

  const fieldKey = (field: AgentTextField): string => `${agent.id}:${field}`;
  const savedText = (field: AgentTextField): string => (field === "env" ? formatEnv(entry?.env) : entry?.[field] ?? "");
  const fieldValue = (field: AgentTextField): string => drafts[fieldKey(field)] ?? savedText(field);

  const selectModel = (model: string | undefined): void => {
    const allowed = launchModelEfforts(agent, model, modelOptions);
    onUpdateAgent({ model, ...(savedEffort ? { effort: allowed.includes(savedEffort) ? savedEffort : undefined } : {}) });
  };

  const setOpenMode = (choice: "follow" | ChatSurface): void => {
    if (!chatAgentId) return;
    setAgentSurface(chatAgentId, choice, true);
  };

  const renderTextField = (field: AgentTextField, label: string, hint?: string, placeholder?: string): React.JSX.Element => {
    const id = fieldKey(field);
    return (
      <label className="agent-launch-settings__field">
        <span>{label}</span>
        <input
          aria-label={`${agent.label} · ${label}`}
          value={fieldValue(field)}
          placeholder={placeholder}
          spellCheck={false}
          aria-invalid={Boolean(fieldErrors[id])}
          onChange={(event) => onEditField(field, event.target.value)}
          onBlur={() => onCommitField(field)}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
        {fieldErrors[id] ? <small className="agent-launch-settings__error" role="alert">{fieldErrors[id]}</small> : hint ? <small>{hint}</small> : null}
      </label>
    );
  };

  const showInstallSection = installed !== true || Boolean(agent.install);

  return (
    <div className="agent-detail" data-agent-detail={agent.id}>
      {onBack ? (
        <div className="agent-detail__nav">
          <button type="button" className="settings-button settings-button--small settings-button--ghost agent-detail__back" onClick={onBack}>
            {t.back}
          </button>
        </div>
      ) : null}

      <header className="agent-detail__header">
        <AgentGlyph agent={agent.id} size="md" />
        <div className="agent-detail__title">
          <div className="agent-detail__title-line">
            <h2>{agent.label}</h2>
            {isDefault ? <span className="settings-chip settings-chip--ok">{t.defaultBadge}</span> : null}
          </div>
          <code className="agent-detail__command mono">{entry?.commandOverride ?? agent.launch.join(" ")}</code>
        </div>
        <button type="button" className="settings-button settings-button--small" onClick={onOpenGuide}>
          {t.guide}
        </button>
      </header>

      <section className="agent-detail__group">
        <h3 className="agent-launch-settings__section-title">{t.general}</h3>
        <div className="settings-box">
          <div className="settings-row">
            <span>
              <strong>{t.enabled}</strong>
              <small>{t.enabledHint}</small>
            </span>
            <input
              type="checkbox"
              role="switch"
              className="agent-launch-settings__switch"
              aria-label={`${agent.label} · ${t.enabled}`}
              checked={entry?.enabled !== false}
              onChange={(event) => onUpdateAgent({ enabled: event.target.checked ? undefined : false })}
            />
          </div>

          <div className="settings-row">
            <span>
              <strong>{t.defaultAgent}</strong>
              <small>{t.defaultAgentHint}</small>
            </span>
            <button
              type="button"
              className="settings-button settings-button--small"
              disabled={entry?.enabled === false}
              onClick={onToggleDefault}
            >
              {isDefault ? t.clearDefault : t.makeDefault}
            </button>
          </div>

          {chatCapable ? (
            <div className="settings-row">
              <span>
                <strong>{t.openMode}</strong>
                <small>{t.openModeHint(chat.enabled)}</small>
              </span>
              <div className="settings-segmented" role="radiogroup" aria-label={`${agent.label} · ${t.openMode}`}>
                {(["follow", "chat", "cli"] as const).map((option) => (
                  <button
                    key={option}
                    type="button"
                    role="radio"
                    aria-checked={surfaceChoice === option}
                    className={surfaceChoice === option ? "active" : ""}
                    onClick={() => setOpenMode(option)}
                  >
                    {option === "follow" ? t.followGlobal : option === "chat" ? t.chat : t.cli}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </section>

      <section className="agent-detail__group">
        <div className="agent-launch-settings__section-head">
          <div>
            <h3 className="agent-launch-settings__section-title">{t.newDefaults}</h3>
            <p className="settings-hint">{t.newHint}</p>
          </div>
        </div>
        <div className="settings-box agent-detail__fields">
          {agent.modelFlag ? (
            <>
              <label className="agent-launch-settings__field">
                <span>{t.model}</span>
                <select
                  aria-label={`${agent.label} · ${t.model}`}
                  value={customModelOpen ? "custom:entry" : match?.option.id ?? entry?.model ?? ""}
                  onChange={(event) => {
                    const next = event.target.value;
                    onToggleCustomModel(next === "custom:entry");
                    if (next !== "custom:entry") selectModel(next || undefined);
                  }}
                >
                  <option value="">{t.modelPlaceholder}</option>
                  {entry?.model && !match ? (
                    <option value={entry.model}>{entry.model} ({t.savedModel})</option>
                  ) : null}
                  {modelOptions.filter((option) => option.id).map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.label}{option.fallback ? ` (${t.fallback})` : ""}
                    </option>
                  ))}
                  <option value="custom:entry">{t.custom}</option>
                </select>
                <small>{modelOptions.length && !modelOptions.every((option) => option.fallback) ? t.localModels : t.fallback}</small>
              </label>
              {customModelOpen ? renderTextField("model", t.customModel) : null}
            </>
          ) : (
            <p className="agent-launch-settings__note">{t.model}：{t.noModel}</p>
          )}

          {efforts.length || savedEffort || levels.length > 1 ? (
            <div className="agent-launch-settings__choices">
              {efforts.length || savedEffort ? (
                <label className="agent-launch-settings__field">
                  <span>{t.effort}</span>
                  <select
                    aria-label={`${agent.label} · ${t.effort}`}
                    value={savedEffort ?? ""}
                    onChange={(event) => onUpdateAgent({
                      ...(match?.embeddedEffort ? { model: match.option.id } : {}),
                      effort: (event.target.value || undefined) as NewSessionEffort | undefined,
                    })}
                  >
                    <option value="">{t.effortDefault}</option>
                    {savedEffort && !efforts.includes(savedEffort) ? (
                      <option disabled value={savedEffort}>{savedEffort} ({t.savedModel} · {language === "en" ? "unsupported" : "不支持"})</option>
                    ) : null}
                    {efforts.map((effort) => (
                      <option key={effort} value={effort}>{t.efforts[effort]}</option>
                    ))}
                  </select>
                </label>
              ) : null}
              {levels.length > 1 ? (
                <label className="agent-launch-settings__field">
                  <span>{t.permission}</span>
                  <select
                    aria-label={`${agent.label} · ${t.permission}`}
                    value={hasGlobalPermission ? (entry?.permission ?? "") : (entry?.permission ?? "default")}
                    onChange={(event) => {
                      const raw = event.target.value;
                      if (hasGlobalPermission) {
                        onUpdateAgent({ permission: raw === "" ? undefined : (raw as NewSessionPermission) });
                      } else {
                        onUpdateAgent({ permission: raw === "default" ? undefined : (raw as NewSessionPermission) });
                      }
                    }}
                  >
                    {hasGlobalPermission ? (
                      <option value="">{t.followGlobalPermission(t.permissions[effectiveGlobalPermission!])}</option>
                    ) : null}
                    {levels.map((level) => (
                      <option key={level} value={level}>{t.permissions[level]}</option>
                    ))}
                  </select>
                </label>
              ) : null}
            </div>
          ) : null}
        </div>
      </section>

      <section className="agent-detail__group">
        <div className="agent-launch-settings__section-head">
          <div>
            <h3 className="agent-launch-settings__section-title">{t.everyLaunch}</h3>
            <p className="settings-hint">{t.everyHint}</p>
          </div>
        </div>
        <div className="settings-box agent-detail__fields">
          {renderTextField("commandOverride", t.command, t.commandHint, agent.launch.join(" "))}
          {renderTextField("extraArgs", t.extraArgs, t.extraArgsHint)}
          {renderTextField("env", t.env, `${t.envHint} ${t.envPrivate}`, "NAME=value")}
          {agent.hooks ? null : <p className="agent-launch-settings__note">{t.noHooks}</p>}
        </div>
      </section>

      {showInstallSection ? (
        <section className="agent-detail__group">
          <h3 className="agent-launch-settings__section-title">{t.installTitle}</h3>
          <div className="settings-box agent-detail__fields">
            {agent.install ? (
              <div className="agent-launch-settings__field">
                <span>{t.install}</span>
                {onInstallAgent && hostId && hostName ? <small>{t.installTarget(hostName)}</small> : null}
                <div className="agent-detail__install-row">
                  <code className="agent-launch-settings__install mono">{agent.install}</code>
                  <div className="agent-detail__install-actions">
                    {onInstallAgent && hostId ? (
                      <button
                        type="button"
                        className="settings-button settings-button--small settings-button--primary"
                        disabled={installing}
                        onClick={() => {
                          setInstalling(true);
                          void Promise.resolve(onInstallAgent({ hostId, agent })).finally(() => setInstalling(false));
                        }}
                      >
                        {installing ? t.installingInTerminal : t.installInTerminal}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="settings-button settings-button--small"
                      onClick={() => {
                        void onCopyInstall(agent.install!).then((ok) => {
                          if (!ok) return;
                          setCopied(true);
                          window.setTimeout(() => setCopied(false), 1600);
                        });
                      }}
                    >
                      {copied ? t.copied : t.copyCommand}
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <p className="agent-launch-settings__note">{t.installGuideOnly}</p>
            )}
          </div>
        </section>
      ) : null}

      {entry ? (
        <div className="agent-launch-settings__actions">
          <button type="button" className="settings-button settings-button--small settings-button--danger" onClick={onResetAgent}>
            {t.reset}
          </button>
        </div>
      ) : null}
    </div>
  );
}
