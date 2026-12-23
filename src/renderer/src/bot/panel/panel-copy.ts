// The words of a Bot's side panel (chats with their workers, activity, up next, look around) and of
// hand to bot, in Chinese and English.
import type { Language } from "../../../../shared/contracts";

const zh = {
  panel: "Bot 动态",
  openPanel: "打开对话与动态",
  closePanel: "关闭",
  tabChats: "对话",
  tabActivity: "动态",
  member: "成员",
  searchChats: "搜索对话和 Agent 任务",
  chats: "对话",
  workers: "Agent 任务",
  noMatch: "没有匹配的对话或 Agent 任务。",
  readFailed: "读取失败。",
  retry: "重试",
  loading: "正在读取…",
  empty: "这个 Bot 还没有对话。",
  older: (count: number) => (count > 8 ? `再显示 8 个 · 还有 ${count} 个更早的` : `显示更早的 ${count} 个`),
  fewer: "收起",
  showMore: (count: number) => `再显示 ${count} 个`,
  more: "更多",
  untitled: "新对话",
  direct: "单聊",
  group: "群聊",
  thread: "任务线程",
  closed: "已收尾",
  replying: "正在回复…",
  waiting: "等你处理",
  needsYouCount: (count: number) => `${count} 个等你`,
  runningCount: (count: number) => `${count} 个运行中`,
  fold: (name: string) => `收起 ${name}`,
  unfold: (name: string) => `展开 ${name}`,
  queued: "排队中",
  unreachable: "连不上主机",
  waitingFor: { approval: "等你批准", plan: "等你确认方案", question: "等你回答", choice: "等你选择", paused: "已暂停" } as Record<string, string>,
  done: "完成",
  failed: "失败",
  stopped: "已停止",
  chatTurn: "对话轮次",
  automation: (name: string) => `自动推进：${name}`,
  onHost: (host: string) => `在 ${host}`,
  openTerminal: "打开终端",
  openConversation: "在对话里看",
  stop: "停止",
  stopConfirm: "停止这个任务？Bot 会停止推进，Agent 当前这一轮不受影响。",
  upNext: "接下来",
  upNextEmpty: "没有排好的事。可以在对话里让 Bot 设一个自动推进。",
  scheduleRun: (name: string) => `自动推进「${name}」`,
  retryRun: (name: string) => `重试自动推进「${name}」`,
  snoozeBack: (number: number, title: string) => `事项 #${number}「${title}」回来`,
  nextLook: "四处看看",
  lookAround: "四处看看",
  lookAroundHint: "按下面的时间检查它的事项、关联的看板任务和会话，只在有变化时在对话里说。",
  lookOn: "开启",
  lookEvery: "频率",
  lookWeekdays: "只在工作日",
  lookFocus: "特别留意",
  lookFocusPlaceholder: "例如：CI 失败、等我审核的 PR",
  lookNow: "现在看看",
  looking: "正在看…",
  lastLooked: (when: string) => `上次：${when}`,
  nextLooking: (when: string) => `下次：${when}`,
  neverLooked: "还没看过",
  lookOff: "已关闭",
  lookRefused: { not_found: "这个 Bot 不存在了", running: "正在看，稍等" } as Record<string, string>,
  lookResult: (changes: number, posted: boolean) => (changes === 0 ? "没有变化" : posted ? `${changes} 处变化，已在对话里说` : `${changes} 处变化，没能告诉 Bot`),
  lookBaseline: "第一次查看，记下了现状",
  recent: "最近",
  recentEmpty: "还没有动静。",
  history: "后台运行",
  historyEmpty: "还没有后台运行。",
  runStates: { running: "进行中", succeeded: "完成", failed: "失败", skipped: "跳过", waiting: "等待" } as Record<string, string>,
  scheduleStates: { pending: "待开始", running: "启动中", dispatched: "执行中", retry_wait: "等待重试", succeeded: "完成", failed: "失败", skipped: "跳过" } as Record<string, string>,
  itemEvent: { made: "新建了事项", status: "改了事项状态", commented: "评论了事项", snoozed: "推迟了事项", unsnoozed: "取消推迟事项", edited: "编辑了事项", linked: "关联到事项" } as Record<string, string>,
  by: { bot: "Bot", owner: "你", moshi: "ELO" } as Record<string, string>,
  workerStarted: "开始",
  lookEntry: "四处看看",
  today: (time: string) => `今天 ${time}`,
  tomorrow: (time: string) => `明天 ${time}`,
  now: "马上",
  justNow: "刚刚",
  minutesAgo: (n: number) => `${n} 分钟前`,
  hoursAgo: (n: number) => `${n} 小时前`,
  daysAgo: (n: number) => `${n} 天前`,
  everyLabels: { "every-4h": "每 4 小时（8 点到 20 点）", "every-2h": "每 2 小时（8 点到 20 点）", "twice-daily": "每天两次（8 点和 13 点）", mornings: "每天早上 8 点" } as Record<string, string>,
  // Hand to bot.
  handTitle: (name: string) => `把「${name}」交给 Bot`,
  handSessions: (count: number) => (count === 1 ? "这个会话会关联到所选 Bot 的对话里，Bot 会接着看它的进展。" : `这 ${count} 个会话会关联到所选 Bot 的对话里，Bot 会接着看它们的进展。`),
  handNoSessions: "这里没有可以交出去的会话。",
  handPick: "选择 Bot",
  handFilter: "筛选 Bot",
  handGoal: "要它做什么？",
  handOptional: "（可选）",
  handGoalPlaceholder: "例如：周五前把 PR 合进去",
  handSubmit: "交给它",
  handBusy: "正在交接…",
  handCancel: "取消",
  handNoBots: "还没有 Bot。先在 Bot 分组里新建一个。",
  handHasIt: "已关联",
  handMenu: "交给 Bot…",
};

