// Bot connectors in one place, for the window, the phone and Moshi's own wiring: webhooks (the local
// listener and each Bot's hooks), GitHub (accounts, orgs, PR events, replies), GitLab (a token per host,
// MR state and events, replies) and who may wake each Bot. Nothing here sends a token or a webhook
// secret to the window or the phone. New secrets are held briefly in main for clipboard copy.
import type { BotConversationRecord, BotMessageRecord, BotRecord, BotWorkspaceSnapshot } from "../../shared/bot-contracts";
import {
  connectorChannels,
  type BotWebhookCreated,
  type BotAccessGrantFacts,
  type BotAccessRequest,
  type BotConnectorSettings,
  type BotConnectorsView,
  type ConnectorGlobalSettings,
  type ConnectorsOverview,
  type AccessSource,
  type ForgeSource,
  botAccessGrantFacts,
} from "../../shared/bot-connectors";
import type { BotItem } from "../../shared/bot-items";
import { isChatSource } from "../../shared/chat-connectors";
import type { CoreDatabase } from "../core/database";
import type { BotItemAddInput, BotItemBotActor } from "../bots/BotItemStore";
import type { ChannelGateway } from "../bots/runtime/channel-gateway";
import { BotAccess, publicRequest } from "./bot-access";
import { ChatConnectorsService, type ChatConnectorsServiceOptions } from "./chat-connectors-service";
import type { ChatSocketFactory } from "./chat-http";
import { ConnectorStore, normalizeBotSettings, type HeldWake, type StoredAccessRequest } from "./ConnectorStore";
import { ForgeEventPoller, type ForgeReplyTarget } from "./forge-events-poller";
import { ForgeReplies } from "./forge-replies";
import type { GitHubCli } from "./github-cli";
import { GitHubConnector } from "./github-connector";
import { GitHubForge } from "./github-forge";
import type { GitLabCli } from "./gitlab-cli";
import { GitLabClient, type GitLabKeychain } from "./gitlab-client";
import { WebhookServer } from "./webhook-server";
import { WebhookService } from "./webhook-service";

type Handler = (input: unknown) => unknown;

export interface ConnectorsSupervisor {
  /** `onReply` gets the plain reply this wake's own turn posted (null for none), and why the turn failed when it did. */
  wakeForItem(conversationId: string, botId: string, note: string, from?: string, onReply?: (message: BotMessageRecord | null, failure?: string) => void, allowed?: () => boolean): void;
}

export interface ConnectorsServiceOptions {
  core: CoreDatabase;
  bots: {
    getBot(id: string): BotRecord | undefined;
    getConversation(id: string): BotConversationRecord | undefined;
    openDirect(botId: string): BotConversationRecord;
    openExternalConversation?: ChatConnectorsServiceOptions["bots"]["openExternalConversation"];
    snapshot(): BotWorkspaceSnapshot;
    messages(conversationId: string, options?: { limit?: number }): BotMessageRecord[];
    appendMessage(input: { conversationId: string; sender: "system"; text: string }): unknown;
  };
  gateway?: Pick<ChannelGateway, "ingest" | "enqueueOutbound" | "markInboxCompleted">;
  isolateExternalThreads?: boolean;
  items: { openItems(): BotItem[]; noteFromMoshi(uid: string, why: string, text: string): unknown; add?(input: BotItemAddInput, actor: BotItemBotActor): { uid: string; number: number } };
  /** The supervisor once it exists; wakes wait for it. */
  supervisor(): ConnectorsSupervisor | undefined;
  gh: Pick<GitHubCli, "run" | "authStatus" | "orgs">;
  glab?: Pick<GitLabCli, "discover" | "tokenFor">;
  keychain: GitLabKeychain & { referenceForConnector(kind: "gitlab" | "slack" | "discord" | "linear" | "webhook", id: string): string };
  notify?(input: { title: string; body: string; conversationId: string }): void;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (message: string, error?: unknown) => void;
  /** Options for the listener (tests use their own addresses). */
  lanAddresses?: () => string[];
  /** Optional callback firing armed PR/MR waits when ForgeEventPoller observes new events. */
  onForgeEvents?: (snapshot: import("./forge-snapshot").ForgeSnapshot, events: readonly import("./forge-snapshot").ForgeEvent[]) => number;
  /** Slack's and Discord's sockets (tests give fakes); the built-in WebSocket otherwise. */
  socket?: ChatSocketFactory;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("无效的请求");
  return value as Record<string, unknown>;
}

