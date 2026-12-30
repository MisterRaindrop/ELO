import { localizePlugin } from "../../../shared/plugins/plugin-language";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { Language } from "../../../shared/contracts";
import { botChannels, type BotConversationRecord, type BotScheduleDraft, type BotScheduleRecord, type BotWorkspaceSnapshot } from "../../../shared/bot-contracts";
import { pluginChannels, type PluginSummary } from "../../../shared/plugins/plugin-ipc";
import type { BotClient } from "../bot/bot-client";
import { ScheduleDialog } from "../bot/ExecutionViews";
import { confirmAction } from "../components/ConfirmSheet";
import { SettingsIcon } from "./settings-icons";
import { SettingsMenu } from "./SettingsMenu";

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");

const copy = {
  "zh-CN": {
    bot: "Bot 自动推进",
    botHint: "到点后按普通对话方式进入队列；每次仍经过方案、批准和验收。计划属于某个 Bot 对话。",
    reading: "正在读取…",
    none: "还没有自动推进计划。",
    noConversations: "先建一个 Bot 对话，再给它加自动推进计划。",
    create: "新建计划",
    daily: (time: string, zone: string) => `每天 ${time} · ${zone}`,
    interval: (minutes: number) => `每 ${minutes} 分钟`,
    disabled: "已停用",
    next: (time: string) => `下次 ${time}`,
    last: (time: string) => `上次 ${time}`,
    runNow: "立即运行",
    edit: "编辑",
    enable: "启用",
    disable: "停用",
    open: "打开对话",
    remove: "删除",
    removeConfirm: "删除这个自动推进计划？",
    actions: (name: string) => `${name} 的操作`,
    started: (name: string) => `已开始：${name}`,
    plugins: "插件定时任务",
    pluginsHint: "插件自带的定时任务；插件停用时不运行。",
    noPluginSchedules: "没有插件定时任务。",
    pluginOff: "插件已停用",
    ran: (title: string) => `已运行：${title}`,
    runStates: { pending: "等待中", running: "运行中", retry_wait: "失败，等待重试", succeeded: "成功", failed: "失败", skipped: "已跳过" } as Record<string, string>,
    unknownConversation: "（对话已删除）",
  },
  en: {
    bot: "Bot auto-progress",
    botHint: "When due, a plan joins the queue like a normal message; every run still goes through plan, approval and checks. Each plan belongs to a Bot conversation.",
    reading: "Reading…",
    none: "No auto-progress plans yet.",
    noConversations: "Start a Bot conversation first, then give it a plan.",
    create: "New plan",
    daily: (time: string, zone: string) => `Daily ${time} · ${zone}`,
    interval: (minutes: number) => `Every ${minutes} min`,
    disabled: "Off",
    next: (time: string) => `Next ${time}`,
    last: (time: string) => `Last ${time}`,
    runNow: "Run now",
    edit: "Edit",
    enable: "Turn on",
    disable: "Turn off",
    open: "Open conversation",
    remove: "Delete",
    removeConfirm: "Delete this auto-progress plan?",
    actions: (name: string) => `Actions for ${name}`,
    started: (name: string) => `Started: ${name}`,
    plugins: "Plugin schedules",
    pluginsHint: "Schedules that come with plugins; they do not run while the plugin is off.",
    noPluginSchedules: "No plugin schedules.",
    pluginOff: "Plugin is off",
    ran: (title: string) => `Ran: ${title}`,
    runStates: { pending: "Pending", running: "Running", retry_wait: "Failed, retrying", succeeded: "Succeeded", failed: "Failed", skipped: "Skipped" } as Record<string, string>,
    unknownConversation: "(conversation deleted)",
  },
} as const;

/** The record as a draft, to save it again with one thing changed. */
function draftOf(schedule: BotScheduleRecord, change: Partial<BotScheduleDraft>): BotScheduleDraft {
  return {
    id: schedule.id, conversationId: schedule.conversationId, name: schedule.name, prompt: schedule.prompt, kind: schedule.kind,
    ...(schedule.kind === "daily" ? { localTime: schedule.localTime, timeZone: schedule.timeZone } : { intervalMinutes: schedule.intervalMinutes }),
    enabled: schedule.enabled, retryLimit: schedule.retryLimit, retryInitialMinutes: schedule.retryInitialMinutes, retryMaxMinutes: schedule.retryMaxMinutes,
    misfirePolicy: schedule.misfirePolicy, misfireGraceMinutes: schedule.misfireGraceMinutes, notifyOnFailure: schedule.notifyOnFailure,
    ...change,
  };
}

