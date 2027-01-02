// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatTurnRail, type ChatTurnRailProps } from "./ChatTurnRail";
import { deriveChatTurns } from "./chat-turns";
import type { ChatEvent } from "./chat-feed";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function advance(ms: number) {
  act(() => { vi.advanceTimersByTime(ms); });
}

const events: ChatEvent[] = [
  { id: "a", kind: "user", text: "**Hello**   world", at: "2026-01-01T20:51:00" },
  { id: "reply", kind: "assistant", text: "Answer" },
  { id: "b", kind: "user", text: "Second" },
  { id: "c", kind: "user", text: "Third", pending: true },
];
const anchors = new Map([["a", "ra"], ["b", "rb"], ["c", "rc"]]);
const turns = deriveChatTurns(events, anchors);

describe("deriveChatTurns", () => {
  it("shares historical nodes while replacing only the active summary or state", () => {
    const history: ChatEvent[] = Array.from({ length: 200 }, (_, i) => ({ kind: "user", id: String(i), text: "Question" }));
    const rows = new Map(history.map(({ id }) => [id, id]));
    const stream = (text: string, status: "working" | "idle" = "working") =>
      deriveChatTurns([...history, { kind: "assistant", id: "reply", text }], new Map(rows), { status });
    const first = stream("A");
    const next = stream("Answer");
    expect(next.slice(0, -1).every((node, index) => node === first[index])).toBe(true);
    expect(first.at(-1)).toMatchObject({ assistantSummary: "A", state: "working" });
    expect(next.at(-1)).toMatchObject({ assistantSummary: "Answer", state: "working" });
    expect(stream("Answer", "idle").at(-1)?.state).toBe("complete");
    rows.set("0", "new-row");
    const moved = stream("Answer");
    expect(moved[0]?.anchorRowKey).toBe("new-row");
    expect(moved[1]).toBe(first[1]);
  });

  it("preserves visible order and keeps replies inside their user boundary", () => {
    const result = deriveChatTurns([
      { id: "orphan", kind: "assistant", text: "orphan" },
      ...events.slice(0, 2),
      { id: "hidden", kind: "user", text: "hidden" },
      { id: "ignored", kind: "assistant", text: "ignored" },
      { id: "blank", kind: "user", text: "\n " },
      { ...events[2]!, turnId: "turn", at: "invalid" },
      events[3]!,
    ], new Map([...anchors, ["blank", "blank"]]), { activeTurnUserEventId: "b", status: "waiting" });
    expect(result).toHaveLength(3);
    expect(result[0]).toMatchObject({ ordinal: 1, timeLabel: "20:51", userSummary: "Hello world", assistantSummary: "Answer", state: "complete" });
    expect(result[1]).toMatchObject({ key: "b", ordinal: 2, anchorRowKey: "rb", turnId: "turn", state: "waiting" });
    expect(result[1]?.timeLabel).toBeUndefined();
    expect(result[2]?.state).toBe("pending");
    expect(deriveChatTurns(events.slice(0, 3), anchors, { status: "working" })[1]?.state).toBe("working");
  });

  it("anchors attachment-only turns on their own row and previews the filename without its host path", () => {
    const [first, second] = deriveChatTurns([
      ...events.slice(0, 2),
      { id: "b", kind: "user", text: "", attachments: [
        { id: "doc", kind: "document", category: "pdf", name: "report.pdf", hostPath: "/private/report.pdf", sizeBytes: 32 },
      ] },
      { id: "reply-2", kind: "assistant", text: "Reviewed" },
    ], anchors, { status: "working" });
    expect(first).toMatchObject({ assistantSummary: "Answer", state: "complete" });
    expect(second).toMatchObject({ anchorRowKey: "rb", userSummary: "report.pdf", assistantSummary: "Reviewed", state: "working" });
  });

  it("only previews plain message text, suppressing receipts, tools and fenced payloads", () => {
    const [turn] = deriveChatTurns([
      events[0]!, events[1]!,
      { id: "last", kind: "assistant", text: "## Done\n`ok`\n```json\n{secret}\n```" },
      { id: "tool", kind: "tool", text: '{"secret":42}' },
      { id: "result", kind: "result", text: "secret" },
      { id: "approval", kind: "assistant", text: "secret", approvalReceipt: { title: "", answer: "secret", denied: false, isSecret: true } },
      { id: "empty", kind: "assistant", text: " " },
    ], anchors);
    expect(turn?.assistantSummary).toBe("Done ok");
    expect(JSON.stringify(turn)).not.toContain("secret");
  });

  it("keeps the last readable reply when tool JSON streams through a message", () => {
    const [turn] = deriveChatTurns([
      events[0]!, events[1]!,
      { id: "json", kind: "assistant", text: '{"name":"shell","arguments":{"token":"secret"}}' },
      { id: "partial", kind: "assistant", text: '[{"tool_call":"secret' },
      { id: "code", kind: "assistant", text: "~~~json\nsecret" },
    ], anchors);
    expect(turn?.assistantSummary).toBe("Answer");
  });

  it("bounds summaries without splitting surrogate pairs", () => {
    const [turn] = deriveChatTurns([
      { ...events[0]!, text: "😀".repeat(100) },
      { ...events[1]!, text: "长".repeat(100) },
    ], anchors);
    expect(turn?.userSummary).toBe("😀".repeat(44) + "…");
    expect(turn?.assistantSummary).toBe("长".repeat(79) + "…");
  });
});

