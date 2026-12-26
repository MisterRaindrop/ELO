import { useEffect, useMemo, useRef, useState } from "react";
import { ipcChannels, type AppSnapshot, type Language, type RemoteDirectoryListing } from "../../../shared/contracts";
import { isLocalHost } from "../../../shared/session-keeper";
import {
  CODE_SHORTCUT_ACTIONS,
  CODE_SHORTCUT_LABELS,
  INLINE_AI_PROVIDERS,
  INLINE_AI_PROVIDER_META,
  LSP_LANGUAGE_IDS,
  type LspLanguageId,
  PERSONAL_CODE_SHORTCUTS,
  VSCODE_DEFAULT_SHORTCUTS,
  defaultCodeEditorSettings,
  formatShortcutCombo,
  loadCodeEditorSettings,
  saveCodeEditorSettings,
  shortcutFromKeyboardEvent,
  subscribeCodeEditorSettings,
  type CodeEditorSettings,
  type CodeKeyPreset,
  type CodeShortcutAction,
  type InlineAiProvider,
} from "../../../shared/code-editor-settings";
import {
  surfaceWorkbenchChannels as ch,
  type InlineAiTestRequest,
  type InlineAiTestResult,
  type InlineAiListModelsResult,
  type LspWorkspaceRequest,
  type LspServerStatusEntry,
  type InlineAiSecretStatusMap,
} from "../../../shared/surface-workbench";

type Invoke = <T>(channel: string, payload?: unknown) => Promise<T>;

export interface CodeEditorSettingsPageProps {
  language: Language;
  invoke?: Invoke;
  hostId?: string;
  workspacePath?: string;
}

const errorText = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).replace(
    /^Error invoking remote method '[^']+': (?:Error: )?/u,
    "",
  );

