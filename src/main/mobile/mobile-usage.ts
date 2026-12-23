import { isSafeAccountId, SYSTEM_ACCOUNT_ID, type ProviderAccountsSnapshot, type ProviderAccountState } from "../../shared/provider-accounts";
import type { ProviderQuotaSnapshot, QuotaWindow } from "../../shared/rate-limits";
import type { ProviderAccountService } from "../provider-accounts/ProviderAccountService";
import type { RateLimitService } from "../rate-limits/RateLimitService";

const providers = ["claude", "codex", "gemini"] as const;
const quotaProviders = [...providers, "antigravity"] as const;
type UsageProvider = typeof providers[number];

function isUsageProvider(value: unknown): value is UsageProvider {
  return providers.some((provider) => provider === value);
}

function publicWindows(windows: QuotaWindow[]) {
  return windows.filter((window) => window.id && window.label && Number.isFinite(window.usedPercent)
    && window.usedPercent >= 0 && window.usedPercent <= 100)
    .map(({ id, label, usedPercent, resetsAt }) => ({
      id, label, usedPercent,
      ...(resetsAt && Number.isFinite(Date.parse(resetsAt)) ? { resetsAt } : {}),
    }));
}

function isGeminiWindow({ group, id, label, labelEn, detailLabel, detailLabelEn }: QuotaWindow): boolean {
  // agy names the family in group (e.g. "Gemini Models" or "gemini"). Injected windows may omit it.
  const scopeLabels = group?.trim() ? [group] : [id, label, labelEn, detailLabel, detailLabelEn];
  return scopeLabels.some((value) => value !== undefined && /^gemini\b/i.test(value.trim())
    && !/\b(?:claude|gpt)\b/i.test(value));
}

function providerUsage(state: ProviderAccountState, quota: ProviderQuotaSnapshot | undefined, polling: boolean) {
  const { activeAccountId } = state;
  const systemAntigravityQuota = quota?.provider === "antigravity" && activeAccountId === SYSTEM_ACCOUNT_ID ? quota : undefined;
  const accounts = [
    {
      id: SYSTEM_ACCOUNT_ID, label: "系统账号", isSystem: true,
      authenticated: state.systemAuthenticated || Boolean(systemAntigravityQuota),
      plan: systemAntigravityQuota?.plan ?? state.systemPlan,
    },
    ...state.accounts.map(({ id, label, authenticated, plan }) => ({ id, label, authenticated, plan })),
  ];
  const active = accounts.find(({ id }) => id === activeAccountId);
  const windows = publicWindows(quota?.windows ?? []);
  const status = quota?.status ?? (active?.authenticated ? "unavailable" : "unauthenticated");
  // Provider probe errors can contain CLI paths or authentication material.
  const statusMessage = status === "unauthenticated" ? "活跃账号尚未登录"
    : status === "error" ? "额度刷新失败，请稍后重试"
    : status === "unavailable" ? state.provider === "gemini" ? "Gemini CLI 暂不支持每日额度采集"
      : state.provider === "claude" && !polling ? "Mac 已关闭 Claude 用量查询"
      : "当前账号暂无额度数据"
    : undefined;
  return {
    provider: state.provider,
    status, statusMessage, plan: quota?.plan ?? active?.plan, activeAccountId,
    updatedAt: quota?.updatedAt, windows,
    ...(state.provider === "codex" ? {
      rateLimitResetCredits: { availableCount: quota?.rateLimitResetCredits?.availableCount ?? null, supportsConsume: false },
    } : {}),
    accounts: accounts.map((account) => ({ ...account, ...(account.id === activeAccountId ? { windows } : {}) })),
  };
}

export class MobileUsage {
  private switching: Promise<unknown> = Promise.resolve();
  private refreshing?: Promise<void>;
  private probedOnce = false;
  private coldProbe?: Promise<ProviderAccountsSnapshot | undefined>;
  private checkedAntigravityCache = false;

  constructor(
    private readonly accounts: Pick<ProviderAccountService, "getSnapshot" | "getActiveAccountId" | "activateAccount">,
    private readonly quotas: Pick<RateLimitService, "refresh" | "getAccountScopedSnapshot" | "getSnapshot">,
  ) {}

