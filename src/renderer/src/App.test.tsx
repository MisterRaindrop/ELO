// @vitest-environment jsdom
import "./testing/codemirror-dom";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Profiler, StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cloudChannels,
  defaultBoardStages,
  ipcChannels,
  type AppSnapshot,
  type HostWorkbenchState,
  type SessionRecord,
  type SidebarProjectsState,
  type TerminalErrorEvent,
  type TerminalShellEvent,
  type TerminalChunk,
} from "../../shared/contracts";
import { builtinSkins, emptySkinLibrary } from "../../shared/skins";
import { surfaceWorkbenchChannels as surfaceChannels, type SurfaceWorkbenchEvent } from "../../shared/surface-workbench";
import { FLOATING_LOCAL_HOST_ID } from "../../shared/floating-workspace";
import { coreHostId } from "../../shared/execution-contracts";
import type { ChatPrompt, StructuredChatPatch, StructuredChatSummary } from "../../shared/structured-chat";
import {
  dailyChatChannels, type DailyChatCreateAndSendResponse, type DailyChatModelOption, type DailyChatSnapshotPatch,
  type DailyChatSummary, type DailyChatSummaryPatch,
} from "../../shared/daily-chat";
import { activityChannels, type SessionTitlesSnapshot } from "../../shared/activity";
import { autopilotChannels, defaultAutopilotSettings, type AutopilotRun } from "../../shared/autopilot-contracts";
import { connectorChannels, DEFAULT_CONNECTOR_SETTINGS } from "../../shared/bot-connectors";
import * as terminalRecovery from "./terminal/terminal-recovery";
import { activityInboxChannels } from "./activity/activity-threads";
import { resetActivityStoreForTests } from "./activity/activity-store";
import { voiceChannels } from "../../shared/voice";
import { VOICE_COMPANION_DEFAULT_SHORTCUT, voiceCompanionChannels, type VoiceCompanionState } from "../../shared/voice-companion";
import { CODE_EDITOR_SETTINGS_STORAGE_KEY } from "../../shared/code-editor-settings";
import { DISPLAY_SETTINGS_STORAGE_KEY, loadDisplaySettings, type DisplaySettings } from "./display-settings";
import { chatSettings, defaultChatSettings, newSessionView, setAgentSurface, setChatSettings, setGlobalChatSurface } from "./chat/chat-settings";
import { agentCatalogChannels } from "../../shared/agent-launch-defaults";
import { handoffChannels } from "../../shared/handoff";
import { worktreeChannels, type WorktreeOverview } from "../../shared/worktrees";
import { worktreeCleanupChannels, type WorktreeCleanupJob, type WorktreeCleanupCandidate } from "../../shared/worktree-cleanup";
import { TerminalLayoutStore } from "../../main/sessions/TerminalLayoutStore";
import type { MonacoCodeSurfaceProps } from "./workbench/surfaces/MonacoCodeSurface";
import { SURFACE_DOCK_MODE_STORAGE_KEY } from "./workbench/surfaces/RightSurfacePanel";

vi.mock("./skins/SkinLayer", () => ({
  SkinLayer: ({ terminalEffects }: { terminalEffects: boolean }) => <div data-testid="skin-layer" data-terminal-effects={terminalEffects} />,
  useSkinBackground: () => ({}),
}));
vi.mock("./skins/SkinTerminalPreview", () => ({ SkinTerminalPreview: () => null }));
// React.lazy caches the first editor component. Use the same probe for all routes into Monaco.
vi.mock("./workbench/surfaces/MonacoCodeSurface", () => ({
  MonacoCodeSurface: ({ hostId, workspacePath, openTarget }: MonacoCodeSurfaceProps) => (
    <output data-testid="code-editor" data-host={hostId} data-workspace={workspacePath} data-view={openTarget?.openSidebarView}>
      {openTarget?.path}
    </output>
  ),
}));

vi.hoisted(() => {
  // jsdom has no canvas; terminal and skin previews use their supported fallback.
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
});

const terminalMock = vi.hoisted(() => ({ contextReader: undefined as (() => string) | undefined, pasteCapability: true }));

const terminalProbe = vi.hoisted(() => ({
  workspace: undefined as (() => void) | undefined,
  rendered: undefined as ((connectionId: string | null) => void) | undefined,
  received: undefined as ((connectionId: string | null, chunk: TerminalChunk) => void) | undefined,
}));

vi.mock("./app/TerminalWorkspacePane", async (load) => {
  const { TerminalWorkspacePane } = await load<typeof import("./app/TerminalWorkspacePane")>();
  return {
    TerminalWorkspacePane: (props: Parameters<typeof TerminalWorkspacePane>[0]) => {
      terminalProbe.workspace?.();
      return <TerminalWorkspacePane {...props} />;
    },
  };
});

vi.mock("./terminal", async () => {
  const React = await import("react");
  return {
    TerminalView: (props: {
      connectionId: string | null;
      active?: boolean;
      takeFocus?: boolean;
      onOpenFile?: (link: { absolutePath: string; line?: number }) => void;
      onOpenWebLink?: (url: string) => void;
      onSplitRight?: () => void;
      onSplitDown?: () => void;
      onReady?: (columns: number, rows: number) => void;
      onExit?: (connectionId: string) => void;
      onInput: (connectionId: string, data: string, options?: { binary?: boolean }) => void;
      onResize: (connectionId: string, columns: number, rows: number) => void;
      subscribeData(listener: (chunk: TerminalChunk) => void, connectionId: string | null): () => void;
      colorScheme?: "dark" | "light";
      terminalTheme?: string;
      terminalFont?: string;
      terminalFontSize?: number;
      terminalSettings?: DisplaySettings;
      reconnectPaused?: boolean;
      fileLinkCwd?: string;
      skinAppearance?: { base: string };
      onContextReader?: (reader: (() => string) | undefined) => void;
      onPasteCapability?: (reader: (() => boolean) | undefined) => void;
      onBeforePasteImage?: () => boolean;
    }) => {
      terminalProbe.rendered?.(props.connectionId);
      React.useEffect(() => {
        const receive = terminalProbe.received;
        if (receive) return props.subscribeData((chunk) => receive(props.connectionId, chunk), props.connectionId);
      }, [props.connectionId, props.subscribeData]);
      React.useEffect(() => {
        props.onReady?.(100, 30);
        props.onPasteCapability?.(() => terminalMock.pasteCapability);
        if (terminalMock.contextReader) props.onContextReader?.(terminalMock.contextReader);
      }, []);
      return (
        <div
          data-terminal-active={props.active}
          data-terminal-focus={props.takeFocus}
          data-color-scheme={props.colorScheme}
          data-terminal-theme={props.terminalTheme}
          data-terminal-font={props.terminalFont}
          data-terminal-font-size={props.terminalFontSize}
          data-terminal-preferences={JSON.stringify(props.terminalSettings)}
          data-reconnect-paused={props.reconnectPaused}
          data-file-link-cwd={props.fileLinkCwd}
          data-terminal-skin-base={props.skinAppearance?.base}
        >
          {["html", "htm", "md", "markdown", "mdx"].map((extension) => <button key={extension} aria-label={`test-file-${extension}`} onClick={() => props.onOpenFile?.({ absolutePath: `/repo/preview.${extension}` })} />)}
          <button aria-label="test-web-link" onClick={() => props.onOpenWebLink?.("https://example.com/preview")} />
          <button aria-label="test-context-split-right" disabled={!props.onSplitRight} onClick={props.onSplitRight} />
          <button aria-label="test-context-split-down" disabled={!props.onSplitDown} onClick={props.onSplitDown} />
          <button aria-label="test-ready" onClick={() => props.onReady?.(100, 30)} />
          <button aria-label="test-exit" onClick={() => props.onExit?.(props.connectionId!)} />
          <div data-testid="terminal-connection">{props.connectionId ?? "opening"}</div>
          {/* Where xterm takes the keyboard. */}
          <textarea className="xterm-helper-textarea" aria-hidden="true" tabIndex={-1}
            onPaste={(event) => { if (props.onBeforePasteImage?.() === false) event.preventDefault(); }} />
          {props.connectionId ? (
            <>
              <button
                type="button"
                aria-label={`test-input-${props.connectionId}`}
                onClick={() => props.onInput(props.connectionId!, "x")}
              />
              <button
                type="button"
                aria-label={`test-binary-input-${props.connectionId}`}
                onClick={() => props.onInput(props.connectionId!, "\x1b[M`\x99#", { binary: true })}
              />
              <button
                type="button"
                aria-label={`test-resize-${props.connectionId}`}
                onClick={() => props.onResize(props.connectionId!, 120, 40)}
              />
            </>
          ) : null}
        </div>
      );
    },
  };
});

import { buildReviewPrompt } from "./workbench/ReviewSidebar";
import { App, bracketedPaste } from "./App";
import * as botWorkspace from "./bot/BotWorkspace";
import { resetToasts } from "./Toasts";
import * as remoteWorkbench from "./app/use-remote-workbench-ops";
import { SESSION_DRAG_TYPE } from "./terminal/session-drag";
import { TerminalActivityTracker } from "./session/TerminalActivityTracker";
import { NEW_SESSION_DRAFT_KEY } from "./session/new-session-draft";
import { worktreeKey } from "./session/worktree-groups";
import { sessionBoardKey } from "./workspace-board/board-projection";

const sidebar = () => within(screen.getByRole("region", { name: "侧栏" }));
const accountButton = () => document.querySelector<HTMLButtonElement>(".sidebar-footer__account")!;

const closedCompanion: VoiceCompanionState = {
  open: false, mode: "expanded", alwaysOnTop: true, pendingApprovalCount: 0, callActive: false,
  shortcut: VOICE_COMPANION_DEFAULT_SHORTCUT,
};

function chooseAccountItem(name: string): void {
  fireEvent.click(accountButton());
  fireEvent.click(screen.getByRole("menuitem", { name }));
}

function switchMode(name: "Chat" | "Work"): void {
  fireEvent.click(sidebar().getByRole("tab", { name }));
}

function toggleBoard(): void {
  fireEvent.keyDown(window, { key: "B", code: "KeyB", metaKey: true, shiftKey: true });
}

function openSearchPage(): void {
  fireEvent.keyDown(window, { key: "F", code: "KeyF", metaKey: true, shiftKey: true });
}

function enableClassicStatusBar(): void {
  window.localStorage.setItem(DISPLAY_SETTINGS_STORAGE_KEY, JSON.stringify({ showClassicStatusBar: true }));
}

function collapseSidebarFromHeader(mainHeader: string): HTMLElement {
  const titlebar = document.querySelector<HTMLElement>(".session-hub__titlebar")!;
  const collapse = within(titlebar).getByRole("button", { name: "隐藏侧栏" });
  const toggles = () => [...document.querySelectorAll(".session-hub__collapse, .workspace__sidebar-toggle")];
  expect(toggles()).toEqual([collapse]);
  collapse.focus();
  fireEvent.click(collapse);

  const restore = within(document.querySelector<HTMLElement>(mainHeader)!).getByRole("button", { name: "显示侧栏" });
  expect(toggles()).toEqual([restore]);
  expect(document.activeElement).toBe(restore);
  return restore;
}

/** Reveal a folded project before looking up its session by title. */
function sidebarSession(name: string): HTMLButtonElement {
  const find = () => [...document.querySelectorAll<HTMLButtonElement>(".flat-project-row[data-session-id]")]
    .find((row) => row.querySelector(".flat-project-row__title")?.textContent === name);
  if (!find()) {
    const idle = document.querySelector(".flat-projects__idle-toggle[aria-expanded='false']");
    if (idle) fireEvent.click(idle);
    for (const toggle of document.querySelectorAll(".flat-project-group__toggle[aria-expanded='false']")) fireEvent.click(toggle);
  }
  const row = find();
  if (!row) throw new Error(`No sidebar session ${name}`);
  return row;
}

/** Hosts are edited in 设置 › SSH 主机 (the sidebar shows folders, not hosts). */
async function openHostEditor(hostName = "server"): Promise<void> {
  chooseAccountItem("设置");
  const settings = await screen.findByRole("dialog", { name: "设置" });
  fireEvent.click(within(within(settings).getByRole("navigation", { name: "设置页面" })).getByRole("button", { name: /^SSH 主机/ }));
  fireEvent.click(within(await within(settings).findByRole("group", { name: hostName })).getByRole("button", { name: hostName }));
}

async function expectHomeComposer(): Promise<HTMLElement> {
  const page = await screen.findByRole("region", { name: "新建会话" });
  expect(within(page).getByRole("heading", { name: "很高兴见到你，接下来想做什么？" })).toBeTruthy();
  expect(within(page).queryByRole("button", { name: "关闭（Esc）" })).toBeNull();
  expect(screen.queryByText("选择一个 Session 开始工作")).toBeNull();
  expect(sidebar().getByRole("button", { name: "新建任务" }).getAttribute("aria-current")).toBe("page");
  expect(document.querySelector(".workspace-breadcrumb")?.textContent).toBe("");
  return page;
}

/** A new task defaults to this computer even when the only saved host is a server. */
async function selectComposerServer(): Promise<HTMLElement> {
  const page = await screen.findByRole("region", { name: "新建会话" });
  fireEvent.click(within(page).getByRole("button", { name: /此计算机/ }));
  fireEvent.click(await screen.findByRole("menuitem", { name: /SSH 主机/ }));
  fireEvent.click(await screen.findByRole("menuitemradio", { name: /^server\b/ }));
  return page;
}

/** The host form (修改开发主机), reached from New Session's server list. */
async function openHostDialog(): Promise<void> {
  if (!screen.queryByRole("region", { name: "新建会话" })) {
    fireEvent.click(sidebar().getByRole("button", { name: "新建任务" }));
  }
  const page = await screen.findByRole("region", { name: "新建会话" });
  fireEvent.click(within(page).getByRole("button", { name: /此计算机/ }));
  fireEvent.click(await screen.findByRole("menuitem", { name: /SSH 主机/ }));
  fireEvent.click(await screen.findByRole("button", { name: "编辑主机… server" }));
}

async function findSidebarSession(name: string): Promise<HTMLButtonElement> {
  return waitFor(() => sidebarSession(name));
}

const snapshot: AppSnapshot = {
  language: "zh-CN",
  tasks: [],
  stages: defaultBoardStages.map((stage) => ({ ...stage })),
  hosts: [
    {
      host: {
        id: "host-1",
        displayName: "server",
        address: "server.test",
        sshPort: 22,
        username: "dev",
        authKind: "ssh-agent",
        preferredTransport: "mosh",
        createdAt: "2026-09-08T00:00:00.000Z",
        updatedAt: "2026-09-08T00:00:00.000Z",
      },
      runtimeState: "online",
      lastSyncedAt: "2026-09-08T00:00:00.000Z",
      sessions: [
        {
          id: "session-a",
          provider: "ccmux",
          hostId: "host-1",
          remoteSessionId: "session-a",
          cwd: "/srv/alpha",
          runtimeState: "idle",
        },
        {
          id: "session-b",
          provider: "ccmux",
          hostId: "host-1",
          remoteSessionId: "session-b",
          cwd: "/srv/beta",
          runtimeState: "working",
        },
      ],
    },
  ],
};

const disconnectedSnapshot: AppSnapshot = {
  ...snapshot,
  hosts: snapshot.hosts.map((host) => ({
    ...host,
    host: { ...host.host, autoConnect: false },
    runtimeState: "disconnected",
    sessions: host.sessions.map((session) => ({ ...session, runtimeState: "unavailable" })),
  })),
};

if (typeof window.localStorage?.getItem !== "function") {
  const storage = new Map<string, string>();
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, String(value)); },
      removeItem: (key: string) => { storage.delete(key); },
      clear: () => storage.clear(),
    },
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  terminalProbe.workspace = undefined;
  terminalProbe.received = undefined;
  terminalProbe.rendered = undefined;
  terminalMock.contextReader = undefined;
  terminalMock.pasteCapability = true;
  window.history.replaceState(null, "");
  if (typeof window.localStorage?.clear === "function") window.localStorage.clear();
  if (typeof window.sessionStorage?.clear === "function") window.sessionStorage.clear();
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.theme;
  document.documentElement.removeAttribute("lang");
  document.documentElement.style.removeProperty("color-scheme");
});

describe("App terminal workspaces", () => {
  it.each(["html", "htm", "md", "markdown", "mdx", "url"])("opens terminal %s links in the right sidebar", async (extension) => {
    const url = "http://127.0.0.1:54321/token/preview/preview.html";
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === ipcChannels.terminalOpen) return { connectionId: "terminal-links" };
      if (channel === "bot:snapshot") return { bots: [], conversations: [] };
      if (channel === surfaceChannels.htmlPreview) return { url, title: `preview.${extension}`, filePath: `/repo/preview.${extension}` };
      if (channel === surfaceChannels.markdownDocumentRead) return { kind: "text", diskVersion: "v1", content: "# Markdown sidebar preview" };
      if (channel === surfaceChannels.tunnelResolve) return { originalUrl: "https://example.com/preview", targetUrl: "https://example.com/preview", tunneled: false, hostId: "host-1" };
      if (channel === surfaceChannels.codePopoutState) return { open: false };
      return undefined;
    });
    Object.defineProperty(window, "moshi", { configurable: true, value: {
      invoke, send: vi.fn(), onSnapshotChanged: () => () => undefined,
      onTerminalData: () => () => undefined, onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined, onTerminalError: () => () => undefined,
    } });
    render(<App />);
    await screen.findByRole("tablist", { name: "模式切换" });
    fireEvent.click(sidebarSession("alpha"));
    fireEvent.click((await screen.findAllByRole("button", { name: extension === "url" ? "test-web-link" : `test-file-${extension}` }, { timeout: 5_000 }))[0]);
    if (["html", "htm"].includes(extension)) {
      await waitFor(() => expect(invoke).toHaveBeenCalledWith(surfaceChannels.htmlPreview, { hostId: "host-1", filePath: `/repo/preview.${extension}` }));
      await waitFor(() => expect(document.querySelector(`[data-surface-web-url="${url}"]`)).toBeTruthy());
      expect(screen.getByRole("tab", { name: new RegExp(`preview\\.${extension}`) })).toBeTruthy();
      expect(screen.getByPlaceholderText("http://127.0.0.1:5173")).toHaveProperty("value", `/repo/preview.${extension}`);
    } else if (extension === "url") {
      await waitFor(() => expect(invoke).toHaveBeenCalledWith(surfaceChannels.tunnelResolve, expect.objectContaining({ url: "https://example.com/preview" })));
    } else {
      await waitFor(() => expect(invoke).toHaveBeenCalledWith(surfaceChannels.markdownDocumentRead, { hostId: "host-1", filePath: `/repo/preview.${extension}` }), { timeout: 5000 });
      expect(await screen.findByRole("heading", { name: "Markdown sidebar preview" })).toBeTruthy();
    }
  });

  it("opens Settings Connectors from an access request's Activity Open action", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === "bot:snapshot") return { bots: [], conversations: [] };
      if (channel === connectorChannels.overview) return {
        settings: DEFAULT_CONNECTOR_SETTINGS, server: { listening: false, addresses: [], error: null },
        github: { ghAvailable: false, accounts: [], orgs: [], checkedAt: null, error: null }, gitlab: [], lastPoll: null,
        requests: [{ id: "r1", botId: "b1", botName: "小助手", source: "github", host: "github.com", login: "dana", name: "Dana Kim",
          place: "acme/app#41", url: null, excerpt: "Please help", held: 1, state: "waiting", createdAt: Date.now(), decidedAt: null }],
      };
      return undefined;
    });
    Object.defineProperty(window, "moshi", { configurable: true, value: {
      invoke, send: vi.fn(), onSnapshotChanged: () => () => undefined,
      onTerminalData: () => () => undefined, onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined, onTerminalError: () => () => undefined,
      onBotChanged: () => () => undefined,
    } });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "查看收件箱（1）" }));
    fireEvent.click(within(screen.getByRole("region", { name: "收件箱" })).getByRole("button", { name: "打开" }));
    const settings = await screen.findByRole("dialog", { name: "设置" }, { timeout: 4000 });
    expect(await within(settings).findByText("等你处理的访问请求", {}, { timeout: 4000 })).toBeTruthy();
    expect(within(settings).getByText("Dana Kim (@dana) → 小助手")).toBeTruthy();
  });

  it("keeps open terminals mounted while the user visits Bot mode", async () => {
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === ipcChannels.terminalOpen) return { connectionId: `connection-${(payload as { sessionId: string }).sessionId}`, transport: "mosh" };
      if (channel === "bot:snapshot") return { bots: [], conversations: [] };
      return undefined;
    });
    Object.defineProperty(window, "moshi", { configurable: true, value: {
      invoke, send: vi.fn(), onSnapshotChanged: () => () => undefined,
      onTerminalData: () => () => undefined, onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined, onTerminalError: () => () => undefined,
      onBotChanged: () => () => undefined,
    } });
    render(<App />);
    await screen.findByRole("tablist", { name: "模式切换" });
    fireEvent.click(sidebarSession("alpha"));
    const terminal = await screen.findByText("connection-session-a");

    // Starting a Bot chat from the sidebar shows the Bot side; the terminal is only hidden.
    fireEvent.click(sidebar().getByRole("button", { name: "Bot" }));
    fireEvent.click(await sidebar().findByRole("button", { name: "发起新对话" }));
    await waitFor(() => expect(document.querySelector(".workspace")?.hasAttribute("hidden")).toBe(true));
    expect(document.querySelector(".bot-workspace")?.hasAttribute("hidden")).toBe(false);
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(sidebar().getByRole("button", { name: /返回工作区/ }));
    fireEvent.click(sidebarSession("alpha"));
    await waitFor(() => expect(document.querySelector(".workspace")?.hasAttribute("hidden")).toBe(false));
    expect(document.querySelector(".bot-workspace")?.hasAttribute("hidden")).toBe(true);

    // The same xterm host survives the round trip, so its screen and any
    // output received meanwhile are not discarded.
    expect(screen.getByText("connection-session-a")).toBe(terminal);
    expect(invoke.mock.calls.filter(([channel]) => channel === ipcChannels.terminalOpen)).toHaveLength(1);
  });

  it("shows blocked input as a status and reserves connection retry for transport errors", async () => {
    const connectionId = "terminal-notices";
    let report!: (event: TerminalErrorEvent) => void;
    const invoke = vi.fn(async (channel: string) => {
      if (channel === ipcChannels.snapshotGet) return { ...snapshot, language: "en" };
      if (channel === ipcChannels.terminalOpen) return { connectionId, transport: "mosh" };
    });
    Object.defineProperty(window, "moshi", { configurable: true, value: {
      invoke, send: vi.fn(), onSnapshotChanged: () => () => undefined,
      onTerminalData: () => () => undefined, onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
      onTerminalError: (listener: typeof report) => { report = listener; return () => undefined; },
    } });
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    const terminal = await screen.findByText(connectionId);
    const notice = (message: string) => act(() => report({ connectionId, kind: "input-blocked", message }));
    notice("Input was not sent");
    expect(screen.getByText("Input was not sent").parentElement?.getAttribute("role")).toBe("status");
    expect(screen.queryByRole("button", { name: "Retry connection" })).toBeNull();
    expect(terminal.parentElement?.getAttribute("data-reconnect-paused")).toBe("false");
    notice("");
    expect(screen.queryByText("Input was not sent")).toBeNull();
    expect(screen.getByText(connectionId)).toBe(terminal);

    notice("Input blocked again");
    act(() => report({ connectionId, message: "Transport failed" }));
    expect(screen.queryByText("Input blocked again")).toBeNull();
    notice("");
    expect(screen.getByText("Transport failed")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry connection" })).toBeTruthy();
    act(() => report({ connectionId, kind: "transport", message: "" }));
    expect(screen.queryByRole("button", { name: "Retry connection" })).toBeNull();

    notice("Blocked until exit");
    expect(screen.getByText("Blocked until exit")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "test-exit" }));
    expect(screen.queryByText("Blocked until exit")).toBeNull();
  });

  it("pauses retries after a local PTY failure and offers an explicit retry", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === ipcChannels.terminalOpen) throw new Error("posix_spawnp failed.");
      return undefined;
    });
    Object.defineProperty(window, "moshi", { configurable: true, value: {
      invoke, send: vi.fn(), onSnapshotChanged: () => () => undefined,
      onTerminalData: () => () => undefined, onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined, onTerminalError: () => () => undefined,
    } });

    render(<App />);
    fireEvent.click((await findSidebarSession("alpha")));
    await waitFor(() => expect(screen.getAllByRole("alert").some((alert) => alert.textContent?.includes("已暂停自动重试"))).toBe(true));
    expect(screen.getByTestId("terminal-connection").parentElement?.getAttribute("data-reconnect-paused")).toBe("true");
    expect(invoke.mock.calls.filter(([channel]) => channel === ipcChannels.terminalOpen)).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "重试连接" }));
    await waitFor(() => expect(screen.getByTestId("terminal-connection").parentElement?.getAttribute("data-reconnect-paused"))
      .toBe("false"));
  });

  it.each(["shell exit", "background tab", "restored ended session"])("keeps an ended pane quiet after %s", async (scenario) => {
    const endedMessage = /这个会话已不存在/u;
    let opens = 0;
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === ipcChannels.terminalOpen) {
        if ((payload as { sessionId: string }).sessionId === "session-b") return { connectionId: "connection-session-b" };
        opens++;
        return scenario === "restored ended session" || opens > 1 ? { status: "ended" } : { connectionId: "connection-session-a" };
      }
      return undefined;
    });
    Object.defineProperty(window, "moshi", { configurable: true, value: {
      invoke, send: vi.fn(), onSnapshotChanged: () => () => undefined,
      onTerminalData: () => () => undefined, onTerminalExit: () => () => undefined,
      onTerminalShellEvent: () => () => undefined, onTerminalError: () => () => undefined,
    } });
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    if (scenario !== "restored ended session") {
      const connection = await screen.findByRole("button", { name: "test-input-connection-session-a" });
      const alpha = within(connection.closest<HTMLElement>(".terminal-workspace")!);
      if (scenario === "background tab") {
        fireEvent.click(sidebarSession("beta"));
        await screen.findByRole("button", { name: "test-input-connection-session-b" });
      }
      fireEvent.click(alpha.getByRole("button", { name: "test-exit", hidden: true }));
      fireEvent.click(alpha.getByRole("button", { name: "test-ready", hidden: true }));
      if (scenario === "background tab") {
        await alpha.findByText(endedMessage);
        fireEvent.click(sidebarSession("alpha"));
      }
    }
    // The cached pane can show its ended banner before the workbench brings it forward.
    const banner = await screen.findByText(endedMessage);
    const pane = banner.closest<HTMLElement>(".terminal-workspace")!;
    const endedPane = within(pane);
    const splitRight = await endedPane.findByRole<HTMLButtonElement>("button", { name: "test-context-split-right" });
    expect(splitRight.disabled).toBe(true);
    expect(endedPane.getByRole<HTMLButtonElement>("button", { name: "test-context-split-down" }).disabled).toBe(true);
    const before = opens;
    expect(pane.querySelector("[data-reconnect-paused]")?.getAttribute("data-reconnect-paused")).toBe("true");
    fireEvent.click(endedPane.getByRole("button", { name: "test-ready" }));
    await act(async () => { await Promise.resolve(); });
    expect(opens).toBe(before);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not reopen a removed connection when a resize reports ready after exit", async () => {
    let push: ((value: AppSnapshot) => void) | undefined;
    const invoke = vi.fn(async (channel: string) => channel === ipcChannels.snapshotGet ? snapshot
      : channel === ipcChannels.terminalOpen ? { connectionId: "connection-session-a" } : undefined);
    Object.defineProperty(window, "moshi", { configurable: true, value: {
      invoke, send: vi.fn(), onSnapshotChanged: (listener: (value: AppSnapshot) => void) => { push = listener; return () => undefined; },
      onTerminalData: () => () => undefined, onTerminalExit: () => () => undefined,
      onTerminalShellEvent: () => () => undefined, onTerminalError: () => () => undefined,
    } });
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    await screen.findByText("connection-session-a");
    await act(async () => { push?.({ ...snapshot, hosts: snapshot.hosts.map((h) => ({ ...h, sessions: h.sessions.filter((s) => s.id !== "session-a") })) }); });
    await waitFor(() => expect(screen.queryByText("connection-session-a")).toBeNull());
    expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalClose, { connectionId: "connection-session-a" });
    fireEvent.click(screen.getByRole("button", { name: "test-exit" }));
    fireEvent.click(screen.getByRole("button", { name: "test-ready" }));
    await act(async () => { await Promise.resolve(); });
    expect(invoke.mock.calls.filter(([ch]) => ch === ipcChannels.terminalOpen)).toHaveLength(1);
    expect(screen.getByText(/这个会话已不存在/u)).toBeTruthy();
    expect(document.querySelector(".terminal-error--gone")?.getAttribute("role")).toBe("status");
  });

  it.each(["spring", "classic"])("extends %s into the live terminal only when the Skin Studio plugin says so, with no reconnect", async (id) => {
    const settingsStore = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => settingsStore.get(key) ?? null,
      setItem: (key: string, value: string) => settingsStore.set(key, value),
      clear: () => settingsStore.clear(),
    });
    const library = emptySkinLibrary();
    library.settings = { ...builtinSkins.find((skin) => skin.id === id)!.tuning, id };
    const skinPlugin = {
      key: "moshi.skin-studio",
      id: "skin-studio",
      name: "自定义外观",
      nameEn: "Custom Appearance",
      version: "1.0.0",
      enabled: true,
      workerState: "running" as const,
      badge: 0,
      commands: [{ id: "studio.open", title: "打开外观工作室", titleEn: "Open Skin Studio" }],
      panels: [],
      settings: [],
      settingValues: {},
      capabilities: [],
      remotePaths: [],
      schedules: [],
      mcpTools: [],
    };
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === "autopilot:snapshot") return { projects: [], forges: [], loops: [], runs: [], openDecisions: [], openApprovals: [], settings: {}, backends: [] };
      if (channel === "plugins:list") return [skinPlugin];
      if (channel === ipcChannels.skinGet) return library;
      if (channel === ipcChannels.skinApply) return { ...library, settings: payload };
      if (channel === ipcChannels.terminalOpen) return { connectionId: `connection-${(payload as { sessionId: string }).sessionId}`, transport: "mosh" };
      return undefined;
    });
    Object.defineProperty(window, "moshi", { configurable: true, value: {
      invoke, send: vi.fn(), onSnapshotChanged: () => () => undefined,
      onTerminalData: () => () => undefined, onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined, onTerminalError: () => () => undefined,
    } });
    // 原生 starts with the preference already on: it must change nothing in the terminal.
    window.localStorage.setItem(DISPLAY_SETTINGS_STORAGE_KEY, JSON.stringify({ terminalTheme: "tokyo-night", terminalFont: "jetbrains-mono", terminalFontSize: 17, terminalFollowSkin: id === "classic" }));
    render(<App />);
    // Settings is available before the async host snapshot has populated the sidebar.
    fireEvent.click(await findSidebarSession("alpha"));
    const terminal = (await screen.findByText("connection-session-a")).parentElement!;
    const layout = document.querySelector<HTMLElement>(".hub-layout")!;
    const keepsTerminalSettings = (): void => {
      expect(terminal.getAttribute("data-terminal-theme")).toBe("tokyo-night");
      expect(terminal.getAttribute("data-terminal-font")).toBe("jetbrains-mono");
      expect(terminal.getAttribute("data-terminal-font-size")).toBe("17");
    };
    expect(terminal.getAttribute("data-terminal-skin-base")).toBeNull();
    expect(layout.dataset.terminalSkin).toBeUndefined();

    // Appearance no longer hosts Skin Studio; Skin Studio is launched via Settings › Plugins.
    chooseAccountItem("设置");
    const settings = await screen.findByRole("dialog", { name: "设置" });
    fireEvent.click(within(within(settings).getByRole("navigation", { name: "设置页面" })).getByRole("button", { name: "外观" }));
    expect(within(settings).queryByRole("switch", { name: "终端跟随皮肤" })).toBeNull();
    expect(within(settings).queryByRole("button", { name: /外观工作室/ })).toBeNull();
    if (id === "classic") {
      keepsTerminalSettings();
      return;
    }

    const follow = async (on: boolean): Promise<void> => {
      const dialog = screen.getByRole("dialog", { name: "设置" });
      fireEvent.click(within(within(dialog).getByRole("navigation", { name: "设置页面" })).getByRole("button", { name: "插件" }));
      fireEvent.click(await within(dialog).findByRole("button", { name: "打开外观工作室" }, { timeout: 4000 }));
      const studio = await screen.findByTestId("skin-studio");
      fireEvent.click(within(studio).getByRole("switch", { name: "终端跟随皮肤" }));
      fireEvent.click(within(studio).getByRole("button", { name: /应用皮肤/ }));
      await waitFor(() => expect(screen.queryByTestId("skin-studio")).toBeNull());
      expect(document.activeElement).toBe(accountButton());
      expect(loadDisplaySettings().terminalFollowSkin).toBe(on);
    };
    await follow(true);
    expect(layout.dataset.terminalSkin).toBe("true");
    expect(terminal.getAttribute("data-terminal-skin-base")).toMatch(/^#[a-f\d]{6}$/i);
    expect(screen.getByTestId("skin-layer").dataset.terminalEffects).toBe("true");
    keepsTerminalSettings();

    chooseAccountItem("设置");
    await follow(false);
    expect(layout.dataset.terminalSkin).toBeUndefined();
    expect(terminal.getAttribute("data-terminal-skin-base")).toBeNull();
    expect(screen.getByTestId("skin-layer").dataset.terminalEffects).toBe("false");
    keepsTerminalSettings();
    expect(invoke.mock.calls.filter(([channel]) => channel === ipcChannels.terminalOpen)).toHaveLength(1);
    expect(invoke.mock.calls.some(([channel]) => channel === ipcChannels.terminalClose)).toBe(false);
    // The preference is renderer-local and never rides in the strict skin IPC payload.
    for (const [channel, payload] of invoke.mock.calls) if (channel === ipcChannels.skinApply) expect(payload).not.toHaveProperty("terminalFollowSkin");
  });

  it("preserves a 560px main area at 820px and restores the remembered panel width when the window grows", () => {
    const innerWidth = vi.spyOn(window, "innerWidth", "get").mockReturnValue(820);
    const stored = new Map([["moshi-hub.sidebar-panel-width", "360"]]);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      clear: () => stored.clear(),
    });
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke: vi.fn(async (channel: string) => channel === ipcChannels.snapshotGet ? snapshot : undefined),
        send: vi.fn(),
        onSnapshotChanged: () => () => undefined,
        onTerminalData: () => () => undefined,
        onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
        onTerminalError: () => () => undefined,
      },
    });

    render(<App />);
    const layout = document.querySelector<HTMLElement>(".hub-layout")!;
    expect(layout.style.getPropertyValue("--rail-width")).toBe("0px");
    expect(layout.style.getPropertyValue("--sidebar-panel-width")).toBe("259px");
    const sidebarWidth = layout.style.getPropertyValue("--sidebar-width");
    expect(sidebarWidth).toBe("259px");
    expect(window.innerWidth - Number.parseInt(sidebarWidth, 10) - 1).toBe(560);
    expect(window.localStorage.getItem("moshi-hub.sidebar-panel-width")).toBe("360");

    innerWidth.mockReturnValue(1400);
    fireEvent(window, new Event("resize"));
    expect(layout.style.getPropertyValue("--sidebar-width")).toBe("360px");
  });

  it("keeps workbench tools inside the terminal page, on the right, without a separate Documents button or a 任务/终端 switch", async () => {
    window.localStorage.setItem(SURFACE_DOCK_MODE_STORAGE_KEY, "floating");
    const invoke = vi.fn(async (channel: string) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === ipcChannels.terminalOpen) return { connectionId: "connection-session-a", transport: "mosh" };
      return undefined;
    });
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke,
        send: vi.fn(),
        onSnapshotChanged: () => () => undefined,
        onTerminalData: () => () => undefined,
        onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
        onTerminalError: () => () => undefined,
      },
    });
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    fireEvent.click(await screen.findByRole("button", { name: "右侧 Surface 工作台" }));
    const panel = screen.getByRole("complementary", { name: "Surface Workbench Panel" });
    expect(panel.classList.contains("right-surface-panel--dock-right")).toBe(true);
    expect(panel.closest(".workspace--dock-right")).toBeTruthy();
    expect(window.localStorage.getItem(SURFACE_DOCK_MODE_STORAGE_KEY)).toBe("floating");
    expect(panel.closest(".workspace__content--terminal")).toBeNull();
    expect(invoke).toHaveBeenCalledWith(surfaceChannels.windowAdjust, { expanded: true, panelWidth: 560 });
    fireEvent.click(within(panel).getByRole("button", { name: /^Files/ }));
    expect(await within(panel).findByRole("tab", { name: /Files/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "文档" })).toBeNull();
    expect(screen.queryByRole("button", { name: "终端" })).toBeNull();
    expect(document.querySelector(".workspace__segmented")).toBeNull();
    // Clicking the expanded panel's top-right toggle collapses it and shrinks the window back.
    fireEvent.click(within(panel).getByRole("button", { name: "右侧 Surface 工作台", pressed: true }));
    expect(screen.queryByRole("complementary", { name: "Surface Workbench Panel" })).toBeNull();
    expect(invoke).toHaveBeenCalledWith(surfaceChannels.windowAdjust, { expanded: false, panelWidth: 560 });
  });

  it("opens a real remote file from Explorer and renders its contents", async () => {
    const restored: HostWorkbenchState = {
      version: 1,
      hostId: "host-1",
      layout: { kind: "single", ratio: 0.5 },
      toolSidebar: {
        mode: "explorer",
        side: "right",
        width: 300,
        explorerPath: "/srv/project",
      },
      panes: [{ id: "primary", entries: [] }],
      items: [],
      tabStacks: [],
    };
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === ipcChannels.workbenchGet) return restored;
      if (channel === ipcChannels.workbenchSave) {
        return (payload as { state: HostWorkbenchState }).state;
      }
      if (channel === ipcChannels.remoteDirectoryList) {
        return {
          path: "/srv/project",
          parentPath: "/srv",
          entries: [{
            name: "README.md",
            path: "/srv/project/README.md",
            kind: "file",
            symbolicLink: false,
            size: 18,
          }],
        };
      }
      if (channel === ipcChannels.remoteFileRead) {
        return {
          path: "/srv/project/README.md",
          size: 18,
          kind: "text",
          content: "# Real project\n\nHello",
          limitBytes: 2 * 1024 * 1024,
        };
      }
      if (channel === ipcChannels.terminalOpen) {
        const sessionId = (payload as { sessionId: string }).sessionId;
        return { connectionId: `connection-${sessionId}`, transport: "mosh" };
      }
      return undefined;
    });
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke,
        send: vi.fn(),
        onSnapshotChanged: () => () => undefined,
        onTerminalData: () => () => undefined,
        onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
        onTerminalError: () => () => undefined,
      },
    });

    render(<App />);
    fireEvent.click((await findSidebarSession("alpha")));
    fireEvent.doubleClick(await screen.findByRole("treeitem", { name: /README\.md/ }));

    expect(await screen.findByRole("tab", { name: /README\.md/ })).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "Real project" })).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith(ipcChannels.remoteFileRead, {
      hostId: "host-1",
      path: "/srv/project/README.md",
    });
  });

  it("switches only the terminal when two Sessions belong to the same Host", async () => {
    const restored: HostWorkbenchState = {
      version: 1,
      hostId: "host-1",
      layout: { kind: "single", ratio: 0.5 },
      toolSidebar: {
        mode: "explorer",
        side: "right",
        width: 300,
        explorerPath: "/srv/project",
      },
      panes: [{
        id: "primary",
        entries: [{ kind: "item", id: "file:readme" }],
        activeEntryId: "file:readme",
      }],
      items: [{
        id: "file:readme",
        kind: "file",
        title: "README.md",
        path: "/srv/project/README.md",
      }],
      tabStacks: [],
    };
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === ipcChannels.workbenchGet) return restored;
      if (channel === ipcChannels.workbenchSave) {
        return (payload as { state: HostWorkbenchState }).state;
      }
      if (channel === ipcChannels.terminalOpen) {
        const sessionId = (payload as { sessionId: string }).sessionId;
        return { connectionId: `connection-${sessionId}`, transport: "mosh" };
      }
      return undefined;
    });
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke,
        send: vi.fn(),
        onSnapshotChanged: () => () => undefined,
        onTerminalData: () => () => undefined,
        onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
        onTerminalError: () => () => undefined,
      },
    });

    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    expect(await screen.findByRole("tab", { name: /README\.md/ })).toBeTruthy();
    await waitFor(() => expect(invoke.mock.calls.some(([channel]) =>
      channel === ipcChannels.workbenchSave)).toBe(true));

    fireEvent.click(sidebarSession("beta"));
    await waitFor(() => {
      const saves = invoke.mock.calls
        .filter(([channel]) => channel === ipcChannels.workbenchSave)
        .map(([, payload]) => (payload as { state: HostWorkbenchState }).state);
      expect(saves.at(-1)).toMatchObject({
        hostId: "host-1",
        activeSessionId: "session-b",
        toolSidebar: { mode: "explorer", explorerPath: "/srv/project" },
      });
      expect(saves.at(-1)?.items.find((item) => item.id === "file:readme")?.path)
        .toBe("/srv/project/README.md");
      expect(saves.at(-1)?.items.filter((item) => item.kind === "terminal"))
        .toHaveLength(1);
    });
  });

  it("clears a restored voice sidebar and toggles only the floating companion without reading the terminal", async () => {
    const reader = vi.fn(() => "live terminal output");
    terminalMock.contextReader = reader;
    const restored: HostWorkbenchState = {
      version: 1,
      hostId: "host-1",
      activeSessionId: "session-a",
      layout: { kind: "single", ratio: 0.5 },
      toolSidebar: { mode: "voice", side: "right", width: 360 },
      panes: [{ id: "primary", entries: [] }],
      items: [],
      tabStacks: [],
    };
    const invoke = vi.fn(async (channel: string, payload?: any) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === ipcChannels.workbenchGet) return restored;
      if (channel === ipcChannels.workbenchSave) return payload.state;
      if (channel === ipcChannels.terminalOpen) return { connectionId: `connection-${payload.sessionId}`, transport: "mosh" };
      if (channel === voiceCompanionChannels.toggle) return { ...closedCompanion, open: true };
      return undefined;
    });
    Object.defineProperty(window, "moshi", { configurable: true, value: {
      invoke, send: vi.fn(), onSnapshotChanged: () => () => undefined,
      onTerminalData: () => () => undefined, onTerminalExit: () => () => undefined,
      onTerminalShellEvent: () => () => undefined, onTerminalError: () => () => undefined,
    } });

    render(<App />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.workbenchSave, {
      hostId: "host-1", state: expect.objectContaining({ toolSidebar: { ...restored.toolSidebar, mode: "hidden" } }),
    }));
    fireEvent.click(await findSidebarSession("alpha"));
    await screen.findByText("connection-session-a");
    const voice = sidebar().getByRole("button", { name: "语音聊天", pressed: false });
    expect(voice.closest(".sidebar-footer")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "语音聊天" })).toEqual([voice]);
    expect(within(document.querySelector<HTMLElement>(".workspace__titlebar")!).queryByRole("button", { name: "语音聊天" })).toBeNull();
    fireEvent.click(voice);
    expect(invoke).toHaveBeenCalledWith(voiceCompanionChannels.toggle, undefined);
    expect(await sidebar().findByRole("button", { name: "语音聊天", pressed: true })).toBe(voice);
    expect(screen.queryByRole("region", { name: "语音讨论" })).toBeNull();
    expect(reader).not.toHaveBeenCalled();
    expect(invoke.mock.calls.some(([channel]) => channel === voiceChannels.create)).toBe(false);
  });

  it("opens Git Graph and restores terminal, graph and diff navigation history", async () => {
    const revision = "1234567890abcdef1234567890abcdef12345678";
    const pushState = vi.spyOn(window.history, "pushState");
    const replaceState = vi.spyOn(window.history, "replaceState");
    const restored: HostWorkbenchState = {
      version: 1,
      hostId: "host-1",
      layout: { kind: "single", ratio: 0.5 },
      toolSidebar: {
        mode: "git",
        side: "right",
        width: 300,
        gitDirectory: "/srv/project",
      },
      panes: [{ id: "primary", entries: [] }],
      items: [],
      tabStacks: [],
    };
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === ipcChannels.workbenchGet) return restored;
      if (channel === ipcChannels.workbenchSave) return (payload as { state: HostWorkbenchState }).state;
      if (channel === ipcChannels.remoteGitInspect) {
        return {
          directory: "/srv/project",
          repositoryPath: "/srv/project",
          branch: "main",
          detached: false,
          changes: [],
          commits: [{
            hash: revision,
            shortHash: "1234567",
            parentHashes: [],
            authorName: "Moshi",
            authoredAt: "2026-09-12T00:00:00Z",
            refs: ["HEAD -> main"],
            subject: "Add Git history",
          }],
        };
      }
      if (channel === ipcChannels.remoteGitCommitRead) {
        return {
          repositoryPath: "/srv/project",
          revision,
          content: `commit ${revision}\n\n    Add Git history`,
          files: [{ path: "src/App.tsx", status: "M" }],
          truncated: false,
          limitBytes: 4 * 1024 * 1024,
        };
      }
      if (channel === ipcChannels.remoteGitDiffRead) {
        return {
          repositoryPath: "/srv/project",
          revision,
          path: "src/App.tsx",
          content: "diff --git a/src/App.tsx b/src/App.tsx\n@@ -1 +1 @@\n-old\n+new\n",
          truncated: false,
          limitBytes: 4 * 1024 * 1024,
        };
      }
      if (channel === ipcChannels.terminalOpen) {
        const sessionId = (payload as { sessionId: string }).sessionId;
        return { connectionId: `connection-${sessionId}`, transport: "mosh" };
      }
      return undefined;
    });
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke,
        send: vi.fn(),
        onSnapshotChanged: () => () => undefined,
        onTerminalData: () => () => undefined,
        onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
        onTerminalError: () => () => undefined,
      },
    });

    render(<App />);
    fireEvent.click((await findSidebarSession("alpha")));
    fireEvent.click((await screen.findByText("Add Git history")).closest("button")!);

    expect(await screen.findByRole("tab", { name: /Git Graph/ })).toBeTruthy();
    expect(await screen.findByText(new RegExp(`commit ${revision}`))).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith(ipcChannels.remoteGitCommitRead, {
      hostId: "host-1",
      repositoryPath: "/srv/project",
      revision,
    });
    fireEvent.click(await screen.findByRole("button", { name: /App\.tsx/ }));
    expect(await screen.findByRole("tab", { name: /App\.tsx · 1234567/ })).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith(ipcChannels.remoteGitDiffRead, {
      hostId: "host-1",
      repositoryPath: "/srv/project",
      path: "src/App.tsx",
      revision,
    });

    const storedEntry = (state: unknown): {
      mode?: string;
      view?: { item?: { kind?: string } };
    } | undefined => (state as { __moshiHubWorkspace?: {
      mode?: string;
      view?: { item?: { kind?: string } };
    } })?.__moshiHubWorkspace;
    const graphState = pushState.mock.calls
      .map(([state]) => state)
      .find((state) => storedEntry(state)?.view?.item?.kind === "git-graph");
    const diffState = pushState.mock.calls
      .map(([state]) => state)
      .find((state) => storedEntry(state)?.view?.item?.kind === "git-diff");
    const terminalState = replaceState.mock.calls
      .map(([state]) => state)
      .find((state) => storedEntry(state)?.view?.item?.kind === "terminal");
    expect(graphState).toBeTruthy();
    expect(diffState).toBeTruthy();
    expect(terminalState).toBeTruthy();
    // The board is a sheet over the terminals, with its own history entry.
    fireEvent.click(sidebar().getByRole("button", { name: "工作区看板" }));
    const boardState = pushState.mock.calls
      .map(([state]) => state)
      .find((state) => storedEntry(state)?.mode === "board");
    expect(boardState).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "收起工作区看板" }));

    fireEvent(window, new PopStateEvent("popstate", { state: graphState }));
    await waitFor(() => expect(
      screen.getByRole("tab", { name: /Git Graph/ }).getAttribute("aria-selected"),
    ).toBe("true"));

    fireEvent(window, new PopStateEvent("popstate", { state: terminalState }));
    await waitFor(() => expect(
      screen.getByText("connection-session-a").closest(".terminal-workspace")?.className,
    ).toContain("terminal-workspace--active"));

    fireEvent(window, new PopStateEvent("popstate", { state: boardState }));
    await waitFor(() => expect(document.querySelector(".board-sheet")).toBeTruthy());

    fireEvent(window, new PopStateEvent("popstate", { state: graphState }));
    fireEvent(window, new PopStateEvent("popstate", { state: diffState }));
    await waitFor(() => expect(
      screen.getByRole("tab", { name: /App\.tsx · 1234567/ }).getAttribute("aria-selected"),
    ).toBe("true"));
    await waitFor(() => expect(document.querySelector(".board-sheet")).toBeNull());
  });

  it("refreshes Git without saving the workbench again when its Git folder is unchanged", async () => {
    const restored: HostWorkbenchState = {
      version: 1,
      hostId: "host-1",
      layout: { kind: "single", ratio: 0.5 },
      toolSidebar: { mode: "git", side: "right", width: 300, gitDirectory: "/srv/project", gitRepositoryPath: "/srv/project" },
      panes: [{ id: "primary", entries: [] }],
      items: [],
      tabStacks: [],
    };
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === ipcChannels.workbenchGet) return restored;
      if (channel === ipcChannels.workbenchSave) return (payload as { state: HostWorkbenchState }).state;
      if (channel === ipcChannels.remoteGitInspect) {
        return { directory: "/srv/project", repositoryPath: "/srv/project", branch: "main", detached: false, changes: [], commits: [] };
      }
      if (channel === ipcChannels.terminalOpen) {
        const sessionId = (payload as { sessionId: string }).sessionId;
        return { connectionId: `connection-${sessionId}`, transport: "mosh" };
      }
      return undefined;
    });
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke,
        send: vi.fn(),
        onSnapshotChanged: () => () => undefined,
        onTerminalData: () => () => undefined,
        onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
        onTerminalError: () => () => undefined,
      },
    });
    const count = (channel: string): number => invoke.mock.calls.filter(([name]) => name === channel).length;

    render(<App />);
    fireEvent.click((await findSidebarSession("alpha")));
    await waitFor(() => expect(count(ipcChannels.remoteGitInspect)).toBeGreaterThan(0));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    const [inspects, saves] = [count(ipcChannels.remoteGitInspect), count(ipcChannels.workbenchSave)];

    for (let refresh = 0; refresh < 3; refresh += 1) {
      fireEvent.click(await screen.findByRole("button", { name: "刷新 Git" }));
      await waitFor(() => expect(count(ipcChannels.remoteGitInspect)).toBe(inspects + refresh + 1));
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    }

    expect(count(ipcChannels.workbenchSave) - saves).toBe(0);
  });

  it("leaves a saved Git folder that no longer opens for the one the user asks for", async () => {
    const restored: HostWorkbenchState = {
      version: 1,
      hostId: "host-1",
      layout: { kind: "single", ratio: 0.5 },
      toolSidebar: { mode: "git", side: "right", width: 300, gitDirectory: "/srv/gone", gitRepositoryPath: "/srv/gone" },
      panes: [{ id: "primary", entries: [] }],
      items: [],
      tabStacks: [],
    };
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === ipcChannels.workbenchGet) return restored;
      if (channel === ipcChannels.workbenchSave) return (payload as { state: HostWorkbenchState }).state;
      if (channel === ipcChannels.remoteGitInspect) {
        const directory = (payload as { directory: string }).directory;
        if (directory === "/srv/gone") throw new Error("Git directory does not exist or is not accessible");
        return { directory, repositoryPath: directory, branch: "main", detached: false, changes: [], commits: [] };
      }
      if (channel === ipcChannels.terminalOpen) {
        const sessionId = (payload as { sessionId: string }).sessionId;
        return { connectionId: `connection-${sessionId}`, transport: "mosh" };
      }
      return undefined;
    });
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke,
        send: vi.fn(),
        onSnapshotChanged: () => () => undefined,
        onTerminalData: () => () => undefined,
        onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
        onTerminalError: () => () => undefined,
      },
    });
    const inspected = (directory: string): number => invoke.mock.calls
      .filter(([name, payload]) => name === ipcChannels.remoteGitInspect && (payload as { directory: string }).directory === directory).length;

    render(<App />);
    fireEvent.click((await findSidebarSession("alpha")));
    await waitFor(() => expect(inspected("/srv/gone")).toBeGreaterThan(0));
    const field = await screen.findByRole("textbox", { name: "Git 查找目录" });
    fireEvent.change(field, { target: { value: "/srv/other" } });
    fireEvent.click(screen.getByRole("button", { name: "查看" }));
    await waitFor(() => expect(inspected("/srv/other")).toBe(1));
    const goneBefore = inspected("/srv/gone");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });

    expect(inspected("/srv/gone")).toBe(goneBefore);
    expect((screen.getByRole("textbox", { name: "Git 查找目录" }) as HTMLInputElement).value).toBe("/srv/other");
    const saved = invoke.mock.calls.filter(([name]) => name === ipcChannels.workbenchSave)
      .map(([, payload]) => (payload as { state: HostWorkbenchState }).state.toolSidebar.gitDirectory);
    expect(saved.at(-1)).toBe("/srv/other");
  });

  it("renders once, not twice, for a snapshot push that leaves the open terminals' sessions unchanged", async () => {
    let push: ((value: AppSnapshot) => void) | undefined;
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === ipcChannels.terminalOpen) {
        const sessionId = (payload as { sessionId: string }).sessionId;
        return { connectionId: `connection-${sessionId}`, transport: "mosh" };
      }
      return undefined;
    });
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke,
        send: vi.fn(),
        onSnapshotChanged: (listener: (value: AppSnapshot) => void) => { push = listener; return () => undefined; },
        onTerminalData: () => () => undefined,
        onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
        onTerminalError: () => () => undefined,
      },
    });
    let commits = 0;
    render(<Profiler id="app" onRender={() => { commits += 1; }}><App /></Profiler>);
    fireEvent.click((await findSidebarSession("alpha")));
    expect(await screen.findByText("connection-session-a")).toBeTruthy();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

    const before = commits;
    // The periodic sync: same sessions, a new sync time, every object new as it comes over IPC.
    await act(async () => { push?.({ ...structuredClone(snapshot), hosts: snapshot.hosts.map((host) => ({ ...structuredClone(host), lastSyncedAt: "2026-09-08T00:00:05.000Z" })) }); });
    expect(commits - before).toBe(1);
  });

  it("marks an open terminal whose session went away elsewhere, stops asking tmux about it, and closes it on request", async () => {
    let push: ((value: AppSnapshot) => void) | undefined;
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === ipcChannels.terminalOpen) {
        const sessionId = (payload as { sessionId: string }).sessionId;
        return { connectionId: `connection-${sessionId}`, transport: "mosh" };
      }
      return undefined;
    });
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke,
        send: vi.fn(),
        onSnapshotChanged: (listener: (value: AppSnapshot) => void) => { push = listener; return () => undefined; },
        onTerminalData: () => () => undefined,
        onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
        onTerminalError: () => () => undefined,
      },
    });
    render(<App />);
    fireEvent.click((await findSidebarSession("alpha")));
    expect(await screen.findByText("connection-session-a")).toBeTruthy();
    expect(screen.queryByText(/这个会话已不存在/u)).toBeNull();

    await act(async () => {
      push?.({ ...structuredClone(snapshot), hosts: snapshot.hosts.map((host) => ({
        ...structuredClone(host), sessions: host.sessions.filter((session) => session.id !== "session-a"),
      })) });
    });
    expect(await screen.findByText(/这个会话已不存在/u)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByText(/这个会话已不存在/u)).toBeNull());
    expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalClose, { connectionId: "connection-session-a" });
    expect(screen.queryByText("connection-session-a")).toBeNull();
  });

  it.each([ ["right", "vertical"], ["down", "horizontal"] ] as const)("splits %s through the terminal menu using that pane's session", async (action, direction) => {
    const saved = { "session-a": {
      root: { type: "split", direction: "vertical", ratio: 0.5, first: { type: "leaf", leafId: "session-a" }, second: { type: "leaf", leafId: "session-b" } },
      activeLeafId: "session-b",
    } };
    const created = { ...snapshot.hosts[0]!.sessions[0]!, id: "session-c", remoteSessionId: "alpha-1", displayName: "alpha-1" };
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === ipcChannels.terminalLayoutsGet) return structuredClone(saved);
      if (channel === ipcChannels.terminalSplit) return {
        ...structuredClone(snapshot), hosts: snapshot.hosts.map((host) => ({ ...structuredClone(host), sessions: [...host.sessions, created] })), splitSessionId: created.id,
      };
      if (channel === ipcChannels.terminalOpen) return { connectionId: `connection-${(payload as { sessionId: string }).sessionId}`, transport: "mosh" };
      return undefined;
    });
    Object.defineProperty(window, "moshi", { configurable: true, value: {
      invoke, send: vi.fn(), onSnapshotChanged: () => () => undefined, onTerminalData: () => () => undefined,
      onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined, onTerminalError: () => () => undefined,
    } });
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    const source = (await screen.findByText("connection-session-a")).closest<HTMLElement>(".terminal-workspace")!;
    await screen.findByText("connection-session-b");
    // Invoke alpha's own menu callback while beta is the focused pane.
    fireEvent.click(within(source).getByRole("button", { name: `test-context-split-${action}` }));
    expect(await screen.findByText("connection-session-c")).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalSplit, { sessionId: "session-a" });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalLayoutSet, {
      sessionId: "session-a", layout: {
        root: { ...saved["session-a"].root, first: {
          type: "split", direction, ratio: 0.5, first: { type: "leaf", leafId: "session-a" }, second: { type: "leaf", leafId: "session-c" },
        } }, activeLeafId: "session-c",
      },
    }));
  });

  it("shows a saved split with each pane connected, splits with ⌘D, and closes a pane keeping its session", async () => {
    const saved = {
      "session-a": {
        root: { type: "split", direction: "vertical", ratio: 0.5, first: { type: "leaf", leafId: "session-a" }, second: { type: "leaf", leafId: "session-b" } },
        activeLeafId: "session-a",
      },
    };
    const created = { id: "session-c", provider: "tmux" as const, hostId: "host-1", remoteSessionId: "alpha-1", tmuxPane: "alpha-1", displayName: "alpha-1", runtimeState: "ready" as const };
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === ipcChannels.terminalLayoutsGet) return structuredClone(saved);
      if (channel === ipcChannels.terminalSplit) {
        return { ...structuredClone(snapshot), hosts: snapshot.hosts.map((host) => ({ ...structuredClone(host), sessions: [...host.sessions, created] })), splitSessionId: "session-c" };
      }
      if (channel === ipcChannels.terminalOpen) {
        const sessionId = (payload as { sessionId: string }).sessionId;
        return { connectionId: `connection-${sessionId}`, transport: "mosh" };
      }
      return undefined;
    });
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke, send: vi.fn(),
        onSnapshotChanged: () => () => undefined,
        onTerminalData: () => () => undefined,
        onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
        onTerminalError: () => () => undefined,
      },
    });
    const { container } = render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    // Both panes of the saved split show, side by side, each with its own connection.
    expect(await screen.findByText("connection-session-a")).toBeTruthy();
    expect(await screen.findByText("connection-session-b")).toBeTruthy();
    const panes = (): HTMLElement[] => [...container.querySelectorAll<HTMLElement>(".terminal-workspace--pane.terminal-workspace--active")];
    await waitFor(() => expect(panes()).toHaveLength(2));
    expect(panes().map((pane) => pane.style.left)).toEqual(["calc(0% + 0px)", "calc(50% + 1.5px)"]);
    // Only the split owner has a project row. The pane heads identify both connections.
    expect(sidebarSession("alpha").getAttribute("aria-current")).toBe("true");
    expect(container.querySelector('.flat-project-row[data-session-id="session-b"]')).toBeNull();
    expect(panes().map((pane) => pane.querySelector(".pane-head--split strong")?.textContent)).toEqual(["alpha", "beta"]);
    expect(container.querySelector(".workspace__tabs")).toBeNull();

    // ⌘D in the focused pane splits it right: a new session, opened next to it, takes the focus.
    fireEvent.keyDown(screen.getByRole("button", { name: "test-input-connection-session-a" }), { key: "d", code: "KeyD", metaKey: true });
    expect(await screen.findByText("connection-session-c")).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalSplit, { sessionId: "session-a" });
    await waitFor(() => expect(panes()).toHaveLength(3));
    expect(container.querySelector(".terminal-workspace--pane-focused strong")?.textContent).toBe("alpha-1");
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalLayoutSet, {
      sessionId: "session-a",
      layout: {
        root: {
          type: "split", direction: "vertical", ratio: 0.5,
          first: { type: "split", direction: "vertical", ratio: 0.5, first: { type: "leaf", leafId: "session-a" }, second: { type: "leaf", leafId: "session-c" } },
          second: { type: "leaf", leafId: "session-b" },
        },
        activeLeafId: "session-c",
      },
    }), { timeout: 2_000 });

    // Closing a pane asks first; keeping the session only takes the pane and its connection down.
    const focusedPane = await waitFor(() => {
      const pane = container.querySelector<HTMLElement>(".terminal-workspace--pane-focused");
      expect(pane).toBeTruthy();
      return pane!;
    });
    fireEvent.click(within(focusedPane).getByRole("button", { name: "关闭分格" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(document.activeElement?.textContent).toBe("只关闭分格");
    fireEvent.click(within(dialog).getByRole("button", { name: "只关闭分格" }));
    await waitFor(() => expect(panes()).toHaveLength(2));
    expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalClose, { connectionId: "connection-session-c" });
    expect(invoke).not.toHaveBeenCalledWith(ipcChannels.terminalEndSession, expect.anything());
    // The focus goes to the pane touching the freed edge.
    expect(container.querySelector(".terminal-workspace--pane-focused strong")?.textContent).toBe("alpha");
  });

  it("closing a split tab's own pane leaves the tab to the pane taking the focus", async () => {
    const [a, b] = snapshot.hosts[0]!.sessions;
    const c = { ...a!, id: "session-c", remoteSessionId: "session-c", cwd: "/srv/gamma" };
    const leaf = (leafId: string) => ({ type: "leaf", leafId });
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return { ...snapshot, hosts: [{ ...snapshot.hosts[0]!, sessions: [a!, b!, c] }] };
      if (channel === ipcChannels.terminalLayoutsGet) {
        return { "session-a": { root: { type: "split", direction: "vertical", ratio: 0.5, first: leaf("session-a"), second: { type: "split", direction: "horizontal", ratio: 0.5, first: leaf("session-b"), second: leaf("session-c") } }, activeLeafId: "session-a" } };
      }
      if (channel === ipcChannels.terminalOpen) return { connectionId: `connection-${(payload as { sessionId: string }).sessionId}`, transport: "mosh" };
      return undefined;
    });
    Object.defineProperty(window, "moshi", { configurable: true, value: {
      invoke, send: vi.fn(), onSnapshotChanged: () => () => undefined,
      onTerminalData: () => () => undefined, onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined, onTerminalError: () => () => undefined,
    } });
    const { container } = render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    expect(await screen.findByText("connection-session-c")).toBeTruthy();
    const focusedPane = await waitFor(() => {
      const pane = container.querySelector<HTMLElement>(".terminal-workspace--pane-focused");
      expect(pane).toBeTruthy();
      return pane!;
    });
    fireEvent.click(within(focusedPane).getByRole("button", { name: "关闭分格" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "只关闭分格" }));
    // beta touches the edge alpha frees: it carries on the tab, with gamma, and is selected.
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalLayoutSet, {
      sessionId: "session-b",
      layout: { root: { type: "split", direction: "horizontal", ratio: 0.5, first: leaf("session-b"), second: leaf("session-c") }, activeLeafId: "session-b" },
    }), { timeout: 2_000 });
    expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalLayoutSet, { sessionId: "session-a", layout: null });
    await waitFor(() => expect(container.querySelectorAll(".terminal-workspace--pane.terminal-workspace--active")).toHaveLength(2));
    expect(container.querySelector(".terminal-workspace--pane-focused strong")?.textContent).toBe("beta");
    expect(sidebarSession("beta").getAttribute("aria-current")).toBe("true");
    expect(container.querySelectorAll(".terminal-workspace--active .pane-head--split")).toHaveLength(2);
  });

  describe("under StrictMode, which reads the saved splits twice", () => {
    const leaf = (leafId: string) => ({ type: "leaf", leafId });
    const saved = { "session-a": { root: { type: "split", direction: "vertical", ratio: 0.5, first: leaf("session-a"), second: leaf("session-b") }, activeLeafId: "session-a" } };
    const start = () => {
      const answers: Array<(layouts: unknown) => void> = [];
      const invoke = vi.fn(async (channel: string, payload?: unknown) => {
        if (channel === ipcChannels.snapshotGet) return snapshot;
        // Each read is answered when the test says so.
        if (channel === ipcChannels.terminalLayoutsGet) return new Promise((resolve) => { answers.push(resolve); });
        if (channel === ipcChannels.terminalOpen) return { connectionId: `connection-${(payload as { sessionId: string }).sessionId}`, transport: "mosh" };
        return undefined;
      });
      Object.defineProperty(window, "moshi", { configurable: true, value: {
        invoke, send: vi.fn(), onSnapshotChanged: () => () => undefined,
        onTerminalData: () => () => undefined, onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined, onTerminalError: () => () => undefined,
      } });
      const view = render(<StrictMode><App /></StrictMode>);
      const panes = (): HTMLElement[] => [...view.container.querySelectorAll<HTMLElement>(".terminal-workspace--pane.terminal-workspace--active")];
      const answer = async (index: number): Promise<void> => {
        await act(async () => {
          answers[index]!(structuredClone(saved));
          await new Promise((resolve) => setTimeout(resolve, 20));
        });
      };
      return { invoke, answers, panes, answer, container: view.container };
    };

    it("a read answered after the user closed a pane brings nothing back", async () => {
      const { invoke, answers, panes, answer, container } = start();
      await waitFor(() => expect(answers).toHaveLength(2));
      // The read of the effect that stays is answered first.
      await answer(1);
      fireEvent.click(await findSidebarSession("alpha"));
      expect(await screen.findByText("connection-session-b")).toBeTruthy();
      await waitFor(() => expect(panes()).toHaveLength(2));
      // beta's pane closes, keeping its session: alpha is not split any more.
      const beta = panes().find((pane) => pane.querySelector("strong")?.textContent === "beta")!;
      fireEvent.click(within(beta).getByRole("button", { name: "关闭分格" }));
      fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "只关闭分格" }));
      await waitFor(() => expect(panes()).toHaveLength(0));
      await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalLayoutSet, { sessionId: "session-a", layout: null }));
      const opensOfBeta = (): number => invoke.mock.calls.filter(([channel, payload]) =>
        channel === ipcChannels.terminalOpen && (payload as { sessionId: string }).sessionId === "session-b").length;
      const opened = opensOfBeta();
      // The other read, answered now, still holds the split.
      await answer(0);
      expect(panes()).toHaveLength(0);
      expect(screen.queryByText("connection-session-b")).toBeNull();
      expect(sidebarSession("beta").draggable).toBe(true);
      expect(opensOfBeta()).toBe(opened);
      const lastSave = invoke.mock.calls.filter(([channel]) => channel === ipcChannels.terminalLayoutSet).at(-1);
      expect(lastSave?.[1]).toEqual({ sessionId: "session-a", layout: null });
    });

    it("leaves the read of the effect StrictMode cleaned up unused, even answered first", async () => {
      const { answers, panes, answer } = start();
      await waitFor(() => expect(answers).toHaveLength(2));
      await answer(0);
      fireEvent.click(await findSidebarSession("alpha"));
      expect(await screen.findByText("connection-session-a")).toBeTruthy();
      expect(panes()).toHaveLength(0);
      // The read that counts brings the split.
      await answer(1);
      await waitFor(() => expect(panes()).toHaveLength(2));
    });
  });

  describe("dragging a session from the sidebar onto the terminals", () => {
    /** A drag's data as the browser keeps it. */
    const transferMock = () => {
      const data = new Map<string, string>();
      return {
        effectAllowed: "none", dropEffect: "none", setDragImage: vi.fn(),
        get types() { return [...data.keys()]; },
        setData: (type: string, value: string) => { data.set(type, value); },
        getData: (type: string) => data.get(type) ?? "",
      };
    };
    const dragEvent = (type: "dragenter" | "dragover" | "drop", transfer: object, clientX: number, clientY: number): MouseEvent => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY });
      Object.defineProperty(event, "dataTransfer", { value: transfer });
      return event;
    };
    /** The drop layer over the tab in front, 1000 × 600 at the window's corner. */
    const dropLayer = async (container: HTMLElement): Promise<HTMLElement> => {
      const layer = await waitFor(() => {
        const element = container.querySelector<HTMLElement>(".terminal-session-drop-layer");
        expect(element).toBeTruthy();
        return element!;
      });
      vi.spyOn(layer, "getBoundingClientRect").mockReturnValue({ x: 0, y: 0, left: 0, top: 0, right: 1000, bottom: 600, width: 1000, height: 600, toJSON: () => ({}) } as DOMRect);
      return layer;
    };
    const startRowDrag = (name: string) => {
      const row = sidebarSession(name);
      expect(row.draggable).toBe(true);
      const transfer = transferMock();
      fireEvent.dragStart(row, { dataTransfer: transfer });
      expect(transfer.getData(SESSION_DRAG_TYPE)).toBe(row.dataset.sessionId);
      return transfer;
    };
    const dragOver = (layer: HTMLElement, source: string | ReturnType<typeof transferMock>, x: number, y: number) => {
      const transfer = typeof source === "string" ? startRowDrag(source) : source;
      fireEvent(layer, dragEvent("dragenter", transfer, x, y));
      fireEvent(layer, dragEvent("dragover", transfer, x, y));
      return Object.assign(transfer, { taken: transfer.dropEffect === "move" && layer.querySelector(".terminal-session-drop-preview") !== null });
    };
    const stubMoshi = (invoke: ReturnType<typeof vi.fn>): void => {
      Object.defineProperty(window, "moshi", { configurable: true, value: {
        invoke, send: vi.fn(), onSnapshotChanged: () => () => undefined,
        onTerminalData: () => () => undefined, onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined, onTerminalError: () => () => undefined,
      } });
    };
    const opened = (payload: unknown) => ({ connectionId: `connection-${(payload as { sessionId: string }).sessionId}`, transport: "mosh" });

    it("splits the tab in front where a session is dropped on its edge, the session as it is taking the new pane", async () => {
      const invoke = vi.fn(async (channel: string, payload?: unknown) => {
        if (channel === ipcChannels.snapshotGet) return snapshot;
        if (channel === ipcChannels.terminalOpen) return opened(payload);
        return undefined;
      });
      stubMoshi(invoke);
      const { container } = render(<App />);
      fireEvent.click(await findSidebarSession("alpha"));
      expect(await screen.findByText("connection-session-a")).toBeTruthy();
      await waitFor(() => expect(container.querySelector(".terminal-session-drop-layer")).toBeTruthy());
      const layer = await dropLayer(container);
      // The tab's own session on its tab: nothing to do.
      const own = dragOver(layer, "alpha", 980, 300);
      expect(own.taken).toBe(false);
      expect(own.dropEffect).toBe("none");
      fireEvent.dragEnd(sidebarSession("alpha"));

      // beta near the right edge: the right half shows, and the drop splits the tab there.
      const transfer = dragOver(layer, "beta", 980, 300);
      expect(transfer.taken).toBe(true);
      expect(layer.querySelector<HTMLElement>(".terminal-session-drop-preview")?.style.left).toBe("50%");
      fireEvent(layer, dragEvent("drop", transfer, 980, 300));
      const panes = (): HTMLElement[] => [...container.querySelectorAll<HTMLElement>(".terminal-workspace--pane.terminal-workspace--active")];
      await waitFor(() => expect(panes()).toHaveLength(2));
      // beta's own terminal attaches in the new pane, which has the focus; no session is made.
      expect(await screen.findByText("connection-session-b")).toBeTruthy();
      expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalOpen, expect.objectContaining({ sessionId: "session-b" }));
      expect(invoke).not.toHaveBeenCalledWith(ipcChannels.terminalSplit, expect.anything());
      expect(container.querySelector(".terminal-workspace--pane-focused strong")?.textContent).toBe("beta");
      expect(panes().map((pane) => pane.style.left)).toEqual(["calc(0% + 0px)", "calc(50% + 1.5px)"]);
      await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalLayoutSet, {
        sessionId: "session-a",
        layout: {
          root: { type: "split", direction: "vertical", ratio: 0.5, first: { type: "leaf", leafId: "session-a" }, second: { type: "leaf", leafId: "session-b" } },
          activeLeafId: "session-b",
        },
      }), { timeout: 2_000 });
      expect(sidebarSession("alpha").getAttribute("aria-current")).toBe("true");
      expect(container.querySelector('.flat-project-row[data-session-id="session-b"]')).toBeNull();
      expect(layer.className).not.toContain("--active");
      expect(panes().every((pane) => pane.querySelector(".pane-head--split"))).toBe(true);
      // Where it already is: nothing to do.
      expect(dragOver(layer, transfer, 980, 300).taken).toBe(false);
      fireEvent.dragEnd(layer);
    });

    it.each(["cli", "chat"] as const)("refocuses a dropped Agent pane with the %s default, even when it was already focused", async (surface) => {
      const [a, b] = snapshot.hosts[0]!.sessions;
      const agentSnapshot: AppSnapshot = { ...snapshot, hosts: [{ ...snapshot.hosts[0]!, sessions: [a!, { ...b!, provider: "tmux", agentType: "claude" }] }] };
      const leaf = (leafId: string) => ({ type: "leaf", leafId });
      let loadSplits!: () => void;
      const layoutsReady = new Promise<void>((resolve) => { loadSplits = resolve; });
      const invoke = vi.fn(async (channel: string, payload?: unknown) => {
        if (channel === ipcChannels.snapshotGet) return agentSnapshot;
        if (channel === ipcChannels.terminalLayoutsGet) {
          await layoutsReady;
          return { "session-a": { root: { type: "split", direction: "vertical", ratio: 0.5, first: leaf("session-a"), second: leaf("session-b") }, activeLeafId: "session-b" } };
        }
        if (channel === ipcChannels.terminalOpen) return opened(payload);
        return undefined;
      });
      stubMoshi(invoke);
      try {
        setGlobalChatSurface(surface);
        const { container } = render(<App />);
        fireEvent.click(await findSidebarSession("alpha"));
        await screen.findByText("connection-session-a");
        // Start on a real row. Restoring the split folds beta into alpha while the drag is in flight.
        const transfer = startRowDrag("beta");
        await act(async () => loadSplits());
        const beta = await screen.findByText("connection-session-b");
        const pane = beta.closest<HTMLElement>(".terminal-workspace")!;
        expect(pane.classList.contains("terminal-workspace--pane-focused")).toBe(true);
        expect(screen.queryByRole("region", { name: "聊天" })).toBeNull();
        const layer = await dropLayer(container);
        sidebarSession("alpha").focus();
        // The right half is already beta's. Move it to the left of alpha.
        expect(dragOver(layer, transfer, 450, 300).taken).toBe(false);
        expect(dragOver(layer, transfer, 20, 300).taken).toBe(true);
        fireEvent(layer, dragEvent("drop", transfer, 20, 300));
        await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalLayoutSet, {
          sessionId: "session-a",
          layout: { root: { type: "split", direction: "vertical", ratio: 0.5, first: leaf("session-b"), second: leaf("session-a") }, activeLeafId: "session-b" },
        }), { timeout: 2_000 });
        expect(container.querySelector(".terminal-workspace--pane-focused strong")?.textContent).toBe("beta");
        await waitFor(() => expect(document.activeElement).toBe(pane.querySelector(".xterm-helper-textarea")));
      } finally {
        setChatSettings({ ...defaultChatSettings, agents: {} });
      }
    });

    it("clears the split preview after a drop outside the terminals without dragend and saves a subsequent folder move", async () => {
      const invoke = vi.fn(async (channel: string, payload?: unknown) => {
        if (channel === ipcChannels.snapshotGet) return snapshot;
        if (channel === ipcChannels.sidebarProjectsGet) return { directories: [], expanded: ["folder:f1"], folders: [{ id: "f1", name: "Moshi", items: [] }] };
        if (channel === ipcChannels.terminalOpen) return opened(payload);
        return undefined;
      });
      stubMoshi(invoke);
      const { container } = render(<App />);
      fireEvent.click(await findSidebarSession("alpha"));
      expect(await screen.findByText("connection-session-a")).toBeTruthy();
      const layer = await dropLayer(container);
      const project = sidebarSession("alpha").closest(".flat-project-group")!;
      const transfer = dragOver(layer, "beta", 980, 300);
      expect(layer.className).toContain("terminal-session-drop-layer--active");
      fireEvent(project, dragEvent("drop", transfer, 10, 10));
      await waitFor(() => expect(layer.className).not.toContain("--active"));
      expect(layer.querySelector(".terminal-session-drop-preview")).toBeNull();
      expect(invoke).not.toHaveBeenCalledWith(ipcChannels.terminalLayoutSet, expect.anything());

      fireEvent.contextMenu(sidebarSession("beta"));
      fireEvent.click(screen.getByRole("menuitem", { name: "移到「Moshi」" }));
      await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.sidebarProjectsSave,
        expect.objectContaining({ folders: [{ id: "f1", name: "Moshi", items: ["session-b"] }] })));
    });

    it("takes no drop before the saved splits are read, then moves the session out of the split it was saved in", async () => {
      const [a, b] = snapshot.hosts[0]!.sessions;
      const x = { ...a!, id: "session-x", remoteSessionId: "session-x", cwd: "/srv/xi" };
      const leaf = (leafId: string) => ({ type: "leaf", leafId });
      let readLayouts: (layouts: unknown) => void = () => undefined;
      const invoke = vi.fn(async (channel: string, payload?: unknown) => {
        if (channel === ipcChannels.snapshotGet) return { ...snapshot, hosts: [{ ...snapshot.hosts[0]!, sessions: [a!, b!, x] }] };
        // The file is read late.
        if (channel === ipcChannels.terminalLayoutsGet) return new Promise((resolve) => { readLayouts = resolve; });
        if (channel === ipcChannels.terminalOpen) return opened(payload);
        return undefined;
      });
      stubMoshi(invoke);
      const { container } = render(<App />);
      fireEvent.click(await findSidebarSession("alpha"));
      expect(await screen.findByText("connection-session-a")).toBeTruthy();
      const layer = await dropLayer(container);
      // xi is in beta's saved split, which is not known yet: nowhere takes it.
      const early = dragOver(layer, "xi", 980, 300);
      expect(early.taken).toBe(false);
      expect(early.dropEffect).toBe("none");
      fireEvent(layer, dragEvent("drop", early, 980, 300));
      fireEvent.dragEnd(sidebarSession("xi"));
      const transfer = startRowDrag("xi");
      await act(async () => {
        readLayouts({ "session-b": { root: { type: "split", direction: "vertical", ratio: 0.5, first: leaf("session-b"), second: leaf("session-x") }, activeLeafId: "session-b" } });
        await Promise.resolve();
      });
      await waitFor(() => expect(container.querySelector('.flat-project-row[data-session-id="session-x"]')).toBeNull());
      expect(invoke).not.toHaveBeenCalledWith(ipcChannels.terminalLayoutSet, expect.anything());

      // Read: xi moves out of beta's split into alpha's tab, in one place only.
      expect(dragOver(layer, transfer, 980, 300).taken).toBe(true);
      fireEvent(layer, dragEvent("drop", transfer, 980, 300));
      await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalLayoutSet, {
        sessionId: "session-a",
        layout: { root: { type: "split", direction: "vertical", ratio: 0.5, first: leaf("session-a"), second: leaf("session-x") }, activeLeafId: "session-x" },
      }), { timeout: 2_000 });
      expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalLayoutSet, { sessionId: "session-b", layout: null });
      await waitFor(() => expect(container.querySelectorAll(".terminal-workspace--pane.terminal-workspace--active")).toHaveLength(2));
    });

    it("takes no drop and saves nothing while the saved splits cannot be read, reads them again, then keeps the session in one split on disk", async () => {
      const directory = await mkdtemp(join(tmpdir(), "moshi-layouts-"));
      try {
        // The layout store as the main process keeps it, on a real file.
        const store = new TerminalLayoutStore({ dataDirectory: directory });
        const [a, b] = snapshot.hosts[0]!.sessions;
        const x = { ...a!, id: "session-x", remoteSessionId: "session-x", cwd: "/srv/xi" };
        const pair = (first: string, second: string, activeLeafId: string) => ({
          root: { type: "split", direction: "vertical", ratio: 0.5, first: { type: "leaf", leafId: first }, second: { type: "leaf", leafId: second } }, activeLeafId,
        });
        await store.set("session-b", pair("session-b", "session-x", "session-b"));
        let reads = 0;
        let answerAgain: () => void = () => undefined;
        const readAgain = new Promise<void>((resolve) => { answerAgain = resolve; });
        const invoke = vi.fn(async (channel: string, payload?: unknown) => {
          if (channel === ipcChannels.snapshotGet) return { ...snapshot, hosts: [{ ...snapshot.hosts[0]!, sessions: [a!, b!, x] }] };
          if (channel === ipcChannels.terminalLayoutsGet) {
            reads += 1;
            // The first read fails for a moment; the next is answered once the test says so.
            if (reads === 1) throw new Error("EIO: the terminal layouts could not be read");
            await readAgain;
            return store.list();
          }
          if (channel === ipcChannels.terminalLayoutSet) {
            const input = payload as { sessionId: string; layout: unknown };
            return store.set(input.sessionId, input.layout);
          }
          if (channel === ipcChannels.terminalOpen) return opened(payload);
          return undefined;
        });
        stubMoshi(invoke);
        const { container } = render(<App />);
        fireEvent.click(await findSidebarSession("alpha"));
        expect(await screen.findByText("connection-session-a")).toBeTruthy();
        const layer = await dropLayer(container);
        // The read failed: where xi is saved is not known, so nowhere takes it.
        const early = dragOver(layer, "xi", 980, 300);
        expect(early.taken).toBe(false);
        expect(early.dropEffect).toBe("none");
        fireEvent(layer, dragEvent("drop", early, 980, 300));
        fireEvent.dragEnd(sidebarSession("xi"));
        // It is read again a little later; nothing is saved meanwhile.
        await waitFor(() => expect(reads).toBe(2), { timeout: 3_000 });
        expect(invoke).not.toHaveBeenCalledWith(ipcChannels.terminalLayoutSet, expect.anything());
        const transfer = startRowDrag("xi");
        await act(async () => {
          answerAgain();
          await Promise.resolve();
        });
        await waitFor(() => expect(container.querySelector('.flat-project-row[data-session-id="session-x"]')).toBeNull());
        expect(dragOver(layer, transfer, 980, 300).taken).toBe(true);
        fireEvent(layer, dragEvent("drop", transfer, 980, 300));
        // On disk, as the next start reads it: xi in alpha's split only.
        await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalLayoutSet, {
          sessionId: "session-a",
          layout: pair("session-a", "session-x", "session-x"),
        }), { timeout: 5_000 });
        await store.list();
        await waitFor(async () => expect(await new TerminalLayoutStore({ dataDirectory: directory }).list()).toEqual({
          "session-a": pair("session-a", "session-x", "session-x"),
        }), { timeout: 10_000 });
      } finally {
        await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    });

    it("a split made before the saved splits are read keeps its sessions, the saved split giving them up", async () => {
      const [a, b] = snapshot.hosts[0]!.sessions;
      const created = { ...a!, id: "session-n", remoteSessionId: "session-n", cwd: "/srv/nu" };
      const leaf = (leafId: string) => ({ type: "leaf", leafId });
      let readLayouts: (layouts: unknown) => void = () => undefined;
      const invoke = vi.fn(async (channel: string, payload?: unknown) => {
        if (channel === ipcChannels.snapshotGet) return snapshot;
        if (channel === ipcChannels.terminalLayoutsGet) return new Promise((resolve) => { readLayouts = resolve; });
        if (channel === ipcChannels.terminalSplit) {
          return { ...structuredClone(snapshot), hosts: [{ ...structuredClone(snapshot.hosts[0]!), sessions: [a!, b!, created] }], splitSessionId: "session-n" };
        }
        if (channel === ipcChannels.terminalOpen) return opened(payload);
        return undefined;
      });
      stubMoshi(invoke);
      const { container } = render(<App />);
      fireEvent.click(await findSidebarSession("alpha"));
      // alpha is a pane of beta on disk, but that is not read yet: ⌘D splits alpha's own tab.
      fireEvent.keyDown(await screen.findByRole("button", { name: "test-input-connection-session-a" }), { key: "d", code: "KeyD", metaKey: true });
      expect(await screen.findByText("connection-session-n")).toBeTruthy();
      await act(async () => {
        readLayouts({ "session-b": { root: { type: "split", direction: "vertical", ratio: 0.5, first: leaf("session-b"), second: leaf("session-a") }, activeLeafId: "session-a" } });
        await Promise.resolve();
      });
      // beta's saved split gives alpha up; alpha's tab stays in front with both its panes.
      await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalLayoutSet, { sessionId: "session-b", layout: null }), { timeout: 2_000 });
      const panes = container.querySelectorAll(".terminal-workspace--pane.terminal-workspace--active");
      expect([...panes].map((pane) => pane.querySelector("strong")?.textContent)).toEqual(["alpha", "nu"]);
      expect(container.querySelector('.flat-project-row[data-session-id="session-n"]')).toBeNull();
      expect(sidebarSession("beta").draggable).toBe(true);
    });

    it("moves a session heading a split alone, its tab going on as the pane taking the focus, still closed if it was", async () => {
      const [a, b] = snapshot.hosts[0]!.sessions;
      const c = { ...a!, id: "session-c", remoteSessionId: "session-c", cwd: "/srv/gamma" };
      const d = { ...a!, id: "session-d", remoteSessionId: "session-d", cwd: "/srv/delta" };
      const f = { ...a!, id: "session-f", remoteSessionId: "session-f", cwd: "/srv/phi" };
      const sessions: AppSnapshot = { ...snapshot, hosts: [{ ...snapshot.hosts[0]!, sessions: [a!, b!, c, d, f] }] };
      const leaf = (leafId: string) => ({ type: "leaf", leafId });
      let loadSplits!: () => void;
      const invoke = vi.fn(async (channel: string, payload?: unknown) => {
        if (channel === ipcChannels.snapshotGet) return sessions;
        if (channel === ipcChannels.terminalLayoutsGet) {
          const saved = {
            "session-a": { root: { type: "split", direction: "vertical", ratio: 0.5, first: leaf("session-a"), second: leaf("session-b") }, activeLeafId: "session-a" },
            // gamma | (delta over phi), gamma focused.
            "session-c": {
              root: { type: "split", direction: "vertical", ratio: 0.5, first: leaf("session-c"), second: { type: "split", direction: "horizontal", ratio: 0.5, first: leaf("session-d"), second: leaf("session-f") } },
              activeLeafId: "session-c",
            },
          };
          return new Promise((resolve) => { loadSplits = () => resolve(saved); });
        }
        if (channel === ipcChannels.terminalOpen) return opened(payload);
        return undefined;
      });
      stubMoshi(invoke);
      const { container } = render(<App />);
      // Close gamma with ⌘W before its saved layout arrives. Once split, ⌘W closes one pane.
      fireEvent.click(await findSidebarSession("gamma"));
      const gamma = await screen.findByText("connection-session-c");
      fireEvent.keyDown(gamma, { key: "w", code: "KeyW", metaKey: true });
      await waitFor(() => expect(gamma.parentElement?.dataset.terminalActive).toBe("false"));
      fireEvent.click(sidebarSession("alpha"));
      await screen.findByText("connection-session-a");
      await act(async () => loadSplits());
      expect(await screen.findByText("connection-session-b")).toBeTruthy();
      expect(gamma.isConnected).toBe(true);

      const layer = await dropLayer(container);
      const transfer = dragOver(layer, "gamma", 450, 300);
      expect(transfer.taken).toBe(true);
      fireEvent(layer, dragEvent("drop", transfer, 450, 300));
      await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalLayoutSet, {
        sessionId: "session-a",
        layout: {
          root: { type: "split", direction: "vertical", ratio: 0.5, first: { type: "split", direction: "vertical", ratio: 0.5, first: leaf("session-a"), second: leaf("session-c") }, second: leaf("session-b") },
          activeLeafId: "session-c",
        },
      }), { timeout: 2_000 });
      // delta, which touches the edge gamma freed, goes on as that tab, with phi.
      expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalLayoutSet, { sessionId: "session-c", layout: null });
      expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalLayoutSet, {
        sessionId: "session-d",
        layout: { root: { type: "split", direction: "horizontal", ratio: 0.5, first: leaf("session-d"), second: leaf("session-f") }, activeLeafId: "session-d" },
      });
      await waitFor(() => expect(container.querySelector(".terminal-workspace--pane-focused strong")?.textContent).toBe("gamma"));
      expect(container.querySelectorAll(".terminal-workspace--active .pane-head--split")).toHaveLength(3);
      expect(sidebarSession("alpha").getAttribute("aria-current")).toBe("true");
      expect(sidebarSession("delta").hasAttribute("aria-current")).toBe(false);
      expect(container.querySelectorAll(".flat-project-row[data-session-id]")).toHaveLength(2);
      expect(invoke).not.toHaveBeenCalledWith(ipcChannels.terminalClose, expect.anything());
    });

    it("moves a pane out of another tab's split, refuses a session on another machine, and closing the moved pane keeps working", async () => {
      const [a, b] = snapshot.hosts[0]!.sessions;
      const c = { ...a!, id: "session-c", remoteSessionId: "session-c", cwd: "/srv/gamma" };
      const d = { ...a!, id: "session-d", remoteSessionId: "session-d", cwd: "/srv/delta" };
      const e = { ...a!, id: "session-e", hostId: "host-2", remoteSessionId: "session-e", cwd: "/srv/epsilon" };
      const host2 = { ...structuredClone(snapshot.hosts[0]!), host: { ...snapshot.hosts[0]!.host, id: "host-2", displayName: "lab", address: "lab.test" }, sessions: [e] };
      const fourSessions: AppSnapshot = { ...snapshot, hosts: [{ ...snapshot.hosts[0]!, sessions: [a!, b!, c, d] }, host2] };
      const pair = (first: string, second: string) => ({
        root: { type: "split", direction: "vertical", ratio: 0.5, first: { type: "leaf", leafId: first }, second: { type: "leaf", leafId: second } },
        activeLeafId: first,
      });
      let loadSplits!: () => void;
      const layoutsReady = new Promise<void>((resolve) => { loadSplits = resolve; });
      const invoke = vi.fn(async (channel: string, payload?: unknown) => {
        if (channel === ipcChannels.snapshotGet) return fourSessions;
        if (channel === ipcChannels.terminalLayoutsGet) {
          await layoutsReady;
          return { "session-a": pair("session-a", "session-b"), "session-c": pair("session-c", "session-d") };
        }
        if (channel === ipcChannels.terminalOpen) return opened(payload);
        return undefined;
      });
      stubMoshi(invoke);
      const { container } = render(<App />);
      fireEvent.click(await findSidebarSession("alpha"));
      await screen.findByText("connection-session-a");
      const transfer = startRowDrag("delta");
      await act(async () => loadSplits());
      await screen.findByText("connection-session-b");
      const layer = await dropLayer(container);
      // Drop gamma's child below beta after both layouts have been restored.
      expect(dragOver(layer, transfer, 750, 590).taken).toBe(true);
      fireEvent(layer, dragEvent("drop", transfer, 750, 590));
      await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalLayoutSet, {
        sessionId: "session-a",
        layout: {
          root: {
            type: "split", direction: "vertical", ratio: 0.5, first: { type: "leaf", leafId: "session-a" },
            second: { type: "split", direction: "horizontal", ratio: 0.5, first: { type: "leaf", leafId: "session-b" }, second: { type: "leaf", leafId: "session-d" } },
          },
          activeLeafId: "session-d",
        },
      }), { timeout: 2_000 });
      expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalLayoutSet, { sessionId: "session-c", layout: null });
      const panes = (): HTMLElement[] => [...container.querySelectorAll<HTMLElement>(".terminal-workspace--pane.terminal-workspace--active")];
      await waitFor(() => expect(panes()).toHaveLength(3));
      expect(container.querySelector(".terminal-workspace--pane-focused strong")?.textContent).toBe("delta");
      // The moved pane closes like any other.
      const focusedPane = container.querySelector<HTMLElement>(".terminal-workspace--pane-focused")!;
      fireEvent.click(within(focusedPane).getByRole("button", { name: "关闭分格" }));
      fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "只关闭分格" }));
      await waitFor(() => expect(panes()).toHaveLength(2));
      expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalClose, { connectionId: "connection-session-d" });
      expect(container.querySelector(".terminal-workspace--pane-focused strong")?.textContent).toBe("beta");

      // The restored split must reject a row from another host without changing either pane.
      const foreign = dragOver(layer, "epsilon", 980, 300);
      expect(foreign.taken).toBe(false);
      expect(foreign.dropEffect).toBe("none");
      fireEvent(layer, dragEvent("drop", foreign, 980, 300));
      fireEvent.dragEnd(sidebarSession("epsilon"));
      expect(panes()).toHaveLength(2);
      expect(invoke).not.toHaveBeenCalledWith(ipcChannels.terminalOpen, expect.objectContaining({ sessionId: "session-e" }));
    });
  });

  it.each([
    ["claude", "tmux"], ["codex", "moshi"], ["antigravity", "tmux"], ["agy", "moshi"],
  ] as const)("keeps an open %s terminal stable when Settings changes and hands off to chat on demand (%s)", async (agentType, provider) => {
    const agent = agentType === "agy" ? "antigravity" : agentType;
    const source = { ...snapshot.hosts[0]!.sessions[0]!, provider, agentType };
    const agentSnapshot: AppSnapshot = { ...snapshot, hosts: [{ ...snapshot.hosts[0]!, sessions: [
      source,
      snapshot.hosts[0]!.sessions[1]!,
    ] }] };
    const chat: StructuredChatSummary = {
      id: `chat-${agent}`, agent, hostId: source.hostId, cwd: source.cwd!, title: "Continued",
      createdAt: "2026-11-20T00:00:00Z", status: "idle",
    };
    const chats: StructuredChatSummary[] = [];
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return agentSnapshot;
      if (channel === ipcChannels.terminalOpen) return { connectionId: `connection-${(payload as { sessionId: string }).sessionId}`, transport: "ssh" };
      if (channel === ipcChannels.structuredChatList) return [...chats];
      if (channel === ipcChannels.structuredChatSnapshot) {
        return { chatId: chat.id, version: 1, snapshot: { agent, status: "idle", hasEarlier: false, events: [{ id: "m1", kind: "assistant", text: "你好，我在。" }] } };
      }
      if (channel === handoffChannels.handoff) {
        chats.push(chat);
        return { targetMode: "chat", chat };
      }
      return undefined;
    });
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke, send: vi.fn(),
        onSnapshotChanged: () => () => undefined,
        onTerminalData: () => () => undefined,
        onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
        onTerminalError: () => () => undefined,
        onStructuredChat: () => () => undefined,
      },
    });
    try {
      act(() => setGlobalChatSurface("cli"));
      const { container } = render(<App />);
      fireEvent.click(await findSidebarSession("alpha"));
      const terminal = (await screen.findByText("connection-session-a")).parentElement!;
      await waitFor(() => expect(terminal.dataset.terminalActive).toBe("true"));
      const titlebar = within(container.querySelector<HTMLElement>(".workspace__titlebar--v6")!);
      expect(container.querySelector(".terminal-workspace--active .pane-head")).toBeNull();
      expect(screen.queryByRole("region", { name: "聊天" })).toBeNull();

      // Orca model: changing Settings › Agent Client only governs new sessions; open terminals stay terminals.
      act(() => setGlobalChatSurface("chat"));
      act(() => setAgentSurface(agent, "chat"));
      expect(terminal.dataset.terminalActive).toBe("true");
      expect(screen.queryByRole("region", { name: "聊天" })).toBeNull();
      expect(invoke).not.toHaveBeenCalledWith(ipcChannels.terminalChatRead, expect.anything());

      fireEvent.click(titlebar.getByRole("button", { name: "切回对话" }));
      expect(await screen.findByText("你好，我在。")).toBeTruthy();
      expect(invoke).toHaveBeenCalledWith(handoffChannels.handoff, { source: { kind: "terminal", id: source.id }, targetMode: "chat" });
      expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalEndSession, { sessionId: source.id });
      expect(titlebar.getByRole("button", { name: "切到终端" })).toBeTruthy();

      // The flip stays in place but is disabled for a non-Agent terminal.
      fireEvent.click(sidebarSession("beta"));
      expect(await screen.findByText("connection-session-b")).toBeTruthy();
      expect(titlebar.getByRole("button", { name: "切回对话" })).toHaveProperty("disabled", true);
    } finally {
      act(() => setGlobalChatSurface("cli"));
    }
  });

  it("hands off Antigravity terminal <-> structured chat cleanly via ⇧⌘J and Settings does not disturb open tabs", async () => {
    const host = snapshot.hosts[0]!;
    const source = { ...host.sessions[0]!, provider: "moshi" as const, agentType: "antigravity" };
    const created = { ...source, id: "new-terminal", remoteSessionId: "new-terminal", displayName: "alpha-antigravity-2" };
    const chat: StructuredChatSummary = {
      id: "acp", agent: "antigravity", hostId: source.hostId, cwd: source.cwd!, title: "Promoted",
      createdAt: "2026-11-20T00:00:00Z", status: "idle",
    };
    const chats: StructuredChatSummary[] = [];
    const sessions = [source];
    let finish!: () => void;
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === agentCatalogChannels.defaultsGet) return { agents: {} };
      if (channel === agentCatalogChannels.detect) return { hostId: source.hostId, installed: ["antigravity"] };
      if (channel === ipcChannels.snapshotGet) return { ...snapshot, hosts: [{ ...host, sessions: [...sessions] }] };
      if (channel === ipcChannels.terminalOpen) return { connectionId: `connection-${(payload as { sessionId: string }).sessionId}`, transport: "ssh" };
      if (channel === ipcChannels.structuredChatList) return [...chats];
      if (channel === ipcChannels.structuredChatSnapshot) return {
        chatId: chat.id, version: 1, snapshot: { agent: chat.agent, status: "idle", hasEarlier: false,
          events: [{ id: "second", kind: "assistant", text: "Structured reply" }] },
      };
      if (channel === handoffChannels.handoff) {
        await new Promise<void>(resolve => { finish = resolve; });
        if ((payload as { targetMode: string }).targetMode === "chat") {
          chats.push(chat);
          return { targetMode: "chat", chat, transcriptAvailable: true };
        }
        sessions.push(created);
        return { targetMode: "terminal", sessionId: created.id };
      }
      return undefined;
    });
    Object.defineProperty(window, "moshi", { configurable: true, value: {
      invoke, send: vi.fn(), onSnapshotChanged: () => () => undefined, onTerminalData: () => () => undefined,
      onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
      onTerminalError: () => () => undefined, onStructuredChat: () => () => undefined,
    } });
    const handoffs = () => invoke.mock.calls.filter(([channel]) => channel === handoffChannels.handoff).map(([, input]) => input);
    const shortcut = { key: "J", code: "KeyJ", metaKey: true, shiftKey: true };
    try {
      setGlobalChatSurface("cli");
      const { container } = render(<App />);
      fireEvent.click(await findSidebarSession("alpha"));
      const terminal = await screen.findByText("connection-session-a");
      const choose = async (choice: "聊天" | "CLI") => {
        chooseAccountItem("设置");
        const settings = await screen.findByRole("dialog", { name: "设置" });
        const nav = within(settings).getByRole("navigation", { name: "设置页面" });
        fireEvent.click(within(nav).getByRole("button", { name: "Agent Client" }));
        const installed = await within(settings).findByRole("region", { name: "已安装" }, { timeout: 4000 });
        const row = within(installed).getByRole("radiogroup", { name: "Antigravity · 默认打开方式" });
        fireEvent.click(within(row).getByRole("radio", { name: choice }));
        expect(chatSettings().agents.antigravity).toBe(choice === "CLI" ? undefined : "chat");
        fireEvent.click(within(nav).getByRole("button", { name: /^返回应用/ }));
        await waitFor(() => expect(settings.isConnected).toBe(false));
      };
      // Changing Settings does not alter the already-open terminal.
      await choose("聊天");
      expect(terminal.parentElement?.dataset.terminalActive).toBe("true");
      // ⇧⌘J hands off terminal -> structured chat once (deduped while pending).
      fireEvent.keyDown(screen.getByRole("button", { name: "test-input-connection-session-a" }), shortcut);
      fireEvent.keyDown(screen.getByRole("button", { name: "test-input-connection-session-a" }), shortcut);
      expect(handoffs()).toEqual([{ source: { kind: "terminal", id: source.id }, targetMode: "chat" }]);
      await act(async () => finish());
      await screen.findByText("Structured reply");
      const pane = container.querySelector<HTMLElement>(".structured-chat-pane")!;
      const box = within(pane).getByRole("textbox") as HTMLTextAreaElement;
      fireEvent.change(box, { target: { value: "still editing" } });
      // Changing Settings back to CLI does not show an intrusive banner or disturb the open chat.
      await choose("CLI");
      expect(pane.querySelector(".structured-chat-pane__mode-banner")).toBeNull();
      expect(box.value).toBe("still editing");
      // ⇧⌘J hands off structured chat -> new terminal once and retires the chat tab (history & draft kept).
      fireEvent.keyDown(box, { ...shortcut, repeat: true });
      expect(handoffs()).toHaveLength(1);
      fireEvent.keyDown(box, shortcut);
      fireEvent.keyDown(box, shortcut);
      expect(screen.getByRole("button", { name: "切到终端", busy: true })).toHaveProperty("disabled", true);
      expect(handoffs()).toHaveLength(2);
      expect(handoffs()[1]).toEqual({ source: { kind: "chat", id: chat.id }, targetMode: "terminal" });
      await act(async () => finish());
      const newTerminal = await screen.findByText("connection-new-terminal");
      await waitFor(() => expect(newTerminal.parentElement?.dataset.terminalActive).toBe("true"));
      expect(pane.isConnected).toBe(false);
      // Source terminal is cleaned up, while source chat is stopped non-destructively (never forget: true) so its draft & history remain intact.
      expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalEndSession, { sessionId: source.id });
      expect(invoke).toHaveBeenCalledWith(ipcChannels.structuredChatClose, { chatId: chat.id });
      expect(invoke).not.toHaveBeenCalledWith(ipcChannels.structuredChatClose, { chatId: chat.id, forget: true });
      expect(window.localStorage.getItem(`moshi.chat.draft.v1:structured:${chat.id}`)).toBe("still editing");
    } finally {
      window.localStorage.removeItem(`moshi.chat.draft.v1:structured:${chat.id}`);
      act(() => setGlobalChatSurface("cli"));
    }
  });

  it("keeps source terminal alive when transcript is unavailable and keeps source chat alive on launchError", async () => {
    const host = snapshot.hosts[0]!;
    const source = { ...host.sessions[0]!, provider: "moshi" as const, agentType: "antigravity" };
    const created = { ...source, id: "broken-terminal", remoteSessionId: "broken-terminal", displayName: "broken-term" };
    const chat: StructuredChatSummary = {
      id: "acp-keep", agent: "antigravity", hostId: source.hostId, cwd: source.cwd!, title: "KeepMe",
      createdAt: "2026-11-20T00:00:00Z", status: "idle",
    };
    const chats: StructuredChatSummary[] = [];
    const sessions = [source];
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === agentCatalogChannels.defaultsGet) return { agents: {} };
      if (channel === agentCatalogChannels.detect) return { hostId: source.hostId, installed: ["antigravity"] };
      if (channel === ipcChannels.snapshotGet) return { ...snapshot, hosts: [{ ...host, sessions: [...sessions] }] };
      if (channel === ipcChannels.terminalOpen) return { connectionId: `connection-${(payload as { sessionId: string }).sessionId}`, transport: "ssh" };
      if (channel === ipcChannels.structuredChatList) return [...chats];
      if (channel === ipcChannels.structuredChatSnapshot) return {
        chatId: chat.id, version: 1, snapshot: { agent: chat.agent, status: "idle", hasEarlier: false,
          events: [{ id: "e1", kind: "assistant", text: "Kept chat reply" }] },
      };
      if (channel === handoffChannels.handoff) {
        if ((payload as { targetMode: string }).targetMode === "chat") {
          chats.push(chat);
          return { targetMode: "chat", chat, transcriptAvailable: false };
        }
        sessions.push(created);
        return { targetMode: "terminal", sessionId: created.id, launchError: "CLI missing" };
      }
      return undefined;
    });
    Object.defineProperty(window, "moshi", { configurable: true, value: {
      invoke, send: vi.fn(), onSnapshotChanged: () => () => undefined, onTerminalData: () => () => undefined,
      onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
      onTerminalError: () => () => undefined, onStructuredChat: () => () => undefined,
    } });
    const shortcut = { key: "J", code: "KeyJ", metaKey: true, shiftKey: true };
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    // Terminal -> Chat with transcriptAvailable: false must NOT terminate the original terminal.
    fireEvent.keyDown(await screen.findByRole("button", { name: "test-input-connection-session-a" }), shortcut);
    await screen.findByText("Kept chat reply");
    expect(invoke).not.toHaveBeenCalledWith(ipcChannels.terminalEndSession, { sessionId: source.id });
    // Chat -> Terminal with launchError must NOT close or stop the source chat.
    const box = within(document.querySelector<HTMLElement>(".structured-chat-pane")!).getByRole("textbox");
    fireEvent.keyDown(box, shortcut);
    await screen.findByText("connection-broken-terminal");
    expect(invoke).not.toHaveBeenCalledWith(ipcChannels.structuredChatClose, expect.anything());
    fireEvent.click(sidebar().getByRole("button", { name: /KeepMe/ }));
    expect(within(screen.getByRole("region", { name: "聊天" })).getByRole("textbox")).toBe(box);
  });

  it.each(["confirmed", "closed", "reused", "in front"])("guards the source terminal when a deferred handoff confirms startup (%s)", async (scenario) => {
    const host = snapshot.hosts[0]!;
    const source = { ...host.sessions[0]!, provider: "moshi" as const, agentType: "antigravity" };
    const chat: StructuredChatSummary = {
      id: "acp-fast", agent: "antigravity", hostId: source.hostId, cwd: source.cwd!, title: "FastChat",
      createdAt: "2026-11-20T00:00:00Z", status: "starting",
    };
    const chats: StructuredChatSummary[] = [];
    let pushPatch: ((patch: unknown) => void) | undefined;
    let snapStatus: "starting" | "working" = "starting";
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === agentCatalogChannels.defaultsGet) return { agents: {} };
      if (channel === agentCatalogChannels.detect) return { hostId: source.hostId, installed: ["antigravity"] };
      if (channel === ipcChannels.snapshotGet) return { ...snapshot, hosts: [{ ...host, sessions: [source] }] };
      if (channel === ipcChannels.terminalOpen) return { connectionId: `connection-${(payload as { sessionId: string }).sessionId}`, transport: "ssh" };
      if (channel === ipcChannels.structuredChatList) return [...chats];
      if (channel === ipcChannels.structuredChatSnapshot) return {
        chatId: chat.id, version: 1, snapshot: { agent: chat.agent, status: snapStatus, hasEarlier: false, events: [] },
      };
      if (channel === handoffChannels.handoff) {
        chats.push(chat);
        return { targetMode: "chat", chat, transcriptAvailable: true, deliveryPending: true };
      }
      return undefined;
    });
    Object.defineProperty(window, "moshi", { configurable: true, value: {
      invoke, send: vi.fn(), onSnapshotChanged: () => () => undefined, onTerminalData: () => () => undefined,
      onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
      onTerminalError: () => () => undefined,
      onStructuredChat: (listener: (patch: unknown) => void) => { pushPatch = listener; return () => { pushPatch = undefined; }; },
    } });
    const shortcut = { key: "J", code: "KeyJ", metaKey: true, shiftKey: true };
    const { container } = render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));

    // ⇧⌘J opens the chat immediately while deferred delivery is still starting (source terminal not yet killed).
    fireEvent.keyDown(await screen.findByRole("button", { name: "test-input-connection-session-a" }), shortcut);
    await waitFor(() => expect(container.querySelector(".structured-chat-pane:not([hidden])")).toBeTruthy());
    const chatPaneNode = container.querySelector(".structured-chat-pane:not([hidden])")!;
    expect(invoke).not.toHaveBeenCalledWith(ipcChannels.terminalEndSession, { sessionId: source.id });

    if (scenario === "closed") {
      fireEvent.keyDown(chatPaneNode, { key: "w", code: "KeyW", metaKey: true });
      await waitFor(() => expect(chatPaneNode.isConnected).toBe(false));
      // Reopening a closed target does not reinstate its revoked handoff.
      fireEvent.click(sidebar().getByRole("button", { name: /FastChat/ }));
      await screen.findByRole("region", { name: "聊天" });
    } else {
      // Switching back to the terminal hides the chat pane without unmounting it.
      fireEvent.click(await findSidebarSession("alpha"));
      await waitFor(() => expect(chatPaneNode.hasAttribute("hidden")).toBe(true));
      expect(chatPaneNode.isConnected).toBe(true);

      if (scenario === "reused") fireEvent.click(await screen.findByRole("button", { name: "test-input-connection-session-a" }));
      if (scenario !== "in front") {
        fireEvent.click(sidebar().getByRole("button", { name: /FastChat/ }));
        await waitFor(() => expect(chatPaneNode.hasAttribute("hidden")).toBe(false));
        expect(container.querySelector(".structured-chat-pane:not([hidden])")).toBe(chatPaneNode);
      }
    }

    snapStatus = "working";
    await act(async () => {
      pushPatch?.({ chatId: chat.id, version: 2, head: { agent: chat.agent, status: "working", hasEarlier: false } });
    });
    if (scenario === "confirmed") {
      await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalEndSession, { sessionId: source.id }));
    } else {
      expect(invoke).not.toHaveBeenCalledWith(ipcChannels.terminalEndSession, expect.anything());
    }
  });

  it("opens a new Agent as a structured chat and closes it with ⌘W without ending its process", async () => {
    setChatSettings({ ...defaultChatSettings, enabled: true, agents: {} });
    const chat = { id: "chat-1", hostId: "host-1", cwd: "/srv/app", agent: "claude" as const, title: "看看这个主机", createdAt: "2026-11-20T00:00:00Z", status: "working" as const };
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === ipcChannels.tmuxList) return [];
      if (channel === ipcChannels.terminalOpen) return { connectionId: `connection-${(payload as { sessionId: string }).sessionId}`, transport: "ssh" };
      if (channel === ipcChannels.structuredChatCreate) return { chat };
      if (channel === ipcChannels.structuredChatList) return [chat];
      if (channel === ipcChannels.structuredChatSnapshot) {
        return { chatId: "chat-1", version: 1, snapshot: { agent: "claude", status: "working", hasEarlier: false, events: [{ id: "u", kind: "user", text: "看看这个主机" }] } };
      }
      return undefined;
    });
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke, send: vi.fn(),
        onSnapshotChanged: () => () => undefined,
        onTerminalData: () => () => undefined,
        onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
        onTerminalError: () => () => undefined,
        onStructuredChat: () => () => undefined,
      },
    });
    try {
      render(<App />);
      await expectHomeComposer();
      await selectComposerServer();
      fireEvent.change(await screen.findByRole("textbox", { name: /第一条消息/ }), { target: { value: "看看这个主机" } });
      fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
      const region = await screen.findByRole("region", { name: "聊天" });
      expect(await within(region).findByText("看看这个主机")).toBeTruthy();
      expect(invoke).toHaveBeenCalledWith(ipcChannels.structuredChatCreate, expect.objectContaining({ hostId: "host-1", agent: "claude", prompt: "看看这个主机" }));
      // No terminal session: Moshi runs the Agent itself.
      expect(invoke).not.toHaveBeenCalledWith(ipcChannels.sessionStart, expect.anything());
      const chatRow = sidebar().getByRole("button", { name: /看看这个主机/ });
      expect(chatRow.getAttribute("aria-current")).toBe("true");
      fireEvent.keyDown(within(region).getByRole("textbox"), { key: "w", code: "KeyW", metaKey: true });
      await expectHomeComposer();
      fireEvent.click(chatRow);
      await screen.findByRole("region", { name: "聊天" });
      // A terminal session brought forward goes in front of the chat; back comes to the chat again.
      const chatState = window.history.state as unknown;
      expect((chatState as { __moshiHubWorkspace?: { chatId?: string } }).__moshiHubWorkspace?.chatId).toBe("chat-1");
      fireEvent.click(sidebarSession("alpha"));
      await waitFor(() => expect(screen.queryByRole("region", { name: "聊天" })).toBeNull());
      fireEvent.click(sidebarSession("beta"));
      expect(await screen.findByText("connection-session-b")).toBeTruthy();
      fireEvent(window, new PopStateEvent("popstate", { state: chatState }));
      expect(await screen.findByRole("region", { name: "聊天" })).toBeTruthy();
      expect(chatRow.getAttribute("aria-current")).toBe("true");
      expect(screen.getByText("connection-session-b").parentElement?.dataset.terminalActive).toBe("false");
      // ⌘W in the chat's message box closes the chat's tab, not the terminal under it. The Agent keeps running.
      fireEvent.keyDown(within(screen.getByRole("region", { name: "聊天" })).getByRole("textbox"), { key: "w", code: "KeyW", metaKey: true });
      await waitFor(() => expect(screen.queryByRole("region", { name: "聊天" })).toBeNull());
      expect(sidebarSession("beta").getAttribute("aria-current")).toBe("true");
      expect(screen.getByText("connection-session-b").parentElement?.dataset.terminalActive).toBe("true");
      expect(screen.getByText("connection-session-a").parentElement?.dataset.terminalActive).toBe("false");
      expect(invoke).not.toHaveBeenCalledWith(ipcChannels.structuredChatClose, expect.anything());
    } finally {
      setChatSettings({ ...defaultChatSettings, agents: {} });
    }
  });

  it("reads a failed Git Graph commit once instead of retrying it forever", async () => {
    const revision = "1234567890abcdef1234567890abcdef12345678";
    const restored: HostWorkbenchState = {
      version: 1,
      hostId: "host-1",
      layout: { kind: "single", ratio: 0.5 },
      toolSidebar: { mode: "git", side: "right", width: 300, gitDirectory: "/srv/project" },
      panes: [{ id: "primary", entries: [] }],
      items: [],
      tabStacks: [],
    };
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === ipcChannels.workbenchGet) return restored;
      if (channel === ipcChannels.workbenchSave) return (payload as { state: HostWorkbenchState }).state;
      if (channel === ipcChannels.remoteGitInspect) {
        return {
          directory: "/srv/project",
          repositoryPath: "/srv/project",
          branch: "main",
          detached: false,
          changes: [],
          commits: [{
            hash: revision,
            shortHash: "1234567",
            parentHashes: [],
            authorName: "Moshi",
            authoredAt: "2026-09-12T00:00:00Z",
            refs: ["HEAD -> main"],
            subject: "Add Git history",
          }],
        };
      }
      if (channel === ipcChannels.remoteGitCommitRead) throw new Error("host unreachable");
      if (channel === ipcChannels.terminalOpen) {
        const sessionId = (payload as { sessionId: string }).sessionId;
        return { connectionId: `connection-${sessionId}`, transport: "mosh" };
      }
      return undefined;
    });
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke,
        send: vi.fn(),
        onSnapshotChanged: () => () => undefined,
        onTerminalData: () => () => undefined,
        onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
        onTerminalError: () => () => undefined,
      },
    });
    const commitReads = (): number => invoke.mock.calls.filter(([channel]) => channel === ipcChannels.remoteGitCommitRead).length;

    render(<App />);
    fireEvent.click((await findSidebarSession("alpha")));
    fireEvent.click((await screen.findByText("Add Git history")).closest("button")!);
    expect(await screen.findByText(/host unreachable/)).toBeTruthy();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });

    expect(commitReads()).toBe(1);
  });

  it("applies display settings from the sidebar account menu", async () => {
    const settingsStore = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => settingsStore.get(key) ?? null,
      setItem: (key: string, value: string) => settingsStore.set(key, value),
      clear: () => settingsStore.clear(),
    });
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === "autopilot:snapshot") return { projects: [], forges: [], loops: [], runs: [], openDecisions: [], openApprovals: [], settings: {}, backends: [] };
      if (channel === ipcChannels.terminalOpen) {
        const sessionId = (payload as { sessionId: string }).sessionId;
        return { connectionId: `connection-${sessionId}`, transport: "mosh" };
      }
      return undefined;
    });
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: { send: vi.fn(),
        invoke,
        onSnapshotChanged: () => () => undefined,
        onTerminalData: () => () => undefined,
        onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
        onTerminalError: () => () => undefined,
      },
    });

    render(<App />);
    expect(screen.queryByRole("button", { name: "EN" })).toBeNull();
    chooseAccountItem("设置");
    const settings = await screen.findByRole("dialog", { name: "设置" });
    fireEvent.click(within(within(settings).getByRole("navigation", { name: "设置页面" })).getByRole("button", { name: "外观" }));
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "窗口外观" })).getByRole("radio", { name: "浅色" }));
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(
      invoke.mock.calls.some(([channel, payload]) =>
        channel === ipcChannels.windowAppearanceSet &&
        (payload as { preference?: string }).preference === "light"),
    ).toBe(true);
    fireEvent.change(screen.getByRole("combobox", { name: "界面语言" }), { target: { value: "en" } });
    expect(
      invoke.mock.calls.some(([channel, payload]) =>
        channel === ipcChannels.languageSet && payload === "en"),
    ).toBe(true);
    // Terminal typography lives in Appearance.
    fireEvent.click(screen.getByRole("radio", { name: "Tokyo Night" }));
    fireEvent.change(screen.getByRole("combobox", { name: "字体家族" }), {
      target: { value: "JetBrains Mono" },
    });
    fireEvent.change(screen.getByRole("spinbutton", { name: "字体大小" }), {
      target: { value: "16" },
    });

    fireEvent.click(screen.getByRole("button", { name: /返回应用/ }));
    fireEvent.click(sidebarSession("alpha"));
    const terminal = (await screen.findByText("connection-session-a")).parentElement!;
    expect(terminal.getAttribute("data-color-scheme")).toBe("light");
    expect(terminal.getAttribute("data-terminal-font-size")).toBe("16");
    const prefs = JSON.parse(terminal.getAttribute("data-terminal-preferences")!);
    expect(prefs).toEqual(JSON.parse(JSON.stringify(loadDisplaySettings())));
    expect(prefs.terminalThemeDark).toBe("tokyo-night");
    expect(prefs.terminalFontFamily).toBe("JetBrains Mono");
  });

  it.each([
    { name: "tmux, Agent found", provider: "ccmux", pasteResult: "sent", bracketed: true, filled: "host" },
    { name: "tmux, no Agent", provider: "ccmux", pasteResult: "not_agent", bracketed: true, filled: "none" },
    { name: "plain shell session, bracketed paste on", provider: "shell", pasteResult: "", bracketed: true, filled: "terminal" },
    { name: "plain shell session, bracketed paste off", provider: "shell", pasteResult: "", bracketed: false, filled: "none" },
  ])("fills a Review prompt in only where it cannot run as commands ($name)", async ({ provider, pasteResult, bracketed, filled }) => {
    terminalMock.pasteCapability = bracketed;
    const sessionSnapshot = { ...snapshot, hosts: snapshot.hosts.map((entry) => ({ ...entry,
      sessions: entry.sessions.map((session) => session.id === "session-a" ? { ...session, provider: provider as "ccmux" | "shell" } : session) })) };
    const restored: HostWorkbenchState = {
      version: 1,
      hostId: "host-1",
      activeSessionId: "session-a",
      terminalPaneId: "secondary",
      layout: { kind: "vertical", ratio: 0.5 },
      toolSidebar: { mode: "review", side: "right", width: 300 },
      panes: [
        {
          id: "primary",
          entries: [{ kind: "item", id: "git-diff:/srv/project:123:src/App.tsx" }],
          activeEntryId: "git-diff:/srv/project:123:src/App.tsx",
        },
        {
          id: "secondary",
          entries: [{ kind: "item", id: "terminal:host-1" }],
          activeEntryId: "terminal:host-1",
        },
      ],
      items: [
        {
          id: "git-diff:/srv/project:123:src/App.tsx",
          kind: "git-diff",
          title: "App.tsx · 123",
          path: "src/App.tsx",
          repositoryPath: "/srv/project",
          revision: "123",
          readOnly: true,
        },
        {
          id: "terminal:host-1",
          kind: "terminal",
          title: "alpha",
          sessionId: "session-a",
        },
      ],
      tabStacks: [],
      reviewComments: [{
        id: "review-1",
        repositoryPath: "/srv/project",
        path: "src/App.tsx",
        revision: "123",
        side: "after",
        line: 10,
        body: "保留兼容逻辑",
        status: "draft",
        createdAt: "2026-09-15T00:00:00.000Z",
      }],
    };
    const send = vi.fn();
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return sessionSnapshot;
      if (channel === ipcChannels.workbenchGet) return restored;
      if (channel === ipcChannels.workbenchSave) return (payload as { state: HostWorkbenchState }).state;
      if (channel === ipcChannels.terminalOpen) {
        return { connectionId: "connection-session-a", transport: "mosh" };
      }
      if (channel === ipcChannels.agentPaste) return pasteResult;
      if (channel === ipcChannels.remoteGitDiffRead) {
        return {
          repositoryPath: "/srv/project",
          path: "src/App.tsx",
          revision: "123",
          content: "@@ -10 +10 @@\n-old value\n+new value\n",
          truncated: false,
          limitBytes: 1024,
        };
      }
      return undefined;
    });
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke,
        send,
        onSnapshotChanged: () => () => undefined,
        onTerminalData: () => () => undefined,
        onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
        onTerminalError: () => () => undefined,
      },
    });

    render(<App />);
    fireEvent.click((await findSidebarSession("alpha")));
    const expectedPrompt = buildReviewPrompt(restored.reviewComments!, "zh-CN");
    const sendReview = await screen.findByRole("button", { name: "填入 Session 输入框" });
    await waitFor(() => expect(screen.getByTestId("terminal-connection").textContent).toBe("connection-session-a"));
    fireEvent.click(sendReview);

    const terminalWrites = () => send.mock.calls.filter(([channel]) => channel === ipcChannels.terminalWrite);
    if (provider !== "shell") {
      // Through tmux the text goes only by the host's checked paste, never straight into the terminal.
      await waitFor(() => expect(invoke).toHaveBeenCalledWith(
        ipcChannels.agentPaste,
        expect.objectContaining({ hostId: snapshot.hosts[0].host.id, sessionId: "session-a", text: expectedPrompt }),
      ));
    } else {
      expect(invoke.mock.calls.some(([channel]) => channel === ipcChannels.agentPaste)).toBe(false);
    }
    if (filled === "terminal") {
      await waitFor(() => expect(terminalWrites()).toHaveLength(1));
      const data = (terminalWrites()[0][1] as { data: string }).data;
      expect(data.startsWith("\x1b[200~") && data.endsWith("\x1b[201~")).toBe(true);
      expect(data).toBe(bracketedPaste(expectedPrompt));
      return;
    }
    expect(terminalWrites()).toHaveLength(0);
    if (filled === "none") {
      expect((await screen.findByRole("alert")).textContent).toContain("没有检测到运行中的 Claude Code 或 Codex");
    }
  });

  it("pastes a popout's GitLab log into its source A while the owner shows B and keeps manual pastes on B", async () => {
    const listeners = new Set<(event: SurfaceWorkbenchEvent) => void>();
    const invoke = vi.fn(async (channel: string, payload?: { sessionId?: string }) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === ipcChannels.terminalOpen) return { connectionId: `connection-${payload?.sessionId}` };
      if (channel === ipcChannels.agentPaste) return "sent";
      if (channel === surfaceChannels.codePopoutState) return { open: false };
    });
    Object.defineProperty(window, "moshi", { configurable: true, value: {
      invoke, send: vi.fn(), onSnapshotChanged: () => () => {}, onTerminalData: () => () => {},
      onTerminalExit: () => () => {}, onTerminalShellEvent: () => () => {}, onTerminalError: () => () => {},
      onSurfaceWorkbench: (listener: (event: SurfaceWorkbenchEvent) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    } });
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    await screen.findByText("connection-session-a");
    fireEvent.click(sidebarSession("beta"));
    await screen.findByText("connection-session-b");
    const emit = (event: SurfaceWorkbenchEvent) => act(async () => { for (const listener of listeners) listener(event); });
    const original = { sessionId: "session-a", hostId: "host-1", sourceDirectory: "/srv/alpha", repositoryPath: "/srv/alpha" };
    await emit({ type: "send-to-agent", prompt: "log from A", requestId: "log", gitLabLogTarget: original });
    await emit({ type: "send-to-agent", prompt: "manual", requestId: "manual" });
    await emit({ type: "send-to-agent", prompt: "changed repo", requestId: "stale", gitLabLogTarget: { ...original, repositoryPath: "/srv/beta" } });
    await emit({ type: "send-to-agent", prompt: "changed host", requestId: "host", gitLabLogTarget: { ...original, hostId: "other" } });
    expect(invoke.mock.calls.filter(([channel]) => channel === ipcChannels.agentPaste)).toEqual([
      [ipcChannels.agentPaste, { hostId: "host-1", sessionId: "session-a", text: "log from A" }],
      [ipcChannels.agentPaste, { hostId: "host-1", sessionId: "session-b", text: "manual" }],
    ]);
    for (const requestId of ["stale", "host"]) {
      expect(invoke).toHaveBeenCalledWith(surfaceChannels.codeSendToAgentAck, expect.objectContaining({ requestId, ok: false }));
    }
  });

  it("strips terminal controls from a bracketed paste without flattening it", () => {
    expect(bracketedPaste("first\nunsafe\x1b[201~\nlast\x07")).toBe("\x1b[200~first\nunsafe[201~\nlast\x1b[201~");
  });

  it.each(["saved", "failed after close", "failed before close", "failed ready check"] as const)("checks old terminal connections when a host edit is %s", async (outcome) => {
    let saved = false;
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === ipcChannels.terminalOpen) return {
        connectionId: `${saved ? "reopened" : "connection"}-${(payload as { sessionId: string }).sessionId}`, transport: "mosh",
      };
      if (channel === ipcChannels.hostSave) {
        saved = true;
        if (outcome !== "saved") throw new Error(outcome);
        return snapshot;
      }
      if (channel === ipcChannels.terminalReady && saved) {
        const { connectionId } = payload as { connectionId: string };
        if (outcome === "failed ready check") throw new Error("Temporary IPC failure");
        if (outcome === "failed after close" && connectionId.startsWith("connection-")) {
          throw new Error(`Unknown terminal connection: ${connectionId}`);
        }
      }
      return undefined;
    });
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: { send: vi.fn(), invoke, onSnapshotChanged: () => () => undefined, onTerminalData: () => () => undefined,
        onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined, onTerminalError: () => () => undefined },
    });
    render(<App />);
    fireEvent.click((await findSidebarSession("alpha")));
    expect(await screen.findByText("connection-session-a")).toBeTruthy();
    fireEvent.click(sidebarSession("beta"));
    expect(await screen.findByText("connection-session-b")).toBeTruthy();
    await openHostEditor();
    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.hostSave, expect.anything()));
    if (outcome === "failed before close" || outcome === "failed ready check") {
      await screen.findByRole("button", { name: "保存修改" });
      for (const sessionId of ["session-a", "session-b"]) {
        const readyCalls = invoke.mock.calls.filter(([channel, payload]) => channel === ipcChannels.terminalReady
          && (payload as { connectionId: string }).connectionId === `connection-${sessionId}`);
        expect(readyCalls).toHaveLength(2);
      }
      expect(screen.getAllByTestId("terminal-connection").map((node) => node.textContent))
        .toEqual(["connection-session-a", "connection-session-b"]);
      expect(invoke).not.toHaveBeenCalledWith(ipcChannels.terminalClose, expect.anything());
      return;
    }
    await waitFor(() => expect(screen.getAllByTestId("terminal-connection").map((node) => node.textContent))
      .toEqual(["opening", "opening"]));
    for (const sessionId of ["session-a", "session-b"]) {
      expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalClose, { connectionId: `connection-${sessionId}` });
    }
    const pane = screen.getAllByTestId("terminal-connection")[0].parentElement!;
    fireEvent.click(within(pane).getByRole("button", { name: "test-ready", hidden: true }));
    expect(await screen.findByText("reopened-session-a")).toBeTruthy();
  });

  it.each([false, true])("keeps a reopened host editor independent of a canceled pending save (%s)", async (failSave) => {
    let finishSave: ((value: AppSnapshot) => void) | undefined;
    let rejectSave: ((reason: Error) => void) | undefined;
    const invoke = vi.fn((channel: string) => {
      if (channel === ipcChannels.snapshotGet) return Promise.resolve(snapshot);
      if (channel === ipcChannels.hostSave) return new Promise<AppSnapshot>((resolve, reject) => {
        finishSave = resolve;
        rejectSave = reject;
      });
      return Promise.resolve(undefined);
    });
    Object.defineProperty(window, "moshi", { configurable: true, value: { send: vi.fn(),
      invoke, onSnapshotChanged: () => () => undefined, onTerminalData: () => () => undefined,
      onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined, onTerminalError: () => () => undefined,
    } });
    render(<App />);
    await screen.findByRole("tablist", { name: "模式切换" });
    const openEditor = openHostDialog;
    await openEditor();
    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));
    await waitFor(() => expect(finishSave).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await openEditor();
    expect(screen.getByRole("button", { name: /保存修改|正在连接/ }).textContent).toBe("保存修改");
    await act(async () => {
      if (failSave) rejectSave?.(new Error("first host save failed"));
      else finishSave?.(snapshot);
    });
    expect(screen.getByRole("dialog", { name: "修改开发主机" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "保存修改" })).toBeTruthy();
  });

  it("does not restore a terminal opened before a host edit after that edit closes it", async () => {
    let resolveOpen: ((value: { connectionId: string; transport: string }) => void) | undefined;
    const invoke = vi.fn((channel: string) => {
      if (channel === ipcChannels.snapshotGet || channel === ipcChannels.hostSave) return Promise.resolve(snapshot);
      if (channel === ipcChannels.terminalOpen) return new Promise((resolve) => { resolveOpen = resolve; });
      return Promise.resolve(undefined);
    });
    Object.defineProperty(window, "moshi", { configurable: true, value: { send: vi.fn(),
      invoke, onSnapshotChanged: () => () => undefined, onTerminalData: () => () => undefined,
      onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined, onTerminalError: () => () => undefined,
    } });
    render(<App />);
    fireEvent.click((await findSidebarSession("alpha")));
    await waitFor(() => expect(resolveOpen).toBeDefined());
    await openHostEditor();
    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.hostSave, expect.anything()));
    await act(async () => { resolveOpen?.({ connectionId: "closed-by-host-edit", transport: "mosh" }); });
    expect(screen.getByTestId("terminal-connection").textContent).toBe("opening");
    expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalClose, { connectionId: "closed-by-host-edit" });
  });

  it("keeps each opened session mounted and reuses its existing connection", async () => {
    const send = vi.fn();
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === ipcChannels.terminalOpen) {
        const sessionId = (payload as { sessionId: string }).sessionId;
        return { connectionId: `connection-${sessionId}`, transport: "mosh" };
      }
      return undefined;
    });
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke,
        send,
        onSnapshotChanged: () => () => undefined,
        onTerminalData: () => () => undefined,
        onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
        onTerminalError: () => () => undefined,
      },
    });

    render(<App />);
    const layout = document.querySelector<HTMLElement>(".hub-layout")!;
    fireEvent.keyDown(screen.getByRole("separator", { name: "调整侧栏宽度" }), {
      key: "ArrowRight",
    });
    expect(layout.style.getPropertyValue("--sidebar-width")).toBe("304px");

    const alpha = (await findSidebarSession("alpha"));
    fireEvent.click(alpha);
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([channel]) => channel === ipcChannels.terminalOpen),
      ).toHaveLength(1),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "test-input-connection-session-a" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "test-resize-connection-session-a" }),
    );
    expect(send).toHaveBeenCalledWith(ipcChannels.terminalWrite, {
      connectionId: "connection-session-a",
      data: "x",
    });
    expect(send).toHaveBeenCalledWith(ipcChannels.terminalResize, {
      connectionId: "connection-session-a",
      columns: 120,
      rows: 40,
    });

    fireEvent.click(sidebarSession("beta"));
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([channel]) => channel === ipcChannels.terminalOpen),
      ).toHaveLength(2),
    );
    expect(screen.getAllByTestId("terminal-connection")).toHaveLength(2);
    await waitFor(() => expect(invoke.mock.calls.filter(([channel]) => channel === ipcChannels.terminalReady)
      .map(([, payload]) => (payload as { connectionId: string }).connectionId))
      .toEqual(["connection-session-a", "connection-session-b"]));

    fireEvent.click(sidebarSession("alpha"));
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([channel]) => channel === ipcChannels.terminalOpen),
      ).toHaveLength(2),
    );
    expect(
      invoke.mock.calls.filter(([channel]) => channel === ipcChannels.terminalClose),
    ).toHaveLength(0);
  });

  it("marks a terminal's X10 mouse report as bytes when it sends it", async () => {
    const send = vi.fn();
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === ipcChannels.terminalOpen) return { connectionId: `connection-${(payload as { sessionId: string }).sessionId}` };
      return undefined;
    });
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke,
        send,
        onSnapshotChanged: () => () => undefined,
        onTerminalData: () => () => undefined,
        onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
        onTerminalError: () => () => undefined,
      },
    });

    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    fireEvent.click(await screen.findByRole("button", { name: "test-binary-input-connection-session-a" }));
    expect(send).toHaveBeenCalledWith(ipcChannels.terminalWrite, {
      connectionId: "connection-session-a",
      data: "\x1b[M`\x99#",
      binary: true,
    });
  });

  it.each([true, false])("opens the session started from the sidebar (startup auto-connect: %s)", async (autoConnect) => {
    const before = autoConnect ? snapshot : disconnectedSnapshot;
    const created = { id: "manual:new", provider: "tmux" as const, hostId: "host-1", remoteSessionId: "moshi-claude", tmuxPane: "moshi-claude", displayName: "moshi-claude", runtimeState: "ready" as const };
    const after: AppSnapshot = { ...before, hosts: [{ ...before.hosts[0], sessions: [...before.hosts[0].sessions, created] }] };
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return before;
      if (channel === ipcChannels.tmuxList) return [];
      if (channel === ipcChannels.sessionStart) return { ...after, startedSessionId: "manual:new", launch: "sent" };
      if (channel === ipcChannels.terminalOpen) return { connectionId: `connection-${(payload as { sessionId: string }).sessionId}`, transport: "ssh" };
      return undefined;
    });
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke,
        send: vi.fn(),
        onSnapshotChanged: () => () => undefined,
        onTerminalData: () => () => undefined,
        onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
        onTerminalError: () => () => undefined,
      },
    });

    render(<App />);
    // Esc dismisses an explicit task back to the home composer.
    fireEvent.click(await sidebar().findByRole("button", { name: "新建任务" }));
    await screen.findByRole("button", { name: "关闭（Esc）" });
    fireEvent.keyDown(window, { key: "Escape" });
    await expectHomeComposer();
    fireEvent.click(sidebar().getByRole("button", { name: "新建任务" }));
    await selectComposerServer();

    fireEvent.change(screen.getByRole("textbox", { name: /第一条消息/ }), { target: { value: "看看这个主机" } });
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.sessionStart, {
      hostId: "host-1", directory: "/srv/alpha", agent: "claude", checkout: "current", permission: "default", prompt: "看看这个主机",
    }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "新建会话" })).toBeNull());
    expect(await screen.findByText("connection-manual:new")).toBeTruthy();
  });

  it("slides the sessions sidebar away and restores its previous width", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      return undefined;
    });
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke,
        send: vi.fn(),
        onSnapshotChanged: () => () => undefined,
        onTerminalData: () => () => undefined,
        onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
        onTerminalError: () => () => undefined,
      },
    });

    render(<App />);
    const layout = document.querySelector<HTMLElement>(".hub-layout")!;
    const sidebarShell = document.querySelector<HTMLElement>(".hub-sidebar-shell")!;
    const resizer = screen.getByRole("separator", { name: "调整侧栏宽度" });

    fireEvent.keyDown(resizer, { key: "ArrowRight" });
    expect(layout.style.getPropertyValue("--sidebar-width")).toBe("304px");
    expect(window.localStorage.getItem("moshi-hub.sidebar-panel-width")).toBe("304");

    expect(layout.dataset.sidebarMotion).toBeUndefined();
    fireEvent.click(sidebar().getByRole("button", { name: "隐藏侧栏" }));
    expect(layout.classList.contains("hub-layout--sidebar-hidden")).toBe(true);
    // The sidebar slides over the content; the content column changes width once.
    expect(layout.dataset.sidebarMotion).toBe("hiding");
    expect(sidebarShell.getAttribute("aria-hidden")).toBe("true");
    expect(sidebarShell.hasAttribute("inert")).toBe(true);
    expect(resizer.getAttribute("tabindex")).toBe("-1");
    await waitFor(() => expect(layout.dataset.sidebarMotion).toBeUndefined());

    fireEvent.click(screen.getByRole("button", { name: "显示侧栏" }));
    expect(layout.classList.contains("hub-layout--sidebar-hidden")).toBe(false);
    expect(layout.dataset.sidebarMotion).toBe("showing");
    await waitFor(() => expect(layout.dataset.sidebarMotion).toBeUndefined());
    expect(sidebarShell.getAttribute("aria-hidden")).toBe("false");
    expect(sidebarShell.hasAttribute("inert")).toBe(false);
    expect(layout.style.getPropertyValue("--sidebar-width")).toBe("304px");
  });

  it("returns from a linked task terminal to the board and forward to the same connection", async () => {
    const linkedSnapshot: AppSnapshot = {
      ...snapshot,
      tasks: [{
        id: "task-1",
        title: "后台刷新 Isomorphic 元数据",
        description: "验证导航历史",
        stage: "develop",
        priority: "medium",
        checklist: [],
        sessionId: "session-a",
        createdAt: "2026-09-10T00:00:00.000Z",
        updatedAt: "2026-09-10T00:00:00.000Z",
      }],
    };
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return linkedSnapshot;
      if (channel === ipcChannels.sidebarProjectsGet) {
        return { directories: [], expanded: [], workspaceBoardKeys: ["host-1\u0000/srv/alpha\u0000worktree"] };
      }
      if (channel === ipcChannels.terminalOpen) {
        const sessionId = (payload as { sessionId: string }).sessionId;
        return { connectionId: `connection-${sessionId}`, transport: "mosh" };
      }
      return undefined;
    });
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: { send: vi.fn(),
        invoke,
        onSnapshotChanged: () => () => undefined,
        onTerminalData: () => () => undefined,
        onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
        onTerminalError: () => () => undefined,
      },
    });

    render(<App />);
    // The board stays unmounted until opened from the Work sidebar.
    expect(document.querySelector(".board-sheet")).toBeNull();
    fireEvent.click(await sidebar().findByRole("button", { name: "工作区看板" }));
    const boardRegion = await screen.findByRole("region", { name: "工作区看板" });
    fireEvent.click(within(boardRegion).getAllByRole("button", { name: /alpha/ })[0]);
    await screen.findByText("connection-session-a");
    expect(document.querySelector(".board-sheet")).toBeNull();

    // Reopening and closing the Workspace Board preserves the open terminal without reopening it.
    fireEvent.click(sidebar().getByRole("button", { name: "工作区看板" }));
    expect(sidebar().getByRole("button", { name: "工作区看板", current: "page" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "收起工作区看板" }));
    await waitFor(() => expect(document.querySelector(".board-sheet")).toBeNull());
    fireEvent.click(sidebar().getByRole("button", { name: "工作区看板" }));
    expect(screen.getByRole("region", { name: "工作区看板" })).toBeTruthy();

    fireEvent(window, new PopStateEvent("popstate", {
      state: { __moshiHubWorkspace: { mode: "terminal", sessionId: "session-a" } },
    }));
    expect(sidebar().getByRole("button", { name: "工作区看板", current: false })).toBeTruthy();
    await waitFor(() => expect(document.querySelector(".board-sheet")).toBeNull());
    expect(screen.getByText("connection-session-a")).toBeTruthy();
    expect(
      invoke.mock.calls.filter(([channel]) => channel === ipcChannels.terminalOpen),
    ).toHaveLength(1);
  });

  it("opens the clicked session from the Workspace Board and updates active sidebar selection", async () => {
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === ipcChannels.sidebarProjectsGet) {
        return { directories: [], expanded: [], workspaceBoardKeys: ["host-1\u0000/srv/alpha\u0000worktree"] };
      }
      if (channel === ipcChannels.terminalOpen) {
        const sessionId = (payload as { sessionId: string }).sessionId;
        return { connectionId: `connection-${sessionId}`, transport: "mosh" };
      }
      return undefined;
    });
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: { send: vi.fn(),
        invoke,
        onSnapshotChanged: () => () => undefined,
        onTerminalData: () => () => undefined,
        onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
        onTerminalError: () => () => undefined,
      },
    });

    render(<App />);
    fireEvent.click(await sidebar().findByRole("button", { name: "工作区看板" }));
    const boardRegion = await screen.findByRole("region", { name: "工作区看板" });
    fireEvent.click(within(boardRegion).getAllByRole("button", { name: /alpha/ })[0]);
    await screen.findByText("connection-session-a");
    expect(sidebarSession("alpha").classList.contains("flat-project-row--active")).toBe(true);

    const nextSession = sidebarSession("beta");
    fireEvent.click(nextSession);
    await screen.findByText("connection-session-b");

    expect(sidebarSession("alpha").classList.contains("flat-project-row--active")).toBe(false);
    expect(sidebarSession("beta").classList.contains("flat-project-row--active")).toBe(true);
  });

  it("moves backward and forward between already-open terminal sessions", async () => {
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === ipcChannels.terminalOpen) {
        const sessionId = (payload as { sessionId: string }).sessionId;
        return { connectionId: `connection-${sessionId}`, transport: "mosh" };
      }
      return undefined;
    });
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: { send: vi.fn(),
        invoke,
        onSnapshotChanged: () => () => undefined,
        onTerminalData: () => () => undefined,
        onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
        onTerminalError: () => () => undefined,
      },
    });

    render(<App />);
    fireEvent.click((await findSidebarSession("alpha")));
    await screen.findByText("connection-session-a");
    fireEvent.click(sidebarSession("beta"));
    await screen.findByText("connection-session-b");

    fireEvent(window, new PopStateEvent("popstate", {
      state: { __moshiHubWorkspace: { mode: "terminal", sessionId: "session-a" } },
    }));
    expect(
      screen.getByText("connection-session-a").closest(".terminal-workspace")?.className,
    ).toContain("terminal-workspace--active");

    fireEvent(window, new PopStateEvent("popstate", {
      state: { __moshiHubWorkspace: { mode: "terminal", sessionId: "session-b" } },
    }));
    expect(
      screen.getByText("connection-session-b").closest(".terminal-workspace")?.className,
    ).toContain("terminal-workspace--active");
    expect(
      invoke.mock.calls.filter(([channel]) => channel === ipcChannels.terminalOpen),
    ).toHaveLength(2);
  });

  it("maps mouse navigation buttons and macOS shortcuts to browser history", () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      return undefined;
    });
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: { send: vi.fn(),
        invoke,
        onSnapshotChanged: () => () => undefined,
        onTerminalData: () => () => undefined,
        onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
        onTerminalError: () => () => undefined,
      },
    });
    const back = vi.spyOn(window.history, "back").mockImplementation(() => undefined);
    const forward = vi.spyOn(window.history, "forward").mockImplementation(() => undefined);
    render(<App />);

    fireEvent(window, new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 3 }));
    fireEvent(window, new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 4 }));
    fireEvent.keyDown(window, { key: "[", metaKey: true });
    fireEvent.keyDown(window, { key: "]", metaKey: true });

    expect(back).toHaveBeenCalledTimes(2);
    expect(forward).toHaveBeenCalledTimes(2);
  });
});

describe("App history across Bots and terminals", () => {
  const stamp = "2026-10-31T00:00:00.000Z";
  const bot = { id: "bot-1", name: "助手", avatar: "🧭", avatarKind: "emoji", responsibility: "", environment: "", createdAt: stamp, updatedAt: stamp };
  const conversation = (id: string, name: string, updatedAt: string) => ({
    id, kind: "group", name, memberIds: ["bot-1"], leadLevel: "ask", reasoningEffort: "medium", brainProvider: "claude",
    approvalLevel: "ask", linkedTargets: [], createdAt: stamp, updatedAt, messageCount: 0,
  });
  const botSnapshot = {
    bots: [bot],
    conversations: [conversation("conv-a", "甲组", "2026-10-31T02:00:00.000Z"), conversation("conv-b", "乙组", "2026-10-31T01:00:00.000Z")],
  };
  const workspaceStates = (spy: { mock: { calls: unknown[][] } }): unknown[] => spy.mock.calls
    .map(([state]) => (state as Record<string, unknown> | null)?.__moshiHubWorkspace);
  const activeConversation = (): string | undefined => document.querySelector(".bot-conversation.active")?.textContent ?? undefined;

  it("keeps a snapshot error visible when starting in Bot mode", async () => {
    const stored = new Map([["moshi-hub.experience-mode", "bot"]]);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
      clear: () => stored.clear(),
    });
    const invoke = vi.fn(async (channel: string) => {
      if (channel === ipcChannels.snapshotGet) throw new Error("Snapshot unavailable");
      if (channel === "bot:snapshot") return botSnapshot;
      if (channel === "bot:messages" || channel === "bot:threads") return [];
      return undefined;
    });
    Object.defineProperty(window, "moshi", { configurable: true, value: {
      invoke, send: vi.fn(), onSnapshotChanged: () => () => undefined,
      onTerminalData: () => () => undefined, onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
      onTerminalError: () => () => undefined, onBotChanged: () => () => undefined,
    } });
    render(<App />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Snapshot unavailable");
    expect(alert.closest(".workspace[hidden]")).toBeNull();
    expect(document.querySelector(".workspace[hidden]")).not.toBeNull();
  });

  it("goes back from one Bot conversation to the one before, and on to the terminal opened before them", async () => {
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === ipcChannels.terminalOpen) return { connectionId: `connection-${(payload as { sessionId: string }).sessionId}`, transport: "mosh" };
      if (channel === "bot:snapshot") return botSnapshot;
      if (channel === "bot:messages" || channel === "bot:threads") return [];
      return undefined;
    });
    Object.defineProperty(window, "moshi", { configurable: true, value: {
      invoke, send: vi.fn(), onSnapshotChanged: () => () => undefined,
      onTerminalData: () => () => undefined, onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined, onTerminalError: () => () => undefined,
      onBotChanged: () => () => undefined,
    } });
    const pushState = vi.spyOn(window.history, "pushState");
    render(<App />);
    fireEvent.click((await findSidebarSession("alpha")));
    await screen.findByText("connection-session-a");

    fireEvent.click(sidebar().getByRole("button", { name: "Bot" }));
    fireEvent.click((await sidebar().findByText("乙组")).closest("button")!);
    await waitFor(() => expect(activeConversation()).toContain("乙组"));
    fireEvent.click(screen.getByText("甲组").closest("button")!);
    await waitFor(() => expect(activeConversation()).toContain("甲组"));
    await waitFor(() => expect(workspaceStates(pushState)).toEqual([
      { mode: "terminal", sessionId: "session-a" },
      { mode: "terminal", sessionId: "session-a", bot: { conversationId: "conv-a" } },
      { mode: "terminal", sessionId: "session-a", bot: { conversationId: "conv-b" } },
      { mode: "terminal", sessionId: "session-a", bot: { conversationId: "conv-a" } },
    ]));

    // Back: the conversation before; nothing new is recorded on the way.
    fireEvent(window, new PopStateEvent("popstate", { state: { __moshiHubWorkspace: { mode: "terminal", sessionId: "session-a", bot: { conversationId: "conv-b" } } } }));
    await waitFor(() => expect(activeConversation()).toContain("乙组"));
    // Entering Bot initially opened the first conversation before we selected the second.
    fireEvent(window, new PopStateEvent("popstate", { state: { __moshiHubWorkspace: workspaceStates(pushState)[1] } }));
    await waitFor(() => expect(activeConversation()).toContain("甲组"));
    // Back again: the terminal, out of Bot mode.
    fireEvent(window, new PopStateEvent("popstate", { state: { __moshiHubWorkspace: { mode: "terminal", sessionId: "session-a" } } }));
    await waitFor(() => expect(document.querySelector(".workspace")?.hasAttribute("hidden")).toBe(false));
    expect(document.querySelector(".bot-workspace")?.hasAttribute("hidden")).toBe(true);
    // Forward: the Bot conversation again.
    fireEvent(window, new PopStateEvent("popstate", { state: { __moshiHubWorkspace: { mode: "terminal", sessionId: "session-a", bot: { conversationId: "conv-b" } } } }));
    await waitFor(() => expect(document.querySelector(".bot-workspace")?.hasAttribute("hidden")).toBe(false));
    expect(activeConversation()).toContain("乙组");
    expect(workspaceStates(pushState)).toHaveLength(4);
  });

  function stubBotHistory(): void {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === "bot:snapshot") return botSnapshot;
      if (channel === "bot:messages" || channel === "bot:threads") return [];
      return undefined;
    });
    Object.defineProperty(window, "moshi", { configurable: true, value: {
      invoke, send: vi.fn(), onSnapshotChanged: () => () => undefined,
      onTerminalData: () => () => undefined, onTerminalExit: () => () => undefined,
      onTerminalShellEvent: () => () => undefined, onTerminalError: () => () => undefined,
      onBotChanged: () => () => undefined,
    } });
  }

  it("keeps a swipe on a Bot conversation local to the row without navigating forward", async () => {
    const forward = vi.spyOn(window.history, "forward").mockImplementation(() => undefined);
    stubBotHistory();
    render(<App />);
    fireEvent.click(sidebar().getByRole("button", { name: "Bot" }));
    const conversation = await sidebar().findByText("乙组");
    const row = conversation.closest<HTMLElement>("[data-swipe-id]")!;
    for (let step = 0; step < 16; step += 1) fireEvent.wheel(conversation, { deltaX: 12, deltaY: 0 });
    await waitFor(() => expect(row.classList.contains("bot-conversation-shell--revealed")).toBe(true));
    expect(within(row).getByRole("button", { name: "删除" })).toBeTruthy();
    expect(forward).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(row.classList.contains("bot-conversation-shell--revealed")).toBe(false);
  });

  it("goes from a Bot conversation to the task board with ⇧⌘B and back again", async () => {
    stubBotHistory();
    const pushState = vi.spyOn(window.history, "pushState");
    render(<App />);
    fireEvent.click(sidebar().getByRole("button", { name: "Bot" }));
    fireEvent.click((await sidebar().findByText("乙组")).closest("button")!);
    await waitFor(() => expect(document.querySelector(".workspace")?.hasAttribute("hidden")).toBe(true));

    toggleBoard();
    await waitFor(() => expect(document.querySelector(".workspace")?.hasAttribute("hidden")).toBe(false));
    expect(sidebar().getByRole("button", { name: "工作区看板", current: "page" })).toBeTruthy();
    expect(document.querySelector(".board-sheet")).not.toBeNull();
    expect(workspaceStates(pushState).at(-1)).toEqual({ mode: "board" });
    fireEvent(window, new PopStateEvent("popstate", { state: { __moshiHubWorkspace: { mode: "board", bot: { conversationId: "conv-b" } } } }));
    await waitFor(() => expect(activeConversation()).toContain("乙组"));
  });

  it("restores the selected Bot conversation after board, search, Autopilot and plugin navigation", async () => {
    window.localStorage.setItem("moshi-hub.bot-active-conversation", "conv-a");
    const invoke = vi.fn(async (channel: string) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === "bot:snapshot") return botSnapshot;
      if (channel === "bot:messages" || channel === "bot:threads" || channel === "session-search:sources") return [];
      if (channel === "autopilot:snapshot") return { projects: [], forges: [], loops: [], runs: [], openDecisions: [], openApprovals: [], settings: {}, backends: [] };
      if (channel === "plugins:list") return [{
        key: "acme.notes", id: "notes", name: "笔记", enabled: true, workerState: "running", badge: 3,
        panels: [{ id: "main", title: "笔记" }], commands: [], settings: [], settingValues: {}, capabilities: [], remotePaths: [], schedules: [], mcpTools: [],
      }];
      if (channel === "plugins:panel-open") return { token: "notes-panel", partition: "notes", url: "https://notes.test/" };
      return undefined;
    });
    Object.defineProperty(window, "moshi", { configurable: true, value: {
      invoke, send: vi.fn(), onSnapshotChanged: () => () => undefined,
      onTerminalData: () => () => undefined, onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
      onTerminalError: () => () => undefined, onBotChanged: () => () => undefined,
    } });
    render(<App />);
    fireEvent.click(sidebar().getByRole("button", { name: "Bot" }));
    fireEvent.click((await sidebar().findByText("乙组")).closest("button")!);
    await waitFor(() => expect(activeConversation()).toContain("乙组"));
    const botControl = screen.getByRole("button", { name: "更多对话操作" });
    const botWorkspace = botControl.closest(".bot-workspace")!;

    for (const destination of ["board", "search", "Autopilot", "notes"]) {
      botControl.focus();
      if (destination === "board") toggleBoard();
      if (destination === "search") openSearchPage();
      if (destination === "Autopilot") fireEvent.click(sidebar().getByRole("button", { name: "Autopilot" }));
      if (destination === "notes") {
        switchMode("Chat");
        fireEvent.click(sidebar().getByRole("button", { name: "插件与知识库" }));
        await screen.findByRole("region", { name: "笔记" });
      }
      expect(botWorkspace.hasAttribute("hidden")).toBe(true);
      if (destination === "notes") switchMode("Work");
      else {
        if (destination === "Autopilot") fireEvent.click(sidebar().getByRole("button", { name: /返回工作区/ }));
        fireEvent.click(sidebar().getByRole("button", { name: "Bot" }));
      }
      expect(botWorkspace.hasAttribute("hidden")).toBe(false);
      expect(activeConversation()).toContain("乙组");
      expect(screen.getByRole("button", { name: "更多对话操作" })).toBe(botControl);
    }
    fireEvent.click(collapseSidebarFromHeader(".bot-chat__header"));
    expect(activeConversation()).toContain("乙组");
  });

  it("goes back from a task thread to its conversation's own chat, keeping that entry", async () => {
    const thread = { id: "thread-1", taskId: "t1", title: "修复X", status: "working", unread: false, updatedAt: stamp };
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === "bot:snapshot") return botSnapshot;
      if (channel === "bot:threads") return (payload as { conversationId?: string } | undefined)?.conversationId === "conv-b" ? [thread] : [];
      if (channel === "bot:thread-parent") return "conv-b";
      if (channel === "bot:messages") return [];
      return undefined;
    });
    Object.defineProperty(window, "moshi", { configurable: true, value: {
      invoke, send: vi.fn(), onSnapshotChanged: () => () => undefined,
      onTerminalData: () => () => undefined, onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined, onTerminalError: () => () => undefined,
      onBotChanged: () => () => undefined,
    } });
    render(<App />);
    fireEvent.click(sidebar().getByRole("button", { name: "Bot" }));
    fireEvent.click((await sidebar().findByText("乙组")).closest("button")!);
    await waitFor(() => expect(activeConversation()).toContain("乙组"));
    fireEvent(window, new PopStateEvent("popstate", { state: { __moshiHubWorkspace: { mode: "board", bot: { conversationId: "thread-1" } } } }));
    await waitFor(() => expect(document.querySelector(".bot-thread-focus")).toBeTruthy());
    const replaceState = vi.spyOn(window.history, "replaceState");

    fireEvent(window, new PopStateEvent("popstate", { state: { __moshiHubWorkspace: { mode: "board", bot: { conversationId: "conv-b" } } } }));
    await waitFor(() => expect(document.querySelector(".bot-thread-focus")).toBeNull());
    expect(activeConversation()).toContain("乙组");
    // The entry for the conversation's own chat is not rewritten into the thread.
    await new Promise((resolve) => setTimeout(resolve, 1_700));
    expect(workspaceStates(replaceState)).not.toContainEqual(expect.objectContaining({ bot: { conversationId: "thread-1" } }));
  }, 10_000);

  it("replaces an entry whose conversation was deleted instead of recording the one shown in its place", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const invoke = vi.fn(async (channel: string) => {
        if (channel === ipcChannels.snapshotGet) return snapshot;
        if (channel === "bot:snapshot") return botSnapshot;
        if (channel === "bot:messages" || channel === "bot:threads") return [];
        return undefined;
      });
      Object.defineProperty(window, "moshi", { configurable: true, value: {
        invoke, send: vi.fn(), onSnapshotChanged: () => () => undefined,
        onTerminalData: () => () => undefined, onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined, onTerminalError: () => () => undefined,
        onBotChanged: () => () => undefined,
      } });
      render(<App />);
      fireEvent.click(sidebar().getByRole("button", { name: "Bot" }));
      fireEvent.click((await sidebar().findByText("乙组")).closest("button")!);
      await waitFor(() => expect(activeConversation()).toContain("乙组"));
      const pushState = vi.spyOn(window.history, "pushState");
      const replaceState = vi.spyOn(window.history, "replaceState");
      fireEvent(window, new PopStateEvent("popstate", { state: { __moshiHubWorkspace: { mode: "board", bot: { conversationId: "conv-gone" } } } }));
      await act(async () => { vi.advanceTimersByTime(1_600); });
      await waitFor(() => expect(workspaceStates(replaceState).at(-1)).toMatchObject({ bot: { conversationId: expect.stringMatching(/^conv-[ab]$/) } }));
      expect(pushState).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("App daily chat workflow", () => {
  const stamp = "2026-12-01T00:00:00Z";
  const model: DailyChatModelOption = {
    id: "codex-account", label: "GPT", model: "gpt", driver: "codex", provider: "codex", status: "ready",
    providerLabel: "Codex", providerLabelEn: "Codex", isDefault: true,
    binding: { kind: "cli", provider: "codex", model: "gpt", accountId: "local" },
    capabilities: { supportsEffort: true, supportedEfforts: ["high"], supportsImages: true, supportsTools: true, resumeMode: "native" },
  };
  const recent: DailyChatSummary = {
    id: "daily-recent", title: "周末阅读清单", driver: "codex", binding: model.binding,
    createdAt: stamp, updatedAt: stamp, pinned: false, status: "idle", hasPendingPrompt: false,
    unread: false, lastReplySeq: 0, readReplySeq: 0,
  };
  const pinned = { ...recent, id: "daily-pinned", title: "置顶的随手记录", pinned: true, pinnedAt: stamp };
  const prompt: ChatPrompt = { id: "daily-approval", kind: "permission", title: "允许读取这份清单？", options: [{ id: "yes", label: "允许一次" }] };
  const workspace = () => document.querySelector<HTMLElement>(".daily-chat-workspace")!;
  const currentRoute = () => window.history.state.__moshiHubWorkspace;

  function seedDailyStorage(values: Record<string, string>): void {
    const storage = new Map(Object.entries(values));
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
      clear: () => storage.clear(),
    });
  }

  function stubDaily(initialChats: DailyChatSummary[] = [recent, pinned], extra?: (channel: string, payload?: unknown) => unknown) {
    let summaries = initialChats;
    let summaryVersion = 1;
    let pushSummary: ((patch: DailyChatSummaryPatch) => void) | undefined;
    let pushSnapshot: ((patch: DailyChatSnapshotPatch) => void) | undefined;
    const publish = (chats: DailyChatSummary[]) => {
      summaries = chats;
      pushSummary?.({ summaryVersion: ++summaryVersion, fullList: chats });
    };
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === "bot:snapshot") return { bots: [], conversations: [] };
      if (channel === "bot:messages" || channel === "bot:threads" || channel === "session-search:sources") return [];
      if (channel === "autopilot:snapshot") return { projects: [], forges: [], loops: [], runs: [], openDecisions: [], openApprovals: [], settings: {}, backends: [] };
      if (channel === "plugins:list") return [{
        key: "acme.notes", id: "notes", name: "笔记", enabled: true, workerState: "running", badge: 3,
        panels: [{ id: "main", title: "笔记" }], commands: [], settings: [], settingValues: {}, capabilities: [], remotePaths: [], schedules: [], mcpTools: [],
      }];
      if (channel === "plugins:panel-open") return { token: "notes-panel", partition: "notes", url: "https://notes.test/" };
      if (channel === dailyChatChannels.list) return { summaryVersion, chats: summaries };
      if (channel === dailyChatChannels.models) return { models: [model] };
      const chatId = (payload as { chatId?: string } | undefined)?.chatId;
      if (channel === dailyChatChannels.snapshot) {
        const waiting = summaries.find((chat) => chat.id === chatId)?.hasPendingPrompt;
        return {
          chatId, snapshotVersion: 1,
          snapshot: { agent: "codex", status: waiting ? "waiting" : "idle", prompt: waiting ? prompt : undefined, events: [], hasEarlier: false },
        };
      }
      if (channel === dailyChatChannels.answer) {
        publish(summaries.map((chat) => chat.id === chatId ? { ...chat, status: "idle", hasPendingPrompt: false } : chat));
        if (chatId) pushSnapshot?.({ chatId, snapshotVersion: 2, head: { agent: "codex", status: "idle" } });
        return {};
      }
      if (channel === dailyChatChannels.markRead) {
        const { readReplySeq } = payload as { readReplySeq: number };
        publish(summaries.map((chat) => chat.id === chatId ? { ...chat, unread: chat.lastReplySeq > readReplySeq, readReplySeq } : chat));
        return { summaryVersion, chat: summaries.find((chat) => chat.id === chatId) };
      }
      return extra?.(channel, payload);
    });
    Object.defineProperty(window, "moshi", { configurable: true, value: {
      invoke, send: vi.fn(), onSnapshotChanged: () => () => undefined,
      onTerminalData: () => () => undefined, onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
      onTerminalError: () => () => undefined,
      onDailyChatSummaryPatch: (listener: typeof pushSummary) => { pushSummary = listener; return () => { pushSummary = undefined; }; },
      onDailyChatSnapshotPatch: (listener: typeof pushSnapshot) => { pushSnapshot = listener; return () => { pushSnapshot = undefined; }; },
    } });
    return { invoke, publish };
  }

  it("keeps the terminal workspace out of unrelated daily chat updates", async () => {
    const { publish } = stubDaily([recent], (channel) => {
      if (channel === ipcChannels.terminalOpen) return { connectionId: "connection-session-a", transport: "mosh" };
    });
    const renders = vi.fn();
    terminalProbe.workspace = renders;
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    await screen.findByText("connection-session-a");
    expect(renders).toHaveBeenCalled();
    renders.mockClear();
    act(() => publish([{ ...recent, unread: true, lastReplySeq: 1 }]));
    expect(renders).not.toHaveBeenCalled();
  });

  it("holds daily chat order through hover and an open menu, then flushes the latest order", async () => {
    const older = { ...recent, id: "daily-older", title: "其他笔记", updatedAt: "2026-11-01T00:00:00Z" };
    const { publish } = stubDaily([recent, older]);
    render(<App />);
    switchMode("Chat");
    const target = await sidebar().findByRole("button", { name: recent.title });
    const list = screen.getByRole("region", { name: "日常聊天" });
    const first = () => list.querySelector(".daily-chat-sidebar__name")?.textContent;
    fireEvent.pointerEnter(list, { pointerType: "mouse" });
    act(() => publish([recent, { ...older, updatedAt: "2026-12-02T00:00:00Z" }]));
    expect(first()).toBe(recent.title);
    fireEvent.contextMenu(target);
    const menu = screen.getByRole("menuitem", { name: "固定" });
    fireEvent.pointerLeave(list);
    act(() => publish([recent, { ...older, updatedAt: "2026-12-03T00:00:00Z" }]));
    expect(first()).toBe(recent.title);
    expect(screen.getByRole("menuitem", { name: "固定" })).toBe(menu);
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(first()).toBe(older.title));
  });

  it("pins daily chats in the same event, ignores stale failures and rolls back only the failed edit", async () => {
    const previous = { ...pinned, pinnedAt: "2000-01-01T00:00:00Z" };
    const failures: ((error: Error) => void)[] = [];
    const { publish } = stubDaily([recent, previous], (channel) => {
      if (channel === dailyChatChannels.pin) return new Promise((_, reject) => failures.push(reject));
    });
    render(<App />);
    switchMode("Chat");
    await sidebar().findByRole("button", { name: recent.title });
    const change = (name: string) => {
      fireEvent.contextMenu(sidebar().getByRole("button", { name: recent.title }));
      fireEvent.click(screen.getByRole("menuitem", { name }));
    };
    const firstRow = () => document.querySelector(".daily-chat-sidebar__name")?.textContent;
    try {
      change("固定");
      expect(firstRow()).toBe(recent.title);
      change("取消固定");
      expect(firstRow()).toBe(pinned.title);
      await act(async () => failures[0]!(new Error("stale pin")));
      expect(screen.queryByText("stale pin")).toBeNull();
      change("固定");
      act(() => publish([{ ...recent, title: "新标题" }, previous]));
      expect(firstRow()).toBe("新标题");
      await act(async () => failures[1]!(new Error("stale unpin")));
      expect(firstRow()).toBe("新标题");
      await act(async () => failures[2]!(new Error("pin offline")));
      expect(firstRow()).toBe(pinned.title);
      expect(sidebar().getByRole("button", { name: "新标题" })).toBeTruthy();
      const toast = (await screen.findByText("pin offline")).closest<HTMLElement>('[data-tone="error"]')!;
      fireEvent.click(within(toast).getByRole("button", { name: "重试" }));
      expect(firstRow()).toBe("新标题");
      expect(failures).toHaveLength(4);
    } finally {
      act(() => resetToasts());
    }
  });

  it("marks a visible reply read before IPC, then restores its badge on failure without retrying in a loop", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { invoke, publish } = stubDaily();
    const normal = invoke.getMockImplementation()!;
    let fail!: (error: Error) => void;
    invoke.mockImplementation((channel, payload) =>
      channel === dailyChatChannels.markRead
        ? new Promise((_, reject) => {
            fail = reject;
          })
        : normal(channel, payload),
    );
    render(<App />);
    switchMode("Chat");
    fireEvent.click(await sidebar().findByRole("button", { name: recent.title }));
    await within(workspace()).findByRole("heading", { name: recent.title });
    try {
      act(() => publish([{ ...recent, unread: true, lastReplySeq: 1 }]));
      expect(invoke).toHaveBeenCalledWith(dailyChatChannels.markRead, { chatId: recent.id, readReplySeq: 1 });
      expect(sidebar().queryByRole("img", { name: "未读" })).toBeNull();
      await act(async () => fail(new Error("read offline")));
      expect(sidebar().getByRole("img", { name: "未读" })).toBeTruthy();
      expect(await screen.findByText("read offline")).toBeTruthy();
      expect(invoke.mock.calls.filter(([channel]) => channel === dailyChatChannels.markRead)).toHaveLength(1);
    } finally {
      act(() => resetToasts());
    }
  });

  it("keeps voice in the footer and follows daily chat and board focus without leaving either page", async () => {
    const { invoke } = stubDaily();
    render(<App />);
    switchMode("Chat");
    fireEvent.click(await sidebar().findByRole("button", { name: recent.title }));
    await within(workspace()).findByRole("heading", { name: recent.title });
    expect(invoke).toHaveBeenCalledWith(voiceCompanionChannels.updateFocus,
      expect.objectContaining({ kind: "daily-chat", title: recent.title }));
    const voice = sidebar().getByRole("button", { name: "语音聊天" });
    expect(screen.getAllByRole("button", { name: "语音聊天" })).toEqual([voice]);
    expect(within(workspace()).queryByRole("button", { name: "语音聊天" })).toBeNull();
    fireEvent.click(voice);
    expect(invoke).toHaveBeenCalledWith(voiceCompanionChannels.toggle, undefined);
    expect(currentRoute()).toEqual({ mode: "terminal", dailyChat: { chatId: recent.id } });
    expect(workspace().hidden).toBe(false);

    toggleBoard();
    const board = await screen.findByRole("region", { name: "工作区看板" });
    expect(invoke).toHaveBeenCalledWith(voiceCompanionChannels.updateFocus, expect.objectContaining({ kind: "board" }));
    expect(within(board).queryByRole("button", { name: "语音聊天" })).toBeNull();
    fireEvent.click(sidebar().getByRole("button", { name: "语音聊天" }));
    expect(invoke.mock.calls.filter(([channel]) => channel === voiceCompanionChannels.toggle)).toHaveLength(2);
    expect(screen.getByRole("region", { name: "工作区看板" })).toBe(board);
    expect(screen.queryByRole("region", { name: "语音讨论" })).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith(ipcChannels.workbenchSave, expect.anything());
  });

  it("keeps Bot out of Chat, orders pinned and recent rows, and restores the same draft through history", async () => {
    const { invoke } = stubDaily();
    render(<App />);
    switchMode("Chat");
    await sidebar().findByRole("button", { name: recent.title });
    const section = screen.getByRole("region", { name: "日常聊天" });
    expect(section.parentElement?.className).toBe("session-hub__list");
    expect(sidebar().queryByRole("button", { name: "Bot" })).toBeNull();
    const rows = [...section.querySelectorAll(".daily-chat-sidebar__name")].map((row) => row.textContent);
    expect(rows).toEqual([pinned.title, recent.title]);
    const newChat = sidebar().getByRole("button", { name: "新建" });
    fireEvent.click(newChat);
    const draftId = currentRoute().dailyChat.draftId;
    expect(currentRoute()).toEqual({ mode: "terminal", dailyChat: { draftId } });
    expect(newChat.getAttribute("aria-current")).toBe("page");
    fireEvent.change(within(workspace()).getByRole("textbox", { name: "输入消息" }), { target: { value: "保留草稿" } });
    expect(invoke).not.toHaveBeenCalledWith(dailyChatChannels.createAndSend, expect.anything());
    fireEvent.click(sidebar().getByRole("button", { name: pinned.title }));
    expect(currentRoute()).toEqual({ mode: "terminal", dailyChat: { chatId: pinned.id } });
    fireEvent.keyDown(window, { key: "[", metaKey: true });
    const message = await within(workspace()).findByRole("textbox", { name: "输入消息" });
    expect(message).toHaveProperty("value", "保留草稿");
    expect(currentRoute().dailyChat.draftId).toBe(draftId);
    fireEvent.keyDown(window, { key: "]", metaKey: true });
    await within(workspace()).findByRole("heading", { name: pinned.title });
  });

  it("returns to the selected daily chat through each overlay with the sidebar toggle intact", async () => {
    stubDaily();
    render(<App />);
    switchMode("Chat");
    fireEvent.click(await sidebar().findByRole("button", { name: recent.title }));
    const title = await within(workspace()).findByRole("button", { name: recent.title });
    for (const { destination, titlebar } of [
      { destination: "工作区看板" },
      { destination: "对话搜索", titlebar: ".session-search-page .workspace__titlebar" },
      { destination: "插件与知识库", titlebar: ".plugin-workspace .workspace__titlebar" },
      { destination: "Autopilot" },
    ]) {
      title.focus();
      if (destination === "工作区看板") toggleBoard();
      if (destination === "对话搜索") openSearchPage();
      if (destination === "插件与知识库") fireEvent.click(sidebar().getByRole("button", { name: destination }));
      if (destination === "Autopilot") {
        switchMode("Work");
        fireEvent.click(sidebar().getByRole("button", { name: "Bot" }));
        fireEvent.click(sidebar().getByRole("button", { name: destination }));
      }
      expect(workspace().hidden).toBe(true);
      if (destination === "工作区看板") {
        expect(screen.getByRole("region", { name: "工作区看板" }).textContent).not.toContain(recent.title);
      }
      if (titlebar) {
        await waitFor(() => expect(document.querySelector(titlebar)).toBeTruthy());
        fireEvent.click(collapseSidebarFromHeader(titlebar));
      }
      switchMode("Chat");
      expect(workspace().hidden).toBe(false);
      expect(currentRoute().dailyChat).toEqual({ chatId: recent.id });
      expect(within(workspace()).getByRole("button", { name: recent.title })).toBe(title);
      await waitFor(() => expect(document.activeElement).toBe(within(workspace()).getByRole("textbox")));
    }
    fireEvent.click(collapseSidebarFromHeader(".daily-chat__header"));
    expect(sidebar().getByRole("button", { name: recent.title }).getAttribute("aria-current")).toBe("page");
  });

  it("restores the stored daily chat, then replaces a deleted history entry with a new draft", async () => {
    const { publish } = stubDaily();
    seedDailyStorage({ "moshi-hub.experience-mode": "daily-chat", "moshi-hub.sidebar-open": "false" });
    window.history.replaceState({ __moshiHubWorkspace: { mode: "terminal", dailyChat: { chatId: recent.id } } }, "");
    render(<App />);
    const restore = within(workspace()).getByRole("button", { name: "显示侧栏" });
    expect(screen.getAllByRole("button", { name: /^(显示|隐藏)侧栏$/ })).toEqual([restore]);
    fireEvent.click(restore);
    await within(workspace()).findByRole("heading", { name: recent.title });
    fireEvent.click(sidebar().getByRole("button", { name: pinned.title }));
    act(() => publish([pinned]));
    const replaceState = vi.spyOn(window.history, "replaceState");
    const pushState = vi.spyOn(window.history, "pushState");
    fireEvent.keyDown(window, { key: "[", metaKey: true });
    await within(workspace()).findByRole("heading", { name: "新聊天" });
    fireEvent.click(collapseSidebarFromHeader(".daily-chat__header"));
    expect(replaceState).toHaveBeenCalledWith(expect.objectContaining({
      __moshiHubWorkspace: { mode: "terminal", dailyChat: { draftId: expect.any(String) } },
    }), "");
    expect(pushState).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "]", metaKey: true });
    await within(workspace()).findByRole("heading", { name: pinned.title });
  });

  it("marks only the exposed reply sequence read after settings, Board, palette or loss of window focus", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { invoke, publish } = stubDaily();
    const read = (seq: number) => [dailyChatChannels.markRead, { chatId: recent.id, readReplySeq: seq }];
    const reply = (seq: number) => act(() => publish([{ ...recent, unread: true, lastReplySeq: seq, readReplySeq: seq - 1 }, pinned]));
    const assertRead = async (seq: number) => {
      await waitFor(() => expect(invoke).toHaveBeenCalledWith(...read(seq)));
      await waitFor(() => expect(sidebar().queryByRole("img", { name: "未读" })).toBeNull());
    };
    render(<App />);
    switchMode("Chat");
    fireEvent.click(await sidebar().findByRole("button", { name: recent.title }));
    chooseAccountItem("设置");
    const settings = await screen.findByRole("dialog", { name: "设置" });
    reply(1);
    expect(invoke).not.toHaveBeenCalledWith(...read(1));
    fireEvent.keyDown(settings, { key: "Escape" });
    await assertRead(1);

    toggleBoard();
    reply(2);
    expect(invoke).not.toHaveBeenCalledWith(...read(2));
    switchMode("Chat");
    await assertRead(2);

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    reply(3);
    expect(invoke).not.toHaveBeenCalledWith(...read(3));
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    await assertRead(3);

    fireEvent(window, new Event("blur"));
    reply(4);
    expect(invoke).not.toHaveBeenCalledWith(...read(4));
    fireEvent(window, new Event("focus"));
    await assertRead(4);

    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    fireEvent(document, new Event("visibilitychange"));
    reply(5);
    expect(invoke).not.toHaveBeenCalledWith(...read(5));
    visibility.mockReturnValue("visible");
    fireEvent(document, new Event("visibilitychange"));
    await assertRead(5);
  });

  it("opens a background approval from the bell, focuses the prompt, and clears it after the answer", async () => {
    seedDailyStorage({ [DISPLAY_SETTINGS_STORAGE_KEY]: JSON.stringify({ dockBadge: true }) });
    resetActivityStoreForTests();
    const { invoke } = stubDaily([{ ...recent, status: "waiting", hasPendingPrompt: true }]);
    render(<App />);
    const bell = await screen.findByRole("button", { name: "查看收件箱（1）" });
    expect(screen.queryByRole("region", { name: prompt.title })).toBeNull();
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(activityChannels.badge, { count: 1 }));
    fireEvent.click(bell);
    fireEvent.click(within(screen.getByRole("region", { name: "收件箱" })).getByRole("button", { name: `${recent.title} · 等批准` }));
    const question = await within(workspace()).findByRole("region", { name: prompt.title });
    await waitFor(() => expect(question.contains(document.activeElement)).toBe(true));
    fireEvent.click(within(question).getByRole("button", { name: "允许一次" }));
    expect(invoke).toHaveBeenCalledWith(dailyChatChannels.answer, { chatId: recent.id, promptId: prompt.id, answer: { optionIds: ["yes"] } });
    await waitFor(() => expect(invoke.mock.calls.filter(([channel]) => channel === activityChannels.badge).at(-1)?.[1]).toEqual({ count: 0 }));
    expect(screen.queryByRole("button", { name: `${recent.title} · 等批准` })).toBeNull();
  });

  it("searches daily titles with ⌘K and opens a new draft from the palette or ⌘N", async () => {
    const { invoke } = stubDaily();
    render(<App />);
    switchMode("Chat");
    await sidebar().findByRole("button", { name: recent.title });
    const query = (value: string) => {
      fireEvent.keyDown(window, { key: "k", metaKey: true });
      fireEvent.change(within(screen.getByRole("dialog", { name: "命令" })).getByRole("combobox"), { target: { value } });
    };
    invoke.mockClear();
    query("周末阅读");
    fireEvent.click(screen.getByRole("option", { name: /周末阅读清单/ }));
    await within(workspace()).findByRole("heading", { name: recent.title });
    expect(invoke.mock.calls.some(([channel]) => channel.startsWith("session-search:"))).toBe(false);
    query("新聊天");
    fireEvent.click(screen.getByRole("option", { name: /^新聊天/ }));
    const firstDraft = currentRoute().dailyChat.draftId;
    expect(firstDraft).toEqual(expect.any(String));
    fireEvent.keyDown(window, { key: "n", metaKey: true });
    expect(currentRoute().dailyChat.draftId).not.toBe(firstDraft);
    expect(within(workspace()).getByRole("heading", { name: "新聊天" })).toBeTruthy();
  });

  it.each([true, false])("opens the created chat only while the submitted draft is current (%s)", async (stayOnDraft) => {
    let finishSend!: (value: DailyChatCreateAndSendResponse) => void;
    const sending = new Promise<DailyChatCreateAndSendResponse>((resolve) => { finishSend = resolve; });
    const { invoke } = stubDaily([recent], (channel) => channel === dailyChatChannels.createAndSend ? sending : undefined);
    render(<App />);
    switchMode("Chat");
    fireEvent.click(sidebar().getByRole("button", { name: "新建" }));
    const message = await within(workspace()).findByRole("textbox", { name: "输入消息" });
    const draftId = currentRoute().dailyChat.draftId;
    fireEvent.change(message, { target: { value: "第一条日常消息" } });
    await waitFor(() => expect((within(workspace()).getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(workspace()).getByRole("button", { name: "发送" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(dailyChatChannels.createAndSend, expect.objectContaining({ draftId, text: "第一条日常消息" })));
    if (!stayOnDraft) fireEvent.click(sidebar().getByRole("button", { name: recent.title }));
    const created = { ...recent, id: "new-daily", title: "第一条日常消息" };
    await act(async () => finishSend({ chat: created, turnId: "first-turn", summaryVersion: 2 }));
    expect(currentRoute().dailyChat).toEqual({ chatId: stayOnDraft ? created.id : recent.id });
    expect(within(workspace()).getByRole("heading", { name: stayOnDraft ? created.title : recent.title })).toBeTruthy();
  });

  it("opens the sidebar promotion dialog and follows both kinds of promoted target", async () => {
    const projectChat: StructuredChatSummary = {
      id: "project-chat", hostId: "host-1", title: "项目交接", cwd: "/srv/project", status: "idle", agent: "codex", createdAt: stamp,
    };
    const { invoke } = stubDaily([{
      ...recent,
      promotedTargets: [
        { kind: "workspace-chat", targetId: projectChat.id, hostId: projectChat.hostId, cwd: projectChat.cwd, createdAt: stamp },
        { kind: "terminal-session", targetId: "session-a", hostId: "host-1", cwd: "/srv/alpha", createdAt: stamp },
      ],
    }], (channel) => {
      if (channel === ipcChannels.structuredChatList) return [projectChat];
      if (channel === ipcChannels.structuredChatSnapshot) return {
        chatId: projectChat.id, version: 1, snapshot: { agent: "codex", status: "idle", hasEarlier: false, events: [] },
      };
      if (channel === ipcChannels.terminalOpen) return { connectionId: "promoted-terminal" };
      return undefined;
    });
    render(<App />);
    switchMode("Chat");
    fireEvent.contextMenu(await sidebar().findByRole("button", { name: recent.title }));
    fireEvent.click(screen.getByRole("menuitem", { name: "转入项目工作区…" }));
    const dialog = await screen.findByRole("dialog", { name: "转入项目工作区" });
    expect(currentRoute().dailyChat).toEqual({ chatId: recent.id });
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));

    fireEvent.click(within(workspace()).getAllByRole("button", { name: "查看" })[0]);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.structuredChatSnapshot, expect.objectContaining({ chatId: projectChat.id })));
    expect(currentRoute()).toEqual({ mode: "terminal", chatId: projectChat.id });
    switchMode("Chat");
    fireEvent.click(sidebar().getByRole("button", { name: recent.title }));
    fireEvent.click(within(workspace()).getAllByRole("button", { name: "查看" })[1]);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalOpen, expect.objectContaining({ sessionId: "session-a" })));
    expect(currentRoute()).toEqual({ mode: "terminal", sessionId: "session-a" });
  });

  it("reports no terminal exposure while a daily chat is in front", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { invoke } = stubDaily([recent], (channel) => channel === ipcChannels.terminalOpen ? { connectionId: "daily-covered-terminal" } : undefined);
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    await screen.findByText("daily-covered-terminal");
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(activityChannels.agentContext, expect.objectContaining({
      exposedSessions: [{ hostId: "host-1", sessionId: "session-a" }],
    })));
    switchMode("Chat");
    fireEvent.click(sidebar().getByRole("button", { name: recent.title }));
    expect(window.moshi.send).toHaveBeenCalledWith(ipcChannels.terminalFront, expect.objectContaining({ connectionIds: [] }));
    expect(invoke.mock.calls.filter(([channel]) => channel === activityChannels.agentContext).at(-1)?.[1])
      .toMatchObject({ exposedSessions: [] });
  });

  it.each(["false", "timeout"])("reports exhausted restores once and can retry after a fresh park (%s)", async (scenario) => {
    const connectionId = "failed-terminal";
    const failed = vi.spyOn(terminalRecovery, "notifyTerminalRestoreFailure");
    const restore = vi.fn().mockResolvedValue(false);
    let lateReply: (success: boolean) => void;
    if (scenario === "timeout") restore.mockReturnValueOnce(new Promise<boolean>((resolve) => { lateReply = resolve; }));
    stubDaily([recent], (channel) => {
      if (channel === ipcChannels.terminalOpen) return { connectionId };
      if (channel === ipcChannels.terminalRestore) return restore();
    });
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    await screen.findByText(connectionId);
    switchMode("Chat");
    vi.useFakeTimers();
    try {
      await act(async () => { switchMode("Work"); });
      if (scenario === "timeout") {
        await act(async () => { await vi.advanceTimersByTimeAsync(45_000); });
        await act(async () => { lateReply(true); });
      }
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(restore).toHaveBeenCalledTimes(3);
      expect(failed).toHaveBeenCalledExactlyOnceWith(connectionId);
      restore.mockResolvedValue(true);
      await act(async () => { switchMode("Chat"); });
      await act(async () => { switchMode("Work"); });
      expect(restore).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
      failed.mockRestore();
    }
  });

  it("retries both a false restore and a rejected restore when returning from daily chat", async () => {
    const connectionId = "parked-daily-terminal";
    const restore = vi.fn().mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("snapshot unavailable")).mockResolvedValue(true);
    const { invoke } = stubDaily([recent], (channel) => {
      if (channel === ipcChannels.terminalOpen) return { connectionId };
      if (channel === ipcChannels.terminalRestore) return restore();
      return undefined;
    });
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    await screen.findByText(connectionId);
    switchMode("Chat");
    fireEvent.click(sidebar().getByRole("button", { name: recent.title }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalPark, { connectionId }));
    vi.useFakeTimers();
    try {
      await act(async () => { switchMode("Work"); });
      expect(restore).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(199); });
      expect(restore).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(restore).toHaveBeenCalledTimes(2);
      await act(async () => { await vi.advanceTimersByTimeAsync(400); });
      expect(restore).toHaveBeenCalledTimes(3);
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(restore).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("App command palette", () => {
  it("opens from the sidebar's search icon or ⌘K and opens a terminal picked from it", async () => {
    let pushTitles: ((titles: SessionTitlesSnapshot) => void) | undefined;
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === ipcChannels.terminalOpen) {
        const sessionId = (payload as { sessionId: string }).sessionId;
        return { connectionId: `connection-${sessionId}`, transport: "mosh" };
      }
      return undefined;
    });
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke,
        send: vi.fn(),
        onSnapshotChanged: () => () => undefined,
        onSessionTitlesChanged: (listener: (titles: SessionTitlesSnapshot) => void) => {
          pushTitles = listener;
          return () => { pushTitles = undefined; };
        },
        onTerminalData: () => () => undefined,
        onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
        onTerminalError: () => () => undefined,
      },
    });

    render(<App />);
    await findSidebarSession("alpha");
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(screen.queryByRole("dialog", { name: "命令" })).toBeNull();

    fireEvent.click(sidebar().getByRole("button", { name: "搜索" }));
    expect(screen.getByRole("dialog", { name: "命令" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(screen.queryByRole("dialog", { name: "命令" })).toBeNull();

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const input = within(screen.getByRole("dialog", { name: "命令" })).getByRole("combobox");
    fireEvent.change(input, { target: { value: "beta" } });
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["beta终端 · server · /srv/beta", "在历史对话中搜索beta"]);
    // A live rename must keep the same command selectable by its original name.
    act(() => pushTitles!({ "session-b": { title: "修复构建", source: "custom", updatedAt: 1 } }));
    expect(sidebarSession("修复构建").title).toBe("修复构建\nbeta");
    expect(screen.getAllByRole("option")[0].textContent).toBe("修复构建终端 · beta · server · /srv/beta");
    fireEvent.keyDown(input, { key: "Enter" });

    expect(screen.queryByRole("dialog", { name: "命令" })).toBeNull();
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalOpen, expect.objectContaining({ sessionId: "session-b" })));

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(screen.getByRole("dialog", { name: "命令" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(screen.queryByRole("dialog", { name: "命令" })).toBeNull();
  });

  it("opens 运行中心 over the board from ⌘K, and toggles it with ⌥⌘R", async () => {
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke: vi.fn(async (channel: string) => (channel === ipcChannels.snapshotGet ? snapshot : undefined)),
        send: vi.fn(),
        onSnapshotChanged: () => () => undefined,
        onTerminalData: () => () => undefined,
        onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined,
        onTerminalError: () => () => undefined,
      },
    });

    render(<App />);
    await findSidebarSession("alpha");
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const input = within(screen.getByRole("dialog", { name: "命令" })).getByRole("combobox");
    fireEvent.change(input, { target: { value: "运行中心" } });
    expect(screen.getByRole("option", { name: /^运行中心/u }).textContent).toContain("⌥⌘R");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByRole("dialog", { name: "运行中心" })).toBeTruthy();

    // ⌥ turns R into ®, so the shortcut goes by the key itself.
    fireEvent.keyDown(window, { key: "®", code: "KeyR", metaKey: true, altKey: true });
    expect(screen.queryByRole("dialog", { name: "运行中心" })).toBeNull();
    fireEvent.keyDown(window, { key: "®", code: "KeyR", metaKey: true, altKey: true });
    expect(screen.getByRole("dialog", { name: "运行中心" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "运行中心" })).toBeNull();
    // ⌘R alone is left to the app menu's reload.
    fireEvent.keyDown(window, { key: "r", code: "KeyR", metaKey: true });
    expect(screen.queryByRole("dialog", { name: "运行中心" })).toBeNull();
  });
});

describe("App startup and window resizing", () => {
  function stubMoshi(): ReturnType<typeof vi.fn> {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === "bot:snapshot") return { bots: [], conversations: [] };
      return undefined;
    });
    Object.defineProperty(window, "moshi", { configurable: true, value: {
      invoke, send: vi.fn(), onSnapshotChanged: () => () => undefined,
      onTerminalData: () => () => undefined, onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined, onTerminalError: () => () => undefined,
      onBotChanged: () => () => undefined,
    } });
    return invoke;
  }

  it("asks for each startup snapshot once; the Bot workspace reuses the app's import of the old Bot data", async () => {
    const invoke = stubMoshi();
    render(<App />);
    await screen.findByRole("tablist", { name: "模式切换" });
    fireEvent.click(sidebar().getByRole("button", { name: "Bot" }));
    fireEvent.click(await sidebar().findByRole("button", { name: "发起新对话" }));
    await waitFor(() => expect(invoke.mock.calls.some(([channel]) => channel === "bot:snapshot")).toBe(true));
    const calls = (channel: string): number => invoke.mock.calls.filter(([name]) => name === channel).length;
    expect(calls("bot:import-legacy")).toBe(1);
    expect(calls(ipcChannels.snapshotGet)).toBe(1);
  });

  it("keeps cold Autopilot and Bot offscreen while updating the unread badge and palette", async () => {
    const invoke = stubMoshi();
    const states = vi.fn().mockResolvedValue([{ state: "inbox_ready", unread: true }]);
    const names = vi.fn().mockResolvedValue([{ id: "cold", name: "Cold conversation" }]);
    Object.assign(window.moshi, { autopilotRunStates: states, botConversationNames: names });
    render(<App />);
    const entry = await sidebar().findByRole("button", { name: "Bot" });
    await waitFor(() => expect(entry.querySelector(".sidebar-nav-item__dot")).toBeTruthy());
    expect(screen.queryByTestId("autopilot-workspace")).toBeNull();
    expect(document.querySelector(".bot-workspace")).toBeNull();
    expect(invoke.mock.calls.map(([channel]) => channel)).not.toContain(autopilotChannels.runDetail);
    expect(invoke.mock.calls.map(([channel]) => channel)).not.toContain(autopilotChannels.runMarkRead);
    expect(invoke.mock.calls.map(([channel]) => channel)).not.toContain("bot:snapshot");
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(await screen.findByRole("option", { name: /Cold conversation/ })).toBeTruthy();
  });

  it("keeps the board tree deferred until its navigation intent", async () => {
    stubMoshi();
    render(<App />);
    expect(screen.queryByRole("region", { name: "工作区看板" })).toBeNull();
    fireEvent.click(await sidebar().findByRole("button", { name: "工作区看板" }));
    expect(await screen.findByRole("region", { name: "工作区看板" })).toBeTruthy();
  });

  it.each([[200, 220], [350, 350], [560, 420]])("migrates a legacy total width of %i to a panel width of %i once", (legacyWidth, panelWidth) => {
    stubMoshi();
    vi.stubGlobal("innerWidth", 1400);
    window.localStorage.setItem("moshi-hub.sidebar-width", String(legacyWidth));
    const storedPanelWidth = "moshi-hub.sidebar-panel-width";
    const { unmount } = render(<App />);
    expect(document.querySelector<HTMLElement>(".hub-layout")!.style.getPropertyValue("--sidebar-panel-width")).toBe(`${panelWidth}px`);
    expect(window.localStorage.getItem(storedPanelWidth)).toBe(String(panelWidth));
    unmount();

    window.localStorage.setItem("moshi-hub.sidebar-width", "291");
    render(<App />);
    expect(document.querySelector<HTMLElement>(".hub-layout")!.style.getPropertyValue("--sidebar-width")).toBe(`${panelWidth}px`);
    expect(window.localStorage.getItem(storedPanelWidth)).toBe(String(panelWidth));
  });

  it("does not render the app again while a wide window is resized", async () => {
    stubMoshi();
    vi.stubGlobal("innerWidth", 1600);
    let renders = 0;
    render(<Profiler id="app" onRender={() => { renders += 1; }}><App /></Profiler>);
    await screen.findByRole("tablist", { name: "模式切换" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    renders = 0;
    for (const width of [1500, 1400, 1300, 1200]) {
      vi.stubGlobal("innerWidth", width);
      act(() => { window.dispatchEvent(new Event("resize")); });
    }
    expect(renders).toBe(0);
    // Narrow enough to limit the sidebar: the limit follows.
    vi.stubGlobal("innerWidth", 820);
    act(() => { window.dispatchEvent(new Event("resize")); });
    expect(screen.getByRole("separator", { name: "调整侧栏宽度" }).getAttribute("aria-valuemax")).toBe("259");
    // Reopening after a hidden resize still clamps the surface to the new viewport.
    vi.stubGlobal("innerWidth", 600);
    act(() => { window.dispatchEvent(new Event("resize")); });
    fireEvent.click(screen.getByRole("button", { name: "右侧 Surface 工作台" }));
    expect(screen.getByRole("complementary", { name: "Surface Workbench Panel" }).style.width).toBe("340px");
  });
});

describe("App frame: sidebar navigation, tabs, board sheet and status bar", () => {
  function stubBridge(extra: (channel: string, payload?: unknown) => unknown = () => undefined, initial: AppSnapshot | Promise<AppSnapshot> = snapshot): ReturnType<typeof vi.fn> {
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return initial;
      if (channel === ipcChannels.terminalOpen) {
        const sessionId = (payload as { sessionId: string }).sessionId;
        return { connectionId: `connection-${sessionId}`, transport: "mosh" };
      }
      return extra(channel, payload);
    });
    Object.defineProperty(window, "moshi", { configurable: true, value: {
      invoke, send: vi.fn(), onSnapshotChanged: () => () => undefined,
      onTerminalData: () => () => undefined, onTerminalExit: () => () => undefined, onTerminalShellEvent: () => () => undefined, onTerminalError: () => () => undefined,
    } });
    return invoke;
  }

  it("opens Work Chat Markdown in the sidebar on the chat host, at the linked line and with the chat asset root", async () => {
    const server = snapshot.hosts[0];
    const remote = { ...server, host: { ...server.host, id: "host-2", displayName: "docs", address: "docs.test" }, sessions: [] };
    const chat: StructuredChatSummary = {
      id: "work-docs", title: "Review docs", hostId: remote.host.id, cwd: "/srv/docs", agent: "codex", status: "idle", createdAt: remote.host.createdAt,
    };
    const filePath = "/srv/docs/guide/plan.md";
    const invoke = stubBridge(channel => {
      if (channel === ipcChannels.structuredChatList) return [chat];
      if (channel === ipcChannels.structuredChatSnapshot) return {
        chatId: chat.id, version: 1, snapshot: { agent: chat.agent, status: "idle", hasEarlier: false, events: [
          { id: "a", kind: "assistant", text: "[Read plan](./guide/plan.md#L5) [Source](src/main.ts:42)" },
        ] },
      };
      if (channel === surfaceChannels.markdownDocumentRead) return {
        kind: "text", diskVersion: "v1", content: "# Plan\n\n![Logo](../logo.png)\n\nLinked section",
      };
      if (channel === surfaceChannels.markdownWatchStart) return { diskVersion: "v1" };
      if (channel === surfaceChannels.markdownAssetRead) return { base64: "AA==", mime: "image/png" };
    }, { ...snapshot, hosts: [server, remote] });
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:logo", revokeObjectURL: vi.fn() }));
    Object.assign(window.moshi, { onStructuredChat: () => () => undefined });
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    fireEvent.click(await sidebar().findByRole("button", { name: chat.title }));
    const link = await screen.findByRole("link", { name: "Read plan" });
    expect(fireEvent.click(link)).toBe(false);
    const panel = await screen.findByRole("complementary", { name: "Surface Workbench Panel" });
    await within(panel).findByRole("textbox", { name: "Markdown 编辑器" }, { timeout: 5000 });
    expect(invoke).toHaveBeenCalledWith(surfaceChannels.markdownDocumentRead, { hostId: chat.hostId, filePath });
    await waitFor(() => expect(panel.querySelector('.md-target[data-line="5"]')?.textContent).toBe("Linked section"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(surfaceChannels.markdownAssetRead, expect.objectContaining({
      hostId: chat.hostId, documentPath: filePath, workspaceRoot: chat.cwd, src: "../logo.png",
    })));
    expect(invoke).not.toHaveBeenCalledWith(ipcChannels.remoteVsCodeOpen, expect.anything());
    expect(panel.querySelector("[data-surface-web-url]")).toBeNull();
    expect(fireEvent.click(screen.getByRole("link", { name: "Source" }))).toBe(false);
    expect(invoke).toHaveBeenCalledWith(ipcChannels.remoteVsCodeOpen, { hostId: chat.hostId, remotePath: "/srv/docs/src/main.ts" });
  });

  it("checks a logical split cwd once, keeps manual Git refreshes there and follows a new pane", async () => {
    const inspections: string[] = [];
    stubBridge((channel, payload) => {
      if (channel === ipcChannels.terminalLayoutsGet) return { "session-a": {
        root: { type: "split", direction: "vertical", ratio: 0.5, first: { type: "leaf", leafId: "session-a" }, second: { type: "leaf", leafId: "session-b" } },
        activeLeafId: "session-a",
      } };
      if (channel === ipcChannels.workbenchGet) return {
        version: 1, hostId: "host-1", layout: { kind: "single", ratio: 0.5 },
        toolSidebar: { mode: "git", side: "right", width: 300, gitDirectory: "/srv/alpha" },
        panes: [{ id: "primary", entries: [] }], items: [], tabStacks: [],
      };
      if (channel === ipcChannels.remoteGitInspect) {
        const { directory } = payload as { directory: string };
        inspections.push(directory);
        // Bound requests even if a regression loops before the first assertion.
        if (inspections.length > 8) return new Promise(() => {});
        const physical = "/private" + directory;
        return { directory: physical, repositoryPath: physical, branch: "main", detached: false, changes: [], commits: [] };
      }
    });
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    const second = await screen.findByText("connection-session-b");
    const field = await screen.findByRole("textbox", { name: "Git 查找目录" });
    await act(async () => undefined);
    expect(inspections).toEqual(["/srv/alpha"]);
    expect(field).toHaveProperty("value", "/srv/alpha");
    fireEvent.change(field, { target: { value: "/tmp/other" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "查看" })); });
    expect(inspections).toEqual(["/srv/alpha", "/tmp/other"]);
    expect(field).toHaveProperty("value", "/tmp/other");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "刷新 Git" })); });
    await act(async () => { fireEvent.mouseDown(second); });
    expect(inspections).toEqual(["/srv/alpha", "/tmp/other", "/tmp/other", "/srv/beta"]);
  });

  it("opens Monaco at the saved Explorer folder until a session reports its cwd", async () => {
    const host = snapshot.hosts[0]!;
    const session = { ...host.sessions[0]!, cwd: undefined, displayName: "alpha" };
    stubBridge((channel) => {
      if (channel === ipcChannels.workbenchGet) return {
        version: 1, hostId: host.host.id, layout: { kind: "single", ratio: 0.5 },
        toolSidebar: { mode: "hidden", side: "right", width: 300, explorerPath: "/srv/fallback" },
        panes: [{ id: "primary", entries: [] }], items: [], tabStacks: [],
      };
    }, { ...snapshot, hosts: [{ ...host, sessions: [session] }] });
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    await screen.findByText("connection-session-a");
    fireEvent.click(screen.getByRole("button", { name: "右侧 Surface 工作台" }));
    const panel = await screen.findByRole("complementary", { name: "Surface Workbench Panel" });
    fireEvent.click(within(panel).getByRole("button", { name: /^Code / }));
    expect((await within(panel).findByTestId("code-editor")).dataset.workspace).toBe("/srv/fallback");
  });

  it("returns terminal credit once while the pane has no writer", async () => {
    stubBridge();
    let deliver!: (chunk: TerminalChunk) => void;
    Object.assign(window.moshi, { onTerminalData: (receive: typeof deliver) => {
      deliver = receive;
      return () => undefined;
    } });
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    const connectionId = "connection-session-a";
    await screen.findByText(connectionId);
    const ack = { chars: 42, epoch: 7 };
    act(() => deliver({ connectionId, reset: true, data: "screen", ack }));
    expect(vi.mocked(window.moshi.send).mock.calls.filter(([channel]) => channel === ipcChannels.terminalAck))
      .toEqual([[ipcChannels.terminalAck, { connectionId, ...ack }]]);
  });

  it("restores a home draft on its original server when the startup snapshot arrives", async () => {
    const draft = { hostId: "host-1", directory: "/srv/beta", prompt: "check the build" };
    window.sessionStorage.setItem(NEW_SESSION_DRAFT_KEY, JSON.stringify(draft));
    let resolveSnapshot!: (snapshot: AppSnapshot) => void;
    const pending = new Promise<AppSnapshot>((resolve) => { resolveSnapshot = resolve; });
    const invoke = stubBridge(undefined, pending);
    render(<App />);
    await act(async () => resolveSnapshot(snapshot));
    const page = await expectHomeComposer();
    expect(within(page).getByRole("textbox")).toHaveProperty("value", draft.prompt);
    expect(within(page).getByTitle("server:/srv/beta")).toBeTruthy();
    expect(invoke).not.toHaveBeenCalledWith(ipcChannels.hostSave, expect.anything());
  });

  it("ignores home composer shortcuts and clipboard events while search is in front", async () => {
    const invoke = stubBridge();
    render(<App />);
    await expectHomeComposer();
    openSearchPage();
    expect(screen.queryByRole("region", { name: "新建会话" })).toBeNull();
    expect(sidebar().getByRole("button", { name: "新建任务" }).hasAttribute("aria-current")).toBe(false);
    fireEvent.keyDown(window, { key: "Enter", metaKey: true });
    fireEvent.paste(document.body, { clipboardData: { files: [], types: [], getData: () => "" } });
    expect(invoke.mock.calls.some(([channel]) => channel === ipcChannels.clipboardReadImage
      || channel === ipcChannels.hostSave || channel === ipcChannels.sessionStart)).toBe(false);
  });

  it("switches between isolated Work and Chat sidebars with ⌘1/⌘2 and restores the Work Surface", async () => {
    stubBridge((channel) => channel === dailyChatChannels.list ? { chats: [], summaryVersion: 1 } : undefined);
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    const terminal = await screen.findByText("connection-session-a");
    const modes = within(sidebar().getByRole("tablist", { name: "模式切换" }));
    expect(modes.getAllByRole("tab")).toHaveLength(2);
    expect(modes.getByRole("tab", { name: "Work", selected: true })).toBeTruthy();
    expect(document.querySelector(".activity-rail")).toBeNull();
    expect(document.querySelector<HTMLElement>(".hub-layout")!.style.getPropertyValue("--sidebar-width")).toBe("284px");
    expect(sidebar().queryByRole("region", { name: "日常聊天" })).toBeNull();
    expect(sidebar().getByRole("button", { name: "Bot" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "右侧 Surface 工作台" }));
    await screen.findByRole("complementary", { name: "Surface Workbench Panel" });

    fireEvent.keyDown(window, { key: "1", code: "Digit1", metaKey: true });
    expect(modes.getByRole("tab", { name: "Chat", selected: true })).toBeTruthy();
    expect(sidebar().getByRole("region", { name: "日常聊天" })).toBeTruthy();
    expect(sidebar().getByRole("button", { name: "插件与知识库" })).toBeTruthy();
    expect(sidebar().queryByRole("button", { name: /^(新建任务|工作区看板|Bot)$/ })).toBeNull();
    expect(document.querySelector(".flat-project-group")).toBeNull();
    expect(screen.queryByRole("complementary", { name: "Surface Workbench Panel" })).toBeNull();
    const input = await screen.findByRole("textbox", { name: "输入消息" });
    expect(document.activeElement).toBe(input);

    fireEvent.keyDown(window, { key: "2", code: "Digit2", metaKey: true });
    expect(modes.getByRole("tab", { name: "Work", selected: true })).toBeTruthy();
    expect(sidebar().queryByRole("region", { name: "日常聊天" })).toBeNull();
    expect(sidebar().queryByRole("button", { name: "插件与知识库" })).toBeNull();
    expect(sidebarSession("alpha").getAttribute("aria-current")).toBe("true");
    expect(screen.getByText("connection-session-a")).toBe(terminal);
    expect(screen.getByRole("complementary", { name: "Surface Workbench Panel" })).toBeTruthy();
  });

  it("uses the focused checkout in the breadcrumb and the floating Chat first message, retaining the split tab owner", async () => {
    const model: DailyChatModelOption = {
      id: "codex", model: "gpt", label: "GPT", provider: "codex", driver: "codex", status: "ready", isDefault: true,
      providerLabel: "Codex", providerLabelEn: "Codex",
      binding: { kind: "cli", provider: "codex", model: "gpt", accountId: "local" },
      capabilities: { supportsEffort: true, supportedEfforts: ["high"], supportsImages: true, supportsTools: true, resumeMode: "native" },
    };
    const paths = ["/srv/alpha", "/srv/beta"];
    const invoke = stubBridge((channel) => {
      if (channel === ipcChannels.terminalLayoutsGet) return { "session-a": {
        root: { type: "split", direction: "vertical", ratio: 0.5, first: { type: "leaf", leafId: "session-a" }, second: { type: "leaf", leafId: "session-b" } },
        activeLeafId: "session-a",
      } };
      if (channel === dailyChatChannels.models) return { models: [model] };
      if (channel === dailyChatChannels.createAndSend) return new Promise(() => {});
      if (channel === worktreeChannels.overview) return {
        hostId: "host-1", checkedAt: 1,
        directories: Object.fromEntries(paths.map((path) => [path, { repo: path, worktree: path }])),
        repos: paths.map((path, i) => ({ path, worktrees: [{
          path, branch: i ? "fix" : "main", main: true, bare: false, locked: false, prunable: false, moshi: false,
        }] })),
      };
    });
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    const second = await screen.findByText("connection-session-b");
    const crumb = document.querySelector(".workspace-breadcrumb")!;
    await waitFor(() => expect(crumb.textContent).toBe("server/alpha/main"));
    fireEvent.keyDown(window, { key: ";", code: "Semicolon", metaKey: true });
    const floating = within(await screen.findByRole("dialog", { name: "Chat" }));
    expect(floating.getByText("alpha · ⎇ main")).toBeTruthy();
    fireEvent.mouseDown(second);
    expect(crumb.textContent).toBe("server/beta/fix");
    expect(floating.getByText("beta · ⎇ fix")).toBeTruthy();
    expect(sidebarSession("alpha").getAttribute("aria-current")).toBe("true");
    const input = floating.getByRole("textbox");
    fireEvent.change(input, { target: { value: "Review" } });
    const send = floating.getByRole("button", { name: "发送" });
    await waitFor(() => expect(send.hasAttribute("disabled")).toBe(false));
    fireEvent.click(send);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(dailyChatChannels.createAndSend,
      expect.objectContaining({ text: "[Current workspace context: server / beta (branch: fix)]\n\nReview" })));
  });

  it("keeps one host / repo / branch breadcrumb and flips one icon button in place with ⇧⌘J", async () => {
    const host = snapshot.hosts[0]!;
    const session = { ...host.sessions[0]!, agentType: "codex", provider: "tmux" as const };
    const cwd = session.cwd!;
    const overview: WorktreeOverview = {
      hostId: session.hostId, directories: { [cwd]: { repo: cwd, worktree: cwd } }, checkedAt: 1,
      repos: [{ path: cwd, worktrees: [{ path: cwd, branch: "feature/ui", main: true, bare: false, locked: false, prunable: false, moshi: false }] }],
    };
    const chat: StructuredChatSummary = {
      id: "flip-chat", title: "Review", hostId: session.hostId, cwd, agent: "codex", status: "idle", createdAt: host.host.createdAt,
    };
    const invoke = stubBridge((channel) => {
      if (channel === worktreeChannels.overview) return overview;
      if (channel === ipcChannels.structuredChatList) return [chat];
      if (channel === ipcChannels.structuredChatSnapshot) return {
        chatId: chat.id, version: 1, snapshot: { agent: chat.agent, status: "idle", hasEarlier: false, events: [] },
      };
      if (channel === handoffChannels.handoff) return { targetMode: "terminal", session };
    }, { ...snapshot, hosts: [{ ...host, sessions: [session] }] });
    Object.assign(window.moshi, { onStructuredChat: () => () => undefined });
    render(<App />);
    fireEvent.click(await sidebar().findByRole("button", { name: "Review" }));
    const chatBox = within(await screen.findByRole("region", { name: "聊天" })).getByRole("textbox");
    const bar = document.querySelector<HTMLElement>(".workspace .workspace__titlebar")!;
    const crumb = bar.querySelector(".workspace-breadcrumb")!;
    await waitFor(() => expect(crumb.textContent).toBe("server/alpha/feature/ui"));
    const flip = within(bar).getByRole("button", { name: "切到终端" });
    expect(flip.textContent).toBe("");
    expect(flip.querySelector("svg")).toBeTruthy();
    expect(within(bar).getAllByRole("button", { name: /切到终端|切回对话/ })).toHaveLength(1);
    fireEvent.keyDown(chatBox, { key: "J", code: "KeyJ", shiftKey: true, metaKey: true });
    await screen.findByText("connection-session-a");
    expect(invoke).toHaveBeenCalledWith(handoffChannels.handoff, { source: { kind: "chat", id: chat.id }, targetMode: "terminal" });
    expect(within(bar).getByRole("button", { name: "切回对话" })).toBe(flip);
    expect(flip.textContent).toBe("");
    expect(within(bar).getAllByRole("button", { name: /切到终端|切回对话/ })).toHaveLength(1);
    expect(bar.querySelector(".workspace-breadcrumb")).toBe(crumb);
    expect(bar.querySelector(".workspace__titlebar-actions")?.textContent).toBe("");
    expect(bar.parentElement?.querySelectorAll(":scope > .workspace__titlebar")).toHaveLength(1);
    expect(document.querySelector(".workspace__tabs, .workspace__segmented, .terminal-workspace .pane-head")).toBeNull();
  });

  it("hides the classic status bar by default and restores it with showClassicStatusBar", async () => {
    stubBridge();
    const app = render(<App />);
    await findSidebarSession("alpha");
    expect(screen.queryByRole("contentinfo", { name: "状态栏" })).toBeNull();
    app.unmount();
    enableClassicStatusBar();
    render(<App />);
    const bar = await screen.findByRole("contentinfo", { name: "状态栏" });
    expect(bar.closest(".hub-layout--classic-status-bar")).toBeTruthy();
  });

  it("shows a local profile by default and updates the sidebar immediately when editing the display name", async () => {
    stubBridge();
    Object.assign(window.moshi, { localUser: "unix-user" });
    render(<App />);
    await findSidebarSession("alpha");
    expect(sidebar().getByRole("button", { name: "本地用户" })).toBe(accountButton());
    expect(accountButton().textContent).not.toContain("unix-user");

    chooseAccountItem("设置");
    const settings = await screen.findByRole("dialog", { name: "设置" });
    const pages = within(settings).getByRole("navigation", { name: "设置页面" });
    fireEvent.click(within(pages).getByRole("button", { name: "个人资料" }));
    const name = await within(settings).findByRole("textbox", { name: "用户名" });
    fireEvent.change(name, { target: { value: "小雨" } });
    expect(sidebar().getByRole("button", { name: "小雨" })).toBe(accountButton());
    expect(loadDisplaySettings().profileDisplayName).toBe("小雨");
    fireEvent.change(name, { target: { value: "" } });
    expect(sidebar().getByRole("button", { name: "本地用户" })).toBe(accountButton());
  });

  it("opens quota without provider data and full-screen Settings from the account menu, with an unbadged back button", async () => {
    stubBridge();
    render(<App />);
    await findSidebarSession("alpha");
    const quota = sidebar().getByRole("button", { name: "模型额度与主机健康" });
    expect(quota.querySelector("[data-quota-ring-count='0']")).toBeTruthy();
    expect(quota.querySelectorAll("[data-quota-provider]")).toHaveLength(0);
    fireEvent.click(quota);
    const popover = screen.getByRole("dialog", { name: "使用量与代理额度" });
    expect(quota.getAttribute("aria-controls")).toBe(popover.id);
    fireEvent.click(quota);
    expect(popover.isConnected).toBe(false);

    fireEvent.click(accountButton());
    const menu = screen.getByRole("menu", { name: "账户与设置" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "设置" }));
    const settings = await screen.findByRole("dialog", { name: "设置" });
    expect(menu.isConnected).toBe(false);
    expect(settings.classList.contains("settings-screen")).toBe(true);
    expect(settings.getAttribute("aria-modal")).toBe("true");
    const back = within(settings).getByRole("button", { name: "返回应用" });
    expect(back.querySelector("kbd")).toBeNull();
    expect(back.textContent).not.toMatch(/Esc/i);
    fireEvent.keyDown(settings, { key: "Escape" });
    await waitFor(() => expect(settings.isConnected).toBe(false));
  });

  it.each([
    ["⌘;", { key: ";", code: "Semicolon", metaKey: true }],
    ["⌥Space", { key: " ", code: "Space", altKey: true }],
  ] as const)("toggles global floating Chat with %s and suppresses it in Settings", async (_, shortcut) => {
    stubBridge();
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    await screen.findByText("connection-session-a");
    fireEvent.keyDown(window, shortcut);
    const floating = await screen.findByRole("dialog", { name: "Chat" });
    expect(floating.closest(".workspace")).toBeNull();
    fireEvent.click(sidebarSession("beta"));
    await screen.findByText("connection-session-b");
    expect(screen.getByRole("dialog", { name: "Chat" })).toBe(floating);
    fireEvent.keyDown(window, shortcut);
    await waitFor(() => expect(floating.isConnected).toBe(false));

    chooseAccountItem("设置");
    const settings = await screen.findByRole("dialog", { name: "设置" });
    fireEvent.keyDown(settings, shortcut);
    expect(document.querySelector(".floating-chat")).toBeNull();
    fireEvent.keyDown(settings, { key: "Escape" });
    await waitFor(() => expect(settings.isConnected).toBe(false));
    expect(screen.queryByRole("dialog", { name: "Chat" })).toBeNull();
  });

  it("invalidates an in-flight document read when its workbench tab closes", async () => {
    const ops = vi.spyOn(remoteWorkbench, "useRemoteWorkbenchOps");
    let finish!: (result: unknown) => void;
    const read = new Promise((resolve) => { finish = resolve; });
    const invoke = stubBridge((channel) => channel === ipcChannels.remoteFileRead ? read : undefined);
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    await screen.findByText("connection-session-a");
    act(() => ops.mock.results.at(-1)!.value.openFileAtLine("host-1", "/repo/pending.txt"));
    const tab = await screen.findByRole("tab", { name: /pending\.txt/ });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.remoteFileRead, { hostId: "host-1", path: "/repo/pending.txt" }));
    const { documentRequestSequence } = ops.mock.calls.at(-1)![0];
    expect(documentRequestSequence.current.size).toBe(1);
    fireEvent(tab.closest(".workbench-tab")!, new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    await act(async () => { finish({ kind: "text", content: "late file" }); await read; });
    expect(screen.queryByRole("tab", { name: /pending\.txt/ })).toBeNull();
    expect(documentRequestSequence.current.size).toBe(0);
  });

  it("syncs voice companion focus between sessions without closing the companion or cancelling the call", async () => {
    const state = { ...closedCompanion, open: true, callActive: true, pendingApprovalCount: 3 };
    const invoke = stubBridge((channel) => channel === voiceCompanionChannels.getState ? state : undefined);
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    await screen.findByText("connection-session-a");
    expect(invoke).toHaveBeenCalledWith(voiceCompanionChannels.getState, undefined);
    const voice = sidebar().getByRole("button", { name: "语音聊天", pressed: true });
    expect(voice.title).toContain("⌘⇧Space");
    expect(voice.textContent).toBe("3");
    const lastFocus = () => invoke.mock.calls.filter(([channel]) => channel === voiceCompanionChannels.updateFocus).at(-1)?.[1];
    expect(lastFocus()).toEqual({
      kind: "session", hostId: "host-1", hostName: "server", sessionId: "session-a", sessionName: "alpha",
      title: "alpha", agent: "ccmux", projectPath: "/srv/alpha", updatedAt: expect.any(String),
    });
    fireEvent.click(sidebarSession("beta"));
    await screen.findByText("connection-session-b");
    expect(lastFocus()).toMatchObject({ kind: "session", sessionId: "session-b", sessionName: "beta", projectPath: "/srv/beta" });
    expect(voice.classList.contains("sidebar-footer__voice-btn--live")).toBe(true);
    expect(invoke.mock.calls.some(([channel]) => channel === voiceChannels.localCancel || channel === voiceCompanionChannels.close)).toBe(false);
  });

  it("reflects live voice updates and opens and hides the desktop orb independently of floating Chat", async () => {
    const orb = { ...closedCompanion, open: true, mode: "orb" as const };
    const invoke = stubBridge((channel) => {
      if (channel === voiceCompanionChannels.open) return orb;
      if (channel === voiceCompanionChannels.close) return { ...orb, open: false };
      return undefined;
    });
    let change!: (state: VoiceCompanionState) => void;
    const offChanged = vi.fn();
    window.moshi.onVoiceCompanionChanged = (listener) => { change = listener; return offChanged; };
    const { unmount } = render(<App />);
    await expectHomeComposer();
    act(() => change({ ...closedCompanion, open: true, callActive: true, pendingApprovalCount: 14 }));
    const voice = sidebar().getByRole("button", { name: "语音聊天", pressed: true });
    expect(voice.textContent).toBe("9+");
    expect(voice.title).toContain("14");
    expect(voice.classList.contains("sidebar-footer__voice-btn--live")).toBe(true);

    chooseAccountItem("桌面悬浮语音球");
    expect(invoke).toHaveBeenCalledWith(voiceCompanionChannels.open, { mode: "orb" });
    await waitFor(() => expect(voice.textContent).toBe(""));
    chooseAccountItem("隐藏桌面悬浮语音球");
    expect(invoke).toHaveBeenCalledWith(voiceCompanionChannels.close, undefined);
    expect(await sidebar().findByRole("button", { name: "语音聊天", pressed: false })).toBe(voice);
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    expect(screen.getByRole("menuitemcheckbox", { name: /浮动 Chat 窗口/, checked: false })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(invoke.mock.calls.some(([channel]) => channel === voiceCompanionChannels.toggle)).toBe(false);
    unmount();
    expect(offChanged).toHaveBeenCalledOnce();
  });

  it("opens the expanded voice companion from the palette and plugin settings without replacing New Session", async () => {
    const invoke = stubBridge((channel) => channel === voiceCompanionChannels.open ? { ...closedCompanion, open: true } : undefined);
    let requestSettings!: () => void;
    const offSettings = vi.fn();
    window.moshi.onVoiceCompanionOpenSettings = (listener) => { requestSettings = listener; return offSettings; };
    const { unmount } = render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    await screen.findByText("connection-session-a");

    const newSession = sidebar().getByRole("button", { name: "新建任务" });
    fireEvent.click(newSession);
    const composer = await screen.findByRole("region", { name: "新建会话" });
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const input = within(screen.getByRole("dialog", { name: "命令" })).getByRole("combobox");
    fireEvent.change(input, { target: { value: "语音聊天" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(invoke).toHaveBeenCalledWith(voiceCompanionChannels.open, { mode: "expanded" });
    await sidebar().findByRole("button", { name: "语音聊天", pressed: true });
    expect(screen.getByRole("region", { name: "新建会话" })).toBe(composer);

    act(() => requestSettings());
    const settings = await screen.findByRole("dialog", { name: "设置" });
    const nav = within(settings).getByRole("navigation", { name: "设置页面" });
    expect(within(nav).getByRole("button", { name: "插件" }).getAttribute("aria-current")).toBe("page");
    expect(within(settings).getByRole("heading", { name: /^语音助手/ })).toBeTruthy();
    expect(within(settings).getByRole("switch", { name: "Gemini Live（灰度）" })).toBeTruthy();

    fireEvent.click(within(settings).getByRole("button", { name: "打开语音助手" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull());
    expect(invoke.mock.calls.filter(([channel]) => channel === voiceCompanionChannels.open)).toEqual([
      [voiceCompanionChannels.open, { mode: "expanded" }],
      [voiceCompanionChannels.open, { mode: "expanded" }],
    ]);
    expect(screen.queryByRole("region", { name: "语音讨论" })).toBeNull();
    expect(screen.getByRole("region", { name: "新建会话" })).toBe(composer);
    unmount();
    expect(offSettings).toHaveBeenCalledOnce();
  });

  it("omits voice controls and focus updates when the plugin is disabled", async () => {
    window.localStorage.setItem(CODE_EDITOR_SETTINGS_STORAGE_KEY, JSON.stringify({ voicePluginEnabled: false }));
    const invoke = stubBridge();
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    await screen.findByText("connection-session-a");
    expect(screen.queryByRole("button", { name: "语音聊天" })).toBeNull();
    fireEvent.click(accountButton());
    expect(screen.getByRole("menuitem", { name: "浮动 Chat 窗口" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: /桌面悬浮语音球/ })).toBeNull();
    expect(invoke.mock.calls.some(([channel]) => channel === voiceCompanionChannels.updateFocus)).toBe(false);
  });

  it("opens Autopilot from Bot, synchronizes run selection both ways and handles repeated create requests", async () => {
    const review: AutopilotRun = {
      id: "review",
      projectId: "project",
      title: "检查变更",
      goal: "Review changes",
      kind: "general",
      trigger: "manual",
      readOnly: true,
      backend: "codex",
      state: "inbox_ready",
      rounds: 1,
      maxRounds: 3,
      verifyRetries: 0,
      maxVerifyRetries: 1,
      reviewRetries: 0,
      maxReviewRetries: 1,
      unread: false,
      createdAt: "2026-11-25T10:00:00Z",
      updatedAt: "2026-11-25T10:00:00Z",
    };
    const runs: AutopilotRun[] = [review, { ...review, id: "build", title: "检查构建", state: "running" }];
    stubBridge((channel, payload) => {
      if (channel === "bot:snapshot") return { bots: [], conversations: [] };
      if (channel === autopilotChannels.snapshot) {
        return {
          projects: [],
          forges: [],
          loops: [],
          runs,
          openDecisions: [],
          openApprovals: [],
          settings: defaultAutopilotSettings,
          backends: [],
        };
      }
      if (channel === autopilotChannels.runDetail) {
        const run = runs.find((item) => item.id === payload);
        return { run, events: [], findings: [], decisions: [], approvals: [], comments: [], subWorkers: [] };
      }
      return undefined;
    });
    render(<App />);
    fireEvent.click(sidebar().getByRole("button", { name: "Bot" }));
    expect(sidebar().queryByRole("button", { name: "检查构建 执行中" })).toBeNull();
    fireEvent.click(sidebar().getByRole("button", { name: "Autopilot" }));
    const build = await sidebar().findByRole("button", { name: "检查构建 执行中" });
    fireEvent.click(build);
    await screen.findByRole("heading", { name: "检查构建" });
    expect(build.getAttribute("aria-current")).toBe("true");

    const inbox = screen.getByRole("region", { name: "Review 收件箱" });
    fireEvent.click(within(inbox).getByRole("button", { name: /检查变更/ }));
    expect(sidebar().getByRole("button", { name: "检查变更 待 Review" }).getAttribute("aria-current")).toBe("true");
    expect(build.hasAttribute("aria-current")).toBe(false);
    fireEvent.click(sidebar().getByRole("button", { name: "Bot" }));
    for (let request = 0; request < 2; request++) {
      fireEvent.click(sidebar().getByRole("button", { name: "新建 Autopilot 任务" }));
      const dialog = await screen.findByRole("dialog", { name: "新建自治任务" });
      expect(sidebar().getByRole("button", { name: "Autopilot" }).getAttribute("aria-current")).toBe("page");
      fireEvent.click(dialog);
      expect(screen.queryByRole("dialog", { name: "新建自治任务" })).toBeNull();
    }
  });

  it.each([
    { view: "project terminal", area: ".workspace .workspace__titlebar" },
    { view: "empty Bot", nav: undefined, area: ".bot-workspace__empty-header" },
    { view: "Autopilot", nav: "Autopilot", area: ".ap-rail__header" },
    { view: "Workspace Board", nav: "工作区看板", area: ".wb-header" },
  ])("collapses and restores the sidebar from $view", async ({ view, nav, area }) => {
    stubBridge((channel) => {
      if (channel === "bot:snapshot") return { bots: [], conversations: [] };
      if (channel === "autopilot:snapshot") return { projects: [], forges: [], loops: [], runs: [], openDecisions: [], openApprovals: [], settings: {}, backends: [] };
      return undefined;
    });
    if (view === "empty Bot") window.localStorage.setItem("moshi-hub.experience-mode", "bot");
    render(<App />);
    if (nav === "Autopilot") fireEvent.click(sidebar().getByRole("button", { name: "Bot" }));
    if (nav) fireEvent.click(await sidebar().findByRole("button", { name: nav }));
    if (view === "project terminal") {
      fireEvent.click(await findSidebarSession("alpha"));
      await screen.findByText("connection-session-a");
    }
    const panel = await screen.findByRole("region", { name: "侧栏" });
    const shell = panel.closest(".hub-sidebar-shell")!;
    const sidebarList = panel.querySelector(".session-hub__list")!;
    const botList = panel.querySelector(".sidebar-section__bots");
    const botActions = panel.querySelector(".sidebar-bots-subview .sidebar-section__actions");
    if (view === "empty Bot" || view === "Autopilot") {
      expect(botList).toBeTruthy();
      expect(botActions).toBeTruthy();
    }
    const collapse = within(panel).getByRole("button", { name: "隐藏侧栏" });
    const inertOnBlur = vi.fn(() => shell.hasAttribute("inert"));
    collapse.addEventListener("blur", inertOnBlur);
    const restore = collapseSidebarFromHeader(area);

    expect(inertOnBlur).toHaveReturnedWith(false);
    expect(shell.closest(".hub-layout--sidebar-hidden")).toBeTruthy();
    expect(shell.getAttribute("aria-hidden")).toBe("true");
    expect(shell.hasAttribute("inert")).toBe(true);
    expect(screen.queryByRole("navigation", { name: "主导航" })).toBeNull();
    expect(screen.queryByRole("region", { name: "侧栏" })).toBeNull();

    fireEvent.click(restore);
    const reopenedCollapse = within(panel).getByRole("button", { name: "隐藏侧栏" });
    expect(screen.getAllByRole("button", { name: /^(显示|隐藏)侧栏$/ })).toEqual([reopenedCollapse]);
    expect(document.querySelector(".workspace__sidebar-toggle")).toBeNull();
    expect(document.activeElement).toBe(reopenedCollapse);
    expect(shell.closest(".hub-layout--sidebar-hidden")).toBeNull();
    expect(shell.getAttribute("aria-hidden")).toBe("false");
    expect(shell.hasAttribute("inert")).toBe(false);
    expect(shell.children).toHaveLength(1);
    expect(panel.querySelector(".session-hub__list")).toBe(sidebarList);
    expect(shell.lastElementChild).toBe(screen.getByRole("region", { name: "侧栏" }));
    expect(panel.querySelector(".sidebar-section__bots")).toBe(botList);
    expect(panel.querySelector(".sidebar-bots-subview .sidebar-section__actions")).toBe(botActions);
  });

  it("resizes by total width and releases an in-progress pointer capture on collapse", async () => {
    vi.stubGlobal("innerWidth", 1400);
    stubBridge();
    render(<App />);
    const separator = await screen.findByRole("separator", { name: "调整侧栏宽度" });
    const layout = separator.closest<HTMLElement>(".hub-layout")!;
    const setPointerCapture = vi.fn();
    const releasePointerCapture = vi.fn();
    Object.assign(separator, { setPointerCapture, hasPointerCapture: () => true, releasePointerCapture });
    const pointer = (type: string, clientX: number): void => {
      const event = new MouseEvent(type, { clientX, button: 0, bubbles: true });
      Object.defineProperty(event, "pointerId", { value: 1 });
      fireEvent(separator, event);
    };

    pointer("pointerdown", 284);
    pointer("pointermove", 340);
    expect(layout.style.getPropertyValue("--sidebar-panel-width")).toBe("340px");
    pointer("pointerup", 350);
    expect(layout.style.getPropertyValue("--sidebar-width")).toBe("350px");
    expect(window.localStorage.getItem("moshi-hub.sidebar-panel-width")).toBe("350");
    expect(releasePointerCapture).toHaveBeenCalledWith(1);

    pointer("pointerdown", 350);
    expect(layout.classList.contains("hub-layout--resizing")).toBe(true);
    fireEvent.click(sidebar().getByRole("button", { name: "隐藏侧栏" }));
    expect(layout.classList.contains("hub-layout--resizing")).toBe(false);
    expect(setPointerCapture).toHaveBeenCalledTimes(2);
    expect(releasePointerCapture).toHaveBeenCalledTimes(2);
    pointer("pointerup", 400);
    expect(window.localStorage.getItem("moshi-hub.sidebar-panel-width")).toBe("350");

    // The final pointerup can return to the committed width without a matching move.
    fireEvent.click(screen.getByRole("button", { name: "显示侧栏" }));
    pointer("pointerdown", 350);
    pointer("pointermove", 420);
    pointer("pointerup", 350);
    expect(layout.style.getPropertyValue("--sidebar-width")).toBe("350px");
    expect(layout.style.getPropertyValue("--sidebar-panel-width")).toBe("350px");
  });

  it.each([
    ["project-codex", "tmux", {}, "codex"],
    ["project-claude", "moshi", {}, "claude"],
    ["project-antigravity", "tmux", {}, "antigravity"],
    ["plain", "tmux", { currentCommand: "codex-aarch64-apple-darwin" }, "codex"],
    ["legacy-codex", "moshi", { agentType: "claude" }, "claude"],
    ["ordinary-shell", "tmux", {}, undefined],
    ["custom-name-codex", "tmux", { currentCommand: "zsh" }, undefined],
  ])("persists discovered Agent identity when attaching %s (%s)", async (name, backend, metadata, agentType) => {
    const host = snapshot.hosts[0];
    const attached = { ...host.sessions[0], id: "attached", provider: backend, remoteSessionId: name, cwd: "/srv" };
    const invoke = stubBridge((channel) => {
      if (channel === ipcChannels.sidebarProjectsGet) return { directories: [], expanded: ["host:host-1"] };
      if (channel === ipcChannels.tmuxList) return [{ name, backend, windows: 1, attachedClients: 0, cwd: "/srv", ...metadata }];
      if (channel === ipcChannels.sessionCreate) return {
        ...snapshot, hosts: [{ ...host, sessions: [...host.sessions, attached] }], createdSessionId: attached.id,
      };
      return undefined;
    });
    render(<App />);
    await findSidebarSession("alpha");
    const page = await selectComposerServer();
    fireEvent.click(within(page).getByRole("button", { name: /会话选项/ }));
    fireEvent.click(within(screen.getByRole("menu", { name: "会话选项" })).getByRole("menuitem", { name: /接入已有会话/ }));
    fireEvent.click(await screen.findByRole("button", { name: `接入 ${name}` }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.sessionCreate, {
      hostId: "host-1", kind: backend, name, tmuxTarget: name, cwd: "/srv", ...(agentType ? { agentType } : {}),
    }));
    await screen.findByText("connection-attached");
    expect(screen.queryByRole("region", { name: "新建会话" })).toBeNull();
  });

  describe("local workspaces", () => {
    const empty = { ...snapshot, hosts: [] };
    const localInput = {
      displayName: "local", address: "127.0.0.1", sshPort: 22, username: "alex",
      authKind: "ssh-agent", preferredTransport: "ssh", sessionKeeper: "daemon",
    } as const;
    const host = { ...snapshot.hosts[0].host, ...localInput, id: "local-1" };
    const local = { host, runtimeState: "online" as const, sessions: [] };
    const directory = "/Users/alex/work/demo";

    describe("cloud sessions", () => {
      const mac = { ...local, host: { ...host, displayName: "My Mac" } };
      const project = { id: "cp_elo", name: "ELO", repo: "org/ELO", codexEnvId: "env-42", agyProject: "project-7", createdAt: "", updatedAt: "" };
      const identity = { projectId: project.id, projectName: project.name, repo: project.repo };
      const codex: SessionRecord = {
        id: "cloud-codex", hostId: host.id, provider: "moshi", agentType: "codex", cwd: directory,
        displayName: "Build", remoteSessionId: "local-pty", runtimeState: "working",
        cloud: { provider: "codex", envId: "env-42", threadId: "thread-01" },
      };
      const agy: SessionRecord = {
        ...codex, id: "cloud-agy", agentType: "antigravity", displayName: "Review", remoteSessionId: "local-pty-2",
        cloud: { provider: "agy", requestedProject: "project-7" },
      };
      const overview: WorktreeOverview = {
        hostId: host.id, checkedAt: 1, directories: { [directory]: { repo: directory, worktree: directory } },
        repos: [{ path: directory, worktrees: [{
          path: directory, branch: "local-only", main: true, bare: false, locked: false, prunable: false, moshi: false,
        }] }],
      };

      afterEach(() => {
        act(() => {
          resetToasts();
          setChatSettings({ ...defaultChatSettings, agents: {} });
        });
      });

      async function chooseCloud(provider: "Codex" | "AGY") {
        const page = await expectHomeComposer();
        fireEvent.click(within(page).getByRole("button", { name: /此计算机/ }));
        fireEvent.click(screen.getByRole("menuitem", { name: /^云端/ }));
        fireEvent.click(screen.getByRole("menuitemradio", { name: `${provider} 云端` }));
        return within(page);
      }

      it.each(["Codex", "AGY"] as const)("opens %s Cloud in a terminal even when chat is the default", async (provider) => {
        const isCodex = provider === "Codex";
        const session: SessionRecord = {
          ...(isCodex ? codex : agy), cwd: undefined,
          cloud: isCodex ? { ...identity, provider: "codex", envId: "env-42", threadId: "thread-01" } : { ...identity, provider: "agy", requestedProject: "project-7" },
        };
        const agent = isCodex ? "codex" : "antigravity";
        const cloud = isCodex ? { provider: "codex", projectId: project.id } : { provider: "agy", projectId: project.id, project: "project-7" };
        const prompt = "Review this change\nKeep the test cases.";
        const launchError = isCodex ? "Waiting for setup confirmation" : "Project Not Found";
        const path = "/Users/alex/staged/my shot.png";
        setGlobalChatSurface("chat");
        expect(newSessionView(agent)).toBe("chat");
        let reconnectLaunch = "busy";
        const invoke = stubBridge((channel) => {
          if (channel === cloudChannels.reconnect) return { sessionId: session.id, launch: reconnectLaunch };
          if (channel === cloudChannels.projectsList) return [project];
          if (channel === cloudChannels.codexStatus) return { ready: true, cliInstalled: true, supportsCloudFlag: true, authKind: "chatgpt" };
          if (channel === cloudChannels.agyStatus) return { ready: true, cliInstalled: true, supportsRemoteAgentFlag: true, authKind: "google-account" };
          if (channel === ipcChannels.sessionStageImage) return path;
          if (channel === ipcChannels.sessionStart) return {
            ...snapshot, hosts: [{ ...mac, sessions: [session] }], startedSessionId: session.id, launch: "sent", launchError,
          };
          if (channel === worktreeChannels.overview) return overview;
        }, { ...snapshot, hosts: [mac] });
        Object.assign(window.moshi, { localUser: host.username });
        render(<App />);
        const page = await chooseCloud(provider);
        await page.findByText("已就绪");
        fireEvent.click(page.getByRole("button", { name: isCodex ? "默认环境" : "默认项目" }));
        fireEvent.click(await page.findByRole("menuitemradio", { name: /ELO org\/ELO/ }));
        const box = page.getByRole("textbox", { name: /第一条消息/ });
        fireEvent.change(box, { target: { value: prompt } });
        if (isCodex) {
          vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:cloud", revokeObjectURL: vi.fn() }));
          const image = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "shot.png", { type: "image/png" });
          fireEvent.paste(box, { clipboardData: { files: [image], types: ["Files"], getData: () => "" } });
          await page.findByAltText("shot.png");
        }
        fireEvent.click(page.getByRole("button", { name: "开始任务" }));
        await screen.findByText(`connection-${session.id}`);
        expect(invoke).not.toHaveBeenCalledWith(ipcChannels.structuredChatCreate, expect.anything());
        expect(invoke).toHaveBeenCalledWith(ipcChannels.sessionStart, expect.objectContaining({
          hostId: host.id, agent, prompt, directory: undefined, cloud, ...(isCodex ? { imagePaths: [path] } : {}),
        }));
        if (isCodex) expect(invoke).toHaveBeenCalledWith(ipcChannels.sessionStageImage, { hostId: host.id, data: "iVBORw==" });
        else expect(invoke).not.toHaveBeenCalledWith(ipcChannels.sessionStageImage, expect.anything());
        const bar = within(document.querySelector<HTMLElement>(".workspace .workspace__titlebar")!);
        expect(bar.getByText(`My Mac · ${provider} 云端`)).toBeTruthy();
        expect(bar.getByText("ELO").className).toBe("workspace-breadcrumb__repo");
        expect(bar.getByText(isCodex ? "env-42" : /目标 project-7/)).toBeTruthy();
        expect(bar.queryByText(/local-only/)).toBeNull();
        expect(bar.queryByRole("button", { name: "切回对话" })).toBeNull();
        const notice = await screen.findByRole("alert");
        expect(notice.textContent).toContain("终端已启动，但首条消息未发送");
        expect(notice.textContent).toContain(launchError);
        if (!isCodex) expect(notice.textContent).toContain("确认云端项目");
        fireEvent.click(within(notice).getByRole("button", { name: "复制首条消息" }));
        expect(invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, { text: prompt });
        expect(window.moshi.send).not.toHaveBeenCalledWith(ipcChannels.terminalWrite, expect.anything());
        if (isCodex) {
          const reconnect = () => fireEvent.click(screen.getByRole("button", { name: "重新连接云端" }));
          reconnect();
          await screen.findByText("云端重连未完成");
          expect(notice.isConnected).toBe(true);
          reconnectLaunch = "sent";
          reconnect();
          await screen.findByText("已发送云端重连请求，请查看终端");
        } else {
          fireEvent.click(within(notice).getByRole("button", { name: "关闭提示" }));
        }
        expect(notice.isConnected).toBe(false);
      });

      it("groups desktop and mobile sessions by cloud ID regardless of provider or cwd, separate from the linked checkout", async () => {
        const sessions: SessionRecord[] = [
          { ...codex, cloud: { provider: "codex", ...identity } },
          { ...agy, cwd: undefined, cloud: { provider: "agy", projectId: project.id, repo: project.repo } },
          { ...agy, id: "other", cwd: undefined, displayName: "Other", remoteSessionId: "other-pty",
            cloud: { provider: "agy", projectId: "cp_other", repo: "apache/cloudberry" } },
          { ...codex, id: "local", displayName: "Local", remoteSessionId: "local", cloud: undefined },
        ];
        stubBridge((channel) => {
          if (channel === ipcChannels.sidebarProjectsGet) return { directories: [], expanded: [] };
          if (channel === worktreeChannels.overview) return overview;
        }, { ...snapshot, hosts: [{ ...mac, sessions }] });
        Object.assign(window.moshi, { localUser: host.username });
        render(<App />);
        const toggle = await sidebar().findByRole("button", { name: "ELO · 云端项目" });
        const group = toggle.closest(".flat-project-group")!;
        expect(group.querySelectorAll(".flat-project-row")).toHaveLength(2);
        expect(group.contains(sidebarSession("Build"))).toBe(true);
        expect(group.contains(sidebarSession("Review"))).toBe(true);
        expect(group.contains(sidebarSession("Other"))).toBe(false);
        expect(group.contains(sidebarSession("Local"))).toBe(false);
        expect(group.querySelector(".flat-project-group__add, .flat-project-row__branch")).toBeNull();
        expect(toggle.draggable).toBe(false);
        fireEvent.contextMenu(toggle);
        expect(screen.queryByRole("menuitem", { name: /在这里新建会话|移除项目/ })).toBeNull();
        fireEvent.click(toggle);
        expect(group.querySelector(".flat-project-row")).toBeNull();
        fireEvent.click(toggle);
        fireEvent.click(sidebarSession("Build"));
        await screen.findByText("connection-cloud-codex");
        const crumb = document.querySelector(".workspace-breadcrumb")!;
        expect(crumb.querySelector(".workspace-breadcrumb__repo")?.textContent).toBe("ELO");
        expect(crumb.querySelector(".workspace-breadcrumb__branch")).toBeNull();
        fireEvent.click(sidebarSession("Other"));
        await screen.findByText("connection-other");
        expect(crumb.querySelector(".workspace-breadcrumb__repo")?.textContent).toBe("apache/cloudberry");
        expect(crumb.textContent).toContain("My Mac · AGY 云端");
      });

      it("gates cloud pane actions and image paste by the focused session, retaining local actions", async () => {
        const native = { ...codex, id: "native", remoteSessionId: "native-pty", displayName: "Local", cloud: undefined };
        const linked: SessionRecord = { ...codex, cloud: { provider: "codex", ...identity, threadId: "thread-01" } };
        const invoke = stubBridge((channel) => {
          if (channel === ipcChannels.terminalLayoutsGet) return { [native.id]: {
            root: { type: "split", direction: "vertical", first: { type: "leaf", leafId: native.id }, second: { type: "leaf", leafId: codex.id } },
            activeLeafId: native.id,
          } };
          if (channel === worktreeChannels.overview) return overview;
          if (channel === cloudChannels.reconnect) return { sessionId: codex.id, launch: "sent" };
        }, { ...snapshot, hosts: [{ ...mac, sessions: [native, linked] }] });
        Object.assign(window.moshi, { localUser: host.username });
        render(<App />);
        fireEvent.click(await findSidebarSession("Local"));
        const nativePane = (await screen.findByText("connection-native")).closest("section")!;
        const cloudPane = (await screen.findByText("connection-cloud-codex")).closest("section")!;
        const crumb = document.querySelector(".workspace-breadcrumb")!;
        await waitFor(() => expect(crumb.textContent).toContain("local-only"));
        expect(within(nativePane).getByRole("button", { name: "在聊天里继续" })).toBeTruthy();
        expect(within(cloudPane).queryByRole("button", { name: "在聊天里继续" })).toBeNull();
        expect(within(cloudPane).getByText("Codex 云端")).toBeTruthy();
        fireEvent.mouseDown(cloudPane);
        expect(crumb.textContent).toContain("My Mac · Codex 云端");
        expect(crumb.querySelector(".workspace-breadcrumb__branch")).toBeNull();
        expect(screen.queryByRole("button", { name: "切回对话" })).toBeNull();
        const input = cloudPane.querySelector("textarea")!;
        fireEvent.keyDown(input, { key: "J", code: "KeyJ", shiftKey: true, metaKey: true });
        expect(invoke).not.toHaveBeenCalledWith(handoffChannels.handoff, expect.anything());
        expect(fireEvent.paste(input)).toBe(false);
        expect(await screen.findByText(/云端沙箱无法读取本机图片路径/)).toBeTruthy();
        expect(fireEvent.paste(nativePane.querySelector("textarea")!)).toBe(true);
        fireEvent.click(within(cloudPane).getByRole("button", { name: "重新连接云端" }));
        expect(invoke).toHaveBeenCalledWith(cloudChannels.reconnect, { sessionId: codex.id });
        fireEvent.keyDown(window, { key: ";", code: "Semicolon", metaKey: true });
        const floating = await screen.findByRole("dialog", { name: "Chat" });
        expect(floating.querySelector(".floating-chat__context-pill")?.textContent).toBe("ELO");
      });

      it("shows the cloud actions, asks for a missing conversation ID, and warns before deleting", async () => {
        const invoke = stubBridge((channel) => {
          if (channel === cloudChannels.reconnect) return { sessionId: agy.id, launch: "busy", launchError: "Terminal busy" };
        }, { ...snapshot, hosts: [{ ...mac, sessions: [agy] }] });
        Object.assign(window.moshi, { localUser: host.username });
        render(<App />);
        const row = await findSidebarSession("Review");
        expect(within(row).getByText("AGY 云端")).toBeTruthy();
        fireEvent.contextMenu(row);
        expect(screen.queryByRole("menuitem", { name: /交给 Bot|在聊天里继续|删除会话和工作树/ })).toBeNull();
        fireEvent.click(screen.getByRole("menuitem", { name: "在网页端打开" }));
        expect(invoke).toHaveBeenCalledWith(ipcChannels.externalOpen, { url: "https://antigravity.google.com" });
        fireEvent.contextMenu(row);
        fireEvent.click(screen.getByRole("menuitem", { name: "重新连接云端" }));
        const dialog = within(screen.getByRole("dialog", { name: "重新连接云端" }));
        const id = dialog.getByRole("textbox", { name: "AGY 对话 ID" });
        fireEvent.change(id, { target: { value: "-invalid" } });
        expect(dialog.getByRole("button", { name: "重新连接" }).hasAttribute("disabled")).toBe(true);
        expect(invoke).not.toHaveBeenCalledWith(cloudChannels.reconnect, expect.anything());
        fireEvent.change(id, { target: { value: "conv-73" } });
        fireEvent.click(dialog.getByRole("button", { name: "重新连接" }));
        expect(invoke).toHaveBeenCalledWith(cloudChannels.reconnect, { sessionId: agy.id, remoteId: "conv-73" });
        expect(await screen.findByText("Terminal busy")).toBeTruthy();
        fireEvent.contextMenu(await findSidebarSession("Review"));
        fireEvent.click(screen.getByRole("menuitem", { name: "删除会话" }));
        const warning = screen.getByRole("dialog").textContent;
        expect(warning).toContain("只会关闭本机终端连接，不会停止远端云任务");
        expect(warning).toContain("官方网页端或移动端");
      });

      it("retains cloud restrictions and the English deletion warning for an unknown provider", async () => {
        const session: SessionRecord = { ...codex, cloud: { provider: "unknown" } };
        stubBridge(undefined, { ...snapshot, language: "en", hosts: [{ ...mac, sessions: [session] }] });
        render(<App />);
        const row = await findSidebarSession("Build");
        expect(within(row).getByText("Cloud")).toBeTruthy();
        fireEvent.contextMenu(row);
        expect(screen.queryByRole("menuitem", { name: /Continue in chat|Hand to Bot|Open on the web/ })).toBeNull();
        expect(screen.getByRole("menuitem", { name: "Reconnect to cloud" }).hasAttribute("disabled")).toBe(true);
        fireEvent.click(screen.getByRole("menuitem", { name: "Delete session" }));
        const warning = screen.getByRole("dialog").textContent;
        expect(warning).toContain("does not stop the remote cloud task");
        expect(warning).toContain("official web or mobile app");
      });

      it("badges both an individual cloud card and a cloud session nested in a workspace card", async () => {
        stubBridge((channel) => {
          if (channel === worktreeChannels.overview) return overview;
          if (channel === ipcChannels.sidebarProjectsGet) return {
            directories: [], expanded: [], workspaceBoardKeys: [worktreeKey(host.id, directory), sessionBoardKey(host.id, codex.id)],
          };
        }, { ...snapshot, hosts: [{ ...mac, sessions: [codex, agy] }] });
        render(<App />);
        fireEvent.click(await sidebar().findByRole("button", { name: "工作区看板" }));
        const board = await screen.findByRole("region", { name: "工作区看板" });
        await waitFor(() => expect(board.querySelector(".wb-card__header .cloud-session-badge")?.textContent).toBe("Codex 云端"));
        expect(within(board).getByRole("button", { name: "Build" }).textContent).not.toContain("local-only");
        expect(within(board).getByText("AGY 云端").closest(".wb-subrow")?.textContent).toContain("Review");
      });

      it("rejects a browser screenshot before staging or pasting into the cloud terminal", async () => {
        const listeners = new Set<(event: SurfaceWorkbenchEvent) => void>();
        const url = "https://example.com/preview";
        const invoke = stubBridge((channel) => {
          if (channel === surfaceChannels.tunnelResolve) return { originalUrl: url, targetUrl: url, tunneled: false, hostId: host.id };
          if (channel === surfaceChannels.codePopoutState) return { open: false };
          if (channel === ipcChannels.sessionStageImage) return "/Users/alex/staged/screenshot.png";
        }, { ...snapshot, hosts: [{ ...mac, sessions: [codex] }] });
        Object.assign(window.moshi, {
          localUser: host.username,
          onSurfaceWorkbench: (listener: (event: SurfaceWorkbenchEvent) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
        });
        render(<App />);
        fireEvent.click(await findSidebarSession("Build"));
        await screen.findByText("connection-cloud-codex");
        fireEvent.click(screen.getByRole("button", { name: "test-web-link" }));
        await waitFor(() => expect(document.querySelector("[data-surface-web-id]")).toBeTruthy());
        const id = document.querySelector<HTMLElement>("[data-surface-web-id]")!.dataset.surfaceWebId!;
        act(() => {
          for (const listener of listeners) listener({
            type: "web-element-picked", id, capture: {
              url, selector: "#submit", tagName: "button", textSnippet: "Submit", outerHtml: "<button>Submit</button>",
              computedStyles: {}, boundingBox: { x: 10, y: 10, width: 20, height: 20 },
              screenshotDataUrl: "data:image/png;base64,iVBORw==", capturedAt: host.createdAt,
            },
          });
        });
        fireEvent.click(await screen.findByRole("button", { name: "发送给 Agent" }));
        expect(await screen.findByText(/云端沙箱无法读取本机图片路径/)).toBeTruthy();
        expect(invoke).not.toHaveBeenCalledWith(ipcChannels.sessionStageImage, expect.anything());
        expect(invoke).not.toHaveBeenCalledWith(ipcChannels.agentPaste, expect.anything());
        expect(window.moshi.send).not.toHaveBeenCalledWith(ipcChannels.terminalWrite, expect.anything());
      });

      it("skips cloud sessions on sleep and explains what removing a mixed project would close", async () => {
        const linked = `${directory}-linked`;
        const native = { ...codex, id: "native", remoteSessionId: "native-pty", displayName: "Local", cloud: undefined };
        const remote = { ...agy, cwd: linked };
        const invoke = stubBridge((channel) => {
          if (channel === worktreeChannels.overview) return {
            ...overview, directories: { ...overview.directories, [linked]: { repo: directory, worktree: linked } },
            repos: [{ path: directory, worktrees: [
              ...overview.repos[0].worktrees,
              { path: linked, branch: "linked", main: false, bare: false, locked: false, prunable: false, moshi: true },
            ] }],
          };
          if (channel === ipcChannels.sidebarProjectsGet) return { directories: [], expanded: [] };
          if (channel === ipcChannels.terminalEndSession) return { ...snapshot, hosts: [{ ...mac, sessions: [codex, remote] }] };
        }, { ...snapshot, hosts: [{ ...mac, sessions: [native, codex, remote] }] });
        Object.assign(window.moshi, { localUser: host.username });
        render(<App />);
        fireEvent.contextMenu(await findSidebarSession("Review"));
        const linkedMenu = await screen.findByRole("menuitem", { name: "worktree 操作 · linked →" });
        expect(screen.queryByRole("menuitem", { name: /删除会话和工作树|交给 Bot|在聊天里继续/ })).toBeNull();
        fireEvent.click(linkedMenu);
        expect(screen.getByRole("menuitem", { name: "休眠" }).hasAttribute("disabled")).toBe(true);
        expect(screen.queryByRole("menuitem", { name: /交给 Bot/ })).toBeNull();
        const mainMenu = () => {
          fireEvent.contextMenu(sidebarSession("Local"));
          fireEvent.click(screen.getByRole("menuitem", { name: "worktree 操作 · local-only →" }));
        };
        mainMenu();
        fireEvent.click(screen.getByRole("menuitem", { name: "从 ELO 中移除项目" }));
        const sheet = await screen.findByRole("alertdialog");
        expect(within(sheet).getByText(/只会关闭本机终端连接，不会停止远端云任务/)).toBeTruthy();
        fireEvent.click(within(sheet).getByRole("button", { name: "取消" }));
        await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
        expect(invoke).not.toHaveBeenCalledWith(ipcChannels.terminalEndSession, expect.anything());
        mainMenu();
        fireEvent.click(screen.getByRole("menuitem", { name: "休眠" }));
        await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.sidebarProjectsSave, expect.objectContaining({
          sleepingWorktrees: [worktreeKey(host.id, directory)],
        })));
        expect(invoke.mock.calls.filter(([channel]) => channel === ipcChannels.terminalEndSession))
          .toEqual([[ipcChannels.terminalEndSession, { sessionId: native.id }]]);
      });
    });

    async function chooseWorkspaceAction(name: string): Promise<void> {
      fireEvent.click(await sidebar().findByRole("button", { name: "添加项目或任务" }));
      fireEvent.click(await screen.findByRole("menuitem", { name }));
    }

    it("adds the first local folder from Workspace + and opens the composer in that folder", async () => {
      const invoke = stubBridge((channel) => {
        if (channel === ipcChannels.localDirectoryPick) return `  ${directory}  `;
        if (channel === ipcChannels.hostSave) return { ...snapshot, hosts: [local] };
      }, empty);
      Object.assign(window.moshi, { localUser: host.username });
      render(<App />);
      await chooseWorkspaceAction("打开 / 添加本地文件夹…");

      await screen.findByRole("button", { name: "关闭（Esc）" });
      const page = screen.getByRole("region", { name: "新建会话" });
      expect(invoke).toHaveBeenCalledWith(ipcChannels.localDirectoryPick, undefined);
      expect(invoke).toHaveBeenCalledWith(ipcChannels.hostSave, localInput);
      expect(invoke).toHaveBeenCalledWith(ipcChannels.sidebarProjectsSave, expect.objectContaining({
        directories: [{ hostId: host.id, path: directory }],
      }));
      const folded = sidebar().queryByRole("button", { name: /展开其余.*静默项目/ });
      if (folded) fireEvent.click(folded);
      expect(sidebar().getByTitle(directory).textContent).toContain("demo");
      expect(within(page).getByRole("button", { name: /此计算机/ })).toBeTruthy();
      expect(page.querySelector(".new-session__project")?.getAttribute("title")).toContain(directory);
      expect(within(page).getByRole("textbox", { name: /第一条消息/ })).toBeTruthy();
      expect(invoke).not.toHaveBeenCalledWith(ipcChannels.sessionStart, expect.anything());
    });

    it("opens directly on the home composer with no hosts and creates this computer only when the task starts", async () => {
      const session = { ...snapshot.hosts[0].sessions[0], id: "first-task", hostId: host.id, provider: "moshi" };
      const invoke = stubBridge((channel) => {
        if (channel === ipcChannels.hostSave) return { ...snapshot, hosts: [local] };
        if (channel === ipcChannels.sessionStart) return {
          ...snapshot, hosts: [{ ...local, sessions: [session] }], startedSessionId: session.id, launch: "sent",
        };
      }, empty);
      Object.assign(window.moshi, { localUser: host.username });
      render(<App />);
      const page = await expectHomeComposer();
      expect(within(page).getByRole("button", { name: /此计算机/ })).toBeTruthy();
      expect(within(page).queryByRole("button", { name: "直接启动终端" })).toBeNull();
      expect(page.querySelectorAll(".fast-composer-footer__left .fast-composer-trigger")).toHaveLength(2);
      const prompt = "检查本机开发环境";
      fireEvent.change(within(page).getByRole("textbox", { name: /第一条消息/ }), { target: { value: prompt } });
      expect(invoke).not.toHaveBeenCalledWith(ipcChannels.hostSave, expect.anything());
      fireEvent.click(within(page).getByRole("button", { name: "开始任务" }));

      expect(await screen.findByText("connection-first-task")).toBeTruthy();
      expect(invoke).toHaveBeenCalledWith(ipcChannels.hostSave, localInput);
      expect(invoke).toHaveBeenCalledWith(ipcChannels.sessionStart, expect.objectContaining({ hostId: host.id, prompt }));
      expect(page.isConnected).toBe(false);
    });

    it("merges a local folder chosen in the composer with saved projects still loading", async () => {
      let finishLoading!: (state: SidebarProjectsState) => void;
      const loading = new Promise<SidebarProjectsState>((resolve) => { finishLoading = resolve; });
      const invoke = stubBridge((channel) => {
        if (channel === ipcChannels.sidebarProjectsGet) return loading;
        if (channel === ipcChannels.localDirectoryPick) return directory;
        if (channel === ipcChannels.hostSave) return { ...snapshot, hosts: [local] };
      }, empty);
      Object.assign(window.moshi, { localUser: host.username });
      render(<App />);
      fireEvent.click(await sidebar().findByRole("button", { name: "新建任务" }));
      const page = await screen.findByRole("region", { name: "新建会话" });
      fireEvent.click(within(page).getByRole("button", { name: "选择项目" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "新建项目" }));
      fireEvent.click(within(await screen.findByRole("dialog", { name: "创建项目" })).getByRole("button", { name: "添加文件夹" }));
      expect(await within(page).findByTitle(`local:${directory}`)).toBeTruthy();
      expect(invoke).not.toHaveBeenCalledWith(ipcChannels.sidebarProjectsSave, expect.anything());

      const existing = { hostId: host.id, path: "/Users/alex/previous" };
      await act(async () => finishLoading({ directories: [existing], expanded: ["folder:work"] }));
      expect(invoke).toHaveBeenCalledWith(ipcChannels.sidebarProjectsSave, {
        directories: [existing, { hostId: host.id, path: directory }], expanded: ["folder:work"],
      });
    });

    it("reuses the local host, restores a hidden folder and keeps a single normalized pin", async () => {
      const pin = { hostId: host.id, path: directory };
      const other = { hostId: "host-1", path: directory };
      const invoke = stubBridge((channel) => {
        if (channel === ipcChannels.sidebarProjectsGet) return {
          directories: [other], expanded: [], hiddenProjects: [pin, other], mutedWorktrees: [worktreeKey(host.id, directory)],
        };
        if (channel === ipcChannels.localDirectoryPick) return `${directory}/`;
      }, { ...snapshot, hosts: [snapshot.hosts[0], local] });
      Object.assign(window.moshi, { localUser: host.username });
      render(<App />);
      await chooseWorkspaceAction("打开 / 添加本地文件夹…");
      const close = await screen.findByRole("button", { name: "关闭（Esc）" });
      expect(invoke).toHaveBeenCalledWith(ipcChannels.sidebarProjectsSave, {
        directories: [other, pin], expanded: [], hiddenProjects: [other],
      });
      fireEvent.click(close);
      await chooseWorkspaceAction("打开 / 添加本地文件夹…");
      await screen.findByRole("button", { name: "关闭（Esc）" });
      expect(invoke.mock.calls.filter(([channel]) => channel === ipcChannels.sidebarProjectsSave)).toHaveLength(1);
      expect(invoke).not.toHaveBeenCalledWith(ipcChannels.hostSave, expect.anything());
    });

    it.each([null, "   "])("leaves an empty workspace untouched when the picker returns %j", async (picked) => {
      const invoke = stubBridge((channel) => channel === ipcChannels.localDirectoryPick ? picked : undefined, empty);
      render(<App />);
      const page = await expectHomeComposer();
      const route = window.history.state;
      fireEvent.change(within(page).getByRole("textbox"), { target: { value: "unfinished task" } });
      await chooseWorkspaceAction("打开 / 添加本地文件夹…");
      expect(invoke).toHaveBeenCalledWith(ipcChannels.localDirectoryPick, undefined);
      expect(invoke).not.toHaveBeenCalledWith(ipcChannels.hostSave, expect.anything());
      expect(invoke).not.toHaveBeenCalledWith(ipcChannels.sidebarProjectsSave, expect.anything());
      expect(window.history.state).toEqual(route);
      expect(await expectHomeComposer()).toBe(page);
      expect(within(page).getByRole("button", { name: "选择项目" })).toBeTruthy();
      expect(within(page).getByRole("textbox")).toHaveProperty("value", "unfinished task");
    });

    it("opens a blank host dialog from Workspace +", async () => {
      stubBridge();
      render(<App />);
      await chooseWorkspaceAction("添加新主机…");
      expect(await screen.findByRole("dialog", { name: "添加开发主机" })).toBeTruthy();
    });
  });

  it("opens mobile and automation settings and targets the right host and directory from project +", async () => {
    const invoke = stubBridge((channel) => channel === ipcChannels.tmuxList ? [] : channel === ipcChannels.sessionCreate ? snapshot : undefined);
    render(<App />);
    chooseAccountItem("手机端配对与共享");
    const phoneSettings = await screen.findByRole("dialog", { name: "设置" });
    expect(within(phoneSettings).getByRole("navigation", { name: "设置页面" }).querySelector('[aria-current="page"]')?.textContent).toContain("手机");
    fireEvent.click(screen.getByRole("button", { name: /返回应用/ }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull());
    chooseAccountItem("设置");
    const automationSettings = await screen.findByRole("dialog", { name: "设置" });
    const pages = within(automationSettings).getByRole("navigation", { name: "设置页面" });
    fireEvent.click(within(pages).getByRole("button", { name: "自动化" }));
    expect(pages.querySelector('[aria-current="page"]')?.textContent).toContain("自动化");
    fireEvent.click(screen.getByRole("button", { name: /返回应用/ }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "设置" })).toBeNull());

    // Project + selects the project and its host.
    fireEvent.click(screen.getByRole("button", { name: /在这里新建会话 · alpha .*server/ }));
    await screen.findByRole("region", { name: "新建会话" });
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.sessionStart, expect.objectContaining({ hostId: "host-1", directory: "/srv/alpha" })));
  });

  it("removes direct Start terminal from the + menu and launches shell sessions via the Agent menu", async () => {
    const host = snapshot.hosts[0]!;
    const shell = { ...host.sessions[0]!, id: "direct-shell", provider: "tmux" as const, remoteSessionId: "direct-shell" };
    const invoke = stubBridge((channel) => {
      if (channel === ipcChannels.tmuxList) return [];
      if (channel === ipcChannels.sessionStart) return {
        ...snapshot, hosts: [{ ...host, sessions: [...host.sessions, shell] }], startedSessionId: shell.id, launch: "none",
      };
    });
    render(<App />);
    await findSidebarSession("alpha");
    const page = await selectComposerServer();
    expect(page.querySelectorAll(".fast-composer-footer__left .fast-composer-trigger")).toHaveLength(3);
    fireEvent.click(within(page).getByRole("button", { name: "会话选项" }));
    const optionsMenu = screen.getByRole("menu", { name: "会话选项" });
    expect(within(optionsMenu).queryByRole("menuitem", { name: "直接启动终端" })).toBeNull();
    expect(within(optionsMenu).getByRole("menuitem", { name: "文件" })).toHaveProperty("disabled", false);
    expect(within(optionsMenu).getByRole("menuitem", { name: "文件夹" })).toHaveProperty("disabled", false);
    fireEvent.click(within(page).getByRole("button", { name: "Agent、模型与思考深度" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "Agent" })).getByRole("menuitemradio", { name: /终端/ }));
    fireEvent.click(within(page).getByRole("button", { name: "开始任务" }));
    await screen.findByText("connection-direct-shell");
    expect(screen.queryByRole("region", { name: "新建会话" })).toBeNull();
    expect(invoke).toHaveBeenCalledWith(ipcChannels.sessionStart, expect.objectContaining({ hostId: host.host.id, agent: "shell" }));
  });

  it("returns to the home composer when the last terminal tab closes", async () => {
    const invoke = stubBridge();
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    const terminal = await screen.findByRole("button", { name: "test-input-connection-session-a" });
    expect(screen.queryByRole("region", { name: "新建会话" })).toBeNull();
    fireEvent.keyDown(terminal, { key: "w", code: "KeyW", metaKey: true });
    await expectHomeComposer();
    expect(sidebarSession("alpha").hasAttribute("aria-current")).toBe(false);
    expect(invoke).not.toHaveBeenCalledWith(ipcChannels.terminalClose, expect.anything());
    fireEvent.click(sidebarSession("alpha"));
    expect(screen.getByRole("button", { name: "test-input-connection-session-a" })).toBe(terminal);
    expect(terminal.parentElement?.dataset.terminalActive).toBe("true");
  });

  it("dismisses an explicit new task back to the active terminal", async () => {
    stubBridge();
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    const terminal = await screen.findByRole("button", { name: "test-input-connection-session-a" });
    fireEvent.click(sidebar().getByRole("button", { name: "新建任务" }));
    const page = await screen.findByRole("region", { name: "新建会话" });
    expect(document.querySelector(".workspace-breadcrumb")?.textContent).toBe("");
    fireEvent.click(within(page).getByRole("button", { name: "关闭（Esc）" }));
    expect(screen.queryByRole("region", { name: "新建会话" })).toBeNull();
    expect(document.querySelector(".workspace-breadcrumb")?.textContent).toContain("server/alpha");
    expect(screen.getByRole("button", { name: "test-input-connection-session-a" })).toBe(terminal);
    expect(terminal.parentElement?.dataset.terminalActive).toBe("true");
    expect(terminal.parentElement?.dataset.terminalFocus).toBe("true");
  });

  it("returns to the neighbouring terminal on ⌘W and reuses the closed terminal when reopened", async () => {
    const invoke = stubBridge();
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    await screen.findByText("connection-session-a");
    fireEvent.click(sidebarSession("beta"));
    const beta = await screen.findByText("connection-session-b");
    await waitFor(() => expect(beta.parentElement?.dataset.terminalActive).toBe("true"));
    expect(sidebarSession("beta").getAttribute("aria-current")).toBe("true");
    fireEvent.keyDown(beta, { key: "w", code: "KeyW", metaKey: true });
    expect(sidebarSession("alpha").getAttribute("aria-current")).toBe("true");
    await waitFor(() => expect(screen.getByText("connection-session-a").closest(".terminal-workspace")?.className).toContain("terminal-workspace--active"));
    // Closing a tab keeps its terminal connected in the background.
    expect(invoke).not.toHaveBeenCalledWith(ipcChannels.terminalClose, expect.anything());

    fireEvent.click(sidebarSession("beta"));
    expect(screen.getByText("connection-session-b")).toBe(beta);
    expect(beta.parentElement?.dataset.terminalActive).toBe("true");
    expect(invoke.mock.calls.filter(([channel]) => channel === ipcChannels.terminalOpen)).toHaveLength(2);
  });

  it("slides the board over the terminals from the sidebar, and folds it with Esc", async () => {
    stubBridge();
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    await screen.findByText("connection-session-a");
    fireEvent.click(sidebar().getByRole("button", { name: "工作区看板" }));
    expect(screen.getByRole("region", { name: "工作区看板" })).toBeTruthy();
    // The terminals stay mounted underneath.
    expect(screen.getByText("connection-session-a")).toBeTruthy();
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("region", { name: "工作区看板" })).toBeNull());
    expect(screen.getByText("connection-session-a").closest(".terminal-workspace")?.className).toContain("terminal-workspace--active");
  });

  it("opens the Workspace Board from the Work sidebar", async () => {
    stubBridge();
    render(<App />);
    const nav = await sidebar().findByRole("button", { name: "工作区看板" });
    fireEvent.click(nav);
    expect(screen.getByRole("region", { name: "工作区看板" })).toBeTruthy();
    expect(sidebar().getByRole("button", { name: "工作区看板", current: "page" })).toBeTruthy();
  });

  it("opens 对话搜索 with ⇧⌘F, keeps it while away, and leaves it for a session", async () => {
    const invoke = stubBridge((channel, payload) => {
      if (channel === "session-search:sources") return [{ key: "local", label: "", local: true, enabled: true, reachable: true, indexing: false }];
      if (channel === "session-search:query") return { source: (payload as { source: string }).source, outcome: "searched", hits: [] };
      return undefined;
    });
    render(<App />);
    openSearchPage();
    const page = screen.getByRole("region", { name: "对话搜索" });
    expect(document.querySelector(".workspace")?.hasAttribute("hidden")).toBe(true);
    const field = await within(page).findByRole("searchbox", { name: "搜索对话" });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("session-search:query", { source: "local", query: "", sort: "relevance" }));
    fireEvent.change(field, { target: { value: "登录超时" } });
    fireEvent.click(await findSidebarSession("alpha"));
    await waitFor(() => expect(screen.queryByRole("region", { name: "对话搜索" })).toBeNull());
    // ⌘F alone stays the terminal's; ⇧⌘F brings the page back with what was typed.
    fireEvent.keyDown(window, { key: "f", code: "KeyF", metaKey: true });
    expect(screen.queryByRole("region", { name: "对话搜索" })).toBeNull();
    fireEvent.keyDown(window, { key: "F", code: "KeyF", metaKey: true, shiftKey: true });
    expect(await screen.findByRole("region", { name: "对话搜索" })).toBeTruthy();
    expect((screen.getByRole("searchbox", { name: "搜索对话" }) as HTMLInputElement).value).toBe("登录超时");
    switchMode("Work");
    expect(screen.queryByRole("region", { name: "对话搜索" })).toBeNull();
    expect(sidebarSession("alpha").getAttribute("aria-current")).toBe("true");
  });

  it("coalesces pending sidebar writes without rolling back a newer change on an old failure", async () => {
    let fail!: (error: Error) => void;
    const writes: unknown[] = [];
    stubBridge((channel, payload) => {
      if (channel === ipcChannels.sidebarProjectsGet)
        return {
          directories: [],
          expanded: [],
          folders: [{ id: "f1", name: "Moshi", items: ["session-a"] }],
        };
      if (channel === ipcChannels.sidebarProjectsSave) {
        writes.push(payload);
        if (writes.length === 1)
          return new Promise((_, reject) => {
            fail = reject;
          });
        return payload;
      }
    });
    render(<App />);
    await findSidebarSession("alpha");
    const folder = await sidebar().findByText("Moshi");
    fireEvent.click(folder);
    fireEvent.click(folder);
    expect(writes).toHaveLength(1);
    expect(await findSidebarSession("alpha")).toBeTruthy();
    await act(async () => fail(new Error("old folder error")));
    expect(writes).toHaveLength(2);
    expect(writes[1]).not.toHaveProperty("collapsed");
    expect(screen.queryByText("old folder error")).toBeNull();
  });

  it("restores saved sidebar folders on failure and retries the last complete snapshot", async () => {
    let fail!: (error: Error) => void;
    const state = {
      directories: [],
      expanded: ["folder:f1"],
      folders: [{ id: "f1", name: "Moshi", items: ["session-a"] }],
    };
    const writes: unknown[] = [];
    stubBridge((channel, payload) => {
      if (channel === ipcChannels.sidebarProjectsGet) return state;
      if (channel === ipcChannels.sidebarProjectsSave) {
        writes.push(payload);
        if (writes.length === 1)
          return new Promise((_, reject) => {
            fail = reject;
          });
        return payload;
      }
    });
    render(<App />);
    try {
      await findSidebarSession("alpha");
      const folder = await sidebar().findByText("Moshi");
      fireEvent.click(folder);
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatchObject({ collapsed: ["folder:f1"] });
      await act(async () => fail(new Error("folder offline")));
      expect(await findSidebarSession("alpha")).toBeTruthy();
      const toast = (await screen.findByText("folder offline")).closest<HTMLElement>('[data-tone="error"]')!;
      fireEvent.click(within(toast).getByRole("button", { name: "重试" }));
      expect(writes).toEqual([writes[0], writes[0]]);
    } finally {
      act(() => resetToasts());
    }
  });

  it("files a launch from the saved folder menu and leaves the next generic launch in its project", async () => {
    const created = { id: "manual:new", provider: "tmux" as const, hostId: "host-1", remoteSessionId: "moshi-claude", tmuxPane: "moshi-claude", displayName: "moshi-claude", runtimeState: "ready" as const };
    const after: AppSnapshot = { ...snapshot, hosts: [{ ...snapshot.hosts[0], sessions: [...snapshot.hosts[0].sessions, created] }] };
    const invoke = stubBridge((channel) => {
      if (channel === ipcChannels.sidebarProjectsGet) return { directories: [], expanded: ["folder:f1"], folders: [{ id: "f1", name: "Moshi", items: ["session-a"] }] };
      if (channel === ipcChannels.tmuxList) return [];
      if (channel === ipcChannels.sessionStart) return { ...after, startedSessionId: "manual:new", launch: "sent" };
      return undefined;
    });
    render(<App />);
    fireEvent.contextMenu(await findSidebarSession("alpha"));
    fireEvent.click(await screen.findByRole("menuitem", { name: /文件夹操作 · Moshi/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "在这里新建会话" }));
    await selectComposerServer();
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.sidebarProjectsSave, {
      directories: [], expanded: ["folder:f1"], folders: [{ id: "f1", name: "Moshi", items: ["session-a", "manual:new"] }],
    }));
    // The generic composer must not inherit the folder target.
    invoke.mockClear();
    fireEvent.click(sidebar().getByRole("button", { name: "新建任务" }));
    await screen.findByRole("region", { name: "新建会话" });
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.sessionStart, expect.anything()));
    expect(invoke).not.toHaveBeenCalledWith(ipcChannels.sidebarProjectsSave, expect.anything());
  });

  it("shows the knowledge plugin's collection in the status bar, not another plugin's", async () => {
    enableClassicStatusBar();
    const plugin = (key: string, id: string, title: string, schedules: unknown[]) => ({
      key, id, name: title, enabled: true, workerState: "running", badge: 0, panels: [{ id: "main", title }], commands: [], settings: [],
      settingValues: {}, capabilities: [], remotePaths: [], schedules, mcpTools: [],
    });
    stubBridge((channel) => channel === "plugins:list" ? [
      plugin("acme.notes", "notes", "笔记", [{ id: "sync", title: "同步", lastError: "boom" }]),
      plugin("moshi.knowledge", "knowledge", "知识库", [{ id: "collect", title: "增量收集", lastRunAt: "2026-11-20T06:20:00.000Z" }]),
    ] : undefined);
    render(<App />);
    const bar = await screen.findByRole("contentinfo", { name: "状态栏" });
    const collected = await within(bar).findByRole("button", { name: /^收集于 / });
    expect(collected.getAttribute("title")).toBe("知识库 · 增量收集");
    expect(within(bar).queryByRole("button", { name: "收集失败" })).toBeNull();
  });

  it("shows Core, open terminals and hosts in the status bar, and probes the hosts' hooks", async () => {
    enableClassicStatusBar();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const invoke = stubBridge((channel) => channel === "hooks:status" ? {
        hostId: "host-1", scriptCurrent: false, tmuxSupported: true, installed: true,
        claude: { available: true, installedEvents: ["Stop"], complete: true, untrustedEvents: [] },
        codex: { available: false, installedEvents: [], complete: false, untrustedEvents: [] },
      } : undefined);
      render(<App />);
      const bar = await screen.findByRole("contentinfo", { name: "状态栏" });
      expect(within(bar).getByText("1 个主机")).toBeTruthy();
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
      expect(invoke).toHaveBeenCalledWith("hooks:status", "host-1");
      expect(await within(bar).findByRole("button", { name: "钩子要更新" })).toBeTruthy();
      fireEvent.click(within(bar).getByRole("button", { name: "重新检查主机和钩子" }));
      expect(invoke).toHaveBeenCalledWith(ipcChannels.hostSync, { hostId: "host-1" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("App activity: session notifications and the Dock badge", () => {
  const waitingSnapshot: AppSnapshot = {
    ...snapshot,
    hosts: snapshot.hosts.map((host) => ({
      ...host,
      sessions: host.sessions.map((session) => session.id === "session-b"
        ? { ...session, runtimeState: "waiting" as const, attentionType: "permission" as const, agentType: "claude", hookState: { paneId: "%9", state: "waiting_permission" as const, seq: 3 } }
        : session),
    })),
  };
  type Target = { hostId: string; sessionId: string };
  /** The bridge; a clicked notification is queued in main and taken by the window (activity:focus-take). */
  function stub(value: AppSnapshot = waitingSnapshot) {
    let listener: (() => void) | undefined;
    let snapshotListener: ((next: unknown) => void) | undefined;
    let queued: Target | undefined;
    const dataListeners = new Set<(chunk: { connectionId: string; data: string }) => void>();
    const exitListeners = new Set<(connectionId: string) => void>();
    const shellListeners = new Set<(event: TerminalShellEvent) => void>();
    const invoke = vi.fn(async (channel: string, payload?: unknown): Promise<unknown> => {
      if (channel === ipcChannels.snapshotGet) return value;
      if (channel === ipcChannels.terminalOpen) return { connectionId: `connection-${(payload as { sessionId: string }).sessionId}`, transport: "mosh" };
      if (channel === activityChannels.focusTake) {
        const target = queued;
        queued = undefined;
        return target ?? null;
      }
      return undefined;
    });
    Object.defineProperty(window, "moshi", { configurable: true, value: {
      invoke, send: vi.fn(),
      onSnapshotChanged: (next: (value: unknown) => void) => { snapshotListener = next; return () => { snapshotListener = undefined; }; },
      onTerminalData: (listener: (chunk: { connectionId: string; data: string }) => void) => { dataListeners.add(listener); return () => { dataListeners.delete(listener); }; },
      onTerminalExit: (listener: (connectionId: string) => void) => { exitListeners.add(listener); return () => { exitListeners.delete(listener); }; },
      onTerminalShellEvent: (listener: (event: TerminalShellEvent) => void) => { shellListeners.add(listener); return () => { shellListeners.delete(listener); }; },
      onTerminalError: () => () => undefined,
      onSessionFocus: (next: () => void) => { listener = next; return () => { listener = undefined; }; },
    } });
    return {
      invoke,
      output: (sessionId: string) => dataListeners.forEach((listener) => listener({ connectionId: `connection-${sessionId}`, data: "output" })),
      exit: (connectionId: string) => exitListeners.forEach((listener) => listener(connectionId)),
      shell: (event: TerminalShellEvent) => shellListeners.forEach((listener) => listener(event)),
      subscribed: () => Boolean(listener),
      /** A click main queued while nobody listened. */
      queue: (target: Target) => { queued = target; },
      click: (target: Target) => { queued = target; listener?.(); },
      push: (next: AppSnapshot) => snapshotListener?.(next),
    };
  }
  const opened = (invoke: ReturnType<typeof vi.fn>, sessionId: string) =>
    invoke.mock.calls.some(([channel, payload]) => channel === ipcChannels.terminalOpen && (payload as { sessionId?: string }).sessionId === sessionId);

  it("opens an inbox diff from home in the destination terminal's panel", async () => {
    stub();
    render(<App />);
    await expectHomeComposer();
    fireEvent.click(await screen.findByRole("button", { name: "查看收件箱（1）" }));
    fireEvent.click(await screen.findByRole("button", { name: "审工作区 Diff: beta" }));
    await screen.findByText("connection-session-b");
    expect(screen.queryByRole("region", { name: "新建会话" })).toBeNull();
    const panel = await screen.findByRole("complementary", { name: "Surface Workbench Panel" });
    const editor = await within(panel).findByTestId("code-editor");
    expect(editor.dataset.workspace).toBe("/srv/beta");
    expect(editor.dataset.view).toBe("git");
  });

  it("opens the selected native chat from either the palette or a single pending approval and clears the badge after answering", async () => {
    const settings = new Map([[DISPLAY_SETTINGS_STORAGE_KEY, JSON.stringify({ dockBadge: true })]]);
    vi.stubGlobal("localStorage", { getItem: (key: string) => settings.get(key) ?? null, setItem: (key: string, value: string) => settings.set(key, value), clear: () => settings.clear() });
    const prompt: ChatPrompt = { id: "approve-tests", kind: "permission", title: "允许执行回归测试？", options: [{ id: "yes", label: "允许一次" }] };
    const chat: StructuredChatSummary = { id: "review-live", hostId: "host-1", agent: "codex", title: "检查构建", cwd: "/worktrees/fix-login", status: "waiting", prompt, createdAt: "2026-09-08T01:00:00Z" };
    const other: StructuredChatSummary = { ...chat, id: "review-other", agent: "claude", cwd: "/worktrees/fix-cache", status: "idle", prompt: undefined };
    const listeners = new Set<(update: StructuredChatPatch) => void>();
    const push = (update: StructuredChatPatch) => listeners.forEach((listener) => listener(update));
    const bridge = stub(snapshot);
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.structuredChatList) return [chat, other];
      if (channel === ipcChannels.structuredChatSnapshot) {
        const current = (payload as { chatId: string }).chatId === chat.id ? chat : other;
        return { chatId: current.id, version: current.id === chat.id ? 2 : 1, snapshot: { agent: current.agent, status: current.status, prompt: current.prompt, events: [], hasEarlier: false } };
      }
      if (channel === ipcChannels.structuredChatAnswer) {
        push({ chatId: chat.id, version: 3, head: { agent: "codex", status: "working", hasEarlier: false } });
        return;
      }
      return bridge.invoke(channel, payload);
    });
    Object.assign(window.moshi, { invoke, onStructuredChat: (listener: (update: StructuredChatPatch) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    } });
    render(<App />);
    const bell = await screen.findByRole("button", { name: "查看收件箱（1）" });
    act(() => push({ chatId: chat.id, version: 2, head: { agent: "codex", status: "waiting", prompt, hasEarlier: false } }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(activityChannels.badge, { count: 1 }));
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const palette = screen.getByRole("dialog", { name: "命令" });
    fireEvent.change(within(palette).getByRole("combobox"), { target: { value: "检查构建" } });
    const options = within(palette).getAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(["检查构建Codex Chat · server · /worktrees/fix-login", "检查构建Claude Code Chat · server · /worktrees/fix-cache", "在历史对话中搜索检查构建"]);
    fireEvent.click(options[1]!);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.structuredChatSnapshot, expect.objectContaining({ chatId: other.id })));
    fireEvent.click(bell);
    fireEvent.click(await screen.findByRole("button", { name: /检查构建.*允许执行回归测试/u }));
    const question = await screen.findByRole("region", { name: prompt.title });
    await waitFor(() => expect(question.contains(document.activeElement)).toBe(true));
    fireEvent.click(within(question).getByRole("button", { name: "允许一次" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.structuredChatAnswer, { chatId: chat.id, promptId: prompt.id, optionIds: ["yes"] }));
    await waitFor(() => expect(invoke.mock.calls.filter(([channel]) => channel === activityChannels.badge).at(-1)?.[1]).toEqual({ count: 0 }));
    await waitFor(() => expect(screen.queryByRole("region", { name: prompt.title })).toBeNull());
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const historyInput = within(screen.getByRole("dialog", { name: "命令" })).getByRole("combobox");
    fireEvent.change(historyInput, { target: { value: "过去的回归报错" } });
    fireEvent.keyDown(historyInput, { key: "Enter" });
    await waitFor(() => expect((screen.getByRole("searchbox", { name: "搜索对话" }) as HTMLInputElement).value).toBe("过去的回归报错"));
  });

  it("reports the Agent notification preference and the same terminal exposure used to read turns", async () => {
    const store = new Map<string, string>([[DISPLAY_SETTINGS_STORAGE_KEY, JSON.stringify({ agentSessionNotify: false })]]);
    vi.stubGlobal("localStorage", { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value), clear: () => store.clear() });
    const bridge = stub();
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    act(() => void window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(bridge.invoke).toHaveBeenCalledWith("activity:agent-context", {
      enabled: false, language: "zh-CN", exposedSessions: [{ hostId: "host-1", sessionId: "session-a" }], mutedSessions: [], mutedWorktreePaths: [],
    }));
    chooseAccountItem("设置");
    await waitFor(() => expect(bridge.invoke.mock.calls.filter(([channel]) => channel === activityChannels.agentContext).at(-1)?.[1]).toEqual({
      enabled: false, language: "zh-CN", exposedSessions: [], mutedSessions: [], mutedWorktreePaths: [],
    }));
  });

  function sessionStatus(name: string): string | null {
    return sidebarSession(name).querySelector(".elo-status-dot")?.getAttribute("aria-label") ?? null;
  }

  it("does not infer hookless Agent turns or send quiet notifications and Dock badges", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const hookless: AppSnapshot = { ...snapshot, hosts: snapshot.hosts.map((host) => ({
      ...host, sessions: host.sessions.map((session) => ({ ...session, agentType: "opencode", hookState: undefined, runtimeState: "ready" as const })),
    })) };
    const bridge = stub(hookless);
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    await screen.findByText("connection-session-a");
    act(() => void window.dispatchEvent(new Event("blur")));
    vi.useFakeTimers();
    try {
      act(() => bridge.output("session-a"));
      now += 700;
      act(() => vi.advanceTimersByTime(700));
      act(() => bridge.output("session-a"));
      now += 10_000;
      await act(async () => vi.advanceTimersByTime(10_000));
      expect(bridge.invoke.mock.calls.filter(([channel]) => channel === activityChannels.notify)).toEqual([]);
      expect(bridge.invoke.mock.calls.filter(([channel]) => channel === activityChannels.badge).at(-1)?.[1]).toEqual({ count: 0 });
      expect(sessionStatus("alpha")).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it.each(["claude", "codex"] as const)("resumes terminal activity inference when the %s hook ends", async (agentType) => {
    const ready: AppSnapshot = {
      ...snapshot,
      hosts: snapshot.hosts.map((host) => ({ ...host, sessions: host.sessions.map((session) => session.id === "session-a"
        ? { ...session, runtimeState: "ready", agentType }
        : session) })),
    };
    const hooked: AppSnapshot = {
      ...ready,
      hosts: ready.hosts.map((host) => ({ ...host, sessions: host.sessions.map((session) => session.id === "session-a"
        ? { ...session, runtimeState: "working", hookState: { paneId: "%1", state: "working", seq: 1 } }
        : session) })),
    };
    const bridge = stub(hooked);
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    await screen.findByText("connection-session-a");
    vi.useFakeTimers();
    try {
      act(() => bridge.output("session-a"));
      expect(sessionStatus("alpha")).toBe("工作中");
      act(() => bridge.push(ready));
      expect(sessionStatus("alpha")).toBeNull();
      act(() => bridge.output("session-a"));
      act(() => vi.advanceTimersByTime(700));
      act(() => bridge.output("session-a"));
      expect(sessionStatus("alpha")).toBe("工作中");
      act(() => vi.advanceTimersByTime(8_000));
      expect(sessionStatus("alpha")).toBe("未读");
      expect(bridge.invoke.mock.calls.filter(([channel]) => channel === ipcChannels.terminalOpen)).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  it("keeps an unhooked Antigravity unknown after output becomes quiet", async () => {
    const unknown = { ...snapshot, hosts: snapshot.hosts.map((host) => ({ ...host, sessions: host.sessions.map((session) => ({ ...session, agentType: "antigravity", runtimeState: "unknown" as const, hookState: undefined })) })) };
    const bridge = stub(unknown);
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    await screen.findByText("connection-session-a");
    vi.useFakeTimers();
    try {
      act(() => bridge.output("session-a"));
      await act(async () => { vi.advanceTimersByTime(700); });
      act(() => bridge.output("session-a"));
      await act(async () => { vi.advanceTimersByTime(10_000); });
      expect(sessionStatus("alpha")).toBeNull();
      expect(bridge.invoke.mock.calls.filter(([channel]) => channel === activityChannels.notify)).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it.each(["view exit", "background exit"])("clears shell notes by connection after %s and preserves other terminals", async (scenario) => {
    const bridge = stub(snapshot);
    const invoke = bridge.invoke.getMockImplementation()!;
    let alphaOpens = 0;
    bridge.invoke.mockImplementation(async (channel, payload) => {
      if (channel === ipcChannels.terminalOpen && (payload as { sessionId: string }).sessionId === "session-a" && ++alphaOpens > 1) {
        return { connectionId: "reopened-alpha", transport: "mosh" };
      }
      return invoke(channel, payload);
    });
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    const alpha = (await screen.findByText("connection-session-a")).parentElement!;
    fireEvent.click(sidebarSession("beta"));
    const beta = (await screen.findByText("connection-session-b")).parentElement!;
    act(() => {
      bridge.shell({ kind: "cwd", connectionId: "connection-session-a", path: "/srv/alpha/old" });
      bridge.shell({ kind: "bell", connectionId: "connection-session-a" });
      bridge.shell({ kind: "cwd", connectionId: "connection-session-b", path: "/srv/beta/current" });
    });
    const alphaBell = () => sidebar().queryByRole("button", { name: "查看收件箱（1）" });
    expect(alpha.getAttribute("data-file-link-cwd")).toBe("/srv/alpha/old");
    expect(alphaBell()).toBeTruthy();
    expect(bridge.invoke).toHaveBeenCalledWith(activityChannels.notify, expect.objectContaining({
      kind: "bell", focus: { hostId: "host-1", sessionId: "session-a" },
    }));
    if (scenario === "view exit") {
      fireEvent.click(sidebarSession("alpha"));
      fireEvent.click(within(alpha).getByRole("button", { name: "test-exit" }));
    } else {
      act(() => bridge.exit("connection-session-a"));
    }
    expect(alpha.getAttribute("data-file-link-cwd")).toBe("/srv/alpha");
    expect(alphaBell()).toBeNull();
    expect(beta.getAttribute("data-file-link-cwd")).toBe("/srv/beta/current");
    expect(screen.queryByText("connection-session-a")).toBeNull();
    if (scenario === "background exit") fireEvent.click(sidebarSession("alpha"));
    fireEvent.click(within(alpha).getByRole("button", { name: "test-ready" }));
    await screen.findByText("reopened-alpha");
    act(() => {
      bridge.shell({ kind: "cwd", connectionId: "reopened-alpha", path: "/srv/alpha/new" });
      bridge.exit("connection-session-a");
      bridge.shell({ kind: "cwd", connectionId: "connection-session-a", path: "/srv/alpha/late" });
    });
    expect(screen.getByText("reopened-alpha")).toBeTruthy();
    expect(alpha.getAttribute("data-file-link-cwd")).toBe("/srv/alpha/new");
  });

  it.each(["end", "removed from snapshot"])("drops shell notes when a session is %s", async (scenario) => {
    const bridge = stub(snapshot);
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    const alpha = (await screen.findByText("connection-session-a")).parentElement!;
    act(() => bridge.shell({ kind: "cwd", connectionId: "connection-session-a", path: "/srv/alpha/old" }));
    expect(alpha.getAttribute("data-file-link-cwd")).toBe("/srv/alpha/old");
    if (scenario === "end") {
      fireEvent.contextMenu(sidebarSession("alpha"), { clientX: 40, clientY: 50 });
      fireEvent.click(screen.getByRole("menuitem", { name: "删除会话" }));
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "删除" }));
      await waitFor(() => expect(screen.queryByText("connection-session-a")).toBeNull());
      fireEvent.click(sidebarSession("alpha"));
      const reopened = (await screen.findByText("connection-session-a")).parentElement!;
      expect(reopened.getAttribute("data-file-link-cwd")).toBe("/srv/alpha");
    } else {
      act(() => bridge.push({
        ...snapshot,
        hosts: snapshot.hosts.map((host) => ({ ...host, sessions: host.sessions.filter((session) => session.id !== "session-a") })),
      }));
      await waitFor(() => expect(screen.queryByText("connection-session-a")).toBeNull());
      act(() => bridge.push(snapshot));
      expect(alpha.getAttribute("data-file-link-cwd")).toBe("/srv/alpha");
    }
  });

  it("retires an open reply whose connection exited before it reached the window", async () => {
    const bridge = stub(snapshot);
    const invoke = bridge.invoke.getMockImplementation()!;
    bridge.invoke.mockImplementation(async (channel, payload) => {
      if (channel === ipcChannels.terminalOpen) bridge.exit("connection-session-a");
      if (channel === ipcChannels.terminalReady) throw new Error("Error invoking remote method 'terminal:ready': Error: Unknown terminal connection: connection-session-a");
      return invoke(channel, payload);
    });
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    await waitFor(() => expect(bridge.invoke).toHaveBeenCalledWith(ipcChannels.terminalClose, { connectionId: "connection-session-a" }));
    expect(screen.getByTestId("terminal-connection").textContent).toBe("opening");
    expect(sidebarSession("alpha").getAttribute("aria-current")).toBe("true");
    expect(screen.queryByText("connection-session-a")).toBeNull();
  });

  it("keeps a live terminal after a transient terminalReady error", async () => {
    const bridge = stub(snapshot);
    const invoke = bridge.invoke.getMockImplementation()!;
    bridge.invoke.mockImplementation(async (channel, payload) => {
      if (channel === ipcChannels.terminalReady) throw new Error("Temporary IPC failure");
      return invoke(channel, payload);
    });
    render(<App />);
    const alpha = await findSidebarSession("alpha");
    await act(async () => { fireEvent.click(alpha); });

    expect(bridge.invoke).toHaveBeenCalledWith(ipcChannels.terminalReady, { connectionId: "connection-session-a" });
    expect(screen.getByTestId("terminal-connection").textContent).toBe("connection-session-a");
    expect(bridge.invoke).not.toHaveBeenCalledWith(ipcChannels.terminalClose, expect.anything());
  });

  it("opens a session manually on a disconnected host with startup auto-connect disabled", async () => {
    const bridge = stub(disconnectedSnapshot);
    render(<App />);
    const alpha = await findSidebarSession("alpha");
    expect(bridge.invoke).not.toHaveBeenCalledWith(ipcChannels.terminalOpen, expect.anything());

    fireEvent.click(alpha);

    expect(await screen.findByText("connection-session-a")).toBeTruthy();
    expect(bridge.invoke).toHaveBeenCalledWith(ipcChannels.terminalOpen, {
      hostId: "host-1", sessionId: "session-a", columns: 100, rows: 30,
      viewNonce: expect.any(String),
    });
  });

  it("blocks terminal retries during host deletion and closes a late open reply", async () => {
    const bridge = stub(snapshot);
    const invoke = bridge.invoke.getMockImplementation()!;
    let finishOpen!: (value: { connectionId: string }) => void;
    let finishRemove!: (value: AppSnapshot) => void;
    bridge.invoke.mockImplementation(async (channel, payload) => {
      if (channel === ipcChannels.terminalOpen && (payload as { sessionId: string }).sessionId === "session-b") {
        return new Promise<{ connectionId: string }>((resolve) => { finishOpen = resolve; });
      }
      if (channel === ipcChannels.terminalClose) bridge.exit((payload as { connectionId: string }).connectionId);
      if (channel === ipcChannels.hostRemove) {
        return new Promise<AppSnapshot>((resolve) => { finishRemove = resolve; });
      }
      return invoke(channel, payload);
    });
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    const alpha = (await screen.findByText("connection-session-a")).parentElement!;
    fireEvent.click(sidebarSession("beta"));
    await waitFor(() => expect(finishOpen).toBeDefined());
    await openHostEditor();
    fireEvent.click(screen.getByRole("button", { name: "删除主机" }));
    const deleteSheet = await screen.findByRole("alertdialog");
    fireEvent.click(within(deleteSheet).getByRole("button", { name: /删除|确认/ }));
    await waitFor(() => expect(bridge.invoke).toHaveBeenCalledWith(ipcChannels.hostRemove, { hostId: "host-1" }));

    expect(bridge.invoke).toHaveBeenCalledWith(ipcChannels.terminalClose, { connectionId: "connection-session-a" });
    fireEvent.click(within(alpha).getByRole("button", { name: "test-ready", hidden: true }));
    expect(bridge.invoke.mock.calls.filter(([channel]) => channel === ipcChannels.terminalOpen)).toHaveLength(2);
    await act(async () => finishOpen({ connectionId: "late-beta" }));
    expect(bridge.invoke).toHaveBeenCalledWith(ipcChannels.terminalClose, { connectionId: "late-beta" });
    expect(screen.queryByText("late-beta")).toBeNull();

    const removed = { ...snapshot, hosts: [] };
    await act(async () => {
      bridge.push(removed);
      finishRemove(removed);
    });
    expect(screen.queryByTestId("terminal-connection")).toBeNull();
  });

  it("retires a terminal on host disconnect before any sessions disappear from the snapshot", async () => {
    const bridge = stub(snapshot);
    const invoke = bridge.invoke.getMockImplementation()!;
    let finishDisconnect!: (snapshot: AppSnapshot) => void;
    bridge.invoke.mockImplementation(async (channel, payload) => {
      if (channel === ipcChannels.hostDisconnect) return new Promise<AppSnapshot>((resolve) => {
        finishDisconnect = resolve;
      });
      return invoke(channel, payload);
    });
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    const alpha = (await screen.findByText("connection-session-a")).parentElement!;
    act(() => bridge.shell({ kind: "cwd", connectionId: "connection-session-a", path: "/srv/alpha/old" }));
    await openHostEditor();
    fireEvent.click(screen.getByRole("switch", { name: "打开 ELO 时自动连接" }));
    await waitFor(() => expect(bridge.invoke).toHaveBeenCalledWith(ipcChannels.hostDisconnect, { hostId: "host-1" }));
    act(() => bridge.exit("connection-session-a"));
    expect(screen.queryByText("connection-session-a")).toBeNull();
    expect(alpha.getAttribute("data-file-link-cwd")).toBe("/srv/alpha");
    fireEvent.click(within(alpha).getByRole("button", { name: "test-ready", hidden: true }));
    expect(bridge.invoke.mock.calls.filter(([channel]) => channel === ipcChannels.terminalOpen)).toHaveLength(1);
    await act(async () => finishDisconnect(snapshot));
    expect(sidebarSession("alpha").hasAttribute("aria-current")).toBe(false);
    expect(alpha.isConnected).toBe(false);
  });

  it.each(["working", "waiting"] as const)("clears an unread quiet completion when live state becomes %s", async (runtimeState) => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const bridge = stub(snapshot);
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    await screen.findByText("connection-session-a");
    // Settle the connection's passive effects before replacing the real clock.
    await act(async () => undefined);
    vi.useFakeTimers();
    try {
      act(() => bridge.output("session-a"));
      await act(async () => { vi.advanceTimersByTime(700); });
      act(() => bridge.output("session-a"));
      await act(async () => { vi.advanceTimersByTime(8_000); });
      expect(sessionStatus("alpha")).toBe("未读");
      const live: AppSnapshot = { ...snapshot, hosts: snapshot.hosts.map((host) => ({ ...host, sessions: host.sessions.map((session) => session.id !== "session-a" ? session : {
        ...session, agentType: "claude", runtimeState, attentionType: runtimeState === "waiting" ? "permission" : undefined,
        ...(runtimeState === "working" ? { hookState: { paneId: "%9", state: "working" as const, seq: 3 } } : {
          turnStateSource: "program-status" as const, programStatus: { state: "blocked" as const, kind: "permission" as const, active: true, seq: 2, observedAt: Date.now(), stateSince: Date.now(), app: "claude" },
        }),
      }) })) };
      act(() => bridge.push(live));
      expect(sessionStatus("alpha")).toBe(runtimeState === "working" ? "工作中" : "等待处理");
      // Removing the live evidence must not uncover a stale unread mark.
      act(() => bridge.push({ ...live, hosts: live.hosts.map((host) => ({ ...host, sessions: host.sessions.map((session) => ({ ...session, runtimeState: "idle", hookState: { paneId: "%9", state: "idle", seq: 4 }, programStatus: undefined, turnStateSource: "hook" })) })) }));
      expect(sessionStatus("alpha")).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("tracks the first output arriving during terminalReady before connection effects resubscribe", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const bridge = stub(snapshot);
    Object.assign(window.moshi, { onActivityInboxUpdated: () => () => {} });
    const invoke = bridge.invoke.getMockImplementation()!;
    bridge.invoke.mockImplementation(async (channel, payload) => {
      if (channel === ipcChannels.terminalReady) bridge.output("session-a");
      return invoke(channel, payload);
    });
    render(<App />);
    const alpha = await findSidebarSession("alpha");
    vi.useFakeTimers();
    try {
      await act(async () => { fireEvent.click(alpha); });
      expect(screen.getByText("connection-session-a")).toBeTruthy();
      await act(async () => { vi.advanceTimersByTime(700); });
      act(() => bridge.output("session-a"));
      await act(async () => { vi.advanceTimersByTime(8_000); });
      expect(sessionStatus("alpha")).toBe("未读");
      await act(async () => { fireEvent.click(alpha); });
      expect(bridge.invoke).toHaveBeenCalledWith(activityInboxChannels.action, {
        action: "markRead", items: [{ threadKey: "session:session-a", eventId: expect.stringMatching(/^t:[1-9]\d*$/) }],
      });
    } finally { vi.useRealTimers(); }
  });

  it("readies the generation returned at open and unsubscribes it when the window's App unmounts", async () => {
    const bridge = stub(snapshot);
    const invoke = bridge.invoke.getMockImplementation()!;
    const subscription = { connectionId: "connection-session-a", generation: 8 };
    bridge.invoke.mockImplementation(async (channel, payload) =>
      channel === ipcChannels.terminalOpen ? { ...subscription, transport: "ssh" } : invoke(channel, payload));
    const view = render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    await waitFor(() => expect(bridge.invoke).toHaveBeenCalledWith(ipcChannels.terminalReady, subscription));
    view.unmount();
    await waitFor(() => expect(bridge.invoke).toHaveBeenCalledWith(ipcChannels.terminalUnsubscribe, subscription));
  });

  it("routes output to its pane through one bridge listener and keeps cached terminals idle on unrelated updates", async () => {
    const bridge = stub(snapshot);
    const subscriptions = vi.spyOn(window.moshi, "onTerminalData");
    const rendered = vi.fn();
    const received = vi.fn();
    terminalProbe.rendered = rendered;
    terminalProbe.received = received;
    const view = render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    await screen.findByText("connection-session-a");
    fireEvent.click(sidebarSession("beta"));
    await screen.findByText("connection-session-b");
    expect(subscriptions).toHaveBeenCalledTimes(1);

    act(() => bridge.output("session-a"));
    act(() => bridge.output("session-b"));
    expect(received.mock.calls).toEqual([
      ["connection-session-a", { connectionId: "connection-session-a", data: "output" }],
      ["connection-session-b", { connectionId: "connection-session-b", data: "output" }],
    ]);
    rendered.mockClear();
    const synced = structuredClone(snapshot);
    synced.hosts[0].lastSyncedAt = "2026-12-12T10:00:00Z";
    synced.tasks.push({ id: "t", title: "new task", priority: "low", stage: "plan", createdAt: "", updatedAt: "", checklist: [] });
    await act(async () => bridge.push(synced));
    fireEvent(window, new Event("blur"));
    fireEvent(window, new Event("focus"));
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(screen.getByRole("dialog", { name: "命令" })).toBeTruthy();
    expect(rendered).not.toHaveBeenCalled();
    view.unmount();
    act(() => bridge.output("session-a"));
    expect(received).toHaveBeenCalledTimes(2);
  });

  it("does not mark a focused visible terminal's quiet completion unread", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const bridge = stub(snapshot);
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    await screen.findByText("connection-session-a");
    act(() => void window.dispatchEvent(new Event("focus")));
    vi.useFakeTimers();
    try {
      act(() => bridge.output("session-a"));
      await act(async () => { vi.advanceTimersByTime(700); });
      act(() => bridge.output("session-a"));
      await act(async () => { vi.advanceTimersByTime(8_000); });
      expect(sessionStatus("alpha")).toBeNull();
      expect(sidebar().getByRole("button", { name: "查看收件箱" })).toBeTruthy();
      // One new burst immediately starts the next step and clears the completed display.
      act(() => bridge.output("session-a"));
      expect(sessionStatus("alpha")).toBe("工作中");
    } finally { vi.useRealTimers(); }
  });

  it("keeps reported hookless state through terminal output and a new host snapshot", async () => {
    const reported: AppSnapshot={...snapshot,hosts:snapshot.hosts.map(host=>({...host,sessions:host.sessions.map(session=>({...session,agentType:"pi",hookState:undefined,runtimeState:"waiting" as const,attentionType:"question" as const,turnStateSource:"program-status" as const,programStatus:{state:"blocked" as const,kind:"question" as const,active:true,seq:1,observedAt:1000,stateSince:1000,app:"pi"}}))}))};
    const bridge=stub(reported);render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));await screen.findByText("connection-session-a");
    act(()=>bridge.output("session-a"));
    await waitFor(()=>expect(sessionStatus("alpha")).toBe("等待处理"));
    act(()=>bridge.push(reported));
    expect(sessionStatus("alpha")).toBe("等待处理");
    expect(bridge.invoke.mock.calls.filter(([channel])=>channel===activityChannels.notify)).toEqual([]);
  });

  it("does not also send the quiet heuristic notification for a hooked Agent stop", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const output = vi.spyOn(TerminalActivityTracker.prototype, "output");
    const bridge = stub(hookedSnapshot({ a: 1 }));
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    await screen.findByText("connection-session-a");
    act(() => void window.dispatchEvent(new Event("blur")));
    vi.useFakeTimers();
    try {
      act(() => bridge.output("session-a"));
      expect(output).toHaveBeenCalledWith("session-a");
      now += 700;
      act(() => vi.advanceTimersByTime(700));
      act(() => bridge.output("session-a"));
      act(() => bridge.push(hookedSnapshot({ a: 2 })));
      now += 2_300;
      await act(async () => vi.advanceTimersByTime(2_300));
      expect(bridge.invoke.mock.calls.filter(([channel]) => channel === activityChannels.notify)).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it("opens the session a clicked notification is about, and ignores one for a session that is gone", async () => {
    const bridge = stub();
    render(<App />);
    await findSidebarSession("alpha");
    await waitFor(() => expect(bridge.subscribed()).toBe(true));
    act(() => bridge.click({ hostId: "host-1", sessionId: "session-missing" }));
    await act(async () => undefined);
    expect(bridge.invoke.mock.calls.some(([channel]) => channel === ipcChannels.terminalOpen)).toBe(false);
    act(() => bridge.click({ hostId: "host-1", sessionId: "session-a" }));
    await waitFor(() => expect(opened(bridge.invoke, "session-a")).toBe(true));
  });

  it("opens a clicked notification's session once a window opened by the click has its sessions", async () => {
    const bridge = stub();
    render(<App />);
    // The click arrives before the sessions do.
    expect(document.querySelector(".flat-project-group")).toBeNull();
    act(() => bridge.click({ hostId: "host-1", sessionId: "session-a" }));
    await waitFor(() => expect(opened(bridge.invoke, "session-a")).toBe(true));
  });

  it("opens a notification clicked before the window listened, taking it from main once", async () => {
    const bridge = stub();
    // Main queued the click while the window was still loading: no listener got it.
    bridge.queue({ hostId: "host-1", sessionId: "session-a" });
    render(<App />);
    await waitFor(() => expect(opened(bridge.invoke, "session-a")).toBe(true));
    expect(bridge.invoke).toHaveBeenCalledWith(activityChannels.focusTake);
  });

  it("reads a finished Agent's turn once its terminal is in front of a focused window, with the feed closed", async () => {
    const settingsStore = new Map<string, string>([
      // beta was seen working before: its finished turn is unread.
      ["moshi-hub.activity", JSON.stringify({ marks: { reads: { "session:session-b": "" } } })],
    ]);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => settingsStore.get(key) ?? null,
      setItem: (key: string, value: string) => settingsStore.set(key, value),
      clear: () => settingsStore.clear(),
    });
    resetActivityStoreForTests();
    const finished = (seq: number): AppSnapshot => ({
      ...snapshot,
      hosts: snapshot.hosts.map((host) => ({
        ...host,
        sessions: host.sessions.map((session) => session.id === "session-b"
          ? { ...session, runtimeState: "idle" as const, agentType: "claude", hookState: { paneId: "%9", state: "idle" as const, seq, event: "Stop" }, lastActivityAt: `2026-11-24T09:0${seq}:00.000Z` }
          : session),
      })),
    });
    const bridge = stub(finished(6));
    render(<App />);
    act(() => void window.dispatchEvent(new Event("focus")));
    await screen.findByRole("button", { name: "查看收件箱（1）" });
    fireEvent.click(await findSidebarSession("beta"));
    await waitFor(() => expect(screen.getByRole("button", { name: "查看收件箱" })).toBeTruthy());
    expect(JSON.parse(settingsStore.get("moshi-hub.activity")!).marks.reads["session:session-b"]).toBe("h:%9:6:2026-11-24T09:06:00.000Z");
    // Its next turn finishes while it is in front of the focused window: read as it comes.
    act(() => bridge.push(finished(7)));
    await waitFor(() => expect(JSON.parse(settingsStore.get("moshi-hub.activity")!).marks.reads["session:session-b"]).toBe("h:%9:7:2026-11-24T09:07:00.000Z"));
    expect(screen.getByRole("button", { name: "查看收件箱" })).toBeTruthy();
    // With the window in the background the next one is news.
    act(() => void window.dispatchEvent(new Event("blur")));
    act(() => bridge.push(finished(8)));
    expect(await screen.findByRole("button", { name: "查看收件箱（1）" })).toBeTruthy();
  });

  /** The activity marks this window starts with (localStorage), read fresh by the store. */
  function seedActivity(marks: Record<string, unknown>): Map<string, string> {
    const settingsStore = new Map<string, string>([["moshi-hub.activity", JSON.stringify({ marks })]]);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => settingsStore.get(key) ?? null,
      setItem: (key: string, value: string) => settingsStore.set(key, value),
      clear: () => settingsStore.clear(),
    });
    resetActivityStoreForTests();
    return settingsStore;
  }
  const marksIn = (store: Map<string, string>): { reads: Record<string, string>; unread: Record<string, string> } =>
    JSON.parse(store.get("moshi-hub.activity") ?? "{}").marks;
  /** Both sessions running Claude, each with a finished turn (`seq` per session). */
  const hookedSnapshot = (seqs: { a?: number; b?: number }): AppSnapshot => ({
    ...snapshot,
    hosts: snapshot.hosts.map((host) => ({
      ...host,
      sessions: host.sessions.map((session) => {
        const seq = session.id === "session-a" ? seqs.a : seqs.b;
        if (seq === undefined) return session;
        return { ...session, runtimeState: "idle" as const, agentType: "claude", lastActivityAt: `2026-11-24T09:0${seq}:00.000Z`,
          hookState: { paneId: session.id === "session-a" ? "%8" : "%9", state: "idle" as const, seq, event: "Stop" } };
      }),
    })),
  });
  const eventOf = (id: "a" | "b", seq: number): string => `h:${id === "a" ? "%8" : "%9"}:${seq}:2026-11-24T09:0${seq}:00.000Z`;

  it("does not read a terminal covered by 新建会话 or 设置 when its Agent finishes a turn", async () => {
    const store = seedActivity({ reads: { "session:session-b": "" } });
    const bridge = stub(hookedSnapshot({ b: 6 }));
    render(<App />);
    act(() => void window.dispatchEvent(new Event("focus")));
    fireEvent.click(await findSidebarSession("beta"));
    await waitFor(() => expect(marksIn(store).reads["session:session-b"]).toBe(eventOf("b", 6)));
    // 新建会话 takes the main area: the terminal under it is not seen.
    fireEvent.click(sidebar().getByRole("button", { name: "新建任务" }));
    await screen.findByRole("region", { name: "新建会话" });
    act(() => bridge.push(hookedSnapshot({ b: 7 })));
    await act(async () => undefined);
    expect(marksIn(store).reads["session:session-b"]).toBe(eventOf("b", 6));
    expect(screen.getByRole("button", { name: "查看收件箱（1）" })).toBeTruthy();
    // Back in front, it is read.
    fireEvent.click(sidebarSession("beta"));
    await waitFor(() => expect(marksIn(store).reads["session:session-b"]).toBe(eventOf("b", 7)));
    // 设置 covers it too.
    chooseAccountItem("设置");
    await screen.findByRole("dialog", { name: "设置" });
    act(() => bridge.push(hookedSnapshot({ b: 8 })));
    await act(async () => undefined);
    expect(marksIn(store).reads["session:session-b"]).toBe(eventOf("b", 7));
  });

  it("opening a pane of a split reads that pane, not its tab, and leaves the tab's own unread mark", async () => {
    const store = seedActivity({
      reads: { "session:session-a": eventOf("a", 4), "session:session-b": eventOf("b", 5) },
      unread: { "session:session-a": eventOf("a", 4), "session:session-b": eventOf("b", 5) },
    });
    const layouts = { "session-a": {
      root: { type: "split", direction: "vertical", ratio: 0.5, first: { type: "leaf", leafId: "session-a" }, second: { type: "leaf", leafId: "session-b" } },
      activeLeafId: "session-a",
    } };
    const bridge = stub(hookedSnapshot({ a: 4, b: 5 }));
    const answer = bridge.invoke.getMockImplementation()!;
    bridge.invoke.mockImplementation(async (channel: string, payload?: unknown) => channel === ipcChannels.terminalLayoutsGet ? structuredClone(layouts) : answer(channel, payload));
    render(<App />);
    act(() => void window.dispatchEvent(new Event("focus")));
    await findSidebarSession("alpha");
    // Opened from the palette: the pane picked is read, its tab only navigated to.
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const input = within(screen.getByRole("dialog", { name: "命令" })).getByRole("combobox");
    fireEvent.change(input, { target: { value: "beta" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(opened(bridge.invoke, "session-b")).toBe(true));
    await waitFor(() => expect(marksIn(store).unread).toEqual({ "session:session-a": eventOf("a", 4) }));
  });

  it("retiring a linked terminal behind a chat leaves its replacement unseen and unread", async () => {
    const store = seedActivity({ reads: { "session:session-a": "" } });
    const linked = (seq: number): AppSnapshot => {
      const state = hookedSnapshot({ a: seq });
      return { ...state, hosts: state.hosts.map((host) => ({
        ...host, sessions: host.sessions.map((session) => session.id === "session-b"
          ? { ...session, provider: "tmux", agentType: "claude", taskId: "task-b" } : session),
      })) };
    };
    const chat: StructuredChatSummary = {
      id: "chat-1", hostId: "host-1", cwd: "/srv/beta", agent: "claude", title: "看看这个主机",
      createdAt: "2026-11-20T00:00:00Z", status: "starting",
    };
    const bridge = stub(linked(6));
    const answer = bridge.invoke.getMockImplementation()!;
    let push!: (patch: StructuredChatPatch) => void;
    const chats: StructuredChatSummary[] = [];
    bridge.invoke.mockImplementation(async (channel, payload) => {
      if (channel === handoffChannels.handoff) {
        chats.push(chat);
        return { targetMode: "chat", chat, deliveryPending: true };
      }
      if (channel === ipcChannels.structuredChatList) return [...chats];
      if (channel === ipcChannels.structuredChatSnapshot) return {
        chatId: chat.id, version: 1, snapshot: { agent: chat.agent, status: "starting", hasEarlier: false, events: [] },
      };
      return answer(channel, payload);
    });
    Object.assign(window.moshi, { onStructuredChat: (listener: typeof push) => { push = listener; return () => undefined; } });
    render(<App />);
    act(() => void window.dispatchEvent(new Event("focus")));
    fireEvent.click(await findSidebarSession("alpha"));
    await waitFor(() => expect(marksIn(store).reads["session:session-a"]).toBe(eventOf("a", 6)));
    fireEvent.click(sidebarSession("beta"));
    const beta = await screen.findByText("connection-session-b");
    expect(screen.getByRole("button", { name: "切回对话" })).toHaveProperty("disabled", false);
    fireEvent.keyDown(beta, { key: "J", code: "KeyJ", metaKey: true, shiftKey: true });
    expect(bridge.invoke).toHaveBeenCalledWith(handoffChannels.handoff, { source: { kind: "terminal", id: "session-b" }, targetMode: "chat" });
    const region = await screen.findByRole("region", { name: "聊天" });
    const pushState = vi.spyOn(window.history, "pushState");
    act(() => bridge.push(linked(7)));
    // A successful deferred handoff closes the linked source view without ending its PTY.
    await act(async () => push({ chatId: chat.id, version: 2, head: { agent: chat.agent, status: "working", hasEarlier: false } }));
    expect(screen.getByRole("region", { name: "聊天" })).toBe(region);
    expect(bridge.invoke).not.toHaveBeenCalledWith(ipcChannels.terminalEndSession, expect.anything());
    expect(pushState).not.toHaveBeenCalled();
    expect(marksIn(store).reads["session:session-a"]).toBe(eventOf("a", 6));

    fireEvent.keyDown(within(region).getByRole("textbox"), { key: "w", code: "KeyW", metaKey: true });
    await waitFor(() => expect(sidebarSession("alpha").getAttribute("aria-current")).toBe("true"));
    await waitFor(() => expect(marksIn(store).reads["session:session-a"]).toBe(eventOf("a", 7)));
  });

  it("reads a terminal opened from the palette while a dialog stays behind in the hidden Bot side", async () => {
    const store = seedActivity({ reads: { "session:session-b": "" } });
    const bridge = stub(hookedSnapshot({ b: 6 }));
    const answer = bridge.invoke.getMockImplementation()!;
    bridge.invoke.mockImplementation(async (channel: string, payload?: unknown) => channel === "bot:snapshot" ? { bots: [], conversations: [] } : answer(channel, payload));
    Object.assign(window.moshi, { onBotChanged: () => () => undefined });
    render(<App />);
    act(() => void window.dispatchEvent(new Event("focus")));
    await findSidebarSession("alpha");
    // A Bot dialog opens on the Bot side…
    fireEvent.click(sidebar().getByRole("button", { name: "Bot" }));
    fireEvent.click(await sidebar().findByRole("button", { name: "发起新对话" }));
    await waitFor(() => expect(document.querySelector(".bot-workspace [aria-modal='true']")).not.toBeNull());
    // …and ⌘K goes to a terminal, leaving the dialog in the hidden Bot side.
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const input = within(screen.getByRole("dialog", { name: "命令" })).getByRole("combobox");
    fireEvent.change(input, { target: { value: "beta" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(document.querySelector(".bot-workspace")?.hasAttribute("hidden")).toBe(true));
    expect(document.querySelector(".bot-workspace [aria-modal='true']")).not.toBeNull();
    await waitFor(() => expect(marksIn(store).reads["session:session-b"]).toBe(eventOf("b", 6)));
    // The terminal is what the user sees: its next turn is read as it comes.
    act(() => bridge.push(hookedSnapshot({ b: 7 })));
    await waitFor(() => expect(marksIn(store).reads["session:session-b"]).toBe(eventOf("b", 7)));
  });

  it("does not read a terminal while the activity view's hover card lies over it, and reads it once the card goes", async () => {
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const [left, top, right, bottom] = this.matches(".workspace__content--terminal") ? [300, 0, 1200, 800]
        : this.matches(".activity-hover") ? [310, 40, 610, 300] : [0, 0, 0, 0];
      return { left, top, right, bottom, width: right - left, height: bottom - top, x: left, y: top, toJSON: () => ({}) } as DOMRect;
    });
    const store = seedActivity({ reads: { "session:session-b": "" } });
    const bridge = stub(hookedSnapshot({ b: 6 }));
    render(<App />);
    act(() => void window.dispatchEvent(new Event("focus")));
    fireEvent.click(await findSidebarSession("beta"));
    await waitFor(() => expect(marksIn(store).reads["session:session-b"]).toBe(eventOf("b", 6)));
    fireEvent.click(screen.getByRole("button", { name: /^查看收件箱/u }));
    const row = [...document.querySelectorAll<HTMLElement>(".activity-row")].find((element) => element.textContent?.includes("beta"))!;
    fireEvent.pointerEnter(row);
    await screen.findByRole("tooltip", {}, { timeout: 2_000 });
    // The list in the sidebar does not hold reading off; the card over the terminal does.
    await new Promise((resolve) => setTimeout(resolve, 400));
    act(() => bridge.push(hookedSnapshot({ b: 7 })));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
    expect(marksIn(store).reads["session:session-b"]).toBe(eventOf("b", 6));
    fireEvent.pointerLeave(row);
    await waitFor(() => expect(marksIn(store).reads["session:session-b"]).toBe(eventOf("b", 7)), { timeout: 2_000 });
  });

  it.each([undefined, { appearance: "dark" }])("leaves the Dock badge clear with default or legacy settings %s", async (stored) => {
    const store = new Map<string, string>(stored ? [[DISPLAY_SETTINGS_STORAGE_KEY, JSON.stringify(stored)]] : []);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      clear: () => store.clear(),
    });
    const { invoke } = stub();
    render(<App />);
    await screen.findByRole("button", { name: "查看收件箱（1）" });
    await act(async () => undefined);
    expect(invoke.mock.calls.filter(([channel]) => channel === activityChannels.badge).map(([, payload]) => payload)).toEqual([{ count: 0 }]);
  });

  it("puts what the bell counts on the Dock badge only when explicitly enabled", async () => {
    const settingsStore = new Map<string, string>([[DISPLAY_SETTINGS_STORAGE_KEY, JSON.stringify({ dockBadge: true })]]);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => settingsStore.get(key) ?? null,
      setItem: (key: string, value: string) => settingsStore.set(key, value),
      clear: () => settingsStore.clear(),
    });
    const { invoke } = stub();
    const view = render(<App />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(activityChannels.badge, { count: 1 }));
    expect(screen.getByRole("button", { name: "查看收件箱（1）" })).toBeTruthy();
    view.unmount();
    invoke.mockClear();
    window.localStorage.setItem(DISPLAY_SETTINGS_STORAGE_KEY, JSON.stringify({ ...loadDisplaySettings(), dockBadge: false }));
    render(<App />);
    await screen.findByRole("button", { name: "查看收件箱（1）" });
    await act(async () => undefined);
    expect(invoke.mock.calls.filter(([channel]) => channel === activityChannels.badge).map(([, payload]) => payload)).toEqual([{ count: 0 }]);
  });

  it("deleting a session from the sidebar ends the underlying session instead of only removing its Hub entry", async () => {
    const tmuxSnapshot: AppSnapshot = {
      ...snapshot,
      hosts: snapshot.hosts.map((entry) => ({
        ...entry,
        sessions: entry.sessions.map((session) => ({ ...session, provider: "tmux" })),
      })),
    };
    const { invoke } = stub(tmuxSnapshot);
    render(<App />);
    const row = await findSidebarSession("alpha");
    fireEvent.contextMenu(row, { clientX: 40, clientY: 50 });
    fireEvent.click(screen.getByRole("menuitem", { name: "删除会话" }));
    expect(screen.getByRole("dialog").textContent).toContain("tmux 会话");
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalEndSession, { sessionId: "session-a" }));
    expect(invoke).not.toHaveBeenCalledWith(ipcChannels.sessionDelete, expect.anything());
  });

  it("saves the session deletion opt-out, blocks mode changes in the dialog and skips the next confirmation", async () => {
    const stored = new Map<string, string>();
    Object.defineProperty(window, "localStorage", { configurable: true, value: {
      getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value), clear: () => stored.clear(),
    } });
    const { invoke } = stub(snapshot);
    render(<App />);
    fireEvent.contextMenu(await findSidebarSession("alpha"));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除会话" }));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "1", code: "Digit1", metaKey: true });
    expect(sidebar().getByRole("tab", { name: "Work", selected: true })).toBeTruthy();
    expect(invoke).not.toHaveBeenCalledWith(ipcChannels.terminalEndSession, expect.anything());
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("checkbox", { name: "下次删除会话不再询问" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalEndSession, { sessionId: "session-a" }));
    expect(JSON.parse(stored.get(DISPLAY_SETTINGS_STORAGE_KEY)!)).toMatchObject({ confirmDeleteSession: false });
    fireEvent.contextMenu(await findSidebarSession("beta"), { clientX: 40, clientY: 50 });
    fireEvent.click(screen.getByRole("menuitem", { name: "删除会话" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalEndSession, { sessionId: "session-b" }));
  });

  it("applies the same deletion preference to structured chats in folded projects", async () => {
    const stored = new Map<string, string>();
    Object.defineProperty(window, "localStorage", { configurable: true, value: {
      getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value), clear: () => stored.clear(),
    } });
    const chats = ["one", "two"].map((id) => ({ id, hostId: "host-1", cwd: "/srv/app", agent: "codex", title: `Chat ${id}`, createdAt: "2026-11-30T00:00:00Z", status: "stopped" }));
    const { invoke } = stub(snapshot);
    const answer = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (channel: string, payload?: unknown) => channel === ipcChannels.structuredChatList ? chats : answer(channel, payload));
    Object.assign(window.moshi, { onStructuredChat: () => () => undefined });
    render(<App />);
    await findSidebarSession("alpha");
    fireEvent.click(await sidebar().findByRole("button", { name: /展开其余.*静默项目/ }));
    fireEvent.contextMenu(sidebar().getByRole("button", { name: "Chat one" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除" }));
    expect(screen.getByRole("dialog").textContent).toContain("Chat one");
    expect(invoke).not.toHaveBeenCalledWith(ipcChannels.structuredChatClose, expect.anything());
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("checkbox"));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.structuredChatClose, { chatId: "one", forget: true }));
    fireEvent.contextMenu(sidebar().getByRole("button", { name: "Chat two" }), { clientX: 40, clientY: 50 });
    fireEvent.click(screen.getByRole("menuitem", { name: "删除" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.structuredChatClose, { chatId: "two", forget: true }));
  });

  it("passes pasted images directly to structuredChatCreate and stages them only for terminal launches", async () => {
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:app-img"), revokeObjectURL: vi.fn() }));
    const image = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "shot.png", { type: "image/png" });

    // 1. Structured chat launch: forwards image payloads directly without SFTP staging.
    setChatSettings({ ...defaultChatSettings, enabled: true, agents: {} });
    const chat = { id: "chat-img", hostId: "host-1", cwd: "/srv/app", agent: "claude" as const, title: "看图", createdAt: "2026-11-20T00:00:00Z", status: "working" as const };
    const emptyAutopilotSnapshot = {
      projects: [],
      forges: [],
      loops: [],
      runs: [],
      openDecisions: [],
      openApprovals: [],
      settings: {},
      backends: [],
    };
    const { invoke } = stub();
    invoke.mockImplementation(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === "autopilot:snapshot") return emptyAutopilotSnapshot;
      if (channel === ipcChannels.tmuxList) return [];
      if (channel === ipcChannels.terminalOpen) return { connectionId: `connection-${(payload as { sessionId: string }).sessionId}`, transport: "ssh" };
      if (channel === ipcChannels.structuredChatCreate) return { chat };
      if (channel === ipcChannels.structuredChatList) return [chat];
      if (channel === ipcChannels.structuredChatSnapshot) {
        return { chatId: "chat-img", version: 1, snapshot: { agent: "claude", status: "working", hasEarlier: false, events: [] } };
      }
      return undefined;
    });
    const view = render(<App />);
    fireEvent.click(await sidebar().findByRole("button", { name: "新建任务" }));
    await selectComposerServer();
    const box = await screen.findByRole("textbox", { name: /第一条消息/ });
    fireEvent.paste(box, { clipboardData: { files: [image], types: ["Files"], getData: () => "" } });
    await screen.findByAltText("shot.png");
    fireEvent.change(box, { target: { value: "看图" } });
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.structuredChatCreate, expect.objectContaining({
      hostId: "host-1",
      agent: "claude",
      prompt: "看图",
      images: [{ name: "shot.png", mimeType: "image/png", data: "iVBORw==" }],
    })));
    expect(invoke).not.toHaveBeenCalledWith(ipcChannels.sessionStageImage, expect.anything());
    view.unmount();

    // 2. Terminal launch: stages image and merges escaped path into prompt, and stops capturing pastes once hidden by Tasks.
    setChatSettings({ ...defaultChatSettings, enabled: false, agents: {} });
    invoke.mockReset();
    invoke.mockImplementation(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === "autopilot:snapshot") return emptyAutopilotSnapshot;
      if (channel === ipcChannels.tmuxList) return [];
      if (channel === ipcChannels.terminalOpen) return { connectionId: `connection-${(payload as { sessionId: string }).sessionId}`, transport: "ssh" };
      if (channel === ipcChannels.sessionStageImage) return "/tmp/my shot.png";
      if (channel === ipcChannels.sessionStart) return { ...snapshot, startedSessionId: "session-a", launch: "sent" };
      return undefined;
    });
    render(<App />);
    fireEvent.click(await sidebar().findByRole("button", { name: "新建任务" }));
    const termBox = await screen.findByRole("textbox", { name: /第一条消息/ });
    // Switch to Workspace Board: NewSessionPage is hidden and must not intercept pastes.
    const boardButton = sidebar().getByRole("button", { name: "工作区看板" });
    fireEvent.click(boardButton);
    fireEvent.paste(boardButton, { clipboardData: { files: [], types: [], getData: () => "" } });
    expect(invoke).not.toHaveBeenCalledWith(ipcChannels.clipboardReadImage, expect.anything());

    // Return to New Session and submit with a pasted image.
    fireEvent.click(sidebar().getByRole("button", { name: "新建任务" }));
    await selectComposerServer();
    const activeTermBox = await screen.findByRole("textbox", { name: /第一条消息/ });
    fireEvent.paste(activeTermBox, { clipboardData: { files: [image], types: ["Files"], getData: () => "" } });
    await screen.findByAltText("shot.png");
    fireEvent.change(activeTermBox, { target: { value: "终端看图" } });
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.sessionStageImage, { hostId: "host-1", data: "iVBORw==" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.sessionStart, expect.objectContaining({
      hostId: "host-1",
      prompt: "终端看图\n\n/tmp/my\\ shot.png",
    })));
  });
});

describe("Batch B scoped surfaces and new-session drafts", () => {
  function bridge(launch: "sent" | "busy" | "failed" | "unavailable" = "sent") {
    const created = { ...snapshot.hosts[0].sessions[0], id: "draft-launched", remoteSessionId: "draft-launched" };
    const invoke = vi.fn(async (channel: string, payload?: unknown): Promise<unknown> => {
      if (channel === ipcChannels.snapshotGet) return snapshot;
      if (channel === ipcChannels.terminalOpen) return { connectionId: `connection-${(payload as { sessionId: string }).sessionId}`, transport: "ssh" };
      if (channel === surfaceChannels.htmlPreview) return { url: "http://127.0.0.1:54321/preview.html", title: "preview.html", filePath: "/repo/preview.html" };
      if (channel === surfaceChannels.tunnelResolve) return { originalUrl: "https://example.com/preview", targetUrl: "https://example.com/preview", tunneled: false, hostId: "host-1" };
      if (channel === surfaceChannels.codePopoutState) return { open: false };
      if (channel === surfaceChannels.markdownDocumentRead) return { kind: "text", diskVersion: "a", content: "# Session A preview" };
      if (channel === surfaceChannels.markdownWatchStart) return { diskVersion: "a" };
      if (channel === surfaceChannels.markdownPopoutOpen) return { open: true, windowId: "doc-1" };
      if (channel === surfaceChannels.markdownPopoutRestored || channel === surfaceChannels.markdownPopoutFocus) return true;
      if (channel === ipcChannels.remoteGitInspect) return { directory: (payload as { directory: string }).directory, detached: false, changes: [], commits: [] };
      if (channel === ipcChannels.tmuxList) return [];
      if (channel === ipcChannels.sessionStageImage) return "/tmp/draft-image.png";
      if (channel === ipcChannels.sessionStart) return { ...snapshot, hosts: [{ ...snapshot.hosts[0], sessions: [...snapshot.hosts[0].sessions, created] }], startedSessionId: created.id, launch };
    });
    Object.defineProperty(window, "moshi", { configurable: true, value: {
      invoke, send: vi.fn(), onSnapshotChanged: () => () => undefined,
      onTerminalData: () => () => undefined, onTerminalExit: () => () => undefined,
      onTerminalShellEvent: () => () => undefined, onTerminalError: () => () => undefined,
    } });
    return invoke;
  }
  const newSession = () => fireEvent.click(sidebar().getByRole("button", { name: "新建任务" }));

  it("restores the stored workbench edge only when legacy docking is enabled", async () => {
    bridge();
    window.localStorage.setItem(DISPLAY_SETTINGS_STORAGE_KEY, JSON.stringify({ surfaceDockingEnabled: true }));
    window.localStorage.setItem(SURFACE_DOCK_MODE_STORAGE_KEY, "left");
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    fireEvent.click(await screen.findByRole("button", { name: "右侧 Surface 工作台" }));
    const panel = screen.getByRole("complementary", { name: "Surface Workbench Panel" });
    expect(panel.classList.contains("right-surface-panel--dock-left")).toBe(true);
    expect(panel.closest(".workspace--dock-left")).toBeTruthy();
    fireEvent.contextMenu(within(panel).getByRole("tab"));
    expect(screen.getAllByRole("menuitemradio")).toHaveLength(4);
  });

  it.each(["closed", "return"] as const)("restores the titlebar after a Code popout and handles %s from another session", async (reason) => {
    const invoke = bridge();
    const listeners = new Set<(event: SurfaceWorkbenchEvent) => void>();
    Object.assign(window.moshi, {
      onSurfaceWorkbench: (listener: (event: SurfaceWorkbenchEvent) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    const emit = (event: SurfaceWorkbenchEvent) => act(() => { for (const listener of listeners) listener(event); });
    const ownerScopeKey = "session:session-a";
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    fireEvent.click(await screen.findByRole("button", { name: "右侧 Surface 工作台" }));
    fireEvent.click(screen.getByRole("button", { name: /^Code / }));
    await screen.findByTestId("code-editor");
    emit({ type: "code-popout-changed", open: true, ownerScopeKey });
    expect(screen.queryByRole("complementary", { name: "Surface Workbench Panel" })).toBeNull();
    expect(screen.getByRole("button", { name: "右侧 Surface 工作台", pressed: false })).toBeTruthy();
    expect(document.querySelector(".right-surface-edge-handle--popped")).toBeNull();
    expect(invoke).toHaveBeenCalledWith(surfaceChannels.windowAdjust, { expanded: false, panelWidth: 560 });
    fireEvent.click(sidebarSession("beta"));
    const betaRoute = window.history.state;
    emit({ type: "code-popout-changed", open: false, ownerScopeKey, reason, activeFilePath: "/srv/alpha/app.ts", activeLine: 13 });
    if (reason === "closed") {
      expect(window.history.state).toEqual(betaRoute);
      expect(screen.queryByRole("complementary", { name: "Surface Workbench Panel" })).toBeNull();
    } else {
      const panel = await screen.findByRole("complementary", { name: "Surface Workbench Panel" });
      expect(within(panel).getByRole("tab", { name: /^Code/, selected: true })).toBeTruthy();
      expect((await within(panel).findByTestId("code-editor")).textContent).toBe("/srv/alpha/app.ts");
      expect(window.history.state).not.toEqual(betaRoute);
      fireEvent.click(sidebarSession("beta"));
      expect(screen.queryByRole("complementary", { name: "Surface Workbench Panel" })).toBeNull();
    }
  });

  it.each([false, true])("routes a detached Markdown draft back to its owner or a live fallback (missing=%s)", async missing => {
    const invoke = bridge();
    const listeners = new Set<(event: SurfaceWorkbenchEvent) => void>();
    Object.assign(window.moshi, {
      onSurfaceWorkbench: (listener: (event: SurfaceWorkbenchEvent) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    const emit = (event: SurfaceWorkbenchEvent) => act(() => { for (const listener of listeners) listener(event); });
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    const link = (await screen.findAllByRole("button", { name: "test-file-md" }, { timeout: 5000 }))[0];
    fireEvent.click(link);
    const editor = await screen.findByRole("textbox", { name: "Markdown 编辑器" });
    fireEvent.keyDown(editor, { metaKey: true, altKey: true, key: "ø", code: "KeyO" });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(surfaceChannels.markdownPopoutOpen,
      expect.objectContaining({ ownerScopeKey: "session:session-a", filePath: "/repo/preview.md" })));
    const payload = invoke.mock.calls.find(([channel]) => channel === surfaceChannels.markdownPopoutOpen)![1] as
      import("../../shared/markdown-popout").MarkdownPopoutOpen;
    const owner = { ownerTabId: payload.ownerTabId, filePath: payload.filePath, hostId: payload.hostId,
      ownerScopeKey: missing ? "session:deleted" : payload.ownerScopeKey, windowId: "doc-1" };
    emit({ type: "markdown-popout-changed", open: true, ...owner });
    await waitFor(() => expect(screen.queryByRole("complementary", { name: "Surface Workbench Panel" })).toBeNull());
    fireEvent.click(link);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(surfaceChannels.markdownPopoutFocus,
      expect.objectContaining({ filePath: "/repo/preview.md" })));
    expect(screen.queryByRole("complementary", { name: "Surface Workbench Panel" })).toBeNull();
    fireEvent.click(sidebarSession("beta"));
    const beta = window.history.state;
    emit({ type: "markdown-popout-restore", ...owner, requestId: "restore",
      transfer: { ...payload.transfer, dirty: true, draft: "unsaved from popout", mode: "source" } });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(surfaceChannels.markdownPopoutRestored, {
      windowId: "doc-1", requestId: "restore", restored: true,
    }));
    emit({ type: "markdown-popout-changed", open: false, reason: "return", ...owner });
    const panel = screen.getByRole("complementary", { name: "Surface Workbench Panel" });
    expect(within(panel).getByRole("textbox", { name: "Markdown 编辑器" }).textContent).toContain("unsaved from popout");
    expect(within(panel).getByRole("tab", { selected: true }).dataset.tabId).toBe(payload.ownerTabId);
    expect(invoke.mock.calls.filter(([channel]) => channel === surfaceChannels.markdownDocumentRead)).toHaveLength(1);
    if (missing) {
      expect(window.history.state).toEqual(beta);
      expect(await screen.findByText(/原会话已关闭/u)).toBeTruthy();
    } else {
      expect(window.history.state).not.toEqual(beta);
      fireEvent.click(sidebarSession("beta"));
      expect(screen.queryByRole("complementary", { name: "Surface Workbench Panel" })).toBeNull();
    }
  });

  async function renderBotFileActions(): Promise<void> {
    const target = { hostId: coreHostId, cwd: "/worktrees/login" };
    vi.spyOn(botWorkspace, "BotWorkspace").mockImplementation(({ onOpenFile, onOpenDiff }) => <>
      <button onClick={() => onOpenFile?.({ ...target, filePath: "src/login.ts" })}>Bot file</button>
      <button onClick={() => onOpenFile?.({ ...target, filePath: "./docs/../plan.MDX", line: 2 })}>Bot Markdown</button>
      <button onClick={() => onOpenDiff?.({ ...target, filePath: "plan.md" })}>Bot Markdown diff</button>
      <button onClick={() => onOpenDiff?.(target)}>Bot diff</button>
    </>);
    render(<App />);
    fireEvent.click(await sidebar().findByRole("button", { name: "Bot" }));
    await screen.findByRole("button", { name: "Bot file" });
  }

  it.each(["file", "diff"])("explains how to open a local Bot %s when only a remote host is registered", async (action) => {
    const invoke = bridge();
    Object.assign(window.moshi, { localUser: "dev" });
    await renderBotFileActions();
    const route = window.history.state;
    fireEvent.click(screen.getByRole("button", { name: `Bot ${action}` }));
    expect(await screen.findByText(/设置 › SSH 主机.*localhost/u)).toBeTruthy();
    expect(window.history.state).toEqual(route);
    expect(screen.queryByRole("complementary", { name: "Surface Workbench Panel" })).toBeNull();
    expect(invoke.mock.calls.some(([, payload]) => (payload as { hostId?: string })?.hostId === FLOATING_LOCAL_HOST_ID)).toBe(false);
    act(() => resetToasts());
  });

  it.each(["file", "diff"])("opens a local Bot %s using the registered localhost ID and the task worktree", async (action) => {
    const invoke = bridge();
    const original = invoke.getMockImplementation()!;
    const remote = snapshot.hosts[0];
    const local = { ...remote, host: { ...remote.host, id: "registered-mac", address: "localhost" }, sessions: [] };
    invoke.mockImplementation(async (channel, payload) => channel === ipcChannels.snapshotGet
      ? { ...snapshot, hosts: [remote, local] } : original(channel, payload));
    Object.assign(window.moshi, { localUser: local.host.username });
    await renderBotFileActions();
    fireEvent.click(screen.getByRole("button", { name: `Bot ${action}` }));
    const editor = await screen.findByTestId("code-editor");
    await expectHomeComposer();
    expect(screen.getByRole("complementary", { name: "Surface Workbench Panel" }).contains(editor)).toBe(true);
    expect(editor.dataset.host).toBe(local.host.id);
    expect(editor.dataset.workspace).toBe("/worktrees/login");
    if (action === "file") await waitFor(() => expect(editor.textContent).toBe("/worktrees/login/src/login.ts"));
    else expect(invoke).toHaveBeenCalledWith(ipcChannels.remoteGitInspect, { hostId: local.host.id, directory: "/worktrees/login" });
    expect(invoke.mock.calls.some(([, payload]) => (payload as { hostId?: string })?.hostId === FLOATING_LOCAL_HOST_ID)).toBe(false);
  });

  it.each([false, true])("routes a Bot Markdown file to the document view unless a diff was requested (diff %s)", async diff => {
    const invoke = bridge();
    const original = invoke.getMockImplementation()!;
    const server = snapshot.hosts[0];
    const local = { ...server, host: { ...server.host, id: "registered-mac", address: "localhost" }, sessions: [] };
    invoke.mockImplementation(async (channel, payload) => {
      if (channel === ipcChannels.snapshotGet) return { ...snapshot, hosts: [server, local] };
      if (channel === surfaceChannels.markdownDocumentRead) return { kind: "text", diskVersion: "a", content: "# Plan\nDetails" };
      return original(channel, payload);
    });
    Object.assign(window.moshi, { localUser: local.host.username });
    await renderBotFileActions();
    fireEvent.click(screen.getByRole("button", { name: diff ? "Bot Markdown diff" : "Bot Markdown" }));
    if (diff) {
      await screen.findByTestId("code-editor");
      expect(invoke).toHaveBeenCalledWith(ipcChannels.remoteGitInspect, { hostId: local.host.id, directory: "/worktrees/login" });
      expect(invoke).not.toHaveBeenCalledWith(surfaceChannels.markdownDocumentRead, expect.anything());
    } else {
      await screen.findByRole("textbox", { name: "Markdown 编辑器" }, { timeout: 5000 });
      expect(invoke).toHaveBeenCalledWith(surfaceChannels.markdownDocumentRead, { hostId: local.host.id, filePath: "/worktrees/login/plan.MDX" });
      await waitFor(() => expect(document.querySelector('.md-target[data-line="2"]')).toBeTruthy());
    }
  });

  it("keeps a newer composer open when an earlier session launch completes", async () => {
    const invoke = bridge();
    const original = invoke.getMockImplementation()!;
    let finish!: (value: unknown) => void;
    invoke.mockImplementation(async (channel, payload) => channel === ipcChannels.sessionStart
      ? new Promise((resolve) => { finish = resolve; }) : original(channel, payload));
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    newSession();
    fireEvent.change(screen.getByRole("textbox", { name: /第一条消息/ }), { target: { value: "first draft" } });
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    fireEvent.click(screen.getByRole("button", { name: "关闭（Esc）" }));
    newSession();
    fireEvent.change(screen.getByRole("textbox", { name: /第一条消息/ }), { target: { value: "newer draft" } });
    await act(async () => { finish(await original(ipcChannels.sessionStart, {})); });
    expect(screen.getByRole("textbox", { name: /第一条消息/ })).toHaveProperty("value", "newer draft");
  });

  it.each(["html", "md", "url"])("restores Session A's %s preview after visiting B and the composer", async (extension) => {
    const invoke = bridge();
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    fireEvent.click((await screen.findAllByRole("button", { name: extension === "url" ? "test-web-link" : `test-file-${extension}` }, { timeout: 5_000 }))[0]);
    await waitFor(() => expect(screen.getAllByRole("tab").some((tab) => tab.closest(".right-surface-panel"))).toBe(true));
    const panel = screen.getByRole("complementary", { name: "Surface Workbench Panel" });
    const preview = extension === "md" ? await within(panel).findByRole("heading", { name: "Session A preview" }) : await within(panel).findByPlaceholderText("http://127.0.0.1:5173");
    fireEvent.click(sidebarSession("beta"));
    expect(screen.queryByRole("complementary", { name: "Surface Workbench Panel" })).toBeNull();
    fireEvent.click(sidebarSession("alpha"));
    expect(screen.getByRole("complementary", { name: "Surface Workbench Panel" })).toBe(panel);
    expect(panel.contains(preview)).toBe(true);
    invoke.mockClear();
    newSession();
    expect(await screen.findByRole("region", { name: "新建会话" })).toBeTruthy();
    expect(screen.queryByRole("complementary", { name: "Surface Workbench Panel" })).toBeNull();
    expect(document.querySelector(".workspace__workbench")?.getAttribute("aria-hidden")).toBe("true");
    expect(document.querySelector(".workspace__workbench")?.hasAttribute("inert")).toBe(true);
    expect(invoke).toHaveBeenCalledWith(surfaceChannels.webSync, []);
    fireEvent.click(sidebarSession("alpha"));
    expect(screen.getByRole("complementary", { name: "Surface Workbench Panel" })).toBe(panel);
    expect(document.querySelector(".workspace__workbench")?.hasAttribute("inert")).toBe(false);
    toggleBoard();
    expect(document.querySelector(".workspace__workbench")?.getAttribute("aria-hidden")).toBe("true");
    expect(invoke).toHaveBeenCalledWith(surfaceChannels.webSync, []);
  });

  it.each(["busy", "failed", "unavailable"] as const)("keeps the draft and its image after a %s launch", async (launch) => {
    bridge(launch);
    const revoke = vi.fn();
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:unsent", revokeObjectURL: revoke }));
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    newSession();
    const box = await screen.findByRole("textbox", { name: /第一条消息/ });
    fireEvent.change(box, { target: { value: "keep my draft" } });
    fireEvent.paste(box, { clipboardData: { files: [new File(["image"], "unsent.png", { type: "image/png" })], types: ["Files"], getData: () => "" } });
    await screen.findByAltText("unsent.png");
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    await screen.findByText("connection-draft-launched");
    newSession();
    expect(await screen.findByRole("textbox", { name: /第一条消息/ })).toHaveProperty("value", "keep my draft");
    expect(screen.getByAltText("unsent.png").getAttribute("src")).toBe("blob:unsent");
    expect(revoke).not.toHaveBeenCalledWith("blob:unsent");
  });

  it("keeps prompt and images through Back and generic +, retargets project +, and clears on request or success", async () => {
    const invoke = bridge();
    let imageId = 0;
    const revoke = vi.fn();
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => `blob:draft-${++imageId}`), revokeObjectURL: revoke }));
    render(<App />);
    fireEvent.click(await findSidebarSession("alpha"));
    newSession();
    const box = () => screen.getByRole("textbox", { name: /第一条消息/ });
    const paste = async () => {
      fireEvent.paste(box(), { clipboardData: { files: [new File(["screenshot"], "draft.png", { type: "image/png" })], types: ["Files"], getData: () => "" } });
      await screen.findByAltText("draft.png");
    };
    fireEvent.change(box(), { target: { value: "  keep this exact prompt\nwith screenshots  " } });
    await paste();
    const history = window.history.state;
    expect(history.__moshiHubWorkspace.mode).toBe("new-session");
    const pushState = vi.spyOn(window.history, "pushState");
    newSession();
    expect(pushState).not.toHaveBeenCalled();
    fireEvent.click(sidebarSession("beta"));
    const terminalHistory = window.history.state;
    expect(screen.queryByRole("region", { name: "新建会话" })).toBeNull();
    expect(revoke).not.toHaveBeenCalled();
    fireEvent(window, new PopStateEvent("popstate", { state: history }));
    expect((box() as HTMLTextAreaElement).value).toBe("  keep this exact prompt\nwith screenshots  ");
    expect(screen.getByAltText("draft.png").getAttribute("src")).toBe("blob:draft-1");
    fireEvent(window, new PopStateEvent("popstate", { state: terminalHistory }));
    expect(screen.queryByRole("region", { name: "新建会话" })).toBeNull();
    fireEvent(window, new PopStateEvent("popstate", { state: history }));
    expect(screen.getByAltText("draft.png").getAttribute("src")).toBe("blob:draft-1");
    fireEvent.click(sidebarSession("beta"));
    fireEvent.click(sidebar().getByRole("button", { name: "新建任务" }));
    expect((box() as HTMLTextAreaElement).value).toContain("keep this exact prompt");
    expect(document.querySelector(".new-session__project")?.getAttribute("title")).toBe("server:/srv/alpha");
    expect(screen.getByAltText("draft.png").getAttribute("src")).toBe("blob:draft-1");
    fireEvent.click(sidebarSession("beta"));
    fireEvent.click(sidebar().getByRole("button", { name: /在这里新建会话 · beta .*server/ }));
    expect(document.querySelector(".new-session__project")?.getAttribute("title")).toBe("server:/srv/beta");
    expect((box() as HTMLTextAreaElement).value).toContain("keep this exact prompt");
    expect(screen.getByAltText("draft.png").getAttribute("src")).toBe("blob:draft-1");
    fireEvent.click(screen.getByRole("button", { name: "清空草稿" }));
    expect((box() as HTMLTextAreaElement).value).toBe("");
    expect(screen.queryByAltText("draft.png")).toBeNull();
    expect(revoke).toHaveBeenCalledWith("blob:draft-1");
    fireEvent.change(box(), { target: { value: "launch this draft" } });
    await paste();
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.sessionStart, expect.objectContaining({ directory: "/srv/beta", prompt: "launch this draft\n\n/tmp/draft-image.png" })));
    await waitFor(() => expect(screen.queryByRole("region", { name: "新建会话" })).toBeNull());
    expect(revoke).toHaveBeenCalledWith("blob:draft-2");
    newSession();
    expect((box() as HTMLTextAreaElement).value).toBe("");
    expect(screen.queryByAltText("draft.png")).toBeNull();
  });

  it.each(["immediate", "background"])("discards active worktree sessions and falls back to the parent repo on Home when a worktree is deleted (%s)", async (mode) => {
    const REPO = "/Users/dev/ELO";
    const WT = "/Users/dev/.moshi/worktrees/ELO-25b8f153";
    const BRANCH = "moshi/25b8f153";
    const wtSession = {
      ...snapshot.hosts[0]!.sessions[0]!,
      id: "session-wt",
      hostId: "host-1",
      provider: "tmux" as const,
      remoteSessionId: "elo-wt",
      displayName: "ELO task",
      cwd: WT,
      lastActivityAt: "2026-09-08T01:00:00.000Z",
    };
    const wtSnapshot: AppSnapshot = {
      ...snapshot,
      hosts: [{
        ...snapshot.hosts[0]!,
        sessions: [wtSession],
      }],
    };
    const overview: WorktreeOverview = {
      hostId: "host-1",
      directories: {
        [REPO]: { repo: REPO, worktree: REPO, top: true },
        [WT]: { repo: REPO, worktree: WT, top: true },
      },
      repos: [{
        path: REPO,
        worktrees: [
          { path: REPO, branch: "main", main: true, bare: false, locked: false, prunable: false, moshi: false },
          { path: WT, branch: BRANCH, main: false, bare: false, locked: false, prunable: false, moshi: true },
        ],
      }],
      checkedAt: 1,
    };
    const inspectCandidate: WorktreeCleanupCandidate = {
      id: "cand-wt",
      token: "tok-1",
      hostId: "host-1",
      hostName: "server",
      repo: REPO,
      repoName: "ELO",
      path: WT,
      realPath: WT,
      name: "ELO-25b8f153",
      branch: BRANCH,
      head: "abc1234",
      missing: false,
      git: {
        checked: true,
        clean: true,
        changes: 0,
        changeSamples: [],
        ahead: 0,
        behind: 0,
        unpushed: 0,
        landedIn: "main",
        ignoredFiles: null,
        submodules: false,
        nested: [],
      },
      branchFate: "delete",
      running: {
        sessions: [{ id: "session-wt", kind: "tmux", name: "ELO task" }],
        tmux: [],
        stoppedChats: 0,
      },
      flags: [],
      fingerprint: "fp-1",
    };
    let push!: (job: WorktreeCleanupJob) => void;
    let deleted = false;
    window.sessionStorage.setItem(NEW_SESSION_DRAFT_KEY, JSON.stringify({ hostId: "host-1", directory: WT }));

    const invoke = bridge();
    const baseImpl = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (channel: string, payload?: unknown) => {
      if (channel === ipcChannels.snapshotGet) return wtSnapshot;
      if (channel === worktreeChannels.overview) {
        return deleted ? { ...overview, repos: [{ path: REPO, worktrees: [overview.repos[0]!.worktrees[0]!] }] } : overview;
      }
      if (channel === worktreeCleanupChannels.jobs) return [];
      if (channel === worktreeCleanupChannels.jobsSeen) return;
      if (channel === worktreeCleanupChannels.inspect) return inspectCandidate;
      if (channel === worktreeCleanupChannels.remove) {
        if (mode === "background") return { id: inspectCandidate.id, accepted: true, operationId: "background" };
        deleted = true;
        return { id: "cand-wt", ok: true, endedSessions: ["session-wt"], branch: { name: BRANCH, outcome: "deleted" } };
      }
      if (channel === ipcChannels.remoteGitInspect) {
        const dir = (payload as { directory?: string } | undefined)?.directory;
        if (deleted && dir === WT) throw new Error("ENOENT: directory deleted");
        return { repositoryPath: REPO, branch: "main", commits: [] };
      }
      if (channel === worktreeChannels.settingsGet) {
        return { hostId: "host-1", repo: REPO, sharedDirectories: [] };
      }
      return baseImpl(channel, payload);
    });

    window.moshi.onWorktreeCleanupJob = (listener) => { push = listener; return vi.fn(); };
    render(<App />);
    await sidebar().findByText(BRANCH);
    fireEvent.click(await findSidebarSession("ELO task"));
    await screen.findByText("connection-session-wt");

    // Delete the active worktree from its sole session's sidebar context menu.
    fireEvent.contextMenu(sidebarSession("ELO task"));
    const sessionMenu = await screen.findByRole("menu", { name: "会话操作" });
    fireEvent.click(within(sessionMenu).getByRole("menuitem", { name: "删除会话和工作树" }));
    const dialog = await screen.findByRole("dialog", { name: `删除 worktree「${BRANCH}」？` });
    const removeButton = await within(dialog).findByRole("button", { name: "删除 worktree" });
    await act(async () => { fireEvent.click(removeButton); });

    if (mode === "background") {
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.getByText("connection-session-wt")).toBeTruthy();
      const job: WorktreeCleanupJob = {
        ...inspectCandidate, operationId: "background", state: "completed", startedAt: 1,
        result: { id: inspectCandidate.id, ok: true, endedSessions: ["session-wt"] },
      };
      deleted = true;
      act(() => { push(job); push(job); });
      expect(invoke.mock.calls.filter(([channel]) => channel === worktreeCleanupChannels.jobsSeen)).toHaveLength(1);
    }

    // The active terminal is discarded, returning cleanly to Home on the parent repo ELO with no Git failure.
    const home = await screen.findByRole("region", { name: "新建会话" });
    await waitFor(() => {
      expect(within(home).getByTitle(`server:${REPO}`)).toBeTruthy();
    });
    expect(within(home).queryByText("ELO-25b8f153")).toBeNull();
    expect(within(home).queryByRole("button", { name: /Git 检测失败/ })).toBeNull();
    expect(within(home).queryByText(/没能检查这个目录的 Git 状态/)).toBeNull();
  });
});
