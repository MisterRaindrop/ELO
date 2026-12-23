// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// Linear for Bots (Orca's bot Linear connector), polled from this Mac with a personal API key of the
// user's, kept only in the Keychain. Each Bot follows one person in one workspace (and, if chosen, only
// some teams): an issue newly assigned to them becomes a Bot item linked to the issue, and a new comment
// on a linked issue, or one mentioning them, wakes the item's Bot. Who wrote it goes through Who can ask
// first; someone it doesn't take yet becomes an access request. With the Bot's “post replies” on (off by
// default, as for GitHub and GitLab), the reply its turn posted goes back as a comment on the issue.
import type { BotMessageRecord } from "../../shared/bot-contracts";
import type { BotAccessDecision, BotAsker, BotForgeRule } from "../../shared/bot-connectors";
import { formatBotItemNumber, type BotItem } from "../../shared/bot-items";
import { LINEAR_KEY_PATTERN, type BotLinearSettings, type LinearAccountView, type LinearPersonView } from "../../shared/chat-connectors";
import { inlineUntrusted } from "../../shared/quoted-text-fence";
import type { BotItemAddInput, BotItemBotActor } from "../bots/BotItemStore";
import type { AccessAskInput } from "./bot-access";
import { redactSecrets } from "../workbench/git-actions/host-command";
import { ChatServiceError } from "./chat-http";
import { chatWakeNote, incomingMaterial, outgoingReply, turnMemory } from "./chat-material";
import type { ChatConnectorStore, ChatSender, LinearAccountRow } from "./ChatConnectorStore";
import type { HeldWake } from "./ConnectorStore";
import type { LinearClient, LinearComment, LinearIssue } from "./linear-client";

const TOKEN_CACHE_MS = 5 * 60_000;
/** Each read looks a minute back; marks keep what was seen from counting twice, whatever the clocks say. */
const OVERLAP_MS = 60_000;
const WAKES_PER_TICK = 10;

export interface LinearConnectorOptions {
  store: ChatConnectorStore;
  keychain: {
    setSecret(reference: string, secret: string): Promise<void>;
    getSecret(reference: string): Promise<string | null>;
    deleteSecret(reference: string): Promise<boolean>;
    referenceForConnector(kind: "linear", id: string): string;
  };
  client: LinearClient;
  bots: {
    getBot(id: string): { id: string; name: string } | undefined;
    getConversation(id: string): { id: string } | undefined;
    openDirect(botId: string): { id: string };
    appendMessage(input: { conversationId: string; sender: "system"; text: string }): unknown;
  };
  items: {
    openItems(): BotItem[];
    noteFromMoshi(uid: string, why: string, text: string): unknown;
    add?(input: BotItemAddInput, actor: BotItemBotActor): { uid: string; number: number };
  };
  access: { check(botId: string, asker: BotAsker): BotAccessDecision; ask(botId: string, input: AccessAskInput): unknown };
  policyRule(botId: string): BotForgeRule;
  /** Wakes the Bot; false when nothing took the wake. */
  wake(conversationId: string, botId: string, note: string, from: string, onReply?: (message: BotMessageRecord | null, failure?: string) => void, allowed?: () => boolean): boolean | void;
  pollMinutes(): number;
  changed(): void;
  now: () => number;
  log: (message: string, error?: unknown) => void;
}

/** Whether `url` is the issue `identifier` in the workspace `urlKey`. */
export function isLinearIssueUrl(url: string, urlKey: string, identifier: string): boolean {
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`^https://linear\\.app/${escape(urlKey)}/issue/${escape(identifier)}(?:[/?#]|$)`, "iu").test(url);
}

/** Whether a comment mentions `person`: Linear writes a mention as a link to their profile, or `@name`. */
export function mentionsLinearPerson(body: string, person: Pick<LinearPersonView, "displayName">, urlKey: string): boolean {
  const name = person.displayName.trim();
  if (!name) return false;
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`linear\\.app/${escape(urlKey)}/profiles/${escape(name)}(?![\\w.-])`, "iu").test(body)
    || new RegExp(`(?<![\\w@.])@${escape(name)}(?![\\w.-])`, "iu").test(body);
}

export class LinearConnector {
  private readonly tokens = new Map<string, { token: string; at: number }>();
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private started = false;
  private replying = true;

  constructor(private readonly options: LinearConnectorOptions) {}

