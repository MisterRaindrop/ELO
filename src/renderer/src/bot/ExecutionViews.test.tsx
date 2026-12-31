// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExecutionRecord } from "../../../shared/execution-contracts";
import type { BotScheduleRecord } from "../../../shared/bot-contracts";
import { localeTag } from "../locale";
import { ChatFileOpener } from "../chat/chat-file-links";
import { RichText, RuntimeCenterDialog, ScheduleDialog } from "./ExecutionViews";

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const execution = (state: ExecutionRecord["state"]): ExecutionRecord => ({
  id: "run", botId: "b1", conversationId: "c1", hostId: "h1", target: "pxf", sessionId: "s1",
  goal: "任务", state, acceptance: [], rounds: 1, maxRounds: 20, deadlineAt: "", createdAt: "", updatedAt: "",
});

const schedule = (overrides: Partial<BotScheduleRecord> = {}): BotScheduleRecord => ({
  id: "schedule", conversationId: "c1", name: "工作日审核", prompt: "审核新 PR", kind: "daily", localTime: "09:00",
  timeZone: "Asia/Shanghai", weekdaysOnly: true, enabled: true, retryLimit: 3, retryInitialMinutes: 1, retryMaxMinutes: 30,
  misfirePolicy: "run_once", misfireGraceMinutes: 60, notifyOnFailure: true, lastExecutionIds: [],
  nextRunAt: "2026-10-26T01:00:00.000Z", createdAt: "", updatedAt: "", ...overrides,
});

describe("RichText code blocks", () => {
  it("copies only the current code, preserves indentation and resets the checkmark after 1.2s", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const prefix = "```c++\n  int value = ";
    const { container, rerender } = render(<RichText streaming text={prefix} />);
    const button = container.querySelector<HTMLButtonElement>(".bot-code__bar button.bot-code__copy")!;
    expect(button.type).toBe("button");
    expect(button.closest(".bot-code")).toHaveAttribute("data-lang", "c++");
    expect(button.querySelector("svg rect")).toBeInTheDocument();
    const label = button.getAttribute("aria-label");
    rerender(<RichText streaming text={prefix + "3;  \n\n"} />);
    await act(async () => { fireEvent.click(button); });
    expect(writeText).toHaveBeenCalledWith("  int value = 3;  \n");
    expect(button.getAttribute("aria-label")).not.toBe(label);
    expect(button.querySelector("svg rect")).toBeNull();
    act(() => vi.advanceTimersByTime(1199));
    expect(button.getAttribute("aria-label")).not.toBe(label);
    act(() => vi.advanceTimersByTime(1));
    expect(button.getAttribute("aria-label")).toBe(label);
    expect(button.querySelector("svg rect")).toBeInTheDocument();
  });

  it("decorates nested unlabelled fences while leaving inline code alone", () => {
    const { container } = render(<RichText text={"`inline`\n\n> ```\n> example\n> ```"} />);
    expect(container.querySelectorAll(".bot-code")).toHaveLength(1);
    const block = container.querySelector("blockquote .bot-code")!;
    expect(block).not.toHaveAttribute("data-lang");
    expect(block.querySelector(".bot-code__lang")).toBeNull();
    expect(block.querySelector("pre code")).toHaveTextContent("example");
    expect(container.querySelector("p > code")).toHaveTextContent("inline");
  });
});

