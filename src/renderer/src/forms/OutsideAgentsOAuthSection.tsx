// Outside Agents (OAuth 2.1 MCP) setup & client grant management UI, aligned with
// `crates/elo-connectors-mcp/src/mcp/oauth.rs` (RFC 9728 metadata, S256 PKCE, 10-min pairing
// codes, 30-day access tokens, and read-only / supervised / full-access scopes).
import { useCallback, useEffect, useMemo, useState } from "react";
import type { Language } from "../../../shared/contracts";
import { agentAccessChannels, type McpPublicStatus } from "../../../shared/settings/agent-access-channels";
import {
  SettingsGroupCard,
  SettingsRowControl,
  SettingsSegmented,
} from "./orca-settings-controls";

export type OAuthMcpScope = "read-only" | "supervised" | "full-access";

export interface AuthorizedOAuthClient {
  clientId: string;
  clientName: string;
  scope: OAuthMcpScope;
  /** Unix timestamp in milliseconds (or seconds, normalized automatically). */
  issuedAt: number;
  /** Unix timestamp in milliseconds (defaults to issuedAt + 30 days per oauth.rs ACCESS_TTL). */
  expiresAt?: number;
  redirectUris?: readonly string[];
}

export interface OAuthPairingCodeResult {
  code: string;
  scope: OAuthMcpScope;
  /** Unix timestamp in milliseconds (defaults to now + 10 minutes per oauth.rs PENDING_TTL). */
  expiresAt?: number;
}

export interface OAuthMcpStatusPayload {
  endpointUrl?: string | null;
  metadataUrl?: string | null;
  running?: boolean;
  clients?: readonly AuthorizedOAuthClient[];
}

export type OAuthMcpInvoke = <T>(channel: string, payload?: unknown) => Promise<T>;

export const OAUTH_ACCESS_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const OAUTH_PAIRING_TTL_MS = 10 * 60 * 1000;

export const oauthMcpChannels = {
  status: "mcp:oauth:status",
  listClients: "mcp:oauth:list-clients",
  createPairingCode: "mcp:oauth:create-pairing-code",
  revokeClient: "mcp:oauth:revoke-client",
} as const;

export interface OutsideAgentsOAuthSectionProps {
  language: Language;
  invoke?: OAuthMcpInvoke;
  /** Optional initial endpoint URL override (e.g. `https://elo.example.com/mcp`). */
  initialEndpointUrl?: string;
  /** Optional initial authorized clients (useful for previews and tests). */
  initialClients?: readonly AuthorizedOAuthClient[];
}

export interface OAuthSetupSnippets {
  claudeCode: string;
  codex: string;
  generic: string;
}

const DEFAULT_ENDPOINT_URL = "http://127.0.0.1:47821/mcp";

export function deriveProtectedResourceMetadataUrl(endpointUrl: string): string {
  const trimmed = endpointUrl.trim() || DEFAULT_ENDPOINT_URL;
  try {
    const parsed = new URL(trimmed);
    return `${parsed.origin}/.well-known/oauth-protected-resource`;
  } catch {
    const stripped = trimmed.replace(/\/mcp\/?$/u, "").replace(/\/+$/u, "");
    return `${stripped || "http://127.0.0.1:47821"}/.well-known/oauth-protected-resource`;
  }
}

export function buildOAuthSnippets(endpointUrl: string): OAuthSetupSnippets {
  const url = endpointUrl.trim() || DEFAULT_ENDPOINT_URL;
  const metadataUrl = deriveProtectedResourceMetadataUrl(url);
  return {
    claudeCode: `claude mcp add --transport http elo ${url} && claude mcp login elo`,
    codex: `codex mcp add elo --url ${url} && codex mcp login elo`,
    generic: [
      `MCP Server URL: ${url}`,
      `RFC 9728 Metadata: ${metadataUrl}`,
      "Auth: OAuth 2.1 Authorization Code + PKCE (S256), public client (token_endpoint_auth_method=none)",
    ].join("\n"),
  };
}

function toMilliseconds(timestamp: number): number {
  return timestamp > 0 && timestamp < 10_000_000_000 ? timestamp * 1000 : timestamp;
}

