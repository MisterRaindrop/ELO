import { botChannels } from "../../shared/bot-contracts";
import type { HostRecord } from "../../shared/contracts";
import { coreHostId } from "../../shared/execution-contracts";
import type { RepoRuleDraft, RepoRuleEvent } from "../../shared/repo-rules";
import { isLocalHost } from "../../shared/session-keeper";
import type { BotItemStore } from "../bots/BotItemStore";
import type { BotRepository } from "../bots/BotRepository";
import { ConnectorsService } from "../connectors/connectors-service";
import { GitHubCli } from "../connectors/github-cli";
import { GitLabCli } from "../connectors/gitlab-cli";
import { RepoRulePoller, createGitHubRepoRuleReader, createGitLabRepoRuleReader } from "../connectors/repo-rule-poller";
import { RepoRuleStore } from "../connectors/repo-rule-store";
import type { CoreDatabase } from "../core/database";
import type { BotSupervisor } from "../executions/BotSupervisor";
import type { HostStore, KeychainService } from "../hosts";
import { fetchWithMainHttpClient } from "../network/http-client";
import { createProxiedChatSocketFactory } from "../network/proxied-websocket";
import type { KeychainSshRunner } from "../remote";
import { hostRoutedRunner, type LocalCommandRunner } from "../remote/local-runner";
import { HostCommandRunner } from "../workbench/git-actions/host-command";

export async function resolveLocalCliHost(hostStore: Pick<HostStore, "list">, localUser: string | undefined): Promise<HostRecord> {
  return (await hostStore.list()).find((host) => isLocalHost(host, localUser)) ?? {
    id: coreHostId, displayName: "本机", address: "127.0.0.1", sshPort: 22, username: localUser ?? "", authKind: "ssh-agent",
    preferredTransport: "ssh", createdAt: "", updatedAt: "",
  };
}

interface ConnectorsOptions {
  coreDatabase: CoreDatabase;
  botRepository: BotRepository;
  botItems: BotItemStore;
  keychain: KeychainService;
  sshRunner: KeychainSshRunner;
  localCommands: LocalCommandRunner;
  localUser: string | undefined;
  localCliHost(): Promise<HostRecord>;
  getSupervisor(): BotSupervisor | undefined;
  notifyBot: NonNullable<ConstructorParameters<typeof ConnectorsService>[0]["notify"]>;
}

export function createConnectors({
  coreDatabase, botRepository, botItems, keychain, sshRunner, localCommands, localUser, localCliHost, getSupervisor, notifyBot,
}: ConnectorsOptions): ConnectorsService {
  const localCliCommands = new HostCommandRunner(hostRoutedRunner(sshRunner, localCommands, (host) => host.id === coreHostId || isLocalHost(host, localUser)));
  const localGh = new GitHubCli({ commands: localCliCommands, host: localCliHost });
  const localGlab = new GitLabCli({ commands: localCliCommands, host: localCliHost });
  return new ConnectorsService({
    core: coreDatabase,
    bots: botRepository,
    items: botItems,
    supervisor: getSupervisor,
    gh: localGh,
    glab: localGlab,
    keychain,
    notify: notifyBot,
    fetch: fetchWithMainHttpClient,
    socket: createProxiedChatSocketFactory(),
  });
}

interface RepoRuleOptions {
  coreDatabase: CoreDatabase;
  botRepository: BotRepository;
  connectorsService: ConnectorsService;
  localCommands: LocalCommandRunner;
  localCliHost(): Promise<HostRecord>;
  getSupervisor(): BotSupervisor | undefined;
  handlers: Record<string, (input: unknown) => unknown>;
  emitAutomationChanged(): void;
}

