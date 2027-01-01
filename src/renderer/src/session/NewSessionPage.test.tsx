// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentDetection } from "../../../shared/agent-launch-defaults";
import type { BrainModelOption } from "../../../shared/bot-contracts";
import { cloudChannels, CODEX_CLOUD_MAX_IMAGES_BASE64_BYTES, CODEX_CLOUD_WEB_URL, type AgyCloudStatus, type CloudProjectRecord, type CodexCloudStatus, type SaveCloudProjectInput } from "../../../shared/cloud-sessions";
import { providerAccountChannels } from "../../../shared/provider-accounts";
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
const gitStatus = {
  directory: "/home/dev/work/example-repo",
  repositoryPath: "/home/dev/work/example-repo",
  branch: "pr-1423-review",
  branches: ["refs/heads/main", "refs/heads/pr-1423-review", "refs/remotes/origin/main"],
  detached: false,
  changes: [],
  commits: [],
} satisfies RemoteGitStatus;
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

function projectButton(): HTMLElement {
  return document.querySelector<HTMLButtonElement>('[data-ns-menu="project"] > .fast-composer-trigger')!;
}

function chooseCloud(provider: "Codex" | "AGY"): void {
  fireEvent.click(screen.getByTitle("连接到"));
  fireEvent.click(screen.getByRole("menuitem", { name: /^云端/ }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: provider + " 云端" }));
}

function openManualOverride(field: string): HTMLInputElement {
  fireEvent.click(projectButton());
  fireEvent.click(screen.getByText(/^(手动指定|Override) /));
  return screen.getByLabelText(field) as HTMLInputElement;
}

function openProjectDialog(): HTMLElement {
  fireEvent.click(projectButton());
  fireEvent.click(screen.getByRole("menuitem", { name: "新建项目" }));
  return screen.getByRole("dialog", { name: "创建项目" });
}

function openOptions(): HTMLElement {
  fireEvent.click(screen.getByRole("button", { name: "会话选项" }));
  return screen.getByRole("menu", { name: "会话选项" });
}

function openAttachSubmenu(optionsMenu?: HTMLElement): HTMLElement {
  const menu = optionsMenu ?? openOptions();
  fireEvent.click(within(menu).getByRole("menuitem", { name: /接入已有会话|Attach existing session/ }));
  return screen.getByRole("menu", { name: /接入已有会话|Attach existing session/ });
}

function openAgentMenu(): HTMLElement {
  fireEvent.click(screen.getByRole("button", { name: "Agent、模型与思考深度" }));
  return screen.getByRole("menu", { name: "Agent" });
}

function openPermissions(): HTMLElement {
  fireEvent.click(screen.getByRole("button", { name: /^权限 · / }));
  return screen.getByRole("menu", { name: "权限" });
}

function checkedPermission(): HTMLElement {
  return within(screen.getByRole("menu", { name: "权限" })).getByRole("menuitemradio", { checked: true });
}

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
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

describe("NewSessionPage target selection", () => {
  it("starts on this computer with an empty host list without waiting for the next snapshot", async () => {
    const onEnsureLocalHost = vi.fn().mockResolvedValue(mac);
    const { props } = renderPage({ hosts: [], sessions: [], context: undefined, onEnsureLocalHost });
    const footer = within(document.querySelector<HTMLElement>(".fast-composer-footer")!);
    expect(footer.getByRole("button", { name: "此计算机" })).toBeEnabled();
    expect(footer.queryByRole("button", { name: /终端/ })).toBeNull();
    expect(projectButton()).toHaveTextContent("选择项目");
    expect(document.querySelector('[data-ns-menu="checkout"]')).toBeNull();
    const box = screen.getByRole("textbox");
    expect(box).toHaveFocus();
    expect(onEnsureLocalHost).not.toHaveBeenCalled();
    expect(props.onListSessions).not.toHaveBeenCalled();
    fireEvent.change(box, { target: { value: "Check the build" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(props.onStart).toHaveBeenCalledExactlyOnceWith({
      hostId: mac.id, agent: "claude", checkout: "current", permission: "default", prompt: "Check the build",
    }));
    expect(onEnsureLocalHost).toHaveBeenCalledOnce();
    expect(box).toHaveValue("");
  });

  it("registers and pins a native folder, preserving it across the first host snapshot and Git inspection", async () => {
    const onEnsureLocalHost = vi.fn().mockResolvedValue(mac);
    const onPinLocalDirectory = vi.fn();
    const onPickLocalDirectory = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce("/Users/me/demo/");
    const { props, view } = renderPage({
      hosts: [], context: undefined, worktreeDrivenMode: true,
      onEnsureLocalHost, onPinLocalDirectory, onPickLocalDirectory,
    });
    const dialog = openProjectDialog();
    expect(within(dialog).getByRole("tab", { name: "此计算机", selected: true })).toBeInTheDocument();
    const add = within(dialog).getByRole("button", { name: "添加文件夹" });
    fireEvent.click(add);
    await waitFor(() => expect(add).toBeEnabled());
    expect(dialog).toBeInTheDocument();
    expect(onEnsureLocalHost).not.toHaveBeenCalled();
    expect(onPinLocalDirectory).not.toHaveBeenCalled();
    fireEvent.click(add);
    await waitFor(() => expect(onPinLocalDirectory).toHaveBeenCalledExactlyOnceWith(mac.id, "/Users/me/demo"));
    expect(dialog).not.toBeInTheDocument();
    expect(onPickLocalDirectory).toHaveBeenLastCalledWith(undefined);
    expect(props.onListDirectory).not.toHaveBeenCalled();
    expect(props.onInspectGit).toHaveBeenCalledWith(mac.id, "/Users/me/demo");
    view.rerender(<NewSessionPage {...props} hosts={hosts} />);
    expect(projectButton()).toHaveTextContent("demo");
    await screen.findByRole("button", { name: "新 worktree" });
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({
      hostId: mac.id, directory: "/Users/me/demo", checkout: "worktree",
    })));
    expect(onEnsureLocalHost).toHaveBeenCalledOnce();
  });

  it("starts only once when the host snapshot arrives during registration and forgets the host after deletion", async () => {
    let finish!: (value: HostRecord) => void;
    const onEnsureLocalHost = vi.fn(() => new Promise<HostRecord>((resolve) => { finish = resolve; }));
    const { props, view } = renderPage({ hosts: [], context: undefined, onEnsureLocalHost });
    const send = screen.getByRole("button", { name: "开始任务" });
    fireEvent.click(send);
    expect(send).toBeDisabled();
    view.rerender(<NewSessionPage {...props} hosts={hosts} />);
    expect(props.onStart).not.toHaveBeenCalled();
    await act(async () => finish(mac));
    expect(props.onStart).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ hostId: mac.id }));
    view.rerender(<NewSessionPage {...props} hosts={[hosts[0]]} />);
    fireEvent.click(send);
    expect(onEnsureLocalHost).toHaveBeenCalledTimes(2);
    view.unmount();
    await act(async () => finish(mac));
    expect(props.onStart).toHaveBeenCalledOnce();
  });

  it("prefers a registered local host to an online server, and pins new folders without re-registering", async () => {
    const onPinLocalDirectory = vi.fn();
    const { props } = renderPage({
      context: undefined,
      hosts: [hosts[0], { ...hosts[1], runtimeState: "offline" }],
      onEnsureLocalHost: vi.fn(), onPinLocalDirectory, onPickLocalDirectory: vi.fn().mockResolvedValue("/Users/me/elo"),
    });
    expect(screen.getByRole("button", { name: "此计算机" })).toBeEnabled();
    fireEvent.click(within(openProjectDialog()).getByRole("button", { name: "添加文件夹" }));
    await waitFor(() => expect(onPinLocalDirectory).toHaveBeenCalledExactlyOnceWith(mac.id, "/Users/me/elo"));
    expect(props.onEnsureLocalHost).not.toHaveBeenCalled();
  });

  it("honors the current session ahead of the default local host", async () => {
    const { props } = renderPage({ context: undefined, currentSession: hubSession });
    expect(screen.getByRole("button", { name: host.displayName })).toBeInTheDocument();
    expect(projectButton()).toHaveTextContent("example-repo");
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({
      hostId: host.id, directory: hubSession.cwd,
    })));
  });

  it("removes direct Start terminal from the + menu while keeping Terminal selectable in the Agent menu", async () => {
    const ensured = { ...mac, sessionKeeper: "daemon" as const };
    const onEnsureLocalHost = vi.fn().mockResolvedValue(ensured);
    const { props } = renderPage({ hosts: [hosts[0]], context: undefined, onEnsureLocalHost });
    expect(screen.getByRole("button", { name: "此计算机" })).toBeInTheDocument();
    const options = openOptions();
    expect(within(options).getByText("添加上下文")).toBeInTheDocument();
    expect(within(options).getByRole("menuitem", { name: "文件" })).toBeEnabled();
    expect(within(options).getByRole("menuitem", { name: "文件夹" })).toBeEnabled();
    expect(within(options).queryByRole("menuitem", { name: "直接启动终端" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Agent、模型与思考深度" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "Agent" })).getByRole("menuitemradio", { name: /终端/ }));
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    await waitFor(() => expect(props.onStart).toHaveBeenCalledExactlyOnceWith({ hostId: mac.id, agent: "shell", checkout: "current" }));
  });

  it("keeps the draft and offers setup or an inline error when local registration is unavailable", async () => {
    const onAddHost = vi.fn();
    const { props, view } = renderPage({ hosts: [], onAddHost });
    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "Keep this" } });
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    await waitFor(() => expect(box).toBeEnabled());
    expect(onAddHost).toHaveBeenCalledOnce();
    view.rerender(<NewSessionPage {...props} onAddHost={undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    expect(await screen.findByRole("alert")).toHaveClass("fast-composer-error");
    expect(props.onStart).not.toHaveBeenCalled();
    expect(box).toHaveValue("Keep this");
  });

  it("handles failed registration and retries without falling back to an available server", async () => {
    const onEnsureLocalHost = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Registration failed")).mockResolvedValueOnce(mac);
    const { props } = renderPage({ hosts: [hosts[0]], context: undefined, onEnsureLocalHost });
    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "Try again" } });
    start();
    expect(await screen.findByRole("alert")).toHaveTextContent("无法连接此计算机");
    start();
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Registration failed"));
    expect(props.onStart).not.toHaveBeenCalled();
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ hostId: mac.id, prompt: "Try again" })));
  });

  it("opens Cloud and SSH flyouts by hover or click, and resets them on close", () => {
    const onEditHost = vi.fn();
    const onAddHost = vi.fn();
    renderPage({ context: undefined, onEditHost, onAddHost });
    const trigger = screen.getByRole("button", { name: "此计算机" });
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "连接到" });
    expect(menu).toHaveClass("fast-composer-popover--env");
    expect([...menu.querySelectorAll(".env-menu__title")].map((node) => node.textContent)).toEqual(["此计算机", "云端", "SSH 主机"]);
    expect(menu.querySelector(".new-session__attach-list")).toBeNull();
    expect(menu).not.toHaveTextContent(/后台进程|跟随主机|tmux/);
    const local = within(menu).getByRole("menuitemradio", { name: "此计算机 在本机上运行", checked: true });
    const cloud = within(menu).getByRole("menuitem", { name: "云端 在云端环境中运行", expanded: false });
    const ssh = within(menu).getByRole("menuitem", { name: "SSH 主机", expanded: false });
    expect(within(menu).queryByRole("menu")).toBeNull();
    fireEvent.mouseEnter(cloud);
    fireEvent.click(cloud, { detail: 1 });
    expect(cloud).toHaveAttribute("aria-expanded", "true");
    const targets = within(within(menu).getByRole("menu", { name: "云端" })).getAllByRole("menuitemradio");
    expect(targets.map((item) => item.textContent)).toEqual(["Codex 云端", "AGY 云端"]);
    fireEvent.mouseEnter(local);
    expect(cloud).toHaveAttribute("aria-expanded", "false");
    fireEvent.mouseEnter(ssh);
    fireEvent.click(ssh, { detail: 1 });
    expect(ssh).toHaveAttribute("aria-expanded", "true");
    const servers = within(menu).getByRole("menu", { name: "SSH 主机" });
    expect(within(servers).getByRole("menuitemradio", { name: /host-a.*dev@host-a.lab.example.*已连接/ })).toBeInTheDocument();
    expect(servers).not.toHaveTextContent(/后台进程|tmux|127.0.0.1/);
    fireEvent.click(within(servers).getByRole("button", { name: /编辑主机.*host-a/ }));
    expect(onEditHost).toHaveBeenCalledExactlyOnceWith(host);
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "SSH 主机", expanded: false }));
    fireEvent.click(screen.getByRole("menuitem", { name: "添加新主机…" }));
    expect(onAddHost).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("flips the environment flyout to the left when the right side overflows", () => {
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: host.displayName }));
    const cloud = screen.getByRole("menuitem", { name: /^云端/ });
    const stage = vi.spyOn(cloud.closest(".fast-composer")!, "getBoundingClientRect");
    const rect = vi.spyOn(cloud.parentElement!, "getBoundingClientRect").mockReturnValue(new DOMRect(window.innerWidth - 280, 120, 240, 44));
    const width = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(232);
    try {
      fireEvent.click(cloud);
      const flyout = screen.getByRole("menu", { name: "云端" });
      expect(flyout).toHaveClass("env-menu__submenu--left");
      rect.mockReturnValue(new DOMRect(50, 120, 240, 44));
      fireEvent.resize(window);
      expect(flyout).not.toHaveClass("env-menu__submenu--left");
      stage.mockReturnValue(new DOMRect(0, 0, 420, 560));
      fireEvent.scroll(cloud.closest(".fast-composer")!);
      expect(flyout).toHaveClass("env-menu__submenu-inline");
      expect(flyout.closest(".fast-composer-popover--env")).toHaveStyle({ overflowY: "auto" });
      fireEvent.click(cloud);
      expect(flyout).not.toBeInTheDocument();
      expect(screen.getByRole("menu", { name: "连接到" }).style.overflowY).toBe("");
    } finally {
      stage.mockRestore();
      rect.mockRestore();
      width.mockRestore();
    }
  });

  it("keeps a long SSH name available in full and the server icon at its own width", () => {
    render(<style>{readFileSync(join(import.meta.dirname, "new-session.css"), "utf8")}</style>);
    const displayName = "GPU 训练集群-" + "开发环境".repeat(12);
    renderPage({ hosts: [{ ...hosts[0], host: { ...host, displayName } }, hosts[1]], context: undefined });
    fireEvent.click(screen.getByRole("button", { name: "此计算机" }));
    fireEvent.mouseEnter(screen.getByRole("menuitem", { name: "SSH 主机" }));
    const name = screen.getByTitle(displayName);
    const icon = name.parentElement!.querySelector("svg")!;
    expect(icon).toHaveAttribute("width", "14");
    expect(getComputedStyle(icon).flexShrink).toBe("0");
    expect(name).toHaveTextContent(displayName);
  });

  it.each(["Codex", "AGY"] as const)("keeps %s and its default project together without any local picker or required project bridge", async (provider) => {
    const codex = provider === "Codex";
    const agent = codex ? "codex" : "antigravity";
    const model = codex ? "gpt-5.1-codex" : "gemini-4-neon";
    store.set("moshi-hub.new-session.v1", JSON.stringify({ agent: "shell", permission: "full", effort: "high" }));
    const { props } = renderPage({
      addedDirectories: [{ hostId: mac.id, path: "/local/build" }, { hostId: host.id, path: "/remote/hidden" }],
      onEnsureLocalHost: vi.fn(),
      onLaunchDefaults: vi.fn().mockResolvedValue({ agents: { [agent]: { enabled: false } } }),
      onModelOptions: vi.fn().mockResolvedValue([...models,
        { provider: "antigravity", id: model, label: "Gemini 4 Neon", supportedEfforts: ["high"] },
      ]),
    });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Review" } });
    chooseCloud(provider);
    expect(document.querySelector('[data-ns-menu="checkout"]')).toBeNull();
    expect(screen.queryByRole("button", { name: /^权限/ })).toBeNull();
    const label = codex ? "默认环境" : "默认项目";
    expect(projectButton()).toHaveTextContent(label);
    expect(projectButton().closest(".fast-composer-footer__left")).toBe(screen.getByTitle("连接到").closest(".fast-composer-footer__left"));
    expect(screen.getAllByRole("textbox")).toHaveLength(1);
    const options = openOptions();
    expect(within(options).queryByRole("menuitem", { name: "直接启动终端" })).toBeNull();
    expect(options.querySelector(".new-session__attach-list")).toBeNull();
    fireEvent.click(projectButton());
    const projects = within(screen.getByRole("menu", { name: "云端项目" }));
    expect(projects.queryByText("hidden")).toBeNull();
    expect(projects.queryByText("example-repo")).toBeNull();
    expect(projects.queryByText("build")).toBeNull();
    expect(projects.getByRole("menuitem", { name: "添加 GitHub 项目" })).toBeInTheDocument();
    fireEvent.click(projects.getByRole("menuitemradio", { name: label, checked: true }));
    expect(screen.getByRole("button", { name: provider + " 云端" })).toBeEnabled();
    expect(projectButton()).toHaveTextContent(label);
    const menu = within(openAgentMenu());
    expect(menu.getByRole("menuitemradio", { name: codex ? "Codex" : "Antigravity", checked: true })).toHaveAttribute("aria-disabled", "true");
    expect(menu.queryByText("Claude")).toBeNull();
    expect(menu.queryByText("终端")).toBeNull();
    fireEvent.click(await menu.findByText(codex ? "GPT-5.1 Codex" : "Gemini 4 Neon"));
    if (codex) expect(menu.queryByText("思考深度")).toBeNull();
    else fireEvent.click(menu.getByRole("menuitemradio", { name: "高" }));
    expect(JSON.parse(store.get("moshi-hub.new-session.v1")!).agent).toBe("shell");
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledExactlyOnceWith({
      hostId: mac.id, directory: undefined, agent, model, checkout: "current", prompt: "Review",
      cloud: { provider: codex ? "codex" : "agy" }, ...(!codex ? { effort: "high" } : {}),
    }));
    expect(props.onOpenShell).not.toHaveBeenCalled();
    expect(props.onEnsureLocalHost).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Agent、模型与思考深度" })).toHaveTextContent("终端");
  });

  it("can explicitly reselect the previous SSH host and start with the original local agent", async () => {
    const { props } = renderPage();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Review" } });
    chooseCloud("AGY");
    fireEvent.click(screen.getByRole("button", { name: "AGY 云端" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "SSH 主机" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /^host-a/ }));
    expect(screen.queryByRole("alert")).toBeNull();
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith({
      hostId: host.id, directory: hubSession.cwd, prompt: "Review", agent: "claude", permission: "default", checkout: "current",
    }));
  });

  it("shows the English greeting, empty server list and cloud choices", () => {
    renderPage({ language: "en", hosts: [], userName: " Ada ", onAddHost: vi.fn() });
    expect(screen.getByRole("heading", { name: "Good to see you — what shall we build?" })).toBeInTheDocument();
    expect(projectButton()).toHaveTextContent("Select project");
    fireEvent.click(screen.getByRole("button", { name: "Session options" }));
    expect(screen.getByText("Add context")).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Files" })).toBeEnabled();
    expect(screen.getByRole("menuitem", { name: "Folders" })).toBeEnabled();
    expect(screen.queryByRole("menuitem", { name: "Start terminal" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "This computer" }));
    const menu = within(screen.getByRole("menu", { name: "Connect to" }));
    expect(menu.getByRole("menuitemradio", { name: "This computer Run on this machine" })).toBeInTheDocument();
    fireEvent.click(menu.getByRole("menuitem", { name: "Cloud Run in a cloud environment" }));
    expect(menu.getByText("Codex Cloud")).toBeInTheDocument();
    expect(menu.getByText("AGY Cloud")).toBeInTheDocument();
    fireEvent.click(menu.getByRole("menuitem", { name: "SSH Hosts" }));
    expect(menu.queryByText("Codex Cloud")).toBeNull();
    expect(menu.getByText("No servers added yet")).toBeInTheDocument();
    expect(menu.getByRole("menuitem", { name: "Add host…" })).toBeEnabled();
  });
});

