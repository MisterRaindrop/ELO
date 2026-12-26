// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalRecord, ExecutionRecord } from "../../../shared/execution-contracts";
import { BotWorkspace } from "./BotWorkspace";
import { RuntimeCenterDialog, runtimeCounts } from "./ExecutionViews";
import { localBotClient } from "./local-bot-client.test-support";

configure({ asyncUtilTimeout: 5_000 });

function execution(overrides: Partial<ExecutionRecord>): ExecutionRecord {
  return {
    id: "e1", botId: "personal-assistant", conversationId: "", hostId: "h1", target: "build-demo", sessionId: "s1",
    goal: "跑通 TPC-DI", state: "running", acceptance: [], rounds: 2, maxRounds: 30, deadlineAt: "", createdAt: "", updatedAt: "",
    ...overrides,
  };
}

const approval: ApprovalRecord = { id: "a1", executionId: "wait", command: "rm -rf build", risk: "high", requestedAt: "" };

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value) });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("runtimeCounts", () => {
  it("counts what moves and what waits for the user, not the queue or finished work", () => {
    expect(runtimeCounts([
      execution({ id: "a", state: "running" }),
      execution({ id: "b", state: "waiting_approval" }),
      execution({ id: "c", state: "waiting_user" }),
      execution({ id: "d", state: "queued" }),
      execution({ id: "e", state: "done" }),
    ])).toEqual({ running: 1, waiting: 2 });
  });
});

