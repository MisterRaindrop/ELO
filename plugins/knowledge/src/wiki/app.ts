/// <reference lib="dom" />
// The Wiki panel. Runs in a sandboxed webview with no network; everything comes from the worker
// through the panel bridge (`plugin.request`). Text is always put in the DOM as text; the only
// innerHTML is the output of our own Markdown renderer, which escapes all source text.

import { renderMarkdown } from "./markdown";
import type { BatchResult, Dashboard, DashboardSection, JobKind, JobState } from "../worker";

type SettingsTarget = "knowledge" | "providerAccounts" | "agents";

interface PanelBridge {
  request(name: string, input?: unknown): Promise<unknown>;
  on?(event: string, listener: (payload: unknown) => void): () => void;
}

interface ShellBridge {
  getLanguage?(): Promise<"zh-CN" | "en">;
  onLanguageChanged?(listener: (language: "zh-CN" | "en") => void): () => void;
  openExternal?(url: string): unknown;
  openSettings?(target: SettingsTarget): Promise<unknown> | unknown;
}

type Tab = "knowledge" | "pending" | "documents" | "sessions" | "search";

interface SessionSummary {
  id: string; hostId: string; agent: string; project?: string; title: string; startedAt: number; endedAt: number; ended: boolean;
  did?: string[]; outcome?: string; problems?: string[]; keyCommands?: string[]; rawEvicted: boolean; evictedBefore?: boolean;
  documents: { id: string; name: string; path: string; size: number }[];
}
interface RawRecord { ts: number; role: string; text: string; tool?: string; command?: string; path?: string; exitCode?: number; isError?: boolean }
interface EntryMeta { id: string; kind: "experience" | "skill" | "report"; path: string; title: string; tags: string[]; project?: string; created: number; updated: number; name?: string }
interface Entry extends EntryMeta { sources: string[]; body: string; bodyTruncated?: boolean }
interface PendingItem {
  id: string; kind: "experience" | "skill"; action: "create" | "update"; targetId?: string; title: string; name?: string; body: string;
  tags: string[]; keywords?: string[]; project?: string; sources: string[]; sourceCount?: number; origin: string; proposedBy?: string; createdAt: number;
  revision?: number; bodyTruncated?: boolean;
}
interface EvidencePair {
  failedCommand: string;
  failedOutput: string;
  succeededCommand: string;
  succeededOutput: string;
}
interface DraftFilterRules {
  autoDraftEnabled: boolean;
  filterHarnessNoise: boolean;
  skipBotSessions: boolean;
  mergePendingDuplicates: boolean;
  ignorePathPatterns: string[];
  ignoreTitlePrefixes: string[];
}
interface DraftStats {
  skippedBots: number;
  skippedNoise: number;
  mergedDuplicates: number;
  updatedAt: number;
}

function findBridge(): { plugin?: PanelBridge; shell?: ShellBridge } {
  const scope = globalThis as unknown as Record<string, { plugin?: PanelBridge; shell?: ShellBridge } | PanelBridge | undefined>;
  for (const name of ["elo", "moshi", "orca"]) {
    const api = scope[name] as { plugin?: PanelBridge; shell?: ShellBridge } | undefined;
    if (api?.plugin && typeof api.plugin.request === "function") return api;
  }
  const plain = scope.plugin as PanelBridge | undefined;
  if (plain && typeof plain.request === "function") return { plugin: plain };
  return {};
}

type Language = "zh-CN" | "en";
let language: Language = "zh-CN";
const enCopy: Record<string, string> = {
  "面板没有连上知识库插件": "The panel is not connected to the knowledge plugin",
  "经验": "Experience",
  "工作总结": "Reports",
  "会话": "Sessions",
  "原始会话": "Raw sessions",
  "skill": "Skill",
  "成功": "Succeeded",
  "部分完成": "Partly done",
  "失败": "Failed",
  "不清楚": "Unknown",
  "用户": "User",
  "工具调用": "Tool call",
  "工具输出": "Tool output",
  "系统": "System",
  "知识": "Knowledge",
  "待审核": "Pending review",
  "文档": "Documents",
  "加载中…": "Loading…",
  "主机": "Computer",
  "项目": "Project",
  "筛选": "Filter",
  "进行中": "In progress",
  "没有符合条件的会话。": "No matching sessions.",
  "还没有摘要": "No summary yet",
  "做了什么": "Work done",
  "遇到的问题": "Problems",
  "关键命令": "Key commands",
  "产出的文档": "Documents created",
  "提炼经验": "Extract experience",
  "做成 skill": "Create a skill",
  "原文片段": "Transcript excerpts",
  "原文已经因为磁盘上限被清理，只剩摘要。": "The transcript was removed to meet the disk limit. Only the summary remains.",
  "（只显示开头一段）": "(Only the beginning is shown)",
  "正在起草，可能要一会儿…": "Drafting. This may take a moment…",
  "全部": "All",
  "生成工作总结": "Generate report",
  "知识层还是空的。审核通过的经验、skill 和生成的工作总结会出现在这里。": "No knowledge yet. Approved experience, skills and generated reports will appear here.",
  "生成": "Generate",
  "请选择开始和结束日期": "Choose start and end dates",
  "根据这段时间的会话摘要来写，写好后直接进入知识层（不用审核）。": "Uses session summaries from this period. The report is saved directly to the knowledge base without review.",
  "从 ": "From ",
  " 到 ": " To ",
  "来源会话：": "Source sessions: ",
  "没有待审核的内容。": "Nothing waiting for review.",
  "更新已有条目 · ": "Update existing entry · ",
  "skill 名字": "Skill name",
  "标签，用顿号或逗号分开": "Tags, separated by commas",
  "预览": "Preview",
  "编辑": "Edit",
  "通过": "Approve",
  "拒绝": "Reject",
  "保存修改": "Save changes",
  "已拒绝，以后不会再提这一条。": "Rejected. This item will not be proposed again.",
  "已保存修改。": "Changes saved.",
  "新条目": "New entry",
  "标题": "Title",
  "名字": "Name",
  "标签": "Tags",
  "正文（Markdown）": "Body (Markdown)",
  "来源会话": "Source sessions",
  "没有来源会话。": "No source sessions.",
  "来自会话 ": "From session ",
  "在右上角输入要搜的内容。": "Enter a search in the top right.",
  "已加入待审核": "Added to pending review",
  "这个会话不像一个可复用的流程": "This session does not look like a reusable workflow",
  "没有起草出经验": "No experience draft was created",
  "标题和正文都不能为空": "Title and body are required",
  "同样的内容以前被拒绝过，不再提交": "This content was rejected before and will not be proposed again",
  "同样的内容已经在待审核里了": "This content is already waiting for review",
  "已合并到相似的待审核草稿": "Merged into a similar pending draft",
  "这个流程已经做成 skill 了": "This workflow already has a skill"
};
function t(zh: string): string { return language === "en" ? enCopy[zh] ?? zh : zh; }
function bilingual(zh: string, en: string): string { return language === "en" ? en : zh; }

const bridge = findBridge();

async function request<T>(name: string, input?: unknown): Promise<T> {
  if (!bridge.plugin) throw new Error(t("面板没有连上知识库插件"));
  return (await bridge.plugin.request(name, input ?? {})) as T;
}

// ---------- tiny DOM helpers (text only) ----------

type Child = Node | string | null | undefined | false;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string | boolean | ((event: Event) => void)> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (typeof value === "function") element.addEventListener(key.replace(/^on/, ""), value);
    else if (value === true) element.setAttribute(key, "");
    else if (value !== false) element.setAttribute(key, value);
  }
  for (const child of children) if (child) element.append(typeof child === "string" ? document.createTextNode(child) : child);
  return element;
}

function markdownView(source: string): HTMLElement {
  const container = h("div", { class: "markdown" });
  container.innerHTML = renderMarkdown(source, { language });
  return container;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}
