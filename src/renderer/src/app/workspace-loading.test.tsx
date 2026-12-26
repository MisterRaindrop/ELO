// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { autopilotChannels, defaultAutopilotSettings, type AutopilotBrowserCommand } from "../../../shared/autopilot-contracts";
import { ipcChannels } from "../../../shared/contracts";
import { dailyChatChannels } from "../../../shared/daily-chat";
import { App } from "../App";

// Each lazy chunk is transformed on its first import in this suite.
const chunkWait = { timeout: 4_000 };

const failure = vi.hoisted(() => {
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
  return { autopilot: false, bot: false };
});

vi.mock(import("../autopilot/AutopilotWorkspace"), async (original) => {
  const mod = await original();
  return { ...mod, AutopilotWorkspace(props: ComponentProps<typeof mod.AutopilotWorkspace>) {
    if (failure.autopilot) throw new Error("Autopilot unavailable");
    return <mod.AutopilotWorkspace {...props} />;
  } };
});
vi.mock(import("../bot/BotWorkspace"), async (original) => {
  const mod = await original();
  return { ...mod, BotWorkspace(props: ComponentProps<typeof mod.BotWorkspace>) {
    if (failure.bot) throw new Error("Bot unavailable");
    return <mod.BotWorkspace {...props} />;
  } };
});
vi.mock(import("../daily-chat/PromoteDailyChatDialog"), () => ({
  PromoteDailyChatDialog() { throw new Error("Promotion unavailable"); },
}));
vi.mock(import("../daily-chat/DailyChatWorkspace"), async (original) => {
  const mod = await original();
  return { DailyChatWorkspace(props: ComponentProps<typeof mod.DailyChatWorkspace>) {
    if (props.summary?.id === "broken") throw new Error("Chat unavailable");
    return <mod.DailyChatWorkspace {...props} />;
  } };
});

afterEach(() => {
  cleanup();
  failure.autopilot = failure.bot = false;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "");
  window.localStorage?.clear?.();
});

function channel<T>() {
  const listeners = new Set<(event: T) => void>();
  return {
    subscribe(listener: (event: T) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(event: T) { for (const listener of listeners) listener(event); },
    listeners,
  };
}

function launch() {
  const commands = channel<AutopilotBrowserCommand>();
  const focus = channel<string>();
  const changed = channel<void>();
  const botChanged = channel<{ conversationIds: string[] }>();
  const runs = ["one", "two"].map((id) => ({
    id, projectId: "project", title: id, state: "running", backend: "codex", goal: id,
  }));
  const states = vi.fn().mockResolvedValue([]);
  const names = vi.fn().mockResolvedValue([]);
  const reply = vi.fn();
  const invoke = vi.fn(async (key: string, input?: unknown) => {
    if (key === ipcChannels.snapshotGet) return { language: "zh-CN", hosts: [], tasks: [], stages: [] };
    if (key === dailyChatChannels.list) return {
      summaryVersion: 1,
      chats: ["healthy", "broken"].map((id) => ({
        id, title: id, driver: "codex", binding: { kind: "cli", provider: "codex", accountId: "local" },
        createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z",
        pinned: false, status: "idle", hasPendingPrompt: false, unread: false, lastReplySeq: 0, readReplySeq: 0,
      })),
    };
    if (key === dailyChatChannels.models) return { models: [] };
    if (key === dailyChatChannels.snapshot) return {
      chatId: (input as { chatId: string }).chatId, snapshotVersion: 1,
      snapshot: { agent: "codex", status: "idle", events: [], hasEarlier: false },
    };
    if (key === "bot:snapshot") return { bots: [], conversations: [] };
    if (key === autopilotChannels.snapshot) return {
      projects: [], forges: [], loops: [], runs, openDecisions: [], openApprovals: [],
      settings: defaultAutopilotSettings, backends: [],
    };
    if (key === autopilotChannels.runDetail) return {
      run: runs.find(({ id }) => id === input), events: [], findings: [], decisions: [], approvals: [], comments: [], subWorkers: [],
    };
    if (key === autopilotChannels.browserCommandReply) reply(input);
    return undefined;
  });
  const subscribe = () => () => undefined;
  vi.stubGlobal("moshi", {
    invoke, send: vi.fn(), onSnapshotChanged: subscribe, onTerminalData: subscribe,
    onTerminalExit: subscribe, onTerminalShellEvent: subscribe, onTerminalError: subscribe,
    onDailyChatSummaryPatch: subscribe, onDailyChatSnapshotPatch: subscribe,
    autopilotRunStates: states, botConversationNames: names, onBotChanged: botChanged.subscribe,
    onAutopilotBrowserCommand: commands.subscribe, onAutopilotFocus: focus.subscribe, onAutopilotChanged: changed.subscribe,
  });
  const view = render(<App />);
  const open = (id: string) => commands.emit({ requestId: id, runId: id, action: "open", url: `https://example.test/${id}` });
  return { view, open, reply, commands, focus, changed, botChanged, states, names, invoke };
}

it("drains cold browser commands once in order, without switching the active workspace", async () => {
  const { view, open, commands, reply, invoke } = launch();
  expect(screen.queryByTestId("autopilot-workspace")).toBeNull();
  act(() => { open("one"); open("two"); open("one"); });
  await waitFor(() => expect(reply).toHaveBeenCalledTimes(2), chunkWait);
  act(() => open("one"));
  expect(reply.mock.calls.map(([value]) => value)).toEqual(["one", "two"].map((id) => ({
    requestId: id, result: { ok: true, url: `https://example.test/${id}` },
  })));
  expect(screen.getByTestId("autopilot-workspace").closest("[hidden]")).toBeTruthy();
  expect(document.querySelector(".bot-workspace")).toBeNull();
  expect(invoke.mock.calls.map(([key]) => key)).not.toContain(autopilotChannels.runMarkRead);
  expect(commands.listeners.size).toBe(1);
  view.unmount();
  expect(commands.listeners.size).toBe(0);
});

it("rejects queued commands on workspace failure, keeps badges live and retries on new commands", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  failure.autopilot = true;
  const { open, reply, changed, states } = launch();
  act(() => { open("one"); open("two"); });
  await waitFor(() => expect(reply).toHaveBeenCalledTimes(2), chunkWait);
  expect(reply.mock.calls.map(([value]) => value)).toEqual(["one", "two"].map((requestId) => ({
    requestId, error: "Autopilot unavailable",
  })));
  states.mockResolvedValue([{ state: "inbox_ready", unread: true }]);
  act(() => changed.emit());
  await waitFor(() => expect(screen.getByRole("button", { name: "Bot" }).querySelector(".sidebar-nav-item__dot")).toBeTruthy());
  failure.autopilot = false;
  act(() => open("unlisted"));
  await waitFor(() => expect(reply).toHaveBeenLastCalledWith({ requestId: "unlisted", error: "Autopilot run unavailable" }));
  expect(changed.listeners.size).toBe(1);
});

