// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { useEffect, useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ipcChannels, type HostWorkbenchState } from "../../../shared/contracts";
import { buildReviewPrompt } from "./ReviewSidebar";
import { WorkbenchShell } from "./WorkbenchShell";
import {
  addWorkbenchItemToStack,
  createDefaultWorkbench,
  ensureSessionTerminal,
  openWorkbenchItem,
  stackWorkbenchItems,
} from "./workbench-state";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Harness({ initial, onSendReviewToSession, onOpenInVSCode, voiceContent }: {
  initial: HostWorkbenchState;
  onSendReviewToSession?(sessionId: string, prompt: string): Promise<void>;
  onOpenInVSCode?(path: string): Promise<void>;
  voiceContent?: React.ReactNode;
}): React.JSX.Element {
  const [state, setState] = useState(initial);
  return (
    <WorkbenchShell
      state={state}
      hostName="host-b"
      language="zh-CN"
      loading={false}
      terminalContent={<div>terminal-content</div>}
      voiceContent={voiceContent}
      explorerState={{
        loading: false,
        requestedPath: "/srv/project",
        listing: {
          path: "/srv/project",
          parentPath: "/srv",
          entries: [{
            name: "README.md",
            path: "/srv/project/README.md",
            kind: "file",
            symbolicLink: false,
            size: 80,
          }],
        },
      }}
      gitState={{
        loading: false,
        requestedDirectory: "/srv/project",
        status: {
          directory: "/srv/project",
          repositoryPath: "/srv/project",
          branch: "main",
          detached: false,
          changes: [],
          commits: [],
        },
      }}
      reviewSessionName="moshi-3"
      reviewSessionConnected
      onSendReviewToSession={onSendReviewToSession}
      onOpenInVSCode={onOpenInVSCode}
      onChange={setState}
    />
  );
}