function day(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
function dateTime(ms: number): string {
  const date = new Date(ms);
  return `${day(ms)} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const KIND_LABEL: Record<string, string> = { experience: "经验", skill: "skill", report: "工作总结", session: "会话" };
const OUTCOME_LABEL: Record<string, string> = { success: "成功", partial: "部分完成", failed: "失败", unknown: "不清楚" };
const ROLE_LABEL: Record<string, string> = { user: "用户", assistant: "AI", tool_call: "工具调用", tool_result: "工具输出", system: "系统" };

const ERROR_LABEL: Record<string, [string, string]> = {
  action_failed: ["操作失败", "Operation failed"],
  unavailable: ["当前宿主暂不支持此功能", "This host does not support this feature yet"],
  repository_unavailable: ["无法读取知识仓库", "Could not read the knowledge repository"],
  raw_unavailable: ["无法读取采集统计", "Could not read collection statistics"],
  pending_unavailable: ["无法读取待审核数量", "Could not read the pending review count"],
  hosts_unavailable: ["无法读取主机状态", "Could not read computer status"],
  model_unavailable: ["无法读取模型状态", "Could not read model status"],
  mcp_unavailable: ["无法读取 MCP 状态", "Could not read MCP status"],
  push_status_unavailable: ["无法读取推送状态", "Could not read push status"],
  settings_error: ["无法读取设置", "Could not read settings"],
  push_failed: ["推送失败，本地提交已保留", "Push failed. Local commits are saved"],
  collect_failed: ["收集失败", "Collection failed"],
  host_unreachable: ["主机不可达", "Computer unreachable"],
  conflict: ["草稿或目标有更新，请刷新后重试", "The draft or target changed. Refresh and try again"],
  not_found: ["找不到该条目", "Item no longer available"],
  queue_full: ["待审核队列已满", "The review queue is full"],
  invalid_edits: ["草稿修改不合法", "Invalid draft edits"],
  no_summaries: ["这段时间没有可用摘要", "No summaries are available for this period"],
  invalid_range: ["日期范围不合法", "Invalid date range"],
  invalid_params: ["请求参数不合法", "Invalid request parameters"],
  capability_denied: ["插件缺少所需权限", "The plugin needs an additional permission"],
  not_permitted: ["操作未获允许", "Operation not allowed"],
  invalid_request: ["请求格式不合法", "Invalid request"],
  unknown_method: ["当前宿主暂不支持此操作", "This host does not support this operation yet"],
  config_error: ["模型配置不可用", "Model configuration is unavailable"],
  rate_limited: ["模型请求过于频繁", "Model rate limit reached"],
  budget_exhausted: ["今日模型额度已用完", "Daily model budget exhausted"],
  cancelled: ["操作已取消", "Operation cancelled"],
  timeout: ["操作超时", "Operation timed out"],
  too_large: ["内容太大，请缩小范围", "Content is too large. Use a smaller range"],
};
const MODEL_REASON: Record<string, [string, string]> = {
  ready: ["API 模型已就绪", "API model ready"],
  missing_model: ["未配置模型", "Model not configured"],
  invalid_model: ["模型名不合法", "Invalid model name"],
  missing_base_url: ["未配置 API 地址", "API endpoint not configured"],
  invalid_base_url: ["API 地址不合法", "Invalid API endpoint"],
  missing_key: ["未配置 API Key", "API key not configured"],
  keychain_error: ["无法读取钥匙串", "Could not read the keychain"],
  settings_error: ERROR_LABEL.settings_error,
  cli_ready: ["本机 CLI 已就绪", "Local CLI ready"],
  cli_not_consented: ["尚未授权 CLI 回退", "CLI fallback needs consent"],
  cli_unavailable: ["本机 CLI 不可用", "Local CLI unavailable"],
};
const JOB_LABEL: Record<JobKind, [string, string]> = {
  "collect.now": ["立即收集", "Collect now"],
  "summaries.backfill": ["补跑最近 7 天摘要", "Backfill the last 7 days"],
  "skills.discover": ["扫描重复流程", "Scan for repeated workflows"],
  "pending.approveBatch": ["批量通过", "Approve selected"],
  "pending.rejectBatch": ["批量拒绝", "Reject selected"],
  "report.generate": ["生成今日总结", "Generate today's report"],
  "repo.retryPush": ["重试推送", "Retry push"],
};

function translated(copy: [string, string]): string {
  return bilingual(...copy);
}

function errorLabel(code: string | undefined): string {
  return translated(ERROR_LABEL[code ?? ""] ?? ERROR_LABEL.action_failed);
}

function errorText(error: unknown): string {
  const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : undefined;
  const message = error instanceof Error ? error.message : "";
  return enCopy[message] ? t(message) : errorLabel(code);
}

const tabsEl = document.getElementById("tabs") as HTMLElement;
const listEl = document.getElementById("list") as HTMLElement;
const detailEl = document.getElementById("detail") as HTMLElement;
const statusEl = document.getElementById("status") as HTMLElement;
const searchEl = document.getElementById("search") as HTMLInputElement;
const dialogsEl = document.getElementById("dialogs") as HTMLElement;

type SessionFilters = { from?: string; to?: string; hostId?: string; project?: string };
let tab: Tab = "knowledge";
let lastTab: Exclude<Tab, "search"> = "knowledge";
let pendingCount: number | undefined;
let query = "";
let knowledgeKind = "";
let sessionFilters: SessionFilters = {};
let backfillDate = "";
let resetSummaryFailures = false;
let listSequence = 0;
let detailSequence = 0;
let dashboardSequence = 0;
let navigation = 0;
let dashboardData: Dashboard = { assets: {} };
let detailView: (() => void) | undefined;
let detailSelected = false;
let selectedRow: string | undefined;
const selectedDrafts = new Set<string>();
const reviewErrors = new Map<string, string>();
const jobs = new Map<string, JobState>();
const startingJobs = new Set<JobKind>();
const jobCompletions = new Map<string, (job: JobState) => void>();
let dialogView: (() => void) | undefined;

function setStatus(text: string, tone: "info" | "error" | "ok" = "info"): void {
  statusEl.textContent = text;
  statusEl.dataset.tone = tone;
  statusEl.hidden = !text;
}

async function guarded(task: () => Promise<void>): Promise<void> {
  const view = navigation;
  try {
    await task();
  } catch (error) {
    if (view === navigation) setStatus(errorText(error), "error");
  }
}

function showDetail(...children: Child[]): void {
  activePendingShortcuts = undefined;
  detailEl.classList.remove("review-host");
  detailEl.replaceChildren(...children.filter((child): child is Node | string => Boolean(child)));
}

function showLoading(container: HTMLElement): void {
  if (container === detailEl) {
    activePendingShortcuts = undefined;
    detailEl.classList.remove("review-host");
  }
  container.replaceChildren(h("p", { class: "muted" }, t("加载中…")));
}

async function renderList<T>(name: string, input: unknown, render: (data: T) => void): Promise<void> {
  const sequence = ++listSequence;
  try {
    const data = await request<T>(name, input);
    if (sequence === listSequence) render(data);
  } catch (error) {
    if (sequence === listSequence) listEl.replaceChildren(h("p", { class: "muted" }, errorText(error)));
  }
}

async function openDetail(load: (sequence: number) => Promise<() => void>): Promise<void> {
  const sequence = ++detailSequence;
  activePendingShortcuts = undefined;
  detailSelected = true;
  detailView = undefined;
  detailEl.classList.remove("review-host");
  detailEl.scrollTop = 0;
  showLoading(detailEl);
  try {
    const render = await load(sequence);
    if (sequence !== detailSequence) return;
    detailView = render;
    render();
  } catch (error) {
    if (sequence !== detailSequence) return;
    detailView = () => showDetail(h("p", { class: "muted" }, errorText(error)));
    detailView();
  }
}

function listRow(key: string, title: string, meta: string, onClick: () => void, badge?: string): HTMLButtonElement {
  const row = h("button", {
    class: `row${key === selectedRow ? " selected" : ""}`, type: "button",
    "aria-pressed": String(key === selectedRow),
  }, badge ? h("span", { class: "badge" }, badge) : null, h("span", { class: "row-title" }, title), h("span", { class: "row-meta" }, meta));
  row.addEventListener("click", () => {
    listEl.querySelectorAll(".row.selected").forEach((other) => {
      other.classList.remove("selected");
      other.setAttribute("aria-pressed", "false");
    });
    selectedRow = key;
    row.classList.add("selected");
    row.setAttribute("aria-pressed", "true");
    onClick();
  });
  return row;
}

const TABS = [
  ["knowledge", "知识"],
  ["pending", "待审核"],
  ["documents", "文档"],
  ["sessions", "原始会话"],
] as const;

function renderTabs(): void {
  tabsEl.replaceChildren(...TABS.map(([id, label]) => h("button", {
    type: "button", class: `tab${tab === id ? " active" : ""}`, "aria-pressed": String(tab === id),
    onclick: () => {
      clearTimeout(searchTimer);
      searchEl.value = query = "";
      openTab(id);
    },
  }, id === "pending" && pendingCount !== undefined ? `${t(label)} (${pendingCount})` : t(label))));
}

function resetDetail(): void {
  ++detailSequence;
  detailSelected = false;
  detailView = undefined;
  selectedRow = undefined;
  activePendingShortcuts = undefined;
  closeDialog();
  renderDashboard();
}

function openTab(next: Tab): void {
  ++navigation;
  tab = next;
  if (tab !== "search") lastTab = tab;
  resetDetail();
  renderTabs();
  showLoading(listEl);
  void refreshList();
}

function refreshList(): Promise<void> {
  if (tab === "knowledge") return showKnowledge();
  if (tab === "pending") return showPending();
  if (tab === "documents") return showDocuments();
  if (tab === "sessions") return showSessions();
  return showSearch();
}

function dateMs(value: string, endOfDay = false): number | undefined {
  if (!value) return undefined;
  const [year, month, date] = value.split("-").map(Number);
  return new Date(year, month - 1, date + (endOfDay ? 1 : 0)).getTime();
}

function actionButton(label: string, action: () => Promise<void>, disabled = false, className = ""): HTMLButtonElement {
  return h("button", { type: "button", class: className, disabled, onclick: () => void guarded(action) }, label);
}

let dialogSequence = 0;

function setBackgroundInert(inert: boolean): void {
  for (const el of Array.from(document.querySelectorAll<HTMLElement>("body > header, body > main"))) {
    if (inert) el.setAttribute("inert", "");
    else el.removeAttribute("inert");
  }
}

function trapDialogTab(dialog: HTMLElement, event: KeyboardEvent): void {
  if (event.key !== "Tab") return;
  const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(
    'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
  )).filter((el) => !el.hidden && el.offsetParent !== null || el === document.activeElement);
  if (focusable.length === 0) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const active = document.activeElement as HTMLElement | null;
  if (event.shiftKey && (active === first || !dialog.contains(active))) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (active === last || !dialog.contains(active))) {
    event.preventDefault();
    first.focus();
  }
}

function closeDialog(): void {
  dialogSequence += 1;
  dialogView = undefined;
  dialogsEl.replaceChildren();
  setBackgroundInert(false);
}

function confirmAction(title: () => string, message: () => string, action: () => Promise<void>): void {
  const returnFocus = document.activeElement;
  const seq = ++dialogSequence;
  const dismiss = () => {
    if (seq !== dialogSequence) return;
    closeDialog();
    if (returnFocus instanceof HTMLElement && returnFocus.isConnected) returnFocus.focus();
  };
  dialogView = () => {
    const cancel = h("button", { type: "button", onclick: dismiss }, bilingual("取消", "Cancel"));
    const confirm = actionButton(bilingual("确认", "Confirm"), async () => {
      dismiss();
      await action();
    }, false, "danger");
    const dialog = h("div", { class: "confirmation", role: "alertdialog", "aria-modal": "true", "aria-labelledby": "confirm-title", "aria-describedby": "confirm-message" },
      h("h2", { id: "confirm-title" }, title()),
      h("p", { id: "confirm-message" }, message()),
      h("div", { class: "actions" }, cancel, confirm),
    );
    dialog.addEventListener("keydown", (event) => {
      if (event.key === "Escape") dismiss();
      trapDialogTab(dialog, event);
    });
    setBackgroundInert(true);
    dialogsEl.replaceChildren(h("div", { class: "dialog-backdrop" }, dialog));
    cancel.focus();
  };
  dialogView();
}

// ---------- dashboard ----------

async function refreshDashboard(): Promise<void> {
  const sequence = ++dashboardSequence;
  const view = navigation;
  const refresh = async (section: DashboardSection) => {
    try {
      const data = await request<Dashboard>("dashboard", { section });
      if (sequence !== dashboardSequence) return;
      if (section === "stats") {
        dashboardData.rawError = data.rawError;
        dashboardData.pendingError = data.pendingError;
        dashboardData.push = data.push;
        // Missing counters indicate unavailable data, even after a previously successful probe.
        for (const key of ["documents", "pending", "sessions"] as const) dashboardData.assets[key] = data.assets?.[key];
        if (data.assets?.pending !== undefined || tab !== "pending") pendingCount = data.assets?.pending;
        for (const job of data.jobs ?? []) rememberJob(job);
        renderTabs();
        if (data.openTab === "pending" && view === navigation && tab !== "pending" && !detailSelected) openTab("pending");
      } else if (section === "knowledge") {
        dashboardData.knowledgeError = data.knowledgeError;
        for (const key of ["experience", "skill", "report"] as const) dashboardData.assets[key] = data.assets?.[key];
      } else dashboardData = { ...dashboardData, [section]: data[section] };
    } catch {
      if (sequence !== dashboardSequence) return;
      if (section === "knowledge") {
        dashboardData.knowledgeError = "repository_unavailable";
        for (const key of ["experience", "skill", "report"] as const) dashboardData.assets[key] = undefined;
      } else if (section === "stats") {
        dashboardData.rawError = dashboardData.pendingError = "unavailable";
        for (const key of ["documents", "pending", "sessions"] as const) dashboardData.assets[key] = undefined;
        dashboardData.push = { errorCode: "unavailable" };
        // Older workers only know overview and its review command shortcut.
        try {
          const overview = await request<{ pendingCount?: number; openTab?: string }>("overview");
          if (sequence !== dashboardSequence) return;
          dashboardData.assets.pending = pendingCount = overview.pendingCount;
          renderTabs();
          if (overview.openTab === "pending" && view === navigation && !detailSelected) openTab("pending");
        } catch {
          // The individual status cards already show that the data is unavailable.
        }
      } else dashboardData[section] = { errorCode: "unavailable" };
    }
    if (sequence === dashboardSequence) renderDashboard();
  };
  const sections: DashboardSection[] = ["stats", "knowledge", "collection", "model", "mcp"];
  await Promise.all(sections.map(refresh));
}

function settingsLink(target: SettingsTarget, label: string, guidance: string): HTMLElement {
  if (!bridge.shell?.openSettings) return h("p", { class: "muted" }, guidance);
  return actionButton(label, async () => {
    try {
      await bridge.shell?.openSettings?.(target);
    } catch {
      setStatus(guidance, "info");
    }
  }, false, "small");
}

function healthCard(title: string, label: string, tone: "ok" | "warn" | "muted", ...children: Child[]): HTMLElement {
  return h("section", { class: "health-card" },
    h("h3", {}, title),
    h("p", { class: "health-status" }, h("span", { class: `health-dot ${tone}`, "aria-hidden": "true" }), label),
    ...children,
  );
}

function renderCollection(): HTMLElement {
  const status = dashboardData.collection;
  const data = status?.value;
  const recent = data?.lastCollect;
  const ready = Boolean(data?.online.length);
  const healthy = data && ready && data.online.length === data.selected.length && recent?.status !== "partial" && recent?.status !== "error";
  const labels: Record<string, [string, string]> = {
    ok: ["成功", "Succeeded"], partial: ["部分成功", "Partially succeeded"],
    skipped: ["已跳过", "Skipped"], error: ["失败", "Failed"],
  };
  const hostLine = (label: string, hosts: NonNullable<typeof data>["selected"]) =>
    h("div", { class: "meta" }, h("strong", {}, `${label} ${hosts.length}`), hosts.length ? ` · ${hosts.map(({ name }) => name).join(", ")}` : null);
  return healthCard(
    bilingual("采集", "Collection"),
    !status ? t("加载中…") : !data ? errorLabel(status.errorCode) :
      !data.selected.length ? bilingual("未选择采集主机", "No computers selected") :
      ready ? bilingual("有主机在线", "Computers online") : bilingual("没有主机在线", "No computers online"),
    !data ? "muted" : healthy ? "ok" : "warn",
    data ? hostLine(bilingual("已选", "Selected"), data.selected) : null,
    data ? hostLine(bilingual("在线", "Online"), data.online) : null,
    data?.offline?.length ? hostLine(bilingual("离线", "Offline"), data.offline) : null,
    data?.invalid.length ? hostLine(bilingual("失效", "Unavailable"), data.invalid) : null,
    recent ? h("p", { class: "meta" }, `${bilingual("最近采集", "Last collection")} ${dateTime(recent.finishedAt)} · ${translated(labels[recent.status])}`,
      h("br"), bilingual(`更新 ${recent.changedSessions} 个会话，${recent.errorCount} 个错误`, `${recent.changedSessions} sessions updated, ${recent.errorCount} errors`)) :
      data && recent !== undefined ? h("p", { class: "meta" }, bilingual("还没有采集记录", "No collection runs yet")) : null,
    ...(recent?.hostResults ?? []).filter((item) => item.errorCode).map((item) =>
      h("p", { class: "meta" }, `${data?.selected.find(({ hostId }) => hostId === item.hostId)?.name ?? item.hostId} · ${errorLabel(item.errorCode)}`)),
    settingsLink("knowledge", bilingual("选择采集主机", "Choose computers"), bilingual("到设置 → 知识库选择采集主机。", "Open Settings > Knowledge base to choose computers.")),
  );
}

function renderModel(): HTMLElement {
  const status = dashboardData.model;
  const model = status?.value;
  const inference = status?.lastInference;
  const budget = model?.cliFallback?.budgets?.summary;
  return healthCard(
    bilingual("提炼模型", "Extraction model"),
    !status ? t("加载中…") : model ? translated(MODEL_REASON[model.reasonCode] ?? ERROR_LABEL.model_unavailable) : errorLabel(status.errorCode),
    model?.ready ? "ok" : model ? "warn" : "muted",
    model?.model ? h("p", { class: "meta" }, model.model) : null,
    h("p", { class: "meta" }, status?.backlog === undefined
      ? bilingual("待摘要数量暂不可用", "Summary backlog unavailable")
      : bilingual(`待摘要 ${status.backlog} 个（近 7 天 ${status.recentBacklog ?? "—"} 个）`, `Summary backlog: ${status.backlog} (${status.recentBacklog ?? "—"} in the last 7 days)`)),
    status?.unrecoverable ? h("p", { class: "meta" }, bilingual(`${status.unrecoverable} 个会话原文已清理`, `Transcripts removed for ${status.unrecoverable} sessions`)) : null,
    budget ? h("p", { class: "meta" }, bilingual(`今日摘要额度剩余 ${budget.remaining} / ${budget.limit}`, `Daily summary budget remaining: ${budget.remaining} / ${budget.limit}`)) : null,
    inference ? h("p", { class: "meta" }, `${bilingual("上次推理", "Last inference")} ${dateTime(inference.at)} · ${inference.errorCode ? errorLabel(inference.errorCode) : t("成功")}`) : null,
    settingsLink("providerAccounts", bilingual("配置提炼模型", "Configure the model"), bilingual("到设置 → AI 提供商账户配置插件用的模型。", "Open Settings > AI Provider Accounts to configure the plugin model.")),
  );
}

function renderMcp(): HTMLElement {
  const status = dashboardData.mcp;
  const mcp = status?.value;
  return healthCard(
    bilingual("本机 MCP", "Local MCP"),
    !status ? t("加载中…") : !mcp ? errorLabel(status.errorCode) : mcp.running ? bilingual("运行中", "Running") :
      mcp.configured ? bilingual("未运行", "Stopped") : bilingual("未配置", "Not configured"),
    mcp?.running ? "ok" : mcp ? "warn" : "muted",
    mcp?.running ? h("p", { class: "meta" }, mcp.mayWrite ? bilingual("读写", "Read and write") : bilingual("只读", "Read only")) : null,
    settingsLink("agents", bilingual("配置本机 MCP", "Configure local MCP"), bilingual("到设置 → 本机 MCP 接入查看本机 MCP。", "Open Settings > Local MCP access to manage local MCP.")),
  );
}

function renderDashboard(): void {
  if (detailSelected) return;
  const assets = dashboardData.assets;
  const tiles = [
    ["experience", t("经验")], ["skill", "Skills"], ["report", t("工作总结")],
    ["documents", t("文档")], ["pending", t("待审核")], ["sessions", t("会话")],
  ] as const;
  const push = dashboardData.push;
  const pushError = push?.errorCode ?? push?.value?.errorCode;
  const recentJobs = [...jobs.values()].sort((left, right) => right.startedAt - left.startedAt)
    .filter((job, index) => job.running || index < 4);
  const backfillInput = h("input", { type: "date", value: backfillDate });
  backfillInput.addEventListener("input", () => { backfillDate = backfillInput.value; });
  const reset = h("input", { type: "checkbox", checked: resetSummaryFailures });
  reset.addEventListener("change", () => { resetSummaryFailures = reset.checked; });

  showDetail(h("div", { class: "dashboard" },
    h("h2", {}, bilingual("知识库状态", "Knowledge base status")),
    h("div", { class: "asset-grid" }, ...tiles.map(([key, label]) =>
      h("div", { class: "asset" }, h("span", {}, label), h("strong", {}, String(assets[key] ?? "—"))))),
    ...[dashboardData.knowledgeError, dashboardData.rawError, dashboardData.pendingError].filter((code): code is string => Boolean(code))
      .filter((code, index, codes) => codes.indexOf(code) === index)
      .map((code) => h("p", { class: "meta" }, errorLabel(code))),
    h("div", { class: "health-grid" }, renderCollection(), renderModel(), renderMcp()),
    h("div", { class: "actions dashboard-actions" },
      jobButton("collect.now"), jobButton("report.generate"), jobButton("skills.discover"), jobButton("summaries.backfill"),
      actionButton(translated(JOB_LABEL["repo.retryPush"]), () => launchJob("repo.retryPush"), !push?.value?.remoteSet || jobRunning("repo.retryPush"))),
    pushError ? h("p", { class: "job-error" }, errorLabel(pushError)) : null,
    push?.value?.lastPushAt ? h("p", { class: "meta" }, `${bilingual("最近推送", "Last push")} ${dateTime(push.value.lastPushAt)}`) : null,
    h("details", { class: "backfill-options", open: backfillOptionsOpen, ontoggle: (event) => { backfillOptionsOpen = (event.target as HTMLDetailsElement).open; } },
      h("summary", {}, bilingual("自定义摘要补跑", "Custom summary backfill")),
      h("div", { class: "form-row" },
        h("label", {}, bilingual("起始日期 ", "Start date "), backfillInput),
        h("label", {}, reset, bilingual("重新尝试失败项", "Retry failed summaries")),
        actionButton(bilingual("开始补跑", "Start backfill"), () => launchJob("summaries.backfill", { sinceMs: dateMs(backfillDate), resetFailures: resetSummaryFailures }), jobRunning("summaries.backfill")))),
    recentJobs.length ? h("section", { class: "jobs", "aria-live": "polite" }, h("h3", {}, bilingual("后台作业", "Background jobs")),
      h("ul", {}, ...recentJobs.map((job) => h("li", {}, jobSummary(job))))) : null,
  ));
}
let backfillOptionsOpen = false;

function jobRunning(kind: JobKind): boolean {
  return startingJobs.has(kind) || [...jobs.values()].some((job) => job.kind === kind && job.running);
}

function jobButton(kind: JobKind): HTMLButtonElement {
  return actionButton(translated(JOB_LABEL[kind]), () => launchJob(kind), jobRunning(kind));
}

function jobSummary(job: JobState): string {
  const label = translated(JOB_LABEL[job.kind]);
  if (job.errorCode) return `${label} · ${errorLabel(job.errorCode)}`;
  if (job.running) {
    const progress = job.progress;
    const step = progress?.stage === "drafting" ? bilingual("正在起草经验", "Drafting experience") : t("进行中");
    return `${label} · ${step}${progress?.total ? ` (${progress.completed}/${progress.total})` : ""}`;
  }
  const result = (job.result ?? {}) as Record<string, unknown>;
  let outcome = t("成功");
  if (job.kind === "collect.now") {
    outcome = bilingual(`更新 ${result.changedSessions ?? 0} 个会话，${result.errorCount ?? 0} 个错误`, `${result.changedSessions ?? 0} sessions updated, ${result.errorCount ?? 0} errors`);
  } else if (job.kind === "summaries.backfill") {
    outcome = bilingual(`已摘要 ${result.succeeded ?? 0} 个会话，${result.failed ?? 0} 个失败`, `${result.succeeded ?? 0} sessions summarized, ${result.failed ?? 0} failed`);
    if (typeof result.stoppedReason === "string" && result.stoppedReason !== "completed") outcome += ` · ${errorLabel(result.stoppedReason)}`;
  } else if (job.kind === "skills.discover") {
    outcome = bilingual(`新增 ${result.added ?? 0} 条待审核`, `${result.added ?? 0} drafts added`);
  } else if (job.kind === "report.generate") {
    outcome = bilingual(`已纳入 ${result.sessionCount ?? 0} 个会话，待摘要 ${result.pendingSummaryCount ?? 0} 个`, `Included ${result.sessionCount ?? 0} sessions, ${result.pendingSummaryCount ?? 0} awaiting summaries`);
  } else if (job.kind === "repo.retryPush" && !result.pushed && !result.pushError) {
    outcome = bilingual("未配置远端仓库", "No remote repository configured");
  } else if (job.kind === "pending.approveBatch" || job.kind === "pending.rejectBatch") {
    const batch = result as unknown as BatchResult;
    outcome = bilingual(`完成 ${batch.succeeded.length} 条，失败 ${batch.failed.length} 条`, `${batch.succeeded.length} completed, ${batch.failed.length} failed`);
  }
  return `${label} · ${outcome}${result.pushError ? ` · ${errorLabel("push_failed")}` : ""}`;
}

function rememberJob(job: JobState): boolean {
  const previous = jobs.get(job.jobId);
  if (previous && (!previous.running || (previous.progress && !job.progress && job.running))) return false;
  jobs.set(job.jobId, job);
  if (jobs.size > 20) {
    const oldest = [...jobs.values()].sort((a, b) => a.startedAt - b.startedAt).find((item) => !item.running);
    if (oldest) jobs.delete(oldest.jobId);
  }
  return true;
}

function receiveJob(job: JobState): void {
  if (!job?.jobId || !Object.hasOwn(JOB_LABEL, job.kind) || !rememberJob(job)) return;
  if (job.running) {
    if (tab === "pending") updateBatchControls();
    renderDashboard();
    return;
  }
  const batch = job.kind === "pending.approveBatch" || job.kind === "pending.rejectBatch";
  const result = batch ? job.result as BatchResult | undefined : undefined;
  if (result) {
    for (const { id, errorCode } of result.failed) reviewErrors.set(id, errorCode);
    for (const id of result.succeeded) {
      selectedDrafts.delete(id);
      reviewErrors.delete(id);
    }
    if (selectedRow && result.succeeded.some((id) => selectedRow === `pending:${id}`)) resetDetail();
  }
  const outcome = job.result as { pushError?: string | null; errorCount?: number; stoppedReason?: string } | undefined;
  const stopped = outcome?.stoppedReason && outcome.stoppedReason !== "completed";
  setStatus(jobSummary(job), job.errorCode || outcome?.pushError || outcome?.errorCount || result?.failed.length || stopped ? "error" : "ok");
  jobCompletions.get(job.jobId)?.(job);
  jobCompletions.delete(job.jobId);
  renderDashboard();
  void refreshDashboard();
  if (tab === "pending" || tab === "knowledge" || (tab === "sessions" && job.kind === "collect.now")) void refreshList();
}

async function launchJob(kind: JobKind, input?: unknown, onFinished?: (job: JobState) => void): Promise<void> {
  if (startingJobs.has(kind)) return;
  startingJobs.add(kind);
  updateBatchControls();
  renderDashboard();
  try {
    const job = await request<JobState>(kind, input);
    if (!job?.jobId) throw Object.assign(new Error(errorLabel("unavailable")), { code: "unavailable" });
    const current = jobs.get(job.jobId);
    if (onFinished && current && !current.running) onFinished(current);
    else if (onFinished) jobCompletions.set(job.jobId, onFinished);
    receiveJob({ ...job, startedAt: job.startedAt ?? Date.now() });
  } finally {
    startingJobs.delete(kind);
    updateBatchControls();
    renderDashboard();
  }
  // Reconcile the start with events that may have arrived before the acknowledgement.
  await refreshJobs();
}

let jobPoll: ReturnType<typeof setTimeout> | undefined;
let jobListSequence = 0;
async function refreshJobs(initial = false): Promise<void> {
  const sequence = ++jobListSequence;
  try {
    const result = await request<{ jobs: JobState[] }>("jobs.list");
    if (sequence !== jobListSequence) return;
    for (const job of result.jobs ?? []) {
      if (initial && !jobs.has(job.jobId)) rememberJob(job);
      else receiveJob(job);
    }
    renderDashboard();
  } catch {
    // The worker also streams job.state; querying the history is a recovery path.
  }
  if (!bridge.plugin?.on && [...jobs.values()].some((job) => job.running)) {
    clearTimeout(jobPoll);
    jobPoll = setTimeout(() => void refreshJobs(), 1000);
  }
}

// ---------- sessions ----------

async function showSessions(): Promise<void> {
  const filters = sessionFilters;
  return renderList<{ sessions: SessionSummary[] }>("sessions.list", {
    from: dateMs(filters.from ?? ""), to: dateMs(filters.to ?? "", true), hostId: filters.hostId, project: filters.project, limit: 300,
  }, ({ sessions }) => {
    const from = h("input", { type: "date", value: filters.from ?? "", "aria-label": t("从 ").trim() });
    const to = h("input", { type: "date", value: filters.to ?? "", "aria-label": t(" 到 ").trim() });
    const host = h("input", { type: "text", placeholder: t("主机"), value: filters.hostId ?? "" });
    const project = h("input", { type: "text", placeholder: t("项目"), value: filters.project ?? "" });
    const apply = actionButton(t("筛选"), async () => {
      sessionFilters = { from: from.value, to: to.value, hostId: host.value.trim() || undefined, project: project.value.trim() || undefined };
      await showSessions();
    }, false, "small");
    const rows: Node[] = [];
    let currentDay = "";
    for (const summary of sessions) {
      const date = day(summary.endedAt);
      if (date !== currentDay) {
        currentDay = date;
        rows.push(h("div", { class: "group" }, date));
      }
      const meta = [summary.hostId, summary.project, summary.outcome ? t(OUTCOME_LABEL[summary.outcome]) : summary.ended ? "" : t("进行中")].filter(Boolean).join(" · ");
      rows.push(listRow(`session:${summary.id}`, summary.title, meta, () => void openSession(summary.id)));
    }
    listEl.replaceChildren(
      h("div", { class: "filters" }, from, to, host, project, apply),
      ...(rows.length ? rows : [h("p", { class: "muted" }, t("没有符合条件的会话。"))]),
    );
  });
}
function recordView(record: RawRecord): HTMLElement {
  const failed = record.role === "tool_result" && (record.isError || (record.exitCode !== undefined && record.exitCode !== 0));
  const head = [t(ROLE_LABEL[record.role]) ?? record.role, record.tool, dateTime(record.ts), failed ? `${t("失败")}${record.exitCode !== undefined ? ` (${record.exitCode})` : ""}` : ""].filter(Boolean).join(" · ");
  const text = record.text.length > 4000 ? `${record.text.slice(0, 2000)}\n…\n${record.text.slice(-2000)}` : record.text;
  return h(
    "div",
    { class: `record role-${record.role}${failed ? " failed" : ""}` },
    h("div", { class: "record-head" }, head),
    record.command ? h("pre", { class: "command" }, `$ ${record.command}`) : record.path ? h("div", { class: "record-path" }, record.path) : null,
    record.role === "tool_call" && record.command ? null : h("pre", { class: "record-text" }, text),
  );
}

function summaryView(summary: SessionSummary): HTMLElement {
  return h(
    "div",
    { class: "summary" },
    h("div", { class: "meta" }, `${dateTime(summary.startedAt)} → ${dateTime(summary.endedAt)} · ${summary.hostId} · ${summary.agent}${summary.project ? ` · ${summary.project}` : ""} · ${summary.outcome ? t(OUTCOME_LABEL[summary.outcome]) ?? summary.outcome : t("还没有摘要")}`),
    summary.did?.length ? h("div", {}, h("h4", {}, t("做了什么")), h("ul", {}, ...summary.did.map((item) => h("li", {}, item)))) : null,
    summary.problems?.length ? h("div", {}, h("h4", {}, t("遇到的问题")), h("ul", {}, ...summary.problems.map((item) => h("li", {}, item)))) : null,
    summary.keyCommands?.length ? h("div", {}, h("h4", {}, t("关键命令")), h("pre", { class: "command" }, summary.keyCommands.join("\n"))) : null,
    summary.documents.length
      ? h("div", {}, h("h4", {}, t("产出的文档")), h("ul", {}, ...summary.documents.map((doc) => h("li", {}, h("button", { type: "button", class: "link", onclick: () => void guarded(() => openDocument(doc.id)) }, doc.name)))))
      : null,
  );
}

function openSession(id: string, aroundIndex?: number): Promise<void> {
  return openDetail(async () => {
    const { summary, records, truncated } = await request<{ summary: SessionSummary; records: RawRecord[]; truncated: boolean }>("session.get", { id, aroundIndex });
    return () => showDetail(
      h("h2", {}, summary.title),
      h("div", { class: "actions" },
        actionButton(t("提炼经验"), () => runAction("experience.fromSession", { sessionId: id })),
        actionButton(t("做成 skill"), () => runAction("skill.fromSession", { sessionId: id }))),
      summaryView(summary),
      h("h3", {}, t("原文片段")),
      summary.rawEvicted ? h("p", { class: "muted" }, t("原文已经因为磁盘上限被清理，只剩摘要。")) : h("div", { class: "records" }, ...records.map(recordView)),
      !summary.rawEvicted && summary.evictedBefore ? h("p", { class: "muted" }, bilingual("早期原文已清理。", "Earlier transcript records were removed.")) : null,
      truncated ? h("p", { class: "muted" }, aroundIndex === undefined ? t("（只显示开头一段）") : bilingual("（显示命中点附近的片段）", "(Showing excerpts near the match)")) : null,
    );
  });
}

async function runAction(name: string, input: unknown): Promise<void> {
  const sequence = detailSequence;
  setStatus(t("正在起草，可能要一会儿…"));
  const outcome = await request<{ status: string; message: string }>(name, input);
  if (sequence === detailSequence) setStatus(enCopy[outcome.message] ? t(outcome.message) : bilingual("起草已结束", "Drafting finished"), outcome.status === "added" ? "ok" : "info");
  await refreshDashboard();
}

// ---------- knowledge ----------

async function showKnowledge(): Promise<void> {
  return renderList<{ entries: EntryMeta[] }>("knowledge.list", { kind: knowledgeKind || undefined }, ({ entries }) => {
    const kindSelect = h("select", { "aria-label": bilingual("知识类型", "Knowledge type") },
      ...[["", t("全部")], ["experience", t("经验")], ["skill", "Skill"], ["report", t("工作总结")]]
        .map(([value, label]) => h("option", { value, selected: knowledgeKind === value }, label)));
    kindSelect.addEventListener("change", () => {
      knowledgeKind = kindSelect.value;
      void showKnowledge();
    });
    const groups = new Map<string, EntryMeta[]>();
    for (const entry of entries) {
      const project = entry.project?.trim() ?? "";
      const group = groups.get(project);
      if (group) group.push(entry);
      else groups.set(project, [entry]);
    }
    const rows: Node[] = [];
    for (const [project, group] of groups) {
      rows.push(h("div", { class: "group" }, project || bilingual("未归项目", "Unassigned")));
      for (const entry of group) {
        const meta = [...entry.tags, day(entry.updated)].join(" · ");
        rows.push(listRow(`entry:${entry.id}`, entry.title, meta, () => void openEntry(entry.id), t(KIND_LABEL[entry.kind])));
      }
    }
    listEl.replaceChildren(
      h("div", { class: "filters" }, kindSelect, actionButton(t("生成工作总结"), showReportForm, false, "small")),
      ...(rows.length ? rows : [h("p", { class: "muted" }, t("知识层还是空的。审核通过的经验、skill 和生成的工作总结会出现在这里。"))]),
    );
  });
}

function showReportForm(): Promise<void> {
  return openDetail(async (sequence) => {
    const today = day(Date.now());
    const from = h("input", { type: "date", value: today });
    const to = h("input", { type: "date", value: today });
    return () => showDetail(
      h("h2", {}, t("生成工作总结")),
      h("p", { class: "muted" }, t("根据这段时间的会话摘要来写，写好后直接进入知识层（不用审核）。")),
      h("div", { class: "form-row" }, h("label", {}, t("从 "), from), h("label", {}, t(" 到 "), to),
        actionButton(t("生成"), async () => {
          const start = dateMs(from.value);
          const end = dateMs(to.value, true);
          if (start === undefined || end === undefined || start >= end) {
            setStatus(t("请选择开始和结束日期"), "error");
            return;
          }
          await launchJob("report.generate", { from: start, to: end }, (job) => {
            const result = job.result as { id?: string } | undefined;
            if (sequence !== detailSequence || !result?.id) return;
            selectedRow = `entry:${result.id}`;
            void openEntry(result.id);
          });
        }, false, "primary")),
    );
  });
}

function openEntry(id: string): Promise<void> {
  return openDetail(async () => {
    const { entry } = await request<{ entry: Entry }>("knowledge.get", { id });
    return () => showDetail(
      h("div", { class: "meta" }, `${t(KIND_LABEL[entry.kind])} · ${entry.path} · ${bilingual("更新于", "Updated")} ${dateTime(entry.updated)}${entry.tags.length ? ` · ${entry.tags.join(", ")}` : ""}`),
      entry.sources.length ? h("div", { class: "meta" }, t("来源会话："), ...entry.sources.slice(0, 10).map((source) =>
        actionButton(source, () => openSession(source), false, "link"))) : null,
      markdownView(entry.body),
      entry.bodyTruncated ? h("p", { class: "muted" }, bilingual("正文过长，只显示开头一段。", "Only the beginning of this long entry is shown.")) : null,
    );
  });
}

// ---------- pending review ----------

let pendingItems: PendingItem[] = [];
let pendingKindFilter: "all" | "experience" | "skill" = "all";
let cachedDraftStats: DraftStats | undefined;
const sourcePanelOpenById = new Map<string, boolean>();
const activeSourceIndexById = new Map<string, number>();
let activePendingShortcuts: { approve: () => void; toggleSources: () => void; closeOverlay: () => boolean } | undefined;

function isMacPlatform(): boolean {
  return /mac/i.test(navigator.platform || navigator.userAgent || "");
}

function isNarrowViewport(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(max-width: 1040px)").matches;
}

function isImeEvent(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

function visiblePendingItems(): PendingItem[] {
  return pendingKindFilter === "all" ? pendingItems : pendingItems.filter((item) => item.kind === pendingKindFilter);
}

function openDraftRulesDialog(): void {
  const returnFocus = document.activeElement;
  const view = navigation;
  const seq = ++dialogSequence;
  const dismiss = (afterSave = false) => {
    if (seq !== dialogSequence) return;
    closeDialog();
    if (!afterSave && returnFocus instanceof HTMLElement && returnFocus.isConnected) returnFocus.focus();
  };
  void guarded(async () => {
    const data = await request<{ rules: DraftFilterRules; stats: DraftStats }>("draftRules.get", {});
    if (view !== navigation || seq !== dialogSequence) return;
    cachedDraftStats = data.stats;
    let draftAutoEnabled = data.rules.autoDraftEnabled ?? true;
    let draftFilterNoise = data.rules.filterHarnessNoise ?? true;
    let draftSkipBots = data.rules.skipBotSessions;
    let draftMergeDups = data.rules.mergePendingDuplicates;
    let draftPaths = data.rules.ignorePathPatterns.join(", ");
    let draftPrefixes = data.rules.ignoreTitlePrefixes.join(", ");
    let saving = false;
    let saveError = "";

    dialogView = () => {
      if (seq !== dialogSequence) return;
      const autoDraft = h("input", { type: "checkbox", checked: draftAutoEnabled, disabled: saving }) as HTMLInputElement;
      const filterNoise = h("input", { type: "checkbox", checked: draftFilterNoise, disabled: saving }) as HTMLInputElement;
      const skipBots = h("input", { type: "checkbox", checked: draftSkipBots, disabled: saving }) as HTMLInputElement;
      const mergeDups = h("input", { type: "checkbox", checked: draftMergeDups, disabled: saving }) as HTMLInputElement;
      const paths = h("input", { type: "text", value: draftPaths, disabled: saving }) as HTMLInputElement;
      const prefixes = h("input", { type: "text", value: draftPrefixes, disabled: saving }) as HTMLInputElement;
      autoDraft.addEventListener("change", () => { draftAutoEnabled = autoDraft.checked; });
      filterNoise.addEventListener("change", () => { draftFilterNoise = filterNoise.checked; });
      skipBots.addEventListener("change", () => { draftSkipBots = skipBots.checked; });
      mergeDups.addEventListener("change", () => { draftMergeDups = mergeDups.checked; });
      paths.addEventListener("input", () => { draftPaths = paths.value; });
      prefixes.addEventListener("input", () => { draftPrefixes = prefixes.value; });

      const cancel = h("button", { type: "button", disabled: saving, onclick: () => { if (!saving) dismiss(); } }, bilingual("取消", "Cancel"));
      const save = actionButton(bilingual("保存规则", "Save rules"), async () => {
        if (saving || seq !== dialogSequence) return;
        saving = true;
        saveError = "";
        dialogView?.();
        try {
          const next = await request<{ rules: DraftFilterRules; stats: DraftStats }>("draftRules.set", {
            autoDraftEnabled: draftAutoEnabled,
            filterHarnessNoise: draftFilterNoise,
            skipBotSessions: draftSkipBots,
            mergePendingDuplicates: draftMergeDups,
            ignorePathPatterns: splitTerms(draftPaths),
            ignoreTitlePrefixes: splitTerms(draftPrefixes),
          });
          if (seq !== dialogSequence) return;
          cachedDraftStats = next.stats;
          dismiss(true);
          setStatus(bilingual("已保存过滤与去重规则。", "Draft filter and deduplication rules saved."), "ok");
          if (tab === "pending") {
            await showPending();
            const rulesBtn = listEl.querySelector<HTMLButtonElement>('[data-action="draft-rules"]');
            (rulesBtn ?? listEl).focus();
          }
        } catch (error) {
          if (seq !== dialogSequence) return;
          saving = false;
          saveError = errorText(error);
          dialogView?.();
        }
      }, saving, "primary");

      const dialog = h("div", {
        class: "confirmation", role: "dialog", "aria-modal": "true",
        "aria-labelledby": "rules-title",
      },
      h("h2", { id: "rules-title" }, bilingual("自动起草过滤与去重规则", "Auto-draft filter & dedup rules")),
      h("label", { class: "rule-toggle" },
        h("div", {}, h("strong", {}, bilingual("自动从会话起草经验（严格筛选）", "Auto-draft experience from sessions (strict)")),
          bilingual("关闭后仅手动提炼（在「原始会话」点「提炼经验」或对话里用 /kb-distill），后台不再自动塞待审核。", "When off, drafts are only created manually via Extract experience or /kb-distill.")),
        autoDraft),
      h("label", { class: "rule-toggle" },
        h("div", {}, h("strong", {}, bilingual("过滤 AI 工具/Hook 限制与低级试错噪音", "Filter AI harness/hook limits and trivial typos")),
          bilingual("自动跳过 PreToolUse/Bash Hook 拦截、沙箱限制以及路径/参数拼写试错，宁缺毋滥。", "Skip PreToolUse/Bash hook blocks, sandbox limits, and trivial inspection typos before calling the model.")),
        filterNoise),
      h("label", { class: "rule-toggle" },
        h("div", {}, h("strong", {}, bilingual("跳过自动化巡查机器人会话", "Skip automated bot patrol sessions")),
          bilingual("自动忽略命中下方路径或标题前缀的定时巡查，避免重复刷屏。", "Skip recurring patrol sessions matching the path or title rules below.")),
        skipBots),
      h("label", { class: "rule-toggle" },
        h("div", {}, h("strong", {}, bilingual("待审核队列内自动合并重复草稿", "Merge duplicate drafts in pending queue")),
          bilingual("同项目相似主题或相同命令模式不再重复建条，而是合并到同一条草稿的来源会话里。", "Merge similar topics or command patterns in the same project into one pending draft.")),
        mergeDups),
      h("label", { class: "field" }, bilingual("忽略路径片段（逗号分隔）", "Ignored path patterns (comma-separated)"), paths),
      h("label", { class: "field" }, bilingual("忽略标题前缀（逗号分隔）", "Ignored title prefixes (comma-separated)"), prefixes),
      saveError ? h("p", { class: "job-error", role: "alert" }, saveError) : null,
      h("div", { class: "actions" }, cancel, save));
      dialog.addEventListener("keydown", (event) => {
        if (event.key === "Escape" && !saving) dismiss();
        trapDialogTab(dialog, event);
      });
      setBackgroundInert(true);
      dialogsEl.replaceChildren(h("div", { class: "dialog-backdrop" }, dialog));
      if (!saving) autoDraft.focus();
    };
    dialogView();
  });
}

function updateBatchControls(): void {
  if (tab !== "pending") return;
  const visible = visiblePendingItems();
  const picked = visible.filter(({ id }) => selectedDrafts.has(id));
  const count = picked.length;
  const busy = jobRunning("pending.approveBatch") || jobRunning("pending.rejectBatch");
  const actions = listEl.querySelector(".batch-actions");
  if (!actions) return;
  const selectAll = h("input", {
    type: "checkbox",
    checked: visible.length > 0 && count === visible.length,
    "aria-label": bilingual("全选当前列表", "Select all visible drafts"),
  }) as HTMLInputElement;
  selectAll.indeterminate = count > 0 && count < visible.length;
  selectAll.addEventListener("change", () => {
    for (const item of visible) {
      if (selectAll.checked) selectedDrafts.add(item.id);
      else selectedDrafts.delete(item.id);
    }
    renderPendingRows();
  });
  actions.replaceChildren(
    h("label", { class: "batch-left" }, selectAll, h("span", {}, bilingual(`已选 ${count} 条`, `${count} selected`))),
    h("div", { class: "batch-right" },
      actionButton(translated(JOB_LABEL["pending.approveBatch"]), async () => {
        for (const { id } of picked) reviewErrors.delete(id);
        await launchJob("pending.approveBatch", { items: picked.map(({ id, revision }) => ({ id, expectedRevision: revision })) });
      }, !count || busy, "small"),
      h("button", {
        type: "button", class: "small danger", disabled: !count || busy,
        onclick: () => confirmAction(
          () => translated(JOB_LABEL["pending.rejectBatch"]),
          () => bilingual(`拒绝这 ${count} 条草稿？以后不会再提同样的内容。`, `Reject these ${count} drafts? The same drafts will not be proposed again.`),
          async () => {
            for (const { id } of picked) reviewErrors.delete(id);
            await launchJob("pending.rejectBatch", { ids: picked.map(({ id }) => id) });
          }),
      }, translated(JOB_LABEL["pending.rejectBatch"]))),
  );
}

function renderPendingRows(): void {
  const stats = cachedDraftStats;
  const hasStats = Boolean(stats && (stats.skippedBots > 0 || stats.skippedNoise > 0 || stats.mergedDuplicates > 0));
  const statsParts: string[] = [];
  if (stats?.skippedBots) statsParts.push(bilingual(`跳过巡查 ${stats.skippedBots}`, `Skipped bots ${stats.skippedBots}`));
  if (stats?.skippedNoise) statsParts.push(bilingual(`过滤噪音 ${stats.skippedNoise}`, `Filtered noise ${stats.skippedNoise}`));
  if (stats?.mergedDuplicates) statsParts.push(bilingual(`合并重复 ${stats.mergedDuplicates}`, `Merged ${stats.mergedDuplicates}`));

  if (pendingItems.length === 0) {
    listEl.replaceChildren(
      h("div", { class: "queue-toolbar" },
        h("div", { class: "queue-pills" },
          h("span", { class: "muted", style: "font-size:12px;" }, bilingual("起草过滤", "Draft filters")),
          h("button", { type: "button", class: "small ghost", "data-action": "draft-rules", style: "margin-left:auto;", onclick: openDraftRulesDialog }, bilingual("规则", "Rules")),
        ),
        hasStats ? h("div", { class: "queue-stats" }, h("span", {}, statsParts.join(" · "))) : null,
      ),
      h("p", { class: "muted" }, t("没有待审核的内容。")),
    );
    return;
  }
  const expCount = pendingItems.filter((item) => item.kind === "experience").length;
  const skillCount = pendingItems.filter((item) => item.kind === "skill").length;
  const visible = visiblePendingItems();
  const pill = (kind: "all" | "experience" | "skill", label: string) => h("button", {
    type: "button",
    class: `queue-pill${pendingKindFilter === kind ? " active" : ""}`,
    "aria-pressed": String(pendingKindFilter === kind),
    onclick: () => { pendingKindFilter = kind; renderPendingRows(); },
  }, label);

  listEl.replaceChildren(
    h("div", { class: "queue-toolbar" },
      h("div", { class: "queue-pills" },
        pill("all", bilingual(`全部 (${pendingItems.length})`, `All (${pendingItems.length})`)),
        pill("experience", bilingual(`经验 (${expCount})`, `Experience (${expCount})`)),
        pill("skill", `Skill (${skillCount})`),
        h("button", { type: "button", class: "small ghost", "data-action": "draft-rules", style: "margin-left:auto;", onclick: openDraftRulesDialog }, bilingual("规则", "Rules")),
      ),
      hasStats ? h("div", { class: "queue-stats" }, h("span", {}, statsParts.join(" · "))) : null,
      h("div", { class: "batch-actions" }),
    ),
    ...(visible.length ? visible.map((item) => {
      const checkbox = h("input", {
        type: "checkbox",
        checked: selectedDrafts.has(item.id),
        "aria-label": bilingual(`选择 ${item.title}`, `Select ${item.title}`),
      }) as HTMLInputElement;
      checkbox.addEventListener("change", () => {
        if (checkbox.checked) selectedDrafts.add(item.id);
        else selectedDrafts.delete(item.id);
        updateBatchControls();
      });
      const error = reviewErrors.get(item.id);
      const remoteHost = item.proposedBy?.startsWith("remote:") ? item.proposedBy.slice("remote:".length) : undefined;
      const showRemoteSkillBadge = item.kind === "skill" && Boolean(remoteHost);
      const sourceCount = item.sourceCount ?? item.sources?.length ?? 0;
      const badges = h("div", { class: "row-badges" },
        h("span", { class: `pill-badge ${item.kind === "skill" ? "skill" : "exp"}` }, t(KIND_LABEL[item.kind])),
        showRemoteSkillBadge
          ? h("span", { class: "pill-badge remote" }, bilingual(`远程 · ${remoteHost}`, `Remote · ${remoteHost}`))
          : null,
        sourceCount > 1
          ? h("span", { class: "pill-badge merged" }, bilingual(`已合并 ${sourceCount} 次`, `Merged ${sourceCount}`))
          : null,
        sourceCount === 0
          ? h("span", { class: "pill-badge nosrc" }, bilingual("无来源会话", "No source"))
          : null,
      );
      const meta = [
        item.action === "update" ? t("更新已有条目 · ").replace(/\s*·\s*$/, "") : null,
        item.project,
        dateTime(item.createdAt),
        !showRemoteSkillBadge && item.proposedBy ? item.proposedBy : null,
      ].filter(Boolean).join(" · ");
      const key = `pending:${item.id}`;
      const row = h("button", {
        class: `row${key === selectedRow ? " selected" : ""}`, type: "button",
        "data-row-key": key,
        "aria-pressed": String(key === selectedRow),
      }, badges, h("span", { class: "row-title" }, item.title), h("span", { class: "row-meta" }, meta));
      row.addEventListener("click", () => {
        listEl.querySelectorAll(".row.selected").forEach((other) => {
          other.classList.remove("selected");
          other.setAttribute("aria-pressed", "false");
        });
        selectedRow = key;
        row.classList.add("selected");
        row.setAttribute("aria-pressed", "true");
        void openPending(item.id);
      });
      return h("div", { class: "review-row" }, checkbox, row, error ? h("span", { class: "job-error" }, errorLabel(error)) : null);
    }) : [h("p", { class: "muted" }, bilingual("当前筛选下没有待审核草稿。", "No pending drafts match this filter."))]),
  );
  updateBatchControls();
}

async function showPending(): Promise<void> {
  const statsSeq = listSequence + 1;
  void request<{ stats?: DraftStats }>("draftRules.get", {}).then((res) => {
    if (!res?.stats || tab !== "pending" || statsSeq !== listSequence) return;
    const prev = cachedDraftStats;
    const changed = prev?.skippedBots !== res.stats.skippedBots
      || prev?.skippedNoise !== res.stats.skippedNoise
      || prev?.mergedDuplicates !== res.stats.mergedDuplicates;
    cachedDraftStats = res.stats;
    if (changed) renderPendingRows();
  }).catch(() => undefined);
  return renderList<{ items: PendingItem[] }>("pending.list", {}, ({ items }) => {
    pendingItems = items;
    pendingCount = items.length;
    renderTabs();
    renderPendingRows();
  });
}

type DraftValues = { title: string; name: string; tags: string[]; keywords: string[]; body: string };
function draftValues(item: PendingItem): DraftValues {
  return {
    title: item.title,
    name: item.name ?? "",
    tags: [...item.tags],
    keywords: [...(item.keywords ?? [])],
    body: item.body,
  };
}
function splitTerms(text: string): string[] {
  return text.split(/[、,，]+/).map((part) => part.trim()).filter(Boolean);
}
function sameStringArray(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((val, idx) => val === b[idx]);
}
function mergeChipTerms(chips: string[], pendingInput: string): string[] {
  const extra = splitTerms(pendingInput);
  if (!extra.length) return [...chips];
  const merged = [...chips];
  for (const term of extra) {
    if (!merged.includes(term)) merged.push(term);
  }
  return merged;
}

function openPending(id: string): Promise<void> {
  return openDetail(async (sequence) => {
    const { item, sources, target } = await request<{
      item: PendingItem;
      sources: {
        id: string; missing?: boolean; redactedLegacy?: boolean;
        summary?: SessionSummary; records?: RawRecord[]; truncated?: boolean; evidence?: EvidencePair[];
      }[];
      target: { id: string; title: string; body: string } | null;
    }>("pending.get", { id });
    let original = draftValues(item);
    let currentTags = [...original.tags];
    let currentKeywords = [...original.keywords];
    let revision = item.revision;
    let showingPreview = false;
    let busy = false;
    let announcedRemoteWarn = false;
    let rawTranscriptOpen: boolean | undefined;
    let targetDetailsOpen = false;
    const title = h("input", { type: "text", class: "title-input", value: original.title }) as HTMLInputElement;
    const name = h("input", { type: "text", value: original.name }) as HTMLInputElement;
    const tagInput = h("input", { type: "text", class: "chip-input" }) as HTMLInputElement;
    const keywordInput = h("input", { type: "text", class: "chip-input" }) as HTMLInputElement;
    const body = h("textarea", { class: "body-editor", spellcheck: "false", readonly: item.bodyTruncated ?? false }) as HTMLTextAreaElement;
    body.value = original.body;
    const fields = { title, name, tagInput, keywordInput, body };

    function commitChipInput(input: HTMLInputElement, list: string[]): boolean {
      const extra = splitTerms(input.value);
      if (!extra.length) return false;
      for (const term of extra) if (!list.includes(term)) list.push(term);
      input.value = "";
      return true;
    }
    function bindChipInput(input: HTMLInputElement, list: string[], focusKey: string): void {
      input.addEventListener("keydown", (event) => {
        if (isImeEvent(event) || event.metaKey || event.ctrlKey || event.altKey) return;
        if (event.key === "Enter" || event.key === "," || event.key === "，" || event.key === "、") {
          if (commitChipInput(input, list)) {
            event.preventDefault();
            render(focusKey);
          }
        } else if (event.key === "Backspace" && input.value === "" && list.length > 0) {
          event.preventDefault();
          list.pop();
          render(focusKey);
        }
      });
      input.addEventListener("blur", () => {
        if (commitChipInput(input, list)) render();
      });
    }
    bindChipInput(tagInput, currentTags, "tag-input");
    bindChipInput(keywordInput, currentKeywords, "kw-input");

    function edits() {
      const nextTags = mergeChipTerms(currentTags, tagInput.value);
      const nextKeywords = mergeChipTerms(currentKeywords, keywordInput.value);
      const patch: { title?: string; name?: string; body?: string; tags?: string[]; keywords?: string[] } = {};
      if (title.value !== original.title) patch.title = title.value;
      if (item.kind === "skill" && name.value !== original.name) patch.name = name.value;
      if (!sameStringArray(nextTags, original.tags)) patch.tags = nextTags;
      if (!sameStringArray(nextKeywords, original.keywords)) patch.keywords = nextKeywords;
      if (!item.bodyTruncated && body.value !== original.body) patch.body = body.value;
      return patch;
    }

    async function review(action: "approve" | "update" | "reject"): Promise<void> {
      if (busy || sequence !== detailSequence) return;
      const patch = edits();
      const payload = { id, ...(action !== "reject" ? {
        expectedRevision: revision,
        ...(Object.keys(patch).length ? { edits: patch } : {}),
      } : {}) };
      if (new TextEncoder().encode(JSON.stringify(payload)).length > 64 * 1024) {
        setStatus(bilingual("修改太大，无法通过面板提交。", "These edits exceed the panel submission limit."), "error");
        return;
      }
      busy = true;
      render();
      try {
        const result = await request<{ item?: PendingItem; path?: string; pushError?: string }>(`pending.${action}`, payload);
        if (action === "update" && result.item) {
          original = draftValues(result.item);
          currentTags = [...original.tags];
          currentKeywords = [...original.keywords];
          revision = result.item.revision;
          title.value = original.title;
          name.value = original.name;
          tagInput.value = "";
          keywordInput.value = "";
          body.value = original.body;
          if (sequence === detailSequence) setStatus(t("已保存修改。"), "ok");
        } else if (action !== "update") {
          const visible = visiblePendingItems();
          const prevIdx = visible.findIndex((entry) => entry.id === id);
          const remaining = visible.filter((entry) => entry.id !== id);
          const nextItem = remaining.length > 0 ? remaining[Math.min(Math.max(0, prevIdx), remaining.length - 1)] : undefined;
          selectedDrafts.delete(id);
          reviewErrors.delete(id);
          sourcePanelOpenById.delete(id);
          activeSourceIndexById.delete(id);
          if (sequence === detailSequence) {
            setStatus(action === "reject" ? t("已拒绝，以后不会再提这一条。") :
              `${bilingual("已写入知识层", "Saved to knowledge")} · ${result.path ?? ""}${result.pushError ? ` · ${errorLabel("push_failed")}` : ""}`, result.pushError ? "error" : "ok");
            if (tab === "pending" && nextItem) {
              const nextKey = `pending:${nextItem.id}`;
              selectedRow = nextKey;
              listEl.querySelectorAll<HTMLButtonElement>(".row.selected").forEach((other) => {
                other.classList.remove("selected");
                other.setAttribute("aria-pressed", "false");
              });
              const nextRow = listEl.querySelector<HTMLButtonElement>(`.row[data-row-key="${nextKey}"]`);
              if (nextRow) {
                nextRow.classList.add("selected");
                nextRow.setAttribute("aria-pressed", "true");
              }
              void openPending(nextItem.id);
            } else {
              resetDetail();
            }
          }
        }
        if (tab === "pending" || tab === "search") void refreshList();
        void refreshDashboard();
      } finally {
        busy = false;
        if (sequence === detailSequence) render(action === "update" ? "save-btn" : undefined);
      }
    }

    function isSourcesOpen(): boolean {
      if (sources.length === 0) return false;
      const explicit = sourcePanelOpenById.get(id);
      if (explicit !== undefined) return explicit;
      return !isNarrowViewport();
    }

    function toggleSources(focusKey = "src-toggle"): void {
      if (sources.length === 0) return;
      const next = !isSourcesOpen();
      sourcePanelOpenById.set(id, next);
      render(focusKey);
    }

    function renderChipBox(list: string[], input: HTMLInputElement, label: string, placeholder: string, focusKey: string): HTMLElement {
      input.placeholder = placeholder;
      input.setAttribute("aria-label", label);
      return h("div", { class: "chip-box" },
        ...list.map((term, idx) => h("span", { class: "tag-chip" },
          term,
          h("button", {
            type: "button",
            disabled: busy,
            "aria-label": bilingual(`移除 ${term}`, `Remove ${term}`),
            onclick: () => { list.splice(idx, 1); render(focusKey); },
          }, "×"))),
        input,
      );
    }

    function renderSourcePanel(): HTMLElement {
      const idx = Math.min(activeSourceIndexById.get(id) ?? 0, Math.max(0, sources.length - 1));
      const source = sources[idx];
      const totalSources = Math.max(item.sources?.length ?? 0, sources.length);
      const countLabel = totalSources > sources.length ? `${sources.length}/${totalSources}` : String(sources.length);
      const switcher = sources.length > 1
        ? h("div", { class: "source-switcher" }, ...sources.map((src, sIdx) => h("button", {
          type: "button",
          class: `source-tab${sIdx === idx ? " active" : ""}`,
          "aria-pressed": String(sIdx === idx),
          "data-focus-key": `src-tab:${sIdx}`,
          onclick: () => {
            activeSourceIndexById.set(id, sIdx);
            rawTranscriptOpen = undefined;
            render(`src-tab:${sIdx}`);
          },
        }, bilingual(`会话 #${sIdx + 1}${src.summary?.agent ? ` · ${src.summary.agent}` : ""}`, `Session #${sIdx + 1}${src.summary?.agent ? ` · ${src.summary.agent}` : ""}`))))
        : null;

      let content: Child[];
      if (!source) {
        content = [h("p", { class: "muted" }, t("没有来源会话。"))];
      } else if (source.missing || !source.summary) {
        content = [
          source.redactedLegacy
            ? h("div", { class: "legacy-warn" },
              bilingual(
                "这条旧草稿的来源会话 ID 曾被历史版本误脱敏，无法回溯原文。新生成的草稿已修复此问题，可直接查看完整来源证据。",
                "This older draft's source session ID was redacted by a previous version and cannot be resolved. Newly drafted items preserve real source sessions.",
              ))
            : null,
          h("p", { class: "muted" }, bilingual(`${source.id}（已经找不到）`, `${source.id} (no longer available)`)),
        ];
      } else {
        const summary = source.summary;
        const evidence = source.evidence ?? [];
        const records = source.records ?? [];
        const transcriptDetails = h("details", { class: "raw-transcript", open: rawTranscriptOpen ?? (evidence.length === 0) },
          h("summary", {}, bilingual(`原始对话片段 (${records.length})`, `Transcript excerpts (${records.length})`)),
          records.length
            ? h("div", { class: "records" }, ...records.map(recordView))
            : h("p", { class: "muted", style: "margin:6px 0 0;" }, summary.rawEvicted ? t("原文已经因为磁盘上限被清理，只剩摘要。") : bilingual("没有更多原文片段。", "No further transcript records.")),
          source.truncated ? h("p", { class: "muted" }, t("（只显示开头一段）")) : null,
        ) as HTMLDetailsElement;
        transcriptDetails.addEventListener("toggle", () => { rawTranscriptOpen = transcriptDetails.open; });

        content = [
          h("div", { class: "src-card" },
            h("div", { class: "src-title" }, summary.title),
            h("div", { class: "src-chips" },
              summary.outcome ? h("span", { class: `src-chip${summary.outcome === "success" ? " ok" : ""}` }, t(OUTCOME_LABEL[summary.outcome]) ?? summary.outcome) : null,
              h("span", { class: "src-chip" }, summary.agent),
              h("span", { class: "src-chip" }, summary.hostId),
              h("span", { class: "src-chip" }, `${dateTime(summary.startedAt)} → ${dateTime(summary.endedAt)}`),
            ),
            h("div", { class: "src-id" }, `${bilingual("会话 ID：", "Session ID: ")}${source.id}`),
          ),
          evidence.length ? h("div", {},
            h("div", { class: "src-label" }, bilingual("触发提炼的关键命令（先失败 → 后成功）", "Key evidence (failed → succeeded)")),
            ...evidence.map((pair) => h("div", { class: "evidence-pair", style: "margin-top:6px;" },
              h("div", { class: "cmd-box fail" },
                h("div", { class: "cmd-head" }, h("span", {}, bilingual("✗ 失败尝试", "✗ Failed attempt"))),
                h("pre", { class: "cmd-code" }, `$ ${pair.failedCommand}`),
                pair.failedOutput ? h("pre", { class: "cmd-out" }, pair.failedOutput) : null,
              ),
              h("div", { class: "cmd-box pass" },
                h("div", { class: "cmd-head" }, h("span", {}, bilingual("✓ 后来成功", "✓ Succeeded later"))),
                h("pre", { class: "cmd-code" }, `$ ${pair.succeededCommand}`),
                pair.succeededOutput ? h("pre", { class: "cmd-out" }, pair.succeededOutput) : null,
              ),
            )),
          ) : null,
          summary.did?.length ? h("div", { class: "src-card" },
            h("div", { class: "src-label" }, t("做了什么")),
            h("ul", { style: "margin:0;padding-left:16px;" }, ...summary.did.map((line) => h("li", {}, line))),
          ) : null,
          summary.problems?.length ? h("div", { class: "src-card" },
            h("div", { class: "src-label" }, t("遇到的问题")),
            h("ul", { style: "margin:0;padding-left:16px;" }, ...summary.problems.map((line) => h("li", {}, line))),
          ) : null,
          transcriptDetails,
        ];
      }

      return h("aside", { class: "review-right", "aria-label": t("来源会话") },
        h("div", { class: "sources-head" },
          h("h3", {}, `${t("来源会话")}${sources.length ? ` (${countLabel})` : ""}`),
          h("button", { type: "button", class: "small ghost", onclick: () => toggleSources("src-toggle") }, bilingual("收起 →", "Hide →")),
        ),
        switcher,
        h("div", { class: "sources-scroll" }, ...content),
      );
    }

    function render(focusKey?: string): void {
      if (sequence !== detailSequence) return;
      const prevEditorScroll = detailEl.querySelector<HTMLElement>(".review-editor-scroll")?.scrollTop ?? 0;
      const prevSourcesScroll = detailEl.querySelector<HTMLElement>(".sources-scroll")?.scrollTop ?? 0;
      const prevBodyScroll = body.scrollTop;

      for (const field of Object.values(fields)) field.disabled = busy;
      body.hidden = showingPreview;
      body.setAttribute("aria-label", t("正文（Markdown）"));
      const srcOpen = isSourcesOpen();
      const remoteSkillHost = item.kind === "skill" && item.proposedBy?.startsWith("remote:")
        ? item.proposedBy.slice("remote:".length)
        : undefined;

      activePendingShortcuts = {
        approve: () => {
          if (sequence !== detailSequence || busy || dialogView || remoteSkillHost) return;
          void guarded(() => review("approve"));
        },
        toggleSources: () => toggleSources("src-toggle"),
        closeOverlay: () => {
          if (isNarrowViewport() && isSourcesOpen()) {
            sourcePanelOpenById.set(id, false);
            render("src-toggle");
            return true;
          }
          return false;
        },
      };

      const totalSources = Math.max(item.sources?.length ?? 0, sources.length);
      const countText = totalSources > sources.length ? `${sources.length}/${totalSources}` : String(sources.length);
      const sourceToggleLabel = sources.length > 0
        ? (srcOpen
          ? bilingual(`收起来源会话 (${countText})`, `Hide sources (${countText})`)
          : bilingual(`查看来源会话 (${countText})`, `Show sources (${countText})`))
        : bilingual("无来源会话", "No source sessions");

      const updateLabel = item.targetId
        ? bilingual(`更新 ${item.targetId}`, `Update ${item.targetId}`)
        : bilingual("更新已有条目", "Update existing entry");

      const topbar = h("div", { class: "review-topbar" },
        h("div", { class: "review-topbar-meta" },
          h("span", { class: `pill-badge ${item.kind === "skill" ? "skill" : "exp"}` }, t(KIND_LABEL[item.kind])),
          h("span", {}, item.action === "update" ? updateLabel : t("新条目")),
          item.project ? h("span", {}, `· ${item.project}`) : null,
          h("span", {}, `· ${bilingual("来自", "From")} ${item.proposedBy ?? item.origin}`),
        ),
        h("div", { class: "review-topbar-actions" },
          h("button", {
            type: "button",
            class: `small${srcOpen && sources.length > 0 ? " active-toggle" : ""}`,
            disabled: sources.length === 0,
            "aria-expanded": String(srcOpen && sources.length > 0),
            "data-focus-key": "src-toggle",
            onclick: () => toggleSources("src-toggle"),
          }, sourceToggleLabel),
        ),
      );

      const remoteWarnAttrs: Record<string, string> = { class: "remote-skill-warn" };
      if (remoteSkillHost && !announcedRemoteWarn) {
        remoteWarnAttrs.role = "alert";
        announcedRemoteWarn = true;
      }

      const targetDetails = target
        ? h("details", { open: targetDetailsOpen },
          h("summary", {}, bilingual(`现有条目：${target.title}`, `Existing entry: ${target.title}`)),
          markdownView(target.body)) as HTMLDetailsElement
        : null;
      if (targetDetails) targetDetails.addEventListener("toggle", () => { targetDetailsOpen = targetDetails.open; });

      const saveBtn = actionButton(t("保存修改"), () => review("update"), busy);
      saveBtn.dataset.focusKey = "save-btn";
      const modKey = isMacPlatform() ? "⌘" : "Ctrl";

      const left = h("div", { class: "review-left" },
        h("div", { class: "review-editor-scroll" },
          remoteSkillHost
            ? h("div", remoteWarnAttrs,
              h("strong", {}, bilingual(`来自远程主机「${remoteSkillHost}」的 Skill 草稿：`, `Skill draft from remote host "${remoteSkillHost}": `)),
              bilingual(
                "批准后可能会被分发到其他主机的 Agent，请仔细核对正文指令，防范提示注入或未授权命令。",
                "Once approved, this skill can be distributed to Agents on other hosts. Inspect the body carefully for prompt injection or unintended commands.",
              ),
            )
            : null,
          totalSources > 1
            ? h("div", { class: "merged-banner" },
              bilingual(`已自动合并 ${totalSources} 个相似来源会话，避免生成重复待审核条目。`, `Merged ${totalSources} similar source sessions into this draft.`),
            )
            : null,
          h("label", { class: "field" }, t("标题"), title),
          item.kind === "skill" ? h("label", { class: "field" }, t("名字"), name) : null,
          h("div", { class: "meta-grid" },
            h("div", { class: "field" }, h("span", {}, t("标签")), renderChipBox(currentTags, tagInput, t("标签"), t("标签，用顿号或逗号分开"), "tag-input")),
            h("div", { class: "field" }, h("span", {}, bilingual("关键词", "Keywords")), renderChipBox(currentKeywords, keywordInput, bilingual("关键词", "Keywords"), bilingual("关键词，用逗号分开", "Keywords, separated by commas"), "kw-input")),
          ),
          h("div", { class: "editor-card" },
            h("div", { class: "editor-head" },
              h("span", {}, t("正文（Markdown）")),
              h("div", { class: "seg-tabs" },
                h("button", {
                  type: "button", class: `seg-tab${!showingPreview ? " active" : ""}`,
                  "aria-pressed": String(!showingPreview), "data-focus-key": "seg-edit",
                  onclick: () => { showingPreview = false; render("seg-edit"); },
                }, t("编辑")),
                h("button", {
                  type: "button", class: `seg-tab${showingPreview ? " active" : ""}`,
                  "aria-pressed": String(showingPreview), "data-focus-key": "seg-preview",
                  onclick: () => { showingPreview = true; render("seg-preview"); },
                }, t("预览")),
              ),
            ),
            body,
            showingPreview ? h("div", { class: "preview" }, markdownView(body.value)) : null,
          ),
          item.bodyTruncated ? h("p", { class: "muted" }, bilingual("正文过长，只能预览开头。通过时保留完整正文。", "Only the beginning is shown. Approval preserves the full body.")) : null,
          targetDetails,
        ),
        h("div", { class: "review-footer" },
          h("div", { class: "actions" },
            actionButton(t("通过"), () => review("approve"), busy, "primary"),
            saveBtn,
            actionButton(t("拒绝"), () => review("reject"), busy, "danger"),
          ),
          h("div", { class: "review-shortcuts" },
            !remoteSkillHost ? h("span", {}, h("kbd", {}, modKey), h("kbd", {}, "↵"), ` ${t("通过")}`) : null,
            sources.length > 0 ? h("span", {}, h("kbd", {}, "["), ` ${bilingual("切换来源", "Toggle sources")}`) : null,
          ),
        ),
      );

      const scrim = h("div", {
        class: "sources-scrim",
        onclick: () => {
          sourcePanelOpenById.set(id, false);
          render("src-toggle");
        },
      });

      detailEl.classList.add("review-host");
      detailEl.replaceChildren(
        h("div", { class: "review-shell" },
          topbar,
          h("div", { class: `review${srcOpen ? "" : " sources-collapsed"}` }, left, scrim, renderSourcePanel()),
        ),
      );

      const nextEditorScroll = detailEl.querySelector<HTMLElement>(".review-editor-scroll");
      const nextSourcesScroll = detailEl.querySelector<HTMLElement>(".sources-scroll");
      if (nextEditorScroll) nextEditorScroll.scrollTop = prevEditorScroll;
      if (nextSourcesScroll) nextSourcesScroll.scrollTop = prevSourcesScroll;
      body.scrollTop = prevBodyScroll;

      if (focusKey === "tag-input") tagInput.focus();
      else if (focusKey === "kw-input") keywordInput.focus();
      else if (focusKey) detailEl.querySelector<HTMLElement>(`[data-focus-key="${focusKey}"]`)?.focus();
    }
    return render;
  });
}