const copy = {
  "zh-CN": {
    aiSection: "行级 AI 对话（Chat ⌘K）",
    transportLabel: "对话执行方式",
    transportHint:
      "选择直连模型 API 时，在代码行下方原位流式回复且不打断当前终端；选择发送到 Agent 终端时，会将你的指令与选中代码直接发送到当前活动的终端 Agent。",
    transportApi: "直连模型 API（原位流式回复）",
    transportAgent: "直接发送到当前 Agent 终端",
    defaultModeLabel: "直连 API 默认模式",
    defaultModeHint: "设置按 ⌘K 直连模型时的默认行为：原位问答解释，或生成红绿 Diff 原位替换代码。",
    defaultModeAsk: "聊这行（问答解释）",
    defaultModeEdit: "改代码（原位 Diff 替换）",
    directModelSection: "直连模型配置",
    providerLabel: "模型提供商",
    providerHint: "在右侧代码编辑器中按 ⌘K 直连 API 时使用的模型后端。",
    statusKeychain: "已在钥匙串保存",
    statusEnv: "来自环境变量",
    statusNone: "未配置",
    modelLabel: "模型名称",
    modelHint: "点选推荐模型，或直接输入任意模型 ID。",
    modelPlaceholder: "输入模型名称，如 qwen2.5-coder",
    baseUrlLabel: "Base URL",
    baseUrlHint: "默认为官方接口地址，可替换为企业网关或 OpenAI 兼容代理地址。",
    baseUrlPlaceholder: "https://api.example.com/v1",
    resetUrl: "恢复默认",
    apiKeyLabel: "API 密钥",
    apiKeyHint: (envVar: string) =>
      `密钥仅加密保存在系统钥匙串中，绝不写入 localStorage；未保存时也可读取环境变量 ${envVar}。`,
    apiKeyPlaceholder: "输入新的 API Key…",
    saveKey: "保存密钥",
    clearKey: "清除密钥",
    savingKey: "保存中…",
    clearingKey: "清除中…",
    savedKeyMsg: "API 密钥已安全保存到系统钥匙串。",
    clearedKeyMsg: "已从系统钥匙串清除该提供商的 API 密钥。",
    keyEmptyError: "请先输入 API 密钥。",
    bridgeUnavailable: "当前环境不支持钥匙串密钥存储。",
    editorSection: "编辑器偏好",
    fontSize: "字体大小",
    fontSizeHint: "代码与 Diff 视图的字号（11–22px）。",
    tabSize: "缩进空格数",
    tabSizeHint: "按 Tab 插入的空格宽度。",
    spaces: (n: number) => `${n} 空格`,
    autoSave: "自动保存",
    autoSaveHint: "编辑代码后短暂停顿自动写回文件（默认开启）。",
    renderWhitespace: "显示空白字符",
    renderWhitespaceHint: "控制空格与制表符的可见时机。",
    wsNone: "不显示",
    wsSelection: "仅选中时",
    wsAll: "全部显示",
    gitSection: "Git Diff 与代码展示",
    diffHideUnchanged: "Diff 折叠未改动代码块",
    diffHideUnchangedHint: "在对比视图中自动折叠大段未变更上下文。",
    diffIgnoreTrimWhitespace: "Diff 忽略行尾空白",
    diffIgnoreTrimWhitespaceHint: "忽略行首与行尾空白字符差异。",
    showInlineBlame: "源码态行尾 Inline Git Blame",
    showInlineBlameHint: "在当前光标所在代码行尾显示最近一次提交作者与摘要。",
    showGitGutter: "源码态行号旁 Git 变更色条",
    showGitGutterHint: "在行号槽旁标记新增、修改与删除行。",
    todoTags: "TODO 高亮标签",
    todoTagsHint: "用逗号分隔要高亮与扫描的注释标签，例如 TODO, FIXME, BUG, HACK, XXX。",
    shortcutsSection: "代码编辑器快捷键",
    shortcutPresetLabel: "代码编辑器快捷键预设",
    presetPersonal: "我的 VS Code 习惯（⌘[ / ⌃G / ⌥L）",
    presetVscode: "VS Code 默认",
    resetShortcuts: "恢复默认",
    editShortcut: "修改",
    recordingShortcut: "录制中…（按新快捷键，Esc 取消）",
    shortcutConflict: (names: string) => `与「${names}」快捷键冲突`,
    customProvider: "OpenAI 兼容",
  },
  en: {
    aiSection: "Inline AI Chat (Chat ⌘K)",
    transportLabel: "Chat execution mode",
    transportHint:
      "Direct model API streams replies inline below the code without interrupting the terminal; Agent terminal sends your inline prompt and selected code directly to the active terminal Agent.",
    transportApi: "Direct model API (inline streaming)",
    transportAgent: "Send to active Agent terminal",
    defaultModeLabel: "Default direct API mode",
    defaultModeHint:
      "Choose how ⌘K behaves in direct API mode: inline Q&A explanation or inline red/green diff replacement.",
    defaultModeAsk: "Chat (Q&A & explanation)",
    defaultModeEdit: "Edit code (inline Diff replace)",
    directModelSection: "Direct model configuration",
    providerLabel: "Provider",
    providerHint: "Model backend used when ⌘K runs in direct API mode.",
    statusKeychain: "Saved in Keychain",
    statusEnv: "From environment",
    statusNone: "Not configured",
    modelLabel: "Model",
    modelHint: "Pick a suggested model or type any model identifier.",
    modelPlaceholder: "Enter model name, e.g. qwen2.5-coder",
    baseUrlLabel: "Base URL",
    baseUrlHint: "Defaults to the official endpoint; editable for gateways or OpenAI-compatible endpoints.",
    baseUrlPlaceholder: "https://api.example.com/v1",
    resetUrl: "Reset",
    apiKeyLabel: "API key",
    apiKeyHint: (envVar: string) =>
      `Stored securely in system Keychain (never in localStorage). Falls back to ${envVar} when unset.`,
    apiKeyPlaceholder: "Enter new API key…",
    saveKey: "Save key",
    clearKey: "Clear key",
    savingKey: "Saving…",
    clearingKey: "Clearing…",
    savedKeyMsg: "API key saved securely to Keychain.",
    clearedKeyMsg: "API key removed from Keychain.",
    keyEmptyError: "Please enter an API key first.",
    bridgeUnavailable: "Keychain storage is unavailable in this environment.",
    editorSection: "Editor preferences",
    fontSize: "Code font size",
    fontSizeHint: "Font size for code and diff views (11–22px).",
    tabSize: "Tab size",
    tabSizeHint: "Number of spaces per indentation level.",
    spaces: (n: number) => `${n} spaces`,
    autoSave: "Auto save",
    autoSaveHint: "Automatically write file changes shortly after editing (on by default).",
    renderWhitespace: "Render whitespace",
    renderWhitespaceHint: "Control when spaces and tabs are shown.",
    wsNone: "None",
    wsSelection: "Selection",
    wsAll: "All",
    gitSection: "Git Diff & code display",
    diffHideUnchanged: "Collapse unchanged regions in Diff",
    diffHideUnchangedHint: "Automatically fold large unchanged blocks in diff views.",
    diffIgnoreTrimWhitespace: "Ignore leading/trailing whitespace in Diff",
    diffIgnoreTrimWhitespaceHint: "Ignore leading and trailing whitespace differences.",
    showInlineBlame: "Inline Git Blame at end of line",
    showInlineBlameHint: "Show latest commit author and summary at the end of the active line.",
    showGitGutter: "Git change indicators in gutter",
    showGitGutterHint: "Highlight added, modified, and deleted lines beside line numbers.",
    todoTags: "TODO highlight tags",
    todoTagsHint: "Comma-separated comment tags to highlight and scan, e.g. TODO, FIXME, BUG, HACK, XXX.",
    shortcutsSection: "Code editor shortcuts",
    shortcutPresetLabel: "Code editor shortcut preset",
    presetPersonal: "My VS Code habits (⌘[ / ⌃G / ⌥L)",
    presetVscode: "VS Code default",
    resetShortcuts: "Reset defaults",
    editShortcut: "Edit",
    recordingShortcut: "Recording… (press keys, Esc to cancel)",
    shortcutConflict: (names: string) => `Conflicts with ${names}`,
    customProvider: "OpenAI-compatible",
  },
} as const;

