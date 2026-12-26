// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostSnapshot, RemoteDirectoryListing } from "../../../shared/contracts";
import { CreateProjectModal, type CreateProjectModalProps } from "./CreateProjectModal";

const hosts: HostSnapshot[] = ["alpha", "beta"].map((id) => ({
  host: {
    id, displayName: `Server ${id}`, address: `${id}.example`, sshPort: 22, username: "dev",
    authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "",
  },
  runtimeState: "online",
  sessions: [],
}));

function listing(path: string, ...folders: string[]): RemoteDirectoryListing {
  return {
    path,
    parentPath: path === "/" ? undefined : path.slice(0, path.lastIndexOf("/")) || "/",
    entries: folders.map((name) => ({
      name, path: `${path}/${name}`, kind: "directory", symbolicLink: false, size: 0,
    })),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function renderModal(overrides: Partial<CreateProjectModalProps> = {}) {
  const props: CreateProjectModalProps = {
    open: true,
    language: "zh-CN",
    remoteHosts: [],
    onPickLocalFolder: vi.fn(),
    onListRemoteDirectory: vi.fn().mockResolvedValue(listing("/home/dev")),
    onSelectRemoteFolder: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
  const view = render(<CreateProjectModal {...props} />);
  return { props, ...view };
}

const button = (name: string) => screen.getByRole("button", { name });
const tab = (name: string) => screen.getByRole("tab", { name });

afterEach(cleanup);

describe("CreateProjectModal", () => {
  it.each([
    ["zh-CN", "创建项目", "此计算机", "远程", "选择文件夹", "添加文件夹", "跳过", "关闭"],
    ["en", "Create project", "This computer", "Remote", "Select folder", "Add folder", "Skip", "Close"],
  ] as const)("opens in a body portal with the local tab selected (%s)", (language, title, local, remote, label, add, skip, close) => {
    const { props, container, rerender } = renderModal({ open: false, language, remoteHosts: hosts });
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    rerender(<CreateProjectModal {...props} open />);
    const dialog = screen.getByRole("dialog", { name: title });
    expect(dialog.parentElement?.parentElement).toBe(document.body);
    expect(container).toBeEmptyDOMElement();
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(within(dialog).getByRole("heading", { name: title })).toBeInTheDocument();
    expect(within(dialog).getByRole("tablist")).toContainElement(tab(local));
    expect(tab(local)).toHaveAttribute("aria-selected", "true");
    expect(tab(remote)).toHaveAttribute("aria-selected", "false");
    expect(screen.getByText(label)).toBeInTheDocument();
    expect(button(add)).toBeEnabled();
    expect(button(skip)).toBeEnabled();
    expect(button(close)).toBeEnabled();
    expect(props.onListRemoteDirectory).not.toHaveBeenCalled();
  });

  it("waits for the native picker, stays open on cancellation and closes on success", async () => {
    const canceled = deferred<boolean>();
    const onPickLocalFolder = vi.fn().mockReturnValueOnce(canceled.promise).mockResolvedValueOnce(true);
    const { props } = renderModal({ onPickLocalFolder });
    fireEvent.click(button("添加文件夹"));
    expect(button("正在选择…")).toBeDisabled();
    expect(onPickLocalFolder).toHaveBeenCalledOnce();
    await act(async () => canceled.resolve(false));
    expect(props.onClose).not.toHaveBeenCalled();
    expect(button("添加文件夹")).toBeEnabled();
    await act(async () => { fireEvent.click(button("添加文件夹")); });
    expect(onPickLocalFolder).toHaveBeenCalledTimes(2);
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  it("shows a picker error inline and clears it on a retry with no result", async () => {
    const onPickLocalFolder = vi.fn().mockRejectedValueOnce(new Error("Permission denied"));
    const { props } = renderModal({ onPickLocalFolder, language: "en" });
    fireEvent.click(button("Add folder"));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveClass("fast-composer-error");
    expect(alert).toHaveTextContent("Permission denied");
    await act(async () => { fireEvent.click(button("Add folder")); });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it("does not let a previous picker close a reopened modal", async () => {
    const picker = deferred<boolean>();
    const { props, rerender } = renderModal({ onPickLocalFolder: () => picker.promise });
    fireEvent.click(button("添加文件夹"));
    rerender(<CreateProjectModal {...props} open={false} />);
    rerender(<CreateProjectModal {...props} />);
    await act(async () => picker.resolve(true));
    expect(button("添加文件夹")).toBeEnabled();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it("offers to add the first host and closes before opening host setup", () => {
    const onAddHost = vi.fn();
    const { props } = renderModal({ onAddHost });
    fireEvent.click(tab("远程"));
    expect(tab("远程")).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("选择远程主机")).toBeInTheDocument();
    expect(screen.getByText("还没有已连接的远程主机，先添加一台即可浏览远程目录。")).toBeInTheDocument();
    expect(props.onListRemoteDirectory).not.toHaveBeenCalled();
    fireEvent.click(button("添加新主机…"));
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(onAddHost).toHaveBeenCalledOnce();
    expect(props.onClose).toHaveBeenCalledBefore(onAddHost);
  });

  it("disables host setup when unavailable", () => {
    renderModal({ language: "en", initialTab: "remote" });
    expect(screen.getByText("No remote hosts configured yet. Add a host to browse remote directories.")).toBeInTheDocument();
    expect(button("Add host…")).toBeDisabled();
  });

  it("ignores the previous host's late listing, browses only directories and chooses the resolved path", async () => {
    const alpha = deferred<RemoteDirectoryListing>();
    const beta = listing("/work", "repo");
    beta.entries.push({ name: "notes.txt", path: "/work/notes.txt", kind: "file", symbolicLink: false, size: 12 });
    const onListRemoteDirectory = vi.fn()
      .mockReturnValueOnce(alpha.promise)
      .mockResolvedValueOnce(beta)
      .mockResolvedValueOnce(listing("/real/repo"));
    const { props } = renderModal({ remoteHosts: hosts, initialHostId: "unknown", onListRemoteDirectory });
    fireEvent.click(tab("远程"));
    expect(onListRemoteDirectory).toHaveBeenCalledExactlyOnceWith("alpha");
    expect(button("Server alpha")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("status")).toHaveTextContent("正在读取…");
    expect(button("选这个目录")).toBeDisabled();
    expect(screen.queryByRole("button", { name: "添加新主机…" })).not.toBeInTheDocument();
    fireEvent.click(button("Server beta"));
    expect(onListRemoteDirectory).toHaveBeenLastCalledWith("beta");
    expect(button("Server beta")).toHaveClass("create-project-modal__host-chip--active");
    const repo = await screen.findByRole("button", { name: "repo" });
    expect(screen.queryByText("notes.txt")).not.toBeInTheDocument();
    await act(async () => alpha.resolve(listing("/stale", "old")));
    expect(screen.queryByText("old")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "主机上的绝对路径" })).toHaveValue("/work");
    fireEvent.click(repo);
    expect(onListRemoteDirectory).toHaveBeenLastCalledWith("beta", "/work/repo");
    expect(await screen.findByText("没有子目录")).toBeInTheDocument();
    fireEvent.click(button("选这个目录"));
    expect(props.onSelectRemoteFolder).toHaveBeenCalledExactlyOnceWith(hosts[1].host, "/real/repo");
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  it.each([
    ["zh-CN", "无法读取「Server alpha」上的目录", "重试"],
    ["en", "Could not list folders on Server alpha", "Retry"],
  ] as const)("explains a remote failure on the selected host and retries home (%s)", async (language, text, retry) => {
    const onListRemoteDirectory = vi.fn()
      .mockRejectedValueOnce(new Error("Error invoking remote method 'remote-directory:list': RemoteCommandError: The remote SSH command failed\n    at invoke (internal.js:1:2)"))
      .mockResolvedValueOnce(listing("/home/alpha"));
    renderModal({ language, initialTab: "remote", remoteHosts: hosts, onListRemoteDirectory });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(text);
    expect(alert).toHaveTextContent("SSH");
    expect(alert).not.toHaveTextContent(/Error invoking|remote-directory:list|RemoteCommandError|internal\.js/);
    fireEvent.click(button(retry));
    await screen.findByDisplayValue("/home/alpha");
    expect(onListRemoteDirectory.mock.calls).toEqual([["alpha"], ["alpha"]]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("handles Up, typed paths, overlapping reads and recovery after a failed lookup", async () => {
    const slow = deferred<RemoteDirectoryListing>();
    const onListRemoteDirectory = vi.fn()
      .mockResolvedValueOnce(listing("/src"))
      .mockResolvedValueOnce(listing("/"))
      .mockReturnValueOnce(slow.promise)
      .mockResolvedValueOnce(listing("/latest", "current"))
      .mockRejectedValueOnce(new Error("Not found"))
      .mockResolvedValueOnce(listing("/recovered"));
    const { props } = renderModal({ language: "en", initialTab: "remote", remoteHosts: hosts, onListRemoteDirectory });
    const input = await screen.findByDisplayValue("/src");
    expect(input).toHaveAccessibleName("Absolute path on the host");
    fireEvent.click(button("Up"));
    expect(onListRemoteDirectory).toHaveBeenLastCalledWith("alpha", "/");
    await screen.findByDisplayValue("/");
    expect(button("Up")).toBeDisabled();
    const go = (path: string) => {
      fireEvent.change(input, { target: { value: path } });
      fireEvent.click(button("Go"));
    };
    go("relative");
    expect(onListRemoteDirectory).toHaveBeenCalledTimes(2);
    go("/slow");
    expect(button("Choose this folder")).toBeDisabled();
    go(" /latest ");
    expect(onListRemoteDirectory).toHaveBeenLastCalledWith("alpha", "/latest");
    await screen.findByText("current");
    await act(async () => slow.reject(new Error("Old error")));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(input).toHaveValue("/latest");
    go("/missing");
    expect(await screen.findByRole("alert")).toHaveTextContent("Not found");
    expect(button("Choose this folder")).toBeDisabled();
    go("/recovered");
    await screen.findByText("No subfolders");
    fireEvent.click(button("Choose this folder"));
    expect(props.onSelectRemoteFolder).toHaveBeenCalledExactlyOnceWith(hosts[0].host, "/recovered");
  });

  it("keeps an unsubmitted path when the host's home directory finishes loading", async () => {
    const home = deferred<RemoteDirectoryListing>();
    const onListRemoteDirectory = vi.fn().mockReturnValueOnce(home.promise).mockResolvedValueOnce(listing("/src"));
    renderModal({ initialTab: "remote", remoteHosts: hosts, onListRemoteDirectory });
    const input = screen.getByRole("textbox", { name: "主机上的绝对路径" });
    fireEvent.change(input, { target: { value: "/src" } });
    await act(async () => home.resolve(listing("/home/dev", "other")));
    expect(input).toHaveValue("/src");
    expect(button("选这个目录")).toBeDisabled();
    fireEvent.click(button("前往"));
    await screen.findByText("没有子目录");
    expect(onListRemoteDirectory).toHaveBeenLastCalledWith("alpha", "/src");
    expect(button("选这个目录")).toBeEnabled();
  });

  it("keeps the chosen host on tab changes, then reapplies defaults on reopening", async () => {
    const onAddHost = vi.fn();
    const { props, rerender } = renderModal({ initialTab: "remote", initialHostId: "beta", remoteHosts: hosts, onAddHost });
    await screen.findByDisplayValue("/home/dev");
    expect(props.onListRemoteDirectory).toHaveBeenCalledExactlyOnceWith("beta");
    fireEvent.click(button("Server alpha"));
    await screen.findByDisplayValue("/home/dev");
    fireEvent.click(tab("此计算机"));
    fireEvent.click(tab("远程"));
    await screen.findByDisplayValue("/home/dev");
    expect(props.onListRemoteDirectory).toHaveBeenCalledTimes(3);
    expect(props.onListRemoteDirectory).toHaveBeenLastCalledWith("alpha");
    fireEvent.click(tab("此计算机"));
    rerender(<CreateProjectModal {...props} open={false} />);
    rerender(<CreateProjectModal {...props} />);
    await screen.findByDisplayValue("/home/dev");
    expect(tab("远程")).toHaveAttribute("aria-selected", "true");
    expect(props.onListRemoteDirectory).toHaveBeenLastCalledWith("beta");
    fireEvent.click(button("添加新主机…"));
    expect(onAddHost).toHaveBeenCalledOnce();
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  it("uses the custom skip handler when supplied", () => {
    const onSkip = vi.fn();
    const { props } = renderModal({ onSkip });
    fireEvent.click(button("跳过"));
    expect(onSkip).toHaveBeenCalledOnce();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it("closes on default skip, close and direct backdrop presses only", () => {
    const { props } = renderModal();
    const dialog = screen.getByRole("dialog");
    fireEvent.mouseDown(dialog);
    expect(props.onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(dialog.parentElement!);
    expect(props.onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(button("关闭"));
    expect(props.onClose).toHaveBeenCalledTimes(2);
    fireEvent.click(button("跳过"));
    expect(props.onClose).toHaveBeenCalledTimes(3);
  });

  it("captures Escape before the underlying page and releases it when closed", () => {
    const pageKeyDown = vi.fn();
    window.addEventListener("keydown", pageKeyDown);
    try {
      const { props, rerender } = renderModal();
      fireEvent.keyDown(tab("此计算机"), { key: "Enter" });
      expect(pageKeyDown).toHaveBeenCalledOnce();
      expect(props.onClose).not.toHaveBeenCalled();
      pageKeyDown.mockClear();
      expect(fireEvent.keyDown(tab("此计算机"), { key: "Escape" })).toBe(false);
      expect(props.onClose).toHaveBeenCalledOnce();
      expect(pageKeyDown).not.toHaveBeenCalled();
      rerender(<CreateProjectModal {...props} open={false} />);
      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(pageKeyDown).toHaveBeenCalledOnce();
      expect(props.onClose).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener("keydown", pageKeyDown);
    }
  });
});
