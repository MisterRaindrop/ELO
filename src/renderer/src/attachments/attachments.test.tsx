// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ATTACHMENT_MAX_PREVIEW_BYTES,
  type AttachmentProgressEvent,
  type ComposerAttachment,
  type MessageAttachmentSummary,
} from "../../../shared/attachments";
import {
  AttachmentDropOverlay,
  AttachmentStrip,
  ComposerContextMenu,
  isNativeOsFileDrag,
  MessageAttachments,
  truncateFilenamePreservingExt,
  useComposerAttachments,
  type AttachmentClientApi,
} from "./index";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("drop-utils", () => {
  it("distinguishes native OS file drags from all internal ELO/Moshi drag types", () => {
    const dt = (types: string[], files: File[] = []) => ({ types, files }) as unknown as DataTransfer;

    expect(isNativeOsFileDrag(null)).toBe(false);
    expect(isNativeOsFileDrag(dt(["Files"]))).toBe(true);
    expect(isNativeOsFileDrag(dt(["Files", "text/uri-list"]))).toBe(true);
    expect(isNativeOsFileDrag(dt([], [new File(["x"], "a.txt")]))).toBe(true);
    expect(isNativeOsFileDrag(dt(["text/plain"]))).toBe(false);

    // Must NEVER hijack internal drags, even if mixed with Files.
    for (const internal of [
      "application/x-moshi-session",
      "application/x-moshi-project",
      "application/x-moshi-worktree-keys",
      "application/x-moshi-board-task-keys",
      "application/x-moshi-code-tab",
      "application/x-moshi-code-entry",
      "application/x-moshi-bot-conversation",
      "application/x-elo-host",
      "text/moshi-floating-tab",
      "application/x-chat-queue-item",
    ]) {
      expect(isNativeOsFileDrag(dt([internal]))).toBe(false);
      expect(isNativeOsFileDrag(dt([internal, "Files"]))).toBe(false);
    }
  });

  it("truncates long filenames while preserving their extension", () => {
    expect(truncateFilenamePreservingExt("short.pdf", 20)).toBe("short.pdf");
    expect(truncateFilenamePreservingExt("very-long-architecture-specification-final.pdf", 20)).toMatch(/…\.pdf$/u);
  });
});

describe("AttachmentDropOverlay", () => {
  it("adapts messaging for local, remote, and cloud targets", () => {
    const { rerender } = render(<AttachmentDropOverlay active language="zh-CN" />);
    expect(screen.getByText("松开以添加文件或文件夹")).toBeInTheDocument();

    rerender(<AttachmentDropOverlay active language="zh-CN" isRemoteHost hostName="prod-gpu" />);
    expect(screen.getByText("松开后上传至 prod-gpu 并添加到对话")).toBeInTheDocument();

    rerender(<AttachmentDropOverlay active language="zh-CN" cloudTarget="Codex" />);
    expect(screen.getByText("云端模式仅支持添加图片")).toBeInTheDocument();

    rerender(<AttachmentDropOverlay active={false} language="zh-CN" />);
    expect(screen.queryByTestId("attachment-drop-overlay")).toBeNull();
  });
});

