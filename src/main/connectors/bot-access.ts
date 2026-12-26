// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// Who may wake each Bot (Orca's Who can ask) and the access requests of people who may not yet: the
// user always may; other Bots, the Bot's webhooks, and GitHub or GitLab events as its policy says. A
// person on a PR or MR who isn't listed becomes a request, holding what they wrote; granting adds them
// and passes it to the Bot, declining drops it and keeps them from asking again for a while.
import { randomUUID } from "node:crypto";
import type { BotConversationRecord, BotRecord } from "../../shared/bot-contracts";
import {
  ACCESS_SOURCE_NAMES,
  ACCESS_SOURCES,
  BOT_ACCESS_MAX_PEOPLE,
  BOT_FORGE_RULES,
  botAccessDecision,
  forgeHost,
  forgeLogin,
  isAccessSource,
  isListedPerson,
  type AccessSource,
  type BotAccessDecision,
  type BotAccessPolicy,
  type BotAccessRequest,
  type BotAsker,
} from "../../shared/bot-connectors";
import { isChatSource } from "../../shared/chat-connectors";
import { inlineUntrusted } from "../../shared/quoted-text-fence";
import type { ConnectorStore, HeldWake, StoredAccessRequest } from "./ConnectorStore";

/** After a decline, the same person's comments are noted on the item but ask nothing for this long. */
export const ACCESS_DECLINE_QUIET_MS = 30 * 24 * 60 * 60_000;

export interface BotAccessOptions {
  store: ConnectorStore;
  bots: {
    getBot(id: string): BotRecord | undefined;
    openDirect(botId: string): BotConversationRecord;
    appendMessage(input: { conversationId: string; sender: "system"; text: string }): unknown;
  };
  /** The user's notification for a new request; clicking it opens the Bot's chat. */
  notify?(input: { title: string; body: string; conversationId: string }): void;
  /**
   * Hands on one message a granted request held, with the request (who sent it). False: it could not be
   * handed on now (not allowed at this moment, or nothing took it), so the request keeps it.
   */
  deliver(botId: string, wake: HeldWake, request: StoredAccessRequest): boolean | void;
  /** Anything a window or phone showing requests should read again. */
  changed?(): void;
  now?: () => number;
}

export type AccessAskInput = {
  source: AccessSource;
  host: string;
  login: string;
  name?: string;
  place: string;
  url: string | null;
  excerpt: string;
  wake: HeldWake;
};

export class BotAccess {
  constructor(private readonly options: BotAccessOptions) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private requireBot(botId: string): BotRecord {
    const bot = this.options.bots.getBot(botId);
    if (!bot) throw new Error("Bot 不存在");
    return bot;
  }

  policy(botId: string): BotAccessPolicy {
    return this.options.store.policy(botId);
  }

  /** Changes the Bot's rules; people are changed through add and remove, never here. */
  setPolicy(botId: string, changes: Record<string, unknown>): BotAccessPolicy {
    this.requireBot(botId);
    const current = this.policy(botId);
    const next: BotAccessPolicy = { ...current };
    if (changes.bots === "allow" || changes.bots === "off") next.bots = changes.bots;
    if (changes.webhooks === "allow" || changes.webhooks === "off") next.webhooks = changes.webhooks;
    for (const key of ACCESS_SOURCES) {
      if (changes[key] === undefined) continue;
      if (!(BOT_FORGE_RULES as readonly unknown[]).includes(changes[key])) throw new Error("无效的规则");
      next[key] = changes[key] as BotAccessPolicy["github"];
    }
    const saved = this.options.store.savePolicy(next);
    this.options.changed?.();
    return saved;
  }

  addPerson(botId: string, person: { source?: unknown; host?: unknown; login?: unknown; name?: unknown }): BotAccessPolicy {
    this.requireBot(botId);
    const source = isAccessSource(person.source) ? person.source : null;
    const host = forgeHost(person.host);
    const login = forgeLogin(person.login);
    if (!source || !host || !login) throw new Error("请填写有效的主机和用户名");
    const policy = this.policy(botId);
    if (isListedPerson(policy, source, host, login)) return policy;
    if (policy.people.length >= BOT_ACCESS_MAX_PEOPLE) throw new Error(`最多 ${BOT_ACCESS_MAX_PEOPLE} 人；先移除一些再添加。`);
    const name = typeof person.name === "string" && person.name.trim() ? person.name.trim().slice(0, 100) : undefined;
    const saved = this.options.store.savePolicy({ ...policy, people: [...policy.people, { source, host, login, ...(name ? { name } : {}), addedAt: this.now() }] });
    this.options.changed?.();
    return saved;
  }

