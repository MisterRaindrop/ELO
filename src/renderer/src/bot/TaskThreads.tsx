import { useEffect, useMemo, useRef, useState } from "react";
import type { BoardStageRecord, Language, TaskRecord } from "../../../shared/contracts";
import { botChannels, type BotMessageRecord, type ThreadReviewAction, type ThreadSummary } from "../../../shared/bot-contracts";
import { activeLanguage, localeTag } from "../locale";
import type { BotClient } from "./bot-client";
import { Presence } from "../Presence";

/**
 * The task switcher of a conversation whose board tasks each have a thread: the bar above the
 * composer (its ⌘ button opens the quick actions, 关联任务 among them), the task list it opens
 * upwards, the dialog that links tasks, and the shortcuts. Threads that wait for the user form a
 * queue in the order they got there; 下一个任务 opens its head.
 */

export type ThreadShortcut = "tasks" | "next" | "prev" | "accept" | "revise";

export const defaultThreadKeys: Record<ThreadShortcut, string> = { tasks: "T", next: "Space", prev: "Shift+Space", accept: "Enter", revise: "R" };
export const threadKeyNames: Record<ThreadShortcut, string> = {
  tasks: "打开关联任务",
  next: "下一个任务",
  prev: "上一个任务",
  accept: "主要操作（如允许、确认、收尾）",
  revise: "次要操作（如拒绝、再改）",
};
const threadKeyNamesEn: Record<ThreadShortcut, string> = {
  tasks: "Open linked tasks",
  next: "Next task",
  prev: "Previous task",
  accept: "Primary action (Allow, Confirm, Close)",
  revise: "Secondary action (Deny, Revise)",
};

export interface ThreadPrefs {
  /** How many tasks the list shows before it scrolls. */
  rows: number;
  keys: Record<ThreadShortcut, string>;
}

const PREFS_KEY = "moshi-hub.thread-switcher";
const SELECTION_KEY = "moshi-hub.bot-active-thread";
export const threadRowChoices = [3, 5, 8] as const;

export function readThreadPrefs(): ThreadPrefs {
  const stored = readJson(PREFS_KEY) as Partial<ThreadPrefs> | undefined;
  const keys = { ...defaultThreadKeys };
  for (const name of Object.keys(keys) as ThreadShortcut[]) {
    const value = stored?.keys?.[name];
    if (typeof value === "string" && value) keys[name] = value;
  }
  const rows = threadRowChoices.includes(stored?.rows as never) ? stored!.rows! : 3;
  return { rows, keys };
}

export function writeThreadPrefs(prefs: ThreadPrefs): void {
  writeJson(PREFS_KEY, prefs);
}

