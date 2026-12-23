// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// A Slack or Discord message to a Bot, through to its reply (Orca's external conversations): the thread
// or DM is linked to the Bot's chat; Who can ask decides whether the sender may wake it (someone it
// doesn't take yet becomes an access request holding the message, its sender and where its answer goes);
// the thread shows the turn is under way; and when the turn ends, exactly the reply that turn posted goes
// back to where that message was written. The sender's permission (and whether they are the user) is
// asked again when the turn starts and right before anything is posted. A failed turn offers Resume, which
// runs it again only while it is still the thread's latest and still failed, and only for people Who can
// ask takes then. Everything kept or shown is derived from scrubbed text.
import { randomUUID } from "node:crypto";
import type { BotMessageRecord } from "../../shared/bot-contracts";
import type { BotAccessDecision, BotAsker, BotForgeRule } from "../../shared/bot-connectors";
import { CHAT_LIMITS, CHAT_SOURCE_NAMES, type ChatSource } from "../../shared/chat-connectors";
import { inlineUntrusted } from "../../shared/quoted-text-fence";
import type { ChannelGateway, InboundTurnEnvelope } from "../bots/runtime/channel-gateway";
import { redactSecrets } from "../workbench/git-actions/host-command";
import type { AccessAskInput } from "./bot-access";
import { chatWakeNote, incomingMaterial, outgoingReply, turnMemory } from "./chat-material";
import type { ChatConnectorStore, ChatSender, ChatThreadRow } from "./ChatConnectorStore";
import type { HeldWake } from "./ConnectorStore";

export type ThreadSource = Extract<ChatSource, "slack" | "discord">;

/** Where one turn's reply goes: the source's own ids. */
export type ReplyPlace = Record<string, string>;

/**
 * How a source shows a turn in its thread. Each call may fail; a failure is noted, never thrown on.
 * `guard` is the turn's permission check: a poster asks it right before every write (each send, edit and
 * thread it starts, after any token read), and writes nothing once it says no.
 */
export interface ThreadPoster {
  /**
   * A turn started: Slack posts “working…” (or turns `over`, the failed message, into it); Discord shows
   * typing (and starts the thread a held mention waited for). May change `reply` to where the turn now
   * answers. Returns the message to replace later.
   */
  working(thread: ChatThreadRow, reply: ReplyPlace, botName: string, over: string | null, guard: () => boolean): Promise<string | null>;
  /** The reply, replacing `handle` when there is one. */
  reply(thread: ChatThreadRow, reply: ReplyPlace, text: string, handle: string | null, guard: () => boolean): Promise<void>;
  /** A line from Moshi (no reply, work offered), replacing `handle`. */
  status(thread: ChatThreadRow, reply: ReplyPlace, text: string, handle: string | null, guard: () => boolean): Promise<void>;
  /** The failure, with a Resume button carrying `token`. */
  failed(thread: ChatThreadRow, reply: ReplyPlace, text: string, token: string, handle: string | null, guard: () => boolean): Promise<void>;
}

export interface InboundMessage {
  source: ThreadSource;
  connectionId: string;
  /** The Bot the connection answers as. */
  botId: string;
  /** The thread or DM, in the source's own ids. */
  externalId: string;
  /** The message, for taking it only once. */
  messageKey: string;
  /** A Slack team id; discord.com. */
  host: string;
  author: { id: string; name: string | null };
  /** What they wrote, mentions named. */
  text: string;
  place: string;
  url: string | null;
  reply: ReplyPlace;
  /** “工作区「Acme」”. */
  workspace: string;
  /** Who the reply is posted as: “Slack App「小助手」”. */
  identity: string;
  /** A note only the sender sees (Slack's ephemeral message, a DM). */
  privately?(text: string): Promise<void>;
}