export function CodeEditorSettingsPage({
  language,
  invoke,
  hostId,
  workspacePath,
}: CodeEditorSettingsPageProps): React.JSX.Element {
  const zh = language === "zh-CN";
  const t = copy[language];

  const resolvedInvoke = useMemo<Invoke | undefined>(
    () =>
      invoke ??
      (typeof window !== "undefined" && window.moshi
        ? (channel, payload) => window.moshi.invoke(channel, payload)
        : undefined),
    [invoke],
  );

  const [settings, setSettings] = useState<CodeEditorSettings>(() => loadCodeEditorSettings());
  const [secretStatus, setSecretStatus] = useState<InlineAiSecretStatusMap | undefined>();
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [secretBusy, setSecretBusy] = useState<"save" | "clear" | null>(null);
  const [secretFeedback, setSecretFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [todoTagsDraft, setTodoTagsDraft] = useState(() => loadCodeEditorSettings().todoTags.join(", "));
  const [recordingAction, setRecordingAction] = useState<CodeShortcutAction | null>(null);

  useEffect(() => {
    return subscribeCodeEditorSettings((next) => {
      setSettings(next);
    });
  }, []);

  useEffect(() => {
    if (!recordingAction) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        setRecordingAction(null);
        return;
      }
      if (event.key === "Meta" || event.key === "Control" || event.key === "Alt" || event.key === "Shift") {
        return;
      }
      const combo = shortcutFromKeyboardEvent(event);
      if (!combo) return;
      setSettings((prev) =>
        saveCodeEditorSettings({
          ...prev,
          shortcuts: {
            ...prev.shortcuts,
            [recordingAction]: combo,
          },
        }),
      );
      setRecordingAction(null);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [recordingAction]);

  const codeShortcutConflicts = useMemo(() => {
    const byCombo = new Map<string, CodeShortcutAction[]>();
    for (const action of CODE_SHORTCUT_ACTIONS) {
      const normalized = settings.shortcuts[action]?.trim().toUpperCase();
      if (!normalized) continue;
      const list = byCombo.get(normalized);
      if (list) list.push(action);
      else byCombo.set(normalized, [action]);
    }
    const conflicts = new Map<CodeShortcutAction, CodeShortcutAction[]>();
    for (const actions of byCombo.values()) {
      if (actions.length < 2) continue;
      for (const action of actions) {
        conflicts.set(action, actions.filter((candidate) => candidate !== action));
      }
    }
    return conflicts;
  }, [settings.shortcuts]);

  const applyPreset = (preset: CodeKeyPreset): void => {
    setRecordingAction(null);
    const presetDefaults = preset === "vscode" ? VSCODE_DEFAULT_SHORTCUTS : PERSONAL_CODE_SHORTCUTS;
    setSettings((prev) =>
      saveCodeEditorSettings({
        ...prev,
        keyPreset: preset,
        shortcuts: { ...presetDefaults },
      }),
    );
  };

  const resetCodeShortcuts = (): void => {
    setRecordingAction(null);
    const presetDefaults = settings.keyPreset === "vscode" ? VSCODE_DEFAULT_SHORTCUTS : PERSONAL_CODE_SHORTCUTS;
    setSettings((prev) =>
      saveCodeEditorSettings({
        ...prev,
        shortcuts: { ...presetDefaults },
      }),
    );
  };

  const activePresetDefaults = settings.keyPreset === "vscode" ? VSCODE_DEFAULT_SHORTCUTS : PERSONAL_CODE_SHORTCUTS;
  const codeShortcutsModified = CODE_SHORTCUT_ACTIONS.some(
    (action) => settings.shortcuts[action] !== activePresetDefaults[action],
  );

  useEffect(() => {
    let active = true;
    if (!resolvedInvoke) return undefined;
    void resolvedInvoke<InlineAiSecretStatusMap>(ch.aiSecretStatus).then(
      (result) => {
        if (active && result && typeof result === "object") {
          setSecretStatus(result);
        }
      },
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [resolvedInvoke]);

  const provider = settings.inlineAiProvider;
  const meta = INLINE_AI_PROVIDER_META[provider];
  const currentSecret = secretStatus?.[provider];
  const currentModel = settings.inlineAiModels[provider] ?? "";
  const currentBaseUrl = settings.inlineAiBaseUrls[provider] ?? "";

  const updateSettings = (updater: (prev: CodeEditorSettings) => CodeEditorSettings): void => {
    setSettings((prev) => saveCodeEditorSettings(updater(prev)));
  };

  const refreshSecretStatus = async (): Promise<void> => {
    if (!resolvedInvoke) return;
    try {
      const result = await resolvedInvoke<InlineAiSecretStatusMap>(ch.aiSecretStatus);
      if (result && typeof result === "object") {
        setSecretStatus(result);
      }
    } catch {
      // ignore refresh failures; explicit action already reported status
    }
  };

  const handleSelectProvider = (nextProvider: InlineAiProvider): void => {
    setApiKeyDraft("");
    setSecretFeedback(null);
    updateSettings((prev) => ({ ...prev, inlineAiProvider: nextProvider }));
  };

  const handleSaveApiKey = async (): Promise<void> => {
    const trimmed = apiKeyDraft.trim();
    if (!trimmed) {
      setSecretFeedback({ kind: "error", text: t.keyEmptyError });
      return;
    }
    if (!resolvedInvoke) {
      setSecretFeedback({ kind: "error", text: t.bridgeUnavailable });
      return;
    }
    setSecretBusy("save");
    setSecretFeedback(null);
    try {
      await resolvedInvoke<boolean>(ch.aiSecretSet, {
        provider,
        apiKey: trimmed,
      });
      setApiKeyDraft("");
      setSecretFeedback({ kind: "ok", text: t.savedKeyMsg });
      await refreshSecretStatus();
    } catch (error) {
      setSecretFeedback({ kind: "error", text: errorText(error) });
    } finally {
      setSecretBusy(null);
    }
  };

  const handleClearApiKey = async (): Promise<void> => {
    if (!resolvedInvoke) {
      setSecretFeedback({ kind: "error", text: t.bridgeUnavailable });
      return;
    }
    setSecretBusy("clear");
    setSecretFeedback(null);
    try {
      await resolvedInvoke<boolean>(ch.aiSecretClear, { provider });
      setApiKeyDraft("");
      setSecretFeedback({ kind: "ok", text: t.clearedKeyMsg });
      await refreshSecretStatus();
    } catch (error) {
      setSecretFeedback({ kind: "error", text: errorText(error) });
    } finally {
      setSecretBusy(null);
    }
  };

  const handleTodoTagsChange = (raw: string): void => {
    setTodoTagsDraft(raw);
    const parsed = raw
      .split(/[,，]/u)
      .map((item) => item.trim())
      .filter(Boolean);
    if (parsed.length > 0) {
      updateSettings((prev) => ({ ...prev, todoTags: parsed }));
    }
  };

  const handleTodoTagsBlur = (): void => {
    const parsed = todoTagsDraft
      .split(/[,，]/u)
      .map((item) => item.trim())
      .filter(Boolean);
    const effective = parsed.length > 0 ? parsed : [...defaultCodeEditorSettings.todoTags];
    updateSettings((prev) => ({ ...prev, todoTags: effective }));
    setTodoTagsDraft(effective.join(", "));
  };

  const providerLabel = (id: InlineAiProvider): string =>
    id === "custom" ? t.customProvider : INLINE_AI_PROVIDER_META[id].label;

  const statusChip =
    currentSecret?.source === "keychain" ? (
      <span className="settings-chip settings-chip--ok">
        <span className="settings-dot settings-dot--ok" aria-hidden="true" />
        {t.statusKeychain}
      </span>
    ) : currentSecret?.source === "env" ? (
      <span className="settings-chip settings-chip--blue">
        <span className="settings-dot settings-dot--busy" aria-hidden="true" />
        {t.statusEnv}
      </span>
    ) : (
      <span className="settings-chip settings-chip--warn">{t.statusNone}</span>
    );

  return (
    <>
      <h3 className="settings-section-title">{t.aiSection}</h3>
      <div className="settings-box">
        <div className="settings-row settings-row--stack">
          <span style={{ display: "grid", gap: 2 }}>
            <strong>{t.transportLabel}</strong>
            <small>{t.transportHint}</small>
          </span>
          <div
            className="settings-segmented"
            role="radiogroup"
            aria-label={t.transportLabel}
            style={{ width: "fit-content", maxWidth: "100%", flexWrap: "wrap" }}
          >
            {(
              [
                ["api", t.transportApi],
                ["agent", t.transportAgent],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={settings.inlineAiTransport === value}
                className={settings.inlineAiTransport === value ? "active" : undefined}
                onClick={() => updateSettings((prev) => ({ ...prev, inlineAiTransport: value }))}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {settings.inlineAiTransport === "api" ? (
          <div className="settings-row settings-row--stack">
            <span style={{ display: "grid", gap: 2 }}>
              <strong>{t.defaultModeLabel}</strong>
              <small>{t.defaultModeHint}</small>
            </span>
            <div
              className="settings-segmented"
              role="radiogroup"
              aria-label={t.defaultModeLabel}
              style={{ width: "fit-content", maxWidth: "100%", flexWrap: "wrap" }}
            >
              {(
                [
                  ["ask", t.defaultModeAsk],
                  ["edit", t.defaultModeEdit],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={settings.inlineAiDefaultMode === value}
                  className={settings.inlineAiDefaultMode === value ? "active" : undefined}
                  onClick={() =>
                    updateSettings((prev) => ({ ...prev, inlineAiDefaultMode: value }))
                  }
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        ) : null}
      </div>

      <h3 className="settings-section-title">{t.directModelSection}</h3>
      <div className="settings-box">
        <div className="settings-row settings-row--stack">
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
            <span style={{ display: "grid", gap: 2 }}>
              <strong>{t.providerLabel}</strong>
              <small>{t.providerHint}</small>
            </span>
            {statusChip}
          </div>
          <div
            role="radiogroup"
            aria-label={t.providerLabel}
            style={{ display: "flex", flexWrap: "wrap", gap: 8 }}
          >
            {INLINE_AI_PROVIDERS.map((id) => {
              const selected = id === provider;
              const configured = Boolean(secretStatus?.[id]?.configured);
              return (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className={`settings-button settings-button--small${selected ? " settings-button--primary" : ""}`}
                  onClick={() => handleSelectProvider(id)}
                >
                  {configured ? (
                    <span
                      className="settings-dot settings-dot--ok"
                      aria-hidden="true"
                      style={selected ? { background: "currentColor" } : undefined}
                    />
                  ) : null}
                  {providerLabel(id)}
                </button>
              );
            })}
          </div>
        </div>

        <div className="settings-row settings-row--stack">
          <span style={{ display: "grid", gap: 2 }}>
            <strong>{t.modelLabel}</strong>
            <small>{t.modelHint}</small>
          </span>
          <input
            type="text"
            className="settings-input mono"
            aria-label={t.modelLabel}
            value={currentModel}
            placeholder={meta.defaultModel || t.modelPlaceholder}
            onChange={(event) => {
              const nextModel = event.target.value;
              updateSettings((prev) => ({
                ...prev,
                inlineAiModels: { ...prev.inlineAiModels, [provider]: nextModel },
              }));
            }}
          />
          {meta.suggestedModels.length > 0 ? (
            <div className="settings-list__chips">
              {meta.suggestedModels.map((suggested) => {
                const active = currentModel === suggested;
                return (
                  <button
                    key={suggested}
                    type="button"
                    className={`settings-chip settings-chip--button mono${active ? " settings-chip--blue" : ""}`}
                    onClick={() =>
                      updateSettings((prev) => ({
                        ...prev,
                        inlineAiModels: { ...prev.inlineAiModels, [provider]: suggested },
                      }))
                    }
                  >
                    {suggested}
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>

        <div className="settings-row settings-row--stack">
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
            <span style={{ display: "grid", gap: 2 }}>
              <strong>{t.baseUrlLabel}</strong>
              <small>{t.baseUrlHint}</small>
            </span>
            {meta.defaultBaseUrl && currentBaseUrl !== meta.defaultBaseUrl ? (
              <button
                type="button"
                className="settings-button settings-button--small"
                onClick={() =>
                  updateSettings((prev) => ({
                    ...prev,
                    inlineAiBaseUrls: { ...prev.inlineAiBaseUrls, [provider]: meta.defaultBaseUrl },
                  }))
                }
              >
                {t.resetUrl}
              </button>
            ) : null}
          </div>
          <input
            type="url"
            className="settings-input mono"
            aria-label={t.baseUrlLabel}
            value={currentBaseUrl}
            placeholder={meta.defaultBaseUrl || t.baseUrlPlaceholder}
            onChange={(event) => {
              const nextUrl = event.target.value;
              updateSettings((prev) => ({
                ...prev,
                inlineAiBaseUrls: { ...prev.inlineAiBaseUrls, [provider]: nextUrl },
              }));
            }}
          />
        </div>

        <div className="settings-row settings-row--stack">
          <span style={{ display: "grid", gap: 2 }}>
            <strong>{t.apiKeyLabel}</strong>
            <small>{t.apiKeyHint(meta.envVar)}</small>
          </span>
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            <input
              type="password"
              className="settings-input mono"
              style={{ flex: "1 1 220px", minWidth: 0 }}
              aria-label={t.apiKeyLabel}
              autoComplete="off"
              spellCheck={false}
              value={apiKeyDraft}
              placeholder={t.apiKeyPlaceholder}
              disabled={secretBusy !== null}
              onChange={(event) => {
                setApiKeyDraft(event.target.value);
                if (secretFeedback) setSecretFeedback(null);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void handleSaveApiKey();
                }
              }}
            />
            <button
              type="button"
              className="settings-button settings-button--primary"
              disabled={secretBusy !== null || !resolvedInvoke}
              onClick={() => void handleSaveApiKey()}
            >
              {secretBusy === "save" ? t.savingKey : t.saveKey}
            </button>
            <button
              type="button"
              className="settings-button settings-button--danger"
              disabled={secretBusy !== null || !resolvedInvoke}
              onClick={() => void handleClearApiKey()}
            >
              {secretBusy === "clear" ? t.clearingKey : t.clearKey}
            </button>
          </div>
          {secretFeedback ? (
            <p
              className={
                secretFeedback.kind === "ok"
                  ? "settings-list__note settings-list__note--ok"
                  : "settings-list__error"
              }
              style={{ padding: 0 }}
              role={secretFeedback.kind === "ok" ? "status" : "alert"}
            >
              {secretFeedback.text}
            </p>
          ) : null}
        </div>
        <ProviderChecks key={provider} language={language} invoke={resolvedInvoke}
          provider={provider} model={currentModel} baseUrl={currentBaseUrl} apiKeyOverride={apiKeyDraft.trim() || undefined}
          onSelect={model => updateSettings(prev => ({ ...prev, inlineAiModels: { ...prev.inlineAiModels, [provider]: model } }))} />
      </div>

      <LanguageServerSettings language={language} invoke={resolvedInvoke} hostId={hostId} workspacePath={workspacePath}
        settings={settings} updateSettings={updateSettings} />

      <h3 className="settings-section-title">{zh ? "语音输入" : "Voice input"}</h3>
      <div className="settings-box">
        <label className="settings-row settings-row--switch">
          <span><strong>{zh ? "启用语音输入插件" : "Enable voice input plugin"}</strong>
            <small>{zh ? "在代码工作台中提供语音输入。" : "Make voice input available in the code workbench."}</small></span>
          <input type="checkbox" role="switch" checked={settings.voicePluginEnabled} onChange={event => {
            const checked = event.currentTarget.checked;
            updateSettings(prev => ({ ...prev, voicePluginEnabled: checked }));
          }} />
        </label>
      </div>

      <h3 className="settings-section-title">{t.editorSection}</h3>
      <div className="settings-box">
        <div className="settings-row">
          <span>
            <strong>{t.fontSize}</strong>
            <small>{t.fontSizeHint}</small>
          </span>
          <div className="settings-row__actions">
            <button
              type="button"
              className="settings-button settings-button--small"
              aria-label={zh ? "减小字号" : "Decrease font size"}
              disabled={settings.fontSize <= 11}
              onClick={() =>
                updateSettings((prev) => ({ ...prev, fontSize: Math.max(11, prev.fontSize - 1) }))
              }
            >
              −
            </button>
            <input
              type="number"
              className="settings-input"
              aria-label={t.fontSize}
              min={11}
              max={22}
              value={settings.fontSize}
              style={{ width: 68, textAlign: "center" }}
              onChange={(event) => {
                const parsed = Number(event.target.value);
                if (Number.isFinite(parsed)) {
                  updateSettings((prev) => ({
                    ...prev,
                    fontSize: Math.max(11, Math.min(22, Math.round(parsed))),
                  }));
                }
              }}
            />
            <button
              type="button"
              className="settings-button settings-button--small"
              aria-label={zh ? "增大字号" : "Increase font size"}
              disabled={settings.fontSize >= 22}
              onClick={() =>
                updateSettings((prev) => ({ ...prev, fontSize: Math.min(22, prev.fontSize + 1) }))
              }
            >
              +
            </button>
            <span className="settings-hint">px</span>
          </div>
        </div>

        <div className="settings-row">
          <span>
            <strong>{t.tabSize}</strong>
            <small>{t.tabSizeHint}</small>
          </span>
          <div className="settings-segmented" role="radiogroup" aria-label={t.tabSize}>
            {([2, 4] as const).map((size) => (
              <button
                key={size}
                type="button"
                role="radio"
                aria-checked={settings.tabSize === size}
                className={settings.tabSize === size ? "active" : undefined}
                onClick={() => updateSettings((prev) => ({ ...prev, tabSize: size }))}
              >
                {t.spaces(size)}
              </button>
            ))}
          </div>
        </div>

        <label className="settings-row settings-row--switch">
          <span>
            <strong>{t.autoSave}</strong>
            <small>{t.autoSaveHint}</small>
          </span>
          <input
            type="checkbox"
            role="switch"
            aria-label={t.autoSave}
            checked={settings.autoSave}
            onChange={(event) => updateSettings((prev) => ({ ...prev, autoSave: event.target.checked }))}
          />
        </label>

        <div className="settings-row">
          <span>
            <strong>{t.renderWhitespace}</strong>
            <small>{t.renderWhitespaceHint}</small>
          </span>
          <div className="settings-segmented" role="radiogroup" aria-label={t.renderWhitespace}>
            {(
              [
                ["none", t.wsNone],
                ["selection", t.wsSelection],
                ["all", t.wsAll],
              ] as const
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={settings.renderWhitespace === mode}
                className={settings.renderWhitespace === mode ? "active" : undefined}
                onClick={() => updateSettings((prev) => ({ ...prev, renderWhitespace: mode }))}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <h3 className="settings-section-title">{t.gitSection}</h3>
      <div className="settings-box">
        <label className="settings-row settings-row--switch">
          <span>
            <strong>{t.diffHideUnchanged}</strong>
            <small>{t.diffHideUnchangedHint}</small>
          </span>
          <input
            type="checkbox"
            role="switch"
            aria-label={t.diffHideUnchanged}
            checked={settings.diffHideUnchanged}
            onChange={(event) =>
              updateSettings((prev) => ({ ...prev, diffHideUnchanged: event.target.checked }))
            }
          />
        </label>

        <label className="settings-row settings-row--switch">
          <span>
            <strong>{t.diffIgnoreTrimWhitespace}</strong>
            <small>{t.diffIgnoreTrimWhitespaceHint}</small>
          </span>
          <input
            type="checkbox"
            role="switch"
            aria-label={t.diffIgnoreTrimWhitespace}
            checked={settings.diffIgnoreTrimWhitespace}
            onChange={(event) =>
              updateSettings((prev) => ({ ...prev, diffIgnoreTrimWhitespace: event.target.checked }))
            }
          />
        </label>

        <label className="settings-row settings-row--switch">
          <span>
            <strong>{t.showInlineBlame}</strong>
            <small>{t.showInlineBlameHint}</small>
          </span>
          <input
            type="checkbox"
            role="switch"
            aria-label={t.showInlineBlame}
            checked={settings.showInlineBlame}
            onChange={(event) =>
              updateSettings((prev) => ({ ...prev, showInlineBlame: event.target.checked }))
            }
          />
        </label>

        <label className="settings-row settings-row--switch">
          <span>
            <strong>{t.showGitGutter}</strong>
            <small>{t.showGitGutterHint}</small>
          </span>
          <input
            type="checkbox"
            role="switch"
            aria-label={t.showGitGutter}
            checked={settings.showGitGutter}
            onChange={(event) =>
              updateSettings((prev) => ({ ...prev, showGitGutter: event.target.checked }))
            }
          />
        </label>

        <div className="settings-row settings-row--stack">
          <span style={{ display: "grid", gap: 2 }}>
            <strong>{t.todoTags}</strong>
            <small>{t.todoTagsHint}</small>
          </span>
          <input
            type="text"
            className="settings-input mono"
            aria-label={t.todoTags}
            value={todoTagsDraft}
            placeholder="TODO, FIXME, BUG, HACK, XXX"
            onChange={(event) => handleTodoTagsChange(event.target.value)}
            onBlur={handleTodoTagsBlur}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                handleTodoTagsBlur();
              }
            }}
          />
        </div>
      </div>

      <section className="settings-shortcuts" aria-label={t.shortcutsSection}>
        <div className="settings-section-heading" style={{ flexWrap: "wrap", alignItems: "center" }}>
          <h3 className="settings-section-title">{t.shortcutsSection}</h3>
          <div className="settings-row__actions">
            <div
              className="settings-segmented"
              role="radiogroup"
              aria-label={t.shortcutPresetLabel}
            >
              <button
                type="button"
                role="radio"
                aria-checked={settings.keyPreset === "personal"}
                className={settings.keyPreset === "personal" ? "active" : undefined}
                onClick={() => applyPreset("personal")}
              >
                {t.presetPersonal}
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={settings.keyPreset === "vscode"}
                className={settings.keyPreset === "vscode" ? "active" : undefined}
                onClick={() => applyPreset("vscode")}
              >
                {t.presetVscode}
              </button>
            </div>
            <button
              type="button"
              className="settings-button settings-button--small"
              disabled={!codeShortcutsModified}
              onClick={resetCodeShortcuts}
            >
              {t.resetShortcuts}
            </button>
          </div>
        </div>
        <div className="settings-box">
          {CODE_SHORTCUT_ACTIONS.map((action) => {
            const labelInfo = CODE_SHORTCUT_LABELS[action];
            const combo = settings.shortcuts[action];
            const recording = recordingAction === action;
            const conflictingActions = codeShortcutConflicts.get(action);
            const conflictNames = conflictingActions
              ?.map((other) => CODE_SHORTCUT_LABELS[other][language])
              .join(zh ? "、" : ", ");
            return (
              <div key={action} className="settings-row">
                <span>
                  <strong>{labelInfo[language]}</strong>
                  {labelInfo.hint ? <small>{labelInfo.hint[language]}</small> : null}
                  {conflictNames ? (
                    <small>
                      <span className="settings-chip settings-chip--warn" role="alert">
                        {t.shortcutConflict(conflictNames)}
                      </span>
                    </small>
                  ) : null}
                </span>
                <div className="settings-row__actions">
                  <kbd className="settings-kbd">{formatShortcutCombo(combo)}</kbd>
                  <button
                    type="button"
                    className={`settings-button settings-button--small${recording ? " settings-button--primary" : ""}`}
                    aria-pressed={recording}
                    data-block-command-palette={recording || undefined}
                    onClick={() => setRecordingAction(recording ? null : action)}
                  >
                    {recording ? t.recordingShortcut : t.editShortcut}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </>
  );
}

function ProviderChecks({ language, invoke, provider, model, baseUrl, apiKeyOverride, onSelect }: InlineAiTestRequest & {
  language: Language; invoke?: Invoke; onSelect(model: string): void;
}) {
  const zh = language === "zh-CN";
  const [busy, setBusy] = useState<"test" | "models" | null>(null);
  const [feedback, setFeedback] = useState<{ text: string; ok: boolean } | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const requestId = useRef(0);
  useEffect(() => {
    setFeedback(null);
    setBusy(null);
    setModels([]);
    return () => { requestId.current++; };
  }, [invoke, provider, baseUrl, apiKeyOverride]);
  useEffect(() => { setFeedback(null); }, [model]);

  async function check(kind: "test" | "models") {
    if (!invoke) return;
    const id = ++requestId.current;
    const request: InlineAiTestRequest = { provider, model, baseUrl, apiKeyOverride };
    setBusy(kind);
    setFeedback(null);
    try {
      if (kind === "test") {
        const result = await invoke<InlineAiTestResult>(ch.aiTestConnection, request);
        if (id !== requestId.current) return;
        const message = result.message || (result.ok ? (zh ? "连接成功" : "Connected") : (zh ? "连接失败" : "Connection failed"));
        setFeedback({ ok: result.ok, text: [result.model, message, `${result.latencyMs} ms`].filter(Boolean).join(" · ") });
      } else {
        const result = await invoke<InlineAiListModelsResult>(ch.aiListModels, request);
        if (id !== requestId.current) return;
        if (result.error) throw new Error(result.error);
        setModels([...new Set(result.models)]);
        if (!result.models.length) setFeedback({ ok: true, text: zh ? "提供商未返回模型" : "Provider returned no models" });
      }
    } catch (error) {
      if (id === requestId.current) setFeedback({ ok: false, text: errorText(error) });
    } finally {
      if (id === requestId.current) setBusy(null);
    }
  }
  return <div className="settings-row settings-row--stack">
    <div className="settings-row__actions">
      <button type="button" className="settings-button settings-button--small" disabled={!invoke || !!busy}
        onClick={() => void check("test")}>{busy === "test" ? (zh ? "测试中…" : "Testing…") : (zh ? "测试连接" : "Test connection")}</button>
      <button type="button" className="settings-button settings-button--small" disabled={!invoke || !!busy}
        onClick={() => void check("models")}>{busy === "models" ? (zh ? "拉取中…" : "Fetching…") : (zh ? "拉取模型列表" : "Fetch models")}</button>
    </div>
    {feedback && <small role={feedback.ok ? "status" : "alert"} style={{ color: feedback.ok ? "var(--mac-accent-text)" : "var(--mac-danger-text)" }}>{feedback.text}</small>}
    {models.length > 0 && <div className="settings-list__chips" aria-label={zh ? "提供商模型" : "Provider models"} style={{ maxHeight: 130, overflow: "auto" }}>
      {models.map(id => <button type="button" key={id} aria-pressed={model === id}
        className={`settings-chip settings-chip--button mono${model === id ? " settings-chip--blue" : ""}`} onClick={() => onSelect(id)}>{id}</button>)}
    </div>}
  </div>;
}

const languageNames: Record<LspLanguageId, string> = {
  cpp: "C/C++", python: "Python", java: "Java", typescript: "TypeScript/JS", go: "Go", rust: "Rust",
};

type ProbeWorkspace = Pick<LspWorkspaceRequest, "hostId" | "rootPath"> & { label: string };

async function settingsWorkspaces(invoke: Invoke): Promise<ProbeWorkspace[]> {
  const snapshot = await invoke<AppSnapshot>(ipcChannels.snapshotGet);
  const choices: ProbeWorkspace[] = [];
  const hosts = snapshot?.hosts ?? [];
  const local = hosts.find(({ host }) => isLocalHost(host, window.moshi?.localUser));
  for (const entry of local ? [local, ...hosts.filter(item => item !== local)] : hosts) {
    const roots = new Set(entry.sessions.flatMap(session => session.cwd?.startsWith("/") ? [session.cwd] : []));
    if (!roots.size && entry === local) {
      const home = await invoke<RemoteDirectoryListing>(ipcChannels.remoteDirectoryList, { hostId: entry.host.id });
      if (home?.path) roots.add(home.path);
    }
    for (const rootPath of roots) choices.push({ hostId: entry.host.id, rootPath, label: entry.host.displayName + " · " + rootPath });
  }
  return choices;
}

function PathSetting({ value, label, placeholder, onSave }: {
  value: string; label: string; placeholder: string; onSave(path: string): void;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => { setDraft(value); }, [value]);
  return <input type="text" className="settings-input mono" aria-label={label} placeholder={placeholder}
    value={draft} style={{ minWidth: 80, width: "100%" }} onChange={event => setDraft(event.target.value)}
    onBlur={() => { const path = draft.trim(); setDraft(path); if (path !== value) onSave(path); }}
    onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) event.currentTarget.blur(); }} />;
}

function LanguageServerSettings({ language, invoke, hostId, workspacePath, settings, updateSettings }: CodeEditorSettingsPageProps & {
  settings: CodeEditorSettings;
  updateSettings(updater: (previous: CodeEditorSettings) => CodeEditorSettings): void;
}) {
  const zh = language === "zh-CN";
  const [choices, setChoices] = useState<ProbeWorkspace[]>([]);
  const [choice, setChoice] = useState(0);
  const [statuses, setStatuses] = useState<LspServerStatusEntry[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const requestId = useRef(0);
  const context = choices[choice];
  // Normalization recreates the map on every settings save. Probe only when paths change.
  const pathsKey = JSON.stringify(settings.lspCustomPaths);
  const request = useMemo<LspWorkspaceRequest | undefined>(() => context && ({
    hostId: context.hostId, rootPath: context.rootPath, customPaths: JSON.parse(pathsKey),
    compileCommandsPath: settings.lspCompileCommandsPath,
  }), [context, pathsKey, settings.lspCompileCommandsPath]);

  useEffect(() => {
    let active = true;
    setChoice(0);
    setChoices([]);
    if (hostId && workspacePath) {
      setChoices([{ hostId, rootPath: workspacePath, label: workspacePath }]);
    } else if (invoke) {
      void settingsWorkspaces(invoke).then(items => { if (active) setChoices(items); })
        .catch(reason => { if (active) setError(errorText(reason)); });
    }
    return () => { active = false; };
  }, [hostId, workspacePath, invoke]);

  useEffect(() => {
    setStatuses([]);
    setError("");
    setBusy(false);
    if (!invoke || !request || !settings.lspEnabled) return;
    const id = ++requestId.current;
    setBusy(true);
    void invoke<LspServerStatusEntry[]>(ch.lspStatus, request).then(result => {
      if (id === requestId.current && Array.isArray(result)) setStatuses(result);
    }).catch(reason => { if (id === requestId.current) setError(errorText(reason)); })
      .finally(() => { if (id === requestId.current) setBusy(false); });
    const unsubscribe = window.moshi?.onSurfaceWorkbench?.(event => {
      if (event.type === "lsp-status" && event.hostId === request.hostId && event.rootPath === request.rootPath) setStatuses(event.statuses);
    });
    return () => { requestId.current++; unsubscribe?.(); };
  }, [request, invoke, settings.lspEnabled]);

  async function restart() {
    if (!invoke || !request) return;
    const id = ++requestId.current;
    setBusy(true);
    setError("");
    try {
      const result = await invoke<LspServerStatusEntry[]>(ch.lspRestart, request);
      if (id === requestId.current) setStatuses(result);
    } catch (reason) {
      if (id === requestId.current) setError(errorText(reason));
    } finally {
      if (id === requestId.current) setBusy(false);
    }
  }

  const enabledLabel = zh ? "启用语言服务器 (LSP)" : "Enable language servers (LSP)";
  const compileLabel = zh ? "compile_commands.json 路径" : "compile_commands.json path";
  return <>
    <h3 className="settings-section-title">{zh ? "语言服务器与索引" : "Language servers and indexing"}</h3>
    <div className="settings-box">
      <label className="settings-row settings-row--switch">
        <strong>{enabledLabel}</strong><input type="checkbox" role="switch" checked={settings.lspEnabled}
          onChange={event => { const checked = event.currentTarget.checked; updateSettings(prev => ({ ...prev, lspEnabled: checked })); }} />
      </label>
      <label className="settings-row settings-row--stack">
        <strong>{compileLabel}</strong>
        <PathSetting label={compileLabel} placeholder="build/compile_commands.json" value={settings.lspCompileCommandsPath}
          onSave={path => updateSettings(prev => ({ ...prev, lspCompileCommandsPath: path }))} />
      </label>
      <div className="settings-row settings-row--stack">
        <div className="settings-row__actions" style={{ flexWrap: "wrap" }}>
          {choices.length > 1 ? <select className="settings-input" aria-label={zh ? "检测工作区" : "Detection workspace"} value={choice}
            onChange={event => setChoice(Number(event.target.value))}>
            {choices.map((item, i) => <option key={i} value={i}>{item.label}</option>)}</select>
            : <small>{context?.label || (zh ? "没有可检测的工作区" : "No workspace available for detection")}</small>}
          <button type="button" className="settings-button settings-button--small" disabled={!context || !invoke || !settings.lspEnabled || busy}
            onClick={() => void restart()}>{busy ? (zh ? "检测中…" : "Detecting…") : (zh ? "重新检测 / 重启" : "Detect / restart")}</button>
        </div>
        <div style={{ overflowX: "auto" }}>
          <table className="code-settings-lsp">
            <thead><tr><th>{zh ? "语言" : "Language"}</th><th>{zh ? "服务器状态" : "Server status"}</th><th>{zh ? "自定义可执行路径" : "Executable override"}</th></tr></thead>
            <tbody>{LSP_LANGUAGE_IDS.map(lang => {
              const status = statuses.find(item => item.language === lang);
              return <tr key={lang}><th scope="row">{languageNames[lang]}</th><td>
                {status ? <><span style={{ color: status.available && !status.error ? "var(--mac-accent-text)" : "var(--mac-orange-text)" }}>
                  {status.available ? status.serverName + " · " + status.state : (zh ? "未找到" : "Missing")}</span>
                  <small>{status.error || (status.available ? status.command : status.installHint)}</small></>
                  : <span>{zh ? "未检测" : "Unchecked"}</span>}
              </td><td><PathSetting label={languageNames[lang] + (zh ? " 可执行文件路径" : " executable path")}
                value={settings.lspCustomPaths[lang]} placeholder={zh ? "自动检测" : "Auto-detect"}
                onSave={path => updateSettings(prev => ({ ...prev, lspCustomPaths: { ...prev.lspCustomPaths, [lang]: path } }))} /></td></tr>;
            })}</tbody>
          </table>
          <style>{`
            .code-settings-lsp { width:100%; border-collapse:collapse; text-align:left; font:12px var(--mac-font); color:var(--mac-text); }
            .code-settings-lsp th,.code-settings-lsp td { border-bottom:1px solid var(--mac-separator); padding:5px; }
            .code-settings-lsp thead { color:var(--mac-secondary); }
            .code-settings-lsp tbody th { white-space:nowrap; }
            .code-settings-lsp td small { display:block; font-size:10px; overflow-wrap:anywhere; color:var(--mac-secondary); }
          `}</style>
        </div>
        {error && <small role="alert" style={{ color: "var(--mac-danger-text)" }}>{error}</small>}
      </div>
    </div>
  </>;
}
