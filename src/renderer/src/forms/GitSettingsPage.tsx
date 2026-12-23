// 设置 › Git, after Orca's Source Control AI defaults (https://github.com/stablyai/orca,
// src/renderer/src/components/settings/source-control/CommitMessageAiPane.tsx,
// SourceControlAiActionRecipeDefaults.tsx, CustomAgentCommandField.tsx and
// HostedReviewCreationDefaults.tsx): the AI actions on or off, each action's agent and command
// template, the custom command, and the defaults of 创建 PR. Choices save at once; text saves when
// the field is left. Moshi runs the Agent on the repository's host, so there is no per-host model
// discovery: a model is typed (empty means the CLI's own default).
// Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
import { useEffect, useState } from "react";
import type { Language } from "../../../shared/contracts";
import {
  DEFAULT_COMMAND_TEMPLATE,
  gitActionChannels,
  gitActionVariables,
  normalizeGitActionsSettings,
  type GitActionsSettings,
  type GitDraftAgent,
  type GitEffort,
  type GitLaunchActionId,
  type GitTextActionId,
} from "../../../shared/git-actions";
import { announceGitActionsSettings } from "../workbench/git-actions/git-actions-client";
import "./git-settings.css";

type Invoke = <T>(channel: string, payload?: unknown) => Promise<T>;
const bridgeInvoke: Invoke = (channel, payload) => window.moshi.invoke(channel, payload);
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");

const copy = {
  "zh-CN": {
    loading: "正在读取…",
    enabled: "显示 AI 操作",
    enabledHint: "在 Git 侧栏里显示「AI 起草」和「发给 Agent」的按钮。AI 起草在仓库所在的主机上运行所选的 Agent CLI，按动作的命令模板把内容交给它。",
    recipes: "动作配方",
    recipesHint: "每个动作用哪个 Agent，以及交给它的内容。",
    actions: {
      commitMessage: { name: "提交信息", hint: "根据已暂存的更改起草提交信息。" },
      pullRequest: { name: "PR 标题和描述", hint: "根据分支相对基础分支的提交和改动起草 PR。" },
      fixChecks: { name: "修复失败的检查", hint: "「把失败的检查发给 Agent」填入会话输入框的内容。" },
      resolveComments: { name: "处理评审意见", hint: "「把评审意见发给 Agent」填入会话输入框的内容。" },
    } satisfies Record<GitTextActionId | GitLaunchActionId, { name: string; hint: string }>,
    agent: "Agent",
    template: "命令模板",
    variables: "可用变量：",
    resetTemplate: "恢复默认",
    custom: "自定义命令",
    customHint: "选了「自定义命令」的动作运行这条命令。写 {prompt} 时提示作为一个参数传入，否则从标准输入传入。命令不经过 shell；sh、python 这类解释器只能从标准输入读提示，因为提示里有 diff 的内容。",
    customPlaceholder: "例如 ollama run llama3.1 {prompt}",
    agentOptions: "Agent 参数",
    agentOptionsHint: "Claude Code 不带任何工具、MCP 和钩子运行；Codex 在只读沙箱里运行，不保存会话。",
    model: "模型",
    modelDefault: "留空用 CLI 自己的默认",
    effort: "思考强度",
    effortDefault: "默认",
    prDefaults: "创建 PR 的默认设置",
    draftByDefault: "默认创建草稿",
    draftByDefaultHint: "「创建 PR」里「创建为草稿」默认勾选。",
    generateOnOpen: "打开「创建 PR」时自动起草",
    generateOnOpenHint: "打开时用 AI 起草一次标题和描述。",
    openAfterCreate: "创建后在浏览器中打开",
    openAfterCreateHint: "创建成功后在浏览器里打开这个 PR。",
    saveFailed: "保存失败：",
  },
  en: {
    loading: "Reading…",
    enabled: "Show AI actions",
    enabledHint: "Shows AI draft and Send to Agent in the Git sidebar. AI draft runs the selected Agent CLI on the repository's host with the action's command template.",
    recipes: "Action recipes",
    recipesHint: "Which Agent each action runs, and what it is given.",
    actions: {
      commitMessage: { name: "Commit message", hint: "Drafts a commit message from the staged changes." },
      pullRequest: { name: "Pull request details", hint: "Drafts the pull request from the branch's commits and diff against its base." },
      fixChecks: { name: "Broken checks fixes", hint: "What Send failed checks to Agent puts in the session's input." },
      resolveComments: { name: "Review comment resolution", hint: "What Send review comments to Agent puts in the session's input." },
    } satisfies Record<GitTextActionId | GitLaunchActionId, { name: string; hint: string }>,
    agent: "Agent",
    template: "Command template",
    variables: "Variables: ",
    resetTemplate: "Reset",
    custom: "Custom command",
    customHint: "Runs for actions set to Custom command. With {prompt} the prompt is passed as one argument, otherwise on stdin. No shell is involved; a shell or interpreter such as sh or python may read the prompt on stdin only, since it carries the diff.",
    customPlaceholder: "e.g. ollama run llama3.1 {prompt}",
    agentOptions: "Agent options",
    agentOptionsHint: "Claude Code runs with no tools, MCP servers or hooks; Codex runs in its read-only sandbox without saving a session.",
    model: "Model",
    modelDefault: "Empty for the CLI's own default",
    effort: "Effort",
    effortDefault: "Default",
    prDefaults: "Pull request creation defaults",
    draftByDefault: "Draft by default",
    draftByDefaultHint: "Create as draft starts checked in Create pull request.",
    generateOnOpen: "Generate details when opening Create pull request",
    generateOnOpenHint: "Drafts the title and description once when it opens.",
    openAfterCreate: "Open pull request after creation",
    openAfterCreateHint: "Opens the created pull request in your browser.",
    saveFailed: "Could not save: ",
  },
} as const;

