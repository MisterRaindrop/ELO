import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { TerminalAgentId } from "../../shared/agent-catalog";
import {
  accountProviderIds,
  buildManagedLoginCommand,
  isAccountProviderId,
  isSafeAccountId,
  isSafeProfileDirName,
  isTerminalSwitchBehavior,
  normalizeAccountLabel,
  providerAccountSpec,
  SYSTEM_ACCOUNT_ID,
  type AccountProviderId,
  type AddProviderAccountResult,
  type ManagedProviderAccount,
  type ProviderAccountLaunchEnv,
  type ProviderAccountsSnapshot,
  type ProviderAccountState,
  type StoredProviderAccount,
} from "../../shared/provider-accounts";
import {
  deriveClaudeKeychainService,
  deriveClaudePlan,
  parseClaudeCredentials,
  resolveClaudeCredentialsLocation,
} from "../rate-limits/claude-provider";
import { desktopConfigDirectories, desktopUserHome } from "../desktop-lifecycle";
import { loginEnvironment, openCodeQuotaEnvironment } from "../login-environment";
import { isManagedAuthFile, isStrictlyInside } from "./profile-paths";
import { readCodexAuthInfo } from "../rate-limits/codex-provider";
import { hasOpenCodeCredentials } from "../rate-limits/opencode-provider";
import {
  backgroundUsagePollingPreference,
  readUsagePollingPreferences,
  type BackgroundUsagePollingProvider,
  type ProviderAccountSettings,
  type ProviderAccountStore,
} from "./ProviderAccountStore";

const execFileAsync = promisify(execFile);
const KEYCHAIN_TIMEOUT_MS = 2_500;
const DEFAULT_PROBE_CACHE_TTL_MS = 30_000;
const MAX_ACCOUNTS_PER_PROVIDER = 20;

export interface AuthProbeResult {
  authenticated: boolean;
  plan?: string;
}

export type ResolvedLaunchAccount =
  | ({ status: "system"; accountId: "system"; label?: string } & ProviderAccountLaunchEnv)
  | ({ status: "managed"; accountId: string; label?: string } & ProviderAccountLaunchEnv)
  | ({ status: "unmanaged-provider" } & ProviderAccountLaunchEnv)
  | ({ status: "overridden"; reason: string } & ProviderAccountLaunchEnv)
  | { status: "missing"; accountId: string; reason: string }
  | { status: "unavailable"; accountId?: string; reason: string };

export type AuthProbeFn = (
  provider: AccountProviderId,
  options: { profilePath?: string; probeSystemCredentials?: boolean },
) => Promise<AuthProbeResult>;

export interface ProviderAccountServiceOptions {
  store: ProviderAccountStore;
  dataDirectory: string;
  /** Adding or renaming a profile affects model menus without switching the running account. */
  onProfilesChanged?: () => void;
  onChanged?: (provider: AccountProviderId) => void | Promise<void>;
  onPollingChanged?: (provider: BackgroundUsagePollingProvider, enabled: boolean) => void | Promise<void>;
  probeAuth?: AuthProbeFn;
  /** Optional Keychain presence check for deterministic testing of Claude auth detection. */
  hasClaudeKeychainItem?: (service: string) => Promise<boolean>;
  /** Optional Keychain deleter override for deterministic testing of Claude account removal cleanup. */
  deleteClaudeKeychain?: (service: string) => Promise<void>;
  now?: () => Date;
  env?: () => Promise<NodeJS.ProcessEnv> | NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  probeCacheTtlMs?: number;
}

interface ProbeCacheEntry {
  result: AuthProbeResult;
  checkedAtMs: number;
}

export function providerAuthFileCandidates(
  provider: "opencode" | "devin" | "antigravity", env: NodeJS.ProcessEnv, platform = process.platform,
): string[] {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const home = desktopUserHome(env, platform);
  if (provider === "antigravity") {
    return [paths.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token")];
  }
  const config = desktopConfigDirectories(env, platform);
  if (provider === "opencode") {
    const xdgData = env.XDG_DATA_HOME?.trim();
    if (xdgData && paths.isAbsolute(xdgData)) return [paths.join(xdgData, "opencode", "auth.json")];
    const defaultData = paths.join(home, ".local", "share");
    const roots = platform === "win32" ? [defaultData, ...config.slice().reverse()] : [defaultData];
    return roots.map((root) => paths.join(root, "opencode", "auth.json"));
  }
  const candidates = [paths.join(home, ".devin", "auth.json"), ...config.map((dir) => paths.join(dir, "devin", "auth.json"))];
  if (platform === "darwin") {
    const [xdg] = desktopConfigDirectories(env, "linux");
    candidates.push(paths.join(xdg, "devin", "auth.json"));
  }
  return [...new Set(candidates)];
}

export function buildDesktopManagedLoginCommand(provider: AccountProviderId, profilePath: string, platform = process.platform): string {
  if (platform !== "win32") return buildManagedLoginCommand(provider, profilePath);
  const { profileEnvVar, loginCli, maskedEnvVars } = providerAccountSpec(provider);
  if (!profileEnvVar) return loginCli;
  const encodedPath = Buffer.from(profilePath, "utf8").toString("base64");
  const unset = provider === "opencode" ? (maskedEnvVars ?? []).map((name) => `$env:${name} = $null; `).join("") : "";
  const script = `${unset}$env:${profileEnvVar} = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedPath}')); ${loginCli}`;
  // PowerShell's encoded form keeps the path literal when launched from cmd.exe or PowerShell.
  return `powershell.exe -NoProfile -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}`;
}

function hasMacKeychainItem(service: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      "security",
      ["find-generic-password", "-s", service],
      { timeout: KEYCHAIN_TIMEOUT_MS, encoding: "utf8", maxBuffer: 64 * 1024 },
      (error) => resolve(error === null),
    );
  });
}

