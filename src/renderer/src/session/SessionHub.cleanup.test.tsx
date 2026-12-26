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
      hosts={[host]} language="zh-CN" appMode="work" onSelectSession={vi.fn()} onMoveHost={vi.fn()} onDeleteSession={vi.fn()}
      onMoveSession={vi.fn()} onSyncHost={vi.fn()} onConnectHost={vi.fn()} onNewSession={vi.fn()}
      onSearch={vi.fn()} onOpenSettings={vi.fn()} {...overrides}
    />
  );
}

function openDirectoryMenu() {
  const toggle = screen.getByRole("button", { name: "app ☁ dev" });
  fireEvent.contextMenu(toggle.closest(".flat-project-group__header")!);
  return within(screen.getByRole("menu", { name: "目录操作" }));
}

describe("SessionHub worktree cleanup entry", () => {
  it("scopes cleanup to the clicked project and host even when another host has the same path", () => {
    const otherHost: HostSnapshot = {
      ...host,
      host: { ...host.host, id: "host-2", displayName: "staging", address: "10.0.0.6" },
      sessions: [{ ...host.sessions[0], hostId: "host-2", id: "s2" }],
    };
    const onCleanupWorktrees = vi.fn();
    render(hub({ hosts: [otherHost, host], onCleanupWorktrees }));
    fireEvent.click(openDirectoryMenu().getByRole("menuitem", { name: "清理 worktree…" }));
    expect(onCleanupWorktrees).toHaveBeenCalledExactlyOnceWith({ hostId: "host-1", directory: "/srv/app" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("still offers host-wide cleanup through the directory menu's machine actions", () => {
    const onCleanupWorktrees = vi.fn();
    render(hub({ onCleanupWorktrees }));
    fireEvent.click(openDirectoryMenu().getByRole("menuitem", { name: "文件夹操作 · dev →" }));
    const machine = screen.getByRole("menu", { name: "文件夹操作" });
    fireEvent.click(within(machine).getByRole("menuitem", { name: "清理 worktree…" }));
    expect(onCleanupWorktrees).toHaveBeenCalledExactlyOnceWith({ hostId: "host-1" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("leaves it out where the app offers no cleanup", () => {
    render(hub());
    expect(openDirectoryMenu().queryByRole("menuitem", { name: "清理 worktree…" })).toBeNull();
  });
});
