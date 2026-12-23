import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTimedSignal, describeNetworkError, extractHttpErrorDetail, rateLimitFetch, resolveProxyForUrl } from "./http-fetch";

const mocks = vi.hoisted(() => ({
  http: vi.fn(), https: vi.fn(), tls: vi.fn(), spawn: vi.fn(),
  fetch: vi.fn<typeof fetch>(), proxySession: vi.fn(), ready: vi.fn(), credentials: vi.fn(),
  electronReady: vi.fn(), electronFetch: vi.fn<typeof fetch>(),
}));
vi.mock("node:http", () => ({ request: mocks.http }));
vi.mock("node:https", () => ({ request: mocks.https }));
vi.mock("node:tls", () => ({ connect: mocks.tls, rootCertificates: ["system CA"] }));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
vi.mock("../network/http-client", () => ({ getAiHttpClient: () => ({ fetch: mocks.fetch, proxySession: mocks.proxySession }) }));
vi.mock("../network/electron-proxy-credentials", () => ({ getElectronProxyCredentialsForChallenge: mocks.credentials }));
vi.mock("../network/proxy-settings", () => ({ awaitProxySessionApplication: mocks.ready }));
vi.mock("electron", () => ({ app: { isReady: mocks.electronReady }, net: { fetch: mocks.electronFetch } }));

class Request extends EventEmitter {
  write = vi.fn<(body: string) => void>();
  end = vi.fn();
  destroy = vi.fn();
}

class CurlProcess extends EventEmitter {
  stdin = Object.assign(new EventEmitter(), { end: vi.fn<(config: string) => void>() });
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  exitCode: number | null = null;
  killed = false;
  kill = vi.fn((signal: string) => { if (signal === "SIGTERM") this.killed = true; });

  exit(code: number | null): void {
    this.exitCode = code;
    this.emit("close", code);
  }
}

let request: Request;
let secureRequest: Request;
let connected: Request;
let secured: Request;

