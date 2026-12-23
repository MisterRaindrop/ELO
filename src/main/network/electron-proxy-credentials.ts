// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { normalizeProxyUrl } from "../../shared/network/network-proxy";
import type { ProxySession } from "./electron-default-proxy-session";

export interface ElectronProxyCredentials {
  host: string;
  port: number;
  username: string;
  password: string;
}

export interface ElectronProxyConfig {
  proxyRules: string;
  credentials: ElectronProxyCredentials | null;
}

const DEFAULT_PROXY_PORTS: Record<string, number> = {
  "http:": 80,
  "https:": 443,
  "socks:": 1080,
  "socks4:": 1080,
  "socks5:": 1080,
  "socks5h:": 1080,
};

const proxyCredentialsBySession = new WeakMap<ProxySession, ElectronProxyCredentials>();

function decodeProxyCredential(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeProxyHost(host: string): string {
  return host.replace(/^\[|\]$/gu, "").toLowerCase();
}

/**
 * Separates inline proxy credentials for Electron's `login` challenge handler and normalizes
 * `socks5h://` to Chromium's `socks5://` (Chromium performs remote DNS resolution over SOCKS5).
 */
export function separateElectronProxyCredentials(proxyUrl: string): ElectronProxyConfig {
  const url = new URL(proxyUrl);
  const hasCredentials = Boolean(url.username || url.password);
  const credentials = hasCredentials
    ? {
        host: normalizeProxyHost(url.hostname),
        port: url.port ? Number(url.port) : (DEFAULT_PROXY_PORTS[url.protocol] ?? 0),
        username: decodeProxyCredential(url.username),
        password: decodeProxyCredential(url.password),
      }
    : null;
  url.username = "";
  url.password = "";
  const normalized = normalizeProxyUrl(url.toString());
  const rawRule = normalized.ok ? normalized.value : "";
  const proxyRules = rawRule.startsWith("socks5h://") ? `socks5://${rawRule.slice("socks5h://".length)}` : rawRule;
  return { proxyRules, credentials };
}

export function haveSameElectronProxyCredentials(
  left: ElectronProxyCredentials | null,
  right: ElectronProxyCredentials | null,
): boolean {
  return (
    left?.host === right?.host &&
    left?.port === right?.port &&
    left?.username === right?.username &&
    left?.password === right?.password
  );
}

export function setElectronProxyCredentialsForSession(
  proxySession: ProxySession,
  credentials: ElectronProxyCredentials | null,
): void {
  if (credentials) {
    proxyCredentialsBySession.set(proxySession, credentials);
  } else {
    proxyCredentialsBySession.delete(proxySession);
  }
}

export function clearElectronProxyCredentialsForSession(proxySession: ProxySession): void {
  proxyCredentialsBySession.delete(proxySession);
}

export function hasElectronProxyCredentialsForSession(proxySession: ProxySession): boolean {
  return proxyCredentialsBySession.has(proxySession);
}

export function getElectronProxyCredentialsForChallenge(
  proxySession: ProxySession,
  authInfo: { isProxy: boolean; host: string; port: number },
): ElectronProxyCredentials | null {
  const credentials = proxyCredentialsBySession.get(proxySession);
  return authInfo.isProxy &&
    credentials?.host === normalizeProxyHost(authInfo.host) &&
    credentials.port === authInfo.port
    ? credentials
    : null;
}

export function handleElectronProxyLogin(
  event: { preventDefault(): void },
  webContents: { session: ProxySession } | null,
  _authenticationResponseDetails: unknown,
  authInfo: { isProxy: boolean; host: string; port: number; scheme?: string; realm?: string },
  callback: (username?: string, password?: string) => void,
  fallbackProxySessions?: ProxySession | readonly (ProxySession | null | undefined)[],
): void {
  if (!authInfo.isProxy) {
    return;
  }
  const candidates: ProxySession[] = [];
  if (webContents?.session) {
    candidates.push(webContents.session);
  } else if (Array.isArray(fallbackProxySessions)) {
    for (const candidate of fallbackProxySessions) {
      if (candidate && !candidates.includes(candidate)) candidates.push(candidate);
    }
  } else if (fallbackProxySessions && "resolveProxy" in fallbackProxySessions && !candidates.includes(fallbackProxySessions)) {
    candidates.push(fallbackProxySessions);
  }
  for (const proxySession of candidates) {
    const credentials = getElectronProxyCredentialsForChallenge(proxySession, authInfo);
    if (credentials) {
      event.preventDefault();
      callback(credentials.username, credentials.password);
      return;
    }
  }
}