// ---------- documents ----------

let documentOffset = 0;
const DOCUMENT_LIST_LIMIT = 200;
async function showDocuments(): Promise<void> {
  return renderList<{
    documents: { id: string; name: string; sessionId?: string | null; sessionTitle?: string | null; at: number; hostId?: string | null }[];
    total?: number;
  }>("documents.list", { limit: DOCUMENT_LIST_LIMIT, offset: documentOffset }, ({ documents, total }) => {
    const rows = documents.map((doc) => listRow(`document:${doc.id}`, doc.name,
      [dateTime(doc.at), doc.hostId, doc.sessionTitle || (!doc.sessionId ? bilingual("独立保存", "Saved independently") : doc.sessionId)].filter(Boolean).join(" · "),
      () => void openDocument(doc.id)));
    const changePage = async (delta: number) => { documentOffset = Math.max(0, documentOffset + delta); await showDocuments(); };
    listEl.replaceChildren(
      ...rows,
      !rows.length ? h("p", { class: "muted" }, bilingual("没有已保存的文档。", "No saved documents.")) : "",
      documentOffset || documentOffset + documents.length < (total ?? 0) ? h("div", { class: "filters" },
        actionButton(bilingual("上一页", "Previous"), () => changePage(-DOCUMENT_LIST_LIMIT), !documentOffset, "small"),
        actionButton(bilingual("下一页", "Next"), () => changePage(DOCUMENT_LIST_LIMIT), documentOffset + documents.length >= (total ?? 0), "small")) : "",
    );
  });
}