export interface ChatTurnsOptions {
  store: ChatConnectorStore;
  bots: {
    getBot(id: string): { id: string; name: string } | undefined;
    getConversation(id: string): { id: string } | undefined;
    openDirect(botId: string): { id: string };
    openExternalConversation?(input: { botId: string; source: ThreadSource; connectionId: string; externalId: string; place: string }): { id: string };
    messages(conversationId: string, options?: { limit?: number }): BotMessageRecord[];
    appendMessage(input: { conversationId: string; sender: "system"; text: string }): unknown;
  };
  /** Use a dedicated conversation when the repository supports it, unless explicitly disabled. */
  isolateExternalThreads?: boolean;
  ownerVisibilityReceipt?: boolean;
  gateway?: Pick<ChannelGateway, "ingest" | "enqueueOutbound" | "markInboxCompleted">;
  access: { check(botId: string, asker: BotAsker): BotAccessDecision; ask(botId: string, input: AccessAskInput): unknown };
  policyRule(botId: string, source: ChatSource): BotForgeRule;
  /** The Bot the connection answers as now; null when none (removed or unassigned). */
  answersAs(source: ThreadSource, connectionId: string): string | null;
  /** The user's own account on the connection now (Slack's paired account, Discord's application owner); null when unknown. */
  ownerOf(source: ThreadSource, connectionId: string): string | null;
  poster(source: ThreadSource, connectionId: string): ThreadPoster | null;
  /** Wakes the Bot; false when nothing took the wake (no supervisor yet). */
  wake(conversationId: string, botId: string, note: string, from: string, onReply: (message: BotMessageRecord | null, failure?: string) => void, allowed: () => boolean): boolean;
  now?: () => number;
  log?: (message: string, error?: unknown) => void;
}

type ChatRoute = { id: string; directId?: string };

/** What a turn keeps until it ends: who it acts for (asked about before every write) and where its answer goes. */
type Turn = { threadId: string; token: string; botId: string; conversationId: string; reply: ReplyPlace; who: string; text: string; guard: () => boolean; marker: string | null; handle: Promise<string | null> };

/** Text kept or shown, scrubbed of anything shaped like a credential, on one line. */
function clean(text: string, max: number): string {
  return inlineUntrusted(redactSecrets(text), max);
}

export class ChatTurns {
  private stopped = false;
  private readonly recent = new Map<string, number[]>();
  private readonly posting = new Set<Promise<void>>();

  constructor(private readonly options: ChatTurnsOptions) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  start(): void {
    this.stopped = false;
  }

  /** After quit begins, an ending turn posts nothing. */
  stop(): void {
    this.stopped = true;
  }

  async idle(): Promise<void> {
    while (this.posting.size) await Promise.allSettled([...this.posting]);
  }

  private track(work: Promise<void>): void {
    const tracked = work.catch((error: unknown) => this.options.log?.("聊天连接器发送失败", error));
    this.posting.add(tracked);
    void tracked.finally(() => this.posting.delete(tracked));
  }

  /** Wakes per connection in the last minute; true while under the limit. */
  private withinLimit(key: string): boolean {
    const since = this.now() - 60_000;
    const times = (this.recent.get(key) ?? []).filter((at) => at > since);
    if (times.length >= CHAT_LIMITS.wakesPerMinute) {
      this.recent.set(key, times);
      return false;
    }
    times.push(this.now());
    this.recent.set(key, times);
    return true;
  }

  /** The sender as Who can ask sees them now: whether they are the user is read again, not remembered. */
  private askerNow(source: ThreadSource, connectionId: string, sender: ChatSender): BotAsker {
    const owner = this.options.ownerOf(source, connectionId);
    return { kind: source, host: sender.host, login: sender.login, ...(sender.name ? { name: sender.name } : {}), own: owner !== null && owner === sender.login };
  }

  /** What Who can ask says of a sender now, before Moshi writes anything anywhere for them. */
  decide(source: ThreadSource, connectionId: string, botId: string, sender: ChatSender): BotAccessDecision {
    return this.options.access.check(botId, this.askerNow(source, connectionId, sender));
  }

