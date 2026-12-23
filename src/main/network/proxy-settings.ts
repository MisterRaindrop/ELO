// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import {
  getProxyBypassRulesFromEnvironment,
  getProxyUrlFromEnvironment,
  normalizeProxyBypassRules,
  normalizeProxyUrl,
  type NetworkProxySettings,
} from "../../shared/network/network-proxy";
import { runBoundedProxyApplication } from "./bounded-proxy-application";
import { defaultProxySession, type ProxySession } from "./electron-default-proxy-session";
import {
  clearElectronProxyCredentialsForSession,
  haveSameElectronProxyCredentials,
  separateElectronProxyCredentials,
  setElectronProxyCredentialsForSession,
  type ElectronProxyCredentials,
} from "./electron-proxy-credentials";
import { resolveProxyPolicyWithoutSession, type ProxyApplyResult } from "./proxy-policy-resolution";

const DEFAULT_PROXY_PROBE_URLS = [
  "https://api.anthropic.com/",
  "http://example.com/",
] as const;

export type ProxyEnvInput =
  | Record<string, string | undefined>
  | (() => Promise<Record<string, string | undefined>> | Record<string, string | undefined>);

interface SessionProxyApplicationState {
  appliedKey: string | null;
  settledKey: string | null;
  appliedResult: Extract<ProxyApplyResult, { source: "settings" | "env" }> | null;
  credentials: ElectronProxyCredentials | null;
  tail: Promise<unknown>;
  readiness: "ready" | "pending" | "failed";
  retired: boolean;
}

const sessionProxyApplications = new WeakMap<ProxySession, SessionProxyApplicationState>();

function proxyMemoKey(result: ProxyApplyResult): string {
  return result.source === "settings" || result.source === "env"
    ? `${result.source}\0${result.proxyRules}\0${result.proxyBypassRules ?? ""}`
    : result.source;
}

async function resolveEnvInput(envInput: ProxyEnvInput | undefined): Promise<Record<string, string | undefined>> {
  if (!envInput) return process.env;
  if (typeof envInput === "function") {
    try {
      return await envInput();
    } catch {
      return process.env;
    }
  }
  return envInput;
}

export function clearProxySessionCredentials(proxySession: ProxySession): void {
  const state = sessionProxyApplications.get(proxySession);
  if (state) {
    state.credentials = null;
  }
  clearElectronProxyCredentialsForSession(proxySession);
}

/** Wait for the newest policy; apply errors keep requests fail-closed. */
export async function awaitProxySessionApplication(proxySession: ProxySession): Promise<boolean> {
  while (true) {
    const state = sessionProxyApplications.get(proxySession);
    if (!state || state.retired) {
      return !state;
    }
    const observed = state.tail;
    try {
      await observed;
    } catch {
      if (state.tail === observed) {
        return false;
      }
      continue;
    }
    if (state.tail === observed) {
      return !state.retired;
    }
  }
}

/** Readiness without waiting: true only once the newest policy applied (or none is tracked). */
export function isProxySessionApplicationReady(proxySession: ProxySession): boolean {
  const state = sessionProxyApplications.get(proxySession);
  return !state || (!state.retired && state.readiness === "ready");
}

export function getProxySessionApplicationReadiness(
  proxySession: ProxySession,
): boolean | Promise<boolean> {
  const state = sessionProxyApplications.get(proxySession);
  if (!state) {
    return true;
  }
  if (state.retired || state.readiness === "failed") {
    return false;
  }
  if (state.readiness === "ready") {
    return true;
  }
  return awaitProxySessionApplication(proxySession);
}

export async function releaseProxySessionApplication(
  proxySession: ProxySession,
  allowRetired = false,
): Promise<void> {
  await enqueueSessionProxyApplication(
    proxySession,
    async (state) => {
      await releaseSessionProxyPin(proxySession, state);
      clearElectronProxyCredentialsForSession(proxySession);
      return { source: "none" };
    },
    allowRetired,
  );
}

export async function retireProxySessionApplication(proxySession: ProxySession): Promise<void> {
  const state = getSessionProxyApplicationState(proxySession);
  state.retired = true;
  try {
    await releaseProxySessionApplication(proxySession, true);
  } finally {
    clearProxySessionCredentials(proxySession);
  }
}

function getSessionProxyApplicationState(proxySession: ProxySession): SessionProxyApplicationState {
  let state = sessionProxyApplications.get(proxySession);
  if (!state) {
    state = {
      appliedKey: null,
      settledKey: null,
      appliedResult: null,
      credentials: null,
      tail: Promise.resolve(),
      readiness: "ready",
      retired: false,
    };
    sessionProxyApplications.set(proxySession, state);
  }
  return state;
}

function enqueueSessionProxyApplication(
  proxySession: ProxySession,
  apply: (state: SessionProxyApplicationState) => Promise<ProxyApplyResult>,
  allowRetired = false,
): Promise<ProxyApplyResult> {
  const state = getSessionProxyApplicationState(proxySession);
  if (state.retired && !allowRetired) {
    return Promise.reject(new Error("Proxy session is retired"));
  }
  const operation = state.tail
    .catch(() => undefined)
    .then(() => runBoundedProxyApplication(() => apply(state)));
  state.tail = operation;
  state.readiness = "pending";
  const settle = (readiness: "ready" | "failed") => (): void => {
    if (state.tail === operation) {
      state.readiness = readiness;
    }
  };
  void operation.then(settle("ready"), settle("failed"));
  return operation;
}