describe("NewSessionPage cloud launches", () => {
  const targets = [
    { target: "Codex", agent: "codex", provider: "codex", field: "Codex 环境 ID", value: "asenvcfg_demo:1", key: "envId" },
    { target: "AGY", agent: "antigravity", provider: "agy", field: "AGY 项目名", value: "Project 测试", key: "project" },
  ] as const;
  const localContext = { hostId: mac.id, directory: "/local/project", forceWorktree: true };
  const codexReady: CodexCloudStatus = {
    cliInstalled: true, supportsCloudFlag: true, authKind: "chatgpt", ready: true,
  };
  const agyReady: AgyCloudStatus = {
    cliInstalled: true, supportsRemoteAgentFlag: true, authKind: "google-account", ready: true, remoteEligibility: "unknown",
  };
  const elo: CloudProjectRecord = { id: "cp_elo", name: "ELO", repo: "org/ELO", createdAt: "", updatedAt: "" };

  it.each(targets)("adds a GitHub URL using only the repo field and launches $target without a local directory", async ({ target, provider }) => {
    const invoke = vi.fn(async (channel: string, input?: SaveCloudProjectInput) => {
      if (channel === cloudChannels.projectsList) throw new Error("not available");
      if (channel === cloudChannels.projectsSave) return { ...elo, ...input };
    });
    vi.stubGlobal("moshi", { invoke });
    const { props } = renderPage({ context: { hostId: mac.id, directory: "/Users/me" } });
    chooseCloud(target);
    fireEvent.click(projectButton());
    expect(invoke).toHaveBeenCalledWith(cloudChannels.projectsList);
    fireEvent.click(screen.getByRole("menuitem", { name: "添加 GitHub 项目" }));
    const dialog = within(screen.getByRole("dialog", { name: "添加 GitHub 项目" }));
    expect(dialog.getByText("高级").closest("details")).not.toHaveAttribute("open");
    const repo = dialog.getByLabelText("GitHub 仓库");
    const save = dialog.getByRole("button", { name: "保存" });
    fireEvent.change(repo, { target: { value: "https://example.com/org/ELO" } });
    expect(save).toBeDisabled();
    fireEvent.change(repo, { target: { value: "https://github.com/org/ELO.git" } });
    expect(dialog.getByLabelText(/项目名称/)).toHaveValue("ELO");
    fireEvent.keyDown(repo, { key: "Enter", metaKey: true });
    expect(props.onStart).not.toHaveBeenCalled();
    fireEvent.click(save);
    await waitFor(() => expect(projectButton()).toHaveTextContent("ELO"));
    expect(invoke).toHaveBeenCalledWith(cloudChannels.projectsSave, { repo: "org/ELO", name: "ELO" });
    expect(screen.queryByRole("dialog")).toBeNull();
    start();
    expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({
      directory: undefined, cloud: { provider, projectId: elo.id, ...(target === "AGY" ? { project: elo.name } : {}) },
    }));
    expect(props.onPickLocalDirectory).not.toHaveBeenCalled();
  });

  it("keeps long names on the cloud toolbar and prevents a duplicate add overwriting saved settings", async () => {
    render(<style>{readFileSync(join(import.meta.dirname, "new-session.css"), "utf8")}</style>);
    const saved = { ...elo, name: "桌面端与移动端共享项目".repeat(8), codexEnvId: "env_42" };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === cloudChannels.projectsList) return [saved];
      if (channel === cloudChannels.codexStatus) return codexReady;
    });
    vi.stubGlobal("moshi", { invoke });
    const { props } = renderPage({ context: { hostId: mac.id, directory: "/Users/me" } });
    chooseCloud("Codex");
    fireEvent.click(projectButton());
    fireEvent.click(await screen.findByText(saved.name));
    const label = within(projectButton()).getByText(saved.name);
    expect(getComputedStyle(label).textOverflow).toBe("ellipsis");
    expect(getComputedStyle(label.closest(".fast-composer-footer__left")!).flexWrap).toBe("nowrap");
    expect(getComputedStyle(screen.getByRole("status").parentElement!).flexWrap).toBe("nowrap");
    expect(screen.queryByText("me")).toBeNull();
    expect(document.querySelector(".new-session__browse-path, .new-session__menu-input")).toBeNull();
    fireEvent.click(projectButton());
    fireEvent.click(screen.getByRole("menuitem", { name: "添加 GitHub 项目" }));
    fireEvent.change(screen.getByLabelText("GitHub 仓库"), { target: { value: "ORG/elo" } });
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(invoke).not.toHaveBeenCalledWith(cloudChannels.projectsSave, expect.anything());
    expect(props.onClose).not.toHaveBeenCalled();
    expect(projectButton()).toHaveFocus();
    start();
    expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({
      directory: undefined, cloud: { provider: "codex", projectId: saved.id },
    }));
  });

  it.each([
    [" env_saved ", undefined],
    [" env_override ", "env_override"],
  ] as const)("sends only a distinct manual Codex override for a saved project (%s)", async (value, expected) => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === cloudChannels.projectsList) return [{ ...elo, codexEnvId: "env_saved" }];
      if (channel === cloudChannels.codexStatus) return codexReady;
    });
    vi.stubGlobal("moshi", { invoke });
    const { props } = renderPage({ context: localContext });
    chooseCloud("Codex");
    fireEvent.click(projectButton());
    fireEvent.click(await screen.findByText(elo.name));
    const input = openManualOverride("Codex 环境 ID");
    fireEvent.change(input, { target: { value } });
    fireEvent.keyDown(input, { key: "Enter" });
    start();
    expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({
      cloud: { provider: "codex", projectId: elo.id, ...(expected ? { envId: expected } : {}) },
    }));
  });

  it.each(targets)("edits one shared record, keeps its ID across providers and uses only its linked path on $target", async ({ target, provider }) => {
    const invoke = vi.fn(async (channel: string, input?: SaveCloudProjectInput) => {
      if (channel === cloudChannels.projectsList) return [elo, { ...elo, id: "cp_other", name: "Other", repo: "org/other" }];
      if (channel === cloudChannels.projectsSave) return { ...elo, ...input };
    });
    vi.stubGlobal("moshi", { invoke });
    const onPinLocalDirectory = vi.fn();
    const { props } = renderPage({ context: localContext, onPickLocalDirectory: vi.fn().mockResolvedValue("/linked/ELO"), onPinLocalDirectory });
    chooseCloud(target === "Codex" ? "AGY" : "Codex");
    fireEvent.click(projectButton());
    const row = await screen.findByRole("menuitemradio", { name: /ELO org\/ELO/ });
    expect(within(row).getByText("org/ELO")).toHaveClass("new-session__mono");
    expect(screen.getByText("org/other")).toBeInTheDocument();
    fireEvent.click(row);
    chooseCloud(target);
    expect(projectButton()).toHaveTextContent("ELO");
    fireEvent.click(projectButton());
    fireEvent.click(screen.getByRole("menuitem", { name: "编辑项目 ELO" }));
    const dialog = within(screen.getByRole("dialog", { name: "编辑项目" }));
    fireEvent.change(dialog.getByLabelText(/项目名称/), { target: { value: "Lightning" } });
    fireEvent.change(dialog.getByLabelText("GitHub 仓库"), { target: { value: "dev/elo" } });
    fireEvent.click(dialog.getByText("高级"));
    fireEvent.change(dialog.getByLabelText("Codex 环境 ID"), { target: { value: "env_42" } });
    fireEvent.change(dialog.getByLabelText("AGY 项目名"), { target: { value: "agy-test" } });
    fireEvent.click(dialog.getByRole("button", { name: "选择本地目录" }));
    await waitFor(() => expect(dialog.getByLabelText("关联本地目录")).toHaveValue("/linked/ELO"));
    fireEvent.click(dialog.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(projectButton()).toHaveTextContent("Lightning"));
    expect(invoke).toHaveBeenCalledWith(cloudChannels.projectsSave, {
      id: elo.id, name: "Lightning", repo: "dev/elo", codexEnvId: "env_42", agyProject: "agy-test", localDirectory: "/linked/ELO",
    });
    expect(onPinLocalDirectory).not.toHaveBeenCalled();
    start();
    expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({
      directory: "/linked/ELO", cloud: { provider, projectId: elo.id, ...(target === "AGY" ? { project: "agy-test" } : {}) },
    }));
  });

  it("waits for restored IDs, never falls back to an unrelated project, and resets an explicitly deleted selection", async () => {
    let resolve!: (value: CloudProjectRecord[]) => void;
    const invoke = vi.fn(async (channel: string) => {
      if (channel === cloudChannels.projectsList) return new Promise<CloudProjectRecord[]>((done) => { resolve = done; });
    });
    vi.stubGlobal("moshi", { invoke });
    const draftStore = createNewSessionDraftStore(true);
    draftStore.update({ hostId: mac.id, initialized: true, directory: "/Users/me", cloudTarget: "Codex",
      cloudProjectId: elo.id, cloudEnvId: "stale", prompt: "Check" });
    const { props } = renderPage({ draftStore: createNewSessionDraftStore(true) });
    start();
    expect(screen.getByTestId("new-session-submit")).toBeDisabled();
    await act(async () => resolve([]));
    expect(screen.getByRole("alert")).toHaveTextContent("项目不可用");
    start();
    expect(props.onStart).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await act(async () => resolve([elo]));
    expect(projectButton()).toHaveTextContent("ELO");
    fireEvent.click(projectButton());
    fireEvent.click(screen.getByRole("menuitem", { name: "删除项目 ELO" }));
    expect(invoke).not.toHaveBeenCalledWith(cloudChannels.projectsDelete, expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    await waitFor(() => expect(projectButton()).toHaveTextContent("默认环境"));
    expect(invoke).toHaveBeenCalledWith(cloudChannels.projectsDelete, { id: elo.id });
    fireEvent.click(projectButton());
    expect(screen.queryByText("org/ELO")).toBeNull();
    fireEvent.click(screen.getByRole("menuitemradio", { name: "默认环境" }));
    start();
    expect(props.onStart).toHaveBeenCalledExactlyOnceWith({
      hostId: mac.id, agent: "codex", checkout: "current", directory: undefined, prompt: "Check", cloud: { provider: "codex" },
    });
  });

  it("checks only the selected provider, retries on focus until ready and supports manual refresh", async () => {
    let codex: CodexCloudStatus = { ...codexReady, ready: false, authKind: "unknown" };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === cloudChannels.codexStatus) return codex;
      if (channel === cloudChannels.agyStatus) return agyReady;
    });
    vi.stubGlobal("moshi", { invoke });
    const { props } = renderPage({ context: undefined });
    const probes = () => invoke.mock.calls.map(([channel]) => channel).filter((channel) => channel.endsWith("-cloud:status"));
    expect(probes()).toEqual([]);
    chooseCloud("Codex");
    expect(await screen.findByText("登录状态未知")).toBeInTheDocument();
    expect(screen.getByTestId("new-session-submit")).toBeEnabled();
    expect(probes()).toEqual(["codex-cloud:status"]);
    codex = codexReady;
    fireEvent.focus(window);
    expect(await screen.findByText("已就绪")).toBeInTheDocument();
    fireEvent.focus(window);
    expect(probes()).toEqual(["codex-cloud:status", "codex-cloud:status"]);
    chooseCloud("AGY");
    await screen.findByText("已就绪");
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await screen.findByText("已就绪");
    expect(probes()).toEqual(["codex-cloud:status", "codex-cloud:status", "agy-cloud:status", "agy-cloud:status"]);
    chooseCloud("Codex");
    await screen.findByText("已就绪");
    codex = { ...codexReady, authKind: "unknown", ready: false };
    fireEvent.click(screen.getByText("刷新"));
    await screen.findByText("登录状态未知");
    start();
    expect(props.onStart).toHaveBeenCalledOnce();
    await screen.findByRole("button", { name: "此计算机" });
    fireEvent.focus(window);
    expect(probes()).toHaveLength(6);
  });

  it("distinguishes a missing CLI from a soft unknown login result", async () => {
    const invoke = vi.fn(async (channel: string) => channel === cloudChannels.codexStatus ? {
      ...codexReady, cliInstalled: false, supportsCloudFlag: false, authKind: "unknown", ready: false, reason: "未找到 Codex CLI",
    } : undefined);
    vi.stubGlobal("moshi", { invoke });
    const { props } = renderPage();
    chooseCloud("Codex");
    expect(await screen.findByRole("alert")).toHaveTextContent("未找到 Codex CLI");
    expect(screen.queryByText("登录状态未知")).toBeNull();
    expect(screen.getByRole("alert").closest(".fast-composer-footer")).toBeTruthy();
    expect(screen.getByTestId("new-session-submit")).toBeDisabled();
    start();
    expect(props.onStart).not.toHaveBeenCalled();
  });

  it.each([
    { authKind: "api_key", activeAccountId: "managed", command: "CODEX_HOME=/profiles/work codex login" },
    { authKind: "none", activeAccountId: "system", command: "codex login" },
    { authKind: "none", activeAccountId: undefined, command: "codex login" },
  ])("guides Codex $authKind sign-in for account $activeAccountId", async ({ authKind, activeAccountId, command }) => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const invoke = vi.fn(async (channel: string) => {
      if (channel === cloudChannels.codexStatus) return { ...codexReady, ready: false, authKind, activeAccountId };
      if (channel === providerAccountChannels.loginCommand) return { command };
    });
    vi.stubGlobal("moshi", { invoke });
    const { props } = renderPage();
    chooseCloud("Codex");
    expect(await screen.findByRole("alert")).toHaveTextContent("ChatGPT");
    if (authKind === "api_key") expect(screen.getByRole("alert")).toHaveTextContent("API Key");
    fireEvent.click(screen.getByRole("button", { name: "复制登录命令" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith(command));
    if (activeAccountId === "managed") {
      expect(invoke).toHaveBeenCalledWith(providerAccountChannels.loginCommand, { provider: "codex", accountId: activeAccountId });
    } else {
      expect(invoke.mock.calls.some(([channel]) => channel === providerAccountChannels.loginCommand)).toBe(false);
    }
    start();
    expect(props.onStart).not.toHaveBeenCalled();
  });

  it("keeps recent Env IDs scoped to the probed account and opens only the controlled Codex URL", async () => {
    let activeAccountId = "first";
    const invoke = vi.fn(async (channel: string) => {
      if (channel === cloudChannels.codexStatus) return {
        ...codexReady, activeAccountId, customBaseUrlWarning: true, ignoredExtraArgs: true,
      };
    });
    vi.stubGlobal("moshi", { invoke });
    const onOpenExternal = vi.fn();
    const { props } = renderPage({
      language: "en", context: localContext, onOpenExternal,
      onInspectGit: vi.fn().mockResolvedValue({ ...gitStatus, changes: [{ path: "file", indexStatus: "M", worktreeStatus: " " }] }),
    });
    const openCodex = async (): Promise<void> => {
      fireEvent.click(screen.getByTitle("Connect to"));
      fireEvent.click(screen.getByRole("menuitem", { name: /^Cloud/ }));
      fireEvent.click(screen.getByRole("menuitemradio", { name: "Codex Cloud" }));
      await screen.findByText("Ready");
    };
    await openCodex();
    expect(screen.queryByText(/approvals in the web|OPENAI_BASE_URL|extraArgs|uncommitted|open.source/i)).toBeNull();
    expect(screen.queryByLabelText("Codex Environment ID")).toBeNull();
    expect(screen.getByRole("status").parentElement?.textContent).toBe("ReadyRefreshManage environments");
    fireEvent.click(screen.getByRole("button", { name: "Manage environments" }));
    expect(onOpenExternal).toHaveBeenCalledExactlyOnceWith(CODEX_CLOUD_WEB_URL);
    fireEvent.change(openManualOverride("Codex Environment ID"), { target: { value: "env_first" } });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(projectButton()).toHaveTextContent("env_first");
    fireEvent.click(screen.getByRole("button", { name: "Start task" }));
    await screen.findByRole("button", { name: "This computer" });
    expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ cloud: { provider: "codex", envId: "env_first" } }));
    activeAccountId = "second";
    await openCodex();
    expect(openManualOverride("Codex Environment ID")).not.toHaveAttribute("list");
    fireEvent.keyDown(window, { key: "Escape" });
    activeAccountId = "first";
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByText("Ready");
    const field = openManualOverride("Codex Environment ID");
    const clear = await screen.findByRole("button", { name: "Clear recent Env IDs" });
    expect(field.list?.options[0].value).toBe("env_first");
    fireEvent.click(clear);
    expect(field.list).toBeNull();
    expect([...store.values()].some((value) => value.includes("env_first"))).toBe(false);
  });

  it("keeps AGY sign-in actionable in a single row without extra notices", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const invoke = vi.fn(async (channel: string) => channel === cloudChannels.agyStatus
      ? { ...agyReady, ready: false, authKind: "none", modelProviderOverrideActive: true } : undefined);
    vi.stubGlobal("moshi", { invoke });
    store.set("moshi-hub.new-session.v1", JSON.stringify({ agent: "claude", permission: "read-only" }));
    const { props } = renderPage();
    chooseCloud("AGY");
    expect(await screen.findByRole("alert")).toHaveTextContent("agy login");
    expect(screen.queryByText(/hostname|modelProvider|只读|仅限开源|私有代码/)).toBeNull();
    expect(screen.getByRole("alert").closest(".fast-composer-footer")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "复制登录命令" }));
    expect(writeText).toHaveBeenCalledExactlyOnceWith("agy login");
    start();
    expect(props.onStart).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith(cloudChannels.codexStatus);
  });

  it("rejects cumulative Codex images over 4 MiB, then passes exactly 4 MiB to the staging callback without changing the prompt", async () => {
    vi.stubGlobal("URL", Object.assign(URL, { revokeObjectURL: vi.fn() }));
    const draftStore = createNewSessionDraftStore();
    const half = "A".repeat(CODEX_CLOUD_MAX_IMAGES_BASE64_BYTES / 2 - 2) + "==";
    const images = [half, half, "YQ=="].map((data, key) => ({
      key, data, preview: `blob:${key}`, mimeType: "image/png", name: `${key}.png`,
    }));
    draftStore.update({ initialized: true, hostId: mac.id, cloudTarget: "Codex", images, prompt: "Review" });
    const { props } = renderPage({ draftStore });
    const send = screen.getByTestId("new-session-submit");
    expect(screen.getByRole("alert")).toHaveTextContent("4 MiB");
    expect(send).toBeDisabled();
    start();
    expect(props.onStart).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole("button", { name: "移去图片" })[2]);
    expect(send).toBeEnabled();
    fireEvent.click(send);
    expect(props.onStart).toHaveBeenCalledExactlyOnceWith(
      { hostId: mac.id, agent: "codex", checkout: "current", prompt: "Review", cloud: { provider: "codex" } },
      images.slice(0, 2).map(({ data, name, mimeType }) => ({ data, name, mimeType })),
    );
  });

  it("keeps the Codex draft and image when launch returns false and releases them after a successful retry", async () => {
    const revoke = vi.fn();
    vi.stubGlobal("URL", Object.assign(URL, { revokeObjectURL: revoke }));
    const draftStore = createNewSessionDraftStore();
    const image = { name: "review.png", mimeType: "image/png", data: "aW1hZ2U=" };
    const images = [{ ...image, key: 1, preview: "blob:review" }];
    draftStore.update({ initialized: true, hostId: mac.id, cloudTarget: "Codex", prompt: "Review", images });
    const onStart = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    renderPage({ draftStore, onStart });
    const send = screen.getByTestId("new-session-submit");
    fireEvent.click(send);
    await waitFor(() => expect(send).toBeEnabled());
    expect(onStart).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      prompt: "Review", cloud: { provider: "codex" },
    }), [image]);
    expect(draftStore.getSnapshot()).toMatchObject({ cloudTarget: "Codex", prompt: "Review", images });
    expect(screen.getByRole("textbox", { name: /第一条消息/ })).toHaveValue("Review");
    expect(screen.getByAltText(image.name)).toHaveAttribute("src", "blob:review");
    expect(revoke).not.toHaveBeenCalled();

    fireEvent.click(send);
    await waitFor(() => expect(draftStore.getSnapshot()).toMatchObject({ prompt: "", images: [] }));
    expect(onStart.mock.calls[1]).toEqual(onStart.mock.calls[0]);
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:review");
  });

  it("blocks an in-flight AGY paste even on immediate Enter and keeps the image available for Codex", async () => {
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:cloud"), revokeObjectURL: vi.fn() }));
    let paste!: (value: { mimeType: "image/png"; data: string }) => void;
    const onReadClipboardImage = vi.fn(() => new Promise<{ mimeType: "image/png"; data: string }>((done) => { paste = done; }));
    const { props } = renderPage({ onReadClipboardImage });
    chooseCloud("AGY");
    const prompt = screen.getByRole("textbox", { name: /第一条消息/ });
    fireEvent.paste(prompt, { clipboardData: { files: [], types: ["image/png"], getData: () => "" } });
    fireEvent.keyDown(prompt, { key: "Enter" });
    await act(async () => paste({ mimeType: "image/png", data: "aW1hZ2U=" }));
    expect(screen.getByRole("alert")).toHaveTextContent("AGY 云端暂不支持启动时附带图片附件");
    expect(screen.getByTestId("new-session-submit")).toBeDisabled();
    start();
    expect(props.onStart).not.toHaveBeenCalled();
    chooseCloud("Codex");
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.keyDown(prompt, { key: "Enter" });
    expect(props.onStart).toHaveBeenCalledExactlyOnceWith(
      { hostId: mac.id, agent: "codex", checkout: "current", cloud: { provider: "codex" } },
      [{ name: "image.png", mimeType: "image/png", data: "aW1hZ2U=" }],
    );
  });

  it("ignores a late Codex probe after switching to AGY and clearing a saved project", async () => {
    let finish!: (status: CodexCloudStatus) => void;
    const invoke = vi.fn(async (channel: string) => {
      if (channel === cloudChannels.codexStatus) return new Promise<CodexCloudStatus>((done) => { finish = done; });
      if (channel === cloudChannels.agyStatus) return agyReady;
      if (channel === cloudChannels.projectsList) return [elo];
    });
    vi.stubGlobal("moshi", { invoke });
    const onPinLocalDirectory = vi.fn();
    const { props } = renderPage({ onPickLocalDirectory: vi.fn().mockResolvedValue("/local/selected/"), onPinLocalDirectory });
    chooseCloud("Codex");
    chooseCloud("AGY");
    await screen.findByText("已就绪");
    await act(async () => finish({ ...codexReady, ready: false, authKind: "api_key" }));
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(projectButton());
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /ELO/ }));
    expect(projectButton()).toHaveTextContent("ELO");
    expect(onPinLocalDirectory).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "AGY 云端" })).toBeEnabled();
    fireEvent.click(projectButton());
    fireEvent.click(screen.getByRole("menuitemradio", { name: "默认项目" }));
    start();
    expect(props.onStart).toHaveBeenCalledExactlyOnceWith({
      hostId: mac.id, agent: "antigravity", checkout: "current", cloud: { provider: "agy" },
    });
  });

  it("refuses a non-local registration result instead of handing a cloud task to SSH", async () => {
    const { props } = renderPage({ hosts: [hosts[0]], onEnsureLocalHost: vi.fn().mockResolvedValue(host) });
    chooseCloud("Codex");
    start();
    expect(await screen.findByRole("alert")).toHaveTextContent("无法连接此计算机");
    expect(props.onStart).not.toHaveBeenCalled();
  });

  it.each(["gemini-high", "orchestrator"])("omits effort for the AGY preset %s", async (model) => {
    const { props } = renderPage({
      onModelOptions: async () => [{ provider: "antigravity", id: model, label: model, supportedEfforts: [] }],
    });
    chooseCloud("AGY");
    const menu = within(openAgentMenu());
    fireEvent.click(menu.getByRole("menuitemradio", { name: "高" }));
    fireEvent.click(await menu.findByRole("menuitemradio", { name: model }));
    expect(menu.queryByText("思考深度")).toBeNull();
    start();
    expect(props.onStart).toHaveBeenCalledExactlyOnceWith({
      hostId: mac.id, agent: "antigravity", model, checkout: "current", cloud: { provider: "agy" },
    });
  });

  it.each(targets)("resumes $target exactly once after registering this computer from an SSH draft", async ({ target, agent, provider }) => {
    let resolve!: (host: HostRecord) => void;
    const onEnsureLocalHost = vi.fn(() => new Promise<HostRecord>((done) => { resolve = done; }));
    const { props, view } = renderPage({ hosts: [hosts[0]], onEnsureLocalHost });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Review" } });
    chooseCloud(target);
    fireEvent.keyDown(screen.getByRole("textbox", { name: /第一条消息/ }), { key: "Enter" });
    expect(onEnsureLocalHost).toHaveBeenCalledOnce();
    expect(props.onStart).not.toHaveBeenCalled();
    // Exercise both orderings of onEnsureLocalHost and the first snapshot.
    if (target === "AGY") view.rerender(<NewSessionPage {...props} hosts={hosts} />);
    await act(async () => resolve(mac));
    view.rerender(<NewSessionPage {...props} hosts={hosts} />);
    expect(props.onStart).toHaveBeenCalledExactlyOnceWith({
      hostId: mac.id, agent, checkout: "current", cloud: { provider }, prompt: "Review",
    });
    expect(onEnsureLocalHost).toHaveBeenCalledOnce();
  });

  it.each(targets)("sanitizes a restored SSH target and validates $target options for button and keyboard launch", async ({ target, agent, provider, field, value, key }) => {
    const draftStore = createNewSessionDraftStore(true);
    draftStore.update({ initialized: true, hostId: host.id, directory: hubSession.cwd, cloudTarget: target, prompt: "Check" });
    const activeStore = createNewSessionDraftStore(true);
    const { props } = renderPage({ draftStore: activeStore });
    expect(projectButton()).toHaveTextContent(target === "Codex" ? "默认环境" : "默认项目");
    expect(props.onInspectGit).not.toHaveBeenCalled();
    const input = openManualOverride(field);
    const send = screen.getByTestId("new-session-submit");
    for (const bad of ["-flag", "x".repeat(161), target === "Codex" ? "bad env" : "bad\tproject"]) {
      fireEvent.change(input, { target: { value: bad } });
      expect(input).toHaveAttribute("aria-invalid", "true");
      expect(screen.getByRole("alert")).toHaveTextContent(field);
      expect(send).toBeDisabled();
      start();
    }
    fireEvent.change(input, { target: { value: ` ${value} ` } });
    const options = openOptions();
    expect(within(options).queryByRole("textbox", { name: "名称" })).toBeNull();
    expect(within(options).queryByRole("button", { name: "窗口截图" })).toBeNull();
    act(() => {
      activeStore.update({ name: "bad name" });
    });
    expect(send).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("会话名只能包含");
    start();
    expect(props.onStart).not.toHaveBeenCalled();
    act(() => {
      activeStore.update({ name: "review" });
    });
    expect(send).toBeEnabled();
    fireEvent.click(send);
    await waitFor(() => expect(props.onStart).toHaveBeenCalledExactlyOnceWith({
      hostId: mac.id, agent, name: "review", prompt: "Check", checkout: "current", cloud: { provider, [key]: value },
    }));
  });

  it("keeps both provider inputs through target changes, page switches, reload and failure until explicitly cleared", async () => {
    const draftStore = createNewSessionDraftStore(true);
    const onStart = vi.fn().mockRejectedValue(new Error("Cloud unavailable"));
    const { props, view } = renderPage({ draftStore, context: localContext, onStart });
    chooseCloud("Codex");
    fireEvent.change(openManualOverride("Codex 环境 ID"), { target: { value: "env_42" } });
    chooseCloud("AGY");
    fireEvent.change(openManualOverride("AGY 项目名"), { target: { value: "Public test" } });
    view.unmount();
    const tab = render(<NewSessionPage {...props} />);
    expect(projectButton()).toHaveTextContent("Public test");
    chooseCloud("Codex");
    expect(projectButton()).toHaveTextContent("env_42");
    tab.unmount();
    const restored = createNewSessionDraftStore(true);
    render(<NewSessionPage {...props} draftStore={restored} />);
    expect(screen.getByRole("button", { name: "Codex 云端" })).toBeEnabled();
    expect(projectButton()).toHaveTextContent("env_42");
    start();
    expect(await screen.findByRole("alert")).toHaveTextContent("Cloud unavailable");
    expect(restored.getSnapshot()).toMatchObject({ cloudTarget: "Codex", cloudEnvId: "env_42", cloudProject: "Public test" });
    fireEvent.click(screen.getByRole("button", { name: "清空草稿" }));
    expect(screen.getByRole("button", { name: "此计算机" })).toBeEnabled();
    const cleared = createNewSessionDraftStore(true).getSnapshot();
    expect([cleared.cloudTarget, cleared.cloudEnvId, cleared.cloudProject]).toEqual([undefined, undefined, undefined]);
  });

  it.each(targets)("lets $target bypass forced worktree settings and restores them on return", async ({ target, agent, provider }) => {
    const draftStore = createNewSessionDraftStore();
    draftStore.update({
      hostId: mac.id, directory: localContext.directory, initialized: true, checkout: "current", start: { kind: "local", ref: "main" },
      taskName: "local task", branchName: "local-branch", runSetup: false, cloudTarget: target,
    });
    const { props } = renderPage({ context: localContext, draftStore });
    expect(screen.queryByText(/不会创建本地 worktree/)).toBeNull();
    expect(props.onInspectGit).not.toHaveBeenCalled();
    expect(props.onWorktreeSettings).not.toHaveBeenCalled();
    expect(screen.queryByTitle("Worktree 策略")).toBeNull();
    fireEvent.click(screen.getByTitle("连接到"));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /此计算机/ }));
    expect(await screen.findByRole("button", { name: "新 worktree" })).toBeEnabled();
    expect(props.onWorktreeSettings).toHaveBeenCalledOnce();
    chooseCloud(target);
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledExactlyOnceWith({
      hostId: mac.id, directory: undefined, agent, checkout: "current", cloud: { provider },
    }));
  });

  it.each(["git", "settings", "pending"])("skips blocked local preflight (%s) and excludes the local path", async (mode) => {
    const { props } = renderPage({
      context: localContext,
      onInspectGit: mode === "git" ? vi.fn().mockRejectedValue(new Error("git error"))
        : mode === "pending" ? vi.fn(() => new Promise<RemoteGitStatus>(() => {})) : vi.fn().mockResolvedValue(gitStatus),
      onWorktreeSettings: vi.fn().mockRejectedValue(new Error("settings error")),
    });
    if (mode !== "pending") expect(await screen.findByRole("alert")).toHaveTextContent(/没能/);
    chooseCloud("Codex");
    expect(screen.queryByRole("alert")).toBeNull();
    start();
    expect(props.onStart).toHaveBeenCalledExactlyOnceWith({
      hostId: mac.id, directory: undefined, agent: "codex", checkout: "current", cloud: { provider: "codex" },
    });
  });
});

