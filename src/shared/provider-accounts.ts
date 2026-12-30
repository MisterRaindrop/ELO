// 设置 › AI 提供商账户: managed per-provider account profiles (CLAUDE_CONFIG_DIR, CODEX_HOME,
// OpenCode XDG_DATA_HOME) and provider-level runtime preferences such as Claude
// usage polling and active-terminal switch policy. Desktop window only; tokens never leave main.
//
// Modeled after Orca's AI Provider Accounts design (https://github.com/stablyai/orca).

export const providerAccountChannels = {
  /** Returns the public snapshot of provider accounts and preferences (never raw OAuth tokens). */
  get: "provider-accounts:get",
  /** Refreshes live auth detection for all providers, or a single `{ provider }`. */
  refresh: "provider-accounts:refresh",
  /** `{ provider, label }` → `{ snapshot, account, loginCommand }`: creates a managed isolated profile. */
  add: "provider-accounts:add",
  /** `{ provider, accountId }` (`"system"` or managed id) → `ProviderAccountsSnapshot`. */
  activate: "provider-accounts:activate",
  /** `{ provider, accountId, label }` → `ProviderAccountsSnapshot`. */
  rename: "provider-accounts:rename",
  /** `{ provider, accountId }` → `ProviderAccountsSnapshot`. */
  remove: "provider-accounts:remove",
  /** Partial `ProviderAccountPreferences` → `ProviderAccountsSnapshot`. */
  updateSettings: "provider-accounts:update-settings",
  /** `{ provider, accountId }` → `{ command: string }`: returns the shell login command for a managed account. */
  loginCommand: "provider-accounts:login-command",
} as const;

export const providerAccountInvokeChannels: readonly string[] = Object.values(providerAccountChannels);

export const accountProviderIds = ["claude", "codex", "antigravity", "gemini", "opencode", "devin"] as const;
export type AccountProviderId = (typeof accountProviderIds)[number];

/** What Moshi does when switching Claude's active account while local terminals are running. */
export const terminalSwitchBehaviors = ["ask", "new-sessions-only"] as const;
export type TerminalSwitchBehavior = (typeof terminalSwitchBehaviors)[number];

/** Environment mutations applied when launching or probing a managed provider profile. */
export interface ProviderAccountLaunchEnv {
  env: Record<string, string>;
  unset: string[];
}

export interface ProviderAccountSpec {
  id: AccountProviderId;
  label: string;
  /** Whether Moshi manages isolated local profile directories directly in the UI (+ 添加账户). */
  supportsManagedProfiles: boolean;
  /** Environment variable injected into local sessions, structured chats and quota lookups for managed profiles. */
  profileEnvVar?: "CLAUDE_CONFIG_DIR" | "CODEX_HOME" | "GEMINI_CLI_HOME" | "XDG_DATA_HOME";
  /** Inherited shell variables masked when a managed profile is active so they never hijack isolation. */
  maskedEnvVars?: readonly string[];
  /** CLI command used to log in inside a managed profile environment. */
  loginCli: string;
  /** Default setup command shown for CLI-driven account providers (OpenCode / Devin). */
  setupCommandHint: string;
}

const PROVIDER_SPECS: Record<AccountProviderId, Omit<ProviderAccountSpec, "id">> = {
  claude: {
    label: "Claude",
    supportsManagedProfiles: true,
    profileEnvVar: "CLAUDE_CONFIG_DIR",
    maskedEnvVars: ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_SECURESTORAGE_CONFIG_DIR"],
    loginCli: "claude",
    setupCommandHint: "claude auth login",
  },
  codex: {
    label: "Codex",
    supportsManagedProfiles: true,
    profileEnvVar: "CODEX_HOME",
    loginCli: "codex login",
    setupCommandHint: "codex login",
  },
  antigravity: {
    label: "Antigravity",
    supportsManagedProfiles: false,
    loginCli: "agy login",
    setupCommandHint: "agy login",
  },
  gemini: {
    label: "Gemini",
    supportsManagedProfiles: true,
    profileEnvVar: "GEMINI_CLI_HOME",
    maskedEnvVars: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    loginCli: "gemini",
    setupCommandHint: "gemini",
  },
  opencode: {
    label: "OpenCode",
    supportsManagedProfiles: true,
    profileEnvVar: "XDG_DATA_HOME",
    maskedEnvVars: ["OPENCODE_AUTH_CONTENT", "OPENCODE_API_KEY", "OPENCODE_DB"],
    loginCli: "opencode auth login",
    setupCommandHint: "opencode auth login",
  },
  devin: {
    label: "Devin",
    supportsManagedProfiles: false,
    loginCli: "devin auth login",
    setupCommandHint: "devin auth login",
  },
};