describe("RichText file links", () => {
  it.each([false, true])("keeps file navigation and code copying independent in the same reply (streaming %s)", async (streaming) => {
    const open = vi.fn();
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const text = "> [Plan](file:///repo/plan.md#L8)\n>\n> ```md\n> [Example](docs/example.md)\n> ```";
    const { container } = render(<ChatFileOpener.Provider value={open}>
      <RichText text={text} streaming={streaming} />
    </ChatFileOpener.Provider>);
    expect(screen.getAllByRole("link")).toHaveLength(1);
    await act(async () => { fireEvent.click(container.querySelector("blockquote .bot-code__copy")!); });
    expect(writeText).toHaveBeenCalledWith("[Example](docs/example.md)");
    expect(open).not.toHaveBeenCalled();
    expect(fireEvent.click(screen.getByRole("link", { name: "Plan" }))).toBe(false);
    expect(open).toHaveBeenCalledExactlyOnceWith("/repo/plan.md", 8);
  });

  it.each([false, true])("keeps file locations inert without a workbench (streaming %s)", (streaming) => {
    const { container } = render(<RichText streaming={streaming}
      text="[file](file:///repo/spec.md#L8) [local](notes.md:5) [relative](docs/plan.md) [root](/repo/README.md) [hash](#top) [empty]()" />);
    const links = [...container.querySelectorAll("a")];
    expect(links.map(link => link.getAttribute("href"))).toEqual([
      "file:///repo/spec.md#L8", "notes.md:5", "docs/plan.md", "/repo/README.md", "#top", "",
    ]);
    for (const link of links) {
      expect(link).not.toHaveAttribute("target");
      expect(fireEvent.click(link)).toBe(false);
      expect(fireEvent(link, new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }))).toBe(false);
    }
  });

  it("keeps safe external targets and strips unsafe schemes without dispatching them as files", () => {
    const open = vi.fn();
    render(<ChatFileOpener.Provider value={open}><RichText text={[
      "[web](https://example.com)", "[plain](http://example.com)", "[mail](mailto:dev@example.com)",
      "[js](javascript:alert(1))", "[vb](vbscript:msgbox(1))", "[data](data:text/html,test)", "[nul](file:///bad%00name.md)",
    ].join(" ")} /></ChatFileOpener.Provider>);
    for (const name of ["web", "plain", "mail"]) {
      const link = screen.getByRole("link", { name });
      expect(link).toHaveAttribute("target", "_blank");
      expect(link).toHaveAttribute("rel", "noreferrer");
      expect(fireEvent.click(link)).toBe(true);
    }
    for (const name of ["js", "vb", "data", "nul"]) {
      const link = screen.getByText(name);
      expect(link.getAttribute("href")).toBeFalsy();
      expect(fireEvent.click(link)).toBe(false);
    }
    expect(open).not.toHaveBeenCalled();
  });

  it("binds the same cached anchors independently in each chat and preserves encoded filenames", () => {
    const one = vi.fn();
    const two = vi.fn();
    const text = "[link](file:///tmp/a%3A42#L6) [win](C:\\docs\\plan.md:4)";
    render(<>
      <ChatFileOpener.Provider value={one}><RichText text={text} /></ChatFileOpener.Provider>
      <ChatFileOpener.Provider value={two}><RichText text={text} /></ChatFileOpener.Provider>
    </>);
    fireEvent.click(screen.getAllByText("link")[0]);
    fireEvent.click(screen.getAllByText("win")[1]);
    expect(one.mock.calls).toEqual([["/tmp/a:42", 6]]);
    expect(two.mock.calls).toEqual([["C:/docs/plan.md", 4]]);
  });
});

describe("RichText GFM autolinks", () => {
  it.each([
    ["curl -sI ", "https://example.com", "，并直接申请"],
    ["访问 ", "https://example.com/path?a=1", "。下一句"],
    ["", "https://example.com", "直接访问"],
    ["", "https://example.com/a(b)?x=1&y=2#part", "！完成"],
    ["", "https://example.com/a(b)", ")，继续"],
  ])("keeps the tail outside %s%s%s", (before, url, tail) => {
    render(<RichText text={before + url + tail} />);
    const link = screen.getByRole("link", { name: url });
    expect(link).toHaveAttribute("href", url);
    expect(link.nextSibling?.nodeType).toBe(Node.TEXT_NODE);
    expect(link.nextSibling?.textContent).toBe(tail);
  });

  it("preserves normalized www targets inside nested streaming content", () => {
    render(<RichText streaming text="> www.example.com，继续" />);
    const link = screen.getByRole("link", { name: "www.example.com" });
    expect(link).toHaveAttribute("href", "http://www.example.com");
    expect(link.nextSibling?.textContent).toBe("，继续");
  });

  it.each(["中文标题", "https://example.com/路径"])("preserves explicit links labelled %s", (label) => {
    render(<RichText text={`[${label}](https://example.com/路径)`} />);
    expect(screen.getByRole("link", { name: label })).toHaveAttribute("href", encodeURI("https://example.com/路径"));
  });

  it("leaves the whole literal as text when the prefix has no host", () => {
    const { container } = render(<RichText text="https://中文.example" />);
    expect(screen.queryByRole("link")).toBeNull();
    expect(container.textContent).toBe("https://中文.example");
  });
});

