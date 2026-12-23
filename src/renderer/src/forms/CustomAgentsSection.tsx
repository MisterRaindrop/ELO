import { useEffect, useId, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import { t } from "../../../shared/i18n";
import { SettingsGroupCard, SettingsSegmented } from "./orca-settings-controls";

export type CustomAgentProtocol = "cli" | "acp" | "openai-compatible";

export interface CustomAgentRecord {
  id: string;
  displayName: string;
  protocol: CustomAgentProtocol;
  command?: string;
  args?: string[];
  baseUrl?: string;
  model?: string;
  envKeys?: string[];
  apiKeyEnv?: string;
}

export type CustomAgentsInvoke = <T>(channel: string, payload?: unknown) => Promise<T>;

export interface CustomAgentsSectionProps {
  language: Language;
  invoke?: CustomAgentsInvoke;
}

const CUSTOM_AGENT_CHANNELS = {
  list: "customAgents:list",
  upsert: "customAgents:upsert",
  remove: "customAgents:remove",
} as const;

interface AgentDraft {
  id: string;
  displayName: string;
  protocol: CustomAgentProtocol;
  command: string;
  argsText: string;
  baseUrl: string;
  model: string;
  envKeysText: string;
  apiKeyEnv: string;
}

const EMPTY_DRAFT: AgentDraft = {
  id: "",
  displayName: "",
  protocol: "cli",
  command: "",
  argsText: "",
  baseUrl: "",
  model: "",
  envKeysText: "",
  apiKeyEnv: "",
};

const AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,47}$/u;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;

const bridgeInvoke: CustomAgentsInvoke = async (channel, payload) => window.moshi.invoke(channel, payload);

function resolveInvoke(invoke?: CustomAgentsInvoke): CustomAgentsInvoke | undefined {
  if (invoke) return invoke;
  if (typeof window !== "undefined" && typeof window.moshi?.invoke === "function") {
    return bridgeInvoke;
  }
  return undefined;
}

function errorText(reason: unknown): string {
  const raw = reason instanceof Error ? reason.message : String(reason);
  return raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");
}

function isCustomAgentRecord(value: unknown): value is CustomAgentRecord {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.displayName === "string" &&
    (candidate.protocol === "cli" || candidate.protocol === "acp" || candidate.protocol === "openai-compatible")
  );
}

function isCustomAgentList(value: unknown): value is CustomAgentRecord[] {
  return Array.isArray(value) && value.every(isCustomAgentRecord);
}

function parseListTokens(raw: string): string[] {
  return raw
    .split(/[\n,]+/u)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export type ParsedArgsResult =
  | { ok: true; args: string[] }
  | { ok: false; error: "unterminated-quote" };

export function parseArgsText(raw: string): ParsedArgsResult {
  const args: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let index = 0; index < raw.length; index += 1) {
    const ch = raw[index]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === "\\" && index + 1 < raw.length) {
        const next = raw[index + 1]!;
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          index += 1;
          continue;
        }
      }
      current += ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (inToken) {
        args.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    inToken = true;
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "\\" && index + 1 < raw.length) {
      current += raw[index + 1]!;
      index += 1;
      continue;
    }
    current += ch;
  }

  if (quote !== null) {
    return { ok: false, error: "unterminated-quote" };
  }
  if (inToken) {
    args.push(current);
  }
  return { ok: true, args };
}

