// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ipcChannels } from "../../../shared/contracts";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { readActivityState, resetActivityStoreForTests } from "../activity/activity-store";
import { WorkspaceExposure } from "./WorkspaceExposure";

vi.mock("../workbench/surfaces/RightSurfacePanel", () => ({ RightSurfacePanel: () => null }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const baseProps = (): ComponentProps<typeof WorkspaceExposure> => ({
  frontConnectionKey: "left\0right",
  frontTerminalIds: new Set(["s1", "s2"]),
  focusedSessionChatShown: false,
  visibleTerminalRef: { current: undefined },
  acknowledgeSessionCompletion: vi.fn(),
  botMode: false,
  page: false,
  newSession: false,
  dialogsOpen: false,
  sessions: [],
  terminalNotes: {},
  foundDirectories: {},
  mutedPaths: [],
  agentSessionNotify: false,
  language: "en",
  markDailyChatRead: vi.fn(),
});

it("reports split focus and dialog coverage while keeping both connections visible for sizing", () => {
  const send = vi.fn();
  vi.stubGlobal("moshi", { send, invoke: vi.fn().mockResolvedValue(undefined) });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const props = baseProps();
  const { rerender } = render(<WorkspaceExposure {...props} focusedConnectionId="left" />);
  rerender(<WorkspaceExposure {...props} focusedConnectionId="right" />);
  rerender(<WorkspaceExposure {...props} focusedConnectionId="right" dialogsOpen />);
  rerender(<WorkspaceExposure {...props} focusedConnectionId="right" />);
  rerender(<WorkspaceExposure {...props} />);

  expect(send.mock.calls).toEqual(
    ["left", "right", null, "right", null].map((focusedConnectionId) => [
      ipcChannels.terminalFront,
      { connectionIds: ["left", "right"], focusedConnectionId, focused: true, visible: true },
    ]),
  );
});

it("reads the chat in front only while the user can see it", () => {
  resetActivityStoreForTests();
  vi.stubGlobal("moshi", { send: vi.fn(), invoke: vi.fn().mockResolvedValue(undefined) });
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const endedAt = "2027-01-01T04:44:28.000Z";
  const visibleChat: StructuredChatSummary = {
    id: "c1", hostId: "mac", agent: "antigravity", title: "Fix", cwd: "/src", createdAt: endedAt, updatedAt: endedAt,
    status: "idle", lastTurn: { status: "done", endedAt },
  };
  const { rerender } = render(<WorkspaceExposure {...baseProps()} activeChatId="c1" visibleChat={visibleChat} />);
  expect(readActivityState().marks.reads).toEqual({});
  focus.mockReturnValue(true);
  act(() => { window.dispatchEvent(new Event("focus")); });
  expect(readActivityState().marks.reads).toEqual({ "chat:c1": `chat-turn:done:${endedAt}` });
  const next = { ...visibleChat, lastTurn: { status: "done" as const, endedAt: "2027-01-01T05:00:00.000Z" } };
  rerender(<WorkspaceExposure {...baseProps()} activeChatId="c1" visibleChat={next} dialogsOpen />);
  expect(readActivityState().marks.reads).toEqual({ "chat:c1": `chat-turn:done:${endedAt}` });
});
