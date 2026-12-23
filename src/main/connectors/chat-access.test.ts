// Who can ask for Slack, Discord and Linear, and the migration that lets access requests come from them.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { botAccessDecision, botAccessGrantFacts, botAccessRowText, defaultBotAccessPolicy } from "../../shared/bot-connectors";
import { chatConnectorsSchemaVersion, chatThreadSendersSchemaVersion, coreSchemaVersion, CoreDatabase } from "../core/database";
import { ChatConnectorStore } from "./ChatConnectorStore";
import { BotAccess } from "./bot-access";
import { incomingMaterial, outgoingReply, redactLocalPaths } from "./chat-material";
import { ConnectorStore } from "./ConnectorStore";
import { connectorWorld } from "./connectors.test-support";

describe("Who can ask: chat connectors", () => {
  it("takes the user, listed people and (when chosen) anyone; a stranger becomes a request; off refuses", () => {
    const policy = { ...defaultBotAccessPolicy("b1"), people: [{ source: "slack" as const, host: "t0team", login: "U0DANA", addedAt: 1 }] };
    expect(policy).toMatchObject({ slack: "listed", discord: "listed", linear: "listed" });
    expect(botAccessDecision(policy, { kind: "slack", host: "T0TEAM", login: "U0OWNER", own: true })).toEqual({ allowed: true, as: "owner" });
    expect(botAccessDecision(policy, { kind: "slack", host: "T0TEAM", login: "u0dana" })).toEqual({ allowed: true, as: "member" });
    // The same id in another workspace, or on another source, is someone else.
    expect(botAccessDecision(policy, { kind: "slack", host: "t0other", login: "U0DANA", name: "Dana" })).toEqual({ allowed: false, ask: true, reason: "Dana 不在「谁可以叫它」里" });
    expect(botAccessDecision(policy, { kind: "discord", host: "discord.com", login: "U0DANA" })).toMatchObject({ allowed: false, ask: true });
    expect(botAccessDecision({ ...policy, discord: "anyone" }, { kind: "discord", host: "discord.com", login: "300000000000000009" })).toEqual({ allowed: true, as: "anyone" });
    expect(botAccessDecision({ ...policy, linear: "off" }, { kind: "linear", host: "acme", login: "u-alex", own: true })).toEqual({ allowed: false, ask: false, reason: "「谁可以叫它」关掉了 Linear" });
  });

  it("keeps chat rules and people through the store, and spells out where a grant's replies go", () => {
    const w = connectorWorld();
    const store = new ConnectorStore(w.core, () => w.clock.now);
    const access = new BotAccess({ store, bots: w.bots, deliver: vi.fn(), now: () => w.clock.now });
    access.setPolicy("b1", { slack: "anyone", discord: "off", linear: "listed" });
    access.addPerson("b1", { source: "linear", host: "acme", login: "u-dana", name: "dana" });
    expect(() => access.setPolicy("b1", { slack: "everyone" })).toThrow("无效的规则");
    expect(store.policy("b1")).toMatchObject({ slack: "anyone", discord: "off", linear: "listed", people: [{ source: "linear", host: "acme", login: "u-dana", name: "dana" }] });
    const facts = botAccessGrantFacts({ request: { botName: "小助手", source: "slack", host: "t0team", login: "U0DANA", name: "Dana", place: "#general", held: 2 }, approvalLevel: "readonly", replies: true });
    expect(facts.identity).toBe("Dana（U0DANA）· Slack（t0team）");
    expect(botAccessRowText(facts.rows[2]!)).toEqual({ text: "Bot 的回复会以 Slack 上这个 Bot 的身份发回对话，那里的人都能看到", warn: true });
    expect(botAccessRowText({ kind: "replies", source: "linear", on: true }, "en").text).toBe("The Bot's replies are posted on the issue as your Linear account");
    expect(botAccessRowText({ kind: "replies", source: "linear", on: false }).text).toBe("Bot 不会往 Linear 发回复（这个 Bot 没开「发回回复」）");
    // A request names a chat person by their name, not their id.
    access.ask("b1", { source: "discord", host: "discord.com", login: "300000000000000009", name: "dana", place: "私信 · dana", url: null, excerpt: "hi", wake: { conversationId: "d1", itemUid: null, note: "n" } });
    expect(w.messages.at(-1)!.text).toContain("Discord 上的 dana 想叫 小助手");
  });
});