  async snapshot(input?: unknown) {
    if (input != null && (!input || typeof input !== "object" || Array.isArray(input)
      || ("refresh" in input && typeof input.refresh !== "boolean"))) throw new Error("无效的用量查询");
    const refresh = !!input && typeof input === "object" && "refresh" in input && input.refresh === true;
    if (refresh) {
      this.refreshing ??= Promise.resolve(this.coldProbe).then(() => Promise.all([
        this.accounts.getSnapshot({ refresh: true, probeSystemCredentials: true }).then(() => { this.probedOnce = true; }),
        Promise.allSettled(quotaProviders.map(async (provider) => this.quotas.refresh({ provider, force: true }, "manual"))),
      ])).then(() => undefined).finally(() => { this.refreshing = undefined; });
      await this.refreshing;
    }
    // A read that was waiting for old-account I/O returns the current account after the switch.
    while (true) {
      const barrier = this.switching;
      await barrier;
      const usage = await this.read(!refresh);
      if (barrier === this.switching) return usage;
    }
  }

  switchAccount(input: unknown) {
    const { provider, accountId } = (input ?? {}) as Record<string, unknown>;
    if (!isUsageProvider(provider) || (accountId !== SYSTEM_ACCOUNT_ID && !isSafeAccountId(accountId))) {
      throw new Error("无效的提供商或账号");
    }
    const change = this.switching.then(async () => {
      await this.accounts.activateAccount(provider, accountId);
      await Promise.all([
        this.quotas.refresh({ provider, force: true }),
        ...(provider === "gemini" && accountId === SYSTEM_ACCOUNT_ID
          ? [this.quotas.refresh({ provider: "antigravity" }, "background").catch(() => undefined)] : []),
        this.accounts.getSnapshot({ provider, refresh: true, probeSystemCredentials: true }),
      ]);
      const usage = await this.read();
      const activeAccountId = usage.providers.find((item) => item.provider === provider)!.activeAccountId;
      if (activeAccountId !== accountId) throw new Error("活跃账号已更改，请刷新用量");
      return { ok: true as const, provider, activeAccountId, usage };
    });
    this.switching = change.catch(() => undefined);
    return change;
  }

  private async read(passive = false) {
    while (true) {
      let accounts = await this.accounts.getSnapshot();
      if (passive && !this.refreshing) {
        if (!this.checkedAntigravityCache && accounts.providers.gemini.activeAccountId === SYSTEM_ACCOUNT_ID) {
          this.checkedAntigravityCache = true;
          if (!this.quotas.getSnapshot().providers.some(({ provider }) => provider === "antigravity")) {
            void Promise.resolve().then(() => this.quotas.refresh({ provider: "antigravity" }, "background")).catch(() => undefined);
          }
        }
        if (!this.probedOnce && providers.some((provider) => !accounts.providers[provider].systemAuthenticated)) {
          this.probedOnce = true;
          this.coldProbe = this.accounts.getSnapshot({ probeSystemCredentials: true })
            .catch(() => undefined).finally(() => { this.coldProbe = undefined; });
        }
      }
      if (passive && this.coldProbe) accounts = (await this.coldProbe) ?? accounts;
      const activeIds = await Promise.all(providers.map((provider) => this.accounts.getActiveAccountId(provider)));
      if (providers.some((provider, i) => accounts.providers[provider].activeAccountId !== activeIds[i])) continue;
      return {
        providers: providers.map((provider, i) => providerUsage(accounts.providers[provider],
          provider === "claude" && !accounts.preferences.claudeUsagePolling ? undefined
            : this.quotaFor(provider, activeIds[i]),
          accounts.preferences.claudeUsagePolling)),
      };
    }
  }

  private quotaFor(provider: UsageProvider, activeId: string): ProviderQuotaSnapshot | undefined {
    const quota = this.quotas.getAccountScopedSnapshot(provider, activeId);
    if (provider !== "gemini" || activeId !== SYSTEM_ACCOUNT_ID || (quota && (quota.windows.length > 0
      || (quota.status !== "unauthenticated" && quota.status !== "unavailable")))) return quota;

    const antigravity = this.quotas.getSnapshot().providers.find((snapshot) => snapshot.provider === "antigravity");
    if (antigravity?.status === "ok") {
      const windows = antigravity.windows.filter(isGeminiWindow);
      if (publicWindows(windows).length > 0) return { ...antigravity, status: "ok", windows };
    }
    return quota;
  }
}
