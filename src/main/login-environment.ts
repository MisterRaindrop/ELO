import { execFile } from "node:child_process";
import { delimiter } from "node:path";
import type { TerminalAgentId } from "../shared/agent-catalog";
import { isAccountProviderId, providerAccountSpec, SYSTEM_ACCOUNT_ID } from "../shared/provider-accounts";
import type { AgentLaunchDefaultsStore } from "./agent-catalog/AgentLaunchDefaultsStore";
import type { ProviderAccountService } from "./provider-accounts/ProviderAccountService";
import { isolatedTestEnvironment, testProfileRoot } from "./runtime-profile";
import {
  buildConfiguredProxyEnv,
  normalizeProxyBypassRules,
  normalizeProxyUrl,
  type NetworkProxySettings,
} from "../shared/network/network-proxy";

/**
 * Variables a GUI-launched app does not inherit from the user's shell but
 * local CLIs (codex) need: where they are installed, how to reach the
 * network, and where their configuration lives.
 */
const WANTED = /^(PATH|CODEX_HOME|CLAUDE_CONFIG_DIR|CLAUDE_SECURESTORAGE_CONFIG_DIR|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_BASE_URL|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_API_KEY|https?_proxy|HTTPS?_PROXY|all_proxy|ALL_PROXY|no_proxy|NO_PROXY|SSL_CERT_FILE|NODE_EXTRA_CA_CERTS)$/u;
const OPENCODE_QUOTA_KEYS = /^(OPENCODE_AUTH_CONTENT|OPENCODE_API_KEY|OPENCODE_DB|XDG_DATA_HOME)$/u;
const MARKER = "__MOSHI_LOGIN_ENV__";
const FALLBACK_PATH = ["/opt/homebrew/bin", "/usr/local/bin"];

interface ShellEnvironment {
  shared: Record<string, string>;
  opencode: Record<string, string>;
}
let cached: Promise<ShellEnvironment> | undefined;
let proxyOverride: string | undefined;
let proxyBypassRulesOverride = "";
let aiProxyOverride: string | undefined;
let aiProxyBypassRulesOverride = "";

/** The proxy set in Moshi's settings; it wins over the shell's. Empty clears it. */
export function setProxyOverride(proxy: string | undefined): void {
  const normalized = normalizeProxyUrl(proxy);
  proxyOverride = normalized.ok && normalized.value ? normalized.value : (proxy?.trim() || undefined);
  proxyBypassRulesOverride = "";
  aiProxyOverride = undefined;
  aiProxyBypassRulesOverride = "";
}

/** Updates the app proxy URL and bypass rules (fallback for AI proxy when AI proxy is empty). */
export function setNetworkProxySettings(settings: NetworkProxySettings | null | undefined): void {
  const normalized = normalizeProxyUrl(settings?.httpProxyUrl);
  proxyOverride = normalized.ok && normalized.value ? normalized.value : undefined;
  proxyBypassRulesOverride = normalizeProxyBypassRules(settings?.httpProxyBypassRules);
}

/** Updates the dedicated AI proxy URL and bypass rules applied to AI CLIs and Agents. */
export function setAiProxySettings(settings: NetworkProxySettings | null | undefined): void {
  const normalized = normalizeProxyUrl(settings?.httpProxyUrl);
  aiProxyOverride = normalized.ok && normalized.value ? normalized.value : undefined;
  aiProxyBypassRulesOverride = normalizeProxyBypassRules(settings?.httpProxyBypassRules);
}

/** The effective AI proxy a child process spawned now would get from Moshi's settings ("" for none). */
export function currentProxyOverride(): string {
  return aiProxyOverride ?? proxyOverride ?? "";
}

/** Current app-level network proxy settings configured in Moshi. */
export function currentNetworkProxySettings(): NetworkProxySettings {
  return {
    httpProxyUrl: proxyOverride ?? "",
    httpProxyBypassRules: proxyBypassRulesOverride,
  };
}

/** Current effective AI proxy settings (falls back to the app proxy when no AI proxy is set). */
export function currentAiProxySettings(): NetworkProxySettings {
  if (aiProxyOverride) {
    return {
      httpProxyUrl: aiProxyOverride,
      httpProxyBypassRules: aiProxyBypassRulesOverride,
    };
  }
  return currentNetworkProxySettings();
}