function openDocument(id: string): Promise<void> {
  return openDetail(async (sequence) => {
    type Page = { document: { name: string; sessionId?: string; content: string }; nextOffsetBytes?: number | null };
    const first = await request<Page>("document.get", { id });
    const { name, sessionId } = first.document;
    let content = first.document.content;
    let next = first.nextOffsetBytes;
    let loading = false;
    const isMarkdown = /\.(md|markdown|mdx)$/i.test(name);
    function render(): void {
      const load = actionButton(bilingual("加载下一段", "Load next part"), async () => {
        if (loading) return;
        loading = true;
        load.disabled = true;
        try {
          const page = await request<Page>("document.get", { id, offsetBytes: next });
          if (sequence !== detailSequence) return;
          content += page.document.content;
          next = page.nextOffsetBytes;
        } finally {
          loading = false;
          if (sequence === detailSequence) render();
        }
      }, loading);
      showDetail(
        h("h2", {}, name),
        h("div", { class: "meta" }, sessionId ? t("来自会话 ") : bilingual("独立保存", "Saved independently"),
          sessionId ? actionButton(sessionId, () => openSession(sessionId), false, "link") : null),
        isMarkdown ? markdownView(content) : h("pre", { class: "record-text" }, content),
        next != null ? load : null,
        h("div", { class: "actions" }, h("button", {
          type: "button", class: "small danger",
          onclick: () => confirmAction(
            () => bilingual("删除文档", "Delete document"),
            () => bilingual(`删除 ${name}？`, `Delete ${name}?`),
            async () => {
              await request("document.delete", { id });
              if (sequence === detailSequence) resetDetail();
              if (tab === "documents") void showDocuments();
              await refreshDashboard();
            }),
        }, bilingual("删除文档", "Delete document"))),
      );
    }
    return render;
  });
}

