// All requests, Keychain operations and Bot wakes are local fakes; no listener or network.
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectorChannels, WEBHOOK_LIMITS, type BotWebhookCreated } from "../../shared/bot-connectors";
import { ConnectorsService } from "./connectors-service";
import { connectorWorld, ok } from "./connectors.test-support";

const clipboard = vi.hoisted(() => ({ writeText: vi.fn() }));
vi.mock("electron", () => ({ clipboard }));
const services: ConnectorsService[] = [];
afterEach(async () => { await Promise.all(services.splice(0).map((service) => service.stop())); vi.restoreAllMocks(); });

function setup(w = connectorWorld()) {
  const log = vi.fn();
  const service = new ConnectorsService({ core: w.core, bots: w.bots, items: w.items, supervisor: () => w.supervisor, keychain: w.keychain,
    gh: { run: vi.fn(async () => ok("")), authStatus: vi.fn(async () => ({ ghAvailable: false, accounts: [], error: null })), orgs: vi.fn(async () => []) }, now: () => w.clock.now, log });
  services.push(service);
  const handlers = service.handlers();
  const replies: unknown[] = [];
  const invoke = async (channel: string, input: unknown) => { const reply = await handlers[channel]!(input); replies.push(reply); return reply; };
  const create = async (kind: string) => {
    const result = await invoke(connectorChannels.webhookCreate, { botId: "b1", name: "events", kind }) as BotWebhookCreated;
    await invoke(connectorChannels.webhookCopy, { hookId: result.hook.id, kind: "secret" });
    return { hook: result.hook, secret: clipboard.writeText.mock.calls.at(-1)![0] as string };
  };
  return { ...w, service, log, replies, invoke, create };
}
const signature = (secret: string, body: Buffer) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
const post = (hookId: string, body = Buffer.from('{ "action": "opened", "title": "你好" }'), headers: Record<string, string> = {}, secret: string | null = null, hasPathSecret = false) => ({
  hookId, body, headers: { "content-type": "application/json", ...headers }, contentType: "application/json", secret, hasPathSecret,
});