describe("ScheduleDialog guided schedule", () => {
  const actions = { conversationId: "c1", onCancel: vi.fn(), onDelete: vi.fn(), onRun: vi.fn() };

  it("shows execution context, removes the session prerequisite, and collapses defaults", () => {
    const { container } = render(<ScheduleDialog {...actions} schedules={[]} onSave={vi.fn()} workspaceLabel="/projects/hub" agentLabel="Codex" outputLabel="审核对话" />);
    expect(screen.getByRole("dialog", { name: "自动推进" }).parentElement).toHaveClass("bot-modal-backdrop", "bot-modal-backdrop--standalone");
    expect(screen.queryByText("需要先在该对话关联 Agent 会话")).not.toBeInTheDocument();
    expect(screen.getByText(/到点后自动在当前对话的工作区里启动 Agent/u)).toBeInTheDocument();
    const context = within(screen.getByRole("region", { name: "在哪跑与结果去哪" }));
    expect(context.getByText("/projects/hub")).toBeInTheDocument();
    expect(context.getByText("Codex")).toBeInTheDocument();
    expect(context.getByText("审核对话")).toBeInTheDocument();
    expect(container.querySelector("details.bot-schedule-advanced")).not.toHaveAttribute("open");
    for (const label of ["失败重试次数", "首次重试间隔", "最大重试间隔", "错过执行时", "宽限（分钟）"]) {
      expect(screen.getByLabelText(label).closest("details")).toBe(container.querySelector("details.bot-schedule-advanced"));
    }
    expect(screen.getByRole("checkbox", { name: /启用/u }).closest("details")).toBeNull();
    expect(screen.getByLabelText(/失败时通知/u).closest("details")).toBe(container.querySelector("details"));
  });

  it("saves a weekday daily schedule and can switch back to daily or interval", () => {
    const onSave = vi.fn();
    render(<ScheduleDialog {...actions} schedules={[]} onSave={onSave} />);
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "工作日审核" } });
    fireEvent.change(screen.getByLabelText("推进目标"), { target: { value: "检查 PR" } });
    fireEvent.change(screen.getByLabelText("频率"), { target: { value: "weekdays" } });
    fireEvent.change(screen.getByLabelText("时间"), { target: { value: "10:30" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "daily", weekdaysOnly: true, localTime: "10:30" }));
    fireEvent.change(screen.getByLabelText("频率"), { target: { value: "daily" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "daily", weekdaysOnly: false }));
    fireEvent.change(screen.getByLabelText("频率"), { target: { value: "interval" } });
    fireEvent.change(screen.getByLabelText("间隔（分钟）"), { target: { value: "30" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "interval", intervalMinutes: 30 }));
    expect(onSave.mock.calls.at(-1)![0]).not.toHaveProperty("weekdaysOnly");
  });

  it("preserves the schedule's timezone and weekday setting when editing and opens customized advanced values", () => {
    const onSave = vi.fn();
    const { container } = render(<ScheduleDialog {...actions} schedules={[schedule({ timeZone: "America/New_York", retryLimit: 5, notifyOnFailure: false })]} onSave={onSave} />);
    expect(screen.getByText(/仅工作日 Mon–Fri 09:00/u)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    expect(screen.getByLabelText("频率")).toHaveValue("weekdays");
    expect(container.querySelector("details")).toHaveAttribute("open");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ id: "schedule", timeZone: "America/New_York", weekdaysOnly: true, retryLimit: 5, notifyOnFailure: false }));
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    fireEvent.click(screen.getByRole("button", { name: "新建计划" }));
    expect(screen.getByLabelText("频率")).toHaveValue("daily");
    expect(container.querySelector("details")).not.toHaveAttribute("open");
  });

  it("opens advanced settings on click and keeps edited values in the saved draft", async () => {
    const onSave = vi.fn();
    const { container } = render(<ScheduleDialog {...actions} schedules={[]} onSave={onSave} />);
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "检查" } });
    fireEvent.change(screen.getByLabelText("推进目标"), { target: { value: "检查" } });
    fireEvent.click(screen.getByText("高级设置（重试、补跑与告警）"));
    await waitFor(() => expect(container.querySelector("details")).toHaveAttribute("open"));
    fireEvent.change(screen.getByLabelText("失败重试次数"), { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("错过执行时"), { target: { value: "skip" } });
    fireEvent.change(screen.getByLabelText("宽限（分钟）"), { target: { value: "15" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ retryLimit: 2, misfirePolicy: "skip", misfireGraceMinutes: 15 }));
  });
});

describe("RuntimeCenterDialog event polling", () => {
  it("displays next run in the schedule timezone only for enabled schedules", () => {
    const { container } = render(<RuntimeCenterDialog executions={[]} schedules={[schedule(), schedule({ id: "off", name: "停用", enabled: false })]} runs={[]}
      onCancel={vi.fn()} onEdit={vi.fn()} onMove={vi.fn()} onRunNext={vi.fn()} onLoadEvents={async () => []} onExport={vi.fn()} />);
    const times = container.querySelectorAll("time");
    expect(times).toHaveLength(1);
    expect(times[0]).toHaveAttribute("datetime", "2026-10-26T01:00:00.000Z");
    expect(times[0].textContent).toBe(new Date("2026-10-26T01:00:00Z").toLocaleString(localeTag(), { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Shanghai" }));
  });

  it("stops polling finished runs and resumes if the same run starts again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const onLoadEvents = vi.fn(async () => []);
    const props = { schedules: [], runs: [], onCancel: () => undefined, onEdit: () => undefined,
      onMove: () => undefined, onRunNext: () => undefined, onLoadEvents, onExport: () => undefined };
    const view = render(<RuntimeCenterDialog executions={[execution("done")]} {...props} />);
    fireEvent.click(screen.getByRole("button", { name: /pxf/u }));
    await waitFor(() => expect(onLoadEvents).toHaveBeenCalledTimes(1));
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(onLoadEvents).toHaveBeenCalledTimes(1);
    view.rerender(<RuntimeCenterDialog executions={[execution("running")]} {...props} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(onLoadEvents.mock.calls.length).toBeGreaterThan(1);
    view.rerender(<RuntimeCenterDialog executions={[execution("failed")]} {...props} />);
    const settled = onLoadEvents.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(onLoadEvents).toHaveBeenCalledTimes(settled);
  });
});
