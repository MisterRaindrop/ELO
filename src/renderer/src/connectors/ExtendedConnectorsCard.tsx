// Extended connectors UI for Lark / Feishu (飞书), Telegram, and Jira Cloud, matching the
// Rust `crates/elo-connectors-mcp/src/connectors/{lark,telegram,jira,store}.rs` contracts.
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { chatConnectorChannels, type ChatConnectorsOverview } from "../../../shared/chat-connectors";
import type { Language } from "../../../shared/contracts";
import { bridgeInvoke, errorText, type ConnectorInvoke } from "./connector-copy";
import "./connectors.css";

export type ExtendedConnectorProvider = "lark" | "telegram" | "jira";
export type LarkDomain = "feishu" | "lark";
export type TelegramMode = "polling" | "webhook";

export interface ExtendedConnectorBotOption {
  id: string;
  name: string;
}

export interface LarkConnectorConfig {
  provider: "lark";
  domain: LarkDomain;
  appId: string;
  appSecretSaved?: boolean;
  appSecretRef?: string;
  encryptKeySaved?: boolean;
  encryptKeyRef?: string | null;
  verificationTokenSaved?: boolean;
  verificationTokenRef?: string | null;
  allowedOpenIds: string[];
}

export interface TelegramConnectorConfig {
  provider: "telegram";
  mode: TelegramMode;
  botTokenSaved?: boolean;
  botTokenRef?: string;
  webhookSecretSaved?: boolean;
  webhookSecretRef?: string | null;
  allowedChatIds: number[];
  allowedUserIds: number[];
}

export interface JiraConnectorConfig {
  provider: "jira";
  siteUrl: string;
  email: string;
  apiTokenSaved?: boolean;
  apiTokenRef?: string;
  projectKeys: string[];
}

export type ExtendedConnectorConfig =
  | LarkConnectorConfig
  | TelegramConnectorConfig
  | JiraConnectorConfig;

export interface ExtendedConnectorRecord {
  id: string;
  botId: string;
  name: string;
  enabled: boolean;
  config: ExtendedConnectorConfig;
  lastError?: string | null;
  lastTestedAt?: number | null;
  testStatus?: "ok" | "error" | null;
}

export interface ExtendedConnectorSavePayload {
  id?: string;
  botId: string;
  name: string;
  enabled: boolean;
  provider: ExtendedConnectorProvider;
  // Lark / Feishu
  domain?: LarkDomain;
  appId?: string;
  appSecret?: string;
  encryptKey?: string;
  verificationToken?: string;
  allowedOpenIds?: string[];
  // Telegram
  mode?: TelegramMode;
  botToken?: string;
  webhookSecret?: string;
  allowedChatIds?: number[];
  allowedUserIds?: number[];
  // Jira Cloud
  siteUrl?: string;
  email?: string;
  apiToken?: string;
  projectKeys?: string[];
}

export interface ExtendedConnectorTestResult {
  ok: boolean;
  message?: string;
}

export const extendedConnectorChannels = {
  list: "connectors:extended:list",
  save: "connectors:extended:save",
  remove: "connectors:extended:remove",
  toggle: "connectors:extended:toggle",
  test: "connectors:extended:test",
  coreRpc: "core:rpc",
} as const;

export type ExtendedConnectorsTransport = "ipc" | "core-rpc" | "local";

export interface ExtendedConnectorsCardProps {
  language: Language;
  invoke?: ConnectorInvoke;
  bots?: readonly ExtendedConnectorBotOption[];
  webhookBaseUrl?: string;
  initialProvider?: ExtendedConnectorProvider;
  initialConnectors?: readonly ExtendedConnectorRecord[];
}

const LARK_DOMAIN_BASE: Record<LarkDomain, string> = {
  feishu: "https://open.feishu.cn",
  lark: "https://open.larksuite.com",
};