function setup(overrides: Partial<ChatTurnRailProps> = {}, scrollHeight = 1200) {
  const scroller = document.createElement("div");
  Object.defineProperties(scroller, { clientHeight: { value: 400 }, scrollHeight: { value: scrollHeight } });
  const props: ChatTurnRailProps = {
    turns, scrollerRef: { current: scroller }, language: "en", onJumpToTurn: vi.fn(), ...overrides,
  };
  return { ...render(<ChatTurnRail {...props} />), scroller, props };
}

describe("ChatTurnRail", () => {
  it("keeps reading and preview observers attached through tokens and uses the latest offset lookup", () => {
    vi.useFakeTimers();
    const observe = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal("ResizeObserver", class { observe = observe; disconnect = disconnect; });
    const rows = new Map([["ra", 0], ["rb", 4], ["rc", 9]]);
    const { props, rerender, scroller, unmount } = setup({ rowIndexByKey: rows });
    const remove = vi.spyOn(scroller, "removeEventListener");
    const add = vi.spyOn(scroller, "addEventListener");
    const dots = screen.getAllByRole("button");
    fireEvent.mouseEnter(dots[2]!);
    advance(75);
    const tooltip = screen.getByRole("tooltip");
    const lookup = vi.fn(() => 5);
    const jump = vi.fn();
    for (const text of ["a", "an", "answer"]) {
      const streamed = [...turns.slice(0, 2), { ...turns[2]!, assistantSummary: text }];
      rerender(<ChatTurnRail {...props} turns={streamed} rowIndexByKey={new Map(rows)}
        scrollerRef={{ current: scroller }} findIndexAtOffset={() => lookup()} onJumpToTurn={jump} />);
      expect(tooltip).toHaveTextContent(text);
    }
    expect(observe).toHaveBeenCalledTimes(3);
    expect(disconnect).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    fireEvent.click(dots[2]!);
    expect(jump).toHaveBeenCalledWith(expect.objectContaining({ assistantSummary: "answer" }));
    scroller.scrollTop = 430;
    fireEvent.scroll(scroller);
    advance(20);
    expect(lookup).toHaveBeenCalledOnce();
    expect(dots[1]).toHaveAttribute("aria-current", "location");
    unmount();
    expect(disconnect).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenCalledWith("scroll", expect.any(Function));
    remove.mockRestore();
    add.mockRestore();
  });

  it("hides a single turn and localizes navigation and the hover preview", () => {
    vi.useFakeTimers();
    const { rerender, props } = setup({ turns: turns.slice(0, 1), language: "zh-CN" });
    expect(screen.queryByRole("navigation")).toBeNull();
    rerender(<ChatTurnRail {...props} turns={turns} />);
    expect(screen.getByRole("navigation")).toHaveAccessibleName("对话轮次");
    const first = screen.getAllByRole("button")[0]!;
    fireEvent.mouseEnter(first);
    advance(75);
    const preview = screen.getByRole("tooltip");
    for (const value of ["Hello world", "Answer", "1/3", "20:51"]) expect(preview).toHaveTextContent(value);
    fireEvent.mouseLeave(first);
    advance(200);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("delays the first preview, switches immediately and lets the pointer cross to the card", () => {
    vi.useFakeTimers();
    const { props } = setup();
    const [first, second] = screen.getAllByRole("button");
    fireEvent.mouseEnter(first!);
    advance(74);
    expect(screen.queryByRole("tooltip")).toBeNull();
    advance(1);
    const card = screen.getByRole("tooltip");
    expect(card).toHaveTextContent("Hello world");
    fireEvent.mouseLeave(first!);
    advance(100);
    fireEvent.mouseEnter(second!);
    expect(card).toHaveTextContent("Second");
    advance(200);
    expect(card).toBeInTheDocument();
    fireEvent.mouseLeave(second!);
    advance(199);
    fireEvent.mouseEnter(card);
    advance(200);
    expect(card).toBeInTheDocument();
    fireEvent.mouseLeave(card);
    advance(199);
    expect(card).toBeInTheDocument();
    advance(1);
    expect(screen.queryByRole("tooltip")).toBeNull();

    fireEvent.mouseEnter(second!);
    advance(75);
    fireEvent.mouseLeave(second!);
    fireEvent.mouseEnter(screen.getByRole("tooltip"));
    fireEvent.click(screen.getByText("Second"));
    expect(props.onJumpToTurn).toHaveBeenCalledWith(turns[1]);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("cancels brief hovers and clears pending timers on unmount", () => {
    vi.useFakeTimers();
    const { unmount } = setup();
    const first = screen.getAllByRole("button")[0]!;
    fireEvent.mouseEnter(first);
    advance(74);
    fireEvent.mouseLeave(first);
    advance(200);
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.mouseEnter(first);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("roves focus independently of the reading position and activates buttons", () => {
    vi.useFakeTimers();
    const { props } = setup();
    const buttons = screen.getAllByRole("button");
    const first = buttons[0]!;
    fireEvent.mouseEnter(buttons[2]!);
    act(() => first.focus());
    expect(screen.getByRole("tooltip")).toHaveTextContent("Hello world");
    for (const [key, index] of [["ArrowDown", 1], ["End", 2], ["ArrowUp", 1], ["Home", 0]] as const) {
      fireEvent.keyDown(document.activeElement!, { key });
      expect(buttons[index]).toHaveFocus();
      expect(buttons.filter(b => b.tabIndex === 0)).toEqual([buttons[index]]);
      expect(screen.getByRole("tooltip")).toHaveTextContent(turns[index]!.userSummary);
    }
    fireEvent.keyDown(first, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
    advance(200);
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.click(buttons[1]!);
    expect(props.onJumpToTurn).toHaveBeenCalledWith(turns[1]);
  });

  it.each([350, 400, 401])("selects the last turn when %i px of content fits within viewport tolerance", height => {
    setup({}, height);
    const dots = screen.getAllByRole("button");
    expect(dots.filter(dot => dot.hasAttribute("aria-current"))).toEqual([dots[2]]);
  });

  it("coalesces scrolls, corrects for the list origin and selects the tail at bottom", () => {
    let frame!: FrameRequestCallback;
    const raf = vi.fn((fn: FrameRequestCallback) => { frame = fn; return 7; });
    vi.stubGlobal("requestAnimationFrame", raf);
    const lookup = vi.fn((y: number) => Math.floor(y / 100));
    const { scroller, props, rerender } = setup({ rowIndexByKey: new Map([["ra", 0], ["rb", 4], ["rc", 9]]), findIndexAtOffset: lookup });
    const spacer = document.createElement("div");
    spacer.className = "chat-view__virtual-spacer";
    spacer.getBoundingClientRect = () => new DOMRect(0, 40 - scroller.scrollTop, 500, 200);
    scroller.append(spacer);
    scroller.scrollTop = 400;
    fireEvent.scroll(scroller);
    fireEvent.scroll(scroller);
    expect(raf).toHaveBeenCalledTimes(1);
    act(() => frame(0));
    expect(lookup).toHaveBeenLastCalledWith(416);
    expect(screen.getAllByRole("button")[1]).toHaveAttribute("aria-current", "location");
    scroller.scrollTop = 800;
    fireEvent.scroll(scroller);
    act(() => frame(1));
    expect(screen.getAllByRole("button")[2]).toHaveAttribute("aria-current", "location");
    rerender(<ChatTurnRail {...props} turns={[]} />);
    fireEvent.scroll(scroller);
    expect(raf).toHaveBeenCalledTimes(2);
  });

  it("uses mounted user positions above the bottom even with reserved space under the latest turn", () => {
    const { scroller, rerender, props } = setup();
    for (const [id, y] of [["ra", 0], ["rb", 700], ["rc", 900]] as const) {
      const row = document.createElement("div");
      row.dataset.row = id;
      row.getBoundingClientRect = () => new DOMRect(0, y - scroller.scrollTop, 500, 100);
      scroller.append(row);
    }
    scroller.scrollTop = 799;
    rerender(<ChatTurnRail {...props} turns={[...turns]} />);
    expect(screen.getAllByRole("button")[2]).toHaveAttribute("aria-current", "location");
    scroller.scrollTop = 644;
    rerender(<ChatTurnRail {...props} turns={[...turns]} />);
    expect(screen.getAllByRole("button")[1]).toHaveAttribute("aria-current", "location");
  });

  it("centres the preview on its dot and keeps it inside the rail", () => {
    vi.useFakeTimers();
    setup();
    const rail = screen.getByRole("navigation");
    const dots = screen.getAllByRole("button");
    // jsdom has no layout. In a real window three dots float in the middle of a much taller rail.
    const place = (element: Element, y: number, height: number) => {
      element.getBoundingClientRect = () => new DOMRect(4, y, 28, height);
    };
    place(rail, 45, 797);
    place(dots[0]!.parentElement!, 403, 82);
    dots.forEach((dot, index) => place(dot, 417 + index * 18, 18));
    fireEvent.mouseEnter(dots[1]!);
    advance(75);
    const preview = screen.getByRole("tooltip");
    Object.defineProperty(preview, "offsetHeight", { value: 130 });
    const top = () => {
      fireEvent(window, new Event("resize"));
      const parts = preview.style.translate.trim().split(/\s+/u);
      return parseFloat(parts[1] ?? preview.style.top);
    };
    // The dot's centre is at 444. The preview starts from the rail's top, not from the first dot.
    expect(45 + top() + 130 / 2).toBe(444);
    place(dots[1]!, 59, 18);
    expect(top()).toBe(0);
    place(dots[1]!, 810, 18);
    expect(top()).toBe(797 - 130);
  });
});
