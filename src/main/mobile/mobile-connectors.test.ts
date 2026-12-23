import { afterEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import type { AppSnapshot } from "../../shared/contracts";
import { connectorWorld, ok } from "../connectors/connectors.test-support";
import { ConnectorsService } from "../connectors/connectors-service";
import type { BotRepository } from "../bots/BotRepository";
import type { BotSupervisor } from "../executions/BotSupervisor";
import type { ExecutionStore } from "../executions/ExecutionStore";
import type { BotScheduleStore } from "../schedules/BotScheduleStore";
import { MobileBots } from "./mobile-bots";
import { mobileCommands, mobileReadCommands, publicResult } from "./protocol";

const services: ConnectorsService[] = [];
afterEach(async () => { await Promise.all(services.splice(0).map((service) => service.stop())); });

function setup(withConnectors = true) {
  const w = connectorWorld();
  const gh = { run: vi.fn(async () => ok("")), authStatus: vi.fn(async () => ({ ghAvailable: false, accounts: [], error: null })), orgs: vi.fn(async () => []) };
  const service = new ConnectorsService({ core: w.core, bots: w.bots, items: w.items, supervisor: () => w.supervisor, gh, keychain: w.keychain, now: () => w.clock.now, log: () => undefined });
  services.push(service);
  const bridge = new MobileBots(
    w.bots as unknown as BotRepository, {} as BotSupervisor, {} as ExecutionStore, {} as BotScheduleStore, () => ({ hosts: [] }) as unknown as AppSnapshot,
    async () => "", async () => [], undefined, undefined, undefined, withConnectors ? service : undefined,
  );
  return { ...w, service, bridge };
}

describe("paired iPhone: Bot connectors", () => {
  it.each(["github", "gitlab", "generic"])("keeps decoded %s webhook secrets out of phone payloads", async (kind) => {
    const t = setup();
    const { hook, secret } = await t.service.webhooks.create("b1", { name: kind, kind });
    const unicode = [...secret].map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
    const percent = [...secret].map((char) => `%${char.charCodeAt(0).toString(16)}`).join("");
    for (const [contentType, raw] of [["application/json", `{"nested":[{"leak":"${unicode}"}]}`], ["application/x-www-form-urlencoded", `leak=${percent}`]]) {
      const body = Buffer.from(raw!);
      const headers: Record<string, string> = kind === "github" ? { "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}` }
        : kind === "gitlab" ? { "x-gitlab-token": secret } : {};
      expect(await t.service.webhooks.receive({ hookId: hook.id, body, headers, contentType: contentType!, secret: kind === "generic" ? secret : null })).toMatchObject({ status: 200 });
      const payload = JSON.stringify(publicResult([t.bridge.botConnectors({ botId: "b1" }), t.bridge.webhookCalls({ hookId: hook.id })]));
      expect.soft(payload.includes(secret)).toBe(false);
      expect.soft(payload.includes(percent)).toBe(false);
      expect.soft(payload).toContain("[moshi webhook secret]");
    }
  });

  it("reads a Bot's connectors and a webhook's calls, with no secret in them", async () => {
    const t = setup();
    const { hook, secret } = await t.service.webhooks.create("b1", { name: "部署" });
    t.service.webhooks.sample(hook.id);
    const view = publicResult(t.bridge.botConnectors({ botId: "b1" }));
    expect(view).toMatchObject({ botId: "b1", policy: { github: "listed" }, hooks: [{ id: hook.id, name: "部署" }], listening: false });
    expect(t.bridge.webhookCalls({ hookId: hook.id })).toEqual([expect.objectContaining({ state: "woke", sample: true })]);
    expect(JSON.stringify([view, t.bridge.webhookCalls({ hookId: hook.id })])).not.toContain(secret);
  });

  it("keeps provider secrets and Keychain references out of phone results", async () => {
    const t = setup();
    for (const kind of ["github", "gitlab"] as const) {
      const { hook, secret } = await t.service.webhooks.create("b1", { name: kind, kind });
      t.service.webhooks.sample(hook.id, JSON.stringify({ leaked: secret }));
      const view = JSON.stringify(publicResult([t.bridge.botConnectors({ botId: "b1" }), t.bridge.webhookCalls({ hookId: hook.id })]));
      expect(view).not.toContain(secret);
      expect(view).not.toMatch(/secretHash|secretRef|keychain:\/\//u);
    }
  });

  it("lists access requests with what a grant allows, and approves one", () => {
    const t = setup();
    t.service.access.ask("b1", { source: "gitlab", host: "gitlab.example.com", login: "wang", place: "example-org/example-repo!12", url: null, excerpt: "x", wake: { conversationId: "work", itemUid: null, note: "held" } });
    const [entry] = t.bridge.accessRequests();
    expect(entry!.request).toMatchObject({ login: "wang", botName: "小助手", held: 1 });
    expect(entry!.facts.rows.map((row) => row.kind)).toEqual(["computer", "approvals", "replies", "held"]);
    expect(t.bridge.accessDecide({ requestId: entry!.request.id, grant: true })).toMatchObject({ state: "granted" });
    expect(t.supervisor.wakeForItem).toHaveBeenCalledWith("work", "b1", "held", expect.any(String), undefined);
    expect(t.bridge.accessRequests()).toEqual([]);
  });

  it("only reads are kept out of replay, and a Mac without connectors says so", () => {
    for (const command of ["mobile:bot-connectors", "mobile:bot-webhook-calls", "mobile:bot-access-requests"]) {
      expect(mobileCommands.has(command) && mobileReadCommands.has(command)).toBe(true);
    }
    expect(mobileCommands.has("mobile:bot-access-decide") && !mobileReadCommands.has("mobile:bot-access-decide")).toBe(true);
    expect(() => setup(false).bridge.accessRequests()).toThrow(/不支持 Bot 连接器/u);
  });
});
