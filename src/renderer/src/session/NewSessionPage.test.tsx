// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrainModelOption } from "../../../shared/bot-contracts";
import type { HostRecord, HostSnapshot, RemoteGitStatus, SessionRecord, TmuxSessionInfo } from "../../../shared/contracts";
import { AgentMark } from "./new-session-menu";
import { NewSessionPage, type NewSessionPageProps } from "./NewSessionPage";
import { createNewSessionDraftStore } from "./new-session-draft";

const host: HostRecord = {
  id: "host-a",
  displayName: "host-a",
  address: "host-a.lab.example",
  sshPort: 22,
  username: "dev",
  authKind: "ssh-agent",
  preferredTransport: "ssh",
  createdAt: "2026-09-08T00:00:00.000Z",
  updatedAt: "2026-09-08T00:00:00.000Z",
};
const mac: HostRecord = { ...host, id: "mac", displayName: "本机", address: "127.0.0.1", username: "me", sessionKeeper: "daemon" };
const hosts: HostSnapshot[] = [
  { host, runtimeState: "online", sessions: [] },
  { host: mac, runtimeState: "online", sessions: [] },
];
const hubSession: SessionRecord = {
  id: "manual:1", provider: "tmux", hostId: "host-a", remoteSessionId: "example-repo-pr", tmuxPane: "example-repo-pr",
  cwd: "/home/dev/work/example-repo", runtimeState: "working",
};
const gitStatus: RemoteGitStatus = {
  directory: "/home/dev/work/example-repo",
  repositoryPath: "/home/dev/work/example-repo",
  branch: "pr-1423-review",
  branches: ["refs/heads/main", "refs/heads/pr-1423-review", "refs/remotes/origin/main"],
  detached: false,
  changes: [],
  commits: [],
};
const models: BrainModelOption[] = [
  { provider: "claude", id: "", label: "Claude（默认）", isDefault: true, supportedEfforts: ["low", "medium", "high", "xhigh", "max"] },
  { provider: "claude", id: "opus", label: "Claude Opus（最新）", supportedEfforts: ["low", "medium", "high", "xhigh", "max"] },
  { provider: "codex", id: "gpt-5.1-codex", label: "GPT-5.1 Codex", isDefault: true, supportedEfforts: ["low", "medium", "high"] },
];

function renderPage(overrides: Partial<NewSessionPageProps> = {}) {
  const props: NewSessionPageProps = {
    hosts,
    sessions: [hubSession],
    context: { hostId: "host-a", directory: "/home/dev/work/example-repo" },
    localUser: "me",
    language: "zh-CN",
    onClose: vi.fn(),
    onStart: vi.fn().mockResolvedValue(undefined),
    onAttach: vi.fn().mockResolvedValue(undefined),
    onOpenShell: vi.fn().mockResolvedValue(undefined),
    onListSessions: vi.fn().mockResolvedValue([]),
    onListDirectory: vi.fn(),
    onPickLocalDirectory: vi.fn().mockResolvedValue(null),
    onReadClipboardImage: vi.fn().mockResolvedValue(null),
    onInspectGit: vi.fn().mockResolvedValue(gitStatus),
    onModelOptions: vi.fn().mockResolvedValue(models),
    onWorktreeSettings: vi.fn().mockResolvedValue({ hostId: "host-a", repo: "/home/dev/work/example-repo", sharedDirectories: [] }),
    ...overrides,
  };
  const view = render(<NewSessionPage {...props} />);
  return { props, view };
}

const start = (): void => {
  fireEvent.keyDown(screen.getByRole("textbox", { name: /第一条消息/ }), { key: "Enter", metaKey: true });
};

