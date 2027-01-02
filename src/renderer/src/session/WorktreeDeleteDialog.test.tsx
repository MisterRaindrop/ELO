// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { worktreeCleanupChannels, type WorktreeCleanupCandidate } from "../../../shared/worktree-cleanup";
import { WorktreeDeleteDialog } from "./WorktreeDeleteDialog";

afterEach(cleanup);

const clean: WorktreeCleanupCandidate = {
  id: "c1", token: "t1", hostId: "h", hostName: "dev", repo: "/srv/app", repoName: "app", path: "/w/app-x", realPath: "/w/app-x", name: "app-x",
  branch: "moshi/x", head: "abcdef1", missing: false,
  git: { checked: true, clean: true, changes: 0, changeSamples: [], ahead: 0, behind: 0, unpushed: 0, landedIn: "main", ignoredFiles: { count: 0, samples: [], complete: true }, submodules: false, nested: [] },
  branchFate: "delete",
  running: { sessions: [], tmux: [], stoppedChats: 0 },
  flags: [],
  fingerprint: "f",
};
const target = { hostId: "h", repo: "/srv/app", path: "/w/app-x", label: "moshi/x" };

describe("WorktreeDeleteDialog", () => {
  it("says nothing would be lost for a merged, clean worktree, deletes it with its branch and closes", async () => {
    const invoke = vi.fn(async (channel: string) => channel === worktreeCleanupChannels.inspect ? clean : { id: "c1", ok: true, endedSessions: [], branch: { name: "moshi/x", outcome: "deleted" } });
    const onClose = vi.fn();
    const onDeleted = vi.fn();
    render(<WorktreeDeleteDialog language="zh-CN" target={target} invoke={invoke as never} onClose={onClose} onDeleted={onDeleted} />);
    expect(await screen.findByText("没有会丢失的内容：没有未提交的改动，提交都已在远程或主分支上。")).toBeInTheDocument();
    expect(screen.getByText("分支 moshi/x 会一起删除（已合入 main）")).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "删除 worktree" })); });
    expect(invoke).toHaveBeenLastCalledWith(worktreeCleanupChannels.remove, expect.objectContaining({ id: "c1", token: "t1", endSessions: false, deleteBranch: true }));
    expect(onDeleted).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
    expect(onClose).toHaveBeenCalled();
  });

  it("shows why a check or a delete failed, and checks again when the worktree changed meanwhile", async () => {
    let inspections = 0;
    const invoke = vi.fn(async (channel: string) => {
      if (channel === worktreeCleanupChannels.inspect) {
        inspections += 1;
        if (inspections === 1) throw new Error("Error invoking remote method 'worktree-cleanup:inspect': Error: 主机上没有 python3，无法检查 worktree");
        return { ...clean, token: `t${inspections}` };
      }
      return { id: "c1", ok: false, stale: true, endedSessions: [], error: "确认之后这个 worktree 有了变化，请刷新后再看" };
    });
    render(<WorktreeDeleteDialog language="zh-CN" target={target} invoke={invoke as never} onClose={vi.fn()} onDeleted={vi.fn()} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("没能检查这个 worktree：主机上没有 python3，无法检查 worktree");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "重新检查" })); });
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: "删除 worktree" })); });
    expect(await screen.findByRole("alert")).toHaveTextContent("确认之后这个 worktree 有了变化");
    // A changed worktree is not deleted from the old look: only 重新检查 goes on.
    expect(screen.queryByRole("button", { name: "删除 worktree" })).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "重新检查" })); });
    expect(await screen.findByRole("button", { name: "删除 worktree" })).toBeInTheDocument();
    expect(inspections).toBe(3);
  });

  it("asks once under StrictMode, and deletes with the look it shows even when looks finish out of order", async () => {
    let looks = 0;
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === worktreeCleanupChannels.remove) return { id: "c1", ok: (payload as { token: string }).token === "t1", endedSessions: [] };
      looks += 1;
      const look = looks;
      // The later look comes back first.
      await new Promise((resolve) => setTimeout(resolve, look === 1 ? 40 : 0));
      return { ...clean, token: `t${look}` };
    });
    const onDeleted = vi.fn();
    render(<StrictMode><WorktreeDeleteDialog language="zh-CN" target={target} invoke={invoke as never} onClose={vi.fn()} onDeleted={onDeleted} /></StrictMode>);
    await screen.findByText("没有会丢失的内容：没有未提交的改动，提交都已在远程或主分支上。");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
    expect(invoke.mock.calls.filter(([channel]) => channel === worktreeCleanupChannels.inspect)).toHaveLength(1);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "删除 worktree" })); });
    expect(invoke).toHaveBeenLastCalledWith(worktreeCleanupChannels.remove, expect.objectContaining({ token: "t1" }));
    expect(onDeleted).toHaveBeenCalled();
  });

  it("closes on Esc unless a delete is running, and focuses Cancel rather than the danger button", async () => {
    const onClose = vi.fn();
    render(<WorktreeDeleteDialog language="en" target={target} invoke={vi.fn(async () => clean) as never} onClose={onClose} onDeleted={vi.fn()} />);
    await screen.findByText("Nothing would be lost: no uncommitted changes, and every commit is on a remote or the base branch.");
    const cancelButton = screen.getByRole("button", { name: "Cancel" });
    expect(cancelButton).toHaveFocus();
    expect(screen.getByRole("button", { name: "Delete worktree" })).not.toHaveFocus();
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });
});

