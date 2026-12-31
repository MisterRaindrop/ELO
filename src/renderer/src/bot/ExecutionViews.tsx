import "../markdown/rich-text.css";
import { Fragment, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isBuiltinAgent, terminalAgentLabel } from "../../../shared/agent-catalog";
import ReactMarkdown, { defaultUrlTransform, type UrlTransform } from "react-markdown";
import { ChatFileOpener, routeChatLink } from "../chat/chat-file-links";
import remarkGfm from "remark-gfm";
import type { Root } from "mdast";
import { visit } from "unist-util-visit";
import { createCodeBlockDecorator, incrementalMarkdown, markdownChildren, markdownParseDelay, type MarkdownStream } from "./incremental-markdown";
import { copyTextToClipboard } from "../autopilot/autopilot-client";
import type { HostSnapshot, Language, SessionRecord } from "../../../shared/contracts";
import { activeLanguage, localeTag } from "../locale";
import type { LiveTmux } from "./live-tmux";
import { InlineTextEdit } from "../InlineTextEdit";
import type { BotMessageRecord, BotRecord, BotScheduleDraft, BotScheduleRecord, BotScheduleRunRecord, LeadLevel } from "../../../shared/bot-contracts";
import { isKeptSession } from "../../../shared/session-keeper";
import {
  coreHostId,
  executionStateLabel,
  isActiveExecution,
  verificationKind,
  type AgentBackendDescription,
  type ApprovalRecord,
  type AgentRuntimeEvent,
  type ExecutionRecord,
  type ExecutionReportFormat,
  type TakeoverTarget,
} from "../../../shared/execution-contracts";

export function executionLocation(execution: ExecutionRecord): { cwd?: string; hostId: string; branch?: string } {
  // Older snapshots used cwd for the worktree path.
  const worktree = execution.worktree as (ExecutionRecord["worktree"] & { cwd?: string }) | undefined;
  return { cwd: worktree?.cwd || worktree?.path || execution.cwd, hostId: execution.hostId, branch: worktree?.branch };
}

/** Running and waiting counts for the 运行中心 entry: what is moving now, and what needs the user. */
export function runtimeCounts(executions: readonly ExecutionRecord[]): { running: number; waiting: number } {
  let running = 0;
  let waiting = 0;
  for (const execution of executions) {
    if (!isActiveExecution(execution) || execution.state === "queued") continue;
    if (execution.state === "waiting_user" || execution.state === "waiting_approval") waiting += 1;
    else running += 1;
  }
  return { running, waiting };
}

/** What a runtime row can do besides showing itself; each is offered only when the parent passes it. */
export interface RuntimeRowActions {
  /** Where the execution lives, e.g. "testa、testb协作组 · testb". */
  labelOf?(execution: ExecutionRecord): string | undefined;
  onOpenConversation?(execution: ExecutionRecord): void;
  onOpenDiff?(execution: ExecutionRecord): void;
  onResume?(id: string): void;
  onStop?(id: string): void;
  onDecideApproval?(approval: ApprovalRecord, approve: boolean): void;
}

function localizedExecutionState(execution: Pick<ExecutionRecord, "state" | "waitingFor">, en: boolean): string {
  if (!en) return executionStateLabel(execution);
  switch (execution.state) {
    case "queued": return "Queued";
    case "understanding": return "Understanding context";
    case "waiting_user":
      return execution.waitingFor === "plan" ? "Waiting for plan confirmation"
        : execution.waitingFor === "choice" ? "Waiting for your choice"
          : execution.waitingFor === "paused" ? "Paused"
            : "Waiting for your reply";
    case "waiting_approval": return "Waiting for approval";
    case "running": return "Running";
    case "reconnecting": return "Reconnecting";
    case "verifying": return "Verifying";
    case "done": return "Done";
    case "failed": return "Failed";
    case "cancelled": return "Cancelled";
  }
}

