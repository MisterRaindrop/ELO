// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { net, session, type Session } from "electron";
import { hasElectronProxyCredentialsForSession } from "./electron-proxy-credentials";
import { fetchWithProxyLogin } from "./electron-proxy-login-fetch";
import type { MainHttpClient } from "./http-client";
import { getProxySessionApplicationReadiness } from "./proxy-settings";

function isHttpUrl(url: string): boolean {
  try {
    return ["http:", "https:"].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

function waitForPromiseWithSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

async function hasConfiguredProxyCredentials(
  proxySession: Session,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const readiness = getProxySessionApplicationReadiness(proxySession);
  if (readiness !== true && !(await waitForPromiseWithSignal(Promise.resolve(readiness), signal))) {
    return false;
  }
  return hasElectronProxyCredentialsForSession(proxySession);
}

export const AI_PROXY_SESSION_PARTITION = "moshi-ai-proxy";

/** Dedicated in-memory Electron session for AI traffic so its proxy never collides with App proxy. */
export function getAiProxySession(): Session {
  return session.fromPartition(AI_PROXY_SESSION_PARTITION, { cache: false });
}

function createElectronHttpClient(getSession: () => Session, isDefaultSession: boolean): MainHttpClient {
  return {
    async fetch(url: string, init?: RequestInit): Promise<Response> {
      const proxySession = getSession();
      if (
        isHttpUrl(url) &&
        (await hasConfiguredProxyCredentials(proxySession, init?.signal ?? undefined))
      ) {
        return fetchWithProxyLogin(new Request(url, init), proxySession);
      }
      // Not-ready falls through too: the session request guard holds or cancels it.
      if (isDefaultSession) {
        return net.fetch(url, init);
      }
      return proxySession.fetch(url, init);
    },
    proxySession: getSession,
  };
}

/** Chromium honors session/proxy state; read defaultSession per call because it throws before app readiness. */
export const electronHttpClient: MainHttpClient = createElectronHttpClient(() => session.defaultSession, true);

/** Dedicated Chromium session client for AI APIs, rate-limit quotas, and plugin models. */
export const electronAiHttpClient: MainHttpClient = createElectronHttpClient(getAiProxySession, false);