function idOf(value: unknown, what = "编号"): string {
  if (typeof value !== "string" || !value || value.length > 300) throw new Error(`无效的${what}`);
  return value;
}

export class ConnectorsService {
  readonly store: ConnectorStore;
  readonly access: BotAccess;
  readonly webhooks: WebhookService;
  readonly server: WebhookServer;
  readonly github: GitHubConnector;
  readonly githubForge: GitHubForge;
  readonly gitlab: GitLabClient;
  readonly poller: ForgeEventPoller;
  readonly replies: ForgeReplies;
  /** Slack, Discord and Linear. */
  readonly chat: ChatConnectorsService;
  private readonly pendingWebhookSecrets = new Map<string, { secret: string; url: string | null; expiresAt: number; timer: ReturnType<typeof setTimeout> }>();
  private readonly listeners = new Set<() => void>();
  private readonly notifyChanged: () => void;

  constructor(private readonly options: ConnectorsServiceOptions) {
    const now = options.now ?? (() => Date.now());
    const log = options.log ?? ((message: string, error?: unknown) => console.warn(message, error));
    this.notifyChanged = (): void => { for (const listener of this.listeners) listener(); };
    const changed = this.notifyChanged;
    this.store = new ConnectorStore(options.core, now);
    this.access = new BotAccess({
      store: this.store,
      bots: options.bots,
      ...(options.notify ? { notify: options.notify } : {}),
      deliver: (botId, wake, request) => this.deliverHeld(botId, wake, request),
      changed,
      now,
    });
    this.server = new WebhookServer({ receive: (request) => this.webhooks.receive(request) }, { now, log, ...(options.lanAddresses ? { lanAddresses: options.lanAddresses } : {}) });
    this.webhooks = new WebhookService({
      store: this.store,
      keychain: options.keychain,
      access: this.access,
      bots: options.bots,
      wake: (conversationId, botId, note, from) => this.wake(conversationId, botId, note, from),
      server: () => this.server.status(),
      changed,
      now,
    });
    this.github = new GitHubConnector({ cli: options.gh, store: this.store, now });
    this.githubForge = new GitHubForge(options.gh);
    this.gitlab = new GitLabClient({
      store: this.store,
      keychain: options.keychain,
      tokenReference: (baseUrl) => options.keychain.referenceForConnector("gitlab", baseUrl),
      ...(options.glab ? { glab: options.glab } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      now,
    });
    this.poller = new ForgeEventPoller({
      store: this.store,
      items: { openItems: () => options.items.openItems(), noteFromMoshi: (uid, why, text) => { options.items.noteFromMoshi(uid, why, text); } },
      bots: options.bots,
      access: this.access,
      github: { snapshot: (url, account) => this.githubForge.snapshot(url, account) },
      gitlab: { snapshot: (url) => this.gitlab.snapshot(url), hostFor: (url) => this.gitlab.hostFor(url) },
      ownLogins: (source, host) => this.ownLogins(source, host),
      settings: () => this.store.settings(),
      botSettings: (botId) => this.store.botSettings(botId),
      policyRule: (botId, source) => this.store.policy(botId)[source],
      wake: (conversationId, botId, note, from, replyTo) => this.wake(conversationId, botId, note, from, replyTo),
      ...(options.onForgeEvents ? { onForgeEvents: options.onForgeEvents } : {}),
      now,
      log,
    });
    this.replies = new ForgeReplies({
      store: this.store,
      bots: options.bots,
      mayReply: (botId, source) => this.mayReply(botId, source),
      post: (source, ref, botId, body) => source === "github"
        ? this.githubForge.comment(ref, body, this.store.botSettings(botId).github.account)
        : this.gitlab.note(ref, body),
      log,
    });
    // ---- Chat connectors (Slack, Discord, Linear)
    this.chat = new ChatConnectorsService({
      core: options.core,
      bots: options.bots,
      gateway: options.gateway,
      isolateExternalThreads: options.isolateExternalThreads,
      items: options.items,
      access: this.access,
      policy: (botId) => this.store.policy(botId),
      wake: (conversationId, botId, note, from, onReply, allowed) => {
        const supervisor = this.options.supervisor();
        if (!supervisor) return false;
        supervisor.wakeForItem(conversationId, botId, note, from, onReply, allowed);
        return true;
      },
      heldThreads: () => new Set(this.store.requests({ states: ["waiting"], limit: 200 }).flatMap((request) => request.held.map((wake) => wake.replyTo?.ref ?? ""))),
      keychain: options.keychain,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.socket ? { socket: options.socket } : {}),
      pollMinutes: () => this.store.settings().pollMinutes,
      changed,
      now,
      log,
    });
    // ---- end chat connectors
  }

