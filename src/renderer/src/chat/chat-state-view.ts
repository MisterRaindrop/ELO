import type {
  ChatEvent,
  ChatFeed,
  ChatPrompt,
  ChatRunningSummary,
  ChatSnapshot,
  ChatStatus,
  QueuedChatMessage,
} from "./chat-feed";

export type ChatLanguage = "zh-CN" | "en";
export interface ChatViewInput {
  language?: ChatLanguage;
  running?: boolean;
  justSent?: boolean;
  stopping?: boolean | { ms: number };
  thinking?: boolean;
  streaming?: boolean;
  step?: boolean;
  hook?: { name: string; ms: number };
  quiet?: number;
  elapsed?: number;
  wait?: "approval" | "question";
  offline?: { ms: number };
  failed?: boolean;
  ended?: "done" | "stopped" | "failed";
  background?: number;
  queue?: number;
  draft?: boolean;
  unread?: boolean;
  archived?: boolean;
  can?: { voice?: boolean; mention?: boolean };
}
const marks = {
  archived: null,
  idle: null,
  waiting: "uk-dot uk-dot--waiting",
  running: "uk-spin",
  failed: "uk-dot uk-dot--failed",
  unread: "uk-dot uk-dot--unread",
};
type Slot = "stop" | "send" | "voice" | "send-off";
export interface ChatLine {
  text: string;
  live: boolean;
}

export function time(ms: number, language: ChatLanguage = "zh-CN") {
  const s = Math.max(1, Math.round(ms / 1000)),
    m = Math.floor(s / 60),
    h = Math.floor(m / 60);
  if (language === "en")
    return h ? `${h}h${m % 60 ? ` ${m % 60}m` : ""}` : m ? `${m}m${s % 60 ? ` ${s % 60}s` : ""}` : `${s}s`;
  return h ? `${h} 小时${m % 60 ? ` ${m % 60} 分` : ""}` : m ? `${m} 分${s % 60 ? ` ${s % 60} 秒` : ""}` : `${s} 秒`;
}

function tail(s: ChatViewInput, running: boolean, language: ChatLanguage): ChatLine | null {
  const en = language === "en";
  const live = (text: string, ms = 0) => ({ text: ms > 30000 ? `${text} · ${time(ms, language)}` : text, live: true });
  if (s.archived) return null;
  if (s.wait)
    return {
      text:
        s.wait === "approval"
          ? en
            ? "Waiting for approval"
            : "等你批准"
          : en
            ? "Waiting for your answer"
            : "等你回答",
      live: false,
    };
  if (s.stopping) return live(en ? "Stopping" : "正在停止");
  if (s.offline) return live(en ? "Disconnected, reconnecting" : "连接断了，正在重连", s.offline.ms);
  if (!running) return null;
  if (s.hook && s.hook.ms > 5000) return live(`${en ? "Running" : "正在运行"} ${s.hook.name}`, s.hook.ms);
  const quiet = s.quiet ?? 0;
  if (s.step || s.thinking || (s.streaming && quiet < 1000)) return null;
  return s.justSent || quiet >= 1000 ? live(en ? "Working" : "正在处理", quiet) : null;
}

