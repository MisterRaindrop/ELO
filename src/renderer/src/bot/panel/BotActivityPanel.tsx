// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// A Bot's activity tab: what comes up next (automation runs, snoozed items coming back, its next look
// around), its look-around setting with 现在看看, what it did lately, and its background runs.
import { useEffect, useRef, useState } from "react";
import type { Language } from "../../../../shared/contracts";
import { LOOK_AROUND_EVERY_CHOICES, type LookAroundEvery, type LookAroundView } from "../../../../shared/bot-look-around";
import { botViewChannels, type BotActivityEntry, type BotActivityRead, type BotAutomationRow, type BotBackgroundRun, type BotUpcomingRow } from "../../../../shared/bot-views";
import { WorkerStateIcon } from "./BotChatTreeRows";
import { agoText, panelCopy, upcomingText, type PanelCopy } from "./panel-copy";
import { useBotRead, type BotPanelClient } from "./use-bot-read";

export interface BotActivityActions {
  openConversation(conversationId: string): void;
  openItem(input: { botId: string; uid: string; conversationId: string }): void;
}

export interface BotActivityPanelProps {
  client: BotPanelClient;
  botId: string;
  actions: BotActivityActions;
  language?: Language;
  onRunAutomation?(row: BotAutomationRow): Promise<void> | void;
  onToggleAutomation?(row: BotAutomationRow, enabled: boolean): Promise<void> | void;
  onOpenSchedules?(conversationId?: string): void;
  onOpenConnectors?(): void;
}

const AUTOMATION_COPY = {
  "zh-CN": {
    title: "自动化",
    empty: "还没有自动化。",
    sources: { schedule: "计划", repo_rule: "仓库规则", webhook: "Webhook" },
    enabled: "已启用",
    paused: "已暂停",
    run: "立即运行",
    check: "立即检查",
    edit: "编辑",
    enable: "启用",
    disable: "停用",
    schedules: "计划设置",
    connectors: "连接器设置",
    addSchedule: "添加计划",
    addConnector: "添加连接器",
    nextRun: "下次运行 ",
    lastRun: "上次执行：",
    neverRun: "尚未运行",
    success: "成功",
    actionFailed: "操作失败。",
  },
  en: {
    title: "Automations",
    empty: "No automations yet.",
    sources: { schedule: "Schedule", repo_rule: "Repository rule", webhook: "Webhook" },
    enabled: "Enabled",
    paused: "Paused",
    run: "Run now",
    check: "Check now",
    edit: "Edit",
    enable: "Enable",
    disable: "Disable",
    schedules: "Schedule settings",
    connectors: "Connector settings",
    addSchedule: "Add schedule",
    addConnector: "Add connector",
    nextRun: "Next run ",
    lastRun: "Last run: ",
    neverRun: "No runs yet",
    success: "Succeeded",
    actionFailed: "Action failed.",
  },
};

const AUTOMATION_PILL = { padding: "1px 6px", borderRadius: 999, background: "var(--bot-fill)" };
const ENABLED_AUTOMATION_PILL = { ...AUTOMATION_PILL, color: "var(--bot-running-text)", background: "var(--bot-running-soft)" };

/** Background runs shown before 显示更多. */
const HISTORY_FIRST = 5;

function ActivitySection({ title, count, children, action }: { title: string; count?: number; children: React.ReactNode; action?: React.ReactNode }): React.JSX.Element {
  return (
    <section className="bot-panel-section" aria-label={title}>
      <div className="bot-panel-section__head">
        <h4 className="bot-panel-heading">{title}{count ? <span className="bot-panel-heading__count">{count}</span> : null}</h4>
        {action}
      </div>
      {children}
    </section>
  );
}

