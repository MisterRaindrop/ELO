// Discord through the user's own bot, served by the real ConnectorsService. Discord's REST API, its
// gateway and the Keychain are fakes: nothing here reaches Discord or posts anything.
import { afterEach, describe, expect, it, vi } from "vitest";
import { DISCORD_INTENTS } from "../../shared/chat-connectors";
import { chatWorld, settle, type Route } from "./chat-connectors.test-support";
import { discordParts } from "./discord-connector";

const INTERACTION_TOKEN = "test-interaction-token";
const TOKEN = `${"A".repeat(24)}.test.${"z".repeat(32)}`;
const API = "https://discord.com/api/v10";
const APP = "200000000000000002";
const BOT_USER = "100000000000000001";
const OWNER = "300000000000000003";
const DANA = "300000000000000009";
const GUILD = "400000000000000004";
const GENERAL = "500000000000000005";
const RANDOM = "500000000000000006";
const THREAD = "700000000000000007";
const DM = "800000000000000008";

function discordRoutes(overrides: Record<string, Route> = {}): Record<string, Route> {
  let id = 600000000000000000n;
  const authed = (init: RequestInit, answer: () => { status?: number; body: unknown }) => (init.headers as Record<string, string>).authorization === `Bot ${TOKEN}` ? answer() : { status: 401, body: { message: "401: Unauthorized" } };
  const send = (_body: unknown, init: RequestInit) => authed(init, () => ({ body: { id: String(++id) } }));
  return {
    [`GET ${API}/users/@me`]: (_body, init) => authed(init, () => ({ body: { id: BOT_USER, username: "helper", bot: true } })),
    [`GET ${API}/oauth2/applications/@me`]: (_body, init) => authed(init, () => ({ body: { id: APP, name: "Helper", flags: 1 << 19, owner: { id: OWNER, username: "alex", global_name: "Alex" } } })),
    [`GET ${API}/users/@me/guilds`]: () => ({ body: [{ id: GUILD, name: "Dev" }] }),
    [`GET ${API}/guilds/${GUILD}/channels`]: () => ({ body: [{ id: GENERAL, name: "general", type: 0 }, { id: RANDOM, name: "random", type: 0 }, { id: "500000000000000099", name: "voice", type: 2 }] }),
    [`GET ${API}/gateway/bot`]: () => ({ body: { url: "wss://gateway.discord.gg" } }),
    [`POST ${API}/channels/${DM}/typing`]: () => ({ status: 204, body: undefined }),
    [`POST ${API}/channels/${THREAD}/typing`]: () => ({ status: 204, body: undefined }),
    [`POST ${API}/channels/${DM}/messages`]: send,
    [`POST ${API}/channels/${THREAD}/messages`]: send,
    [`POST ${API}/channels/${GENERAL}/messages`]: send,
    [`POST ${API}/channels/${GENERAL}/messages/900000000000000002/threads`]: () => ({ status: 201, body: { id: THREAD, type: 11, parent_id: GENERAL } }),
    [`PATCH ${API}/channels/${DM}/messages/600000000000000002`]: () => ({ body: {} }),
    [`POST ${API}/interactions/990000000000000001/${INTERACTION_TOKEN}/callback`]: () => ({ status: 204, body: undefined }),
    ...overrides,
  };
}

const worlds: Array<ReturnType<typeof chatWorld>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const w of worlds.splice(0)) {
    w.chat.stop();
    await w.chat.turns.idle();
    await w.service.stop();
  }
});

async function connected(routes: Record<string, Route> = {}) {
  const w = chatWorld(discordRoutes(routes));
  worlds.push(w);
  w.chat.start();
  const view = await w.chat.discord.save({ token: TOKEN, botId: "b1" });
  await settle();
  const socket = w.sockets.last();
  let seq = 0;
  socket.receive({ op: 10, d: { heartbeat_interval: 45_000 } });
  await settle();
  const dispatch = async (type: string, data: unknown) => {
    socket.receive({ op: 0, t: type, s: ++seq, d: data });
    await settle();
  };
  await dispatch("READY", { session_id: "sess-1", resume_gateway_url: "wss://gateway-us-east1-b.discord.gg", user: { id: BOT_USER } });
  await dispatch("GUILD_CREATE", { id: GUILD, name: "Dev", channels: [{ id: GENERAL, name: "general", type: 0 }, { id: RANDOM, name: "random", type: 0 }], threads: [] });
  let message = 900000000000000000n;
  const say = async (fields: Record<string, unknown>) => dispatch("MESSAGE_CREATE", { id: String(++message), type: 0, mentions: [], ...fields });
  const calls = (method: string, path: string) => w.http.calls.filter((call) => call.method === method && call.url === `${API}${path}`);
  return { ...w, view, socket, dispatch, say, calls };
}