export function registerRepoRules({
  coreDatabase, botRepository, connectorsService, localCommands, localCliHost, getSupervisor, handlers, emitAutomationChanged,
}: RepoRuleOptions) {
  const repoRuleStore = new RepoRuleStore(coreDatabase);
  const repoRuleAbort = new AbortController();
  const repoRuleGh = new GitHubCli({
    host: localCliHost,
    commands: new HostCommandRunner({ run: (host, argv, options) => localCommands.run(host, argv, { ...options, signal: repoRuleAbort.signal }) }),
  });
  let repoRuleTimer: ReturnType<typeof setTimeout> | undefined;
  const repoRuleWork = new Set<Promise<unknown>>();
  const repoRulePoller = new RepoRulePoller({
    store: repoRuleStore,
    botExists: (botId) => !!botRepository.getBot(botId),
    conversations: botRepository,
    canAutoReply: (rule) => rule.autoReply && connectorsService.store.botSettings(rule.botId)[rule.source].replies,
    signal: repoRuleAbort.signal,
    access: connectorsService.access,
    ownLogins: (source, host) => source === "github" ? connectorsService.github.ownLogins(host) : connectorsService.gitlab.ownLogins(host),
    githubReader: createGitHubRepoRuleReader(repoRuleGh, {
      accountFor: (rule) => connectorsService.store.botSettings(rule.botId).github.account,
      mentionFor: (rule) => connectorsService.store.botSettings(rule.botId).github.account?.user ?? botRepository.getBot(rule.botId)?.name,
    }),
    gitlabReader: createGitLabRepoRuleReader({
      client: connectorsService.gitlab,
      fetch: fetchWithMainHttpClient,
    }),
    wake: (input) => {
      const supervisor = getSupervisor();
      if (repoRuleAbort.signal.aborted || !supervisor) throw new Error("Bot 仓库规则服务已停止。");
      const { rule, onReply, allowed } = input;
      // As with ForgeReplies, only the plain message captured by this wake's own turn may go out.
      supervisor.wakeWithNote(rule.conversationId, rule.botId, {
        from: "Moshi（仓库规则）", allowed,
        get text() { return input.prompt; },
        onReply: onReply ? (message) => {
          if (!message || message.conversationId !== rule.conversationId || message.sender !== "bot" || message.senderBotId !== rule.botId || message.meta
            || !message.text.trim() || message.text.trim() === "（没有回复）" || repoRuleAbort.signal.aborted) return;
          const work = onReply(message.text);
          repoRuleWork.add(work);
          void work.catch((error: unknown) => console.error("仓库规则回复失败", error)).finally(() => repoRuleWork.delete(work));
        } : undefined,
      });
    },
    reply: async (rule, event, text) => {
      const settings = connectorsService.store.botSettings(rule.botId);
      if (repoRuleAbort.signal.aborted || !botRepository.getBot(rule.botId) || !settings[rule.source].replies
        || connectorsService.store.policy(rule.botId)[rule.source] === "off") return;
      const place = `${event.repo}${event.source === "github" ? "#" : "!"}${event.prNumber}`;
      try {
        // RepoRulePoller already redacts the reply and adds the same marker as ForgeReplies.
        const id = event.source === "github"
          ? await connectorsService.githubForge.comment(event.prUrl, text, settings.github.account)
          : await connectorsService.gitlab.note(event.prUrl, text);
        if (repoRuleAbort.signal.aborted) return;
        if (id) connectorsService.store.notePosted(event.source, event.prUrl, id);
        botRepository.appendMessage({ conversationId: rule.conversationId, sender: "system", text: `已把这条回复发到 ${place}。` });
      } catch (error) {
        if (repoRuleAbort.signal.aborted) return;
        botRepository.appendMessage({ conversationId: rule.conversationId, sender: "system", text: `没能把回复发到 ${place}：${error instanceof Error ? error.message : String(error)}` });
      }
    },
  });
  const checkRepoRules = async (id?: string): Promise<RepoRuleEvent[]> => {
    if (repoRuleAbort.signal.aborted) throw new Error("Bot 仓库规则服务已停止。");
    const work = id === undefined ? repoRulePoller.tick() : repoRulePoller.runRuleNow(id);
    repoRuleWork.add(work);
    try { return await work; }
    finally { repoRuleWork.delete(work); if (!repoRuleAbort.signal.aborted) emitAutomationChanged(); }
  };
  const repoRules = {
    list: (botId?: string) => repoRuleStore.list(botId),
    save: (draft: RepoRuleDraft) => {
      if (!botRepository.getBot(draft.botId)) throw new Error("Bot 不存在");
      const conversationId = draft.conversationId || botRepository.openDirect(draft.botId).id;
      const conversation = botRepository.getConversation(conversationId);
      if (!conversation?.memberIds.includes(draft.botId)) throw new Error("Bot 不在这个会话中");
      const saved = repoRuleStore.save({ ...draft, conversationId });
      emitAutomationChanged();
      return saved;
    },
    delete: (id: string) => { repoRuleStore.delete(id); emitAutomationChanged(); },
    runNow: (id: string) => checkRepoRules(id),
  };
  const repoRuleId = (input: unknown): string => {
    const id = typeof input === "string" ? input : (input as { id?: unknown } | undefined)?.id;
    if (typeof id !== "string" || !id.trim()) throw new Error("仓库规则 ID 无效");
    return id;
  };
  handlers[botChannels.repoRulesList] = (input) => repoRules.list((input as { botId?: string } | undefined)?.botId);
  handlers[botChannels.repoRulesSave] = (input) => repoRules.save(input as RepoRuleDraft);
  handlers[botChannels.repoRulesDelete] = (input) => repoRules.delete(repoRuleId(input));
  handlers[botChannels.repoRulesRunNow] = (input) => repoRules.runNow(repoRuleId(input));
  const scheduleRepoRulePoll = (): void => {
    if (repoRuleAbort.signal.aborted) return;
    repoRuleTimer = setTimeout(() => {
      repoRuleTimer = undefined;
      void checkRepoRules().catch((error: unknown) => console.error("仓库规则检查失败", error)).finally(scheduleRepoRulePoll);
    }, (connectorsService.store.settings().pollMinutes || 5) * 60_000);
    repoRuleTimer.unref();
  };
  const stopRepoRulePolling = async () => {
    repoRuleAbort.abort();
    clearTimeout(repoRuleTimer);
    repoRuleTimer = undefined;
    // Already posted replies get a bounded grace period. Late completions skip local writes.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([Promise.allSettled(repoRuleWork), new Promise<void>((resolve) => { timer = setTimeout(resolve, 5_000); })]);
    } finally { clearTimeout(timer); }
  };
  function pruneDeletedBots(): void {
    for (const rule of repoRuleStore.list()) {
      if (!botRepository.getBot(rule.botId)) repoRuleStore.deleteByBot(rule.botId);
    }
  }

  return { repoRules, scheduleRepoRulePoll, stopRepoRulePolling, pruneDeletedBots };
}