async function deleteMacKeychainPassword(service: string): Promise<void> {
  if (process.platform !== "darwin") return;
  try {
    await execFileAsync(
      "security",
      ["delete-generic-password", "-s", service],
      { timeout: KEYCHAIN_TIMEOUT_MS, encoding: "utf8", maxBuffer: 64 * 1024 },
    );
  } catch {
    // Best-effort cleanup: ignore missing Keychain items or unavailable security CLI.
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function hasNonEmptyCredentialEntry(value: unknown, depth = 0): boolean {
  if (depth > 4) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (!isPlainObject(value)) return false;
  return Object.values(value).some((entry) => hasNonEmptyCredentialEntry(entry, depth + 1));
}

async function readJsonPlainObject(filePath: string): Promise<Record<string, unknown> | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  return isPlainObject(parsed) ? parsed : undefined;
}

async function hasValidJsonAuthFile(filePath: string): Promise<boolean> {
  const parsed = await readJsonPlainObject(filePath);
  if (!parsed) return false;
  return hasNonEmptyCredentialEntry(parsed);
}

async function hasValidAntigravityAuthFile(filePath: string): Promise<boolean> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch {
    return false;
  }
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return false;
    }
    return isPlainObject(parsed) && hasNonEmptyCredentialEntry(parsed);
  }
  return true;
}

async function hasValidGeminiOAuthCreds(filePath: string): Promise<boolean> {
  const parsed = await readJsonPlainObject(filePath);
  if (!parsed) return false;
  return isNonEmptyString(parsed.access_token) || isNonEmptyString(parsed.refresh_token);
}

async function hasValidGeminiGoogleAccounts(filePath: string): Promise<boolean> {
  const parsed = await readJsonPlainObject(filePath);
  if (!parsed) return false;
  return isNonEmptyString(parsed.active);
}

function generateAccountId(label: string, existingIds: ReadonlySet<string>): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 24);
  const base = slug && /^[a-z0-9]/u.test(slug) ? slug : "account";
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const suffix = randomBytes(4).toString("hex");
    const candidate = `${base}-${suffix}`;
    if (isSafeAccountId(candidate) && isSafeProfileDirName(candidate) && !existingIds.has(candidate)) {
      return candidate;
    }
  }
  throw new Error("无法生成账户标识");
}

function sanitizeAuthProbe(result: AuthProbeResult): AuthProbeResult {
  const plan = typeof result.plan === "string" && result.plan.trim() ? result.plan.trim().slice(0, 64) : undefined;
  return {
    authenticated: result.authenticated === true,
    ...(plan ? { plan } : {}),
  };
}

export class ProviderAccountService {
  private readonly store: ProviderAccountStore;
  private readonly dataDirectory: string;
  private readonly onProfilesChanged?: () => void;
  private readonly onChanged?: (provider: AccountProviderId) => void | Promise<void>;
  private readonly onPollingChanged?: (provider: BackgroundUsagePollingProvider, enabled: boolean) => void | Promise<void>;
  private readonly customProbeAuth?: AuthProbeFn;
  private readonly hasClaudeKeychainItem: (service: string) => Promise<boolean>;
  private readonly deleteClaudeKeychain: (service: string) => Promise<void>;
  private readonly now: () => Date;
  private readonly envProvider?: () => Promise<NodeJS.ProcessEnv> | NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly probeCacheTtlMs: number;
  private readonly probeCache = new Map<string, ProbeCacheEntry>();

  constructor(options: ProviderAccountServiceOptions) {
    this.store = options.store;
    this.dataDirectory = path.resolve(options.dataDirectory);
    this.onProfilesChanged = options.onProfilesChanged;
    this.onChanged = options.onChanged;
    this.onPollingChanged = options.onPollingChanged;
    this.customProbeAuth = options.probeAuth;
    this.platform = options.platform ?? process.platform;
    this.hasClaudeKeychainItem = options.hasClaudeKeychainItem ?? (
      this.platform === "darwin" ? hasMacKeychainItem : async () => false
    );
    this.deleteClaudeKeychain = options.deleteClaudeKeychain ?? deleteMacKeychainPassword;
    this.now = options.now ?? (() => new Date());
    this.envProvider = options.env;
    this.probeCacheTtlMs = options.probeCacheTtlMs ?? DEFAULT_PROBE_CACHE_TTL_MS;
  }