  /**
   * Whether the connection still answers as the Bot, the source is on, and every sender is still taken.
   * No sender known is a no: Moshi never acts for someone it can't name.
   */
  private allowedNow(botId: string, source: ThreadSource, connectionId: string, senders: readonly ChatSender[]): boolean {
    if (!senders.length || this.options.answersAs(source, connectionId) !== botId || this.options.policyRule(botId, source) === "off") return false;
    return senders.every((sender) => this.decide(source, connectionId, botId, sender).allowed);
  }

  /** Recheck old held/failed bindings too. A Discord mention can acquire a new external id after approval. */
  private conversationFor(input: InboundMessage | ChatThreadRow): ChatRoute | null {
    const { bots, store, isolateExternalThreads } = this.options;
    const { botId, source, connectionId, externalId } = input;
    if (source === "linear") return null;
    const thread = "conversationId" in input ? input : undefined;
    if (!bots.openExternalConversation || isolateExternalThreads === false) {
      return (thread && bots.getConversation(thread.conversationId)) ?? bots.openDirect(botId);
    }
    // Even without receipts we must recognize legacy direct bindings and reject an aliased opener.
    const directId = bots.openDirect(botId).id;
    const linked = thread ?? store.threadFor(source, connectionId, externalId);
    const existing = linked?.botId === botId && linked.conversationId !== directId
      ? bots.getConversation(linked.conversationId) : undefined;
    const { id } = existing ?? bots.openExternalConversation({ botId, source, connectionId, externalId, place: clean(input.place, 120) });
    return id === directId ? null : { id, directId };
  }

  /** One message in: taken once, checked against Who can ask, and turned into a wake or an access request. */
  receive(message: InboundMessage): "woke" | "held" | "refused" | "duplicate" | "limited" {
    const { store, bots } = this.options;
    if (!store.mark(`${message.source}:${message.connectionId}:msg:${message.messageKey}`)) return "duplicate";
    const bot = bots.getBot(message.botId);
    if (!bot || this.options.answersAs(message.source, message.connectionId) !== bot.id) return "refused";
    const name = message.author.name ? clean(message.author.name, 80) : null;
    const sender: ChatSender = { host: message.host, login: message.author.id, ...(name ? { name } : {}) };
    const decision = this.decide(message.source, message.connectionId, bot.id, sender);
    if (!decision.allowed && !decision.ask) return "refused";
    if (!this.withinLimit(`${message.source}:${message.connectionId}`)) {
      void message.privately?.("消息太多了，这条没有转给 Bot，稍后再试。").catch(() => undefined);
      return "limited";
    }
    const text = incomingMaterial(message.text);
    const place = clean(message.place, 120);
    const conversation = this.conversationFor(message);
    if (!conversation) return "refused";
    const thread = store.linkThread({
      source: message.source, connectionId: message.connectionId, externalId: message.externalId, botId: bot.id, conversationId: conversation.id,
      place, title: clean(text.split("\n")[0] ?? "", 80), url: message.url, reply: message.reply,
    });
    const note = (as: string) => chatWakeNote({
      source: message.source, workspace: message.workspace, place, who: { name, id: message.author.id }, as, text, url: message.url,
      history: thread.history, replies: { kind: "thread", as: message.identity },
    });
    const who = name ?? message.author.id;
    if (decision.allowed) {
      const inbox = this.options.gateway?.ingest({
        dedupeKey: `${message.source}:${message.connectionId}:${message.messageKey}`,
        source: message.source, connectionId: message.connectionId, externalKey: message.externalId, bindingId: thread.id,
        actor: {
          id: sender.login,
          // The inbox wire label is "member"; the runtime's PrincipalKind calls it "teammate".
          kind: (decision.as === "owner" ? "owner" : "member") as InboundTurnEnvelope["actor"]["kind"],
          ...(name ? { displayName: name } : {}),
        },
        text, replyPlace: message.reply,
      });
      if (inbox?.duplicate) return "duplicate";
      const line = `${CHAT_SOURCE_NAMES[message.source]} · ${place} · ${inlineUntrusted(who, 80)}：「${inlineUntrusted(text, CHAT_LIMITS.excerptChars)}」`;
      this.begin(thread, note(decision.as), message.reply, { who, text, line, senders: [sender] }, null, { conversation, inboxId: inbox?.inboxId });
      return "woke";
    }
    // Held: the message keeps its own sender and its own reply destination until it is answered.
    const request = this.options.access.ask(bot.id, {
      source: message.source, host: message.host, login: message.author.id, ...(name ? { name } : {}),
      place, url: message.url, excerpt: inlineUntrusted(text, 300),
      wake: {
        conversationId: conversation.id, itemUid: null, note: note("member"),
        replyTo: { source: message.source, ref: thread.id, place, to: message.reply },
        asker: { kind: message.source, ...sender },
      },
    });
    if (!request) return "refused";
    if (thread.state !== "working") store.updateThread(thread.id, { state: "held" });
    void message.privately?.(`你还不能叫 ${bot.name}：已请它的主人允许，允许后它会在这里回复你。`).catch(() => undefined);
    return "held";
  }

