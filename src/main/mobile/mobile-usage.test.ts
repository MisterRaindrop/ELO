import { describe, expect, it, vi } from "vitest";
import { accountProviderIds, defaultProviderAccountPreferences, type ProviderAccountsSnapshot, type AccountProviderId } from "../../shared/provider-accounts";
import type { ProviderQuotaSnapshot } from "../../shared/rate-limits";
import { resolveQuotaFetchContext } from "../login-environment";
import type { ProviderAccountService } from "../provider-accounts/ProviderAccountService";
import { createAntigravityRateLimitProvider, parseAntigravityUsageEnvelope } from "../rate-limits/antigravity-provider";
import { RateLimitService } from "../rate-limits/RateLimitService";
import { MobileUsage } from "./mobile-usage";

const now = "2026-12-10T10:00:00Z";

function accountSnapshot(active = "system", geminiAuthenticated = true): ProviderAccountsSnapshot {
  return {
    checkedAt: now,
    preferences: defaultProviderAccountPreferences,
    providers: Object.fromEntries(accountProviderIds.map((provider) => [provider, {
      provider, activeAccountId: provider === "codex" ? active : "system",
      systemAuthenticated: provider === "gemini" ? geminiAuthenticated : provider !== "claude",
      accounts: provider === "codex" ? [{
        id: "work", provider, label: "Work", authenticated: true, plan: "Pro", createdAt: now, profileDirName: "private-profile",
      }] : [],
    }])) as ProviderAccountsSnapshot["providers"],
  };
}

function coldAccountSnapshot(): ProviderAccountsSnapshot {
  const snapshot = accountSnapshot();
  for (const provider of Object.values(snapshot.providers)) {
    provider.systemAuthenticated = false;
    provider.accounts = [];
  }
  return snapshot;
}

const quota = (percent: number): ProviderQuotaSnapshot => ({
  provider: "codex", status: "ok", updatedAt: now,
  windows: [
    { id: "5h", label: "5h", detailLabel: "Five hours", usedPercent: percent },
    { id: "weekly", label: "Weekly", detailLabel: "Week", usedPercent: percent },
  ],
  rateLimitResetCredits: { availableCount: 0, supportsConsume: false },
});

const antigravityQuota: ProviderQuotaSnapshot = {
  provider: "antigravity", status: "ok", plan: "Pro", updatedAt: now,
  windows: [
    { id: "gemini-5h", label: "Gemini 5h", detailLabel: "Gemini · 5 小时", usedPercent: 25, resetsAt: "2026-12-10T15:00:00Z" },
    { id: "gemini-weekly", label: "Gemini 周", detailLabel: "Gemini · 每周", usedPercent: 45 },
  ],
};