describe("NewSessionPage", () => {
  it("pairs the name-free greeting with the selected agent glyph and updates the send button", () => {
    render(<style>{readFileSync(join(import.meta.dirname, "new-session.css"), "utf8")}</style>);
    renderPage({ hosts: [], userName: "  小宇 " });
    const heading = screen.getByRole("heading", { level: 1, name: "很高兴见到你，接下来想做什么？" });
    expect(heading).toHaveClass("fast-composer__heading");
    const page = heading.closest("section.new-session.new-session--composer")!;
    expect(Number(getComputedStyle(page).zIndex)).toBeGreaterThan(40);
    expect(Number(getComputedStyle(page).zIndex)).toBeLessThan(45);
    expect(getComputedStyle(heading).fontFamily).toContain("--elo-font-serif");
    const hero = heading.closest(".fast-composer__hero")!.querySelector(".fast-composer__agent-mark[aria-hidden=true]")!;
    const send = screen.getByRole("button", { name: "开始任务" });
    const checkAgent = (agent: string, glyph = agent) => {
      expect(hero).toHaveAttribute("data-agent", agent);
      expect(hero.querySelector(".agent-glyph")).toHaveClass("agent-glyph--lg", "agent-glyph--" + glyph);
      expect(send).toHaveAttribute("data-agent", agent);
    };
    checkAgent("claude");
    const menu = within(openAgentMenu());
    fireEvent.click(menu.getByRole("menuitemradio", { name: /^Codex/ }));
    checkAgent("codex");
    fireEvent.click(menu.getByRole("menuitemradio", { name: /^终端/ }));
    checkAgent("shell", "terminal");
    expect(document.querySelector(".fast-composer__emblem, .fast-composer-suggestions, .fast-composer-suggestion")).toBeNull();
  });

  it("keeps the prompt and launch toolbar in one card with workspace controls directly below", async () => {
    renderPage({ worktreeDrivenMode: true });
    const stage = screen.getByRole("region", { name: "新建会话" });
    expect(stage).toHaveClass("new-session", "new-session--composer");
    expect(stage.querySelector(".fast-composer-topbar")).toBeNull();
    const prompt = screen.getByPlaceholderText("随时提问或描述编码任务，回车直接启动…");
    expect(prompt).toHaveFocus();
    expect(prompt).toHaveAttribute("rows", "3");
    const shell = stage.querySelector<HTMLElement>(".fast-composer form > .fast-composer-shell")!;
    expect(shell.querySelector(".fast-composer-body")).toContainElement(prompt);
    const left = within(shell.querySelector<HTMLElement>(".fast-composer-toolbar__left")!);
    expect(left.getByRole("button", { name: "会话选项" })).toHaveClass("fast-composer-icon-btn");
    expect(left.getByRole("button", { name: "权限 · 默认" })).toHaveClass("fast-composer-trigger");
    const right = within(shell.querySelector<HTMLElement>(".fast-composer-toolbar__right")!);
    expect(right.getByRole("button", { name: "Agent、模型与思考深度" })).toHaveTextContent(/Claude.*默认模型.*自动/);
    expect(right.getByRole("button", { name: "开始任务" })).toHaveClass("fast-composer-card__send");

    const footer = shell.nextElementSibling!;
    expect(footer).toHaveClass("fast-composer-footer");
    const triggers = within(footer.querySelector<HTMLElement>(".fast-composer-footer__left")!).getAllByRole("button");
    expect(triggers).toHaveLength(3);
    for (const button of triggers) {
      expect(button).toHaveClass("fast-composer-trigger", "fast-composer-trigger--footer");
      expect(button).toHaveAttribute("aria-expanded", "false");
    }
    expect(triggers[0]).toHaveTextContent("host-a");
    expect(triggers[1]).toBe(projectButton());
    expect(triggers[1]).toHaveTextContent("example-repo");
    await waitFor(() => expect(triggers[2]).toHaveTextContent("新 worktree"));
    expect(footer.querySelector(".fast-composer-footer__right")).toBeNull();
    expect(footer).not.toHaveTextContent("终端");
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(triggers[1]);
    expect(triggers[1]).toHaveAttribute("aria-expanded", "true");
    expect(screen.queryByRole("menu", { name: "检出" })).toBeNull();
    fireEvent.mouseDown(prompt);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it.each([
    ["host", "连接到"],
    ["project", "项目"],
    ["checkout", "Worktree 策略"],
    ["attach", "会话选项"],
    ["permission", "权限"],
    ["agent", "Agent"],
  ])("keeps the %s popover within a narrow workspace and flips it when space is tight", (panel, label) => {
    renderPage();
    const trigger = document.querySelector<HTMLButtonElement>(`.new-session__anchor[data-ns-menu="${panel}"] > button`)!;
    const stage = trigger.closest(".fast-composer")!;
    const anchor = trigger.parentElement!;
    const bounds = vi.spyOn(stage, "getBoundingClientRect").mockReturnValue(new DOMRect(300, 50, 420, 600));
    const origin = vi.spyOn(trigger.closest(".fast-composer__inner")!, "getBoundingClientRect").mockReturnValue(new DOMRect(310, 95, 400, 500));
    const rect = vi.spyOn(anchor, "getBoundingClientRect").mockReturnValue(new DOMRect(610, 420, 90, 30));
    const width = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(320);
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(31);
    const cancel = vi.spyOn(window, "cancelAnimationFrame");
    try {
      fireEvent.click(trigger);
      const menu = screen.getByRole("menu", { name: label });
      expect(menu.style.top).toBe("auto");
      expect(menu.style.maxHeight).toBe("358px");
      expect(menu.style.left).toBe(panel === "agent" ? "70px" : "84px");
      expect(menu.style.bottom).toBe("181px");
      fireEvent.keyDown(window, { key: "Escape" });
      expect(trigger).toHaveFocus();
      rect.mockReturnValue(new DOMRect(310, 120, 90, 30));
      fireEvent.click(trigger);
      const reopened = screen.getByRole("menu", { name: label });
      expect(reopened.style.bottom).toBe("auto");
      expect(reopened.style.top).toBe("61px");
      expect(reopened.style.left).toBe(panel === "agent" ? "-4px" : "0px");

      // With space on both sides, toolbar menus open above and footer menus open below.
      bounds.mockReturnValue(new DOMRect(300, 50, 420, 1000));
      rect.mockReturnValue(new DOMRect(310, 500, 90, 30));
      frame.mockClear();
      bounds.mockClear();
      fireEvent.scroll(stage);
      fireEvent.scroll(stage);
      expect(bounds).not.toHaveBeenCalled();
      expect(frame).toHaveBeenCalledOnce();
      frame.mock.calls[0][0](16);
      expect(bounds).toHaveBeenCalledOnce();
      const toolbar = trigger.closest(".fast-composer-toolbar");
      expect(reopened.style.top).toBe(toolbar ? "auto" : "441px");
      expect(reopened.style.bottom).toBe(toolbar ? "101px" : "auto");
      fireEvent.scroll(stage);
      fireEvent.keyDown(window, { key: "Escape" });
      expect(cancel).toHaveBeenCalledWith(31);
    } finally {
      frame.mockRestore();
      cancel.mockRestore();
      width.mockRestore();
      rect.mockRestore();
      origin.mockRestore();
      bounds.mockRestore();
    }
  });

  it("anchors permissions above the left toolbar, moves keyboard focus inside, and returns it on Escape", () => {
    renderPage();
    const trigger = screen.getByRole("button", { name: "权限 · 默认" });
    const bounds = vi.spyOn(trigger.closest(".fast-composer")!, "getBoundingClientRect").mockReturnValue(new DOMRect(260, 50, 1100, 950));
    const origin = vi.spyOn(trigger.closest(".fast-composer__inner")!, "getBoundingClientRect").mockReturnValue(new DOMRect(450, 200, 720, 460));
    const anchor = vi.spyOn(trigger.parentElement!, "getBoundingClientRect").mockReturnValue(new DOMRect(500, 610, 95, 30));
    const width = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(320);
    try {
      trigger.focus();
      const menu = openPermissions();
      expect(menu.style.left).toBe("50px");
      expect(menu.style.bottom).toBe("56px");
      expect(menu.style.maxHeight).toBe("400px");
      expect(checkedPermission()).toHaveFocus();
      fireEvent.keyDown(window, { key: "Escape" });
      expect(trigger).toHaveFocus();
      expect(menu).not.toBeInTheDocument();
    } finally {
      width.mockRestore();
      anchor.mockRestore();
      origin.mockRestore();
      bounds.mockRestore();
    }
  });

  it("submits on Enter, leaving Shift+Enter to the textarea and composition to the IME", async () => {
    const { props } = renderPage({ language: "en", context: { hostId: host.id } });
    expect(screen.getByRole("heading")).toHaveTextContent("Good to see you — what shall we build?");
    const box = screen.getByPlaceholderText("Ask or describe a coding task, press Enter to start…");
    fireEvent.keyDown(box, { key: "Enter" });
    fireEvent.change(box, { target: { value: "  " } });
    fireEvent.keyDown(box, { key: "Enter" });
    fireEvent.change(box, { target: { value: "First line" } });
    expect(fireEvent.keyDown(box, { key: "Enter", isComposing: true })).toBe(true);
    expect(fireEvent.keyDown(box, { key: "Enter", keyCode: 229 })).toBe(true);
    // jsdom doesn't perform the textarea's default insertion. Assert it was allowed, then deliver its input event.
    expect(fireEvent.keyDown(box, { key: "Enter", shiftKey: true })).toBe(true);
    fireEvent.input(box, { target: { value: "First line\nSecond line" } });
    expect(box).toHaveValue("First line\nSecond line");
    expect(props.onStart).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(box, { key: "Enter" })).toBe(false);
    expect(props.onStart).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prompt: "First line\nSecond line" }));
    expect(screen.getByRole("button", { name: "Start task" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Session options" })).toBeDisabled();
    await waitFor(() => expect(box).toHaveValue(""));
  });

  it("shows a count on the plus button and attaches the available session from its submenu", async () => {
    const session = { name: "debug", windows: 1, attachedClients: 0 };
    const { props } = renderPage({ onListSessions: vi.fn().mockResolvedValue([session]) });
    const options = screen.getByRole("button", { name: "会话选项" });
    await waitFor(() => expect(options.querySelector(".fast-composer-popover__badge")).toHaveTextContent("1"));
    fireEvent.click(options);
    const menu = screen.getByRole("menu", { name: "会话选项" });
    expect(within(menu).queryByRole("menu", { name: "会话保留方式" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "直接启动终端" })).toBeNull();
    const submenu = openAttachSubmenu(menu);
    const attach = within(submenu).getByRole("button", { name: "接入 debug" });
    fireEvent.click(attach);
    await waitFor(() => expect(props.onAttach).toHaveBeenCalledExactlyOnceWith(host, session));
    expect(props.onStart).not.toHaveBeenCalled();
  });

  it("distinguishes projects with the same leaf on different hosts and starts on the selected one", async () => {
    const { props } = renderPage({ addedDirectories: [{ hostId: mac.id, path: "/Users/me/example-repo" }] });
    fireEvent.click(projectButton());
    const projects = within(screen.getByRole("menu", { name: "项目" }));
    expect(projects.getAllByRole("menuitemradio", { name: /^example-repo/ })).toHaveLength(2);
    expect(projects.getByRole("menuitemradio", { checked: true })).toHaveAttribute("title", "host-a:" + hubSession.cwd);
    fireEvent.click(projects.getByTitle("本机:/Users/me/example-repo"));
    expect(screen.getByRole("button", { name: "此计算机" })).toBeInTheDocument();
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({
      hostId: mac.id, directory: "/Users/me/example-repo",
    })));
  });

  it("offers host setup and close when no host exists", () => {
    const { props } = renderPage({ hosts: [], onAddHost: vi.fn() });
    fireEvent.click(screen.getByRole("button", { name: "此计算机" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "SSH 主机" }));
    expect(screen.getByText("暂无已连接的服务器")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "添加新主机…" }));
    expect(props.onAddHost).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "关闭（Esc）" }));
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  it("asks what to do in the project and starts Claude there with the composer's text", async () => {
    const { props } = renderPage();
    expect(screen.getByRole("heading")).toHaveTextContent("很高兴见到你，接下来想做什么？");
    expect(projectButton()).toHaveAttribute("title", "host-a:/home/dev/work/example-repo");
    fireEvent.change(screen.getByRole("textbox", { name: /第一条消息/ }), { target: { value: "看一下 PR #1423 的审查意见" } });
    await screen.findByRole("button", { name: gitStatus.branch });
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
    fireEvent.click(projectButton());
    fireEvent.click(screen.getByRole("menuitemradio", { name: "无项目", checked: false }));
    expect(projectButton()).toHaveTextContent("选择项目");
    expect(document.querySelector('[data-ns-menu="checkout"]')).toBeNull();
    fireEvent.click(projectButton());
    expect(screen.getByRole("menuitemradio", { name: "无项目", checked: true })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith({ hostId: "host-a", agent: "claude", checkout: "current", permission: "default" }));
  });

  it("tags remote projects and edits the host without changing the selected project", () => {
    const onEditHost = vi.fn();
    renderPage({ context: { hostId: mac.id, directory: "/Users/me/elo" }, addedDirectories: [{ hostId: mac.id, path: "/Users/me/elo" }], onEditHost });
    fireEvent.click(projectButton());
    const menu = screen.getByRole("menu", { name: "项目" });
    expect(menu).toHaveClass("fast-composer-popover--project");
    const list = within(menu.querySelector<HTMLElement>(".project-menu__list")!);
    expect(list.getByRole("menuitemradio", { name: "elo", checked: true })).toBeInTheDocument();
    expect(list.getByRole("menuitemradio", { name: "example-repo host-a" })).toHaveAttribute("title", "host-a:" + hubSession.cwd);
    expect(list.queryByRole("button", { name: /编辑主机.*本机/ })).toBeNull();
    fireEvent.click(list.getByRole("button", { name: /编辑主机.*host-a/ }));
    expect(onEditHost).toHaveBeenCalledExactlyOnceWith(host);
    expect(menu).not.toBeInTheDocument();
    expect(projectButton()).toHaveTextContent("elo");
  });

  it("offers a directory added in the sidebar as a project before any session runs there", async () => {
    const { props } = renderPage({ addedDirectories: [{ hostId: "host-a", path: "/home/dev/bench/" }] });
    fireEvent.click(projectButton());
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
    expect(menu).toHaveClass("fast-composer-popover--right", "fast-composer-popover--up");
    const list = menu.querySelector(".new-session__agent-list")!;
    expect(list.querySelector(".new-session__thinking")).toBeNull();
    expect(menu.querySelector(".new-session__thinking")).toHaveTextContent("思考深度");
    expect(within(menu).getByText("Codex").tagName).toBe("STRONG");
    fireEvent.click(within(menu).getByRole("button", { name: "模型 · 默认模型" }));
    expect(within(menu).getByRole("menuitemradio", { name: /^默认模型/ })).toHaveFocus();
    await within(menu).findByRole("menuitemradio", { name: "Claude Opus（最新）" });
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: "Claude Opus（最新）" }));
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: "极高" }));
    expect(agentButton).toHaveTextContent("Opus（最新） · 极高");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "Agent" })).toBeNull();
    expect(props.onClose).not.toHaveBeenCalled();

    const permissions = openPermissions();
    const icons = permissions.querySelectorAll(".new-session__permission-icon path");
    expect(new Set(Array.from(icons, (icon) => icon.getAttribute("d"))).size).toBe(4);
    expect(permissions).toHaveClass("fast-composer-popover--up");
    expect(permissions).not.toHaveClass("fast-composer-popover--right");
    expect(screen.getByRole("menuitemradio", { name: /只读.*plan 模式/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitemradio", { name: /只读/ }));
    expect(screen.getByRole("button", { name: "权限 · 只读" }).querySelector("svg")).toHaveAttribute("data-permission", "read-only");
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({
      agent: "claude", model: "opus", effort: "xhigh", permission: "read-only",
    })));
  });

  it("offers a plain terminal, whose text is its first command and which has no Agent options", async () => {
    const { props } = renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Agent、模型与思考深度" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /终端/ }));
    expect(screen.queryByRole("menu", { name: "权限" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^权限 · / })).toBeNull();
    const box = screen.getByRole("textbox", { name: "打开后先运行的命令（可选）" });
    fireEvent.change(box, { target: { value: "make -j8" } });
    fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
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

  it("starts in a new worktree from a chosen branch", async () => {
    const { props } = renderPage();
    fireEvent.click(await screen.findByRole("button", { name: gitStatus.branch }));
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
  });

  it("constrains a long base branch to the checkout menu and preserves its full label", async () => {
    render(<style>{readFileSync(join(import.meta.dirname, "new-session.css"), "utf8")}</style>);
    const branch = "feature/" + "long-base-branch-".repeat(8);
    renderPage({ onInspectGit: vi.fn().mockResolvedValue({ ...gitStatus, branch }) });
    fireEvent.click(await screen.findByRole("button", { name: branch }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /新 worktree/ }));
    const button = screen.getByTitle(`新分支从这里开始: ${branch}`);
    expect(button).toHaveStyle({ maxWidth: "100%" });
    expect(button.querySelector(".new-session__mono")).toHaveStyle({ textOverflow: "ellipsis", overflow: "hidden" });
    expect([...button.querySelectorAll("svg")].map((icon) => getComputedStyle(icon).flexShrink)).toEqual(["0", "0"]);
  });

  it("hides checkout after a non-Git result, even if its menu was open while checking", async () => {
    let resolveGit!: (status: RemoteGitStatus) => void;
    const onInspectGit = vi.fn(() => new Promise<RemoteGitStatus>((resolve) => { resolveGit = resolve; }));
    renderPage({ context: { hostId: host.id, directory: "/srv/plain" }, onInspectGit });
    fireEvent.click(screen.getByRole("button", { name: "检测 Git…" }));
    expect(screen.getByRole("menu", { name: "Worktree 策略" })).toBeInTheDocument();
    await act(async () => resolveGit({ directory: "/srv/plain", detached: false, changes: [], commits: [] }));
    expect(document.querySelector('[data-ns-menu="checkout"]')).toBeNull();
    expect(screen.queryByText("直接启动")).toBeNull();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("shows the real branch once a Git project is chosen, then the new worktree choice", async () => {
    const onInspectGit = vi.fn().mockResolvedValue({ ...gitStatus, branch: "main" });
    renderPage({ context: { hostId: host.id }, onInspectGit });
    expect(onInspectGit).not.toHaveBeenCalled();
    expect(document.querySelector('[data-ns-menu="checkout"]')).toBeNull();
    fireEvent.click(projectButton());
    fireEvent.click(screen.getByRole("menuitemradio", { name: "example-repo" }));
    const checkout = await screen.findByRole("button", { name: "main" });
    fireEvent.click(checkout);
    fireEvent.click(screen.getByRole("menuitemradio", { name: /新 worktree/ }));
    expect(checkout).toHaveTextContent("新 worktree");
  });

  it("uses the short commit hash for a detached checkout", async () => {
    const onInspectGit = vi.fn().mockResolvedValue({
      ...gitStatus, branch: undefined, detached: true, commits: [{ shortHash: "a123bcd" }],
    });
    renderPage({ onInspectGit });
    expect(await screen.findByRole("button", { name: "a123bcd" })).toHaveAttribute("title", "Worktree 策略");
  });

  it("starts a new worktree from a remote branch or a commit", async () => {
    const { props } = renderPage();
    fireEvent.click(await screen.findByRole("button", { name: gitStatus.branch }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /新 worktree/ }));
    fireEvent.click(screen.getByRole("button", { name: /pr-1423-review/ }));
    fireEvent.click(within(screen.getByRole("menu", { name: "新分支从这里开始" })).getByRole("menuitemradio", { name: "origin/main" }));
    expect(screen.getByRole("button", { name: /origin\/main/ })).toBeInTheDocument();
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ checkout: "worktree", baseRemote: "refs/remotes/origin/main" })));
    expect(vi.mocked(props.onStart).mock.calls[0][0]).not.toHaveProperty("baseRef");

    fireEvent.click(screen.getByRole("button", { name: gitStatus.branch }));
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
    expect(props.onStart).toHaveBeenCalledTimes(1);
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledTimes(2));
    expect(vi.mocked(props.onStart).mock.calls[1][0]).toMatchObject({ checkout: "worktree", baseCommit: "abcdef1234" });
  });

  it("names a new worktree's branch after the task, or as typed under 高级, and refuses a bad one before starting", async () => {
    const onWorktreeSettings = vi.fn().mockResolvedValue({ hostId: "host-a", repo: "/home/dev/work/example-repo", sharedDirectories: ["node_modules"], setupScript: "pnpm install" });
    const { props } = renderPage({ onWorktreeSettings });
    fireEvent.click(await screen.findByRole("button", { name: gitStatus.branch }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /新 worktree/ }));
    await waitFor(() => expect(onWorktreeSettings).toHaveBeenCalledWith("host-a", "/home/dev/work/example-repo"));
    expect(await screen.findByText("先运行设置脚本 · 共享目录 · node_modules")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "新分支: moshi/…" }));
    const dialog = screen.getByRole("dialog", { name: "新 worktree" });
    fireEvent.change(within(dialog).getByPlaceholderText("比如：修复登录"), { target: { value: "Fix login 登录" } });
    expect(within(dialog).getByText("分支：moshi/Fix-login-登录")).toBeInTheDocument();
    expect(within(dialog).getByText("共享目录：node_modules")).toBeInTheDocument();
    // The repository's setup script runs unless turned off for this one.
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "先运行设置脚本" }));
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ checkout: "worktree", taskName: "Fix login 登录", runSetup: false })));

    fireEvent.click(screen.getByRole("button", { name: gitStatus.branch }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /新 worktree/ }));
    fireEvent.click(screen.getByRole("button", { name: "新分支: moshi/…" }));
    fireEvent.change(screen.getByPlaceholderText("比如：修复登录"), { target: { value: "Fix login 登录" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "先运行设置脚本" }));
    fireEvent.click(screen.getByRole("button", { name: /高级/ }));
    fireEvent.change(screen.getByPlaceholderText("feature/my-branch"), { target: { value: "bad branch" } });
    expect(screen.getByPlaceholderText("feature/my-branch")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("button", { name: "开始任务" })).toBeDisabled();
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
    fireEvent.click(await screen.findByRole("button", { name: gitStatus.branch }));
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
    fireEvent.click(await screen.findByRole("button", { name: gitStatus.branch }));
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

  it("omits the keeper settings from both the environment and session options", () => {
    renderPage({ context: { hostId: mac.id }, onEditHost: vi.fn() });
    fireEvent.click(screen.getByRole("button", { name: "此计算机" }));
    const environment = screen.getByRole("menu", { name: "连接到" });
    fireEvent.click(within(environment).getByRole("menuitem", { name: "SSH 主机" }));
    expect(environment).not.toHaveTextContent(/后台进程|跟随主机|tmux/);
    expect(environment.querySelector(".new-session__attach-list")).toBeNull();
    const options = openOptions();
    expect(options).not.toHaveTextContent("跟随主机");
    expect(within(options).queryByRole("menu", { name: "会话保留方式" })).toBeNull();
    expect(within(options).queryByText("编辑主机…")).toBeNull();
  });

  it("lists only the host's sessions not yet in the Hub inside the submenu and attaches one", async () => {
    const listed: TmuxSessionInfo[] = [
      { name: "example-repo-pr", windows: 1, attachedClients: 1 },
      { name: "build-old", windows: 2, attachedClients: 1 },
      { name: "htop", windows: 1, attachedClients: 0 },
    ];
    const { props } = renderPage({ onListSessions: vi.fn().mockResolvedValue(listed) });
    const attach = screen.getByRole("button", { name: "会话选项" });
    await waitFor(() => expect(attach).toHaveTextContent("2"));
    const submenu = openAttachSubmenu();
    expect(within(submenu).getByText("tmux 会话，还没接入 Hub 的有 2 个")).toBeInTheDocument();
    expect(within(submenu).queryByText("example-repo-pr")).toBeNull();
    const row = within(submenu).getByText("build-old").closest(".new-session__attach-row") as HTMLElement;
    expect(within(row).getByText("tmux · 2 个窗口")).toBeInTheDocument();
    expect(within(row).getByText("使用中")).toBeInTheDocument();
    fireEvent.click(within(submenu).getByRole("button", { name: "接入 build-old" }));
    await waitFor(() => expect(props.onAttach).toHaveBeenCalledWith(host, listed[1]));
    // The mock is called before the async attach finishes and re-enables the menu triggers.
    await waitFor(() => expect(attach).toBeEnabled());

    fireEvent.click(screen.getByRole("button", { name: "host-a" }));
    expect(screen.queryByRole("button", { name: "接入 htop" })).toBeNull();
    const reopenedSubmenu = openAttachSubmenu();
    expect(within(reopenedSubmenu).getByRole("button", { name: "接入 htop" })).toBeInTheDocument();
  });

  it("on a daemon host lists background sessions beside tmux ones inside the attach submenu", async () => {
    const daemonSession = { name: "work", windows: 1, attachedClients: 0, backend: "moshi" as const };
    const tmuxSession = { name: "work", windows: 2, attachedClients: 0, backend: "tmux" as const };
    const { props } = renderPage({ context: { hostId: "mac" }, onListSessions: vi.fn().mockResolvedValue([daemonSession, tmuxSession]) });
    const submenu = openAttachSubmenu();
    expect(submenu).not.toHaveTextContent("后台进程 · 跟随主机");
    expect(await within(submenu).findByText("后台进程和 tmux 会话，还没接入 Hub 的有 2 个")).toBeInTheDocument();
    const rows = [...submenu.querySelectorAll(".new-session__attach-row")] as HTMLElement[];
    expect(rows.map((row) => row.textContent)).toEqual(["work后台进程接入", "worktmux · 2 个窗口接入"]);
    fireEvent.click(within(submenu).getAllByRole("button", { name: "接入 work" })[1]);
    await waitFor(() => expect(props.onAttach).toHaveBeenCalledWith(mac, tmuxSession));
  });

  it("does not show the previous host's sessions while another host loads", async () => {
    const onListSessions = vi.fn((hostId: string) => hostId === "host-a"
      ? Promise.resolve([{ name: "old-host-session", windows: 1, attachedClients: 0 }])
      : new Promise<never>(() => undefined));
    renderPage({ onListSessions });
    const firstSub = openAttachSubmenu();
    await within(firstSub).findByRole("button", { name: "接入 old-host-session" });
    fireEvent.click(screen.getByRole("button", { name: /^host-a/ }));
    const hostMenu = screen.getByRole("menu", { name: "连接到" });
    fireEvent.click(within(hostMenu).getByRole("menuitemradio", { name: "此计算机 在本机上运行" }));
    expect(screen.queryByRole("button", { name: "接入 old-host-session" })).toBeNull();
    const nextSub = openAttachSubmenu();
    expect(within(nextSub).queryByText("old-host-session")).toBeNull();
    expect(within(nextSub).getByText(/后台进程和 tmux 会话，正在读取/)).toBeInTheDocument();
  });

  it("picks a directory by browsing the host", async () => {
    const onListDirectory = vi.fn(async (_hostId: string, path?: string) => path === "/home/dev/src"
      ? { path: "/home/dev/src", parentPath: "/home/dev", entries: [] }
      : { path: "/home/dev", parentPath: "/home", entries: [
        { name: "src", path: "/home/dev/src", kind: "directory" as const, symbolicLink: false, size: 0 },
        { name: "notes.txt", path: "/home/dev/notes.txt", kind: "file" as const, symbolicLink: false, size: 1 },
      ] });
    const { props } = renderPage({ context: { hostId: mac.id }, sessions: [], onListDirectory });
    const dialog = openProjectDialog();
    fireEvent.click(within(dialog).getByRole("tab", { name: "远程" }));
    expect(within(dialog).queryByRole("button", { name: "本机" })).toBeNull();
    expect(onListDirectory).toHaveBeenLastCalledWith(host.id);
    fireEvent.click(await within(dialog).findByRole("button", { name: "src" }));
    expect(within(dialog).queryByText("notes.txt")).toBeNull();
    await within(dialog).findByText("没有子目录");
    fireEvent.click(within(dialog).getByRole("button", { name: "选这个目录" }));
    expect(dialog).not.toBeInTheDocument();
    expect(projectButton()).toHaveTextContent("src");
    expect(props.onInspectGit).toHaveBeenCalledWith(host.id, "/home/dev/src");
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ hostId: host.id, directory: "/home/dev/src" })));
  });

  it("shows only the folder asked for last when an earlier listing answers late", async () => {
    const answers: Record<string, (listing: { path: string; parentPath?: string; entries: [] }) => void> = {};
    const onListDirectory = vi.fn((_hostId: string, path?: string) => new Promise<{ path: string; parentPath?: string; entries: [] }>((resolve) => {
      answers[path ?? "~"] = resolve;
    }));
    renderPage({ context: { hostId: "host-a" }, sessions: [], onListDirectory });
    const dialog = openProjectDialog();
    expect(within(dialog).getByRole("tab", { name: "远程", selected: true })).toBeInTheDocument();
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
    expect(projectButton()).toHaveTextContent("b");
  });

  it("keeps the page and its text when starting fails, and says why", async () => {
    const { props } = renderPage({ onStart: vi.fn().mockRejectedValue(new Error("这台主机上已有名为“x”的会话")) });
    fireEvent.change(screen.getByRole("textbox", { name: /第一条消息/ }), { target: { value: "keep me" } });
    start();
    expect(await screen.findByRole("alert")).toHaveTextContent("已有名为“x”的会话");
    expect(screen.getByRole("textbox", { name: /第一条消息/ })).toHaveValue("keep me");
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it("refuses a session name tmux would not take and omits redundant name/screenshot rows from + menu", async () => {
    const draftStore = createNewSessionDraftStore(true);
    const { props } = renderPage({ draftStore });
    const options = openOptions();
    expect(within(options).queryByRole("textbox", { name: "名称" })).toBeNull();
    expect(within(options).queryByRole("button", { name: "窗口截图" })).toBeNull();
    act(() => {
      draftStore.update({ name: "my session" });
    });
    start();
    expect(await screen.findByRole("alert")).toHaveTextContent("会话名只能包含");
    expect(props.onStart).not.toHaveBeenCalled();
    act(() => {
      draftStore.update({ name: "my-session" });
    });
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ name: "my-session" })));
  });

  it("keeps home open on Escape while allowing popovers to close and the draft to be cleared", () => {
    const { props } = renderPage({ hideClose: true, context: undefined });
    const prompt = screen.getByRole("textbox", { name: /第一条消息/ });
    fireEvent.change(prompt, { target: { value: "keep me" } });
    expect(screen.queryByRole("button", { name: "关闭（Esc）" })).toBeNull();

    const menu = openPermissions();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(menu).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^权限 · / })).toHaveFocus();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(prompt).toHaveValue("keep me");
    fireEvent.click(screen.getByRole("button", { name: "清空草稿" }));
    expect(prompt).toHaveValue("");
    expect(props.onClose).not.toHaveBeenCalled();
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

  it("shows SSH connection status and lets the user switch hosts", () => {
    const other = { ...host, id: "other", displayName: "Other", autoConnect: false };
    renderPage({ hosts: [...hosts, { host: other, runtimeState: "online", sessions: [] }] });
    fireEvent.click(screen.getByRole("button", { name: host.displayName }));
    fireEvent.click(screen.getByRole("menuitem", { name: "SSH 主机" }));
    expect(screen.getByRole("menuitemradio", { name: /host-a.*已连接/, checked: true })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "添加新主机…" })).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Other.*已断开/ }));
    expect(screen.getByRole("button", { name: "Other" })).toBeInTheDocument();
    expect(projectButton()).toHaveTextContent("选择项目");
  });
});