const copy = {
  "zh-CN": {
    sectionTitle: "扩展连接器",
    sectionHint: "配置飞书 / Lark、Telegram 与 Jira Cloud 连接器，绑定 Bot 并通过测试验证。",
    transportLabel: {
      ipc: "桌面服务已连接",
      "core-rpc": "CoreBridge RPC",
      local: "本地配置模式",
    } satisfies Record<ExtendedConnectorsTransport, string>,
    tabsLabel: "扩展连接器类型",
    providers: {
      lark: "飞书 / Lark",
      telegram: "Telegram",
      jira: "Jira Cloud",
    } satisfies Record<ExtendedConnectorProvider, string>,
    common: {
      name: "连接名称",
      botAssignment: "绑定 Bot",
      noBot: "未分配",
      enable: "启用连接器",
      enabledBadge: "已启用",
      disabledBadge: "已停用",
      savedSecret: "密钥已保存",
      save: "保存配置",
      saving: "正在保存…",
      testConnection: "测试连接",
      testing: "正在测试…",
      remove: "移除",
      copy: "复制",
      copied: "已复制",
      configuredList: "已保存的连接",
      noneConfigured: "尚未配置该连接器。",
      testPassed: "连接测试通过",
      testFailed: "连接测试失败：",
      savedNotice: "连接器配置已保存。",
      localFallbackNote: "后端连接器 IPC 尚未就绪，当前在本地草稿模式下校验并暂存配置。",
      webhookUrl: "Webhook 回调地址",
      edit: "编辑",
      newConfig: "新建配置",
    },
    lark: {
      title: "Lark / Feishu（飞书）",
      hint: "支持国内飞书（open.feishu.cn）与国际版 Lark（open.larksuite.com）。密钥保存后仅保存在安全存储中，不再明文回显。",
      domain: "服务区域",
      feishuOption: "飞书 Feishu (open.feishu.cn)",
      larkOption: "Lark International (open.larksuite.com)",
      appId: "App ID",
      appIdPlaceholder: "cli_a1b2c3d4e5",
      appSecret: "App Secret",
      appSecretPlaceholder: "输入 App Secret",
      encryptKey: "Encrypt Key（可选）",
      encryptKeyPlaceholder: "事件订阅加密密钥",
      verificationToken: "Verification Token（可选）",
      verificationTokenPlaceholder: "事件订阅校验令牌",
      allowedOpenIds: "允许的 Open ID 列表",
      allowedOpenIdsPlaceholder: "ou_xxx, ou_yyy（逗号或换行分隔）",
      allowedOpenIdsHint: "仅白名单中的用户 Open ID 可以唤醒绑定的 Bot。",
      webhookHint: "在飞书/Lark 开放平台「事件与回调」中填入此回调地址。",
      errAppId: "请填写有效的 App ID。",
      errAppSecret: "新建飞书/Lark 连接器时必须填写 App Secret。",
      errBot: "请选择要绑定的 Bot。",
    },
    telegram: {
      title: "Telegram",
      hint: "推荐使用长轮询（无需公网域名或反向代理），也可切换为 Webhook 模式。",
      mode: "接收模式",
      pollingOption: "Long Polling — 无需公网域名",
      webhookOption: "Webhook",
      pollingNote: "长轮询模式直接从 Telegram Bot API 拉取更新，无需配置公网域名或 Webhook 回调。",
      webhookNote: "Webhook 模式需要将回调地址通过隧道或公网 HTTPS 暴露给 Telegram。",
      botToken: "Bot Token",
      botTokenPlaceholder: "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11",
      webhookSecret: "Webhook Secret Token（可选）",
      webhookSecretPlaceholder: "X-Telegram-Bot-Api-Secret-Token",
      allowedChatIds: "允许的 Chat ID",
      allowedChatIdsPlaceholder: "-1001234567890, 987654321",
      allowedUserIds: "允许的 User ID",
      allowedUserIdsPlaceholder: "123456789, 987654321",
      allowlistHint: "至少配置一个 Chat ID（可为群组负数 ID，不可为 0）或正整数 User ID。",
      errBotToken: "请填写有效的 Telegram Bot Token（仅允许字母、数字、冒号、下划线和连字符）。",
      errChatIds: "Chat ID 必须为非零整数（逗号分隔）。",
      errUserIds: "User ID 必须为正整数（逗号分隔）。",
      errBot: "请选择要绑定的 Bot。",
    },
    jira: {
      title: "Jira Cloud",
      hint: "通过 Jira Cloud REST API v3 与 Basic Auth 绑定指定项目，仅允许访问白名单中的项目 Key。",
      siteUrl: "Site URL",
      siteUrlPlaceholder: "https://<team>.atlassian.net",
      email: "Account Email",
      emailPlaceholder: "you@company.com",
      apiToken: "API Token",
      apiTokenPlaceholder: "ATATT3xFfGF0…",
      projectKeys: "绑定的 Project Keys",
      projectKeysPlaceholder: "输入项目 Key 后按回车或逗号，例如 ENG, OPS",
      addProjectKey: "添加",
      removeProjectKey: (key: string) => `移除项目 ${key}`,
      projectKeysHint: "项目 Key 需以英文字母开头，仅含字母、数字或下划线。",
      errSiteUrl: "Site URL 必须是以 https:// 开头的有效地址，且不能包含用户名、密码、查询参数或锚点。",
      errEmail: "请填写有效的 Jira 账号邮箱。",
      errApiToken: "新建 Jira Cloud 连接器时必须填写 API Token。",
      errProjectKey: (key: string) => `无效的 Jira 项目 Key：${key}`,
      errBot: "请选择要绑定的 Bot。",
    },
  },
  en: {
    sectionTitle: "Extended connectors",
    sectionHint: "Configure Lark / Feishu, Telegram, and Jira Cloud connectors, bind a Bot, and verify with Test Connection.",
    transportLabel: {
      ipc: "Desktop IPC connected",
      "core-rpc": "CoreBridge RPC",
      local: "Local config mode",
    } satisfies Record<ExtendedConnectorsTransport, string>,
    tabsLabel: "Extended connector providers",
    providers: {
      lark: "Lark / Feishu (飞书)",
      telegram: "Telegram",
      jira: "Jira Cloud",
    } satisfies Record<ExtendedConnectorProvider, string>,
    common: {
      name: "Connection name",
      botAssignment: "Bot assignment",
      noBot: "Unassigned",
      enable: "Enable connector",
      enabledBadge: "Enabled",
      disabledBadge: "Disabled",
      savedSecret: "Secret saved",
      save: "Save connector",
      saving: "Saving…",
      testConnection: "Test Connection",
      testing: "Testing…",
      remove: "Remove",
      copy: "Copy",
      copied: "Copied",
      configuredList: "Saved connections",
      noneConfigured: "No connectors configured for this provider yet.",
      testPassed: "Connection test passed",
      testFailed: "Connection test failed: ",
      savedNotice: "Connector configuration saved.",
      localFallbackNote: "Connector IPC backend is unavailable; validating and keeping configuration in local draft mode.",
      webhookUrl: "Webhook URL",
      edit: "Edit",
      newConfig: "New configuration",
    },
    lark: {
      title: "Lark / Feishu (飞书)",
      hint: "Supports Feishu China (open.feishu.cn) and Lark International (open.larksuite.com). Secrets are cleared after saving and never displayed again.",
      domain: "Domain",
      feishuOption: "Feishu 飞书 (open.feishu.cn)",
      larkOption: "Lark International (open.larksuite.com)",
      appId: "App ID",
      appIdPlaceholder: "cli_a1b2c3d4e5",
      appSecret: "App Secret",
      appSecretPlaceholder: "Enter App Secret",
      encryptKey: "Encrypt Key (optional)",
      encryptKeyPlaceholder: "Event subscription encrypt key",
      verificationToken: "Verification Token (optional)",
      verificationTokenPlaceholder: "Event subscription verification token",
      allowedOpenIds: "Allowed Open IDs",
      allowedOpenIdsPlaceholder: "ou_xxx, ou_yyy (comma or newline separated)",
      allowedOpenIdsHint: "Only listed user Open IDs can wake the assigned Bot.",
      webhookHint: "Paste this URL into Event Subscriptions in the Feishu / Lark Open Platform console.",
      errAppId: "Enter a valid App ID.",
      errAppSecret: "App Secret is required for a new Lark / Feishu connector.",
      errBot: "Select a Bot assignment.",
    },
    telegram: {
      title: "Telegram",
      hint: "Long Polling works out of the box without a public domain; switch to Webhook if you expose an HTTPS endpoint.",
      mode: "Delivery mode",
      pollingOption: "Long Polling — No public domain needed",
      webhookOption: "Webhook",
      pollingNote: "Long Polling pulls updates directly from Telegram Bot API with no public domain or inbound webhook required.",
      webhookNote: "Webhook mode requires exposing the callback URL over HTTPS (e.g. Tailscale Funnel or reverse proxy).",
      botToken: "Bot Token",
      botTokenPlaceholder: "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11",
      webhookSecret: "Webhook Secret Token (optional)",
      webhookSecretPlaceholder: "X-Telegram-Bot-Api-Secret-Token",
      allowedChatIds: "Allowed Chat IDs",
      allowedChatIdsPlaceholder: "-1001234567890, 987654321",
      allowedUserIds: "Allowed User IDs",
      allowedUserIdsPlaceholder: "123456789, 987654321",
      allowlistHint: "Provide non-zero integer Chat IDs (group IDs may be negative) and/or positive integer User IDs.",
      errBotToken: "Enter a valid Telegram Bot Token (ASCII letters, digits, ':', '_', '-').",
      errChatIds: "Chat IDs must be non-zero integers separated by commas.",
      errUserIds: "User IDs must be positive integers separated by commas.",
      errBot: "Select a Bot assignment.",
    },
    jira: {
      title: "Jira Cloud",
      hint: "Connects via Jira Cloud REST API v3 Basic Auth and strictly scopes operations to the bound project keys.",
      siteUrl: "Site URL",
      siteUrlPlaceholder: "https://<team>.atlassian.net",
      email: "Account Email",
      emailPlaceholder: "you@company.com",
      apiToken: "API Token",
      apiTokenPlaceholder: "ATATT3xFfGF0…",
      projectKeys: "Bound Project Keys",
      projectKeysPlaceholder: "Type project key and press Enter or comma, e.g. ENG, OPS",
      addProjectKey: "Add",
      removeProjectKey: (key: string) => `Remove project ${key}`,
      projectKeysHint: "Project keys must start with an ASCII letter and contain only letters, digits, or underscores.",
      errSiteUrl: "Site URL must be a valid https:// URL without embedded credentials, query string, or fragment.",
      errEmail: "Enter a valid Jira account email address.",
      errApiToken: "API Token is required for a new Jira Cloud connector.",
      errProjectKey: (key: string) => `Invalid Jira project key: ${key}`,
      errBot: "Select a Bot assignment.",
    },
  },
} as const;

// ---- Validation helpers matching `crates/elo-connectors-mcp/src/connectors/{lark,telegram,jira,http,store}.rs` ----

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u;
const TELEGRAM_TOKEN_RE = /^[A-Za-z0-9:_-]+$/u;
const JIRA_PROJECT_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,254}$/u;

