import type { PluginModelProvider } from "./plugin-model-settings";

export interface PluginModelCatalogRequest {
  provider: PluginModelProvider;
  customBaseUrl?: string;
  /** Only page opening and an explicit Refresh may request network discovery. */
  refresh: boolean;
}

export type PluginModelCatalogFailureReason =
  | "unauthorized"
  | "forbidden"
  | "not-found"
  | "rate-limited"
  | "server-error"
  | "timeout"
  | "network-error"
  | "bad-response";

export interface PluginModelCatalog {
  models: Array<{ id: string; label: string }>;
  status: "fetched" | "cached" | "built-in-fallback" | "unavailable";
  fetchedAt: string | null;
  /** Fixed codes only: never provider response bodies, credentials, or fetch errors. */
  problem?: "missing-key" | "keychain-error" | "invalid-endpoint" | "request-failed";
  /** Safe fixed sub-reason when `problem === "request-failed"`. */
  reason?: PluginModelCatalogFailureReason;
  /** HTTP status code when the provider returned a non-2xx response (e.g. 401, 403, 404, 429). */
  httpStatus?: number;
}