describe("Discord: setup and gateway", () => {
  it("checks the token with Discord, keeps it only in the Keychain, and identifies on Discord's own gateway", async () => {
    const w = await connected();
    expect(w.view).toMatchObject({ id: APP, botUserId: BOT_USER, username: "helper", botId: "b1", owner: { userId: OWNER, name: "Alex" }, messageContent: true });
    expect(w.view.known.map((channel) => channel.name)).toEqual(["general", "random"]);
    expect(w.view.inviteUrl).toMatch(new RegExp(`^https://discord\\.com/oauth2/authorize\\?client_id=${APP}&scope=bot&permissions=\\d+$`, "u"));
    expect(w.keychain.setSecret).toHaveBeenCalledWith(w.keychain.referenceForConnector("discord", APP), TOKEN);
    expect(JSON.stringify([w.chat.overview(), w.core.db.prepare("SELECT * FROM discord_bots").all()])).not.toContain(TOKEN);
    expect(w.http.calls.every((call) => call.url.startsWith(`${API}/`) && call.init.redirect === "error")).toBe(true);
    expect(w.socket.url).toBe("wss://gateway.discord.gg/?v=10&encoding=json");
    expect(w.socket.sent[0]).toEqual({ op: 2, d: { token: TOKEN, intents: DISCORD_INTENTS, properties: { os: "darwin", browser: "moshi-hub", device: "moshi-hub" } } });
    expect(w.chat.discord.views()[0]!.state).toBe("connected");
  });

  it("heartbeats, resumes a zombie connection on the resume address, and stops for good on quit", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const w = await connected();
    await vi.advanceTimersByTimeAsync(45_000);
    expect(w.socket.sent.at(-1)).toEqual({ op: 1, d: 2 });
    // No ack before the next beat: Moshi drops it and resumes the session.
    await vi.advanceTimersByTimeAsync(45_000);
    await vi.advanceTimersByTimeAsync(2_000);
    await settle();
    const next = w.sockets.last();
    expect(next).not.toBe(w.socket);
    expect(next.url).toBe("wss://gateway-us-east1-b.discord.gg/?v=10&encoding=json");
    next.receive({ op: 10, d: { heartbeat_interval: 45_000 } });
    await settle();
    expect(next.sent[0]).toEqual({ op: 6, d: { token: TOKEN, session_id: "sess-1", seq: 2 } });
    w.chat.stop();
    expect(next.closed).not.toBeNull();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(w.sockets.sockets).toHaveLength(2);
  });

  it("says when the Message Content intent is off, and stops trying", async () => {
    const w = await connected();
    w.socket.drop(4014);
    expect(w.chat.discord.views()[0]).toMatchObject({ state: "error", lastError: expect.stringContaining("Message Content Intent") });
    await settle();
    expect(w.sockets.sockets).toHaveLength(1);
  });

  it("splits a long reply into Discord-sized parts", () => {
    const parts = discordParts(`${"a".repeat(1_500)}\n${"b".repeat(1_500)}`);
    expect(parts.map((part) => part.length)).toEqual([1_500, 1_500]);
    expect(discordParts("x".repeat(20_000)).every((part) => part.length <= 2_000)).toBe(true);
  });
});

