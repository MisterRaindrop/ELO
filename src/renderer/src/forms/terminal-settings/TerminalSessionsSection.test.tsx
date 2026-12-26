// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TerminalSessionsSection, TerminalSettingsContext, type TerminalSettingsContextValue } from "./TerminalSessionsSection";
import { settingsInvokeChannels } from "../../../../shared/settings/settings-channels";
import { terminalSettingsChannels as channels, type TerminalDaemonDiagnostic, type TerminalSettingsScope } from "../../../../shared/settings/terminal-channels";
import type { HostSnapshot } from "../../../../shared/contracts";
afterEach(cleanup);

const retiredDaemon: TerminalDaemonDiagnostic = {
  engine: "node", daemonVersion: "0.12.5", pid: 101, protocolVersion: 3,
  terminals: 2, acceptingTerminals: false, isCurrentOwn: false, capabilities: [],
};
const currentDaemon: TerminalDaemonDiagnostic = {
  engine: "rust", daemonVersion: "0.12.6", pid: 101, protocolVersion: 3,
  terminals: 0, acceptingTerminals: true, isCurrentOwn: true, capabilities: [],
};

function renderSection(invoke: TerminalSettingsContextValue["invoke"]) {
  const hosts = [
    { host: { id: "h", displayName: "This Mac" }, sessions: [] },
    { host: { id: "remote", displayName: "Remote", sessionKeeper: "daemon" }, sessions: [] },
  ] as unknown as HostSnapshot[];
  render(
    <TerminalSettingsContext.Provider value={{ hosts, invoke, onCloseView: vi.fn(), onOpen: vi.fn() }}>
      <TerminalSessionsSection language="en" />
    </TerminalSettingsContext.Provider>,
  );
}

