import { describe, expect, it, vi } from "vitest";
import { botAccessDecision, botAccessGrantFacts, botAccessRowText, defaultBotAccessPolicy } from "../../shared/bot-connectors";
import { ACCESS_DECLINE_QUIET_MS, BotAccess } from "./bot-access";
import { ConnectorStore } from "./ConnectorStore";
import { connectorWorld } from "./connectors.test-support";

function setup() {
  const w = connectorWorld();
  const store = new ConnectorStore(w.core, () => w.clock.now);
  const deliver = vi.fn();
  const notify = vi.fn();
  const access = new BotAccess({ store, bots: w.bots, deliver, notify, now: () => w.clock.now });
  return { ...w, store, access, deliver, notify };
}

const wake = (note: string) => ({ conversationId: "work", itemUid: "i1", note });
const dana = { source: "github" as const, host: "github.com", login: "dana", name: "Dana Kim", place: "acme/app#41", url: "https://github.com/acme/app/pull/41", excerpt: "能不能顺便改一下？" };

describe("Who can ask", () => {
  it("lets the user, the user's own accounts, repo events and listed people wake a Bot by default", () => {
    const policy = { ...defaultBotAccessPolicy("b1"), people: [{ source: "github" as const, host: "github.com", login: "Dana", addedAt: 1 }] };
    expect(botAccessDecision(policy, { kind: "owner" })).toEqual({ allowed: true, as: "owner" });
    expect(botAccessDecision(policy, { kind: "github", host: "github.com", login: "me", own: true })).toEqual({ allowed: true, as: "owner" });
    expect(botAccessDecision(policy, { kind: "github", host: "github.com", login: null })).toEqual({ allowed: true, as: "repo" });
    expect(botAccessDecision(policy, { kind: "github", host: "GitHub.com", login: "dana" })).toEqual({ allowed: true, as: "member" });
    // Same login on another host is someone else.
    expect(botAccessDecision(policy, { kind: "github", host: "ghe.example.com", login: "dana" })).toMatchObject({ allowed: false, ask: true });
    expect(botAccessDecision(policy, { kind: "bot", botId: "b2" })).toEqual({ allowed: true, as: "bot" });
    expect(botAccessDecision(policy, { kind: "webhook", hookId: "wh_x" })).toEqual({ allowed: true, as: "webhook" });
  });

  it("follows each rule: anyone, off, and other Bots or webhooks off", () => {
    const base = defaultBotAccessPolicy("b1");
    expect(botAccessDecision({ ...base, gitlab: "anyone" }, { kind: "gitlab", host: "gitlab.example.com", login: "x" })).toEqual({ allowed: true, as: "anyone" });
    expect(botAccessDecision({ ...base, github: "off" }, { kind: "github", host: "github.com", login: null })).toMatchObject({ allowed: false, ask: false });
    expect(botAccessDecision({ ...base, github: "off" }, { kind: "github", host: "github.com", login: "me", own: true })).toMatchObject({ allowed: false });
    expect(botAccessDecision({ ...base, bots: "off" }, { kind: "bot", botId: "b2" })).toMatchObject({ allowed: false, ask: false });
    expect(botAccessDecision({ ...base, webhooks: "off" }, { kind: "webhook", hookId: "wh_x" })).toMatchObject({ allowed: false, ask: false });
  });

  it("keeps rules and people per Bot, and refuses bad input", () => {
    const w = setup();
    w.access.setPolicy("b1", { github: "anyone", bots: "off", people: [{ source: "github", host: "evil", login: "x" }] });
    expect(w.access.policy("b1")).toMatchObject({ github: "anyone", bots: "off", people: [] });
    expect(w.access.policy("b2")).toEqual(defaultBotAccessPolicy("b2"));
    expect(w.access.mayHandOff("b1", "b2")).toBe(false);
    expect(w.access.mayHandOff("b2", "b1")).toBe(true);
    expect(() => w.access.setPolicy("b1", { github: "everyone" })).toThrow(/无效的规则/u);
    w.access.addPerson("b1", { source: "gitlab", host: "GitLab.Example.com", login: "@li" });
    expect(w.access.policy("b1").people).toEqual([{ source: "gitlab", host: "gitlab.example.com", login: "li", addedAt: w.clock.now }]);
    expect(() => w.access.addPerson("b1", { source: "gitlab", host: "a b", login: "li" })).toThrow();
    w.access.removePerson("b1", { source: "gitlab", host: "gitlab.example.com", login: "LI" });
    expect(w.access.policy("b1").people).toEqual([]);
  });
});