function ActivityRow({ icon, title, meta, detail, onOpen }: { icon: React.ReactNode; title: string; meta?: string; detail?: string; onOpen?: () => void }): React.JSX.Element {
  return (
    <button type="button" className="bot-panel-row" disabled={!onOpen} onClick={onOpen}>
      <span className="bot-panel-row__icon">{icon}</span>
      <span className="bot-panel-row__copy">
        <span className="bot-panel-row__title"><span>{title}</span>{meta ? <small className="bot-panel-row__meta">{meta}</small> : null}</span>
        {detail ? <span className="bot-panel-row__detail">{detail}</span> : null}
      </span>
    </button>
  );
}

const glyph = (text: string, kind: string): React.JSX.Element => <span className={`bot-panel-glyph bot-panel-glyph--${kind}`} aria-hidden="true">{text}</span>;

function upcomingRow(t: PanelCopy, row: BotUpcomingRow, now: number, language: Language | undefined, botId: string, actions: BotActivityActions): React.JSX.Element {
  const when = upcomingText(row.at, now, language);
  switch (row.kind) {
    case "schedule":
      return <ActivityRow key={row.key} icon={glyph("◷", row.retry ? "warn" : "plain")} title={row.retry ? t.retryRun(row.name) : t.scheduleRun(row.name)} meta={when} onOpen={() => actions.openConversation(row.conversationId)} />;
    case "snooze":
      return <ActivityRow key={row.key} icon={glyph("⏰", "plain")} title={t.snoozeBack(row.number, row.title)} meta={when} onOpen={() => actions.openItem({ botId, uid: row.uid, conversationId: row.conversationId })} />;
    case "look-around":
      return <ActivityRow key={row.key} icon={glyph("◎", "plain")} title={t.nextLook} meta={when} />;
  }
}

function feedRow(t: PanelCopy, entry: BotActivityEntry, now: number, language: Language | undefined, botId: string, actions: BotActivityActions): React.JSX.Element {
  const ago = agoText(entry.at, now, language);
  switch (entry.kind) {
    case "worker": {
      const state = entry.state === "done" ? t.done : entry.state === "failed" ? t.failed : entry.state === "stopped" ? t.stopped
        : entry.state === "needs-you" ? t.waiting : entry.state === "unreachable" ? t.unreachable : t.workerStarted;
      return <ActivityRow key={entry.key} icon={<WorkerStateIcon worker={{ state: entry.state }} />} title={entry.title} meta={ago}
        detail={[state, entry.automation ? t.automation(entry.automation) : undefined].filter(Boolean).join(" · ")} onOpen={() => actions.openConversation(entry.conversationId)} />;
    }
    case "run":
      return <ActivityRow key={entry.key} icon={glyph("◷", entry.state === "failed" || entry.state === "retry_wait" ? "warn" : "plain")} title={t.scheduleRun(entry.name)} meta={ago}
        detail={[t.scheduleStates[entry.state] ?? entry.state, entry.error].filter(Boolean).join(" · ")} onOpen={() => actions.openConversation(entry.conversationId)} />;
    case "item":
      return <ActivityRow key={entry.key} icon={glyph("#", "plain")} title={`#${entry.number} ${entry.title}`} meta={ago}
        detail={`${t.by[entry.by] ?? entry.by} ${t.itemEvent[entry.event] ?? entry.event}`} onOpen={() => actions.openItem({ botId, uid: entry.uid, conversationId: entry.conversationId })} />;
    case "look":
      return <ActivityRow key={entry.key} icon={glyph("◎", entry.error ? "warn" : entry.changes > 0 ? "on" : "plain")} title={t.lookEntry} meta={ago}
        detail={entry.error ?? (entry.baseline ? t.lookBaseline : t.lookResult(entry.changes, entry.posted))}
        {...(entry.conversationId ? { onOpen: () => actions.openConversation(entry.conversationId!) } : {})} />;
  }
}