let store: Map<string, string>;
beforeEach(() => {
  store = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("NewSessionPage", () => {
  it("asks what to do in the project and starts Claude there with the composer's text", async () => {
    const { props } = renderPage();
    expect(screen.getByRole("heading")).toHaveTextContent("在example-repo里做什么？");
    expect(screen.getByRole("button", { name: "或者不选项目直接开始" })).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: /第一条消息/ }), { target: { value: "看一下 PR #1423 的审查意见" } });
    await screen.findByRole("button", { name: /当前目录/ });
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith({
      hostId: "host-a",
      agent: "claude",
      directory: "/home/dev/work/example-repo",
      checkout: "current",
      permission: "default",
      prompt: "看一下 PR #1423 的审查意见",
    }));
  });

  it("starts without a project in the home directory", async () => {
    const { props } = renderPage();
    fireEvent.click(screen.getByRole("button", { name: "或者不选项目直接开始" }));
    expect(screen.getByRole("heading")).toHaveTextContent("新会话里做什么？");
    expect(screen.getByRole("button", { name: "或者选一个项目" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "开始（⌘↩）" }));
    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith({ hostId: "host-a", agent: "claude", checkout: "current", permission: "default" }));
  });

  it("offers a directory added in the sidebar as a project before any session runs there", async () => {
    const { props } = renderPage({ addedDirectories: [{ hostId: "host-a", path: "/home/dev/bench/" }] });
    // The heading's project opens the list of projects.
    fireEvent.click(within(screen.getByRole("heading")).getByRole("button", { name: /example-repo/ }));
    const menu = screen.getByRole("menu", { name: "项目" });
    fireEvent.click(within(menu).getByText("bench"));
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ hostId: "host-a", directory: "/home/dev/bench" })));
  });

  it("passes the chosen Agent, model, thinking depth and permission mode", async () => {
    const { props } = renderPage();
    const agentButton = screen.getByRole("button", { name: "Agent、模型与思考深度" });
    fireEvent.click(agentButton);
    const menu = screen.getByRole("menu", { name: "Agent" });
    await within(menu).findByRole("menuitemradio", { name: "Claude Opus（最新）" });
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: "Claude Opus（最新）" }));
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: "很高" }));
    expect(agentButton).toHaveTextContent("Opus（最新） · 很高");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "Agent" })).toBeNull();
    expect(props.onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "权限: 默认" }));
    expect(screen.getByRole("menuitemradio", { name: /只读.*plan 模式/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitemradio", { name: /只读/ }));
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({
      agent: "claude", model: "opus", effort: "xhigh", permission: "read-only",
    })));
  });

  it("offers a plain terminal, whose text is its first command and which has no Agent options", async () => {
    const { props } = renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Agent、模型与思考深度" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /终端/ }));
    expect(screen.queryByRole("button", { name: /权限/ })).toBeNull();
    const box = screen.getByRole("textbox", { name: "打开后先运行的命令（可选）" });
    fireEvent.change(box, { target: { value: "make -j8" } });
    fireEvent.click(screen.getByRole("button", { name: "打开终端（⌘↩）" }));
    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith({
      hostId: "host-a", agent: "shell", directory: "/home/dev/work/example-repo", checkout: "current", prompt: "make -j8",
    }));
  });

  it("passes no model for the default, so the host's CLI uses its own, not this Mac's", async () => {
    const { props } = renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Agent、模型与思考深度" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /^Codex/ }));
    expect(await screen.findByRole("menuitemradio", { name: /默认模型.*用主机上 CLI 自己的默认/ })).toHaveAttribute("aria-checked", "true");
    // This Mac's configured Codex model is listed, but only passed when picked.
    expect(screen.getByRole("menuitemradio", { name: "GPT-5.1 Codex" })).toHaveAttribute("aria-checked", "false");
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalled());
    expect(vi.mocked(props.onStart).mock.calls[0][0]).toEqual(expect.objectContaining({ agent: "codex" }));
    expect(vi.mocked(props.onStart).mock.calls[0][0]).not.toHaveProperty("model");
  });

  it("does not pass a remembered model this Mac's catalog no longer lists", async () => {
    store.set("moshi-hub.new-session.v1", JSON.stringify({ agent: "claude", models: { claude: "retired-model" }, effort: "auto", permission: "default" }));
    const { props } = renderPage();
    await waitFor(() => expect(props.onModelOptions).toHaveBeenCalled());
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalled());
    expect(vi.mocked(props.onStart).mock.calls[0][0]).not.toHaveProperty("model");
  });

  it("starts in a new worktree from a chosen branch, and only offers one in a git repository", async () => {
    const { props } = renderPage();
    fireEvent.click(await screen.findByRole("button", { name: /当前目录/ }));
    expect(screen.getByRole("menuitemradio", { name: /新 worktree.*从 pr-1423-review 开新分支/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitemradio", { name: /新 worktree/ }));
    fireEvent.click(screen.getByRole("button", { name: /pr-1423-review/ }));
    const branches = screen.getByRole("menu", { name: "新分支从这里开始" });
    // Local branches first, then the remote ones under their own heading.
    expect(within(branches).getByText("远程分支（会先取回最新的）")).toBeInTheDocument();
    fireEvent.click(within(branches).getByRole("menuitemradio", { name: "main" }));
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({
      checkout: "worktree", baseRef: "refs/heads/main", directory: "/home/dev/work/example-repo",
    })));
    expect(vi.mocked(props.onStart).mock.calls[0][0]).not.toHaveProperty("taskName");

    cleanup();
    renderPage({ onInspectGit: vi.fn().mockResolvedValue({ directory: "/srv/plain", detached: false, changes: [], commits: [] }) });
    await waitFor(() => expect(screen.getByRole("button", { name: /tmux/ })).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /当前目录|新 worktree/ })).toBeNull();
  });

  it("starts a new worktree from a remote branch or a commit", async () => {
    const { props } = renderPage();
    fireEvent.click(await screen.findByRole("button", { name: /当前目录/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /新 worktree/ }));
    fireEvent.click(screen.getByRole("button", { name: /pr-1423-review/ }));
    fireEvent.click(within(screen.getByRole("menu", { name: "新分支从这里开始" })).getByRole("menuitemradio", { name: "origin/main" }));
    expect(screen.getByRole("button", { name: /origin\/main/ })).toBeInTheDocument();
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ checkout: "worktree", baseRemote: "refs/remotes/origin/main" })));
    expect(vi.mocked(props.onStart).mock.calls[0][0]).not.toHaveProperty("baseRef");

    fireEvent.click(screen.getByRole("button", { name: /当前目录/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /新 worktree/ }));
    fireEvent.click(screen.getByRole("button", { name: /pr-1423-review/ }));
    const menu = screen.getByRole("menu", { name: "新分支从这里开始" });
    const commit = within(menu).getByPlaceholderText("提交哈希（至少 4 位）");
    fireEvent.change(commit, { target: { value: "HEAD~1" } });
    expect(within(menu).getByRole("button", { name: "用这个提交" })).toBeDisabled();
    expect(within(menu).getByText("提交要写成 4 到 64 位的十六进制哈希")).toBeInTheDocument();
    fireEvent.change(commit, { target: { value: "ABCDEF1234" } });
    fireEvent.click(within(menu).getByRole("button", { name: "用这个提交" }));
    expect(screen.getByRole("button", { name: /abcdef1234/ })).toBeInTheDocument();
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledTimes(2));
    expect(vi.mocked(props.onStart).mock.calls[1][0]).toMatchObject({ checkout: "worktree", baseCommit: "abcdef1234" });
  });

  it("names a new worktree's branch after the task, or as typed under 高级, and refuses a bad one before starting", async () => {
    const onWorktreeSettings = vi.fn().mockResolvedValue({ hostId: "host-a", repo: "/home/dev/work/example-repo", sharedDirectories: ["node_modules"], setupScript: "pnpm install" });
    const { props } = renderPage({ onWorktreeSettings });
    fireEvent.click(await screen.findByRole("button", { name: /当前目录/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /新 worktree/ }));
    await waitFor(() => expect(onWorktreeSettings).toHaveBeenCalledWith("host-a", "/home/dev/work/example-repo"));
    fireEvent.click(screen.getByRole("button", { name: "新分支: moshi/…" }));
    const dialog = screen.getByRole("dialog", { name: "新 worktree" });
    fireEvent.change(within(dialog).getByPlaceholderText("比如：修复登录"), { target: { value: "Fix login 登录" } });
    expect(within(dialog).getByText("分支：moshi/Fix-login-登录")).toBeInTheDocument();
    expect(within(dialog).getByText("共享目录：node_modules")).toBeInTheDocument();
    // The repository's setup script runs unless turned off for this one.
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "先运行设置脚本" }));
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ checkout: "worktree", taskName: "Fix login 登录", runSetup: false })));

    fireEvent.click(screen.getByRole("button", { name: /当前目录/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /新 worktree/ }));
    fireEvent.click(screen.getByRole("button", { name: "新分支: moshi/…" }));
    fireEvent.change(screen.getByPlaceholderText("比如：修复登录"), { target: { value: "Fix login 登录" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "先运行设置脚本" }));
    fireEvent.click(screen.getByRole("button", { name: /高级/ }));
    fireEvent.change(screen.getByPlaceholderText("feature/my-branch"), { target: { value: "bad branch" } });
    expect(screen.getByRole("button", { name: "新分支: bad branch" })).toHaveClass("is-invalid");
    start();
    expect(await screen.findByRole("alert")).toHaveTextContent("分支名不能含空格");
    expect(props.onStart).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByPlaceholderText("feature/my-branch"), { target: { value: "feature/login" } });
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledTimes(2));
    expect(vi.mocked(props.onStart).mock.calls[1][0]).toMatchObject({ taskName: "Fix login 登录", branchName: "feature/login", runSetup: false });
  });

  it("does not start an Agent that takes its first message after it starts behind the setup script with a message", async () => {
    store.set("moshi-hub.new-session.v1", JSON.stringify({ agent: "qwen-code", models: {}, effort: "auto", permission: "default" }));
    const onWorktreeSettings = vi.fn().mockResolvedValue({ hostId: "host-a", repo: "/home/dev/work/example-repo", sharedDirectories: [], setupScript: "pnpm install" });
    const { props } = renderPage({ onWorktreeSettings });
    fireEvent.click(await screen.findByRole("button", { name: /当前目录/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /新 worktree/ }));
    await waitFor(() => expect(onWorktreeSettings).toHaveBeenCalled());
    fireEvent.change(screen.getByRole("textbox", { name: /第一条消息/ }), { target: { value: "修一下 登录" } });
    start();
    expect(await screen.findByRole("alert")).toHaveTextContent("Qwen Code 要等启动后才能收第一条消息");
    expect(props.onStart).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog", { name: "新 worktree" });
    expect(within(dialog).getByText(/先运行设置脚本时，不能同时写第一条消息/u)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "先运行设置脚本" }));
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ agent: "qwen-code", runSetup: false, prompt: "修一下 登录" })));
  });

  it("does not offer a repository's setup saved for another machine behind the host", async () => {
    const onWorktreeSettings = vi.fn().mockResolvedValue({ hostId: "host-a", repo: "/home/dev/work/example-repo", sharedDirectories: ["node_modules"], setupScript: "make", needsConfirmation: true });
    const { props } = renderPage({ onWorktreeSettings });
    fireEvent.click(await screen.findByRole("button", { name: /当前目录/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /新 worktree/ }));
    await waitFor(() => expect(onWorktreeSettings).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "新分支: moshi/…" }));
    const dialog = screen.getByRole("dialog", { name: "新 worktree" });
    expect(within(dialog).getByText(/确认之前这次不会用/u)).toBeInTheDocument();
    expect(within(dialog).queryByRole("checkbox", { name: "先运行设置脚本" })).toBeNull();
    expect(within(dialog).queryByText("共享目录：node_modules")).toBeNull();
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalled());
    expect(vi.mocked(props.onStart).mock.calls[0][0]).not.toHaveProperty("runSetup");
  });

  it("shows the host's keeper as following the host, and cannot change it here", async () => {
    const { props } = renderPage({ onEditHost: vi.fn() });
    fireEvent.click(screen.getByRole("button", { name: /tmux.*跟随主机/ }));
    const keepers = screen.getByRole("menu", { name: "会话保留方式" });
    expect(within(keepers).getByRole("menuitemradio", { name: /^✓?tmux/ })).toHaveAttribute("aria-checked", "true");
    expect(within(keepers).getByRole("menuitemradio", { name: /后台进程/ })).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(within(keepers).getByRole("menuitem", { name: "编辑主机…" }));
    expect(props.onEditHost).toHaveBeenCalledWith(host);
  });

  it("lists only the host's sessions not yet in the Hub and attaches one", async () => {
    const listed: TmuxSessionInfo[] = [
      { name: "example-repo-pr", windows: 1, attachedClients: 1 },
      { name: "build-old", windows: 2, attachedClients: 1 },
      { name: "htop", windows: 1, attachedClients: 0 },
    ];
    const { props } = renderPage({ onListSessions: vi.fn().mockResolvedValue(listed) });
    expect(await screen.findByText("tmux 会话，还没接入 Hub 的有 2 个")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "接入 host-a 上已有的会话" }));
    expect(screen.queryByText("example-repo-pr")).toBeNull();
    const row = screen.getByText("build-old").closest(".new-session__attach-row") as HTMLElement;
    expect(within(row).getByText("tmux · 2 个窗口")).toBeInTheDocument();
    expect(within(row).getByText("使用中")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "接入 build-old" }));
    await waitFor(() => expect(props.onAttach).toHaveBeenCalledWith(host, listed[1]));

    fireEvent.click(screen.getByRole("button", { name: "跳过 tmux，直接打开终端" }));
    await waitFor(() => expect(props.onOpenShell).toHaveBeenCalledWith(host));
  });

  it("on a daemon host lists background sessions beside tmux ones, and its terminals are kept ones", async () => {
    const daemonSession = { name: "work", windows: 1, attachedClients: 0, backend: "moshi" as const };
    const tmuxSession = { name: "work", windows: 2, attachedClients: 0, backend: "tmux" as const };
    const { props } = renderPage({ context: { hostId: "mac" }, onListSessions: vi.fn().mockResolvedValue([daemonSession, tmuxSession]) });
    expect(screen.getByRole("button", { name: /后台进程.*跟随主机/ })).toBeInTheDocument();
    expect(await screen.findByText("后台进程和 tmux 会话，还没接入 Hub 的有 2 个")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "接入 本机 上已有的会话" }));
    const rows = [...document.querySelectorAll(".new-session__attach-row")] as HTMLElement[];
    expect(rows.map((row) => row.textContent)).toEqual(["work后台进程接入", "worktmux · 2 个窗口接入"]);
    // A plain ssh shell is not offered: on a daemon host a terminal is a kept daemon session.
    expect(screen.queryByRole("button", { name: /跳过 tmux/ })).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: "接入 work" })[1]);
    await waitFor(() => expect(props.onAttach).toHaveBeenCalledWith(mac, tmuxSession));
  });

  it("keeps tmux on this Mac's record from before the keeper setting existed", async () => {
    const oldMac = { ...mac, sessionKeeper: undefined };
    renderPage({ hosts: [{ host: oldMac, runtimeState: "online", sessions: [] }], context: { hostId: "mac" } });
    expect(screen.getByRole("button", { name: /tmux.*跟随主机/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "接入 本机 上已有的会话" }));
    expect(screen.getByRole("button", { name: "跳过 tmux，直接打开终端" })).toBeInTheDocument();
  });

  it("does not show the previous host's sessions while another host loads", async () => {
    const onListSessions = vi.fn((hostId: string) => hostId === "host-a"
      ? Promise.resolve([{ name: "old-host-session", windows: 1, attachedClients: 0 }])
      : new Promise<never>(() => undefined));
    renderPage({ onListSessions });
    fireEvent.click(screen.getByRole("button", { name: "接入 host-a 上已有的会话" }));
    await screen.findByText("old-host-session");
    fireEvent.click(screen.getByRole("button", { name: /^host-a/ }));
    const hostMenu = screen.getByRole("menu", { name: "连接到" });
    expect(within(hostMenu).getByRole("menuitemradio", { name: /本机.*me@127\.0\.0\.1 · 后台进程/ })).toBeInTheDocument();
    fireEvent.click(within(hostMenu).getByRole("menuitemradio", { name: /本机/ }));
    expect(screen.queryByText("old-host-session")).toBeNull();
    expect(screen.getByText(/正在读取/)).toBeInTheDocument();
  });

  it("picks a directory by browsing the host", async () => {
    const onListDirectory = vi.fn(async (_hostId: string, path?: string) => path === "/home/dev/src"
      ? { path: "/home/dev/src", parentPath: "/home/dev", entries: [] }
      : { path: "/home/dev", parentPath: "/home", entries: [
        { name: "src", path: "/home/dev/src", kind: "directory" as const, symbolicLink: false, size: 0 },
        { name: "notes.txt", path: "/home/dev/notes.txt", kind: "file" as const, symbolicLink: false, size: 1 },
      ] });
    renderPage({ context: { hostId: "host-a" }, sessions: [], onListDirectory });
    fireEvent.click(screen.getByRole("button", { name: /主目录/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "浏览…" }));
    expect(onListDirectory).toHaveBeenLastCalledWith("host-a", undefined);
    fireEvent.click(await screen.findByRole("menuitem", { name: "src" }));
    expect(screen.queryByRole("menuitem", { name: "notes.txt" })).toBeNull();
    await screen.findByText("没有子目录");
    fireEvent.click(screen.getByRole("button", { name: "选这个目录" }));
    expect(screen.getByRole("heading")).toHaveTextContent("在src里做什么？");
  });

  it("shows only the folder asked for last when an earlier listing answers late", async () => {
    const answers: Record<string, (listing: { path: string; parentPath?: string; entries: [] }) => void> = {};
    const onListDirectory = vi.fn((_hostId: string, path?: string) => new Promise<{ path: string; parentPath?: string; entries: [] }>((resolve) => {
      answers[path ?? "~"] = resolve;
    }));
    renderPage({ context: { hostId: "host-a" }, sessions: [], onListDirectory });
    fireEvent.click(screen.getByRole("button", { name: /主目录/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "浏览…" }));
    const field = screen.getByRole("textbox", { name: "主机上的绝对路径" });
    fireEvent.change(field, { target: { value: "/srv/a" } });
    fireEvent.submit(field.closest("form")!);
    fireEvent.change(field, { target: { value: "/srv/b" } });
    fireEvent.submit(field.closest("form")!);
    await act(async () => answers["/srv/b"]({ path: "/srv/b", parentPath: "/srv", entries: [] }));
    await act(async () => answers["/srv/a"]({ path: "/srv/a", parentPath: "/srv", entries: [] }));
    await act(async () => answers["~"]({ path: "/home/dev", parentPath: "/home", entries: [] }));
    expect(screen.getByRole("textbox", { name: "主机上的绝对路径" })).toHaveValue("/srv/b");
    fireEvent.click(screen.getByRole("button", { name: "选这个目录" }));
    expect(screen.getByRole("heading")).toHaveTextContent("在b里做什么？");
  });

  it("keeps the page and its text when starting fails, and says why", async () => {
    const { props } = renderPage({ onStart: vi.fn().mockRejectedValue(new Error("这台主机上已有名为“x”的会话")) });
    fireEvent.change(screen.getByRole("textbox", { name: /第一条消息/ }), { target: { value: "keep me" } });
    start();
    expect(await screen.findByRole("alert")).toHaveTextContent("已有名为“x”的会话");
    expect(screen.getByRole("textbox", { name: /第一条消息/ })).toHaveValue("keep me");
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it("refuses a session name tmux would not take", async () => {
    const { props } = renderPage();
    fireEvent.click(screen.getByRole("button", { name: "名称: 自动命名" }));
    fireEvent.change(screen.getByRole("textbox", { name: "名称" }), { target: { value: "my session" } });
    start();
    expect(await screen.findByRole("alert")).toHaveTextContent("会话名只能包含");
    expect(props.onStart).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("textbox", { name: "名称" }), { target: { value: "my-session" } });
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ name: "my-session" })));
  });

  it("closes with Escape, and not while a session is being made", async () => {
    let finish: () => void = () => undefined;
    const { props } = renderPage({ onStart: vi.fn(() => new Promise<void>((resolve) => { finish = resolve; })) });
    start();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(props.onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledOnce());
    await act(async () => finish());
    fireEvent.keyDown(window, { key: "Escape" });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("shows each host's connection status and offers to add one", () => {
    const onAddHost = vi.fn();
    renderPage({ hosts: [hosts[0], { host: { ...mac, autoConnect: false }, runtimeState: "disconnected", sessions: [] }], onAddHost });
    fireEvent.click(screen.getByRole("button", { name: /^host-a/ }));
    expect(screen.getByRole("menuitemradio", { name: /host-a.*已连接/ })).toBeInTheDocument();
    expect(screen.getByRole("menuitemradio", { name: /本机.*已断开/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "添加 SSH 主机…" }));
    expect(onAddHost).toHaveBeenCalled();
  });
});

