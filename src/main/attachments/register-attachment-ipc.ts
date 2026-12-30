import { BrowserWindow, dialog, type IpcMainInvokeEvent, type OpenDialogOptions } from "electron";
import {
  attachmentChannels as channels, type CancelAttachmentInput, type InspectAttachmentsInput,
  type OpenLocalAttachmentInput, type PickAttachmentsInput, type PickAttachmentsResult,
  type ReadAttachmentPreviewInput, type StageAttachmentInput,
} from "../../shared/attachments";
import type { AttachmentStagingService } from "./AttachmentStagingService";

type Handle = <T>(channel: string, listener: (event: IpcMainInvokeEvent, input: T) => unknown) => void;
type Service = Pick<AttachmentStagingService, "inspectPaths" | "readClipboard" | "stage" | "cancel" | "readPreview" | "openLocal">;

export function registerAttachmentIpc(handle: Handle, service: Service): void {
  handle(channels.pick, async (event, input: PickAttachmentsInput): Promise<PickAttachmentsResult> => {
    if (!["file", "folder", "image"].includes(input?.mode)) throw new Error("附件选择模式无效");
    const parent = BrowserWindow.fromWebContents(event.sender);
    if (!parent) throw new Error("找不到附件选择窗口");
    const options: OpenDialogOptions = {
      properties: [input.mode === "folder" ? "openDirectory" : "openFile", "multiSelections"],
      ...(typeof input.defaultPath === "string" ? { defaultPath: input.defaultPath } : {}),
      ...(input.mode === "image" ? { filters: [{
        name: "图片", extensions: ["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "heic", "heif", "tif", "tiff", "avif", "ico"],
      }] } : {}),
    };
    const { canceled, filePaths } = await dialog.showOpenDialog(parent, options);
    return { canceled, items: canceled ? [] : await service.inspectPaths(filePaths) };
  });
  handle(channels.inspect, (_event, input: InspectAttachmentsInput) => service.inspectPaths(input?.paths));
  handle(channels.readClipboard, () => service.readClipboard());
  handle(channels.stage, (event, input: StageAttachmentInput) => {
    const sender = event.sender;
    const frame = event.senderFrame;
    return service.stage(input, (progress) => {
      if (!sender.isDestroyed() && frame === sender.mainFrame) sender.send(channels.progress, progress);
    });
  });
  handle(channels.cancel, (_event, input: CancelAttachmentInput) => service.cancel(input?.jobId));
  handle(channels.readPreview, (_event, input: ReadAttachmentPreviewInput) => service.readPreview(input?.localPath));
  handle(channels.openLocal, (_event, input: OpenLocalAttachmentInput) => service.openLocal(input?.localPath));
}