  async getSnapshot(options: {
    refresh?: boolean;
    provider?: AccountProviderId;
    /** Allow system and managed credential probes for the selected providers. */
    probeSystemCredentials?: boolean;
  } = {}): Promise<ProviderAccountsSnapshot> {
    const data = await this.store.get();
    const forceRefresh = options.refresh === true;
    const refreshTarget = options.provider;

    const states = await Promise.all(
      accountProviderIds.map(async (provider): Promise<readonly [AccountProviderId, ProviderAccountState]> => {
        const shouldRefresh = forceRefresh && (!refreshTarget || refreshTarget === provider);
        const probeSystemCredentials = options.probeSystemCredentials === true && (!refreshTarget || refreshTarget === provider);
        const storedAccounts = data.accounts.filter((account) => account.provider === provider);
        const [systemAuth, ...managedAuths] = await Promise.all([
          this.probeCached(provider, SYSTEM_ACCOUNT_ID, undefined, shouldRefresh, probeSystemCredentials),
          ...storedAccounts.map((account) =>
            this.probeCached(
              provider,
              account.id,
              this.resolveProfilePath(provider, account.profileDirName),
              shouldRefresh,
              probeSystemCredentials,
            ),
          ),
        ]);

        const accounts: ManagedProviderAccount[] = storedAccounts.map((account, index) => {
          const auth = managedAuths[index] ?? { authenticated: false };
          return {
            id: account.id,
            provider: account.provider,
            label: account.label,
            createdAt: account.createdAt,
            authenticated: auth.authenticated,
            ...(auth.plan ? { plan: auth.plan } : {}),
            profileDirName: account.profileDirName,
          };
        });

        const storedActive = data.activeAccounts[provider];
        const activeAccountId = storedActive && accounts.some((account) => account.id === storedActive)
          ? storedActive
          : SYSTEM_ACCOUNT_ID;

        return [
          provider,
          {
            provider,
            activeAccountId,
            systemAuthenticated: systemAuth.authenticated,
            ...(systemAuth.plan ? { systemPlan: systemAuth.plan } : {}),
            accounts,
          },
        ] as const;
      }),
    );

    return {
      providers: Object.fromEntries(states) as Record<AccountProviderId, ProviderAccountState>,
      preferences: { ...data.preferences },
      checkedAt: this.now().toISOString(),
    };
  }

  async addAccount(provider: AccountProviderId, rawLabel: string): Promise<AddProviderAccountResult> {
    if (!isAccountProviderId(provider)) throw new Error("无效的 AI 提供商");
    const spec = providerAccountSpec(provider);
    if (!spec.supportsManagedProfiles) {
      throw new Error(`${spec.label} 不支持托管配置目录`);
    }
    const label = normalizeAccountLabel(rawLabel);

    let createdAccount!: StoredProviderAccount;
    let profilePath: string | undefined;
    let createdDir = false;

    try {
      await this.store.update(async (current) => {
        const providerAccounts = current.accounts.filter((item) => item.provider === provider);
        if (providerAccounts.length >= MAX_ACCOUNTS_PER_PROVIDER) {
          throw new Error(`该提供商最多支持 ${MAX_ACCOUNTS_PER_PROVIDER} 个托管账户`);
        }
        const existingIds = new Set(providerAccounts.map((item) => item.id));
        const id = generateAccountId(label, existingIds);
        const profileDirName = id;
        const targetPath = this.resolveProfilePath(provider, profileDirName);
        await this.ensureProfileDirectory(provider, targetPath);
        profilePath = targetPath;
        createdDir = true;

        createdAccount = {
          id,
          provider,
          label,
          createdAt: this.now().toISOString(),
          profileDirName,
        };

        return {
          ...current,
          accounts: [...current.accounts, createdAccount],
        };
      });
    } catch (error) {
      if (createdDir && profilePath) {
        try {
          const exists = await this.verifyProfileContainment(provider, profilePath, { allowMissing: true });
          if (exists) {
            await fs.rm(profilePath, { recursive: true, force: true });
          }
        } catch {
          // Best-effort rollback only.
        }
      }
      throw error;
    }

    this.invalidateProbeCache(provider, createdAccount.id);
    this.onProfilesChanged?.();
    const snapshot = await this.getSnapshot();
    const account = snapshot.providers[provider].accounts.find((item) => item.id === createdAccount.id);
    if (!account) throw new Error("新建账户保存失败");

    return {
      snapshot,
      account,
      loginCommand: buildDesktopManagedLoginCommand(provider, profilePath!, this.platform),
    };
  }