type Copy = typeof zh;

const en: Copy = {
  panel: "Bot activity",
  openPanel: "Open chats and activity",
  closePanel: "Close",
  tabChats: "Chats",
  tabActivity: "Activity",
  member: "Member",
  searchChats: "Search chats and agent work",
  chats: "Chats",
  workers: "Agent work",
  noMatch: "No chats or agent work match.",
  readFailed: "Couldn't read this.",
  retry: "Try again",
  loading: "Loading…",
  empty: "This Bot has no chats yet.",
  older: (count: number) => (count > 8 ? `Show 8 more · ${count} older` : `Show ${count} older`),
  fewer: "Show fewer",
  showMore: (count: number) => `Show ${count} more`,
  more: "More",
  untitled: "New chat",
  direct: "Chat",
  group: "Group",
  thread: "Task thread",
  closed: "Closed",
  replying: "Replying…",
  waiting: "Waiting for you",
  needsYouCount: (count: number) => `${count} needs you`,
  runningCount: (count: number) => `${count} running`,
  fold: (name: string) => `Fold ${name}`,
  unfold: (name: string) => `Unfold ${name}`,
  queued: "Queued",
  unreachable: "Can't reach its host",
  waitingFor: { approval: "Needs your approval", plan: "Plan to confirm", question: "Question for you", choice: "Choice for you", paused: "Paused" },
  done: "Done",
  failed: "Failed",
  stopped: "Stopped",
  chatTurn: "Chat turn",
  automation: (name: string) => `Automation: ${name}`,
  onHost: (host: string) => `on ${host}`,
  openTerminal: "Open terminal",
  openConversation: "Show in chat",
  stop: "Stop",
  stopConfirm: "Stop this task? The Bot stops pushing it; the agent's current turn is not interrupted.",
  upNext: "Up next",
  upNextEmpty: "Nothing scheduled. Ask the Bot in chat to set up an automation.",
  scheduleRun: (name: string) => `Automation “${name}”`,
  retryRun: (name: string) => `Retry “${name}”`,
  snoozeBack: (number: number, title: string) => `Item #${number} “${title}” comes back`,
  nextLook: "Look around",
  lookAround: "Look around",
  lookAroundHint: "At these times it checks its items, linked board tasks and sessions, and speaks up in chat only when something changed.",
  lookOn: "On",
  lookEvery: "How often",
  lookWeekdays: "Weekdays only",
  lookFocus: "Look for",
  lookFocusPlaceholder: "e.g. failing CI, PRs waiting on my review",
  lookNow: "Look now",
  looking: "Looking…",
  lastLooked: (when: string) => `Last: ${when}`,
  nextLooking: (when: string) => `Next: ${when}`,
  neverLooked: "Hasn't looked yet",
  lookOff: "Off",
  lookRefused: { not_found: "This Bot no longer exists", running: "Already looking" },
  lookResult: (changes: number, posted: boolean) => (changes === 0 ? "Nothing changed" : posted ? `${changes} changes, said in chat` : `${changes} changes, couldn't tell the Bot`),
  lookBaseline: "First look: noted how things stand",
  recent: "Recent",
  recentEmpty: "Nothing yet.",
  history: "Background runs",
  historyEmpty: "No background runs yet.",
  runStates: { running: "Running", succeeded: "Done", failed: "Failed", skipped: "Skipped", waiting: "Waiting" },
  scheduleStates: { pending: "Pending", running: "Starting", dispatched: "Running", retry_wait: "Retrying", succeeded: "Done", failed: "Failed", skipped: "Skipped" },
  itemEvent: { made: "made an item", status: "moved an item", commented: "commented on an item", snoozed: "snoozed an item", unsnoozed: "unsnoozed an item", edited: "edited an item", linked: "linked to an item" },
  by: { bot: "Bot", owner: "You", moshi: "ELO" },
  workerStarted: "Started",
  lookEntry: "Look around",
  today: (time: string) => `Today ${time}`,
  tomorrow: (time: string) => `Tomorrow ${time}`,
  now: "Now",
  justNow: "just now",
  minutesAgo: (n: number) => `${n}m ago`,
  hoursAgo: (n: number) => `${n}h ago`,
  daysAgo: (n: number) => `${n}d ago`,
  everyLabels: { "every-4h": "Every 4 hours, 8 AM to 8 PM", "every-2h": "Every 2 hours, 8 AM to 8 PM", "twice-daily": "Twice a day, 8 AM and 1 PM", mornings: "Each morning at 8 AM" },
  handTitle: (name: string) => `Hand “${name}” to a Bot`,
  handSessions: (count: number) => (count === 1 ? "The session is linked to the Bot's chat, and the Bot follows up on it." : `These ${count} sessions are linked to the Bot's chat, and the Bot follows up on them.`),
  handNoSessions: "There is no session here to hand over.",
  handPick: "Bots",
  handFilter: "Filter Bots",
  handGoal: "What should it do with this?",
  handOptional: " (optional)",
  handGoalPlaceholder: "e.g. get the PR merged by Friday",
  handSubmit: "Hand over",
  handBusy: "Handing over…",
  handCancel: "Cancel",
  handNoBots: "No Bots yet. Make one in the Bots group first.",
  handHasIt: "Linked",
  handMenu: "Hand to Bot…",
};

