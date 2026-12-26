// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { worktreeCleanupChannels } from "../../../shared/worktree-cleanup";
import { SettingsWindow } from "../forms/SettingsWindow";
import { defaultDisplaySettings } from "../display-settings";
import { allowsAppShortcut } from "../focus-scope";
import { WorktreeCleanupDialog } from "./WorktreeCleanupDialog";
import { WorktreeCleanupSettingsPage } from "./WorktreeCleanupSettingsPage";
import { candidate, hostScan } from "./worktree-cleanup-fixtures";

afterEach(() => cleanup());

const entry = { hostId: "h1", hostName: "Dev box", path: "/srv/wt/old", fingerprint: "fp", ignoredAt: 1 };

describe("WorktreeCleanupSettingsPage", () => {
  it("lists the ignored suggestions, stops ignoring one, and opens the cleanup dialog", async () => {
    const invoke = vi.fn(async (channel: string): Promise<any> => {
      if (channel === worktreeCleanupChannels.ignored) return [entry];
      if (channel === worktreeCleanupChannels.restore) return [];
      if (channel === worktreeCleanupChannels.hosts) return [];
      throw new Error(channel);
    });
    render(<WorktreeCleanupSettingsPage language="zh-CN" invoke={invoke} />);
    expect(await screen.findByText("/srv/wt/old")).toBeInTheDocument();
    expect(screen.getByText("Dev box")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "取消忽略" }));
    expect(await screen.findByText("没有忽略的 worktree。")).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith(worktreeCleanupChannels.restore, { hostId: "h1", path: "/srv/wt/old" });
    fireEvent.click(screen.getByRole("button", { name: "打开 Worktree 清理…" }));
    expect(await screen.findByRole("dialog", { name: "Worktree 清理" })).toBeInTheDocument();
    expect(await screen.findByText("没有找到 worktree。")).toBeInTheDocument();
  });

  it("opens the app's own dialog when it has one, suspends inline scanning, and refreshes both lists once it closes", async () => {
    let close!: () => void;
    const onOpen = vi.fn(() => new Promise<void>((resolve) => { close = resolve; }));
    const invoke = vi.fn(async (_channel: string): Promise<any> => []);
    render(<WorktreeCleanupSettingsPage language="zh-CN" invoke={invoke} onOpen={onOpen} />);
    await screen.findByText("没有忽略的 worktree。");
    fireEvent.click(screen.getByRole("button", { name: "打开 Worktree 清理…" }));
    expect(onOpen).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog", { name: "Worktree 清理" })).toBeNull();
    // Inline panel unmounts while app-owned modal is open so scans cannot compete.
    expect(screen.queryByRole("button", { name: "刷新" })).toBeNull();
    const callsBeforeClose = invoke.mock.calls.length;
    close();
    await vi.waitFor(() => {
      const after = invoke.mock.calls.slice(callsBeforeClose).map(([channel]) => channel);
      expect(after).toContain(worktreeCleanupChannels.ignored);
      expect(after).toContain(worktreeCleanupChannels.hosts);
    });
  });

  it("keeps Tab and Escape in the sibling modal and refocuses the remounted settings button", async () => {
    let close!: () => void;
    const onOpen = vi.fn(() => new Promise<void>((resolve) => { close = resolve; }));
    const onClose = vi.fn();
    const invoke = async <T,>(): Promise<T> => [] as T;
    render(<SettingsWindow language="zh-CN" value={defaultDisplaySettings} onChange={vi.fn()} onLanguageChange={vi.fn()}
      onClose={onClose} invoke={invoke} initialPage="worktrees" onOpenWorktreeCleanup={onOpen} />);
    const opener = await screen.findByRole("button", { name: "打开 Worktree 清理…" });
    opener.focus();
    fireEvent.click(opener);
    expect(opener).not.toBeInTheDocument();
    const dismiss = vi.fn();
    const modal = render(<WorktreeCleanupDialog language="zh-CN" invoke={invoke} onClose={dismiss} />);
    const dialog = await screen.findByRole("dialog", { name: "Worktree 清理" });
    await within(dialog).findByText("没有找到 worktree。");
    expect(dialog).toHaveFocus();
    expect(allowsAppShortcut("togglePalette")).toBe(false);
    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    const last = document.activeElement!;
    expect(dialog.contains(last)).toBe(true);
    expect(last).not.toBe(dialog);
    fireEvent.keyDown(last, { key: "Tab" });
    expect(within(dialog).getByRole("button", { name: "刷新" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(dismiss).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
    modal.unmount();
    close();
    expect(await screen.findByRole("button", { name: "打开 Worktree 清理…" })).toHaveFocus();
    expect(allowsAppShortcut("togglePalette")).toBe(true);
  });

  it("toggles global worktree-driven launch mode", async () => {
    const invoke = vi.fn(async (_channel: string): Promise<any> => []);
    const onWorktreeDrivenModeChange = vi.fn();
    const { rerender } = render(
      <WorktreeCleanupSettingsPage
        language="zh-CN"
        invoke={invoke}
        worktreeDrivenMode={false}
        onWorktreeDrivenModeChange={onWorktreeDrivenModeChange}
      />,
    );
    await screen.findByText("没有忽略的 worktree。");
    const toggle = screen.getByRole("switch", { name: "默认通过 Worktree 启动新会话" });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    expect(onWorktreeDrivenModeChange).toHaveBeenCalledWith(true);

    rerender(
      <WorktreeCleanupSettingsPage
        language="zh-CN"
        invoke={invoke}
        worktreeDrivenMode={true}
        onWorktreeDrivenModeChange={onWorktreeDrivenModeChange}
      />,
    );
    expect(screen.getByRole("switch", { name: "默认通过 Worktree 启动新会话" })).toBeChecked();
    fireEvent.click(screen.getByRole("switch", { name: "默认通过 Worktree 启动新会话" }));
    expect(onWorktreeDrivenModeChange).toHaveBeenLastCalledWith(false);
  });

  it("is a page of 设置 under 工作流程, and its dialog's Escape does not leave 设置", async () => {
    const invoke = vi.fn(async (channel: string): Promise<any> => channel === worktreeCleanupChannels.ignored || channel === worktreeCleanupChannels.hosts ? [] : undefined);
    const onClose = vi.fn();
    render(<SettingsWindow language="zh-CN" value={defaultDisplaySettings} onChange={vi.fn()} onLanguageChange={vi.fn()} onClose={onClose} invoke={invoke as never} initialPage="worktrees" />);
    expect(screen.getByRole("heading", { level: 1, name: "Worktree 清理" })).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "打开 Worktree 清理…" }));
    const dialog = await screen.findByRole("dialog", { name: "Worktree 清理" });
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Worktree 清理" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(within(screen.getByRole("navigation", { name: "设置页面" })).getByRole("button", { name: "Worktree 清理" })).toHaveAttribute("aria-current", "page");
  });

  it("renders the live worktree list directly inline inside the settings page", async () => {
    const invoke = vi.fn(async (channel: string): Promise<any> => {
      if (channel === worktreeCleanupChannels.ignored) return [];
      if (channel === worktreeCleanupChannels.hosts) return [{ hostId: "h1", name: "Dev box", local: true, state: "online" }];
      if (channel === worktreeCleanupChannels.scan) return hostScan([candidate("app-feature")]);
      return [];
    });
    render(<WorktreeCleanupSettingsPage language="zh-CN" invoke={invoke} />);
    expect(await screen.findByText("app-feature")).toBeInTheDocument();
    expect(screen.getByText("moshi/app-feature")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "删除所选" })).toBeInTheDocument();
  });

  it("syncs restored ignored entries back to the inline list immediately", async () => {
    const ignoredCandidate = candidate("old", { path: "/srv/wt/old", realPath: "/srv/wt/old", flags: ["dismissed"] });
    const invoke = vi.fn(async (channel: string): Promise<any> => {
      if (channel === worktreeCleanupChannels.ignored) return [entry];
      if (channel === worktreeCleanupChannels.restore) return [];
      if (channel === worktreeCleanupChannels.hosts) return [{ hostId: "h1", name: "Dev box", local: true, state: "online" }];
      if (channel === worktreeCleanupChannels.scan) return hostScan([ignoredCandidate]);
      return [];
    });
    render(<WorktreeCleanupSettingsPage language="zh-CN" invoke={invoke} />);
    expect(await screen.findByRole("button", { name: "取消忽略 old" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "取消忽略" }));
    expect(await screen.findByText("没有忽略的 worktree。")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "忽略 old" })).toBeInTheDocument();
  });

  it("handles inline Escape on confirm and blocks leaving Settings during inline deletion", async () => {
    let finishRemove!: (result: unknown) => void;
    const invoke = vi.fn(async (channel: string): Promise<any> => {
      if (channel === worktreeCleanupChannels.ignored) return [];
      if (channel === worktreeCleanupChannels.hosts) return [{ hostId: "h1", name: "Dev box", local: true, state: "online" }];
      if (channel === worktreeCleanupChannels.scan) return hostScan([candidate("clean")]);
      if (channel === worktreeCleanupChannels.remove) return new Promise((resolve) => { finishRemove = resolve; });
      return undefined;
    });
    const onClose = vi.fn();
    const { rerender } = render(<SettingsWindow language="zh-CN" value={defaultDisplaySettings} onChange={vi.fn()} onLanguageChange={vi.fn()} onClose={onClose} invoke={invoke as never} initialPage="worktrees" />);
    const removeRowBtn = await screen.findByRole("button", { name: "删除 clean" });
    fireEvent.click(removeRowBtn);
    expect(screen.getByText("删除 1 个 worktree")).toBeInTheDocument();
    expect(allowsAppShortcut("togglePalette")).toBe(false);

    // Escape on confirm step returns to list and does NOT close Settings.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByText("删除 1 个 worktree")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(allowsAppShortcut("togglePalette")).toBe(true);

    // Start deletion and verify Escape, back button, and external initialPage changes are blocked while deleting.
    fireEvent.click(screen.getByRole("button", { name: "删除 clean" }));
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(screen.getByText("正在删除 1 个 worktree")).toBeInTheDocument();
    expect(allowsAppShortcut("togglePalette")).toBe(false);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /返回应用/ })).toBeDisabled();
    rerender(<SettingsWindow language="zh-CN" value={defaultDisplaySettings} onChange={vi.fn()} onLanguageChange={vi.fn()} onClose={onClose} invoke={invoke as never} initialPage="appearance" />);
    expect(screen.getByText("正在删除 1 个 worktree")).toBeInTheDocument();

    finishRemove({ id: "id-clean", ok: true, endedSessions: [] });
    expect(await screen.findByText(/已删除 1 个 worktree/)).toBeInTheDocument();
    await vi.waitFor(() => expect(screen.getByRole("button", { name: /返回应用/ })).not.toBeDisabled());
  });
});