it("persists the clean-worktree opt-out only when confirming removal", async () => {
  const onDisableConfirm = vi.fn();
  const invoke = vi.fn(async (channel: string) => channel === worktreeCleanupChannels.inspect ? clean : { id: "c1", ok: true, endedSessions: [] });
  render(<WorktreeDeleteDialog language="en" target={target} invoke={invoke as never} onClose={vi.fn()} onDeleted={vi.fn()} onDisableConfirm={onDisableConfirm} />);
  const checkbox = await screen.findByRole("checkbox", { name: "Don't ask again for clean worktrees" });
  expect(checkbox).not.toBeChecked();
  fireEvent.click(checkbox);
  expect(onDisableConfirm).not.toHaveBeenCalled();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Delete worktree" })));
  expect(onDisableConfirm).toHaveBeenCalledOnce();
});

it("shows kept-branch results from silent deletion without inspecting the deleted path", () => {
  const invoke = vi.fn();
  render(<WorktreeDeleteDialog language="en" target={target} invoke={invoke as never} onClose={vi.fn()} onDeleted={vi.fn()} initialResult={{ id: "c1", ok: true, endedSessions: [], branch: { name: "moshi/x", outcome: "kept" } }} />);
  expect(screen.getByText(/Branch moshi\/x was kept/)).toBeInTheDocument();
  expect(invoke).not.toHaveBeenCalled();
  expect(screen.queryByRole("checkbox")).toBeNull();
});

it("closes and saves the opt-out on acceptance without declaring the worktree gone", async () => {
  const onClose = vi.fn();
  const onDisableConfirm = vi.fn();
  const onDeleted = vi.fn();
  const invoke = vi.fn(async (channel: string) => channel === worktreeCleanupChannels.inspect ? clean : { id: clean.id, accepted: true, operationId: "op" });
  render(<WorktreeDeleteDialog language="en" target={target} invoke={invoke as never} onClose={onClose} onDeleted={onDeleted} onDisableConfirm={onDisableConfirm} />);
  fireEvent.click(await screen.findByRole("checkbox"));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Delete worktree" })));
  expect(onClose).toHaveBeenCalledOnce();
  expect(onDisableConfirm).toHaveBeenCalledOnce();
  expect(onDeleted).not.toHaveBeenCalled();
});
