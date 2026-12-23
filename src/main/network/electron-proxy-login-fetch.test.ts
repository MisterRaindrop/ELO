import { once, EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import type { Session } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { electronHttpClient } from "./electron-http-client";
import { setElectronProxyCredentialsForSession } from "./electron-proxy-credentials";
import { fetchWithProxyLogin } from "./electron-proxy-login-fetch";
import { applyProxySettingsToSession } from "./proxy-settings";

const electron = vi.hoisted(() => ({
  net: { request: vi.fn(), fetch: vi.fn() },
  session: { defaultSession: undefined as Session | undefined },
}));
vi.mock("electron", () => electron);

const url = "https://origin.example.test/resource";
const proxy = { host: "proxy.example.test", port: 8080, username: "demo", password: "fixture-password" };
const challenge = { isProxy: true, host: proxy.host, port: proxy.port };
const streamingPost = { method: "POST", duplex: "half" } as const;

beforeEach(() => {
  electron.net.request.mockReset();
  electron.net.fetch.mockReset();
  electron.session.defaultSession = undefined;
});

function createSession(): Session {
  return {
    resolveProxy: vi.fn<Session["resolveProxy"]>().mockResolvedValue("DIRECT"),
    setProxy: vi.fn<Session["setProxy"]>().mockResolvedValue(undefined),
  } as unknown as Session;
}

function nativeRequest() {
  const uploads: Buffer[] = [];
  const native = Object.assign(new Writable({
    write(chunk: Buffer, _encoding, callback) {
      uploads.push(Buffer.from(chunk));
      callback();
    },
  }), { abort: vi.fn(), setHeader: vi.fn() });
  electron.net.request.mockReturnValue(native);
  return { native, uploads };
}

function responseStream(statusCode = 200, statusMessage = "OK", headers: Record<string, string | string[]> = {}) {
  return Object.assign(new PassThrough(), { statusCode, statusMessage, headers });
}

describe("HTTP client proxy login readiness", () => {
  it("waits for the environment proxy before dispatching and answers a matching challenge once", async () => {
    const proxySession = createSession();
    electron.session.defaultSession = proxySession;
    const { native } = nativeRequest();
    let finishProxySetup!: () => void;
    let proxySetupStarted!: () => void;
    const setupStarted = new Promise<void>((resolve) => { proxySetupStarted = resolve; });
    vi.mocked(proxySession.setProxy).mockImplementationOnce(() => new Promise<void>((resolve) => {
      finishProxySetup = resolve;
      proxySetupStarted();
    }));
    const applying = applyProxySettingsToSession(proxySession, {}, {
      env: { HTTPS_PROXY: `http://${proxy.username}:${proxy.password}@${proxy.host}:${proxy.port}` },
    });
    const fetching = electronHttpClient.fetch(url);
    await setupStarted;
    expect(electron.net.request).not.toHaveBeenCalled();
    expect(electron.net.fetch).not.toHaveBeenCalled();
    expect(proxySession.setProxy).toHaveBeenCalledExactlyOnceWith({
      mode: "fixed_servers", proxyRules: `http://${proxy.host}:${proxy.port}`,
    });

    finishProxySetup();
    await applying;
    await vi.waitFor(() => expect(electron.net.request).toHaveBeenCalledTimes(1));
    expect(electron.net.request).toHaveBeenCalledWith(expect.objectContaining({ session: proxySession, url }));
    const first = vi.fn();
    const repeated = vi.fn();
    native.emit("login", { ...challenge, host: proxy.host.toUpperCase() }, first);
    native.emit("login", challenge, repeated);
    expect(first).toHaveBeenCalledExactlyOnceWith(proxy.username, proxy.password);
    expect(repeated).toHaveBeenCalledExactlyOnceWith();

    native.emit("response", responseStream(204, "No Content"));
    expect((await fetching).status).toBe(204);
    expect(electron.net.fetch).not.toHaveBeenCalled();
  });

  it("cancels a request still waiting for proxy setup without opening a Chromium request", async () => {
    const proxySession = createSession();
    electron.session.defaultSession = proxySession;
    let finishProxySetup!: () => void;
    vi.mocked(proxySession.setProxy).mockImplementationOnce(() => new Promise<void>((resolve) => { finishProxySetup = resolve; }));
    const applying = applyProxySettingsToSession(proxySession, { httpProxyUrl: `http://${proxy.host}:${proxy.port}` });
    const controller = new AbortController();
    const fetching = electronHttpClient.fetch(url, { signal: controller.signal });
    const reason = new Error("cancel while applying policy");
    controller.abort(reason);
    await expect(fetching).rejects.toBe(reason);

    await vi.waitFor(() => expect(proxySession.setProxy).toHaveBeenCalledTimes(1));
    finishProxySetup();
    await applying;
    expect(electron.net.request).not.toHaveBeenCalled();
    expect(electron.net.fetch).not.toHaveBeenCalled();
  });
});

describe("fetchWithProxyLogin", () => {
  it.each([
    ["origin authentication", { ...challenge, isProxy: false }],
    ["another host", { ...challenge, host: "other.example.test" }],
    ["another port", { ...challenge, port: 8081 }],
  ])("withholds the session's proxy credentials from %s", async (_name, authInfo) => {
    const proxySession = createSession();
    setElectronProxyCredentialsForSession(proxySession, proxy);
    const { native } = nativeRequest();
    const result = fetchWithProxyLogin(new Request(url), proxySession);
    const callback = vi.fn();
    native.emit("login", authInfo, callback);
    expect(callback).toHaveBeenCalledExactlyOnceWith();
    native.emit("response", responseStream(204, "No Content"));
    await expect(result).resolves.toMatchObject({ status: 204, body: null });
  });

  it("forwards request metadata, headers, and streaming uploads and normalizes response headers", async () => {
    const proxySession = createSession();
    const { native, uploads } = nativeRequest();
    const encoded = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoded.encode("first "));
        controller.enqueue(encoded.encode("雪"));
        controller.close();
      },
    });
    const request = new Request(url, {
      ...streamingPost, body, credentials: "same-origin", mode: "cors",
      cache: "no-store", referrerPolicy: "no-referrer", redirect: "manual",
      headers: { origin: "https://caller.example.test", "x-test": "request" },
    });
    const result = fetchWithProxyLogin(request, proxySession);
    await once(native, "finish");
    expect(Buffer.concat(uploads)).toEqual(Buffer.from("first 雪"));
    expect(electron.net.request).toHaveBeenCalledExactlyOnceWith({
      session: proxySession, url, method: "POST", origin: "https://caller.example.test",
      credentials: "same-origin", cache: "no-store", referrerPolicy: "no-referrer", redirect: "manual",
    });
    expect(native.setHeader.mock.calls).toEqual([
      ["Sec-Fetch-Mode", "cors"], ["origin", "https://caller.example.test"], ["x-test", "request"],
    ]);

    const response = responseStream(201, "Created", { "X-Trace": ["a", "b"], "X-Result": "yes" });
    native.emit("response", response);
    const received = await result;
    expect(received.status).toBe(201);
    expect(received.statusText).toBe("Created");
    expect(received.headers.get("x-trace")).toBe("a, b");
    expect(received.headers.get("x-result")).toBe("yes");
    const reader = received.body!.getReader();
    response.write("part 1");
    expect(await reader.read()).toEqual({ done: false, value: Buffer.from("part 1") });
    response.end("part 2");
    expect(await reader.read()).toEqual({ done: false, value: Buffer.from("part 2") });
    expect(await reader.read()).toEqual({ done: true, value: undefined });
  });

  it.each([
    ["HEAD", 200, "same-origin"], ["GET", 204, "cors"], ["GET", 205, "cors"], ["GET", 304, "cors"],
  ] as const)("returns a bodyless %s %s response and releases the abort listener", async (method, status, mode) => {
    const proxySession = createSession();
    const controller = new AbortController();
    const { native } = nativeRequest();
    const result = fetchWithProxyLogin(new Request(url, { method, mode, signal: controller.signal }), proxySession);
    expect(native.writableEnded).toBe(true);
    expect(electron.net.request).toHaveBeenCalledWith(expect.objectContaining({ method, origin: undefined, credentials: "include" }));
    expect(native.setHeader.mock.calls).toEqual(mode === "cors" ? [] : [["Sec-Fetch-Mode", mode]]);

    native.emit("response", responseStream(status));
    const response = await result;
    expect(response.status).toBe(status);
    expect(response.body).toBeNull();
    controller.abort();
    expect(native.abort).not.toHaveBeenCalled();
  });

  it("cancels an already-aborted upload without creating a native request", async () => {
    const controller = new AbortController();
    const reason = new Error("already aborted");
    const cancel = vi.fn();
    const request = new Request(url, {
      ...streamingPost, body: new ReadableStream({ cancel }), signal: controller.signal,
    });
    controller.abort(reason);

    await expect(fetchWithProxyLogin(request, createSession())).rejects.toBe(reason);
    expect(cancel).toHaveBeenCalledExactlyOnceWith(reason);
    expect(electron.net.request).not.toHaveBeenCalled();
  });

  it("propagates a timeout signal while waiting for headers and ignores a late response", async () => {
    const { native } = nativeRequest();
    const signal = AbortSignal.timeout(20);
    const result = fetchWithProxyLogin(new Request(url, { signal }), createSession());

    await expect(result).rejects.toMatchObject({ name: "TimeoutError" });
    expect(native.abort).toHaveBeenCalledTimes(1);
    native.emit("response", { statusCode: 200 });
    expect(native.abort).toHaveBeenCalledTimes(1);
  });

  it("aborts the native request and errors an active response body after headers", async () => {
    const { native } = nativeRequest();
    const controller = new AbortController();
    const result = fetchWithProxyLogin(new Request(url, { signal: controller.signal }), createSession());
    const stream = responseStream();
    native.emit("response", stream);
    const response = await result;
    const reading = expect(response.text()).rejects.toThrow("stop streaming");
    controller.abort("stop streaming");

    await reading;
    expect(stream.destroyed).toBe(true);
    expect(native.abort).toHaveBeenCalledTimes(1);
  });

  it("destroys the Electron response when the consumer cancels and removes the abort listener", async () => {
    const { native } = nativeRequest();
    const controller = new AbortController();
    const result = fetchWithProxyLogin(new Request(url, { signal: controller.signal }), createSession());
    const stream = responseStream();
    native.emit("response", stream);
    const response = await result;
    await response.body!.cancel();
    expect(stream.destroyed).toBe(true);

    controller.abort();
    expect(native.abort).not.toHaveBeenCalled();
  });

  it("forwards a native request error and unregisters its abort listener", async () => {
    const { native } = nativeRequest();
    const controller = new AbortController();
    const result = fetchWithProxyLogin(new Request(url, { signal: controller.signal }), createSession());
    const failure = new Error("proxy disconnected");
    native.emit("error", failure);
    await expect(result).rejects.toBe(failure);
    controller.abort();
    expect(native.abort).not.toHaveBeenCalled();
  });

  it("propagates a mid-response stream error to the body reader", async () => {
    const { native } = nativeRequest();
    const result = fetchWithProxyLogin(new Request(url), createSession());
    const stream = responseStream();
    native.emit("response", stream);
    const response = await result;
    const failure = new Error("response stream interrupted");
    const reading = expect(response.text()).rejects.toBe(failure);
    stream.destroy(failure);
    await reading;
  });

  it("aborts if Electron returns an unreadable response", async () => {
    const { native } = nativeRequest();
    const result = fetchWithProxyLogin(new Request(url), createSession());
    native.emit("response", { statusCode: 200 });
    await expect(result).rejects.toThrow("Electron response is not a readable stream");
    expect(native.abort).toHaveBeenCalledTimes(1);
  });

  it("aborts if Electron cannot accept a request body", async () => {
    const native = Object.assign(new EventEmitter(), { abort: vi.fn(), setHeader: vi.fn() });
    electron.net.request.mockReturnValue(native);
    const request = new Request(url, { method: "POST", body: "payload" });
    await expect(fetchWithProxyLogin(request, createSession())).rejects.toThrow("Electron request is not a writable stream");
    expect(native.abort).toHaveBeenCalledTimes(1);
  });
});