function normalizeScope(raw: unknown): OAuthMcpScope {
  if (raw === "supervised" || raw === "full-access" || raw === "read-only") return raw;
  return "read-only";
}

function normalizeClient(raw: unknown): AuthorizedOAuthClient | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  const clientId =
    typeof item.clientId === "string"
      ? item.clientId
      : typeof item.client_id === "string"
        ? item.client_id
        : "";
  if (!clientId) return null;
  const clientName =
    typeof item.clientName === "string"
      ? item.clientName
      : typeof item.client_name === "string"
        ? item.client_name
        : "MCP client";
  const rawIssued =
    typeof item.issuedAt === "number"
      ? item.issuedAt
      : typeof item.client_id_issued_at === "number"
        ? item.client_id_issued_at
        : Date.now();
  const issuedAt = toMilliseconds(rawIssued);
  const rawExpires =
    typeof item.expiresAt === "number" ? toMilliseconds(item.expiresAt) : issuedAt + OAUTH_ACCESS_TTL_MS;
  const redirectUris = Array.isArray(item.redirectUris)
    ? item.redirectUris.filter((uri): uri is string => typeof uri === "string")
    : Array.isArray(item.redirect_uris)
      ? item.redirect_uris.filter((uri): uri is string => typeof uri === "string")
      : undefined;
  return {
    clientId,
    clientName,
    scope: normalizeScope(item.scope),
    issuedAt,
    expiresAt: rawExpires,
    ...(redirectUris ? { redirectUris } : {}),
  };
}

function formatDate(ms: number, language: Language): string {
  return new Date(ms).toLocaleDateString(language === "zh-CN" ? "zh-CN" : "en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

function generateLocalPairingCode(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID().replace(/-/gu, "");
  }
  const bytes = Array.from({ length: 16 }, () => Math.floor(Math.random() * 256));
  return bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function errorText(reason: unknown): string {
  return (reason instanceof Error ? reason.message : String(reason)).replace(
    /^Error invoking remote method '[^']+': (?:Error: )?/u,
    "",
  );
}

function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).then(() => true, () => false);
  }
  return Promise.resolve(false);
}

