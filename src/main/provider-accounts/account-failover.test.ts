import { describe, expect, it, vi } from "vitest";
import {
  defaultProviderAccountPreferences,
  SYSTEM_ACCOUNT_ID,
  type ProviderAccountsSnapshot,
} from "../../shared/provider-accounts";
import type { ProviderQuotaSnapshot } from "../../shared/rate-limits";
import { RateLimitService } from "../rate-limits/RateLimitService";
import { evaluateQuotaForFailover, pickFailoverAccount } from "./account-failover";

function makeSnapshot(overrides: Partial<ProviderAccountsSnapshot["providers"]["codex"]> = {}): ProviderAccountsSnapshot {
  const empty = (provider: "claude" | "codex" | "antigravity" | "gemini" | "opencode" | "devin") => ({
    provider,
    activeAccountId: SYSTEM_ACCOUNT_ID,
    systemAuthenticated: false,
    accounts: [],
  });
  return {
    providers: {
      claude: empty("claude"),
      codex: {
        provider: "codex",
        activeAccountId: SYSTEM_ACCOUNT_ID,
        systemAuthenticated: true,
        accounts: [
          { id: "acct-a", provider: "codex", label: "Work A", createdAt: "2026-01-01T00:00:00Z", authenticated: true, profileDirName: "acct-a" },
          { id: "acct-b", provider: "codex", label: "Work B", createdAt: "2026-01-01T00:00:00Z", authenticated: true, profileDirName: "acct-b" },
          { id: "acct-unauth", provider: "codex", label: "Signed Out", createdAt: "2026-01-01T00:00:00Z", authenticated: false, profileDirName: "acct-unauth" },
        ],
        ...overrides,
      },
      antigravity: empty("antigravity"),
      gemini: empty("gemini"),
      opencode: empty("opencode"),
      devin: empty("devin"),
    },
    preferences: { ...defaultProviderAccountPreferences, autoFailoverOnUsageLimit: true },
    checkedAt: "2026-01-01T00:00:00Z",
  };
}

function quota(usedPercents: number[], status: ProviderQuotaSnapshot["status"] = "ok"): ProviderQuotaSnapshot {
  return {
    provider: "codex",
    status,
    updatedAt: "2026-01-01T00:00:00Z",
    windows: usedPercents.map((usedPercent, idx) => ({ id: `w${idx}`, label: `w${idx}`, detailLabel: `Window ${idx}`, usedPercent })),
  };
}

describe("account-failover", () => {
  it("picks the healthiest authenticated alternate account with lowest max window usage < 100%", async () => {
    const snapshot = makeSnapshot();
    const probeAccount = vi.fn(async (_provider, accountId: string) => {
      if (accountId === "acct-a") return quota([20, 85]);
      if (accountId === "acct-b") return quota([40, 45]);
      return undefined;
    });

    const chosen = await pickFailoverAccount({
      provider: "codex",
      currentAccountId: SYSTEM_ACCOUNT_ID,
      snapshot,
      probeAccount,
    });

    expect(chosen).toEqual({ accountId: "acct-b", label: "Work B", usedPercent: 45 });
    expect(probeAccount).toHaveBeenCalledTimes(2);
    expect(probeAccount).not.toHaveBeenCalledWith("codex", "acct-unauth");
  });

  it("excludes currentAccountId, already-tried accounts, and exhausted (>= 100%) or unauthorized accounts", async () => {
    const snapshot = makeSnapshot();
    const probeAccount = vi.fn(async (_provider, accountId: string) => {
      if (accountId === "acct-a") return quota([100]);
      if (accountId === "acct-b") return quota([], "unauthenticated");
      if (accountId === SYSTEM_ACCOUNT_ID) return quota([15]);
      return undefined;
    });

    const chosen = await pickFailoverAccount({
      provider: "codex",
      currentAccountId: "acct-a",
      triedAccountIds: new Set([SYSTEM_ACCOUNT_ID]),
      snapshot,
      probeAccount,
    });

    expect(chosen).toBeUndefined();
  });

  it("ranks verified <100% accounts ahead of unknown-quota authenticated accounts, and falls back to unknown when needed", async () => {
    const snapshot = makeSnapshot();
    const probeMixed = vi.fn(async (_provider, accountId: string) => {
      if (accountId === "acct-a") return undefined;
      if (accountId === "acct-b") return quota([72]);
      return undefined;
    });
    expect(await pickFailoverAccount({
      provider: "codex",
      currentAccountId: SYSTEM_ACCOUNT_ID,
      snapshot,
      probeAccount: probeMixed,
    })).toEqual({ accountId: "acct-b", label: "Work B", usedPercent: 72 });

    const probeUnknown = vi.fn(async (_provider, accountId: string) => {
      if (accountId === "acct-a") return quota([100]);
      return quota([], "error");
    });
    expect(await pickFailoverAccount({
      provider: "codex",
      currentAccountId: SYSTEM_ACCOUNT_ID,
      snapshot,
      probeAccount: probeUnknown,
    })).toEqual({ accountId: "acct-b", label: "Work B" });
  });

  it("evaluates quota edge cases cleanly", () => {
    expect(evaluateQuotaForFailover(undefined)).toEqual({ eligible: true, usedPercent: undefined });
    expect(evaluateQuotaForFailover(quota([100]))).toEqual({ eligible: false, usedPercent: 100 });
    expect(evaluateQuotaForFailover(quota([0, 33]))).toEqual({ eligible: true, usedPercent: 33 });
    expect(evaluateQuotaForFailover(quota([], "unavailable"))).toEqual({ eligible: false });
  });
});

describe("RateLimitService.probeAccount", () => {
  it("probes a specific account without mutating cached snapshots or notifying listeners", async () => {
    const fetch = vi.fn(async ({ accountId }: { signal: AbortSignal; accountId?: string }) => {
      return quota([accountId === "acct-b" ? 12 : 88]);
    });
    const service = new RateLimitService({
      providers: [{ id: "codex", fetch }],
      accountIdentity: async () => SYSTEM_ACCOUNT_ID,
    });
    const listener = vi.fn();
    service.subscribe(listener);

    await service.refresh({ provider: "codex", force: true }, "manual");
    listener.mockClear();

    const probed = await service.probeAccount("codex", "acct-b");
    expect(probed?.windows[0]?.usedPercent).toBe(12);
    expect(listener).not.toHaveBeenCalled();
    expect(service.getSnapshot().providers[0]?.windows[0]?.usedPercent).toBe(88);
  });
});
