// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DailyChatSummary } from "../../../shared/daily-chat";
import { DailyChatSidebarSection, type DailyChatSidebarSectionProps } from "./DailyChatSidebarSection";

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const binding = { kind: "cli", provider: "codex", accountId: "system" } as const;

function chat(id: string, day: number, overrides: Partial<DailyChatSummary> = {}): DailyChatSummary {
  return {
    id, title: id, binding, driver: "codex", pinned: false, status: "idle", unread: false, hasPendingPrompt: false,
    lastReplySeq: 0, readReplySeq: 0, createdAt: "2026-12-01T00:00:00Z", updatedAt: `2026-12-${String(day).padStart(2, "0")}T00:00:00Z`,
    ...overrides,
  };
}

function props(overrides: Partial<DailyChatSidebarSectionProps> = {}): DailyChatSidebarSectionProps {
  return {
    language: "zh-CN", chats: [], onNewChat: vi.fn(), onOpenChat: vi.fn(), onRename: vi.fn(),
    onPin: vi.fn(), onPromote: vi.fn(), onDelete: vi.fn(), ...overrides,
  };
}

const titles = () => screen.getAllByRole("listitem").map((row) => row.querySelector(".daily-chat-sidebar__name")?.textContent);

function openRename() {
  fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
  return screen.getByRole("textbox", { name: "重命名" });
}

