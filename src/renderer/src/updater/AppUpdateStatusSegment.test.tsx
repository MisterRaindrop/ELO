// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UpdateState } from "../../../shared/updater-contracts";
import { AppUpdateStatusSegment } from "./AppUpdateStatusSegment";

const state: UpdateState = {
  phase: "idle", currentVersion: "0.11.1", channel: "latest", autoDownload: true,
  updateDelayDays: 0, installOnQuitPending: false, manualCheck: false, hasPrivateToken: false,
  releasesUrl: "https://example.com/releases",
};

afterEach(cleanup);

describe("AppUpdateStatusSegment", () => {
  it.each<{ label: string; patch: Partial<UpdateState> }>([
    { label: "更新 46%", patch: { phase: "downloading", progress: { percent: 45.6, bytesPerSecond: 100, transferred: 45, total: 100 } } },
    { label: "更新就绪", patch: { phase: "downloaded" } },
    { label: "退出时更新", patch: { phase: "downloaded", installOnQuitPending: true } },
    { label: "更新已暂停", patch: { phase: "paused" } },
    { label: "更新失败", patch: { phase: "error", errorStage: "check", manualCheck: true } },
    { label: "更新失败", patch: { phase: "error", errorStage: "download" } },
  ])("opens the update dialog from $label", ({ label, patch }) => {
    const onOpenDialog = vi.fn();
    render(<AppUpdateStatusSegment language="zh-CN" state={{ ...state, ...patch }} onOpenDialog={onOpenDialog} />);
    const button = screen.getByRole("button", { name: label });
    if (patch.phase === "downloaded") expect(button).toHaveClass("app-update-status--downloaded");
    fireEvent.click(button);
    expect(onOpenDialog).toHaveBeenCalledOnce();
  });

  it.each<UpdateState | null>([
    null,
    { ...state, phase: "idle" },
    { ...state, phase: "checking", manualCheck: true },
    { ...state, phase: "up_to_date", delayedRelease: { version: "0.11.2", availableAt: "2026-12-11T12:00:00.000Z" } },
    { ...state, phase: "available" },
    { ...state, phase: "error", errorStage: "check" },
    { ...state, phase: "error", errorStage: "install", manualCheck: true },
  ])("keeps non-actionable status out of the bar", (update) => {
    render(<AppUpdateStatusSegment language="en" state={update} onOpenDialog={vi.fn()} />);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
});
