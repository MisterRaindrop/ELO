// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostSnapshot, SessionRecord } from "../../../shared/contracts";
import type { SessionSubagent } from "../../../shared/subagent-roster";
import type { WorktreeOverview } from "../../../shared/worktrees";
import { SessionHub, type SessionHubProps } from "./SessionHub";

const REPO = "/srv/app";
const WT = "/root/.moshi/worktrees/app-1234";
const child = (id: string, overrides: Partial<SessionSubagent> = {}): SessionSubagent => ({
  id, source: "hook-nested", agent: "codex", state: "working", updatedAtMs: 100, ...overrides,
});
const parent = (subagents: SessionSubagent[], overrides: Partial<SessionRecord> = {}): SessionRecord => ({
  id: "parent", hostId: "host-1", provider: "tmux", remoteSessionId: "parent", tmuxPane: "%1",
  displayName: "Antigravity terminal", agentType: "antigravity", runtimeState: "idle", cwd: REPO,
  subagents, ...overrides,
});
const host = (sessions: SessionRecord[]): HostSnapshot => ({
  host: {
    id: "host-1", displayName: "dev", address: "10.0.0.5", sshPort: 22, username: "root",
    authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "",
  },
  runtimeState: "online", sessions,
});

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function hub(sessions: SessionRecord[], overrides: Partial<SessionHubProps> = {}): React.JSX.Element {
  return (
    <SessionHub
      hosts={[host(sessions)]} language="zh-CN" projects={{ directories: [], expanded: ["host:host-1"] }}
      onSelectSession={vi.fn()} onDeleteSession={vi.fn()} onMoveSession={vi.fn()} onMoveHost={vi.fn()}
      onSyncHost={vi.fn()} onConnectHost={vi.fn()} onNewSession={vi.fn()} onSearch={vi.fn()}
      onOpenAutomation={vi.fn()} onOpenPhone={vi.fn()} onOpenSettings={vi.fn()} onToggleBoard={vi.fn()}
      {...overrides}
    />
  );
}

const parentButton = (id = "parent"): HTMLElement => document.querySelector<HTMLElement>(`[data-session-id="${id}"] .sidebar-session`)!;
const childRow = (id: string): HTMLElement => document.querySelector<HTMLElement>(`[data-subagent-id="${id}"]`)!;
const childList = (id = "parent"): HTMLElement => document.querySelector(`[data-session-id="${id}"]`)!.nextElementSibling as HTMLElement;
const folder = (name: string): HTMLElement => [...document.querySelectorAll<HTMLElement>(".sidebar-folder")]
  .find((element) => element.querySelector(".sidebar-folder__name")?.textContent === name)!;

