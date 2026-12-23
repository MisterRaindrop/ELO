import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tls from "node:tls";
import { parseChromiumProxyDirective } from "../../shared/network/network-proxy";
import { getElectronProxyCredentialsForChallenge } from "../network/electron-proxy-credentials";
import { getAiHttpClient } from "../network/http-client";
import { awaitProxySessionApplication } from "../network/proxy-settings";

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

const SAFE_NETWORK_CODE_RE =
  /\b(ERR_[A-Z0-9_]+|E(?:CONNREFUSED|CONNRESET|TIMEDOUT|NOTFOUND|AI_AGAIN|HOSTUNREACH|NETUNREACH|PIPE|PROTO|ABORTED|PERM)|UNABLE_TO_VERIFY_LEAF_SIGNATURE|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|CERT_[A-Z0-9_]+)\b/u;

export interface RateLimitHttpRequestOptions {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  redirect?: RequestRedirect;
  credentials?: RequestCredentials;
}

/** Creates an AbortSignal bound to both an optional outer signal and a timeout. */
export function createTimedSignal(
  timeoutMs: number,
  outerSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onOuterAbort = (): void => {
    controller.abort(outerSignal?.reason ?? new Error("Aborted"));
  };
  if (outerSignal?.aborted) {
    onOuterAbort();
  } else if (outerSignal) {
    outerSignal.addEventListener("abort", onOuterAbort, { once: true });
  }
  const timer = setTimeout(() => {
    controller.abort(new Error("Request timed out"));
  }, timeoutMs);
  timer.unref?.();

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      outerSignal?.removeEventListener("abort", onOuterAbort);
    },
  };
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function shouldBypassProxy(hostname: string, targetPort: string, noProxy: string | undefined): boolean {
  if (!noProxy) return false;
  const host = stripIpv6Brackets(hostname).toLowerCase();
  for (const rawEntry of noProxy.split(",")) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;

    let entryHost: string;
    let entryPort: string | undefined;
    if (entry.startsWith("[")) {
      const match = /^\[([^\]]+)\](?::(\d+))?$/u.exec(entry);
      if (!match) continue;
      entryHost = match[1];
      entryPort = match[2];
    } else if (entry.includes(":") && entry.indexOf(":") !== entry.lastIndexOf(":")) {
      // Unbracketed IPv6 literal (e.g. `::1`).
      entryHost = entry;
    } else {
      const colon = entry.lastIndexOf(":");
      if (colon > 0 && /^\d+$/u.test(entry.slice(colon + 1))) {
        entryHost = entry.slice(0, colon);
        entryPort = entry.slice(colon + 1);
      } else {
        entryHost = entry;
      }
    }

    if (entryPort !== undefined && entryPort !== targetPort) continue;
    const normalized = entryHost.replace(/^\./u, "");
    if (!normalized) continue;
    if (host === normalized || host.endsWith(`.${normalized}`)) return true;
  }
  return false;
}

/** Resolves the configured HTTP(S)/SOCKS proxy URL for `targetUrl` from environment variables. */
export function resolveProxyForUrl(targetUrl: string, env: NodeJS.ProcessEnv): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return undefined;
  }
  const effectivePort = parsed.port || (parsed.protocol === "https:" ? "443" : parsed.protocol === "http:" ? "80" : "");
  const noProxy = env.no_proxy ?? env.NO_PROXY;
  if (shouldBypassProxy(parsed.hostname, effectivePort, noProxy)) return undefined;
  const candidate = parsed.protocol === "https:"
    ? (env.https_proxy ?? env.HTTPS_PROXY ?? env.all_proxy ?? env.ALL_PROXY)
    : (env.http_proxy ?? env.HTTP_PROXY ?? env.all_proxy ?? env.ALL_PROXY);
  const trimmed = candidate?.trim();
  if (!trimmed) return undefined;
  return /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed) ? trimmed : `http://${trimmed}`;
}

function proxyAuthHeader(proxy: URL): string | undefined {
  if (!proxy.username && !proxy.password) return undefined;
  const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
  return `Basic ${Buffer.from(credentials, "utf8").toString("base64")}`;
}