describe("DailyChatSidebarSection", () => {
  it("shows pinned chats first and limits only unpinned recents to eight, with an expand and collapse action", () => {
    const newestPin = chat("Pinned last", 1, { pinned: true, pinnedAt: "2026-12-03T00:00:00Z" });
    const olderPin = chat("Pinned earlier", 1, { pinned: true, pinnedAt: "2026-12-02T00:00:00Z" });
    const recents = Array.from({ length: 10 }, (_, index) => chat(`Recent ${index + 1}`, index + 1));
    const sidebar = props({ chats: [olderPin, ...recents, newestPin], draftActive: true });
    render(<DailyChatSidebarSection {...sidebar} />);

    const newChat = screen.getByRole("button", { name: "新聊天" });
    expect(newChat).toHaveAttribute("aria-current", "page");
    fireEvent.click(newChat);
    expect(sidebar.onNewChat).toHaveBeenCalledOnce();
    expect(titles()).toEqual(["Pinned last", "Pinned earlier", "Recent 10", "Recent 9", "Recent 8", "Recent 7", "Recent 6", "Recent 5", "Recent 4", "Recent 3"]);
    const pinnedRow = screen.getAllByRole("listitem")[0];
    expect(within(pinnedRow).getByRole("button", { name: "Pinned last" }).querySelector("svg")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "展开更多（共 10 条）" }));
    expect(titles().slice(-2)).toEqual(["Recent 2", "Recent 1"]);
    fireEvent.click(screen.getByRole("button", { name: "收起" }));
    expect(titles()).toHaveLength(10);
  });

  it("uses the unread/waiting orange tone and the separate working blue tone", () => {
    render(<DailyChatSidebarSection {...props({ chats: [
      chat("Reply", 3, { unread: true }), chat("Approval", 2, { status: "waiting" }), chat("Working", 1, { status: "working" }),
    ] })} />);
    expect(screen.getByRole("img", { name: "未读" })).toHaveAttribute("data-tone", "unread");
    expect(screen.getByRole("img", { name: "未读" })).toHaveAttribute("data-unread", "true");
    expect(screen.getByRole("img", { name: "等待审批" })).toHaveAttribute("data-tone", "waiting");
    expect(screen.getByRole("img", { name: "运行中" })).toHaveAttribute("data-tone", "working");
  });

  it("keeps the row actions revealed while focus is in the menu and returns focus on Escape", () => {
    render(<DailyChatSidebarSection {...props({ chats: [chat("One", 1)] })} />);
    const row = screen.getByRole("listitem");
    const more = within(row).getByRole("button", { name: "更多操作" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    expect(row).not.toHaveAttribute("data-menu-open");

    more.focus();
    fireEvent.click(more);
    const firstItem = screen.getByRole("menuitem", { name: "重命名" });
    expect(firstItem).toHaveFocus();
    expect(row).toHaveAttribute("data-menu-open", "true");
    expect(more).toHaveAttribute("aria-controls", screen.getByRole("menu").id);
    expect(more).toHaveAttribute("aria-expanded", "true");

    fireEvent.keyDown(firstItem, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(row).not.toHaveAttribute("data-menu-open");
    expect(more).toHaveFocus();
  });

  it("removes the body portal immediately when the sidebar becomes hidden and keeps it closed when reopened", () => {
    const sidebar = props({ chats: [chat("One", 1)] });
    const { container, rerender } = render(<DailyChatSidebarSection {...sidebar} />);
    const more = screen.getByRole("button", { name: "更多操作" });
    fireEvent.click(more);
    const menu = screen.getByRole("menu");
    expect(menu.parentElement).toBe(document.body);
    expect(container).not.toContainElement(menu);
    rerender(<DailyChatSidebarSection {...sidebar} sidebarVisible={false} />);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    rerender(<DailyChatSidebarSection {...sidebar} sidebarVisible />);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("pins, renames in place, promotes and confirms deletion through the identical right-click and ⋯ menu", async () => {
    const sidebar = props({ chats: [chat("One", 1)] });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<DailyChatSidebarSection {...sidebar} />);
    const row = screen.getByRole("listitem");
    expect(row).toHaveAttribute("data-chat", "session");

    fireEvent.click(screen.getByRole("button", { name: "One" }));
    expect(sidebar.onOpenChat).toHaveBeenCalledWith("One");

    // Right-click and ⋯ render the exact same 3-zone menu with danger Delete last (M6/M7/M13).
    fireEvent.contextMenu(row);
    const contextLabels = screen.getAllByRole("menuitem").map((item) => item.getAttribute("aria-label"));
    expect(contextLabels).toEqual(["重命名", "固定", "转入项目工作区…", "删除"]);
    expect(screen.getAllByRole("separator")).toHaveLength(2);
    expect(screen.getByRole("menuitem", { name: "删除" })).toHaveClass("uk-menu__item--danger");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });

    const showMenu = () => fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    showMenu();
    expect(screen.getAllByRole("menuitem").map((item) => item.getAttribute("aria-label"))).toEqual(contextLabels);
    fireEvent.click(screen.getByRole("menuitem", { name: "固定" }));
    expect(sidebar.onPin).toHaveBeenCalledWith("One", true);

    const editor = openRename();
    expect(editor).toHaveFocus();
    fireEvent.change(editor, { target: { value: "Updated" } });
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(sidebar.onRename).toHaveBeenCalledWith("One", "Updated");
    showMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "转入项目工作区…" }));
    expect(sidebar.onPromote).toHaveBeenCalledWith("One");
    showMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "删除" }));
    expect(confirm).toHaveBeenCalledOnce();
    await waitFor(() => expect(sidebar.onDelete).toHaveBeenCalledWith("One"));
  });

  it("hides row actions while renaming so inline editing is never overlapped", () => {
    render(<DailyChatSidebarSection {...props({ chats: [chat("One", 1)] })} />);
    const row = screen.getByRole("listitem");
    expect(row.querySelector(".daily-chat-sidebar__actions")).toBeInTheDocument();

    const editor = openRename();
    expect(row).toContainElement(editor);
    expect(row.querySelector(".daily-chat-sidebar__actions")).toBeNull();

    fireEvent.keyDown(editor, { key: "Escape" });
    expect(row.querySelector(".daily-chat-sidebar__actions")).toBeInTheDocument();
  });

  it("confirms the current title on Enter without requiring an edit", () => {
    const sidebar = props({ chats: [chat("One", 1)] });
    render(<DailyChatSidebarSection {...sidebar} />);

    fireEvent.keyDown(openRename(), { key: "Enter" });

    expect(sidebar.onRename).toHaveBeenCalledExactlyOnceWith("One", "One");
    expect(screen.getByRole("button", { name: "One" })).toBeInTheDocument();
  });

  it("closes an untouched title on blur and discards an edited title on Escape", () => {
    const sidebar = props({ chats: [chat("One", 1)] });
    render(<DailyChatSidebarSection {...sidebar} />);

    fireEvent.blur(openRename());
    expect(screen.getByRole("button", { name: "One" })).toBeInTheDocument();
    expect(sidebar.onRename).not.toHaveBeenCalled();

    const editor = openRename();
    fireEvent.change(editor, { target: { value: "Edited" } });
    fireEvent.keyDown(editor, { key: "Escape" });
    expect(screen.getByRole("button", { name: "One" })).toBeInTheDocument();
    expect(sidebar.onRename).not.toHaveBeenCalled();
  });

  it("reflects title patches without saving an untouched editor on blur", () => {
    const original = chat("One", 1);
    const sidebar = props({ chats: [original] });
    const { rerender } = render(<DailyChatSidebarSection {...sidebar} />);

    rerender(<DailyChatSidebarSection {...sidebar} chats={[{ ...original, title: "Updated" }]} />);
    expect(screen.getByRole("button", { name: "Updated" })).toBeInTheDocument();

    const editor = openRename();
    rerender(<DailyChatSidebarSection {...sidebar} chats={[{ ...original, title: "AI title" }]} />);
    expect(editor).toHaveValue("Updated");
    fireEvent.blur(editor);

    expect(sidebar.onRename).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "AI title" })).toBeInTheDocument();
  });

  it("persists the recent section's collapsed state across mounts", () => {
    const sidebar = props({ language: "en", chats: [chat("One", 1)] });
    const { unmount } = render(<DailyChatSidebarSection {...sidebar} />);
    const recent = screen.getByRole("button", { name: "Recent" });
    expect(recent).toHaveAttribute("aria-expanded", "true");
    expect(recent.firstElementChild).toHaveTextContent("Recent");
    expect(recent.lastElementChild).toHaveAttribute("aria-hidden", "true");
    fireEvent.click(recent);
    expect(screen.queryByRole("button", { name: "One" })).not.toBeInTheDocument();
    unmount();
    render(<DailyChatSidebarSection {...sidebar} />);
    expect(screen.getByRole("button", { name: "Recent" })).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("button", { name: "New chat" })).toBeInTheDocument();
  });

  it("displays Agy-style compact relative last-activity time without changing accessible row names", () => {
    vi.useFakeTimers();
    const now = Date.UTC(2026, 11, 27, 12, 0, 0);
    vi.setSystemTime(now);
    try {
      render(<DailyChatSidebarSection {...props({
        chats: [
          chat("Active", 27, { status: "working", updatedAt: new Date(now - 2 * 3600_000).toISOString() }),
          chat("HourAgo", 27, { updatedAt: new Date(now - 3600_000).toISOString() }),
          chat("ThreeDaysAgo", 24, { updatedAt: new Date(now - 3 * 24 * 3600_000).toISOString() }),
        ],
      })} />);

      const activeBtn = screen.getByRole("button", { name: /Active/ });
      expect(activeBtn.querySelector(".daily-chat-sidebar__time")).toHaveTextContent("now");
      expect(activeBtn.querySelector(".daily-chat-sidebar__time")).toHaveAttribute("aria-hidden", "true");

      const hourBtn = screen.getByRole("button", { name: "HourAgo" });
      expect(hourBtn.querySelector(".daily-chat-sidebar__time")).toHaveTextContent("1h");

      const daysBtn = screen.getByRole("button", { name: "ThreeDaysAgo" });
      expect(daysBtn.querySelector(".daily-chat-sidebar__time")).toHaveTextContent("3d");
    } finally {
      vi.useRealTimers();
    }
  });
});