  /** Something a window or phone showing connectors should read again. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The listener as saved (off unless the user turned it on), PR/MR events, replies; gh's logins read once (no orgs: those wait for Refresh). */
  async start(): Promise<void> {
    this.replies.start();
    this.poller.start();
    this.chat.start();
    void this.github.readAccounts()
      .then(() => { this.notifyChanged(); })
      .catch((error: unknown) => this.options.log?.("读取 gh 登录失败", error));
    void this.gitlab.readAccounts()
      .then(() => { this.notifyChanged(); })
      .catch((error: unknown) => this.options.log?.("读取 glab 登录失败", error));
    await this.server.apply(this.store.settings().webhooks);
  }

  async stop(): Promise<void> {
    for (const id of this.pendingWebhookSecrets.keys()) this.releaseWebhookSecret(id);
    this.poller.stop();
    this.replies.stop();
    this.chat.stop();
    await this.server.stop();
  }

  // ---- Wakes ---------------------------------------------------------------------------------

  private wake(conversationId: string, botId: string, note: string, from: string, replyTo?: ForgeReplyTarget): void {
    const supervisor = this.options.supervisor();
    if (!supervisor) return;
    // The reply goes back only from this wake's own turn: the message it posted, never a later one.
    supervisor.wakeForItem(conversationId, botId, note, from, replyTo ? this.replies.replyHandler(conversationId, botId, replyTo) : undefined);
  }

  /** What a granted request held: the Bot is woken in the item's chat (or its own, if that chat is gone). */
  /** One message a granted request held; false keeps it on the request (it may not run now, or nothing took it). */
  private deliverHeld(botId: string, stored: HeldWake, request: StoredAccessRequest): boolean {
    // A message held before senders were kept with it belongs to the request's own person.
    const held: HeldWake = stored.replyTo && isChatSource(stored.replyTo.source) && !stored.asker && isChatSource(request.source)
      ? { ...stored, asker: { kind: request.source, host: request.host, login: request.login, ...(request.name ? { name: request.name } : {}) } }
      : stored;
    const outcome = this.chat.deliverHeld(botId, held);
    if (outcome === "woke") return true;
    if (outcome === "refused" || outcome === "undelivered") return false;
    if (outcome === "gone") {
      // The thread or connection is gone: the Bot still hears it and answers only in Moshi, while Who can
      // ask takes the sender now and again when the turn starts.
      const asker = held.asker && isChatSource(held.asker.kind) ? { ...held.asker, kind: held.asker.kind } : null;
      const supervisor = this.options.supervisor();
      if (!asker || !supervisor || !this.access.check(botId, asker).allowed) return false;
      const target = this.options.bots.getConversation(held.conversationId) ?? this.options.bots.openDirect(botId);
      supervisor.wakeForItem(target.id, botId, held.note, "Moshi（你刚允许的人）", undefined, () => this.access.check(botId, asker).allowed);
      return true;
    }
    if (!this.options.supervisor()) return false;
    const conversation = this.options.bots.getConversation(held.conversationId) ?? this.options.bots.openDirect(botId);
    const replyTo = held.replyTo && !isChatSource(held.replyTo.source) && this.mayReply(botId, held.replyTo.source) ? held.replyTo as ForgeReplyTarget : undefined;
    this.wake(conversation.id, botId, held.note, `Moshi（${held.replyTo?.source === "gitlab" ? "GitLab" : "GitHub"} 事件，你刚允许的人）`, replyTo);
    return true;
  }