function historyRow(t: PanelCopy, run: BotBackgroundRun, now: number, language: Language | undefined, actions: BotActivityActions): React.JSX.Element {
  return <ActivityRow key={run.key} icon={glyph(run.kind === "automation" ? "◷" : run.kind === "look-around" ? "◎" : "✧", run.state === "failed" ? "warn" : "plain")}
    title={run.name} meta={agoText(run.at, now, language)} detail={[t.runStates[run.state] ?? run.state, run.detail].filter(Boolean).join(" · ")}
    {...(run.conversationId ? { onOpen: () => actions.openConversation(run.conversationId!) } : {})} />;
}

function AutomationRow({ row, now, language, onRunAutomation, onToggleAutomation, onOpenSchedules, onActionComplete }:
  Pick<BotActivityPanelProps, "language" | "onRunAutomation" | "onToggleAutomation" | "onOpenSchedules"> & {
    row: BotAutomationRow;
    now: number;
    onActionComplete(): void;
  }): React.JSX.Element {
  const copy = AUTOMATION_COPY[language ?? "zh-CN"];
  const locked = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const perform = async (action: () => Promise<void> | void): Promise<void> => {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await action();
      onActionComplete();
    } catch (reason) {
      setError((reason instanceof Error ? reason.message : String(reason)) || copy.actionFailed);
    } finally {
      locked.current = false;
      setBusy(false);
    }
  };

  const run = onRunAutomation && row.source !== "webhook" ? () => onRunAutomation(row) : undefined;
  const runDisabled = busy || (row.source === "repo_rule" && !row.enabled);
  const toggle = onToggleAutomation ? () => onToggleAutomation(row, !row.enabled) : undefined;
  const edit = onOpenSchedules && row.source === "schedule" && row.conversationId
    ? () => onOpenSchedules(row.conversationId) : undefined;
  const state = row.lastState ?? (row.lastError ? "failed" : "idle");
  const status = state === "idle" ? undefined : state === "succeeded" ? copy.success : panelCopy(language).runStates[state];
  const lastTime = row.lastRunAt !== undefined ? agoText(row.lastRunAt, now, language) : undefined;
  const lastRun = status ?? lastTime;
  const errorSummary = row.lastError?.replace(/\s+/gu, " ").trim();
  const summary = errorSummary ? (language === "en" ? ` (${errorSummary})` : `（${errorSummary}）`) : "";
  const receipt = [
    (lastRun ? `${copy.lastRun}${lastRun}` : copy.neverRun) + summary,
    status ? lastTime : undefined,
  ].filter(Boolean).join(" · ");

  return (
    <article className="bot-panel-row" aria-label={row.name} aria-busy={busy}>
      <div className="bot-panel-row__copy">
        <div className="bot-panel-row__title">
          <small className="bot-panel-row__meta" style={AUTOMATION_PILL}>{copy.sources[row.source]}</small>
          <span title={row.name}>{row.name}</span>
          <small className="bot-panel-row__meta" style={row.enabled ? ENABLED_AUTOMATION_PILL : AUTOMATION_PILL}>{row.enabled ? copy.enabled : copy.paused}</small>
        </div>
        <span className="bot-panel-row__detail" title={`${row.triggerLabel} · ${row.target}`}>
          <span>{row.triggerLabel}</span> · <span>{row.target}</span>
        </span>
        {row.nextRunAt !== undefined ? <span className="bot-panel-row__detail">{copy.nextRun}{upcomingText(row.nextRunAt, now, language)}</span> : null}
        <span className={`bot-panel-row__detail${state === "failed" ? " bot-panel-note--error" : ""}`} title={receipt}>{receipt}</span>
        {run || toggle || edit ? (
          <div className="bot-panel-look__row" style={{ marginTop: 3 }}>
            {run ? <button type="button" className="bot-panel-button settings-button settings-button--small" disabled={runDisabled} onClick={() => void perform(run)}>{row.source === "repo_rule" ? copy.check : copy.run}</button> : null}
            {toggle ? <button type="button" className="bot-panel-button settings-button settings-button--small" disabled={busy} onClick={() => void perform(toggle)}>{row.enabled ? copy.disable : copy.enable}</button> : null}
            {edit ? <button type="button" className="bot-panel-button settings-button settings-button--small" onClick={edit}>{copy.edit}</button> : null}
          </div>
        ) : null}
        {error ? <p className="bot-panel-note bot-panel-note--error" role="alert" style={{ margin: 0, overflowWrap: "anywhere" }}>{error}</p> : null}
      </div>
    </article>
  );
}

