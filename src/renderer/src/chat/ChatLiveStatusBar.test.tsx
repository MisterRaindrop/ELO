// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ChatFeed,
  ChatRunningItem,
  ChatSnapshot,
  StructuredChatRunningItemDetail,
  StructuredChatRunningItemsResult,
} from "./chat-feed";
import { ChatLiveStatusBar, STREAM_QUIET_LABEL_MS } from "./ChatLiveStatusBar";
import { ChatRunningItemDrawer } from "./ChatRunningItemDrawer";
import { ChatRunningItemsPopover } from "./ChatRunningItemsPopover";
import { ChatView } from "./ChatView";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function makeFeed(
  initial: Partial<ChatSnapshot> = {},
  extra: Partial<Pick<ChatFeed, "listRunningItems" | "inspectRunningItem">> = {},
) {
  let listener: ((snapshot: ChatSnapshot) => void) | undefined;
  let current: ChatSnapshot = {
    agent: "antigravity",
    status: "working",
    events: [],
    hasEarlier: false,
    ...initial,
  };
  const feed: ChatFeed = {
    subscribe: vi.fn((next) => {
      listener = next;
      next(current);
      return () => {
        listener = undefined;
      };
    }),
    loadEarlier: vi.fn(async () => undefined),
    send: vi.fn(async () => undefined),
    answer: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    dispose: vi.fn(),
    ...extra,
  };
  return {
    feed,
    push: (patch: Partial<ChatSnapshot>) =>
      act(() => {
        current = { ...current, ...patch };
        listener?.(current);
      }),
  };
}