  // ---- Views and settings --------------------------------------------------------------------

  view(row: LinearAccountRow): LinearAccountView {
    return { id: row.id, name: row.name, urlKey: row.urlKey, viewer: row.viewer, teams: row.teams, people: row.people, lastPollAt: row.lastPollAt, lastError: row.lastError, addedAt: row.addedAt };
  }

  views(): LinearAccountView[] {
    return this.options.store.linearAccounts().map((row) => this.view(row));
  }

  botSettings(botId: string): BotLinearSettings {
    return this.options.store.linearSettings(botId);
  }

  setBotSettings(botId: string, changes: Record<string, unknown>): BotLinearSettings {
    const current = this.options.store.linearSettings(botId);
    const next: BotLinearSettings = { ...current };
    if (changes.accountId !== undefined) {
      next.accountId = typeof changes.accountId === "string" && changes.accountId ? changes.accountId : null;
      if (next.accountId !== current.accountId) { next.userId = null; next.teamIds = []; }
    }
    if (changes.userId !== undefined) next.userId = typeof changes.userId === "string" && changes.userId ? changes.userId : null;
    if (changes.teamIds !== undefined) next.teamIds = Array.isArray(changes.teamIds) ? changes.teamIds.filter((entry): entry is string => typeof entry === "string") : [];
    if (typeof changes.replies === "boolean") next.replies = changes.replies;
    const account = next.accountId ? this.options.store.linearAccount(next.accountId) : undefined;
    if (next.accountId && !account) throw new ChatServiceError("这个 Linear 工作区已不存在");
    if (account && next.userId && next.userId !== account.viewer.id && !account.people.some((person) => person.id === next.userId)) throw new ChatServiceError("这个人不在 Linear 工作区里（先刷新）。");
    if (account) next.teamIds = next.teamIds.filter((id) => account.teams.some((team) => team.id === id));
    const saved = this.options.store.saveLinearSettings(next);
    this.options.changed();
    return saved;
  }

  // ---- Accounts ------------------------------------------------------------------------------

  /** Checks the key with Linear (whose it is, which workspace), reads its teams and people, then keeps it in the Keychain. */
  async save(apiKeyInput: unknown): Promise<LinearAccountView> {
    const apiKey = typeof apiKeyInput === "string" ? apiKeyInput.trim() : "";
    if (!LINEAR_KEY_PATTERN.test(apiKey)) throw new ChatServiceError("请粘贴 Linear 的个人 API key（lin_api_ 开头，在 Linear › Settings › Security & access › Personal API keys 里）。");
    const { viewer, organization } = await this.options.client.whoami(apiKey);
    const directory = await this.options.client.directory(apiKey);
    const reference = this.options.keychain.referenceForConnector("linear", organization.id);
    await this.options.keychain.setSecret(reference, apiKey);
    this.tokens.set(organization.id, { token: apiKey, at: this.options.now() });
    const row = this.options.store.saveLinearAccount({ id: organization.id, name: organization.name, urlKey: organization.urlKey, viewer, teams: directory.teams, people: directory.people, tokenRef: reference });
    this.options.changed();
    return this.view(row);
  }

  async refresh(id: string): Promise<LinearAccountView> {
    const row = this.requireAccount(id);
    const directory = await this.options.client.directory(await this.tokenOf(row));
    this.options.store.updateLinearAccount(id, { teams: directory.teams, people: directory.people, lastError: null });
    this.options.changed();
    return this.view(this.requireAccount(id));
  }

  async remove(id: string): Promise<void> {
    const row = this.options.store.removeLinearAccount(id);
    this.options.store.removeThreadsOf("linear", id);
    this.tokens.delete(id);
    for (const settings of this.options.store.allLinearSettings()) {
      if (settings.accountId === id) this.options.store.saveLinearSettings({ ...settings, accountId: null, userId: null, teamIds: [] });
    }
    if (row) await this.options.keychain.deleteSecret(row.tokenRef).catch(() => false);
    this.options.changed();
  }

  private requireAccount(id: string): LinearAccountRow {
    const row = this.options.store.linearAccount(id);
    if (!row) throw new ChatServiceError("这个 Linear 工作区已不存在");
    return row;
  }