// ---------- search and panel events ----------

async function showSearch(): Promise<void> {
  return renderList<{
    knowledge: { id: string; kind: string; title: string; snippet: string; isPending?: boolean; pendingId?: string; pendingAction?: "create" | "update"; targetId?: string }[];
    raw: { sessionId: string; recordIndex?: number; ts: number; snippet: string }[];
  }>("search", { query: query.trim() }, ({ knowledge, raw }) => {
    const rows: Node[] = [h("div", { class: "group" }, bilingual(`知识层（${knowledge.length}）`, `Knowledge (${knowledge.length})`))];
    for (const hit of knowledge) {
      const pendingId = hit.isPending ? hit.pendingId : undefined;
      rows.push(listRow(
        pendingId ? `pending:${pendingId}` : `entry:${hit.id}`, hit.title, hit.snippet,
        () => void (pendingId ? openPending(pendingId) : openEntry(hit.id)),
        pendingId ? hit.pendingAction === "update"
          ? bilingual(`待审核草稿 · 更新 ${hit.targetId ?? ""}`, `Pending draft · Update ${hit.targetId ?? ""}`)
          : bilingual("待审核草稿", "Pending draft") : t(KIND_LABEL[hit.kind]),
      ));
    }
    rows.push(h("div", { class: "group" }, bilingual(`原始层（${raw.length}）`, `Raw data (${raw.length})`)));
    for (const hit of raw) rows.push(listRow(`session:${hit.sessionId}:${hit.recordIndex ?? ""}`, hit.snippet.slice(0, 120),
      `${dateTime(hit.ts)} · ${hit.sessionId}`, () => void openSession(hit.sessionId, hit.recordIndex), t("会话")));
    listEl.replaceChildren(...rows);
  });
}