  private mayReply(botId: string, source: AccessSource): boolean {
    if (isChatSource(source)) return this.chat.mayReply(botId, source);
    return this.store.botSettings(botId)[source].replies && this.store.policy(botId)[source] !== "off";
  }

  private ownLogins(source: ForgeSource, host: string): string[] {
    if (source === "github") return this.github.ownLogins(host);
    return this.gitlab.ownLogins(host);
  }

  /** Whether another Bot may hand this one work (its Who can ask). */
  mayHandOff(toBotId: string, fromBotId: string): boolean {
    return this.access.mayHandOff(toBotId, fromBotId);
  }

  // ---- Views ---------------------------------------------------------------------------------

  overview(): ConnectorsOverview {
    return {
      settings: this.store.settings(),
      server: this.server.status(),
      github: this.github.view(),
      gitlab: this.gitlab.hosts(),
      gitlabCli: this.gitlab.cliView(),
      requests: this.access.requests({ waitingOnly: true }),
      lastPoll: this.poller.lastPoll(),
    };
  }

  private directApproval(botId: string): BotConnectorsView["approvalLevel"] {
    const direct = this.options.bots.snapshot().conversations.find((conversation) => conversation.kind === "direct" && conversation.memberIds.includes(botId));
    return direct?.approvalLevel ?? null;
  }

  botView(botIdInput: unknown): BotConnectorsView {
    const botId = this.requireBot(botIdInput).id;
    return {
      botId,
      settings: this.store.botSettings(botId),
      policy: this.store.policy(botId),
      hooks: this.webhooks.hooks(botId),
      requests: this.access.requests({ botId }).slice(0, 30),
      server: this.server.status(),
      github: this.github.view(),
      gitlab: this.gitlab.hosts(),
      gitlabCli: this.gitlab.cliView(),
      approvalLevel: this.directApproval(botId),
    };
  }

  /** What the confirm says before granting a request (the window and the phone show the same). */
  grantFacts(requestIdInput: unknown): BotAccessGrantFacts {
    const requestId = idOf(requestIdInput, "请求");
    const stored = this.store.request(requestId);
    if (!stored) throw new Error("这个请求已不存在");
    const request = publicRequest(stored, this.requireBot(stored.botId).name);
    return botAccessGrantFacts({ request, approvalLevel: this.directApproval(request.botId), replies: this.mayReply(request.botId, request.source) });
  }

  private requireBot(value: unknown): BotRecord {
    const bot = this.options.bots.getBot(idOf(value, "Bot"));
    if (!bot) throw new Error("Bot 不存在");
    return bot;
  }

  async setSettings(input: unknown): Promise<ConnectorsOverview> {
    const value = record(input);
    const current = this.store.settings();
    const webhooks = value.webhooks === undefined ? current.webhooks : { ...current.webhooks, ...record(value.webhooks) };
    const next: ConnectorGlobalSettings = {
      webhooks: webhooks as ConnectorGlobalSettings["webhooks"],
      forgeEvents: typeof value.forgeEvents === "boolean" ? value.forgeEvents : current.forgeEvents,
      pollMinutes: typeof value.pollMinutes === "number" ? value.pollMinutes : current.pollMinutes,
    };
    const saved = this.store.saveSettings(next);
    await this.server.apply(saved.webhooks);
    if (saved.pollMinutes !== current.pollMinutes || saved.forgeEvents !== current.forgeEvents) this.poller.reschedule(saved.forgeEvents && !current.forgeEvents ? 1_000 : saved.pollMinutes * 60_000);
    if (saved.pollMinutes !== current.pollMinutes) this.chat.linear.reschedule(saved.pollMinutes * 60_000);
    for (const listener of this.listeners) listener();
    return this.overview();
  }