it("queries the configured keeper immediately, separates list errors from empty results and retries", async () => {
  const hosts = [
    { host: { id: "local", sessionKeeper: "daemon", displayName: "This Mac" } },
    { host: { id: "remote", sessionKeeper: "tmux", displayName: "Remote" } },
  ] as unknown as HostSnapshot[];
  const invoke = vi.fn().mockRejectedValueOnce(new Error("RemoteCommandError")).mockResolvedValue([]);
  render(<TerminalSettingsContext.Provider value={{ hosts, invoke, onOpen: vi.fn(), onCloseView: vi.fn() }}>
    <TerminalSessionsSection language="en" />
  </TerminalSettingsContext.Provider>);
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not load sessions");
  expect(invoke).toHaveBeenNthCalledWith(1, channels.sessionsList, { hostId: "local", backend: "moshi" });
  expect(screen.queryByText("No sessions")).toBeNull();
  expect(screen.getByRole("button", { name: "Restart daemon" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(await screen.findByText("No sessions")).toBeVisible();
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.change(screen.getByRole("combobox", { name: "Host" }), { target: { value: "remote" } });
  await waitFor(() => expect(invoke).toHaveBeenLastCalledWith(channels.sessionsList, { hostId: "remote", backend: "tmux" }));
});

it("allows the daemon diagnostics query through the settings invoke whitelist", () => {
  expect(settingsInvokeChannels).toContain(channels.daemonDiagnostics);
});

it("shows read-only daemon diagnostics and updates the coexistence notice on refresh", async () => {
  let diagnostics: TerminalDaemonDiagnostic[] = [retiredDaemon, { ...currentDaemon, routingBlock: "endpoint-unreachable" }];
  const invoke = vi.fn(async (channel: string) => channel === channels.daemonDiagnostics ? diagnostics : []);
  renderSection(invoke);

  expect(invoke).not.toHaveBeenCalledWith(channels.daemonDiagnostics, expect.anything());
  fireEvent.change(screen.getByRole("combobox", { name: "Backend" }), { target: { value: "moshi" } });

  const list = await screen.findByRole("list", { name: "Daemon diagnostics" });
  expect(invoke).toHaveBeenCalledWith(channels.daemonDiagnostics, { hostId: "h", backend: "moshi" });
  const instances = within(list).getAllByRole("listitem");
  expect(instances).toHaveLength(2);
  for (const label of ["Version 0.12.5", "Engine node", "PID 101", "Active terminals 2", "Closed to new terminals"]) {
    expect(within(instances[0]).getByText(label)).toBeVisible();
  }
  expect(within(instances[0]).queryByText("Current daemon")).toBeNull();
  for (const label of ["Version 0.12.6", "Engine rust", "PID 101", "Active terminals 0", "Accepting new terminals", "Current daemon"]) {
    expect(within(instances[1]).getByText(label)).toBeVisible();
  }
  expect(within(instances[1]).getByText("Cannot switch engines because a daemon is unreachable.")).toBeVisible();
  expect(within(list).queryByRole("button")).toBeNull();
  expect(screen.getByRole("status")).toHaveTextContent("Multiple daemons are running.");
  expect(screen.getByRole("status")).toHaveTextContent("release their resources automatically when they finish.");
  expect(screen.getByRole("status")).toHaveTextContent("Restart daemon and confirm.");
  expect(screen.getByRole("button", { name: "Restart daemon" })).toBeEnabled();
  expect(invoke).not.toHaveBeenCalledWith(channels.sessionsAction, expect.anything());

  diagnostics = [{ ...currentDaemon, routingBlock: "missing-owner-proof" }];
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  const refreshed = await screen.findByRole("list", { name: "Daemon diagnostics" });
  expect(within(refreshed).getAllByRole("listitem")).toHaveLength(1);
  expect(refreshed).toHaveTextContent("Cannot switch engines because a daemon cannot verify terminal ownership.");
  expect(screen.queryByRole("status")).toBeNull();
});

it("discards an in-flight diagnostics reply when switching to another host", async () => {
  let resolveDiagnostics!: (rows: TerminalDaemonDiagnostic[]) => void;
  const localDiagnostics = new Promise<TerminalDaemonDiagnostic[]>((resolve) => { resolveDiagnostics = resolve; });
  const invoke = vi.fn<TerminalSettingsContextValue["invoke"]>(async (channel, payload) => {
    const scope = payload as TerminalSettingsScope;
    return channel === channels.daemonDiagnostics && scope.hostId === "h" ? localDiagnostics : [];
  });
  renderSection(invoke);
  fireEvent.change(screen.getByRole("combobox", { name: "Backend" }), { target: { value: "moshi" } });
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.daemonDiagnostics, { hostId: "h", backend: "moshi" }));

  fireEvent.change(screen.getByRole("combobox", { name: "Host" }), { target: { value: "remote" } });
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.daemonDiagnostics, { hostId: "remote", backend: "moshi" }));
  await act(async () => { resolveDiagnostics([retiredDaemon, currentDaemon]); });
  expect(screen.queryByRole("list", { name: "Daemon diagnostics" })).toBeNull();
  expect(screen.queryByRole("status")).toBeNull();
});

it("keeps session management available when the diagnostic query fails", async () => {
  const invoke = vi.fn<TerminalSettingsContextValue["invoke"]>(async (channel, payload) => {
    if (channel === channels.daemonDiagnostics) throw new Error("Diagnostics unavailable");
    const scope = payload as TerminalSettingsScope;
    return scope.backend === "moshi" ? [{ ...scope, name: "work" }] : [];
  });
  renderSection(invoke);
  fireEvent.change(screen.getByRole("combobox", { name: "Backend" }), { target: { value: "moshi" } });

  expect(await screen.findByRole("alert")).toHaveTextContent("Could not read daemon diagnostics.");
  expect(screen.getByText("work")).toBeVisible();
  expect(screen.getByRole("button", { name: "Restart daemon" })).toBeEnabled();
});