describe("Discord: messages and replies", () => {
  it("answers the owner's DM: typing while the turn runs, then exactly its reply, pinging no one", async () => {
    const w = await connected();
    await w.say({ channel_id: DM, author: { id: OWNER, username: "alex", global_name: "Alex" }, content: "部署好了吗 <@300000000000000009>", mentions: [{ id: DANA, username: "dana" }] });
    const [conversationId, , note] = w.supervisor.wakeForItem.mock.calls[0]!;
    expect(conversationId).toBe("d1");
    expect(note).toContain("[Moshi：这条来自用户自己的账号]");
    expect(note).toContain("<<<\n部署好了吗 @dana\n>>>");
    expect(w.calls("POST", `/channels/${DM}/typing`)).toHaveLength(1);
    w.supervisor.finish("d1", "b1", "好了，@everyone 可以用了");
    await settle();
    expect(w.calls("POST", `/channels/${DM}/messages`).at(-1)!.body).toEqual({ content: "好了，@everyone 可以用了", allowed_mentions: { parse: [] } });
  });

  it("wakes on a mention only in a chosen channel, goes on in a thread started from it, and follows that thread", async () => {
    const w = await connected();
    const mention = { author: { id: OWNER, username: "alex" }, content: `<@${BOT_USER}> 看下日志`, mentions: [{ id: BOT_USER, username: "helper" }] };
    await w.say({ ...mention, channel_id: RANDOM, guild_id: GUILD });
    expect(w.supervisor.wakeForItem).not.toHaveBeenCalled();
    w.chat.discord.channels(APP, [GENERAL]);
    await w.say({ ...mention, channel_id: GENERAL, guild_id: GUILD });
    expect(w.calls("POST", `/channels/${GENERAL}/messages/900000000000000002/threads`).map((call) => call.body)).toEqual([{ name: "看下日志", auto_archive_duration: 1440 }]);
    expect(w.supervisor.wakeForItem).toHaveBeenCalledTimes(1);
    expect(w.chat.store.threads()[0]).toMatchObject({ source: "discord", externalId: `thread:${THREAD}`, place: "#general 的子区" });
    w.supervisor.finish("d1", "b1", "日志里没有错误。");
    await settle();
    expect(w.calls("POST", `/channels/${THREAD}/messages`).at(-1)!.body).toMatchObject({ content: "日志里没有错误。" });
    await w.say({ channel_id: THREAD, guild_id: GUILD, author: { id: OWNER, username: "alex" }, content: "再看下昨天的" });
    expect(w.supervisor.wakeForItem).toHaveBeenCalledTimes(2);
  });

  it("holds a stranger's mention as an access request and says nothing in the channel", async () => {
    const w = await connected();
    w.chat.discord.channels(APP, [GENERAL]);
    const before = w.http.calls.length;
    await w.say({ channel_id: THREAD, guild_id: GUILD, author: { id: DANA, username: "dana" }, content: `<@${BOT_USER}> 帮我删库`, mentions: [{ id: BOT_USER }] });
    await w.dispatch("THREAD_CREATE", { id: THREAD, type: 11, parent_id: GENERAL, guild_id: GUILD, name: "t" });
    await w.say({ channel_id: THREAD, guild_id: GUILD, author: { id: DANA, username: "dana" }, content: `<@${BOT_USER}> 帮我删库`, mentions: [{ id: BOT_USER }] });
    expect(w.supervisor.wakeForItem).not.toHaveBeenCalled();
    expect(w.service.access.requests({ waitingOnly: true })).toEqual([expect.objectContaining({ source: "discord", host: "discord.com", login: DANA, name: "dana", held: 1 })]);
    expect(w.http.calls.slice(before).filter((call) => call.method !== "GET")).toEqual([]);
  });

  it("offers Resume on a failed turn and runs it again when the owner presses it", async () => {
    const w = await connected();
    await w.say({ channel_id: DM, author: { id: OWNER, username: "alex" }, content: "跑测试" });
    w.supervisor.fail("d1", "b1", "Agent 没有登录");
    await settle();
    const failed = w.calls("POST", `/channels/${DM}/messages`).at(-1)!.body as { content: string; components: Array<{ components: Array<{ custom_id: string; label: string }> }> };
    expect(failed.content).toBe("没能回复：Agent 没有登录");
    const button = failed.components[0]!.components[0]!;
    expect(button.label).toBe("重试");
    await w.dispatch("INTERACTION_CREATE", { id: "990000000000000001", token: INTERACTION_TOKEN, type: 3, data: { custom_id: button.custom_id }, user: { id: OWNER, username: "alex" }, message: { id: "600000000000000002" }, channel_id: DM });
    expect(w.http.calls.find((call) => call.url.includes("/interactions/"))!.body).toEqual({ type: 6 });
    expect(w.supervisor.wakeForItem).toHaveBeenCalledTimes(2);
    expect(w.calls("PATCH", `/channels/${DM}/messages/600000000000000002`).at(-1)!.body).toMatchObject({ content: "*小助手 正在处理…*", components: [] });
  });
});

