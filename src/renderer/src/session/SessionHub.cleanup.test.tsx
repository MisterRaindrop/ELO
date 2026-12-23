// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostSnapshot } from "../../../shared/contracts";
import { SessionHub, type SessionHubProps } from "./SessionHub";

const host: HostSnapshot = {
  host: {
    id: "host-1", displayName: "dev", address: "10.0.0.5", sshPort: 22, username: "root", authKind: "ssh-agent",
    preferredTransport: "ssh", createdAt: "2026-09-08T00:00:00.000Z", updatedAt: "2026-09-08T00:00:00.000Z",
  },
  runtimeState: "online",
  sessions: [{ id: "s1", provider: "tmux", hostId: "host-1", remoteSessionId: "1", displayName: "1", cwd: "/srv/app", runtimeState: "ready" }],
};

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function hub(overrides: Partial<SessionHubProps> = {}): React.JSX.Element {
  return (
    <SessionHub
      hosts={[host]} language="zh-CN" onSelectSession={vi.fn()} onMoveHost={vi.fn()} onDeleteSession={vi.fn()}
      onMoveSession={vi.fn()} onSyncHost={vi.fn()} onConnectHost={vi.fn()} onNewSession={vi.fn()}
      onSearch={vi.fn()} onOpenTasks={vi.fn()} onOpenAutomation={vi.fn()} onOpenPhone={vi.fn()} onOpenSettings={vi.fn()} onToggleBoard={vi.fn()}
      projects={{ directories: [], expanded: [] }} onProjectsChange={vi.fn()} {...overrides}
    />
  );
}

describe("SessionHub worktree cleanup entry", () => {
  it("offers 清理 worktree… in a machine folder's menu, scoped to its host", () => {
    const onCleanupWorktrees = vi.fn();
    render(hub({ onCleanupWorktrees }));
    fireEvent.click(screen.getByRole("button", { name: "文件夹操作: dev" }));
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "清理 worktree…" }));
    expect(onCleanupWorktrees).toHaveBeenCalledWith({ hostId: "host-1" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("leaves it out where the app offers no cleanup", () => {
    render(hub());
    fireEvent.click(screen.getByRole("button", { name: "文件夹操作: dev" }));
    expect(within(screen.getByRole("menu")).queryByRole("menuitem", { name: "清理 worktree…" })).toBeNull();
  });
});