  removePerson(botId: string, person: { source?: unknown; host?: unknown; login?: unknown }): BotAccessPolicy {
    const policy = this.policy(botId);
    const host = typeof person.host === "string" ? person.host.toLowerCase() : "";
    const login = typeof person.login === "string" ? person.login.toLowerCase() : "";
    const saved = this.options.store.savePolicy({
      ...policy,
      people: policy.people.filter((entry) => !(entry.source === person.source && entry.host.toLowerCase() === host && entry.login.toLowerCase() === login)),
    });
    this.options.changed?.();
    return saved;
  }

  check(botId: string, asker: BotAsker): BotAccessDecision {
    if (!this.options.bots.getBot(botId)) return { allowed: false, ask: false, reason: "Bot 已删除" };
    return botAccessDecision(this.policy(botId), asker);
  }

  /** Whether another Bot may hand this one work in a group. */
  mayHandOff(toBotId: string, fromBotId: string): boolean {
    return this.check(toBotId, { kind: "bot", botId: fromBotId }).allowed;
  }

  /**
   * A person the Bot doesn't take asks yet: their request, made or extended with what they wrote.
   * Null when they were declined lately (the event is still noted where it happened).
   */
  ask(botId: string, input: AccessAskInput): StoredAccessRequest | null {
    const bot = this.requireBot(botId);
    const { store } = this.options;
    // Only an account Who can ask could list becomes a request.
    const login = forgeLogin(input.login);
    const host = forgeHost(input.host);
    if (!login || !host) return null;
    input = { ...input, login, host };
    const latest = store.latestRequest(botId, input.source, input.host, input.login);
    if (latest?.state === "waiting") {
      store.holdOnRequest(latest.id, input.wake);
      this.options.changed?.();
      return store.request(latest.id) ?? null;
    }
    if (latest?.state === "declined" && latest.decidedAt !== null && this.now() - latest.decidedAt < ACCESS_DECLINE_QUIET_MS) return null;
    const request = store.insertRequest({
      id: randomUUID(),
      botId,
      source: input.source,
      host: input.host.toLowerCase(),
      login: input.login,
      name: input.name?.trim() ? input.name.trim().slice(0, 255) : null,
      place: input.place,
      url: input.url,
      excerpt: input.excerpt.slice(0, 1000),
      held: [input.wake],
      createdAt: this.now(),
    });
    const forge = ACCESS_SOURCE_NAMES[input.source];
    const who = askerLabel(input.source, input.login, input.name ?? null);
    const conversation = this.options.bots.openDirect(botId);
    this.options.bots.appendMessage({
      conversationId: conversation.id,
      sender: "system",
      text: `${forge} 上的 ${who} 想叫 ${bot.name}（在 ${inlineUntrusted(input.place, 200)}）。他们不在「谁可以叫它」里，留言先替你拦着：到 Bot 设置 › 连接器 › 谁可以叫它 里允许或拒绝。`,
    });
    this.options.notify?.({ title: `${who} 想叫 ${bot.name}`, body: `${forge} · ${inlineUntrusted(input.place, 200)}`, conversationId: conversation.id });
    this.options.changed?.();
    return request;
  }

  /** Requests as views show them: the Bot's name, and how many events are held. */
  requests(options: { botId?: string; waitingOnly?: boolean } = {}): BotAccessRequest[] {
    return this.options.store.requests({ ...(options.botId ? { botId: options.botId } : {}), ...(options.waitingOnly ? { states: ["waiting"] } : {}) })
      .flatMap((request) => {
        const bot = this.options.bots.getBot(request.botId);
        return bot ? [publicRequest(request, bot.name)] : [];
      });
  }