describe("NewSessionPage with other catalog Agents", () => {
  const detected = (installed: string[]) => vi.fn(async (hostId: string) => ({ hostId, installed, checkedAt: "2026-11-23T00:00:00.000Z" })) as unknown as NonNullable<NewSessionPageProps["onDetectAgents"]>;
  const openAgents = async (): Promise<HTMLElement> => {
    fireEvent.click(screen.getByRole("button", { name: "Agent、模型与思考深度" }));
    return screen.getByRole("menu", { name: "Agent" });
  };

  it("lists the Agents the host has, with each one's models, typed model and own permission levels", async () => {
    const onDetectAgents = detected(["claude", "gemini", "kimi"]);
    const { props } = renderPage({ onDetectAgents });
    const menu = await openAgents();
    expect(onDetectAgents).toHaveBeenCalledWith("host-a", false);
    fireEvent.click(await within(menu).findByRole("menuitemradio", { name: /^Gemini/ }));
    expect(within(menu).getByRole("menuitemradio", { name: /^Kimi/ })).toBeInTheDocument();
    expect(within(menu).queryByRole("menuitemradio", { name: /^Cursor/ })).toBeNull();
    // Gemini's catalog models, a typed one, and no thinking depth (it has no flag for it).
    expect(within(menu).getByRole("menuitemradio", { name: /默认模型/ })).toHaveAttribute("aria-checked", "true");
    expect(within(menu).queryByRole("group", { name: "思考深度" })).toBeNull();
    fireEvent.change(within(menu).getByRole("textbox", { name: "其他模型" }), { target: { value: "gemini-3-pro-preview-0611" } });
    fireEvent.submit(within(menu).getByRole("textbox", { name: "其他模型" }));
    expect(within(menu).getByRole("menuitemradio", { name: /gemini-3-pro-preview-0611/ })).toHaveAttribute("aria-checked", "true");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByRole("button", { name: "Agent、模型与思考深度" })).toHaveTextContent("Gemini");

    fireEvent.click(screen.getByRole("button", { name: "权限: 默认" }));
    const permissions = screen.getByRole("menu", { name: "权限" });
    expect(within(permissions).getAllByRole("menuitemradio").map((item) => item.textContent)).toEqual([
      expect.stringContaining("默认"), expect.stringContaining("--yolo"),
    ]);
    fireEvent.click(within(permissions).getByRole("menuitemradio", { name: /完全访问/ }));
    fireEvent.change(screen.getByRole("textbox", { name: /第一条消息/ }), { target: { value: "看看 CI" } });
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith({
      hostId: "host-a", agent: "gemini", directory: "/home/dev/work/example-repo", checkout: "current",
      model: "gemini-3-pro-preview-0611", permission: "full", prompt: "看看 CI",
    }));
  });

  it("still offers Claude and Codex where the check missed them, saying so", async () => {
    renderPage({ onDetectAgents: detected(["gemini"]) });
    const menu = await openAgents();
    expect(await within(menu).findByRole("menuitemradio", { name: /^Claude.*没有装在这台主机上（claude）/ })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitemradio", { name: /^Codex.*没有装在这台主机上（codex）/ })).toBeInTheDocument();
  });

  it("drops a remembered level the chosen Agent has no flag for", async () => {
    store.set("moshi-hub.new-session.v1", JSON.stringify({ agent: "kimi", models: {}, effort: "high", permission: "read-only" }));
    const { props } = renderPage({ onDetectAgents: detected(["kimi"]) });
    expect(screen.getByRole("button", { name: "权限: 默认" })).toBeInTheDocument();
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith({ hostId: "host-a", agent: "kimi", directory: "/home/dev/work/example-repo", checkout: "current", permission: "default" }));
  });

  it("starts an Agent from its defaults in 设置 › Agent 启动", async () => {
    const onLaunchDefaults = vi.fn(async () => ({ agents: { grok: { model: "grok-4.6", effort: "xhigh" as const, permission: "full" as const } } }));
    const { props } = renderPage({ onDetectAgents: detected(["grok"]), onLaunchDefaults });
    const menu = await openAgents();
    await waitFor(() => expect(onLaunchDefaults).toHaveBeenCalled());
    fireEvent.click(await within(menu).findByRole("menuitemradio", { name: /^Grok/ }));
    expect(within(menu).getByRole("menuitemradio", { name: /Grok 4.6/ })).toHaveAttribute("aria-checked", "true");
    expect(within(menu).getByRole("menuitemradio", { name: "很高" })).toHaveAttribute("aria-checked", "true");
    fireEvent.keyDown(window, { key: "Escape" });
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ agent: "grok", model: "grok-4.6", effort: "xhigh", permission: "full" })));
  });

  it.each([
    ["Gemini", "gemini", "npm install -g @google/gemini-cli", "https://github.com/google-gemini/gemini-cli"],
    ["Amp", "amp", "npm install -g @sourcegraph/amp", "https://ampcode.com/manual#install"],
  ])("offers %s install instructions to copy without starting any terminal", async (name, command, install, guide) => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const onOpenExternal = vi.fn();
    const onDetectAgents = detected(["claude", "codex"]);
    const { props } = renderPage({ onDetectAgents, onOpenExternal });
    const menu = await openAgents();
    fireEvent.click(await within(menu).findByRole("menuitem", { name: /更多 Agent（\d+ 个未安装）/ }));
    fireEvent.click(within(menu).getByRole("menuitem", { name: new RegExp(`^${name}.*没有装在这台主机上（${command}）`) }));
    const prompt = within(menu).getByRole("group", { name: `安装 ${name}` });
    expect(prompt).toHaveTextContent(`${name} 没有装在 host-a 上。`);
    expect(prompt).toHaveTextContent(install);
    expect(props.onStart).not.toHaveBeenCalled();
    fireEvent.click(within(prompt).getByRole("button", { name: "安装说明" }));
    expect(onOpenExternal).toHaveBeenCalledWith(guide);
    expect(within(prompt).queryByRole("button", { name: "在新终端里安装" })).toBeNull();
    fireEvent.click(within(prompt).getByRole("button", { name: "复制命令" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(install));
    expect(props.onStart).not.toHaveBeenCalled();
    fireEvent.click(within(prompt).getByRole("button", { name: "返回" }));
    fireEvent.click(within(menu).getByRole("button", { name: "重新检测" }));
    await waitFor(() => expect(onDetectAgents).toHaveBeenLastCalledWith("host-a", true));
  });

  it("points to the install guide for an Agent with no one-line install, and checks again on request", async () => {
    const onDetectAgents = detected([]);
    renderPage({ onDetectAgents });
    const menu = await openAgents();
    fireEvent.click(await within(menu).findByRole("menuitem", { name: /更多 Agent/ }));
    fireEvent.click(within(menu).getByRole("menuitem", { name: /^Aider/ }));
    const prompt = within(menu).getByRole("group", { name: "安装 Aider" });
    expect(prompt).toHaveTextContent("没有一行命令的安装方式");
    expect(within(prompt).queryByRole("button", { name: "在新终端里安装" })).toBeNull();
    fireEvent.click(within(prompt).getByRole("button", { name: "返回" }));
    fireEvent.click(within(menu).getByRole("button", { name: "重新检测" }));
    await waitFor(() => expect(onDetectAgents).toHaveBeenLastCalledWith("host-a", true));
  });

  it("says when the check failed, and then lets any Agent be started", async () => {
    const onDetectAgents = vi.fn(async (hostId: string) => ({ hostId, installed: [], checkedAt: "", error: "没能检查 host-a 上装了哪些 Agent：The remote SSH command failed" })) as unknown as NonNullable<NewSessionPageProps["onDetectAgents"]>;
    const { props } = renderPage({ onDetectAgents });
    const menu = await openAgents();
    expect(await within(menu).findByText(/没能检查 host-a/)).toBeInTheDocument();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /其他 Agent/ }));
    fireEvent.click(within(menu).getByRole("menuitem", { name: /^Cursor/ }));
    fireEvent.keyDown(window, { key: "Escape" });
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ agent: "cursor" })));
  });
});

