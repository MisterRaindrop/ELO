// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.

export interface NetworkProxySettings {
  httpProxyUrl?: string | null;
  httpProxyBypassRules?: string | null;
}

/** Canonical English validation copy; UI localizes by code. */
export const PROXY_URL_FAILURE_COPY = {
  tooLong: "Proxy URL is too long.",
  invalid: "Enter a valid proxy URL.",
  unsupportedProtocol: "Use an http, https, socks, socks4, socks5, or socks5h proxy URL.",
  missingHost: "Proxy URL must include a host.",
  socksCredentialsUnsupported:
    "SOCKS proxies with username/password are not supported. Use an HTTP(S) proxy or an unauthenticated local SOCKS proxy.",
} as const;

export const PROXY_URL_FAILURE_COPY_ZH: Record<ProxyUrlFailureCode, string> = {
  tooLong: "代理地址过长。",
  invalid: "请输入有效的代理地址，如 http://127.0.0.1:7890。",
  unsupportedProtocol: "仅支持 http、https、socks、socks4、socks5 或 socks5h 代理地址。",
  missingHost: "代理地址必须包含主机名。",
  socksCredentialsUnsupported: "SOCKS 代理暂不支持用户名/密码认证，请改用 HTTP(S) 代理或本地免密 SOCKS 代理。",
};

export type ProxyUrlFailureCode = keyof typeof PROXY_URL_FAILURE_COPY;

export type ProxyUrlValidationResult =
  | { ok: true; value: string; message?: undefined }
  | { ok: false; value: ""; message: string; code: ProxyUrlFailureCode };

function proxyUrlFailure(code: ProxyUrlFailureCode): ProxyUrlValidationResult {
  return { ok: false, value: "", message: PROXY_URL_FAILURE_COPY[code], code };
}

const PROXY_URL_MAX_LENGTH = 2048;
const PROXY_BYPASS_RULES_MAX_LENGTH = 4096;
const PROXY_PROTOCOLS = new Set(["http:", "https:", "socks:", "socks4:", "socks5:", "socks5h:"]);
const SOCKS_PROTOCOLS = new Set(["socks:", "socks4:", "socks5:", "socks5h:"]);
const LOOPBACK_BYPASS_ENTRIES = ["localhost", "127.0.0.1", "::1"] as const;

export const PROXY_ENV_KEYS = [
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
  "HTTP_PROXY",
  "http_proxy",
] as const;

const NO_PROXY_ENV_KEYS = ["NO_PROXY", "no_proxy"] as const;

/** Every environment variable consulted by the proxy readers below. */
export const PROXY_ENVIRONMENT_KEYS: readonly string[] = [...PROXY_ENV_KEYS, ...NO_PROXY_ENV_KEYS];

function formatProxyUrl(url: URL): string {
  const auth =
    url.username || url.password ? `${url.username}${url.password ? `:${url.password}` : ""}@` : "";
  return `${url.protocol}//${auth}${url.host}`;
}

export function normalizeProxyUrl(value: unknown): ProxyUrlValidationResult {
  if (typeof value !== "string") {
    return { ok: true, value: "" };
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return { ok: true, value: "" };
  }
  if (trimmed.length > PROXY_URL_MAX_LENGTH) {
    return proxyUrlFailure("tooLong");
  }
  if (/\s/u.test(trimmed)) {
    return proxyUrlFailure("invalid");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return proxyUrlFailure("invalid");
  }
  if (!PROXY_PROTOCOLS.has(parsed.protocol)) {
    return proxyUrlFailure("unsupportedProtocol");
  }
  if (!parsed.hostname) {
    return proxyUrlFailure("missingHost");
  }
  if (SOCKS_PROTOCOLS.has(parsed.protocol) && (parsed.username || parsed.password)) {
    return proxyUrlFailure("socksCredentialsUnsupported");
  }
  return { ok: true, value: formatProxyUrl(parsed) };
}

export function normalizeProxyBypassRules(value: unknown): string {
  if (typeof value !== "string") {
    return "";
  }
  return value
    .slice(0, PROXY_BYPASS_RULES_MAX_LENGTH)
    .split(/[;,\n]/u)
    .map((rule) => rule.trim())
    .filter(Boolean)
    .join(";");
}

/**
 * Translates a Chromium bypass rule entry into POSIX `NO_PROXY` syntax compatible with
 * `curl`, Go `net/http`, Python `urllib`, and Node clients (`*.internal` -> `.internal`).
 * Drops Chromium-only pseudo-tokens such as `<local>` and `<-loopback>`.
 */