/** A1–A9, A15. Both the session row and the open conversation consume this projection. */
export function view(s: ChatViewInput = {}, language: ChatLanguage = s.language ?? "zh-CN") {
  const en = language === "en";
  const running = !!(s.running || s.justSent || s.stopping),
    background = s.background ?? 0;
  const status = s.archived
    ? "archived"
    : s.wait
      ? "waiting"
      : running || background
        ? "running"
        : s.failed && s.unread
          ? "failed"
          : s.unread
            ? "unread"
            : "idle";
  const slots: Slot[] = s.archived
    ? []
    : running
      ? s.draft
        ? ["stop", "send"]
        : ["voice", "stop"]
      : ["voice", s.draft ? "send" : "send-off"];
  const settled = !running && !s.wait && !s.archived && s.ended === "done";
  const queue = !s.queue
    ? null
    : running || s.wait
      ? en
        ? "Send after this turn"
        : "这一轮结束后发送"
      : !settled
        ? en
          ? "Waiting for you to send"
          : "等你发送"
        : background
          ? en
            ? "Send after background tasks finish"
            : "后台任务结束后发送"
          : en
            ? "Sending now"
            : "马上发送";
  return {
    status,
    mark: marks[status],
    tail: tail(s, running, language),
    card: s.archived ? "archived" : (s.wait ?? (s.failed && !running ? "failed" : null)),
    dock: background
      ? en
        ? `${background} background task${background === 1 ? "" : "s"} running`
        : `${background} 个后台任务在运行`
      : null,
    queue,
    flush: !!s.queue && settled && !background,
    slots: slots.filter((x) => x !== "voice" || s.can?.voice !== false),
    force: typeof s.stopping === "object" && s.stopping.ms >= 10000,
    enter: s.archived || !s.draft ? "none" : s.wait === "question" ? "answer" : running ? "queue" : "send",
    placeholder:
      s.wait === "question"
        ? en
          ? "You can also answer here"
          : "也可以直接在这里回答"
        : running
          ? en
            ? "Keep typing to send after this turn"
            : "继续输入，会在这一轮结束后发送"
          : s.can?.mention === false
            ? en
              ? "Ask anything"
              : "随时提问"
            : en
              ? "Ask anything, @ mention files, / run commands"
              : "随时提问，@ 引用文件，/ 执行命令",
    actions: !running && !s.wait && !s.failed && !s.archived,
    steps: running || s.wait ? "live" : "folded",
  } as const;
}
export type ChatStateView = ReturnType<typeof view>;