export function LookAroundSettings({ client, botId, view, language, onSaved }: {
  client: BotPanelClient;
  botId: string;
  view: LookAroundView;
  language?: Language;
  /** The setting was saved, or a look ended: what comes up next may have moved. */
  onSaved?(view?: LookAroundView): void;
}): React.JSX.Element {
  const t = panelCopy(language);
  const [setting, setSetting] = useState(view.setting);
  const [focus, setFocus] = useState(view.setting.focus);
  const [notice, setNotice] = useState<string>();
  const [error, setError] = useState<string>();
  const [looking, setLooking] = useState(false);
  // A read from Core (another window, the phone) wins, but not over the focus being typed.
  useEffect(() => { setSetting(view.setting); }, [view.setting]);
  useEffect(() => { setFocus(view.setting.focus); }, [view.setting.focus]);
  const save = (patch: Partial<{ on: boolean; every: LookAroundEvery; weekdaysOnly: boolean; focus: string }>): void => {
    setError(undefined);
    setSetting((current) => ({ ...current, ...patch }));
    void client.invoke<LookAroundView>(botViewChannels.lookAroundSave, { botId, patch }).then((saved) => {
      setSetting(saved.setting);
      onSaved?.(saved);
    }, (reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)));
  };
  const lookNow = (): void => {
    setLooking(true);
    setNotice(undefined);
    setError(undefined);
    void client.invoke<{ started: true; changes: number; posted: boolean } | { refused: string }>(botViewChannels.lookAroundNow, { botId }).then((outcome) => {
      setNotice("refused" in outcome ? t.lookRefused[outcome.refused] ?? outcome.refused : t.lookResult(outcome.changes, outcome.posted));
      onSaved?.();
    }, (reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason))).finally(() => setLooking(false));
  };
  const now = Date.now();
  const status = [
    view.lastLookedAt ? t.lastLooked(agoText(view.lastLookedAt, now, language)) : t.neverLooked,
    setting.on && view.nextAt !== undefined ? t.nextLooking(upcomingText(view.nextAt, now, language)) : setting.on ? undefined : t.lookOff,
  ].filter(Boolean).join(" · ");
  return (
    <div className="bot-panel-look">
      <p className="bot-panel-note">{t.lookAroundHint}</p>
      <label className="bot-panel-look__row bot-panel-look__toggle">
        <span>{t.lookOn}</span>
        <input type="checkbox" className="bot-settings__switch" checked={setting.on} onChange={(event) => save({ on: event.target.checked })} />
      </label>
      <label className="bot-panel-look__row">
        <span>{t.lookEvery}</span>
        <select value={setting.every} disabled={!setting.on} onChange={(event) => save({ every: event.target.value as LookAroundEvery })}>
          {LOOK_AROUND_EVERY_CHOICES.map((choice) => <option key={choice} value={choice}>{t.everyLabels[choice]}</option>)}
        </select>
      </label>
      <label className="bot-panel-look__row bot-panel-look__toggle">
        <span>{t.lookWeekdays}</span>
        <input type="checkbox" className="bot-settings__switch" checked={setting.weekdaysOnly} disabled={!setting.on} onChange={(event) => save({ weekdaysOnly: event.target.checked })} />
      </label>
      <label className="bot-panel-look__focus">
        <span>{t.lookFocus}</span>
        <input type="text" value={focus} maxLength={500} placeholder={t.lookFocusPlaceholder}
          onChange={(event) => setFocus(event.target.value)}
          onBlur={() => { if (focus.trim() !== setting.focus) save({ focus: focus.trim() }); }}
          onKeyDown={(event) => { if (event.key === "Enter") (event.target as HTMLInputElement).blur(); }} />
      </label>
      <div className="bot-panel-look__foot">
        <small>{status}</small>
        <button type="button" className="bot-panel-button settings-button settings-button--small" disabled={looking || view.running} onClick={lookNow}>{looking || view.running ? t.looking : t.lookNow}</button>
      </div>
      {notice ? <p className="bot-panel-note" role="status">{notice}</p> : null}
      {error ? <p className="bot-panel-note bot-panel-note--error" role="alert">{error}</p> : null}
    </div>
  );
}

