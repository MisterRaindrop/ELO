// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostSnapshot, SessionRecord, SidebarProjectsState } from "../../../shared/contracts";
import { SessionHub } from "./SessionHub";

const session: SessionRecord = { id: "s-pxf", provider: "tmux", hostId: "h1", remoteSessionId: "pxf", tmuxPane: "pxf", displayName: "pxf", cwd: "/work/example-repo", runtimeState: "ready" };
const other: SessionRecord = { ...session, id: "s-ci", hostId: "h2", remoteSessionId: "ci", tmuxPane: "ci", displayName: "ci", cwd: "/work/moshihub/src" };
const host: HostSnapshot = {
  host: { id: "h1", displayName: "host-a", address: "10.0.0.1", sshPort: 22, username: "me", authKind: "ssh-agent", preferredTransport: "mosh", createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z" },
  runtimeState: "online",
  sessions: [session],
};
const lab: HostSnapshot = { ...host, host: { ...host.host, id: "h2", displayName: "host-b" }, sessions: [other] };

type HubOverrides = Partial<React.ComponentProps<typeof SessionHub>>;

function hub(overrides: HubOverrides = {}): React.JSX.Element {
  return (
    <SessionHub
      hosts={[host, lab]} language="zh-CN"
      projects={{ directories: [], expanded: [] }}
      onSelectSession={vi.fn()} onMoveHost={vi.fn()} onDeleteSession={vi.fn()} onMoveSession={vi.fn()}
      onSyncHost={vi.fn()} onConnectHost={vi.fn()}
      onNewSession={vi.fn()} onSearch={vi.fn()} onOpenTasks={vi.fn()} onOpenAutomation={vi.fn()} onOpenPhone={vi.fn()}
      onOpenSettings={vi.fn()} onToggleBoard={vi.fn()}
      bots={{ count: 3, current: "testb", listRef: vi.fn(), actionsRef: vi.fn() }}
      {...overrides}
    />
  );
}

const folder = (name: string): HTMLElement => [...document.querySelectorAll<HTMLElement>(".sidebar-folder")]
  .find((element) => element.querySelector(".sidebar-folder__name")?.textContent === name)!;
const expanded = (name: string): string | null => folder(name).querySelector(".sidebar-folder__main")!.getAttribute("aria-expanded");
const botToggle = (): HTMLElement => document.querySelector<HTMLElement>(".sidebar-section--bots .sidebar-section__toggle")!;
const chevron = (toggle: HTMLElement): SVGSVGElement => toggle.querySelector("svg")!;
const downChevron = "m6 9 6 6 6-6";
const rightChevron = "m9 6 6 6-6 6";

const stored = new Map<string, string>();
beforeEach(() => {
  stored.clear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the sidebar's folders", () => {
  it("starts with every folder folded, even with a session remembered as open, and keeps a folder the user opens", () => {
    const onProjectsChange = vi.fn();
    render(hub({ selectedSessionId: "s-ci", onProjectsChange }));
    expect(expanded("host-a")).toBe("false");
    expect(expanded("host-b")).toBe("false");
    // The folded folder of what is being viewed is marked.
    expect(folder("host-b")).toHaveClass("sidebar-folder--current");
    fireEvent.click(folder("host-a").querySelector(".sidebar-folder__main")!);
    expect(onProjectsChange).toHaveBeenCalledWith({ directories: [], expanded: ["host:h1"] });
    cleanup();
    render(hub({ projects: { directories: [], expanded: ["host:h1"] } }));
    expect(expanded("host-a")).toBe("true");
  });

  it("opens on its own only the folder being viewed and those with a session waiting for the user", () => {
    const waiting = { ...other, runtimeState: "waiting" as const, attentionType: "permission" as const };
    const view = render(hub({ hosts: [host, { ...lab, sessions: [waiting] }] }));
    expect(expanded("host-b")).toBe("true");
    expect(within(folder("host-b")).getByText("等批准")).toBeInTheDocument();
    expect(expanded("host-a")).toBe("false");

    view.rerender(hub({ hosts: [host, { ...lab, sessions: [waiting] }], selectedSessionId: "s-pxf" }));
    expect(expanded("host-a")).toBe("true");
    // Viewing another session folds the one viewed before.
    view.rerender(hub({ hosts: [host, lab], selectedSessionId: "s-ci" }));
    expect(expanded("host-a")).toBe("false");
    expect(expanded("host-b")).toBe("true");
  });

  it("respects folding a folder that opened on its own, until something new opens it, and marks it while it waits", () => {
    const view = render(hub());
    view.rerender(hub({ selectedSessionId: "s-pxf" }));
    expect(expanded("host-a")).toBe("true");
    fireEvent.click(folder("host-a").querySelector(".sidebar-folder__main")!);
    view.rerender(hub({ selectedSessionId: "s-pxf" }));
    expect(expanded("host-a")).toBe("false");
    view.rerender(hub({ selectedSessionId: "s-pxf", relatedSessionId: "s-pxf" }));
    expect(expanded("host-a")).toBe("true");

    const waiting = { ...other, runtimeState: "waiting" as const };
    view.rerender(hub({ hosts: [host, { ...lab, sessions: [waiting] }] }));
    fireEvent.click(folder("host-b").querySelector(".sidebar-folder__main")!);
    expect(expanded("host-b")).toBe("false");
    expect(within(folder("host-b")).getByRole("img", { name: "里面有会话在等你" })).toBeInTheDocument();
  });

  it("reveals a session opened from elsewhere, unless that is turned off or it was picked in the sidebar", () => {
    const view = render(hub({ revealSessions: false }));
    view.rerender(hub({ revealSessions: false, selectedSessionId: "s-ci" }));
    expect(expanded("host-b")).toBe("false");

    view.rerender(hub({ selectedSessionId: "s-pxf" }));
    expect(expanded("host-a")).toBe("true");
    const row = (id: string): HTMLElement => document.querySelector(`[data-session-id="${id}"]`) as HTMLElement;
    expect(row("s-pxf")).toHaveClass("sidebar-session-shell--flash");

    // A click in the sidebar itself does not flash the row.
    const onSelectSession = vi.fn();
    view.rerender(hub({ selectedSessionId: "s-pxf", onSelectSession, projects: { directories: [], expanded: ["host:h2"] } }));
    fireEvent.click(within(row("s-ci")).getByText("ci").closest("button")!);
    expect(onSelectSession).toHaveBeenCalledWith(other);
    view.rerender(hub({ selectedSessionId: "s-ci", onSelectSession, projects: { directories: [], expanded: ["host:h2"] } }));
    expect(row("s-ci")).not.toHaveClass("sidebar-session-shell--flash");
  });

  it("opens a folded 会话 group to reveal a session opened from elsewhere", () => {
    stored.set("moshi-hub.sidebar-sections", JSON.stringify({ collapsed: { projects: true } }));
    const view = render(hub());
    expect(within(screen.getByRole("region", { name: "项目" })).getByRole("button", { name: "项目" })).toHaveAttribute("aria-expanded", "false");
    view.rerender(hub({ selectedSessionId: "s-pxf" }));
    expect(within(screen.getByRole("region", { name: "项目" })).getByRole("button", { name: "项目" })).toHaveAttribute("aria-expanded", "true");
    expect(expanded("host-a")).toBe("true");
  });
});

describe("the 等你处理 bell", () => {
  it("counts waiting and unread sessions and opens them from the inbox", () => {
    const waiting = { ...other, runtimeState: "waiting" as const, attentionType: "permission" as const };
    const onSelectSession = vi.fn();
    const onAcknowledgeSession = vi.fn();
    render(hub({
      hosts: [host, { ...lab, sessions: [waiting] }],
      unreadCompletedSessionIds: new Set(["s-pxf"]),
      onSelectSession,
      onAcknowledgeSession,
    }));
    const bell = screen.getByRole("button", { name: "查看收件箱（2）" });
    fireEvent.click(bell);
    const view = screen.getByRole("region", { name: "收件箱" });
    expect(screen.queryByRole("region", { name: "项目" })).toBeNull();
    const inbox = within(view).getByRole("group", { name: "收件箱" });
    const [waitingRow, completedRow] = within(inbox).getAllByRole("listitem");
    const approval = within(waitingRow).getByRole("button", { name: "ci · 等批准" });
    expect(waitingRow).toHaveTextContent("src · host-b");
    expect(within(completedRow).getByRole("button", { name: "pxf · 已完成" })).toHaveTextContent("example-repo · host-a");
    fireEvent.click(approval);
    expect(onSelectSession).toHaveBeenCalledWith(waiting);
    expect(onAcknowledgeSession).toHaveBeenCalledWith("s-ci");
    // The bell that closes it says so, and Esc goes back to the folders too.
    fireEvent.click(within(view).getByRole("button", { name: "关闭收件箱（2）" }));
    expect(screen.queryByRole("region", { name: "收件箱" })).toBeNull();
    expect(screen.getByRole("region", { name: "项目" })).toBeInTheDocument();
  });
});

describe("the sidebar's Bot group", () => {
  it("folds, remembers it, names the open conversation while folded, and opens for a revealed conversation", () => {
    const view = render(hub());
    const toggle = botToggle();
    const arrow = chevron(toggle);
    const body = document.querySelector(".sidebar-section__bots")!.closest(".sidebar-section__body");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle.firstElementChild).toHaveTextContent("Bot");
    expect(toggle.firstElementChild?.nextElementSibling).toHaveTextContent("3");
    expect(toggle.firstElementChild?.nextElementSibling?.nextElementSibling).toBe(arrow);
    expect(arrow.querySelector("path")).toHaveAttribute("d", rightChevron);
    expect(arrow.nextElementSibling).toHaveTextContent("· testb");
    expect(body).not.toBeVisible();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(arrow.querySelector("path")).toHaveAttribute("d", downChevron);
    expect(arrow.nextElementSibling).toBeNull();
    expect(body).toBeVisible();
    fireEvent.click(toggle);

    view.rerender(hub({ bots: { count: 3, current: "testb", revealRequest: 1, listRef: vi.fn(), actionsRef: vi.fn() } }));
    expect(botToggle()).toHaveAttribute("aria-expanded", "true");
    expect(JSON.parse(stored.get("moshi-hub.sidebar-sections")!).collapsed.bots).toBe(false);
    fireEvent.click(botToggle());
    expect(botToggle()).toHaveAttribute("aria-expanded", "false");
    cleanup();
    render(hub());
    expect(botToggle()).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps the conversation list and its actions in the group for Bot Workspace to fill", () => {
    const listRef = vi.fn();
    const actionsRef = vi.fn();
    render(hub({ bots: { count: 0, listRef, actionsRef } }));
    expect(listRef).toHaveBeenCalledWith(document.querySelector(".sidebar-section__bots"));
    expect(actionsRef).toHaveBeenCalledWith(document.querySelector(".sidebar-section--bots .sidebar-section__actions"));
  });
});

