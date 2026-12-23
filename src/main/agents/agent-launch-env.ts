import type { ProviderAccountLaunchEnv } from "../../shared/provider-accounts";
import type { TerminalAgentId } from "../../shared/agent-catalog";
import { startupUpdateSuppressionEnv } from "../../shared/agent-startup-update-prompt";
import { loginEnvironment, withLoopbackNoProxy } from "../login-environment";
import type { AgentLocation } from "./agent-backend";

const SECRET_ENV_SEGMENT = /(?:^|_)(?:KEY|TOKEN|TOKENS|SECRET|SECRETS|PASSWORD|PASSWD|CREDENTIAL|CREDENTIALS|AUTH|PRIVATE|COOKIE|COOKIES|SESSION)(?:_|$)/iu;
const SECRET_ENV_NAMES = new Set(["APIKEY", "ACCESSKEY", "ACCESSTOKEN", "PGPASSWORD"]);
const CONNECTION_ENV_SEGMENT = /(?:^|_)(?:PASS|PWD|DSN|CONNECTION_STRING|CONN_STR|(?:DATABASE|DB|REDIS|MONGO(?:DB)?|POSTGRES(?:QL)?|MYSQL)_(?:URI|URL))(?:_|$)/iu;
const URI_CREDENTIALS = /[a-z][a-z0-9+.-]*:\/\/[^:@/\s]*:[^@/\s]+@/iu;

/** Names whose values were already protected in version 3 launch defaults. */
export function isSensitiveEnvKey(name: string): boolean {
  return SECRET_ENV_SEGMENT.test(name) || SECRET_ENV_NAMES.has(name.toUpperCase());
}

/** Also protect connection settings and URI credentials supplied under any environment name. */
export function isSecretAgentEnvVar(name: string, value?: string): boolean {
  return isSensitiveEnvKey(name) || CONNECTION_ENV_SEGMENT.test(name) || hasEmbeddedEnvCredentials(value);
}

export function hasEmbeddedEnvCredentials(value: string | undefined): boolean {
  return URI_CREDENTIALS.test(value ?? "");
}

/** Account isolation is a child-process change, never a change to Moshi's environment. */
export function applyAccountLaunchEnv(
  baseEnv: Record<string, string | undefined>,
  accountEnv?: ProviderAccountLaunchEnv,
): Record<string, string | undefined> {
  const env = { ...baseEnv };
  for (const key of accountEnv?.unset ?? []) delete env[key];
  return Object.assign(env, accountEnv?.env);
}

/** Login shell + Moshi AI/app proxy, then account, controls, and explicit per-run overrides. */
export async function resolveLocalAgentEnv(options: {
  agent?: TerminalAgentId;
  baseEnv?: Record<string, string | undefined>;
  accountEnv?: ProviderAccountLaunchEnv;
  extraEnv?: Record<string, string>;
  controlEnv?: Record<string, string>;
  includeLoopbackNoProxy?: boolean;
}): Promise<Record<string, string | undefined>> {
  const env = {
    ...applyAccountLaunchEnv(options.baseEnv ?? await loginEnvironment(), options.accountEnv),
    ...options.controlEnv,
    ...options.extraEnv,
  };
  if (options.agent) Object.assign(env, startupUpdateSuppressionEnv(options.agent, env));
  return options.includeLoopbackNoProxy ? withLoopbackNoProxy(env) : env;
}

/** Parse rather than redact URLs: only a validated hostname can leave this module. */
function hostUrl(value: string | undefined, defaultProtocol = "https:"): URL | undefined {
  if (!value?.trim()) return undefined;
  try {
    const url = new URL(value.includes("://") ? value : `${defaultProtocol}//${value}`);
    return /^[a-z0-9._:[\]-]+$/iu.test(url.hostname) ? url : undefined;
  } catch {
    return undefined;
  }
}

/** Empty for unrelated failures. Error bodies are used only for classification, never displayed. */
export function formatSanitizedAgentDiagnostics(options: {
  provider: string;
  location: AgentLocation;
  env?: Record<string, string | undefined>;
  accountLabel?: string;
  errorMessage: string;
}): string {
  if (!/\b403\b|forbidden|region|country|network|proxy|fetch failed|failed to fetch|connection|connect_error|ECONN\w*|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|timeout|timed out|socket|TLS|certificate|网络|代理|地区|区域|超时|连接|证书/iu.test(options.errorMessage)) return "";
  const env = options.env ?? {};
  const host = options.location.kind === "local" ? "local" : `ssh:${hostUrl(options.location.host.address, "ssh:")?.hostname ?? "未知主机"}`;
  const endpoint = env.ANTHROPIC_BASE_URL?.trim() ? hostUrl(env.ANTHROPIC_BASE_URL)?.hostname ?? "无法识别" : "api.anthropic.com";
  // Match the HTTPS endpoint's proxy precedence; HTTP_PROXY is also shown when it is the only setting.
  const proxyValue = [env.https_proxy, env.HTTPS_PROXY, env.all_proxy, env.ALL_PROXY, env.http_proxy, env.HTTP_PROXY].find((value) => value?.trim());
  const proxy = hostUrl(proxyValue, "http:");
  const port = proxy?.port || (proxy?.protocol === "https:" ? "443" : proxy?.protocol === "http:" ? "80" : "1080");
  const proxyHost = proxy ? `${proxy.hostname}:${port}` : proxyValue ? "代理地址无法识别" : "未配置代理";
  // Labels are public metadata by contract; keep the diagnostic to one concise line.
  const label = options.accountLabel?.replace(/[\u0000-\u001f\u007f\u2028\u2029]/gu, " ").trim().slice(0, 80);
  const socks = options.provider.toLowerCase() === "claude"
    && [env.https_proxy, env.HTTPS_PROXY, env.all_proxy, env.ALL_PROXY, env.http_proxy, env.HTTP_PROXY].some((value) => /^socks(?:4|5h?)?:/iu.test(value?.trim() ?? ""));
  return `运行诊断：执行主机=${host}；端点=${endpoint}；代理=${proxyHost}${label ? `；账户=${label}` : ""}${socks ? "；Claude Code 需要 HTTP/HTTPS 代理，请将 SOCKS 代理改为 HTTP/HTTPS 代理" : ""}`;
}
