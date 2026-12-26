// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Language, SessionRecord, TerminalSplitLayout } from "../../../shared/contracts";
import { defaultDisplaySettings } from "../display-settings";
import { splitLeaf } from "../terminal/split-layout";
import { TerminalWorkspacePane, type TerminalWorkspacePaneProps } from "./TerminalWorkspacePane";
import { appCopy } from "./workspace-helpers";

vi.mock("./SessionTerminalView", () => ({
  SessionTerminalView: ({ sessionId }: { sessionId: string }) => <div data-testid={sessionId} />,
}));
afterEach(cleanup);

function fixture(language: Language, split: boolean): TerminalWorkspacePaneProps {
  const sessions: SessionRecord[] = (split ? ["main", "right", "lower"] : ["main"]).map((id) => ({
    id, hostId: "local", provider: "tmux", remoteSessionId: id, runtimeState: "idle", cwd: "/work/project",
  }));
  const layout: TerminalSplitLayout = {
    root: splitLeaf(splitLeaf({ type: "leaf", leafId: "main" }, "main", "right", "vertical"), "right", "lower", "horizontal"),
    activeLeafId: "right",
  };
  return {
    openedSessions: sessions, sessionsById: new Map(sessions.map((s) => [s.id, s])),
    sessionNames: new Map(sessions.map((s) => [s.id, "TrackA-长标题".repeat(6) + s.id])),
    hostsById: new Map(), paneTabs: { right: "main", lower: "main" }, mode: "terminal",
    activeTerminalSessionId: "main", frontTerminalSessionId: "main",
    terminalLayouts: split ? { main: layout } : {}, frontLayout: split ? layout : undefined,
    setTerminalLayouts: vi.fn(), switching: new Set(), endedSessions: new Set(),
    connectionIds: {}, terminalErrors: {}, terminalNotes: {}, foundDirectories: {}, parkedTerminals: {},
    terminalsToRestore: { current: new Set() }, takeoverGuard: { takeover: () => undefined },
    displaySettings: defaultDisplaySettings, language, copy: appCopy[language],
    splitTerminalPane: vi.fn(), requestClosePane: vi.fn(),
  } as unknown as TerminalWorkspacePaneProps;
}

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