/** Stable key representing the active AI proxy URL and bypass rules (for detecting changes). */
export function currentProxyKey(): string {
  const active = currentAiProxySettings();
  return `${active.httpProxyUrl ?? ""}\0${active.httpProxyBypassRules ?? ""}`;
}

/**
 * The environment for spawning local CLIs: Moshi's own, completed with the
 * user's login shell values when Moshi was opened from Finder or the Dock.
 * Read once; a shell that fails or hangs only means the fallback is used.
 */
export function loginEnvironment(): Promise<NodeJS.ProcessEnv> {
  const root = testProfileRoot();
  if (root) return Promise.resolve(isolatedTestEnvironment(root, process.env));
  return shellEnvironment().then(({ shared }) => mergeEnvironment(process.env, shared, currentAiProxySettings()));
}

/** Recover OpenCode-only settings for Dock launches without adding them to unrelated child processes. */
export async function openCodeQuotaEnvironment(): Promise<NodeJS.ProcessEnv> {
  const env = await loginEnvironment();
  if (testProfileRoot()) return env;
  const { opencode } = await shellEnvironment();
  return { ...opencode, ...env };
}

// Only forward runtime paths, locale, networking, and the CLI's own settings.
// Apply this after merging so inherited and explicitly configured secrets are both scoped.
const QUOTA_CLI_COMMON = new Set([
  "HOME", "USER", "LOGNAME", "SHELL", "PATH", "CFFIXED_USER_HOME", "TMPDIR", "TMP", "TEMP",
  "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SYSTEMROOT", "WINDIR", "COMSPEC", "HOMEDRIVE", "HOMEPATH",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
  "LANG", "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "TZ", "TERM",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
]);

export function quotaCliEnvironment(provider: "codex" | "antigravity", env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const own = provider === "codex" ? /^(?:CODEX|OPENAI)_/iu : /^(?:AGY|ANTIGRAVITY)_/iu;
  return Object.fromEntries(Object.entries(env).filter(([key]) => QUOTA_CLI_COMMON.has(key.toUpperCase()) || own.test(key)));
}

/** Resolve the selected profile separately from the account a quota can safely be attributed to. */
export async function resolveQuotaFetchContext(
  provider: TerminalAgentId,
  accounts: Pick<ProviderAccountService, "getActiveAccountId" | "resolveLaunchEnv">,
  defaults: Pick<AgentLaunchDefaultsStore, "get" | "getMasked">,
  requestedAccountId?: string,
) {
  const activeAccountId = requestedAccountId ?? (isAccountProviderId(provider)
    ? await accounts.getActiveAccountId(provider) : undefined);
  const [base, launch, masked] = await Promise.all([
    provider === "opencode" ? openCodeQuotaEnvironment() : loginEnvironment(),
    accounts.resolveLaunchEnv(provider, activeAccountId),
    defaults.getMasked(),
  ]);
  if (activeAccountId && activeAccountId !== SYSTEM_ACCOUNT_ID && !launch) throw new Error("额度查询账号已不存在");

  // get() drops individual secrets it cannot read. Check the configured names too,
  // and skip resolving secrets entirely for providers without launch overrides.
  const configured = masked.agents[provider]?.env;
  const overrides = configured ? (await defaults.get()).agents[provider]?.env : undefined;
  let accountId = activeAccountId;
  if (activeAccountId === SYSTEM_ACCOUNT_ID && (provider === "claude" || provider === "codex")) {
    const { profileEnvVar, maskedEnvVars } = providerAccountSpec(provider);
    const authKeys = [profileEnvVar, "HOME", "USERPROFILE", ...(maskedEnvVars ?? [])];
    if (provider === "codex") authKeys.push("OPENAI_API_KEY", "CODEX_API_KEY");
    for (const key of authKeys) {
      if (!key) continue;
      if (configured?.[key] !== undefined && overrides?.[key] === undefined) throw new Error("无法读取额度查询账号配置");
      if (overrides?.[key] !== undefined) accountId = undefined;
    }
  }
  const env = { ...base, ...overrides, ...launch?.env };
  for (const key of launch?.unset ?? []) delete env[key];
  return {
    activeAccountId, accountId,
    env: provider === "codex" || provider === "antigravity" ? quotaCliEnvironment(provider, env) : env,
  };
}

/**
 * The recovered login-shell environment WITHOUT Moshi's own proxy override.
 * Used when resolving fallback environment proxy variables for Electron sessions.
 */