const copy = {
  "zh-CN": {
    title: "外部 Agent（OAuth 2.1 MCP）",
    description:
      "通过标准 OAuth 2.1（PKCE S256 + RFC 9728 资源发现）连接外部 Claude Code、Codex 或 ChatGPT MCP 客户端，按需签发一次性配对码并管理 30 天客户端授权。",
    endpointLabel: "MCP Endpoint URL",
    endpointDesc: "本机回环或经隧道/HTTPS 暴露的 MCP 入口地址。",
    metadataLabel: "RFC 9728 Metadata URL",
    metadataDesc: "OAuth 受保护资源元数据发现端点（/.well-known/oauth-protected-resource）。",
    snippetsTitle: "一键复制接入命令",
    claudeTitle: "Claude Code",
    codexTitle: "Codex",
    genericTitle: "ChatGPT / 通用 OAuth MCP",
    pkceNotice: "强制使用 OAuth 2.1 + PKCE（S256）与公开客户端动态注册（token_endpoint_auth_method=none），无需客户端密钥。",
    copy: "复制",
    copied: "已复制",
    copyClaude: "复制 Claude Code 命令",
    copyCodex: "复制 Codex 命令",
    copyGeneric: "复制通用 OAuth MCP 配置",
    scopeLabel: "授权范围",
    scopeDesc: "决定下一次生成的一次性配对码允许外部 Agent 调用的工具权限上限。",
    scopes: {
      "read-only": "只读",
      supervised: "受控写入",
      "full-access": "完全访问",
    } satisfies Record<OAuthMcpScope, string>,
    pairingLabel: "一次性配对码",
    pairingDesc: "在外部客户端弹出的 OAuth 审批页输入配对码完成授权；配对码 10 分钟后自动失效且仅可使用一次。",
    generatePairing: "生成一次性配对码",
    generating: "正在生成…",
    pairingReady: "一次性配对码已生成（10 分钟内有效，仅限单次审批）：",
    clientsTitle: "已授权 OAuth 客户端",
    clientsDesc: "访问令牌默认有效期为 30 天；撤销后会立即作废该客户端的全部待审批请求与访问令牌。",
    clientsEmpty: "暂无已授权的外部 OAuth 客户端。",
    colClient: "客户端",
    colScope: "已授范围",
    colDates: "签发 / 30 天到期",
    colAction: "操作",
    issuedPrefix: "签发",
    expiresPrefix: "到期",
    revoke: "撤销",
    revoking: "正在撤销…",
    revokedNotice: (name: string) => `已撤销「${name}」的 OAuth 授权。`,
    transportLive: "OAuth 2.1 已就绪",
    transportLocal: "本地预览模式",
  },
  en: {
    title: "Outside Agents (OAuth 2.1 MCP)",
    description:
      "Connect external Claude Code, Codex, or ChatGPT MCP clients via OAuth 2.1 (S256 PKCE + RFC 9728 metadata discovery), issue one-time pairing codes, and manage 30-day client grants.",
    endpointLabel: "MCP Endpoint URL",
    endpointDesc: "Loopback or HTTPS tunnel endpoint exposed to external MCP clients.",
    metadataLabel: "RFC 9728 Metadata URL",
    metadataDesc: "OAuth Protected Resource Metadata discovery URL (/.well-known/oauth-protected-resource).",
    snippetsTitle: "Quick-copy setup snippets",
    claudeTitle: "Claude Code",
    codexTitle: "Codex",
    genericTitle: "ChatGPT / Generic OAuth MCP",
    pkceNotice:
      "Requires OAuth 2.1 Authorization Code with S256 PKCE and public dynamic client registration (token_endpoint_auth_method=none).",
    copy: "Copy",
    copied: "Copied",
    copyClaude: "Copy Claude Code setup",
    copyCodex: "Copy Codex setup",
    copyGeneric: "Copy ChatGPT / Generic OAuth MCP setup",
    scopeLabel: "Grant scope",
    scopeDesc: "Maximum tool capability scope authorized by the next one-time pairing code.",
    scopes: {
      "read-only": "Read only",
      supervised: "Supervised",
      "full-access": "Full access",
    } satisfies Record<OAuthMcpScope, string>,
    pairingLabel: "One-time pairing code",
    pairingDesc:
      "Enter this code on the OAuth approval screen when an outside agent connects. Expires after 10 minutes and can only be used once.",
    generatePairing: "Generate One-Time Pairing Code",
    generating: "Generating…",
    pairingReady: "One-time pairing code generated (valid for 10 minutes, single use):",
    clientsTitle: "Authorized OAuth Clients",
    clientsDesc:
      "Issued OAuth access tokens expire after 30 days. Revoking a client immediately invalidates all of its active tokens and pending codes.",
    clientsEmpty: "No outside OAuth clients have been authorized yet.",
    colClient: "Client",
    colScope: "Granted scope",
    colDates: "Issued / Expires (30-day)",
    colAction: "Action",
    issuedPrefix: "Issued",
    expiresPrefix: "Expires",
    revoke: "Revoke",
    revoking: "Revoking…",
    revokedNotice: (name: string) => `Revoked OAuth access for “${name}”.`,
    transportLive: "OAuth 2.1 ready",
    transportLocal: "Local preview mode",
  },
} as const;

