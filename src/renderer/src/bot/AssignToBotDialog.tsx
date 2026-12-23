import { useEffect, useMemo, useRef, useState } from "react";
import type { HostSnapshot, Language, TaskRecord } from "../../../shared/contracts";
import { botChannels, type BotConversationRecord, type BotWorkspaceSnapshot } from "../../../shared/bot-contracts";
import { executionChannels, type TakeoverTarget } from "../../../shared/execution-contracts";
import { activeLanguage } from "../locale";
import { newClientMessageId } from "./bot-client";
import { liveTmuxNotes, takeoverOptions, type TakeoverOption } from "./ExecutionViews";
import { resolveTargets, useLiveTmux } from "./live-tmux";
import "./bot-workspace.css";

type Invoke = <T>(channel: string, payload?: unknown) => Promise<T>;

const key = (target: TakeoverTarget): string => `${target.hostId}/${target.sessionId}`;

/**
 * Proposes which session takes which task: a task already linked to one of the
 * chosen sessions stays there; the rest go to the least loaded session. The
 * user adjusts the proposal before confirming (B-14).
 */
export function proposeAssignment(tasks: readonly TaskRecord[], sessions: readonly TakeoverTarget[]): Record<string, string> {
  const load = new Map(sessions.map((session) => [key(session), 0]));
  const assignment: Record<string, string> = {};
  for (const task of tasks) {
    const linked = sessions.find((session) => session.sessionId === task.sessionId);
    const chosen = linked ? key(linked) : [...load.entries()].sort((a, b) => a[1] - b[1])[0]?.[0];
    if (!chosen) continue;
    assignment[task.id] = chosen;
    load.set(chosen, (load.get(chosen) ?? 0) + 1);
  }
  return assignment;
}

export function taskGoal(task: TaskRecord, language?: Language): string {
  const en = activeLanguage(language) === "en";
  const checklist = task.checklist.filter((item) => !item.done).map((item) => `- ${item.title}`);
  return [
    en ? `Complete task: ${task.title}` : `完成任务：${task.title}`,
    task.description?.trim() ? (en ? `\nDescription:\n${task.description.trim()}` : `\n说明：\n${task.description.trim()}`) : "",
    checklist.length ? (en ? `\nChecklist:\n${checklist.join("\n")}` : `\n待办：\n${checklist.join("\n")}`) : "",
    task.repo ? (en ? `\nRepository: ${task.repo}` : `\n仓库：${task.repo}`) : "",
  ].filter(Boolean).join("\n");
}

const bridgeInvoke: Invoke = (channel, payload) => window.moshi.invoke(channel, payload);

