// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import type { Session } from "electron";

/**
 * Desktop uses Chromium session/proxy state and OS root certificates; headless/test
 * environments fall back to Node `globalThis.fetch`.
 */
export interface MainHttpClient {
  fetch(url: string, init?: RequestInit): Promise<Response>;
  proxySession(): Session | null;
}

const nodeHttpClient: MainHttpClient = {
  fetch: (url, init) => globalThis.fetch(url, init),
  proxySession: () => null,
};

let current: MainHttpClient = nodeHttpClient;
let currentAi: MainHttpClient | null = null;

export function setMainHttpClient(client: MainHttpClient | null): void {
  current = client ?? nodeHttpClient;
}

export function getMainHttpClient(): MainHttpClient {
  return current;
}

/** Dedicated HTTP client for AI APIs (quotas, model catalogs, LLM completions); falls back to main client. */
export function setAiHttpClient(client: MainHttpClient | null): void {
  currentAi = client;
}

export function getAiHttpClient(): MainHttpClient {
  return currentAi ?? current;
}

/** `typeof fetch`-compatible adapter over `getMainHttpClient()` (App proxy). */
export const fetchWithMainHttpClient: typeof fetch = (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  return current.fetch(url, init);
};

/** `typeof fetch`-compatible adapter over `getAiHttpClient()` (AI proxy). */
export const fetchWithAiHttpClient: typeof fetch = (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  return getAiHttpClient().fetch(url, init);
};