function escapeCurlConfigValue(value: string): string {
  return value.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"').replace(/[\r\n]/gu, "");
}

function buildProxyResponse(
  status: number,
  body: BodyInit | null,
  headers?: HeadersInit,
): Response {
  return new Response(NULL_BODY_STATUSES.has(status) ? null : body, {
    status,
    ...(headers ? { headers } : {}),
  });
}

async function loadExtraCaBundle(env: NodeJS.ProcessEnv): Promise<string[] | undefined> {
  const paths = [env.NODE_EXTRA_CA_CERTS?.trim(), env.SSL_CERT_FILE?.trim()].filter(
    (entry): entry is string => Boolean(entry),
  );
  if (paths.length === 0) return undefined;

  const extraPems: string[] = [];
  for (const certPath of new Set(paths)) {
    try {
      const pem = await readFile(certPath, "utf8");
      if (pem.trim()) extraPems.push(pem);
    } catch {
      // Ignore missing or unreadable cert files (matching Node's NODE_EXTRA_CA_CERTS behavior).
    }
  }
  if (extraPems.length === 0) return undefined;
  return [...tls.rootCertificates, ...extraPems];
}

function readIncomingMessage(
  incoming: http.IncomingMessage,
  finish: (err: unknown, res?: Response) => void,
): void {
  const chunks: Buffer[] = [];
  incoming.on("data", (chunk: Buffer | string) => {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  });
  incoming.on("end", () => {
    try {
      const body = Buffer.concat(chunks);
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(incoming.headers)) {
        if (Array.isArray(value)) {
          for (const item of value) responseHeaders.append(key, item);
        } else if (value !== undefined) {
          responseHeaders.set(key, value);
        }
      }
      const response = buildProxyResponse(incoming.statusCode ?? 502, body, responseHeaders);
      finish(undefined, response);
    } catch (err) {
      finish(err);
    }
  });
  incoming.on("error", (err) => finish(err));
}

function headersWithBody(
  headers: Record<string, string>,
  host: string,
  body?: string,
): Record<string, string> {
  if (body === undefined) {
    return { ...headers, Host: host };
  }
  return {
    ...headers,
    Host: host,
    "Content-Length": String(Buffer.byteLength(body, "utf8")),
  };
}

