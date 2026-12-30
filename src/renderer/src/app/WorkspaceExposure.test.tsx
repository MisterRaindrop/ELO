// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ipcChannels } from "../../../shared/contracts";
import { WorkspaceExposure } from "./WorkspaceExposure";

vi.mock("../workbench/surfaces/RightSurfacePanel", () => ({ RightSurfacePanel: () => null }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("reports split focus and dialog coverage while keeping both connections visible for sizing", () => {
  const send = vi.fn();
  vi.stubGlobal("moshi", { send, invoke: vi.fn().mockResolvedValue(undefined) });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const props: ComponentProps<typeof WorkspaceExposure> = {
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
  };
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
