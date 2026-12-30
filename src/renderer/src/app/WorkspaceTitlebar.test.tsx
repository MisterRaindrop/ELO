// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostRecord, SessionRecord, TerminalSplitLayout } from "../../../shared/contracts";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { defaultDisplaySettings } from "../display-settings";
import { splitLeaf } from "../terminal/split-layout";
import { TerminalWorkspacePane, type TerminalWorkspacePaneProps } from "./TerminalWorkspacePane";
import { WorkspaceTitlebar, type WorkspaceTitlebarProps } from "./WorkspaceTitlebar";
import { appCopy } from "./workspace-helpers";

vi.mock("./SessionTerminalView", () => ({
  SessionTerminalView: ({ sessionId }: { sessionId: string }) => <div data-testid={sessionId} />,
}));
afterEach(cleanup);

const host: HostRecord = {
  id: "host", displayName: "dev-vm", address: "dev.test", username: "dev", sshPort: 22,
  preferredTransport: "ssh", authKind: "ssh-agent", createdAt: "", updatedAt: "",
};
const session: SessionRecord = {
  id: "shell", hostId: host.id, provider: "tmux", remoteSessionId: "shell-1", runtimeState: "idle", cwd: "/work/elo/",
};
const chat: StructuredChatSummary = {
  id: "chat", hostId: "local", agent: "claude", title: "Review", cwd: "C:\\work\\cloudberry\\", status: "idle", createdAt: "",
};

function titlebarProps(): WorkspaceTitlebarProps {
  return {
    language: "zh-CN", copy: appCopy["zh-CN"], showSidebarToggle: false,
    hostsById: new Map([[host.id, host], [chat.hostId, { ...host, id: chat.hostId, displayName: "Mac" }]]),
    sessionsById: new Map([[session.id, session]]), sessionNames: new Map([[session.id, "Build"]]),
    structuredChats: [chat], selectedSessionId: session.id, activeTerminalSessionId: session.id,
    terminalTabs: [session], chatTabs: [chat.id], boardShown: false, surfacePanelOpen: false,
    onSplitTerminalPane: vi.fn(), onToggleSurfacePanel: vi.fn(),
  };
}