describe("ComposerContextMenu & ComposerSubmenu", () => {
  it("renders Add context items, removes Start terminal, and nests existing sessions in a searchable submenu", () => {
    const onPickFiles = vi.fn();
    const onPickFolders = vi.fn();
    const onMention = vi.fn();
    const onSlashCommand = vi.fn();
    const onAttachBrowserContext = vi.fn();
    const onAttach = vi.fn();
    const onClose = vi.fn();

    const sessions = [
      { name: "alpha-build", windows: 2, attachedClients: 1 },
      { name: "beta-test", windows: 1, attachedClients: 0, backend: "moshi" as const },
      { name: "gamma-dev", windows: 3, attachedClients: 0 },
      { name: "delta-ops", windows: 1, attachedClients: 0 },
    ];

    render(
      <div className="fast-composer">
        <div className="fast-composer-popover--context">
          <ComposerContextMenu
            language="zh-CN"
            onPickFiles={onPickFiles}
            onPickFolders={onPickFolders}
            onMention={onMention}
            onSlashCommand={onSlashCommand}
            onAttachBrowserContext={onAttachBrowserContext}
            attachableSessions={{
              hostDisplayName: "gpu-box",
              daemonHost: true,
              sessions,
              onAttach,
            }}
            onClose={onClose}
          />
        </div>
      </div>,
    );

    expect(screen.getByText("添加上下文")).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "直接启动终端" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Start terminal" })).toBeNull();
    expect(screen.queryByRole("button", { name: "窗口截图" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "名称" })).toBeNull();

    // Existing sessions are NOT flattened into the primary menu.
    expect(screen.queryByText("alpha-build")).toBeNull();

    const attachTrigger = screen.getByRole("menuitem", { name: /接入已有会话/ });
    expect(attachTrigger).toHaveTextContent("4");
    fireEvent.click(attachTrigger);

    const submenu = screen.getByRole("menu", { name: "接入已有会话" });
    expect(within(submenu).getByText("alpha-build")).toBeInTheDocument();
    expect(within(submenu).getByText("beta-test")).toBeInTheDocument();

    // Filter sessions inside submenu (> 3 sessions exposes search box).
    fireEvent.change(within(submenu).getByRole("searchbox", { name: "筛选会话…" }), {
      target: { value: "delta" },
    });
    expect(within(submenu).queryByText("alpha-build")).toBeNull();
    expect(within(submenu).getByText("delta-ops")).toBeInTheDocument();

    fireEvent.click(within(submenu).getByRole("button", { name: "接入 delta-ops" }));
    expect(onAttach).toHaveBeenCalledWith(sessions[3]);

    // Primary context actions work and close the menu.
    fireEvent.click(screen.getByRole("menuitem", { name: "文件" }));
    expect(onPickFiles).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("menuitem", { name: "文件夹" }));
    expect(onPickFolders).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("menuitem", { name: /提及/ }));
    expect(onMention).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("menuitem", { name: /操作/ }));
    expect(onSlashCommand).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("menuitem", { name: "浏览器" }));
    expect(onAttachBrowserContext).toHaveBeenCalledOnce();
  });
});

describe("AttachmentStrip", () => {
  it("renders image, video, folder, and file cards with 4-state overlays and interactive modals", () => {
    const onRemove = vi.fn();
    const onCancel = vi.fn();
    const onRetry = vi.fn();
    const openLocal = vi.fn().mockResolvedValue({ ok: true });

    const items: ComposerAttachment[] = [
      {
        id: "img-1",
        kind: "image",
        category: "image",
        name: "mockup.png",
        mimeType: "image/png",
        sizeBytes: 120_000,
        status: "ready",
        remote: true,
        stagedPath: "/home/dev/.moshi/attachments/mockup.png",
        previewUrl: "data:image/png;base64,iVBORw0KGgo=",
      },
      {
        id: "vid-1",
        kind: "video",
        category: "video",
        name: "demo.mp4",
        mimeType: "video/mp4",
        sizeBytes: ATTACHMENT_MAX_PREVIEW_BYTES + 1024,
        durationMs: 24_000,
        localPath: "/Users/me/Movies/demo.mp4",
        status: "ready",
      },
      {
        id: "dir-1",
        kind: "folder",
        category: "folder",
        name: "Font",
        sizeBytes: 4_404_019,
        entryCount: 12,
        sampleEntries: ["Inter.ttf", "JetBrainsMono.otf"],
        localPath: "/Users/me/Font",
        status: "uploading",
        progress: 48,
      },
      {
        id: "pdf-1",
        kind: "document",
        category: "pdf",
        name: "spec.pdf",
        mimeType: "application/pdf",
        sizeBytes: 512_000,
        localPath: "/Users/me/spec.pdf",
        status: "error",
        error: "SCP 断开",
      },
      {
        id: "font-1",
        kind: "file",
        category: "font",
        name: "Display.ttf",
        sizeBytes: 88_000,
        status: "expired",
      },
    ];

    render(
      <AttachmentStrip
        items={items}
        language="zh-CN"
        onRemove={onRemove}
        onCancel={onCancel}
        onRetry={onRetry}
        client={{ openLocal }}
      />,
    );

    expect(screen.getByText("5 / 30 个附件")).toBeInTheDocument();
    expect(screen.getByText("正在上传 1 项…")).toBeInTheDocument();

    // Remote ready indicator carries remote path tooltip.
    const remoteDot = screen.getByTestId("attachment-remote-ready");
    expect(remoteDot).toHaveAttribute("title", expect.stringContaining("/home/dev/.moshi/attachments/mockup.png"));

    // Uploading folder shows 48% and cancel button triggers onCancel.
    expect(screen.getByTestId("attachment-progress-pct")).toHaveTextContent("48%");
    fireEvent.click(screen.getByRole("button", { name: "取消上传" }));
    expect(onCancel).toHaveBeenCalledWith("dir-1");

    // Error card exposes one-click Retry button.
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(onRetry).toHaveBeenCalledWith("pdf-1");

    // Expired card displays hint.
    expect(screen.getByText("已失效，请重选")).toBeInTheDocument();

    // Clicking large video opens modal with system player action.
    expect(screen.getByText("0:24")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "预览视频: demo.mp4" }));
    const videoDialog = screen.getByRole("dialog", { name: "demo.mp4" });
    expect(within(videoDialog).getByText(/视频体积较大/)).toBeInTheDocument();
    fireEvent.click(within(videoDialog).getByRole("button", { name: "用系统播放器打开" }));
    expect(openLocal).toHaveBeenCalledWith({ localPath: "/Users/me/Movies/demo.mp4" });
    fireEvent.click(within(videoDialog).getByRole("button", { name: "关闭预览" }));

    // Clicking folder opens manifest modal showing sampleEntries and Finder reveal button.
    fireEvent.click(screen.getByRole("button", { name: "查看文件夹内容: Font" }));
    const folderDialog = screen.getByRole("dialog", { name: "Font" });
    expect(within(folderDialog).getByText("Inter.ttf")).toBeInTheDocument();
    expect(within(folderDialog).getByText("还有 10 项…")).toBeInTheDocument();
    fireEvent.click(within(folderDialog).getByRole("button", { name: "在 Finder 中打开" }));
    expect(openLocal).toHaveBeenCalledWith({ localPath: "/Users/me/Font" });
  });
});