  /**
   * What a granted access request held: that message's turn, answered where it was written, while its
   * sender is still taken. "refused": it may not run now (nothing was written anywhere); "gone": the thread
   * or connection is no longer there; "undelivered": nothing took the wake.
   */
  deliverHeld(botId: string, held: HeldWake): "woke" | "refused" | "gone" | "undelivered" {
    const thread = held.replyTo ? this.options.store.thread(held.replyTo.ref) : undefined;
    if (!thread || thread.source === "linear" || thread.botId !== botId) return "gone";
    const source = thread.source as ThreadSource;
    if (this.options.answersAs(source, thread.connectionId) !== botId) return "gone";
    if (!held.asker) return "refused";
    const sender: ChatSender = { host: held.asker.host, login: held.asker.login, ...(held.asker.name ? { name: held.asker.name } : {}) };
    return this.begin(thread, held.note, { ...(held.replyTo?.to ?? thread.reply) }, {
      who: sender.name ?? sender.login, text: "", senders: [sender],
      line: `${CHAT_SOURCE_NAMES[source]} · ${clean(thread.place, 120)}：你刚允许的 ${inlineUntrusted(sender.name ?? sender.login, 80)} 的消息已转给 Bot。`,
    }, null);
  }

  /**
   * Starts a turn: the bound chat notes what came in, the thread shows it's under way, and the Bot is
   * woken. Nothing starts, inside Moshi or out, unless the turn may run right now.
   */
  private begin(
    thread: ChatThreadRow, note: string, reply: ReplyPlace,
    said: { who: string; text: string; line: string; senders: ChatSender[] }, over: string | null,
    incoming?: { conversation: ChatRoute; inboxId?: string },
  ): "woke" | "refused" | "undelivered" {
    const { store, bots } = this.options;
    const bot = bots.getBot(thread.botId);
    const source = thread.source as ThreadSource;
    if (!bot) return "refused";
    const conversation = incoming?.conversation.directId ? incoming.conversation : this.conversationFor(thread);
    if (!conversation) return "refused";
    const { id: conversationId, directId } = conversation;
    const allowed = () => this.allowedNow(bot.id, source, thread.connectionId, said.senders);
    if (!allowed()) {
      if (thread.state === "held" || thread.state === "working") store.updateThread(thread.id, { state: "idle" });
      bots.appendMessage({ conversationId, sender: "system", text: `${CHAT_SOURCE_NAMES[source]} · ${clean(thread.place, 120)}：「谁可以叫它」现在不允许，没有转给 ${bot.name}，也没有往那边发任何东西。` });
      return "refused";
    }
    if (directId && thread.conversationId !== conversationId) {
      thread = store.linkThread({ ...thread, conversationId });
    }
    // A binding can move even when the connection still answers as the same Bot.
    const guard = directId || this.options.gateway ? () => {
      const current = store.thread(thread.id);
      return current?.botId === bot.id && current.conversationId === conversationId && allowed();
    } : allowed;
    const token = randomUUID();
    // The latest turn's note, senders and destination: what Resume runs again, for whom, and where.
    store.updateThread(thread.id, { state: "working", turnToken: token, lastNote: note, lastError: null, reply, senders: said.senders });
    const appended = bots.appendMessage({ conversationId, sender: "system", text: said.line }) as { message?: { id: string } } | undefined;
    if (directId && this.options.ownerVisibilityReceipt !== false) {
      const sender = said.senders[0]!;
      const who = clean(sender.name || sender.login, 80);
      bots.appendMessage({
        conversationId: directId, sender: "system",
        text: `${CHAT_SOURCE_NAMES[source]} · ${clean(thread.place, 120)} · ${who}：${said.who ? "收到消息" : "重试上一轮"}。`,
      });
    }
    const poster = this.options.poster(source, thread.connectionId);
    const handle = poster ? poster.working(thread, reply, bot.name, over, guard).catch((error: unknown) => { this.options.log?.("显示处理中失败", error); return null; }) : Promise.resolve(null);
    const turn: Turn = { threadId: thread.id, token, botId: bot.id, conversationId, reply, who: said.who, text: said.text, guard, marker: appended?.message?.id ?? null, handle };
    let done = false;
    const taken = this.options.wake(conversationId, bot.id, note, `Moshi（${CHAT_SOURCE_NAMES[source]} 消息）`, (message, failure) => {
      if (done || this.stopped) return;
      done = true;
      this.track(this.finish(turn, message, failure).then(() => {
        // Only the dispatcher can advance received -> dispatched. Completion is conditional on that claim.
        if (incoming?.inboxId) this.options.gateway?.markInboxCompleted(incoming.inboxId);
      }));
    }, guard);
    return taken ? "woke" : "undelivered";
  }

