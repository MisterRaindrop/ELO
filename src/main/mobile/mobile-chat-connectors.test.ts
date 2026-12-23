// The phone reads Slack, Discord and Linear connections and linked threads; fakes stand in for Slack and
// the Keychain, and nothing reaches the network.
import { afterEach, describe, expect, it } from "vitest";
import type { AppSnapshot } from "../../shared/contracts";
import { chatWorld } from "../connectors/chat-connectors.test-support";
import type { BotRepository } from "../bots/BotRepository";
import type { BotSupervisor } from "../executions/BotSupervisor";
import type { ExecutionStore } from "../executions/ExecutionStore";
import type { BotScheduleStore } from "../schedules/BotScheduleStore";
import { MobileBots } from "./mobile-bots";
import { mobileCommands, mobileReadCommands, publicResult } from "./protocol";

const BOT_TOKEN = `xoxb-${"test".repeat(10)}1`;
const APP_TOKEN = `xapp-${"test".repeat(8)}2`;
const worlds: Array<ReturnType<typeof chatWorld>> = [];
afterEach(async () => { for (const w of worlds.splice(0)) await w.service.stop(); });

function setup() {
  const w = chatWorld({
    "POST https://slack.com/api/auth.test": () => ({ body: { ok: true, team_id: "T0TEAM", team: "Acme", user_id: "U0BOT", user: "helper", bot_id: "B0BOT" } }),
    "POST https://slack.com/api/bots.info": () => ({ body: { ok: true, bot: { app_id: "A0APP", name: "小助手" } } }),
    "POST https://slack.com/api/apps.connections.open": () => ({ body: { ok: true, url: "wss://wss-primary.slack.com/link/?ticket=t" } }),
  });
  worlds.push(w);
  const bridge = new MobileBots(
    w.bots as unknown as BotRepository, {} as BotSupervisor, {} as ExecutionStore, {} as BotScheduleStore, () => ({ hosts: [] }) as unknown as AppSnapshot,
    async () => "", async () => [], undefined, undefined, undefined, w.service,
  );
  return { ...w, bridge };
}

describe("paired iPhone: chat connectors", () => {
  it("lists connections and linked threads, a Bot's only when one is named, with no token in them", async () => {
    const w = setup();
    await w.chat.slack.save({ botToken: BOT_TOKEN, appToken: APP_TOKEN, botId: "b1" });
    w.chat.store.linkThread({ source: "slack", connectionId: "A0APP", externalId: "C0GEN:1.2", botId: "b1", conversationId: "d1", place: "#general", title: "看下构建", url: null, reply: { channel: "C0GEN", threadTs: "1.2" } });
    const all = publicResult(w.bridge.chatConnectors(undefined)) as ReturnType<MobileBots["chatConnectors"]>;
    expect(all.slack).toEqual([expect.objectContaining({ id: "A0APP", teamName: "Acme", botId: "b1", state: "off" })]);
    expect(all.threads).toEqual([expect.objectContaining({ source: "slack", place: "#general", title: "看下构建", botName: "小助手", state: "idle" })]);
    const other = w.bridge.chatConnectors({ botId: "b2" });
    expect(other).toMatchObject({ slack: [], discord: [], linear: [], threads: [] });
    expect(JSON.stringify([all, other])).not.toMatch(/xoxb-|xapp-/u);
    expect(() => w.bridge.chatConnectors({ botId: "gone" })).toThrow("Bot 不存在");
    expect(mobileCommands.has("mobile:bot-chat-connectors") && mobileReadCommands.has("mobile:bot-chat-connectors")).toBe(true);
  });
});