export function BotActivityPanel({
  client, botId, actions, language, onRunAutomation, onToggleAutomation, onOpenSchedules, onOpenConnectors,
}: BotActivityPanelProps): React.JSX.Element {
  const t = panelCopy(language);
  const read = useBotRead<BotActivityRead>(client, botViewChannels.activity, { botId });
  const [allHistory, setAllHistory] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  // "今天 16:00" and "5 分钟前" roll over with the clock; a minute is fine-grained enough.
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const activity = read.data;
  if (!activity) {
    return (
      <div className="bot-panel-activity">
        {read.state === "failed"
          ? <p className="bot-panel-note">{t.readFailed} <button type="button" className="bot-panel-link" onClick={read.retry}>{t.retry}</button></p>
          : <p className="bot-panel-note">{t.loading}</p>}
      </div>
    );
  }
  const history = allHistory ? activity.history : activity.history.slice(0, HISTORY_FIRST);
  const automations = activity.automationRows;
  const copy = AUTOMATION_COPY[language ?? "zh-CN"];
  return (
    <div className="bot-panel-activity">
      <ActivitySection title={t.upNext} count={activity.upcoming.length}>
        {activity.upcoming.length ? activity.upcoming.map((row) => upcomingRow(t, row, now, language, botId, actions)) : <p className="bot-panel-note">{t.upNextEmpty}</p>}
      </ActivitySection>
      {automations ? (
        <ActivitySection title={copy.title} count={automations.length}>
          {automations.length ? automations.map((row) => (
            <AutomationRow key={`${row.source}:${row.id}`} row={row} now={now} language={language}
              onRunAutomation={onRunAutomation} onToggleAutomation={onToggleAutomation} onOpenSchedules={onOpenSchedules} onActionComplete={read.retry} />
          )) : <p className="bot-panel-note">{copy.empty}</p>}
          {onOpenSchedules || onOpenConnectors ? (
            <div className="bot-panel-note" style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {onOpenSchedules ? <button type="button" className="bot-panel-link" onClick={() => onOpenSchedules()}>{automations.length ? copy.schedules : copy.addSchedule}</button> : null}
              {onOpenConnectors ? <button type="button" className="bot-panel-link" onClick={() => onOpenConnectors()}>{automations.length ? copy.connectors : copy.addConnector}</button> : null}
            </div>
          ) : null}
        </ActivitySection>
      ) : null}
      <ActivitySection title={t.lookAround}>
        <LookAroundSettings client={client} botId={botId} view={activity.lookAround} onSaved={read.retry} {...(language ? { language } : {})} />
      </ActivitySection>
      <ActivitySection title={t.recent}>
        {activity.feed.length ? activity.feed.map((entry) => feedRow(t, entry, now, language, botId, actions)) : <p className="bot-panel-note">{t.recentEmpty}</p>}
      </ActivitySection>
      <ActivitySection title={t.history} count={activity.history.length}>
        {history.length ? history.map((run) => historyRow(t, run, now, language, actions)) : <p className="bot-panel-note">{t.historyEmpty}</p>}
        {activity.history.length > HISTORY_FIRST ? (
          <div className="bot-panel-paging">
            <button type="button" onClick={() => setAllHistory(!allHistory)}>{allHistory ? t.fewer : t.showMore(activity.history.length - HISTORY_FIRST)}</button>
          </div>
        ) : null}
      </ActivitySection>
    </div>
  );
}