describe("mobile usage", () => {
  it("reports zero quota, all windows and logged-out or unavailable states without credentials", async () => {
    const fetch = vi.fn(async () => quota(0));
    const rates = new RateLimitService({ providers: [{ id: "codex", fetch }], accountIdentity: async () => "system" });
    const getSnapshot = vi.fn<ProviderAccountService["getSnapshot"]>(async () => accountSnapshot());
    const service = new MobileUsage({
      getSnapshot, getActiveAccountId: async () => "system", activateAccount: vi.fn(),
    }, rates);
    const [first, second] = await Promise.all([service.snapshot({ refresh: true }), service.snapshot({ refresh: true })]);
    expect(first).toEqual(second);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(getSnapshot.mock.calls.filter(([options]) => options?.probeSystemCredentials)).toEqual([
      [{ refresh: true, probeSystemCredentials: true }],
    ]);
    expect(first.providers).toMatchObject([
      { provider: "claude", status: "unauthenticated", windows: [] },
      { provider: "codex", status: "ok", activeAccountId: "system", rateLimitResetCredits: { availableCount: 0, supportsConsume: false },
        windows: [{ id: "5h", usedPercent: 0 }, { id: "weekly", usedPercent: 0 }],
        accounts: [{ id: "system", isSystem: true, windows: expect.any(Array) }, { id: "work", label: "Work" }] },
      { provider: "gemini", status: "unavailable", statusMessage: expect.stringContaining("Gemini"), windows: [] },
    ]);
    expect(first.providers[1]?.accounts[1]).not.toHaveProperty("windows");
    expect(JSON.stringify(first)).not.toMatch(/profile|authRef|privateKeyPath|accessToken/i);
  });

  it("refreshes an empty Claude quota cache when Claude usage polling is opted in", async () => {
    const accounts = coldAccountSnapshot();
    accounts.preferences = { ...accounts.preferences, claudeUsagePolling: true };
    const getSnapshot = vi.fn<ProviderAccountService["getSnapshot"]>(async (options) => {
      if (options?.probeSystemCredentials) accounts.providers.claude.systemAuthenticated = true;
      return accounts;
    });
    const fetch = vi.fn(async (): Promise<ProviderQuotaSnapshot> => ({ ...quota(20), provider: "claude" }));
    const rates = new RateLimitService({ providers: [{ id: "claude", fetch }], accountIdentity: async () => "system" });
    const refresh = vi.spyOn(rates, "refresh");
    const service = new MobileUsage({ getSnapshot, getActiveAccountId: async () => "system", activateAccount: vi.fn() }, rates);

    const { providers } = await service.snapshot({ refresh: true });
    expect(refresh).toHaveBeenCalledWith({ provider: "claude", force: true }, "manual");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(providers[0]).toMatchObject({
      provider: "claude", status: "ok", windows: [{ usedPercent: 20 }, { usedPercent: 20 }],
      accounts: [{ id: "system", authenticated: true }],
    });
  });

  it("never publishes a Claude launch override as system usage across intermittent Keychain failures", async () => {
    vi.stubEnv("MOSHI_TEST_PROFILE_DIR", "/fixture/isolated");
    const accounts = {
      getSnapshot: async () => accountSnapshot(), getActiveAccountId: async () => "system",
      activateAccount: vi.fn(), resolveLaunchEnv: async () => undefined,
    };
    const defaults = {
      getMasked: async () => ({ agents: { claude: { env: { CLAUDE_CODE_OAUTH_TOKEN: "masked" } } } }),
      get: vi.fn().mockResolvedValueOnce({ agents: {} })
        .mockResolvedValueOnce({ agents: { claude: { env: { CLAUDE_CODE_OAUTH_TOKEN: "override" } } } })
        .mockRejectedValueOnce(new Error("Keychain unavailable")),
    };
    const fetchFn = vi.fn<typeof fetch>(async () => Response.json({ five_hour: { utilization: 72 } }));
    const rates = new RateLimitService({
      isProviderEnabled: (provider) => provider === "claude",
      resolveFetchContext: (provider) => resolveQuotaFetchContext(provider, accounts, defaults),
      accountIdentity: accounts.getActiveAccountId,
      fetchFn,
    });
    const service = new MobileUsage(accounts, rates);
    try {
      for (const status of ["error", "ok", "error"]) {
        const { providers } = await service.snapshot({ refresh: true });
        expect(rates.getSnapshot().providers[0]?.status).toBe(status);
        expect(rates.getAccountScopedSnapshot("claude", "system")).toBeUndefined();
        expect(providers[0]).toMatchObject({ activeAccountId: "system", windows: [], accounts: [{ windows: [] }] });
      }
      expect(defaults.get).toHaveBeenCalledTimes(3);
      expect(fetchFn).toHaveBeenCalledOnce();
    } finally {
      rates.dispose();
      vi.unstubAllEnvs();
    }
  });

  it("hides cached Claude quota when polling is disabled", async () => {
    const accounts = accountSnapshot();
    accounts.providers.claude.systemAuthenticated = true;
    accounts.preferences = { ...accounts.preferences, claudeUsagePolling: false };
    const rates = new RateLimitService({
      providers: [{ id: "claude", fetch: async () => ({ ...quota(75), provider: "claude" }) }],
      accountIdentity: async () => "system",
    });
    await rates.refresh();
    const service = new MobileUsage({
      getSnapshot: async () => accounts, getActiveAccountId: async () => "system", activateAccount: vi.fn(),
    }, rates);
    expect((await service.snapshot()).providers[0]).toMatchObject({
      status: "unavailable", windows: [], statusMessage: "Mac 已关闭 Claude 用量查询",
    });
  });

  it("honors the Antigravity opt-out for a passive read and allows an explicit refresh", async () => {
    const fetch = vi.fn(async () => antigravityQuota);
    const rates = new RateLimitService({
      providers: [{ id: "antigravity", fetch }], isBackgroundPollingEnabled: () => false,
    });
    const service = new MobileUsage({
      getSnapshot: async () => accountSnapshot(), getActiveAccountId: async () => "system", activateAccount: vi.fn(),
    }, rates);
    await service.snapshot();
    expect(fetch).not.toHaveBeenCalled();
    expect((await service.snapshot({ refresh: true })).providers[2]).toMatchObject({ status: "ok" });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("shares the one-shot cold credential probe across passive reads", async () => {
    let accounts = coldAccountSnapshot();
    let finishProbe!: () => void;
    const probe = new Promise<void>((resolve) => { finishProbe = resolve; });
    const getSnapshot = vi.fn<ProviderAccountService["getSnapshot"]>(async (options) => {
      if (options?.probeSystemCredentials) {
        await probe;
        accounts = coldAccountSnapshot();
        accounts.providers.claude.systemAuthenticated = true;
        accounts.providers.gemini.systemAuthenticated = true;
      }
      return accounts;
    });
    const service = new MobileUsage({ getSnapshot, getActiveAccountId: async () => "system", activateAccount: vi.fn() },
      new RateLimitService({ providers: [] }));

    const first = service.snapshot();
    const concurrent = service.snapshot();
    await vi.waitFor(() => expect(getSnapshot).toHaveBeenCalledWith({ probeSystemCredentials: true }));
    finishProbe();
    const [firstResult, concurrentResult] = await Promise.all([first, concurrent]);
    expect(firstResult.providers).toMatchObject([
      { provider: "claude", accounts: [{ authenticated: true }] },
      { provider: "codex", accounts: [{ authenticated: false }] },
      { provider: "gemini", accounts: [{ authenticated: true }] },
    ]);
    expect(concurrentResult).toEqual(firstResult);
    expect(await service.snapshot()).toEqual(firstResult);
    expect(getSnapshot.mock.calls.filter(([options]) => options?.probeSystemCredentials)).toEqual([
      [{ probeSystemCredentials: true }],
    ]);
  });

  it("does not probe again when the cold probe leaves every account signed out", async () => {
    const getSnapshot = vi.fn<ProviderAccountService["getSnapshot"]>(async () => coldAccountSnapshot());
    const service = new MobileUsage({ getSnapshot, getActiveAccountId: async () => "system", activateAccount: vi.fn() },
      new RateLimitService({ providers: [] }));

    const first = await service.snapshot();
    expect(first.providers.every(({ status }) => status === "unauthenticated")).toBe(true);
    expect(await service.snapshot()).toEqual(first);
    expect(getSnapshot.mock.calls.filter(([options]) => options?.probeSystemCredentials)).toHaveLength(1);
  });

  it("probes Claude and Gemini once even if the Codex cache already knows an account", async () => {
    const cached = accountSnapshot("system", false);
    const getSnapshot = vi.fn<ProviderAccountService["getSnapshot"]>(async (options) => {
      if (options?.probeSystemCredentials) {
        cached.providers.claude.systemAuthenticated = true;
        cached.providers.gemini.systemAuthenticated = true;
      }
      return cached;
    });
    const service = new MobileUsage({ getSnapshot, getActiveAccountId: async () => "system", activateAccount: vi.fn() },
      new RateLimitService({ providers: [] }));
    const first = await service.snapshot();
    expect(first.providers.map(({ accounts }) => accounts[0].authenticated)).toEqual([true, true, true]);
    expect(await service.snapshot()).toEqual(first);
    expect(getSnapshot.mock.calls.filter(([options]) => options?.probeSystemCredentials)).toEqual([
      [{ probeSystemCredentials: true }],
    ]);
  });

  it("warms an empty Antigravity quota cache without blocking the passive read", async () => {
    let finishFetch!: (snapshot: ProviderQuotaSnapshot) => void;
    const fetch = vi.fn(() => new Promise<ProviderQuotaSnapshot>((resolve) => { finishFetch = resolve; }));
    const rates = new RateLimitService({ providers: [{ id: "antigravity", fetch }] });
    const refresh = vi.spyOn(rates, "refresh");
    const getSnapshot = vi.fn<ProviderAccountService["getSnapshot"]>(async () => accountSnapshot("system", false));
    const service = new MobileUsage({ getSnapshot, getActiveAccountId: async () => "system", activateAccount: vi.fn() }, rates);

    expect((await service.snapshot()).providers[2]).toMatchObject({ status: "unauthenticated" });
    await service.snapshot();
    expect(refresh).toHaveBeenCalledExactlyOnceWith({ provider: "antigravity" }, "background");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(getSnapshot.mock.calls.filter(([options]) => options?.probeSystemCredentials)).toHaveLength(1);
    finishFetch(antigravityQuota);
    await refresh.mock.results[0]?.value;
    expect((await service.snapshot()).providers[2]).toMatchObject({
      status: "ok", windows: [{ id: "gemini-5h" }, { id: "gemini-weekly" }], accounts: [{ authenticated: true }],
    });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, "unauthenticated", "unavailable"] as const)("uses Antigravity for Gemini when scoped status is %s", async (status) => {
    const fetchAntigravity = vi.fn(async () => antigravityQuota);
    const rates = new RateLimitService({
      providers: [
        { id: "antigravity", fetch: fetchAntigravity },
        ...(status ? [{ id: "gemini" as const, fetch: async (): Promise<ProviderQuotaSnapshot> => ({ provider: "gemini", status, updatedAt: now, windows: [] }) }] : []),
      ],
      accountIdentity: async (provider) => provider === "gemini" ? "system" : undefined,
    });
    const service = new MobileUsage({
      getSnapshot: async () => accountSnapshot("system", false), getActiveAccountId: async () => "system", activateAccount: vi.fn(),
    }, rates);
    const forceRefresh = vi.spyOn(rates, "refresh");
    const snapshot = await service.snapshot({ refresh: true });
    const windows = [
      { id: "gemini-5h", label: "Gemini 5h", usedPercent: 25, resetsAt: "2026-12-10T15:00:00Z" },
      { id: "gemini-weekly", label: "Gemini 周", usedPercent: 45 },
    ];
    expect(forceRefresh).toHaveBeenCalledWith({ provider: "antigravity", force: true }, "manual");
    expect(fetchAntigravity).toHaveBeenCalledTimes(1);
    expect(snapshot.providers[2]).toMatchObject({
      provider: "gemini", status: "ok", plan: "Pro", updatedAt: now, activeAccountId: "system", windows,
      accounts: [{ id: "system", isSystem: true, authenticated: true, windows }],
    });
  });

  it("keeps the Gemini quota when the active account has its own windows", async () => {
    const geminiQuota: ProviderQuotaSnapshot = { ...antigravityQuota, provider: "gemini", plan: "Free", windows: [antigravityQuota.windows[1]!] };
    const rates = new RateLimitService({
      providers: [{ id: "gemini", fetch: async () => geminiQuota }, { id: "antigravity", fetch: async () => antigravityQuota }],
      accountIdentity: async (provider) => provider === "gemini" ? "system" : undefined,
    });
    const service = new MobileUsage({
      getSnapshot: async () => accountSnapshot(), getActiveAccountId: async () => "system", activateAccount: vi.fn(),
    }, rates);
    expect((await service.snapshot({ refresh: true })).providers[2]).toMatchObject({
      provider: "gemini", status: "ok", plan: "Free", windows: [{ id: "gemini-weekly" }],
    });
  });

  it("keeps unscoped Antigravity quota away from a managed Gemini account", async () => {
    const accounts = accountSnapshot();
    const gemini = accounts.providers.gemini;
    gemini.activeAccountId = "work";
    gemini.accounts = [{
      id: "work", provider: "gemini", label: "Work", authenticated: true, createdAt: now, profileDirName: "private-profile",
    }];
    const rates = new RateLimitService({
      providers: [{ id: "antigravity", fetch: async () => antigravityQuota }],
      accountIdentity: async (provider) => provider === "gemini" ? "work" : undefined,
    });
    const service = new MobileUsage({
      getSnapshot: async () => accounts,
      getActiveAccountId: async (provider) => accounts.providers[provider].activeAccountId,
      activateAccount: vi.fn(),
    }, rates);
    const { providers } = await service.snapshot({ refresh: true });
    expect(providers[2]).toMatchObject({
      provider: "gemini", activeAccountId: "work", status: "unavailable", windows: [],
      accounts: [{ id: "system" }, { id: "work", authenticated: true, windows: [] }],
    });
    expect(providers[2]?.plan).toBeUndefined();
  });

  it.each([true, false])("respects Antigravity background polling (%s) when switching Gemini back to system", async (enabled) => {
    const accounts = accountSnapshot("system", false);
    accounts.providers.gemini.activeAccountId = "work";
    const getSnapshot = vi.fn<ProviderAccountService["getSnapshot"]>(async () => accounts);
    const activateAccount = vi.fn(async () => {
      accounts.providers.gemini.activeAccountId = "system";
      return accounts;
    });
    const fetch = vi.fn(async () => antigravityQuota);
    const rates = new RateLimitService({
      providers: [{ id: "antigravity", fetch }], isBackgroundPollingEnabled: () => enabled,
    });
    const service = new MobileUsage({
      getSnapshot, activateAccount, getActiveAccountId: async (provider) => accounts.providers[provider].activeAccountId,
    }, rates);
    const result = await service.switchAccount({ provider: "gemini", accountId: "system" });
    expect(getSnapshot).toHaveBeenCalledWith({ provider: "gemini", refresh: true, probeSystemCredentials: true });
    expect(fetch).toHaveBeenCalledTimes(enabled ? 1 : 0);
    expect(result.usage.providers[2]).toMatchObject({
      status: enabled ? "ok" : "unauthenticated", activeAccountId: "system",
      windows: enabled ? [{ id: "gemini-5h" }, { id: "gemini-weekly" }] : [],
    });
  });

  it.each([true, false])("forwards only Gemini windows from agy (Gemini present: %s)", async (hasGemini) => {
    const reading = parseAntigravityUsageEnvelope({ status: "SUCCESS", command: { name: "usage", data: { groups: [
      { name: "Claude and GPT models", buckets: [{ id: "3p-weekly", window: "weekly", remaining_fraction: 0.25 }] },
      ...(hasGemini ? [{ name: "Gemini Models", buckets: [{ id: "flash", window: "5h", remaining_fraction: 0.75 }] }] : []),
    ] } } });
    expect(reading).not.toBeNull();
    const rates = new RateLimitService({
      providers: [{ id: "antigravity", fetch: async () => ({ ...antigravityQuota, windows: reading!.windows }) }],
    });
    const service = new MobileUsage({
      getSnapshot: async () => accountSnapshot("system", false), getActiveAccountId: async () => "system", activateAccount: vi.fn(),
    }, rates);
    const { providers } = await service.snapshot({ refresh: true });
    const windows = hasGemini ? [{ id: "flash", label: "Gemini 5h", usedPercent: 25 }] : [];
    expect(providers[2]).toMatchObject({
      provider: "gemini", status: hasGemini ? "ok" : "unauthenticated", windows,
      accounts: [{ id: "system", authenticated: hasGemini, windows }],
    });
  });

  it("shows the live agy quota shape and plan on the system Gemini account", async () => {
    const usage = { status: "SUCCESS", command: { name: "usage", data: {
      description: "Google AI Pro",
      groups: [
        { name: "Gemini Models", buckets: [
          { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.46, reset_time: "2026-12-13T01:28:35Z" },
          { id: "gemini-5h", window: "5h", remaining_fraction: 0.98, reset_time: "2026-12-11T11:36:01Z" },
        ] },
        { name: "Claude and GPT models", buckets: [
          { id: "3p-weekly", window: "weekly", remaining_fraction: 1 },
          { id: "3p-5h", window: "5h", remaining_fraction: 1 },
        ] },
      ],
    } } };
    const antigravity = createAntigravityRateLimitProvider({
      resolveCommand: async () => "agy",
      runCommand: async ({ args }) => ({
        code: 0, stdout: args[0] === "--version" ? "1.5.28" : JSON.stringify(usage), stderr: "",
      }),
      now: () => new Date(now),
    });
    const service = new MobileUsage({
      getSnapshot: async () => accountSnapshot("system", false), getActiveAccountId: async () => "system", activateAccount: vi.fn(),
    }, new RateLimitService({ providers: [antigravity] }));
    const windows = [
      { id: "gemini-weekly", label: "Gemini 周", usedPercent: 54, resetsAt: "2026-12-13T01:28:35.000Z" },
      { id: "gemini-5h", label: "Gemini 5h", usedPercent: 2, resetsAt: "2026-12-11T11:36:01.000Z" },
    ];
    expect((await service.snapshot({ refresh: true })).providers[2]).toMatchObject({
      provider: "gemini", status: "ok", plan: "Pro", windows,
      accounts: [{ id: "system", isSystem: true, authenticated: true, plan: "Pro", windows }],
    });
  });

  it("does not use a failed Antigravity snapshot as authenticated Gemini quota", async () => {
    const rates = new RateLimitService({
      providers: [{ id: "antigravity", fetch: async () => ({ ...antigravityQuota, status: "error" }) }],
    });
    const service = new MobileUsage({
      getSnapshot: async () => accountSnapshot("system", false), getActiveAccountId: async () => "system", activateAccount: vi.fn(),
    }, rates);
    expect((await service.snapshot({ refresh: true })).providers[2]).toMatchObject({
      provider: "gemini", status: "unauthenticated", windows: [], accounts: [{ id: "system", authenticated: false }],
    });
  });

  it("returns other providers when one provider refresh rejects", async () => {
    const rates = new RateLimitService({ providers: [{ id: "codex", fetch: async () => quota(10) }], accountIdentity: async () => "system" });
    const refresh = rates.refresh.bind(rates);
    vi.spyOn(rates, "refresh").mockImplementation((input, source) => input?.provider === "antigravity"
      ? Promise.reject(new Error("Antigravity refresh failed")) : refresh(input, source));
    const service = new MobileUsage({
      getSnapshot: async () => accountSnapshot(), getActiveAccountId: async () => "system", activateAccount: vi.fn(),
    }, rates);
    expect((await service.snapshot({ refresh: true })).providers[1]).toMatchObject({ status: "ok", windows: [{ usedPercent: 10 }, { usedPercent: 10 }] });
  });

  it("keeps a late request for an old active account out of the new snapshot and cache", async () => {
    let account = "system";
    let finishOld!: (value: ProviderQuotaSnapshot) => void;
    const fetch = vi.fn((input?: { accountId?: string }) => input?.accountId === "system"
      ? new Promise<ProviderQuotaSnapshot>((resolve) => { finishOld = resolve; }) : Promise.resolve(quota(10)));
    const rates = new RateLimitService({
      providers: [{ id: "codex", fetch }], accountIdentity: async () => account,
    });
    const activateAccount = vi.fn(async (_provider: AccountProviderId, id: string) => {
      account = id;
      rates.invalidate("codex");
      return accountSnapshot(account);
    });
    const getSnapshot = vi.fn<ProviderAccountService["getSnapshot"]>(async () => accountSnapshot(account));
    const service = new MobileUsage({
      getSnapshot,
      getActiveAccountId: async (provider) => provider === "codex" ? account : "system",
      activateAccount,
    }, rates);
    const old = service.snapshot({ refresh: true });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith(expect.objectContaining({ accountId: "system" })));
    const switched = await service.switchAccount({ provider: "codex", accountId: "work" });
    expect(switched).toMatchObject({ ok: true, provider: "codex", activeAccountId: "work" });
    expect(getSnapshot).toHaveBeenCalledWith({ provider: "codex", refresh: true, probeSystemCredentials: true });
    expect(switched.usage.providers[1]?.windows[0]?.usedPercent).toBe(10);
    finishOld(quota(95));
    expect(await old).toEqual(switched.usage);
    expect(rates.getAccountScopedSnapshot("codex", "system")).toBeUndefined();
    expect(() => service.switchAccount({ provider: "codex", accountId: "../auth.json" })).toThrow();
    expect(activateAccount).toHaveBeenCalledTimes(1);
  });

  it("reports a failed refresh without forwarding a provider's raw error", async () => {
    const rates = new RateLimitService({
      providers: [{ id: "codex", fetch: async () => { throw new Error("token=secret from /private/auth.json"); } }],
      accountIdentity: async () => "system",
    });
    const service = new MobileUsage({
      getSnapshot: async () => accountSnapshot(), getActiveAccountId: async () => "system", activateAccount: vi.fn(),
    }, rates);
    const reply = await service.snapshot({ refresh: true });
    expect(reply.providers[1]).toMatchObject({ status: "error", windows: [], statusMessage: "额度刷新失败，请稍后重试" });
    expect(JSON.stringify(reply)).not.toMatch(/secret|auth.json/);
  });
});
