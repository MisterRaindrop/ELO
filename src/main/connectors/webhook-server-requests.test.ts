// Drive the HTTP handler with streams: no sockets or network services.
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { WEBHOOK_LIMITS } from "../../shared/bot-connectors";
import { WebhookServer, type WebhookRequest, type WebhookResponse } from "./webhook-server";

async function send(server: WebhookServer, path: string, headers: Record<string, string>, body: Buffer, remoteAddress = "192.0.2.1") {
  const request = Object.assign(Readable.from([body]), { url: path, method: "POST", headers, socket: { remoteAddress } }) as IncomingMessage;
  const response = { headersSent: false, writeHead: vi.fn(), end: vi.fn() };
  await (server as unknown as { handle(request: IncomingMessage, response: ServerResponse): Promise<void> }).handle(request, response as unknown as ServerResponse);
  return { status: response.writeHead.mock.calls[0]![0], headers: response.writeHead.mock.calls[0]![1],
    body: JSON.parse(response.end.mock.calls[0]![0]) as Record<string, unknown> };
}

describe("webhook HTTP requests without sockets", () => {
  it("preserves raw bytes for signatures and marks every path credential, including an empty suffix", async () => {
    const receive = vi.fn((_request: WebhookRequest): WebhookResponse => ({ status: 200, body: {} }));
    const server = new WebhookServer({ receive });
    const body = Buffer.from(' {\r\n "message": "你好" }\n');
    const headers = { "content-type": "application/json", "x-hub-signature-256": `sha256=${"a".repeat(64)}` };
    for (const suffix of ["", "/path-secret", "/", "/%invalid"]) {
      expect(await send(server, `/hooks/wh_AAAAAAAAAAAAAAAA${suffix}`, headers, body)).toMatchObject({ status: 200 });
      expect(receive.mock.calls.at(-1)![0]).toMatchObject({ body, headers, hasPathSecret: suffix !== "" });
    }
  });

  it("keeps every generic credential source unchanged", async () => {
    const receive = vi.fn((_request: WebhookRequest): WebhookResponse => ({ status: 200, body: {} }));
    const server = new WebhookServer({ receive });
    for (const [headers, suffix] of [
      [{ authorization: "Bearer generic-secret" }, ""],
      [{ "x-moshi-webhook-secret": "generic-secret" }, ""],
      [{ "x-gitlab-token": "generic-secret" }, ""],
      [{}, "/generic-secret"],
    ] as Array<[Record<string, string>, string]>) {
      await send(server, `/hooks/wh_AAAAAAAAAAAAAAAA${suffix}`, headers, Buffer.from("{}"));
      expect(receive.mock.calls.at(-1)![0].secret).toBe("generic-secret");
    }
  });

  it("never logs a receiver error's body or secrets and returns a fixed error response", async () => {
    const secret = "test-only-secret";
    const body = "private caller body";
    const log = vi.fn();
    const server = new WebhookServer({ receive: () => { throw new Error(`${secret}: ${body}`); } }, { log });
    expect(await send(server, "/hooks/wh_AAAAAAAAAAAAAAAA", { authorization: `Bearer ${secret}` }, Buffer.from(body))).toMatchObject({ status: 500, body: { error: "internal_error" } });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]).toHaveLength(1);
    expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
    expect(JSON.stringify(log.mock.calls)).not.toContain(body);
  });
});

it("limits rejected traffic per peer and globally without reading credential-free requests", async () => {
  let now = 1_000;
  const receive = vi.fn(() => ({ status: 401, body: { error: "unauthorized" } }));
  const server = new WebhookServer({ receive }, { now: () => now });
  const path = "/hooks/wh_AAAAAAAAAAAAAAAA";
  const body = Buffer.from("{}");
  for (let i = 0; i < WEBHOOK_LIMITS.rejectedPerPeerPerMinute; i += 1) {
    expect((await send(server, path, {}, body)).status).toBe(401);
  }
  expect(await send(server, path, { "x-forwarded-for": "192.0.2.100" }, body)).toMatchObject({
    status: 429, headers: { "retry-after": "60" }, body: { error: "too_many_requests" },
  });
  for (let i = WEBHOOK_LIMITS.rejectedPerPeerPerMinute; i < WEBHOOK_LIMITS.rejectedPerMinute; i += 1) {
    expect((await send(server, path, {}, body, `198.51.100.${i}`)).status).toBe(401);
  }
  expect((await send(server, path, {}, body, "203.0.113.1")).status).toBe(429);
  expect(receive).not.toHaveBeenCalled();
  now += 60_000;
  expect((await send(server, path, {}, body)).status).toBe(401);
});

it("bounds pending verification per socket peer and releases capacity after verification", async () => {
  let finish!: (result: WebhookResponse) => void;
  const pending = new Promise<WebhookResponse>((resolve) => { finish = resolve; });
  const receive = vi.fn(() => pending);
  const server = new WebhookServer({ receive });
  const path = "/hooks/wh_AAAAAAAAAAAAAAAA";
  const headers = { authorization: "Bearer test-token" };
  const body = Buffer.from("{}");
  const requests = Array.from({ length: WEBHOOK_LIMITS.pendingVerificationPerPeer }, () => send(server, path, headers, body));
  try {
    expect(await send(server, path, headers, body)).toMatchObject({ status: 429, headers: { "retry-after": "1" } });
  } finally {
    finish({ status: 401, body: { error: "unauthorized" } });
    await Promise.all(requests);
  }
  expect(receive).toHaveBeenCalledTimes(WEBHOOK_LIMITS.pendingVerificationPerPeer);
  expect(await send(server, path, headers, body)).toMatchObject({ status: 401 });
});

it("passes the authenticated hook's quota response through over HTTP", async () => {
  const receive = vi.fn(() => ({ status: 429, retryAfter: 17, body: { status: "limited" } }));
  const server = new WebhookServer({ receive });
  expect(await send(server, "/hooks/wh_AAAAAAAAAAAAAAAA", { authorization: "Bearer test-token" }, Buffer.from("{}"))).toMatchObject({
    status: 429, headers: { "retry-after": "17" }, body: { status: "limited" },
  });
  expect(receive).toHaveBeenCalledOnce();
});