describe("WorkbenchShell", () => {
  it("keeps the terminal mounted across loading, restored state, and no-Session state", () => {
    const mount = vi.fn();
    const unmount = vi.fn();
    function TerminalProbe(): React.JSX.Element {
      useEffect(() => {
        mount();
        return () => unmount();
      }, []);
      return <div data-testid="terminal-probe">connected terminal</div>;
    }
    const terminalContent = <TerminalProbe />;
    const initial = ensureSessionTerminal(createDefaultWorkbench("host-1"), "session-1", "moshi-3");
    const renderShell = (state: HostWorkbenchState | undefined, loading: boolean): React.JSX.Element => (
      <WorkbenchShell
        state={state}
        language="zh-CN"
        loading={loading}
        terminalContent={terminalContent}
        onChange={() => undefined}
      />
    );
    const { rerender } = render(renderShell(undefined, true));
    const terminalNode = screen.getByTestId("terminal-probe");
    expect(mount).toHaveBeenCalledTimes(1);

    rerender(renderShell(initial, false));
    expect(screen.getByTestId("terminal-probe")).toBe(terminalNode);
    expect(mount).toHaveBeenCalledTimes(1);
    expect(unmount).not.toHaveBeenCalled();

    rerender(renderShell(undefined, false));
    expect(screen.getByTestId("terminal-probe")).toBe(terminalNode);
    expect(mount).toHaveBeenCalledTimes(1);
    expect(unmount).not.toHaveBeenCalled();
  });

  it("uses a dedicated full-width grid area for the no-Session state", () => {
    render(
      <WorkbenchShell
        state={undefined}
        language="zh-CN"
        loading={false}
        terminalContent={<div>cached-terminal</div>}
        onChange={() => undefined}
      />,
    );

    const shell = screen.getByText("选择一个 Session 开始工作").closest(".workbench-shell");
    const empty = shell?.querySelector<HTMLElement>(":scope > .workbench-empty");
    expect(shell?.classList.contains("workbench-shell--empty")).toBe(true);
    expect(empty).toBeTruthy();
    expect(empty?.parentElement).toBe(shell);
  });

  it("shows the shared Explorer/Git sidebar and toggles the second editor pane", () => {
    const initial = ensureSessionTerminal(createDefaultWorkbench("host-1"), "session-1", "moshi-3");
    render(<Harness initial={initial} />);

    fireEvent.click(screen.getByRole("button", { name: "资源管理器" }));
    expect(screen.getByText("README.md")).toBeTruthy();
    expect(screen.getByText("host-b")).toBeTruthy();
    const sidebarResizer = screen.getByRole("separator", { name: "调整侧栏宽度" });
    fireEvent.keyDown(sidebarResizer, { key: "ArrowLeft" });
    expect(sidebarResizer.getAttribute("aria-valuenow")).toBe("320");
    fireEvent.click(screen.getByRole("button", { name: "切换侧栏位置" }));
    expect(document.querySelector(".workbench-shell--sidebar-left")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Git" }));
    expect(screen.getByText("main")).toBeTruthy();
    expect(screen.getByText("工作区没有更改")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    expect(screen.getByText("先打开一个 Git Diff，再添加 Review 评论。")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "隐藏工具栏" }));
    expect(screen.queryByRole("button", { name: "资源管理器" })).toBeNull();
    expect(document.querySelector(".workbench-shell--activity-hidden")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "显示工具栏" }));
    expect(screen.getByRole("button", { name: "资源管理器" })).toBeTruthy();

    const splitButton = screen.getByRole("button", { name: "打开双分栏" });
    expect(splitButton.getAttribute("aria-pressed")).toBe("false");
    expect(splitButton.querySelector("line")).toBeNull();
    fireEvent.click(splitButton);
    expect(screen.getAllByRole("tablist")).toHaveLength(2);
    const unsplitButton = screen.getByRole("button", { name: "取消分栏" });
    expect(unsplitButton.getAttribute("aria-pressed")).toBe("true");
    expect(unsplitButton.querySelector("line")).toBeTruthy();
  });

  it("opens voice as a persistent sidebar while keeping the terminal mounted", () => {
    const initial = ensureSessionTerminal(createDefaultWorkbench("host-1"), "session-1", "moshi-3");
    const { container } = render(<Harness initial={initial} voiceContent={<div>voice-sidebar-content</div>} />);

    expect(screen.getByText("terminal-content")).toBeTruthy();
    expect(screen.getByText("voice-sidebar-content")).toBeTruthy();
    expect(screen.getByText("voice-sidebar-content").closest("aside")?.hasAttribute("hidden")).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "语音讨论" }));
    expect(screen.getByText("terminal-content")).toBeTruthy();
    expect(screen.getByText("voice-sidebar-content").closest("aside")?.hasAttribute("hidden")).toBe(false);
    expect(container.querySelector(".workbench-sidebar--voice")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "资源管理器" }));
    expect(screen.getByText("voice-sidebar-content")).toBeTruthy();
    expect(screen.getByText("README.md")).toBeTruthy();
    expect(container.querySelector(".workbench-sidebar--voice")).toBeNull();
  });

  it("opens the current Git project root in VS Code", async () => {
    const open = vi.fn().mockResolvedValue(undefined);
    const initial = ensureSessionTerminal(createDefaultWorkbench("host-1"), "session-1", "moshi-3");
    render(<Harness initial={initial} onOpenInVSCode={open} />);

    fireEvent.click(screen.getByRole("button", { name: "资源管理器" }));
    fireEvent.click(screen.getByRole("button", { name: "在 VS Code 中打开" }));

    await waitFor(() => expect(open).toHaveBeenCalledWith("/srv/project"));
  });

  it("copies the complete sidebar path on double-click and keeps its text selectable", async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("moshi", { invoke });
    const fullPath = "/Users/example/workspace/very-long-project-name";
    const base = ensureSessionTerminal(createDefaultWorkbench("host-1"), "session-1", "moshi-3");
    const initial = { ...base, toolSidebar: { ...base.toolSidebar, explorerPath: fullPath } };
    render(<Harness initial={initial} />);

    fireEvent.click(screen.getByRole("button", { name: "资源管理器" }));
    const path = screen.getByText(fullPath, { selector: ".workbench-sidebar__path-text" });
    expect(path.getAttribute("title")).toContain(fullPath);

    const range = document.createRange();
    range.setStart(path.firstChild!, 7);
    range.setEnd(path.firstChild!, 15);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    expect(selection?.toString()).toBe(fullPath.slice(7, 15));

    fireEvent.doubleClick(path);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, { text: fullPath }));
    expect(screen.getByRole("status").textContent).toBe("已复制完整路径");
  });

  it("opens a stack menu with members and closes tabs to the right", () => {
    let initial = ensureSessionTerminal(createDefaultWorkbench("host-1"), "session-1", "moshi-3");
    initial = openWorkbenchItem(initial, { id: "file:a", kind: "file", title: "a.cpp" });
    initial = openWorkbenchItem(initial, { id: "file:b", kind: "file", title: "b.md" });
    initial = stackWorkbenchItems(initial, "file:b", "file:a");
    initial = openWorkbenchItem(initial, { id: "file:c", kind: "file", title: "c.sql" });
    render(<Harness initial={initial} />);

    const tab = screen.getByRole("tab", { name: /a\.cpp/ });
    tab.focus();
    fireEvent.contextMenu(tab);
    expect(screen.getByRole("menu")).toContainElement(document.activeElement as HTMLElement);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(tab).toHaveFocus();
    fireEvent.contextMenu(tab);
    expect(screen.getAllByRole("menuitem", { name: /b\.md/ })).toHaveLength(2);
    fireEvent.click(screen.getByRole("menuitem", { name: "关闭右侧标签" }));

    expect(screen.queryByRole("tab", { name: /c\.sql/ })).toBeNull();
    expect(screen.getByRole("tab", { name: /a\.cpp/ })).toBeTruthy();
  });

  it("renames a stack in its tab on double-click: ⏎ saves, Esc cancels, focus returns to the tab", async () => {
    // Electron has no window.prompt: it returns nothing, so a prompt-based rename never happened.
    vi.stubGlobal("prompt", () => null);
    let initial = createDefaultWorkbench("host-1");
    initial = openWorkbenchItem(initial, { id: "file:a", kind: "file", title: "a.cpp" });
    initial = openWorkbenchItem(initial, { id: "file:b", kind: "file", title: "b.md" });
    initial = stackWorkbenchItems(initial, "file:b", "file:a");
    render(<Harness initial={initial} />);

    fireEvent.doubleClick(screen.getByRole("tab", { name: "a.cpp" }));
    const field = screen.getByRole("textbox", { name: "堆栈名称" }) as HTMLInputElement;
    expect(field).toHaveFocus();
    expect(field.value).toBe("a.cpp");
    fireEvent.change(field, { target: { value: "后端" } });
    fireEvent.keyDown(field, { key: "Enter" });
    const renamed = screen.getByRole("tab", { name: "后端" });
    await waitFor(() => expect(renamed).toHaveFocus());

    fireEvent.doubleClick(renamed);
    fireEvent.change(screen.getByRole("textbox", { name: "堆栈名称" }), { target: { value: "不要" } });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "堆栈名称" }), { key: "Escape" });
    expect(screen.getByRole("tab", { name: "后端" })).toBeTruthy();
    await waitFor(() => expect(screen.getByRole("tab", { name: "后端" })).toHaveFocus());
  });

  it("renders up to three overlapping heads for a stacked tab", () => {
    let initial = createDefaultWorkbench("host-1");
    initial = openWorkbenchItem(initial, { id: "file:a", kind: "file", title: "alpha.cpp" });
    initial = openWorkbenchItem(initial, { id: "file:b", kind: "file", title: "beta.sql" });
    initial = stackWorkbenchItems(initial, "file:b", "file:a");
    initial = openWorkbenchItem(initial, { id: "file:c", kind: "markdown-preview", title: "charlie.md" });
    initial = addWorkbenchItemToStack(initial, "file:c", "stack:file:a");
    initial = openWorkbenchItem(initial, { id: "file:d", kind: "file", title: "delta.txt" });
    initial = addWorkbenchItemToStack(initial, "file:d", "stack:file:a");
    const { container } = render(<Harness initial={initial} />);

    const tab = screen.getByRole("tab", { name: "alpha.cpp" });
    const heads = Array.from(tab.querySelectorAll(".workbench-tab__stack-head"));
    expect(heads).toHaveLength(3);
    expect(heads.map((head) => head.textContent)).toEqual([
      "alpha.cpp",
      "beta.sql",
      "charlie.md",
    ]);
    expect(heads.map((head) => head.getAttribute("data-stack-index"))).toEqual(["0", "1", "2"]);
    expect(tab.textContent).toContain("alpha.cpp");
    expect(tab.textContent).not.toContain("delta.txt");
    expect(container.querySelector(".workbench-tab--stack")).toBeTruthy();
  });

  it("closes a tab with the middle mouse button", () => {
    let initial = createDefaultWorkbench("host-1");
    initial = openWorkbenchItem(initial, { id: "file:a", kind: "file", title: "alpha.cpp" });
    initial = openWorkbenchItem(initial, { id: "file:b", kind: "file", title: "beta.sql" });
    render(<Harness initial={initial} />);

    fireEvent(screen.getByRole("tab", { name: "alpha.cpp" }).closest(".workbench-tab")!, new MouseEvent("auxclick", {
      bubbles: true,
      button: 1,
    }));
    expect(screen.queryByRole("tab", { name: "alpha.cpp" })).toBeNull();
    expect(screen.getByRole("tab", { name: "beta.sql" })).toBeTruthy();
  });

  it("sends only draft comments for the active review target and marks them filled", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    let initial = ensureSessionTerminal(createDefaultWorkbench("host-1"), "session-1", "moshi-3");
    initial = openWorkbenchItem(initial, {
      id: "git-diff:/srv/project:123:src/App.tsx",
      kind: "git-diff",
      title: "App.tsx · 123",
      path: "src/App.tsx",
      repositoryPath: "/srv/project",
      revision: "123",
      readOnly: true,
    });
    initial = {
      ...initial,
      toolSidebar: { ...initial.toolSidebar, mode: "review" },
      reviewComments: [{
        id: "review-1",
        repositoryPath: "/srv/project",
        path: "src/App.tsx",
        revision: "123",
        side: "after",
        line: 10,
        body: "保留兼容逻辑",
        status: "draft",
        createdAt: "2026-09-15T00:00:00.000Z",
      }],
    };
    render(<Harness initial={initial} onSendReviewToSession={send} />);

    fireEvent.click(screen.getByRole("button", { name: "填入 Session 输入框" }));
    await waitFor(() => expect(send).toHaveBeenCalledWith("session-1", expect.stringContaining("保留兼容逻辑"), expect.stringMatching(/^[a-f\d-]{36}$/u)));
    const [, prompt, receiptId] = send.mock.calls[0];
    expect(prompt).not.toContain(receiptId);
    expect(prompt).toBe(buildReviewPrompt(initial.reviewComments!, "zh-CN"));
    expect(screen.getByText("已填入输入框")).toBeTruthy();
  });
});