describe("access requests", () => {
  it("keeps all waiting requests visible beyond the history limits until each is handled", () => {
    const w = setup();
    const first = w.access.ask("b1", { ...dana, wake: wake("first") })!;
    for (let index = 0; index < 205; index += 1) {
      w.clock.now += 1;
      w.access.ask("b1", { ...dana, login: `person${index}`, wake: wake("held") });
    }
    expect(w.access.requests({ waitingOnly: true })).toHaveLength(206);
    expect(w.access.requests({ waitingOnly: true }).at(-1)?.id).toBe(first.id);
    w.access.decide(first.id, false);
    expect(w.access.requests({ waitingOnly: true })).toHaveLength(205);
  });

  it("asks the user once per person, holding what they wrote, and tells them where to answer", () => {
    const w = setup();
    const first = w.access.ask("b1", { ...dana, wake: wake("note 1") })!;
    expect(first).toMatchObject({ botId: "b1", login: "dana", state: "waiting", held: [{ note: "note 1" }] });
    expect(w.notify).toHaveBeenCalledWith({ title: "@dana 想叫 小助手", body: "GitHub · acme/app#41", conversationId: "d1" });
    expect(w.messages.at(-1)?.text).toContain("谁可以叫它");
    // A second comment joins the same request, without a second notification.
    w.access.ask("b1", { ...dana, wake: wake("note 2") });
    expect(w.notify).toHaveBeenCalledTimes(1);
    expect(w.access.requests({ waitingOnly: true })).toEqual([expect.objectContaining({ id: first.id, botName: "小助手", held: 2 })]);
  });

  it("granting adds them and passes what they held to the Bot; asking again is not needed", () => {
    const w = setup();
    const request = w.access.ask("b1", { ...dana, wake: wake("note 1") })!;
    w.access.ask("b1", { ...dana, wake: wake("note 2") });
    const decided = w.access.decide(request.id, true);
    expect(decided).toMatchObject({ state: "granted", held: 0, decidedAt: w.clock.now });
    expect(w.access.policy("b1").people).toEqual([expect.objectContaining({ source: "github", host: "github.com", login: "dana", name: "Dana Kim" })]);
    expect(w.deliver.mock.calls.map(([botId, held]) => [botId, held.note])).toEqual([["b1", "note 1"], ["b1", "note 2"]]);
    // Deciding twice changes nothing and delivers nothing again.
    w.access.decide(request.id, false);
    expect(w.store.request(request.id)?.state).toBe("granted");
    expect(w.deliver).toHaveBeenCalledTimes(2);
  });

  it("refuses a grant when Who can ask is full, keeping the request and what it holds waiting", () => {
    const w = setup();
    const request = w.access.ask("b1", { ...dana, wake: wake("note 1") })!;
    for (let index = 0; index < 100; index += 1) w.access.addPerson("b1", { source: "github", host: "github.com", login: `p${index}` });
    expect(() => w.access.decide(request.id, true)).toThrow(/最多 100 人/u);
    expect(w.store.request(request.id)).toMatchObject({ state: "waiting", held: [{ note: "note 1" }] });
    expect(w.access.policy("b1").people.some((person) => person.login === "dana")).toBe(false);
    expect(w.deliver).not.toHaveBeenCalled();
    // Once there is room, the same request can be granted and delivers what it held.
    w.access.removePerson("b1", { source: "github", host: "github.com", login: "p0" });
    expect(w.access.decide(request.id, true)).toMatchObject({ state: "granted" });
    expect(w.deliver).toHaveBeenCalledWith("b1", expect.objectContaining({ note: "note 1" }), expect.objectContaining({ id: request.id, login: "dana" }));
  });

  it("keeps a granted app account such as dependabot[bot] on the list, so its next comment needs no new grant", () => {
    const w = setup();
    const bot = { ...dana, login: "dependabot[bot]", name: "Dependabot" };
    const request = w.access.ask("b1", { ...bot, wake: wake("note 1") })!;
    expect(w.access.decide(request.id, true)).toMatchObject({ state: "granted" });
    expect(w.access.policy("b1").people.map((person) => person.login)).toEqual(["dependabot[bot]"]);
    expect(w.access.check("b1", { kind: "github", host: "github.com", login: "dependabot[bot]" })).toEqual({ allowed: true, as: "member" });
  });

  it("refuses to grant an account the list can't keep, leaving the request waiting", () => {
    const w = setup();
    // A request stored before the rule was shared, or by any other path, with a name the list rejects.
    w.store.insertRequest({ id: "r-odd", botId: "b1", source: "github", host: "github.com", login: "has space", name: null, place: "acme/app#41", url: null, excerpt: "x", held: [wake("held")], createdAt: w.clock.now });
    expect(() => w.access.decide("r-odd", true)).toThrow(/不是 Moshi 能记进名单的账号名/u);
    expect(w.store.request("r-odd")).toMatchObject({ state: "waiting", held: [{ note: "held" }] });
    expect(w.deliver).not.toHaveBeenCalled();
    // Such a name never becomes a request in the first place.
    expect(w.access.ask("b1", { ...dana, login: "has space", wake: wake("x") })).toBeNull();
  });

  it("declining drops what they held and keeps them from asking for a while", () => {
    const w = setup();
    const request = w.access.ask("b1", { ...dana, wake: wake("note 1") })!;
    w.access.decide(request.id, false);
    expect(w.deliver).not.toHaveBeenCalled();
    expect(w.access.ask("b1", { ...dana, wake: wake("note 2") })).toBeNull();
    w.clock.now += ACCESS_DECLINE_QUIET_MS + 1;
    expect(w.access.ask("b1", { ...dana, wake: wake("note 3") })).toMatchObject({ state: "waiting" });
  });

  it("spells out what a grant allows, warning when the Bot may act without asking", () => {
    const request = { botName: "小助手", source: "github" as const, host: "github.com", login: "dana", name: "Dana Kim", place: "acme/app#41", held: 2 };
    const facts = botAccessGrantFacts({ request, approvalLevel: "full", replies: true });
    expect(facts).toMatchObject({ person: "Dana Kim", identity: "@dana · GitHub（github.com）", tone: "high" });
    expect(facts.rows.map((row) => botAccessRowText(row))).toEqual([
      { text: "让 Bot 的 Agent 运行命令、读写文件", warn: false },
      { text: "Bot 可以不问你就批准 Agent 的请求", warn: true },
      { text: "Bot 的回复会以你的 GitHub 账号发到 PR/MR 上", warn: true },
      { text: "现在把他们刚才的 2 条留言转给 Bot", warn: false },
    ]);
    expect(botAccessGrantFacts({ request: { ...request, held: 0 }, approvalLevel: "readonly", replies: false }).tone).toBe("medium");
  });

  it("rejects stale decisions when new messages arrived or another device already decided", () => {
    const w = setup();
    const request = w.access.ask("b1", { ...dana, wake: wake("note 1") })!;
    w.access.ask("b1", { ...dana, wake: wake("note 2") });
    expect(() => w.access.decide(request.id, true, { expectedHeld: 1 })).toThrow(/新留言/u);
    expect(w.store.request(request.id)?.state).toBe("waiting");
    w.access.decide(request.id, false, { expectedHeld: 2, requireWaiting: true });
    expect(() => w.access.decide(request.id, true, { requireWaiting: true })).toThrow(/其他设备处理/u);
  });
});
