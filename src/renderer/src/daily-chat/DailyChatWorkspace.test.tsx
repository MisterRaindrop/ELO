// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import { URL as FileURL } from "node:url";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DailyChatCreateAndSendResponse,
  DailyChatModelOption,
  DailyChatModelsResponse,
  DailyChatPromotedTarget,
  DailyChatSnapshotPatch,
  DailyChatSummary,
  DailyChatSummaryPatch,
} from "../../../shared/daily-chat";
import { attachmentChannels, classifyAttachment, type StageAttachmentInput } from "../../../shared/attachments";
import { ipcChannels } from "../../../shared/contracts";
import { coreHostId } from "../../../shared/execution-contracts";
import { MAX_ATTACHED_IMAGES } from "../../../shared/image-limits";
import { HoverTooltip } from "../components/HoverTooltip";
import { DailyChatWorkspace, resetDailyChatHandoffForTests } from "./DailyChatWorkspace";
import { useDailyChats, type DailyChatClient } from "./use-daily-chats";

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
});
afterEach(() => {
  cleanup();
  resetDailyChatHandoffForTests();
  delete document.documentElement.dataset.reduceEffects;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const native: DailyChatModelOption = {
  id: "codex-account",
  label: "GPT",
  model: "gpt",
  providerLabel: "Codex / GPT",
  providerLabelEn: "Codex / GPT",
  status: "ready",
  driver: "codex",
  provider: "codex",
  isDefault: true,
  binding: { kind: "cli", provider: "codex", model: "gpt", accountId: "work", accountLabel: "工作账号" },
  capabilities: {
    supportsEffort: true,
    supportedEfforts: ["high"],
    supportsImages: true,
    supportsTools: true,
    resumeMode: "native",
  },
};
const api: DailyChatModelOption = {
  id: "deepseek",
  label: "DeepSeek R1",
  model: "r1",
  providerLabel: "DeepSeek",
  providerLabelEn: "DeepSeek",
  status: "unconfigured",
  driver: "api",
  provider: "deepseek",
  unavailableReason: "缺少 API Key",
  binding: {
    kind: "api",
    provider: "deepseek",
    model: "r1",
    endpointFingerprint: "key",
    endpointHost: "api.example.test",
  },
  capabilities: {
    supportsEffort: false,
    supportedEfforts: [],
    supportsImages: false,
    supportsTools: false,
    resumeMode: "local-jsonl",
  },
};
const summary: DailyChatSummary = {
  id: "chat",
  binding: native.binding,
  driver: "codex",
  title: "已有对话",
  pinned: false,
  status: "idle",
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
  unread: false,
  hasPendingPrompt: false,
  lastReplySeq: 1,
  readReplySeq: 1,
  permission: "approve-each",
};
const created = { chat: summary, turnId: "first", summaryVersion: 1 };

function mockClient(models: DailyChatModelOption[] = [native]) {
  const unused = async (): Promise<never> => {
    throw new Error("Unexpected request");
  };
  return {
    list: vi.fn<DailyChatClient["list"]>().mockResolvedValue({ summaryVersion: 0, chats: [] }),
    models: vi.fn<DailyChatClient["models"]>().mockResolvedValue({ models }),
    createAndSend: vi.fn<DailyChatClient["createAndSend"]>().mockResolvedValue(created),
    snapshot: vi.fn<DailyChatClient["snapshot"]>().mockResolvedValue({
      chatId: "chat",
      snapshotVersion: 1,
      snapshot: {
        agent: "codex",
        status: "idle",
        hasEarlier: false,
        events: [{ id: "reply", kind: "assistant", text: "这是已有回复" }],
      },
    }),
    rename: unused,
    pin: unused,
    markRead: unused,
    delete: unused,
    promotePreview: unused,
    promoteExecute: unused,
    send: unused,
    stop: unused,
    recover: unused,
    answer: unused,
  } satisfies DailyChatClient;
}

async function renderConversationForRename() {
  let pushPatch!: (patch: DailyChatSummaryPatch) => void;
  const client = {
    ...mockClient(),
    rename: vi.fn<DailyChatClient["rename"]>().mockResolvedValue(created),
    onDailyChatSummaryPatch(listener: (patch: DailyChatSummaryPatch) => void) {
      pushPatch = listener;
      return () => {};
    },
  };
  client.list.mockResolvedValue({ summaryVersion: 1, chats: [summary] });
  function View() {
    const dailyChats = useDailyChats(client);
    const conversation = dailyChats.chats.find((chat) => chat.id === summary.id);
    return conversation ? (
      <DailyChatWorkspace dailyChats={dailyChats} language="zh-CN" summary={conversation} onOpenSettings={() => {}} />
    ) : null;
  }
  render(<View />);
  await screen.findByText("这是已有回复");

  return {
    rename: client.rename,
    pushPatch: (summaryVersion: number, title: string) =>
      act(() => pushPatch({ summaryVersion, upsert: { ...summary, title } })),
  };
}

function openRename(title = summary.title) {
  fireEvent.click(screen.getByRole("button", { name: title }));
  return screen.getByRole("textbox", { name: "重命名" });
}

function mockPreviewUrls() {
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL(): string {
        return "blob:daily-chat-test";
      }
      static revokeObjectURL = vi.fn();
    },
  );
}

function renderDraftPicker(models: DailyChatModelOption[], onOpenSettings = vi.fn()) {
  const client = mockClient(models);
  function View() {
    const dailyChats = useDailyChats(client);
    return (
      <DailyChatWorkspace
        dailyChats={dailyChats}
        language="zh-CN"
        draftId="picker"
        onDraftSent={() => {}}
        onOpenSettings={onOpenSettings}
      />
    );
  }
  render(<View />);
  return client;
}

function codexModel(id: string, label: string, changes: Partial<DailyChatModelOption> = {}): DailyChatModelOption {
  return { ...native, id, model: id, label, isDefault: false, ...changes };
}

const systemBinding = {
  kind: "cli",
  provider: "codex",
  model: "gpt",
  accountId: "system",
  accountLabel: "系统默认",
} as const;
const styles = readFileSync(new FileURL("./daily-chat.css", import.meta.url), "utf8");

function inspected(name: string, folder = false) {
  return { name, sizeBytes: 6, localPath: "/tmp/" + name, ...classifyAttachment(name, folder) };
}

const inline = { name: "picked.png", mimeType: "image/png", data: "aW1hZ2U=" };
const thumbnail = "data:image/png;base64," + inline.data;

function stage(input: StageAttachmentInput) {
  return {
    jobId: input.jobId,
    hostId: input.hostId,
    stagedPath: input.localPath ?? "/tmp/clipboard.png",
    remote: false,
    sizeBytes: 6,
    ...(input.includeInlineImage ? { inlineImage: input.imageData ?? inline } : {}),
  };
}

function picker(item: "文件" | "文件夹") {
  fireEvent.click(screen.getByRole("button", { name: "附件与工具" }));
  fireEvent.click(screen.getByRole("menuitem", { name: item }));
}