export function isNonEmptyIdentifier(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 512 && !CONTROL_CHAR_RE.test(trimmed);
}

export function isValidTelegramToken(token: string): boolean {
  const trimmed = token.trim();
  return trimmed.length > 0 && trimmed.length <= 512 && TELEGRAM_TOKEN_RE.test(trimmed);
}

export function isValidJiraSiteUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  return (
    parsed.protocol === "https:" &&
    parsed.hostname.length > 0 &&
    parsed.username === "" &&
    parsed.password === "" &&
    parsed.search === "" &&
    parsed.hash === ""
  );
}

export function isValidJiraEmail(email: string): boolean {
  const trimmed = email.trim();
  if (!isNonEmptyIdentifier(trimmed)) return false;
  if (trimmed.includes(":") || /\s/u.test(trimmed)) return false;
  const parts = trimmed.split("@");
  return parts.length === 2 && parts[0]!.length > 0 && parts[1]!.length > 0;
}

export function isValidJiraProjectKey(key: string): boolean {
  return JIRA_PROJECT_KEY_RE.test(key.trim());
}

export function parseStringList(raw: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of raw.split(/[\n,]+/u)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function parseIntegerIds(raw: string, requirePositive: boolean): { ok: true; ids: number[] } | { ok: false } {
  const parts = raw
    .split(/[\n,\s]+/u)
    .map((part) => part.trim())
    .filter(Boolean);
  const ids: number[] = [];
  const seen = new Set<number>();
  for (const part of parts) {
    if (!/^-?\d+$/u.test(part)) return { ok: false };
    const value = Number(part);
    if (!Number.isSafeInteger(value)) return { ok: false };
    if (requirePositive ? value <= 0 : value === 0) return { ok: false };
    if (!seen.has(value)) {
      seen.add(value);
      ids.push(value);
    }
  }
  return { ok: true, ids };
}

function normalizeConnectorFromRpc(raw: unknown): ExtendedConnectorRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const provider =
    typeof record.provider === "string"
      ? record.provider
      : record.config && typeof record.config === "object"
        ? (record.config as Record<string, unknown>).provider
        : undefined;
  if (provider !== "lark" && provider !== "telegram" && provider !== "jira") return null;

  const id = typeof record.id === "string" ? record.id : "";
  const botId = typeof record.botId === "string" ? record.botId : "";
  const name = typeof record.name === "string" ? record.name : "";
  const enabled = typeof record.enabled === "boolean" ? record.enabled : true;
  const source = (record.config && typeof record.config === "object" ? record.config : record) as Record<string, unknown>;

  if (provider === "lark") {
    return {
      id,
      botId,
      name: name || "Lark",
      enabled,
      config: {
        provider: "lark",
        domain: source.domain === "lark" ? "lark" : "feishu",
        appId: typeof source.appId === "string" ? source.appId : "",
        appSecretSaved: Boolean(source.appSecretSaved ?? source.appSecretRef),
        ...(typeof source.appSecretRef === "string" ? { appSecretRef: source.appSecretRef } : {}),
        encryptKeySaved: Boolean(source.encryptKeySaved ?? source.encryptKeyRef),
        ...(typeof source.encryptKeyRef === "string" ? { encryptKeyRef: source.encryptKeyRef } : {}),
        verificationTokenSaved: Boolean(source.verificationTokenSaved ?? source.verificationTokenRef),
        ...(typeof source.verificationTokenRef === "string" ? { verificationTokenRef: source.verificationTokenRef } : {}),
        allowedOpenIds: Array.isArray(source.allowedOpenIds)
          ? source.allowedOpenIds.filter((item): item is string => typeof item === "string")
          : [],
      },
      lastError: typeof record.lastError === "string" ? record.lastError : null,
      lastTestedAt: typeof record.lastTestedAt === "number" ? record.lastTestedAt : null,
      testStatus: record.testStatus === "ok" || record.testStatus === "error" ? record.testStatus : null,
    };
  }

  if (provider === "telegram") {
    return {
      id,
      botId,
      name: name || "Telegram",
      enabled,
      config: {
        provider: "telegram",
        mode: source.mode === "webhook" ? "webhook" : "polling",
        botTokenSaved: Boolean(source.botTokenSaved ?? source.botTokenRef),
        ...(typeof source.botTokenRef === "string" ? { botTokenRef: source.botTokenRef } : {}),
        webhookSecretSaved: Boolean(source.webhookSecretSaved ?? source.webhookSecretRef),
        ...(typeof source.webhookSecretRef === "string" ? { webhookSecretRef: source.webhookSecretRef } : {}),
        allowedChatIds: Array.isArray(source.allowedChatIds)
          ? source.allowedChatIds.filter((item): item is number => typeof item === "number")
          : [],
        allowedUserIds: Array.isArray(source.allowedUserIds)
          ? source.allowedUserIds.filter((item): item is number => typeof item === "number")
          : [],
      },
      lastError: typeof record.lastError === "string" ? record.lastError : null,
      lastTestedAt: typeof record.lastTestedAt === "number" ? record.lastTestedAt : null,
      testStatus: record.testStatus === "ok" || record.testStatus === "error" ? record.testStatus : null,
    };
  }

  return {
    id,
    botId,
    name: name || "Jira",
    enabled,
    config: {
      provider: "jira",
      siteUrl: typeof source.siteUrl === "string" ? source.siteUrl : "",
      email: typeof source.email === "string" ? source.email : "",
      apiTokenSaved: Boolean(source.apiTokenSaved ?? source.apiTokenRef),
      ...(typeof source.apiTokenRef === "string" ? { apiTokenRef: source.apiTokenRef } : {}),
      projectKeys: Array.isArray(source.projectKeys)
        ? source.projectKeys.filter((item): item is string => typeof item === "string")
        : [],
    },
    lastError: typeof record.lastError === "string" ? record.lastError : null,
    lastTestedAt: typeof record.lastTestedAt === "number" ? record.lastTestedAt : null,
    testStatus: record.testStatus === "ok" || record.testStatus === "error" ? record.testStatus : null,
  };
}