  async activateAccount(provider: AccountProviderId, accountId: string): Promise<ProviderAccountsSnapshot> {
    if (!isAccountProviderId(provider)) throw new Error("无效的 AI 提供商");
    if (accountId !== SYSTEM_ACCOUNT_ID && !isSafeAccountId(accountId)) {
      throw new Error("无效的账户标识");
    }

    await this.store.update((current) => {
      if (accountId !== SYSTEM_ACCOUNT_ID) {
        const exists = current.accounts.some((item) => item.provider === provider && item.id === accountId);
        if (!exists) throw new Error("找不到这个账户");
      }
      const activeAccounts = { ...current.activeAccounts };
      if (accountId === SYSTEM_ACCOUNT_ID) {
        delete activeAccounts[provider];
      } else {
        activeAccounts[provider] = accountId;
      }
      return {
        ...current,
        activeAccounts,
      };
    });

    await this.notifyChanged(provider);
    return this.getSnapshot();
  }

  async renameAccount(
    provider: AccountProviderId,
    accountId: string,
    rawLabel: string,
  ): Promise<ProviderAccountsSnapshot> {
    if (!isAccountProviderId(provider)) throw new Error("无效的 AI 提供商");
    if (!isSafeAccountId(accountId)) throw new Error("无效的账户标识");
    const label = normalizeAccountLabel(rawLabel);

    await this.store.update((current) => {
      const index = current.accounts.findIndex((item) => item.provider === provider && item.id === accountId);
      if (index === -1) throw new Error("找不到这个账户");
      const accounts = [...current.accounts];
      accounts[index] = { ...accounts[index], label };
      return {
        ...current,
        accounts,
      };
    });

    this.onProfilesChanged?.();
    return this.getSnapshot();
  }

  async removeAccount(provider: AccountProviderId, accountId: string): Promise<ProviderAccountsSnapshot> {
    if (!isAccountProviderId(provider)) throw new Error("无效的 AI 提供商");
    if (!isSafeAccountId(accountId)) throw new Error("无效的账户标识");

    let removedAccount: StoredProviderAccount | undefined;
    await this.store.update(async (current) => {
      const target = current.accounts.find((item) => item.provider === provider && item.id === accountId);
      if (!target) throw new Error("找不到这个账户");
      const targetDir = this.resolveProfilePath(provider, target.profileDirName);
      await this.verifyProfileContainment(provider, targetDir, { allowMissing: true });
      removedAccount = target;
      const activeAccounts = { ...current.activeAccounts };
      if (activeAccounts[provider] === accountId) {
        delete activeAccounts[provider];
      }
      return {
        ...current,
        activeAccounts,
        accounts: current.accounts.filter((item) => !(item.provider === provider && item.id === accountId)),
      };
    });

    if (removedAccount) {
      const targetDir = this.resolveProfilePath(provider, removedAccount.profileDirName);
      const exists = await this.verifyProfileContainment(provider, targetDir, { allowMissing: true });
      if (exists) {
        await fs.rm(targetDir, { recursive: true, force: true });
      }
      if (provider === "claude") {
        const service = deriveClaudeKeychainService({}, targetDir);
        await this.deleteClaudeKeychain(service).catch(() => undefined);
      }
      this.invalidateProbeCache(provider, removedAccount.id);
    }

    await this.notifyChanged(provider);
    return this.getSnapshot();
  }

  async updatePreferences(patch: unknown): Promise<ProviderAccountsSnapshot> {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new Error("无效的账户偏好设置");
    }
    const input = patch as Record<string, unknown>;
    const updates: Partial<ProviderAccountSettings> = readUsagePollingPreferences(input, true);
    if (input.claudeUsagePolling !== undefined) {
      if (typeof input.claudeUsagePolling !== "boolean") {
        throw new Error("无效的 Claude 额度轮询设置");
      }
      updates.claudeUsagePolling = input.claudeUsagePolling;
    }
    if (input.claudeTerminalSwitchBehavior !== undefined) {
      if (!isTerminalSwitchBehavior(input.claudeTerminalSwitchBehavior)) {
        throw new Error("无效的终端切换策略");
      }
      updates.claudeTerminalSwitchBehavior = input.claudeTerminalSwitchBehavior;
    }
    if (input.autoFailoverOnUsageLimit !== undefined) {
      if (typeof input.autoFailoverOnUsageLimit !== "boolean") {
        throw new Error("无效的用量上限自动切换账户设置");
      }
      updates.autoFailoverOnUsageLimit = input.autoFailoverOnUsageLimit;
    }

