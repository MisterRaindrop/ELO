// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UpdateState } from "../../../shared/updater-contracts";
import { UpdateDialog } from "./UpdateDialog";
import { UpdateSettingsPanel } from "./UpdateSettingsPanel";

afterEach(cleanup);

function downloadedState(overrides: Partial<UpdateState> = {}): UpdateState {
  return {
    phase: "downloaded",
    currentVersion: "0.8.7",
    channel: "latest",
    autoDownload: true,
    updateDelayDays: 0,
    installOnQuitPending: false,
    manualCheck: false,
    releasesUrl: "https://github.com/MisterRaindrop/ELO/releases",
    hasPrivateToken: false,
    available: {
      version: "0.8.8",
      releaseNotes: "- 新增自动更新功能",
      releaseUrl: "https://github.com/MisterRaindrop/ELO/releases/tag/v0.8.8",
    },
    ...overrides,
  };
}

describe("UpdateDialog", () => {
  it.each([
    { language: "zh-CN" as const, phase: "downloading" as const, title: "正在后台下载更新…", action: "暂停", dismiss: "后台继续", stop: "停止" },
    { language: "en" as const, phase: "downloading" as const, title: "Downloading update…", action: "Pause", dismiss: "Continue in background", stop: "Stop" },
    { language: "zh-CN" as const, phase: "paused" as const, title: "更新下载已暂停", action: "继续下载", dismiss: "稍后", stop: "停止" },
    { language: "en" as const, phase: "paused" as const, title: "Update download paused", action: "Resume download", dismiss: "Later", stop: "Stop" },
  ])("renders $language $phase progress and download controls", ({ language, phase, title, action, dismiss, stop }) => {
    const onPause = vi.fn();
    const onResume = vi.fn();
    const onCancel = vi.fn();
    const onDismiss = vi.fn();
    render(<UpdateDialog
      open language={language}
      state={downloadedState({ phase, progress: { percent: 45, bytesPerSecond: 1024 * 1024, transferred: 45 * 1024 * 1024, total: 100 * 1024 * 1024 } })}
      confirmInfo={null} installError={null}
      onPause={onPause} onResume={onResume} onCancel={onCancel} onDismiss={onDismiss}
      onCheck={vi.fn()} onDownload={vi.fn()} onInstall={vi.fn()} onOpenReleases={vi.fn()}
    />);
    expect(screen.getByRole("heading", { name: title })).toBeInTheDocument();
    const bar = screen.getByRole("progressbar");
    expect(bar).toHaveAttribute("aria-valuenow", "45");
    expect(screen.getByText("- 新增自动更新功能")).toBeInTheDocument();
    if (phase === "paused") {
      expect(bar).toHaveClass("update-progress--paused");
      expect(screen.queryByText(/MB\/s/u)).not.toBeInTheDocument();
      expect(screen.getByText(language === "zh-CN" ? /从头下载/u : /from the beginning/u)).toBeInTheDocument();
    } else {
      expect(bar).not.toHaveClass("update-progress--paused");
      expect(screen.getByText(/MB\/s/u)).toBeInTheDocument();
    }
    fireEvent.click(screen.getByRole("button", { name: action }));
    expect(phase === "paused" ? onResume : onPause).toHaveBeenCalledTimes(1);
    expect(phase === "paused" ? onPause : onResume).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: stop }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: dismiss }));
    fireEvent.click(screen.getByRole("button", { name: language === "zh-CN" ? "关闭" : "Close" }));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onDismiss).toHaveBeenCalledTimes(3);
    expect(onResume).toHaveBeenCalledTimes(phase === "paused" ? 1 : 0);
  });

  it("replaces pause with resume and clears the progress UI after stopping", () => {
    const props = {
      open: true, language: "zh-CN" as const, confirmInfo: null, installError: null,
      onDismiss: vi.fn(), onCheck: vi.fn(), onDownload: vi.fn(), onPause: vi.fn(), onResume: vi.fn(), onCancel: vi.fn(), onInstall: vi.fn(), onOpenReleases: vi.fn(),
    };
    const state = downloadedState({ phase: "downloading", progress: { percent: 45, transferred: 45, total: 100, bytesPerSecond: 12 } });
    const { rerender } = render(<UpdateDialog {...props} state={state} />);
    fireEvent.click(screen.getByRole("button", { name: "暂停" }));
    rerender(<UpdateDialog {...props} state={{ ...state, phase: "paused" }} />);
    expect(screen.queryByRole("button", { name: "暂停" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "继续下载" }));
    expect(props.onResume).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    rerender(<UpdateDialog {...props} state={{ ...state, phase: "available", progress: undefined }} />);
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "停止" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "立即下载" }));
    expect(props.onDownload).toHaveBeenCalledTimes(1);
  });
  it("renders downloaded release notes and triggers one-click restart or later", () => {
    const onInstall = vi.fn();
    const onDismiss = vi.fn();
    render(
      <UpdateDialog
        open
        language="zh-CN"
        state={downloadedState()}
        confirmInfo={null}
        installError={null}
        onDismiss={onDismiss}
        onCheck={vi.fn()}
        onDownload={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onCancel={vi.fn()}
        onInstall={onInstall}
        onOpenReleases={vi.fn()}
      />,
    );

    expect(screen.getByText("新版本已准备就绪")).toBeInTheDocument();
    expect(screen.getByText("v0.8.8")).toBeInTheDocument();
    expect(screen.getByText("- 新增自动更新功能")).toBeInTheDocument();
    expect(screen.queryByText(/Beta|Stable/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "立即重启并升级" }));
    expect(onInstall).toHaveBeenCalledWith(false);

    fireEvent.click(screen.getByRole("button", { name: "稍后" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("moves focus away from forced restart, protects installation and restores the initiating control", () => {
    const props = {
      open: true, language: "en" as const, state: downloadedState(), confirmInfo: null, installError: null,
      onDismiss: vi.fn(), onCheck: vi.fn(), onDownload: vi.fn(), onPause: vi.fn(), onResume: vi.fn(),
      onCancel: vi.fn(), onInstall: vi.fn(), onOpenReleases: vi.fn(),
    };
    const trigger = <button type="button">Check updates</button>;
    const { rerender } = render(<>{trigger}<UpdateDialog {...props} open={false} /></>);
    const opener = screen.getByRole("button", { name: "Check updates" });
    opener.focus();
    rerender(<>{trigger}<UpdateDialog {...props} /></>);
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveFocus();
    const restart = screen.getByRole("button", { name: "Restart & update" });
    restart.focus();
    fireEvent.keyDown(restart, { key: "Tab" });
    expect(screen.getByRole("button", { name: "Close" })).toHaveFocus();
    restart.focus();
    const confirmInfo = { activeExecutions: 1, activeReasons: ["Task running"] };
    rerender(<>{trigger}<UpdateDialog {...props} confirmInfo={confirmInfo} /></>);
    const later = screen.getByRole("button", { name: "Not now" });
    expect(later).toHaveFocus();
    fireEvent.keyDown(later, { key: "Escape", isComposing: true });
    expect(props.onDismiss).not.toHaveBeenCalled();
    fireEvent.keyDown(later, { key: "Escape" });
    expect(props.onDismiss).toHaveBeenCalledOnce();
    expect(props.onInstall).not.toHaveBeenCalled();

    rerender(<>{trigger}<UpdateDialog {...props} state={downloadedState({ phase: "installing" })} /></>);
    expect(dialog).toHaveFocus();
    expect(fireEvent.keyDown(dialog, { key: "Escape" })).toBe(false);
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(dialog).toHaveFocus();
    fireEvent.mouseDown(dialog.parentElement!);
    expect(props.onDismiss).toHaveBeenCalledOnce();
    rerender(<>{trigger}<UpdateDialog {...props} open={false} /></>);
    expect(opener).toHaveFocus();
  });

  it("shows active-work confirmation before forcing restart", () => {
    const onInstall = vi.fn();
    render(
      <UpdateDialog
        open
        language="zh-CN"
        state={downloadedState()}
        confirmInfo={{ activeExecutions: 1, activeReasons: ["1 个正在推进的 Bot 任务"] }}
        installError={null}
        onDismiss={vi.fn()}
        onCheck={vi.fn()}
        onDownload={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onCancel={vi.fn()}
        onInstall={onInstall}
        onOpenReleases={vi.fn()}
      />,
    );

    expect(screen.getByText("当前有正在推进的工作")).toBeInTheDocument();
    expect(screen.getByText("1 个正在推进的 Bot 任务")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "保存进度并重启" }));
    expect(onInstall).toHaveBeenCalledWith(true);
  });
});

describe("UpdateSettingsPanel", () => {
  it.each([
    { language: "zh-CN" as const, phase: "downloading" as const, action: "暂停", stop: "停止", chip: "下载中" },
    { language: "en" as const, phase: "downloading" as const, action: "Pause", stop: "Stop", chip: "Downloading" },
    { language: "zh-CN" as const, phase: "paused" as const, action: "继续下载", stop: "停止", chip: "已暂停" },
    { language: "en" as const, phase: "paused" as const, action: "Resume download", stop: "Stop", chip: "Paused" },
  ])("renders matching $language settings controls for $phase", ({ language, phase, action, stop, chip }) => {
    const onPause = vi.fn();
    const onResume = vi.fn();
    const onCancel = vi.fn();
    render(<UpdateSettingsPanel
      language={language}
      state={downloadedState({ phase, progress: { percent: 45, transferred: 450, total: 1000, bytesPerSecond: 0 } })}
      onCheck={vi.fn()} onDownload={vi.fn()} onPause={onPause} onResume={onResume} onCancel={onCancel}
      onOpenInstallDialog={vi.fn()} onChangeAutoDownload={vi.fn()} onOpenReleases={vi.fn()}
    />);
    expect(screen.getByText(chip)).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("45%");
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "45");
    if (phase === "paused") expect(screen.getByRole("progressbar")).toHaveClass("update-progress--paused");
    fireEvent.click(screen.getByRole("button", { name: action }));
    expect(phase === "paused" ? onResume : onPause).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: stop }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: language === "zh-CN" ? "检查更新" : "Check for updates" })).not.toBeInTheDocument();
  });
  it("toggles auto-download, opens install dialog when downloaded, and omits any release channel selector", () => {
    const onChangeAutoDownload = vi.fn();
    const onOpenInstallDialog = vi.fn();
    const onOpenReleases = vi.fn();

    render(
      <UpdateSettingsPanel
        language="zh-CN"
        state={downloadedState()}
        onCheck={vi.fn()}
        onDownload={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onCancel={vi.fn()}
        onOpenInstallDialog={onOpenInstallDialog}
        onChangeAutoDownload={onChangeAutoDownload}
        onOpenReleases={onOpenReleases}
      />,
    );

    expect(screen.getByText("ELO v0.8.7")).toBeInTheDocument();
    expect(screen.queryByRole("radiogroup")).not.toBeInTheDocument();
    expect(screen.queryByText(/Beta|更新通道|Release channel/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "重启并升级" }));
    expect(onOpenInstallDialog).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("switch", { name: "后台自动下载更新" }));
    expect(onChangeAutoDownload).toHaveBeenCalledWith(false);

    fireEvent.click(screen.getByRole("button", { name: "打开 GitHub Releases" }));
    expect(onOpenReleases).toHaveBeenCalledTimes(1);
  });
});
