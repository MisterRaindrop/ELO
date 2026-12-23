import type { TerminalAgentId } from "../../shared/agent-catalog";
import type { ProviderQuotaSnapshot } from "../../shared/rate-limits";

export interface RateLimitFetchOptions {
  signal?: AbortSignal;
  accountId?: string;
}

/**
 * Pluggable backend provider capable of fetching read-only rate-limit / quota snapshots
 * for a single terminal agent.
 */
export interface RateLimitProvider {
  readonly id: TerminalAgentId;
  fetch(options?: RateLimitFetchOptions): Promise<ProviderQuotaSnapshot>;
}