/** The open thread of each conversation, so returning to a conversation reopens it. */
export function readThreadSelection(): Record<string, string> {
  const stored = readJson(SELECTION_KEY);
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {};
  return Object.fromEntries(Object.entries(stored).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

export function writeThreadSelection(selection: Record<string, string>): void {
  writeJson(SELECTION_KEY, selection);
}

function readJson(key: string): unknown {
  try {
    const value = window.localStorage?.getItem(key);
    return value ? JSON.parse(value) as unknown : undefined;
  } catch {
    return undefined;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    window.localStorage?.setItem(key, JSON.stringify(value));
  } catch {
    // A preference only; losing it restores the defaults.
  }
}

/** `Shift+Space`, `⌘+K`, `R`; undefined for a modifier pressed alone. */
export function keyCombo(event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">): string | undefined {
  const key = event.key === " " ? "Space" : event.key.length === 1 ? event.key.toUpperCase() : event.key;
  if (["Shift", "Meta", "Control", "Alt", "CapsLock", "Dead", "Process", "Unidentified"].includes(key)) return undefined;
  return [event.metaKey && "⌘", event.ctrlKey && "Ctrl", event.altKey && "⌥", event.shiftKey && "Shift", key].filter(Boolean).join("+");
}

export function keyLabel(combo: string, language?: Language): string {
  const en = activeLanguage(language) === "en";
  return combo.replace("Shift+", "⇧").replace("Space", en ? "Space" : "空格").replace("Enter", "⏎").replace("Escape", "Esc");
}

/** The threads of `parentId`, read again whenever one of them or the conversation changes. */
export function useThreads(client: BotClient, parentId: string, enabled: boolean): ThreadSummary[] {
  // Kept with the conversation they belong to: on the render that switches conversations the
  // effect below has not cleared them yet, and another conversation's threads must not show.
  const [threads, setThreads] = useState<{ parentId: string; list: ThreadSummary[] }>({ parentId: "", list: [] });
  useEffect(() => {
    setThreads({ parentId, list: [] });
    if (!enabled || !parentId) return;
    let cancelled = false;
    let requestId = 0;
    let knownThreadIds = new Set<string>();
    const load = (): void => {
      const currentRequest = ++requestId;
      void client.invoke<ThreadSummary[]>(botChannels.threads, { conversationId: parentId })
        .then((list) => {
          if (cancelled || currentRequest !== requestId || !Array.isArray(list)) return;
          knownThreadIds = new Set(list.map((thread) => thread.id));
          setThreads({ parentId, list });
        })
        .catch(() => undefined);
    };
    load();
    // Execution events may name only the child thread, without its parent ID.
    const off = client.onChanged((event) => {
      if (event.conversationIds.some((id) => id === parentId || knownThreadIds.has(id))) load();
    });
    return () => {
      cancelled = true;
      off();
    };
  }, [client, enabled, parentId]);
  return threads.parentId === parentId ? threads.list : noThreads;
}

const noThreads: ThreadSummary[] = [];

export function reviewThread(client: BotClient, threadId: string, action: ThreadReviewAction): Promise<ThreadSummary[]> {
  return client.invoke<ThreadSummary[]>(botChannels.threadReview, { threadId, action });
}

/** One of the two quick actions for what the open thread waits for. */
export interface ThreadAction {
  label: string;
  run(): void;
}

const groupLabelsZh: Record<ThreadSummary["status"], string> = {
  waiting: "等你决定 · 按完成先后排队",
  running: "运行中",
  idle: "空闲",
  closed: "已收尾",
};
const groupLabelsEn: Record<ThreadSummary["status"], string> = {
  waiting: "Needs you · ordered by finish time",
  running: "Running",
  idle: "Idle",
  closed: "Closed",
};

export interface ThreadBarProps {
  threads: readonly ThreadSummary[];
  /** The open thread; undefined is the conversation itself (主对话). */
  activeId?: string;
  conversationName: string;
  language?: Language;
  /** Quick actions shown; ⌘ opens and closes them. */
  expanded: boolean;
  onExpandedChange(expanded: boolean): void;
  listOpen: boolean;
  onListOpenChange(open: boolean): void;
  rows: number;
  keys: Record<ThreadShortcut, string>;
  /** What the open thread is doing, e.g. "等你决定" or the Agent's latest step. */
  state?: { label: string; tone: "waiting" | "running" | "quiet" };
  accept?: ThreadAction;
  revise?: ThreadAction;
  canPrev: boolean;
  /** A short message after 下一个任务 found nothing to review. */
  notice?: string;
  who(thread: ThreadSummary): string;
  onOpen(threadId: string | undefined): void;
  onNext(): void;
  onPrev(): void;
  onLinkMore(): void;
  /** Takes the task out of the conversation; running work in it is stopped first. */
  onUnlink(threadId: string): void;
}

export function ThreadBar(props: ThreadBarProps): React.JSX.Element {
  const { threads, activeId, expanded, listOpen, rows, keys, language } = props;
  const lang = activeLanguage(language);
  const en = lang === "en";
  const groupLabels = en ? groupLabelsEn : groupLabelsZh;
  const queue = threads.filter((thread) => thread.status === "waiting");
  const waitingOthers = queue.filter((thread) => thread.id !== activeId).length;
  const fresh = queue.some((thread) => thread.unread && thread.id !== activeId);
  const running = threads.filter((thread) => thread.status === "running").length;
  // The list's order is the keyboard's: the conversation itself, then the threads as grouped.
  const order = useMemo(() => [undefined, ...threads.map((thread) => thread.id)], [threads]);
  const [highlight, setHighlight] = useState(0);
  // The row asking whether to unlink its task.
  const [confirming, setConfirming] = useState<string>();
  useEffect(() => {
    if (!listOpen) setConfirming(undefined);
  }, [listOpen]);
  const listRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const previousSelection = useRef({ activeId, listOpen: false });
  useEffect(() => {
    const previous = previousSelection.current;
    previousSelection.current = { activeId, listOpen };
    if (!listOpen) return;
    setHighlight((current) => !previous.listOpen || previous.activeId !== activeId
      ? Math.max(0, order.indexOf(activeId)) : Math.min(current, order.length - 1));
  }, [activeId, listOpen, order]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>("[data-highlight='true']")?.scrollIntoView?.({ block: "nearest" });
  }, [highlight, listOpen]);
  useEffect(() => {
    if (!listOpen) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing) return;
      const combo = keyCombo(event);
      if (confirming) {
        // The confirmation's own buttons take Enter; Escape only backs out of it.
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          setConfirming(undefined);
        }
        return;
      }
      // Let a focused row, remove button, or unrelated control handle its own Enter.
      if (keyBelongsToFocus(event)) return;
      if (event.key === "Enter" && event.target !== document.body && !listRef.current?.contains(event.target as Node)) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setHighlight((current) => (current + (event.key === "ArrowDown" ? 1 : -1) + order.length) % order.length);
      } else if (event.key === "Enter") {
        event.preventDefault();
        props.onListOpenChange(false);
        props.onOpen(order[highlight]);
      } else if (event.key === "Escape" || combo === keys.tasks) {
        event.preventDefault();
        event.stopPropagation();
        props.onListOpenChange(false);
      }
    };
    // Clicking elsewhere closes the list; the bar's own buttons decide for themselves.
    const onPointerDown = (event: MouseEvent): void => {
      if (!barRef.current?.contains(event.target as Node)) props.onListOpenChange(false);
    };
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("mousedown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("mousedown", onPointerDown);
    };
  });

  const title = (shortcut: ThreadShortcut): string => en ? `Shortcut ${keyLabel(keys[shortcut], lang)}` : `快捷键 ${keyLabel(keys[shortcut], lang)}`;
  const groups = (["waiting", "running", "idle", "closed"] as const)
    .map((status) => ({ status, items: threads.filter((thread) => thread.status === status) }))
    .filter((group) => group.items.length > 0);
  let index = 0;
  return (
    <div className={`bot-thread-bar${expanded ? "" : " bot-thread-bar--closed"}`} ref={barRef}>
      <button
        type="button"
        className="bot-thread-bar__toggle"
        aria-label={expanded ? (en ? "Collapse quick actions" : "收起快捷操作") : (en ? "Expand quick actions" : "展开快捷操作")}
        title={expanded ? (en ? "Collapse quick actions" : "收起快捷操作") : (en ? "Expand quick actions" : "展开快捷操作")}
        aria-expanded={expanded}
        onClick={() => {
          if (expanded) props.onListOpenChange(false);
          props.onExpandedChange(!expanded);
        }}
      >
        <CommandIcon />
        <ChevronUpIcon />
        {!expanded && (queue.length > 0 || running > 0) ? <i className={`bot-thread-bar__badge bot-thread-bar__badge--${queue.length > 0 ? "waiting" : "running"}`} aria-hidden="true" /> : null}
      </button>
      <div className="bot-thread-bar__chips" aria-hidden={!expanded}>
        <button type="button" className="bot-thread-chip" aria-haspopup="listbox" aria-expanded={listOpen} title={title("tasks")} tabIndex={expanded ? 0 : -1}
          onClick={() => props.onListOpenChange(!listOpen)}>
          {fresh ? <i className="bot-thread-dot bot-thread-dot--waiting" aria-label={en ? "Newly finished task" : "有新完成的任务"} /> : null}
          {en ? "Linked tasks" : "关联任务"} <span className="bot-thread-chip__count">{threads.length}</span><ChevronUpIcon />
        </button>
        {props.notice ?? props.state ? (
          <span className={`bot-thread-chip bot-thread-chip--state bot-thread-chip--${props.notice ? "quiet" : props.state!.tone}`} role="status">
            {!props.notice && props.state!.tone === "running" ? <span className="bot-spinner" aria-hidden="true" /> : null}
            {props.notice ?? props.state!.label}
          </span>
        ) : null}
        {props.accept ? <button type="button" className="bot-thread-chip bot-thread-chip--primary" title={title("accept")} tabIndex={expanded ? 0 : -1} onClick={props.accept.run}>{props.accept.label}</button> : null}
        {props.revise ? <button type="button" className="bot-thread-chip" title={title("revise")} tabIndex={expanded ? 0 : -1} onClick={props.revise.run}>{props.revise.label}</button> : null}
        <button type="button" className="bot-thread-chip bot-thread-chip--nav" title={title("prev")} disabled={!props.canPrev} tabIndex={expanded ? 0 : -1} onClick={props.onPrev}>{en ? "Previous task" : "上一个任务"}</button>
        <button type="button" className={`bot-thread-chip${waitingOthers > 0 && !props.accept ? " bot-thread-chip--primary" : ""}`} title={title("next")} tabIndex={expanded ? 0 : -1} onClick={props.onNext}>
          {en ? "Next task" : "下一个任务"}{waitingOthers > 0 ? <span className="bot-thread-chip__count">{en ? `${waitingOthers} pending` : `${waitingOthers} 待审`}</span> : null}
        </button>
      </div>
      <Presence open={listOpen}>{listOpen ? (
        <div className="bot-popover bot-thread-list" role="listbox" aria-label={en ? "Linked tasks" : "关联任务"}>
          <div className="bot-thread-list__head">
            <strong>{en ? "Linked tasks" : "关联任务"}</strong>
            <span><i className="bot-thread-dot bot-thread-dot--waiting" aria-hidden="true" />{en ? `${queue.length} pending` : `${queue.length} 待审`}</span>
            <span><i className="bot-thread-dot bot-thread-dot--running" aria-hidden="true" />{en ? `${running} running` : `${running} 运行`}</span>
          </div>
          <div className="bot-thread-list__rows" ref={listRef} style={{ maxHeight: `${rows * 48 + 64}px` }}>
            <ThreadRow
              selected={activeId === undefined}
              highlighted={highlight === index++}
              onClick={() => { props.onListOpenChange(false); props.onOpen(undefined); }}
              dot="main"
              title={en ? "Main chat" : "主对话"}
              meta={props.conversationName}
              en={en}
            />
            {groups.map((group) => (
              <div key={group.status} role="group" aria-label={groupLabels[group.status]}>
                <div className="bot-thread-list__group">{groupLabels[group.status]}</div>
                {group.items.map((thread) => {
                  const position = queue.indexOf(thread) + 1;
                  if (confirming === thread.id) {
                    index++;
                    return (
                      <div key={thread.id} className="bot-thread-row bot-thread-row--confirm" role="alertdialog" aria-label={en ? `Unlink "${thread.title}"` : `取消关联「${thread.title}」`}>
                        <i className={`bot-thread-dot bot-thread-dot--${thread.status}`} aria-hidden="true" />
                        <span className="bot-thread-row__title">{en ? `Unlink "${thread.title}"?` : `取消关联「${thread.title}」？`}</span>
                        <span className="bot-thread-row__meta">{en
                          ? `${thread.status === "running" ? "Running Bot work will stop first. " : ""}Chat history is cleared; the board task card and worktree are kept.`
                          : `${thread.status === "running" ? "会先停止 Bot 的推进；" : ""}对话记录会清除，看板任务卡和 worktree 保留`}</span>
                        <span className="bot-thread-row__confirm">
                          <button type="button" autoFocus onClick={() => setConfirming(undefined)}>{en ? "Keep" : "保留"}</button>
                          <button type="button" className="danger" onClick={() => { setConfirming(undefined); props.onUnlink(thread.id); }}>{en ? "Unlink" : "取消关联"}</button>
                        </span>
                      </div>
                    );
                  }
                  return (
                    <ThreadRow
                      key={thread.id}
                      onRemove={() => setConfirming(thread.id)}
                      selected={thread.id === activeId}
                      highlighted={highlight === index++}
                      onClick={() => { props.onListOpenChange(false); props.onOpen(thread.id); }}
                      dot={thread.status}
                      title={thread.title}
                      meta={props.who(thread)}
                      en={en}
                      state={thread.status === "waiting"
                        ? <><span className={thread.unread ? "bot-thread-row__new" : undefined}>{en ? `#${position}${thread.unread ? " · New" : ""}` : `第 ${position} 个${thread.unread ? " · 新" : ""}`}</span>{thread.queuedAt ? timeOf(thread.queuedAt, lang) : ""}</>
                        : thread.status === "running" ? <span className="bot-thread-row__running">{en ? "Running" : "运行中"}</span> : groupLabels[thread.status]}
                    />
                  );
                })}
              </div>
            ))}
          </div>
          <button type="button" className="bot-thread-list__more" onClick={() => { props.onListOpenChange(false); props.onLinkMore(); }}>{en ? "+ Link more tasks…" : "＋ 关联更多任务…"}</button>
        </div>
      ) : null}</Presence>
    </div>
  );
}