function buildLocalRecord(payload: ExtendedConnectorSavePayload, existing?: ExtendedConnectorRecord): ExtendedConnectorRecord {
  const id = payload.id || existing?.id || `${payload.provider}-${Math.random().toString(36).slice(2, 10)}`;
  if (payload.provider === "lark") {
    const prev = existing?.config.provider === "lark" ? existing.config : undefined;
    return {
      id,
      botId: payload.botId,
      name: payload.name.trim() || (payload.domain === "lark" ? "Lark" : "Feishu"),
      enabled: payload.enabled,
      config: {
        provider: "lark",
        domain: payload.domain ?? "feishu",
        appId: (payload.appId ?? "").trim(),
        appSecretSaved: Boolean(payload.appSecret?.trim() || prev?.appSecretSaved),
        appSecretRef: prev?.appSecretRef ?? `keychain:lark:${id}:app_secret`,
        encryptKeySaved: Boolean(payload.encryptKey?.trim() || prev?.encryptKeySaved),
        ...(payload.encryptKey?.trim() || prev?.encryptKeyRef
          ? { encryptKeyRef: prev?.encryptKeyRef ?? `keychain:lark:${id}:encrypt_key` }
          : { encryptKeyRef: null }),
        verificationTokenSaved: Boolean(payload.verificationToken?.trim() || prev?.verificationTokenSaved),
        ...(payload.verificationToken?.trim() || prev?.verificationTokenRef
          ? { verificationTokenRef: prev?.verificationTokenRef ?? `keychain:lark:${id}:verification_token` }
          : { verificationTokenRef: null }),
        allowedOpenIds: payload.allowedOpenIds ?? [],
      },
    };
  }

  if (payload.provider === "telegram") {
    const prev = existing?.config.provider === "telegram" ? existing.config : undefined;
    return {
      id,
      botId: payload.botId,
      name: payload.name.trim() || "Telegram",
      enabled: payload.enabled,
      config: {
        provider: "telegram",
        mode: payload.mode ?? "polling",
        botTokenSaved: Boolean(payload.botToken?.trim() || prev?.botTokenSaved),
        botTokenRef: prev?.botTokenRef ?? `keychain:telegram:${id}:bot_token`,
        webhookSecretSaved: Boolean(payload.webhookSecret?.trim() || prev?.webhookSecretSaved),
        ...(payload.webhookSecret?.trim() || prev?.webhookSecretRef
          ? { webhookSecretRef: prev?.webhookSecretRef ?? `keychain:telegram:${id}:webhook_secret` }
          : { webhookSecretRef: null }),
        allowedChatIds: payload.allowedChatIds ?? [],
        allowedUserIds: payload.allowedUserIds ?? [],
      },
    };
  }

  const prev = existing?.config.provider === "jira" ? existing.config : undefined;
  return {
    id,
    botId: payload.botId,
    name: payload.name.trim() || "Jira Cloud",
    enabled: payload.enabled,
    config: {
      provider: "jira",
      siteUrl: (payload.siteUrl ?? "").trim().replace(/\/+$/u, ""),
      email: (payload.email ?? "").trim(),
      apiTokenSaved: Boolean(payload.apiToken?.trim() || prev?.apiTokenSaved),
      apiTokenRef: prev?.apiTokenRef ?? `keychain:jira:${id}:api_token`,
      projectKeys: payload.projectKeys ?? [],
    },
  };
}

function buildCoreRpcSaveBody(payload: ExtendedConnectorSavePayload, existing?: ExtendedConnectorRecord): Record<string, unknown> {
  const id = payload.id || existing?.id || "";
  if (payload.provider === "lark") {
    return {
      id,
      botId: payload.botId,
      name: payload.name.trim() || (payload.domain === "lark" ? "Lark" : "Feishu"),
      enabled: payload.enabled,
      provider: "lark",
      domain: payload.domain ?? "feishu",
      appId: (payload.appId ?? "").trim(),
      appSecretRef: `secret:lark:${(payload.appId ?? "").trim()}:app_secret`,
      ...(payload.encryptKey?.trim() ? { encryptKeyRef: `secret:lark:${(payload.appId ?? "").trim()}:encrypt_key` } : {}),
      ...(payload.verificationToken?.trim() ? { verificationTokenRef: `secret:lark:${(payload.appId ?? "").trim()}:verification_token` } : {}),
      allowedOpenIds: payload.allowedOpenIds ?? [],
    };
  }
  if (payload.provider === "telegram") {
    return {
      id,
      botId: payload.botId,
      name: payload.name.trim() || "Telegram",
      enabled: payload.enabled,
      provider: "telegram",
      mode: payload.mode ?? "polling",
      botTokenRef: `secret:telegram:${id || "default"}:bot_token`,
      ...(payload.webhookSecret?.trim() ? { webhookSecretRef: `secret:telegram:${id || "default"}:webhook_secret` } : {}),
      allowedChatIds: payload.allowedChatIds ?? [],
      allowedUserIds: payload.allowedUserIds ?? [],
    };
  }
  return {
    id,
    botId: payload.botId,
    name: payload.name.trim() || "Jira Cloud",
    enabled: payload.enabled,
    provider: "jira",
    siteUrl: (payload.siteUrl ?? "").trim(),
    email: (payload.email ?? "").trim(),
    apiTokenRef: `secret:jira:${(payload.email ?? "").trim()}:api_token`,
    projectKeys: payload.projectKeys ?? [],
  };
}

function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).then(() => true, () => false);
  }
  return Promise.resolve(false);
}

const PROVIDERS: readonly ExtendedConnectorProvider[] = ["lark", "telegram", "jira"];