describe("NewSessionPage with other catalog Agents", () => {
  const detected = (installed: string[]) => vi.fn(async (hostId: string) => ({ hostId, installed, checkedAt: "2026-11-23T00:00:00.000Z" })) as unknown as NonNullable<NewSessionPageProps["onDetectAgents"]>;
  const liveModels: BrainModelOption[] = [
    ...models,
    { provider: "antigravity", id: "", label: "Antigravity（默认）", isDefault: true, supportedEfforts: ["low", "high"] },
    { provider: "antigravity", id: "gemini-4-neon", label: "Gemini 4 Neon", supportedEfforts: ["auto", "medium", "high"] },
    { provider: "antigravity", id: "gemini-4-carbon", label: "Gemini 4 Carbon", supportedEfforts: ["xhigh", "max"] },
    { provider: "gemini", id: "gemini-2.5-pro", label: "Gemini Pro（本机）", labelEn: "Gemini Pro (local)", supportedEfforts: [] },
    { provider: "gemini", id: "gemini-4-neon", label: "Gemini Neon CLI", supportedEfforts: ["low", "medium"] },
    { provider: "opencode", id: "local/model", label: "Local model", supportedEfforts: [] },
  ];

  const families: BrainModelOption[] = [
    ...models,
    { provider: "antigravity", id: "", label: "Default", isDefault: true, supportedEfforts: [] },
    { provider: "antigravity", id: "gemini-4-neon", label: "Gemini Neon", supportedEfforts: ["high", "xhigh"], variants: { xhigh: "gemini-4-neon-xhigh" } },
    { provider: "antigravity", id: "claude-opus-5-5", label: "Opus 5.5", supportedEfforts: ["high"] },
    { provider: "antigravity", id: "gemini-pro-orchestrator", label: "Orchestrator", supportedEfforts: [] },
  ];

  it("does not copy credential-like launch models into last-choice preferences", async () => {
    const onLaunchDefaults = vi.fn(async () => ({ agents: { claude: { model: "sk-proj-private" } } }));
    renderPage({ onLaunchDefaults });
    const menu = within(openAgentMenu());
    await menu.findByRole("menuitemradio", { name: /sk-proj-private/ });
    expect(store.get("moshi-hub.new-session.v2")).not.toContain("sk-proj-private");
  });

  it("coalesces popover resizes and scrolls and cancels the queued frame on close", async () => {
    const { view } = renderPage();
    await screen.findByRole("button", { name: gitStatus.branch });
    const frame = vi.fn(() => 81);
    const cancel = vi.fn();
    const disconnect = vi.fn();
    let resize!: () => void;
    vi.stubGlobal("requestAnimationFrame", frame);
    vi.stubGlobal("cancelAnimationFrame", cancel);
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { resize = callback; }
      observe() {}
      disconnect = disconnect;
    });
    const stage = openAgentMenu().closest(".fast-composer")!;
    frame.mockClear();
    resize();
    fireEvent.scroll(stage);
    resize();
    expect(frame).toHaveBeenCalledOnce();
    view.unmount();
    expect(disconnect).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledWith(81);
    fireEvent.scroll(stage);
    expect(frame).toHaveBeenCalledOnce();
  });

  it("renders persisted models and Agents before IPC, keeps them during recheck and consumes pushes without remounting", async () => {
    const initial = { hostId: host.id, installed: ["claude", "kimi"], checkedAt: "2026-12-31T00:00:00Z" };
    const cached = { provider: "claude", id: "cached", label: "Cached local model", supportedEfforts: [] };
    store.set("elo.model-catalog-cache.v1", JSON.stringify([cached]));
    store.set("elo.agent-detection-cache.v1", JSON.stringify([initial]));
    let pushModels!: (options: BrainModelOption[]) => void;
    let pushDetection!: (detection: AgentDetection) => void;
    const invoke = vi.fn(async (channel: string, input?: { refresh?: boolean }) => {
      if (channel === "agent-catalog:detect" && !input?.refresh) return initial;
      if (channel === "bot:model-options" && !input?.refresh) return [cached];
      return new Promise(() => {});
    });
    vi.stubGlobal("moshi", {
      invoke,
      onModelOptionsUpdated: (listener: typeof pushModels) => { pushModels = listener; return vi.fn(); },
      onAgentDetectionUpdated: (listener: typeof pushDetection) => { pushDetection = listener; return vi.fn(); },
    });
    const { view } = renderPage({ onModelOptions: undefined });
    const menu = within(openAgentMenu());
    const cachedModel = menu.getByRole("menuitemradio", { name: "Cached local model" });
    const kimi = menu.getByRole("menuitemradio", { name: /^Kimi/ });
    expect(menu.queryByText(/正在获取模型列表|正在检测/)).toBeNull();
    await act(async () => {});
    fireEvent.click(menu.getByRole("button", { name: "重新检测" }));
    expect(kimi).toBeInTheDocument();
    expect(cachedModel).toBeEnabled();
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("bot:model-options", { refresh: true }));
    expect(invoke).toHaveBeenCalledWith("agent-catalog:detect", { hostId: host.id, refresh: true });
    act(() => pushDetection({ hostId: "other", installed: ["cursor"], checkedAt: "" }));
    expect(kimi).toBeInTheDocument();
    act(() => {
      pushModels([{ provider: "claude", id: "new", label: "New local model", supportedEfforts: ["low"] }]);
      pushDetection({ hostId: host.id, installed: ["cursor"], checkedAt: "" });
    });
    expect(menu.getByRole("menuitemradio", { name: "New local model" })).toBeEnabled();
    expect(menu.getByRole("menuitemradio", { name: /^Cursor/ })).toBeInTheDocument();
    expect(kimi).not.toBeInTheDocument();
    view.unmount();
    renderPage({ onModelOptions: undefined });
    const reopened = within(openAgentMenu());
    expect(reopened.getByRole("menuitemradio", { name: "New local model" })).toBeEnabled();
    expect(reopened.getByRole("menuitemradio", { name: /^Cursor/ })).toBeInTheDocument();
  });

  it("keeps injected models and detection private and selectable throughout a manual refresh", async () => {
    const onModelOptions = vi.fn().mockResolvedValueOnce(liveModels).mockReturnValue(new Promise(() => {}));
    const onDetectAgents = vi.fn().mockResolvedValueOnce({ hostId: host.id, installed: ["kimi"], checkedAt: "" })
      .mockReturnValue(new Promise(() => {}));
    const bridge = { invoke: vi.fn(), onModelOptionsUpdated: vi.fn(), onAgentDetectionUpdated: vi.fn() };
    vi.stubGlobal("moshi", bridge);
    renderPage({ onModelOptions, onDetectAgents, onLaunchDefaults: async () => ({ agents: {} }), onCustomAgents: async () => [] });
    const menu = within(openAgentMenu());
    const kimi = await menu.findByRole("menuitemradio", { name: /^Kimi/ });
    const opus = menu.getByRole("menuitemradio", { name: /Claude Opus/ });
    fireEvent.click(menu.getByRole("button", { name: "重新检测" }));
    await waitFor(() => expect(onDetectAgents).toHaveBeenCalledWith(host.id, true));
    expect(kimi).toBeEnabled();
    fireEvent.click(opus);
    expect(opus).toHaveAttribute("aria-checked", "true");
    expect(bridge.onModelOptionsUpdated).not.toHaveBeenCalled();
    expect(bridge.onAgentDetectionUpdated).not.toHaveBeenCalled();
    expect(store.has("elo.model-catalog-cache.v1")).toBe(false);
  });

  it("migrates v1 by Agent, honors the embedded tier and clears incompatible state", async () => {
    const old = JSON.stringify({ agent: "claude", models: { antigravity: "gemini-4-neon-xhigh" }, effort: "high" });
    store.set("moshi-hub.new-session.v1", old);
    renderPage({ onModelOptions: vi.fn().mockResolvedValue(families) });
    const menu = openAgentMenu();
    const pick = async (name: RegExp) => fireEvent.click(await within(menu).findByRole("menuitemradio", { name }));
    await pick(/^Antigravity/);
    expect(store.get("moshi-hub.new-session.v1")).toBe(old);
    const prefs = () => JSON.parse(store.get("moshi-hub.new-session.v2")!);
    expect(prefs()).toMatchObject({ version: 2, efforts: { claude: "high", antigravity: "xhigh" }, models: { antigravity: "gemini-4-neon" } });
    expect(menu.querySelector(".new-session__thinking-head")).toHaveTextContent("思考深度极高");
    expect(menu.querySelector(".new-session__thinking-head")).not.toHaveTextContent("Neon");
    const jump = within(menu).getByRole("button", { name: "模型 · Gemini Neon" });
    expect(jump.closest(".new-session__menu-heading")).toHaveTextContent("模型");
    expect(menu.querySelector(".new-session__thinking-head button")).toBeNull();
    await pick(/^Opus 5.5/);
    expect(prefs().efforts.antigravity).toBe("auto");
    await pick(/^Gemini Neon/);
    expect(within(menu).getByRole("menuitemradio", { name: "自动", checked: true })).toBeInTheDocument();
    await pick(/^Orchestrator/);
    expect(menu.querySelector(".new-session__thinking")).toBeNull();
    await pick(/^默认模型/);
    expect(menu.querySelector(".new-session__thinking")).toBeNull();
  });

  it("keeps Claude high scoped to Claude when Antigravity also supports high", async () => {
    store.set("moshi-hub.new-session.v1", JSON.stringify({ agent: "claude", models: { antigravity: "gemini-4-neon" }, effort: "high" }));
    renderPage({ onModelOptions: vi.fn().mockResolvedValue(families) });
    const menu = within(openAgentMenu());
    fireEvent.click(await menu.findByRole("menuitemradio", { name: /^Antigravity/ }));
    expect(menu.getByRole("menuitemradio", { name: "自动", checked: true })).toBeInTheDocument();
    expect(JSON.parse(store.get("moshi-hub.new-session.v2")!).efforts).toEqual({ claude: "high" });
  });

  it.each(["gemini-4-neon-xhigh", "gemini-pro-orchestrator-neon"])("keeps a fixed custom model %s free of thinking controls offline", async (model) => {
    store.set("moshi-hub.new-session.v2", JSON.stringify({
      version: 2, agent: "antigravity", models: { antigravity: model }, efforts: { antigravity: "high" },
    }));
    renderPage({ onModelOptions: vi.fn().mockResolvedValue([]) });
    const menu = openAgentMenu();
    expect(await within(menu).findByRole("menuitemradio", { name: new RegExp(model), checked: true })).toBeInTheDocument();
    expect(within(menu).queryByRole("textbox", { name: "其他模型" })).toBeNull();
    expect(menu.querySelector(".new-session__thinking")).toBeNull();
  });

  it("resolves a stale v2 variant once discovery completes", async () => {
    store.set("moshi-hub.new-session.v2", JSON.stringify({ version: 2, agent: "antigravity", models: { antigravity: "gemini-4-neon-xhigh" }, efforts: {} }));
    renderPage({ onModelOptions: vi.fn().mockResolvedValue(families) });
    const menu = within(openAgentMenu());
    expect(await menu.findByRole("menuitemradio", { name: "Gemini Neon", checked: true })).toBeInTheDocument();
    expect(menu.getByRole("menuitemradio", { name: "极高", checked: true })).toBeInTheDocument();
    await waitFor(() => expect(JSON.parse(store.get("moshi-hub.new-session.v2")!).models.antigravity).toBe("gemini-4-neon"));
  });

  it("offers live Antigravity models and their own efforts before local host registration", async () => {
    const { props } = renderPage({
      hosts: [], context: undefined, onEnsureLocalHost: vi.fn().mockResolvedValue(mac),
      onModelOptions: vi.fn().mockResolvedValue(liveModels),
    });
    const menu = within(openAgentMenu());
    fireEvent.click(await menu.findByRole("menuitemradio", { name: /^Antigravity/ }));
    expect(menu.getByText("模型").querySelector(".agent-glyph--antigravity")).toBeInTheDocument();
    expect(menu.queryByRole("textbox", { name: "其他模型" })).toBeNull();
    const effortLabels = () => within(menu.getByRole("group", { name: "思考深度" }))
      .getAllByRole("menuitemradio").map((item) => item.textContent);
    expect(effortLabels()).toEqual(["自动", "低", "高"]);
    fireEvent.click(menu.getByRole("menuitemradio", { name: "Gemini 4 Neon" }));
    expect(effortLabels()).toEqual(["自动", "中", "高"]);
    fireEvent.click(menu.getByRole("menuitemradio", { name: "高" }));
    fireEvent.click(menu.getByRole("menuitemradio", { name: "Gemini 4 Carbon" }));
    expect(effortLabels()).toEqual(["自动", "极高", "最高"]);
    expect(menu.getByRole("menuitemradio", { name: "自动", checked: true })).toBeInTheDocument();
    fireEvent.click(menu.getByRole("menuitemradio", { name: "最高" }));
    expect(screen.getByRole("button", { name: "Agent、模型与思考深度" })).toHaveTextContent("Gemini 4 Carbon · 最高");
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({
      agent: "antigravity", model: "gemini-4-carbon", effort: "max",
    })));
  });

  it("prefers live Gemini labels and efforts while keeping static choices and custom input", async () => {
    const { props } = renderPage({
      language: "en", onDetectAgents: detected(["gemini"]), onModelOptions: vi.fn().mockResolvedValue(liveModels),
    });
    const trigger = screen.getByRole("button", { name: "Agent, model and thinking" });
    fireEvent.click(trigger);
    const menu = within(screen.getByRole("menu", { name: "Agent" }));
    fireEvent.click(await menu.findByRole("menuitemradio", { name: /^Gemini/ }));
    expect(menu.queryByText("Gemini 2.5 Pro")).toBeNull();
    expect(menu.getByText("Gemini 2.5 Flash")).toBeInTheDocument();
    expect(menu.getByRole("textbox", { name: "Other model" })).toBeEnabled();
    fireEvent.click(menu.getByRole("menuitemradio", { name: "Gemini Neon CLI" }));
    const efforts = within(menu.getByRole("group", { name: "Thinking" }));
    expect(efforts.getAllByRole("menuitemradio").map((item) => item.textContent)).toEqual(["Auto", "Low", "Medium"]);
    fireEvent.click(efforts.getByRole("menuitemradio", { name: "Low" }));
    fireEvent.click(menu.getByRole("menuitemradio", { name: "Gemini Pro (local)" }));
    expect(menu.queryByRole("group", { name: "Thinking" })).toBeNull();
    expect(trigger).toHaveTextContent("Gemini Pro (local)");
    fireEvent.click(screen.getByRole("button", { name: "Start task" }));
    await waitFor(() => expect(props.onStart).toHaveBeenCalledOnce());
    const [input] = vi.mocked(props.onStart).mock.calls[0];
    expect(input).toMatchObject({ agent: "gemini", model: "gemini-2.5-pro" });
    expect(input).not.toHaveProperty("effort");
  });

  it("uses catalog providers only until the host reports its installed Agents", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    renderPage({
      onModelOptions: vi.fn().mockResolvedValue(liveModels),
      onDetectAgents: async (hostId) => {
        await pending;
        return { hostId, installed: ["claude", "codex"], checkedAt: "2026-11-23T00:00:00.000Z" };
      },
    });
    const menu = within(openAgentMenu());
    fireEvent.click(await menu.findByRole("menuitemradio", { name: /^OpenCode/ }));
    expect(menu.getByRole("menuitemradio", { name: "Local model" })).toBeInTheDocument();
    expect(menu.getByRole("menuitemradio", { name: /^Antigravity/ })).toBeInTheDocument();
    await act(async () => finish());
    expect(menu.getByRole("menuitemradio", { name: /^OpenCode/, checked: true })).toBeInTheDocument();
    expect(menu.queryByRole("menuitemradio", { name: /^Antigravity/ })).toBeNull();
    fireEvent.click(menu.getByRole("menuitem", { name: /更多 Agent/ }));
    expect(menu.getByRole("menuitem", { name: /^Antigravity.*没有装在这台主机上/ })).toBeInTheDocument();
  });

  it("lists the Agents the host has, with each one's models, typed model and own permission levels", async () => {
    const onDetectAgents = detected(["claude", "gemini", "kimi"]);
    const { props } = renderPage({ onDetectAgents });
    const menu = openAgentMenu();
    fireEvent.click(await within(menu).findByRole("menuitemradio", { name: /^Gemini/ }));
    expect(onDetectAgents).toHaveBeenCalledWith("host-a", false);
    expect(within(menu).getByRole("menuitemradio", { name: /^Kimi/ })).toBeInTheDocument();
    expect(within(menu).queryByRole("menuitemradio", { name: /^Cursor/ })).toBeNull();
    // Gemini's catalog models, a typed one, and no thinking depth (it has no flag for it).
    expect(within(menu).getByRole("menuitemradio", { name: /默认模型/ })).toHaveAttribute("aria-checked", "true");
    expect(within(menu).queryByRole("group", { name: "思考深度" })).toBeNull();
    fireEvent.change(within(menu).getByRole("textbox", { name: "其他模型" }), { target: { value: "gemini-3-pro-preview-0611" } });
    fireEvent.submit(within(menu).getByRole("textbox", { name: "其他模型" }));
    expect(props.onStart).not.toHaveBeenCalled();
    expect(within(menu).getByRole("menuitemradio", { name: /gemini-3-pro-preview-0611/ })).toHaveAttribute("aria-checked", "true");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByRole("button", { name: "Agent、模型与思考深度" })).toHaveTextContent("Gemini");

    const permissions = openPermissions();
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
    const menu = openAgentMenu();
    expect(await within(menu).findByRole("menuitemradio", { name: /^Claude.*没有装在这台主机上（claude）/ })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitemradio", { name: /^Codex.*没有装在这台主机上（codex）/ })).toBeInTheDocument();
  });

  it("drops a remembered level the chosen Agent has no flag for", async () => {
    store.set("moshi-hub.new-session.v1", JSON.stringify({ agent: "kimi", models: {}, effort: "high", permission: "read-only" }));
    const { props } = renderPage({ onDetectAgents: detected(["kimi"]) });
    openPermissions();
    expect(checkedPermission()).toHaveTextContent("默认");
    start();
    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith({ hostId: "host-a", agent: "kimi", directory: "/home/dev/work/example-repo", checkout: "current", permission: "default" }));
  });

  it("starts an Agent from its defaults in 设置 › Agent 启动", async () => {
    const onLaunchDefaults = vi.fn(async () => ({ agents: { grok: { model: "grok-4.6", effort: "xhigh" as const, permission: "full" as const } } }));
    const { props } = renderPage({ onDetectAgents: detected(["grok"]), onLaunchDefaults });
    const menu = openAgentMenu();
    await waitFor(() => expect(onLaunchDefaults).toHaveBeenCalled());
    fireEvent.click(await within(menu).findByRole("menuitemradio", { name: /^Grok/ }));
    expect(within(menu).getByRole("menuitemradio", { name: /Grok 4.6/ })).toHaveAttribute("aria-checked", "true");
    expect(within(menu).getByRole("menuitemradio", { name: "极高" })).toHaveAttribute("aria-checked", "true");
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
    const menu = openAgentMenu();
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
    const menu = openAgentMenu();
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
    const menu = openAgentMenu();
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
  openPermissions();
  await waitFor(() => expect(checkedPermission()).toHaveTextContent("自动"));
  start();
  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ agent: "claude", permission: "auto" })));

  // Per-Agent override takes precedence over global defaultPermission.
  fireEvent.click(screen.getByRole("button", { name: "Agent、模型与思考深度" }));
  fireEvent.click(within(screen.getByRole("menu", { name: "Agent" })).getByRole("menuitemradio", { name: /^Codex/ }));
  openPermissions();
  expect(checkedPermission()).toHaveTextContent("只读");

  // Unsupported global level ("auto" on Kimi, which only supports default/full) falls back to "default".
  fireEvent.click(within(openAgentMenu()).getByRole("menuitemradio", { name: /^Kimi/ }));
  openPermissions();
  expect(checkedPermission()).toHaveTextContent("默认");
  fireEvent.keyDown(window, { key: "Escape" });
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
  openPermissions();
  await waitFor(() => expect(checkedPermission()).toHaveTextContent("完全访问"));
  fireEvent.click(within(screen.getByRole("menu", { name: "权限" })).getByRole("menuitemradio", { name: /^默认/ }));
  expect(screen.getByRole("button", { name: "权限 · 默认" })).toBeInTheDocument();
  openPermissions();
  expect(checkedPermission()).toHaveTextContent("默认");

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
  expect(await screen.findByRole("button", { name: gitStatus.branch })).toBeInTheDocument();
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
  expect(await screen.findByRole("button", { name: gitStatus.branch })).toBeInTheDocument();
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
  fireEvent.click(await screen.findByRole("button", { name: gitStatus.branch }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: /当前目录/ }));
  await act(async () => {
    resolveSettings({ hostId: "host-a", repo: "/home/dev/work/example-repo", sharedDirectories: [], launchMode: "worktree" });
  });
  expect(screen.getByRole("button", { name: gitStatus.branch })).toBeInTheDocument();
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
  await screen.findByRole("button", { name: gitStatus.branch });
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
  await screen.findByRole("button", { name: gitStatus.branch });
  await waitFor(() => expect(onWorktreeSettings).toHaveBeenCalled());
  start();
  expect(await screen.findByRole("alert")).toHaveTextContent("worktree 设置");
  expect(props.onStart).not.toHaveBeenCalled();

  // Explicit choice allows launching in current directory.
  fireEvent.click(screen.getByRole("button", { name: gitStatus.branch }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: /当前目录/ }));
  start();
  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({ checkout: "current" })));
});