beforeEach(() => {
  vi.resetAllMocks();
  request = new Request();
  secureRequest = new Request();
  connected = new Request();
  secured = new Request();
  mocks.http.mockReturnValue(request);
  mocks.https.mockReturnValue(secureRequest);
  mocks.tls.mockReturnValue(secured);
  mocks.proxySession.mockReturnValue(null);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected global fetch")));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function receive(
  transport: typeof mocks.http,
  { statusCode, headers = {}, chunks = [] }: {
    statusCode?: number; headers?: Record<string, string | string[] | undefined>; chunks?: Array<string | Buffer>;
  },
  callIndex = 0,
) {
  const incoming = Object.assign(new EventEmitter(), { statusCode, headers });
  const listener = transport.mock.calls[callIndex]?.[1] as (stream: EventEmitter) => void;
  listener(incoming);
  for (const chunk of chunks) incoming.emit("data", chunk);
  incoming.emit("end");
}

async function withCa(test: (env: NodeJS.ProcessEnv) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "moshi-http-"));
  const path = join(dir, "ca.pem");
  try {
    await writeFile(path, "local test CA\n");
    await test({ NODE_EXTRA_CA_CERTS: path, SSL_CERT_FILE: path });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("rate-limit HTTP transport", () => {
  it("uses the injected fetch before consulting proxy policy and assembles a multi-chunk response", async () => {
    const original = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Uint8Array.from([0x61, 0xe4]));
        controller.enqueue(Uint8Array.from([0xbd, 0xa0]));
        controller.close();
      },
    }), { status: 202, statusText: "Accepted", headers: { "X-Test": "quota" } });
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(original);
    const response = await rateLimitFetch("https://quota.test", {
      method: "POST", headers: { Accept: "application/json" }, body: "{}", credentials: "omit",
      redirect: "manual", env: { HTTPS_PROXY: "http://proxy.test" }, fetchFn,
    });
    expect(fetchFn).toHaveBeenCalledExactlyOnceWith("https://quota.test", {
      method: "POST", headers: { Accept: "application/json" }, body: "{}", credentials: "omit",
      redirect: "manual", signal: expect.any(AbortSignal),
    });
    expect(mocks.proxySession).not.toHaveBeenCalled();
    expect(response.status).toBe(202);
    expect(response.statusText).toBe("Accepted");
    expect(response.headers.get("x-test")).toBe("quota");
    expect(await response.text()).toBe("a你");
    expect(original.body?.locked).toBe(false);
  });

  it("uses the active Electron main HTTP client when no readable custom CA is available", async () => {
    mocks.proxySession.mockReturnValue({ resolveProxy: vi.fn() });
    mocks.fetch.mockResolvedValue(new Response(null, { status: 204 }));
    const missing = join(tmpdir(), "moshi-absent-CA-fixture", "cert.pem");
    const response = await rateLimitFetch("https://quota.test", { env: { NODE_EXTRA_CA_CERTS: missing } });
    expect(response.body).toBeNull();
    expect(response.status).toBe(204);
    expect(mocks.fetch).toHaveBeenCalledExactlyOnceWith("https://quota.test", expect.objectContaining({ method: "GET" }));
    expect(mocks.ready).not.toHaveBeenCalled();
  });

  it("uses Electron net.fetch only when Electron is ready and otherwise uses global fetch", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process.versions, "electron");
    Object.defineProperty(process.versions, "electron", { value: "fixture", configurable: true });
    try {
      vi.mocked(fetch).mockResolvedValue(Response.json({ source: "node" }));
      mocks.electronReady.mockReturnValueOnce(false).mockReturnValueOnce(true);
      mocks.electronFetch.mockResolvedValue(Response.json({ source: "electron" }));
      expect(await (await rateLimitFetch("https://quota.test", { env: {} })).json()).toEqual({ source: "node" });
      expect(await (await rateLimitFetch("https://quota.test", { env: {} })).json()).toEqual({ source: "electron" });
      expect(fetch).toHaveBeenCalledOnce();
      expect(mocks.electronFetch).toHaveBeenCalledExactlyOnceWith("https://quota.test", expect.objectContaining({ method: "GET" }));
    } finally {
      if (descriptor) Object.defineProperty(process.versions, "electron", descriptor);
      else Reflect.deleteProperty(process.versions, "electron");
    }
  });

  it("posts a UTF-8 body through an authenticated HTTP proxy in absolute form", async () => {
    const pending = rateLimitFetch("http://quota.test:8080/v1?q=1", {
      env: { HTTP_PROXY: "http://user%40lab:p%3Ass@[::1]" },
      method: "POST", body: "用量", headers: { "X-Request": "quota" },
    });
    await vi.waitFor(() => expect(request.end).toHaveBeenCalledOnce());
    expect(mocks.http.mock.calls[0]?.[0]).toEqual({
      hostname: "::1", port: 80, method: "POST", path: "http://quota.test:8080/v1?q=1",
      headers: {
        "X-Request": "quota", Host: "quota.test:8080", "Content-Length": "6",
        "Proxy-Authorization": `Basic ${Buffer.from("user@lab:p:ss").toString("base64")}`,
      },
    });
    expect(request.write).toHaveBeenCalledExactlyOnceWith("用量");
    receive(mocks.http, {
      headers: { "Content-Type": "application/json", "Set-Cookie": ["a=1", "b=2"], "X-Unset": undefined },
      chunks: ['{"quota":', Buffer.from("7}")],
    });
    const response = await pending;
    expect(response.status).toBe(502);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
    expect(response.headers.has("x-unset")).toBe(false);
    expect(await response.json()).toEqual({ quota: 7 });
  });

  it("tunnels HTTPS through the Electron-selected HTTPS proxy with CA and matched proxy credentials", async () => {
    await withCa(async (env) => {
      const session = { resolveProxy: vi.fn().mockResolvedValue("HTTPS proxy.test; DIRECT") };
      mocks.proxySession.mockReturnValue(session);
      mocks.ready.mockResolvedValue(true);
      mocks.credentials.mockReturnValue({ username: "proxy@fixture", password: "a%#b" });
      const proxyRequest = new Request();
      mocks.https.mockReturnValueOnce(proxyRequest);

      const pending = rateLimitFetch("https://quota.test:8443/v1?scope=weekly", {
        env, method: "POST", body: "🧪", headers: { Authorization: "Bearer fixture-token" },
      });
      await vi.waitFor(() => expect(proxyRequest.end).toHaveBeenCalledOnce());
      expect(mocks.ready).toHaveBeenCalledExactlyOnceWith(session);
      expect(session.resolveProxy).toHaveBeenCalledExactlyOnceWith("https://quota.test:8443/v1?scope=weekly");
      expect(mocks.credentials).toHaveBeenCalledExactlyOnceWith(session, { isProxy: true, host: "proxy.test", port: 443 });
      const ca = ["system CA", "local test CA\n"];
      expect(mocks.https.mock.calls[0]?.[0]).toEqual({
        hostname: "proxy.test", port: 443, method: "CONNECT", path: "quota.test:8443",
        headers: {
          Host: "quota.test:8443",
          "Proxy-Authorization": `Basic ${Buffer.from("proxy@fixture:a%#b").toString("base64")}`,
        },
        ca,
      });
      proxyRequest.emit("connect", { statusCode: 200 }, connected);
      expect(mocks.tls).toHaveBeenCalledExactlyOnceWith({ socket: connected, servername: "quota.test", ca });
      expect(mocks.https.mock.calls[1]?.[0]).toEqual({
        hostname: "quota.test", port: 8443, method: "POST", path: "/v1?scope=weekly",
        headers: { Host: "quota.test:8443", Authorization: "Bearer fixture-token", "Content-Length": "4" },
        createConnection: expect.any(Function),
      });
      expect(mocks.https.mock.calls[1]?.[0].createConnection()).toBe(secured);
      expect(secureRequest.write).toHaveBeenCalledExactlyOnceWith("🧪");
      expect(secureRequest.end).toHaveBeenCalledOnce();
      receive(mocks.https, { statusCode: 200, chunks: ["{}"] }, 1);
      expect(await (await pending).json()).toEqual({});
      expect(mocks.fetch).not.toHaveBeenCalled();
    });
  });

  it("fails closed when the Electron proxy application is unavailable", async () => {
    await withCa(async (env) => {
      const session = { resolveProxy: vi.fn() };
      mocks.proxySession.mockReturnValue(session);
      mocks.ready.mockResolvedValue(false);
      await expect(rateLimitFetch("https://quota.test", { env })).rejects.toThrow("ERR_PROXY_CONNECTION_FAILED");
      expect(session.resolveProxy).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  it("uses direct TLS with both distinct CA files and stops a request on abort", async () => {
    await withCa(async (env) => {
      const extra = join(env.NODE_EXTRA_CA_CERTS!, "..", "extra.pem");
      await writeFile(extra, "second test CA");
      const controller = new AbortController();
      const pending = rateLimitFetch("https://[2001:db8::1]/usage", {
        env: { ...env, SSL_CERT_FILE: extra }, method: "POST", body: "{}", signal: controller.signal,
      });
      const reason = new Error("user canceled");
      const rejected = expect(pending).rejects.toBe(reason);
      await vi.waitFor(() => expect(secureRequest.end).toHaveBeenCalledOnce());
      expect(mocks.https.mock.calls[0]?.[0]).toEqual({
        hostname: "2001:db8::1", port: 443, method: "POST", path: "/usage",
        headers: { Host: "[2001:db8::1]", "Content-Length": "2" },
        ca: ["system CA", "local test CA\n", "second test CA"],
      });
      expect(secureRequest.write).toHaveBeenCalledExactlyOnceWith("{}");
      controller.abort(reason);
      await rejected;
      expect(secureRequest.destroy).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "Aborted" }));
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  it.each([undefined, 407])("destroys a denied CONNECT tunnel and reports HTTP %s", async (statusCode) => {
    const result = rateLimitFetch("https://quota.test", { env: { HTTPS_PROXY: "http://proxy.test" } });
    const rejected = expect(result).rejects.toThrow(`Proxy CONNECT failed (HTTP ${statusCode ?? 502})`);
    await vi.waitFor(() => expect(request.end).toHaveBeenCalledOnce());
    request.emit("connect", { statusCode }, connected);
    await rejected;
    expect(connected.destroy).toHaveBeenCalledOnce();
    expect(mocks.tls).not.toHaveBeenCalled();
  });

  it("destroys a late CONNECT socket on abort and performs no TLS handshake", async () => {
    const controller = new AbortController();
    const pending = rateLimitFetch("https://quota.test", { env: { HTTPS_PROXY: "http://proxy.test" }, signal: controller.signal });
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(request.end).toHaveBeenCalledOnce());
    controller.abort();
    request.emit("connect", { statusCode: 200 }, connected);
    await rejected;
    expect(connected.destroy).toHaveBeenCalledOnce();
    expect(request.destroy).toHaveBeenCalledOnce();
    expect(mocks.tls).not.toHaveBeenCalled();
  });

  it("propagates a TLS failure without SNI for a literal upstream address", async () => {
    const pending = rateLimitFetch("https://[2001:db8::1]/quota", { env: { HTTPS_PROXY: "http://proxy.test" } });
    const failure = new Error("CERT_HAS_EXPIRED");
    const rejected = expect(pending).rejects.toBe(failure);
    await vi.waitFor(() => expect(request.end).toHaveBeenCalledOnce());
    expect(mocks.http.mock.calls[0]?.[0]).toMatchObject({ path: "[2001:db8::1]:443" });
    request.emit("connect", { statusCode: 200 }, connected);
    expect(mocks.tls).toHaveBeenCalledExactlyOnceWith({ socket: connected });
    secured.emit("error", failure);
    await rejected;
  });
});

describe("SOCKS curl transport", () => {
  const url = "https://quota.test/v1";
  const env = { ALL_PROXY: "socks://user:fixture@proxy.test:1080", NO_PROXY: "other.test" };

  it("passes credentials and escaped request data via stdin, parses curl trailers, and removes a bundled CA", async () => {
    await withCa(async (caEnv) => {
      const child = new CurlProcess();
      mocks.spawn.mockReturnValue(child);
      const pending = rateLimitFetch(url, {
        env: { ...env, ...caEnv }, method: "POST", timeoutMs: 2200,
        body: 'line"\\\nnext', headers: { "X-Quote": 'a"\\\r\nb' },
      });
      await vi.waitFor(() => expect(child.stdin.end).toHaveBeenCalledOnce());
      expect(mocks.spawn).toHaveBeenCalledExactlyOnceWith("curl", [
        "--silent", "--show-error", "--noproxy", "", "--max-time", "3",
        "--write-out", "\n%{http_code}\n%{content_type}", "-K", "-",
      ], { stdio: ["pipe", "pipe", "pipe"], env: { ALL_PROXY: env.ALL_PROXY, ...caEnv } });
      const config = child.stdin.end.mock.calls[0]![0];
      const caPath = /^cacert = "(.+)"$/mu.exec(config)?.[1];
      if (!caPath) throw new Error("Missing curl CA bundle");
      try {
        expect(config).toContain('proxy = "socks4a://user:fixture@proxy.test:1080"\n');
        expect(config).toContain('request = "POST"\n');
        expect(config).toContain(String.raw`data-raw = "line\"\\next"`);
        expect(config).toContain(String.raw`header = "X-Quote: a\"\\b"`);
        expect(await readFile(caPath, "utf8")).toBe("system CA\nlocal test CA\n\n");
        child.stdout.emit("data", Buffer.from('{\n "quota": 8\n}'));
        child.stdout.emit("data", Buffer.from("\n201\n application/json\r"));
        child.exit(0);
        const response = await pending;
        expect(response.status).toBe(201);
        expect(response.headers.get("content-type")).toBe("application/json");
        expect(await response.json()).toEqual({ quota: 8 });
        await vi.waitFor(async () => { await expect(readFile(caPath)).rejects.toMatchObject({ code: "ENOENT" }); });
      } finally {
        await rm(caPath, { force: true });
      }
    });
  });

  it.each([
    [0, "payload\n000\ntext/plain", "", "SOCKS proxy returned an invalid HTTP status"],
    [0, "payload only", "", "SOCKS proxy returned an invalid HTTP status"],
    [7, "", "  curl: ECONNREFUSED  ", "curl: ECONNREFUSED"],
    [null, "", "", "SOCKS proxy request failed (curl exit unknown)"],
  ])("handles invalid curl trailers or a failed exit (%s, %s)", async (code, stdout, stderr, error) => {
    const child = new CurlProcess();
    mocks.spawn.mockReturnValue(child);
    const pending = rateLimitFetch(url, { env });
    const rejected = expect(pending).rejects.toThrow(error);
    await vi.waitFor(() => expect(child.stdin.end).toHaveBeenCalledOnce());
    child.stdout.emit("data", Buffer.from(stdout));
    child.stderr.emit("data", Buffer.from(stderr));
    child.exit(code);
    await rejected;
  });

  it("terminates a stuck curl child when the request times out", async () => {
    vi.useFakeTimers();
    const child = new CurlProcess();
    mocks.spawn.mockReturnValue(child);
    const result = rateLimitFetch(url, { env, timeoutMs: 50 });
    const rejected = expect(result).rejects.toThrow("Request timed out");
    await vi.advanceTimersByTimeAsync(50);
    await rejected;
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    await vi.advanceTimersByTimeAsync(1000);
    expect(child.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
  });

  it("propagates a curl launch failure without falling back to direct traffic", async () => {
    const child = new CurlProcess();
    mocks.spawn.mockReturnValue(child);
    const result = rateLimitFetch(url, { env });
    const rejected = expect(result).rejects.toThrow("spawn curl ENOENT");
    await vi.waitFor(() => expect(child.stdin.end).toHaveBeenCalledOnce());
    child.emit("error", new Error("spawn curl ENOENT"));
    await rejected;
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("rate-limit HTTP boundaries", () => {
  it("matches IPv6 and suffix bypass rules with port restrictions and ignores malformed entries", () => {
    const env = { https_proxy: " proxy.test:8080 ", HTTPS_PROXY: "http://ignored.test",
      no_proxy: ", [invalid, ., .example.test:8443, [2001:db8::1]:443, ::1" };
    expect(resolveProxyForUrl("invalid URL", env)).toBeUndefined();
    expect(resolveProxyForUrl("https://api.example.test:8443", env)).toBeUndefined();
    expect(resolveProxyForUrl("https://api.example.test:443", env)).toBe("http://proxy.test:8080");
    expect(resolveProxyForUrl("https://near-example.test:8443", env)).toBe("http://proxy.test:8080");
    expect(resolveProxyForUrl("https://[2001:db8::1]", env)).toBeUndefined();
    expect(resolveProxyForUrl("https://[2001:db8::1]:8443", env)).toBe("http://proxy.test:8080");
    expect(resolveProxyForUrl("https://[::1]", env)).toBeUndefined();
    expect(resolveProxyForUrl("https://any.test", { ...env, no_proxy: "*" })).toBeUndefined();
  });

  it("cancels a streaming body on timeout and releases its reader", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }));
    const result = rateLimitFetch("https://quota.test", {
      fetchFn: vi.fn<typeof fetch>().mockResolvedValue(response), timeoutMs: 25,
    });
    const rejected = expect(result).rejects.toThrow("Request timed out");
    await vi.advanceTimersByTimeAsync(25);
    await rejected;
    expect(cancel).toHaveBeenCalledOnce();
    expect(response.body?.locked).toBe(false);
  });

  it("preserves an already-aborted signal and disposes the fetch response", async () => {
    const abort = new Error("fixture cancellation");
    const signal = AbortSignal.abort(abort);
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }));
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(response);
    await expect(rateLimitFetch("https://quota.test", { signal, fetchFn })).rejects.toBe(abort);
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetchFn.mock.calls[0]?.[1]?.signal?.reason).toBe(abort);
  });

  it("removes the outer abort listener and timeout on cleanup", async () => {
    vi.useFakeTimers();
    const outer = new AbortController();
    const timed = createTimedSignal(20, outer.signal);
    timed.cleanup();
    outer.abort();
    await vi.advanceTimersByTimeAsync(20);
    expect(timed.signal.aborted).toBe(false);
  });

  it("cancels a body attached to a bodyless proxy response status", async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }));
    Object.defineProperty(response, "status", { value: 304 });
    const fetched = await rateLimitFetch("https://quota.test", { fetchFn: vi.fn<typeof fetch>().mockResolvedValue(response) });
    expect(fetched.status).toBe(304);
    expect(fetched.body).toBeNull();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("renders only safe network diagnostics and bounds JSON error details", async () => {
    expect(describeNetworkError(new Error("不支持的代理协议 (ftp:)"))).toBe("不支持的代理协议 (ftp:)");
    expect(describeNetworkError(new Error("Proxy CONNECT failed (HTTP 407)"))).toBe("代理连接失败 (HTTP 407)");
    expect(describeNetworkError(new Error("ERR_SOCKS_CONNECTION_FAILED user:fixture"))).toBe("代理连接失败，请检查网络代理设置");
    expect(describeNetworkError(new DOMException("canceled", "AbortError"))).toBe("请求已取消");
    expect(describeNetworkError(new Error("fixture secret CERT_HAS_EXPIRED"))).toBe("网络请求失败 (CERT_HAS_EXPIRED)");
    expect(describeNetworkError(new Error("fixture-only", { cause: { code: "ECONNRESET" } }))).toBe("网络请求失败 (ECONNRESET)");
    expect(describeNetworkError(null, "fallback")).toBe("fallback");
    const detail = await extractHttpErrorDetail(Response.json({
      message: "outer message", error: { message: `Quota\n\t${"t".repeat(36)} ${"retry ".repeat(30)}` },
    }));
    expect(detail).toMatch(/^Quota \[redacted\] retry .*…$/u);
    expect(detail!.length).toBeLessThanOrEqual(120);
    expect(await extractHttpErrorDetail(Response.json({ message: "  upstream busy  " }))).toBe("upstream busy");
    for (const invalid of [null, "[]", "invalid", '{"message":" "}', JSON.stringify({ message: "x".repeat(4000) })]) {
      expect(await extractHttpErrorDetail(new Response(invalid))).toBeUndefined();
    }
  });
});