export function RuntimeCenterDialog({
  executions, schedules, runs, approvals = [], busy, language, onCancel, onEdit, onMove, onRunNext, onLoadEvents, onExport,
  labelOf, onOpenConversation, onOpenDiff, onResume, onStop, onDecideApproval,
}: {
  executions: readonly ExecutionRecord[];
  schedules: readonly BotScheduleRecord[];
  runs: readonly BotScheduleRunRecord[];
  approvals?: readonly ApprovalRecord[];
  busy?: boolean;
  language?: Language;
  onCancel(): void;
  onEdit(id: string, goal: string): void;
  onMove(id: string, beforeId?: string): void;
  onRunNext(id: string): void;
  onLoadEvents(id: string): Promise<AgentRuntimeEvent[]>;
  onExport(id: string, format: ExecutionReportFormat): void;
} & RuntimeRowActions): React.JSX.Element {
  const lang = activeLanguage(language);
  const en = lang === "en";
  const locale = localeTag(lang);
  const { queued, active, recent } = useMemo(() => ({
    queued: executions.filter((execution) => execution.state === "queued")
      .sort((a, b) => (a.queueOrder ?? 0) - (b.queueOrder ?? 0)),
    active: executions.filter((execution) => isActiveExecution(execution) && execution.state !== "queued"),
    recent: executions.filter((execution) => !isActiveExecution(execution)).slice(0, 30),
  }), [executions]);
  const [selected, setSelected] = useState<string>();
  const [events, setEvents] = useState<AgentRuntimeEvent[]>([]);
  const [loadingEvents, setLoadingEvents] = useState(false);
  const pollSelected = executions.some((execution) => execution.id === selected && isActiveExecution(execution));
  const dialogRef = useRef<HTMLElement>(null);
  const inspect = (id: string): void => {
    setSelected(id);
  };
  // Focus moves into the sheet when it opens and goes back to where it came from when it closes,
  // unless the user has since put it somewhere else on purpose.
  useLayoutEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    const dialog = dialogRef.current;
    dialog?.querySelector<HTMLElement>(".bot-runtime-row__copy, footer button")?.focus();
    return () => {
      const focused = document.activeElement;
      if (opener?.isConnected && (!focused || focused === document.body || dialog?.contains(focused))) opener.focus();
    };
  }, []);
  // ↑/↓ walk the rows as in a source list; Home/End jump to the ends.
  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>): void => {
    if (event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "Tab") {
      // A modal sheet: Tab wraps inside it, so keys never reach a live terminal behind it.
      const focusable = [...(dialogRef.current?.querySelectorAll<HTMLElement>("button:not([disabled]), textarea, input, select, [tabindex]:not([tabindex='-1'])") ?? [])];
      const first = focusable[0];
      const last = focusable.at(-1);
      if (!first || !last) return;
      if (event.shiftKey ? document.activeElement === first : document.activeElement === last) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const rows = [...(dialogRef.current?.querySelectorAll<HTMLElement>(".bot-runtime-row__copy") ?? [])];
    if (!rows.length) return;
    event.preventDefault();
    const at = rows.findIndex((row) => row.parentElement?.contains(document.activeElement));
    const next = event.key === "Home" ? 0
      : event.key === "End" ? rows.length - 1
        : event.key === "ArrowDown" ? (at + 1) % rows.length
          : at <= 0 ? rows.length - 1 : at - 1;
    rows[next].focus();
  };
  const rowActions = useMemo((): RuntimeRowActions => ({ labelOf, onOpenConversation, onOpenDiff, onResume, onStop, onDecideApproval }),
    [labelOf, onDecideApproval, onOpenConversation, onOpenDiff, onResume, onStop]);
  useEffect(() => {
    if (!selected) return;
    let current = true;
    let reading = false;
    const load = (first = false): void => {
      // A slow read is not joined by another every second.
      if (reading) return;
      reading = true;
      if (first) setLoadingEvents(true);
      // Events are only ever appended: the same count and the same first and last event is the same list,
      // kept as is so the dialog does not re-render every second for nothing.
      void onLoadEvents(selected).then((value) => {
        if (current) setEvents((previous) => previous.length === value.length && previous[0]?.id === value[0]?.id
          && previous.at(-1)?.id === value.at(-1)?.id ? previous : value);
      }).finally(() => {
        reading = false;
        if (current && first) setLoadingEvents(false);
      });
    };
    load(true);
    const timer = pollSelected ? window.setInterval(() => load(), 1_000) : undefined;
    return () => { current = false; if (timer !== undefined) window.clearInterval(timer); };
    // onLoadEvents is an IPC wrapper recreated by the parent; only the selected
    // execution and its active/terminal state restart event reads.
  }, [selected, pollSelected]);
  // The queued message being edited in its row.
  const [editing, setEditing] = useState<string>();
  const [editNotice, setEditNotice] = useState<string>();
  useEffect(() => {
    // The message started (or left the queue) while being edited: its field is gone, so say so.
    if (!editing || queued.some((execution) => execution.id === editing)) return;
    const gone = executions.find((execution) => execution.id === editing);
    setEditing(undefined);
    setEditNotice(en
      ? `${gone?.target ?? "This message"} has already started running; your edit was not saved.`
      : `${gone?.target ?? "这条消息"} 已经开始执行，修改没有保存。`);
  }, [editing, en, queued, executions]);
  return (
    <div className="bot-modal-backdrop bot-modal-backdrop--standalone" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel(); }}>
      <section ref={dialogRef} className="bot-runtime-center" role="dialog" aria-modal="true" aria-label={en ? "Runtime Center" : "运行中心"} onKeyDown={onKeyDown}>
        <header><div><small>Bot Core</small><h2>{en ? "Runtime Center" : "运行中心"}</h2><p>{en ? "View queues, active tasks, schedules, and execution history in one place." : "统一查看队列、正在推进的任务、自动计划与历史证据。"}</p></div><button type="button" aria-label={en ? "Close" : "关闭"} onClick={onCancel}>×</button></header>
        <div className="bot-runtime-center__summary">
          <span><strong>{active.length}</strong> {en ? "Running" : "正在运行"}</span><span><strong>{queued.length}</strong> {en ? "Queued" : "排队"}</span>
          <span><strong>{schedules.filter((schedule) => schedule.enabled).length}</strong> {en ? "active schedules" : "个计划启用"}</span>
          <span><strong>{active.filter((execution) => execution.state === "waiting_user" || execution.state === "waiting_approval").length}</strong> {en ? "Waiting" : "等待处理"}</span>
        </div>
        <div className="bot-runtime-center__body">
          <main>
            <section><h3>{en ? "Running" : "正在运行"}</h3>{active.length ? active.map((execution) => <RuntimeRow
              key={execution.id}
              execution={execution}
              approval={execution.state === "waiting_approval" ? approvals.find((approval) => approval.executionId === execution.id && !approval.decision) : undefined}
              busy={busy}
              en={en}
              actions={rowActions}
              onInspect={inspect}
              onExport={onExport}
            />) : <p className="bot-runtime-empty">{en ? "No running tasks" : "当前没有运行中的任务"}</p>}</section>
            <section><h3>{en ? "Message queue" : "消息队列"}</h3>{editNotice ? <p className="bot-runtime-empty" role="status">{editNotice}</p> : null}{queued.length ? queued.map((execution, index) => <article className="bot-runtime-row" key={execution.id}>
              {editing === execution.id ? (
                <InlineTextEdit
                  className="bot-runtime-row__edit"
                  label={en ? "Edit queued message" : "修改排队消息"}
                  value={execution.goal}
                  multiline
                  onSave={(goal) => { setEditing(undefined); onEdit(execution.id, goal); }}
                  onCancel={() => setEditing(undefined)}
                />
              ) : <button className="bot-runtime-row__copy" type="button" onClick={() => inspect(execution.id)}><strong>{execution.target}</strong><small>{rowContext(execution, labelOf)}{execution.goal}</small></button>}
              <span className="bot-runtime-row__actions">
                <button type="button" disabled={busy || index === 0} onClick={() => onMove(execution.id, queued[index - 1]?.id)}>{en ? "Move up" : "上移"}</button>
                <button type="button" disabled={busy || index === queued.length - 1} onClick={() => onMove(execution.id, queued[index + 2]?.id)}>{en ? "Move down" : "下移"}</button>
                <button type="button" disabled={busy} onClick={() => { setEditNotice(undefined); setEditing(execution.id); }}>{en ? "Edit" : "编辑"}</button>
                <button type="button" disabled={busy || index === 0} onClick={() => onRunNext(execution.id)}>{en ? "Run next" : "下一条"}</button>
                {onStop ? <button type="button" disabled={busy} onClick={() => onStop(execution.id)}>{en ? "Cancel" : "取消"}</button> : null}
                {onOpenConversation ? <button type="button" onClick={() => onOpenConversation(execution)}>{en ? "Open chat" : "打开对话"}</button> : null}
              </span>
            </article>) : <p className="bot-runtime-empty">{en ? "Queue is empty" : "队列为空"}</p>}</section>
            <section>
              <h3>{en ? "Recently finished" : "最近完成"}</h3>
              {recent.length ? recent.map((execution) => (
                <RuntimeRow key={execution.id} execution={execution} en={en} actions={rowActions} onInspect={inspect} onExport={onExport} />
              )) : <p className="bot-runtime-empty">{en ? "No recently finished tasks" : "暂无最近完成记录"}</p>}
            </section>
          </main>
          <aside>
            <section><h3>{en ? "Schedules" : "自动计划"}</h3>{schedules.length ? schedules.map((schedule) => {
              const latest = runs.find((run) => run.scheduleId === schedule.id);
              return <article className="bot-runtime-schedule" key={schedule.id}><strong>{schedule.name}</strong><small>{schedule.enabled ? (en ? "Enabled" : "已启用") : (en ? "Disabled" : "已停用")} · {latest ? runStateLabel(latest.state, en) : (en ? "Never run" : "尚未运行")}</small>{schedule.enabled && schedule.nextRunAt ? <small>{en ? "Next run: " : "下次运行："}<time dateTime={schedule.nextRunAt}>{new Date(schedule.nextRunAt).toLocaleString(locale, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", timeZone: schedule.timeZone })}</time> · {schedule.timeZone}</small> : null}{latest?.error ? <em>{latest.error}</em> : null}</article>;
            }) : <p className="bot-runtime-empty">{en ? "No schedules yet" : "暂无自动计划"}</p>}</section>
            <section className="bot-runtime-events"><h3>{en ? "Live events" : "实时事件"}</h3>{loadingEvents ? <p>{en ? "Loading…" : "正在读取…"}</p> : selected ? events.length ? events.map((event) => <article key={event.id}><i data-source={event.source} /><span><strong>{event.title ?? event.type}</strong><small>{new Date(event.at).toLocaleTimeString(locale)} · {event.source}{event.detail ? ` · ${event.detail}` : ""}</small></span></article>) : <p>{en ? "No Agent events recorded yet" : "还没有记录到 Agent 事件"}</p> : <p>{en ? "Select a task to view tool calls, approvals, and completion events" : "选择一个任务查看工具调用、批准和结束事件"}</p>}</section>
          </aside>
        </div>
        <footer><button type="button" onClick={onCancel}>{en ? "Close" : "关闭"}</button></footer>
      </section>
    </div>
  );
}

function rowContext(execution: ExecutionRecord, labelOf: RuntimeRowActions["labelOf"]): string {
  const label = labelOf?.(execution);
  return label ? `${label} · ` : "";
}

function runKindBadge(execution: ExecutionRecord, en: boolean): string | undefined {
  if (execution.runKind === "worker") return en ? "Worker" : "后台 Worker";
  if (execution.runKind === "task") return en ? "Task" : "长任务";
  return undefined;
}

function pauseReasonBadge(execution: ExecutionRecord, en: boolean): string | undefined {
  if (!execution.pauseReason) return undefined;
  switch (execution.pauseReason) {
    case "checkpoint": return en ? "Checkpoint" : "检查点暂停";
    case "connector": return en ? "Needs connector" : "等待连接器";
    case "approval": return en ? "Needs approval" : "等待审批";
    case "budget_exhausted": return en ? "Budget exhausted" : "预算耗尽";
    case "usage_limit": return en ? "Usage limit" : "用量上限";
    default: return execution.pauseReason;
  }
}

function RuntimeRow({ execution, approval, busy, en, actions, onInspect, onExport }: {
  execution: ExecutionRecord;
  /** The permission request this execution is waiting on, offered right here. */
  approval?: ApprovalRecord;
  busy?: boolean;
  en: boolean;
  actions: RuntimeRowActions;
  onInspect(id: string): void;
  onExport(id: string, format: ExecutionReportFormat): void;
}): React.JSX.Element {
  const { labelOf, onOpenConversation, onOpenDiff, onResume, onStop, onDecideApproval } = actions;
  const kindLabel = runKindBadge(execution, en);
  const pauseLabel = pauseReasonBadge(execution, en);
  return <article className="bot-runtime-row">
    <button className="bot-runtime-row__copy" type="button" onClick={() => onInspect(execution.id)}>
      <strong>
        {execution.target} · {localizedExecutionState(execution, en)}
        {kindLabel ? <em className="bot-runtime-row__kind"> · {kindLabel}</em> : null}
        {pauseLabel ? <em className="bot-runtime-row__pause"> · {pauseLabel}</em> : null}
      </strong>
      <small>{rowContext(execution, labelOf)}{execution.goal}</small>
      {approval ? <code className="bot-runtime-row__approval">{approval.command}</code> : null}
    </button>
    <span className="bot-runtime-row__actions">
      {approval && onDecideApproval ? <>
        <button type="button" className="bot-runtime-row__primary" disabled={busy} onClick={() => onDecideApproval(approval, true)}>{en ? "Allow" : "允许"}</button>
        <button type="button" disabled={busy} onClick={() => onDecideApproval(approval, false)}>{en ? "Deny" : "拒绝"}</button>
      </> : null}
      {onOpenConversation ? <button type="button" onClick={() => onOpenConversation(execution)}>{en ? "Open chat" : "打开对话"}</button> : null}
      {onOpenDiff && executionLocation(execution).cwd ? <button type="button" onClick={() => onOpenDiff(execution)}>{en ? "View diff" : "查看 Diff"}</button> : null}
      {execution.state === "waiting_user" && execution.waitingFor === "paused" && onResume ? (
        <button type="button" disabled={busy} onClick={() => onResume(execution.id)}>{en ? "Resume" : "继续推进"}</button>
      ) : null}
      {isActiveExecution(execution) && onStop ? <button type="button" disabled={busy} onClick={() => onStop(execution.id)}>{en ? "Stop" : "停止"}</button> : null}
      <button type="button" onClick={() => onExport(execution.id, "markdown")}>Markdown</button><button type="button" onClick={() => onExport(execution.id, "json")}>JSON</button>
    </span>
  </article>;
}

function runStateLabel(state: BotScheduleRunRecord["state"], en: boolean): string {
  return (en
    ? { pending: "Pending", running: "Starting", dispatched: "Running", retry_wait: "Waiting to retry", succeeded: "Succeeded", failed: "Failed", skipped: "Skipped" }
    : { pending: "等待执行", running: "正在启动", dispatched: "推进中", retry_wait: "等待重试", succeeded: "成功", failed: "失败", skipped: "已跳过" } as const)[state];
}

export interface TakeoverOption extends TakeoverTarget {
  hostName: string;
  name: string;
  detail: string;
  busyWith?: ExecutionRecord;
  /** A tmux session on the host that is not a Moshi connection yet; picking it adds one. */
  /** A session not added to Moshi yet; `kind` "moshi" for a daemon session, else tmux. */
  add?: { hostId: string; name: string; kind?: "tmux" | "moshi" };
  /** Why this connection cannot be taken over (shown greyed out). */
  disabled?: string;
}

const runtimeTextZh: Partial<Record<SessionRecord["runtimeState"], string>> = {
  working: "工作中",
  waiting: "等待批准",
  idle: "空闲",
};
const runtimeTextEn: Partial<Record<SessionRecord["runtimeState"], string>> = {
  working: "Working",
  waiting: "Waiting for approval",
  idle: "Idle",
};

export function takeoverOptions(
  hosts: readonly HostSnapshot[],
  executions: readonly ExecutionRecord[],
  live: LiveTmux = {},
  language?: Language,
): TakeoverOption[] {
  const en = activeLanguage(language) === "en";
  const runtimeText = en ? runtimeTextEn : runtimeTextZh;
  return hosts.flatMap(({ host, sessions, runtimeState }) => {
    // Daemon sessions are supervised like tmux ones.
    const tmux = sessions.filter(isKeptSession);
    const added: TakeoverOption[] = tmux.map((session) => {
      const busyWith = executions.find((execution) => isActiveExecution(execution)
        && execution.hostId === host.id && execution.sessionId === session.id);
      // Claude's and Codex's hooks name them as before; another catalog Agent goes by its product name.
      const agent = (isBuiltinAgent(session.agentType) ? session.agentType : terminalAgentLabel(session.agentType) ?? session.agentType) ?? (session.hookState ? undefined : (en ? "No hook detected" : "未检测到钩子"));
      const state = session.hookState ? runtimeText[session.runtimeState] : runtimeState === "online" ? undefined : (en ? "Host offline" : "主机离线");
      return {
        hostId: host.id,
        sessionId: session.id,
        hostName: host.displayName,
        name: session.displayName ?? session.remoteSessionId,
        detail: [agent, state, session.cwd].filter(Boolean).join(" · "),
        ...(busyWith ? { busyWith } : {}),
      };
    });
    const listed = live[host.id];
    // A connection to "work:1" or "work:0.1" already covers the tmux session "work".
    const known = new Set(tmux.flatMap((session) => [session.tmuxPane, session.remoteSessionId]
      .filter((target): target is string => Boolean(target))
      .map((target) => `${session.provider}:${target.split(":")[0]}`)));
    const discovered: TakeoverOption[] = Array.isArray(listed)
      ? listed.filter((entry) => !known.has(`${entry.backend ?? "tmux"}:${entry.name}`)).map((entry) => ({
        hostId: host.id,
        sessionId: `${entry.backend ?? "tmux"}:${entry.name}`,
        hostName: host.displayName,
        name: entry.name,
        detail: [en ? "Not yet added to ELO; added automatically when selected" : "尚未添加到 ELO，选中后自动添加", entry.attachedClients > 0 ? (en ? "Terminal attached" : "有终端连着") : undefined].filter(Boolean).join(" · "),
        add: { hostId: host.id, name: entry.name, ...(entry.backend === "moshi" ? { kind: "moshi" as const } : {}) },
      }))
      : [];
    const shells: TakeoverOption[] = sessions.filter((session) => session.provider === "shell").map((session) => ({
      hostId: host.id,
      sessionId: session.id,
      hostName: host.displayName,
      name: session.displayName ?? session.remoteSessionId,
      detail: "",
      disabled: en ? "Plain shell connection; Bots can only take over tmux or background process sessions" : "普通 shell 连接，Bot 只能接管 tmux 或后台进程会话",
    }));
    return [...added, ...discovered, ...shells];
  });
}

/** One line per host that is still being asked or could not list its tmux sessions. */
export function liveTmuxNotes(hosts: readonly HostSnapshot[], live: LiveTmux, language?: Language): string[] {
  const en = activeLanguage(language) === "en";
  return hosts.flatMap(({ host }) => {
    const listed = live[host.id];
    if (listed === "loading") return [en ? `Loading tmux sessions on ${host.displayName}…` : `正在读取 ${host.displayName} 上的 tmux 会话…`];
    if (listed && !Array.isArray(listed)) return [en ? `Failed to load tmux sessions on ${host.displayName}: ${listed.error}` : `读取 ${host.displayName} 的 tmux 会话失败：${listed.error}`];
    return [];
  });
}

export function TakeoverPicker({
  options,
  initial,
  notes = [],
  busy = false,
  error,
  aliases,
  scope,
  known = [],
  language,
  onCancel,
  onConfirm,
  onCreateNative,
  nativeBackends = [],
  nativeHosts = [],
}: {
  /** Shown when the list is limited to some hosts; lets the user see all hosts. */
  scope?: { all: boolean; label: string; onChange(all: boolean): void };
  /** Every option on any host, so picks outside the current host filter are kept. */
  known?: readonly TakeoverOption[];
  options: readonly TakeoverOption[];
  initial: readonly TakeoverTarget[];
  /** Picked `host/tmux:<name>` keys already added as connections, mapped to their new keys. */
  aliases?: ReadonlyMap<string, string>;
  /** Hosts still being asked for their tmux sessions, or that failed. */
  notes?: readonly string[];
  busy?: boolean;
  error?: string;
  language?: Language;
  onCancel(): void;
  onConfirm(picked: TakeoverOption[]): void;
  /** Core-owned Agent backends; each available one offers a new native session in a chosen project. */
  nativeBackends?: readonly AgentBackendDescription[];
  /** Moshi hosts a new native session can run on over SSH, besides this Mac. */
  nativeHosts?: ReadonlyArray<{ id: string; name: string }>;
  /** `where.cwd` is the typed remote path; on this Mac a folder dialog picks it. */
  onCreateNative(backendId: string, where: { hostId: string; cwd?: string; worktree?: boolean }): void;
}): React.JSX.Element {
  const en = activeLanguage(language) === "en";
  const [selected, setSelected] = useState(() => new Set(initial.map((target) => `${target.hostId}/${target.sessionId}`)));
  const [nativeHost, setNativeHost] = useState(coreHostId);
  const [remotePath, setRemotePath] = useState("");
  const [isolate, setIsolate] = useState(false);
  const remoteNative = nativeHost !== coreHostId;
  const grouped = useMemo(() => {
    const groups = new Map<string, TakeoverOption[]>();
    for (const option of options) groups.set(option.hostName, [...(groups.get(option.hostName) ?? []), option]);
    return [...groups.entries()];
  }, [options]);
  // A session added in a failed attempt is listed under its connection id now.
  const resolve = (key: string): string => aliases?.get(key) ?? key;
  const isSelected = (key: string): boolean => [...selected].some((candidate) => resolve(candidate) === key);
  // A pick counts while its session is still listed on any host, also one hidden by the "default hosts" switch;
  // a session that disappeared from its host's latest list is dropped.
  const visible = new Set(options.map((option) => `${option.hostId}/${option.sessionId}`));
  const everywhere = new Map([...known, ...options].map((option) => [`${option.hostId}/${option.sessionId}`, option]));
  const chosen = [...new Set([...selected].map(resolve))]
    .map((key) => everywhere.get(key))
    .filter((option): option is TakeoverOption => Boolean(option) && !option!.disabled);
  const hiddenPicks = chosen.filter((option) => !visible.has(`${option.hostId}/${option.sessionId}`)).length;
  const toggle = (option: TakeoverOption): void => {
    const key = `${option.hostId}/${option.sessionId}`;
    setSelected((current) => {
      const next = new Set([...current].filter((candidate) => resolve(candidate) !== key));
      if (next.size === current.size) next.add(key);
      return next;
    });
  };
  return (
    <div className="bot-modal-backdrop" role="presentation" onMouseDown={(event) => {
      // A click outside the dialog closes it, unless sessions are being added.
      if (event.target === event.currentTarget && !busy) onCancel();
    }}>
      <section className="bot-picker-dialog" role="dialog" aria-modal="true" aria-label={en ? "Select sessions to link" : "选择要接管的会话"}>
        <header>
          <div><small>{en ? "Messages go directly to the Agent and queue automatically while busy" : "消息会直接发给 Agent，忙碌时自动排队"}</small><h2>{en ? "Link Agent session" : "关联 Agent 会话"}</h2></div>
          {scope ? (
            <div className="bot-segmented" role="group" aria-label={en ? "Hosts to show" : "显示哪些主机"}>
              <button type="button" aria-pressed={!scope.all} onClick={() => scope.onChange(false)}>{scope.label}</button>
              <button type="button" aria-pressed={scope.all} onClick={() => scope.onChange(true)}>{en ? "All hosts" : "全部主机"}</button>
            </div>
          ) : null}
        </header>
        <div className="bot-picker-dialog__list">
          {grouped.length === 0 && notes.length === 0 ? <p>{en ? "No tmux sessions on this host yet. Start Codex or Claude Code in tmux on the host first." : "主机上还没有 tmux 会话。先在主机上用 tmux 启动 Codex 或 Claude Code。"}</p> : grouped.map(([hostName, entries]) => (
            <Fragment key={hostName}>
              <h3 className="bot-takeover__host">{hostName}</h3>
              {entries.map((option) => {
                const key = `${option.hostId}/${option.sessionId}`;
                return (
                  <label key={key} className={`bot-takeover__option${isSelected(key) ? " selected" : ""}${option.disabled ? " disabled" : ""}`}>
                    <input type="checkbox" checked={isSelected(key)} disabled={Boolean(option.disabled) || busy} onChange={() => toggle(option)} aria-label={`${hostName} ${option.name}`} />
                    <span>
                      <strong>{option.name}</strong>
                      <small>{option.disabled ?? (option.busyWith ? (en ? `Driven by a Bot (${localizedExecutionState(option.busyWith, true)}); new tasks will queue behind it` : `已被 Bot 推进中（${executionStateLabel(option.busyWith)}），新任务会排在后面`) : option.detail || (en ? "tmux session" : "tmux 会话"))}</small>
                    </span>
                  </label>
                );
              })}
            </Fragment>
          ))}
          {notes.map((note) => <p key={note} className="bot-takeover__note">{note}</p>)}
          {hiddenPicks > 0 ? <p className="bot-takeover__note">{en ? `${hiddenPicks} more selected ${hiddenPicks === 1 ? "session is" : "sessions are"} on other hosts. Switch to “All hosts” to view.` : `另有 ${hiddenPicks} 个已选的会话在其他主机上，切到“全部主机”可以查看。`}</p> : null}
          {error ? <p className="bot-action-error" role="alert">{error}</p> : null}
        </div>
        {nativeBackends.length ? (
          <div className="bot-takeover__native">
            <span>{en ? "New native session" : "新建原生会话"}</span>
            <select aria-label={en ? "Run location" : "运行位置"} value={nativeHost} disabled={busy} onChange={(event) => setNativeHost(event.target.value)}>
              <option value={coreHostId}>{en ? "This Mac" : "本机"}</option>
              {nativeHosts.map((host) => <option key={host.id} value={host.id}>{host.name}</option>)}
            </select>
            {remoteNative ? <input type="text" aria-label={en ? "Remote project path" : "远程项目路径"} placeholder={en ? "Absolute remote path, e.g. /home/me/repo" : "远程项目绝对路径，如 /home/me/repo"} value={remotePath} disabled={busy}
              onChange={(event) => setRemotePath(event.target.value)} /> : (
              <label title={en ? "Supervised tasks run in an isolated worktree on a new branch without touching the original directory or uncommitted changes; not used for plain chat" : "监督任务在新分支的独立 worktree 中进行，原目录和未提交的改动不受影响；普通聊天不使用"}>
                <input type="checkbox" checked={isolate} disabled={busy} onChange={(event) => setIsolate(event.target.checked)} /> {en ? "Isolated worktree" : "独立 worktree"}
              </label>
            )}
            {nativeBackends.map((backend) => {
              const reason = remoteNative
                ? backend.capabilities.locations.includes("ssh") ? (remotePath.trim().startsWith("/") ? undefined : (en ? "Enter an absolute remote project path first" : "先填写远程项目的绝对路径")) : (en ? `${backend.label} cannot run on a remote host` : `${backend.label} 不能在远程主机上运行`)
                : backend.availability.ok ? undefined : backend.availability.reason;
              return (
                <button
                  type="button"
                  key={backend.id}
                  disabled={busy || reason !== undefined}
                  title={reason ?? (remoteNative ? (en ? `Start a new ${backend.label} session on the selected host` : `在所选主机上新建 ${backend.label} 会话`) : (en ? `Start a new ${backend.label} session in ELO Core and choose a project folder` : `在 ELO Core 中新建 ${backend.label} 会话并选择项目目录`))}
                  onClick={() => onCreateNative(backend.id, remoteNative ? { hostId: nativeHost, cwd: remotePath.trim() } : { hostId: coreHostId, ...(isolate ? { worktree: true } : {}) })}
                >{backend.label}{remoteNative ? "" : "…"}</button>
              );
            })}
          </div>
        ) : null}
        <footer className="bot-takeover__footer">
          <span className="bot-takeover__footer-spacer" />
          <button type="button" disabled={busy} onClick={onCancel}>{en ? "Cancel" : "取消"}</button>
          <button
            type="button"
            className="primary"
            disabled={chosen.length === 0 || busy}
            onClick={() => onConfirm(chosen)}
          >{busy ? (en ? "Adding sessions…" : "正在添加会话…") : chosen.length > 1 ? (en ? `Select ${chosen.length} sessions` : `选择 ${chosen.length} 个会话`) : (en ? "Select" : "选择")}</button>
        </footer>
      </section>
    </div>
  );
}

export function ExecutionStrip({
  executions,
  busyIds = new Set<string>(),
  language,
  onPause,
  onResume,
  onCancel,
}: {
  executions: readonly ExecutionRecord[];
  busyIds?: ReadonlySet<string>;
  language?: Language;
  onPause(id: string): void;
  onResume(id: string): void;
  onCancel(id: string): void;
}): React.JSX.Element | null {
  const en = activeLanguage(language) === "en";
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const statePriority: Record<ExecutionRecord["state"], number> = {
    understanding: 0,
    running: 0,
    reconnecting: 0,
    verifying: 0,
    waiting_user: 1,
    waiting_approval: 1,
    queued: 2,
    done: 3,
    failed: 3,
    cancelled: 3,
  };
  const active = executions
    .filter(isActiveExecution)
    .sort((a, b) => statePriority[a.state] - statePriority[b.state] || a.createdAt.localeCompare(b.createdAt));
  if (active.length === 0) return null;
  return (
    <div className="bot-executions" aria-label={en ? "Active tasks" : "推进中的任务"}>
      {active.map((execution) => {
        const busy = busyIds.has(execution.id);
        const isRunning = execution.state === "understanding"
          || execution.state === "running"
          || execution.state === "reconnecting"
          || execution.state === "verifying";
        const stateLabel = execution.state === "understanding" ? (en ? "Understanding context" : "正在了解上下文")
          : execution.state === "running" ? (en ? "Running" : "正在推进")
            : execution.state === "reconnecting" ? (en ? "Reconnecting" : "正在重新连接")
              : execution.state === "verifying" ? (en ? "Verifying" : "正在验收")
                : localizedExecutionState(execution, en);
        const currentItem = execution.workItems?.find((item) => item.id === execution.currentWorkItemId)
          ?? execution.workItems?.find((item) => item.state === "running" || item.state === "verifying");
        const doneItems = execution.workItems?.filter((item) => item.state === "done" || item.state === "skipped").length ?? 0;
        const latestActivity = execution.activities?.at(-1);
        const activity = latestActivity?.detail
          ? `${latestActivity.event === "PreToolUse" ? (en ? "Calling tool" : "调用工具") : latestActivity.event === "PostToolUse" ? (en ? "Tool finished" : "工具完成") : "Agent"} · ${latestActivity.detail}`
          : undefined;
        const open = expanded.has(execution.id);
        return (
        <div key={execution.id} className={`bot-execution bot-execution--${execution.state}`}>
          {isRunning
            ? <span className="bot-execution__spinner" role="img" aria-label={en ? "Running" : "正在运行"} />
            : <span className="bot-execution__dot" aria-hidden="true" />}
          <span className="bot-execution__copy">
            <strong>{execution.target}</strong>
            <small>
              {execution.sessionIsolation === "shared_legacy" ? <span className="bot-execution__shared" title={en ? "Legacy tmux session shared by Bots in the group instead of separate Agent sessions" : "旧版 tmux 会话由群里的 Bot 共用，不是各自独立的 Agent 会话"}>{en ? "Shared legacy session · " : "共享旧版会话 · "}</span> : null}
              {workflowLabel(execution.workflow, en)} · {stateLabel}
              {currentItem && execution.workItems ? (en ? ` · Work item ${Math.min(doneItems + 1, execution.workItems.length)}/${execution.workItems.length}: ${currentItem.title}` : ` · 工作项 ${Math.min(doneItems + 1, execution.workItems.length)}/${execution.workItems.length}：${currentItem.title}`) : ""}
              {execution.rounds > 0 ? (en ? ` · Round ${execution.rounds}/${execution.maxRounds}` : ` · 第 ${execution.rounds}/${execution.maxRounds} 轮`) : ""}
              {` · ${execution.goal}`}
            </small>
            {activity ? <small className="bot-execution__activity" title={latestActivity?.detail}>{activity}</small> : null}
          </span>
          <span className="bot-execution__actions">
            {execution.workItems?.length ? (
              <button type="button" aria-expanded={open} onClick={() => setExpanded((current) => {
                const next = new Set(current);
                if (next.has(execution.id)) next.delete(execution.id); else next.add(execution.id);
                return next;
              })}>{open ? (en ? "Collapse" : "收起") : (en ? "Evidence" : "证据")}</button>
            ) : null}
            {execution.state === "running" || execution.state === "understanding" ? (
              <button type="button" disabled={busy} onClick={() => onPause(execution.id)}>{en ? "Pause" : "暂停"}</button>
            ) : null}
            {execution.state === "waiting_user" && execution.waitingFor === "paused" ? (
              <button type="button" disabled={busy} onClick={() => onResume(execution.id)}>{en ? "Resume" : "继续推进"}</button>
            ) : null}
            <button type="button" className="danger" disabled={busy} onClick={() => onCancel(execution.id)}>{en ? "Cancel" : "取消"}</button>
          </span>
          {open && execution.workItems ? (
            <ol className="bot-execution__evidence" aria-label={en ? "Work items and verification evidence" : "工作项与验收证据"}>
              {execution.workItems.map((item) => (
                <li key={item.id} data-state={item.state}>
                  <div><strong>{item.title}</strong><span>{workItemLabel(item.state, item.outcome, verificationKind(item.verification), en)}</span></div>
                  {item.result ? <p>{item.result}</p> : <p>{item.instruction}</p>}
                  {item.verification?.checks.map((check) => (
                    <code key={`${item.id}/${check.command}`}>{check.exitCode === 0 ? "✓" : "✕"} {check.command} · exit {check.exitCode}</code>
                  ))}
                </li>
              ))}
            </ol>
          ) : null}
        </div>
        );
      })}
    </div>
  );
}

function workflowLabel(workflow: ExecutionRecord["workflow"], en: boolean): string {
  return (en ? {
    general: "General task",
    pr_review: "PR review",
    ci_investigation: "CI investigation",
    implementation: "Implementation",
    test_closure: "Test closure",
    release_check: "Release check",
  } : {
    general: "通用任务",
    pr_review: "PR 审核",
    ci_investigation: "CI 调查",
    implementation: "开发",
    test_closure: "测试收尾",
    release_check: "发布检查",
  } as const)[workflow ?? "general"];
}

const succeededLabelsZh = { commands: "已验证", inspected: "Bot 已核实", unverified: "已完成，未独立验收" } as const;
const succeededLabelsEn = { commands: "Verified", inspected: "Checked by Bot", unverified: "Done (unverified)" } as const;

function workItemLabel(state: NonNullable<ExecutionRecord["workItems"]>[number]["state"], outcome: NonNullable<ExecutionRecord["workItems"]>[number]["outcome"], checked: ReturnType<typeof verificationKind>, en: boolean): string {
  if (outcome) return (en ? {
    succeeded: succeededLabelsEn[checked],
    not_reproduced: "Not reproduced",
    insufficient_environment: "Insufficient environment",
    blocked: "Blocked externally",
    skipped: "Skipped",
    failed: "Failed",
  } : {
    succeeded: succeededLabelsZh[checked],
    not_reproduced: "未复现",
    insufficient_environment: "条件不足",
    blocked: "外部阻塞",
    skipped: "已跳过",
    failed: "失败",
  } as const)[outcome];
  return (en
    ? { queued: "Queued", running: "Running", verifying: "Verifying", done: "Done", failed: "Failed", skipped: "Skipped" }
    : { queued: "排队", running: "执行中", verifying: "验收中", done: "完成", failed: "失败", skipped: "跳过" } as const)[state];
}

/** Buttons under plan and approval messages while they still apply. */
export function MessageActions({
  message,
  latest = true,
  executions,
  approvals,
  busy = false,
  language,
  onConfirmPlan,
  onCancel,
  onDecide,
  onChoose,
  onReply,
  onConfirmDone,
  onAnswerNative,
}: {
  message: BotMessageRecord;
  /** Older plan/question cards of the same task stay without buttons. */
  latest?: boolean;
  executions: readonly ExecutionRecord[];
  approvals: readonly ApprovalRecord[];
  busy?: boolean;
  language?: Language;
  onConfirmPlan(executionId: string): void;
  onCancel(executionId: string): void;
  /** `always`: allowed for good, offered only when the card says the Agent can remember it. */
  onDecide(approvalId: string, approve: boolean, always?: boolean): void;
  onChoose(executionId: string, choiceId: string, optionIds: string[]): void;
  /** Starts a reply addressed to this execution (plan feedback or an answer). */
  onReply(executionId: string): void;
  onConfirmDone(executionId: string): void;
  onAnswerNative(executionId: string, answers: Record<string, string[]>): void;
}): React.JSX.Element | null {
  const en = activeLanguage(language) === "en";
  const meta = message.meta;
  if (!meta || meta.kind === "attachments" || meta.kind === "memory" || meta.kind === "peer_answer" || meta.kind === "turn_receipt" || meta.kind === "worktree_claim" || meta.kind === "connector_offer") return null;
  const execution = executions.find((candidate) => candidate.id === meta.executionId);
  if (meta.kind === "plan") {
    if (!latest || !execution || execution.state !== "waiting_user" || execution.waitingFor !== "plan") return null;
    return (
      <div className="bot-message__actions">
        <button type="button" className="primary" disabled={busy} onClick={() => onConfirmPlan(execution.id)}>{en ? "Confirm plan" : "确认执行"}</button>
        <button type="button" disabled={busy} onClick={() => onReply(execution.id)}>{en ? "Reply" : "回复"}</button>
        <button type="button" disabled={busy} onClick={() => onCancel(execution.id)}>{en ? "Cancel task" : "取消任务"}</button>
      </div>
    );
  }
  if (meta.kind === "question") {
    if (!latest || !execution || execution.state !== "waiting_user" || execution.waitingFor !== "question") return null;
    if (meta.native?.length) return <NativeQuestionActions executionId={execution.id} questions={meta.native} busy={busy} en={en} onSubmit={onAnswerNative} />;
    return (
      <div className="bot-message__actions">
        {meta.confirmDone ? <button type="button" className="primary" disabled={busy} onClick={() => onConfirmDone(execution.id)}>{en ? "Confirm done" : "确认完成"}</button> : null}
        <button type="button" disabled={busy} onClick={() => onReply(execution.id)}>{en ? "Reply" : "回复"}</button>
      </div>
    );
  }
  if (meta.kind === "approval") {
    if (meta.decision) {
      const label = meta.decision === "approved"
        ? (en ? "Allowed" : "已允许")
        : meta.decision === "expired"
          ? (en ? "Expired" : "已过期")
          : (en ? "Denied" : "已拒绝");
      return <small className="bot-message__decision">{label}</small>;
    }
    const approval = approvals.find((candidate) => candidate.id === meta.approvalId);
    if (!approval || approval.decision) {
      return <small className="bot-message__decision">{en ? "Expired" : "已过期"}</small>;
    }
    return (
      <div className="bot-message__actions">
        <button type="button" className="primary" disabled={busy} onClick={() => onDecide(approval.id, true)}>{en ? "Allow" : "允许"}</button>
        {meta.canAlwaysAllow ? <button type="button" disabled={busy} title={en ? "Codex saves this tool as approved (in ~/.codex/config.toml) and will not ask again" : "Codex 会把这个工具记为已批准（写进 ~/.codex/config.toml），以后不再问"} onClick={() => onDecide(approval.id, true, true)}>{en ? "Always allow" : "总是允许"}</button> : null}
        <button type="button" className="danger" disabled={busy} onClick={() => onDecide(approval.id, false)}>{en ? "Deny" : "拒绝"}</button>
      </div>
    );
  }
  if (meta.kind === "choice") {
    if (!latest || !execution || execution.state !== "waiting_user" || execution.waitingFor !== "choice") return null;
    return <ChoiceActions meta={meta} busy={busy} en={en} onChoose={(optionIds) => onChoose(execution.id, meta.choiceId, optionIds)} />;
  }
  return null;
}

function NativeQuestionActions({ executionId, questions, busy, en, onSubmit }: {
  executionId: string;
  questions: NonNullable<Extract<BotMessageRecord["meta"], { kind: "question" }>["native"]>;
  busy: boolean;
  en: boolean;
  onSubmit(executionId: string, answers: Record<string, string[]>): void;
}): React.JSX.Element {
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [other, setOther] = useState<Record<string, string>>({});
  // Single-choice questions take one answer: a typed "other" answer replaces the picked option.
  const answers = Object.fromEntries(questions.map((question) => {
    const typed = other[question.id]?.trim();
    const picked = selected[question.id] ?? [];
    return [question.id, question.multiSelect ? [...picked, ...(typed ? [typed] : [])] : typed ? [typed] : picked.slice(0, 1)];
  }));
  const complete = questions.every((question) => answers[question.id].length > 0);
  return <div className="bot-native-questions">
    {questions.map((question) => <fieldset key={question.id}>
      <legend>{question.header}{question.multiSelect ? <small>{en ? " (multi-select)" : "（可多选）"}</small> : null}</legend>
      {question.question && question.question !== question.header ? <p className="bot-native-questions__prompt">{question.question}</p> : null}
      {question.options.map((option) => <label key={option.label}>
        <input
          type={question.multiSelect ? "checkbox" : "radio"}
          name={`${executionId}/${question.id}`}
          disabled={busy}
          checked={(selected[question.id] ?? []).includes(option.label)}
          onChange={() => {
            setSelected((current) => {
              const values = current[question.id] ?? [];
              if (!question.multiSelect) return { ...current, [question.id]: [option.label] };
              return { ...current, [question.id]: values.includes(option.label) ? values.filter((value) => value !== option.label) : [...values, option.label] };
            });
            if (!question.multiSelect) setOther((current) => ({ ...current, [question.id]: "" }));
          }}
        />
        <span><strong>{option.label}</strong>{option.description ? <small>{option.description}</small> : null}</span>
      </label>)}
      {question.allowOther || question.options.length === 0 ? <input
        type={question.secret ? "password" : "text"}
        disabled={busy}
        value={other[question.id] ?? ""}
        placeholder={question.options.length ? (en ? "Other answer" : "其他答案") : (en ? "Enter answer" : "输入答案")}
        onChange={(event) => setOther((current) => ({ ...current, [question.id]: event.target.value }))}
      /> : null}
    </fieldset>)}
    <div className="bot-message__actions"><button type="button" className="primary" disabled={busy || !complete} onClick={() => onSubmit(executionId, answers)}>{en ? "Submit" : "提交选择"}</button></div>
  </div>;
}

function ChoiceActions({
  meta,
  busy,
  en,
  onChoose,
}: {
  meta: Extract<NonNullable<BotMessageRecord["meta"]>, { kind: "choice" }>;
  busy: boolean;
  en: boolean;
  onChoose(optionIds: string[]): void;
}): React.JSX.Element {
  const [selected, setSelected] = useState(() => new Set(meta.options.filter((option) => option.selected).map((option) => option.id)));
  if (!meta.multiple) {
    return (
      <div className="bot-message__actions bot-message__choice-options" role="group" aria-label={en ? "Agent options" : "Agent 选项"}>
        {meta.options.map((option) => (
          <button type="button" disabled={busy} key={option.id} onClick={() => onChoose([option.id])}>{option.label}</button>
        ))}
      </div>
    );
  }
  return (
    <div className="bot-message__choice-panel">
      <div className="bot-message__choice-options" role="group" aria-label={en ? "Agent multi-select options" : "Agent 多选项"}>
        {meta.options.map((option) => {
          const picked = selected.has(option.id);
          return (
            <button type="button" className={picked ? "selected" : ""} aria-pressed={picked} disabled={busy} key={option.id} onClick={() => setSelected((current) => {
              const next = new Set(current);
              if (next.has(option.id)) next.delete(option.id); else next.add(option.id);
              return next;
            })}><span aria-hidden="true">{picked ? "✓" : ""}</span>{option.label}</button>
          );
        })}
      </div>
      <div className="bot-message__actions">
        <button type="button" className="primary" disabled={busy || selected.size === 0} onClick={() => onChoose([...selected])}>{en ? "Confirm selection" : "确认选择"}</button>
      </div>
    </div>
  );
}

/** Parsed replies by text, most recently shown last, so going back to a conversation does not parse it again. */
const parsedMarkdown = new Map<string, React.ReactNode[]>();
const PARSED_MARKDOWN_LIMIT = 400;
const PARSED_MARKDOWN_MAX_CHARS = 1_000_000;
let parsedMarkdownChars = 0;
let lastInsertedMarkdownKey: string | undefined;

function parseMarkdownNow(text: string, inspect?: (tree: Root) => void): React.ReactElement {
  const remarkPlugins = inspect ? [...markdownPlugins, () => inspect] : markdownPlugins;
  return ReactMarkdown({ children: text, remarkPlugins, components: markdownComponents, urlTransform: chatUrlTransform });
}

function evictMarkdown(text: string): void {
  if (parsedMarkdown.delete(text)) parsedMarkdownChars -= text.length;
}

function markdownElement(text: string): React.ReactNode[] {
  const cached = parsedMarkdown.get(text);
  if (cached) {
    parsedMarkdown.delete(text);
    parsedMarkdown.set(text, cached);
    return cached;
  }
  // The Markdown component is a plain synchronous function of its props; calling it here keeps
  // the parsed tree, which React can mount again as it is.
  const element = markdownChildren(parseMarkdownNow(text));
  if (text.length > PARSED_MARKDOWN_MAX_CHARS) return element;
  // Some callers update a reply by prefix without marking it as streaming.
  if (lastInsertedMarkdownKey && text.length > lastInsertedMarkdownKey.length && text.startsWith(lastInsertedMarkdownKey)) {
    evictMarkdown(lastInsertedMarkdownKey);
  }
  parsedMarkdown.set(text, element);
  parsedMarkdownChars += text.length;
  lastInsertedMarkdownKey = text;
  while (parsedMarkdown.size > PARSED_MARKDOWN_LIMIT || parsedMarkdownChars > PARSED_MARKDOWN_MAX_CHARS) {
    evictMarkdown(parsedMarkdown.keys().next().value!);
  }
  return element;
}

/**
 * Parses `texts` into the cache a few at a time while the renderer is idle, then calls `done`, so
 * rows shown later mount without a long parse. Returns a function that stops it.
 */
export function prepareMarkdown(texts: readonly string[], done: () => void): () => void {
  const pending = texts.filter((text) => text.length <= PARSED_MARKDOWN_MAX_CHARS && !parsedMarkdown.has(text));
  let handle = 0;
  let stopped = false;
  const idle = typeof window.requestIdleCallback === "function";
  const step = (deadline?: IdleDeadline): void => {
    if (stopped) return;
    const until = performance.now() + 8;
    // At least one per step: a callback that only fires on its timeout has no idle time left, and
    // waiting for some would never finish while the renderer stays busy.
    do {
      if (pending.length) markdownElement(pending.shift()!);
    } while (pending.length && (deadline ? deadline.timeRemaining() > 2 : performance.now() < until));
    if (pending.length) schedule();
    else done();
  };
  const schedule = (): void => {
    handle = idle ? window.requestIdleCallback(step, { timeout: 200 }) : window.setTimeout(step, 0);
  };
  schedule();
  return () => {
    stopped = true;
    if (idle) window.cancelIdleCallback(handle);
    else window.clearTimeout(handle);
  };
}

function CodeBlock({ lang, children }: { lang: string; children: React.ReactElement }): React.JSX.Element {
  const block = useRef<HTMLDivElement>(null);
  const [copies, setCopies] = useState(0);
  const en = activeLanguage() === "en";
  const label = copies ? (en ? "Copied" : "已复制") : (en ? "Copy code" : "复制代码");
  useEffect(() => {
    if (!copies) return;
    const timer = window.setTimeout(() => setCopies(0), 1200);
    return () => window.clearTimeout(timer);
  }, [copies]);

  const copy = async () => {
    // Read the latest streamed code and remove only the final LF added by remark.
    const text = block.current?.querySelector("pre code")?.textContent;
    if (text != null && await copyTextToClipboard(text.replace(/\n$/u, ""))) setCopies((count) => count + 1);
  };

  return (
    <div ref={block} className="bot-code" data-lang={lang || undefined}>
      <div className="bot-code__bar">
        {lang && <span className="bot-code__lang">{lang}</span>}
        <button type="button" className="bot-code__copy" aria-label={label} title={label} onClick={() => void copy()}>
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            {copies ? <path d="m5 12 4 4L19 6" /> : (
              <>
                <rect x="8" y="8" width="13" height="13" rx="2" />
                <path d="M16 5V4a1 1 0 0 0-1-1H5a2 2 0 0 0-2 2v10a1 1 0 0 0 1 1h1" />
              </>
            )}
          </svg>
        </button>
      </div>
      {children}
    </div>
  );
}

const decorateCodeBlocks = createCodeBlockDecorator((pre, lang) => (
  <CodeBlock key={pre.key} lang={lang}>{pre}</CodeBlock>
));

/**
 * Bot messages as GitHub-flavoured Markdown; a single newline stays a line break, as Bots write it.
 * Parsing is the costly part of a conversation's render. A stored message's text does not change,
 * so the component is memoised (typing in the composer parses nothing) and parses are cached
 * (switching back to a conversation parses nothing).
 */
export const RichText = memo(function RichText({ text, streaming = false }: { text: string; streaming?: boolean }): React.JSX.Element {
  const previous = useRef<MarkdownStream | null>(null);
  const [flush, setFlush] = useState(0);
  const applied = useRef(0);
  const delay = streaming && flush === applied.current ? markdownParseDelay(text, previous.current) : 0;
  const stream = !streaming ? null : delay ? previous.current : incrementalMarkdown(text, previous.current, parseMarkdownNow);
  useLayoutEffect(() => {
    previous.current = stream;
    applied.current = flush;
  }, [stream, flush]);
  // Key the timer to the last parsed tail. Tokens arriving during the interval must
  // not restart the timer indefinitely. Completion always takes the full parse below.
  useEffect(() => {
    if (!delay) return;
    const timer = setTimeout(() => setFlush((value) => value + 1), delay);
    return () => clearTimeout(timer);
  }, [delay]);
  return <div className="bot-markdown">{decorateCodeBlocks(stream?.children ?? markdownElement(text))}</div>;
});

function remarkTrimCjkAutolinks() {
  return (tree: Root) => {
    visit(tree, "link", (link, index, parent) => {
      const [label] = link.children;
      if (!parent || index === undefined || link.children.length !== 1 || label.type !== "text") return;
      // Only bare literals start at their label. Explicit links can repeat the URL as their label.
      if (!link.position || link.position.start.offset !== label.position?.start.offset) return;
      const value = label.value;
      const boundary = value.search(/[\u3000-\u303F\uFF00-\uFFEF\u4E00-\u9FFF\u3400-\u4DBF]/u);
      if (boundary < 0) return;
      const scheme = link.url === value ? "" : link.url === `http://${value}` ? "http://" : "mailto:";
      if (link.url !== scheme + value) return;

      let prefix = value.slice(0, boundary);
      if (prefix.endsWith(")")) {
        const unmatched = prefix.split(")").length - prefix.split("(").length;
        const trailing = prefix.match(/\)+$/u)?.[0].length ?? 0;
        if (unmatched > 0) prefix = prefix.slice(0, -Math.min(unmatched, trailing));
      }
      const url = scheme + prefix;
      if (!prefix || !URL.canParse(url)) {
        parent.children[index] = label;
        return;
      }
      link.url = url;
      label.value = prefix;
      parent.children.splice(index + 1, 0, { type: "text", value: value.slice(prefix.length) });
    });
  };
}