    let claudeChanged = false;
    const pollingChanges: Array<[BackgroundUsagePollingProvider, boolean]> = [];
    await this.store.update((current) => {
      const nextPreferences: ProviderAccountSettings = {
        ...current.preferences,
        ...updates,
      };
      claudeChanged =
        nextPreferences.claudeUsagePolling !== current.preferences.claudeUsagePolling ||
        nextPreferences.claudeTerminalSwitchBehavior !== current.preferences.claudeTerminalSwitchBehavior;
      pollingChanges.length = 0;
      for (const [provider, key] of Object.entries(backgroundUsagePollingPreference) as Array<
        [BackgroundUsagePollingProvider, (typeof backgroundUsagePollingPreference)[BackgroundUsagePollingProvider]]
      >) {
        const before = current.preferences[key] === true;
        const after = nextPreferences[key] === true;
        if (before !== after) {
          pollingChanges.push([provider, after]);
        }
      }
      return {
        ...current,
        preferences: nextPreferences,
      };
    });

    if (claudeChanged) {
      await this.notifyChanged("claude");
    }
    for (const [provider, enabled] of pollingChanges) {
      await this.notifyPollingChanged(provider, enabled);
    }
    return this.getSnapshot();
  }

  async loginCommand(provider: AccountProviderId, accountId: string): Promise<{ command: string }> {
    if (!isAccountProviderId(provider)) throw new Error("无效的 AI 提供商");
    if (!isSafeAccountId(accountId)) throw new Error("无效的账户标识");

    const data = await this.store.get();
    const account = data.accounts.find((item) => item.provider === provider && item.id === accountId);
    if (!account) throw new Error("找不到这个账户");

    const profilePath = this.resolveProfilePath(provider, account.profileDirName);
    await this.verifyProfileContainment(provider, profilePath, { allowMissing: true });
    return { command: buildDesktopManagedLoginCommand(provider, profilePath, this.platform) };
  }

  async getActiveAccountId(provider: AccountProviderId): Promise<string> {
    if (!isAccountProviderId(provider)) return SYSTEM_ACCOUNT_ID;
    const data = await this.store.get();
    const activeId = data.activeAccounts[provider];
    if (activeId && data.accounts.some((item) => item.provider === provider && item.id === activeId)) {
      return activeId;
    }
    return SYSTEM_ACCOUNT_ID;
  }

  /** Resolve ownership and environment together, without the legacy system-account fallback. */
  async resolveLaunchAccount(
    agent: TerminalAgentId,
    options: { accountId?: string; savedEnv?: Readonly<Record<string, string>> } = {},
  ): Promise<ResolvedLaunchAccount> {
    if (!isAccountProviderId(agent)) return { status: "unmanaged-provider", env: {}, unset: [] };
    const spec = providerAccountSpec(agent);
    if (!spec.supportsManagedProfiles || !spec.profileEnvVar) {
      return { status: "unmanaged-provider", env: {}, unset: [] };
    }
    const overridden = Object.keys(options.savedEnv ?? {}).some(
      (key) => (this.platform === "win32" ? key.toUpperCase() : key) === spec.profileEnvVar,
    );
    if (overridden) {
      return {
        status: "overridden", env: {}, unset: [],
        reason: `${spec.profileEnvVar} 已由启动设置覆盖，无法确认账户归属`,
      };
    }

    let accountId = options.accountId;
    try {
      const data = await this.store.get();
      accountId ??= data.activeAccounts[agent];
      const targetId = accountId ?? SYSTEM_ACCOUNT_ID;
      const profile = data.accounts.find((item) => item.provider === agent && item.id === targetId);
      await this.verifyLaunchSelection(agent, targetId, profile, options.accountId === undefined);
      if (targetId === SYSTEM_ACCOUNT_ID) {
        return { status: "system", accountId: SYSTEM_ACCOUNT_ID, label: "System default", env: {}, unset: [] };
      }
      if (!profile) return { status: "missing", accountId: targetId, reason: `找不到指定的 ${spec.label} 账户` };

      const profilePath = this.resolveProfilePath(agent, profile.profileDirName);
      await this.verifyProfileContainment(agent, profilePath);
      if (!(await fs.lstat(profilePath)).isDirectory()) throw new Error("无效的账户配置目录");
      await fs.access(profilePath, fs.constants.R_OK | fs.constants.X_OK);
      return {
        status: "managed", accountId: profile.id, label: profile.label,
        env: { [spec.profileEnvVar]: profilePath },
        unset: [...(spec.maskedEnvVars ?? [])],
      };
    } catch {
      return {
        status: "unavailable",
        ...(accountId !== undefined ? { accountId } : {}),
        reason: `${spec.label} 账户配置或目录不可用`,
      };
    }
  }

  // ProviderAccountStore repairs damaged files and normalizes invalid active selections away.
  // A launch must distinguish those states from a fresh install or a deliberate system login.
  private async verifyLaunchSelection(
    provider: AccountProviderId,
    targetId: string,
    profile: StoredProviderAccount | undefined,
    useActive: boolean,
  ): Promise<void> {
    const { filePath } = this.store;
    let raw: unknown;
    try {
      raw = JSON.parse(await fs.readFile(filePath, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && !profile &&
          !await this.statNoFollow(`${filePath}.damaged`, true)) return;
      throw error;
    }
    if (!isPlainObject(raw) || raw.version !== 1 || !isPlainObject(raw.activeAccounts) || !Array.isArray(raw.accounts)) {
      throw new Error("无效的账户配置");
    }
    const active = raw.activeAccounts[provider];
    if (useActive && (active === undefined ? SYSTEM_ACCOUNT_ID : active) !== targetId) {
      throw new Error("当前账户配置不一致");
    }
    if (targetId === SYSTEM_ACCOUNT_ID) return;
    const matches = raw.accounts.filter((entry) => isPlainObject(entry) && entry.provider === provider && entry.id === targetId);
    if (!profile && matches.length === 0) return;
    if (!profile || matches.length !== 1 || matches[0].profileDirName !== profile.profileDirName) {
      throw new Error("托管账户配置不一致");
    }
  }

  async resolveLaunchEnv(
    agent: TerminalAgentId,
    accountId?: string,
  ): Promise<ProviderAccountLaunchEnv | undefined> {
    if (!isAccountProviderId(agent)) return undefined;
    const spec = providerAccountSpec(agent);
    if (!spec.supportsManagedProfiles || !spec.profileEnvVar) return undefined;

    const data = await this.store.get();
    const targetId = accountId !== undefined ? accountId : data.activeAccounts[agent];
    if (!targetId || targetId === SYSTEM_ACCOUNT_ID) return undefined;

    const account = data.accounts.find((item) => item.provider === agent && item.id === targetId);
    if (!account) return undefined;

    const profilePath = this.resolveProfilePath(agent, account.profileDirName);
    await this.verifyProfileContainment(agent, profilePath, { allowMissing: true });
    return {
      env: { [spec.profileEnvVar]: profilePath },
      unset: [...(spec.maskedEnvVars ?? [])],
    };
  }

  async resolveEnvironment(
    agent: TerminalAgentId,
    accountId?: string,
  ): Promise<Record<string, string> | undefined> {
    const resolved = await this.resolveLaunchEnv(agent, accountId);
    return resolved ? { ...resolved.env } : undefined;
  }

  async isClaudeUsagePollingEnabled(): Promise<boolean> {
    const data = await this.store.get();
    return data.preferences.claudeUsagePolling === true;
  }

  async isAutoFailoverOnUsageLimitEnabled(): Promise<boolean> {
    const data = await this.store.get();
    return data.preferences.autoFailoverOnUsageLimit === true;
  }

  async isBackgroundUsagePollingEnabled(provider: BackgroundUsagePollingProvider): Promise<boolean> {
    const { preferences } = await this.store.get();
    return preferences[backgroundUsagePollingPreference[provider]] === true;
  }

  async isUsagePollingEnabled(provider: "claude" | BackgroundUsagePollingProvider): Promise<boolean> {
    if (provider === "claude") return this.isClaudeUsagePollingEnabled();
    return this.isBackgroundUsagePollingEnabled(provider);
  }

  private providerRoot(provider: AccountProviderId): string {
    return path.resolve(this.dataDirectory, "provider-accounts", provider);
  }

  private resolveProfilePath(provider: AccountProviderId, profileDirName: string): string {
    if (!isSafeProfileDirName(profileDirName)) {
      throw new Error("无效的账户配置目录");
    }
    const root = this.providerRoot(provider);
    const resolved = path.resolve(root, profileDirName);
    const relative = path.relative(root, resolved);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative) || relative.includes(path.sep)) {
      throw new Error("拒绝访问账户目录外的路径");
    }
    return resolved;
  }

  private async statNoFollow(targetPath: string, allowMissing: boolean): Promise<boolean> {
    try {
      const info = await fs.lstat(targetPath);
      if (info.isSymbolicLink()) {
        throw new Error("拒绝通过符号链接访问账户目录");
      }
      return true;
    } catch (error) {
      if (allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT") {
        return false;
      }
      throw error;
    }
  }

  /**
   * Verifies that `dataDirectory`, `provider-accounts`, `provider-accounts/<provider>`, and
   * `targetPath` contain no symlinks and canonically resolve inside `realpath(dataDirectory)`.
   * Returns `true` when `targetPath` exists, `false` when absent and `allowMissing` is true.
   */
  private async verifyProfileContainment(
    provider: AccountProviderId,
    targetPath: string,
    options: { allowMissing?: boolean } = {},
  ): Promise<boolean> {
    const allowMissing = options.allowMissing === true;
    const baseRoot = path.resolve(this.dataDirectory, "provider-accounts");
    const providerDir = this.providerRoot(provider);

    const dataExists = await this.statNoFollow(this.dataDirectory, allowMissing);
    if (!dataExists) return false;
    const dataReal = await fs.realpath(this.dataDirectory);

    const baseExists = await this.statNoFollow(baseRoot, allowMissing);
    if (!baseExists) return false;
    const baseReal = await fs.realpath(baseRoot);
    if (!isStrictlyInside(dataReal, baseReal)) {
      throw new Error("拒绝访问账户目录外的路径");
    }

    const providerExists = await this.statNoFollow(providerDir, allowMissing);
    if (!providerExists) return false;
    const providerReal = await fs.realpath(providerDir);
    if (!isStrictlyInside(baseReal, providerReal) || !isStrictlyInside(dataReal, providerReal)) {
      throw new Error("拒绝访问账户目录外的路径");
    }

    const targetExists = await this.statNoFollow(targetPath, allowMissing);
    if (!targetExists) return false;
    const targetReal = await fs.realpath(targetPath);
    if (!isStrictlyInside(providerReal, targetReal) || !isStrictlyInside(dataReal, targetReal) || path.dirname(targetReal) !== providerReal) {
      throw new Error("拒绝访问账户目录外的路径");
    }
    return true;
  }

  private async ensureProfileDirectory(provider: AccountProviderId, targetPath: string): Promise<void> {
    const baseRoot = path.resolve(this.dataDirectory, "provider-accounts");
    const providerDir = this.providerRoot(provider);
    await this.verifyProfileContainment(provider, targetPath, { allowMissing: true });
    await fs.mkdir(baseRoot, { recursive: true, mode: 0o700 });
    await fs.mkdir(providerDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(targetPath, { recursive: true, mode: 0o700 });
    await this.verifyProfileContainment(provider, targetPath, { allowMissing: false });
    await fs.chmod(targetPath, 0o700).catch(() => undefined);
  }

  private async notifyChanged(provider: AccountProviderId): Promise<void> {
    try {
      await this.onChanged?.(provider);
    } catch {
      // Isolate observer failures so account operations always settle cleanly.
    }
  }

  private async notifyPollingChanged(provider: BackgroundUsagePollingProvider, enabled: boolean): Promise<void> {
    try {
      await this.onPollingChanged?.(provider, enabled);
    } catch {
      // Isolate observer failures so preference updates always settle cleanly.
    }
  }

  private invalidateProbeCache(provider: AccountProviderId, accountKey?: string): void {
    if (accountKey) {
      this.probeCache.delete(`${provider}:${accountKey}`);
      return;
    }
    for (const key of this.probeCache.keys()) {
      if (key.startsWith(`${provider}:`)) this.probeCache.delete(key);
    }
  }

  private async probeCached(
    provider: AccountProviderId,
    accountKey: string,
    profilePath: string | undefined,
    forceRefresh: boolean,
    probeSystemCredentials: boolean,
  ): Promise<AuthProbeResult> {
    const cacheKey = `${provider}:${accountKey}`;
    const cached = this.probeCache.get(cacheKey);
    if (!probeSystemCredentials) {
      // Passive reads never touch credential stores, even when refreshing the catalog.
      return cached ? { ...cached.result } : { authenticated: false };
    }
    const nowMs = this.now().getTime();
    if (!forceRefresh && cached && nowMs - cached.checkedAtMs < this.probeCacheTtlMs) {
      return { ...cached.result };
    }

    let raw: AuthProbeResult;
    try {
      if (profilePath) {
        if (!(await this.verifyProfileContainment(provider, profilePath, { allowMissing: true }))) {
          return { authenticated: false };
        }
      }
      raw = this.customProbeAuth
        ? await this.customProbeAuth(provider, { profilePath, probeSystemCredentials })
        : await this.defaultProbeAuth(provider, profilePath);
    } catch {
      raw = { authenticated: false };
    }
    const sanitized = sanitizeAuthProbe(raw);
    this.probeCache.set(cacheKey, { result: sanitized, checkedAtMs: nowMs });
    return { ...sanitized };
  }

  private async defaultProbeAuth(
    provider: AccountProviderId,
    profilePath: string | undefined,
  ): Promise<AuthProbeResult> {
    switch (provider) {
      case "claude":
        return this.probeClaudeAuth(profilePath);
      case "codex":
        return this.probeCodexAuth(profilePath);
      case "antigravity":
        return this.probeAntigravityAuth(profilePath);
      case "gemini":
        return this.probeGeminiAuth(profilePath);
      case "opencode":
        return this.probeOpenCodeAuth(profilePath);
      case "devin":
        return this.probeDevinAuth(profilePath);
    }
  }

  private async probeClaudeAuth(profilePath: string | undefined): Promise<AuthProbeResult> {
    if (profilePath) {
      if (await this.hasClaudeKeychainItem(deriveClaudeKeychainService({}, profilePath))) {
        return { authenticated: true };
      }
      const credentialFile = path.join(profilePath, ".credentials.json");
      const creds = await isManagedAuthFile(profilePath, credentialFile)
        ? await this.readClaudeCredentialsFromFile(credentialFile)
        : undefined;
      if (!creds) return { authenticated: false };
      const plan = deriveClaudePlan(creds);
      return { authenticated: true, ...(plan ? { plan } : {}) };
    }

    const resolvedEnv = this.envProvider ? await this.envProvider() : process.env;
    if (resolvedEnv.CLAUDE_CODE_OAUTH_TOKEN?.trim()) {
      return { authenticated: true };
    }

    const location = resolveClaudeCredentialsLocation(resolvedEnv, undefined, this.platform);
    if (location.useKeychain) {
      const service = deriveClaudeKeychainService(resolvedEnv);
      if (await this.hasClaudeKeychainItem(service)) return { authenticated: true };
    }

    const fromFile = await this.readClaudeCredentialsFromFile(path.join(location.directory, ".credentials.json"));
    if (!fromFile) return { authenticated: false };
    const plan = deriveClaudePlan(fromFile);
    return { authenticated: true, ...(plan ? { plan } : {}) };
  }

  private async readClaudeCredentialsFromFile(filePath: string) {
    try {
      const raw = await fs.readFile(filePath, "utf8");
      return parseClaudeCredentials(raw);
    } catch {
      return undefined;
    }
  }

  private async probeCodexAuth(profilePath: string | undefined): Promise<AuthProbeResult> {
    if (profilePath) {
      if (!(await isManagedAuthFile(profilePath, path.join(profilePath, "auth.json")))) return { authenticated: false };
      return readCodexAuthInfo(profilePath);
    }
    const resolvedEnv = this.envProvider ? await this.envProvider() : process.env;
    const effectiveHome = desktopUserHome(resolvedEnv, this.platform);
    const codexHome = resolvedEnv.CODEX_HOME?.trim() || path.join(effectiveHome, ".codex");
    return readCodexAuthInfo(codexHome);
  }

  private async probeAntigravityAuth(profilePath: string | undefined): Promise<AuthProbeResult> {
    if (profilePath) {
      return { authenticated: false };
    }
    const resolvedEnv = this.envProvider ? await this.envProvider() : process.env;
    for (const candidate of providerAuthFileCandidates("antigravity", resolvedEnv, this.platform)) {
      if (await hasValidAntigravityAuthFile(candidate)) {
        return { authenticated: true };
      }
    }
    return { authenticated: false };
  }

  private async probeGeminiAuth(profilePath: string | undefined): Promise<AuthProbeResult> {
    if (profilePath) {
      const oauthCandidates = [
        path.join(profilePath, ".gemini", "oauth_creds.json"),
        path.join(profilePath, "oauth_creds.json"),
      ];
      for (const candidate of oauthCandidates) {
        if (await isManagedAuthFile(profilePath, candidate) && await hasValidGeminiOAuthCreds(candidate)) {
          return { authenticated: true };
        }
      }
      const accountsFile = path.join(profilePath, ".gemini", "google_accounts.json");
      if (await isManagedAuthFile(profilePath, accountsFile) && await hasValidGeminiGoogleAccounts(accountsFile)) {
        return { authenticated: true };
      }
      return { authenticated: false };
    }

    const resolvedEnv = this.envProvider ? await this.envProvider() : process.env;
    const effectiveHome = desktopUserHome(resolvedEnv, this.platform);
    const configuredHome = resolvedEnv.GEMINI_CLI_HOME?.trim();
    const geminiBase = configuredHome || effectiveHome;
    const geminiDir = path.join(geminiBase, ".gemini");
    if (await hasValidGeminiOAuthCreds(path.join(geminiDir, "oauth_creds.json"))) {
      return { authenticated: true };
    }
    if (configuredHome && (await hasValidGeminiOAuthCreds(path.join(geminiBase, "oauth_creds.json")))) {
      return { authenticated: true };
    }
    if (await hasValidGeminiGoogleAccounts(path.join(geminiDir, "google_accounts.json"))) {
      return { authenticated: true };
    }
    return { authenticated: false };
  }

  private async probeOpenCodeAuth(profilePath: string | undefined): Promise<AuthProbeResult> {
    if (profilePath) {
      const authFile = path.join(profilePath, "opencode", "auth.json");
      return { authenticated: await hasOpenCodeCredentials({}, [authFile], profilePath) };
    }
    // The desktop's shared login environment omits OpenCode-only shell variables.
    // Keep custom environments self-contained, including those of the CLI and tests.
    const env = this.envProvider && this.envProvider !== loginEnvironment
      ? await this.envProvider()
      : await openCodeQuotaEnvironment();
    const authFiles = providerAuthFileCandidates("opencode", env, this.platform);
    return { authenticated: await hasOpenCodeCredentials(env, authFiles) };
  }

  private async probeDevinAuth(profilePath: string | undefined): Promise<AuthProbeResult> {
    if (profilePath) {
      return { authenticated: false };
    }
    const resolvedEnv = this.envProvider ? await this.envProvider() : process.env;
    for (const candidate of providerAuthFileCandidates("devin", resolvedEnv, this.platform)) {
      if (await hasValidJsonAuthFile(candidate)) {
        return { authenticated: true };
      }
    }
    return { authenticated: false };
  }
}