it("lets users restart as soon as sessions load while diagnostics are pending", async () => {
  let finishDiagnostics!: (rows: TerminalDaemonDiagnostic[]) => void;
  const diagnostics = new Promise<TerminalDaemonDiagnostic[]>((resolve) => { finishDiagnostics = resolve; });
  const invoke = vi.fn<TerminalSettingsContextValue["invoke"]>(async (channel, payload) => {
    if (channel === channels.daemonDiagnostics) return diagnostics;
    const scope = payload as TerminalSettingsScope;
    return channel === channels.sessionsList && scope.backend === "moshi" ? [{ ...scope, name: "work" }] : [];
  });
  renderSection(invoke);
  fireEvent.change(screen.getByRole("combobox", { name: "Backend" }), { target: { value: "moshi" } });
  await screen.findByText("work");
  expect(invoke).toHaveBeenCalledWith(channels.daemonDiagnostics, { hostId: "h", backend: "moshi" });
  const restart = screen.getByRole("button", { name: "Restart daemon" });
  expect(restart).toBeEnabled();
  fireEvent.click(restart);
  const dialog = screen.getByRole("alertdialog");
  expect(dialog).toHaveTextContent("Affects 1 session");
  fireEvent.click(within(dialog).getByRole("button", { name: "Confirm" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.sessionsAction, { hostId: "h", backend: "moshi", action: "restart-daemon", confirmed: true }));
  await waitFor(() => expect(restart).toBeEnabled());
  await act(async () => { finishDiagnostics([currentDaemon]); });
  expect(screen.getByRole("list", { name: "Daemon diagnostics" })).toBeVisible();
});

it("names the selected host, backend and affected session count before a daemon restart", async () => {
  const invoke = vi.fn().mockImplementation((channel, scope) => Promise.resolve(
    channel === channels.sessionsList && scope.backend === "moshi" ? ["one", "two"].map((name) => ({ hostId: "h", backend: "moshi", name })) : [],
  ));
  render(<TerminalSettingsContext.Provider value={{ hosts: [{ host: { id: "h", displayName: "Host host-a" }, sessions: [] }] as unknown as HostSnapshot[], invoke, onCloseView: vi.fn(), onOpen: vi.fn() }}><TerminalSessionsSection language="en" /></TerminalSettingsContext.Provider>);
  fireEvent.change(screen.getByRole("combobox", { name: "Backend" }), { target: { value: "moshi" } });
  await screen.findByText("two");
  const restart = screen.getByRole("button", { name: "Restart daemon" });
  await waitFor(() => expect(restart).toBeEnabled());
  fireEvent.click(restart);
  const dialog = screen.getByRole("alertdialog");
  expect(dialog).toHaveTextContent("Host host-a · ELO daemon");
  expect(dialog).toHaveTextContent("Affects 2 sessions");
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(invoke).not.toHaveBeenCalledWith(channels.sessionsAction, expect.anything());
});
it("confirms scoped actions, cancels without side effects, and separates close from end/restart", async () => {
  const invoke = vi.fn().mockResolvedValue([{ hostId: "h", backend: "tmux", name: "work", sessionId: "s" }]);
  const onCloseView = vi.fn(); const onOpen = vi.fn();
  render(<TerminalSettingsContext.Provider value={{ hosts: [{ host: { id: "h", displayName: "Host" }, sessions: [] }] as unknown as HostSnapshot[], invoke, onCloseView, onOpen }}><TerminalSessionsSection language="en" /></TerminalSettingsContext.Provider>);
  fireEvent.click(await screen.findByRole("button", { name: "Close view" }));
  expect(onCloseView).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(onCloseView).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Close view" }));
  fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Confirm" }));
  await waitFor(() => expect(onCloseView).toHaveBeenCalledWith({ hostId: "h", backend: "tmux", name: "work", sessionId: "s" }));
  expect(invoke).not.toHaveBeenCalledWith(channels.sessionsAction, expect.anything());
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "Jump to session" }));
  expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ hostId: "h", backend: "tmux", name: "work" }));
  fireEvent.click(screen.getByRole("button", { name: "End tmux session" }));
  expect(invoke).not.toHaveBeenCalledWith(channels.sessionsAction, expect.anything());
  fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Confirm" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.sessionsAction, { hostId: "h", backend: "tmux", action: "end-tmux", name: "work", confirmed: true }));
  invoke.mockResolvedValue([]);
  fireEvent.change(screen.getByRole("combobox", { name: "Backend" }), { target: { value: "moshi" } });
  const restart = screen.getByRole("button", { name: "Restart daemon" });
  await waitFor(() => expect(restart).toBeEnabled());
  fireEvent.click(restart);
  fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Confirm" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(channels.sessionsAction, { hostId: "h", backend: "moshi", action: "restart-daemon", confirmed: true }));
});