export interface AutomationSettingsPageProps {
  language: Language;
  client: BotClient;
  plugins?: readonly PluginSummary[];
  onPluginsChange?(plugins: PluginSummary[]): void;
  onOpenConversation?(conversationId: string): void;
}

/** 设置 › 自动化: every Bot auto-progress plan and plugin schedule, with what the Bot's own dialog can do. */
export function AutomationSettingsPage({ language, client, plugins = [], onPluginsChange, onOpenConversation }: AutomationSettingsPageProps): React.JSX.Element {
  const t = copy[language];
  const [snapshot, setSnapshot] = useState<BotWorkspaceSnapshot>();
  const [dialog, setDialog] = useState<{ conversationId: string; scheduleId?: string; creating?: boolean }>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string }>();

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const next = await client.snapshot();
      if (next && Array.isArray(next.conversations)) setSnapshot(next);
    } catch (error) {
      setMessage({ error: true, text: errorText(error) });
    }
  }, [client]);
  useEffect(() => {
    void refresh();
    return client.onChanged(() => void refresh());
  }, [client, refresh]);

  const conversations = useMemo(() => snapshot?.conversations ?? [], [snapshot]);
  const conversationById = useMemo(() => new Map(conversations.map((conversation) => [conversation.id, conversation])), [conversations]);
  const conversationName = (id: string): string => conversationById.get(id)?.name ?? t.unknownConversation;
  const schedules = snapshot?.schedules ?? [];
  const time = (iso?: string): string => iso ? new Date(iso).toLocaleString(language === "zh-CN" ? "zh-CN" : "en-US", { hour12: false, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";

  const run = async (work: () => Promise<unknown>, done?: string): Promise<boolean> => {
    setBusy(true);
    setMessage(undefined);
    try {
      await work();
      if (done) setMessage({ error: false, text: done });
      await refresh();
      return true;
    } catch (error) {
      setMessage({ error: true, text: errorText(error) });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const pluginSchedules = plugins.map((plugin) => localizePlugin(plugin, language)).flatMap((plugin) => plugin.error ? [] : plugin.schedules.map((schedule) => ({ plugin, schedule })));
  const defaultConversationId = conversations[0]?.id || "";
  const dialogConversation: BotConversationRecord | undefined = dialog ? conversationById.get(dialog.conversationId) : undefined;
  const conversationOptions = useMemo(() => conversations.map((conversation) => ({ id: conversation.id, name: conversation.name })), [conversations]);

  return (
    <>
      <div className="settings-section-heading">
        <div>
          <h3 className="settings-section-title">{t.bot}</h3>
          <p className="settings-hint">{t.botHint}</p>
        </div>
        {conversations.length ? (
          <div className="settings-page-title__actions">
            <button type="button" className="settings-button settings-button--primary" disabled={!defaultConversationId} onClick={() => setDialog({ conversationId: defaultConversationId, creating: true })}><SettingsIcon name="plus" />{t.create}</button>
          </div>
        ) : null}
      </div>
      <div className="settings-box">
        {!snapshot ? <p className="settings-list__empty">{t.reading}</p>
          : schedules.length === 0 ? <p className="settings-list__empty">{conversations.length ? t.none : t.noConversations}</p>
            : schedules.map((schedule) => {
              const hasConversation = conversationById.has(schedule.conversationId);
              return (
              <div key={schedule.id} className="settings-row" role="group" aria-label={schedule.name}>
                <span>
                  <strong>{schedule.name}</strong>
                  <small>
                    {conversationName(schedule.conversationId)} · {schedule.kind === "daily" ? t.daily(schedule.localTime ?? "", schedule.timeZone) : t.interval(schedule.intervalMinutes ?? 0)}
                    {schedule.enabled && schedule.nextRunAt ? ` · ${t.next(time(schedule.nextRunAt))}` : ""}
                    {schedule.lastRunAt ? ` · ${t.last(time(schedule.lastRunAt))}` : ""}
                  </small>
                  {schedule.lastError ? <small className="settings-list__error">{schedule.lastError}</small> : null}
                </span>
                {schedule.enabled ? null : <span className="settings-chip">{t.disabled}</span>}
                <button type="button" className="settings-button settings-button--small" disabled={busy || !hasConversation}
                  onClick={() => void run(() => client.invoke(botChannels.scheduleRun, schedule.id), t.started(schedule.name))}>{t.runNow}</button>
                <SettingsMenu label={t.actions(schedule.name)} items={[
                  ...(hasConversation ? [
                    { text: t.edit, onSelect: () => setDialog({ conversationId: schedule.conversationId, scheduleId: schedule.id }) },
                    { text: schedule.enabled ? t.disable : t.enable, onSelect: () => void run(() => client.invoke(botChannels.scheduleSave, draftOf(schedule, { enabled: !schedule.enabled }))) },
                  ] : []),
                  ...(hasConversation && onOpenConversation ? [{ text: t.open, onSelect: () => onOpenConversation(schedule.conversationId) }] : []),
                  { text: t.remove, danger: true, onSelect: () => {
                    void (async () => {
                      if (await confirmAction({ message: t.removeConfirm, danger: true })) {
                        await run(() => client.invoke(botChannels.scheduleDelete, schedule.id));
                      }
                    })();
                  } },
                ]} />
              </div>
              );
            })}
      </div>

      <h3 className="settings-section-title">{t.plugins}</h3>
      <p className="settings-hint">{t.pluginsHint}</p>
      <div className="settings-box">
        {pluginSchedules.length === 0 ? <p className="settings-list__empty">{t.noPluginSchedules}</p> : pluginSchedules.map(({ plugin, schedule }) => (
          <div key={`${plugin.key}/${schedule.id}`} className="settings-row" role="group" aria-label={`${plugin.name} · ${schedule.title}`}>
            <span>
              <strong>{schedule.title}</strong>
              <small>
                {plugin.name} · {t.last(time(schedule.lastRunAt))}{schedule.lastState ? (language === "en" ? ` (${t.runStates[schedule.lastState] ?? schedule.lastState})` : `（${t.runStates[schedule.lastState] ?? schedule.lastState}）`) : ""}
                {schedule.nextRunAt ? ` · ${t.next(time(schedule.nextRunAt))}` : ""}
              </small>
              {schedule.lastError ? <small className="settings-list__error">{schedule.lastError}</small> : null}
            </span>
            {plugin.enabled ? (
              <button type="button" className="settings-button settings-button--small" disabled={busy}
                onClick={() => void run(async () => {
                  const result = await window.moshi.invoke<unknown>(pluginChannels.runSchedule, { key: plugin.key, scheduleId: schedule.id });
                  if (Array.isArray(result)) onPluginsChange?.(result as PluginSummary[]);
                }, t.ran(schedule.title))}>{t.runNow}</button>
            ) : <span className="settings-chip">{t.pluginOff}</span>}
          </div>
        ))}
      </div>
      {message ? <p className={message.error ? "dialog-error" : "settings-list__note"} role={message.error ? "alert" : "status"}>{message.text}</p> : null}

      {dialog && dialogConversation ? (
        // The Bot's own dialog; its Escape closes it, not the settings page.
        <div onKeyDown={(event) => {
          if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          setDialog(undefined);
        }}>
          <ScheduleDialog
            key={`${dialogConversation.id}:${dialog.scheduleId ?? (dialog.creating ? "new" : "list")}`}
            conversationId={dialogConversation.id}
            conversationOptions={dialog.creating ? conversationOptions : undefined}
            initialScheduleId={dialog.scheduleId}
            initialCreating={dialog.creating}
            language={language}
            outputLabel={dialogConversation.name}
            schedules={schedules.filter((schedule) => schedule.conversationId === dialogConversation.id)}
            onCancel={() => setDialog(undefined)}
            onSave={(draft) => void run(() => client.invoke(botChannels.scheduleSave, draft)).then((saved) => { if (saved) setDialog(undefined); })}
            onDelete={(id) => {
              void (async () => {
                if (await confirmAction({ message: t.removeConfirm, danger: true })) {
                  await run(() => client.invoke(botChannels.scheduleDelete, id));
                }
              })();
            }}
            onRun={(id) => void run(() => client.invoke(botChannels.scheduleRun, id))}
          />
        </div>
      ) : null}
    </>
  );
}