export const providerAccountSpecs: readonly ProviderAccountSpec[] = accountProviderIds.map((id) => ({
  id,
  ...PROVIDER_SPECS[id],
}));

export function isAccountProviderId(value: unknown): value is AccountProviderId {
  return typeof value === "string" && Object.hasOwn(PROVIDER_SPECS, value);
}

export function providerAccountSpec(id: AccountProviderId): ProviderAccountSpec {
  return { id, ...PROVIDER_SPECS[id] };
}

export function isTerminalSwitchBehavior(value: unknown): value is TerminalSwitchBehavior {
  return typeof value === "string" && (terminalSwitchBehaviors as readonly string[]).includes(value);
}

export interface ManagedProviderAccount {
  id: string;
  provider: AccountProviderId;
  label: string;
  createdAt: string;
  /** Public login status on this device; never contains tokens or secrets. */
  authenticated: boolean;
  /** Optional public plan/tier label (e.g. "Max", "Pro", "Plus"). */
  plan?: string;
  /** Safe directory name under `<dataDirectory>/provider-accounts/<provider>/`. */
  profileDirName: string;
}

export interface ProviderAccountState {
  provider: AccountProviderId;
  /** `"system"` uses this device's default CLI login; otherwise a managed account id. */
  activeAccountId: "system" | string;
  systemAuthenticated: boolean;
  systemPlan?: string;
  accounts: ManagedProviderAccount[];
}

export interface ProviderAccountPreferences {
  /** Poll Claude OAuth usage only when explicitly enabled (opt-in). */
  claudeUsagePolling: boolean;
  /** Poll Cursor local auth and usage quota only when explicitly enabled (opt-in). */
  cursorUsagePolling?: boolean;
  /** Poll OpenCode Go usage quota only when explicitly enabled (opt-in). */
  opencodeUsagePolling?: boolean;
  /** Poll Antigravity CLI usage quota only when explicitly enabled (opt-in). */
  antigravityUsagePolling?: boolean;
  /** Policy when switching Claude account while local Claude terminals are running (default: "ask"). */
  claudeTerminalSwitchBehavior: TerminalSwitchBehavior;
  /** Automatically switch local chats to another healthy authenticated account when a usage limit is hit. */
  autoFailoverOnUsageLimit?: boolean;
}

export const defaultProviderAccountPreferences: ProviderAccountPreferences = {
  claudeUsagePolling: false,
  cursorUsagePolling: false,
  opencodeUsagePolling: false,
  antigravityUsagePolling: false,
  claudeTerminalSwitchBehavior: "ask",
  autoFailoverOnUsageLimit: false,
};

export interface ProviderAccountsSnapshot {
  providers: Record<AccountProviderId, ProviderAccountState>;
  preferences: ProviderAccountPreferences;
  checkedAt: string;
}

export interface AddProviderAccountResult {
  snapshot: ProviderAccountsSnapshot;
  account: ManagedProviderAccount;
  loginCommand: string;
}

export interface StoredProviderAccount {
  id: string;
  provider: AccountProviderId;
  label: string;
  createdAt: string;
  profileDirName: string;
}

export interface StoredProviderAccountsData {
  activeAccounts: Partial<Record<AccountProviderId, string>>;
  accounts: StoredProviderAccount[];
  preferences: ProviderAccountPreferences;
}

export const SYSTEM_ACCOUNT_ID = "system" as const;
const MAX_ACCOUNT_LABEL = 80;
const MAX_ACCOUNTS_PER_PROVIDER = 20;
const ACCOUNT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const PROFILE_DIR_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u;

export function normalizeAccountLabel(value: unknown): string {
  if (typeof value !== "string") throw new Error("请输入账户名称");
  const trimmed = value.replace(/[\u0000-\u001f\u007f]/gu, "").trim();
  if (!trimmed) throw new Error("请输入账户名称");
  if (trimmed.length > MAX_ACCOUNT_LABEL) throw new Error(`账户名称最多 ${MAX_ACCOUNT_LABEL} 个字符`);
  return trimmed;
}