  /** Grants (adds them and passes what they held to the Bot) or declines a waiting request. */
  decide(requestId: string, grant: boolean, options: { expectedHeld?: number; requireWaiting?: boolean } = {}): BotAccessRequest {
    const { store } = this.options;
    const request = store.request(requestId);
    if (!request) throw new Error("这个请求已不存在");
    const bot = this.requireBot(request.botId);
    if (options.expectedHeld !== undefined && request.held.length !== options.expectedHeld) {
      throw new Error("这个请求刚收到新留言，请刷新查看后再决定");
    }
    // A granted request that still holds messages hands them on again when granted again.
    if (grant && request.state === "granted" && request.held.length) {
      const kept = this.handOn(request);
      this.options.bots.appendMessage({ conversationId: this.options.bots.openDirect(request.botId).id, sender: "system", text: this.handedLine(request, bot.name, request.held.length - kept.length, kept.length, true) });
      this.options.changed?.();
      return publicRequest(store.request(requestId)!, bot.name);
    }
    if (request.state !== "waiting") {
      if (options.requireWaiting) throw new Error("这个请求已由其他设备处理，请刷新列表");
      return publicRequest(request, bot.name);
    }
    let kept: HeldWake[] = [];
    if (grant) {
      // Room first: a full list refuses the grant and leaves the request, and what it holds, waiting.
      const policy = this.policy(request.botId);
      const login = forgeLogin(request.login);
      const host = forgeHost(request.host);
      if (!login || !host) throw new Error(`@${inlineUntrusted(request.login, 100)} 不是 Moshi 能记进名单的账号名，没有允许。这个请求还在等你处理。`);
      const listed = isListedPerson(policy, request.source, host, login);
      if (!listed && policy.people.length >= BOT_ACCESS_MAX_PEOPLE) {
        throw new Error(`「谁可以叫它」最多 ${BOT_ACCESS_MAX_PEOPLE} 人：先移除一些，再允许 @${inlineUntrusted(request.login, 100)}。这个请求还在等你处理。`);
      }
      const person = { source: request.source, host, login, ...(request.name ? { name: request.name.slice(0, 100) } : {}), addedAt: this.now() };
      // The person is listed and the request answered together, or neither; a list that didn't keep
      // them undoes the answer too.
      const committed = store.transaction(() => {
        if (!store.decideRequest(requestId, "granted")) return false;
        if (!listed && !isListedPerson(store.savePolicy({ ...policy, people: [...policy.people, person] }), request.source, host, login)) {
          throw new Error(`没能把 @${inlineUntrusted(login, 100)} 记进「谁可以叫它」，没有允许。这个请求还在等你处理。`);
        }
        return true;
      });
      if (!committed) return publicRequest(store.request(requestId)!, bot.name);
      kept = this.handOn(request);
    } else if (!store.decideRequest(requestId, "declined")) {
      return publicRequest(store.request(requestId)!, bot.name);
    }
    const conversation = this.options.bots.openDirect(request.botId);
    this.options.bots.appendMessage({
      conversationId: conversation.id,
      sender: "system",
      text: grant
        ? this.handedLine(request, bot.name, request.held.length - kept.length, kept.length, false)
        : `你拒绝了 ${askerLabel(request.source, request.login, request.name)} 叫 ${bot.name} 的请求，他们的留言不会转给它。`,
    });
    this.options.changed?.();
    return publicRequest(store.request(requestId)!, bot.name);
  }

  /** Hands on each held message; the request keeps the ones that couldn't go (a failure keeps it too). */
  private handOn(request: StoredAccessRequest): HeldWake[] {
    const kept = request.held.filter((wake) => {
      try {
        return this.options.deliver(request.botId, wake, request) === false;
      } catch {
        return true;
      }
    });
    this.options.store.setHeld(request.id, kept);
    return kept;
  }

  private handedLine(request: StoredAccessRequest, botName: string, handed: number, kept: number, again: boolean): string {
    const who = askerLabel(request.source, request.login, request.name);
    const keptText = kept ? `；${kept} 条现在不能转（「谁可以叫它」现在不允许，或 Bot 还没准备好），先留着，可以在访问请求里再转一次` : "";
    if (again) return `又把 ${who} 留着的留言转给 ${botName}：转了 ${handed} 条${keptText}。`;
    return `你允许了 ${who} 叫 ${botName}${handed ? `，他们刚才的 ${handed} 条留言已转给它` : ""}${keptText}。`;
  }
}

/** A person as Moshi's lines name them: `@login` on a forge; a chat connector's name (its ids mean nothing to people). */
export function askerLabel(source: AccessSource, login: string, name: string | null): string {
  return isChatSource(source) && name?.trim() ? inlineUntrusted(name, 100) : `@${inlineUntrusted(login, 100)}`;
}

export function publicRequest(request: StoredAccessRequest, botName: string): BotAccessRequest {
  const { held, ...rest } = request;
  return { ...rest, botName, held: held.length };
}