export function formatArgsText(args: readonly string[]): string {
  return args
    .map((arg) => {
      if (arg.length === 0) return '""';
      if (!/[\s'"\\]/u.test(arg)) return arg;
      const escaped = arg.replace(/([\\"$`])/gu, "\\$1");
      return `"${escaped}"`;
    })
    .join(" ");
}

const copy = {
  "zh-CN": {
    title: "自定义 Agent",
    description: "在运行时注册额外的 CLI、ACP 或 OpenAI 兼容 Agent，无需修改应用内置列表。",
    add: "添加自定义 Agent",
    edit: "编辑",
    empty: "还没有自定义 Agent。点击右上角「添加自定义 Agent」以注册。",
    unavailable: "当前环境暂不支持自定义 Agent 管理。",
    formNewTitle: "添加自定义 Agent",
    formEditTitle: (name: string) => `编辑 ${name}`,
    idLabel: "Agent ID",
    idPlaceholder: "例如 my-codex",
    displayNameLabel: "显示名称",
    displayNamePlaceholder: "例如 Internal Coder",
    protocolLabel: "协议类型",
    protocolCli: "CLI",
    protocolAcp: "ACP",
    protocolOpenAi: "OpenAI 兼容",
    commandLabel: "启动命令",
    commandPlaceholder: "例如 /usr/local/bin/my-agent",
    argsLabel: "额外参数",
    argsPlaceholder: '以空格分隔，带空格参数可用引号，例如 --prompt "hello world"',
    baseUrlLabel: "接口地址 (Base URL)",
    baseUrlPlaceholder: "例如 https://api.example.com/v1",
    modelLabel: "默认模型",
    modelPlaceholder: "例如 gpt-4.1 或 deepseek-chat",
    envKeysLabel: "透传环境变量名",
    envKeysPlaceholder: "以逗号或换行分隔，例如 MY_AGENT_API_KEY, ORG_ID",
    envKeysHint: "仅保存环境变量名称，不在此处存储任何密钥值。",
    apiKeyEnvLabel: "API 密钥环境变量名",
    apiKeyEnvPlaceholder: "例如 OPENAI_API_KEY（可选，仅填单个变量名）",
    apiKeyEnvHint: "仅保存单个环境变量名称，不在此处存储任何密钥值。",
    saved: "自定义 Agent 已保存",
    removed: (name: string) => `已移除 ${name}`,
    errIdRequired: "请填写有效的 Agent ID（2-48 位，以小写字母或数字开头，仅支持小写字母、数字和连字符 -）。",
    errNameRequired: "请填写显示名称。",
    errCommandRequired: "CLI / ACP 协议需要填写启动命令。",
    errArgsInvalid: "额外参数中的引号未闭合，请检查后重试。",
    errBaseUrlInvalid: "OpenAI 兼容协议需要填写以 http:// 或 https:// 开头的接口地址。",
    errEnvKeyInvalid: (key: string) => `环境变量名「${key}」格式无效。`,
    errApiKeyEnvInvalid: (key: string) => `API 密钥环境变量名「${key}」格式无效（仅支持单个合法环境变量名）。`,
  },
  en: {
    title: "Custom agents",
    description: "Register additional runtime agents over CLI, ACP, or OpenAI-compatible endpoints without rebuilding ELO.",
    add: "Add custom agent",
    edit: "Edit",
    empty: "No custom agents registered yet. Click “Add custom agent” to register one.",
    unavailable: "Custom agent management is unavailable in this environment.",
    formNewTitle: "Add custom agent",
    formEditTitle: (name: string) => `Edit ${name}`,
    idLabel: "Agent ID",
    idPlaceholder: "e.g. my-codex",
    displayNameLabel: "Display name",
    displayNamePlaceholder: "e.g. Internal Coder",
    protocolLabel: "Protocol",
    protocolCli: "CLI",
    protocolAcp: "ACP",
    protocolOpenAi: "OpenAI-compatible",
    commandLabel: "Command",
    commandPlaceholder: "e.g. /usr/local/bin/my-agent",
    argsLabel: "Arguments",
    argsPlaceholder: 'Space-separated; quote args with spaces, e.g. --prompt "hello world"',
    baseUrlLabel: "Base URL",
    baseUrlPlaceholder: "e.g. https://api.example.com/v1",
    modelLabel: "Model",
    modelPlaceholder: "e.g. gpt-4.1 or deepseek-chat",
    envKeysLabel: "Environment variable names",
    envKeysPlaceholder: "Comma or newline separated, e.g. MY_AGENT_API_KEY, ORG_ID",
    envKeysHint: "Only variable names are stored here; never enter secret values.",
    apiKeyEnvLabel: "API key environment variable",
    apiKeyEnvPlaceholder: "e.g. OPENAI_API_KEY (optional, single variable name)",
    apiKeyEnvHint: "Only a single variable name is stored here; never enter secret values.",
    saved: "Custom agent saved",
    removed: (name: string) => `Removed ${name}`,
    errIdRequired: "Enter a valid Agent ID (2–48 characters, starting with a lowercase letter or digit; lowercase letters, digits, and hyphens - only).",
    errNameRequired: "Enter a display name.",
    errCommandRequired: "CLI and ACP agents require a command.",
    errArgsInvalid: "Arguments contain an unclosed quote.",
    errBaseUrlInvalid: "OpenAI-compatible agents require an http:// or https:// Base URL.",
    errEnvKeyInvalid: (key: string) => `Environment variable name “${key}” is invalid.`,
    errApiKeyEnvInvalid: (key: string) => `API key environment variable “${key}” is invalid (enter a single valid variable name).`,
  },
} as const;

function protocolBadge(language: Language, protocol: CustomAgentProtocol): string {
  const c = copy[language];
  if (protocol === "acp") return c.protocolAcp;
  if (protocol === "openai-compatible") return c.protocolOpenAi;
  return c.protocolCli;
}

/** Runtime custom agent registry (CLI / ACP / OpenAI-compatible). */
export function CustomAgentsSection({
  language,
  invoke,
}: CustomAgentsSectionProps): React.JSX.Element {
  const c = copy[language];
  const caller = resolveInvoke(invoke);
  const idPrefix = useId();
  const [agents, setAgents] = useState<CustomAgentRecord[]>([]);
  const [loading, setLoading] = useState(Boolean(caller));
  const [unavailable, setUnavailable] = useState(!caller);
  const [busy, setBusy] = useState(false);
  const [editingMode, setEditingMode] = useState<"closed" | "new" | "edit">("closed");
  const [draft, setDraft] = useState<AgentDraft>(EMPTY_DRAFT);
  const [formError, setFormError] = useState("");
  const [statusMessage, setStatusMessage] = useState("");
  const [pageError, setPageError] = useState("");
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    if (!caller) {
      setLoading(false);
      setUnavailable(true);
      return () => {
        aliveRef.current = false;
      };
    }

    setLoading(true);
    setUnavailable(false);
    setPageError("");

    void caller<unknown>(CUSTOM_AGENT_CHANNELS.list).then(
      (result) => {
        if (!aliveRef.current) return;
        if (isCustomAgentList(result)) {
          setAgents(result);
          setUnavailable(false);
        } else {
          setUnavailable(true);
        }
        setLoading(false);
      },
      () => {
        if (!aliveRef.current) return;
        setUnavailable(true);
        setLoading(false);
      },
    );

    return () => {
      aliveRef.current = false;
    };
  }, [caller]);

  const startNew = (): void => {
    setDraft(EMPTY_DRAFT);
    setFormError("");
    setPageError("");
    setStatusMessage("");
    setEditingMode("new");
  };

  const startEdit = (agent: CustomAgentRecord): void => {
    setDraft({
      id: agent.id,
      displayName: agent.displayName,
      protocol: agent.protocol,
      command: agent.command ?? "",
      argsText: formatArgsText(agent.args ?? []),
      baseUrl: agent.baseUrl ?? "",
      model: agent.model ?? "",
      envKeysText: (agent.envKeys ?? []).join(", "),
      apiKeyEnv: agent.apiKeyEnv ?? "",
    });
    setFormError("");
    setPageError("");
    setStatusMessage("");
    setEditingMode("edit");
  };

  const cancelEdit = (): void => {
    setEditingMode("closed");
    setFormError("");
  };

  const submitDraft = async (): Promise<void> => {
    if (!caller || unavailable) return;
    const trimmedId = draft.id.trim();
    const trimmedName = draft.displayName.trim();
    if (!trimmedId || !AGENT_ID_PATTERN.test(trimmedId)) {
      setFormError(c.errIdRequired);
      return;
    }
    if (!trimmedName) {
      setFormError(c.errNameRequired);
      return;
    }

    const record: CustomAgentRecord = {
      id: trimmedId,
      displayName: trimmedName,
      protocol: draft.protocol,
    };

    if (draft.protocol === "openai-compatible") {
      const baseUrl = draft.baseUrl.trim();
      if (!/^https?:\/\/\S+$/iu.test(baseUrl)) {
        setFormError(c.errBaseUrlInvalid);
        return;
      }
      const model = draft.model.trim();
      if (!model) {
        setFormError(language === "en" ? "Model ID is required for OpenAI-compatible agents." : "OpenAI 兼容协议需要填写模型 ID。");
        return;
      }
      const apiKeyEnv = draft.apiKeyEnv.trim();
      if (apiKeyEnv && !ENV_KEY_PATTERN.test(apiKeyEnv)) {
        setFormError(c.errApiKeyEnvInvalid(apiKeyEnv));
        return;
      }
      record.baseUrl = baseUrl;
      record.model = model;
      if (apiKeyEnv) record.apiKeyEnv = apiKeyEnv;
    } else {
      const command = draft.command.trim();
      if (!command) {
        setFormError(c.errCommandRequired);
        return;
      }
      const parsedArgs = parseArgsText(draft.argsText);
      if (!parsedArgs.ok) {
        setFormError(c.errArgsInvalid);
        return;
      }
      const envKeys = parseListTokens(draft.envKeysText);
      for (const key of envKeys) {
        if (!ENV_KEY_PATTERN.test(key)) {
          setFormError(c.errEnvKeyInvalid(key));
          return;
        }
      }
      record.command = command;
      if (parsedArgs.args.length > 0) record.args = parsedArgs.args;
      if (envKeys.length > 0) record.envKeys = envKeys;
    }

    setBusy(true);
    setFormError("");
    setPageError("");
    setStatusMessage("");
    try {
      const updated = await caller<unknown>(CUSTOM_AGENT_CHANNELS.upsert, record);
      if (!aliveRef.current) return;
      if (isCustomAgentList(updated)) {
        setAgents(updated);
      } else {
        setAgents((prev) => {
          const exists = prev.some((item) => item.id === record.id);
          return exists ? prev.map((item) => (item.id === record.id ? record : item)) : [...prev, record];
        });
      }
      setEditingMode("closed");
      setStatusMessage(c.saved);
    } catch (reason) {
      if (!aliveRef.current) return;
      setFormError(errorText(reason));
    } finally {
      if (aliveRef.current) setBusy(false);
    }
  };

  const removeAgent = async (agent: CustomAgentRecord): Promise<void> => {
    if (!caller || unavailable) return;
    setBusy(true);
    setPageError("");
    setStatusMessage("");
    try {
      const updated = await caller<unknown>(CUSTOM_AGENT_CHANNELS.remove, { id: agent.id });
      if (!aliveRef.current) return;
      if (isCustomAgentList(updated)) {
        setAgents(updated);
      } else {
        setAgents((prev) => prev.filter((item) => item.id !== agent.id));
      }
      if (editingMode === "edit" && draft.id === agent.id) {
        setEditingMode("closed");
      }
      setStatusMessage(c.removed(agent.displayName));
    } catch (reason) {
      if (!aliveRef.current) return;
      setPageError(errorText(reason));
    } finally {
      if (aliveRef.current) setBusy(false);
    }
  };

  return (
    <div className="phase2-section" role="region" aria-label={c.title}>
      <SettingsGroupCard
        title={c.title}
        description={c.description}
        action={
          !unavailable && !loading && editingMode === "closed" ? (
            <button
              type="button"
              className="settings-button settings-button--primary settings-button--small"
              disabled={busy}
              onClick={startNew}
            >
              {c.add}
            </button>
          ) : null
        }
      >
        {loading ? (
          <div className="orca-settings-block">
            <p className="settings-hint" role="status">{t(language, "app.loading")}</p>
          </div>
        ) : unavailable ? (
          <div className="orca-settings-block">
            <p className="settings-hint" role="status">{c.unavailable}</p>
          </div>
        ) : (
          <>
            {pageError ? (
              <div className="orca-settings-block">
                <p className="orca-settings-error" role="alert">
                  {t(language, "app.error")}: {pageError}
                </p>
              </div>
            ) : null}

            {statusMessage && !pageError ? (
              <div className="orca-settings-block">
                <p className="settings-hint settings-list__note--ok" role="status">{statusMessage}</p>
              </div>
            ) : null}

            {editingMode !== "closed" ? (
              <form
                className="orca-settings-block phase2-agent-form"
                aria-label={editingMode === "new" ? c.formNewTitle : c.formEditTitle(draft.displayName || draft.id)}
                onSubmit={(event) => {
                  event.preventDefault();
                  void submitDraft();
                }}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    cancelEdit();
                  }
                }}
              >
                <div className="phase2-agent-form__head">
                  <strong>{editingMode === "new" ? c.formNewTitle : c.formEditTitle(draft.displayName || draft.id)}</strong>
                </div>

                <div className="phase2-form-grid">
                  <div className="phase2-field">
                    <label htmlFor={`${idPrefix}-id`}>{c.idLabel}</label>
                    <input
                      id={`${idPrefix}-id`}
                      type="text"
                      value={draft.id}
                      disabled={busy || editingMode === "edit"}
                      placeholder={c.idPlaceholder}
                      onChange={(event) => {
                        const value = event.currentTarget.value;
                        setDraft((curr) => ({ ...curr, id: value }));
                      }}
                    />
                  </div>

                  <div className="phase2-field">
                    <label htmlFor={`${idPrefix}-name`}>{c.displayNameLabel}</label>
                    <input
                      id={`${idPrefix}-name`}
                      type="text"
                      value={draft.displayName}
                      disabled={busy}
                      placeholder={c.displayNamePlaceholder}
                      onChange={(event) => {
                        const value = event.currentTarget.value;
                        setDraft((curr) => ({ ...curr, displayName: value }));
                      }}
                    />
                  </div>
                </div>

                <div className="phase2-field">
                  <span className="phase2-field__label">{c.protocolLabel}</span>
                  <SettingsSegmented<CustomAgentProtocol>
                    ariaLabel={c.protocolLabel}
                    value={draft.protocol}
                    disabled={busy}
                    onChange={(protocol) => setDraft((curr) => ({ ...curr, protocol }))}
                    options={[
                      { value: "cli", label: c.protocolCli },
                      { value: "acp", label: c.protocolAcp },
                      { value: "openai-compatible", label: c.protocolOpenAi },
                    ]}
                  />
                </div>

                {draft.protocol === "openai-compatible" ? (
                  <>
                    <div className="phase2-form-grid">
                      <div className="phase2-field">
                        <label htmlFor={`${idPrefix}-baseurl`}>{c.baseUrlLabel}</label>
                        <input
                          id={`${idPrefix}-baseurl`}
                          type="url"
                          value={draft.baseUrl}
                          disabled={busy}
                          placeholder={c.baseUrlPlaceholder}
                          onChange={(event) => {
                            const value = event.currentTarget.value;
                            setDraft((curr) => ({ ...curr, baseUrl: value }));
                          }}
                        />
                      </div>
                      <div className="phase2-field">
                        <label htmlFor={`${idPrefix}-model`}>{c.modelLabel}</label>
                        <input
                          id={`${idPrefix}-model`}
                          type="text"
                          value={draft.model}
                          disabled={busy}
                          placeholder={c.modelPlaceholder}
                          onChange={(event) => {
                            const value = event.currentTarget.value;
                            setDraft((curr) => ({ ...curr, model: value }));
                          }}
                        />
                      </div>
                    </div>

                    <div className="phase2-field">
                      <label htmlFor={`${idPrefix}-apikeyenv`}>{c.apiKeyEnvLabel}</label>
                      <input
                        id={`${idPrefix}-apikeyenv`}
                        type="text"
                        value={draft.apiKeyEnv}
                        disabled={busy}
                        placeholder={c.apiKeyEnvPlaceholder}
                        onChange={(event) => {
                          const value = event.currentTarget.value;
                          setDraft((curr) => ({ ...curr, apiKeyEnv: value }));
                        }}
                      />
                      <small className="settings-hint">{c.apiKeyEnvHint}</small>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="phase2-form-grid">
                      <div className="phase2-field">
                        <label htmlFor={`${idPrefix}-command`}>{c.commandLabel}</label>
                        <input
                          id={`${idPrefix}-command`}
                          type="text"
                          value={draft.command}
                          disabled={busy}
                          placeholder={c.commandPlaceholder}
                          onChange={(event) => {
                            const value = event.currentTarget.value;
                            setDraft((curr) => ({ ...curr, command: value }));
                          }}
                        />
                      </div>
                      <div className="phase2-field">
                        <label htmlFor={`${idPrefix}-args`}>{c.argsLabel}</label>
                        <input
                          id={`${idPrefix}-args`}
                          type="text"
                          value={draft.argsText}
                          disabled={busy}
                          placeholder={c.argsPlaceholder}
                          onChange={(event) => {
                            const value = event.currentTarget.value;
                            setDraft((curr) => ({ ...curr, argsText: value }));
                          }}
                        />
                      </div>
                    </div>

                    <div className="phase2-field">
                      <label htmlFor={`${idPrefix}-envkeys`}>{c.envKeysLabel}</label>
                      <input
                        id={`${idPrefix}-envkeys`}
                        type="text"
                        value={draft.envKeysText}
                        disabled={busy}
                        placeholder={c.envKeysPlaceholder}
                        onChange={(event) => {
                          const value = event.currentTarget.value;
                          setDraft((curr) => ({ ...curr, envKeysText: value }));
                        }}
                      />
                      <small className="settings-hint">{c.envKeysHint}</small>
                    </div>
                  </>
                )}

                {formError ? <p className="orca-settings-error" role="alert">{formError}</p> : null}

                <div className="settings-core__actions">
                  <button
                    type="submit"
                    className="settings-button settings-button--primary settings-button--small"
                    disabled={busy}
                  >
                    {t(language, "app.save")}
                  </button>
                  <button
                    type="button"
                    className="settings-button settings-button--small"
                    disabled={busy}
                    onClick={cancelEdit}
                  >
                    {t(language, "app.cancel")}
                  </button>
                </div>
              </form>
            ) : null}

            {agents.length === 0 ? (
              <div className="orca-settings-block">
                <p className="settings-hint">{c.empty}</p>
              </div>
            ) : (
              agents.map((agent) => {
                const detailLine =
                  agent.protocol === "openai-compatible"
                    ? [agent.baseUrl, agent.model].filter(Boolean).join(" · ")
                    : [agent.command, ...(agent.args && agent.args.length > 0 ? [formatArgsText(agent.args)] : [])].filter(Boolean).join(" ");
                const envChips =
                  agent.protocol === "openai-compatible"
                    ? (agent.apiKeyEnv ? [agent.apiKeyEnv] : [])
                    : (agent.envKeys ?? []);
                return (
                  <div key={agent.id} className="orca-settings-row">
                    <div className="orca-settings-row__copy">
                      <div className="phase2-agent-row__title">
                        <strong>{agent.displayName}</strong>
                        <code className="mono phase2-agent-row__id">{agent.id}</code>
                        <span className="settings-chip settings-chip--blue">
                          {protocolBadge(language, agent.protocol)}
                        </span>
                      </div>
                      {detailLine ? <small className="mono">{detailLine}</small> : null}
                      {envChips.length > 0 ? (
                        <div className="settings-list__chips phase2-agent-row__env">
                          {envChips.map((envKey) => (
                            <span key={envKey} className="settings-chip mono">{envKey}</span>
                          ))}
                        </div>
                      ) : null}
                    </div>
                    <div className="orca-settings-row__control">
                      <button
                        type="button"
                        className="settings-button settings-button--small"
                        aria-label={`${c.edit} ${agent.displayName}`}
                        disabled={busy}
                        onClick={() => startEdit(agent)}
                      >
                        {c.edit}
                      </button>
                      <button
                        type="button"
                        className="settings-button settings-button--small settings-button--danger"
                        aria-label={`${t(language, "app.delete")} ${agent.displayName}`}
                        disabled={busy}
                        onClick={() => void removeAgent(agent)}
                      >
                        {t(language, "app.delete")}
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </>
        )}
      </SettingsGroupCard>
    </div>
  );
}