export function isSafeAccountId(value: unknown): value is string {
  return typeof value === "string" && value !== SYSTEM_ACCOUNT_ID && ACCOUNT_ID_PATTERN.test(value);
}

export function isSafeProfileDirName(value: unknown): value is string {
  return typeof value === "string" && PROFILE_DIR_PATTERN.test(value);
}

export function normalizeProviderAccountPreferences(value: unknown): ProviderAccountPreferences {
  const input = value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
  return {
    claudeUsagePolling: typeof input.claudeUsagePolling === "boolean"
      ? input.claudeUsagePolling
      : defaultProviderAccountPreferences.claudeUsagePolling,
    cursorUsagePolling: typeof input.cursorUsagePolling === "boolean"
      ? input.cursorUsagePolling
      : defaultProviderAccountPreferences.cursorUsagePolling,
    opencodeUsagePolling: typeof input.opencodeUsagePolling === "boolean"
      ? input.opencodeUsagePolling
      : defaultProviderAccountPreferences.opencodeUsagePolling,
    antigravityUsagePolling: typeof input.antigravityUsagePolling === "boolean"
      ? input.antigravityUsagePolling
      : defaultProviderAccountPreferences.antigravityUsagePolling,
    claudeTerminalSwitchBehavior: isTerminalSwitchBehavior(input.claudeTerminalSwitchBehavior)
      ? input.claudeTerminalSwitchBehavior
      : defaultProviderAccountPreferences.claudeTerminalSwitchBehavior,
    autoFailoverOnUsageLimit: typeof input.autoFailoverOnUsageLimit === "boolean"
      ? input.autoFailoverOnUsageLimit
      : defaultProviderAccountPreferences.autoFailoverOnUsageLimit,
  };
}

export function normalizeStoredProviderAccounts(value: unknown): StoredProviderAccountsData {
  const input = value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
  const rawAccounts = Array.isArray(input.accounts) ? input.accounts : [];
  const accounts: StoredProviderAccount[] = [];
  const seenIds = new Set<string>();
  const countByProvider = new Map<AccountProviderId, number>();

  for (const entry of rawAccounts) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    if (!isAccountProviderId(item.provider)) continue;
    if (!isSafeAccountId(item.id) || !isSafeProfileDirName(item.profileDirName)) continue;
    const key = `${item.provider}:${item.id}`;
    if (seenIds.has(key)) continue;
    const count = countByProvider.get(item.provider) ?? 0;
    if (count >= MAX_ACCOUNTS_PER_PROVIDER) continue;
    let label: string;
    try {
      label = normalizeAccountLabel(item.label);
    } catch {
      continue;
    }
    const createdAt = typeof item.createdAt === "string" && Number.isFinite(Date.parse(item.createdAt))
      ? new Date(Date.parse(item.createdAt)).toISOString()
      : new Date(0).toISOString();
    seenIds.add(key);
    countByProvider.set(item.provider, count + 1);
    accounts.push({
      id: item.id,
      provider: item.provider,
      label,
      createdAt,
      profileDirName: item.profileDirName,
    });
  }

  const activeAccounts: Partial<Record<AccountProviderId, string>> = {};
  const rawActive = input.activeAccounts && typeof input.activeAccounts === "object" && !Array.isArray(input.activeAccounts)
    ? (input.activeAccounts as Record<string, unknown>)
    : {};
  for (const provider of accountProviderIds) {
    const candidate = rawActive[provider];
    if (typeof candidate === "string" && accounts.some((account) => account.provider === provider && account.id === candidate)) {
      activeAccounts[provider] = candidate;
    }
  }

  return {
    activeAccounts,
    accounts,
    preferences: normalizeProviderAccountPreferences(input.preferences),
  };
}

/** Single-quotes a path or value safely for POSIX shells. */
export function shellQuotePath(value: string): string {
  if (/^[A-Za-z0-9._:/@%+,-]+$/u.test(value)) return value;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Builds the shell command that launches interactive login inside an isolated profile directory. */
export function buildManagedLoginCommand(provider: AccountProviderId, profilePath: string): string {
  const spec = providerAccountSpec(provider);
  if (!spec.profileEnvVar) return spec.loginCli;
  const command = `${spec.profileEnvVar}=${shellQuotePath(profilePath)} ${spec.loginCli}`;
  if (provider !== "opencode" || !spec.maskedEnvVars?.length) return command;
  return `env ${spec.maskedEnvVars.map((name) => `-u ${name}`).join(" ")} ${command}`;
}