describe("provider webhooks", () => {
  it.each(["github", "gitlab", "generic"])("scrubs decoded JSON and form secrets from %s calls, notes and history IPC", async (kind) => {
    const w = setup();
    const { hook, secret } = await w.create(kind);
    const unicode = [...secret].map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
    const percent = [...secret].map((char) => `%${char.charCodeAt(0).toString(16)}`).join("");
    for (const [contentType, raw] of [
      ["application/json", `{"subject":"${unicode}","nested":[{"note":"${unicode}","encoded":"${percent}","${unicode}":"safe"}],"safe":"keep me"}`],
      ["application/x-www-form-urlencoded", `subject=${percent}&nested=${percent}&nested=safe&${percent}=safe&safe=keep+me`],
    ]) {
      for (const pick of [undefined, ["body.nested"]]) {
        await w.invoke(connectorChannels.webhookUpdate, { hookId: hook.id, filters: { subjectFrom: "body.subject", pick } });
        const body = Buffer.from(raw!);
        const headers: Record<string, string> = kind === "github" ? { "x-hub-signature-256": signature(secret, body) }
          : kind === "gitlab" ? { "x-gitlab-token": secret } : {};
        expect(await w.service.webhooks.receive({ ...post(hook.id, body, headers, kind === "generic" ? secret : null), contentType: contentType! })).toMatchObject({ status: 200, body: { status: "queued" } });
        const calls = w.service.webhooks.calls(hook.id);
        const history = await w.invoke(connectorChannels.webhookCalls, { hookId: hook.id });
        for (const [surface, value] of Object.entries({ preview: calls[0]!.preview, calls, history, messages: w.messages, wakes: w.supervisor.wakeForItem.mock.calls, logs: w.log.mock.calls })) {
          const text = JSON.stringify(value);
          expect.soft(text.includes(secret), surface).toBe(false);
          expect.soft(text.includes(percent), surface).toBe(false);
        }
        expect.soft(calls[0]!.subject).toBe("[moshi webhook secret]");
      }
      // Filter mismatch explanations are derived from the decoded values too.
      await w.invoke(connectorChannels.webhookUpdate, { hookId: hook.id, filters: { where: [{ path: "body.subject", op: "=", values: ["safe"] }] } });
      const body = Buffer.from(raw!);
      const headers: Record<string, string> = kind === "github" ? { "x-hub-signature-256": signature(secret, body) }
        : kind === "gitlab" ? { "x-gitlab-token": secret } : {};
      await w.service.webhooks.receive({ ...post(hook.id, body, headers, kind === "generic" ? secret : null), contentType: contentType! });
      expect.soft(JSON.stringify(await w.invoke(connectorChannels.webhookCalls, { hookId: hook.id })).includes(secret)).toBe(false);
    }
    // Samples have no authentication secret to scrub in raw text: decoding must scrub shaped secrets.
    await w.invoke(connectorChannels.webhookUpdate, { hookId: hook.id, filters: {} });
    await w.invoke(connectorChannels.webhookSample, { hookId: hook.id, body: `{"nested":["${unicode}"]}` });
    expect.soft(JSON.stringify(await w.invoke(connectorChannels.webhookCalls, { hookId: hook.id })).includes(secret)).toBe(false);
  });

  it("verifies GitHub's HMAC over exact raw bytes before recording or waking, and tells the Bot the event", async () => {
    const w = setup();
    const { hook, secret } = await w.create("github");
    expect(hook).toMatchObject({ kind: "github" });
    expect([...w.secrets.values()]).toContain(secret);
    const row = w.service.store.hook(hook.id)!;
    expect(row.secretHash).toBeNull();
    expect(row.secretRef).toBeTruthy();
    const request = post(hook.id);
    const answer = await w.service.webhooks.receive({ ...request, headers: { ...request.headers, "x-hub-signature-256": signature(secret, request.body), "x-github-event": "pull_request", "x-github-delivery": "delivery-1" } });
    expect(answer).toMatchObject({ status: 200, body: { status: "queued" } });
    expect(w.supervisor.wakeForItem).toHaveBeenCalledTimes(1);
    expect(w.supervisor.wakeForItem.mock.calls[0]![2]).toContain("x-github-event: pull_request");
  });

  it("rejects missing, malformed, wrong and tampered GitHub signatures and every generic credential without side effects", async () => {
    const w = setup();
    const { hook, secret } = await w.create("github");
    const request = post(hook.id);
    const valid = signature(secret, request.body);
    const candidates = [
      post(hook.id), post(hook.id, request.body, { "x-hub-signature-256": signature("wrong", request.body) }),
      post(hook.id, Buffer.from('{}'), { "x-hub-signature-256": valid }),
      post(hook.id, request.body, { "x-hub-signature-256": valid.slice(7) }),
      post(hook.id, request.body, { authorization: `Bearer ${secret}` }, secret),
      post(hook.id, request.body, { "x-moshi-webhook-secret": secret }, secret),
      post(hook.id, request.body, { "x-gitlab-token": secret }, secret),
      post(hook.id, request.body, {}, secret, true),
      post(hook.id, request.body, { "x-hub-signature-256": valid }, secret, true),
    ];
    for (const candidate of candidates) expect(await w.service.webhooks.receive(candidate)).toEqual({ status: 401, body: { error: "unauthorized" } });
    expect(w.service.webhooks.calls(hook.id)).toEqual([]);
    expect(w.service.store.hook(hook.id)?.lastCallAt).toBeNull();
    expect(w.messages).toEqual([]);
    expect(w.supervisor.wakeForItem).not.toHaveBeenCalled();
    expect(w.log).not.toHaveBeenCalled();
    // Invalid authentication never consumes a delivery id.
    expect(await w.service.webhooks.receive({ ...request, headers: { "x-github-delivery": "retry" } })).toMatchObject({ status: 401 });
    expect(await w.service.webhooks.receive({ ...request, headers: { "x-hub-signature-256": valid, "x-github-delivery": "retry" } })).toMatchObject({ status: 200 });
  });

  it("ignores duplicate GitHub deliveries before parsing or waking and bounds dedupe storage per hook", async () => {
    const w = setup();
    const { hook, secret } = await w.create("github");
    const request = post(hook.id);
    const signed = { ...request, headers: { "x-hub-signature-256": signature(secret, request.body), "x-github-delivery": "delivery-1" } };
    const concurrent = await Promise.all([w.service.webhooks.receive(signed), w.service.webhooks.receive(signed)]);
    expect(concurrent.map((reply) => reply.body.status).sort()).toEqual(["duplicate", "queued"]);
    expect(await w.service.webhooks.receive(signed)).toMatchObject({ status: 200, body: { status: "duplicate" } });
    expect(w.service.webhooks.calls(hook.id)).toHaveLength(1);
    expect(w.supervisor.wakeForItem).toHaveBeenCalledTimes(1);
    for (let i = 0; i < WEBHOOK_LIMITS.callsKept + 5; i++) {
      w.clock.now += 61_000;
      await w.service.webhooks.receive({ ...signed, headers: { ...signed.headers, "x-github-delivery": `delivery-${i + 2}` } });
    }
    expect(w.core.db.prepare("SELECT count(*) AS n FROM bot_webhook_deliveries WHERE hook_id = ?").get(hook.id)).toEqual({ n: WEBHOOK_LIMITS.callsKept });
    // A fresh service still rejects the latest delivery.
    const other = setup(w);
    expect(await other.service.webhooks.receive({ ...signed, headers: { ...signed.headers, "x-github-delivery": `delivery-${WEBHOOK_LIMITS.callsKept + 6}` } })).toMatchObject({ body: { status: "duplicate" } });
  });

  it("accepts a rate-limited GitHub delivery once when retried after the limit clears", async () => {
    const w = setup();
    const { hook, secret } = await w.create("github");
    const request = post(hook.id);
    const signed = { ...request, headers: { "x-hub-signature-256": signature(secret, request.body) } };
    for (let i = 0; i < WEBHOOK_LIMITS.perHookPerMinute; i++) await w.service.webhooks.receive(signed);
    const retry = { ...signed, headers: { ...signed.headers, "x-github-delivery": "limited-retry" } };
    expect(await w.service.webhooks.receive(retry)).toMatchObject({ status: 429 });
    w.clock.now += 61_000;
    w.supervisor.wakeForItem.mockClear();
    expect(await w.service.webhooks.receive(retry)).toMatchObject({ status: 200, body: { status: "queued" } });
    expect(await w.service.webhooks.receive(retry)).toMatchObject({ status: 200, body: { status: "duplicate" } });
    expect(w.supervisor.wakeForItem).toHaveBeenCalledTimes(1);
  });

  it.each(["storage", "wake"])("allows a GitHub delivery to retry after a %s failure", async (failure) => {
    const w = setup();
    const { hook, secret } = await w.create("github");
    const request = post(hook.id);
    const signed = { ...request, headers: { "x-hub-signature-256": signature(secret, request.body), "x-github-delivery": "failed-retry" } };
    const fail = () => { throw new Error("temporary processing failure"); };
    if (failure === "storage") vi.spyOn(w.service.store, "insertCall").mockImplementationOnce(fail);
    else w.supervisor.wakeForItem.mockImplementationOnce(fail);
    await expect(w.service.webhooks.receive(signed)).rejects.toThrow("temporary processing failure");
    w.supervisor.wakeForItem.mockClear();
    expect(await w.service.webhooks.receive(signed)).toMatchObject({ status: 200, body: { status: "queued" } });
    expect(await w.service.webhooks.receive(signed)).toMatchObject({ body: { status: "duplicate" } });
    expect(w.service.webhooks.calls(hook.id)).toHaveLength(1);
    expect(w.supervisor.wakeForItem).toHaveBeenCalledTimes(1);
  });

  it("processes concurrent GitHub duplicates once across service instances sharing the store", async () => {
    const w = setup();
    const { hook, secret } = await w.create("github");
    const other = setup(w);
    const request = post(hook.id);
    const signed = { ...request, headers: { "x-hub-signature-256": signature(secret, request.body), "x-github-delivery": "concurrent" } };
    const responses = await Promise.all([w.service, other.service, w.service, other.service].map((service) => service.webhooks.receive(signed)));
    expect(responses.map((response) => response.body.status).sort()).toEqual(["duplicate", "duplicate", "duplicate", "queued"]);
    expect(w.supervisor.wakeForItem).toHaveBeenCalledTimes(1);
    expect(w.service.webhooks.calls(hook.id)).toHaveLength(1);
  });

  it("accepts only the GitLab token header and rejects path credentials, even with a valid header", async () => {
    const w = setup();
    const { hook, secret } = await w.create("gitlab");
    expect(hook).toMatchObject({ kind: "gitlab" });
    for (const candidate of [post(hook.id), post(hook.id, undefined, { "x-gitlab-token": "wrong" }), post(hook.id, undefined, { authorization: `Bearer ${secret}` }, secret), post(hook.id, undefined, {}, secret, true), post(hook.id, undefined, { "x-gitlab-token": secret }, secret, true)]) {
      expect(await w.service.webhooks.receive(candidate)).toMatchObject({ status: 401 });
    }
    expect(w.service.webhooks.calls(hook.id)).toEqual([]);
    expect(await w.service.webhooks.receive(post(hook.id, undefined, { "x-gitlab-token": secret }))).toMatchObject({ status: 200 });
    expect(w.supervisor.wakeForItem).toHaveBeenCalledTimes(1);
  });

  it.each(["github", "gitlab"])("rotates %s in Keychain, invalidates the old secret and keeps IPC, calls, notes and logs secret-free", async (kind) => {
    const w = setup();
    const { hook, secret } = await w.create(kind);
    await w.invoke(connectorChannels.webhookRelease, { hookId: hook.id });
    await w.invoke(connectorChannels.webhookCopy, { hookId: hook.id, kind: "secret" });
    expect(clipboard.writeText.mock.calls.at(-1)![0]).toBe(secret);
    await w.invoke(connectorChannels.webhookRotate, { hookId: hook.id });
    await w.invoke(connectorChannels.webhookCopy, { hookId: hook.id, kind: "secret" });
    const next = clipboard.writeText.mock.calls.at(-1)![0] as string;
    expect(next).not.toBe(secret);
    expect([...w.secrets.values()]).toEqual([next]);
    const body = Buffer.from(JSON.stringify({ leaked: next }));
    const headers = (value: string): Record<string, string> => kind === "github" ? { "x-hub-signature-256": signature(value, body) } : { "x-gitlab-token": value };
    expect(await w.service.webhooks.receive(post(hook.id, body, headers(secret)))).toMatchObject({ status: 401 });
    expect(await w.service.webhooks.receive({ ...post(hook.id, body, { ...headers(next), "x-note": next }), contentType: `application/json; caller=${next}` })).toMatchObject({ status: 200 });
    await w.invoke(connectorChannels.webhookSample, { hookId: hook.id, body: JSON.stringify({ leaked: next }) });
    await w.invoke(connectorChannels.bot, { botId: "b1" });
    await w.invoke(connectorChannels.webhookCalls, { hookId: hook.id });
    const visible = JSON.stringify([w.replies, w.messages, w.supervisor.wakeForItem.mock.calls, w.log.mock.calls]);
    for (const value of [secret, next]) expect(visible).not.toContain(value);
    expect(visible).not.toMatch(/secretHash|secretRef|sha256=/u);
    expect(JSON.stringify(w.core.db.prepare("SELECT * FROM bot_webhooks").all())).not.toContain(next);
    await w.invoke(connectorChannels.webhookDelete, { hookId: hook.id });
    expect(w.secrets.size).toBe(0);
  });

  it("rejects an in-flight verification that read the old secret before regeneration", async () => {
    const w = setup();
    const { hook, secret } = await w.create("gitlab");
    let finishRead!: (secret: string) => void;
    w.keychain.getSecret.mockImplementationOnce(() => new Promise<string>((resolve) => { finishRead = resolve; }));
    const pending = w.service.webhooks.receive(post(hook.id, undefined, { "x-gitlab-token": secret }));
    await w.invoke(connectorChannels.webhookRotate, { hookId: hook.id });
    finishRead(secret);
    expect(await pending).toMatchObject({ status: 401 });
    expect(w.service.webhooks.calls(hook.id)).toEqual([]);
    expect(w.supervisor.wakeForItem).not.toHaveBeenCalled();
  });

  it("fails closed if the Keychain cannot supply a provider secret", async () => {
    const w = setup();
    const { hook, secret } = await w.create("gitlab");
    w.keychain.getSecret.mockRejectedValueOnce(new Error(`sensitive ${secret}`));
    expect(await w.service.webhooks.receive(post(hook.id, undefined, { "x-gitlab-token": secret }))).toMatchObject({ status: 401 });
    expect(w.log).not.toHaveBeenCalled();
    expect(w.service.webhooks.calls(hook.id)).toEqual([]);
  });
});
