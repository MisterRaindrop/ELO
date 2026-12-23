// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DailyChatPromotedTarget, DailyChatPromoteExecuteResponse } from "../../../shared/daily-chat";
import { PromoteDailyChatDialog, type PromoteDailyChatDialogProps } from "./PromoteDailyChatDialog";

afterEach(cleanup);

const target: DailyChatPromotedTarget = {
  kind: "workspace-chat", targetId: "project-chat", hostId: "local", cwd: "/projects/one", label: "Project one", createdAt: "2026-12-01",
};
const preview = {
  handoffText: "Review the first attempt", truncated: true, canCopyScratchFiles: true,
  scratchFiles: [{ relativePath: "notes/log.txt", sizeBytes: 128 }, { relativePath: "out.txt", sizeBytes: 16 }],
};
const success = {
  handoffSent: true,
  target,
  chat: {
    id: "daily", title: "Daily", driver: "codex", binding: { kind: "cli", provider: "codex", accountId: "system" },
    pinned: false, createdAt: "2026-12-01", updatedAt: "2026-12-01", lastReplySeq: 0, readReplySeq: 0,
    status: "idle", unread: false, hasPendingPrompt: false,
  },
  summaryVersion: 4,
} satisfies DailyChatPromoteExecuteResponse;

function setup() {
  const props = {
    language: "zh-CN", chatId: "daily",
    hosts: [{ id: "local", label: "This Mac", isLocal: true }, { id: "ssh", label: "Remote SSH", isLocal: false }],
    projects: [{ hostId: "local", path: "/projects/one" }, { hostId: "ssh", path: "/home/me/remote" }],
    onClose: vi.fn(), onPromoted: vi.fn(),
    onPreview: vi.fn<PromoteDailyChatDialogProps["onPreview"]>().mockResolvedValue(preview),
    onExecute: vi.fn<PromoteDailyChatDialogProps["onExecute"]>().mockResolvedValue(success),
  } satisfies PromoteDailyChatDialogProps;
  const view = render(<PromoteDailyChatDialog {...props} />);
  return { ...props, ...view };
}

describe("PromoteDailyChatDialog", () => {
  it("previews the configured destination, edits the handoff and copies only the selected local files", async () => {
    const view = setup();
    const dialog = screen.getByRole("dialog", { name: "转入项目工作区" });
    expect(view.container).not.toContainElement(dialog);
    expect(dialog.parentElement?.parentElement).toBe(document.body);
    expect(screen.getByRole("button", { name: "预览交接内容" })).toBeDisabled();
    expect(document.querySelector("datalist option")).toHaveValue("/projects/one");

    fireEvent.change(screen.getByRole("combobox", { name: "项目目录" }), { target: { value: "/projects/one" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "新建 Git Worktree" }));
    fireEvent.change(screen.getByRole("combobox", { name: "目标 Agent" }), { target: { value: "claude" } });
    fireEvent.change(screen.getByRole("combobox", { name: "目标权限" }), { target: { value: "auto" } });
    fireEvent.click(screen.getByRole("button", { name: "预览交接内容" }));
    expect(view.onPreview).toHaveBeenCalledWith({
      chatId: "daily", hostId: "local", directory: "/projects/one", createWorktree: true, targetMode: "workspace-chat", targetAgent: "claude",
    });

    const handoff = await screen.findByRole("textbox", { name: "交接内容" });
    expect(handoff).toHaveValue(preview.handoffText);
    expect(handoff).toHaveFocus();
    expect(screen.getByText("This Mac")).toBeInTheDocument();
    expect(screen.getByText("/projects/one")).toBeInTheDocument();
    expect(screen.getByText("自动审批")).toBeInTheDocument();
    expect(screen.getByText(/交接内容已截断/u)).toBeInTheDocument();
    expect(screen.getByText(/^128\s*(?:B|字节)$/u)).toBeInTheDocument();
    fireEvent.change(handoff, { target: { value: "Updated handoff" } });
    fireEvent.click(screen.getByRole("checkbox", { name: /notes\/log\.txt/u }));
    fireEvent.click(screen.getByRole("button", { name: "确认转入" }));
    await waitFor(() => expect(view.onPromoted).toHaveBeenCalledWith(target));
    expect(view.onExecute).toHaveBeenCalledWith({
      ...view.onPreview.mock.calls[0][0], targetPermission: "auto", handoffText: "Updated handoff", copyScratchFiles: ["notes/log.txt"],
    });
    expect(view.onClose).toHaveBeenCalledOnce();
  });

  it("allows retry when the destination was created but sending failed, with SSH restricted to text", async () => {
    const view = setup();
    view.onExecute.mockResolvedValueOnce({ handoffSent: false, target, sendError: "Remote connection lost" });
    fireEvent.change(screen.getByRole("combobox", { name: "目标主机" }), { target: { value: "ssh" } });
    fireEvent.change(screen.getByRole("combobox", { name: "项目目录" }), { target: { value: "/home/me/manual" } });
    fireEvent.change(screen.getByRole("combobox", { name: "打开形态" }), { target: { value: "terminal" } });
    fireEvent.click(screen.getByRole("button", { name: "预览交接内容" }));
    const handoff = await screen.findByRole("textbox", { name: "交接内容" });
    expect(handoff).toHaveAttribute("maxlength", "12000");
    expect(screen.getByText("跨主机仅支持文本交接")).toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "确认转入" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Remote connection lost");
    expect(view.onExecute.mock.calls[0][0]).not.toHaveProperty("copyScratchFiles");
    expect(view.onPromoted).not.toHaveBeenCalled();
    expect(view.onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "重试交接" }));
    await waitFor(() => expect(view.onPromoted).toHaveBeenCalledWith(target));
    expect(view.onExecute.mock.calls[1][0]).toEqual(view.onExecute.mock.calls[0][0]);
    expect(view.onClose).toHaveBeenCalledOnce();
  });

  it("closes via Escape and the backdrop", () => {
    const { onClose } = setup();
    const dialog = screen.getByRole("dialog");
    fireEvent.keyDown(screen.getByRole("combobox", { name: "目标主机" }), { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
    fireEvent.click(dialog);
    expect(onClose).toHaveBeenCalledOnce();
    fireEvent.click(dialog.parentElement!);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("keeps the configuration after preview failure and allows retry", async () => {
    const { onPreview } = setup();
    let reject!: (reason: Error) => void;
    onPreview.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
    const path = screen.getByRole("combobox", { name: "项目目录" });
    fireEvent.change(path, { target: { value: "/my/directory" } });
    fireEvent.click(screen.getByRole("button", { name: "预览交接内容" }));
    expect(screen.getByRole("button", { name: "正在生成预览…" })).toBeDisabled();
    await act(async () => reject(new Error("无法读取对话")));
    expect(screen.getByRole("alert")).toHaveTextContent("无法读取对话");
    expect(path).toHaveValue("/my/directory");
    fireEvent.click(screen.getByRole("button", { name: "预览交接内容" }));
    expect(await screen.findByRole("textbox", { name: "交接内容" })).toHaveValue(preview.handoffText);
  });
});