  /** The turn ended: its own reply goes back, or Moshi says why nothing did, or the failure with Resume. */
  private async finish(turn: Turn, message: BotMessageRecord | null, failure: string | undefined): Promise<void> {
    const { store, bots } = this.options;
    // Discord may have created and linked a thread while the Bot was answering.
    const handle = await turn.handle;
    const thread = store.thread(turn.threadId);
    if (!thread) return;
    const source = thread.source as ThreadSource;
    const latest = thread.turnToken === turn.token;
    const name = CHAT_SOURCE_NAMES[source];
    const place = clean(thread.place, 120);
    const reason = failure === undefined ? undefined : clean(failure, 300);
    const plain = message && message.conversationId === turn.conversationId && message.sender === "bot" && message.senderBotId === turn.botId && !message.meta
      && message.text.trim() && message.text.trim() !== "（没有回复）" ? message : null;
    if (latest) {
      store.updateThread(thread.id, reason !== undefined
        ? { state: "failed", lastError: reason }
        : { state: "idle", history: turn.text ? [...thread.history, turnMemory(turn.who, turn.text, plain?.text ?? null)] : thread.history });
    }
    // Checked now, before anything goes out (and again by the poster before each write): the connection
    // still answers as this Bot, the source is on, and everyone this turn acts for is still taken by Who
    // can ask (being the user is read again too).
    if (!turn.guard()) {
      if (plain || reason !== undefined) bots.appendMessage({ conversationId: turn.conversationId, sender: "system", text: `没有发到 ${name} 的 ${place}：「谁可以叫它」现在不允许这样做。` });
      return;
    }
    const poster = this.options.poster(source, thread.connectionId);
    if (!poster) return;
    if (reason !== undefined) {
      try {
        await poster.failed(thread, turn.reply, `没能回复：${reason}`, turn.token, handle, turn.guard);
        bots.appendMessage({ conversationId: turn.conversationId, sender: "system", text: `${name} ${place} 里有「重试」按钮，也可以在这里的连接器里重试。` });
      } catch (error) {
        bots.appendMessage({ conversationId: turn.conversationId, sender: "system", text: `没能把失败告诉 ${name} 的 ${place}：${clean(error instanceof Error ? error.message : String(error), 300)}` });
      }
      return;
    }
    if (plain) {
      try {
        const text = outgoingReply(plain.text);
        const outbound = this.options.gateway?.enqueueOutbound({
          operationKey: `chat-reply:${turn.threadId}:${turn.token}`, bindingId: turn.threadId,
          // Legacy chat_threads do not yet carry fence/auth counters.
          expectedFenceGeneration: 0, expectedAuthEpoch: 0, turnId: turn.token, actionKind: "reply",
          targetSnapshot: { platform: source, connectionId: thread.connectionId, externalKey: thread.externalId, replyPlace: { ...turn.reply }, handle },
          payload: { text },
        });
        if (outbound && !outbound.created) return;
        await poster.reply(thread, turn.reply, text, handle, turn.guard);
        bots.appendMessage({ conversationId: turn.conversationId, sender: "system", text: `已把这条回复发到 ${name} 的 ${place}。` });
      } catch (error) {
        bots.appendMessage({ conversationId: turn.conversationId, sender: "system", text: `没能把回复发到 ${name} 的 ${place}：${clean(error instanceof Error ? error.message : String(error), 300)}` });
      }
      return;
    }
    const botName = bots.getBot(turn.botId)?.name ?? "Bot";
    await poster.status(thread, turn.reply, this.quietLine(turn, botName), handle, turn.guard).catch((error: unknown) => this.options.log?.("更新线程状态失败", error));
  }