describe("the sidebar's groups", () => {
  it("puts the Bots above the sessions, and folds the sessions and remembers it", () => {
    render(hub());
    const bots = document.querySelector(".sidebar-section--bots")!;
    const sessions = screen.getByRole("region", { name: "项目" });
    expect(bots.compareDocumentPosition(sessions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The group's own actions travel with its header, inside the list.
    expect(within(sessions).getByRole("button", { name: "新建会话" })).toBeInTheDocument();
    expect(within(sessions).getByRole("button", { name: "新建文件夹" })).toBeInTheDocument();
    const toggle = within(sessions).getByRole("button", { name: "项目" });
    const arrow = chevron(toggle);
    expect(toggle.firstElementChild).toHaveTextContent("项目");
    expect(toggle.firstElementChild?.nextElementSibling).toBe(arrow);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(arrow.querySelector("path")).toHaveAttribute("d", downChevron);
    expect(folder("host-a")).toBeVisible();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(arrow.querySelector("path")).toHaveAttribute("d", rightChevron);
    expect(folder("host-a").closest(".sidebar-section__body")).not.toBeVisible();
    expect(JSON.parse(stored.get("moshi-hub.sidebar-sections")!).collapsed).toMatchObject({ projects: true });
    cleanup();
    render(hub());
    const restored = within(screen.getByRole("region", { name: "项目" })).getByRole("button", { name: "项目" });
    expect(restored).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(restored);
    expect(restored).toHaveAttribute("aria-expanded", "true");
    expect(chevron(restored).querySelector("path")).toHaveAttribute("d", downChevron);
    expect(folder("host-a")).toBeVisible();
  });
});