export type PanelCopy = Copy;

export function panelCopy(language?: Language): PanelCopy {
  return language === "en" ? en : zh;
}

const clock = (language: Language | undefined) => new Intl.DateTimeFormat(language === "en" ? "en-US" : "zh-CN", { hour: "2-digit", minute: "2-digit" });
const dated = (language: Language | undefined) => new Intl.DateTimeFormat(language === "en" ? "en-US" : "zh-CN", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

function sameDay(a: number, b: number): boolean {
  return new Date(a).toDateString() === new Date(b).toDateString();
}

/** "今天 16:00", "明天 08:00", then the date: what comes up next. */
export function upcomingText(at: number, now: number, language?: Language): string {
  const t = panelCopy(language);
  if (at <= now + 30_000) return t.now;
  if (sameDay(at, now)) return t.today(clock(language).format(at));
  if (sameDay(at, now + 24 * 60 * 60_000)) return t.tomorrow(clock(language).format(at));
  return dated(language).format(at);
}

/** "刚刚", "5 分钟前", "3 小时前", "2 天前": what happened lately. */
export function agoText(at: number, now: number, language?: Language): string {
  const t = panelCopy(language);
  const minutes = Math.floor(Math.max(0, now - at) / 60_000);
  if (minutes < 1) return t.justNow;
  if (minutes < 60) return t.minutesAgo(minutes);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t.hoursAgo(hours);
  return t.daysAgo(Math.floor(hours / 24));
}

/** "12s", "3m 4s", "1h 2m": how long a worker ran. */
export function durationText(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
