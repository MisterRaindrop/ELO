// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostSnapshot, StartSessionResult } from "../../../shared/contracts";
import { sessionSearchChannels, type SessionSearchHit, type SessionSearchResult, type SessionSearchSource } from "../../../shared/session-search";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { SessionSearchPage, type SessionSearchPageProps } from "./SessionSearchPage";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const hit = (source: string, sessionId: string, title: string, extra: Partial<SessionSearchHit> = {}): SessionSearchHit => ({
  source, agent: "claude", sessionId, title, cwd: "/srv/app", messageCount: 4, path: "/p", score: 1, updatedAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
  role: "user", snippet: [{ text: "帮我修复" }, { text: "登录", mark: true }, { text: "超时" }], ...extra,
});
const source = (key: string, extra: Partial<SessionSearchSource> = {}): SessionSearchSource => ({
  key, label: key === "local" ? "" : key.slice(5), local: key === "local", enabled: true, reachable: true, indexing: false,
  ...(key === "local" ? {} : { hostId: key.slice(5) }), ...extra,
});
const hosts: HostSnapshot[] = [
  {
    host: { id: "mac", displayName: "Mac", address: "127.0.0.1", sshPort: 22, username: "me", authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "" },
    runtimeState: "online",
    sessions: [{ id: "s-running", provider: "moshi", hostId: "mac", remoteSessionId: "r", runtimeState: "idle", agentType: "claude" }],
  },
  { host: { id: "dev", displayName: "dev", address: "dev.example", sshPort: 22, username: "me", authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "" }, runtimeState: "online", sessions: [] },
];

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function setup(options: {
  sources?: SessionSearchSource[];
  results?: Record<string, SessionSearchResult | Promise<SessionSearchResult>>;
  chats?: StructuredChatSummary[];
  locate?: Record<string, unknown>;
  /** Answers a call first; undefined leaves it to the defaults below. */
  answer?: (channel: string, input: Record<string, unknown>) => unknown;
} = {}) {
  let sources = options.sources ?? [source("local"), source("host:dev"), source("host:gpu", { enabled: false, reachable: false, problem: { code: "offline", at: 0 } })];
  const invoke = vi.fn(async (channel: string, payload?: unknown): Promise<unknown> => {
    const input = (payload ?? {}) as Record<string, unknown>;
    const own = options.answer?.(channel, input);
    if (own !== undefined) return own;
    if (channel === sessionSearchChannels.sources) return sources;
    if (channel === sessionSearchChannels.setEnabled) {
      sources = sources.map((entry) => entry.key === input.source ? { ...entry, enabled: input.enabled as boolean } : entry);
      return sources;
    }
    if (channel === sessionSearchChannels.query) return options.results?.[input.source as string] ?? { source: input.source, outcome: "searched", hits: [] };
    if (channel === sessionSearchChannels.locate) return options.locate?.[input.sessionId as string] ?? {};
    if (channel === sessionSearchChannels.transcript) return { events: [{ id: "e1", kind: "user", text: "帮我修复登录超时" }, { id: "e2", kind: "assistant", text: "已经改好了。" }] };
    throw new Error(`unexpected ${channel}`);
  });
  const props: SessionSearchPageProps = {
    language: "zh-CN", visible: true, hosts, chats: options.chats ?? [], localUser: "me", invoke: invoke as never,
    onStartSession: vi.fn(async (): Promise<StartSessionResult> => ({
      tasks: [], stages: [], language: "zh-CN", startedSessionId: "s-new", launch: "sent",
      hosts: [{ ...hosts[0]!, sessions: [...hosts[0]!.sessions, { id: "s-new", provider: "moshi", hostId: "mac", remoteSessionId: "n", runtimeState: "ready" }] }],
    })),
    onOpenSession: vi.fn(), onOpenChat: vi.fn(), onContinued: vi.fn(), onOpenSettings: vi.fn(),
  };
  render(<SessionSearchPage {...props} />);
  const queries = () => invoke.mock.calls.filter(([channel]) => channel === sessionSearchChannels.query).map(([, payload]) => payload as Record<string, unknown>);
  return { invoke, props, queries };
}