type MarkdownNode = { type: string; value?: string; children?: MarkdownNode[] };

/** Turns every newline inside a paragraph into a hard break (what remark-breaks does). */
function keepLineBreaks() {
  const visit = (node: MarkdownNode): void => {
    if (!node.children) return;
    node.children = node.children.flatMap((child) => {
      if (child.type !== "text" || !child.value?.includes("\n")) {
        visit(child);
        return [child];
      }
      return child.value.split("\n").flatMap((line, index) => index === 0 ? [{ type: "text", value: line }] : [{ type: "break" }, { type: "text", value: line }]);
    });
  };
  return (tree: MarkdownNode) => visit(tree);
}

const markdownPlugins = [remarkGfm, remarkTrimCjkAutolinks, keepLineBreaks];

const chatUrlTransform: UrlTransform = (url, key, node) => {
  const safe = defaultUrlTransform(url);
  // Restrict the exception for file: URIs, drive letters and notes.md:5 to
  // clickable links. Never enable file: for embedded resources.
  if (safe || key !== "href" || node.tagName !== "a") return safe;
  return routeChatLink(url).kind === "file" ? url : "";
};

function ChatMarkdownLink({ node: _node, ...props }: React.ComponentProps<"a"> & { node?: unknown }) {
  const openFile = useContext(ChatFileOpener);
  if (routeChatLink(props.href ?? null).kind === "web") {
    return <a {...props} target="_blank" rel="noreferrer" />;
  }
  const follow = (event: React.MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (event.button > 1) return;
    // .href would resolve a workspace path against the Electron renderer URL.
    const route = routeChatLink(event.currentTarget.getAttribute("href"));
    if (route.kind === "file") openFile?.(route.pathText, route.line ?? undefined);
  };
  return <a {...props} onClick={follow} onAuxClick={follow} />;
}