describe("DailyChatWorkspace", () => {
  it("sends a folder and all file kinds from native pickers on the local Antigravity draft", async () => {
    const files = [
      { ...inspected("picked.png"), thumbnailDataUrl: thumbnail },
      { ...inspected("demo.mp4"), durationMs: 9500, thumbnailDataUrl: thumbnail },
      ...["track.wav", "report.pdf", "code.ts", "custom.xyz"].map((name) => inspected(name)),
    ];
    const folder = { ...inspected("Project", true), entryCount: 1, sampleEntries: ["a.ts"] };
    const invoke = vi.fn(async (channel: string, input: StageAttachmentInput & { mode?: string }) => {
      if (channel === attachmentChannels.pick)
        return { canceled: false, items: input.mode === "folder" ? [folder] : files };
      if (channel === attachmentChannels.stage) return stage(input);
    });
    vi.stubGlobal("moshi", { invoke });
    const client = renderDraftPicker([
      {
        ...native,
        provider: "antigravity",
        driver: "antigravity",
        label: "Neon",
        binding: { kind: "cli", provider: "antigravity", accountId: "system", model: "gemini-4-neon" },
      },
    ]);
    await screen.findByRole("button", { name: "权限 · 只读" });
    picker("文件夹");
    const card = await screen.findByTestId("attachment-card-folder");
    expect(card).toHaveAttribute("data-status", "ready");
    fireEvent.click(within(card).getByRole("button", { name: /查看文件夹内容/ }));
    expect(await screen.findByText("a.ts")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "关闭预览" }));
    picker("文件");
    await screen.findByTestId("attachment-card-video");
    expect(screen.getByTestId("attachment-strip")).toHaveTextContent("7 / 30");
    expect(screen.getByTestId("attachment-card-video")).toHaveTextContent("0:10");
    expect(screen.getByTestId("attachment-card-audio")).toHaveTextContent("track.wav");
    expect(invoke).toHaveBeenCalledWith(attachmentChannels.pick, { mode: "file", multiple: true });
    expect(invoke).toHaveBeenCalledWith(attachmentChannels.pick, { mode: "folder", multiple: true });
    expect(invoke).toHaveBeenCalledWith(
      attachmentChannels.stage,
      expect.objectContaining({
        hostId: coreHostId,
        localPath: "/tmp/picked.png",
        includeInlineImage: true,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(client.createAndSend).toHaveBeenCalledOnce());
    expect(client.createAndSend.mock.calls[0][0]).toMatchObject({
      permission: "read-only",
      text: "",
      images: [inline],
      attachments: [folder, ...files].map(({ name, kind, localPath }) => ({ name, kind, hostPath: localPath })),
    });
    expect(screen.queryByTestId("attachment-strip")).toBeNull();
  });

  it("distinguishes OS and internal drags and waits for pending staging before sending a file to a text-only model", async () => {
    const doc = inspected("report.pdf");
    let finish!: () => void;
    const invoke = vi.fn(async (channel: string, input: StageAttachmentInput) => {
      if (channel === attachmentChannels.inspect) return [doc];
      if (channel === attachmentChannels.stage) {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return stage(input);
      }
    });
    vi.stubGlobal("moshi", { invoke, getPathForFile: () => doc.localPath });
    const client = renderDraftPicker([{ ...api, status: "ready" }]);
    await screen.findByRole("button", { name: /选择模型 · DeepSeek/ });
    const form = screen.getByRole("textbox").closest("form")!;
    const dataTransfer = { types: ["Files"], files: [new File(["x"], doc.name)] };
    fireEvent.dragEnter(form, { dataTransfer: { ...dataTransfer, types: ["Files", "application/x-elo-pane"] } });
    expect(screen.queryByTestId("attachment-drop-overlay")).toBeNull();
    fireEvent.dragEnter(form, { dataTransfer });
    fireEvent.dragOver(form, { dataTransfer });
    expect(screen.getByTestId("attachment-drop-overlay")).toHaveTextContent("松开以添加");
    fireEvent.dragLeave(form, { dataTransfer });
    expect(screen.queryByTestId("attachment-drop-overlay")).toBeNull();
    fireEvent.dragEnter(form, { dataTransfer });
    fireEvent.drop(form, { dataTransfer });
    expect(screen.queryByTestId("attachment-drop-overlay")).toBeNull();
    expect(await screen.findByTestId("attachment-card-document")).toHaveAttribute("data-status", "uploading");
    const send = screen.getByRole("button", { name: "发送" });
    expect(send).toBeEnabled();
    fireEvent.click(send);
    expect(send).toBeDisabled();
    expect(client.createAndSend).not.toHaveBeenCalled();
    await act(async () => finish());
    await waitFor(() =>
      expect(client.createAndSend).toHaveBeenCalledWith(
        expect.objectContaining({
          text: "",
          attachments: [expect.objectContaining({ category: "pdf", hostPath: doc.localPath })],
        }),
      ),
    );
    expect(client.createAndSend.mock.calls[0][0].images).toBeUndefined();
  });

  it("surfaces picker and Finder inspection errors, releasing temporary previews and enabling Send only while pending", async () => {
    mockPreviewUrls();
    let fail!: () => void;
    const invoke = vi.fn(async (channel: string) => {
      if (channel === attachmentChannels.pick) throw new Error("Picker unavailable");
      if (channel === attachmentChannels.inspect) {
        await new Promise<void>((resolve) => {
          fail = resolve;
        });
        throw new Error("File unavailable");
      }
    });
    vi.stubGlobal("moshi", { invoke });
    const client = renderDraftPicker([native]);
    await screen.findByRole("button", { name: "权限 · 只读" });
    picker("文件夹");
    expect(await screen.findByRole("alert")).toHaveTextContent("Picker unavailable");
    const image = Object.assign(new File(["img"], "photo.png", { type: "image/png" }), { path: "/tmp/photo.png" });
    fireEvent.paste(screen.getByRole("textbox"), { clipboardData: { files: [image] } });
    const send = screen.getByRole("button", { name: "发送" });
    await waitFor(() => expect(fail).toBeDefined());
    expect(send).toBeEnabled();
    await act(async () => fail());
    expect(await screen.findByRole("alert")).toHaveTextContent("File unavailable");
    expect(send).toBeDisabled();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:daily-chat-test");
    expect(client.createAndSend).not.toHaveBeenCalled();
  });

  it("pastes Finder files and blocks only images on models without vision", async () => {
    const invoke = vi.fn(async (channel: string, input: StageAttachmentInput) => {
      if (channel === attachmentChannels.readClipboard)
        return { kind: "files", items: [inspected("src", true), inspected("a.mp4")] };
      if (channel === attachmentChannels.inspect) return [{ ...inspected("picked.png"), thumbnailDataUrl: thumbnail }];
      if (channel === attachmentChannels.stage) return stage(input);
    });
    vi.stubGlobal("moshi", { invoke });
    const client = renderDraftPicker([{ ...api, status: "ready" }]);
    await screen.findByRole("button", { name: /选择模型 · DeepSeek/ });
    const box = screen.getByRole("textbox");
    expect(fireEvent.paste(box, { clipboardData: { types: ["text/plain"], getData: () => "text" } })).toBe(true);
    expect(invoke).not.toHaveBeenCalledWith(attachmentChannels.readClipboard);
    fireEvent.paste(box, { clipboardData: { types: ["Files"], files: [] } });
    await screen.findByTestId("attachment-card-folder");
    const send = screen.getByRole("button", { name: "发送" });
    expect(send).toBeEnabled();
    const image = Object.assign(new File(["img"], "picked.png", { type: "image/png" }), { path: "/tmp/picked.png" });
    fireEvent.paste(box, { clipboardData: { files: [image] } });
    expect(await screen.findByRole("alert")).toHaveTextContent("当前模型不支持图片");
    expect(send).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "移去图片" }));
    fireEvent.click(send);
    await waitFor(() => expect(client.createAndSend).toHaveBeenCalledOnce());
    expect(client.createAndSend.mock.calls[0][0].attachments?.map((item) => item.kind)).toEqual(["folder", "video"]);
  });

  it("recovers from failed clipboard staging, keeps the retry path and releases owned previews after send", async () => {
    mockPreviewUrls();
    let fail = true;
    const invoke = vi.fn(async (channel: string, input: StageAttachmentInput) => {
      if (channel === attachmentChannels.readClipboard) return null;
      if (channel === ipcChannels.clipboardReadImage) return inline;
      if (channel === attachmentChannels.stage) {
        if (fail) throw new Error("Staging failed");
        return stage(input);
      }
    });
    vi.stubGlobal("moshi", { invoke });
    const client = renderDraftPicker([native]);
    await screen.findByRole("button", { name: "权限 · 只读" });
    const paste = () =>
      fireEvent.paste(screen.getByRole("textbox"), { clipboardData: { types: ["image/tiff"], files: [] } });
    paste();
    const card = await screen.findByTestId("attachment-card-image");
    await waitFor(() => expect(card).toHaveAttribute("data-status", "error"));
    const send = screen.getByRole("button", { name: "发送" });
    fireEvent.click(send);
    expect(await screen.findByRole("alert")).toHaveTextContent("Staging failed");
    await waitFor(() => expect(send).toBeEnabled());
    expect(client.createAndSend).not.toHaveBeenCalled();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(card).toHaveAttribute("data-status", "ready"));
    fireEvent.click(send);
    await waitFor(() => expect(client.createAndSend).toHaveBeenCalledOnce(), { timeout: 4_000 });
    expect(client.createAndSend.mock.calls[0][0]).toMatchObject({
      images: [{ data: inline.data }],
      attachments: [{ kind: "image", hostPath: "/tmp/clipboard.png" }],
    });
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:daily-chat-test");
  });

  it("stages both local and memory images in a conversation and forwards file paths as well as image bytes", async () => {
    const invoke = vi.fn(async (channel: string, input: StageAttachmentInput) => {
      if (channel === attachmentChannels.pick)
        return { canceled: false, items: [{ ...inspected("picked.png"), thumbnailDataUrl: thumbnail }] };
      if (channel === attachmentChannels.readClipboard)
        return {
          kind: "image",
          imageData: inline,
          item: { ...inspected("clipboard.png"), localPath: "", thumbnailDataUrl: thumbnail },
        };
      if (channel === attachmentChannels.stage) return stage(input);
    });
    vi.stubGlobal("moshi", { invoke });
    const client = { ...mockClient(), send: vi.fn<DailyChatClient["send"]>().mockResolvedValue(created) };
    client.snapshot.mockResolvedValueOnce({
      chatId: "chat",
      snapshotVersion: 1,
      snapshot: {
        agent: "codex",
        status: "idle",
        hasEarlier: false,
        events: [
          {
            id: "user:previous",
            kind: "user",
            text: "",
            attachments: [
              {
                id: "doc",
                name: "previous.pdf",
                kind: "document",
                category: "pdf",
                sizeBytes: 56,
                hostPath: "/tmp/previous.pdf",
              },
            ],
          },
          { id: "reply", kind: "assistant", text: "这是已有回复" },
        ],
      },
    });
    function View() {
      const dailyChats = useDailyChats(client);
      return (
        <DailyChatWorkspace dailyChats={dailyChats} language="zh-CN" summary={summary} onOpenSettings={() => {}} />
      );
    }
    render(<View />);
    await screen.findByText("这是已有回复");
    expect(screen.getByTestId("message-attachments")).toHaveTextContent("previous.pdf");
    picker("文件");
    await screen.findByTestId("attachment-card-image");
    fireEvent.paste(screen.getByRole("textbox"), { clipboardData: { files: [], types: ["image/heic"] } });
    await waitFor(() => expect(screen.getAllByTestId("attachment-card-image")).toHaveLength(2));
    expect(invoke).toHaveBeenCalledWith(
      attachmentChannels.stage,
      expect.objectContaining({
        hostId: coreHostId,
        includeInlineImage: true,
        imageData: inline,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() =>
      expect(client.send).toHaveBeenCalledWith(
        expect.objectContaining({
          text: "",
          images: [inline, inline],
          attachments: [
            expect.objectContaining({ hostPath: "/tmp/picked.png" }),
            expect.objectContaining({ hostPath: "/tmp/clipboard.png" }),
          ],
        }),
      ),
    );
  });

  it.each(["gemini-4-neon-xhigh", "removed"])("keeps a saved AGY choice %s with the same provider", async (id) => {
    const family: DailyChatModelOption = {
      ...native,
      id: JSON.stringify(["antigravity", "system", "gemini-4-neon"]),
      label: "Neon",
      driver: "antigravity",
      provider: "antigravity",
      model: "gemini-4-neon",
      variants: { xhigh: "gemini-4-neon-xhigh" },
      binding: { kind: "cli", provider: "antigravity", accountId: "system", model: "gemini-4-neon" },
      capabilities: { ...native.capabilities, supportedEfforts: ["high", "xhigh"] },
    };
    localStorage.setItem(
      "moshi-hub.daily-chat.defaults.v1",
      JSON.stringify({ modelId: JSON.stringify(["antigravity", "system", id]), effort: "high" }),
    );
    const client = renderDraftPicker([native, family]);
    await screen.findByRole("button", { name: /选择模型 · Neon/ });
    fireEvent.change(screen.getByRole("textbox", { name: "输入消息" }), { target: { value: "hello" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() =>
      expect(client.createAndSend).toHaveBeenCalledWith(
        expect.objectContaining({
          binding: { ...family.binding, effort: id === "removed" ? "auto" : "xhigh" },
        }),
      ),
    );
  });

  it("creates lazily, keeps the initial message and attachment after failure or navigation, then retries the same delivery", async () => {
    mockPreviewUrls();
    const client = mockClient();
    const onDraftSent = vi.fn();
    const onOpenSettings = vi.fn();
    let fail!: (reason: Error) => void;
    client.createAndSend.mockReturnValueOnce(
      new Promise((_, reject) => {
        fail = reject;
      }),
    );

    function View({ open }: { open: boolean }) {
      const dailyChats = useDailyChats(client);
      return open ? (
        <DailyChatWorkspace
          dailyChats={dailyChats}
          language="zh-CN"
          draftId="draft"
          onDraftSent={onDraftSent}
          onOpenSettings={onOpenSettings}
          sidebarToggle={<button type="button">侧栏</button>}
        />
      ) : (
        <p>其他页面</p>
      );
    }

    const { rerender } = render(<View open />);
    expect(screen.getByRole("heading", { name: "新聊天" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "今天想聊些什么？" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "侧栏" })).toBeInTheDocument();
    expect(screen.getByText("⏎ 发送 · ⇧⏎ 换行")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "发送" })).toHaveAttribute("title", "发送（⏎）");
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    expect(client.createAndSend).not.toHaveBeenCalled();

    const message = () => screen.getByRole("textbox", { name: "输入消息" });
    fireEvent.change(message(), { target: { value: "首条草稿" } });
    fireEvent.paste(message(), {
      clipboardData: { files: [new File(["image-bytes"], "screen.png", { type: "image/png" })] },
    });
    const modelTrigger = await screen.findByRole("button", { name: "选择模型 · GPT · 思考深度 自动" });
    expect(message()).toHaveAttribute("placeholder", "说说想聊什么，会作为第一条消息发给 Codex GPT");
    fireEvent.click(modelTrigger);
    const effort = screen.getByRole("slider", { name: "思考深度" });
    expect(effort).toHaveAttribute("aria-valuemax", "1");
    fireEvent.keyDown(effort, { key: "End" });
    expect(effort).toHaveAttribute("aria-valuetext", "高");
    expect(JSON.parse(localStorage.getItem("moshi-hub.daily-chat.defaults.v1")!)).toEqual({
      modelId: native.id,
      effort: "high",
    });
    fireEvent.keyDown(effort, { key: "Escape" });
    expect(modelTrigger).toHaveFocus();
    expect(modelTrigger).toHaveAccessibleName("选择模型 · GPT · 思考深度 高");
    expect(screen.queryByRole("dialog", { name: "选择模型" })).not.toBeInTheDocument();

    const permissionTrigger = screen.getByRole("button", { name: "权限 · 只读" });
    fireEvent.click(permissionTrigger);
    const permissions = screen.getByRole("menu", { name: "权限" });
    expect(within(permissions).getByRole("menuitemradio", { name: /只读/u, checked: true })).toHaveFocus();
    fireEvent.click(within(permissions).getByRole("menuitemradio", { name: /按次审批/u, checked: false }));
    expect(permissionTrigger).toHaveAccessibleName("权限 · 按次审批");
    expect(permissionTrigger).toHaveFocus();

    rerender(<View open={false} />);
    rerender(<View open />);
    expect(message()).toHaveValue("首条草稿");
    expect(screen.getByRole("img", { name: "screen.png" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "权限 · 按次审批" })).toBeInTheDocument();
    expect(client.models).toHaveBeenCalledOnce();

    fireEvent.keyDown(message(), { key: "Enter", shiftKey: true });
    fireEvent.keyDown(message(), { key: "Enter", isComposing: true });
    expect(client.createAndSend).not.toHaveBeenCalled();
    fireEvent.keyDown(message(), { key: "Enter" });
    expect(screen.getByRole("button", { name: "发送", busy: true })).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("发送中…");
    await waitFor(() => expect(client.createAndSend).toHaveBeenCalledOnce());
    expect(client.createAndSend.mock.calls[0][0]).toMatchObject({
      draftId: "draft",
      binding: { ...native.binding, effort: "high" },
      permission: "approve-each",
      text: "首条草稿",
      images: [{ name: "screen.png", mimeType: "image/png", data: "aW1hZ2UtYnl0ZXM=" }],
    });
    await act(async () => fail(new Error("网络超时")));
    expect(screen.getByRole("alert")).toHaveTextContent("网络超时");
    expect(message()).toHaveValue("首条草稿");
    expect(screen.getByRole("img", { name: "screen.png" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(onDraftSent).toHaveBeenCalledWith("draft", created));
    expect(client.createAndSend.mock.calls[1][0]).toEqual(client.createAndSend.mock.calls[0][0]);
    expect(message()).toHaveValue("");
  });

  it("offers full access on a read-only draft and sends the selected permission", async () => {
    const client = renderDraftPicker([native]);
    const trigger = await screen.findByRole("button", { name: "权限 · 只读" });
    expect(trigger.querySelector("svg")).toHaveAttribute("data-permission", "read-only");
    fireEvent.click(trigger);
    const full = screen.getByRole("menuitemradio", { name: /完全访问/u, checked: false });
    expect(full).toHaveTextContent("不经沙箱和审批，允许直接读写文件与执行命令。");
    fireEvent.click(full);
    expect(trigger).toHaveAccessibleName("权限 · 完全访问");
    expect(trigger.querySelector("svg")).toHaveAttribute("data-permission", "full");
    fireEvent.change(screen.getByRole("textbox", { name: "输入消息" }), { target: { value: "写入文件" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() =>
      expect(client.createAndSend).toHaveBeenCalledWith(
        expect.objectContaining({
          draftId: "picker",
          text: "写入文件",
          permission: "full",
        }),
      ),
    );
  });

  it("reports the original draft id when the first send finishes after switching routes", async () => {
    const client = mockClient();
    const onDraftSent = vi.fn();
    let finish!: (result: DailyChatCreateAndSendResponse) => void;
    client.createAndSend.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    function View({ id }: { id: string }) {
      const dailyChats = useDailyChats(client);
      return (
        <DailyChatWorkspace
          dailyChats={dailyChats}
          language="en"
          draftId={id}
          onDraftSent={onDraftSent}
          onOpenSettings={() => {}}
        />
      );
    }
    const { rerender } = render(<View id="first" />);
    fireEvent.change(screen.getByRole("textbox", { name: "Write a message" }), { target: { value: "first" } });
    const send = screen.getByRole("button", { name: "Send" });
    await waitFor(() => expect(send).toBeEnabled());
    fireEvent.click(send);
    await waitFor(() => expect(client.createAndSend).toHaveBeenCalledOnce());
    rerender(<View id="second" />);
    fireEvent.change(screen.getByRole("textbox", { name: "Write a message" }), { target: { value: "second" } });
    await act(async () => finish(created));
    expect(onDraftSent).toHaveBeenCalledWith("first", created);
    expect(screen.getByRole("textbox", { name: "Write a message" })).toHaveValue("second");
  });

  it("offers the thread tools on the landing card and sends a picked image and dictated text", async () => {
    mockPreviewUrls();
    const stop = vi.fn();
    vi.stubGlobal(
      "SpeechRecognition",
      class {
        onresult?: (event: unknown) => void;
        start() {
          this.onresult?.({ results: [{ isFinal: true, 0: { transcript: "听写成功" } }] });
        }
        stop = stop;
      },
    );
    const client = renderDraftPicker([native]);
    const plus = await screen.findByRole("button", { name: "附件与工具" });
    fireEvent.click(plus);
    const fileItem = screen.getByRole("menuitem", { name: "文件" });
    expect(screen.queryByRole("button", { name: /捕获前台窗口|窗口截图/ })).toBeNull();
    fireEvent.keyDown(fileItem, { key: "Escape" });
    expect(plus).toHaveFocus();
    expect(plus).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(plus);
    const file = document.querySelector<HTMLInputElement>('.daily-chat-draft input[type="file"]')!;
    const pick = vi.spyOn(file, "click");
    fireEvent.click(screen.getByRole("menuitem", { name: "文件" }));
    await waitFor(() => expect(pick).toHaveBeenCalledOnce());
    fireEvent.change(file, { target: { files: [new File(["image"], "picked.png", { type: "image/png" })] } });
    expect(screen.getByRole("img", { name: "picked.png" })).toBeInTheDocument();
    fireEvent.click(plus);
    fireEvent.click(screen.getByRole("button", { name: "语音听写" }));
    expect(screen.getByRole("textbox", { name: "输入消息" })).toHaveValue("听写成功");
    fireEvent.click(screen.getByRole("button", { name: "停止语音听写" }));
    expect(stop).toHaveBeenCalledOnce();
    expect(client.createAndSend).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(client.createAndSend).toHaveBeenCalledOnce());
    expect(client.createAndSend.mock.calls[0][0]).toMatchObject({
      text: "听写成功",
      images: [expect.objectContaining({ name: "picked.png" })],
    });
  });

  it("limits image paste and removes an attachment from the draft", async () => {
    mockPreviewUrls();
    const client = mockClient();
    function View() {
      const dailyChats = useDailyChats(client);
      return (
        <DailyChatWorkspace
          dailyChats={dailyChats}
          language="en"
          draftId="images"
          onDraftSent={() => {}}
          onOpenSettings={() => {}}
        />
      );
    }
    render(<View />);
    await screen.findByRole("button", { name: /Choose model · GPT/u });
    const attachments = Array.from(
      { length: MAX_ATTACHED_IMAGES + 1 },
      (_, index) => new File(["x"], `img-${index}.png`, { type: "image/png" }),
    );
    fireEvent.paste(screen.getByRole("textbox"), { clipboardData: { files: attachments } });
    expect(screen.getAllByRole("img")).toHaveLength(MAX_ATTACHED_IMAGES);
    expect(screen.getByRole("alert")).toHaveTextContent(`Attach up to ${MAX_ATTACHED_IMAGES} images`);
    fireEvent.click(screen.getAllByRole("button", { name: "Remove image" })[0]);
    expect(screen.queryByRole("img", { name: "img-0.png" })).not.toBeInTheDocument();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:daily-chat-test");
    expect(screen.getAllByRole("img")).toHaveLength(MAX_ATTACHED_IMAGES - 1);
  });

  it("hides account names for each single-account CLI provider and skips ready status text", async () => {
    renderDraftPicker([
      { ...native, binding: systemBinding },
      codexModel("gpt-6-sol", "GPT-6 Sol", { binding: { ...systemBinding, model: "gpt-6-sol" } }),
      {
        ...native,
        id: "claude",
        label: "Claude Sonnet",
        driver: "claude",
        provider: "claude",
        binding: { kind: "cli", provider: "claude", accountId: "other", accountLabel: "其他账号" },
      },
    ]);
    const picker = await screen.findByRole("button", { name: "选择模型 · GPT · 思考深度 自动" });
    expect(picker).not.toHaveTextContent("系统默认");
    expect(screen.queryByText("系统默认")).not.toBeInTheDocument();
    fireEvent.click(picker);
    fireEvent.click(screen.getByRole("button", { name: "自动 GPT" }));
    const dialog = screen.getByRole("dialog", { name: "选择模型" });
    expect(dialog).not.toHaveTextContent(/系统默认|其他账号|可用/u);
    expect(within(dialog).getByRole("button", { name: "GPT", pressed: true })).toHaveTextContent("✓");
    expect(within(dialog).getByRole("button", { name: "GPT-6 Sol", pressed: false })).not.toHaveTextContent("✓");
  });

  it("keeps accounts distinguishable when filtering and switching between accounts on one provider", async () => {
    renderDraftPicker([native, { ...native, id: "system", isDefault: false, binding: systemBinding }]);
    const picker = await screen.findByRole("button", { name: "选择模型 · GPT · 工作账号 · 思考深度 自动" });
    expect(screen.getByText("工作账号")).toBeInTheDocument();
    fireEvent.click(picker);
    fireEvent.click(screen.getByRole("button", { name: "自动 GPT" }));
    expect(screen.getByRole("button", { name: "GPT 工作账号", pressed: true })).toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "系统默认" } });
    expect(screen.queryByRole("button", { name: "GPT 工作账号" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "GPT 系统默认" }));
    expect(picker).toHaveAccessibleName("选择模型 · GPT · 系统默认 · 思考深度 自动");
    expect(screen.getByText("系统默认")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("groups Gemini CLI and API together and uses the Gemini, Antigravity and OpenCode brand marks", async () => {
    const cliModels = (
      [
        ["opencode", "OpenCode", "OpenCode Default", ""],
        ["antigravity", "Antigravity", "Antigravity Default", ""],
        ["gemini", "Gemini", "Gemini 2.5 Pro", "gemini-2.5-pro"],
      ] as const
    ).map(
      ([provider, name, label, model]): DailyChatModelOption => ({
        id: provider,
        driver: provider,
        provider,
        providerLabel: name,
        providerLabelEn: name,
        model,
        label,
        status: "ready",
        binding: { kind: "cli", provider, model, accountId: "system" },
        capabilities: api.capabilities,
      }),
    );
    const geminiApi: DailyChatModelOption = {
      ...api,
      id: "gemini-api",
      provider: "gemini",
      providerLabel: "Gemini",
      providerLabelEn: "Gemini",
      model: "gemini-2.5-pro",
      label: "Gemini 2.5 Pro",
      status: "ready",
      unavailableReason: undefined,
      binding: {
        kind: "api",
        provider: "gemini",
        model: "gemini-2.5-pro",
        endpointFingerprint: "key",
        endpointHost: "api.example.test",
      },
    };
    renderDraftPicker([native, ...cliModels, geminiApi]);
    const picker = await screen.findByRole("button", { name: /选择模型 · GPT/u });
    fireEvent.click(picker);
    fireEvent.click(screen.getByRole("button", { name: "自动 GPT" }));
    expect(screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)).toEqual([
      "Codex",
      "Antigravity",
      "Gemini",
      "OpenCode",
    ]);

    const gemini = within(screen.getByRole("region", { name: "Gemini" }));
    expect(gemini.getByRole("button", { name: "Gemini 2.5 Pro API" })).toBeEnabled();
    fireEvent.click(gemini.getByRole("button", { name: "Gemini 2.5 Pro CLI" }));
    expect(picker).toHaveAccessibleName("选择模型 · Gemini 2.5 Pro · CLI");
    expect(picker.querySelector(".agent-glyph--gemini.agent-glyph--brand svg")).toBeInTheDocument();

    fireEvent.click(picker);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "api" } });
    expect(screen.queryByRole("button", { name: "Gemini 2.5 Pro CLI" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Gemini 2.5 Pro API" }));
    expect(picker).toHaveAccessibleName("选择模型 · Gemini 2.5 Pro · API");
    expect(picker.querySelector(".agent-glyph--gemini.agent-glyph--brand svg")).toBeInTheDocument();

    fireEvent.click(picker);
    fireEvent.click(
      within(screen.getByRole("region", { name: "Antigravity" })).getByRole("button", { name: "Antigravity Default" }),
    );
    expect(picker).toHaveAccessibleName("选择模型 · Antigravity Default");
    expect(picker.querySelector(".agent-glyph--antigravity.agent-glyph--brand img")).toBeInTheDocument();

    fireEvent.click(picker);
    fireEvent.click(
      within(screen.getByRole("region", { name: "OpenCode" })).getByRole("button", { name: "OpenCode Default" }),
    );
    expect(picker).toHaveAccessibleName("选择模型 · OpenCode Default");
    expect(picker.querySelector('.agent-glyph--brand svg[viewBox="0 0 512 512"]')).toBeInTheDocument();
  });

  it("uses custom icon tooltips without triggering global HoverTooltip and shows effort and model in one row", async () => {
    const pickerStyles = readFileSync(new FileURL("./daily-chat-model-picker.css", import.meta.url), "utf8");
    render(
      <>
        <style>{`${styles}\n${pickerStyles}`}</style>
        <HoverTooltip />
      </>,
    );
    renderDraftPicker([codexModel("gpt-6.2-sol", "GPT-6.2 Sol", { isDefault: true })]);
    fireEvent.click(await screen.findByRole("button", { name: "选择模型 · GPT-6.2 Sol · 思考深度 自动" }));

    const dialog = screen.getByRole("dialog", { name: "选择模型" });
    const card = within(dialog);
    expect(dialog).toHaveAttribute("popover", "manual");
    expect(dialog).toHaveAttribute("data-no-tooltip", "true");
    expect(dialog).toHaveStyle({ overflow: "visible" });
    for (const [name, align] of [
      ["切换到自动档", "start"],
      ["刷新目录", "end"],
    ]) {
      const icon = card.getByRole("button", { name });
      expect(icon).toHaveAttribute("aria-label", name);
      expect(icon).toHaveAttribute("data-picker-tooltip", name);
      expect(icon).not.toHaveAttribute("data-tooltip");
      expect(icon).toHaveAttribute("data-tooltip-align", align);
      expect(icon).not.toHaveAttribute("title");
      fireEvent.pointerOver(icon);
      fireEvent.focusIn(icon);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
      });
      expect(document.querySelector('[data-hover-tooltip="true"]')).toBeNull();
    }

    const capsule = card.getByRole("button", { name: "自动 GPT-6.2 Sol" });
    expect(capsule).toHaveStyle({ display: "flex", alignItems: "center", height: "26px" });
    expect(Array.from(capsule.children, (child) => child.textContent)).toEqual(["自动", "·", "GPT-6.2 Sol", ""]);
    const modelLabel = within(capsule).getByText("GPT-6.2 Sol");
    expect(modelLabel).toHaveStyle({ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" });
    fireEvent.click(capsule);

    const back = card.getByRole("button", { name: "返回思考深度" });
    expect(back).toHaveAttribute("data-picker-tooltip", "返回思考深度");
    expect(back).not.toHaveAttribute("data-tooltip");
    expect(back).not.toHaveAttribute("title");
  });

  it("opens the effort card first and saves keyboard, track click and captured drag changes", async () => {
    vi.stubGlobal(
      "PointerEvent",
      class extends MouseEvent {
        readonly pointerId: number;
        constructor(type: string, init: PointerEventInit = {}) {
          super(type, init);
          this.pointerId = init.pointerId ?? 0;
        }
      },
    );
    const flagship = codexModel("gpt-6.2-sol", "GPT-6.2 Sol", {
      isDefault: true,
      capabilities: {
        ...native.capabilities,
        supportedEfforts: ["auto", "low", "medium", "high", "xhigh", "max", "auto"],
      },
    });
    const nextModel = codexModel("gpt-6.1-sol", "GPT-6.1 Sol");
    const client = renderDraftPicker([flagship, nextModel]);
    const picker = await screen.findByRole("button", { name: "选择模型 · GPT-6.2 Sol · 思考深度 自动" });
    fireEvent.click(picker);
    const slider = screen.getByRole("slider", { name: "思考深度" });
    expect(slider).toHaveFocus();
    expect(slider).toHaveAttribute("aria-valuemin", "0");
    expect(slider).toHaveAttribute("aria-valuemax", "5");
    expect(slider).toHaveAttribute("aria-valuenow", "0");
    expect(slider.querySelector(".daily-chat-model-picker__progress")).not.toBeInTheDocument();
    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();

    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(slider).toHaveAttribute("aria-valuetext", "低");
    fireEvent.keyDown(slider, { key: "End" });
    expect(slider).toHaveAttribute("aria-valuetext", "最高");
    fireEvent.keyDown(slider, { key: "ArrowLeft" });
    expect(slider).toHaveAttribute("aria-valuetext", "极高");
    expect(picker).toHaveTextContent("极高");
    fireEvent.keyDown(slider, { key: "Home" });
    expect(slider).toHaveAttribute("aria-valuetext", "自动");

    const capture = vi.fn();
    Object.assign(slider, { setPointerCapture: capture });
    vi.spyOn(slider.firstElementChild!, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 0, 200, 22));
    fireEvent.pointerDown(slider, { pointerId: 1, button: 0, clientX: 180 });
    fireEvent.pointerUp(slider, { pointerId: 1 });
    expect(slider).toHaveAttribute("aria-valuetext", "中");
    fireEvent.pointerMove(slider, { pointerId: 1, clientX: 300 });
    expect(slider).toHaveAttribute("aria-valuetext", "中");
    fireEvent.pointerDown(slider, { pointerId: 2, button: 0, clientX: 180 });
    expect(capture).toHaveBeenLastCalledWith(2);
    fireEvent.pointerMove(slider, { pointerId: 2, clientX: 263 });
    expect(slider).toHaveAttribute("aria-valuetext", "极高");
    expect(JSON.parse(localStorage.getItem("moshi-hub.daily-chat.defaults.v1")!)).toEqual({
      modelId: flagship.id,
      effort: "xhigh",
    });
    fireEvent.pointerUp(slider, { pointerId: 2 });
    const fast = screen.getByRole("button", { name: "切换到自动档" });
    expect(fast).toHaveAttribute("aria-disabled", "false");
    fireEvent.click(fast);
    expect(slider).toHaveAttribute("aria-valuetext", "自动");
    expect(slider.querySelector(".daily-chat-model-picker__progress")).not.toBeInTheDocument();
    const refresh = screen.getByRole("button", { name: "刷新目录" });
    fireEvent.click(refresh);
    expect(refresh).toHaveAttribute("aria-disabled", "true");
    refresh.focus();
    expect(refresh).toHaveFocus();
    await waitFor(() => expect(client.models).toHaveBeenLastCalledWith({ refresh: true }));

    fireEvent.click(screen.getByRole("button", { name: "自动 GPT-6.2 Sol" }));
    expect(screen.getByRole("searchbox")).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "返回思考深度" }));
    expect(screen.getByRole("slider")).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "自动 GPT-6.2 Sol" }));
    fireEvent.click(screen.getByRole("button", { name: "GPT-6.1 Sol" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(picker).toHaveFocus();
    expect(picker).toHaveAccessibleName("选择模型 · GPT-6.1 Sol · 思考深度 自动");
    expect(JSON.parse(localStorage.getItem("moshi-hub.daily-chat.defaults.v1")!)).toEqual({
      modelId: nextModel.id,
      effort: "auto",
    });
    fireEvent.click(picker);
    expect(screen.getByRole("slider")).toBeInTheDocument();
  });

  it.each([
    ["claude", "Claude Opus 5.5"],
    ["gemini", "Gemini"],
    ["antigravity", "Antigravity"],
    ["opencode", "OpenCode"],
  ] as const)("disables fast mode for %s and omits the default suffix in the effort card", async (provider, name) => {
    const model: DailyChatModelOption = {
      ...native,
      id: `${provider}-default`,
      label: `${name}（默认）`,
      model: "",
      driver: provider,
      provider,
      binding: { kind: "cli", provider, model: "", accountId: "system" },
    };
    renderDraftPicker([native, model]);
    const picker = await screen.findByRole("button", { name: "选择模型 · GPT · 思考深度 自动" });
    fireEvent.click(picker);
    fireEvent.click(screen.getByRole("button", { name: "自动 GPT" }));
    fireEvent.click(screen.getByRole("button", { name: model.label }));
    fireEvent.click(picker);

    const slider = screen.getByRole("slider", { name: "思考深度" });
    fireEvent.keyDown(slider, { key: "End" });
    expect(screen.getByRole("button", { name: `高 ${name}` })).toBeInTheDocument();
    const fast = screen.getByRole("button", { name: "仅 Codex 支持快速模式" });
    expect(fast).toHaveAttribute("aria-disabled", "true");
    expect(fast).toHaveAttribute("data-picker-tooltip", "仅 Codex 支持快速模式");
    expect(fast).not.toHaveAttribute("data-tooltip");
    expect(fast).not.toHaveAttribute("title");
    fast.focus();
    expect(fast).toHaveFocus();
    fireEvent.click(fast);
    expect(slider).toHaveAttribute("aria-valuetext", "高");
    expect(JSON.parse(localStorage.getItem("moshi-hub.daily-chat.defaults.v1")!)).toEqual({
      modelId: model.id,
      effort: "high",
    });
  });

  it("clamps both picker widths on each viewport edge and always opens on the taller side", async () => {
    vi.stubGlobal("innerWidth", 920);
    vi.stubGlobal("innerHeight", 640);
    renderDraftPicker([native]);
    const picker = await screen.findByRole("button", { name: "选择模型 · GPT · 思考深度 自动" });
    const triggerBounds = vi.spyOn(picker, "getBoundingClientRect").mockReturnValue(new DOMRect(67, 100, 155, 32));
    fireEvent.click(picker);

    const popover = screen.getByRole("dialog", { name: "选择模型" });
    const panelBounds = vi.spyOn(popover, "getBoundingClientRect").mockReturnValue(new DOMRect(603, 403, 232, 74));
    fireEvent(window, new Event("resize"));
    expect(popover).toHaveStyle({ top: "138px", bottom: "auto", left: "8px" });

    panelBounds.mockReturnValue(new DOMRect(535, 403, 300, 300));
    fireEvent.click(screen.getByRole("button", { name: "自动 GPT" }));
    expect(popover).toHaveStyle({ top: "138px", bottom: "auto", left: "8px" });
    expect(screen.getByRole("button", { name: "返回思考深度" })).toBeEnabled();

    triggerBounds.mockReturnValue(new DOMRect(682, 417, 155, 32));
    fireEvent(window, new Event("resize"));
    expect(popover).toHaveStyle({ top: "auto", bottom: "229px", left: "537px" });
    expect(popover.style.getPropertyValue("--daily-chat-model-picker-available-height")).toBe("411px");
    vi.stubGlobal("innerWidth", 720);
    fireEvent(window, new Event("resize"));
    expect(popover.style.left).toBe("412px");
    panelBounds.mockReturnValue(new DOMRect(0, 0, 232, 100));
    fireEvent.click(screen.getByRole("button", { name: "返回思考深度" }));
    expect(popover).toHaveStyle({ top: "auto", bottom: "229px", left: "480px" });
  });

  it("keeps flagship Codex models visible and finds auxiliary models through disclosure or search", async () => {
    renderDraftPicker([
      codexModel("codex-auto-review", "Codex Auto Review"),
      codexModel("gpt-reserve", "GPT Reserve"),
      codexModel("gpt-5.6-sol", "GPT-5.6 Sol"),
      codexModel("gpt-6.2-sol", "GPT-6.2 Sol", { isDefault: true }),
      codexModel("gpt-6.1-sol", "GPT-6.1 Sol"),
      codexModel("gpt-6-sol", "GPT-6 Sol"),
    ]);
    fireEvent.click(await screen.findByRole("button", { name: /选择模型 · GPT-6.2 Sol/u }));
    fireEvent.click(screen.getByRole("button", { name: "自动 GPT-6.2 Sol" }));
    const codex = within(screen.getByRole("region", { name: "Codex" }));
    expect(codex.getAllByRole("button")).toEqual(
      ["GPT-6.2 Sol", "GPT-6.1 Sol", "GPT-6 Sol"].map((name) => codex.getByRole("button", { name })),
    );
    const more = screen.getByRole("button", { name: "更多模型（3）", expanded: false });
    expect(screen.queryByRole("button", { name: "Codex Auto Review" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "GPT Reserve" })).not.toBeInTheDocument();
    fireEvent.click(more);
    expect(more).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "Codex Auto Review" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "GPT Reserve" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "GPT-5.6 Sol" })).toBeInTheDocument();
    fireEvent.click(more);

    const search = screen.getByRole("searchbox");
    fireEvent.change(search, { target: { value: "auto review" } });
    expect(screen.getByRole("button", { name: "Codex Auto Review" })).toBeInTheDocument();
    fireEvent.change(search, { target: { value: "reserve" } });
    expect(screen.queryByRole("button", { name: /更多模型/u })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "GPT Reserve" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /选择模型 · GPT Reserve/u })).toBeInTheDocument();
  });

  it("opens the list with no selected model or with an empty effort catalog", async () => {
    const onOpenSettings = vi.fn();
    const client = renderDraftPicker([], onOpenSettings);
    const picker = screen.getByRole("button", { name: "选择模型" });
    fireEvent.click(picker);
    expect(await screen.findByText("没有匹配的模型")).toBeInTheDocument();
    expect(screen.getByRole("searchbox")).toHaveFocus();
    expect(screen.queryByRole("slider")).not.toBeInTheDocument();
    const setup = await screen.findByRole("region", { name: "需要设置" });
    fireEvent.click(within(setup).getByRole("button", { name: "去设置" }));
    expect(onOpenSettings).toHaveBeenCalledWith("providerAccounts");

    fireEvent.click(picker);
    client.models.mockResolvedValueOnce({
      models: [{ ...native, capabilities: { ...native.capabilities, supportedEfforts: [] } }],
    });
    fireEvent.click(screen.getByRole("button", { name: "刷新目录" }));
    await screen.findByRole("button", { name: "选择模型 · GPT" });
    fireEvent.click(picker);
    fireEvent.click(picker);
    expect(screen.getByRole("searchbox")).toHaveFocus();
    expect(screen.queryByRole("slider")).not.toBeInTheDocument();
  });

  it("searches selectable models and shows their model-specific controls", async () => {
    const client = renderDraftPicker([
      native,
      api,
      { ...api, id: "api-ready", model: "v3", label: "DeepSeek V3", status: "ready", unavailableReason: undefined },
      { ...native, id: "candidate", label: "Codex candidate", status: "candidate", isDefault: false },
      {
        ...native,
        id: "unavailable",
        label: "Codex missing",
        status: "unavailable",
        unavailableReason: "CLI 未安装",
        isDefault: false,
      },
    ]);
    const picker = await screen.findByRole("button", { name: /选择模型 · GPT/u });
    fireEvent.click(picker);
    fireEvent.click(screen.getByRole("button", { name: "自动 GPT" }));
    expect(screen.getByRole("button", { name: "Codex candidate 登录待验证" })).toBeEnabled();
    expect(screen.queryByRole("region", { name: "需要设置" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "去设置" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Codex missing 不可用" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "DeepSeek R1 未配置" })).not.toBeInTheDocument();
    const search = screen.getByRole("searchbox", { name: "搜索模型或提供商" });
    expect(search).toHaveFocus();
    fireEvent.change(search, { target: { value: "Codex missing" } });
    expect(screen.getByText("没有匹配的模型")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "需要设置" })).not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: "DeepSeek" } });
    expect(screen.queryByRole("region", { name: "Codex" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "DeepSeek V3" }));
    expect(picker).toHaveFocus();
    expect(picker).toHaveAccessibleName("选择模型 · DeepSeek V3");
    expect(screen.queryByRole("dialog", { name: "选择模型" })).not.toBeInTheDocument();
    expect(screen.getByText("API 对话 · api.example.test")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /权限/u })).not.toBeInTheDocument();
    fireEvent.click(picker);
    expect(screen.queryByRole("slider", { name: "思考深度" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "返回思考深度" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "DeepSeek V3", pressed: true })).toHaveTextContent("✓");
    fireEvent.pointerDown(screen.getByRole("textbox", { name: "输入消息" }));
    expect(screen.queryByRole("dialog", { name: "选择模型" })).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(client.models).toHaveBeenCalledOnce();
  });

  it("offers CLI and API setup shortcuts until a selectable model becomes available", async () => {
    const missing: DailyChatModelOption = { ...native, status: "unavailable", unavailableReason: "CLI 未安装" };
    const onOpenSettings = vi.fn();
    const client = renderDraftPicker([missing, api], onOpenSettings);
    const picker = screen.getByRole("button", { name: "选择模型" });
    fireEvent.click(picker);
    const setup = within(await screen.findByRole("region", { name: "需要设置" }));
    const codex = within(setup.getByRole("region", { name: "Codex" }));
    const deepseek = within(setup.getByRole("region", { name: "DeepSeek" }));
    expect(codex.getByRole("button", { name: "GPT 不可用" })).toBeDisabled();
    expect(codex.getByText("CLI 未安装")).toBeInTheDocument();
    expect(deepseek.getByRole("button", { name: "DeepSeek R1 未配置" })).toBeDisabled();
    expect(deepseek.getByText("缺少 API Key")).toBeInTheDocument();
    fireEvent.click(codex.getByRole("button", { name: "去设置" }));
    expect(onOpenSettings).toHaveBeenLastCalledWith("agentLaunch");

    fireEvent.click(picker);
    fireEvent.click(within(screen.getByRole("region", { name: "DeepSeek" })).getByRole("button", { name: "去设置" }));
    expect(onOpenSettings).toHaveBeenLastCalledWith("providerAccounts");

    fireEvent.click(picker);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "no matching provider" } });
    expect(screen.getByRole("button", { name: "去设置" })).toBeEnabled();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "" } });
    client.models.mockResolvedValueOnce({ models: [{ ...native, status: "candidate" }, api] });
    fireEvent.click(screen.getByRole("button", { name: "刷新目录" }));
    expect(await screen.findByRole("button", { name: "GPT 登录待验证" })).toBeEnabled();
    expect(screen.queryByRole("region", { name: "DeepSeek" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "需要设置" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "去设置" })).not.toBeInTheDocument();
  });

  it("shows the conversation binding before the catalog loads, in the composer, and preserves promoted links", async () => {
    const target: DailyChatPromotedTarget = {
      kind: "workspace-chat",
      targetId: "target",
      hostId: "local",
      cwd: "/repo",
      label: "项目 A",
      createdAt: "2026-12-01T00:00:00Z",
    };
    localStorage.setItem("moshi-hub.daily-chat.defaults.v1", JSON.stringify({ modelId: api.id, effort: "auto" }));
    const client = mockClient();
    const system: DailyChatModelOption = {
      ...native,
      id: "system",
      label: "GPT System",
      binding: systemBinding,
      isDefault: false,
      capabilities: { ...native.capabilities, supportedEfforts: ["medium"] },
    };
    let finishCatalog!: (result: DailyChatModelsResponse) => void;
    client.models.mockReturnValueOnce(
      new Promise((resolve) => {
        finishCatalog = resolve;
      }),
    );
    const onOpenTarget = vi.fn();
    function View() {
      const dailyChats = useDailyChats(client);
      return (
        <DailyChatWorkspace
          dailyChats={dailyChats}
          language="zh-CN"
          summary={{ ...summary, binding: { ...systemBinding, effort: "high" }, promotedTargets: [target] }}
          takeFocus
          onOpenTarget={onOpenTarget}
          onOpenSettings={() => {}}
        />
      );
    }
    render(<View />);
    expect(screen.getByRole("heading", { name: "已有对话" })).toBeInTheDocument();
    const picker = screen.getByRole("button", { name: "选择模型 · gpt · 思考深度 高" });
    expect(picker.closest(".chat-composer__bar")).toBeInTheDocument();
    expect(await screen.findByText("这是已有回复")).toBeInTheDocument();
    await act(async () => finishCatalog({ models: [native, system] }));
    expect(picker).toHaveAccessibleName("选择模型 · GPT System · 系统默认 · 思考深度 自动");
    expect(screen.getByRole("region", { name: "聊天" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "查看" }));
    expect(onOpenTarget).toHaveBeenCalledWith(target);
    expect(client.models).toHaveBeenCalledOnce();
    expect(client.snapshot).toHaveBeenCalledOnce();
  });

  it("puts the sidebar toggle and renameable title at the start of the header and the actions at the far end", async () => {
    const client = {
      ...mockClient(),
      rename: vi.fn<DailyChatClient["rename"]>().mockResolvedValue(created),
      pin: vi.fn<DailyChatClient["pin"]>().mockResolvedValue(created),
      delete: vi.fn<DailyChatClient["delete"]>().mockResolvedValue({ summaryVersion: 1 }),
    };
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal("confirm", confirm);
    function View({ pinned = false }: { pinned?: boolean }) {
      const dailyChats = useDailyChats(client);
      return (
        <DailyChatWorkspace
          dailyChats={dailyChats}
          language="zh-CN"
          summary={{ ...summary, binding: { ...systemBinding, model: "gpt-6.2-sol" }, permission: "read-only", pinned }}
          sidebarToggle={<button type="button">显示侧栏</button>}
          onOpenSettings={() => {}}
        />
      );
    }
    const { rerender } = render(<View />);
    await screen.findByText("这是已有回复");
    const title = screen.getByRole("button", { name: "已有对话" });
    const header = title.closest("header")!;
    const more = within(header).getByRole("button", { name: "更多操作" });
    expect(within(header).getAllByRole("button")).toEqual([
      within(header).getByRole("button", { name: "显示侧栏" }),
      title,
      more,
    ]);
    expect(header).not.toHaveTextContent(/gpt-6\.2-sol|系统默认|只读|转入项目工作区/u);
    expect(styles).toMatch(/\.daily-chat \.daily-chat__header\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*center;/u);
    expect(styles).toMatch(/\.daily-chat \.daily-chat__more\s*\{\s*margin-inline-start:\s*auto;/u);
    expect(styles).toMatch(
      /\.hub-layout--sidebar-hidden \.daily-chat \.daily-chat__header\s*\{\s*padding-left:\s*var\(--traffic-light-inset, 84px\);/u,
    );

    fireEvent.click(title);
    const field = within(header).getByRole("textbox", { name: "重命名" });
    expect(field).toHaveFocus();
    fireEvent.keyDown(field, { key: "Escape" });
    const openMenu = () => {
      fireEvent.click(more);
      return within(screen.getByRole("menu", { name: "更多操作" }));
    };
    const menu = openMenu();
    expect(menu.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "转入项目工作区…",
      "重命名",
      "置顶",
      "删除",
    ]);
    fireEvent.click(menu.getByRole("menuitem", { name: "转入项目工作区…" }));
    const promote = screen.getByRole("dialog", { name: "转入项目工作区" });
    fireEvent.click(within(promote).getByRole("button", { name: "关闭" }));

    fireEvent.click(openMenu().getByRole("menuitem", { name: "重命名" }));
    const rename = within(header).getByRole("textbox", { name: "重命名" });
    fireEvent.change(rename, { target: { value: "新标题" } });
    await act(async () => {
      fireEvent.keyDown(rename, { key: "Enter" });
    });
    expect(client.rename).toHaveBeenCalledWith({ chatId: summary.id, title: "新标题" });

    fireEvent.click(openMenu().getByRole("menuitem", { name: "置顶" }));
    await waitFor(() => expect(client.pin).toHaveBeenCalledWith({ chatId: summary.id, pinned: true }));
    rerender(<View pinned />);
    fireEvent.click(openMenu().getByRole("menuitem", { name: "取消置顶" }));
    await waitFor(() => expect(client.pin).toHaveBeenLastCalledWith({ chatId: summary.id, pinned: false }));

    fireEvent.click(openMenu().getByRole("menuitem", { name: "删除" }));
    expect(confirm).toHaveBeenCalledWith(
      "删除「已有对话」？这会删除 ELO 内的聊天记录和临时目录。Agent 的原生日志可能仍保留。",
    );
    expect(client.delete).not.toHaveBeenCalled();
    fireEvent.click(openMenu().getByRole("menuitem", { name: "删除" }));
    await waitFor(() => expect(client.delete).toHaveBeenCalledWith({ chatId: summary.id }));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("confirms the current title on Enter without requiring an edit", async () => {
    const { rename } = await renderConversationForRename();

    const editor = openRename();
    await act(async () => {
      fireEvent.keyDown(editor, { key: "Enter" });
    });

    expect(rename).toHaveBeenCalledExactlyOnceWith({ chatId: summary.id, title: summary.title });
    expect(screen.getByRole("heading", { name: summary.title })).toBeInTheDocument();
  });

  it("closes an untouched title on blur and discards an edited title on Escape", async () => {
    const { rename } = await renderConversationForRename();

    fireEvent.blur(openRename());
    expect(screen.getByRole("heading", { name: summary.title })).toBeInTheDocument();
    expect(rename).not.toHaveBeenCalled();

    const editor = openRename();
    fireEvent.change(editor, { target: { value: "手动改名" } });
    fireEvent.keyDown(editor, { key: "Escape" });
    expect(screen.getByRole("heading", { name: summary.title })).toBeInTheDocument();
    expect(rename).not.toHaveBeenCalled();
  });

  it("reflects summary title patches without saving an untouched editor on blur", async () => {
    const { rename, pushPatch } = await renderConversationForRename();

    pushPatch(2, "更新后的标题");
    expect(screen.getByRole("heading", { name: "更新后的标题" })).toBeInTheDocument();

    const editor = openRename("更新后的标题");
    pushPatch(3, "AI 标题");
    expect(editor).toHaveValue("更新后的标题");
    fireEvent.blur(editor);

    expect(rename).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "AI 标题" })).toBeInTheDocument();
  });

  it("dismisses the header actions on outside pointer interaction, Escape, scroll, and resize", async () => {
    const client = mockClient();
    function View() {
      const dailyChats = useDailyChats(client);
      return <DailyChatWorkspace dailyChats={dailyChats} language="en" summary={summary} onOpenSettings={() => {}} />;
    }
    const { container } = render(<View />);
    await screen.findByText("这是已有回复");
    const more = screen.getByRole("button", { name: "More actions" });
    const transcript = container.querySelector(".chat-view__scroll")!;

    fireEvent.click(more);
    const first = screen.getByRole("menuitem", { name: "Move to project workspace…" });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: "ArrowDown" });
    const rename = screen.getByRole("menuitem", { name: "Rename" });
    expect(rename).toHaveFocus();
    fireEvent.keyDown(rename, { key: "Escape" });
    expect(more).toHaveFocus();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    fireEvent.click(more);
    fireEvent.pointerDown(screen.getByRole("textbox"));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    fireEvent.click(more);
    (transcript as HTMLElement).dataset.eloAutoPin = "true";
    fireEvent.scroll(transcript);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    delete (transcript as HTMLElement).dataset.eloAutoPin;
    fireEvent.scroll(transcript);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    fireEvent.click(more);
    fireEvent(window, new Event("resize"));
    expect(more).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("opens ImageLightbox on draft image click with keyboard navigation and focus restoration, and accepts dropped images", async () => {
    mockPreviewUrls();
    const client = mockClient();
    function View() {
      const dailyChats = useDailyChats(client);
      return (
        <DailyChatWorkspace
          dailyChats={dailyChats}
          language="en"
          draftId="drop-lightbox"
          onDraftSent={() => {}}
          onOpenSettings={() => {}}
        />
      );
    }
    const { container } = render(<View />);
    await screen.findByRole("button", { name: /Choose model · GPT/u });
    const composer = container.querySelector<HTMLFormElement>(".daily-chat-draft__composer")!;
    const first = new File(["a"], "alpha.png", { type: "image/png" });
    const second = new File(["b"], "beta.png", { type: "image/png" });

    const transfer = {
      types: ["Files"],
      items: [{ kind: "file", type: "image/png" }],
      files: [first, second],
      dropEffect: "none",
    };
    fireEvent.dragEnter(composer, { dataTransfer: transfer });
    expect(composer).toHaveAttribute("data-drop", "true");
    fireEvent.drop(composer, { dataTransfer: transfer });
    expect(composer).not.toHaveAttribute("data-drop");

    const previewAlpha = await screen.findByRole("button", { name: "Preview image: alpha.png" });
    previewAlpha.focus();
    fireEvent.click(previewAlpha);
    const dialog = screen.getByRole("dialog", { name: "Image preview" });
    expect(within(dialog).getByText("alpha.png")).toBeInTheDocument();
    expect(within(dialog).getByText("1 / 2")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(within(dialog).getByText("beta.png")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Home" });
    expect(within(dialog).getByText("alpha.png")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "End" });
    expect(within(dialog).getByText("beta.png")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Image preview" })).not.toBeInTheDocument();
    expect(previewAlpha).toHaveFocus();
  });

  it("switches an existing conversation to full access without reloading its transcript", async () => {
    const client = {
      ...mockClient(),
      send: vi
        .fn<DailyChatClient["send"]>()
        .mockResolvedValue({ ...created, chat: { ...summary, permission: "full" } }),
    };
    function View({ chat = summary }: { chat?: DailyChatSummary }) {
      const dailyChats = useDailyChats(client);
      return <DailyChatWorkspace dailyChats={dailyChats} language="zh-CN" summary={chat} onOpenSettings={() => {}} />;
    }
    const { rerender } = render(<View />);
    await screen.findByText("这是已有回复");
    const trigger = screen.getByRole("button", { name: "权限 · 按次审批" });
    expect(trigger.closest(".chat-composer__bar")).toBeInTheDocument();
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitemradio", { name: /完全访问/u, checked: false }));
    expect(trigger).toHaveAccessibleName("权限 · 完全访问");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "继续" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(trigger).toBeDisabled();
    await waitFor(() =>
      expect(client.send).toHaveBeenCalledWith({
        chatId: summary.id,
        clientMessageId: expect.any(String),
        text: "继续",
        permission: "full",
      }),
    );
    rerender(<View chat={{ ...summary, permission: "full" }} />);
    expect(trigger).toHaveAccessibleName("权限 · 完全访问");
    rerender(<View chat={{ ...summary, permission: "read-only" }} />);
    expect(trigger).toHaveAccessibleName("权限 · 只读");
    expect(client.snapshot).toHaveBeenCalledOnce();
  });

  it("keeps a pending full access selection out of API messages when switching models", async () => {
    const client = {
      ...mockClient([native, { ...api, status: "ready", unavailableReason: undefined }]),
      send: vi.fn<DailyChatClient["send"]>().mockResolvedValue(created),
    };
    function View() {
      const dailyChats = useDailyChats(client);
      return <DailyChatWorkspace dailyChats={dailyChats} language="en" summary={summary} onOpenSettings={() => {}} />;
    }
    render(<View />);
    await screen.findByText("这是已有回复");
    fireEvent.click(screen.getByRole("button", { name: "Permissions · Approve each time" }));
    const full = screen.getByRole("menuitemradio", { name: /Full access/u });
    expect(full).toHaveTextContent("Run commands and edit files directly without prompts or sandbox.");
    fireEvent.click(full);
    fireEvent.click(screen.getByRole("button", { name: /Choose model · GPT/u }));
    fireEvent.click(screen.getByRole("button", { name: "Auto GPT" }));
    fireEvent.click(screen.getByRole("button", { name: "DeepSeek R1" }));
    expect(screen.queryByRole("button", { name: /Permissions/u })).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Continue" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() =>
      expect(client.send).toHaveBeenCalledWith({
        chatId: summary.id,
        clientMessageId: expect.any(String),
        text: "Continue",
        binding: api.binding,
      }),
    );
  });

  it("opens a legacy conversation on the family and allows replacing its embedded tier", async () => {
    const family: DailyChatModelOption = {
      ...native,
      id: "neon",
      label: "Neon",
      model: "neon",
      provider: "antigravity",
      driver: "antigravity",
      variants: { xhigh: "neon-xhigh" },
      binding: { kind: "cli", provider: "antigravity", accountId: "system", model: "neon" },
      capabilities: { ...native.capabilities, supportedEfforts: ["high", "xhigh"] },
    };
    const client = mockClient([native, family]);
    function View() {
      const dailyChats = useDailyChats(client);
      return (
        <DailyChatWorkspace
          dailyChats={dailyChats}
          language="zh-CN"
          onOpenSettings={() => {}}
          summary={{
            ...summary,
            driver: "antigravity",
            binding: { kind: "cli", provider: "antigravity", model: "neon-xhigh", accountId: "system" },
          }}
        />
      );
    }
    render(<View />);
    await screen.findByText("这是已有回复");
    const picker = await screen.findByRole("button", { name: /选择模型 · Neon.*极高/ });
    fireEvent.click(picker);
    const slider = screen.getByRole("slider", { name: "思考深度" });
    fireEvent.keyDown(slider, { key: "ArrowLeft" });
    expect(picker).toHaveAccessibleName(/Neon.*思考深度 高/);
    expect(JSON.parse(localStorage.getItem("moshi-hub.daily-chat.defaults.v1")!)).toEqual({
      modelId: "neon",
      effort: "high",
    });
  });

  it("sends the conversation's selected model and thinking effort and disables the picker while a turn runs", async () => {
    const alternate = codexModel("gpt-6.2-sol", "GPT-6.2 Sol", {
      binding: { ...systemBinding, model: "gpt-6.2-sol" },
      capabilities: { ...native.capabilities, supportedEfforts: ["medium", "high"] },
    });
    let pushSnapshot!: (patch: DailyChatSnapshotPatch) => void;
    let acceptSend!: (result: DailyChatCreateAndSendResponse) => void;
    const client = {
      ...mockClient([native, alternate]),
      send: vi.fn<DailyChatClient["send"]>().mockReturnValue(
        new Promise((resolve) => {
          acceptSend = resolve;
        }),
      ),
      onDailyChatSnapshotPatch(listener: (patch: DailyChatSnapshotPatch) => void) {
        pushSnapshot = listener;
        return () => {};
      },
    };
    function View({ visible = true }: { visible?: boolean }) {
      const dailyChats = useDailyChats(client);
      return (
        <DailyChatWorkspace
          dailyChats={dailyChats}
          language="zh-CN"
          summary={summary}
          visible={visible}
          onOpenSettings={() => {}}
        />
      );
    }
    const { rerender } = render(<View visible={false} />);
    expect(client.models).not.toHaveBeenCalled();
    rerender(<View />);
    const picker = await screen.findByRole("button", { name: "选择模型 · GPT · 工作账号 · 思考深度 自动" });
    vi.spyOn(picker, "getBoundingClientRect").mockReturnValue(new DOMRect(400, window.innerHeight - 36, 155, 32));
    fireEvent.click(picker);
    expect(screen.getByRole("dialog", { name: "选择模型" })).toHaveStyle({ top: "auto", bottom: "42px" });
    fireEvent.click(screen.getByRole("button", { name: "自动 GPT" }));
    fireEvent.click(screen.getByRole("button", { name: "GPT-6.2 Sol 系统默认" }));
    expect(picker).toHaveAccessibleName("选择模型 · GPT-6.2 Sol · 系统默认 · 思考深度 自动");
    fireEvent.click(picker);
    const slider = screen.getByRole("slider", { name: "思考深度" });
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(slider).toHaveAttribute("aria-valuetext", "中");
    fireEvent.keyDown(slider, { key: "Escape" });
    expect(JSON.parse(localStorage.getItem("moshi-hub.daily-chat.defaults.v1")!)).toEqual({
      modelId: alternate.id,
      effort: "medium",
    });

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "下一条消息" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(picker).toBeDisabled();
    await waitFor(() =>
      expect(client.send).toHaveBeenCalledWith({
        chatId: summary.id,
        clientMessageId: expect.any(String),
        text: "下一条消息",
        binding: { ...alternate.binding, effort: "medium" },
      }),
    );
    expect(client.snapshot).toHaveBeenCalledOnce();

    act(() => pushSnapshot({ chatId: summary.id, snapshotVersion: 2, head: { agent: "codex", status: "working" } }));
    await act(async () => acceptSend(created));
    expect(picker).toBeDisabled();
    act(() => pushSnapshot({ chatId: summary.id, snapshotVersion: 3, head: { agent: "codex", status: "idle" } }));
    expect(picker).toBeEnabled();
    rerender(<View visible={false} />);
    expect(picker).toBeDisabled();
  });

  it("clears the inner keyboard focus ring in both composers and keeps the outer focus border", () => {
    expect(styles).toMatch(
      /\.daily-chat \.chat-composer textarea:focus-visible,\s*\.daily-chat \.daily-chat-draft__composer > textarea:focus-visible\s*\{\s*outline:\s*none;\s*box-shadow:\s*none;/u,
    );
    expect(styles).toMatch(
      /\.daily-chat \.chat-composer:focus-within,\s*\.daily-chat \.new-session__composer:focus-within\s*\{\s*border-color:[^;}]+;/u,
    );
  });

  it("glides the composer from draft to conversation, masks empty flash, and cleans up on timeout, error, and unmount", async () => {
    expect(styles).toMatch(/\.daily-chat\[data-handoff-pending="true"\] \.chat-view__empty\s*\{\s*opacity:\s*0;\s*\}/u);
    const cancel = vi.fn();
    const animate = vi.fn().mockReturnValue({ cancel });
    const originalAnimate = HTMLElement.prototype.animate;
    Object.defineProperty(HTMLElement.prototype, "animate", { configurable: true, writable: true, value: animate });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("daily-chat-draft__composer")) return new DOMRect(0, 220, 640, 120);
      if (this.classList.contains("chat-composer")) return new DOMRect(0, 520, 640, 100);
      return new DOMRect(0, 0, 0, 0);
    });

    try {
      const client = mockClient();
      client.snapshot.mockImplementation(() => new Promise(() => {}));

      function HandoffHarness() {
        const dailyChats = useDailyChats(client);
        const [activeChat, setActiveChat] = useState<DailyChatSummary | null>(null);
        return activeChat ? (
          <DailyChatWorkspace dailyChats={dailyChats} language="zh-CN" summary={activeChat} onOpenSettings={() => {}} />
        ) : (
          <DailyChatWorkspace
            dailyChats={dailyChats}
            language="zh-CN"
            draftId="handoff-draft"
            onDraftSent={(_, result) => setActiveChat(result.chat)}
            onOpenSettings={() => {}}
          />
        );
      }

      const { container, unmount } = render(<HandoffHarness />);
      await screen.findByRole("button", { name: /选择模型 · GPT/u });
      fireEvent.change(screen.getByRole("textbox", { name: "输入消息" }), { target: { value: "开启新对话" } });
      fireEvent.click(screen.getByRole("button", { name: "发送" }));

      await screen.findByRole("heading", { name: "已有对话" });
      const section = container.querySelector<HTMLElement>("section.daily-chat")!;
      expect(section).toHaveAttribute("data-handoff-pending", "true");
      expect(animate).toHaveBeenCalledTimes(1);
      expect(animate).toHaveBeenCalledWith([{ transform: "translateY(-280px)" }, { transform: "translateY(0)" }], {
        duration: 190,
        easing: "cubic-bezier(0.23, 1, 0.32, 1)",
      });

      await waitFor(() => expect(section).not.toHaveAttribute("data-handoff-pending"), { timeout: 600 });
      unmount();
      expect(cancel).toHaveBeenCalledOnce();

      // Immediately cancels data-handoff-pending when snapshot errors out.
      let rejectSnapshot!: (reason: Error) => void;
      const errClient = mockClient();
      errClient.snapshot.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectSnapshot = reject;
          }),
      );
      function ErrorHarness() {
        const dailyChats = useDailyChats(errClient);
        const [activeChat, setActiveChat] = useState<DailyChatSummary | null>(null);
        return activeChat ? (
          <DailyChatWorkspace dailyChats={dailyChats} language="zh-CN" summary={activeChat} onOpenSettings={() => {}} />
        ) : (
          <DailyChatWorkspace
            dailyChats={dailyChats}
            language="zh-CN"
            draftId="handoff-err"
            onDraftSent={(_, result) => setActiveChat(result.chat)}
            onOpenSettings={() => {}}
          />
        );
      }
      const errView = render(<ErrorHarness />);
      await screen.findByRole("button", { name: /选择模型 · GPT/u });
      fireEvent.change(screen.getByRole("textbox", { name: "输入消息" }), { target: { value: "触发错误" } });
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await screen.findByRole("heading", { name: "已有对话" });
      const errSection = errView.container.querySelector<HTMLElement>("section.daily-chat")!;
      expect(errSection).toHaveAttribute("data-handoff-pending", "true");
      await act(async () => {
        rejectSnapshot(new Error("快照失败"));
      });
      expect(errSection).not.toHaveAttribute("data-handoff-pending");
      expect(screen.getByText("快照失败")).toBeInTheDocument();
    } finally {
      Object.defineProperty(HTMLElement.prototype, "animate", {
        configurable: true,
        writable: true,
        value: originalAnimate,
      });
    }
  });

  it.each(["matchMedia", "reduceEffects"] as const)(
    "skips the first-send handoff animation when reduced motion is enabled via %s",
    async (mode) => {
      const animate = vi.fn().mockReturnValue({ cancel: vi.fn() });
      const originalAnimate = HTMLElement.prototype.animate;
      Object.defineProperty(HTMLElement.prototype, "animate", { configurable: true, writable: true, value: animate });
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("daily-chat-draft__composer")) return new DOMRect(0, 220, 640, 120);
        if (this.classList.contains("chat-composer")) return new DOMRect(0, 520, 640, 100);
        return new DOMRect(0, 0, 0, 0);
      });

      if (mode === "matchMedia") {
        vi.stubGlobal(
          "matchMedia",
          vi.fn().mockReturnValue({
            matches: true,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
          }),
        );
      } else {
        document.documentElement.dataset.reduceEffects = "true";
      }

      try {
        const client = mockClient();
        client.snapshot.mockImplementation(() => new Promise(() => {}));

        function HandoffHarness() {
          const dailyChats = useDailyChats(client);
          const [activeChat, setActiveChat] = useState<DailyChatSummary | null>(null);
          return activeChat ? (
            <DailyChatWorkspace
              dailyChats={dailyChats}
              language="zh-CN"
              summary={activeChat}
              onOpenSettings={() => {}}
            />
          ) : (
            <DailyChatWorkspace
              dailyChats={dailyChats}
              language="zh-CN"
              draftId={`reduced-${mode}`}
              onDraftSent={(_, result) => setActiveChat(result.chat)}
              onOpenSettings={() => {}}
            />
          );
        }

        const { container } = render(<HandoffHarness />);
        await screen.findByRole("button", { name: /选择模型 · GPT/u });
        fireEvent.change(screen.getByRole("textbox", { name: "输入消息" }), { target: { value: "无动画发送" } });
        fireEvent.click(screen.getByRole("button", { name: "发送" }));

        await screen.findByRole("heading", { name: "已有对话" });
        const section = container.querySelector<HTMLElement>("section.daily-chat")!;
        expect(animate).not.toHaveBeenCalled();
        expect(section).not.toHaveAttribute("data-handoff-pending");
      } finally {
        Object.defineProperty(HTMLElement.prototype, "animate", {
          configurable: true,
          writable: true,
          value: originalAnimate,
        });
      }
    },
  );

  it("wires data-chat markers and guards Chinese IME keyCode 229 on the draft composer (F22)", async () => {
    const client = mockClient();
    function DraftHarness() {
      const dailyChats = useDailyChats(client);
      return (
        <DailyChatWorkspace
          dailyChats={dailyChats}
          language="zh-CN"
          draftId="ime-draft"
          onDraftSent={() => {}}
          onOpenSettings={() => {}}
        />
      );
    }
    const { container } = render(<DraftHarness />);
    await screen.findByRole("button", { name: /选择模型 · GPT/u });
    const composer = container.querySelector<HTMLTextAreaElement>('[data-chat="composer"]')!;
    expect(composer).toBe(screen.getByRole("textbox", { name: "输入消息" }));
    expect(container.querySelector('[data-chat="send"]')).toBe(screen.getByRole("button", { name: "发送" }));

    fireEvent.change(composer, { target: { value: "中文输入" } });
    fireEvent.keyDown(composer, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(composer, { key: "Enter", isComposing: true });
    expect(client.createAndSend).not.toHaveBeenCalled();
  });
});
