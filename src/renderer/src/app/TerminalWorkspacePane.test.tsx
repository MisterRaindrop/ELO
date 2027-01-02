// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Language, SessionRecord, TerminalSplitLayout } from "../../../shared/contracts";
import { defaultDisplaySettings } from "../display-settings";
import * as layout from "../terminal/split-layout";
import { SessionRuntimeContext, SessionRuntimeStore } from "./session-runtime";
import { TerminalWorkspacePane, type TerminalWorkspacePaneProps } from "./TerminalWorkspacePane";
import { appCopy } from "./workspace-helpers";

const failed = vi.hoisted(() => new Set<string>());
vi.mock("./SessionTerminalView", () => ({
  SessionTerminalView: ({
    sessionId,
    recoveryActive,
    parked,
  }: {
    sessionId: string;
    recoveryActive: boolean;
    parked?: boolean;
  }) => {
    if (failed.has(sessionId)) throw new Error("Failed to initialize terminal");
    return <div data-testid={sessionId} data-foreground={recoveryActive} data-parked={!!parked} />;
  },
}));
afterEach(() => {
  failed.clear();
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function fixture(language: Language, split: boolean): TerminalWorkspacePaneProps {
  const sessions: SessionRecord[] = (split ? ["main", "right", "lower"] : ["main"]).map((id) => ({
    id,
    hostId: "local",
    provider: "tmux",
    remoteSessionId: id,
    runtimeState: "idle",
    cwd: "/work/project",
  }));
  const frontLayout: TerminalSplitLayout = {
    root: layout.splitLeaf(
      layout.splitLeaf({ type: "leaf", leafId: "main" }, "main", "right", "vertical"),
      "right",
      "lower",
      "horizontal",
    ),
    activeLeafId: "right",
  };
  return {
    openedSessions: sessions,
    sessionsById: new Map(sessions.map((s) => [s.id, s])),
    sessionNames: new Map(sessions.map((s) => [s.id, "TrackA-长标题".repeat(6) + s.id])),
    hostsById: new Map(),
    paneTabs: { right: "main", lower: "main" },
    mode: "terminal",
    activeTerminalSessionId: "main",
    frontTerminalSessionId: "main",
    terminalLayouts: split ? { main: frontLayout } : {},
    frontLayout: split ? frontLayout : undefined,
    setTerminalLayouts: vi.fn(),
    switching: new Set(),
    endedSessions: new Set(),
    connectionIds: {},
    terminalErrors: {},
    terminalNotes: {},
    foundDirectories: {},
    parkedTerminals: {},
    terminalSubscriptionGenerations: { current: new Map() },
    takeoverGuard: { takeover: () => undefined },
    displaySettings: defaultDisplaySettings,
    language,
    copy: appCopy[language],
    splitTerminalPane: vi.fn(),
    requestClosePane: vi.fn(),
  } as unknown as TerminalWorkspacePaneProps;
}

it("limits recovery to foreground panes even if the mode remains terminal behind a chat", () => {
  const props = fixture("en", true);
  const { rerender } = render(<TerminalWorkspacePane {...props} />);
  const visible = () =>
    props.openedSessions.filter(({ id }) => screen.getByTestId(id).dataset.foreground === "true").map(({ id }) => id);
  expect(visible()).toEqual(["main", "right", "lower"]);
  rerender(<TerminalWorkspacePane {...props} frontTerminalSessionId={undefined} frontLayout={undefined} />);
  expect(visible()).toEqual([]);
  const expanded = { ...props.frontLayout!, expandedLeafId: "lower" };
  rerender(<TerminalWorkspacePane {...props} terminalLayouts={{ main: expanded }} frontLayout={expanded} />);
  expect(visible()).toEqual(["lower"]);
});

it("retries a failed live pane without taking down its siblings", () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const props = fixture("en", true);
  props.connectionIds = { main: "a", right: "b" };
  const { rerender } = render(<TerminalWorkspacePane {...props} />);
  const main = screen.getByTestId("main");
  failed.add("right");
  rerender(<TerminalWorkspacePane {...props} />);
  expect(screen.getByRole("alert").textContent).toContain("Failed to initialize terminal");
  expect(screen.getByTestId("main")).toBe(main);
  failed.clear();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(screen.getByTestId("right").dataset.foreground).toBe("true");
  expect(screen.getByTestId("main")).toBe(main);
});

it.each(["en", "zh-CN"] as const)("splits a single terminal down directly with the mouse in %s", (language) => {
  const props = fixture(language, false);
  render(<TerminalWorkspacePane {...props} />);
  fireEvent.click(screen.getByRole("button", { name: language === "en" ? "Split down" : "向下分屏" }));
  expect(props.splitTerminalPane).toHaveBeenCalledExactlyOnceWith("horizontal", "main");
});

it("preserves full titles and addresses the lower-right pane independently of the focused pane", () => {
  const props = fixture("zh-CN", true);
  render(<TerminalWorkspacePane {...props} />);
  const pane = screen.getByTestId("lower").closest("section")!;
  const name = props.sessionNames.get("lower")!;
  expect(within(pane).getByText(name).title).toBe(name);
  expect(pane.querySelector(".terminal-workspace__pane-actions [data-terminal-history-slot]")).toBeTruthy();
  fireEvent.click(within(pane).getByRole("button", { name: "关闭分格" }));
  expect(props.requestClosePane).toHaveBeenCalledExactlyOnceWith("lower");
  expect(props.splitTerminalPane).not.toHaveBeenCalled();
});

it("computes one layout per preview, isolates activity changes and commits only the final tree", () => {
  const rects = vi.spyOn(layout, "paneRects");
  const sessions: SessionRecord[] = ["a", "b"].map((id) => ({
    id,
    remoteSessionId: id,
    hostId: "h",
    provider: "tmux",
    runtimeState: "idle",
  }));
  const frontLayout: TerminalSplitLayout = {
    activeLeafId: "a",
    root: layout.splitLeaf({ type: "leaf", leafId: "a" }, "a", "b", "vertical"),
  };
  const setTerminalLayouts = vi.fn();
  const props = {
    mode: "terminal",
    activeTerminalSessionId: "a",
    frontTerminalSessionId: "a",
    frontLayout,
    terminalLayouts: { a: frontLayout },
    setTerminalLayouts,
    openedSessions: sessions,
    sessionsById: new Map(sessions.map((session) => [session.id, session])),
    sessionNames: new Map(),
    hostsById: new Map(),
    paneTabs: { a: "a", b: "a" },
    endedSessions: new Set(),
    switching: new Set(),
    connectionIds: {},
    terminalErrors: {},
    terminalNotes: {},
    foundDirectories: {},
    displaySettings: { terminalInactivePaneDim: 0.1, terminalDividerThickness: 4 },
    language: "en",
    copy: {},
    takeoverGuard: { takeover: () => undefined },
    parkedTerminals: {},
    layoutDragging: { current: false },
  } as unknown as TerminalWorkspacePaneProps;
  const store = new SessionRuntimeStore();
  const view = render(
    <SessionRuntimeContext.Provider value={store}>
      <TerminalWorkspacePane {...props} />
    </SessionRuntimeContext.Provider>,
  );
  expect(rects).toHaveBeenCalledOnce();
  act(() => store.setState("b", "working"));
  expect(view.getByText("Working")).toBeTruthy();
  expect(rects).toHaveBeenCalledOnce();

  let draw: FrameRequestCallback | undefined;
  vi.stubGlobal("PointerEvent", MouseEvent);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    draw = callback;
    return 1;
  });
  const divider = view.getByRole("separator");
  Object.assign(divider, { setPointerCapture: vi.fn(), hasPointerCapture: () => false });
  divider.parentElement!.getBoundingClientRect = () => new DOMRect(0, 0, 1000, 500);
  fireEvent.pointerDown(divider, { button: 0 });
  for (const x of [550, 650, 720]) fireEvent.pointerMove(divider, { clientX: x });
  act(() => draw?.(0));
  expect(rects).toHaveBeenCalledTimes(2);
  expect(view.container.querySelector<HTMLElement>(".terminal-workspace--pane")!.style.width).toContain("72%");
  expect(setTerminalLayouts).not.toHaveBeenCalled();
  fireEvent.pointerUp(divider);
  expect(setTerminalLayouts).toHaveBeenCalledOnce();
  const commit = setTerminalLayouts.mock.calls[0][0];
  expect(commit(props.terminalLayouts).a.root.ratio).toBe(0.72);
  // A pane added elsewhere while dragging must survive the stale pointer-up.
  const changed = { a: { ...frontLayout, root: layout.splitLeaf(frontLayout.root, "a", "c", "horizontal") } };
  expect(commit(changed)).toBe(changed);
});