  setBotSettings(input: unknown): BotConnectorSettings {
    const value = record(input);
    const botId = this.requireBot(value.botId).id;
    const current = this.store.botSettings(botId);
    const github = value.github === undefined ? current.github : { ...current.github, ...record(value.github) };
    const gitlab = value.gitlab === undefined ? current.gitlab : { ...current.gitlab, ...record(value.gitlab) };
    const next = normalizeBotSettings(botId, { github, gitlab });
    if (next.github.account && !this.github.view().accounts.some((account) => account.host === next.github.account!.host && account.user.toLowerCase() === next.github.account!.user.toLowerCase() && account.source === "keyring")) {
      throw new Error("这个账号不在 gh 的登录里（或是环境变量里的令牌，不能按 Bot 选）。先刷新 GitHub 账号。");
    }
    return this.store.saveBotSettings(next);
  }

  /** Generic secrets live briefly in main for copying; provider secrets remain in the Keychain. */
  private holdWebhookSecret(created: BotWebhookCreated & { secret: string }): BotWebhookCreated {
    if (created.hook.kind !== "generic") return { hook: created.hook };
    const now = (this.options.now ?? Date.now)();
    for (const [id, pending] of this.pendingWebhookSecrets) {
      if (pending.expiresAt <= now) this.releaseWebhookSecret(id);
    }
    if (this.pendingWebhookSecrets.size >= 100) this.releaseWebhookSecret(this.pendingWebhookSecrets.keys().next().value!);
    this.releaseWebhookSecret(created.hook.id);
    const timer = setTimeout(() => this.releaseWebhookSecret(created.hook.id), 10 * 60_000);
    timer.unref?.();
    this.pendingWebhookSecrets.set(created.hook.id, { secret: created.secret, url: created.hook.url, expiresAt: now + 10 * 60_000, timer });
    return { hook: created.hook };
  }

  private releaseWebhookSecret(hookId: string): void {
    const pending = this.pendingWebhookSecrets.get(hookId);
    if (pending) clearTimeout(pending.timer);
    this.pendingWebhookSecrets.delete(hookId);
  }

  private async copyWebhookSecret(input: unknown): Promise<{ copied: true }> {
    const value = record(input);
    const hookId = idOf(value.hookId, "Webhook");
    const hook = this.store.hook(hookId);
    if (hook && hook.kind !== "generic") {
      if (value.kind !== "secret") throw new Error("无效的复制类型 / Invalid copy type");
      const secret = await this.webhooks.providerSecret(hookId);
      const { clipboard } = await import("electron");
      clipboard.writeText(secret);
      return { copied: true };
    }
    const pending = this.pendingWebhookSecrets.get(hookId);
    if (!pending || pending.expiresAt <= (this.options.now ?? Date.now)()) {
      this.releaseWebhookSecret(hookId);
      throw new Error("密钥已清除，请重新生成 / Secret expired; generate a new one");
    }
    if (value.kind !== "secret" && value.kind !== "curl") throw new Error("无效的复制类型 / Invalid copy type");
    if (value.kind === "curl" && !pending.url) throw new Error("Webhook 监听没打开 / Webhook listener is off");
    const text = value.kind === "secret" ? pending.secret : `curl -X POST '${pending.url}' -H 'Authorization: Bearer ${pending.secret}' -H 'Content-Type: application/json' -d '{"hello":"moshi"}'`;
    const { clipboard } = await import("electron");
    clipboard.writeText(text);
    return { copied: true };
  }