detailEl.addEventListener("click", (event) => {
  const target = (event.target as HTMLElement | null)?.closest?.("a.md-link") as HTMLElement | null;
  if (!target) return;
  event.preventDefault();
  const url = target.dataset.href;
  if (url && /^(https?:|mailto:)/i.test(url)) void bridge.shell?.openExternal?.(url);
});

let searchTimer: ReturnType<typeof setTimeout> | undefined;
searchEl.addEventListener("input", () => {
  clearTimeout(searchTimer);
  query = searchEl.value;
  if (!query.trim()) {
    if (tab === "search") openTab(lastTab);
    return;
  }
  ++listSequence;
  searchTimer = setTimeout(() => openTab("search"), 300);
});

function chrome(): void {
  document.documentElement.lang = language;
  document.title = bilingual("知识库", "Knowledge base");
  tabsEl.setAttribute("aria-label", bilingual("知识库", "Knowledge base"));
  searchEl.placeholder = bilingual("搜索知识、会话…", "Search knowledge and sessions…");
  searchEl.setAttribute("aria-label", bilingual("搜索", "Search"));
  listEl.setAttribute("aria-label", bilingual("列表", "List"));
  detailEl.setAttribute("aria-label", bilingual("内容", "Content"));
}

function changeLanguage(next: Language): void {
  if (next === language) return;
  const focused = document.activeElement;
  language = next;
  chrome();
  setStatus("");
  renderTabs();
  showLoading(listEl);
  void refreshList();
  if (detailView) detailView();
  else if (detailSelected) showLoading(detailEl);
  else renderDashboard();
  if (focused instanceof HTMLElement && detailEl.contains(focused)) focused.focus({ preventScroll: true });
  dialogView?.();
}

