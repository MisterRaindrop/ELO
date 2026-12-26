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
    { id: "s3", provider: "tmux", hostId: "host-1", remoteSessionId: "3", displayName: "build", cwd: "/srv/tools", runtimeState: "ready" },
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

function openSessionMenu() {
  const row = screen.getByRole("button", { name: "api" });
  expect(row).toHaveClass("flat-project-row");
  fireEvent.contextMenu(row);
  return within(screen.getByRole("menu", { name: "会话操作" }));
}

describe("SessionHub 交给 Bot…", () => {
  it("hands over only the clicked project's sessions, excluding other directories on the host", () => {
    const onHandToBot = vi.fn();
    render(hub({ onHandToBot }));
    fireEvent.click(openDirectoryMenu().getByRole("menuitem", { name: "交给 Bot…" }));
    expect(onHandToBot).toHaveBeenCalledExactlyOnceWith({ label: "app", sessions: [host.sessions[0], host.sessions[1]] });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("hands over all of the host's sessions through the linked machine menu", () => {
    const onHandToBot = vi.fn();
    render(hub({ onHandToBot }));
    fireEvent.click(openDirectoryMenu().getByRole("menuitem", { name: "文件夹操作 · dev →" }));
    const machine = screen.getByRole("menu", { name: "文件夹操作" });
    fireEvent.click(within(machine).getByRole("menuitem", { name: "交给 Bot…" }));
    expect(onHandToBot).toHaveBeenCalledExactlyOnceWith({ label: "dev", sessions: host.sessions });
  });

  it("hands one session from its row's menu", () => {
    const onHandToBot = vi.fn();
    render(hub({ onHandToBot }));
    fireEvent.click(openSessionMenu().getByRole("menuitem", { name: "交给 Bot…" }));
    expect(onHandToBot).toHaveBeenCalledExactlyOnceWith({ label: "api", sessions: [host.sessions[0]] });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it.each([openDirectoryMenu, openSessionMenu])("omits the action without a hand-over callback in %s", (openMenu) => {
    render(hub());
    expect(openMenu().queryByRole("menuitem", { name: "交给 Bot…" })).toBeNull();
  });
});