  // ---- Handlers ------------------------------------------------------------------------------

  handlers(): Record<string, Handler> {
    return {
      [connectorChannels.overview]: () => this.overview(),
      [connectorChannels.settingsSet]: (input) => this.setSettings(input),
      [connectorChannels.githubRefresh]: async () => {
        const view = await this.github.refresh();
        this.notifyChanged();
        return view;
      },
      [connectorChannels.githubOrgAdd]: (input) => this.github.addOrg(record(input).host, record(input).login),
      [connectorChannels.githubOrgRemove]: (input) => this.github.removeOrg(record(input).host, record(input).login),
      [connectorChannels.gitlabRefresh]: async () => {
        const view = await this.gitlab.readAccounts();
        this.notifyChanged();
        return view;
      },
      [connectorChannels.gitlabHostSave]: (input) => this.gitlab.saveHost(record(input).baseUrl, record(input).token),
      [connectorChannels.gitlabHostRemove]: (input) => this.gitlab.removeHost(record(input).baseUrl),
      [connectorChannels.bot]: (input) => this.botView(record(input).botId),
      [connectorChannels.botSettingsSet]: (input) => this.setBotSettings(input),
      [connectorChannels.accessSet]: (input) => this.access.setPolicy(this.requireBot(record(input).botId).id, record(input)),
      [connectorChannels.accessPersonAdd]: (input) => this.access.addPerson(this.requireBot(record(input).botId).id, record(input)),
      [connectorChannels.accessPersonRemove]: (input) => this.access.removePerson(this.requireBot(record(input).botId).id, record(input)),
      [connectorChannels.accessDecide]: (input) => this.decide(input),
      [connectorChannels.accessFacts]: (input) => this.grantFacts(record(input).requestId),
      [connectorChannels.webhookCreate]: async (input) => this.holdWebhookSecret(await this.webhooks.create(this.requireBot(record(input).botId).id, record(input))),
      [connectorChannels.webhookUpdate]: (input) => this.webhooks.update(idOf(record(input).hookId, "Webhook"), record(input)),
      [connectorChannels.webhookRotate]: async (input) => this.holdWebhookSecret(await this.webhooks.rotate(idOf(record(input).hookId, "Webhook"))),
      [connectorChannels.webhookCopy]: (input) => this.copyWebhookSecret(input),
      [connectorChannels.webhookRelease]: (input) => { this.releaseWebhookSecret(idOf(record(input).hookId, "Webhook")); },
      [connectorChannels.webhookDelete]: (input) => {
        const hookId = idOf(record(input).hookId, "Webhook");
        this.releaseWebhookSecret(hookId);
        return this.webhooks.delete(hookId);
      },
      [connectorChannels.webhookCalls]: (input) => this.webhooks.calls(idOf(record(input).hookId, "Webhook")),
      [connectorChannels.webhookSample]: (input) => this.webhooks.sample(idOf(record(input).hookId, "Webhook"), record(input).body),
      ...this.chat.handlers((value) => this.requireBot(value).id),
    };
  }

  decide(input: unknown): BotAccessRequest {
    const value = record(input);
    if (typeof value.grant !== "boolean") throw new Error("请选择允许或拒绝");
    let expectedHeld: number | undefined;
    if (value.expectedHeld !== undefined) {
      if (typeof value.expectedHeld !== "number" || !Number.isSafeInteger(value.expectedHeld) || value.expectedHeld < 0) {
        throw new Error("无效的留言数量校验");
      }
      expectedHeld = value.expectedHeld;
    }
    if (value.requireWaiting !== undefined && typeof value.requireWaiting !== "boolean") {
      throw new Error("无效的状态校验选项");
    }
    return this.access.decide(idOf(value.requestId, "请求"), value.grant, {
      ...(expectedHeld !== undefined ? { expectedHeld } : {}),
      ...(value.requireWaiting !== undefined ? { requireWaiting: value.requireWaiting } : {}),
    });
  }
}