const cardLabelsZh: Record<ThreadSummary["status"], string> = { waiting: "等你决定", running: "运行中", idle: "空闲", closed: "已收尾" };
const cardLabelsEn: Record<ThreadSummary["status"], string> = { waiting: "Needs you", running: "Running", idle: "Idle", closed: "Closed" };

/**
 * A linked task in the conversation's stream, folded: its state and latest message; a click switches to it.
 */
export function ThreadCard({ thread, who, language, onOpen }: {
  thread: ThreadSummary; who(thread: ThreadSummary): string; language?: Language; onOpen(): void;
}): React.JSX.Element {
  const en = activeLanguage(language) === "en";
  const cardLabels = en ? cardLabelsEn : cardLabelsZh;
  const preview = thread.preview ? thread.preview.text.replace(/\s+/gu, " ").trim() : "";
  return (
    <button type="button" className={`bot-thread-card bot-thread-card--${thread.status}`} title={en ? "Switch to this task" : "切到这个任务"} onClick={onOpen}>
      <span className="bot-thread-card__head">
        <i className={`bot-thread-dot bot-thread-dot--${thread.status}`} aria-hidden="true" />
        <strong>{thread.title}</strong>
        <span className="bot-thread-card__meta">{[cardLabels[thread.status], thread.botId ? who(thread) : undefined].filter(Boolean).join(" · ")}</span>
        {thread.unread ? <span className="bot-thread-row__new">{en ? "New" : "新"}</span> : null}
        <span className="bot-thread-card__action">{en ? "Open ›" : "切换 ›"}</span>
      </span>
      {preview ? <span className="bot-thread-card__preview">{thread.preview!.sender === "me" ? (en ? "You: " : "你：") : ""}{preview}</span> : null}
    </button>
  );
}

