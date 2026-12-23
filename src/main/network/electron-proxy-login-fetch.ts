// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { Readable, Writable } from "node:stream";
import { net, type Session } from "electron";
import { getElectronProxyCredentialsForChallenge } from "./electron-proxy-credentials";

const NULL_BODY_STATUSES = [101, 204, 205, 304];

function toWebBody(response: Readable, onFinished: () => void): ReadableStream<Uint8Array> {
  const chunks: AsyncIterator<Uint8Array> = response[Symbol.asyncIterator]();
  let doneCalled = false;
  const finish = (): void => {
    if (!doneCalled) {
      doneCalled = true;
      onFinished();
    }
  };
  response.once("close", finish);
  response.once("end", finish);
  response.once("error", finish);
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await chunks.next();
        if (done) {
          finish();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        finish();
        throw error;
      }
    },
    cancel() {
      finish();
      response.destroy();
    },
  });
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

/** Mirror Electron `net.fetch` with proxy login support (Electron's `net.fetch` cancels 407 challenges). */
export function fetchWithProxyLogin(request: Request, proxySession: Session): Promise<Response> {
  const { signal } = request;
  if (signal.aborted) {
    void request.body?.cancel(abortReason(signal)).catch(() => undefined);
    return Promise.reject(abortReason(signal));
  }
  return new Promise((resolve, reject) => {
    const origin = request.headers.get("origin") ?? undefined;
    const native = net.request({
      session: proxySession,
      method: request.method,
      url: request.url,
      origin,
      credentials:
        request.credentials === "same-origin" && !origin ? "include" : request.credentials,
      cache: request.cache,
      referrerPolicy: request.referrerPolicy,
      redirect: request.redirect,
    });
    let aborted = false;
    let settled = false;
    let activeResponse: Readable | null = null;
    const onAbort = (): void => {
      aborted = true;
      const reason = abortReason(signal);
      if (!settled) {
        settled = true;
        reject(reason);
      }
      void request.body?.cancel(reason).catch(() => undefined);
      if (activeResponse) {
        activeResponse.destroy(reason instanceof Error ? reason : new Error(String(reason)));
      }
      native.abort();
    };
    const cleanupAbort = (): void => {
      signal.removeEventListener("abort", onAbort);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    let challenged = false;
    native.on("login", (authInfo, callback) => {
      // A repeat challenge means the proxy rejected the credentials; cancel rather than loop.
      const credentials = challenged
        ? null
        : getElectronProxyCredentialsForChallenge(proxySession, authInfo);
      challenged = true;
      if (credentials) {
        callback(credentials.username, credentials.password);
      } else {
        callback();
      }
    });
    native.on("response", (response) => {
      if (aborted) {
        cleanupAbort();
        return;
      }
      if (!(response instanceof Readable)) {
        cleanupAbort();
        settled = true;
        native.abort();
        reject(new TypeError("Electron response is not a readable stream"));
        return;
      }
      const headers = new Headers();
      for (const [key, value] of Object.entries(response.headers)) {
        headers.set(key, Array.isArray(value) ? value.join(", ") : value);
      }
      const bodyless = NULL_BODY_STATUSES.includes(response.statusCode) || request.method === "HEAD";
      settled = true;
      if (bodyless) {
        cleanupAbort();
        resolve(
          new Response(null, {
            headers,
            status: response.statusCode,
            statusText: response.statusMessage,
          }),
        );
        return;
      }
      activeResponse = response;
      resolve(
        new Response(toWebBody(response, cleanupAbort), {
          headers,
          status: response.statusCode,
          statusText: response.statusMessage,
        }),
      );
    });
    native.on("error", (error) => {
      cleanupAbort();
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    if (request.mode && (request.mode !== "cors" || origin)) {
      native.setHeader("Sec-Fetch-Mode", request.mode);
    }
    request.headers.forEach((value, key) => {
      native.setHeader(key, value);
    });
    if (!request.body) {
      native.end();
    } else if (native instanceof Writable) {
      void request.body.pipeTo(Writable.toWeb(native)).then(() => native.end(), reject);
    } else {
      native.abort();
      reject(new TypeError("Electron request is not a writable stream"));
    }
  });
}