export function baseLoginEnvironment(): Promise<NodeJS.ProcessEnv> {
  const root = testProfileRoot();
  if (root) return Promise.resolve(isolatedTestEnvironment(root, process.env));
  return shellEnvironment().then(({ shared }) => mergeEnvironment(process.env, shared));
}

function shellEnvironment(): Promise<ShellEnvironment> {
  return cached ??= readLoginShell().catch(() => ({ shared: {}, opencode: {} }));
}

export function mergeEnvironment(
  own: NodeJS.ProcessEnv,
  login: Record<string, string>,
  proxy?: string | NetworkProxySettings,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...own };
  for (const [key, value] of Object.entries(login)) {
    // Values Moshi was started with win; the login shell only fills gaps.
    if (key !== "PATH" && env[key] === undefined) env[key] = value;
  }
  const paths = [...(own.PATH ?? "").split(delimiter), ...(login.PATH ?? "").split(delimiter), ...FALLBACK_PATH].filter(Boolean);
  env.PATH = [...new Set(paths)].join(delimiter);
  const settings: NetworkProxySettings | undefined =
    typeof proxy === "string"
      ? (proxy.trim() ? { httpProxyUrl: proxy.trim() } : undefined)
      : proxy;
  if (settings?.httpProxyUrl?.trim()) {
    const proxyEnv = buildConfiguredProxyEnv(settings, { includeLoopback: true });
    if (Object.keys(proxyEnv).length > 0) {
      Object.assign(env, proxyEnv);
    } else {
      // Preserve legacy behavior if a caller passes a non-standard string directly in tests.
      const raw = settings.httpProxyUrl.trim();
      for (const key of ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY", "all_proxy", "ALL_PROXY"]) env[key] = raw;
      for (const key of ["no_proxy", "NO_PROXY"]) env[key] = "localhost,127.0.0.1,::1";
    }
  }
  // A child must never write Agent state onto the terminal pane Moshi happens to run in.
  delete env.TMUX;
  delete env.TMUX_PANE;
  return env;
}

export function parseLoginEnvironment(output: string, scope: "shared" | "opencode" = "shared"): Record<string, string> {
  const wanted = scope === "opencode" ? OPENCODE_QUOTA_KEYS : WANTED;
  const start = output.indexOf(MARKER);
  if (start < 0) return {};
  const values: Record<string, string> = {};
  for (const entry of output.slice(start + MARKER.length).split("\0")) {
    const equals = entry.indexOf("=");
    if (equals <= 0) continue;
    const key = entry.slice(0, equals).replace(/^\s+/u, "");
    if (wanted.test(key)) values[key] = entry.slice(equals + 1);
  }
  return values;
}

function readLoginShell(): Promise<ShellEnvironment> {
  const shell = process.env.SHELL && process.env.SHELL.startsWith("/") ? process.env.SHELL : "/bin/zsh";
  return new Promise((resolve, reject) => {
    // Interactive login, so values set in .zshrc / .bashrc count too. The marker
    // separates the environment from anything the rc files print.
    execFile(shell, ["-ilc", `printf '%s' '${MARKER}'; env -0`], {
      encoding: "utf8",
      timeout: 8_000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, MOSHI_READING_LOGIN_ENV: "1" },
    }, (error, stdout) => {
      const shared = parseLoginEnvironment(stdout ?? "");
      const opencode = parseLoginEnvironment(stdout ?? "", "opencode");
      if (Object.keys(shared).length || Object.keys(opencode).length) resolve({ shared, opencode });
      else reject(error ?? new Error("empty login environment"));
    }).stdin?.end();
  });
}

/** Loopback traffic must not go through a proxy: some Agents (OpenCode) and Moshi's own MCP server listen on 127.0.0.1. */
export function withLoopbackNoProxy<T extends Record<string, string | undefined>>(env: T): T & { NO_PROXY: string; no_proxy: string } {
  const loopback = ["127.0.0.1", "localhost", "::1"];
  const merged = (value: string | undefined) => [...new Set([...(value ?? "").split(",").map((entry) => entry.trim()).filter(Boolean), ...loopback])].join(",");
  return { ...env, NO_PROXY: merged(env.NO_PROXY), no_proxy: merged(env.no_proxy ?? env.NO_PROXY) };
}