const markdownComponents = { a: ChatMarkdownLink };

export function ScheduleDialog({
  conversationId, conversationOptions, initialScheduleId, initialCreating, schedules, language, onCancel, onSave, onDelete, onRun, onResetBreaker, workspaceLabel, agentLabel, outputLabel,
}: {
  conversationId: string;
  conversationOptions?: ReadonlyArray<{ id: string; name: string }>;
  initialScheduleId?: string;
  initialCreating?: boolean;
  schedules: readonly BotScheduleRecord[];
  language?: Language;
  workspaceLabel?: string;
  agentLabel?: string;
  outputLabel?: string;
  onCancel(): void;
  onSave(draft: BotScheduleDraft): void;
  onDelete(id: string): void;
  onRun(id: string): void;
  onResetBreaker?(id: string): void;
}): React.JSX.Element {
  const lang = activeLanguage(language);
  const en = lang === "en";
  const locale = localeTag(lang);
  const initialSchedule = initialScheduleId ? schedules.find((schedule) => schedule.id === initialScheduleId) : undefined;
  const [targetConversationId, setTargetConversationId] = useState(initialSchedule?.conversationId ?? conversationId);
  const [editing, setEditing] = useState<BotScheduleRecord | undefined>(initialSchedule);
  const [creating, setCreating] = useState(Boolean(initialSchedule || initialCreating || schedules.length === 0));
  const [name, setName] = useState(initialSchedule?.name ?? "");
  const [prompt, setPrompt] = useState(initialSchedule?.prompt ?? "");
  const [kind, setKind] = useState<"daily" | "interval">(initialSchedule?.kind ?? "daily");
  const [weekdaysOnly, setWeekdaysOnly] = useState(initialSchedule?.weekdaysOnly ?? false);
  const [localTime, setLocalTime] = useState(initialSchedule?.localTime ?? "09:00");
  const [intervalMinutes, setIntervalMinutes] = useState(String(initialSchedule?.intervalMinutes ?? 60));
  const [enabled, setEnabled] = useState(initialSchedule?.enabled ?? true);
  const [retryLimit, setRetryLimit] = useState(String(initialSchedule?.retryLimit ?? 3));
  const [retryInitialMinutes, setRetryInitialMinutes] = useState(String(initialSchedule?.retryInitialMinutes ?? 1));
  const [retryMaxMinutes, setRetryMaxMinutes] = useState(String(initialSchedule?.retryMaxMinutes ?? 30));
  const [misfirePolicy, setMisfirePolicy] = useState<BotScheduleDraft["misfirePolicy"]>(initialSchedule?.misfirePolicy ?? "run_once");
  const [misfireGraceMinutes, setMisfireGraceMinutes] = useState(String(initialSchedule?.misfireGraceMinutes ?? 60));
  const [notifyOnFailure, setNotifyOnFailure] = useState(initialSchedule?.notifyOnFailure ?? true);
  const [advancedOpen, setAdvancedOpen] = useState(Boolean(initialSchedule && (initialSchedule.retryLimit !== 3 || initialSchedule.retryInitialMinutes !== 1
    || initialSchedule.retryMaxMinutes !== 30 || initialSchedule.misfirePolicy !== "run_once"
    || initialSchedule.misfireGraceMinutes !== 60 || !initialSchedule.notifyOnFailure)));
  const edit = (schedule?: BotScheduleRecord): void => {
    setTargetConversationId(schedule?.conversationId ?? conversationId);
    setEditing(schedule);
    setCreating(true);
    setName(schedule?.name ?? "");
    setPrompt(schedule?.prompt ?? "");
    setKind(schedule?.kind ?? "daily");
    setWeekdaysOnly(schedule?.weekdaysOnly ?? false);
    setLocalTime(schedule?.localTime ?? "09:00");
    setIntervalMinutes(String(schedule?.intervalMinutes ?? 60));
    setEnabled(schedule?.enabled ?? true);
    setRetryLimit(String(schedule?.retryLimit ?? 3));
    setRetryInitialMinutes(String(schedule?.retryInitialMinutes ?? 1));
    setRetryMaxMinutes(String(schedule?.retryMaxMinutes ?? 30));
    setMisfirePolicy(schedule?.misfirePolicy ?? "run_once");
    setMisfireGraceMinutes(String(schedule?.misfireGraceMinutes ?? 60));
    setNotifyOnFailure(schedule?.notifyOnFailure ?? true);
    setAdvancedOpen(Boolean(schedule && (schedule.retryLimit !== 3 || schedule.retryInitialMinutes !== 1
      || schedule.retryMaxMinutes !== 30 || schedule.misfirePolicy !== "run_once"
      || schedule.misfireGraceMinutes !== 60 || !schedule.notifyOnFailure)));
  };
  const activeConversationId = editing?.conversationId ?? targetConversationId;
  const resolvedOutputLabel = conversationOptions?.find((option) => option.id === activeConversationId)?.name ?? outputLabel;
  const interval = Number(intervalMinutes);
  const retryLimitValue = Number(retryLimit);
  const retryInitialValue = Number(retryInitialMinutes);
  const retryMaxValue = Number(retryMaxMinutes);
  const misfireGraceValue = Number(misfireGraceMinutes);
  const valid = Boolean(name.trim() && prompt.trim()) && (kind === "daily" ? /^([01]\d|2[0-3]):[0-5]\d$/u.test(localTime) : (Number.isInteger(interval) && interval >= 15 && interval <= 43_200))
    && Number.isInteger(retryLimitValue) && retryLimitValue >= 0 && retryLimitValue <= 10
    && Number.isInteger(retryInitialValue) && retryInitialValue >= 1 && retryInitialValue <= 1_440
    && Number.isInteger(retryMaxValue) && retryMaxValue >= retryInitialValue && retryMaxValue <= 10_080
    && Number.isInteger(misfireGraceValue) && misfireGraceValue >= 1 && misfireGraceValue <= 43_200;
  return (
    <div className="bot-modal-backdrop bot-modal-backdrop--standalone" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel(); }}>
      <section className="bot-small-dialog bot-core-settings bot-schedule-dialog" role="dialog" aria-modal="true" aria-label={en ? "Schedules" : "自动推进"}>
        <header><div><small>Bot Core</small><h2>{en ? "Schedules" : "自动推进"}</h2><p>{en ? "Runs an Agent in this chat's workspace on schedule, or in linked terminal sessions if any are connected." : "到点后自动在当前对话的工作区里启动 Agent 执行；如已关联终端会话则会优先在关联会话中推进。"}</p></div><button type="button" aria-label={en ? "Close" : "关闭"} onClick={onCancel}>×</button></header>
        {creating ? (
          <div className="bot-schedule-form">
            <h3>{en ? "What to do" : "做什么"}</h3>
            {!editing && conversationOptions && conversationOptions.length > 1 ? (
              <label>
                <span>{en ? "Bot conversation" : "所属 Bot 对话"}</span>
                <select value={targetConversationId} onChange={(event) => setTargetConversationId(event.target.value)}>
                  {conversationOptions.map((option) => <option key={option.id} value={option.id}>{option.name}</option>)}
                </select>
              </label>
            ) : null}
            <label><span>{en ? "Name" : "名称"}</span><input autoFocus type="text" value={name} placeholder={en ? "e.g. Daily PR review" : "例如：每天审核新 PR"} onChange={(event) => setName(event.target.value)} /></label>
            <label><span>{en ? "Goal" : "推进目标"}</span><textarea value={prompt} placeholder={en ? "Tell the Bot what to complete each run, stop conditions, and verification criteria" : "告诉 Bot 每次要完成什么、停止条件和验收要求"} onChange={(event) => setPrompt(event.target.value)} /></label>
            <h3>{en ? "When" : "何时做"}</h3>
            <div className="bot-schedule-form__row">
              <label><span>{en ? "Frequency" : "频率"}</span><select value={kind === "daily" && weekdaysOnly ? "weekdays" : kind} onChange={(event) => {
                setKind(event.target.value === "interval" ? "interval" : "daily");
                setWeekdaysOnly(event.target.value === "weekdays");
              }}><option value="daily">{en ? "Daily" : "每天"}</option><option value="weekdays">{en ? "Weekdays (Mon–Fri)" : "仅工作日 Mon–Fri"}</option><option value="interval">{en ? "Interval" : "固定间隔"}</option></select></label>
              {kind === "daily" ? <label><span>{en ? "Time" : "时间"}</span><input type="time" value={localTime} onChange={(event) => setLocalTime(event.target.value)} /></label>
                : <label><span>{en ? "Interval (minutes)" : "间隔（分钟）"}</span><input type="number" min={15} max={43_200} value={intervalMinutes} onChange={(event) => setIntervalMinutes(event.target.value)} /></label>}
            </div>
            {kind === "daily" ? <small>{en ? "Time zone: " : "时区："}{editing?.timeZone ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai")}</small> : null}
            <section className="bot-schedule-context" aria-label={en ? "Where it runs and posts results" : "在哪跑与结果去哪"}>
              <h3>{en ? "Where it runs & where results go" : "在哪跑 & 结果去哪"}</h3>
              <div className="bot-schedule-form__row">
                <span>{en ? "Workspace: " : "工作区："}<strong>{workspaceLabel ?? (en ? "Current chat workspace" : "当前对话工作区")}</strong></span>
                <span>{en ? "Agent: " : "Agent："}<strong>{agentLabel ?? (en ? "Current chat Agent" : "当前对话 Agent")}</strong></span>
                <span>{en ? "Output: " : "结果："}<strong>{resolvedOutputLabel ?? (en ? "Current chat" : "当前对话")}</strong></span>
              </div>
            </section>
            <label className="bot-core-settings__check"><span><strong>{en ? "Enabled" : "启用"}</strong></span><input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} /></label>
            <details className="bot-schedule-advanced" open={advancedOpen} onToggle={(event) => setAdvancedOpen(event.currentTarget.open)} onChange={() => setAdvancedOpen(true)}>
              <summary>{en ? "Advanced (retries, catch-up, alerts)" : "高级设置（重试、补跑与告警）"}</summary>
            <div className="bot-schedule-form__row">
              <label><span>{en ? "Failure retries" : "失败重试次数"}</span><input type="number" min={0} max={10} value={retryLimit} onChange={(event) => setRetryLimit(event.target.value)} /></label>
              <label><span>{en ? "Retry delay (min)" : "重试间隔（分钟）"}</span><span className="bot-schedule-inline-inputs"><input aria-label={en ? "Initial retry delay" : "首次重试间隔"} type="number" min={1} value={retryInitialMinutes} onChange={(event) => setRetryInitialMinutes(event.target.value)} /><b>{en ? "to" : "至"}</b><input aria-label={en ? "Max retry delay" : "最大重试间隔"} type="number" min={1} value={retryMaxMinutes} onChange={(event) => setRetryMaxMinutes(event.target.value)} /></span></label>
            </div>
            <div className="bot-schedule-form__row">
              <label><span>{en ? "On missed run" : "错过执行时"}</span><select value={misfirePolicy} onChange={(event) => setMisfirePolicy(event.target.value as NonNullable<BotScheduleDraft["misfirePolicy"]>)}><option value="run_once">{en ? "Run once on recovery" : "恢复后补跑一次"}</option><option value="skip">{en ? "Skip after grace period" : "超过宽限后跳过"}</option><option value="catch_up">{en ? "Catch up each missed run" : "按原计划逐次补跑"}</option></select></label>
              <label><span>{en ? "Grace period (min)" : "宽限（分钟）"}</span><input type="number" min={1} value={misfireGraceMinutes} onChange={(event) => setMisfireGraceMinutes(event.target.value)} /></label>
            </div>
            <label className="bot-core-settings__check"><span><strong>{en ? "Notify on failure" : "失败时通知"}</strong><small>{en ? "Leave a note in chat when a run retries or fails" : "重试或最终失败时在对话中留下记录"}</small></span><input type="checkbox" checked={notifyOnFailure} onChange={(event) => setNotifyOnFailure(event.target.checked)} /></label>
            </details>
            <footer><button type="button" onClick={() => (!initialSchedule && !initialCreating && schedules.length) ? setCreating(false) : onCancel()}>{en ? "Cancel" : "取消"}</button><button type="button" className="primary" disabled={!valid} onClick={() => onSave({
              ...(editing ? { id: editing.id } : {}), conversationId: activeConversationId, name: name.trim(), prompt: prompt.trim(), kind,
              ...(kind === "daily" ? { localTime, weekdaysOnly, timeZone: editing?.timeZone ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai") } : { intervalMinutes: interval, timeZone: editing?.timeZone }), enabled,
              retryLimit: retryLimitValue, retryInitialMinutes: retryInitialValue, retryMaxMinutes: retryMaxValue,
              misfirePolicy, misfireGraceMinutes: misfireGraceValue, notifyOnFailure,
            })}>{en ? "Save" : "保存"}</button></footer>
          </div>
        ) : (
          <div className="bot-schedule-list">
            {schedules.map((schedule) => <article key={schedule.id}>
              <div>
                <strong>
                  {schedule.name}
                  {schedule.breakerState === "open" ? (
                    <span className="bot-breaker-badge bot-breaker-badge--open" title={schedule.breakerReason}>
                      {en ? "Circuit breaker open" : "已熔断"}
                    </span>
                  ) : schedule.breakerState === "half_open" ? (
                    <span className="bot-breaker-badge bot-breaker-badge--half-open">
                      {en ? "Half-open" : "试运行恢复中"}
                    </span>
                  ) : null}
                </strong>
                <small>{schedule.kind === "daily" ? `${schedule.weekdaysOnly ? (en ? "Weekdays (Mon–Fri)" : "仅工作日 Mon–Fri") : (en ? "Daily" : "每天")} ${schedule.localTime} · ${schedule.timeZone}` : (en ? `Every ${schedule.intervalMinutes} min` : `每 ${schedule.intervalMinutes} 分钟`)}{schedule.enabled ? "" : (en ? " · Disabled" : " · 已停用")}</small>
                <small>{en ? `Retries: ${schedule.retryLimit}` : `失败重试 ${schedule.retryLimit} 次`} · {schedule.misfirePolicy === "run_once" ? (en ? "Run once on recovery" : "恢复后补跑一次") : schedule.misfirePolicy === "skip" ? (en ? "Skip on timeout" : "超时跳过") : (en ? "Catch up each run" : "逐次补跑")}</small>
                {schedule.breakerState === "open" && schedule.breakerReason ? <em>{schedule.breakerReason}</em> : schedule.lastError ? <em>{schedule.lastError}</em> : schedule.lastRunAt ? <small>{en ? "Last run: " : "上次运行："}{new Date(schedule.lastRunAt).toLocaleString(locale)}</small> : null}
              </div>
              <span>
                {schedule.breakerState === "open" && onResetBreaker ? (
                  <button type="button" onClick={() => onResetBreaker(schedule.id)}>{en ? "Reset breaker" : "复位熔断"}</button>
                ) : null}
                <button type="button" onClick={() => onRun(schedule.id)}>{en ? "Run now" : "立即运行"}</button>
                <button type="button" onClick={() => edit(schedule)}>{en ? "Edit" : "编辑"}</button>
                <button type="button" className="danger" onClick={() => onDelete(schedule.id)}>{en ? "Delete" : "删除"}</button>
              </span>
            </article>)}
            <footer><button type="button" onClick={onCancel}>{en ? "Close" : "关闭"}</button><button type="button" className="primary" onClick={() => edit()}>{en ? "New schedule" : "新建计划"}</button></footer>
          </div>
        )}
      </section>
    </div>
  );
}

export const leadLevelLabels: Record<LeadLevel, { label: string; detail: string }> = {
  readonly: { label: "只读", detail: "Agent 只能读取和检查；写文件、联网、安装、改 git 或容器的操作在执行前就被拦截。旧版 tmux 会话不能在只读下使用" },
  auto: { label: "自动", detail: "可派活、替你确认方案和回答问题；低风险操作直接放行，高风险操作由主管结合任务判断，危险的拒绝并让 Agent 换个做法，连续拒绝 3 次才问你" },
  full: { label: "完全访问", detail: "可派活、确认方案、回答问题，所有权限请求都自动放行" },
};

const leadLevelLabelsEn: Record<LeadLevel, { label: string; detail: string }> = {
  readonly: { label: "Read-only", detail: "Agents can only read and inspect; file writes, network access, installs, git changes, and container actions are blocked before running. Legacy tmux sessions cannot run in Read-only mode." },
  auto: { label: "Auto", detail: "Can delegate tasks, confirm plans, and answer questions for you; low-risk actions are allowed automatically, high-risk ones are judged in context, and dangerous ones are denied (asking you after 3 consecutive denials)." },
  full: { label: "Full access", detail: "Can delegate tasks, confirm plans, and answer questions; all permission requests are allowed automatically." },
};

export function leadLevelCopy(language?: Language): Record<LeadLevel, { label: string; detail: string }> {
  return activeLanguage(language) === "en" ? leadLevelLabelsEn : leadLevelLabels;
}

export function LeadDialog({
  members,
  leadBotId,
  leadLevel,
  language,
  onCancel,
  onSave,
}: {
  members: readonly BotRecord[];
  leadBotId?: string;
  leadLevel: LeadLevel;
  language?: Language;
  onCancel(): void;
  onSave(leadBotId: string | undefined, level: LeadLevel): void;
}): React.JSX.Element {
  const lang = activeLanguage(language);
  const en = lang === "en";
  const levels = leadLevelCopy(lang);
  const [lead, setLead] = useState(leadBotId ?? "");
  // A newly chosen lead Bot starts at Auto (B-18).
  const [level, setLevel] = useState<LeadLevel>(leadBotId ? leadLevel : "auto");
  return (
    <div className="bot-modal-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onCancel();
    }}>
      <section className="bot-small-dialog bot-core-settings bot-lead-dialog" role="dialog" aria-modal="true" aria-label={en ? "Set lead" : "设置主管"}>
        <header><div><small>{en ? "Group chat" : "群聊"}</small><h2>{en ? "Set lead" : "设置主管"}</h2><p>{en ? "Messages without @ go to the lead. Only you and the lead Bot can assign work to members." : "没有 @ 的消息交给主管。只有你和主管 Bot 可以给成员派活。"}</p></div><button type="button" aria-label={en ? "Close" : "关闭"} onClick={onCancel}>×</button></header>
        <div className="bot-core-settings__section">
          <label className="bot-lead-dialog__field">
            <span>{en ? "Lead" : "主管"}</span>
            <select value={lead} aria-label={en ? "Lead" : "主管"} onChange={(event) => {
              setLead(event.target.value);
              // A newly chosen lead Bot starts at Auto (B-18); the current lead keeps its level.
              setLevel(event.target.value && event.target.value === leadBotId ? leadLevel : "auto");
            }}>
              <option value="">{en ? "Me (default)" : "我（默认）"}</option>
              {members.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
            </select>
          </label>
        </div>
        {lead ? (
          <div className="bot-core-settings__section">
            <div className="bot-core-settings__section-title"><strong>{en ? "Permission level" : "权限级别"}</strong><small>{en ? "Push, merge, publish, and similar actions always require your approval" : "push、merge、发布等操作始终由你决定"}</small></div>
            <div className="bot-lead-levels" role="radiogroup" aria-label={en ? "Permission level" : "权限级别"}>
              {(Object.keys(levels) as LeadLevel[]).map((value) => (
                <label key={value} className={`bot-lead-level${level === value ? " selected" : ""}`}>
                  <input type="radio" name="lead-level" checked={level === value} onChange={() => setLevel(value)} />
                  <span><strong>{levels[value].label}</strong><small>{levels[value].detail}</small></span>
                </label>
              ))}
            </div>
          </div>
        ) : null}
        <footer>
          <button type="button" onClick={onCancel}>{en ? "Cancel" : "取消"}</button>
          <button type="button" className="primary" onClick={() => onSave(lead || undefined, level)}>{en ? "Save" : "保存"}</button>
        </footer>
      </section>
    </div>
  );
}