it("mounts the Bot sidebar on direct Autopilot focus and resumes summaries after render failure", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { focus, changed, states, names } = launch();
  act(() => focus.emit("one"));
  expect(await screen.findByRole("button", { name: "发起新对话" }, chunkWait)).toBeTruthy();
  expect(await screen.findByRole("heading", { name: "one" }, chunkWait)).toBeTruthy();
  expect(document.querySelector(".bot-workspace")?.hasAttribute("hidden")).toBe(true);
  await waitFor(() => expect(changed.listeners.size).toBe(1));
  states.mockClear();
  names.mockClear();
  failure.autopilot = failure.bot = true;
  act(() => focus.emit("two"));
  fireEvent.click(screen.getByRole("button", { name: "Bot" }));
  await waitFor(() => {
    expect(states).toHaveBeenCalled();
    expect(names).toHaveBeenCalled();
  });
});

it("shows a dismissible Runtime Center error in Sessions and retries on the next shortcut", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  failure.bot = true;
  const { names, botChanged } = launch();
  const shortcut = () => fireEvent.keyDown(window, { key: "®", code: "KeyR", metaKey: true, altKey: true });
  shortcut();
  await screen.findByText("Bot unavailable", undefined, chunkWait);
  const feedback = screen.getByRole("dialog", { name: "运行中心窗口" });
  expect(within(feedback).getByRole("alert").textContent).toContain("Bot unavailable");
  expect(within(feedback).getByRole("button", { name: "重试" })).toBeTruthy();
  fireEvent.click(within(feedback).getByRole("button", { name: "返回" }));
  names.mockClear();
  act(() => botChanged.emit({ conversationIds: [] }));
  await waitFor(() => expect(names).toHaveBeenCalledOnce());
  failure.bot = false;
  shortcut();
  expect(await screen.findByRole("dialog", { name: "运行中心" }, chunkWait)).toBeTruthy();
  shortcut();
  expect(screen.queryByRole("dialog", { name: "运行中心" })).toBeNull();
});

it("recovers on a different chat and keeps its body mounted when either promotion entry fails", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  launch();
  fireEvent.click(screen.getByRole("tab", { name: "Chat" }));
  const sidebar = within(screen.getByRole("region", { name: "侧栏" }));
  fireEvent.click(await sidebar.findByRole("button", { name: "broken" }));
  await screen.findByText("Chat unavailable", undefined, chunkWait);
  const healthy = sidebar.getByRole("button", { name: "healthy" });
  fireEvent.click(healthy);
  const heading = await screen.findByRole("heading", { name: "healthy" });
  for (const showMenu of [
    () => fireEvent.contextMenu(healthy),
    () => fireEvent.click(within(heading.closest("header")!).getByRole("button", { name: "更多操作" })),
  ]) {
    showMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "转入项目工作区…" }));
    await screen.findByText("Promotion unavailable", undefined, chunkWait);
    expect(screen.getByRole("heading", { name: "healthy" })).toBe(heading);
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    expect(screen.queryByText("Promotion unavailable")).toBeNull();
  }
});
