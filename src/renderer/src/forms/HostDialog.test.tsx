// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostDialog } from "./HostDialog";

afterEach(cleanup);

function fillRequiredFields(): void {
  fireEvent.change(screen.getByLabelText("名称"), { target: { value: "local" } });
  fireEvent.change(screen.getByLabelText("地址"), { target: { value: "127.0.0.1" } });
  fireEvent.change(screen.getByLabelText("用户"), { target: { value: "developer" } });
}

describe("HostDialog", () => {
  it("offers the background process as session keeper on every host, defaulting to it only on this Mac", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(<HostDialog open localUser="developer" language="zh-CN" onCancel={() => undefined} onSubmit={onSubmit} />);
    fillRequiredFields();
    const keeper = screen.getByLabelText(/^会话保留方式/u) as HTMLSelectElement;
    expect(keeper).toHaveValue("daemon");
    fireEvent.click(screen.getByRole("button", { name: "保存并测试" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ sessionKeeper: "daemon" })));

    fireEvent.change(screen.getByLabelText("地址"), { target: { value: "10.0.0.5" } });
    expect(keeper).toHaveValue("tmux");
    expect(screen.getByRole("option", { name: "后台进程" })).toBeEnabled();
    expect(screen.getByText(/首次连接时 ELO 经 SSH 把后台进程装到 ~\/\.moshi\/daemon/u)).toBeInTheDocument();
    onSubmit.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "保存并测试" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ sessionKeeper: "tmux" })));
    fireEvent.change(keeper, { target: { value: "daemon" } });
    onSubmit.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "保存并测试" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ sessionKeeper: "daemon" })));

    fireEvent.change(screen.getByLabelText("地址"), { target: { value: "localhost" } });
    fireEvent.change(keeper, { target: { value: "tmux" } });
    expect(keeper).toHaveValue("tmux");
  });

  it("keeps tmux for this Mac's record from before the setting existed, and saves it explicitly", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const mac = { id: "mac", displayName: "本机", address: "127.0.0.1", sshPort: 22, username: "developer", authKind: "ssh-agent" as const,
      preferredTransport: "mosh" as const, createdAt: "2026-09-08T00:00:00.000Z", updatedAt: "2026-09-08T00:00:00.000Z" };
    render(<HostDialog open host={mac} localUser="developer" language="zh-CN" onCancel={() => undefined} onSubmit={onSubmit} />);
    expect(screen.getByLabelText(/^会话保留方式/u)).toHaveValue("tmux");
    fireEvent.click(screen.getByRole("button", { name: /保存/u }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ sessionKeeper: "tmux" })));
  });

  it("treats a loopback port forward or another account as a remote host", () => {
    render(<HostDialog open localUser="developer" language="zh-CN" onCancel={() => undefined} onSubmit={() => Promise.resolve()} />);
    fillRequiredFields();
    const keeper = screen.getByLabelText(/^会话保留方式/u) as HTMLSelectElement;
    fireEvent.change(screen.getByLabelText("SSH 端口"), { target: { value: "2222" } });
    expect(keeper).toHaveValue("tmux");
    expect(screen.getByText(/保留在这台主机上/u)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("SSH 端口"), { target: { value: "22" } });
    fireEvent.change(screen.getByLabelText("用户"), { target: { value: "root" } });
    expect(keeper).toHaveValue("tmux");
    expect(screen.getByText(/保留在这台主机上/u)).toBeInTheDocument();
  });

  it("closes on Escape but not while an IME composition is active", () => {
    const onCancel = vi.fn();
    render(<HostDialog open language="zh-CN" onCancel={onCancel} onSubmit={() => Promise.resolve()} />);

    fireEvent.keyDown(screen.getByLabelText("名称"), { key: "Escape", isComposing: true });
    expect(onCancel).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByLabelText("名称"), { key: "Escape" });
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("keeps typed input when the backdrop is clicked, like a macOS sheet", () => {
    const onCancel = vi.fn();
    render(<HostDialog open language="zh-CN" onCancel={onCancel} onSubmit={() => Promise.resolve()} />);
    fillRequiredFields();

    const dialog = screen.getByRole("dialog", { name: "添加开发主机" });
    fireEvent.mouseDown(dialog.parentElement!);

    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.getByLabelText("地址")).toHaveValue("127.0.0.1");
  });

  it("asks before a new host overwrites an existing host with the same SSH target", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(
      <HostDialog
        open
        existingHosts={[{
          id: "host-1",
          displayName: "老开发机",
          address: "127.0.0.1",
          sshPort: 22,
          username: "developer",
          authKind: "ssh-agent",
          preferredTransport: "mosh",
          createdAt: "2026-09-08T00:00:00.000Z",
          updatedAt: "2026-09-08T00:00:00.000Z",
        }]}
        language="zh-CN"
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );
    fillRequiredFields();
    fireEvent.change(screen.getByLabelText("地址"), { target: { value: " 127.0.0.1 " } });

    fireEvent.click(screen.getByRole("button", { name: "保存并测试" }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("老开发机");

    // Changing the target withdraws the warning; restoring it warns again.
    fireEvent.change(screen.getByLabelText("用户"), { target: { value: "other" } });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("用户"), { target: { value: "developer" } });
    fireEvent.click(screen.getByRole("button", { name: "保存并测试" }));
    expect(onSubmit).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "覆盖现有主机" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
  });

  it("is exposed as a labelled modal dialog with the name field focused", () => {
    render(<HostDialog open language="zh-CN" onCancel={() => undefined} onSubmit={() => Promise.resolve()} />);
    expect(screen.getByRole("dialog", { name: "添加开发主机" })).toBeInTheDocument();
    expect(screen.getByLabelText("名称")).toHaveFocus();
  });

  it("explains system SSH key authentication in both languages", () => {
    const { rerender } = render(
      <HostDialog
        open
        language="zh-CN"
        onCancel={() => undefined}
        onSubmit={() => Promise.resolve()}
      />,
    );

    expect(screen.getByRole("option", { name: "使用系统 SSH 密钥（SSH Agent）" })).toBeInTheDocument();
    expect(screen.getByText(/系统终端中已经可以免密码 SSH 登录/)).toBeInTheDocument();

    rerender(
      <HostDialog
        open
        language="en"
        onCancel={() => undefined}
        onSubmit={() => Promise.resolve()}
      />,
    );
    expect(screen.getByRole("option", { name: "Use system SSH keys (SSH Agent)" })).toBeInTheDocument();
    expect(screen.getByText(/already SSH into without a password/)).toBeInTheDocument();
  });

  it("keeps Cancel available while the connection test is pending", () => {
    const onCancel = vi.fn();
    render(
      <HostDialog
        open
        language="zh-CN"
        onCancel={onCancel}
        onSubmit={() => new Promise(() => undefined)}
      />,
    );
    fillRequiredFields();
    fireEvent.click(screen.getByRole("button", { name: "保存并测试" }));

    const cancel = screen.getByRole("button", { name: "取消" });
    expect(cancel).toBeEnabled();
    fireEvent.click(cancel);
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("shows a clear localized timeout error", async () => {
    render(
      <HostDialog
        open
        language="zh-CN"
        onCancel={() => undefined}
        onSubmit={() => Promise.reject(new Error("Host connection timed out after 15 seconds"))}
      />,
    );
    fillRequiredFields();
    fireEvent.click(screen.getByRole("button", { name: "保存并测试" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "连接超时，请检查主机地址、SSH 端口和网络状态",
      );
    });
    expect(screen.getByRole("button", { name: "保存并测试" })).toBeEnabled();
  });

  it("prefills an existing host and submits edited values without requiring its saved password", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(
      <HostDialog
        open
        host={{
          id: "host-1",
          displayName: "host-c",
          address: "192.0.2.30",
          sshPort: 2222,
          username: "root",
          authKind: "password",
          authRef: "saved-password",
          preferredTransport: "ssh",
          createdAt: "2026-09-08T00:00:00.000Z",
          updatedAt: "2026-09-08T00:00:00.000Z",
        }}
        language="zh-CN"
        onCancel={() => undefined}
        onSubmit={onSubmit}
      />,
    );

    expect(screen.getByRole("heading", { name: "修改开发主机" })).toBeInTheDocument();
    expect(screen.getByLabelText("名称")).toHaveValue("host-c");
    expect(screen.getByLabelText("地址")).toHaveValue("192.0.2.30");
    expect(screen.getByLabelText("密码（保存到 macOS Keychain）")).not.toBeRequired();
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "host-c 开发机" } });
    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        displayName: "host-c 开发机",
        address: "192.0.2.30",
        sshPort: 2222,
        username: "root",
        authKind: "password",
        password: "",
        preferredTransport: "ssh",
      }),
    ));
  });
});