it("uses the configured default Agent and hides disabled Agents in the composer", async () => {
  const { props } = renderPage({ onLaunchDefaults: vi.fn().mockResolvedValue({ defaultAgent: "gemini", agents: { codex: { enabled: false }, gemini: { model: "my/gemini", permission: "full" } } }) });
  await waitFor(() => expect(screen.getByRole("button", { name: "Agent、模型与思考深度" })).toHaveTextContent("Gemini"));
  fireEvent.click(screen.getByRole("button", { name: "Agent、模型与思考深度" }));
  expect(within(screen.getByRole("menu", { name: "Agent" })).queryByText("Codex")).toBeNull();
  start();
  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ agent: "gemini", model: "my/gemini", permission: "full" })));
});

it("passes an explicitly saved custom Claude default even when the local catalog omits it", async () => {
  const { props } = renderPage({ onLaunchDefaults: vi.fn().mockResolvedValue({ defaultAgent: "claude", agents: { claude: { model: "custom/claude-deployment" } } }) });
  await waitFor(() => expect(screen.getByRole("button", { name: "Agent、模型与思考深度" })).toHaveTextContent("custom/claude-deployment"));
  fireEvent.click(screen.getByRole("button", { name: "Agent、模型与思考深度" }));
  expect(within(screen.getByRole("menu", { name: "Agent" })).getByRole("menuitemradio", { name: /custom\/claude-deployment/ })).toHaveAttribute("aria-checked", "true");
  start();
  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ model: "custom/claude-deployment" })));
});

it("seeds a new session from global defaultPermission when the Agent has no override, and falls back to default for unsupported levels", async () => {
  const onDetectAgents = vi.fn(async (hostId: string) => ({ hostId, installed: ["claude", "codex", "kimi"], checkedAt: "2026-11-26T00:00:00.000Z" })) as unknown as NonNullable<NewSessionPageProps["onDetectAgents"]>;
  const onLaunchDefaults = vi.fn().mockResolvedValue({
    defaultPermission: "auto" as const,
    agents: { codex: { permission: "read-only" as const } },
  });
  const { props } = renderPage({ onDetectAgents, onLaunchDefaults });
  await waitFor(() => expect(screen.getByRole("button", { name: "权限: Auto" })).toBeInTheDocument());
  start();
  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ agent: "claude", permission: "auto" })));

  // Per-Agent override takes precedence over global defaultPermission.
  fireEvent.click(screen.getByRole("button", { name: "Agent、模型与思考深度" }));
  fireEvent.click(within(screen.getByRole("menu", { name: "Agent" })).getByRole("menuitemradio", { name: /^Codex/ }));
  expect(screen.getByRole("button", { name: "权限: 只读" })).toBeInTheDocument();

  // Unsupported global level ("auto" on Kimi, which only supports default/full) falls back to "default".
  fireEvent.click(within(screen.getByRole("menu", { name: "Agent" })).getByRole("menuitemradio", { name: /^Kimi/ }));
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.getByRole("button", { name: "权限: 默认" })).toBeInTheDocument();
  start();
  await waitFor(() => expect(props.onStart).toHaveBeenCalledTimes(2));
  expect(vi.mocked(props.onStart).mock.calls[1][0]).toMatchObject({ agent: "kimi", permission: "default" });
});

it("always sends explicit permission: 'default' when user switches back from global/agent full permission", async () => {
  const onLaunchDefaults = vi.fn().mockResolvedValue({
    defaultPermission: "full" as const,
    agents: { claude: { permission: "full" as const } },
  });
  const { props } = renderPage({ onLaunchDefaults });
  await waitFor(() => expect(screen.getByRole("button", { name: "权限: 完全访问" })).toBeInTheDocument());

  fireEvent.click(screen.getByRole("button", { name: "权限: 完全访问" }));
  fireEvent.click(within(screen.getByRole("menu", { name: "权限" })).getByRole("menuitemradio", { name: /^默认/ }));
  expect(screen.getByRole("button", { name: "权限: 默认" })).toBeInTheDocument();

  start();
  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({
    agent: "claude",
    permission: "default",
  })));
});

it("auto-selects new worktree when global worktreeDrivenMode is enabled, and respects per-repo direct override", async () => {
  const { props } = renderPage({
    worktreeDrivenMode: true,
    onWorktreeSettings: vi.fn().mockResolvedValue({ hostId: "host-a", repo: "/home/dev/work/example-repo", sharedDirectories: [] }),
  });
  expect(await screen.findByRole("button", { name: /新 worktree/ })).toBeInTheDocument();
  start();
  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ checkout: "worktree" })));

  cleanup();
  const directRun = renderPage({
    worktreeDrivenMode: true,
    onWorktreeSettings: vi.fn().mockResolvedValue({ hostId: "host-a", repo: "/home/dev/work/example-repo", sharedDirectories: [], launchMode: "direct" }),
  });
  await waitFor(() => expect(directRun.props.onWorktreeSettings).toHaveBeenCalledWith("host-a", "/home/dev/work/example-repo"));
  expect(await screen.findByRole("button", { name: /当前目录/ })).toBeInTheDocument();
  start();
  await waitFor(() => expect(directRun.props.onStart).toHaveBeenCalledWith(expect.objectContaining({ checkout: "current" })));
});

it("auto-selects new worktree when per-repo launchMode is worktree even if global mode is off", async () => {
  const { props } = renderPage({
    worktreeDrivenMode: false,
    onWorktreeSettings: vi.fn().mockResolvedValue({ hostId: "host-a", repo: "/home/dev/work/example-repo", sharedDirectories: [], launchMode: "worktree" }),
  });
  expect(await screen.findByRole("button", { name: /新 worktree/ })).toBeInTheDocument();
  start();
  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ checkout: "worktree" })));
});

it("starts directly in the existing worktree when opened from a worktree row (fromWorktree: true)", async () => {
  const { props } = renderPage({
    worktreeDrivenMode: true,
    context: { hostId: "host-a", directory: "/home/dev/work/example-repo", fromWorktree: true },
    onWorktreeSettings: vi.fn().mockResolvedValue({ hostId: "host-a", repo: "/home/dev/work/example-repo", sharedDirectories: [], launchMode: "worktree" }),
  });
  await waitFor(() => expect(props.onWorktreeSettings).toHaveBeenCalled());
  expect(await screen.findByRole("button", { name: /当前目录/ })).toBeInTheDocument();
  start();
  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ checkout: "current" })));
});

it("defaults to new worktree when forceWorktree is true even when worktreeDrivenMode is false and repo prefers direct", async () => {
  const { props } = renderPage({
    worktreeDrivenMode: false,
    context: { hostId: "host-a", directory: "/home/dev/work/example-repo", forceWorktree: true },
    onWorktreeSettings: vi.fn().mockResolvedValue({ hostId: "host-a", repo: "/home/dev/work/example-repo", sharedDirectories: [], launchMode: "direct" }),
  });
  await waitFor(() => expect(props.onWorktreeSettings).toHaveBeenCalled());
  expect(await screen.findByRole("button", { name: /新 worktree/ })).toBeInTheDocument();
  start();
  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ checkout: "worktree" })));
});