const computers = () => within(screen.getByRole("list", { name: "电脑" })).getAllByRole("status").map((item) => item.textContent);
const rows = () => [...document.querySelectorAll(".session-search-row__title")].map((element) => element.textContent);

describe("对话搜索", () => {
  it("asks each enabled computer and shows each one's results as it answers, the slow one holding none up", async () => {
    const slow = deferred<SessionSearchResult>();
    const { queries, props } = setup({
      results: { local: { source: "local", outcome: "searched", hits: [hit("local", A, "修复登录超时"), hit("local", C, "登录页样式")] }, "host:dev": slow.promise },
    });
    const field = screen.getByRole("searchbox", { name: "搜索对话" });
    await waitFor(() => expect(field).toHaveFocus());
    // An empty query lists the most recent conversations.
    await waitFor(() => expect(queries().map((query) => [query.source, query.query])).toEqual([["local", ""], ["host:dev", ""]]));
    fireEvent.change(field, { target: { value: "登录" } });
    await waitFor(() => expect(queries().filter((query) => query.query === "登录").map((query) => query.source)).toEqual(["local", "host:dev"]));
    expect(queries().at(-1)).toEqual({ source: "host:dev", query: "登录", sort: "relevance" });
    await waitFor(() => expect(rows()).toEqual(["修复登录超时", "登录页样式"]));
    expect(computers()).toEqual(["这台 Mac2 条", "dev正在搜索…"]);
    slow.resolve({ source: "host:dev", outcome: "searched", hits: [hit("host:dev", B, "dev 上的登录问题")], status: { built: true, due: 12 } });
    // Turns by computer: their relevance cannot be compared.
    await waitFor(() => expect(rows()).toEqual(["修复登录超时", "dev 上的登录问题", "登录页样式"]));
    expect(computers()).toEqual(["这台 Mac2 条", "dev1 条"]);
    const first = screen.getAllByRole("button", { name: /修复登录超时/u })[0]!;
    expect(within(first).getByText("登录", { selector: "mark" })).toBeInTheDocument();
    expect(first).toHaveTextContent("你：帮我修复登录超时");
    expect(first).toHaveTextContent("这台 Mac · app · 2小时前 · 4 条消息");
    // The computer with search off is named, with the way to turn it on.
    expect(screen.getByText(/未开启：gpu/u)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "在设置里管理" }));
    expect(props.onOpenSettings).toHaveBeenCalled();
  });

  it("shows only the latest query's results: a row from the one before is gone, even one that came twice", async () => {
    const answers: Record<string, SessionSearchHit[]> = {
      "": [],
      索引: [hit("local", B, "external apps page"), hit("local", A, "数据湖 索引"), hit("local", B, "external apps page")],
      数据湖: [hit("local", A, "数据湖 索引"), hit("local", C, "数据湖 分区")],
      "worktree cleanup": [hit("local", C, "数据湖 分区")],
    };
    setup({
      sources: [source("local")],
      answer: (channel, input) => channel === sessionSearchChannels.query ? { source: "local", outcome: "searched", hits: answers[input.query as string] ?? [] } : undefined,
    });
    const field = screen.getByRole("searchbox", { name: "搜索对话" });
    for (const [query, expected] of [
      ["数据湖", ["数据湖 索引", "数据湖 分区"]], ["索引", ["external apps page", "数据湖 索引"]], ["worktree cleanup", ["数据湖 分区"]],
      ["数据湖", ["数据湖 索引", "数据湖 分区"]], ["索引", ["external apps page", "数据湖 索引"]], ["数据湖", ["数据湖 索引", "数据湖 分区"]],
    ] as const) {
      fireEvent.change(field, { target: { value: query } });
      await waitFor(() => expect(rows(), query).toEqual(expected));
      expect(document.querySelectorAll(".session-search__results > li")).toHaveLength(expected.length);
      expect(computers()).toEqual([`这台 Mac${expected.length} 条`]);
    }
  });

  it("asks again when an index finishes catching up, and says it is still indexing only while it is", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let catching = true;
      const { queries } = setup({
        answer: (channel, input) => {
          if (channel === sessionSearchChannels.sources) {
            return [source("local", { indexing: catching, status: { built: true, sessions: catching ? 7 : 136, due: catching ? 40 : 0 } })];
          }
          if (channel === sessionSearchChannels.query) {
            const hits = catching ? [hit("local", A, "早到的一条")] : [hit("local", A, "早到的一条"), hit("local", C, "后来才建好索引的一条")];
            return { source: input.source, outcome: "searched", hits, status: { built: true, due: catching ? 40 : 0 } };
          }
          return undefined;
        },
      });
      fireEvent.change(screen.getByRole("searchbox", { name: "搜索对话" }), { target: { value: "一条" } });
      await waitFor(() => expect(queries().at(-1)?.query).toBe("一条"));
      await waitFor(() => expect(computers()).toEqual(["这台 Mac1 条 · 还在建立索引"]));
      const asked = queries().length;
      // The polls go on while it indexes, without searching again.
      await vi.advanceTimersByTimeAsync(7_000);
      expect(queries()).toHaveLength(asked);
      catching = false;
      await vi.advanceTimersByTimeAsync(3_500);
      await waitFor(() => expect(computers()).toEqual(["这台 Mac2 条"]));
      expect(rows()).toEqual(["早到的一条", "后来才建好索引的一条"]);
      expect(queries()).toHaveLength(asked + 1);
      // Settled: later polls change nothing and ask nothing.
      await vi.advanceTimersByTimeAsync(45_000);
      expect(queries()).toHaveLength(asked + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks again when a background pass changed an index, but not for a computer it is not searching", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let localChanged = 0;
      let devChanged = 0;
      const { queries } = setup({
        sources: [source("local"), source("host:dev")],
        answer: (channel) => channel === sessionSearchChannels.sources
          ? [source("local", { changedAt: localChanged || undefined }), source("host:dev", { changedAt: devChanged || undefined })]
          : undefined,
      });
      await screen.findByRole("option", { name: "这台 Mac" });
      fireEvent.change(screen.getByRole("combobox", { name: "电脑" }), { target: { value: "local" } });
      await waitFor(() => expect(queries().at(-1)).toMatchObject({ source: "local" }));
      const asked = queries().length;
      devChanged = 1;
      await vi.advanceTimersByTimeAsync(21_000);
      expect(queries()).toHaveLength(asked);
      localChanged = 2;
      await vi.advanceTimersByTimeAsync(21_000);
      await waitFor(() => expect(queries()).toHaveLength(asked + 1));
      expect(queries().at(-1)).toMatchObject({ source: "local" });
      await vi.advanceTimersByTimeAsync(42_000);
      expect(queries()).toHaveLength(asked + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("filters by Agent and computer, and sorts by newest", async () => {
    const { queries } = setup();
    await waitFor(() => expect(queries()).toHaveLength(2));
    expect(screen.getByRole("radio", { name: "Claude Code" })).toHaveAttribute("title", "Claude Code");
    fireEvent.click(screen.getByRole("radio", { name: "Codex" }));
    await waitFor(() => expect(queries().at(-1)).toMatchObject({ agents: ["codex"] }));
    fireEvent.change(screen.getByRole("combobox", { name: "电脑" }), { target: { value: "host:dev" } });
    fireEvent.change(screen.getByRole("combobox", { name: "排序" }), { target: { value: "newest" } });
    await waitFor(() => expect(queries().at(-1)).toEqual({ source: "host:dev", query: "", agents: ["codex"], sort: "newest" }));
    expect(queries().at(-2)?.source).toBe("host:dev");
  });

  it("opens a conversation where it runs: a structured chat's tab, a Moshi terminal session, or else read-only here", async () => {
    const chat: StructuredChatSummary = { id: "chat-1", hostId: "dev", cwd: "/srv/app", agent: "claude", agentSessionId: B, title: "chat", createdAt: "", status: "idle" };
    const { props, invoke } = setup({
      chats: [chat],
      results: {
        local: { source: "local", outcome: "searched", hits: [hit("local", A, "正在运行的那段"), hit("local", C, "已经结束的那段")] },
        "host:dev": { source: "host:dev", outcome: "searched", hits: [hit("host:dev", B, "结构化聊天")] },
      },
      locate: { [A]: { hostId: "mac", sessionId: "s-running" } },
    });
    await waitFor(() => expect(rows()).toHaveLength(3));
    fireEvent.click(screen.getByRole("button", { name: /结构化聊天/u }));
    expect(props.onOpenChat).toHaveBeenCalledWith(chat);
    fireEvent.click(screen.getByRole("button", { name: /正在运行的那段/u }));
    await waitFor(() => expect(props.onOpenSession).toHaveBeenCalledWith(hosts[0]!.sessions[0]));
    expect(invoke).toHaveBeenCalledWith(sessionSearchChannels.locate, { source: "local", agent: "claude", sessionId: A, cwd: "/srv/app" });

    fireEvent.click(screen.getByRole("button", { name: /已经结束的那段/u }));
    const preview = screen.getByRole("region", { name: "已经结束的那段" });
    expect(await within(preview).findByText("已经改好了。")).toBeInTheDocument();
    expect(within(preview).getByRole("textbox")).toBeDisabled();
    expect(props.onOpenSession).toHaveBeenCalledTimes(1);
    fireEvent.click(within(preview).getByRole("button", { name: "在终端里继续" }));
    await waitFor(() => expect(props.onContinued).toHaveBeenCalledWith(expect.objectContaining({ id: "s-new" })));
    expect(props.onStartSession).toHaveBeenCalledWith({ hostId: "mac", directory: "/srv/app", agent: "shell", prompt: `claude --resume ${C}` });
  });

  it("opens the original words with context and navigates occurrences even for running chats, terminals and archived files", async () => {
    const original = "1:1111111111111111";
    const later = "3:3333333333333333";
    const native: StructuredChatSummary = { id: "native", hostId: "dev", cwd: "/srv/app", agent: "claude", agentSessionId: B, title: "当前聊天", status: "working", createdAt: "" };
    const local = hit("local", A, "运行中的终端", { anchor: original });
    const archive = hit("local", C, "归档的处理记录", { agent: "codex", path: "/home/u/.codex/archived_sessions/archive.jsonl", anchor: original });
    const chat = hit("host:dev", B, "原生聊天中的记录", { anchor: original });
    const messages = (texts: string[]) => texts.map((text) => ({ text, role: "user" }));
    const { props, invoke } = setup({ chats: [native], locate: { [A]: { hostId: "mac", sessionId: "s-running" } }, answer: (channel, input) => {
      if (channel === sessionSearchChannels.query) return { source: input.source, outcome: "searched", hits: input.query ? (input.source === "local" ? [local, archive] : [chat]) : [] };
      if (channel === sessionSearchChannels.context) return input.anchor === later
        ? { messages: messages(["分隔的原文", "新的超时", "结束"]), focus: 1, terms: ["超时"], previous: original }
        : { messages: messages(["出错前", "首次超时，再次超时", "分隔的原文"]), focus: 1, terms: ["超时"], next: later };
    } });
    fireEvent.change(await screen.findByRole("searchbox"), { target: { value: "超时" } });
    const choose = (title: string) => fireEvent.click(screen.getByRole("button", { name: new RegExp(title, "u") }));
    await screen.findByText("运行中的终端");
    choose("运行中的终端");
    const region = within(screen.getByRole("region", { name: local.title }));
    await region.findByText("出错前");
    const currentMark = () => document.querySelector<HTMLModElement>('.session-search-match mark[aria-current="location"]');
    expect(currentMark()?.previousSibling?.textContent).toBe("首次");
    expect(region.getByText("分隔的原文")).toBeInTheDocument();
    const next = () => fireEvent.click(region.getByRole("button", { name: "下一个匹配" }));
    next();
    expect(currentMark()?.previousSibling?.textContent).toBe("，再次");
    next();
    await region.findByText("结束");
    expect(currentMark()?.previousSibling?.textContent).toBe("新的");
    fireEvent.click(region.getByRole("button", { name: "上一个匹配" }));
    await region.findByText("出错前");
    expect(currentMark()?.previousSibling?.textContent).toBe("，再次");
    choose("运行中的终端");
    await waitFor(() => expect(currentMark()?.previousSibling?.textContent).toBe("首次"));
    expect(props.onOpenSession).not.toHaveBeenCalled();
    fireEvent.click(await region.findByRole("button", { name: "打开终端会话" }));
    expect(props.onOpenSession).toHaveBeenCalledWith(hosts[0]!.sessions[0]);
    choose("原生聊天中的记录");
    const nativeView = within(screen.getByRole("region", { name: chat.title }));
    await nativeView.findByText("出错前");
    expect(props.onOpenChat).not.toHaveBeenCalled();
    fireEvent.click(nativeView.getByRole("button", { name: "打开聊天" }));
    expect(props.onOpenChat).toHaveBeenCalledWith(native);
    choose("归档的处理记录");
    const archivedView = within(screen.getByRole("region", { name: archive.title }));
    await archivedView.findByText("出错前");
    expect(invoke).toHaveBeenCalledWith(sessionSearchChannels.context, { source: "local", agent: "codex", sessionId: C, path: archive.path, query: "超时", anchor: original });
    expect(invoke.mock.calls.some(([channel]) => channel === sessionSearchChannels.transcript)).toBe(false);
    fireEvent.click(archivedView.getByRole("button", { name: "完整记录" }));
    expect(await archivedView.findByText("已经改好了。")).toBeInTheDocument();
    fireEvent.click(archivedView.getByRole("button", { name: "返回匹配" }));
    await archivedView.findByText("出错前");
  });

  it("keeps the last clicked match when a previous result arrives late and lets the user refresh a rewritten record", async () => {
    const waiting = deferred<unknown>();
    const anchor = "2:0123456789abcdef";
    const one = hit("local", A, "旧命中", { anchor });
    const two = hit("local", C, "另一条命中", { anchor });
    let changed = false;
    const { invoke, props } = setup({ sources: [source("local")], answer: (channel, input) => {
      if (channel === sessionSearchChannels.query) return { source: "local", outcome: "searched", hits: input.query ? [one, two] : [] };
      if (channel === sessionSearchChannels.context) return input.sessionId === A ? waiting.promise : changed ? null : { messages: [{ role: "assistant", text: "找到本句" }], focus: 0, terms: ["本句"] };
    } });
    fireEvent.change(await screen.findByRole("searchbox"), { target: { value: "本句" } });
    fireEvent.click(await screen.findByRole("button", { name: /旧命中/u }));
    fireEvent.click(screen.getByRole("button", { name: /另一条命中/u }));
    await waitFor(() => expect(document.querySelector('mark[aria-current="location"]')?.textContent).toBe("本句"));
    await act(async () => { waiting.resolve({ messages: [{ role: "user", text: "过期的结果" }], focus: 0, terms: ["过期"] }); });
    expect(screen.queryByText("过期的结果")).toBeNull();
    changed = true;
    fireEvent.click(screen.getByRole("button", { name: /另一条命中/u }));
    const refresh = await screen.findByRole("button", { name: "重新搜索" });
    expect(document.querySelector('mark[aria-current="location"]')).toBeNull();
    const queries = () => invoke.mock.calls.filter(([channel]) => channel === sessionSearchChannels.query).length;
    const before = queries();
    fireEvent.click(refresh);
    await waitFor(() => expect(queries()).toBeGreaterThan(before));
    expect(props.onOpenSession).not.toHaveBeenCalled();
  });

  it("does not open a previous query's row with a click or Enter during debounce or a slow host reply", async () => {
    const next = deferred<SessionSearchResult>();
    const chat: StructuredChatSummary = { id: "chat-old", hostId: "mac", cwd: "/srv/app", agent: "claude", agentSessionId: A, title: "之前的聊天", status: "idle", createdAt: "" };
    const { props, invoke } = setup({ sources: [source("local")], chats: [chat], answer: (channel, input) => {
      if (channel === sessionSearchChannels.query) return input.query ? next.promise
        : { source: "local", outcome: "searched", hits: [hit("local", A, "之前的聊天", { role: undefined, snippet: undefined })] };
    } });
    const old = await screen.findByRole("button", { name: /之前的聊天/u });
    const field = screen.getByRole("searchbox");
    fireEvent.change(field, { target: { value: "超时" } });
    expect(old).toBeDisabled();
    fireEvent.click(old);
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(sessionSearchChannels.query, expect.objectContaining({ query: "超时" })));
    expect(old).toBeDisabled();
    fireEvent.keyDown(field, { key: "Enter" });
    expect(props.onOpenChat).not.toHaveBeenCalled();
    expect(props.onOpenSession).not.toHaveBeenCalled();
    await act(async () => next.resolve({ source: "local", outcome: "searched", hits: [hit("local", C, "新的命中")] }));
    expect(await screen.findByRole("button", { name: /新的命中/u })).toBeEnabled();
  });

  it("moves through the results with arrows, Home/End, updates aria-activedescendant and scrolls highlighted rows into view", async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    const { props } = setup({
      results: {
        local: {
          source: "local",
          outcome: "searched",
          hits: [hit("local", A, "第一段"), hit("local", B, "第二段"), hit("local", C, "第三段")],
        },
      },
    });
    await waitFor(() => expect(rows()).toHaveLength(3));
    const field = screen.getByRole("searchbox", { name: "搜索对话" });
    const rowButtons = [...document.querySelectorAll<HTMLButtonElement>(".session-search-row")];
    expect(field).toHaveAttribute("aria-activedescendant", rowButtons[0]!.id);

    scrollIntoView.mockClear();
    fireEvent.keyDown(field, { key: "End" });
    expect(field).toHaveAttribute("aria-activedescendant", rowButtons[2]!.id);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });

    scrollIntoView.mockClear();
    fireEvent.keyDown(field, { key: "Home" });
    expect(field).toHaveAttribute("aria-activedescendant", rowButtons[0]!.id);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });

    fireEvent.keyDown(field, { key: "ArrowDown" });
    expect(field).toHaveAttribute("aria-activedescendant", rowButtons[1]!.id);
    fireEvent.keyDown(field, { key: "Enter" });
    expect(await screen.findByRole("region", { name: "第二段" })).toBeInTheDocument();
    fireEvent.change(field, { target: { value: "x" } });
    fireEvent.keyDown(field, { key: "Escape" });
    expect(field).toHaveValue("");
    expect(props.onOpenSession).not.toHaveBeenCalled();
  });

  it("says why a computer gave nothing, and offers to turn search on when it is off everywhere", async () => {
    const { invoke, queries } = setup({
      sources: [source("local", { enabled: false }), source("host:dev", { enabled: false })],
    });
    expect(await screen.findByText("对话搜索还没有开启")).toBeInTheDocument();
    expect(queries()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "在这台 Mac 上开启" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(sessionSearchChannels.setEnabled, { source: "local", enabled: true }));
    await waitFor(() => expect(queries().map((query) => query.source)).toEqual(["local"]));
    cleanup();

    setup({ results: { local: { source: "local", outcome: "failed", hits: [], problem: { code: "no-python", at: 0 } }, "host:dev": { source: "host:dev", outcome: "unreachable", hits: [], problem: { code: "disconnected", at: 0 } } } });
    await waitFor(() => expect(computers()).toEqual(["这台 Mac没有 python3，无法建立搜索索引", "dev未连接"]));
  });
});
