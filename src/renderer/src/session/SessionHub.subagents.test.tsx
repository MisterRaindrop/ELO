// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostSnapshot, SessionRecord } from "../../../shared/contracts";
import type { SessionSubagent } from "../../../shared/subagent-roster";
import type { WorktreeOverview } from "../../../shared/worktrees";
import { projectKey } from "./projects";
import { SessionHub, type SessionHubProps } from "./SessionHub";
import { worktreeKey } from "./worktree-groups";

const redesignTokens = readFileSync(join(import.meta.dirname, "../shell/redesign-tokens.css"), "utf8");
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
      hosts={[host(sessions)]} language="zh-CN" appMode="work"
      onSelectSession={vi.fn()} onDeleteSession={vi.fn()} onMoveSession={vi.fn()} onMoveHost={vi.fn()}
      onSyncHost={vi.fn()} onConnectHost={vi.fn()} onNewSession={vi.fn()} onSearch={vi.fn()}
      onOpenSettings={vi.fn()}
      {...overrides}
    />
  );
}

const parentRow = () => screen.getByRole("button", { name: /^Antigravity terminal/ });

describe("SessionHub subagent status in flat projects", () => {
  it.each([
    ["working", "工作中", "var(--elo-blue)"],
    ["waiting", "等待处理", "var(--elo-orange)"],
  ] as const)("shows a single %s dot on an otherwise idle parent", (state, label, color) => {
    const session = parent([child("nested", { state, detail: "rg --files" })]);
    render(<style>{redesignTokens}</style>);
    render(hub([session]));

    const row = parentRow();
    expect(row).toHaveClass("flat-project-row");
    expect(row).toHaveAttribute("data-session-id", session.id);
    expect(row.querySelectorAll(".elo-status-dot")).toHaveLength(1);
    const dot = within(row).getByRole("img", { name: label });
    expect(dot).toHaveClass("elo-status-dot", `elo-status-dot--${state}`);
    expect(dot.parentElement).toHaveClass("flat-project-row__meta");
    expect(getComputedStyle(dot).background).toBe(color);
    if (state === "working") expect(getComputedStyle(dot).animation).toContain("elo-dot-pulse");
  });

  it("selects and acknowledges the parent when its row is clicked during a child approval", () => {
    const session = parent([child("approval", { state: "waiting", attention: "permission" })]);
    const onSelectSession = vi.fn();
    const onAcknowledgeSession = vi.fn();
    const { rerender } = render(hub([session], { onSelectSession, onAcknowledgeSession }));
    fireEvent.click(parentRow());
    expect(onSelectSession).toHaveBeenCalledExactlyOnceWith(session);
    expect(onAcknowledgeSession).toHaveBeenCalledExactlyOnceWith(session.id);
    rerender(hub([session], { selectedSessionId: session.id }));
    expect(parentRow()).toHaveClass("flat-project-row--active");
    expect(parentRow()).toHaveAttribute("aria-current", "true");
  });

  it("keeps many children from all four sources out of the flat list", () => {
    const session = parent([
      child("nested", { state: "waiting", attention: "permission", detail: "git push" }),
      child("hook", { source: "hook-subagent", title: "Renderer review" }),
      child("osc", { source: "program-status", title: "Build checks", progress: 42 }),
      child("process", { source: "process-tree", agent: "claude", progress: 0 }),
      child("extra"),
    ]);
    render(hub([session]));
    const projects = screen.getByRole("region", { name: "项目" });
    const items = projects.querySelector<HTMLElement>(".flat-project-group__items")!;
    expect(items.children).toHaveLength(1);
    const row = parentRow();
    expect(items.firstElementChild).toBe(row);
    expect(row.firstElementChild).toHaveClass("flat-project-row__title");
    expect(row.lastElementChild).toHaveClass("flat-project-row__meta");
    expect(row).toHaveTextContent(/^Antigravity terminal$/);
    expect(row.querySelector("svg, img, .agent-glyph")).toBeNull();
    expect(projects.querySelector(".sidebar-subagents, .sidebar-subagent, [data-subagent-id]")).toBeNull();
    expect(projects).not.toHaveTextContent(/Renderer review|Build checks|git push|子代理/);
  });

  it("prioritizes a waiting child over working siblings, then clears the dot as children finish", () => {
    const working = child("build", { source: "process-tree" });
    const waiting = child("approval", { source: "program-status", state: "waiting", attention: "permission" });
    const { rerender } = render(hub([parent([working, waiting])], { language: "en" }));
    expect(within(parentRow()).getByRole("img")).toHaveAccessibleName("Waiting");
    const done = { ...waiting, state: "done" as const };
    rerender(hub([parent([working, done])], { language: "en" }));
    expect(within(parentRow()).getByRole("img")).toHaveAccessibleName("Working");
    rerender(hub([parent([{ ...working, state: "error" }, done])], { language: "en" }));
    expect(parentRow().querySelector(".elo-status-dot")).toBeNull();
  });

  it("shows only the selected owner row when focusing a split pane with a subagent", () => {
    const owner = parent([]);
    const pane = parent([child("pane-child")], { id: "pane", remoteSessionId: "pane", displayName: "Pane", tmuxPane: "%2" });
    const { container } = render(hub([owner, pane], { paneParents: { pane: owner.id }, focusedPaneId: pane.id }));
    expect(container.querySelectorAll(".flat-project-row")).toHaveLength(1);
    expect(parentRow()).toHaveAttribute("aria-current", "true");
    expect(container.querySelector('[data-session-id="pane"], [data-subagent-id]')).toBeNull();
  });

  it("deletes the parent terminal from its row menu even while a child is running", () => {
    const session = parent([child("nested")]);
    const onDeleteSession = vi.fn();
    render(hub([session], { onDeleteSession }));
    fireEvent.contextMenu(parentRow());
    const menu = screen.getByRole("menu", { name: "会话操作" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "删除会话" }));
    expect(onDeleteSession).toHaveBeenCalledExactlyOnceWith(session);
  });

  it("reports child attention to the app and clears it when the child finishes", () => {
    const onAttentionCount = vi.fn();
    const session = parent([child("waiting", { state: "waiting", attention: "permission" })]);
    const { rerender } = render(hub([session], { onAttentionCount }));
    expect(onAttentionCount).toHaveBeenLastCalledWith(1);
    rerender(hub([parent([])], { onAttentionCount }));
    expect(onAttentionCount).toHaveBeenLastCalledWith(0);
  });

  it.each(["permission", "question"] as const)("reveals a folded project for a child's %s and respects manual collapse", (attention) => {
    const session = parent([child("waiting", { state: "waiting", attention })]);
    const projects = { directories: [], expanded: [], collapsed: [projectKey(session.hostId, REPO)] };
    const { rerender } = render(hub([parent([])], { projects }));
    const toggle = screen.getByRole("button", { name: "app ☁ dev" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    rerender(hub([session], { projects }));
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(parentRow()).toBeVisible();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Antigravity terminal")).toBeNull();
    expect(screen.getByRole("button", { name: "查看收件箱（1）" })).toBeVisible();
  });

  it("shows a nested approval next to its checkout branch without adding worktree or child rows", () => {
    const overview: WorktreeOverview = {
      hostId: "host-1", checkedAt: 1, directories: { [WT]: { repo: REPO, worktree: WT } },
      repos: [{ path: REPO, worktrees: [
        { path: REPO, main: true, branch: "main", bare: false, locked: false, prunable: false, moshi: false },
        { path: WT, main: false, branch: "child-work", bare: false, locked: false, prunable: false, moshi: true },
      ] }],
    };
    const session = parent([child("waiting", { state: "waiting", attention: "permission" })], { cwd: WT });
    const { container } = render(hub([session], {
      projects: { directories: [], expanded: [], collapsed: [projectKey("host-1", REPO), worktreeKey("host-1", WT)] },
      worktreeState: { overviews: { "host-1": overview }, refresh: vi.fn(), receive: vi.fn() },
    }));
    expect(container.querySelectorAll(".flat-project-row")).toHaveLength(1);
    const row = parentRow();
    expect(row.parentElement).toHaveClass("flat-project-group__items");
    expect(container.querySelector(".sidebar-worktree, [data-subagent-id]")).toBeNull();
    const branch = within(row).getByText("child-work", { selector: ".flat-project-row__branch-text" }).closest<HTMLElement>(".flat-project-row__branch")!;
    expect(branch).toHaveClass("flat-project-row__branch");
    expect(branch.querySelector("svg")).not.toBeNull();
    const dot = within(row).getByRole("img", { name: "等待处理" });
    expect(dot).toHaveClass("elo-status-dot--waiting");
    expect(branch.nextElementSibling).toBe(dot);
  });
});