it("keeps a manual checkout choice when repository worktree settings arrive late", async () => {
  let resolveSettings!: (value: { hostId: string; repo: string; sharedDirectories: string[]; launchMode: "worktree" }) => void;
  const onWorktreeSettings = vi.fn(() => new Promise<{ hostId: string; repo: string; sharedDirectories: string[]; launchMode: "worktree" }>((resolve) => {
    resolveSettings = resolve;
  }));
  const { props } = renderPage({ worktreeDrivenMode: false, onWorktreeSettings });
  fireEvent.click(await screen.findByRole("button", { name: /当前目录/ }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: /当前目录/ }));
  await act(async () => {
    resolveSettings({ hostId: "host-a", repo: "/home/dev/work/example-repo", sharedDirectories: [], launchMode: "worktree" });
  });
  expect(screen.getByRole("button", { name: /当前目录/ })).toBeInTheDocument();
  start();
  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ checkout: "current" })));
});

it("waits for pending repository worktree settings before launching with untouched default checkout", async () => {
  let resolveSettings!: (value: { hostId: string; repo: string; sharedDirectories: string[]; launchMode: "worktree" }) => void;
  const onWorktreeSettings = vi.fn(() => new Promise<{ hostId: string; repo: string; sharedDirectories: string[]; launchMode: "worktree" }>((resolve) => {
    resolveSettings = resolve;
  }));
  const { props } = renderPage({ worktreeDrivenMode: false, onWorktreeSettings });
  // Wait for repository inspection to finish and start worktree settings load.
  await screen.findByRole("button", { name: /当前目录/ });
  await waitFor(() => expect(onWorktreeSettings).toHaveBeenCalled());
  // Submit BEFORE onWorktreeSettings resolves.
  start();
  expect(props.onStart).not.toHaveBeenCalled();
  await act(async () => {
    resolveSettings({ hostId: "host-a", repo: "/home/dev/work/example-repo", sharedDirectories: [], launchMode: "worktree" });
  });
  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ checkout: "worktree" })));
});

it("waits for pending git inspection before launching with untouched default checkout when worktree mode is on", async () => {
  let resolveGit!: (value: RemoteGitStatus) => void;
  const onInspectGit = vi.fn(() => new Promise<RemoteGitStatus>((resolve) => { resolveGit = resolve; }));
  const onWorktreeSettings = vi.fn().mockResolvedValue({ hostId: "host-a", repo: "/home/dev/work/example-repo", sharedDirectories: [] });
  const { props } = renderPage({ worktreeDrivenMode: true, onInspectGit, onWorktreeSettings });
  // Submit immediately while onInspectGit is still pending.
  start();
  expect(props.onStart).not.toHaveBeenCalled();
  await act(async () => {
    resolveGit({
      directory: "/home/dev/work/example-repo",
      repositoryPath: "/home/dev/work/example-repo",
      branch: "main",
      detached: false,
      branches: ["refs/heads/main"],
      changes: [],
      commits: [],
    });
  });
  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ checkout: "worktree" })));
});

it("ignores an unconfirmed repository launchMode override when global worktree mode is enabled", async () => {
  const { props } = renderPage({
    worktreeDrivenMode: true,
    onWorktreeSettings: vi.fn().mockResolvedValue({
      hostId: "host-a",
      repo: "/home/dev/work/example-repo",
      sharedDirectories: [],
      launchMode: "direct",
      needsConfirmation: true,
    }),
  });
  expect(await screen.findByRole("button", { name: /新 worktree/ })).toBeInTheDocument();
  start();
  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ checkout: "worktree" })));
});

it("refuses silent fallback to current checkout when git inspection fails under worktree mode until retried or explicitly opted out", async () => {
  const onInspectGit = vi.fn().mockRejectedValue(new Error("git timed out"));
  const { props } = renderPage({ worktreeDrivenMode: true, onInspectGit });
  expect(await screen.findByRole("button", { name: /Git 检测失败/ })).toBeInTheDocument();
  start();
  expect(await screen.findByRole("alert")).toHaveTextContent("Worktree");
  expect(props.onStart).not.toHaveBeenCalled();

  // Explicit opt-out allows launching in current directory.
  fireEvent.click(screen.getByRole("button", { name: /Git 检测失败/ }));
  fireEvent.click(screen.getByRole("menuitem", { name: /当前目录/ }));
  start();
  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ checkout: "current" })));
});

it("refuses silent fallback to current checkout when git inspection fails even when global worktree mode is off", async () => {
  const onInspectGit = vi.fn().mockRejectedValue(new Error("git timed out"));
  const { props } = renderPage({ worktreeDrivenMode: false, onInspectGit });
  expect(await screen.findByRole("button", { name: /Git 检测失败/ })).toBeInTheDocument();
  start();
  expect(await screen.findByRole("alert")).toHaveTextContent("Worktree");
  expect(props.onStart).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: /Git 检测失败/ }));
  fireEvent.click(screen.getByRole("menuitem", { name: /当前目录/ }));
  start();
  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ checkout: "current" })));
});

it("refuses silent fallback to current checkout when repository worktree settings lookup fails", async () => {
  const onWorktreeSettings = vi.fn().mockRejectedValue(new Error("ssh timeout"));
  const { props } = renderPage({ worktreeDrivenMode: false, onWorktreeSettings });
  await screen.findByRole("button", { name: /当前目录/ });
  await waitFor(() => expect(onWorktreeSettings).toHaveBeenCalled());
  start();
  expect(await screen.findByRole("alert")).toHaveTextContent("worktree 设置");
  expect(props.onStart).not.toHaveBeenCalled();

  // Explicit choice allows launching in current directory.
  fireEvent.click(screen.getByRole("button", { name: /当前目录/ }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: /当前目录/ }));
  start();
  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ checkout: "current" })));
});

it("refuses silent fallback to current checkout when repository worktree settings resolves to undefined", async () => {
  const onWorktreeSettings = vi.fn().mockResolvedValue(undefined);
  const { props } = renderPage({ worktreeDrivenMode: false, onWorktreeSettings });
  await screen.findByRole("button", { name: /当前目录/ });
  await waitFor(() => expect(onWorktreeSettings).toHaveBeenCalled());
  start();
  expect(await screen.findByRole("alert")).toHaveTextContent("worktree 设置");
  expect(props.onStart).not.toHaveBeenCalled();
});

it("invalidates cached git inspection and worktree launch defaults when the host record is edited to another machine", async () => {
  const onInspectGit = vi.fn().mockResolvedValue(gitStatus);
  const onWorktreeSettings = vi.fn()
    .mockResolvedValueOnce({ hostId: "host-a", repo: "/home/dev/work/example-repo", sharedDirectories: [], launchMode: "direct" })
    .mockResolvedValueOnce({ hostId: "host-a", repo: "/home/dev/work/example-repo", sharedDirectories: [], launchMode: "direct", needsConfirmation: true });
  const { props, view } = renderPage({
    worktreeDrivenMode: true,
    onInspectGit,
    onWorktreeSettings,
  });
  await waitFor(() => expect(onWorktreeSettings).toHaveBeenCalledTimes(1));
  expect(await screen.findByRole("button", { name: /当前目录/ })).toBeInTheDocument();

  // Host record is edited to point to a different machine while NewSessionPage stays open.
  const editedHosts: HostSnapshot[] = [
    { host: { ...host, address: "10.0.0.99" }, runtimeState: "online", sessions: [] },
    hosts[1],
  ];
  view.rerender(<NewSessionPage {...props} hosts={editedHosts} />);

  await waitFor(() => expect(onInspectGit).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(onWorktreeSettings).toHaveBeenCalledTimes(2));
  // The unconfirmed direct override for the new machine must be ignored so global worktree mode applies.
  expect(await screen.findByRole("button", { name: /新 worktree/ })).toBeInTheDocument();
  start();
  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ checkout: "worktree" })));
});

it("cancels an in-flight launch when the host machine changes while awaiting repository settings", async () => {
  let resolveOldSettings!: (value: { hostId: string; repo: string; sharedDirectories: string[]; launchMode: "direct" }) => void;
  const onWorktreeSettings = vi.fn()
    .mockImplementationOnce(() => new Promise<{ hostId: string; repo: string; sharedDirectories: string[]; launchMode: "direct" }>((resolve) => {
      resolveOldSettings = resolve;
    }))
    .mockResolvedValueOnce({ hostId: "host-a", repo: "/home/dev/work/example-repo", sharedDirectories: [], launchMode: "direct", needsConfirmation: true });
  const { props, view } = renderPage({
    worktreeDrivenMode: true,
    onWorktreeSettings,
  });
  await screen.findByRole("button", { name: /新 worktree/ });
  await waitFor(() => expect(onWorktreeSettings).toHaveBeenCalledTimes(1));

  // Press Start while old machine's settings are still pending.
  start();
  expect(props.onStart).not.toHaveBeenCalled();

  // Host is edited to reach a new machine before the old settings promise resolves.
  const editedHosts: HostSnapshot[] = [
    { host: { ...host, address: "10.0.0.99" }, runtimeState: "online", sessions: [] },
    hosts[1],
  ];
  view.rerender(<NewSessionPage {...props} hosts={editedHosts} />);

  await act(async () => {
    resolveOldSettings({ hostId: "host-a", repo: "/home/dev/work/example-repo", sharedDirectories: [], launchMode: "direct" });
  });
  expect(await screen.findByRole("alert")).toHaveTextContent("已变更");
  expect(props.onStart).not.toHaveBeenCalled();
});

