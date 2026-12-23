// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  agentCliUpdateChannels,
  agentCliUpdateEventChannels,
  type AgentCliUpdateAgent,
  type AgentCliUpdateHostState,
  type AgentCliUpdateItem,
  type AgentCliUpdateSnapshot,
} from "../../../shared/agent-cli-update";
import { ipcChannels } from "../../../shared/contracts";
import {
  AgentCliUpdateFailedDialog,
  AgentCliUpdateInlineButton,
  AgentCliUpdateStatusSegment,
  useAgentCliUpdates,
} from "./index";

const finishedAt = "2026-12-08T00:00:00Z";
const diagnostic = { category: "network", summary: "Registry unavailable", command: "codex update", lines: ["Error: ETIMEDOUT", "token=[redacted]"] } as const;

function item(agent: AgentCliUpdateAgent, overrides: Partial<AgentCliUpdateItem> = {}): AgentCliUpdateItem {
  return {
    agent, hostId: "local", installedVersion: "1.0.0", latestVersion: "1.1.0", installId: `${agent}-install`,
    command: `${agent} update`, channel: "npm", runnable: true, ...overrides,
  };
}

function host(updates: AgentCliUpdateItem[] = [], overrides: Partial<AgentCliUpdateHostState> = {}): AgentCliUpdateHostState {
  return { hostId: "local", hostName: "This Mac", isLocal: true, updates, runs: {}, checking: false, ...overrides };
}