const agentChoices: ReadonlyArray<{ id: GitDraftAgent; zh: string; en: string }> = [
  { id: "claude", zh: "Claude Code", en: "Claude Code" },
  { id: "codex", zh: "Codex", en: "Codex" },
  { id: "custom", zh: "自定义命令", en: "Custom command" },
];
const efforts: readonly GitEffort[] = ["", "low", "medium", "high"];

export function GitSettingsPage({ language, invoke = bridgeInvoke }: { language: Language; invoke?: Invoke }): React.JSX.Element {
  const t = copy[language];
  const [settings, setSettings] = useState<GitActionsSettings>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    let current = true;
    void invoke<GitActionsSettings>(gitActionChannels.settingsGet).then(
      (value) => { if (current) setSettings(normalizeGitActionsSettings(value)); },
      (reason) => { if (current) { setSettings(normalizeGitActionsSettings(undefined)); setError(errorText(reason)); } },
    );
    return () => { current = false; };
  }, [invoke]);

  if (!settings) return <p className="settings-hint">{t.loading}</p>;

  /** Shows the change at once and saves it; what the main process kept (normalized) is what stays. */
  const save = (next: GitActionsSettings): void => {
    setSettings(next);
    setError(undefined);
    void invoke<GitActionsSettings>(gitActionChannels.settingsSet, next).then((saved) => {
      const value = normalizeGitActionsSettings(saved ?? next);
      announceGitActionsSettings(value);
    }, (reason) => {
      setError(errorText(reason));
      // The page shows what is in force again: the main process kept the last saved settings.
      void invoke<GitActionsSettings>(gitActionChannels.settingsGet).then((value) => setSettings(normalizeGitActionsSettings(value)), () => undefined);
    });
  };
  /** Text fields change locally and save when left. */
  const edit = (next: GitActionsSettings): void => setSettings(next);
  const commit = (): void => save(settings);

  const textAction = (id: GitTextActionId): React.JSX.Element => {
    const recipe = settings.actions[id];
    return (
      <div className="settings-box git-settings__recipe" key={id}>
        <div className="settings-row">
          <span><strong>{t.actions[id].name}</strong><small>{t.actions[id].hint}</small></span>
          <div className="settings-segmented" role="radiogroup" aria-label={`${t.actions[id].name} · ${t.agent}`}>
            {agentChoices.map((choice) => (
              <button key={choice.id} type="button" role="radio" aria-checked={recipe.agent === choice.id} className={recipe.agent === choice.id ? "active" : ""}
                onClick={() => save({ ...settings, actions: { ...settings.actions, [id]: { ...recipe, agent: choice.id } } })}>
                {language === "zh-CN" ? choice.zh : choice.en}
              </button>
            ))}
          </div>
        </div>
        {templateField(id)}
      </div>
    );
  };

  const templateField = (id: GitTextActionId | GitLaunchActionId): React.JSX.Element => {
    const recipe = settings.actions[id];
    return (
      // A div, not a label: a label would make its reset button the labelled control.
      <div className="git-settings__template">
        <span>
          {t.template}
          {recipe.commandInputTemplate !== DEFAULT_COMMAND_TEMPLATE ? (
            <button type="button" className="settings-button settings-button--small settings-button--ghost"
              onClick={() => save({ ...settings, actions: { ...settings.actions, [id]: { ...recipe, commandInputTemplate: DEFAULT_COMMAND_TEMPLATE } } })}>
              {t.resetTemplate}
            </button>
          ) : null}
        </span>
        <textarea
          aria-label={`${t.actions[id].name} · ${t.template}`}
          rows={recipe.commandInputTemplate.includes("\n") ? 4 : 2}
          spellCheck={false}
          value={recipe.commandInputTemplate}
          onChange={(event) => edit({ ...settings, actions: { ...settings.actions, [id]: { ...recipe, commandInputTemplate: event.target.value } } })}
          onBlur={commit}
        />
        <small>{t.variables}{gitActionVariables[id].map((name) => <code key={name}>{`{${name}}`}</code>)}</small>
      </div>
    );
  };

  const agentRow = (id: "claude" | "codex", name: string): React.JSX.Element => {
    const options = settings.agents[id];
    return (
      <div className="settings-row" key={id}>
        <span><strong>{name}</strong></span>
        <label className="git-settings__inline">
          <span>{t.model}</span>
          <input aria-label={`${name} · ${t.model}`} value={options.model} placeholder={t.modelDefault} spellCheck={false}
            onChange={(event) => edit({ ...settings, agents: { ...settings.agents, [id]: { ...options, model: event.target.value } } })}
            onBlur={commit} />
        </label>
        <label className="git-settings__inline">
          <span>{t.effort}</span>
          <select aria-label={`${name} · ${t.effort}`} value={options.effort}
            onChange={(event) => save({ ...settings, agents: { ...settings.agents, [id]: { ...options, effort: event.target.value as GitEffort } } })}>
            {efforts.map((effort) => <option key={effort || "default"} value={effort}>{effort || t.effortDefault}</option>)}
          </select>
        </label>
      </div>
    );
  };

  const flag = (key: keyof GitActionsSettings["prCreationDefaults"], label: string, hint: string): React.JSX.Element => (
    <label className="settings-row settings-row--switch" key={key}>
      <span><strong>{label}</strong><small>{hint}</small></span>
      <input type="checkbox" role="switch" aria-label={label} checked={settings.prCreationDefaults[key]}
        onChange={(event) => save({ ...settings, prCreationDefaults: { ...settings.prCreationDefaults, [key]: event.target.checked } })} />
    </label>
  );

  return (
    <div className="git-settings">
      {error ? <p className="settings-hint git-settings__error" role="alert">{t.saveFailed}{error}</p> : null}
      <div className="settings-box">
        <label className="settings-row settings-row--switch">
          <span><strong>{t.enabled}</strong><small>{t.enabledHint}</small></span>
          <input type="checkbox" role="switch" aria-label={t.enabled} checked={settings.enabled} onChange={(event) => save({ ...settings, enabled: event.target.checked })} />
        </label>
      </div>
      {settings.enabled ? (
        <>
          <h3 className="settings-section-title">{t.recipes}<small> · {t.recipesHint}</small></h3>
          {textAction("commitMessage")}
          {textAction("pullRequest")}
          {(["fixChecks", "resolveComments"] as const).map((id) => (
            <div className="settings-box git-settings__recipe" key={id}>
              <div className="settings-row"><span><strong>{t.actions[id].name}</strong><small>{t.actions[id].hint}</small></span></div>
              {templateField(id)}
            </div>
          ))}

          <h3 className="settings-section-title">{t.custom}</h3>
          <div className="settings-box">
            <label className="git-settings__template">
              <span>{t.customHint}</span>
              <input aria-label={t.custom} value={settings.customAgentCommand} placeholder={t.customPlaceholder} spellCheck={false}
                onChange={(event) => edit({ ...settings, customAgentCommand: event.target.value })} onBlur={commit} />
            </label>
          </div>

          <h3 className="settings-section-title">{t.agentOptions}<small> · {t.agentOptionsHint}</small></h3>
          <div className="settings-box">
            {agentRow("claude", "Claude Code")}
            {agentRow("codex", "Codex")}
          </div>

          <h3 className="settings-section-title">{t.prDefaults}</h3>
          <div className="settings-box">
            {flag("draft", t.draftByDefault, t.draftByDefaultHint)}
            {flag("generateDetailsOnOpen", t.generateOnOpen, t.generateOnOpenHint)}
            {flag("openAfterCreate", t.openAfterCreate, t.openAfterCreateHint)}
          </div>
        </>
      ) : null}
    </div>
  );
}