const labels = {
  read: ["正在读取", "读取", "个文件", "Reading", "Read", "file"],
  edit: ["正在编辑", "编辑", "个文件", "Editing", "Edited", "file"],
  create: ["正在新建", "新建", "个文件", "Creating", "Created", "file"],
  delete: ["正在删除", "删除", "个文件", "Deleting", "Deleted", "file"],
  think: ["正在思考", "思考", "", "Thinking", "Thought", ""],
  say: ["", "", "", "", "", ""],
  search: ["正在搜索", "搜索", "次", "Searching", "Searched", "time"],
  run: ["正在运行", "运行", "条命令", "Running", "Ran", "command"],
  web: ["正在打开", "打开", "个网页", "Opening", "Opened", "page"],
  agent: ["正在分派", "分派", "个子任务", "Delegating", "Delegated", "subtask"],
  tool: ["正在调用", "调用", "个工具", "Calling", "Called", "tool"],
} as const;
export type StepKind = keyof typeof labels;
export interface ChatStep {
  kind?: StepKind;
  target?: string;
  note?: string;
  state?: "running" | "done" | "failed" | "stopped";
  eventId?: string;
}
function short(text?: string, max = 48) {
  const first = (text ?? "").trim().split("\n", 1)[0];
  return first.length > max ? `${first.slice(0, max - 1)}…` : first;
}
const fileKind = (kind: StepKind) => ["read", "edit", "create", "delete"].includes(kind);
const counted = (step: ChatStep) => step.kind !== "think" && step.kind !== "say";
function failures(steps: readonly ChatStep[], en: boolean) {
  const n = steps.filter((s) => counted(s) && s.state === "failed").length;
  return n ? (en ? `, ${n} step${n === 1 ? "" : "s"} failed` : `，${n} 步失败`) : "";
}
export function stepLabel({ kind = "run", target, note, state = "done" }: ChatStep, language: ChatLanguage = "zh-CN") {
  const en = language === "en";
  const verb = (labels[kind] ?? labels.tool)[(en ? 3 : 0) + (state === "running" ? 0 : 1)];
  if (kind === "think") return verb;
  const what = fileKind(kind) ? target?.replace(/\/+$/, "").split("/").pop() : short(target);
  const main = note ? short(note) : verb + (what ? ` ${what}` : kind === "run" ? (en ? " command" : "命令") : "");
  return (
    main +
    (state === "failed" ? (en ? ", failed" : "，失败") : state === "stopped" ? (en ? ", stopped" : "，已停止") : "")
  );
}
export function foldLabel(all: readonly ChatStep[], language: ChatLanguage = "zh-CN") {
  const steps = all.filter(counted),
    en = language === "en";
  if (steps.length === 1) return stepLabel(steps[0], language);
  const counts = new Map<StepKind, number>(),
    seen = new Set<string>();
  for (const { kind = "run", target } of steps) {
    if (fileKind(kind)) {
      const key = `${kind}:${target}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return (
    [...counts]
      .map(([kind, n]) => {
        const [, did, unit, , past, noun] = labels[kind] ?? labels.tool;
        return en ? `${past} ${n} ${noun}${n === 1 ? "" : "s"}` : `${did} ${n} ${unit}`;
      })
      .join(en ? ", " : "、") + failures(steps, en)
  );
}
export function lines(steps: readonly ChatStep[], thinking = false, language: ChatLanguage = "zh-CN"): ChatLine[] {
  const doing = steps.filter((s) => counted(s) && s.state === "running");
  const did = steps.filter((s) => counted(s) && s.state !== "running");
  const result: ChatLine[] = [];
  if (did.length) result.push({ text: foldLabel(did, language), live: false });
  if (doing.length) {
    const text =
      doing.length === 1
        ? stepLabel(doing[0], language)
        : language === "en"
          ? `Running ${doing.length} steps in parallel`
          : `正在同时进行 ${doing.length} 步`;
    result.push({ text, live: true });
  } else if (thinking || steps.some((s) => s.kind === "think" && s.state === "running")) {
    result.push({ text: stepLabel({ kind: "think", state: "running" }, language), live: true });
  }
  return result;
}
const kinds: [StepKind, RegExp][] = [
  ["edit", /edit|patch|replace|notebook/],
  ["create", /write|create/],
  ["delete", /delete|remove/],
  ["search", /grep|glob|search|find|list|^ls$/],
  ["web", /web|fetch|browser|url/],
  ["agent", /agent|task|delegate/],
  ["read", /read|view|cat|open/],
  ["run", /bash|shell|exec|run|command|terminal/],
];
export function kindOf(tool?: string): StepKind {
  const name = (tool ?? "").toLowerCase();
  return kinds.find(([, re]) => re.test(name))?.[0] ?? "tool";
}
export function risky(command?: string) {
  return /\brm\b|\bsudo\b|--force\b|\bpush\b|\bpublish\b|\bdeploy\b|\bdrop\b|\btruncate\b|\bdelete\b|\breset --hard\b|\bmkfs|\bdd\b|\bkill|\bcurl\b[^|]*\|\s*(ba|z)?sh|\bpay/i.test(
    command ?? "",
  );
}
export function turnLabel(
  { ms, steps = [], stopped }: { ms: number; steps?: readonly ChatStep[]; stopped?: boolean },
  language: ChatLanguage = "zh-CN",
) {
  if (!steps.length) return null;
  const en = language === "en";
  const action = stopped
    ? en
      ? "Stopped after"
      : "已停止"
    : steps.some(counted)
      ? en
        ? "Worked for"
        : "已工作"
      : en
        ? "Thought for"
        : "已思考";
  return `${action} ${time(ms, language)}${failures(steps, en)}`;
}
export function ago(ms?: number, language: ChatLanguage = "zh-CN") {
  if (ms == null || !Number.isFinite(ms)) return "";
  const m = Math.floor(ms / 60000),
    h = Math.floor(m / 60),
    d = Math.floor(h / 24);
  if (m < 1) return language === "en" ? "Just now" : "刚刚";
  const [n, zh, en] =
    h < 1
      ? ([m, "分钟", "minute"] as const)
      : d < 1
        ? ([h, "小时", "hour"] as const)
        : d < 30
          ? ([d, "天", "day"] as const)
          : d < 365
            ? ([Math.floor(d / 30), "个月", "month"] as const)
            : ([Math.floor(d / 365), "年", "year"] as const);
  return language === "en" ? `${n} ${en}${n === 1 ? "" : "s"} ago` : `${n} ${zh}前`;
}
export function titleOf(text?: string, language: ChatLanguage = "zh-CN") {
  return short(text, 24) || (language === "en" ? "New conversation" : "新对话");
}
const groupNames = {
  pinned: ["固定", "Pinned"],
  waiting: ["需要你", "Needs you"],
  running: ["运行中", "Running"],
  unread: ["未读", "Unread"],
  idle: ["空闲", "Idle"],
  archived: ["已归档", "Archived"],
} as const;
export function groups<T extends ChatViewInput & { pinned?: boolean; id?: string | number }>(
  sessions: readonly T[],
  { archived = false, language = "zh-CN" }: { archived?: boolean; language?: ChatLanguage } = {},
) {
  type Group = keyof typeof groupNames;
  const buckets = new Map<Group, T[]>();
  for (const s of sessions) {
    if (!!s.archived !== archived) continue;
    const status = view(s).status;
    const id = archived ? "archived" : s.pinned ? "pinned" : status === "failed" ? "unread" : status;
    const items = buckets.get(id) ?? [];
    items.push(s);
    buckets.set(id, items);
  }
  return (Object.keys(groupNames) as Group[]).flatMap((id) => {
    const items = buckets.get(id);
    return items ? [{ id, label: groupNames[id][language === "en" ? 1 : 0], items }] : [];
  });
}

function currentTurn(events: readonly ChatEvent[], active?: ChatSnapshot["activeTurn"]) {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.kind !== "user") continue;
    if (active?.userEventId && e.id !== active.userEventId) continue;
    if (active && e.turnId && e.turnId !== active.id) continue;
    const turn = events.slice(i);
    const id = active?.id ?? e.turnId;
    // An old background job can report after the next user turn has begun.
    return id ? turn.filter((event) => !event.turnId || event.turnId === id) : turn;
  }
  return active ? events.filter((e) => e.turnId === active.id) : events;
}

function toolDetails(event: ChatEvent) {
  const kind =
    event.toolKind === "execute"
      ? "run"
      : event.toolKind === "fetch"
        ? "web"
        : event.toolKind && Object.hasOwn(labels, event.toolKind)
          ? (event.toolKind as StepKind)
          : kindOf(event.name);
  const text = event.text.trim();
  if (text.startsWith("{")) {
    try {
      const data = JSON.parse(text);
      const target = [data.file_path, data.filePath, data.path, data.command, data.pattern, data.query, data.url].find(
        (x) => typeof x === "string",
      );
      return {
        kind,
        target: target ?? event.name,
        note: typeof data.description === "string" ? data.description : undefined,
      };
    } catch {
      // A streaming call can have incomplete JSON. Avoid flashing raw arguments.
      return { kind, target: event.name };
    }
  }
  return { kind, target: text || event.name };
}

interface TurnOptions {
  running?: boolean;
  stopped?: boolean;
  activeTurn?: ChatSnapshot["activeTurn"];
}
/** Only the latest turn contributes live lines. Keep event IDs for expanded details. */
export function deriveStepsFromEvents(events: readonly ChatEvent[], options: TurnOptions = {}): ChatStep[] {
  return stepsForTurn(currentTurn(events, options.activeTurn), options);
}

function stepsForTurn(turn: readonly ChatEvent[], options: TurnOptions): ChatStep[] {
  const results = new Map<string, ChatEvent>();
  let lastWork = -1,
    lastVisible = -1;
  turn.forEach((e, i) => {
    if (e.kind === "result" && e.callID) results.set(e.callID, e);
    if ((e.kind === "tool" && !e.metaTool) || e.kind === "thinking") lastWork = i;
    if (e.kind !== "notice") lastVisible = i;
  });
  const steps: ChatStep[] = [];
  turn.forEach((event, i) => {
    const eventId = event.id;
    if (event.kind === "assistant" && i < lastWork) {
      steps.push({ eventId, kind: "say", target: event.text, state: "done" });
    } else if (event.kind === "thinking") {
      const live = i === lastVisible && event.endedAt == null;
      steps.push({
        eventId,
        kind: "think",
        target: event.text,
        state: live && options.stopped ? "stopped" : live && options.running ? "running" : "done",
      });
    } else if (event.kind === "tool" && !event.metaTool) {
      const result = event.callID ? results.get(event.callID) : undefined;
      // Result rows may contain partial stdout. An explicit provider lifecycle wins.
      const failed = event.toolStatus ? event.toolStatus === "failed" : event.failed || result?.failed;
      const finished = event.toolStatus ? event.toolStatus === "completed" : !!result || event.endedAt != null;
      const state = failed
        ? "failed"
        : finished
          ? "done"
          : options.stopped
            ? "stopped"
            : (options.running ?? event.toolStatus === "running")
              ? "running"
              : "done";
      steps.push({ eventId, ...toolDetails(event), state });
    }
  });
  return steps;
}
export interface ChatFeedViewOptions
  extends Pick<ChatViewInput, "stopping" | "hook" | "ended" | "unread" | "archived" | "can" | "language"> {
  feed?: Pick<ChatFeed, "getSnapshot">;
  snapshot?: ChatSnapshot;
  events?: readonly ChatEvent[];
  status?: ChatStatus;
  prompt?: ChatPrompt | null;
  queuedMessages?: readonly QueuedChatMessage[];
  runningSummary?: ChatRunningSummary;
  draft?: string | boolean;
  attachmentCount?: number;
  quietMs?: number;
  offlineMs?: number;
  now?: number;
}

/** Read one immutable feed snapshot. Only an explicit live completion can release a queue. */
export function deriveChatViewInputFromFeed(o: ChatFeedViewOptions): ChatViewInput {
  const snapshot = o.snapshot ?? o.feed?.getSnapshot?.();
  const status = o.status ?? snapshot?.status;
  const active = snapshot?.activeTurn;
  const events = currentTurn(o.events ?? snapshot?.events ?? [], active);
  const prompt = o.prompt === undefined ? snapshot?.prompt : o.prompt;
  const summary = o.runningSummary ?? snapshot?.runningSummary;
  let last: ChatEvent | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].kind !== "notice" && !events[i].metaTool) {
      last = events[i];
      break;
    }
  }
  const justSubmitted = last?.kind === "user" && last.pending === true;
  const running =
    !o.ended && (status === "working" || status === "waiting" || !!prompt || justSubmitted || !!o.stopping);
  const steps = stepsForTurn(events, { running });
  const failed =
    !running &&
    (o.ended
      ? o.ended === "failed"
      : snapshot?.lastTurn?.status === "failed" ||
        snapshot?.recovery?.kind === "failed" ||
        snapshot?.recovery?.kind === "crashed");
  const offline = o.offlineMs != null ? { ms: o.offlineMs } : status === "unavailable" ? { ms: 0 } : undefined;
  return {
    language: o.language,
    running,
    justSent: running && (last?.kind === "user" || (!last && !!active)),
    stopping: o.stopping,
    hook: o.hook,
    thinking: steps.some((s) => s.kind === "think" && s.state === "running"),
    step: steps.some((s) => counted(s) && s.state === "running"),
    streaming: running && last?.kind === "assistant" && last.endedAt == null && !!last.text,
    quiet: o.quietMs,
    elapsed: active
      ? Math.max(0, (active.waitingSince ?? o.now ?? Date.now()) - active.startedAt - (active.waitedMs ?? 0))
      : undefined,
    wait: prompt?.kind === "permission" ? "approval" : prompt?.kind,
    failed,
    offline,
    ended: o.ended === "done" && (snapshot?.queuePaused || offline || status === "stopped") ? undefined : o.ended,
    background: summary ? summary.backgroundTaskCount + summary.subagentCount : 0,
    queue: (o.queuedMessages ?? snapshot?.queuedMessages)?.length ?? 0,
    draft: !!(typeof o.draft === "string" ? o.draft.trim() : o.draft) || (o.attachmentCount ?? 0) > 0,
    archived: o.archived,
    unread: o.unread,
    can: o.can,
  };
}
