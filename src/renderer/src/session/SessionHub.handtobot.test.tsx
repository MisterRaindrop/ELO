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
  sessions: [
    { id: "s1", provider: "tmux", hostId: "host-1", remoteSessionId: "1", displayName: "api", cwd: "/srv/app", runtimeState: "ready" },
    { id: "s2", provider: "tmux", hostId: "host-1", remoteSessionId: "2", displayName: "worker", cwd: "/srv/app", runtimeState: "ready" },
  ],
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
      projects={{ directories: [], expanded: ["host:host-1"] }} onProjectsChange={vi.fn()} {...overrides}
    />
  );
}

describe("SessionHub 交给 Bot…", () => {
  it("hands a machine folder's sessions to a Bot from its menu", () => {
    const onHandToBot = vi.fn();
    render(hub({ onHandToBot }));
    fireEvent.click(screen.getByRole("button", { name: "文件夹操作: dev" }));
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "交给 Bot…" }));
    expect(onHandToBot).toHaveBeenCalledWith({ label: "dev", sessions: host.sessions });
  });

  it("hands one session from its row's menu", () => {
    const onHandToBot = vi.fn();
    render(hub({ onHandToBot }));
    const row = screen.getAllByText("api").find((element) => element.closest("[data-session-id], .sidebar-session"));
    fireEvent.contextMenu(row!);
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "交给 Bot…" }));
    expect(onHandToBot).toHaveBeenCalledWith({ label: "api", sessions: [host.sessions[0]] });
  });

  it("leaves it out where the app offers no hand-over", () => {
    render(hub());
    fireEvent.click(screen.getByRole("button", { name: "文件夹操作: dev" }));
    expect(within(screen.getByRole("menu")).queryByRole("menuitem", { name: "交给 Bot…" })).toBeNull();
  });
});