it("refuses silent fallback to current checkout when repository worktree settings resolves to undefined", async () => {
  const onWorktreeSettings = vi.fn().mockResolvedValue(undefined);
  const { props } = renderPage({ worktreeDrivenMode: false, onWorktreeSettings });
  await screen.findByRole("button", { name: gitStatus.branch });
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
  expect(await screen.findByRole("button", { name: gitStatus.branch })).toBeInTheDocument();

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
  await screen.findByRole("button", { name: gitStatus.branch });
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
  const checkoutButton = await screen.findByRole("button", { name: gitStatus.branch });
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
  expect(await screen.findByRole("button", { name: gitStatus.branch })).toBeInTheDocument();
  start();
  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({
    hostId: "mac",
    directory: "/Users/me/wt-feature",
    checkout: "current",
  })));
});

describe("NewSessionPage local folder picker and image paste", () => {
  it("opens the native folder picker instead of the inline browser when browsing on this Mac", async () => {
    const onPickLocalDirectory = vi.fn().mockResolvedValue("/Users/me/projects/demo/");
    const onListDirectory = vi.fn();
    renderPage({
      context: { hostId: "mac", directory: "/Users/me/work/moshihub" },
      sessions: [],
      onPickLocalDirectory,
      onListDirectory,
    });
    fireEvent.click(within(openProjectDialog()).getByRole("button", { name: "添加文件夹" }));
    expect(onPickLocalDirectory).toHaveBeenCalledWith("/Users/me/work/moshihub");
    expect(onListDirectory).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "选这个目录" })).toBeNull();
    await waitFor(() => expect(projectButton()).toHaveTextContent("demo"));
  });

  it("registers this computer when picking a local project from an SSH draft", async () => {
    const draftStore = createNewSessionDraftStore();
    const other = { ...host, id: "other", displayName: "Other" };
    const { props } = renderPage({
      draftStore, hosts: [{ ...hosts[0], host: other }, hosts[0]],
      onEnsureLocalHost: vi.fn().mockResolvedValue(mac),
      onPinLocalDirectory: vi.fn(),
      onPickLocalDirectory: vi.fn().mockResolvedValue("/Users/me/elo/"),
      onListDirectory: vi.fn().mockResolvedValue({ path: "/home/dev", entries: [] }),
    });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Keep my task" } });
    const dialog = openProjectDialog();
    expect(within(dialog).getByRole("button", { name: host.displayName, pressed: true })).toBeInTheDocument();
    expect(props.onListDirectory).toHaveBeenCalledWith(host.id);
    fireEvent.click(within(dialog).getByRole("tab", { name: "此计算机" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "添加文件夹" }));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(props.onPickLocalDirectory).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(props.onEnsureLocalHost).toHaveBeenCalledOnce();
    expect(props.onPinLocalDirectory).toHaveBeenCalledExactlyOnceWith(mac.id, "/Users/me/elo");
    expect(draftStore.getSnapshot()).toMatchObject({ hostId: mac.id, directory: "/Users/me/elo", prompt: "Keep my task" });
    expect(props.onInspectGit).toHaveBeenLastCalledWith(mac.id, "/Users/me/elo");
  });

  it("ignores a late local folder result after skipping and keeps shortcuts inside the dialog", async () => {
    let finish!: (path: string) => void;
    const onPickLocalDirectory = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
    const { props } = renderPage({ context: { hostId: mac.id }, onPickLocalDirectory, onPinLocalDirectory: vi.fn() });
    const dialog = openProjectDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "添加文件夹" }));
    fireEvent.keyDown(window, { key: "Enter", metaKey: true });
    expect(props.onStart).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "跳过" }));
    await act(async () => finish("/Users/me/late"));
    expect(props.onPinLocalDirectory).not.toHaveBeenCalled();
    expect(projectButton()).toHaveTextContent("选择项目");
    const reopened = openProjectDialog();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(reopened).not.toBeInTheDocument();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it("keeps the current directory when the native folder picker is cancelled", async () => {
    const onPickLocalDirectory = vi.fn().mockResolvedValue(null);
    renderPage({
      context: { hostId: "mac", directory: "/Users/me/work/moshihub" },
      sessions: [],
      onPickLocalDirectory,
    });
    fireEvent.click(within(openProjectDialog()).getByRole("button", { name: "添加文件夹" }));
    await waitFor(() => expect(onPickLocalDirectory).toHaveBeenCalledOnce());
    expect(projectButton()).toHaveTextContent("moshihub");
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
    expect(box.closest(".fast-composer-body")).toContainElement(screen.getByAltText("shot.png"));

    // Removing the image revokes its preview URL and drops it.
    fireEvent.click(screen.getByRole("button", { name: "移去图片" }));
    expect(screen.queryByAltText("shot.png")).toBeNull();
    expect(document.querySelector(".new-session__images-wrap")).toBeNull();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:preview-1");

    // Paste again, add prompt text, and start.
    fireEvent.paste(box, { clipboardData: { files: [image], types: ["Files"], getData: () => "" } });
    await screen.findByAltText("shot.png");
    fireEvent.change(box, { target: { value: "帮我看看这张截图" } });
    await screen.findByRole("button", { name: gitStatus.branch });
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
    fireEvent.keyDown(box, { key: "Enter" });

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

    await screen.findByRole("button", { name: gitStatus.branch });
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
    fireEvent.click(await screen.findByRole("button", { name: gitStatus.branch }));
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
    await screen.findByRole("button", { name: gitStatus.branch });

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
    fireEvent.paste(projectButton(), { clipboardData: { files: [makeImage("after-picker.png")], types: ["Files"], getData: () => "" } });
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

    fireEvent.paste(projectButton(), { clipboardData: { files: [], types: [], getData: () => "" } });
    await waitFor(() => expect(onReadClipboardImage).toHaveBeenCalledOnce());
    expect(await screen.findByAltText("image.png")).toHaveAttribute("src", "blob:native-unfocused");
  });

  it.each([false, true])("waits for an in-flight image read before submitting on Enter (metaKey=%s)", async (metaKey) => {
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:deferred"), revokeObjectURL: vi.fn() }));
    let resolveClipboard!: (value: { mimeType: "image/png"; data: string }) => void;
    const onReadClipboardImage = vi.fn(() => new Promise<{ mimeType: "image/png"; data: string }>((resolve) => {
      resolveClipboard = resolve;
    }));
    const { props } = renderPage({ onReadClipboardImage });
    await screen.findByRole("button", { name: gitStatus.branch });

    const box = screen.getByRole("textbox", { name: /第一条消息/ });
    fireEvent.paste(box, { clipboardData: { files: [], types: ["image/png"], getData: () => "" } });
    // Submit immediately before the native pasteboard read resolves.
    fireEvent.keyDown(box, { key: "Enter", metaKey });
    expect(props.onStart).not.toHaveBeenCalled();

    await act(async () => {
      resolveClipboard({ mimeType: "image/png", data: "iVBORw==" });
    });
    await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(
      expect.objectContaining({ hostId: "host-a" }),
      [{ name: "image.png", mimeType: "image/png", data: "iVBORw==" }],
    ));
  });

  it("does not launch an empty task when a pending paste turns out to contain no image", async () => {
    let finish!: (value: null) => void;
    const onReadClipboardImage = vi.fn(() => new Promise<null>((resolve) => { finish = resolve; }));
    const { props } = renderPage({ onReadClipboardImage, context: { hostId: host.id } });
    const box = screen.getByRole("textbox", { name: /第一条消息/ });
    fireEvent.paste(box, { clipboardData: { files: [], types: [], getData: () => "" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(box).toBeDisabled();
    await act(async () => finish(null));
    expect(box).toBeEnabled();
    expect(props.onStart).not.toHaveBeenCalled();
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
    await screen.findByRole("button", { name: gitStatus.branch });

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
  fireEvent.click(await screen.findByRole("button", { name: /新 worktree/ }));
  expect(screen.getByRole("button", { name: /origin\/main/ })).toBeInTheDocument();
  view.unmount();
  expect(revoke).not.toHaveBeenCalled();
  render(<NewSessionPage {...props} currentSession={{ ...hubSession, hostId: "mac", cwd: "/another" }} />);
  expect(screen.getByRole("textbox", { name: /第一条消息/ })).toHaveValue("exact prompt\n");
  expect(screen.getByAltText("kept.png")).toHaveAttribute("src", "blob:kept");
  fireEvent.click(await screen.findByRole("button", { name: /新 worktree/ }));
  expect(screen.getByRole("button", { name: /origin\/main/ })).toBeInTheDocument();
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
  await screen.findByRole("button", { name: gitStatus.branch });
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
  expect(await screen.findByRole("button", { name: gitStatus.branch })).toBeInTheDocument();

  // Switching back to a non-shell agent restores new worktree default when untouched.
  fireEvent.click(screen.getByRole("menuitemradio", { name: /Codex/ }));
  expect(await screen.findByRole("button", { name: /新 worktree/ })).toBeInTheDocument();

  // Switching back to terminal (shell) defaults to current directory and launches there.
  fireEvent.click(screen.getByRole("menuitemradio", { name: /终端/ }));
  expect(await screen.findByRole("button", { name: gitStatus.branch })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({
    agent: "shell",
    checkout: "current",
  })));

  // Explicitly choosing new worktree for terminal (shell) is respected.
  fireEvent.click(screen.getByRole("button", { name: gitStatus.branch }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: /新 worktree/ }));
  expect(screen.getByRole("button", { name: /新 worktree/ })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
  await waitFor(() => expect(props.onStart).toHaveBeenLastCalledWith(expect.objectContaining({
    agent: "shell",
    checkout: "worktree",
  })));
});

it("does not block plain terminal (shell) launch when repository worktree settings fail to load", async () => {
  window.localStorage.setItem("moshi-hub.new-session.v1", JSON.stringify({ agent: "shell", models: {}, effort: "auto", permission: "default" }));
  const onWorktreeSettings = vi.fn().mockRejectedValue(new Error("ssh timeout"));
  const { props } = renderPage({ worktreeDrivenMode: true, onWorktreeSettings });
  await screen.findByRole("button", { name: gitStatus.branch });
  await waitFor(() => expect(onWorktreeSettings).toHaveBeenCalled());
  fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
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
  expect(screen.queryByRole("menu", { name: "权限" })).toBeNull();
  expect(screen.queryByRole("button", { name: /^权限 · / })).toBeNull();

  await screen.findByRole("button", { name: gitStatus.branch });
  fireEvent.change(screen.getByRole("textbox", { name: /第一条消息.*Company LLM/u }), {
    target: { value: "Review the diff" },
  });
  fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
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

  await screen.findByRole("button", { name: gitStatus.branch });
  fireEvent.click(screen.getByRole("button", { name: "Start task" }));
  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({
    hostId: "host-a",
    agent: "custom:local-cli",
  })));
});