describe("Material for and from chats", () => {
  it("scrubs secrets coming in, and secrets and this Mac's paths going out", () => {
    expect(incomingMaterial(`key xapp-${"test".repeat(6)}1 and lin_api_${"test".repeat(7)}2`)).toBe("key *** and ***");
    expect(outgoingReply("see /Users/dev/work/app/src/index.ts, and /tmp/x/y.log.")).toBe("see …/index.ts, and …/y.log.");
    expect(redactLocalPaths("https://example.com/Users/a/b stays; ~/notes stays")).toBe("https://example.com/Users/a/b stays; ~/notes stays");
    expect(outgoingReply("x".repeat(20_000)).length).toBeLessThan(12_100);
  });
});

describe("chat connectors migration", () => {
  it("lets access requests come from chat connectors, keeping every request already there", () => {
    const directory = mkdtempSync(join(tmpdir(), "moshi-chat-connectors-"));
    const path = join(directory, "core.sqlite");
    try {
      const before = new CoreDatabase(path);
      before.db.exec(`DROP TABLE slack_apps; DROP TABLE discord_bots; DROP TABLE linear_accounts; DROP TABLE bot_linear_settings; DROP TABLE chat_threads; DROP TABLE chat_marks;
        DROP TABLE bot_access_requests;
        CREATE TABLE bot_access_requests (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, source TEXT NOT NULL CHECK (source IN ('github', 'gitlab')), host TEXT NOT NULL, login TEXT NOT NULL,
          name TEXT, place TEXT NOT NULL, url TEXT, excerpt TEXT NOT NULL, held_json TEXT NOT NULL DEFAULT '[]', state TEXT NOT NULL, created_at INTEGER NOT NULL, decided_at INTEGER);
        INSERT INTO bot_access_requests (id, bot_id, source, host, login, place, excerpt, state, created_at) VALUES ('r1', 'b1', 'github', 'github.com', 'dana', 'acme/app#41', 'x', 'waiting', 5);
        PRAGMA user_version = ${chatConnectorsSchemaVersion - 1};`);
      expect(() => before.db.prepare("INSERT INTO bot_access_requests (id, bot_id, source, host, login, place, excerpt, state, created_at) VALUES ('r2', 'b1', 'slack', 't', 'U', 'p', 'x', 'waiting', 6)").run()).toThrow();
      before.close();

      const after = new CoreDatabase(path);
      expect(after.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: coreSchemaVersion });
      expect(after.db.prepare("SELECT id, source, login FROM bot_access_requests").all()).toEqual([{ id: "r1", source: "github", login: "dana" }]);
      after.db.prepare("INSERT INTO bot_access_requests (id, bot_id, source, host, login, place, excerpt, state, created_at) VALUES ('r2', 'b1', 'slack', 't', 'U', 'p', 'x', 'waiting', 6)").run();
      expect(after.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('slack_apps', 'discord_bots', 'linear_accounts', 'chat_threads', 'chat_marks') ORDER BY name").all())
        .toEqual([{ name: "chat_marks" }, { name: "chat_threads" }, { name: "discord_bots" }, { name: "linear_accounts" }, { name: "slack_apps" }]);
      after.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("adds who a linked thread's latest turn acts for, keeping every thread", () => {
    const directory = mkdtempSync(join(tmpdir(), "moshi-chat-senders-"));
    const path = join(directory, "core.sqlite");
    try {
      const before = new CoreDatabase(path);
      before.db.exec(`ALTER TABLE chat_threads DROP COLUMN senders_json;
        INSERT INTO chat_threads (id, source, connection_id, external_id, bot_id, conversation_id, place, title, reply_json, state, created_at, updated_at)
          VALUES ('ct_1', 'slack', 'A0APP', 'C0GEN:1.2', 'b1', 'd1', '#general', '看下构建', '{"channel":"C0GEN"}', 'idle', 1, 1);
        PRAGMA user_version = ${chatThreadSendersSchemaVersion - 1};`);
      before.close();
      const after = new CoreDatabase(path);
      expect(after.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: coreSchemaVersion });
      expect(new ChatConnectorStore(after).thread("ct_1")).toMatchObject({ title: "看下构建", reply: { channel: "C0GEN" }, senders: [] });
      after.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