export function OutsideAgentsOAuthSection({
  language,
  invoke,
  initialEndpointUrl,
  initialClients = [],
}: OutsideAgentsOAuthSectionProps): React.JSX.Element {
  const t = copy[language];
  const caller = useMemo<OAuthMcpInvoke | undefined>(() => {
    if (invoke) return invoke;
    if (typeof window !== "undefined" && typeof window.moshi?.invoke === "function") {
      return (channel, payload) => window.moshi.invoke(channel, payload);
    }
    return undefined;
  }, [invoke]);

  const [endpointUrl, setEndpointUrl] = useState(initialEndpointUrl?.trim() || DEFAULT_ENDPOINT_URL);
  const [explicitMetadataUrl, setExplicitMetadataUrl] = useState<string | null>(null);
  const [clients, setClients] = useState<AuthorizedOAuthClient[]>(() => [...initialClients]);
  const [scope, setScope] = useState<OAuthMcpScope>("read-only");
  const [pairing, setPairing] = useState<OAuthPairingCodeResult | null>(null);
  const [generating, setGenerating] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [liveBackend, setLiveBackend] = useState(false);

  const loadStatus = useCallback(async (): Promise<void> => {
    if (!caller) {
      setLiveBackend(false);
      return;
    }

    let loadedPrimary = false;
    try {
      const payload = await caller<OAuthMcpStatusPayload | null>(oauthMcpChannels.status);
      if (payload && typeof payload === "object") {
        loadedPrimary = true;
        setLiveBackend(true);
        if (typeof payload.endpointUrl === "string" && payload.endpointUrl.trim()) {
          setEndpointUrl(payload.endpointUrl.trim());
        }
        if (typeof payload.metadataUrl === "string" && payload.metadataUrl.trim()) {
          setExplicitMetadataUrl(payload.metadataUrl.trim());
        }
        if (Array.isArray(payload.clients)) {
          setClients(
            payload.clients
              .map(normalizeClient)
              .filter((client): client is AuthorizedOAuthClient => client !== null),
          );
        }
      }
    } catch {
      // Fallback to existing hosted MCP status channel to inherit the active MCP URL.
    }

    if (!loadedPrimary) {
      try {
        const legacy = await caller<McpPublicStatus | null>(agentAccessChannels.mcpStatus);
        if (legacy && typeof legacy === "object" && typeof legacy.url === "string" && legacy.url.trim()) {
          setEndpointUrl(legacy.url.trim());
        }
      } catch {
        // Keep default loopback endpoint without surfacing an alert.
      }

      try {
        const listed = await caller<unknown>(oauthMcpChannels.listClients);
        if (Array.isArray(listed)) {
          setLiveBackend(true);
          setClients(
            listed
              .map(normalizeClient)
              .filter((client): client is AuthorizedOAuthClient => client !== null),
          );
        }
      } catch {
        // Optional channel when desktop OAuth bridge is not registered yet.
      }
    }
  }, [caller]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const metadataUrl = explicitMetadataUrl || deriveProtectedResourceMetadataUrl(endpointUrl);
  const snippets = useMemo(() => buildOAuthSnippets(endpointUrl), [endpointUrl]);

  const handleCopy = (key: string, text: string): void => {
    void copyText(text).then(() => {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((current) => (current === key ? null : current)), 1800);
    });
  };

  const handleGeneratePairing = async (): Promise<void> => {
    setGenerating(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      let generated: OAuthPairingCodeResult | null = null;
      if (caller) {
        try {
          const response = await caller<unknown>(oauthMcpChannels.createPairingCode, { scope });
          if (typeof response === "string" && response.trim()) {
            generated = {
              code: response.trim(),
              scope,
              expiresAt: Date.now() + OAUTH_PAIRING_TTL_MS,
            };
            setLiveBackend(true);
          } else if (
            response &&
            typeof response === "object" &&
            typeof (response as { code?: unknown }).code === "string"
          ) {
            const payload = response as { code: string; scope?: unknown; expiresAt?: unknown };
            generated = {
              code: payload.code.trim(),
              scope: normalizeScope(payload.scope ?? scope),
              expiresAt:
                typeof payload.expiresAt === "number"
                  ? toMilliseconds(payload.expiresAt)
                  : Date.now() + OAUTH_PAIRING_TTL_MS,
            };
            setLiveBackend(true);
          }
        } catch (reason) {
          // If backend explicitly rejected (not just missing handler), fall back only when not live.
          if (liveBackend) {
            setErrorMessage(errorText(reason));
            return;
          }
        }
      }

      if (!generated) {
        generated = {
          code: generateLocalPairingCode(),
          scope,
          expiresAt: Date.now() + OAUTH_PAIRING_TTL_MS,
        };
      }
      setPairing(generated);
    } finally {
      setGenerating(false);
    }
  };

  const handleRevoke = async (client: AuthorizedOAuthClient): Promise<void> => {
    setRevokingId(client.clientId);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      if (caller) {
        try {
          await caller(oauthMcpChannels.revokeClient, { clientId: client.clientId });
        } catch (reason) {
          if (liveBackend) {
            setErrorMessage(errorText(reason));
            return;
          }
        }
      }
      setClients((current) => current.filter((item) => item.clientId !== client.clientId));
      setStatusMessage(t.revokedNotice(client.clientName));
    } finally {
      setRevokingId(null);
    }
  };

  const scopeOptions: ReadonlyArray<{ value: OAuthMcpScope; label: string }> = [
    { value: "read-only", label: t.scopes["read-only"] },
    { value: "supervised", label: t.scopes.supervised },
    { value: "full-access", label: t.scopes["full-access"] },
  ];

  return (
    <section className="phase2-section oauth-mcp-section" aria-label={t.title}>
      <SettingsGroupCard
        title={t.title}
        description={t.description}
        action={
          <span className={`settings-chip${liveBackend ? " settings-chip--ok" : ""}`}>
            {liveBackend ? t.transportLive : t.transportLocal}
          </span>
        }
      >
        <SettingsRowControl
          label={t.endpointLabel}
          description={t.endpointDesc}
          control={
            <div className="oauth-mcp__url-box">
              <code data-testid="oauth-mcp-endpoint-url">{endpointUrl}</code>
              <button
                type="button"
                className="settings-button settings-button--small"
                aria-label={`${t.copy} ${t.endpointLabel}`}
                onClick={() => handleCopy("endpoint", endpointUrl)}
              >
                {copiedKey === "endpoint" ? t.copied : t.copy}
              </button>
            </div>
          }
        />

        <SettingsRowControl
          label={t.metadataLabel}
          description={t.metadataDesc}
          control={
            <div className="oauth-mcp__url-box">
              <code data-testid="oauth-mcp-metadata-url">{metadataUrl}</code>
              <button
                type="button"
                className="settings-button settings-button--small"
                aria-label={`${t.copy} ${t.metadataLabel}`}
                onClick={() => handleCopy("metadata", metadataUrl)}
              >
                {copiedKey === "metadata" ? t.copied : t.copy}
              </button>
            </div>
          }
        />

        <div className="oauth-mcp__block">
          <strong className="oauth-mcp__subheading">{t.snippetsTitle}</strong>
          <div className="oauth-mcp__snippets">
            <div className="oauth-mcp__snippet-card">
              <div className="oauth-mcp__snippet-head">
                <strong>{t.claudeTitle}</strong>
                <button
                  type="button"
                  className="settings-button settings-button--small"
                  aria-label={t.copyClaude}
                  onClick={() => handleCopy("claude", snippets.claudeCode)}
                >
                  {copiedKey === "claude" ? t.copied : t.copy}
                </button>
              </div>
              <pre data-testid="oauth-snippet-claude">{snippets.claudeCode}</pre>
            </div>

            <div className="oauth-mcp__snippet-card">
              <div className="oauth-mcp__snippet-head">
                <strong>{t.codexTitle}</strong>
                <button
                  type="button"
                  className="settings-button settings-button--small"
                  aria-label={t.copyCodex}
                  onClick={() => handleCopy("codex", snippets.codex)}
                >
                  {copiedKey === "codex" ? t.copied : t.copy}
                </button>
              </div>
              <pre data-testid="oauth-snippet-codex">{snippets.codex}</pre>
            </div>

            <div className="oauth-mcp__snippet-card">
              <div className="oauth-mcp__snippet-head">
                <strong>{t.genericTitle}</strong>
                <button
                  type="button"
                  className="settings-button settings-button--small"
                  aria-label={t.copyGeneric}
                  onClick={() => handleCopy("generic", snippets.generic)}
                >
                  {copiedKey === "generic" ? t.copied : t.copy}
                </button>
              </div>
              <pre data-testid="oauth-snippet-generic">{snippets.generic}</pre>
              <small className="oauth-mcp__pkce-note">{t.pkceNotice}</small>
            </div>
          </div>
        </div>

        <SettingsRowControl
          label={t.scopeLabel}
          description={t.scopeDesc}
          control={
            <SettingsSegmented<OAuthMcpScope>
              ariaLabel={t.scopeLabel}
              value={scope}
              options={scopeOptions}
              onChange={(next) => setScope(next)}
            />
          }
        />

        <SettingsRowControl
          label={t.pairingLabel}
          description={t.pairingDesc}
          alignTop={Boolean(pairing)}
          control={
            <button
              type="button"
              className="settings-button settings-button--primary settings-button--small"
              disabled={generating}
              onClick={() => void handleGeneratePairing()}
            >
              {generating ? t.generating : t.generatePairing}
            </button>
          }
        />

        {pairing ? (
          <div className="oauth-mcp__block">
            <div className="oauth-mcp__pairing-box" role="status">
              <div className="oauth-mcp__pairing-meta">
                <span>{t.pairingReady}</span>
                <span className="settings-chip settings-chip--blue">{t.scopes[pairing.scope]}</span>
              </div>
              <div className="oauth-mcp__pairing-code-row">
                <code data-testid="oauth-pairing-code">{pairing.code}</code>
                <button
                  type="button"
                  className="settings-button settings-button--small"
                  aria-label={`${t.copy} ${t.pairingLabel}`}
                  onClick={() => handleCopy("pairing", pairing.code)}
                >
                  {copiedKey === "pairing" ? t.copied : t.copy}
                </button>
              </div>
            </div>
          </div>
        ) : null}

        <div className="oauth-mcp__block">
          <div className="oauth-mcp__clients-head">
            <strong>{t.clientsTitle}</strong>
            <small>{t.clientsDesc}</small>
          </div>

          {clients.length === 0 ? (
            <p className="settings-hint oauth-mcp__empty">{t.clientsEmpty}</p>
          ) : (
            <div className="oauth-mcp__table-wrap">
              <table className="oauth-mcp__table" aria-label={t.clientsTitle}>
                <thead>
                  <tr>
                    <th scope="col">{t.colClient}</th>
                    <th scope="col">{t.colScope}</th>
                    <th scope="col">{t.colDates}</th>
                    <th scope="col">{t.colAction}</th>
                  </tr>
                </thead>
                <tbody>
                  {clients.map((client) => {
                    const issuedMs = toMilliseconds(client.issuedAt);
                    const expiresMs =
                      client.expiresAt !== undefined
                        ? toMilliseconds(client.expiresAt)
                        : issuedMs + OAUTH_ACCESS_TTL_MS;
                    const busy = revokingId === client.clientId;
                    return (
                      <tr key={client.clientId}>
                        <td>
                          <div className="oauth-mcp__client-cell">
                            <strong>{client.clientName}</strong>
                            <small>
                              <code>{client.clientId}</code>
                            </small>
                          </div>
                        </td>
                        <td>
                          <span className="settings-chip">{t.scopes[client.scope]}</span>
                        </td>
                        <td>
                          <div className="oauth-mcp__dates-cell">
                            <span>
                              {t.issuedPrefix}: {formatDate(issuedMs, language)}
                            </span>
                            <small>
                              {t.expiresPrefix}: {formatDate(expiresMs, language)}
                            </small>
                          </div>
                        </td>
                        <td>
                          <button
                            type="button"
                            className="settings-button settings-button--small settings-button--ghost"
                            aria-label={`${t.revoke} ${client.clientName}`}
                            disabled={busy}
                            onClick={() => void handleRevoke(client)}
                          >
                            {busy ? t.revoking : t.revoke}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {errorMessage ? (
          <p className="dialog-error oauth-mcp__feedback" role="alert">
            {errorMessage}
          </p>
        ) : null}

        {statusMessage ? (
          <p className="settings-list__note oauth-mcp__feedback" role="status">
            {statusMessage}
          </p>
        ) : null}
      </SettingsGroupCard>
    </section>
  );
}