async function fetchDirectWithCa(
  targetUrl: string,
  method: "GET" | "POST",
  headers: Record<string, string>,
  body: string | undefined,
  signal: AbortSignal,
  ca: string[],
): Promise<Response> {
  const target = new URL(targetUrl);
  const port = target.port ? Number(target.port) : 443;

  return new Promise<Response>((resolveResponse, rejectResponse) => {
    let settled = false;
    const finish = (err: unknown, res?: Response): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (err) rejectResponse(err);
      else resolveResponse(res!);
    };

    let req: http.ClientRequest | undefined;
    const onAbort = (): void => {
      req?.destroy(new Error("Aborted"));
      finish(signal.reason ?? new Error("Aborted"));
    };
    if (signal.aborted) {
      finish(signal.reason ?? new Error("Aborted"));
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });

    req = https.request(
      {
        hostname: stripIpv6Brackets(target.hostname),
        port,
        method,
        path: `${target.pathname}${target.search}`,
        headers: headersWithBody(headers, target.host, body),
        ca,
      },
      (incoming) => readIncomingMessage(incoming, finish),
    );
    req.on("error", (err) => finish(err));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function fetchViaSocksProxy(
  targetUrl: string,
  method: "GET" | "POST",
  proxyUrl: string,
  headers: Record<string, string>,
  body: string | undefined,
  signal: AbortSignal,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  ca?: string[],
): Promise<Response> {
  const maxTimeSec = Math.max(1, Math.ceil(timeoutMs / 1000));
  let tempCaPath: string | undefined;
  if (ca && ca.length > 0) {
    tempCaPath = join(tmpdir(), `moshi-quota-ca-${randomUUID()}.pem`);
    await writeFile(tempCaPath, `${ca.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
  }
  const configLines = [
    `url = "${escapeCurlConfigValue(targetUrl)}"`,
    `proxy = "${escapeCurlConfigValue(proxyUrl)}"`,
    ...(method !== "GET" ? [`request = "${method}"`] : []),
    ...(body !== undefined ? [`data-raw = "${escapeCurlConfigValue(body)}"`] : []),
    ...(tempCaPath ? [`cacert = "${escapeCurlConfigValue(tempCaPath)}"`] : []),
    ...Object.entries(headers).map(
      ([key, value]) => `header = "${escapeCurlConfigValue(`${key}: ${value}`)}"`,
    ),
  ];

  return new Promise<Response>((resolveResponse, rejectResponse) => {
    let settled = false;
    const finish = (err: unknown, res?: Response): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (tempCaPath) void unlink(tempCaPath).catch(() => undefined);
      if (err) rejectResponse(err);
      else resolveResponse(res!);
    };

    const childEnv: NodeJS.ProcessEnv = { ...env };
    delete childEnv.no_proxy;
    delete childEnv.NO_PROXY;
    const child = spawn(
      "curl",
      [
        "--silent",
        "--show-error",
        "--noproxy",
        "",
        "--max-time",
        String(maxTimeSec),
        "--write-out",
        "\n%{http_code}\n%{content_type}",
        "-K",
        "-",
      ],
      { stdio: ["pipe", "pipe", "pipe"], env: childEnv },
    );
    child.stdin.on("error", () => undefined);

    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const clearKillTimer = (): void => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };
    const terminateChild = (): void => {
      if (!child.killed && child.exitCode === null) {
        child.kill("SIGTERM");
        if (!killTimer) {
          killTimer = setTimeout(() => {
            if (child.exitCode === null) {
              try {
                child.kill("SIGKILL");
              } catch {
                // Already exited.
              }
            }
          }, 1_000);
          killTimer.unref?.();
        }
      }
    };

    const onAbort = (): void => {
      terminateChild();
      finish(signal.reason ?? new Error("Aborted"));
    };
    if (signal.aborted) {
      terminateChild();
      finish(signal.reason ?? new Error("Aborted"));
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", (err) => {
      clearKillTimer();
      finish(err);
    });
    child.on("close", (code) => {
      clearKillTimer();
      if (code !== 0) {
        const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
        finish(new Error(stderrText || `SOCKS proxy request failed (curl exit ${code ?? "unknown"})`));
        return;
      }
      const raw = Buffer.concat(stdoutChunks).toString("utf8");
      const contentTypeNewline = raw.lastIndexOf("\n");
      const contentType = (contentTypeNewline >= 0 ? raw.slice(contentTypeNewline + 1) : "")
        .replace(/[\r\n]/gu, "")
        .trim();
      const withoutContentType = contentTypeNewline >= 0 ? raw.slice(0, contentTypeNewline) : raw;
      const statusNewline = withoutContentType.lastIndexOf("\n");
      const statusText = (
        statusNewline >= 0 ? withoutContentType.slice(statusNewline + 1) : withoutContentType
      ).trim();
      const responseBody = statusNewline >= 0 ? withoutContentType.slice(0, statusNewline) : "";
      const status = Number.parseInt(statusText, 10);
      if (!Number.isFinite(status) || status < 200 || status > 599) {
        finish(new Error("SOCKS proxy returned an invalid HTTP status"));
        return;
      }
      try {
        const responseHeaders = contentType ? { "Content-Type": contentType } : undefined;
        const response = buildProxyResponse(status, responseBody, responseHeaders);
        finish(undefined, response);
      } catch (err) {
        finish(err);
      }
    });
    child.stdin.end(`${configLines.join("\n")}\n`);
  });
}

async function fetchViaHttpProxy(
  targetUrl: string,
  method: "GET" | "POST",
  proxyUrl: string,
  headers: Record<string, string>,
  body: string | undefined,
  signal: AbortSignal,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  ca?: string[],
): Promise<Response> {
  const target = new URL(targetUrl);
  const proxy = new URL(proxyUrl);
  if (
    proxy.protocol === "socks5:" ||
    proxy.protocol === "socks5h:" ||
    proxy.protocol === "socks:" ||
    proxy.protocol === "socks4:"
  ) {
    // Chromium's `socks://` scheme denotes SOCKS4 (SOCKS4a for hostname resolution).
    const curlProxyUrl = proxy.protocol === "socks:" ? `socks4a://${proxyUrl.slice("socks://".length)}` : proxyUrl;
    return fetchViaSocksProxy(targetUrl, method, curlProxyUrl, headers, body, signal, timeoutMs, env, ca);
  }
  if (proxy.protocol !== "http:" && proxy.protocol !== "https:") {
    throw new Error(`不支持的代理协议 (${proxy.protocol})`);
  }
  const proxyAuth = proxyAuthHeader(proxy);
  const proxyHost = stripIpv6Brackets(proxy.hostname);
  const proxyPort = proxy.port ? Number(proxy.port) : proxy.protocol === "https:" ? 443 : 80;
  const proxyTransport = proxy.protocol === "https:" ? https : http;
  const proxyTlsOptions = proxy.protocol === "https:" && ca ? { ca } : {};

  return new Promise<Response>((resolveResponse, rejectResponse) => {
    let settled = false;
    const finish = (err: unknown, res?: Response): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (err) rejectResponse(err);
      else resolveResponse(res!);
    };

    let activeReq: http.ClientRequest | undefined;
    let activeTlsSocket: tls.TLSSocket | undefined;
    const onAbort = (): void => {
      activeReq?.destroy(new Error("Aborted"));
      activeTlsSocket?.destroy(new Error("Aborted"));
      finish(signal.reason ?? new Error("Aborted"));
    };
    if (signal.aborted) {
      finish(signal.reason ?? new Error("Aborted"));
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });

    const readIncoming = (incoming: http.IncomingMessage): void => readIncomingMessage(incoming, finish);

    if (target.protocol === "http:") {
      const reqHeaders: Record<string, string> = {
        ...headersWithBody(headers, target.host, body),
        ...(proxyAuth ? { "Proxy-Authorization": proxyAuth } : {}),
      };
      activeReq = proxyTransport.request({
        hostname: proxyHost,
        port: proxyPort,
        method,
        path: target.toString(),
        headers: reqHeaders,
        ...proxyTlsOptions,
      }, readIncoming);
      activeReq.on("error", (err) => finish(err));
      if (body !== undefined) activeReq.write(body);
      activeReq.end();
      return;
    }

    const targetHost = stripIpv6Brackets(target.hostname);
    const targetPort = target.port ? Number(target.port) : 443;
    const connectAuthority = `${target.hostname}:${targetPort}`;
    activeReq = proxyTransport.request({
      hostname: proxyHost,
      port: proxyPort,
      method: "CONNECT",
      path: connectAuthority,
      headers: {
        Host: connectAuthority,
        ...(proxyAuth ? { "Proxy-Authorization": proxyAuth } : {}),
      },
      ...proxyTlsOptions,
    });
    activeReq.on("connect", (connectRes, socket) => {
      if (settled || signal.aborted) {
        socket.destroy();
        return;
      }
      if ((connectRes.statusCode ?? 502) !== 200) {
        socket.destroy();
        finish(new Error(`Proxy CONNECT failed (HTTP ${connectRes.statusCode ?? 502})`));
        return;
      }
      const tlsSocket = tls.connect({
        socket,
        ...(!net.isIP(targetHost) ? { servername: targetHost } : {}),
        ...(ca ? { ca } : {}),
      });
      activeTlsSocket = tlsSocket;
      tlsSocket.on("error", (err) => finish(err));
      const httpsReq = https.request({
        hostname: targetHost,
        port: targetPort,
        method,
        path: `${target.pathname}${target.search}`,
        headers: headersWithBody(headers, target.host, body),
        createConnection: () => tlsSocket,
      }, readIncoming);
      activeReq = httpsReq;
      httpsReq.on("error", (err) => finish(err));
      if (body !== undefined) httpsReq.write(body);
      httpsReq.end();
    });
    activeReq.on("error", (err) => finish(err));
    activeReq.end();
  });
}

