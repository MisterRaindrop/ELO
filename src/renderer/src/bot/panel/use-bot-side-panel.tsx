// A Bot chat's side panel: a toggle in the chat's header and the panel beside the chat, with the Bot's
// chats and the Agent executions each started (对话), and its activity, up next and look around (动态).
// In a group it shows one member at a time. It lies over the items panel when both are open; the
// items toggle brings that one forward again.
import { useEffect, useMemo, useState } from "react";
import { botChannels, type BotConversationRecord, type BotRecord, type BotScheduleRecord } from "../../../../shared/bot-contracts";
import type { BotChatTreeWorker } from "../../../../shared/bot-chat-tree";
import { connectorChannels } from "../../../../shared/bot-connectors";
import type { BotAutomationRow } from "../../../../shared/bot-views";
import type { HostSnapshot, Language } from "../../../../shared/contracts";
import { coreHostId, executionChannels } from "../../../../shared/execution-contracts";
import type { RepoRuleRecord } from "../../../../shared/repo-rules";
import { confirmAction } from "../../components/ConfirmSheet";
import { activeLanguage } from "../../locale";
import { requestBotItem } from "../items/use-bot-items-panel";
import { BotActivityPanel, type BotActivityActions } from "./BotActivityPanel";
import { BotChatsPanel } from "./BotChatsPanel";
import type { BotChatRowActions } from "./BotChatTreeRows";
import { panelCopy } from "./panel-copy";
import type { BotPanelClient } from "./use-bot-read";
import "./bot-panel.css";

export type BotSidePanelTab = "chats" | "activity";

type OpenSession = (hostId: string, sessionId: string) => boolean;

export function openBotWorkerSession(worker: BotChatTreeWorker, onOpenSession?: OpenSession): boolean {
  return worker.transport === "tmux" && Boolean(worker.sessionId && onOpenSession?.(worker.hostId, worker.sessionId));
}

async function runAutomation(client: BotPanelClient, row: BotAutomationRow): Promise<void> {
  if (row.source === "schedule") await client.invoke(botChannels.scheduleRun, row.id);
  else if (row.source === "repo_rule") await client.invoke(botChannels.repoRulesRunNow, { id: row.id });
}

async function toggleAutomation(client: BotPanelClient, botId: string, row: BotAutomationRow, enabled: boolean, language?: Language): Promise<void> {
  const en = activeLanguage(language) === "en";
  switch (row.source) {
    case "schedule": {
      const schedules = await client.invoke<BotScheduleRecord[]>(botChannels.scheduleList, { conversationId: row.conversationId });
      const schedule = schedules.find((entry) => entry.id === row.id);
      if (!schedule) throw new Error(en ? "Schedule does not exist" : "自动推进计划不存在");
      await client.invoke(botChannels.scheduleSave, { ...schedule, enabled });
      break;
    }
    case "repo_rule": {
      const rules = await client.invoke<RepoRuleRecord[]>(botChannels.repoRulesList, { botId });
      const rule = rules.find((entry) => entry.id === row.id);
      if (!rule) throw new Error(en ? "Repository rule does not exist" : "仓库规则不存在");
      await client.invoke(botChannels.repoRulesSave, { ...rule, enabled });
      break;
    }
    case "webhook":
      await client.invoke(connectorChannels.webhookUpdate, { hookId: row.id, enabled });
      break;
  }
}