void guarded(async () => {
  const shellLang = await bridge.shell?.getLanguage?.();
  language = shellLang === "en" ? "en" : "zh-CN";
  bridge.shell?.onLanguageChanged?.(changeLanguage);
  bridge.plugin?.on?.("job.state", (payload) => receiveJob(payload as JobState));
  bridge.plugin?.on?.("status.changed", () => {
    void refreshDashboard();
    if (tab === "pending") void showPending();
  });
  window.addEventListener("keydown", (event) => {
    if (!tabsEl.isConnected || dialogView || !activePendingShortcuts || isImeEvent(event)) return;
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      if (event.repeat) return;
      event.preventDefault();
      activePendingShortcuts.approve();
    } else if (event.key === "Escape") {
      if (activePendingShortcuts.closeOverlay()) event.preventDefault();
    } else if (event.key === "[" && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const tag = (document.activeElement as HTMLElement | null)?.tagName;
      if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") {
        event.preventDefault();
        activePendingShortcuts.toggleSources();
      }
    }
  });
  window.addEventListener("focus", () => {
    if (!tabsEl.isConnected) return;
    void refreshDashboard();
    void refreshJobs();
  });
  chrome();
  openTab("knowledge");
  await Promise.all([refreshDashboard(), refreshJobs(true)]);
});