describe("RuntimeCenterDialog", () => {
  function renderDialog(overrides: Partial<React.ComponentProps<typeof RuntimeCenterDialog>> = {}): void {
    render(<RuntimeCenterDialog
      executions={[
        execution({ id: "run", conversationId: "c1", target: "pxf", goal: "修 CI" }),
        execution({ id: "wait", conversationId: "c2", state: "waiting_approval", target: "review", goal: "清理构建" }),
        execution({ id: "done", conversationId: "c1", state: "done", target: "old", goal: "旧任务" }),
      ]}
      approvals={[approval]}
      schedules={[]}
      runs={[]}
      onCancel={() => undefined}
      onEdit={() => undefined}
      onMove={() => undefined}
      onRunNext={() => undefined}
      onLoadEvents={async () => []}
      onExport={() => undefined}
      {...overrides}
    />);
  }

  it.each([
    ["zh-CN", "暂无最近完成记录", "暂无自动计划"],
    ["en", "No recently finished tasks", "No schedules yet"],
  ] as const)("explains both empty history and schedules in %s", (language, recent, schedules) => {
    renderDialog({ language, executions: [] });
    expect(screen.getByText(recent)).toBeVisible();
    expect(screen.getByText(schedules)).toBeVisible();
  });

  it("says where each run lives and offers open, stop and the waiting approval on its row", () => {
    const onOpenConversation = vi.fn();
    const onStop = vi.fn();
    const onDecideApproval = vi.fn();
    renderDialog({ labelOf: (item) => (item.conversationId === "c1" ? "个人助手" : "协作组 · testb"), onOpenConversation, onStop, onDecideApproval });

    const waiting = screen.getByRole("button", { name: /review/u }).closest("article")!;
    expect(waiting.textContent).toContain("协作组 · testb · 清理构建");
    expect(within(waiting).getByText("rm -rf build")).toBeTruthy();
    fireEvent.click(within(waiting).getByRole("button", { name: "允许" }));
    expect(onDecideApproval).toHaveBeenCalledWith(approval, true);
    fireEvent.click(within(waiting).getByRole("button", { name: "拒绝" }));
    expect(onDecideApproval).toHaveBeenLastCalledWith(approval, false);

    const running = screen.getByRole("button", { name: /pxf/u }).closest("article")!;
    expect(within(running).queryByRole("button", { name: "允许" })).toBeNull();
    fireEvent.click(within(running).getByRole("button", { name: "停止" }));
    expect(onStop).toHaveBeenCalledWith("run");
    fireEvent.click(within(running).getByRole("button", { name: "打开对话" }));
    expect(onOpenConversation).toHaveBeenCalledWith(expect.objectContaining({ id: "run" }));

    // Finished work can be opened, not stopped.
    const finished = screen.getByRole("button", { name: /old/u }).closest("article")!;
    expect(within(finished).queryByRole("button", { name: "停止" })).toBeNull();
    expect(within(finished).getByRole("button", { name: "打开对话" })).toBeTruthy();
  });

  it("renders runKind and pauseReason badges for TaskRun and Worker executions", () => {
    renderDialog({
      executions: [
        execution({ id: "t1", conversationId: "c1", target: "mr-fix", goal: "修复 MR", runKind: "task", state: "waiting_user", pauseReason: "checkpoint" }),
        execution({ id: "w1", conversationId: "c1", target: "bg-ci", goal: "跑 CI", runKind: "worker", state: "running" }),
      ],
    });
    const taskRow = screen.getByRole("button", { name: /mr-fix/u }).closest("article")!;
    expect(taskRow.textContent).toContain("长任务");
    expect(taskRow.textContent).toContain("检查点暂停");
    const workerRow = screen.getByRole("button", { name: /bg-ci/u }).closest("article")!;
    expect(workerRow.textContent).toContain("后台 Worker");
  });

  it("edits a queued message in its row: ⏎ saves, Esc cancels without closing the sheet, focus goes back", () => {
    // Electron has no window.prompt: it returns nothing, so a prompt-based edit never saved.
    vi.stubGlobal("prompt", () => null);
    const onEdit = vi.fn();
    const onCancel = vi.fn();
    render(<RuntimeCenterDialog executions={[execution({ id: "q", state: "queued", target: "review", goal: "审核 PR" })]}
      schedules={[]} runs={[]} onCancel={onCancel} onEdit={onEdit} onMove={() => undefined}
      onRunNext={() => undefined} onLoadEvents={async () => []} onExport={() => undefined} />);
    const editButton = screen.getByRole("button", { name: "编辑" });
    editButton.focus();
    fireEvent.click(editButton);
    const field = screen.getByRole("textbox", { name: "修改排队消息" }) as HTMLTextAreaElement;
    expect(field).toHaveFocus();
    expect(field.value).toBe("审核 PR");

    fireEvent.change(field, { target: { value: "  审核 PR，只看 P0  " } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onEdit).toHaveBeenCalledWith("q", "审核 PR，只看 P0");
    expect(screen.queryByRole("textbox", { name: "修改排队消息" })).toBeNull();
    expect(editButton).toHaveFocus();

    fireEvent.click(editButton);
    const again = screen.getByRole("textbox", { name: "修改排队消息" });
    fireEvent.change(again, { target: { value: "别存" } });
    fireEvent.keyDown(again, { key: "ArrowUp" });
    expect(again).toHaveFocus();
    fireEvent.keyDown(again, { key: "Escape" });
    expect(onEdit).toHaveBeenCalledOnce();
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox", { name: "修改排队消息" })).toBeNull();
    expect(editButton).toHaveFocus();
  });

  it("says so when the message being edited starts running, instead of dropping the edit silently", () => {
    const onEdit = vi.fn();
    const props = { schedules: [], runs: [], onCancel: () => undefined, onEdit, onMove: () => undefined,
      onRunNext: () => undefined, onLoadEvents: async () => [], onExport: () => undefined };
    const view = render(<RuntimeCenterDialog executions={[execution({ id: "q", state: "queued", target: "review", goal: "审核 PR" })]} {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    fireEvent.change(screen.getByRole("textbox", { name: "修改排队消息" }), { target: { value: "审核 PR，只看 P0" } });
    view.rerender(<RuntimeCenterDialog executions={[execution({ id: "q", state: "running", target: "review", goal: "审核 PR" })]} {...props} />);
    expect(screen.queryByRole("textbox", { name: "修改排队消息" })).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("review 已经开始执行，修改没有保存");
    expect(onEdit).not.toHaveBeenCalled();
    // Back in the queue later: no stale editor reopens on its own.
    view.rerender(<RuntimeCenterDialog executions={[execution({ id: "q", state: "queued", target: "review", goal: "审核 PR" })]} {...props} />);
    expect(screen.queryByRole("textbox", { name: "修改排队消息" })).toBeNull();
  });

  it("takes focus when it opens, walks rows with the arrows and gives focus back when it closes", () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const view = render(<RuntimeCenterDialog executions={[
      execution({ id: "one", target: "one" }),
      execution({ id: "two", target: "two" }),
    ]} schedules={[]} runs={[]} onCancel={() => undefined} onEdit={() => undefined} onMove={() => undefined}
    onRunNext={() => undefined} onLoadEvents={async () => []} onExport={() => undefined} />);
    const rows = screen.getAllByRole("button", { name: /^(one|two) ·/u });
    expect(rows[0]).toHaveFocus();
    fireEvent.keyDown(rows[0], { key: "ArrowDown" });
    expect(rows[1]).toHaveFocus();
    fireEvent.keyDown(rows[1], { key: "ArrowDown" });
    expect(rows[0]).toHaveFocus();
    fireEvent.keyDown(rows[0], { key: "End" });
    expect(rows[1]).toHaveFocus();
    fireEvent.keyDown(rows[1], { key: "ArrowUp" });
    expect(rows[0]).toHaveFocus();

    view.unmount();
    expect(opener).toHaveFocus();
    opener.remove();
  });
});

describe("运行中心 in the Bot workspace", () => {
  function setup(): { client: ReturnType<typeof localBotClient>; conversationId: string; set(next: ExecutionRecord[], approvals?: ApprovalRecord[]): void; decide: ReturnType<typeof vi.fn> } {
    let current: ExecutionRecord[] = [];
    let pending: ApprovalRecord[] = [];
    const decide = vi.fn();
    const client = localBotClient(undefined, { "execution:decide-approval": decide }, (snapshot) => ({ ...snapshot, executions: current, pendingApprovals: pending }));
    client.repository.initialize(null);
    const conversationId = client.repository.snapshot().conversations[0].id;
    return {
      client, conversationId, decide,
      set(next, approvals = []) {
        current = next;
        pending = approvals;
        client.emit([conversationId]);
      },
    };
  }

  // The app's sidebar, where the Bot group's list and actions go (App portals them there).
  let slots: { list: HTMLElement; actions: HTMLElement } | undefined;
  function appSidebar(): { list: HTMLElement; actions: HTMLElement } {
    slots = { list: document.createElement("div"), actions: document.createElement("div") };
    document.body.append(slots.actions, slots.list);
    return slots;
  }
  afterEach(() => {
    slots?.list.remove();
    slots?.actions.remove();
    slots = undefined;
  });

  it("does not render a 运行中心 pill in the Bot sidebar even while Agents run or wait", async () => {
    const { client, conversationId, set } = setup();
    render(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} active={false} sidebar={appSidebar()} />);
    await waitFor(() => expect(document.querySelector(".bot-conversation")).not.toBeNull());
    expect(document.querySelector(".bot-runtime-pill")).toBeNull();

    set([execution({ id: "run", conversationId }), execution({ id: "wait", conversationId, state: "waiting_approval" })], [approval]);
    await waitFor(() => expect(screen.queryByRole("button", { name: /运行中心/u })).toBeNull());
    expect(document.querySelector(".bot-runtime-pill")).toBeNull();
  });

  it("opens and toggles on request, answers an approval and opens the run's conversation", async () => {
    const { client, conversationId, set, decide } = setup();
    const onActivate = vi.fn();
    const sidebar = appSidebar();
    const view = render(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} active={false} sidebar={sidebar} onActivate={onActivate} />);
    await waitFor(() => expect(document.querySelector(".bot-conversation")).not.toBeNull());
    set([execution({ id: "wait", conversationId, state: "waiting_approval", target: "review" })], [approval]);

    // ⌥⌘R toggles; ⌘K only opens.
    view.rerender(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} active={false} sidebar={sidebar} onActivate={onActivate} runtimeCenterRequest={{ request: 1, toggle: true }} />);
    expect(screen.getByRole("dialog", { name: "运行中心" })).toBeTruthy();
    view.rerender(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} active={false} sidebar={sidebar} onActivate={onActivate} runtimeCenterRequest={{ request: 2, toggle: true }} />);
    expect(screen.queryByRole("dialog", { name: "运行中心" })).toBeNull();
    view.rerender(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} active={false} sidebar={sidebar} onActivate={onActivate} runtimeCenterRequest={{ request: 3 }} />);
    expect(screen.getByRole("dialog", { name: "运行中心" })).toBeTruthy();

    const row = (await within(screen.getByRole("dialog", { name: "运行中心" })).findByRole("button", { name: /review/u })).closest("article")!;
    fireEvent.click(within(row).getByRole("button", { name: "允许" }));
    await waitFor(() => expect(decide).toHaveBeenCalledWith({ approvalId: "a1", approve: true }));

    fireEvent.click(within(row).getByRole("button", { name: "打开对话" }));
    expect(onActivate).toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "运行中心" })).toBeNull();
    expect(window.localStorage.getItem("moshi-hub.bot-active-conversation")).toBe(conversationId);
    // Focus lands in the chat just opened, not back on what opened 运行中心.
    await waitFor(() => expect(screen.getByPlaceholderText(/发消息/u)).toHaveFocus());
  });

  it("polls a run's events without re-rendering when nothing new arrived, and never stacks requests", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const events = [{ id: "ev1", executionId: "run", source: "tmux" as const, type: "message" as const, at: "2026-11-03T00:00:00.000Z", title: "开始" }];
      let calls = 0;
      let release: (() => void) | undefined;
      const onLoadEvents = vi.fn((): Promise<typeof events> => {
        calls += 1;
        if (calls === 6) return new Promise((resolve) => { release = () => resolve(events.map((event) => ({ ...event }))); });
        return Promise.resolve(events.map((event) => ({ ...event })));
      });
      let commits = 0;
      render(<Profiler id="runtime" onRender={() => { commits += 1; }}>
        <RuntimeCenterDialog executions={[execution({ id: "run", target: "pxf" })]} schedules={[]} runs={[]}
          onCancel={() => undefined} onEdit={() => undefined} onMove={() => undefined} onRunNext={() => undefined}
          onLoadEvents={onLoadEvents} onExport={() => undefined} />
      </Profiler>);
      fireEvent.click(screen.getByRole("button", { name: /pxf/ }));
      expect(await screen.findByText("开始")).toBeInTheDocument();
      // Four more reads bring the same events. React may call the dialog once more before it sees the
      // list is unchanged; never once per read.
      const settled = commits;
      for (let tick = 0; tick < 4; tick += 1) await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(calls).toBe(5);
      expect(commits - settled).toBeLessThanOrEqual(1);
      // The sixth read hangs: the next ticks wait for it instead of piling more reads behind it.
      for (let tick = 0; tick < 3; tick += 1) await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(calls).toBe(6);
      await act(async () => { release?.(); await vi.advanceTimersByTimeAsync(1_000); });
      expect(calls).toBe(7);
    } finally { vi.useRealTimers(); }
  });

  it("keeps Tab and ⇧Tab inside, so keys can't reach a terminal behind it", () => {
    const outside = document.createElement("button");
    document.body.append(outside);
    render(<RuntimeCenterDialog executions={[execution({ id: "run", target: "pxf" })]} schedules={[]} runs={[]}
      onCancel={() => undefined} onEdit={() => undefined} onMove={() => undefined} onRunNext={() => undefined}
      onLoadEvents={async () => []} onExport={() => undefined} />);
    const dialog = screen.getByRole("dialog", { name: "运行中心" });
    const focusable = [...dialog.querySelectorAll<HTMLElement>("button:not([disabled])")];
    focusable.at(-1)!.focus();
    fireEvent.keyDown(focusable.at(-1)!, { key: "Tab" });
    expect(focusable[0]).toHaveFocus();
    fireEvent.keyDown(focusable[0], { key: "Tab", shiftKey: true });
    expect(focusable.at(-1)).toHaveFocus();
    outside.remove();
  });

  it("opens inside the app's layout, where the skin's colours are, not on the body", async () => {
    const { client } = setup();
    render(<main className="hub-layout"><BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} active={false} runtimeCenterRequest={{ request: 1 }} /></main>);
    expect((await screen.findByRole("dialog", { name: "运行中心" })).closest(".hub-layout")).not.toBeNull();
  });

  it("closes on Escape, but not on the Escape that cancels an edit", async () => {
    const { client, conversationId, set } = setup();
    render(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} active={false} runtimeCenterRequest={{ request: 1 }} />);
    expect(await screen.findByRole("dialog", { name: "运行中心" })).toBeTruthy();
    set([execution({ id: "q", conversationId, state: "queued", target: "review" })]);
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "修改排队消息" }), { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "修改排队消息" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "运行中心" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "运行中心" })).toBeNull();
  });
});