describe("Discord: nothing is written before Who can ask allows it", () => {
  it("starts no thread for a stranger's mention; once allowed, the thread starts and the turn answers there", async () => {
    const w = await connected({ [`POST ${API}/channels/${GENERAL}/messages/900000000000000001/threads`]: () => ({ status: 201, body: { id: THREAD, type: 11, parent_id: GENERAL } }) });
    w.chat.discord.channels(APP, [GENERAL]);
    await w.say({ channel_id: GENERAL, guild_id: GUILD, author: { id: DANA, username: "dana" }, content: `<@${BOT_USER}> 看下 xoxb-${"test".repeat(9)}1 能不能用`, mentions: [{ id: BOT_USER }] });
    expect(w.http.calls.filter((call) => call.method !== "GET")).toEqual([]);
    const [request] = w.service.access.requests({ waitingOnly: true });
    expect(request).toMatchObject({ source: "discord", login: DANA });
    w.service.decide({ requestId: request!.id, grant: true });
    await settle();
    expect(w.calls("POST", `/channels/${GENERAL}/messages/900000000000000001/threads`).map((call) => call.body)).toEqual([{ name: "看下 *** 能不能用", auto_archive_duration: 1440 }]);
    expect(w.calls("POST", `/channels/${THREAD}/typing`)).toHaveLength(1);
    expect(w.chat.store.threads()[0]).toMatchObject({ externalId: `thread:${THREAD}`, reply: { channel: THREAD } });
    w.supervisor.finish("d1", "b1", "可以用。");
    await settle();
    expect(w.calls("POST", `/channels/${THREAD}/messages`).at(-1)!.body).toMatchObject({ content: "可以用。" });
  });

  it("writes nothing at all for a mention when Discord is off in Who can ask", async () => {
    const w = await connected();
    w.chat.discord.channels(APP, [GENERAL]);
    w.service.access.setPolicy("b1", { discord: "off" });
    await w.say({ channel_id: GENERAL, guild_id: GUILD, author: { id: DANA, username: "dana" }, content: `<@${BOT_USER}> 在吗`, mentions: [{ id: BOT_USER }] });
    expect(w.http.calls.filter((call) => call.method !== "GET")).toEqual([]);
    expect(w.service.access.requests()).toEqual([]);
  });
});

describe("Discord: every outside write waits for permission at that moment", () => {
  it("starts no deferred thread for a held mention granted while Discord is off", async () => {
    const w = await connected({ [`POST ${API}/channels/${GENERAL}/messages/900000000000000001/threads`]: () => ({ status: 201, body: { id: THREAD, type: 11, parent_id: GENERAL } }) });
    w.chat.discord.channels(APP, [GENERAL]);
    await w.say({ channel_id: GENERAL, guild_id: GUILD, author: { id: DANA, username: "dana" }, content: `<@${BOT_USER}> 看下`, mentions: [{ id: BOT_USER }] });
    const [request] = w.service.access.requests({ waitingOnly: true });
    w.service.access.setPolicy("b1", { discord: "off" });
    w.service.decide({ requestId: request!.id, grant: true });
    await settle();
    expect(w.http.calls.filter((call) => call.method !== "GET")).toEqual([]);
  });

  it("starts no thread when Discord is switched off while the token is being read", async () => {
    const w = await connected();
    w.chat.discord.channels(APP, [GENERAL]);
    const connector = w.chat.discord as unknown as { tokenOf(id: string): Promise<string> };
    const read = connector.tokenOf.bind(connector);
    vi.spyOn(connector, "tokenOf").mockImplementation(async (id: string) => {
      const token = await read(id);
      w.service.access.setPolicy("b1", { discord: "off" });
      return token;
    });
    await w.say({ channel_id: GENERAL, guild_id: GUILD, author: { id: OWNER, username: "alex" }, content: `<@${BOT_USER}> 看下日志`, mentions: [{ id: BOT_USER, username: "helper" }] });
    expect(w.http.calls.filter((call) => call.method === "POST" && call.url.endsWith("/threads"))).toEqual([]);
    expect(w.supervisor.wakeForItem).not.toHaveBeenCalled();
  });

  it("stops a reply in parts as soon as its sender is removed", async () => {
    const w = await connected();
    w.service.access.addPerson("b1", { source: "discord", host: "discord.com", login: DANA, name: "dana" });
    let sent = 0;
    w.http.routes[`POST ${API}/channels/${DM}/messages`] = () => {
      sent += 1;
      if (sent === 1) w.service.access.removePerson("b1", { source: "discord", host: "discord.com", login: DANA });
      return { body: { id: `6100000000000000${sent}` } };
    };
    await w.say({ channel_id: DM, author: { id: DANA, username: "dana" }, content: "写一篇长的" });
    w.supervisor.finish("d1", "b1", Array.from({ length: 4 }, (_, index) => `${index}`.repeat(1_900)).join("\n"));
    await settle();
    expect(sent).toBe(1);
  });
});