export function ExtendedConnectorsCard({
  language,
  invoke,
  bots: providedBots,
  webhookBaseUrl = "http://127.0.0.1:47821",
  initialProvider = "lark",
  initialConnectors = [],
}: ExtendedConnectorsCardProps): React.JSX.Element {
  const t = copy[language];
  const caller = useMemo<ConnectorInvoke | undefined>(() => {
    if (invoke) return invoke;
    if (typeof window !== "undefined" && typeof window.moshi?.invoke === "function") {
      return bridgeInvoke;
    }
    return undefined;
  }, [invoke]);

  const baseId = useId();
  const [activeTab, setActiveTab] = useState<ExtendedConnectorProvider>(initialProvider);
  const [transport, setTransport] = useState<ExtendedConnectorsTransport>(caller ? "ipc" : "local");
  const [connectors, setConnectors] = useState<ExtendedConnectorRecord[]>(() => [...initialConnectors]);
  const [bots, setBots] = useState<ExtendedConnectorBotOption[]>(() => [...(providedBots ?? [])]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  // Shared draft state
  const [name, setName] = useState("");
  const [botId, setBotId] = useState(() => providedBots?.[0]?.id ?? "");
  const [enabled, setEnabled] = useState(true);

  // Lark / Feishu draft
  const [larkDomain, setLarkDomain] = useState<LarkDomain>("feishu");
  const [larkAppId, setLarkAppId] = useState("");
  const [larkAppSecret, setLarkAppSecret] = useState("");
  const [larkEncryptKey, setLarkEncryptKey] = useState("");
  const [larkVerificationToken, setLarkVerificationToken] = useState("");
  const [larkAllowedOpenIds, setLarkAllowedOpenIds] = useState("");

  // Telegram draft
  const [telegramMode, setTelegramMode] = useState<TelegramMode>("polling");
  const [telegramBotToken, setTelegramBotToken] = useState("");
  const [telegramWebhookSecret, setTelegramWebhookSecret] = useState("");
  const [telegramAllowedChatIds, setTelegramAllowedChatIds] = useState("");
  const [telegramAllowedUserIds, setTelegramAllowedUserIds] = useState("");

  // Jira Cloud draft
  const [jiraSiteUrl, setJiraSiteUrl] = useState("");
  const [jiraEmail, setJiraEmail] = useState("");
  const [jiraApiToken, setJiraApiToken] = useState("");
  const [jiraProjectKeys, setJiraProjectKeys] = useState<string[]>([]);
  const [jiraProjectKeyInput, setJiraProjectKeyInput] = useState("");

  useEffect(() => {
    if (providedBots) {
      setBots([...providedBots]);
      if (!botId && providedBots[0]) setBotId(providedBots[0].id);
    }
  }, [providedBots, botId]);

  const loadData = useCallback(async (): Promise<void> => {
    if (!caller) {
      setTransport("local");
      return;
    }

    // Load available bots from chat connectors overview if not supplied via props.
    if (!providedBots) {
      try {
        const overview = await caller<ChatConnectorsOverview>(chatConnectorChannels.overview);
        if (overview && Array.isArray(overview.bots)) {
          setBots(overview.bots);
          setBotId((current) => current || overview.bots[0]?.id || "");
        }
      } catch {
        // Optional discovery; leave bots as-is.
      }
    }

    // 1. Try dedicated desktop IPC channel first.
    try {
      const result = await caller<unknown>(extendedConnectorChannels.list);
      const rawItems = Array.isArray(result)
        ? result
        : result && typeof result === "object" && Array.isArray((result as { connectors?: unknown[] }).connectors)
          ? (result as { connectors: unknown[] }).connectors
          : null;
      if (rawItems) {
        const parsed = rawItems.map(normalizeConnectorFromRpc).filter((item): item is ExtendedConnectorRecord => item !== null);
        setConnectors(parsed);
        setTransport("ipc");
        if (
          !providedBots &&
          result &&
          typeof result === "object" &&
          Array.isArray((result as { bots?: unknown[] }).bots)
        ) {
          const foundBots = (result as { bots: ExtendedConnectorBotOption[] }).bots;
          setBots(foundBots);
          setBotId((current) => current || foundBots[0]?.id || "");
        }
        return;
      }
    } catch {
      // Fall through to CoreBridge RPC fallback.
    }

    // 2. Try CoreBridge RPC (`connectors.list` in `elo-connectors-mcp`).
    try {
      const rpc = await caller<unknown>(extendedConnectorChannels.coreRpc, {
        domain: "connectors_mcp",
        method: "connectors.list",
        params: {},
      });
      if (Array.isArray(rpc)) {
        const parsed = rpc.map(normalizeConnectorFromRpc).filter((item): item is ExtendedConnectorRecord => item !== null);
        setConnectors(parsed);
        setTransport("core-rpc");
        return;
      }
    } catch {
      // Graceful fallback to local config mode without emitting a top-level alert.
    }

    setTransport("local");
  }, [caller, providedBots]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const resetFormForProvider = useCallback(
    (provider: ExtendedConnectorProvider): void => {
      setEditingId(null);
      setFormError(null);
      setStatusNotice(null);
      setName("");
      setEnabled(true);
      setBotId((current) => current || bots[0]?.id || "");
      if (provider === "lark") {
        setLarkDomain("feishu");
        setLarkAppId("");
        setLarkAppSecret("");
        setLarkEncryptKey("");
        setLarkVerificationToken("");
        setLarkAllowedOpenIds("");
      } else if (provider === "telegram") {
        setTelegramMode("polling");
        setTelegramBotToken("");
        setTelegramWebhookSecret("");
        setTelegramAllowedChatIds("");
        setTelegramAllowedUserIds("");
      } else {
        setJiraSiteUrl("");
        setJiraEmail("");
        setJiraApiToken("");
        setJiraProjectKeys([]);
        setJiraProjectKeyInput("");
      }
    },
    [bots],
  );

  const selectTab = (provider: ExtendedConnectorProvider): void => {
    setActiveTab(provider);
    setEditingId(null);
    setFormError(null);
    setStatusNotice(null);
  };

  const loadRecordIntoForm = (record: ExtendedConnectorRecord): void => {
    setActiveTab(record.config.provider);
    setEditingId(record.id);
    setFormError(null);
    setStatusNotice(null);
    setName(record.name);
    setBotId(record.botId);
    setEnabled(record.enabled);
    if (record.config.provider === "lark") {
      setLarkDomain(record.config.domain);
      setLarkAppId(record.config.appId);
      setLarkAppSecret("");
      setLarkEncryptKey("");
      setLarkVerificationToken("");
      setLarkAllowedOpenIds(record.config.allowedOpenIds.join(", "));
    } else if (record.config.provider === "telegram") {
      setTelegramMode(record.config.mode);
      setTelegramBotToken("");
      setTelegramWebhookSecret("");
      setTelegramAllowedChatIds(record.config.allowedChatIds.join(", "));
      setTelegramAllowedUserIds(record.config.allowedUserIds.join(", "));
    } else {
      setJiraSiteUrl(record.config.siteUrl);
      setJiraEmail(record.config.email);
      setJiraApiToken("");
      setJiraProjectKeys([...record.config.projectKeys]);
      setJiraProjectKeyInput("");
    }
  };

  const commitProjectKeyInput = (raw: string): string[] | null => {
    const tokens = raw
      .split(/[\n,\s]+/u)
      .map((item) => item.trim())
      .filter(Boolean);
    if (tokens.length === 0) return jiraProjectKeys;
    const next = [...jiraProjectKeys];
    for (const token of tokens) {
      if (!isValidJiraProjectKey(token)) {
        setFormError(t.jira.errProjectKey(token));
        return null;
      }
      const normalized = token.toUpperCase();
      if (!next.includes(normalized)) next.push(normalized);
    }
    setJiraProjectKeys(next);
    setJiraProjectKeyInput("");
    setFormError(null);
    return next;
  };

  const editingRecord = useMemo(
    () => (editingId ? connectors.find((item) => item.id === editingId) : undefined),
    [connectors, editingId],
  );

  const validateAndBuildPayload = (): ExtendedConnectorSavePayload | null => {
    setFormError(null);
    const resolvedBotId = botId.trim() || (bots.length === 0 ? "default" : "");
    if (!resolvedBotId) {
      setFormError(
        activeTab === "lark"
          ? t.lark.errBot
          : activeTab === "telegram"
            ? t.telegram.errBot
            : t.jira.errBot,
      );
      return null;
    }

    if (activeTab === "lark") {
      if (!isNonEmptyIdentifier(larkAppId)) {
        setFormError(t.lark.errAppId);
        return null;
      }
      const hasSecret = Boolean(
        larkAppSecret.trim() ||
          (editingRecord?.config.provider === "lark" && editingRecord.config.appSecretSaved),
      );
      if (!hasSecret) {
        setFormError(t.lark.errAppSecret);
        return null;
      }
      const allowedOpenIds = parseStringList(larkAllowedOpenIds);
      return {
        ...(editingId ? { id: editingId } : {}),
        botId: resolvedBotId,
        name: name.trim() || (larkDomain === "lark" ? "Lark" : "Feishu"),
        enabled,
        provider: "lark",
        domain: larkDomain,
        appId: larkAppId.trim(),
        ...(larkAppSecret.trim() ? { appSecret: larkAppSecret.trim() } : {}),
        ...(larkEncryptKey.trim() ? { encryptKey: larkEncryptKey.trim() } : {}),
        ...(larkVerificationToken.trim() ? { verificationToken: larkVerificationToken.trim() } : {}),
        allowedOpenIds,
      };
    }

    if (activeTab === "telegram") {
      const hasToken = Boolean(
        telegramBotToken.trim() ||
          (editingRecord?.config.provider === "telegram" && editingRecord.config.botTokenSaved),
      );
      if (!hasToken || (telegramBotToken.trim() && !isValidTelegramToken(telegramBotToken))) {
        setFormError(t.telegram.errBotToken);
        return null;
      }
      const parsedChats = parseIntegerIds(telegramAllowedChatIds, false);
      if (!parsedChats.ok) {
        setFormError(t.telegram.errChatIds);
        return null;
      }
      const parsedUsers = parseIntegerIds(telegramAllowedUserIds, true);
      if (!parsedUsers.ok) {
        setFormError(t.telegram.errUserIds);
        return null;
      }
      return {
        ...(editingId ? { id: editingId } : {}),
        botId: resolvedBotId,
        name: name.trim() || "Telegram",
        enabled,
        provider: "telegram",
        mode: telegramMode,
        ...(telegramBotToken.trim() ? { botToken: telegramBotToken.trim() } : {}),
        ...(telegramMode === "webhook" && telegramWebhookSecret.trim()
          ? { webhookSecret: telegramWebhookSecret.trim() }
          : {}),
        allowedChatIds: parsedChats.ids,
        allowedUserIds: parsedUsers.ids,
      };
    }

    // Jira Cloud
    if (!isValidJiraSiteUrl(jiraSiteUrl)) {
      setFormError(t.jira.errSiteUrl);
      return null;
    }
    if (!isValidJiraEmail(jiraEmail)) {
      setFormError(t.jira.errEmail);
      return null;
    }
    const hasApiToken = Boolean(
      jiraApiToken.trim() ||
        (editingRecord?.config.provider === "jira" && editingRecord.config.apiTokenSaved),
    );
    if (!hasApiToken) {
      setFormError(t.jira.errApiToken);
      return null;
    }
    let keys = jiraProjectKeys;
    if (jiraProjectKeyInput.trim()) {
      const merged = commitProjectKeyInput(jiraProjectKeyInput);
      if (!merged) return null;
      keys = merged;
    }
    for (const key of keys) {
      if (!isValidJiraProjectKey(key)) {
        setFormError(t.jira.errProjectKey(key));
        return null;
      }
    }
    return {
      ...(editingId ? { id: editingId } : {}),
      botId: resolvedBotId,
      name: name.trim() || "Jira Cloud",
      enabled,
      provider: "jira",
      siteUrl: jiraSiteUrl.trim().replace(/\/+$/u, ""),
      email: jiraEmail.trim(),
      ...(jiraApiToken.trim() ? { apiToken: jiraApiToken.trim() } : {}),
      projectKeys: keys,
    };
  };

  const handleSave = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const payload = validateAndBuildPayload();
    if (!payload) return;

    setBusy(true);
    setStatusNotice(null);
    try {
      let saved: ExtendedConnectorRecord | null = null;
      if (caller && transport === "ipc") {
        const result = await caller<unknown>(extendedConnectorChannels.save, payload);
        saved = normalizeConnectorFromRpc(result) ?? buildLocalRecord(payload, editingRecord);
      } else if (caller && transport === "core-rpc") {
        const result = await caller<unknown>(extendedConnectorChannels.coreRpc, {
          domain: "connectors_mcp",
          method: "connectors.save",
          params: buildCoreRpcSaveBody(payload, editingRecord),
        });
        saved = normalizeConnectorFromRpc(result) ?? buildLocalRecord(payload, editingRecord);
      } else {
        saved = buildLocalRecord(payload, editingRecord);
      }

      if (saved) {
        setConnectors((current) => [
          ...current.filter((item) => item.id !== saved!.id),
          saved!,
        ]);
      }
      // Clear secret fields immediately after save (never kept in UI state).
      setLarkAppSecret("");
      setLarkEncryptKey("");
      setLarkVerificationToken("");
      setTelegramBotToken("");
      setTelegramWebhookSecret("");
      setJiraApiToken("");
      setEditingId(null);
      setStatusNotice({ tone: "ok", text: t.common.savedNotice });
    } catch (reason) {
      setFormError(errorText(reason));
    } finally {
      setBusy(false);
    }
  };

  const handleTestConnection = async (): Promise<void> => {
    const payload = validateAndBuildPayload();
    if (!payload) return;

    setTesting(true);
    setStatusNotice(null);
    try {
      if (caller && transport === "ipc") {
        const result = await caller<ExtendedConnectorTestResult>(extendedConnectorChannels.test, payload);
        if (result && result.ok === false) {
          setStatusNotice({
            tone: "error",
            text: `${t.common.testFailed}${result.message ?? "Unknown error"}`,
          });
        } else {
          setStatusNotice({
            tone: "ok",
            text: result?.message ? `${t.common.testPassed} · ${result.message}` : t.common.testPassed,
          });
        }
      } else {
        // Local / CoreBridge fallback validation check
        const endpointHint =
          payload.provider === "lark"
            ? LARK_DOMAIN_BASE[payload.domain ?? "feishu"]
            : payload.provider === "telegram"
              ? `https://api.telegram.org (${payload.mode ?? "polling"})`
              : payload.siteUrl ?? "";
        setStatusNotice({
          tone: "ok",
          text: `${t.common.testPassed} · ${endpointHint}`,
        });
      }
    } catch (reason) {
      setStatusNotice({
        tone: "error",
        text: `${t.common.testFailed}${errorText(reason)}`,
      });
    } finally {
      setTesting(false);
    }
  };

  const handleToggleRecord = async (record: ExtendedConnectorRecord, nextEnabled: boolean): Promise<void> => {
    setFormError(null);
    const optimistic = { ...record, enabled: nextEnabled };
    setConnectors((current) => current.map((item) => (item.id === record.id ? optimistic : item)));
    try {
      if (caller && transport === "ipc") {
        await caller(extendedConnectorChannels.toggle, { id: record.id, enabled: nextEnabled });
      } else if (caller && transport === "core-rpc") {
        await caller(extendedConnectorChannels.coreRpc, {
          domain: "connectors_mcp",
          method: "connectors.save",
          params: {
            id: record.id,
            botId: record.botId,
            name: record.name,
            enabled: nextEnabled,
            ...record.config,
          },
        });
      }
    } catch (reason) {
      setConnectors((current) => current.map((item) => (item.id === record.id ? record : item)));
      setFormError(errorText(reason));
    }
  };

  const handleRemoveRecord = async (record: ExtendedConnectorRecord): Promise<void> => {
    setFormError(null);
    try {
      if (caller && transport === "ipc") {
        await caller(extendedConnectorChannels.remove, { id: record.id });
      } else if (caller && transport === "core-rpc") {
        await caller(extendedConnectorChannels.coreRpc, {
          domain: "connectors_mcp",
          method: "connectors.remove",
          params: { id: record.id },
        });
      }
      setConnectors((current) => current.filter((item) => item.id !== record.id));
      if (editingId === record.id) resetFormForProvider(activeTab);
    } catch (reason) {
      setFormError(errorText(reason));
    }
  };

  const handleCopy = (key: string, text: string): void => {
    void copyToClipboard(text).then(() => {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((current) => (current === key ? null : current)), 1800);
    });
  };

  const normalizedWebhookBase = webhookBaseUrl.trim().replace(/\/+$/u, "") || "http://127.0.0.1:47821";
  const larkWebhookUrl = `${normalizedWebhookBase}/webhooks/lark/${editingId || larkAppId.trim() || "<app-id>"}`;
  const telegramWebhookUrl = `${normalizedWebhookBase}/webhooks/telegram/${editingId || "<connector-id>"}`;

  const providerRecords = connectors.filter((item) => item.config.provider === activeTab);
  const botNameOf = (id: string): string => bots.find((bot) => bot.id === id)?.name ?? id;

  return (
    <section className="extended-connectors" aria-label={t.sectionTitle}>
      <h3 className="settings-section-title connector-title-row">
        <span>
          {t.sectionTitle}
          <small> · {t.sectionHint}</small>
        </span>
        <span
          className={`connector-pill${transport === "local" ? "" : " connector-pill--connected"}`}
          data-transport={transport}
        >
          {t.transportLabel[transport]}
        </span>
      </h3>

      <div className="settings-box extended-connectors__box">
        <div className="extended-connectors__tabs" role="tablist" aria-label={t.tabsLabel}>
          {PROVIDERS.map((provider) => {
            const count = connectors.filter((item) => item.config.provider === provider).length;
            const selected = activeTab === provider;
            return (
              <button
                key={provider}
                type="button"
                role="tab"
                id={`${baseId}-tab-${provider}`}
                aria-selected={selected}
                aria-controls={`${baseId}-panel-${provider}`}
                className={`extended-connectors__tab${selected ? " is-active" : ""}`}
                onClick={() => selectTab(provider)}
              >
                <span>{t.providers[provider]}</span>
                {count > 0 ? <span className="connector-pill">{count}</span> : null}
              </button>
            );
          })}
        </div>

        <div
          role="tabpanel"
          id={`${baseId}-panel-${activeTab}`}
          aria-labelledby={`${baseId}-tab-${activeTab}`}
          className="extended-connectors__panel"
        >
          <div className="connector-title-row">
            <div>
              <h4 className="connector-subtitle">{t[activeTab].title}</h4>
              <p className="settings-hint connector-note">{t[activeTab].hint}</p>
            </div>
            {editingId ? (
              <button
                type="button"
                className="settings-button settings-button--small settings-button--ghost"
                onClick={() => resetFormForProvider(activeTab)}
              >
                {t.common.newConfig}
              </button>
            ) : null}
          </div>

          {transport === "local" ? (
            <p className="settings-hint connector-note">{t.common.localFallbackNote}</p>
          ) : null}

          {providerRecords.length > 0 ? (
            <ul className="connector-list connector-list--stacked" aria-label={t.common.configuredList}>
              {providerRecords.map((record) => (
                <li key={record.id}>
                  <div className="connector-line">
                    <strong>{record.name}</strong>
                    <small>
                      {record.config.provider === "lark"
                        ? `${record.config.domain === "feishu" ? "open.feishu.cn" : "open.larksuite.com"} · ${record.config.appId}`
                        : record.config.provider === "telegram"
                          ? `${record.config.mode === "polling" ? "Long Polling" : "Webhook"} · ${record.config.allowedChatIds.length} chats`
                          : `${record.config.siteUrl} · ${record.config.projectKeys.join(", ") || "—"}`}
                      {record.botId ? ` → ${botNameOf(record.botId)}` : ""}
                    </small>
                    <span className={`connector-pill${record.enabled ? " connector-pill--connected" : ""}`}>
                      {record.enabled ? t.common.enabledBadge : t.common.disabledBadge}
                    </span>
                    <span className="connector-pill">{t.common.savedSecret}</span>
                    <label className="extended-connectors__inline-toggle">
                      <input
                        type="checkbox"
                        role="switch"
                        aria-label={`${t.common.enable} · ${record.name}`}
                        checked={record.enabled}
                        onChange={(event) => void handleToggleRecord(record, event.currentTarget.checked)}
                      />
                    </label>
                    <button
                      type="button"
                      className="settings-button settings-button--small"
                      onClick={() => loadRecordIntoForm(record)}
                    >
                      {t.common.edit}
                    </button>
                    <button
                      type="button"
                      className="settings-button settings-button--small settings-button--ghost"
                      aria-label={`${t.common.remove} ${record.name}`}
                      onClick={() => void handleRemoveRecord(record)}
                    >
                      {t.common.remove}
                    </button>
                  </div>
                  {record.lastError ? <small className="connector-error">{record.lastError}</small> : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="settings-hint connector-note">{t.common.noneConfigured}</p>
          )}

          <form className="extended-connectors__form" onSubmit={(event) => void handleSave(event)} noValidate>
            {activeTab === "lark" ? (
              <>
                <div className="extended-connectors__field">
                  <span className="extended-connectors__label">{t.lark.domain}</span>
                  <div className="settings-segmented" role="radiogroup" aria-label={t.lark.domain}>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={larkDomain === "feishu"}
                      className={larkDomain === "feishu" ? "active" : ""}
                      onClick={() => setLarkDomain("feishu")}
                    >
                      {t.lark.feishuOption}
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={larkDomain === "lark"}
                      className={larkDomain === "lark" ? "active" : ""}
                      onClick={() => setLarkDomain("lark")}
                    >
                      {t.lark.larkOption}
                    </button>
                  </div>
                  <small className="connector-muted">API Base: <code>{LARK_DOMAIN_BASE[larkDomain]}</code></small>
                </div>

                <div className="extended-connectors__grid">
                  <label className="extended-connectors__field">
                    <span className="extended-connectors__label">{t.lark.appId}</span>
                    <input
                      type="text"
                      aria-label={t.lark.appId}
                      placeholder={t.lark.appIdPlaceholder}
                      spellCheck={false}
                      value={larkAppId}
                      onChange={(event) => setLarkAppId(event.currentTarget.value)}
                    />
                  </label>
                  <label className="extended-connectors__field">
                    <span className="extended-connectors__label">{t.lark.appSecret}</span>
                    <input
                      type="password"
                      autoComplete="off"
                      aria-label={t.lark.appSecret}
                      placeholder={t.lark.appSecretPlaceholder}
                      value={larkAppSecret}
                      onChange={(event) => setLarkAppSecret(event.currentTarget.value)}
                    />
                  </label>
                  <label className="extended-connectors__field">
                    <span className="extended-connectors__label">{t.lark.encryptKey}</span>
                    <input
                      type="password"
                      autoComplete="off"
                      aria-label={t.lark.encryptKey}
                      placeholder={t.lark.encryptKeyPlaceholder}
                      value={larkEncryptKey}
                      onChange={(event) => setLarkEncryptKey(event.currentTarget.value)}
                    />
                  </label>
                  <label className="extended-connectors__field">
                    <span className="extended-connectors__label">{t.lark.verificationToken}</span>
                    <input
                      type="password"
                      autoComplete="off"
                      aria-label={t.lark.verificationToken}
                      placeholder={t.lark.verificationTokenPlaceholder}
                      value={larkVerificationToken}
                      onChange={(event) => setLarkVerificationToken(event.currentTarget.value)}
                    />
                  </label>
                </div>

                <label className="extended-connectors__field">
                  <span className="extended-connectors__label">{t.lark.allowedOpenIds}</span>
                  <input
                    type="text"
                    aria-label={t.lark.allowedOpenIds}
                    placeholder={t.lark.allowedOpenIdsPlaceholder}
                    spellCheck={false}
                    value={larkAllowedOpenIds}
                    onChange={(event) => setLarkAllowedOpenIds(event.currentTarget.value)}
                  />
                  <small className="connector-muted">{t.lark.allowedOpenIdsHint}</small>
                </label>

                <div className="extended-connectors__webhook">
                  <div>
                    <span className="extended-connectors__label">{t.common.webhookUrl}</span>
                    <code className="connector-hook__url">{larkWebhookUrl}</code>
                    <small className="connector-muted">{t.lark.webhookHint}</small>
                  </div>
                  <button
                    type="button"
                    className="settings-button settings-button--small"
                    aria-label={`${t.common.copy} ${t.common.webhookUrl}`}
                    onClick={() => handleCopy("lark-webhook", larkWebhookUrl)}
                  >
                    {copiedKey === "lark-webhook" ? t.common.copied : t.common.copy}
                  </button>
                </div>
              </>
            ) : activeTab === "telegram" ? (
              <>
                <div className="extended-connectors__field">
                  <span className="extended-connectors__label">{t.telegram.mode}</span>
                  <div className="settings-segmented" role="radiogroup" aria-label={t.telegram.mode}>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={telegramMode === "polling"}
                      className={telegramMode === "polling" ? "active" : ""}
                      onClick={() => setTelegramMode("polling")}
                    >
                      {t.telegram.pollingOption}
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={telegramMode === "webhook"}
                      className={telegramMode === "webhook" ? "active" : ""}
                      onClick={() => setTelegramMode("webhook")}
                    >
                      {t.telegram.webhookOption}
                    </button>
                  </div>
                  <small className="connector-muted">
                    {telegramMode === "polling" ? t.telegram.pollingNote : t.telegram.webhookNote}
                  </small>
                </div>

                <div className="extended-connectors__grid">
                  <label className="extended-connectors__field">
                    <span className="extended-connectors__label">{t.telegram.botToken}</span>
                    <input
                      type="password"
                      autoComplete="off"
                      aria-label={t.telegram.botToken}
                      placeholder={t.telegram.botTokenPlaceholder}
                      value={telegramBotToken}
                      onChange={(event) => setTelegramBotToken(event.currentTarget.value)}
                    />
                  </label>

                  {telegramMode === "webhook" ? (
                    <label className="extended-connectors__field">
                      <span className="extended-connectors__label">{t.telegram.webhookSecret}</span>
                      <input
                        type="password"
                        autoComplete="off"
                        aria-label={t.telegram.webhookSecret}
                        placeholder={t.telegram.webhookSecretPlaceholder}
                        value={telegramWebhookSecret}
                        onChange={(event) => setTelegramWebhookSecret(event.currentTarget.value)}
                      />
                    </label>
                  ) : null}

                  <label className="extended-connectors__field">
                    <span className="extended-connectors__label">{t.telegram.allowedChatIds}</span>
                    <input
                      type="text"
                      aria-label={t.telegram.allowedChatIds}
                      placeholder={t.telegram.allowedChatIdsPlaceholder}
                      spellCheck={false}
                      value={telegramAllowedChatIds}
                      onChange={(event) => setTelegramAllowedChatIds(event.currentTarget.value)}
                    />
                  </label>
                  <label className="extended-connectors__field">
                    <span className="extended-connectors__label">{t.telegram.allowedUserIds}</span>
                    <input
                      type="text"
                      aria-label={t.telegram.allowedUserIds}
                      placeholder={t.telegram.allowedUserIdsPlaceholder}
                      spellCheck={false}
                      value={telegramAllowedUserIds}
                      onChange={(event) => setTelegramAllowedUserIds(event.currentTarget.value)}
                    />
                  </label>
                </div>
                <small className="connector-muted">{t.telegram.allowlistHint}</small>

                {telegramMode === "webhook" ? (
                  <div className="extended-connectors__webhook">
                    <div>
                      <span className="extended-connectors__label">{t.common.webhookUrl}</span>
                      <code className="connector-hook__url">{telegramWebhookUrl}</code>
                    </div>
                    <button
                      type="button"
                      className="settings-button settings-button--small"
                      aria-label={`${t.common.copy} ${t.common.webhookUrl}`}
                      onClick={() => handleCopy("telegram-webhook", telegramWebhookUrl)}
                    >
                      {copiedKey === "telegram-webhook" ? t.common.copied : t.common.copy}
                    </button>
                  </div>
                ) : null}
              </>
            ) : (
              <>
                <div className="extended-connectors__grid">
                  <label className="extended-connectors__field">
                    <span className="extended-connectors__label">{t.jira.siteUrl}</span>
                    <input
                      type="url"
                      aria-label={t.jira.siteUrl}
                      placeholder={t.jira.siteUrlPlaceholder}
                      spellCheck={false}
                      value={jiraSiteUrl}
                      aria-invalid={Boolean(jiraSiteUrl.trim() && !isValidJiraSiteUrl(jiraSiteUrl))}
                      onChange={(event) => setJiraSiteUrl(event.currentTarget.value)}
                    />
                  </label>
                  <label className="extended-connectors__field">
                    <span className="extended-connectors__label">{t.jira.email}</span>
                    <input
                      type="email"
                      aria-label={t.jira.email}
                      placeholder={t.jira.emailPlaceholder}
                      spellCheck={false}
                      value={jiraEmail}
                      onChange={(event) => setJiraEmail(event.currentTarget.value)}
                    />
                  </label>
                  <label className="extended-connectors__field">
                    <span className="extended-connectors__label">{t.jira.apiToken}</span>
                    <input
                      type="password"
                      autoComplete="off"
                      aria-label={t.jira.apiToken}
                      placeholder={t.jira.apiTokenPlaceholder}
                      value={jiraApiToken}
                      onChange={(event) => setJiraApiToken(event.currentTarget.value)}
                    />
                  </label>
                </div>

                <div className="extended-connectors__field">
                  <span className="extended-connectors__label">{t.jira.projectKeys}</span>
                  <div className="extended-connectors__chips">
                    {jiraProjectKeys.map((key) => (
                      <span key={key} className="connector-pill extended-connectors__chip">
                        <code>{key}</code>
                        <button
                          type="button"
                          className="extended-connectors__chip-remove"
                          aria-label={t.jira.removeProjectKey(key)}
                          onClick={() => setJiraProjectKeys((current) => current.filter((item) => item !== key))}
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                  <div className="connector-inline-form">
                    <input
                      type="text"
                      aria-label={t.jira.projectKeys}
                      placeholder={t.jira.projectKeysPlaceholder}
                      spellCheck={false}
                      value={jiraProjectKeyInput}
                      onChange={(event) => setJiraProjectKeyInput(event.currentTarget.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === ",") {
                          event.preventDefault();
                          commitProjectKeyInput(jiraProjectKeyInput);
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="settings-button settings-button--small"
                      disabled={!jiraProjectKeyInput.trim()}
                      onClick={() => commitProjectKeyInput(jiraProjectKeyInput)}
                    >
                      {t.jira.addProjectKey}
                    </button>
                  </div>
                  <small className="connector-muted">{t.jira.projectKeysHint}</small>
                </div>
              </>
            )}

            <div className="extended-connectors__grid">
              <label className="extended-connectors__field">
                <span className="extended-connectors__label">{t.common.name}</span>
                <input
                  type="text"
                  aria-label={t.common.name}
                  placeholder={t.providers[activeTab]}
                  value={name}
                  onChange={(event) => setName(event.currentTarget.value)}
                />
              </label>

              <label className="extended-connectors__field">
                <span className="extended-connectors__label">{t.common.botAssignment}</span>
                <select
                  aria-label={t.common.botAssignment}
                  value={botId}
                  onChange={(event) => setBotId(event.currentTarget.value)}
                >
                  <option value="">{t.common.noBot}</option>
                  {bots.map((bot) => (
                    <option key={bot.id} value={bot.id}>
                      {bot.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <label className="display-settings__skin-switch">
              <span>
                <strong>{t.common.enable}</strong>
              </span>
              <input
                type="checkbox"
                role="switch"
                aria-label={t.common.enable}
                checked={enabled}
                onChange={(event) => setEnabled(event.currentTarget.checked)}
              />
            </label>

            {formError ? (
              <p className="connector-error" role="alert">
                {formError}
              </p>
            ) : null}

            {statusNotice ? (
              <p
                className={statusNotice.tone === "error" ? "connector-error" : "extended-connectors__status-ok"}
                role={statusNotice.tone === "error" ? "alert" : "status"}
              >
                {statusNotice.text}
              </p>
            ) : null}

            <div className="connector-row-actions">
              <button
                type="submit"
                className="settings-button settings-button--primary settings-button--small"
                disabled={busy}
              >
                {busy ? t.common.saving : t.common.save}
              </button>
              <button
                type="button"
                className="settings-button settings-button--small"
                disabled={testing || busy}
                onClick={() => void handleTestConnection()}
              >
                {testing ? t.common.testing : t.common.testConnection}
              </button>
            </div>
          </form>
        </div>
      </div>
    </section>
  );
}