function translateBypassRuleToNoProxy(rule: string): string | null {
  const trimmed = rule.trim();
  if (!trimmed) return null;
  if (trimmed === "*") return "*";
  if (trimmed.startsWith("<") && trimmed.endsWith(">")) return null;
  if (trimmed.startsWith("*.")) {
    const suffix = trimmed.slice(1);
    return suffix.length > 1 ? suffix : null;
  }
  return trimmed;
}

/** Formats stored/user bypass rules as a comma-separated NO_PROXY value. */
export function formatNoProxyValue(
  rules: string | null | undefined,
  options: { includeLoopback?: boolean } = {},
): string {
  const normalized = normalizeProxyBypassRules(rules);
  const entries = normalized
    ? normalized
        .split(";")
        .map(translateBypassRuleToNoProxy)
        .filter((entry): entry is string => Boolean(entry))
    : [];
  if (options.includeLoopback) {
    entries.push(...LOOPBACK_BYPASS_ENTRIES);
  }
  return [...new Set(entries.filter(Boolean))].join(",");
}

/**
 * Parses the first usable proxy directive from Chromium `session.resolveProxy(url)` output
 * (e.g. `"PROXY 127.0.0.1:7890; DIRECT"`, `"HTTPS proxy.local:8443"`, `"SOCKS5 127.0.0.1:1080"`).
 * Returns `undefined` when routing is `DIRECT` or no supported proxy directive is present.
 */
export function parseChromiumProxyDirective(resolved: string): string | undefined {
  for (const rawPart of resolved.split(";")) {
    const part = rawPart.trim();
    if (!part) continue;
    const upper = part.toUpperCase();
    if (upper === "DIRECT") return undefined;
    const match = /^(PROXY|HTTP|HTTPS|SOCKS|SOCKS4|SOCKS5)\s+(\S+)$/iu.exec(part);
    if (!match) continue;
    const scheme = match[1].toUpperCase();
    const authority = match[2];
    const protocol =
      scheme === "HTTPS"
        ? "https:"
        : scheme === "SOCKS5"
          ? "socks5:"
          : scheme === "SOCKS" || scheme === "SOCKS4"
            ? "socks4:"
            : "http:";
    const normalized = normalizeProxyUrl(`${protocol}//${authority}`);
    if (normalized.ok && normalized.value) {
      return normalized.value;
    }
  }
  return undefined;
}

export function getProxyUrlFromEnvironment(
  env: Record<string, string | undefined>,
): ProxyUrlValidationResult {
  for (const key of PROXY_ENV_KEYS) {
    if (env[key]) {
      return normalizeProxyUrl(env[key]);
    }
  }
  return { ok: true, value: "" };
}

export function getProxyBypassRulesFromEnvironment(
  env: Record<string, string | undefined>,
): string {
  for (const key of NO_PROXY_ENV_KEYS) {
    if (env[key]) {
      return normalizeProxyBypassRules(env[key]);
    }
  }
  return "";
}

export function buildConfiguredProxyEnv(
  settings: NetworkProxySettings | null | undefined,
  options: { includeLoopback?: boolean } = { includeLoopback: true },
): Record<string, string> {
  const proxy = normalizeProxyUrl(settings?.httpProxyUrl);
  if (!proxy.ok || !proxy.value) {
    return {};
  }
  const env: Record<string, string> = {
    HTTP_PROXY: proxy.value,
    HTTPS_PROXY: proxy.value,
    ALL_PROXY: proxy.value,
    http_proxy: proxy.value,
    https_proxy: proxy.value,
    all_proxy: proxy.value,
  };
  // Explicit proxy settings must not inherit shell NO_PROXY; only configured bypass rules (plus loopback) control exclusions.
  const noProxy = formatNoProxyValue(settings?.httpProxyBypassRules, {
    includeLoopback: options.includeLoopback !== false,
  });
  env.NO_PROXY = noProxy;
  env.no_proxy = noProxy;
  return env;
}

export function redactProxyUrl(value: string): string {
  const parsed = normalizeProxyUrl(value);
  if (!parsed.ok || !parsed.value) {
    return parsed.value;
  }
  const url = new URL(parsed.value);
  if (url.username || url.password) {
    url.username = "***";
    url.password = url.password ? "***" : "";
  }
  return formatProxyUrl(url);
}