it("cancels pending launch preparation when NewSessionPage unmounts before lookups finish", async () => {
  let resolveSettings!: (value: { hostId: string; repo: string; sharedDirectories: string[]; launchMode: "worktree" }) => void;
  const onWorktreeSettings = vi.fn(
    () => new Promise<{ hostId: string; repo: string; sharedDirectories: string[]; launchMode: "worktree" }>((resolve) => {
      resolveSettings = resolve;
    }),
  );
  const { props, view } = renderPage({ worktreeDrivenMode: false, onWorktreeSettings });
  await screen.findByRole("button", { name: /当前目录/ });
  await waitFor(() => expect(onWorktreeSettings).toHaveBeenCalled());

  start();
  expect(props.onStart).not.toHaveBeenCalled();

  // User closes the page / navigates away while repository settings are still loading.
  view.unmount();

  await act(async () => {
    resolveSettings({ hostId: "host-a", repo: "/home/dev/work/example-repo", sharedDirectories: [], launchMode: "worktree" });
  });
  expect(props.onStart).not.toHaveBeenCalled();
});

it("disables checkout editing while a pending launch awaits repository settings", async () => {
  let resolveSettings!: (value: { hostId: string; repo: string; sharedDirectories: string[] }) => void;
  const onWorktreeSettings = vi.fn(
    () => new Promise<{ hostId: string; repo: string; sharedDirectories: string[] }>((resolve) => {
      resolveSettings = resolve;
    }),
  );
  const { props } = renderPage({ worktreeDrivenMode: false, onWorktreeSettings });
  const checkoutButton = await screen.findByRole("button", { name: /当前目录/ });
  await waitFor(() => expect(onWorktreeSettings).toHaveBeenCalled());
  expect(checkoutButton).not.toBeDisabled();

  start();
  expect(checkoutButton).toBeDisabled();

  await act(async () => {
    resolveSettings({ hostId: "host-a", repo: "/home/dev/work/example-repo", sharedDirectories: [] });
  });
  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ checkout: "current" })));
});

it("keeps fromWorktree direct checkout when switching to a worktree context on another host while NewSessionPage stays open", async () => {
  const onInspectGit = vi.fn().mockImplementation(async (_hostId: string, dir: string) => ({
    ...gitStatus,
    directory: dir,
    repositoryPath: dir,
  }));
  const onWorktreeSettings = vi.fn().mockResolvedValue({
    hostId: "mac",
    repo: "/Users/me/wt-feature",
    sharedDirectories: [],
    launchMode: "worktree",
  });
  const { props, view } = renderPage({
    worktreeDrivenMode: true,
    context: { hostId: "host-a", directory: "/home/dev/work/example-repo" },
    onInspectGit,
    onWorktreeSettings,
  });
  expect(await screen.findByRole("button", { name: /新 worktree/ })).toBeInTheDocument();

  // Click a worktree row's "+" on a different host ("mac") while NewSessionPage is already open.
  view.rerender(
    <NewSessionPage
      {...props}
      context={{ hostId: "mac", directory: "/Users/me/wt-feature", fromWorktree: true }}
    />,
  );
  await waitFor(() => expect(onInspectGit).toHaveBeenCalledWith("mac", "/Users/me/wt-feature"));
  expect(await screen.findByRole("button", { name: /当前目录/ })).toBeInTheDocument();
  start();
  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({
    hostId: "mac",
    directory: "/Users/me/wt-feature",
    checkout: "current",
  })));
});