export type FoldedMessage = { kind: "message"; message: BotMessageRecord } | { kind: "fold"; messages: BotMessageRecord[] };

/** Three or more process notes in a row fold into one line; the latest note of the run stays visible. */
export function foldProcess(messages: readonly BotMessageRecord[]): FoldedMessage[] {
  const items: FoldedMessage[] = [];
  let run: BotMessageRecord[] = [];
  const flush = (): void => {
    if (run.length >= 3) items.push({ kind: "fold", messages: run.slice(0, -1) }, { kind: "message", message: run.at(-1)! });
    else items.push(...run.map((message) => ({ kind: "message" as const, message })));
    run = [];
  };
  for (const message of messages) {
    if (message.sender === "system" && !message.meta) run.push(message);
    else {
      flush();
      items.push({ kind: "message", message });
    }
  }
  flush();
  return items;
}

function ThreadRow({ selected, highlighted, onClick, onRemove, dot, title, meta, state, en = false }: {
  selected: boolean; highlighted: boolean; onClick(): void; onRemove?(): void; dot: ThreadSummary["status"] | "main"; title: string; meta: string; state?: React.ReactNode; en?: boolean;
}): React.JSX.Element {
  const row = (
    <button type="button" role="option" aria-selected={selected} data-highlight={highlighted} className={`bot-thread-row${selected ? " selected" : ""}${highlighted ? " highlighted" : ""}`} onClick={onClick}>
      <i className={`bot-thread-dot bot-thread-dot--${dot}`} aria-hidden="true" />
      <span className="bot-thread-row__title">{title}</span>
      <span className="bot-thread-row__meta">{meta}</span>
      {state ? <span className="bot-thread-row__state">{state}</span> : null}
    </button>
  );
  if (!onRemove) return row;
  return (
    <div className="bot-thread-row-shell">
      {row}
      <button type="button" className="bot-thread-row__remove" aria-label={en ? `Unlink "${title}"` : `取消关联「${title}」`} title={en ? "Unlink" : "取消关联"} onClick={onRemove}>×</button>
    </div>
  );
}