export function useBotSidePanel({ client, language, conversation, members, hosts, onOpenConversation, onOpenSession, onOpenSchedules, onOpenConnectors }: {
  client: BotPanelClient;
  language?: Language;
  /** The conversation shown (a thread's parent when a thread is open), or none. */
  conversation: BotConversationRecord | undefined;
  members: readonly BotRecord[];
  hosts: readonly HostSnapshot[];
  /** Opens a conversation, or a task thread inside its conversation. */
  onOpenConversation(conversationId: string): void;
  /** Opens a terminal session; false when it is not in the sidebar. */
  onOpenSession?: OpenSession;
  onOpenSchedules(conversationId?: string): void;
  onOpenConnectors(bot: BotRecord): void;
}): { toggle: React.JSX.Element | null; panel: React.JSX.Element | null } {
  const t = panelCopy(language);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<BotSidePanelTab>("chats");
  const [memberId, setMemberId] = useState<string>();
  const lead = conversation?.kind === "group" ? members.find((bot) => bot.id === conversation.leadBotId) : undefined;
  const bot = members.find((candidate) => candidate.id === memberId) ?? lead ?? members[0];
  // The items toggle brings the items panel forward.
  useEffect(() => {
    if (!open) return;
    const onClick = (event: MouseEvent): void => {
      if (!(event.target instanceof Element) || !event.target.closest(".bot-items-toggle")) return;
      setOpen(false);
      // The items panel under this one stays open: the press only brings it forward.
      if (document.querySelector(".bot-items-panel")) event.stopPropagation();
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [open]);

  const chatActions = useMemo<BotChatRowActions>(() => ({
    openChat: (chatId) => onOpenConversation(chatId),
    openWorker: (worker, chatId) => {
      if (!openBotWorkerSession(worker, onOpenSession)) onOpenConversation(chatId);
    },
    stopWorker: (worker) => {
      void (async () => {
        if (!(await confirmAction({ message: t.stopConfirm, danger: true }))) return;
        void client.invoke(executionChannels.cancel, worker.key).catch(() => undefined);
      })();
    },
    hostName: (hostId) => (hostId === coreHostId ? undefined : hosts.find((host) => host.host.id === hostId)?.host.displayName ?? hostId),
  }), [client, hosts, onOpenConversation, onOpenSession, t]);
  const activityActions = useMemo<BotActivityActions>(() => ({
    openConversation: onOpenConversation,
    openItem: (input) => {
      // The items panel opens at the item once its conversation shows.
      setOpen(false);
      requestBotItem(input);
      onOpenConversation(input.conversationId);
    },
  }), [onOpenConversation]);

  if (!conversation || !bot) return { toggle: null, panel: null };
  return {
    toggle: (
      <button type="button" className="bot-toolbar-button bot-panel-toggle" aria-label={t.openPanel} title={open ? t.closePanel : t.openPanel} aria-pressed={open} onClick={() => setOpen(!open)}>
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <path d="M1.5 8h3l1.8-4.5 3.4 9 1.8-4.5h3" />
        </svg>
      </button>
    ),
    panel: open ? (
      <aside className="bot-panel" aria-label={`${t.panel} · ${bot.name}`} onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); setOpen(false); } }}>
        <header className="bot-panel__header">
          <div className="bot-panel__tabs" role="tablist" aria-label={t.panel}>
            <button type="button" role="tab" aria-selected={tab === "chats"} className={tab === "chats" ? "is-active" : undefined} onClick={() => setTab("chats")}>{t.tabChats}</button>
            <button type="button" role="tab" aria-selected={tab === "activity"} className={tab === "activity" ? "is-active" : undefined} onClick={() => setTab("activity")}>{t.tabActivity}</button>
          </div>
          {members.length > 1 ? (
            <select className="bot-panel__member" aria-label={t.member} value={bot.id} onChange={(event) => setMemberId(event.target.value)}>
              {members.map((member) => <option key={member.id} value={member.id}>{member.name}</option>)}
            </select>
          ) : <strong className="bot-panel__name">{bot.name}</strong>}
          <button type="button" className="bot-panel__close" aria-label={t.closePanel} title={t.closePanel} onClick={() => setOpen(false)}>×</button>
        </header>
        <div className="bot-panel__body" role="tabpanel">
          {tab === "chats"
            ? <BotChatsPanel key={bot.id} client={client} botId={bot.id} actions={chatActions} {...(language ? { language } : {})} />
            : <BotActivityPanel key={bot.id} client={client} botId={bot.id} actions={activityActions} language={language}
                onRunAutomation={(row) => runAutomation(client, row)}
                onToggleAutomation={(row, enabled) => toggleAutomation(client, bot.id, row, enabled, language)}
                onOpenSchedules={onOpenSchedules}
                onOpenConnectors={() => onOpenConnectors(bot)}
              />}
        </div>
      </aside>
    ) : null,
  };
}