function actions() {
  return {
    checkHost: vi.fn(async () => undefined), runUpdate: vi.fn(async () => undefined),
    runAll: vi.fn(async () => undefined), openFailure: vi.fn(),
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Agent CLI update controller", () => {
  it("loads state and uses the optional default preload bridge", async () => {
    const initial = { hosts: [host([item("codex")])] };
    const invoke = vi.fn(async () => initial);
    const unsubscribe = vi.fn();
    const onAgentCliUpdateChanged = vi.fn(() => unsubscribe);
    vi.stubGlobal("moshi", { invoke, onAgentCliUpdateChanged });
    const { result, unmount } = renderHook(() => useAgentCliUpdates());

    await waitFor(() => expect(result.current.snapshot).toBe(initial));
    expect(invoke).toHaveBeenCalledWith(agentCliUpdateChannels.getState, undefined);
    expect(onAgentCliUpdateChanged).toHaveBeenCalledWith(expect.any(Function));
    unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("keeps a newer event over an in-flight initial snapshot and uses the installation id for commands", async () => {
    let resolveInitial!: (next: AgentCliUpdateSnapshot) => void;
    let emit!: (next: AgentCliUpdateSnapshot) => void;
    const initial = new Promise<AgentCliUpdateSnapshot>((resolve) => { resolveInitial = resolve; });
    const invoke = vi.fn((channel: string, _payload?: unknown) => channel === agentCliUpdateChannels.getState ? initial : Promise.resolve());
    const unsubscribe = vi.fn();
    const subscribe = vi.fn((_channel: string, listener: typeof emit) => { emit = listener; return unsubscribe; });
    const { result, unmount } = renderHook(() => useAgentCliUpdates({ invoke, subscribe }));
    expect(subscribe).toHaveBeenCalledWith(agentCliUpdateEventChannels.changed, expect.any(Function));

    const next = { hosts: [host([item("codex")], { runs: {
      codex: { phase: "failed", finishedAt, installId: "codex-install", diagnostic: { ...diagnostic, lines: [...diagnostic.lines] } },
    } })] };
    act(() => emit(next));
    await act(async () => resolveInitial({ hosts: [] }));
    expect(result.current.snapshot).toBe(next);

    act(() => result.current.openFailure("local", "codex"));
    expect(result.current.activeFailure).toMatchObject({ hostName: "This Mac", phase: "failed", diagnostic, command: "codex update" });
    await act(async () => {
      await result.current.checkHost("local", { shortCooldown: true });
      await result.current.runUpdate("local", "codex", "codex-install");
      await result.current.runAll();
      await result.current.runAll("local");
      result.current.closeFailure();
    });
    expect(invoke.mock.calls.slice(1)).toEqual([
      [agentCliUpdateChannels.check, { hostId: "local", shortCooldown: true }],
      [agentCliUpdateChannels.run, { hostId: "local", agentId: "codex", expectedInstallId: "codex-install" }],
      [agentCliUpdateChannels.runAll, {}],
      [agentCliUpdateChannels.runAll, { hostId: "local" }],
    ]);
    expect(result.current.activeFailure).toBeNull();
    unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
});

describe("Agent CLI updates UI", () => {
  it("hides an empty status segment, checks visible hosts on open, and shows actions and versions for a local host", () => {
    const callbacks = actions();
    const invoke = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("moshi", { invoke });
    const renderSegment = (updates: AgentCliUpdateItem[]) => (
      <AgentCliUpdateStatusSegment language="zh-CN" snapshot={{ hosts: [host(updates), host([], { hostId: "empty", isLocal: false })] }} {...callbacks} />
    );
    const { rerender } = render(renderSegment([]));
    expect(screen.queryByRole("button")).toBeNull();

    rerender(renderSegment([item("claude", { stale: true }), item("codex"), item("grok", { runnable: false, command: "brew upgrade grok" })]));
    const trigger = screen.getByRole("button", { name: "3 个 CLI 更新" });
    fireEvent.click(trigger);
    expect(callbacks.checkHost.mock.calls).toEqual([["local", { shortCooldown: true }]]);
    const dialog = within(screen.getByRole("dialog", { name: "CLIs" }));
    expect(dialog.queryByRole("heading", { name: "This Mac" })).toBeNull();
    expect(dialog.getAllByText("v1.0.0 → v1.1.0")).toHaveLength(3);
    expect(dialog.getByText("缓存版本")).toBeVisible();
    expect(dialog.getByText("brew upgrade grok")).toBeVisible();
    fireEvent.click(dialog.getByRole("button", { name: "复制" }));
    expect(invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, { text: "brew upgrade grok" });
    fireEvent.click(within(dialog.getByText("Codex").closest("li")!).getByRole("button", { name: "更新" }));
    expect(callbacks.runUpdate).toHaveBeenCalledWith("local", "codex", "codex-install");
    fireEvent.click(dialog.getByRole("button", { name: "全部更新" }));
    expect(callbacks.runAll).toHaveBeenCalledOnce();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(trigger).toHaveFocus();
    fireEvent.click(trigger);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("groups hosts with run-only rows and renders queued, running, pending, unknown, and retry actions", () => {
    const callbacks = actions();
    const local = host([], { runs: {
      claude: { phase: "queued", installId: "1" },
      codex: { phase: "running", startedAt: finishedAt, installId: "2" },
      opencode: { phase: "pending-restart", installId: "3", finishedAt, message: "Applied on restart" },
    } });
    const remote = host([], { hostId: "box", hostName: "Build host", isLocal: false, runs: {
      grok: { phase: "unknown", installId: "4", finishedAt, diagnostic: { ...diagnostic, lines: [] } },
      cursor: { phase: "failed", installId: "5", finishedAt, diagnostic: { ...diagnostic, lines: [] } },
    } });
    const segment = (hosts: AgentCliUpdateHostState[]) => <AgentCliUpdateStatusSegment snapshot={{ hosts }} language="en" {...callbacks} />;
    const { rerender } = render(segment([local, remote]));
    fireEvent.click(screen.getByRole("button", { name: "Updating CLIs" }));
    expect(callbacks.checkHost.mock.calls).toEqual([["local", { shortCooldown: true }], ["box", { shortCooldown: true }]]);
    expect(screen.getByRole("heading", { name: "This Mac" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Build host" })).toBeVisible();
    expect(screen.getByText("Queued")).toBeVisible();
    expect(screen.getByText("Updating…").querySelector(".agent-cli-update__spinner")).toBeInTheDocument();
    expect(screen.getByText("Applies after restart")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Update all" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Verify again" }));
    expect(callbacks.checkHost).toHaveBeenLastCalledWith("box", { force: true });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(callbacks.runUpdate).toHaveBeenCalledWith("box", "cursor", "5");
    fireEvent.click(screen.getByRole("button", { name: "Status unknown" }));
    expect(callbacks.openFailure).toHaveBeenCalledWith("box", "grok");

    rerender(segment([remote]));
    fireEvent.click(screen.getByRole("button", { name: "CLI update failed" }));
    fireEvent.click(screen.getByRole("button", { name: "Update failed" }));
    expect(callbacks.openFailure).toHaveBeenCalledWith("box", "cursor");
    rerender(segment([{ ...remote, runs: { grok: remote.runs.grok } }]));
    expect(screen.getByRole("button", { name: "CLI status needs verification" })).toBeVisible();
  });

  it("shows structured failure details, copies the command, and closes or retries", () => {
    const onClose = vi.fn();
    const onCopy = vi.fn();
    const onRetry = vi.fn();
    render(<AgentCliUpdateFailedDialog language="zh-CN" onClose={onClose} onCopy={onCopy} onRetry={onRetry} failure={{
      hostId: "box", hostName: "Build host", agent: "codex", phase: "failed", installId: "codex-install",
      diagnostic: { ...diagnostic, lines: [...diagnostic.lines] },
    }} />);
    const dialog = screen.getByRole("dialog", { name: "CLI 更新失败" });
    expect(dialog).toHaveFocus();
    expect(dialog).toHaveTextContent("Build host");
    expect(dialog).toHaveTextContent("Codex");
    expect(dialog).toHaveAccessibleDescription("Registry unavailable");
    expect(within(dialog).getByLabelText("错误摘录").textContent).toBe(diagnostic.lines.join("\n"));
    fireEvent.click(within(dialog).getByRole("button", { name: "复制命令" }));
    expect(onCopy).toHaveBeenCalledWith("codex update");
    fireEvent.keyDown(dialog, { key: "Escape" });
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "重试" }));
    expect(onClose).toHaveBeenCalledTimes(3);
    expect(onRetry).toHaveBeenCalledWith("box", "codex", "codex-install");
  });

  it("reuses the row actions for settings and scopes updates to the requested host and Agent", () => {
    const onCopy = vi.fn();
    const onRun = vi.fn();
    const onOpenFailure = vi.fn();
    const control = (state: AgentCliUpdateHostState) => (
      <AgentCliUpdateInlineButton hostId="local" agent="codex" language="en" snapshot={{ hosts: [state] }} {...{ onCopy, onRun, onOpenFailure }} />
    );
    const { rerender } = render(control(host([item("claude")])));
    expect(screen.queryByRole("button")).toBeNull();
    rerender(control(host([item("codex", { runnable: false })])));
    expect(screen.getByText("v1.0.0 → v1.1.0")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(onCopy).toHaveBeenCalledWith("codex update");
    rerender(control(host([item("codex")])));
    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    expect(onRun).toHaveBeenCalledWith("local", "codex", "codex-install");
    rerender(control(host([], { runs: { codex: { phase: "running", startedAt: finishedAt, installId: "new-id" } } })));
    expect(screen.getByText("Updating…")).toBeVisible();
    rerender(control(host([], { runs: { codex: { phase: "failed", finishedAt, installId: "new-id", diagnostic: { ...diagnostic, lines: [] } } } })));
    fireEvent.click(screen.getByRole("button", { name: "Failure details" }));
    expect(onOpenFailure).toHaveBeenCalledWith("local", "codex");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRun).toHaveBeenLastCalledWith("local", "codex", "new-id");
  });
});