export function AssignToBotDialog({
  tasks,
  hosts,
  language,
  invoke = bridgeInvoke,
  onClose,
  onAssigned,
}: {
  /** Snapshot of the tasks at the moment the user clicked. */
  tasks: readonly TaskRecord[];
  hosts: readonly HostSnapshot[];
  language?: Language;
  invoke?: Invoke;
  onClose(): void;
  onAssigned(conversationId: string): void;
}): React.JSX.Element {
  const lang = activeLanguage(language);
  const en = lang === "en";
  const [workspace, setWorkspace] = useState<BotWorkspaceSnapshot>();
  const [botId, setBotId] = useState("");
  const [selected, setSelected] = useState<TakeoverTarget[]>([]);
  const [assignment, setAssignment] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // Tasks already handed over in an earlier attempt that failed part-way; never create them twice.
  const assigned = useRef(new Set<string>());
  // Picked keys already turned into Moshi connections; a retry reuses them and keeps the user's picks.
  const resolvedRef = useRef(new Map<string, TakeoverTarget>());
  // Names captured when picking; a session added meanwhile may be listed under its new id.
  const labels = useRef(new Map<string, string>());
  const conversationRef = useRef<string | undefined>(undefined);
  // Closing after a partial failure still opens the chat where the handed-over tasks are.
  const close = (): void => {
    if (assigned.current.size > 0 && conversationRef.current) onAssigned(conversationRef.current);
    else onClose();
  };
  const closeRef = useRef(close);
  closeRef.current = close;
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;

  useEffect(() => {
    void invoke<BotWorkspaceSnapshot>(botChannels.snapshot).then((snapshot) => {
      setWorkspace(snapshot);
      setBotId((current) => current || snapshot.bots[0]?.id || "");
    }).catch((caught: unknown) => setError(errorText(caught)));
    // Loaded once when the dialog opens.
  }, []);

  const live = useLiveTmux(hosts, true, invoke);
  const options = useMemo(() => takeoverOptions(hosts, workspace?.executions ?? [], live, lang), [hosts, workspace?.executions, live, lang]);
  // Re-propose only when the chosen sessions change, so manual picks survive parent re-renders.
  useEffect(() => {
    setAssignment(proposeAssignment(tasksRef.current, selected));
  }, [selected]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !event.isComposing && !busy) closeRef.current();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [busy]);

  const notes = liveTmuxNotes(hosts, live, lang);
  // A picked session that was added as a connection is listed under its new id.
  const pickedAs = (target: TakeoverTarget): string => key(resolvedRef.current.get(key(target)) ?? target);
  const isSelected = (option: TakeoverOption): boolean => selected.some((target) => key(target) === key(option) || pickedAs(target) === key(option));
  const toggle = (option: TakeoverOption): void => {
    labels.current.set(key(option), `${option.hostName} / ${option.name}`);
    setSelected((current) => isSelected(option)
      ? current.filter((target) => key(target) !== key(option) && pickedAs(target) !== key(option))
      : [...current, { hostId: option.hostId, sessionId: option.sessionId }]);
  };

  const confirm = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      // Sessions picked from the host's tmux list become Moshi connections first, one at a time,
      // so a failure part-way keeps the ones already added for the retry.
      for (const target of selected) {
        if (resolvedRef.current.has(key(target))) continue;
        const option = options.find((candidate) => key(candidate) === key(target));
        const [resolved] = await resolveTargets([option ?? target], invoke, lang);
        resolvedRef.current.set(key(target), resolved);
      }
      const conversation = await invoke<BotConversationRecord>(botChannels.openDirect, botId);
      conversationRef.current = conversation.id;
      // One execution per task; tasks sharing a session run one after another.
      for (const task of tasks) {
        if (assigned.current.has(task.id)) continue;
        const target = resolvedRef.current.get(assignment[task.id] ?? "");
        if (!target) continue;
        await invoke(executionChannels.create, {
          conversationId: conversation.id,
          botId,
          clientMessageId: newClientMessageId(),
          goal: taskGoal(task, lang),
          targets: [target],
          taskIds: [task.id],
        });
        assigned.current.add(task.id);
      }
      onAssigned(conversation.id);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(false);
    }
  };

  const nameOf = (value: string): string => {
    const option = options.find((candidate) => key(candidate) === value);
    return labels.current.get(value) ?? (option ? `${option.hostName} / ${option.name}` : value);
  };

  return (
    <div className="bot-modal-backdrop bot-modal-backdrop--standalone" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget && !busy) close();
    }}>
      <section className="bot-picker-dialog bot-assign" role="dialog" aria-modal="true" aria-label={en ? "Assign to Bot" : "交给 Bot"}>
        <header>
          <div><small>{en ? `${tasks.length} ${tasks.length === 1 ? "task" : "tasks"} · Only tasks selected when clicked` : `${tasks.length} 个任务 · 只包含点击时选中的任务`}</small><h2>{en ? "Assign to Bot" : "交给 Bot"}</h2></div>
        </header>
        <div className="bot-picker-dialog__list">
          <label className="bot-assign__field">
            <span>{en ? "Assigned Bot" : "负责的 Bot"}</span>
            <select autoFocus value={botId} disabled={assigned.current.size > 0} onChange={(event) => setBotId(event.target.value)} aria-label={en ? "Assigned Bot" : "负责的 Bot"}>
              {(workspace?.bots ?? []).map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
            </select>
          </label>
          {workspace && workspace.bots.length === 0 ? <p className="bot-action-error">{en ? "No Bots yet. Create one in Bot mode first, then assign tasks to it." : "还没有 Bot。先在 Bot 模式中创建一个 Bot，再把任务交给它。"}</p> : null}
          <h3 className="bot-takeover__host">{en ? "Sessions to run these tasks" : "推进这些任务的会话"}</h3>
          {options.length === 0 && notes.length === 0 ? <p>{en ? "No tmux sessions on this host yet. Start Codex or Claude Code in tmux on the host first." : "主机上还没有 tmux 会话。先在主机上用 tmux 启动 Codex 或 Claude Code。"}</p> : options.map((option) => (
            <label key={key(option)} className={`bot-takeover__option${isSelected(option) ? " selected" : ""}${option.disabled ? " disabled" : ""}`}>
              <input type="checkbox" checked={isSelected(option)} disabled={Boolean(option.disabled) || busy || assigned.current.size > 0} onChange={() => toggle(option)} aria-label={`${option.hostName} ${option.name}`} />
              <span><strong>{option.hostName} / {option.name}</strong><small>{option.disabled ?? (option.busyWith ? (en ? "Already driven by a Bot; new tasks will queue behind it" : "已有 Bot 在推进，新任务排在后面") : option.detail || (en ? "tmux session" : "tmux 会话"))}</small></span>
            </label>
          ))}
          {notes.map((note) => <p key={note} className="bot-takeover__note">{note}</p>)}
          {selected.length > 0 ? (
            <>
              <h3 className="bot-takeover__host">{en ? "Suggested assignment (editable)" : "分配建议（可修改）"}</h3>
              {tasks.map((task) => (
                <label key={task.id} className="bot-assign__row">
                  <span>{task.title}</span>
                  <select
                    aria-label={en ? `Session for ${task.title}` : `${task.title} 的会话`}
                    value={assignment[task.id] ?? ""}
                    onChange={(event) => setAssignment((current) => ({ ...current, [task.id]: event.target.value }))}
                  >
                    {selected.map((target) => <option key={key(target)} value={key(target)}>{nameOf(key(target))}</option>)}
                  </select>
                </label>
              ))}
              <p className="bot-assign__hint">{en ? "Tasks on the same session run sequentially; different sessions can run in parallel. Before starting each task, the Bot checks context and confirms its plan with you." : "同一会话分到的任务按顺序逐个推进；不同会话可以并行。每个任务开始前 Bot 都会先了解进展，再和你确认方案。"}</p>
            </>
          ) : null}
          {error ? <p className="bot-action-error" role="alert">{error}</p> : null}
        </div>
        <footer className="bot-takeover__footer">
          <button type="button" onClick={close}>{assigned.current.size > 0 ? (en ? "Close and view assigned tasks" : "关闭并查看已分配的任务") : (en ? "Cancel" : "取消")}</button>
          <button type="button" className="primary" disabled={busy || !botId || selected.length === 0} onClick={() => void confirm()}>
            {busy ? (en ? "Assigning…" : "正在分配…") : (en ? "Confirm assignment" : "确认分配")}
          </button>
        </footer>
      </section>
    </div>
  );
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^Error invoking remote method '[^']+': (Error: )?/u, "");
}