describe("ChatLiveStatusBar", () => {
  it("renders quiet inline processing status inside the stream after 1s quiet (A2/A3) and static waiting tail on approval", () => {
    vi.useFakeTimers();
    const start = Date.now() - 10_000;
    const { feed, push } = makeFeed({
      status: "working",
      activeTurn: { id: "turn-1", userEventId: "u1", startedAt: start },
      events: [
        { id: "u1", kind: "user", text: "Deploy release" },
        {
          id: "t1",
          kind: "tool",
          name: "execute",
          text: JSON.stringify({ CommandLine: "npm run release:oneclick" }),
          callID: "c1",
          toolStatus: "running",
          startedAt: start,
        },
        { id: "a1", kind: "assistant", text: "I have started the one-click release script." },
      ],
    });

    const { container } = render(<ChatView feed={feed} language="zh-CN" />);
    // A2: While text just arrived (<1s quiet), no competing animated tail line appears.
    expect(screen.queryByTestId("chat-live-status")).toBeNull();

    // A3: After 1s without new output, live tail "正在处理" appears inline inside the stream.
    expect(STREAM_QUIET_LABEL_MS).toBe(1_000);
    act(() => {
      vi.advanceTimersByTime(STREAM_QUIET_LABEL_MS);
    });
    const bar = screen.getByTestId("chat-live-status");
    // Must live inline inside the message stream, NEVER inside .chat-view__dock above the composer!
    expect(bar.closest(".chat-turn--latest")).toBeTruthy();
    expect(bar.closest(".chat-view__dock")).toBeNull();
    const tail = bar.querySelector('[data-chat="tail"]')!;
    expect(tail).toHaveAttribute("data-live", "true");
    expect(tail).toHaveTextContent("正在处理");
    expect(bar).not.toHaveTextContent("npm run release:oneclick");

    // A3: Pauses > 30s append elapsed duration.
    act(() => {
      vi.advanceTimersByTime(31_000);
    });
    expect(tail).toHaveTextContent("正在处理 · 32 秒");

    // A2: When waiting on approval, render static "等你批准" (data-live="false") inline;
    // composer dock stays clean except the permission prompt; step plan stays inline inside the stream.
    push({
      status: "waiting",
      activeTurn: { id: "turn-1", userEventId: "u1", startedAt: start, waitingSince: Date.now() },
      plan: [{ id: "p1", title: "Publish", status: "in_progress" }],
      prompt: { id: "perm-1", kind: "permission", title: "Approve publish?", options: [{ id: "yes", label: "Allow" }] },
    });
    const waitingTail = screen.getByTestId("chat-live-status").querySelector('[data-chat="tail"]')!;
    expect(waitingTail).toHaveAttribute("data-live", "false");
    expect(waitingTail).toHaveTextContent("等你批准");
    const planChip = screen.getByTestId("step-plan-chip");
    expect(planChip.closest(".chat-turn--latest")).toBeTruthy();
    expect(planChip.closest(".chat-view__dock")).toBeNull();
    expect(container.querySelector(".chat-view__dock [data-testid='step-plan']")).toBeNull();
  });

  it("stays silent during active streaming (<1s), shows processing after 1s quiet and elapsed time after 30s, and resets on new text", () => {
    vi.useFakeTimers();
    const { feed } = makeFeed();
    const baseSnapshot: ChatSnapshot = {
      agent: "antigravity",
      status: "working",
      activeTurn: { id: "turn-1", userEventId: "u1", startedAt: Date.now() },
      hasEarlier: false,
      events: [
        { id: "u1", kind: "user", text: "Explain" },
        { id: "a1", kind: "assistant", text: "First sentence..." },
      ],
    };
    const { rerender } = render(
      <ChatLiveStatusBar
        snapshot={baseSnapshot}
        feed={feed}
        language="zh-CN"
        visible
        hasActiveProcessStatusRole={false}
        runningPopoverOpen={false}
        onToggleRunningPopover={vi.fn()}
      />,
    );

    expect(screen.queryByTestId("chat-live-status")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(STREAM_QUIET_LABEL_MS - 1);
    });
    expect(screen.queryByTestId("chat-live-status")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    const tail = screen.getByTestId("chat-live-status").querySelector('[data-chat="tail"]')!;
    expect(tail).toHaveAttribute("data-live", "true");
    expect(tail).toHaveTextContent("正在处理");

    // Pausing > 30s appends elapsed time.
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(tail).toHaveTextContent("正在处理 · 31 秒");

    // New streaming text immediately suppresses the competing tail line and resets the 1s timer.
    rerender(
      <ChatLiveStatusBar
        snapshot={{
          ...baseSnapshot,
          events: [
            { id: "u1", kind: "user", text: "Explain" },
            { id: "a1", kind: "assistant", text: "First sentence... more text!" },
          ],
        }}
        feed={feed}
        language="zh-CN"
        visible
        hasActiveProcessStatusRole={false}
        runningPopoverOpen={false}
        onToggleRunningPopover={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("chat-live-status")).toBeNull();

    // Waiting on question shows static "等你回答" with data-live="false".
    rerender(
      <ChatLiveStatusBar
        snapshot={{
          ...baseSnapshot,
          status: "waiting",
          prompt: { id: "q1", kind: "question", title: "Which option?", options: [] },
        }}
        feed={feed}
        language="zh-CN"
        visible
        hasActiveProcessStatusRole={false}
        runningPopoverOpen={false}
        onToggleRunningPopover={vi.fn()}
      />,
    );
    const questionTail = screen.getByTestId("chat-live-status").querySelector('[data-chat="tail"]')!;
    expect(questionTail).toHaveAttribute("data-live", "false");
    expect(questionTail).toHaveTextContent("等你回答");
  });

  it("loads running items on demand in Popover and refreshes when runningSummary.revision changes", async () => {
    const items: ChatRunningItem[] = [
      {
        id: "sub-1",
        kind: "subagent",
        title: "UI Engineer",
        status: "running",
        detail: "Editing CSS",
        startedAt: Date.now() - 4000,
        inspectId: "insp-sub-1",
        stepCount: 3,
      },
      {
        id: "task-1",
        kind: "background_task",
        title: "npm run build",
        status: "unknown",
        detail: "Compiling",
        startedAt: Date.now() - 8000,
        inspectId: "insp-task-1",
      },
    ];
    const listRunningItems = vi
      .fn<NonNullable<ChatFeed["listRunningItems"]>>()
      .mockResolvedValue({ chatId: "chat-1", revision: 1, items });
    const { feed } = makeFeed({}, { listRunningItems });
    const onSelectItem = vi.fn();

    const { rerender } = render(
      <ChatRunningItemsPopover
        open={false}
        feed={feed}
        summary={{ revision: 1, backgroundTaskCount: 1, subagentCount: 1, totalCount: 2 }}
        language="zh-CN"
        onSelectItem={onSelectItem}
        onClose={vi.fn()}
      />,
    );
    // Not fetched while closed.
    expect(listRunningItems).not.toHaveBeenCalled();

    rerender(
      <ChatRunningItemsPopover
        open
        feed={feed}
        summary={{ revision: 1, backgroundTaskCount: 1, subagentCount: 1, totalCount: 2 }}
        language="zh-CN"
        onSelectItem={onSelectItem}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => expect(listRunningItems).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("UI Engineer")).toBeVisible();
    expect(screen.getByText("npm run build")).toBeVisible();
    expect(screen.getByText("状态未知")).toBeVisible();

    fireEvent.click(screen.getByTestId("running-item-task-1"));
    expect(onSelectItem).toHaveBeenCalledWith(items[1]);

    // Revision bump triggers on-demand refresh while open.
    rerender(
      <ChatRunningItemsPopover
        open
        feed={feed}
        summary={{ revision: 2, backgroundTaskCount: 0, subagentCount: 1, totalCount: 2 }}
        language="zh-CN"
        onSelectItem={onSelectItem}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => expect(listRunningItems).toHaveBeenCalledTimes(2));
  });

  it("inspects redacted log tail as plain text (never HTML/Markdown), copies redacted output, and supports subagent steps timeline", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    const taskItem: ChatRunningItem = {
      id: "task-1",
      kind: "background_task",
      title: "Release build",
      status: "completed",
      inspectId: "insp-1",
    };
    const subagentItem: ChatRunningItem = {
      id: "sub-1",
      kind: "subagent",
      title: "Code Reviewer",
      status: "completed",
      inspectId: "insp-2",
    };
    const inspectRunningItem = vi
      .fn<NonNullable<ChatFeed["inspectRunningItem"]>>()
      .mockResolvedValueOnce({
        chatId: "chat-1",
        inspectId: "insp-1",
        kind: "background_task",
        title: "Release build",
        status: "completed",
        logTail: "<b>NOT_HTML</b>\nTOKEN=[REDACTED]",
        truncated: true,
      } satisfies StructuredChatRunningItemDetail)
      .mockResolvedValueOnce({
        chatId: "chat-1",
        inspectId: "insp-2",
        kind: "subagent",
        title: "Code Reviewer",
        status: "completed",
        steps: [{ at: "12:00:01", label: "Read chat-rows.ts", status: "done", detail: "Verified pairing" }],
      } satisfies StructuredChatRunningItemDetail);

    const { feed } = makeFeed({}, { inspectRunningItem });
    const onClose = vi.fn();

    const { rerender } = render(
      <ChatRunningItemDrawer feed={feed} item={taskItem} language="zh-CN" onClose={onClose} />,
    );

    const logEl = await screen.findByTestId("running-item-log");
    expect(logEl.tagName).toBe("PRE");
    expect(logEl.textContent).toBe("<b>NOT_HTML</b>\nTOKEN=[REDACTED]");
    // Ensure HTML tag was NOT interpreted into a <b> element!
    expect(logEl.querySelector("b")).toBeNull();
    expect(screen.getByText(/已截断/)).toBeVisible();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "复制内容" }));
    });
    expect(writeText).toHaveBeenCalledWith("<b>NOT_HTML</b>\nTOKEN=[REDACTED]");

    // Switch to subagent steps view.
    rerender(<ChatRunningItemDrawer feed={feed} item={subagentItem} language="en" onClose={onClose} />);
    const stepsList = await screen.findByTestId("running-item-steps");
    expect(stepsList).toHaveTextContent("Read chat-rows.ts");
    expect(stepsList).toHaveTextContent("Verified pairing");

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("requires confirmation before stopping when background tasks or subagents are active", async () => {
    const { feed } = makeFeed(
      {
        status: "working",
        runningSummary: { revision: 1, backgroundTaskCount: 1, subagentCount: 1, totalCount: 2 },
        events: [{ id: "u1", kind: "user", text: "Run long build" }],
      },
      {
        listRunningItems: vi.fn(
          async (): Promise<StructuredChatRunningItemsResult> => ({
            chatId: "c1",
            revision: 1,
            items: [],
          }),
        ),
      },
    );

    render(<ChatView feed={feed} language="zh-CN" />);
    const stopBtn = screen.getByRole("button", { name: "停止" });
    fireEvent.click(stopBtn);
    expect(feed.stop).not.toHaveBeenCalled();

    const confirmBar = screen.getByTestId("stop-confirm-bar");
    expect(confirmBar).toHaveTextContent("停止主会话，关联后台任务或子 Agent 可能仍在运行");

    // Cancel dismisses without stopping.
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByTestId("stop-confirm-bar")).toBeNull();
    expect(feed.stop).not.toHaveBeenCalled();

    // Re-open and confirm calls feed.stop().
    fireEvent.click(stopBtn);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "确认停止" }));
    });
    expect(feed.stop).toHaveBeenCalledOnce();
  });

  it("keeps live inline background-working trigger visible when main turn is idle with active background tasks", () => {
    const onToggleRunningPopover = vi.fn();
    const { feed } = makeFeed({
      status: "idle",
      runningSummary: { revision: 3, backgroundTaskCount: 1, subagentCount: 0, totalCount: 1 },
      events: [
        { id: "u1", kind: "user", text: "Kick off build in background" },
        { id: "a1", kind: "assistant", text: "Started background build." },
      ],
    });

    const { rerender } = render(
      <ChatLiveStatusBar
        snapshot={{
          agent: "antigravity",
          status: "idle",
          hasEarlier: false,
          runningSummary: { revision: 3, backgroundTaskCount: 1, subagentCount: 0, totalCount: 1 },
          events: [
            { id: "u1", kind: "user", text: "Kick off build in background" },
            { id: "a1", kind: "assistant", text: "Started background build." },
          ],
        }}
        feed={feed}
        language="zh-CN"
        visible
        hasActiveProcessStatusRole={false}
        runningPopoverOpen={false}
        onToggleRunningPopover={onToggleRunningPopover}
      />,
    );

    const bar = screen.getByTestId("chat-live-status");
    expect(bar).toHaveClass("chat-inline-status--working", "chat-inline-status--background-working");
    expect(bar).toHaveAttribute("data-background-working", "true");
    expect(bar).toHaveAttribute("role", "status");
    const triggerBtn = screen.getByTestId("running-items-trigger");
    expect(triggerBtn).toHaveTextContent("1 个后台任务运行中");
    fireEvent.click(triggerBtn);
    expect(onToggleRunningPopover).toHaveBeenCalledOnce();

    // Once background tasks finish, active background-working state turns off cleanly.
    rerender(
      <ChatLiveStatusBar
        snapshot={{
          agent: "antigravity",
          status: "idle",
          hasEarlier: false,
          runningSummary: { revision: 4, backgroundTaskCount: 0, subagentCount: 0, totalCount: 1 },
          events: [
            { id: "u1", kind: "user", text: "Kick off build in background" },
            { id: "a1", kind: "assistant", text: "Started background build." },
          ],
        }}
        feed={feed}
        language="zh-CN"
        visible
        hasActiveProcessStatusRole={false}
        runningPopoverOpen={false}
        onToggleRunningPopover={onToggleRunningPopover}
      />,
    );

    expect(bar).not.toHaveClass("chat-inline-status--working");
    expect(bar).not.toHaveAttribute("data-background-working");
    expect(screen.getByTestId("running-items-trigger")).toHaveTextContent("1 项后台记录");
  });

  it("hides duplicate inline processing text when trailing ProcessRow is active and keeps plan inline inside the stream", () => {
    vi.useFakeTimers();
    const start = Date.now() - 11_000;
    const { feed, push } = makeFeed({
      status: "working",
      activeTurn: { id: "turn-1", userEventId: "u1", startedAt: start },
      events: [
        { id: "u1", kind: "user", text: "Analyze repository" },
        { id: "th1", kind: "thinking", text: "Inspecting layout...", startedAt: start },
      ],
    });

    const { container } = render(<ChatView feed={feed} language="zh-CN" />);
    // Transcript already shows "正在思考 11s" -> inline footer must not duplicate "正在处理"
    expect(screen.getByText("正在思考")).toBeVisible();
    expect(screen.queryByTestId("chat-live-status")).toBeNull();
    expect(container.querySelector(".chat-view__dock [data-testid='chat-live-status']")).toBeNull();

    // When a plan + background task exist alongside the active ProcessRow:
    // - Plan chip + expanded plan card mount INLINE on the ProcessRow (never in composer dock!)
    // - Inline footer shows ONLY the background task trigger, not duplicate "正在处理" text.
    push({
      plan: [{ id: "p1", title: "Audit files", status: "in_progress" }],
      runningSummary: { revision: 1, backgroundTaskCount: 1, subagentCount: 0, totalCount: 1 },
    });
    const bar = screen.getByTestId("chat-live-status");
    expect(bar).toBeVisible();
    expect(bar.closest(".chat-turn--latest")).toBeTruthy();
    expect(bar.closest(".chat-view__dock")).toBeNull();
    expect(screen.getByTestId("step-plan-chip").closest(".chat-row--process")).toBeTruthy();
    expect(screen.getByTestId("step-plan").closest(".chat-row--process")).toBeTruthy();
    expect(screen.getByTestId("running-items-trigger")).toHaveTextContent("1 个后台任务运行中");
    expect(bar).not.toHaveTextContent("正在处理");

    // Once an intermediate assistant reply lands after ProcessRow, A2 keeps the tail silent during active
    // streaming (<1s), then shows "正在处理" alongside the running trigger after 1s of quiet.
    push({
      events: [
        { id: "u1", kind: "user", text: "Analyze repository" },
        { id: "th1", kind: "thinking", text: "Inspecting layout...", startedAt: start },
        { id: "a1", kind: "assistant", text: "已启动后台审计，请稍候。" },
      ],
    });
    expect(screen.getByTestId("chat-live-status")).not.toHaveTextContent("正在处理");
    expect(screen.getByTestId("chat-live-status")).toHaveTextContent("1 个后台任务运行中");
    act(() => {
      vi.advanceTimersByTime(STREAM_QUIET_LABEL_MS);
    });
    expect(screen.getByTestId("chat-live-status")).toHaveTextContent("正在处理");
    expect(screen.getByTestId("chat-live-status")).toHaveTextContent("1 个后台任务运行中");
  });

  it("auto-restores expanded inline step plan after a temporary permission prompt clears, while respecting manual collapse", () => {
    const start = Date.now() - 4_000;
    const plan = [
      { id: "1", title: "检查环境", status: "completed" as const },
      { id: "2", title: "校验模块", status: "in_progress" as const },
      { id: "3", title: "汇总报告", status: "pending" as const },
    ];
    const { feed, push } = makeFeed({
      status: "working",
      activeTurn: { id: "turn-1", userEventId: "u1", startedAt: start },
      plan,
      events: [
        { id: "u1", kind: "user", text: "Run check" },
        { id: "th1", kind: "thinking", text: "Planning...", startedAt: start },
      ],
    });

    render(<ChatView feed={feed} language="zh-CN" />);
    // Expanded inline by default while working.
    expect(screen.getByTestId("step-plan")).toBeVisible();

    // Permission prompt temporarily collapses the plan so the prompt stays unobstructed.
    push({
      status: "waiting",
      prompt: { id: "perm-1", kind: "permission", title: "Allow command?", options: [{ id: "yes", label: "Allow" }] },
    });
    expect(screen.queryByTestId("step-plan")).toBeNull();

    // Once permission is approved and turn resumes working, inline plan automatically re-expands!
    push({ status: "working", prompt: undefined });
    expect(screen.getByTestId("step-plan")).toBeVisible();

    // Manual collapse is respected across subsequent working updates in the same turn.
    fireEvent.click(screen.getByTestId("step-plan-chip"));
    expect(screen.queryByTestId("step-plan")).toBeNull();
    push({
      events: [
        { id: "u1", kind: "user", text: "Run check" },
        { id: "th1", kind: "thinking", text: "Planning...", startedAt: start },
        { id: "a1", kind: "assistant", text: "正在运行校验…" },
      ],
    });
    expect(screen.queryByTestId("step-plan")).toBeNull();
  });
});