describe("SessionHub subagent rows", () => {
  it("keeps an idle Antigravity parent selectable above its indented working Codex child with a tooltip", () => {
    const session = parent([child("nested", { detail: "rg --files" })]);
    const onSelectSession = vi.fn();
    const onAcknowledgeSession = vi.fn();
    render(hub([session], { onSelectSession, onAcknowledgeSession }));

    expect(parentButton()).toHaveTextContent("Antigravity terminal");
    expect(within(parentButton()).getByText("空闲")).toBeInTheDocument();
    expect(parentButton().querySelector(".sidebar-session__state--working")).toBeNull();
    const nested = childRow("nested");
    expect(nested.tagName).toBe("BUTTON");
    expect(nested.parentElement).toBe(childList());
    expect(childList()).toHaveClass("sidebar-subagents");
    expect(nested).toHaveAttribute("data-subagent-source", "hook-nested");
    expect(within(nested).getByText("Codex")).toHaveClass("sidebar-subagent__name");
    expect(nested.querySelector(".agent-glyph--codex")).toBeInTheDocument();
    expect(within(nested).getByText("工作中")).toHaveClass("sidebar-session__state--working");
    expect(within(nested).getByText("工作中")).toHaveAttribute("title", "嵌套代理 · Codex · 工作中 · rg --files");
    fireEvent.click(nested);
    expect(onSelectSession).toHaveBeenCalledExactlyOnceWith(session);
    expect(onAcknowledgeSession).toHaveBeenCalledExactlyOnceWith(session.id);
    fireEvent.click(parentButton());
    expect(onSelectSession).toHaveBeenLastCalledWith(session);
  });

  it("renders titles, details, zero progress, glyph fallbacks and waiting states from all four sources", () => {
    render(hub([parent([
      child("nested", { state: "waiting", attention: "permission", detail: "git push" }),
      child("hook", { source: "hook-subagent", agent: undefined, title: "Renderer review", detail: "Read" }),
      child("osc", { source: "program-status", agent: "gemini", title: "Build checks", progress: 42, detail: "vitest" }),
      child("process", { source: "process-tree", agent: "claude", progress: 0 }),
      child("finished", { state: "done" }),
      child("errored", { state: "error" }),
    ])]));

    expect(document.querySelectorAll(".sidebar-subagent")).toHaveLength(4);
    expect(within(childRow("nested")).getByText("等批准")).toHaveClass("sidebar-session__state--waiting");
    expect(childRow("nested")).toHaveAttribute("title", "嵌套代理 · Codex · 等批准 · git push");
    expect(childRow("hook")).toHaveAttribute("data-subagent-source", "hook-subagent");
    expect(childRow("hook")).toHaveTextContent("Renderer review");
    expect(childRow("hook").querySelector(".agent-glyph--antigravity")).toBeInTheDocument();
    expect(childRow("hook").querySelector(".sidebar-subagent__detail")).toHaveTextContent("Read");
    expect(childRow("osc")).toHaveAttribute("data-subagent-source", "program-status");
    expect(childRow("osc")).toHaveTextContent("Build checks");
    expect(childRow("osc").querySelector(".sidebar-subagent__detail")).toHaveTextContent("vitest · 42%");
    expect(childRow("osc")).toHaveAttribute("title", "程序报告（OSC 7501） · Build checks · 工作中 · 42% · vitest");
    expect(childRow("process")).toHaveAttribute("data-subagent-source", "process-tree");
    expect(childRow("process")).toHaveTextContent("Claude Code");
    expect(childRow("process").querySelector(".sidebar-subagent__detail")).toHaveTextContent("0%");
    expect(childRow("finished")).toBeNull();
    expect(childRow("errored")).toBeNull();
  });

  it.each(["zh-CN", "en"] as const)("limits fan-outs to four rows per session and toggles independently in %s", (language) => {
    const first = parent(Array.from({ length: 6 }, (_, index) => child(`first-${index}`)));
    const second = parent(Array.from({ length: 5 }, (_, index) => child(`second-${index}`)), { id: "other", remoteSessionId: "other" });
    const onSelectSession = vi.fn();
    render(hub([first, second], { language, onSelectSession }));
    expect(childList().querySelectorAll(".sidebar-subagent")).toHaveLength(4);
    expect(childList("other").querySelectorAll(".sidebar-subagent")).toHaveLength(4);
    const more = within(childList()).getByRole("button", { name: language === "zh-CN" ? "+2 个子代理" : "+2 more" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(more);
    expect(childList().querySelectorAll(".sidebar-subagent")).toHaveLength(6);
    expect(childList("other").querySelectorAll(".sidebar-subagent")).toHaveLength(4);
    expect(onSelectSession).not.toHaveBeenCalled();
    const less = within(childList()).getByRole("button", { name: language === "zh-CN" ? "收起" : "Show less" });
    expect(less).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(less);
    expect(childList().querySelectorAll(".sidebar-subagent")).toHaveLength(4);
  });

  it("places a split pane's children one level below that pane", () => {
    const owner = parent([]);
    const pane = parent([child("pane-child")], { id: "pane", remoteSessionId: "pane", tmuxPane: "%2" });
    render(hub([owner, pane], { paneParents: { pane: owner.id } }));
    expect(parentButton("pane").parentElement).toHaveClass("sidebar-session-shell--pane");
    expect(childList("pane")).toHaveClass("sidebar-subagents--pane");
    expect(childRow("pane-child")).toBeInTheDocument();
  });

  it("owns horizontal swipes over child rows and deletes the parent terminal", () => {
    const session = parent([child("nested")]);
    const onDeleteSession = vi.fn();
    const globalWheel = vi.fn();
    document.addEventListener("wheel", globalWheel);
    try {
      render(hub([session], { onDeleteSession }));
      expect(childList()).toHaveAttribute("data-sidebar-swipe");
      fireEvent.wheel(childRow("nested"), { deltaX: 50, deltaY: 0 });
      expect(globalWheel).not.toHaveBeenCalled();
      expect(parentButton().parentElement).toHaveAttribute("data-swipe-open", "true");
      fireEvent.click(screen.getByRole("button", { name: "删除会话: Antigravity terminal" }));
      expect(onDeleteSession).toHaveBeenCalledExactlyOnceWith(session);
    } finally { document.removeEventListener("wheel", globalWheel); }
  });

  it("reports child attention to the App badge and clears it when the child finishes", () => {
    const onAttentionCount = vi.fn();
    const session = parent([child("waiting", { state: "waiting", attention: "permission" })]);
    const { rerender } = render(hub([session], { onAttentionCount }));
    expect(onAttentionCount).toHaveBeenLastCalledWith(1);
    rerender(hub([parent([])], { onAttentionCount }));
    expect(onAttentionCount).toHaveBeenLastCalledWith(0);
  });

  it.each(["permission", "question"] as const)("auto-opens folders for child %s prompts and shows waiting indicators when folded", (attention) => {
    const session = parent([child("waiting", { state: "waiting", attention })]);
    render(hub([session], { projects: { directories: [], expanded: [], collapsed: [`host-1\u0000${REPO}`] } }));
    expect(folder("dev").querySelector(".sidebar-folder__main")).toHaveAttribute("aria-expanded", "true");
    expect(folder("app").querySelector(".sidebar-folder__main")).toHaveAttribute("aria-expanded", "true");
    expect(childRow("waiting")).toBeInTheDocument();
    fireEvent.click(folder("app").querySelector(".sidebar-folder__main")!);
    expect(childRow("waiting")).toBeNull();
    expect(folder("app").querySelector(".sidebar-folder__waiting")).toBeInTheDocument();
    fireEvent.click(folder("dev").querySelector(".sidebar-folder__main")!);
    expect(folder("dev").querySelector(".sidebar-folder__waiting")).toBeInTheDocument();
  });

  it("auto-opens a folded worktree for a nested approval and shows its aggregate waiting state when folded again", () => {
    const overview: WorktreeOverview = {
      hostId: "host-1", checkedAt: 1, directories: { [WT]: { repo: REPO, worktree: WT } },
      repos: [{ path: REPO, worktrees: [
        { path: REPO, main: true, branch: "main", bare: false, locked: false, prunable: false, moshi: false },
        { path: WT, main: false, branch: "child-work", bare: false, locked: false, prunable: false, moshi: true },
      ] }],
    };
    render(hub([parent([child("waiting", { state: "waiting", attention: "permission" })], { cwd: WT })], {
      projects: { directories: [], expanded: [], collapsed: [`host-1\u0000${REPO}`, `host-1\u0000${WT}\u0000worktree`] },
      worktreeState: { overviews: { "host-1": overview }, refresh: vi.fn(), receive: vi.fn() },
    }));
    expect(childRow("waiting")).toBeInTheDocument();
    const worktree = screen.getByText("child-work").closest<HTMLElement>(".sidebar-worktree")!;
    expect(worktree.querySelector(".sidebar-folder__main")).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(worktree.querySelector(".sidebar-folder__main")!);
    expect(childRow("waiting")).toBeNull();
    expect(within(worktree).getByText("等你")).toHaveClass("sidebar-worktree__state", "sidebar-session__state--waiting");
  });
});