  private async tokenOf(row: LinearAccountRow): Promise<string> {
    const cached = this.tokens.get(row.id);
    if (cached && this.options.now() - cached.at < TOKEN_CACHE_MS) return cached.token;
    const token = await this.options.keychain.getSecret(row.tokenRef);
    if (!token) throw new ChatServiceError(`钥匙串里没有 Linear 工作区「${row.name}」的 API key，请在 设置 › Bots › 连接器 › Linear 里重新保存。`, 401);
    this.tokens.set(row.id, { token, at: this.options.now() });
    return token;
  }

  // ---- Polling -------------------------------------------------------------------------------

  start(firstDelayMs = 15_000): void {
    if (this.started) return;
    this.started = true;
    this.replying = true;
    this.schedule(firstDelayMs);
  }

  stop(): void {
    this.started = false;
    this.replying = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  reschedule(delayMs = 1_000): void {
    if (this.started) this.schedule(delayMs);
  }

  private schedule(delayMs: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.tick().catch((error: unknown) => this.options.log("Linear 读取失败", error)).finally(() => {
        if (this.started) this.schedule(Math.max(1, this.options.pollMinutes()) * 60_000);
      });
    }, delayMs);
  }

  tick(): Promise<void> {
    this.running ??= this.round().finally(() => { this.running = undefined; });
    return this.running;
  }

  private async round(): Promise<void> {
    const budget = { wakes: WAKES_PER_TICK };
    for (const account of this.options.store.linearAccounts()) {
      const settings = this.options.store.allLinearSettings().filter((entry) => entry.accountId === account.id && entry.userId && this.options.bots.getBot(entry.botId));
      if (!settings.length) continue;
      try {
        await this.poll(account, settings, budget);
      } catch (error) {
        if (error instanceof ChatServiceError && error.status === 401) this.tokens.delete(account.id);
        this.options.store.updateLinearAccount(account.id, { lastPollAt: this.options.now(), lastError: error instanceof Error ? error.message : String(error) });
        this.options.changed();
      }
    }
  }

  private async poll(account: LinearAccountRow, settings: BotLinearSettings[], budget: { wakes: number }): Promise<void> {
    const now = this.options.now();
    // The first read only marks where Linear is now; nothing before it wakes a Bot.
    if (account.cursor === null) {
      this.options.store.updateLinearAccount(account.id, { cursor: now, lastPollAt: now, lastError: null });
      return;
    }
    const users = [...new Set(settings.map((entry) => entry.userId!))];
    const { issues, comments, full } = await this.options.client.changes(await this.tokenOf(account), account.cursor - OVERLAP_MS, users);
    let cursor = account.cursor;
    for (const issue of [...issues].sort((a, b) => a.updatedAt - b.updatedAt)) {
      cursor = Math.max(cursor, Math.min(issue.updatedAt, now));
      for (const entry of settings) {
        if (entry.userId === issue.assigneeId && teamOk(entry, issue.teamId)) this.assigned(account, entry, issue, budget);
      }
    }
    for (const comment of [...comments].sort((a, b) => a.createdAt - b.createdAt)) {
      cursor = Math.max(cursor, Math.min(comment.createdAt, now));
      this.commented(account, settings, comment, budget);
    }
    if (full) this.options.log(`Linear 工作区「${account.name}」这一轮的变化太多，只看了最新的一批。`);
    this.options.store.updateLinearAccount(account.id, { cursor, lastPollAt: now, lastError: null });
    this.options.store.pruneMarks();
    this.options.changed();
  }

  private personName(account: LinearAccountRow, id: string | null): string {
    const person = id === account.viewer.id ? account.viewer : account.people.find((entry) => entry.id === id);
    return person ? person.displayName || person.name : "某人";
  }

  private sender(account: LinearAccountRow, person: LinearPersonView): ChatSender {
    const name = person.displayName || person.name;
    return { host: (account.urlKey || account.id).toLowerCase(), login: person.id, ...(name ? { name } : {}) };
  }

  /** The sender as Who can ask sees them now: whether they are the user is read from the workspace's key again. */
  private askerNow(accountId: string, sender: ChatSender): BotAsker {
    const viewer = this.options.store.linearAccount(accountId)?.viewer.id;
    return { kind: "linear", host: sender.host, login: sender.login, ...(sender.name ? { name: sender.name } : {}), own: viewer !== undefined && viewer === sender.login };
  }

  /** Whether the Bot still follows this workspace and Who can ask still takes the sender. */
  private allowedNow(botId: string, accountId: string, sender: ChatSender): boolean {
    return this.options.store.linearSettings(botId).accountId === accountId && this.options.policyRule(botId) !== "off"
      && this.options.access.check(botId, this.askerNow(accountId, sender)).allowed;
  }

  private openItemsFor(botId: string, account: LinearAccountRow, identifier: string): BotItem[] {
    return this.options.items.openItems().filter((item) => item.owner.botId === botId && !item.chat.gone && item.links.some((link) => link.kind === "url" && isLinearIssueUrl(link.ref, account.urlKey, identifier)));
  }

  /** An issue newly assigned to the person a Bot follows: an item for it, and the Bot woken. */
  private assigned(account: LinearAccountRow, settings: BotLinearSettings, issue: LinearIssue, budget: { wakes: number }): void {
    const { store, bots } = this.options;
    if (!store.mark(`linear:${account.id}:assigned:${issue.id}:${settings.botId}:${settings.userId}`)) return;
    if (this.openItemsFor(settings.botId, account, issue.identifier).length) return;
    if (!issue.creator) {
      this.options.log(`Linear 问题 ${issue.identifier} 认不出是谁建的，没有转给 Bot`);
      return;
    }
    const sender = this.sender(account, issue.creator);
    const decision = this.options.access.check(settings.botId, this.askerNow(account.id, sender));
    if (!decision.allowed && !decision.ask) return;
    const direct = bots.openDirect(settings.botId);
    const thread = store.linkThread({ source: "linear", connectionId: account.id, externalId: issue.id, botId: settings.botId, conversationId: direct.id, place: issue.identifier, title: issue.title, url: issue.url, reply: { issueId: issue.id } });
    const place = `问题 ${issue.identifier}「${issue.title}」分配给了 ${this.personName(account, issue.assigneeId)}`;
    const note = (as: string, facts: string[]) => chatWakeNote({
      source: "linear", workspace: `工作区「${account.name}」`, place, who: { name: issue.creator!.displayName || issue.creator!.name || null, id: issue.creator!.id }, as,
      text: incomingMaterial(`${issue.title}\n\n${issue.description}`), url: issue.url, history: [], replies: this.replyMode(settings, account), facts,
    });
    if (!decision.allowed) {
      store.updateThread(thread.id, { state: "held" });
      this.options.access.ask(settings.botId, {
        source: "linear", host: sender.host, login: sender.login, ...(sender.name ? { name: sender.name } : {}), place: issue.identifier, url: issue.url,
        excerpt: inlineUntrusted(incomingMaterial(issue.title, 300), 300),
        wake: {
          conversationId: direct.id, itemUid: null, note: note("member", ["[Moshi：这是建问题的人在你允许后才转来的；要跟进就用 item_add 建一个事项，并关联这个链接]"]),
          replyTo: { source: "linear", ref: thread.id, place: issue.identifier }, asker: { kind: "linear", ...sender },
        },
      });
      return;
    }
    const item = this.options.items.add?.({ ownerBotId: settings.botId, conversationId: direct.id, title: `${issue.identifier} ${issue.title}`.slice(0, 200), links: [{ kind: "url", ref: issue.url }], status: "planned" }, { kind: "bot", botId: settings.botId, conversationId: direct.id });
    if (item) this.options.items.noteFromMoshi(item.uid, "linear", `Linear：${issue.identifier} 分配给了 ${this.personName(account, issue.assigneeId)}（${inlineUntrusted(issue.creator.displayName || issue.creator.name || "某人", 80)} 建的）`);
    if (budget.wakes <= 0) return;
    budget.wakes -= 1;
    this.wakeFor(thread.id, settings.botId, account.id, direct.id, note(decision.as, item ? [`[Moshi：已为它建了事项 ${formatBotItemNumber(item.number)}；需要时用 item_set / item_comment 更新]`] : []), sender);
  }

  /** A new comment: on an issue an open item links, or mentioning the person a Bot follows. */
  private commented(account: LinearAccountRow, settings: BotLinearSettings[], comment: LinearComment, budget: { wakes: number }): void {
    const { store, bots } = this.options;
    if (store.marked(`linear:posted:${comment.id}`) || !comment.author) return;
    if (!store.mark(`linear:${account.id}:comment:${comment.id}`)) return;
    for (const entry of settings) {
      const items = this.openItemsFor(entry.botId, account, comment.issue.identifier);
      const person = entry.userId === account.viewer.id ? account.viewer : account.people.find((candidate) => candidate.id === entry.userId);
      const mentioned = Boolean(person && mentionsLinearPerson(comment.body, person, account.urlKey)) && teamOk(entry, comment.issue.teamId);
      if (!items.length && !mentioned) continue;
      const sender = this.sender(account, comment.author);
      const decision = this.options.access.check(entry.botId, this.askerNow(account.id, sender));
      const who = comment.author.displayName || comment.author.name || "某人";
      const line = `Linear：${comment.issue.identifier} ${inlineUntrusted(who, 80)} 留言：「${inlineUntrusted(incomingMaterial(comment.body, 300), 300)}」`;
      if (!decision.allowed && !decision.ask) {
        for (const item of items) this.options.items.noteFromMoshi(item.uid, "linear", `${line}\n（${decision.reason}，没有转给 Bot）`);
        continue;
      }
      const conversationId = items[0]?.chat.id && bots.getConversation(items[0].chat.id) ? items[0].chat.id : bots.openDirect(entry.botId).id;
      const thread = store.linkThread({ source: "linear", connectionId: account.id, externalId: comment.issue.id, botId: entry.botId, conversationId, place: comment.issue.identifier, title: comment.issue.title, url: comment.issue.url, reply: { issueId: comment.issue.id } });
      const note = (as: string, facts: string[]) => chatWakeNote({
        source: "linear", workspace: `工作区「${account.name}」`, place: `问题 ${comment.issue.identifier}「${comment.issue.title}」的评论`, who: { name: who, id: comment.author!.id }, as,
        text: incomingMaterial(comment.body), url: comment.url ?? comment.issue.url, history: thread.history, replies: this.replyMode(entry, account), facts,
      });
      const itemFacts = items.map((item) => `[Moshi：关联的事项 ${formatBotItemNumber(item.number)}「${inlineUntrusted(item.title, 120)}」]`);
      if (!decision.allowed) {
        store.updateThread(thread.id, { state: "held" });
        this.options.access.ask(entry.botId, {
          source: "linear", host: sender.host, login: sender.login, name: who, place: comment.issue.identifier, url: comment.url ?? comment.issue.url, excerpt: inlineUntrusted(incomingMaterial(comment.body, 300), 300),
          wake: { conversationId, itemUid: items[0]?.uid ?? null, note: note("member", itemFacts), replyTo: { source: "linear", ref: thread.id, place: comment.issue.identifier }, asker: { kind: "linear", ...sender } },
        });
        for (const item of items) this.options.items.noteFromMoshi(item.uid, "linear", `${line}\n（${inlineUntrusted(who, 80)} 不在「谁可以叫它」里，先替你拦着，等你允许后再转给 Bot）`);
        continue;
      }
      let facts = itemFacts;
      if (!items.length) {
        const item = this.options.items.add?.({ ownerBotId: entry.botId, conversationId, title: `${comment.issue.identifier} ${comment.issue.title}`.slice(0, 200), links: [{ kind: "url", ref: comment.issue.url }], status: "planned" }, { kind: "bot", botId: entry.botId, conversationId });
        if (item) {
          this.options.items.noteFromMoshi(item.uid, "linear", line);
          facts = [`[Moshi：有人在评论里提到了你跟进的人，已为这个问题建了事项 ${formatBotItemNumber(item.number)}]`];
        }
      } else {
        for (const item of items) this.options.items.noteFromMoshi(item.uid, "linear", budget.wakes > 0 ? line : `${line}\n（这一轮叫醒的 Bot 太多，没有转给 Bot）`);
      }
      if (budget.wakes <= 0) continue;
      budget.wakes -= 1;
      store.updateThread(thread.id, { history: [...thread.history, turnMemory(who, comment.body, null)] });
      this.wakeFor(thread.id, entry.botId, account.id, conversationId, note(decision.as, facts), sender);
    }
  }

  private replyMode(settings: BotLinearSettings, account: LinearAccountRow): { kind: "issue"; as: string } | null {
    return this.mayReply(settings.botId) ? { kind: "issue", as: `Linear 账号「${account.viewer.displayName || account.viewer.name}」` } : null;
  }

  /** Whether the Bot may post to Linear now: its setting, and Who can ask not off. */
  mayReply(botId: string): boolean {
    return this.options.store.linearSettings(botId).replies && this.options.policyRule(botId) !== "off";
  }

  /** Wakes the Bot for `sender`'s words; Who can ask is asked about them again as the turn starts and before a reply goes out. */
  private wakeFor(threadId: string, botId: string, accountId: string, conversationId: string, note: string, sender: ChatSender, from = "Moshi（Linear 事件）"): boolean {
    return this.options.wake(conversationId, botId, note, from, this.mayReply(botId) ? this.replyHandler(threadId, botId, conversationId, sender) : undefined,
      () => this.allowedNow(botId, accountId, sender)) !== false;
  }

  /** What a granted request held: the Bot woken where it would have been, for the sender who wrote it, its reply going back when it may. */
  deliverHeld(botId: string, held: HeldWake): "woke" | "refused" | "gone" | "undelivered" {
    const thread = held.replyTo ? this.options.store.thread(held.replyTo.ref) : undefined;
    if (!thread || thread.source !== "linear" || thread.botId !== botId) return "gone";
    if (!held.asker) return "refused";
    const sender: ChatSender = { host: held.asker.host, login: held.asker.login, ...(held.asker.name ? { name: held.asker.name } : {}) };
    // Nothing starts unless it may run right now; the turn asks again as it starts.
    if (!this.allowedNow(botId, thread.connectionId, sender)) return "refused";
    this.options.store.updateThread(thread.id, { state: "idle" });
    const target = this.options.bots.getConversation(held.conversationId)?.id ?? this.options.bots.openDirect(botId).id;
    return this.wakeFor(thread.id, botId, thread.connectionId, target, held.note, sender, "Moshi（Linear 事件，你刚允许的人）") ? "woke" : "undelivered";
  }

  /** Called once with the plain reply that very turn posted; posts exactly that, as a comment, while its sender is still taken. */
  replyHandler(threadId: string, botId: string, conversationId: string, sender: ChatSender): (message: BotMessageRecord | null, failure?: string) => void {
    let done = false;
    return (message) => {
      if (done || !this.replying) return;
      done = true;
      void this.postReply(threadId, botId, conversationId, message, sender).catch((error: unknown) => this.options.log("发回 Linear 失败", error));
    };
  }

  private async postReply(threadId: string, botId: string, conversationId: string, message: BotMessageRecord | null, sender: ChatSender): Promise<void> {
    if (!message || message.conversationId !== conversationId || message.sender !== "bot" || message.senderBotId !== botId || message.meta) return;
    const body = message.text.trim();
    if (!body || body === "（没有回复）") return;
    const thread = this.options.store.thread(threadId);
    // Checked now, as it goes out: the setting, that the Bot still follows this workspace, and that Who can
    // ask still takes whoever wrote it (whether they are the user is read again too).
    if (!thread || !this.mayReply(botId) || !this.allowedNow(botId, thread.connectionId, sender)) {
      if (thread) this.options.bots.appendMessage({ conversationId, sender: "system", text: `没有发到 Linear 的 ${inlineUntrusted(thread.place, 60)}：「谁可以叫它」或这个 Bot 的设置现在不允许。` });
      return;
    }
    const account = this.options.store.linearAccount(thread.connectionId);
    if (!account || !thread.reply.issueId) return;
    try {
      const key = await this.tokenOf(account);
      // Asked again after the key is read, right before the comment goes out.
      if (!this.mayReply(botId) || !this.allowedNow(botId, thread.connectionId, sender)) {
        this.options.bots.appendMessage({ conversationId, sender: "system", text: `没有发到 Linear 的 ${inlineUntrusted(thread.place, 60)}：「谁可以叫它」或这个 Bot 的设置现在不允许。` });
        return;
      }
      const id = await this.options.client.comment(key, thread.reply.issueId, outgoingReply(body));
      if (id) this.options.store.mark(`linear:posted:${id}`);
      this.options.bots.appendMessage({ conversationId, sender: "system", text: `已把这条回复发到 Linear 的 ${inlineUntrusted(thread.place, 60)}。` });
    } catch (error) {
      this.options.bots.appendMessage({ conversationId, sender: "system", text: `没能把回复发到 Linear 的 ${inlineUntrusted(thread.place, 60)}：${inlineUntrusted(redactSecrets(error instanceof Error ? error.message : String(error)), 300)}` });
    }
  }
}

function teamOk(settings: BotLinearSettings, teamId: string): boolean {
  return settings.teamIds.length === 0 || settings.teamIds.includes(teamId);
}