export function applyProxySettingsToSession(
  proxySession: ProxySession,
  settings: NetworkProxySettings,
  options: { env?: ProxyEnvInput; probeUrl?: string } = {},
): Promise<ProxyApplyResult> {
  return enqueueSessionProxyApplication(proxySession, (state) =>
    resolveAndApplySessionProxy(proxySession, state, settings, options),
  );
}

async function hasSystemProxy(proxySession: ProxySession, probeUrl: string | undefined): Promise<boolean> {
  const urls = probeUrl ? [probeUrl] : DEFAULT_PROXY_PROBE_URLS;
  for (const url of urls) {
    if ((await proxySession.resolveProxy(url)) !== "DIRECT") {
      return true;
    }
  }
  return false;
}

async function resolveAndApplySessionProxy(
  proxySession: ProxySession,
  state: SessionProxyApplicationState,
  settings: NetworkProxySettings,
  options: { env?: ProxyEnvInput; probeUrl?: string },
): Promise<ProxyApplyResult> {
  const configured = normalizeProxyUrl(settings.httpProxyUrl);
  if (configured.ok && configured.value) {
    const { proxyRules, credentials } = separateElectronProxyCredentials(configured.value);
    const bypassRules = normalizeProxyBypassRules(settings.httpProxyBypassRules);
    const result: ProxyApplyResult = {
      source: "settings",
      proxyRules,
      ...(bypassRules ? { proxyBypassRules: bypassRules } : {}),
    };
    return applySessionProxyResult(proxySession, state, result, credentials);
  }

  // Always release any pinned proxy before probing so system-proxy changes take precedence over env.
  await releaseSessionProxyPin(proxySession, state);
  if (await hasSystemProxy(proxySession, options.probeUrl)) {
    return { source: "system" };
  }

  const env = await resolveEnvInput(options.env);
  const envProxy = getProxyUrlFromEnvironment(env);
  if (!envProxy.ok) {
    return { source: configured.ok ? "invalid-env" : "invalid-settings" };
  }
  if (!envProxy.value) {
    return { source: configured.ok ? "none" : "invalid-settings" };
  }

  const { proxyRules, credentials } = separateElectronProxyCredentials(envProxy.value);
  const bypassRules = normalizeProxyBypassRules(getProxyBypassRulesFromEnvironment(env));
  return applySessionProxyResult(
    proxySession,
    state,
    {
      source: "env",
      proxyRules,
      ...(bypassRules ? { proxyBypassRules: bypassRules } : {}),
    },
    credentials,
  );
}

async function releaseSessionProxyPin(
  proxySession: ProxySession,
  state: SessionProxyApplicationState,
): Promise<void> {
  if (state.appliedKey === null) {
    return;
  }
  const hadCredentials = state.credentials !== null;
  await proxySession.setProxy({ mode: "system" });
  // Retain the pin marker until stale pooled connections and auth cache clear so retries cannot skip cleanup.
  state.settledKey = null;
  state.credentials = null;
  setElectronProxyCredentialsForSession(proxySession, null);
  if (hadCredentials) {
    await proxySession.clearAuthCache?.();
  }
  await proxySession.closeAllConnections?.();
  state.appliedKey = null;
  state.appliedResult = null;
}

async function applySessionProxyResult(
  proxySession: ProxySession,
  state: SessionProxyApplicationState,
  result: Extract<ProxyApplyResult, { source: "settings" | "env" }>,
  credentials: ElectronProxyCredentials | null,
): Promise<ProxyApplyResult> {
  const key = proxyMemoKey(result);
  const credentialsChanged = !haveSameElectronProxyCredentials(state.credentials, credentials);
  if (state.settledKey === key && !credentialsChanged) {
    return result;
  }
  await proxySession.setProxy({
    mode: "fixed_servers",
    proxyRules: result.proxyRules,
    ...(result.proxyBypassRules ? { proxyBypassRules: result.proxyBypassRules } : {}),
  });
  state.appliedKey = key;
  state.settledKey = null;
  state.appliedResult = result;
  state.credentials = credentials;
  setElectronProxyCredentialsForSession(proxySession, credentials);
  if (credentialsChanged) {
    await proxySession.clearAuthCache?.();
  }
  await proxySession.closeAllConnections?.();
  state.settledKey = key;
  return result;
}

export async function ensureElectronProxyFromEnvironment(
  options: {
    proxySession?: ProxySession;
    env?: ProxyEnvInput;
    force?: boolean;
    probeUrl?: string;
  } = {},
): Promise<ProxyApplyResult> {
  const proxySession = options.proxySession ?? defaultProxySession();
  if (!proxySession) {
    const env = await resolveEnvInput(options.env);
    return resolveProxyPolicyWithoutSession({}, env);
  }
  return enqueueSessionProxyApplication(proxySession, (state) => {
    if (!options.force && state.appliedResult !== null) {
      if (state.settledKey === proxyMemoKey(state.appliedResult)) {
        return Promise.resolve(state.appliedResult);
      }
      return applySessionProxyResult(proxySession, state, state.appliedResult, state.credentials);
    }
    return resolveAndApplySessionProxy(proxySession, state, {}, options);
  });
}

export function applyElectronProxySettings(
  settings: NetworkProxySettings,
  options: {
    proxySession?: ProxySession;
    env?: ProxyEnvInput;
    probeUrl?: string;
  } = {},
): Promise<ProxyApplyResult> {
  const proxySession = options.proxySession ?? defaultProxySession();
  if (!proxySession) {
    return resolveEnvInput(options.env).then((env) => resolveProxyPolicyWithoutSession(settings, env));
  }
  return applyProxySettingsToSession(proxySession, settings, {
    env: options.env,
    probeUrl: options.probeUrl,
  });
}