  /** Moshi's line for a turn that posted no plain reply: it offered work for the user to start, sent an Agent to look, or said nothing. */
  private quietLine(turn: Turn, botName: string): string {
    const messages = this.options.bots.messages(turn.conversationId, { limit: 20 });
    const after = turn.marker ? messages.slice(messages.findIndex((entry) => entry.id === turn.marker) + 1) : [];
    const own = after.filter((entry) => entry.sender === "bot" && entry.senderBotId === turn.botId);
    if (own.some((entry) => entry.meta?.kind === "work_offer")) return `（${botName} 想动手做这件事，要等它的主人在 Moshi 里确认后才开始。）`;
    if (own.length) return `（${botName} 交给 Agent 去处理了，结果会在 Moshi 里汇报。）`;
    return `（${botName} 这次没有回复。）`;
  }

  /**
   * Resume pressed: the thread's failed turn again, only while it is still the latest and still failed
   * (`token` is the turn's own), and only while Who can ask takes both whoever sent it and whoever pressed
   * it. The user in Moshi passes no presser or token. `over` is the failed message, which becomes the new
   * “working…”.
   */
  resume(threadId: string, token: string | null, presser: ChatSender | null, over: string | null): "resumed" | "refused" | "stale" | "unknown_sender" {
    const { store } = this.options;
    const thread = store.thread(threadId);
    if (!thread || thread.source === "linear" || thread.state !== "failed" || !thread.lastNote) return "stale";
    if (token !== null && token !== thread.turnToken) return "stale";
    // A turn from before Moshi kept its senders: nobody can be asked about it, so it isn't run again.
    if (!thread.senders.length) return "unknown_sender";
    const source = thread.source as ThreadSource;
    const senders = [...thread.senders, ...(presser ? [presser] : [])]
      .filter((sender, index, all) => all.findIndex((other) => other.host === sender.host && other.login === sender.login) === index);
    if (!this.allowedNow(thread.botId, source, thread.connectionId, senders)) return "refused";
    const name = this.options.bots.getBot(thread.botId)?.name ?? "Bot";
    const outcome = this.begin(thread, thread.lastNote, { ...thread.reply }, { who: "", text: "", senders, line: `${CHAT_SOURCE_NAMES[source]} · ${clean(thread.place, 120)}：${name} 重试上一轮。` }, over);
    return outcome === "woke" ? "resumed" : "refused";
  }
}