const timeFormats: Record<"en-US" | "zh-CN", Intl.DateTimeFormat> = {
  "zh-CN": new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit" }),
  "en-US": new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit" }),
};

function timeOf(value: string, language?: Language): string {
  return timeFormats[localeTag(language)].format(new Date(value));
}

/**
 * Picks board tasks to give threads of their own: several single tasks, or every open task of
 * one column. Tasks that already have a thread here are shown as linked.
 */
export function TaskLinkDialog({ mode, tasks, stages, linkedTaskIds, max, language, onLink, onClose }: {
  mode: "task" | "stage";
  tasks: readonly TaskRecord[];
  stages: readonly BoardStageRecord[];
  linkedTaskIds: ReadonlySet<string>;
  /** How many threads the conversation may still get. */
  max: number;
  language?: Language;
  onLink(taskIds: string[]): void;
  onClose(): void;
}): React.JSX.Element {
  const en = activeLanguage(language) === "en";
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const stageName = (id: string): string => {
    const stage = stages.find((entry) => entry.id === id);
    return stage ? (en ? stage.labelEn || stage.labelZh : stage.labelZh) : (en ? "Ungrouped" : "未分组");
  };
  const open = tasks.filter((task) => !task.completed);
  const toggle = (id: string): void => setPicked((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id);
    else if (next.size < max) next.add(id);
    return next;
  });
  return (
    <div className="bot-modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="bot-picker-dialog bot-task-link-dialog" role="dialog" aria-modal="true" aria-label={mode === "task" ? (en ? "Link tasks" : "关联任务") : (en ? "Link column" : "关联整列")}>
        <header>
          <div><small>{en ? "Each task gets its own thread and starts only after you describe what to do" : "每个任务一个对话，在里面说要做什么后才开始"}</small><h2>{mode === "task" ? (en ? "Select tasks (multi-select)" : "选择任务（可多选）") : (en ? "Select column" : "选择整列")}</h2></div>
          <button type="button" className="bot-close-button" aria-label={en ? "Close" : "关闭"} onClick={onClose}>×</button>
        </header>
        <div className="bot-picker-dialog__list">
          {mode === "task" ? (
            open.length > 0 ? open.map((task) => {
              const linked = linkedTaskIds.has(task.id);
              return (
                <label key={task.id} className={`bot-task-link-dialog__task${linked ? " linked" : ""}`}>
                  <input type="checkbox" checked={linked || picked.has(task.id)} disabled={linked || (!picked.has(task.id) && picked.size >= max)} onChange={() => toggle(task.id)} />
                  <span><strong>{task.title}</strong><small>{stageName(task.stage)}</small></span>
                  {linked ? <em>{en ? "Linked" : "已关联"}</em> : null}
                </label>
              );
            }) : <p>{en ? "No open tasks on the board." : "看板上没有未完成的任务。"}</p>
          ) : (
            stages.length > 0 ? stages.map((stage) => {
              const fresh = open.filter((task) => task.stage === stage.id && !linkedTaskIds.has(task.id));
              const tooMany = fresh.length > max;
              return (
                <button type="button" key={stage.id} disabled={fresh.length === 0 || tooMany} onClick={() => onLink(fresh.map((task) => task.id))}>
                  <span><strong>{en ? stage.labelEn || stage.labelZh : stage.labelZh}</strong><small>{fresh.length === 0 ? (en ? "No new tasks to link" : "没有要关联的新任务") : tooMany ? (en ? `${fresh.length} tasks exceed the remaining limit of ${max}; select tasks individually` : `${fresh.length} 个任务，超过还能关联的 ${max} 个，请改为逐个选择`) : (en ? `Link ${fresh.length} ${fresh.length === 1 ? "task" : "tasks"}` : `关联 ${fresh.length} 个任务`)}</small></span>
                </button>
              );
            }) : <p>{en ? "No columns on the board yet." : "看板上还没有列。"}</p>
          )}
        </div>
        {mode === "task" ? (
          <footer className="bot-task-link-dialog__actions">
            <small>{max <= 0 ? (en ? "This chat has reached the linked-task limit. Close or unlink some first." : "这个对话关联的任务已满，先收尾或移除一些。") : (en ? `Up to ${max} more can be linked` : `还能关联 ${max} 个`)}</small>
            <button type="button" onClick={onClose}>{en ? "Cancel" : "取消"}</button>
            <button type="button" className="primary" disabled={picked.size === 0} onClick={() => onLink([...picked])}>{picked.size ? (en ? `Link ${picked.size} ${picked.size === 1 ? "task" : "tasks"}` : `关联 ${picked.size} 个任务`) : (en ? "Select tasks" : "选择任务")}</button>
          </footer>
        ) : null}
      </section>
    </div>
  );
}