type ElectronModuleLike = {
  app?: { isReady?: () => boolean };
  net?: { fetch?: typeof fetch };
};

let electronModulePromise: Promise<ElectronModuleLike | null> | undefined;

async function getElectronNetFetch(): Promise<typeof fetch | undefined> {
  if (!process.versions.electron) return undefined;
  electronModulePromise ??= import("electron")
    .then((mod) => mod as unknown as ElectronModuleLike)
    .catch(() => null);
  const electron = await electronModulePromise;
  if (!electron?.app?.isReady?.()) return undefined;
  return typeof electron.net?.fetch === "function"
    ? electron.net.fetch.bind(electron.net)
    : undefined;
}

async function readResponseBodyWithSignal(
  rawResponse: Response,
  signal: AbortSignal,
): Promise<ArrayBuffer | null> {
  if (NULL_BODY_STATUSES.has(rawResponse.status)) {
    await rawResponse.body?.cancel().catch(() => undefined);
    return null;
  }
  const abortError = (): Error =>
    signal.reason instanceof Error ? signal.reason : new Error("Aborted");

  if (signal.aborted) {
    await rawResponse.body?.cancel().catch(() => undefined);
    throw abortError();
  }

  const reader = rawResponse.body?.getReader();
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = (): void => {
      if (reader) {
        void reader.cancel().catch(() => undefined);
      } else {
        void rawResponse.body?.cancel().catch(() => undefined);
      }
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

  const readPromise: Promise<ArrayBuffer> = reader
    ? (async () => {
        const chunks: Uint8Array[] = [];
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) chunks.push(value);
          }
          const totalLength = chunks.reduce((sum, c) => sum + c.byteLength, 0);
          const merged = new Uint8Array(totalLength);
          let offset = 0;
          for (const chunk of chunks) {
            merged.set(chunk, offset);
            offset += chunk.byteLength;
          }
          return merged.buffer;
        } finally {
          reader.releaseLock();
        }
      })()
    : rawResponse.arrayBuffer();

  // Prevent unhandled rejection if abortPromise wins the race before readPromise settles.
  readPromise.catch(() => undefined);

  try {
    return await Promise.race([readPromise, abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

/**
 * Electron-aware HTTP fetch helper for rate-limit providers:
 * 1. Uses injected `fetchFn` when supplied (for deterministic unit tests).
 * 2. Honors explicit proxy env vars (`HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` / `NO_PROXY`)
 *    and custom CA bundles (`NODE_EXTRA_CA_CERTS` / `SSL_CERT_FILE`).
 * 3. Uses Electron's `net.fetch` when running in Electron main process (and `app.isReady()`),
 *    so macOS system proxy (Clash, Surge, PAC, etc.) works out of the box.
 * 4. Gracefully falls back to global `fetch` in plain Node / Vitest environments.
 */
export async function rateLimitFetch(
  url: string,
  options: RateLimitHttpRequestOptions = {},
): Promise<Response> {
  const method = options.method ?? "GET";
  const headers = options.headers ?? {};
  const timeoutMs = options.timeoutMs ?? 10_000;
  const { signal, cleanup } = createTimedSignal(timeoutMs, options.signal);

  const init: RequestInit = {
    method,
    headers,
    ...(options.body !== undefined ? { body: options.body } : {}),
    ...(options.redirect ? { redirect: options.redirect } : {}),
    ...(options.credentials ? { credentials: options.credentials } : {}),
    signal,
  };

  try {
    let rawResponse: Response;
    if (options.fetchFn) {
      rawResponse = await options.fetchFn(url, init);
    } else {
      const resolvedEnv = options.env ?? process.env;
      const extraCa = await loadExtraCaBundle(resolvedEnv);
      const mainHttpClient = getAiHttpClient();
      const proxySession = mainHttpClient.proxySession();

      if (proxySession !== null && !extraCa) {
        rawResponse = await mainHttpClient.fetch(url, init);
      } else {
        let proxyUrl = resolveProxyForUrl(url, resolvedEnv);
        if (!proxyUrl && proxySession !== null) {
          const ready = await awaitProxySessionApplication(proxySession);
          if (!ready) {
            throw new Error("ERR_PROXY_CONNECTION_FAILED: proxy policy is not ready");
          }
          const directive = await proxySession.resolveProxy(url);
          proxyUrl = parseChromiumProxyDirective(directive);
          if (proxyUrl) {
            const parsedProxy = new URL(proxyUrl);
            const port = parsedProxy.port
              ? Number(parsedProxy.port)
              : parsedProxy.protocol === "https:"
                ? 443
                : parsedProxy.protocol === "http:"
                  ? 80
                  : 1080;
            const creds = getElectronProxyCredentialsForChallenge(proxySession, {
              isProxy: true,
              host: parsedProxy.hostname,
              port,
            });
            if (creds && (parsedProxy.protocol === "http:" || parsedProxy.protocol === "https:")) {
              parsedProxy.username = encodeURIComponent(creds.username);
              parsedProxy.password = encodeURIComponent(creds.password);
              proxyUrl = parsedProxy.toString();
            }
          }
        }

        if (proxyUrl) {
          rawResponse = await fetchViaHttpProxy(
            url,
            method,
            proxyUrl,
            headers,
            options.body,
            signal,
            timeoutMs,
            resolvedEnv,
            extraCa,
          );
        } else if (extraCa && new URL(url).protocol === "https:") {
          rawResponse = await fetchDirectWithCa(url, method, headers, options.body, signal, extraCa);
        } else {
          const electronFetch = await getElectronNetFetch();
          if (electronFetch) {
            rawResponse = await electronFetch(url, init);
          } else {
            rawResponse = await fetch(url, init);
          }
        }
      }
    }

    const bodyBytes = await readResponseBodyWithSignal(rawResponse, signal);
    return new Response(bodyBytes, {
      status: rawResponse.status,
      statusText: rawResponse.statusText,
      headers: rawResponse.headers,
    });
  } finally {
    cleanup();
  }
}

function extractSafeErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const record = error as { code?: unknown; message?: unknown; cause?: unknown };
  if (typeof record.code === "string" && /^[A-Z0-9_]{3,40}$/u.test(record.code)) {
    return record.code;
  }
  if (record.cause && typeof record.cause === "object") {
    const nested = extractSafeErrorCode(record.cause);
    if (nested) return nested;
  }
  if (typeof record.message === "string") {
    const match = SAFE_NETWORK_CODE_RE.exec(record.message);
    if (match) return match[1];
  }
  return undefined;
}

/**
 * Produces a concise, secret-free, actionable Chinese error description for failed HTTP requests.
 */
export function describeNetworkError(error: unknown, fallback = "网络请求失败"): string {
  if (error instanceof Error) {
    if (error.message.startsWith("不支持的代理协议")) {
      return error.message;
    }
    const lower = error.message.toLowerCase();
    if (error.name === "TimeoutError" || lower.includes("timed out") || lower.includes("timeout")) {
      return "请求超时";
    }
    if (error.name === "AbortError" || lower.includes("abort")) {
      return "请求已取消";
    }
    const proxyConnect = /Proxy CONNECT failed \(HTTP (\d+)\)/u.exec(error.message);
    if (proxyConnect) {
      return `代理连接失败 (HTTP ${proxyConnect[1]})`;
    }
    if (/ERR_PROXY|ERR_TUNNEL_CONNECTION_FAILED|ERR_SOCKS/iu.test(error.message)) {
      return "代理连接失败，请检查网络代理设置";
    }
  }
  const code = extractSafeErrorCode(error);
  return code ? `${fallback} (${code})` : fallback;
}

/** Extracts a short, sanitized API error message from a JSON error response body, if present. */
export async function extractHttpErrorDetail(response: Response): Promise<string | undefined> {
  try {
    const text = await response.text();
    if (!text || text.length > 4_000) return undefined;
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    const errObj = record.error && typeof record.error === "object" && !Array.isArray(record.error)
      ? (record.error as Record<string, unknown>)
      : undefined;
    const rawMsg =
      (typeof errObj?.message === "string" ? errObj.message : undefined) ??
      (typeof record.message === "string" ? record.message : undefined);
    if (!rawMsg) return undefined;
    const cleaned = rawMsg
      .replace(/[\r\n\t]+/gu, " ")
      .replace(/\s+/gu, " ")
      .replace(/[\w-]{32,}/gu, "[redacted]")
      .trim();
    if (!cleaned) return undefined;
    return cleaned.length > 120 ? `${cleaned.slice(0, 119).trimEnd()}…` : cleaned;
  } catch {
    return undefined;
  }
}