it("retains a parked delivery for 24h and protects a busy grid until it actually goes idle", () => {
  vi.useFakeTimers();
  try {
    const props = fixture("en", true);
    const store = new SessionRuntimeStore();
    props.connectionIds = { main: "a", right: "b", lower: "c" };
    const tab = (hidden: boolean) => (
      <SessionRuntimeContext.Provider value={store}>
        <TerminalWorkspacePane
          {...props}
          frontTerminalSessionId={hidden ? undefined : "main"}
          parkedTerminals={hidden ? props.connectionIds : {}}
        />
      </SessionRuntimeContext.Provider>
    );
    const pane = render(tab(false));
    const main = screen.getByTestId("main");
    const right = screen.getByTestId("right");
    act(() => store.setState("right", "working"));
    pane.rerender(tab(true));
    act(() => vi.advanceTimersByTime(86400000 - 1));
    expect(main.dataset.parked).toBe("false");
    act(() => vi.advanceTimersByTime(1));
    expect(main.dataset.parked).toBe("true");
    expect(right.dataset.parked).toBe("false");
    act(() => store.setState("right", "idle"));
    expect(right.dataset.parked).toBe("true");
    pane.rerender(tab(false));
    expect(screen.getByTestId("main").dataset.parked).toBe("false");
  } finally {
    vi.useRealTimers();
  }
});

it("enforces the grid limit before App's standard 24-hour parking hint, skipping working panes", () => {
  const props = fixture("en", false);
  const sessions = Array.from(
    { length: 25 },
    (_, i): SessionRecord => ({
      ...props.openedSessions[0],
      id: String(i),
      runtimeState: i === 0 ? "working" : "idle",
    }),
  );
  props.openedSessions = sessions;
  props.sessionsById = new Map(sessions.map((s) => [s.id, s]));
  props.connectionIds = Object.fromEntries(sessions.map((s) => [s.id, "run-" + s.id]));
  const tab = (id: string) => (
    <TerminalWorkspacePane {...props} activeTerminalSessionId={id} frontTerminalSessionId={id} />
  );
  const pane = render(tab("24"));
  const parked = () => sessions.filter((s) => screen.getByTestId(s.id).dataset.parked === "true").map((s) => s.id);
  expect(parked()).toEqual(["1"]);
  pane.rerender(tab("1"));
  expect(parked()).toEqual(["2"]);
  expect(screen.getByTestId("1").dataset.foreground).toBe("true");
});