/** The switcher's own settings: rows shown and shortcuts, which work outside text fields. */
export function ThreadSettingsDialog({ prefs, language, onChange, onClose }: { prefs: ThreadPrefs; language?: Language; onChange(prefs: ThreadPrefs): void; onClose(): void }): React.JSX.Element {
  const lang = activeLanguage(language);
  const en = lang === "en";
  const keyNames = en ? threadKeyNamesEn : threadKeyNames;
  const [recording, setRecording] = useState<ThreadShortcut>();
  const [swapped, setSwapped] = useState<string>();
  useEffect(() => {
    if (!recording) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") { setRecording(undefined); return; }
      const combo = keyCombo(event);
      if (!combo) return;
      const keys = { ...prefs.keys };
      const clash = (Object.keys(keys) as ThreadShortcut[]).find((name) => name !== recording && keys[name] === combo);
      if (clash) {
        keys[clash] = keys[recording];
        setSwapped(en
          ? `"${keyNames[clash]}" previously used ${keyLabel(combo, lang)} and was swapped.`
          : `“${keyNames[clash]}”原来用 ${keyLabel(combo, lang)}，已和它互换。`);
      } else setSwapped(undefined);
      keys[recording] = combo;
      onChange({ ...prefs, keys });
      setRecording(undefined);
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [en, keyNames, lang, onChange, prefs, recording]);
  return (
    <div className="bot-modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="bot-picker-dialog bot-thread-settings" role="dialog" aria-modal="true" aria-label={en ? "Task switcher settings" : "任务切换设置"}>
        <header>
          <div><small>{en ? "Linked tasks" : "关联任务"}</small><h2>{en ? "Task switcher settings" : "任务切换设置"}</h2></div>
          <button type="button" className="bot-close-button" aria-label={en ? "Close" : "关闭"} onClick={onClose}>×</button>
        </header>
        <div className="bot-thread-settings__body">
          <div className="bot-thread-settings__row">
            <span><strong>{en ? "Visible tasks in list" : "列表同时显示几个任务"}</strong><small>{en ? "Scroll for more" : "多出来的上下滚动"}</small></span>
            <span className="bot-thread-settings__segment" role="radiogroup" aria-label={en ? "Visible task count" : "显示任务数"}>
              {threadRowChoices.map((rows) => (
                <button type="button" role="radio" aria-checked={prefs.rows === rows} className={prefs.rows === rows ? "selected" : undefined} key={rows} onClick={() => onChange({ ...prefs, rows })}>{rows}</button>
              ))}
            </span>
          </div>
          <h3>{en ? "Shortcuts" : "快捷键"} <small>{en ? "Outside text inputs" : "在输入框外按"}</small></h3>
          {(Object.keys(keyNames) as ThreadShortcut[]).map((name) => (
            <div className="bot-thread-settings__row" key={name}>
              <span><strong>{keyNames[name]}</strong></span>
              <button type="button" className={`bot-thread-settings__key${recording === name ? " recording" : ""}`} onClick={() => setRecording(name)}>
                {recording === name ? (en ? "Press a new key…" : "按下新的键…") : keyLabel(prefs.keys[name], lang)}
              </button>
            </div>
          ))}
          {swapped ? <p className="bot-thread-settings__note" role="status">{swapped}</p> : null}
        </div>
        <footer className="bot-task-link-dialog__actions">
          <small>{en ? "Click a key box, then press a new key. Esc cancels." : "点按键框后按下新的键，Esc 取消。"}</small>
          <button type="button" onClick={() => { setSwapped(undefined); onChange({ ...prefs, keys: { ...defaultThreadKeys } }); }}>{en ? "Reset defaults" : "恢复默认"}</button>
          <button type="button" className="primary" onClick={onClose}>{en ? "Done" : "完成"}</button>
        </footer>
      </section>
    </div>
  );
}

/** True when a key press belongs to whatever has focus (typing, a menu, a focused button) rather than to the shortcuts. */
export function keyBelongsToFocus(event: KeyboardEvent): boolean {
  const target = event.target as HTMLElement | null;
  if (!target || event.isComposing) return true;
  if (target.closest("input, textarea, select, [contenteditable='true'], [role='menu'], [role='dialog']")) return true;
  // A focused button keeps Enter and Space for its own click.
  return Boolean(target.closest("button, a")) && (event.key === "Enter" || event.key === " ");
}

function CommandIcon(): React.JSX.Element {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M9 6v12M15 6v12M6 9h12M6 15h12" />
      <path d="M9 6a3 3 0 1 0-3 3M15 6a3 3 0 1 1 3 3M9 18a3 3 0 1 1-3-3M15 18a3 3 0 1 0 3-3" />
    </svg>
  );
}

function ChevronUpIcon(): React.JSX.Element {
  return (
    <svg className="bot-thread-chevron" aria-hidden="true" viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="2.4">
      <path d="m6 15 6-6 6 6" />
    </svg>
  );
}