it("rechecks saved custom agents when reopening a composer that stayed mounted under settings", async () => {
  const list = vi.fn().mockResolvedValue([{ id: "one", displayName: "Original", protocol: "cli", command: "one", args: [] }]);
  vi.stubGlobal("moshi", { customAgents: { list } });
  renderPage();
  const menu = openAgentMenu();
  await within(menu).findByRole("menuitemradio", { name: /Original/ });
  fireEvent.click(screen.getByRole("button", { name: "Agent、模型与思考深度" }));
  list.mockResolvedValue([{ id: "two", displayName: "Replacement", protocol: "cli", command: "two", args: [] }]);
  const reopened = openAgentMenu();
  await within(reopened).findByRole("menuitemradio", { name: /Replacement/ });
  expect(within(reopened).queryByRole("menuitemradio", { name: /Original/ })).toBeNull();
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

  await screen.findByRole("button", { name: gitStatus.branch });
  fireEvent.click(screen.getByRole("button", { name: "开始任务" }));
  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({
    hostId: "host-a",
    agent: "custom:bridge-acp",
  })));
});

it("supports dragging files and folders onto the composer, renders attachment cards, and passes staged attachments to onStart", async () => {
  const invoke = vi.fn(async (channel: string, payload?: unknown) => {
    if (channel === "attachment:inspect") {
      return [
        {
          localPath: "/Users/me/Font",
          kind: "folder",
          category: "folder",
          name: "Font",
          mimeType: "inode/directory",
          sizeBytes: 4_096,
          entryCount: 6,
          sampleEntries: ["Inter.ttf"],
        },
      ];
    }
    if (channel === "attachment:stage") {
      const req = payload as { jobId: string; hostId: string; localPath: string };
      return {
        jobId: req.jobId,
        hostId: req.hostId,
        stagedPath: req.hostId === "mac" ? req.localPath : `/home/dev/.moshi/attachments/Font`,
        remote: req.hostId !== "mac",
        sizeBytes: 4_096,
        entryCount: 6,
        sampleEntries: ["Inter.ttf"],
      };
    }
    return undefined;
  });
  vi.stubGlobal("moshi", {
    invoke,
    getPathForFile: (file: File) => `/Users/me/${file.name}`,
    onAttachmentProgress: () => () => undefined,
  });

  const { props } = renderPage();
  const shell = document.querySelector<HTMLElement>(".fast-composer-shell")!;
  const folder = new File([""], "Font");

  fireEvent.dragEnter(shell, { dataTransfer: { types: ["Files"], files: [folder], dropEffect: "none" } });
  expect(screen.getByTestId("attachment-drop-overlay")).toHaveTextContent("松开后上传至 host-a 并添加到对话");
  fireEvent.drop(shell, { dataTransfer: { types: ["Files"], files: [folder] } });

  expect(await screen.findByTestId("attachment-card-folder")).toHaveTextContent("Font");
  await waitFor(() => expect(screen.getByTestId("attachment-remote-ready")).toBeInTheDocument());

  await screen.findByRole("button", { name: gitStatus.branch });
  fireEvent.click(screen.getByTestId("new-session-submit"));

  await waitFor(() => expect(props.onStart).toHaveBeenCalledWith(
    expect.objectContaining({ hostId: "host-a" }),
    [],
    [expect.objectContaining({
      kind: "folder",
      name: "Font",
      hostPath: "/home/dev/.moshi/attachments/Font",
      entryCount: 6,
    })],
  ));
});