describe("WorkspaceTitlebar", () => {
  it("shows one context bar with explicit labels and nonzero changes, even with legacy tabs", () => {
    const props = titlebarProps();
    const { container, rerender } = render(
      <WorkspaceTitlebar {...props} activeHostName="vm-2" activeRepoName="api" activeBranch="feature/ui"
        diffStats={{ added: 84, removed: 19 }} />,
    );
    const bar = container.querySelector("header.workspace__titlebar--v6")!;
    expect(Array.from(bar.querySelectorAll(".workspace-breadcrumb > span"), (part) => part.textContent))
      .toEqual(["vm-2", "/", "api", "/", "feature/ui", "/", "Build", "+84−19"]);
    expect(bar.querySelector(".workspace-breadcrumb__branch svg")).not.toBeNull();
    expect(container.querySelector(".workspace__tabs, [role=tablist]")).toBeNull();
    // Collapsed state keeps only ⋮ More actions, quick flip, and right surface toggle.
    expect(screen.getAllByRole("button")).toHaveLength(3);

    rerender(<WorkspaceTitlebar {...props} diffStats={{ added: 0, removed: 0 }} />);
    expect(bar.querySelector(".workspace-breadcrumb__diff")).toBeNull();
    rerender(<WorkspaceTitlebar {...props} diffStats={{ added: 0, removed: 3 }} />);
    expect(bar.querySelector(".workspace-breadcrumb__diff")?.textContent).toBe("+0−3");
  });

  it("prefers the active chat, falls back to the selected session and handles missing paths", () => {
    const props = titlebarProps();
    const { container, rerender } = render(<WorkspaceTitlebar {...props} activeChatId={chat.id} />);
    const breadcrumb = container.querySelector(".workspace-breadcrumb")!;
    expect(breadcrumb.textContent).toBe("Mac/cloudberry");
    rerender(<WorkspaceTitlebar {...props} activeChatId={chat.id} structuredChats={[{ ...chat, cwd: "" }]} />);
    expect(breadcrumb.textContent).toBe("Mac/Review");
    rerender(<WorkspaceTitlebar {...props} activeChatId="missing" />);
    expect(breadcrumb.textContent).toBe("dev-vm/elo/Build");
    rerender(<WorkspaceTitlebar {...props} sessionsById={new Map([[session.id, { ...session, cwd: undefined }]])} />);
    expect(breadcrumb.textContent).toBe("dev-vm/Build");
    expect(breadcrumb.querySelector("svg.elo-brand-icon")).toBeNull();
    rerender(<WorkspaceTitlebar {...props} selectedSessionId={undefined} />);
    expect(breadcrumb.textContent).toBe("");
    rerender(<WorkspaceTitlebar {...props} selectedSessionId={undefined} showSidebarToggle sidebarToggle={<button>Expand</button>} />);
    expect(breadcrumb.textContent).toBe("ELO");
    const placeholder = breadcrumb.querySelector(".workspace-breadcrumb__placeholder")!;
    expect(placeholder.querySelector('svg.elo-brand-icon[width="16"] + span')?.textContent).toBe("ELO");
  });

  it("identifies same-directory terminals by name and only offers close-view on a single terminal", () => {
    const other = { ...session, id: "second" };
    const close = vi.fn();
    const title = "重构开发终端".repeat(10);
    const props = {
      ...titlebarProps(), onCloseActiveSession: close, activeRepoName: "elo", activeBranch: "main",
      sessionsById: new Map([[session.id, session], [other.id, other]]),
      sessionNames: new Map([[session.id, title], [other.id, "Test"]]),
    };
    const { rerender } = render(<WorkspaceTitlebar {...props} sidebarVisible={false} />);
    expect(screen.getByTitle(title).className).toBe("workspace-breadcrumb__session");
    rerender(<WorkspaceTitlebar {...props} selectedSessionId={other.id} activeTerminalSessionId={other.id} />);
    expect(screen.queryByTitle(title)).toBeNull();
    expect(screen.getByText("Test")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /关闭会话视图/ }));
    expect(close).toHaveBeenCalledExactlyOnceWith(other.id);
    rerender(<WorkspaceTitlebar {...props} splitActive />);
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    expect(screen.queryByRole("menuitem", { name: /关闭会话视图/ })).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    rerender(<WorkspaceTitlebar {...props} activeChatId={chat.id} />);
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    expect(screen.queryByRole("menuitem", { name: /关闭会话视图/ })).toBeNull();
  });

  it("flips a single icon button in place between chat and terminal", () => {
    const props = { ...titlebarProps(), activeChatId: chat.id, onFlipSurface: vi.fn() };
    const { rerender } = render(<WorkspaceTitlebar {...props} surfaceViewMode="chat" />);
    const flip = screen.getByRole("button", { name: "切到终端" });
    expect(flip.title).toBe("切到终端 (⇧⌘J)");
    expect(flip.querySelector('svg[width="15"] path')).not.toBeNull();
    expect(screen.queryByRole("button", { name: "切回对话" })).toBeNull();
    expect(screen.queryByText(/^(对话|>_ 终端)$/)).toBeNull();
    fireEvent.click(flip);

    rerender(<WorkspaceTitlebar {...props} surfaceViewMode="terminal" />);
    expect(screen.getByRole("button", { name: "切回对话" })).toBe(flip);
    expect(flip.title).toBe("切回对话 (⇧⌘J)");
    expect(flip.querySelector('svg[width="15"] path')).not.toBeNull();
    expect(screen.queryByRole("button", { name: "切到终端" })).toBeNull();
    expect(screen.queryByText(/^(对话|>_ 终端)$/)).toBeNull();
    fireEvent.click(flip);
    expect(props.onFlipSurface).toHaveBeenCalledTimes(2);
  });

  it("infers the surface and disables unavailable or busy flips", () => {
    const props = { ...titlebarProps(), language: "en" as const, copy: appCopy.en };
    const { rerender } = render(<WorkspaceTitlebar {...props} />);
    expect(screen.getByTitle<HTMLButtonElement>("Switch to chat (⇧⌘J)").disabled).toBe(true);
    const onFlipSurface = vi.fn();
    rerender(<WorkspaceTitlebar {...props} activeChatId={chat.id} onFlipSurface={onFlipSurface} canFlipSurface={false} />);
    const flip = screen.getByTitle<HTMLButtonElement>("Switch to terminal (⇧⌘J)");
    expect(flip.disabled).toBe(true);
    rerender(<WorkspaceTitlebar {...props} activeChatId={chat.id} onFlipSurface={onFlipSurface} flipBusy />);
    expect(flip.disabled).toBe(true);
    expect(flip.getAttribute("aria-busy")).toBe("true");
    fireEvent.click(flip);
    expect(onFlipSurface).not.toHaveBeenCalled();
  });

  it("folds floating Chat and vertical split into the More menu and moves Surface toggle out when open", () => {
    const props = { ...titlebarProps(), onToggleFloatingChat: vi.fn() };
    const { rerender } = render(<WorkspaceTitlebar {...props} floatingChatOpen splitActive surfacePanelOpen={false} />);
    const drawer = screen.getByRole("button", { name: "右侧 Surface 工作台", pressed: false });
    expect(drawer.title).toBe("右侧 Surface 工作台");
    fireEvent.click(drawer);
    expect(props.onToggleSurfacePanel).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    const floating = screen.getByRole("menuitemcheckbox", { name: /浮动 Chat 窗口/, checked: true });
    const split = screen.getByTestId<HTMLButtonElement>("titlebar-split-right");
    expect(floating.title).toBe("浮动 Chat 窗口 (⌘;)");
    expect(split.title.match(/⌘D/g)).toHaveLength(1);
    fireEvent.click(floating);
    expect(props.onToggleFloatingChat).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    fireEvent.click(screen.getByTestId("titlebar-split-right"));
    expect(props.onSplitTerminalPane).toHaveBeenCalledWith("vertical");

    // When right panel is open, its toggle moves to the expanded right panel header.
    rerender(<WorkspaceTitlebar {...props} surfacePanelOpen activeTerminalSessionId={undefined} />);
    expect(screen.queryByRole("button", { name: "右侧 Surface 工作台" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    expect(screen.getByTestId<HTMLButtonElement>("titlebar-split-right").disabled).toBe(true);
    expect(screen.getByRole("menuitemcheckbox", { name: /浮动 Chat 窗口/ }).getAttribute("aria-checked")).toBe("false");
  });

  it("keeps the sidebar toggle and hides voice on the board", () => {
    const props = { ...titlebarProps(), sidebarToggle: <button>Sidebar</button>, voiceButton: <button>Voice</button> };
    const { rerender } = render(<WorkspaceTitlebar {...props} showSidebarToggle />);
    expect(screen.getByText("Sidebar").closest(".workspace__titlebar-left")).not.toBeNull();
    expect(screen.getByText("Voice").closest(".workspace__titlebar-actions")).not.toBeNull();
    rerender(<WorkspaceTitlebar {...props} boardShown />);
    expect(screen.queryByText("Sidebar")).toBeNull();
    expect(screen.queryByText("Voice")).toBeNull();
  });
});

it("keeps the same terminal mounted and shows operable headers only while split", () => {
  const other = { ...session, id: "second", remoteSessionId: "shell-2" };
  const layout: TerminalSplitLayout = {
    root: splitLeaf({ type: "leaf", leafId: session.id }, session.id, other.id, "vertical"),
    activeLeafId: session.id,
  };
  const props = {
    openedSessions: [session], sessionsById: new Map([[session.id, session], [other.id, other]]),
    sessionNames: new Map([[session.id, "Build"], [other.id, "Test"]]), hostsById: new Map([[host.id, host]]),
    mode: "terminal", activeTerminalSessionId: session.id, frontTerminalSessionId: session.id,
    terminalLayouts: {}, paneTabs: {}, setTerminalLayouts: vi.fn(), switching: new Set(), endedSessions: new Set(),
    connectionIds: {}, terminalNotes: {}, foundDirectories: {}, terminalErrors: {}, parkedTerminals: {},
    takeoverGuard: { takeover: () => undefined }, terminalsToRestore: { current: new Set() },
    displaySettings: defaultDisplaySettings, language: "en", copy: appCopy.en,
    splitTerminalPane: vi.fn(), requestClosePane: vi.fn(),
  } as unknown as TerminalWorkspacePaneProps;
  const { container, rerender } = render(<TerminalWorkspacePane {...props} />);
  const terminal = screen.getByTestId(session.id);
  expect(container.querySelector(".pane-head")).toBeNull();

  rerender(<TerminalWorkspacePane {...props} openedSessions={[session, other]} paneTabs={{ [other.id]: session.id }}
    terminalLayouts={{ [session.id]: layout }} frontLayout={layout} />);
  expect(screen.getByTestId(session.id)).toBe(terminal);
  const headers = container.querySelectorAll<HTMLElement>("header.pane-head.pane-head--split");
  expect(headers).toHaveLength(2);
  expect(within(headers[0]).getByText("Build")).toBeTruthy();
  const second = within(headers[1]);
  expect(second.getByText("Test")).toBeTruthy();
  expect(second.getByText("Idle")).toBeTruthy();
  fireEvent.click(second.getByRole("button", { name: "Split right" }));
  fireEvent.click(second.getByRole("button", { name: "Split down" }));
  fireEvent.click(second.getByRole("button", { name: "Close pane" }));
  expect(props.splitTerminalPane).toHaveBeenCalledWith("vertical", other.id);
  expect(props.splitTerminalPane).toHaveBeenCalledWith("horizontal", other.id);
  expect(props.requestClosePane).toHaveBeenCalledWith(other.id);

  rerender(<TerminalWorkspacePane {...props} />);
  expect(container.querySelector(".pane-head")).toBeNull();
  expect(screen.getByTestId(session.id)).toBe(terminal);
});