describe("NewSessionPage local folder picker and image paste", () => {
  const dirButton = (): HTMLElement => within(document.querySelector('[data-ns-menu="dir"]') as HTMLElement).getByRole("button");

  it("opens the native folder picker instead of the inline browser when browsing on this Mac", async () => {
    const onPickLocalDirectory = vi.fn().mockResolvedValue("/Users/me/projects/demo/");
    const onListDirectory = vi.fn();
    renderPage({
      context: { hostId: "mac", directory: "/Users/me/work/moshihub" },
      sessions: [],
      onPickLocalDirectory,
      onListDirectory,
    });
    fireEvent.click(dirButton());
    fireEvent.click(screen.getByRole("menuitem", { name: "浏览…" }));
    expect(onPickLocalDirectory).toHaveBeenCalledWith("/Users/me/work/moshihub");
    expect(onListDirectory).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "选这个目录" })).toBeNull();
    await waitFor(() => expect(screen.getByRole("heading")).toHaveTextContent("在demo里做什么？"));
  });

  it("keeps the current directory when the native folder picker is cancelled", async () => {
    const onPickLocalDirectory = vi.fn().mockResolvedValue(null);
    renderPage({
      context: { hostId: "mac", directory: "/Users/me/work/moshihub" },
      sessions: [],
      onPickLocalDirectory,
    });
    fireEvent.click(dirButton());
    fireEvent.click(screen.getByRole("menuitem", { name: "浏览…" }));
    await waitFor(() => expect(onPickLocalDirectory).toHaveBeenCalledOnce());
    expect(screen.getByRole("heading")).toHaveTextContent("在moshihub里做什么？");
  });

  it("attaches pasted images, previews and removes them, and passes them to onStart", async () => {
    const createObjectURL = vi.fn(() => "blob:preview-1");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL }));
    const { props } = renderPage();
    const box = screen.getByRole("textbox", { name: /第一条消息/ });
    const image = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "shot.png", { type: "image/png" });

    fireEvent.paste(box, { clipboardData: { files: [image], types: ["Files"], getData: () => "" } });
    expect(await screen.findByAltText("shot.png")).toHaveAttribute("src", "blob:preview-1");

    // Removing the image revokes its preview URL and drops it.
    fireEvent.click(screen.getByRole("button", { name: "移去图片" }));
    expect(screen.queryByAltText("shot.png")).toBeNull();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:preview-1");

    // Paste again, add prompt text, and start.
    fireEvent.paste(box, { clipboardData: { files: [image], types: ["Files"], getData: () => "" } });
    await screen.findByAltText("shot.png");
    fireEvent.change(box, { target: { value: "帮我看看这张截图" } });
    await screen.findByRole("button", { name: /当前目录/ });
    start();

    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(
      expect.objectContaining({ hostId: "host-a", prompt: "帮我看看这张截图" }),
      [{ name: "shot.png", mimeType: "image/png", data: "iVBORw==" }],
    ));
  });

  it("starts with only a pasted image and targets whichever host is selected at launch time", async () => {
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:only-img"), revokeObjectURL: vi.fn() }));
    const { props } = renderPage();
    const box = screen.getByRole("textbox", { name: /第一条消息/ });
    const image = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "only.png", { type: "image/png" });
    fireEvent.paste(box, { clipboardData: { files: [image], types: ["Files"], getData: () => "" } });
    await screen.findByAltText("only.png");

    // Switch host to this Mac before starting.
    fireEvent.click(screen.getByRole("button", { name: /^host-a/ }));
    fireEvent.click(within(screen.getByRole("menu", { name: "连接到" })).getByRole("menuitemradio", { name: /本机/ }));
    start();

    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(
      expect.objectContaining({ hostId: "mac" }),
      [{ name: "only.png", mimeType: "image/png", data: "iVBORw==" }],
    ));
  });

  it("falls back to reading the native pasteboard when Chromium exposes no previewable image file", async () => {
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:raw-paste"), revokeObjectURL: vi.fn() }));
    const onReadClipboardImage = vi.fn().mockResolvedValue({ mimeType: "image/jpeg", data: "/9j/4A==" });
    const { props } = renderPage({ onReadClipboardImage });
    const box = screen.getByRole("textbox", { name: /第一条消息/ });

    // Simulates macOS TIFF or WeChat empty image/png clipboardData.
    fireEvent.paste(box, { clipboardData: { files: [], types: ["image/png"], getData: () => "" } });
    await waitFor(() => expect(onReadClipboardImage).toHaveBeenCalledOnce());
    expect(await screen.findByAltText("image.jpg")).toHaveAttribute("src", "blob:raw-paste");

    await screen.findByRole("button", { name: /当前目录/ });
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(
      expect.objectContaining({ hostId: "host-a" }),
      [{ name: "image.jpg", mimeType: "image/jpeg", data: "/9j/4A==" }],
    ));
  });

  it("blocks an after-start Agent behind a worktree setup script when only an image is attached", async () => {
    store.set("moshi-hub.new-session.v1", JSON.stringify({ agent: "qwen-code", models: {}, effort: "auto", permission: "default" }));
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:qwen"), revokeObjectURL: vi.fn() }));
    const onWorktreeSettings = vi.fn().mockResolvedValue({ hostId: "host-a", repo: "/home/dev/work/example-repo", sharedDirectories: [], setupScript: "pnpm install" });
    const { props } = renderPage({ onWorktreeSettings });
    fireEvent.click(await screen.findByRole("button", { name: /当前目录/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /新 worktree/ }));
    await waitFor(() => expect(onWorktreeSettings).toHaveBeenCalled());

    const box = screen.getByRole("textbox", { name: /第一条消息/ });
    const image = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "qwen.png", { type: "image/png" });
    fireEvent.paste(box, { clipboardData: { files: [image], types: ["Files"], getData: () => "" } });
    await screen.findByAltText("qwen.png");

    start();
    expect(await screen.findByRole("alert")).toHaveTextContent("Qwen Code 要等启动后才能收第一条消息");
    expect(props.onStart).not.toHaveBeenCalled();
  });

  it("keeps pasted images and shows the error when starting fails", async () => {
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:keep"), revokeObjectURL: vi.fn() }));
    const onStart = vi.fn().mockRejectedValue(new Error("SSH 上传失败"));
    renderPage({ onStart });
    const box = screen.getByRole("textbox", { name: /第一条消息/ });
    const image = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "keep.png", { type: "image/png" });
    fireEvent.paste(box, { clipboardData: { files: [image], types: ["Files"], getData: () => "" } });
    await screen.findByAltText("keep.png");
    await screen.findByRole("button", { name: /当前目录/ });

    start();
    expect(await screen.findByRole("alert")).toHaveTextContent("SSH 上传失败");
    expect(screen.getByAltText("keep.png")).toBeInTheDocument();
  });

  it("attaches an image pasted while focus is on the page outside the textarea, and enforces the 30-image limit", async () => {
    let counter = 0;
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => `blob:img-${++counter}`), revokeObjectURL: vi.fn() }));
    renderPage();
    const makeImage = (name: string) => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, { type: "image/png" });

    // Paste onto the directory button (focus outside textarea, e.g. right after closing Finder).
    fireEvent.paste(dirButton(), { clipboardData: { files: [makeImage("after-picker.png")], types: ["Files"], getData: () => "" } });
    expect(await screen.findByAltText("after-picker.png")).toBeInTheDocument();
    expect(screen.getByText("1 / 30 张图片")).toBeInTheDocument();

    // Pasting 29 more reaches the 30-image limit without error.
    const box = screen.getByRole("textbox", { name: /第一条消息/ });
    fireEvent.paste(box, {
      clipboardData: {
        files: Array.from({ length: 29 }, (_, index) => makeImage(`batch-${index}.png`)),
        types: ["Files"],
        getData: () => "",
      },
    });
    await waitFor(() => expect(screen.getAllByRole("button", { name: "移去图片" })).toHaveLength(30));
    expect(screen.getByText("30 / 30 张图片")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();

    // Pasting a 31st image is rejected with the updated limit message.
    fireEvent.paste(box, {
      clipboardData: {
        files: [makeImage("overflow.png")],
        types: ["Files"],
        getData: () => "",
      },
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("一次最多 30 张图片");
    expect(screen.getAllByRole("button", { name: "移去图片" })).toHaveLength(30);
  });

  it("ignores window-level clipboard pastes while hidden", () => {
    const onReadClipboardImage = vi.fn().mockResolvedValue({ mimeType: "image/png", data: "iVBORw==" });
    renderPage({ visible: false, onReadClipboardImage });
    const image = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "hidden.png", { type: "image/png" });
    fireEvent.paste(document.body, { clipboardData: { files: [image], types: ["Files"], getData: () => "" } });
    fireEvent.paste(document.body, { clipboardData: { files: [], types: [], getData: () => "" } });
    expect(onReadClipboardImage).not.toHaveBeenCalled();
    expect(screen.queryByAltText("hidden.png")).toBeNull();
  });

  it("applies the native pasteboard fallback when pasting outside the textarea with empty clipboardData", async () => {
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:native-unfocused"), revokeObjectURL: vi.fn() }));
    const onReadClipboardImage = vi.fn().mockResolvedValue({ mimeType: "image/png", data: "iVBORw==" });
    renderPage({ onReadClipboardImage });

    fireEvent.paste(dirButton(), { clipboardData: { files: [], types: [], getData: () => "" } });
    await waitFor(() => expect(onReadClipboardImage).toHaveBeenCalledOnce());
    expect(await screen.findByAltText("image.png")).toHaveAttribute("src", "blob:native-unfocused");
  });

  it("waits for an in-flight clipboard image read before submitting so fast Cmd+Enter does not drop it", async () => {
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:deferred"), revokeObjectURL: vi.fn() }));
    let resolveClipboard!: (value: { mimeType: "image/png"; data: string }) => void;
    const onReadClipboardImage = vi.fn(() => new Promise<{ mimeType: "image/png"; data: string }>((resolve) => {
      resolveClipboard = resolve;
    }));
    const { props } = renderPage({ onReadClipboardImage });
    await screen.findByRole("button", { name: /当前目录/ });

    const box = screen.getByRole("textbox", { name: /第一条消息/ });
    fireEvent.paste(box, { clipboardData: { files: [], types: ["image/png"], getData: () => "" } });
    // Submit immediately before the native pasteboard read resolves.
    start();
    expect(props.onStart).not.toHaveBeenCalled();

    await act(async () => {
      resolveClipboard({ mimeType: "image/png", data: "iVBORw==" });
    });
    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(
      expect.objectContaining({ hostId: "host-a" }),
      [{ name: "image.png", mimeType: "image/png", data: "iVBORw==" }],
    ));
  });

  it("aborts submission if an in-flight clipboard read fails while repository checks are still pending", async () => {
    let resolveGit!: (value: RemoteGitStatus) => void;
    let rejectClipboard!: (error: Error) => void;
    const onInspectGit = vi.fn(() => new Promise<RemoteGitStatus>((resolve) => { resolveGit = resolve; }));
    const onReadClipboardImage = vi.fn(() => new Promise<never>((_resolve, reject) => { rejectClipboard = reject; }));
    const { props } = renderPage({ onInspectGit, onReadClipboardImage });

    const box = screen.getByRole("textbox", { name: /第一条消息/ });
    fireEvent.paste(box, { clipboardData: { files: [], types: ["image/png"], getData: () => "" } });
    start();

    // Clipboard read fails BEFORE Git inspection finishes.
    await act(async () => {
      rejectClipboard(new Error("剪贴板里的图片是空的"));
    });
    await act(async () => {
      resolveGit(gitStatus);
    });

    expect(await screen.findByRole("alert")).toHaveTextContent("剪贴板里的图片是空的");
    expect(props.onStart).not.toHaveBeenCalled();
  });

  it("propagates native clipboard image-read failures even when Chromium clipboardData was empty", async () => {
    let rejectClipboard!: (error: Error) => void;
    const onReadClipboardImage = vi.fn(() => new Promise<never>((_resolve, reject) => { rejectClipboard = reject; }));
    const { props } = renderPage({ onReadClipboardImage });
    await screen.findByRole("button", { name: /当前目录/ });

    const box = screen.getByRole("textbox", { name: /第一条消息/ });
    fireEvent.change(box, { target: { value: "Explain the screenshot" } });
    fireEvent.paste(box, { clipboardData: { files: [], types: [], getData: () => "" } });
    start();

    await act(async () => {
      rejectClipboard(new Error("剪贴板里的图片读不出来"));
    });

    expect(await screen.findByRole("alert")).toHaveTextContent("剪贴板里的图片读不出来");
    expect(props.onStart).not.toHaveBeenCalled();
  });

  it("opens an enlarged lightbox when clicking a pasted image thumbnail, blocks Cmd+Enter submit, and closes only the lightbox on Escape", async () => {
    let counter = 0;
    const createSpy = vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:thumb-${++counter}`);
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    try {
      const onReadClipboardImage = vi.fn()
        .mockResolvedValueOnce({ mimeType: "image/png", data: "iVBORw==" })
        .mockResolvedValueOnce({ mimeType: "image/jpeg", data: "/9j/4AA=" });
      const { props } = renderPage({ onReadClipboardImage });
      const box = screen.getByRole("textbox", { name: /第一条消息/ });

      fireEvent.paste(box, { clipboardData: { files: [], types: ["image/png"], getData: () => "" } });
      expect(await screen.findByAltText("image.png")).toBeInTheDocument();
      fireEvent.paste(box, { clipboardData: { files: [], types: ["image/jpeg"], getData: () => "" } });
      expect(await screen.findByAltText("image.jpg")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "放大查看图片: image.png" }));
      const lightbox = screen.getByRole("dialog", { name: "图片预览" });
      expect(within(lightbox).getByRole("img", { name: "image.png" })).toHaveAttribute("src", "blob:thumb-1");
      expect(within(lightbox).getByText("1 / 2")).toBeInTheDocument();

      // Cmd+Enter must NOT submit while previewing an image.
      fireEvent.keyDown(window, { key: "Enter", metaKey: true });
      expect(props.onStart).not.toHaveBeenCalled();

      fireEvent.click(within(lightbox).getByRole("button", { name: "下一张" }));
      expect(within(lightbox).getByRole("img", { name: "image.jpg" })).toHaveAttribute("src", "blob:thumb-2");

      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: "图片预览" })).toBeNull();
      expect(props.onClose).not.toHaveBeenCalled();
    } finally {
      createSpy.mockRestore();
      revokeSpy.mockRestore();
    }
  });
});

it("preserves the complete App-owned draft across unmounts and failed launches", async () => {
  const revoke = vi.fn();
  vi.stubGlobal("URL", Object.assign(URL, { revokeObjectURL: revoke }));
  const draftStore = createNewSessionDraftStore();
  draftStore.update({ initialized: true, prompt: "exact prompt\n", images: [{ key: 7, name: "kept.png", mimeType: "image/png", data: "aW1hZ2U=", preview: "blob:kept" }], hostId: "host-a", directory: "/home/dev/work/example-repo", checkout: "worktree", checkoutChosen: true, start: { kind: "remote", ref: "refs/remotes/origin/main" }, taskName: "my task", branchName: "feature/kept", runSetup: false, name: "kept-session" });
  const onStart = vi.fn().mockRejectedValue(new Error("launch failed"));
  const { view, props } = renderPage({ draftStore, onStart, onWorktreeSettings: vi.fn().mockResolvedValue({ hostId: "host-a", repo: "/home/dev/work/example-repo", sharedDirectories: [], setupScript: "pnpm install" }) });
  expect(await screen.findByRole("button", { name: /origin\/main/ })).toBeInTheDocument();
  view.unmount();
  expect(revoke).not.toHaveBeenCalled();
  render(<NewSessionPage {...props} currentSession={{ ...hubSession, hostId: "mac", cwd: "/another" }} />);
  expect(screen.getByRole("textbox", { name: /第一条消息/ })).toHaveValue("exact prompt\n");
  expect(screen.getByAltText("kept.png")).toHaveAttribute("src", "blob:kept");
  await screen.findByRole("button", { name: /origin\/main/ });
  start();
  await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ hostId: "host-a", directory: "/home/dev/work/example-repo", checkout: "worktree", baseRemote: "refs/remotes/origin/main", taskName: "my task", branchName: "feature/kept", runSetup: false, name: "kept-session", prompt: "exact prompt\n" }), [{ name: "kept.png", mimeType: "image/png", data: "aW1hZ2U=" }]));
  expect(await screen.findByRole("alert")).toHaveTextContent("launch failed");
  expect(revoke).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "清空草稿" }));
  expect(revoke).toHaveBeenCalledWith("blob:kept");
  expect(draftStore.getSnapshot()).toMatchObject({ prompt: "", images: [], checkout: "current", start: { kind: "head" }, taskName: "", branchName: "", runSetup: true, name: "" });
});

it("does not clear a newer draft when an older launch finishes", async () => {
  const draftStore = createNewSessionDraftStore();
  draftStore.update({ initialized: true, hostId: host.id, directory: hubSession.cwd, prompt: "first", checkoutChosen: true });
  let finish!: () => void;
  const onStart = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
  const { view } = renderPage({ draftStore, onStart });
  await screen.findByRole("button", { name: /当前目录/ });
  start();
  await waitFor(() => expect(onStart).toHaveBeenCalledOnce());
  view.unmount();
  draftStore.update({ prompt: "second", name: "newer" });
  await act(async () => finish());
  expect(draftStore.getSnapshot()).toMatchObject({ prompt: "second", name: "newer" });
});

it("discards clipboard image reads that finish after Clear draft", async () => {
  let finish!: (value: { mimeType: "image/png"; data: string }) => void;
  const onReadClipboardImage = vi.fn(() => new Promise<{ mimeType: "image/png"; data: string }>((resolve) => { finish = resolve; }));
  renderPage({ onReadClipboardImage });
  const box = screen.getByRole("textbox", { name: /第一条消息/ });
  fireEvent.change(box, { target: { value: "clear me" } });
  fireEvent.paste(box, { clipboardData: { files: [], types: ["image/png"], getData: () => "" } });
  fireEvent.click(screen.getByRole("button", { name: "清空草稿" }));
  await act(async () => { finish({ mimeType: "image/png", data: "aW1hZ2U=" }); });
  expect(screen.queryByAltText("image.png")).toBeNull();
  expect(box).toHaveValue("");
});

it("resets repository-specific fields when retargeting a draft, preserving its prompt", async () => {
  const draftStore = createNewSessionDraftStore();
  draftStore.update({ initialized: true, hostId: host.id, directory: hubSession.cwd, prompt: "keep", checkout: "worktree", checkoutChosen: true, start: { kind: "local", ref: "old" }, taskName: "old task", branchName: "old branch", runSetup: false });
  const { view, props } = renderPage({ draftStore, context: { hostId: host.id, directory: hubSession.cwd } });
  await screen.findByRole("textbox", { name: /第一条消息/ });
  view.rerender(<NewSessionPage {...props} context={{ hostId: "mac", directory: "/other" }} />);
  await waitFor(() => expect(draftStore.getSnapshot()).toMatchObject({ hostId: "mac", directory: "/other", prompt: "keep", start: { kind: "head" }, taskName: "", branchName: "", runSetup: true, checkoutChosen: false }));
});


it("defaults plain terminal (shell) sessions to current directory even under worktree mode, unless the user explicitly picks new worktree", async () => {
  const { props } = renderPage({
    worktreeDrivenMode: true,
    onWorktreeSettings: vi.fn().mockResolvedValue({ hostId: "host-a", repo: "/home/dev/work/example-repo", sharedDirectories: [], launchMode: "worktree" }),
  });
  // Non-shell agent still defaults to new worktree.
  expect(await screen.findByRole("button", { name: /新 worktree/ })).toBeInTheDocument();

  // Switching to terminal (shell) automatically switches default checkout to current directory.
  fireEvent.click(screen.getByRole("button", { name: "Agent、模型与思考深度" }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: /终端/ }));
  expect(await screen.findByRole("button", { name: /当前目录/ })).toBeInTheDocument();

  // Switching back to a non-shell agent restores new worktree default when untouched.
  fireEvent.click(screen.getByRole("menuitemradio", { name: /Codex/ }));
  expect(await screen.findByRole("button", { name: /新 worktree/ })).toBeInTheDocument();

  // Switching back to terminal (shell) defaults to current directory and launches there.
  fireEvent.click(screen.getByRole("menuitemradio", { name: /终端/ }));
  expect(await screen.findByRole("button", { name: /当前目录/ })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "打开终端（⌘↩）" }));
  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({
    agent: "shell",
    checkout: "current",
  })));

  // Explicitly choosing new worktree for terminal (shell) is respected.
  fireEvent.click(screen.getByRole("button", { name: /当前目录/ }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: /新 worktree/ }));
  expect(screen.getByRole("button", { name: /新 worktree/ })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "打开终端（⌘↩）" }));
  await waitFor(() => expect(props.onStart).toHaveBeenLastCalledWith(expect.objectContaining({
    agent: "shell",
    checkout: "worktree",
  })));
});

it("does not block plain terminal (shell) launch when repository worktree settings fail to load", async () => {
  window.localStorage.setItem("moshi-hub.new-session.v1", JSON.stringify({ agent: "shell", models: {}, effort: "auto", permission: "default" }));
  const onWorktreeSettings = vi.fn().mockRejectedValue(new Error("ssh timeout"));
  const { props } = renderPage({ worktreeDrivenMode: true, onWorktreeSettings });
  await screen.findByRole("button", { name: /当前目录/ });
  await waitFor(() => expect(onWorktreeSettings).toHaveBeenCalled());
  fireEvent.click(screen.getByRole("button", { name: "打开终端（⌘↩）" }));
  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({
    agent: "shell",
    checkout: "current",
  })));
});

it.each(["claude", "codex", "gemini", "qwen-code", "shell"] as const)("renders the native %s brand icon", (agent) => {
  const { container } = render(<AgentMark agent={agent} />);
  expect(container.querySelector(".new-session__mark .agent-glyph")).toBeInTheDocument();
  expect(container.querySelector(".agent-glyph svg, .agent-glyph img")).toBeInTheDocument();
});

it("lists custom agents grouped with protocol tags, displays the selected custom agent, and submits custom:<id>", async () => {
  const customAgents = [
    {
      id: "internal-cli",
      displayName: "Internal Coder",
      protocol: "cli" as const,
      command: "/usr/local/bin/coder",
      args: ["--interactive"],
    },
    {
      id: "team-acp",
      displayName: "Team ACP",
      protocol: "acp" as const,
      command: "/usr/local/bin/team-acp",
      args: ["--stdio"],
    },
    {
      id: "company-openai",
      displayName: "Company LLM",
      protocol: "openai-compatible" as const,
      baseUrl: "https://llm.internal/v1",
      model: "gpt-4.1",
      apiKeyEnv: "COMPANY_API_KEY",
    },
  ];
  const { props } = renderPage({
    onCustomAgents: vi.fn().mockResolvedValue(customAgents),
  });

  const agentButton = screen.getByRole("button", { name: "Agent、模型与思考深度" });
  fireEvent.click(agentButton);
  const menu = screen.getByRole("menu", { name: "Agent" });
  expect(await within(menu).findByText("自定义 Agent")).toBeInTheDocument();

  const cliItem = within(menu).getByRole("menuitemradio", { name: /Internal Coder.*CLI/u });
  const acpItem = within(menu).getByRole("menuitemradio", { name: /Team ACP.*ACP/u });
  const openaiItem = within(menu).getByRole("menuitemradio", { name: /Company LLM.*OpenAI/u });
  expect(cliItem).toBeInTheDocument();
  expect(acpItem).toBeInTheDocument();
  expect(openaiItem).toBeInTheDocument();

  fireEvent.click(openaiItem);
  expect(agentButton).toHaveTextContent("Company LLM");
  expect(agentButton).toHaveTextContent("OpenAI");
  expect(screen.queryByRole("button", { name: /权限/ })).toBeNull();

  await screen.findByRole("button", { name: /当前目录/ });
  fireEvent.change(screen.getByRole("textbox", { name: /第一条消息.*Company LLM/u }), {
    target: { value: "Review the diff" },
  });
  fireEvent.click(screen.getByRole("button", { name: "开始（⌘↩）" }));
  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith({
    hostId: "host-a",
    agent: "custom:company-openai",
    directory: "/home/dev/work/example-repo",
    checkout: "current",
    prompt: "Review the diff",
  }));
});

it("loads custom agents through window.moshi.invoke when onCustomAgents is not passed and shows English section copy", async () => {
  const invoke = vi.fn(async (channel: string) => {
    if (channel === "customAgents:list") {
      return [
        {
          id: "local-cli",
          displayName: "Local CLI",
          protocol: "cli",
          command: "/usr/local/bin/local-cli",
          args: [],
        },
      ];
    }
    return undefined;
  });
  vi.stubGlobal("moshi", { invoke });

  const { props } = renderPage({ language: "en" });
  const agentButton = screen.getByRole("button", { name: "Agent, model and thinking" });
  fireEvent.click(agentButton);
  const menu = screen.getByRole("menu", { name: "Agent" });
  expect(await within(menu).findByText("Custom Agents")).toBeInTheDocument();
  fireEvent.click(within(menu).getByRole("menuitemradio", { name: /Local CLI.*CLI/u }));
  expect(agentButton).toHaveTextContent("Local CLI");
  expect(agentButton).toHaveTextContent("CLI");

  await screen.findByRole("button", { name: /Current checkout/ });
  fireEvent.click(screen.getByRole("button", { name: "Start (⌘↩)" }));
  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({
    hostId: "host-a",
    agent: "custom:local-cli",
  })));
});

it("loads custom agents through window.moshi.customAgents.list when present", async () => {
  const list = vi.fn().mockResolvedValue([
    {
      id: "bridge-acp",
      displayName: "Bridge ACP",
      protocol: "acp",
      command: "/usr/local/bin/bridge-acp",
      args: ["--stdio"],
    },
  ]);
  vi.stubGlobal("moshi", { customAgents: { list } });

  const { props } = renderPage();
  const agentButton = screen.getByRole("button", { name: "Agent、模型与思考深度" });
  fireEvent.click(agentButton);
  const menu = screen.getByRole("menu", { name: "Agent" });
  expect(await within(menu).findByText("自定义 Agent")).toBeInTheDocument();
  fireEvent.click(within(menu).getByRole("menuitemradio", { name: /Bridge ACP.*ACP/u }));
  expect(agentButton).toHaveTextContent("Bridge ACP");
  expect(agentButton).toHaveTextContent("ACP");

  await screen.findByRole("button", { name: /当前目录/ });
  fireEvent.click(screen.getByRole("button", { name: "开始（⌘↩）" }));
  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({
    hostId: "host-a",
    agent: "custom:bridge-acp",
  })));
});
