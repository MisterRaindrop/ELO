// Cross-account auto-failover selection when a local structured chat hits a usage limit.
// Picks the healthiest alternate authenticated account (lowest max window usage < 100%,
// excluding the current account and any already-tried accounts for this cut).
import {
  SYSTEM_ACCOUNT_ID,
  type AccountProviderId,
  type ProviderAccountsSnapshot,
} from "../../shared/provider-accounts";
import type { ProviderQuotaSnapshot } from "../../shared/rate-limits";

export interface FailoverCandidate {
  accountId: string;
  label: string;
}

export interface FailoverSelection extends FailoverCandidate {
  /** Highest usage percentage across all reported quota windows (undefined when probe had no window data). */
  usedPercent?: number;
}

export interface PickFailoverAccountInput {
  provider: AccountProviderId;
  currentAccountId: string;
  triedAccountIds?: ReadonlySet<string>;
  snapshot: ProviderAccountsSnapshot;
  probeAccount?: (
    provider: AccountProviderId,
    accountId: string,
  ) => Promise<ProviderQuotaSnapshot | undefined>;
}

/**
 * Evaluates a probed quota snapshot for failover eligibility.
 * - Returns `{ eligible: false }` if unauthorized or any window is exhausted (>= 100% used).
 * - Returns `{ eligible: true, usedPercent }` with the worst (maximum) window utilization when available.
 * - Returns `{ eligible: true, usedPercent: undefined }` when quota telemetry is unavailable/errored
 *   for an otherwise authenticated account (ranked behind accounts with verified < 100% usage).
 */
export function evaluateQuotaForFailover(
  quota: ProviderQuotaSnapshot | undefined,
): { eligible: boolean; usedPercent?: number } {
  if (!quota) return { eligible: true, usedPercent: undefined };
  if (quota.status === "unauthenticated" || quota.status === "unavailable") {
    return { eligible: false };
  }
  const finitePercents = quota.windows
    .map((window) => window.usedPercent)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  if (finitePercents.length === 0) {
    // Error or ok with no reported windows: treat as unknown usage rather than hard-exhausted.
    return { eligible: true, usedPercent: undefined };
  }
  const maxUsed = Math.max(...finitePercents);
  if (maxUsed >= 100) {
    return { eligible: false, usedPercent: maxUsed };
  }
  return { eligible: true, usedPercent: Math.max(0, maxUsed) };
}

/**
 * Collects alternate authenticated accounts for `provider`, excluding `currentAccountId`
 * and `triedAccountIds`.
 */
export function listFailoverCandidates(
  snapshot: ProviderAccountsSnapshot,
  provider: AccountProviderId,
  currentAccountId: string,
  triedAccountIds?: ReadonlySet<string>,
): FailoverCandidate[] {
  const state = snapshot.providers[provider];
  if (!state) return [];
  const excluded = new Set<string>([currentAccountId, ...(triedAccountIds ?? [])]);
  const candidates: FailoverCandidate[] = [];
  if (state.systemAuthenticated && !excluded.has(SYSTEM_ACCOUNT_ID)) {
    candidates.push({ accountId: SYSTEM_ACCOUNT_ID, label: "System" });
  }
  for (const account of state.accounts) {
    if (!account.authenticated || excluded.has(account.id)) continue;
    candidates.push({ accountId: account.id, label: account.label });
  }
  return candidates;
}

/**
 * Selects the healthiest alternate authenticated account for `provider`:
 * 1. Filters to authenticated accounts not in `{ currentAccountId, ...triedAccountIds }`.
 * 2. Probes each candidate concurrently using `probeAccount` (non-mutating).
 * 3. Rejects any candidate at >= 100% usage or unauthorized.
 * 4. Prefers candidates with verified quota data sorted by lowest max `usedPercent` ascending,
 *    falling back to authenticated candidates with unknown quota data if none reported windows.
 */
export async function pickFailoverAccount(
  input: PickFailoverAccountInput,
): Promise<FailoverSelection | undefined> {
  const candidates = listFailoverCandidates(
    input.snapshot,
    input.provider,
    input.currentAccountId,
    input.triedAccountIds,
  );
  if (candidates.length === 0) return undefined;

  const evaluated = await Promise.all(
    candidates.map(async (candidate, order) => {
      const quota = input.probeAccount
        ? await input.probeAccount(input.provider, candidate.accountId).catch(() => undefined)
        : undefined;
      const verdict = evaluateQuotaForFailover(quota);
      return { candidate, order, ...verdict };
    }),
  );

  const eligible = evaluated.filter((entry) => entry.eligible);
  if (eligible.length === 0) return undefined;

  eligible.sort((left, right) => {
    const leftKnown = left.usedPercent !== undefined;
    const rightKnown = right.usedPercent !== undefined;
    if (leftKnown && rightKnown) {
      if (left.usedPercent !== right.usedPercent) return left.usedPercent! - right.usedPercent!;
      return left.order - right.order;
    }
    if (leftKnown) return -1;
    if (rightKnown) return 1;
    return left.order - right.order;
  });

  const best = eligible[0]!;
  return {
    accountId: best.candidate.accountId,
    label: best.candidate.label,
    ...(best.usedPercent !== undefined ? { usedPercent: best.usedPercent } : {}),
  };
}