describe("useComposerAttachments host switching, progress, cancel, and Cloud guard", () => {
  it("stages on host-a, tracks progress, cancels & re-stages on host-b switch, and blocks non-images in cloud mode", async () => {
    let progressListener: ((e: AttachmentProgressEvent) => void) | undefined;
    const cancel = vi.fn().mockResolvedValue({ cancelled: true });
    let resolveFirstStage!: (value: Awaited<ReturnType<AttachmentClientApi["stage"]>>) => void;
    const stage = vi.fn()
      .mockImplementationOnce((input) => new Promise((resolve) => {
        resolveFirstStage = resolve;
        void input;
      }))
      .mockImplementationOnce(async (input) => ({
        jobId: input.jobId,
        hostId: input.hostId,
        stagedPath: `/srv/b/.moshi/attachments/Font`,
        remote: true,
        sizeBytes: 1024,
        entryCount: 3,
      }));
    const inspect = vi.fn().mockResolvedValue([
      {
        localPath: "/Users/me/Font",
        kind: "folder",
        category: "folder",
        name: "Font",
        mimeType: "inode/directory",
        sizeBytes: 1024,
        entryCount: 3,
      },
    ]);
    const errors: string[] = [];

    function Harness({ hostId, cloudTarget }: { hostId?: string; cloudTarget?: "Codex" | "AGY" }) {
      const ctrl = useComposerAttachments({
        hostId,
        cloudTarget,
        language: "zh-CN",
        onError: (msg) => errors.push(msg),
        client: {
          inspect,
          stage,
          cancel,
          onProgress: (listener) => {
            progressListener = listener;
            return () => { progressListener = undefined; };
          },
          getPathForFile: (file) => (file as File & { path?: string }).path,
        },
      });

      return (
        <div>
          <button
            type="button"
            onClick={() => {
              const f = new File([""], "Font");
              Object.defineProperty(f, "path", { value: "/Users/me/Font" });
              void ctrl.addDroppedFiles([f]);
            }}
          >
            DropFolder
          </button>
          <AttachmentStrip
            items={ctrl.attachments}
            language="zh-CN"
            onRemove={ctrl.removeAttachment}
            onCancel={ctrl.cancelAttachment}
            onRetry={ctrl.retryAttachment}
          />
        </div>
      );
    }

    const { rerender } = render(<Harness hostId="host-a" />);
    fireEvent.click(screen.getByRole("button", { name: "DropFolder" }));

    await waitFor(() => expect(stage).toHaveBeenCalledTimes(1));
    const firstJobId = stage.mock.calls[0]![0].jobId as string;

    act(() => {
      progressListener?.({ jobId: firstJobId, transferredBytes: 512, totalBytes: 1024, progress: 50 });
    });
    expect(screen.getByTestId("attachment-progress-pct")).toHaveTextContent("50%");

    // Switching to host-b cancels the in-flight upload on host-a and re-stages on host-b!
    rerender(<Harness hostId="host-b" />);
    await waitFor(() => expect(cancel).toHaveBeenCalledWith({ jobId: firstJobId }));
    await waitFor(() => expect(stage).toHaveBeenCalledTimes(2));
    expect(stage.mock.calls[1]![0]).toMatchObject({ hostId: "host-b", localPath: "/Users/me/Font" });
    await waitFor(() => expect(screen.getByTestId("attachment-remote-ready")).toHaveAttribute(
      "title",
      expect.stringContaining("/srv/b/.moshi/attachments/Font"),
    ));

    // Late resolution from cancelled host-a job must be ignored.
    act(() => {
      resolveFirstStage({
        jobId: firstJobId,
        hostId: "host-a",
        stagedPath: "/srv/a/.moshi/attachments/Font",
        remote: true,
        sizeBytes: 1024,
      });
    });
    expect(screen.getByTestId("attachment-remote-ready")).toHaveAttribute(
      "title",
      expect.stringContaining("/srv/b/.moshi/attachments/Font"),
    );

    // Cloud mode blocks non-image drops with clear error message.
    rerender(<Harness hostId={undefined} cloudTarget="Codex" />);
    fireEvent.click(screen.getByRole("button", { name: "DropFolder" }));
    await waitFor(() => expect(errors.some((e) => e.includes("云端模式仅支持添加图片"))).toBe(true));
  });

  it("hydrates inline image bytes for Codex Cloud image picks so picked images are delivered", async () => {
    const pick = vi.fn().mockResolvedValue({
      canceled: false,
      items: [{
        localPath: "/Users/me/shot.png",
        kind: "image",
        category: "image",
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 120,
      }],
    });
    const readPreview = vi.fn().mockResolvedValue({
      dataUrl: "data:image/png;base64,iVBORw0KGgo=",
      mimeType: "image/png",
    });
    let latestCtrl: ReturnType<typeof useComposerAttachments> | undefined;

    function CloudHarness() {
      const ctrl = useComposerAttachments({
        cloudTarget: "Codex",
        language: "zh-CN",
        client: { pick, readPreview },
      });
      latestCtrl = ctrl;
      return <button type="button" onClick={() => void ctrl.pickFiles()}>PickCloudImage</button>;
    }

    render(<CloudHarness />);
    fireEvent.click(screen.getByRole("button", { name: "PickCloudImage" }));
    await waitFor(() => expect(readPreview).toHaveBeenCalledWith({ localPath: "/Users/me/shot.png" }));
    const ready = await latestCtrl!.waitForPendingUploads();
    expect(ready.ok).toBe(true);
    expect(ready.items[0]?.inlineImage).toEqual({
      name: "shot.png",
      mimeType: "image/png",
      data: "iVBORw0KGgo=",
    });
  });
});

describe("MessageAttachments", () => {
  it("renders sent bubble chips and opens files on click", () => {
    const onOpenFile = vi.fn();
    const summaries: MessageAttachmentSummary[] = [
      {
        id: "m-1",
        kind: "folder",
        category: "folder",
        name: "Font",
        sizeBytes: 2_048,
        entryCount: 4,
        hostPath: "/Users/me/Font",
      },
      {
        id: "m-2",
        kind: "image",
        category: "image",
        name: "ui.png",
        sizeBytes: 1024,
        hostPath: "/Users/me/ui.png",
        thumbnailDataUrl: "data:image/png;base64,iVBORw0KGgo=",
      },
    ];

    render(<MessageAttachments attachments={summaries} language="zh-CN" onOpenFile={onOpenFile} />);
    expect(screen.getByTestId("message-attachments")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Font/ }));
    expect(onOpenFile).toHaveBeenCalledWith("/Users/me/Font");

    fireEvent.click(screen.getByRole("button", { name: "查看附件图片 ui.png" }));
    expect(screen.getByRole("dialog", { name: "图片预览" })).toBeInTheDocument();
  });
});
