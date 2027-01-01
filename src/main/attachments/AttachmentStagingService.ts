import { lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, parse } from "node:path";
import { nativeImage, shell } from "electron";
import {
  ATTACHMENT_LARGE_FOLDER_BYTES, ATTACHMENT_LARGE_FOLDER_ENTRIES, ATTACHMENT_MAX_ITEMS, classifyAttachment,
  type AttachmentProgressEvent, type CancelAttachmentResult, type InspectedLocalAttachment,
  type OpenLocalAttachmentResult, type ReadAttachmentPreviewResult, type ReadClipboardAttachmentsResult,
  type StageAttachmentInput, type StageAttachmentResult,
} from "../../shared/attachments";
import { coreHostId } from "../../shared/execution-contracts";
import { FLOATING_LOCAL_HOST_ID } from "../../shared/floating-workspace";
import { isLocalHost } from "../../shared/session-keeper";
import type { HostStore } from "../hosts/host-store";
import { readClipboardImageFile, saveLocalImage } from "../terminal/paste-image";
import type { RemoteFileTransferService } from "../workbench/RemoteFileTransferService";
import { scanUploadFolder, type UploadProgress } from "../workbench/remote-folder-upload-stream";
import { finderClipboard } from "./attachment-clipboard";
import { decodeMemoryImage, inlineImage, inspectImage, preview, thumbnail, videoPoster } from "./attachment-media";

interface Dependencies {
  hostStore: Pick<HostStore, "get">;
  fileTransfers: Pick<RemoteFileTransferService, "uploadAttachment">;
  localUser?: string;
  localImageDirectory: string;
}

async function localEntry(path: string) {
  if (typeof path !== "string" || !isAbsolute(path) || /[\0\r\n]/u.test(path) || !basename(path) ||
      [".", ".."].includes(basename(path))) throw new Error("附件需要有效的本地绝对路径");
  const info = await lstat(path.replace(/\/+$/u, ""));
  if (!info.isFile() && !info.isDirectory()) throw new Error("附件必须是普通文件或文件夹，不能是符号链接");
  return info;
}

export class AttachmentStagingService {
  private readonly activeJobs = new Map<string, AbortController>();

  constructor(private readonly deps: Dependencies) {}

  async inspectPaths(paths: string[]): Promise<InspectedLocalAttachment[]> {
    if (!Array.isArray(paths) || paths.length > ATTACHMENT_MAX_ITEMS) throw new Error(`一次最多选择 ${ATTACHMENT_MAX_ITEMS} 个附件`);
    const items: InspectedLocalAttachment[] = [];
    // Decode one image at a time so a large selection cannot hold all decoded bitmaps at once.
    for (const localPath of paths) {
      try {
        items.push(await this.inspectPath(localPath));
      } catch (error) {
        // A stale Finder selection should not discard the other, still readable items.
        if (paths.length === 1 || typeof localPath !== "string") throw error;
        const name = basename(localPath);
        items.push({
          localPath, name, sizeBytes: 0, ...classifyAttachment(name, false),
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return items;
  }

  private async inspectPath(localPath: string): Promise<InspectedLocalAttachment> {
    const info = await localEntry(localPath);
    const name = basename(localPath);
    const item: InspectedLocalAttachment = {
      localPath, name, sizeBytes: info.size, ...classifyAttachment(name, info.isDirectory()),
    };
    if (info.isDirectory()) {
      const { stats, truncated } = await scanUploadFolder(localPath, "inspect");
      const { sizeBytes, entryCount, fileCount, sampleEntries } = stats;
      Object.assign(item, { sizeBytes, entryCount, fileCount, sampleEntries });
      if (truncated) item.largeWarning = "文件夹较大或层级较深，仅统计了部分内容，上传可能需要较长时间。";
      else if (sizeBytes > ATTACHMENT_LARGE_FOLDER_BYTES || entryCount > ATTACHMENT_LARGE_FOLDER_ENTRIES) {
        item.largeWarning = "文件夹超过 200 MB 或 2,000 项，上传可能需要较长时间。";
      }
    } else if (item.kind === "image") {
      Object.assign(item, await inspectImage(localPath, info.size).catch(() => ({})));
    } else if (item.kind === "video") {
      const poster = await videoPoster(localPath).catch(() => undefined);
      if (poster) item.thumbnailDataUrl = poster;
    }
    return item;
  }

  async readClipboard(): Promise<ReadClipboardAttachmentsResult | null> {
    const { paths, snapshot } = await finderClipboard();
    if (paths.length) return { kind: "files", items: await this.inspectPaths(paths) };
    const file = await readClipboardImageFile(snapshot);
    if (!file) return null;
    const name = `clipboard.${file.ext}`;
    const mimeType = file.ext === "jpg" ? "image/jpeg" : "image/png";
    const details = await thumbnail(nativeImage.createFromBuffer(file.data)).catch(() => ({}));
    return {
      kind: "image",
      item: { localPath: "", name, kind: "image", category: "image", mimeType, sizeBytes: file.data.length, ...details },
      imageData: { name, mimeType, data: file.data.toString("base64") },
    };
  }

  cancel(jobId: string): CancelAttachmentResult {
    const job = this.activeJobs.get(jobId);
    if (!job || job.signal.aborted) return { cancelled: false };
    job.abort();
    return { cancelled: true };
  }

  async stage(input: StageAttachmentInput, notify?: (event: AttachmentProgressEvent) => void): Promise<StageAttachmentResult> {
    if (!input || typeof input !== "object") throw new Error("附件暂存请求无效");
    const { jobId, hostId, imageData } = input;
    if (typeof jobId !== "string" || !jobId.trim() || typeof hostId !== "string" || !hostId.trim() ||
        (input.includeInlineImage !== undefined && typeof input.includeInlineImage !== "boolean")) throw new Error("附件暂存请求无效");
    if (this.activeJobs.has(jobId)) throw new Error("附件任务已在进行中");
    const controller = new AbortController();
    const { signal } = controller;
    this.activeJobs.set(jobId, controller);
    let temporary: string | undefined;
    let saved: string | undefined;
    try {
      const local = hostId === coreHostId || hostId === FLOATING_LOCAL_HOST_ID;
      const host = local ? undefined : await this.deps.hostStore.get(hostId);
      signal.throwIfAborted();
      if (!local && !host) throw new Error("找不到附件目标主机");
      const remote = !!host && !isLocalHost(host, this.deps.localUser);
      let path = input.localPath;
      if (!path) {
        if (!imageData) throw new Error("缺少附件路径或图片数据");
        const image = decodeMemoryImage(imageData);
        if (remote) {
          temporary = await mkdtemp(join(tmpdir(), "elo-attachment-"));
          const stem = typeof imageData.name === "string" ? parse(imageData.name).name : "";
          const safe = stem.replace(/[\0\r\n\\/]/gu, "_").slice(0, 60).trim() || "image";
          path = join(temporary, `${safe}.${image.ext}`);
          await writeFile(path, image.data, { mode: 0o600, flag: "wx", signal });
        } else {
          saved = await saveLocalImage(this.deps.localImageDirectory, image);
          path = saved;
        }
      }
      const info = await localEntry(path);
      signal.throwIfAborted();
      const result: StageAttachmentResult = { jobId, hostId, stagedPath: path, remote, sizeBytes: info.size };
      if ((input.includeInlineImage || (remote && !input.localPath)) && classifyAttachment(path, info.isDirectory()).kind === "image") {
        result.inlineImage = await inlineImage(path, info.size, signal);
        signal.throwIfAborted();
      }
      if (!remote) {
        if (info.isDirectory()) Object.assign(result, (await scanUploadFolder(path, "inspect", signal)).stats);
        return result;
      }

      let last = -Infinity;
      const onProgress: UploadProgress = (transferredBytes, totalBytes, processedEntries, totalEntries) => {
        const now = performance.now();
        if (signal.aborted || now - last < 100) return;
        last = now;
        const fraction = totalBytes ? transferredBytes / totalBytes : totalEntries ? processedEntries / totalEntries : 0;
        // 100% is reserved for the atomic publish, after the remote writer has acknowledged the data.
        notify?.({ jobId, transferredBytes, totalBytes, processedEntries, totalEntries, progress: Math.min(99, Math.floor(fraction * 100)) });
      };
      const { remotePath, name: _name, kind: _kind, size, ...stats } =
        await this.deps.fileTransfers.uploadAttachment(host, path, { signal, onProgress });
      signal.throwIfAborted();
      const count = stats.entryCount ?? 1;
      notify?.({ jobId, transferredBytes: size, totalBytes: size, progress: 100, processedEntries: count, totalEntries: count });
      return { ...result, ...stats, stagedPath: remotePath, sizeBytes: size };
    } catch (error) {
      if (saved) await rm(saved, { force: true }).catch(() => undefined);
      if (signal.aborted) throw new Error("附件暂存已取消");
      throw new Error(`附件暂存失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.activeJobs.delete(jobId);
      if (temporary) await rm(temporary, { force: true, recursive: true });
    }
  }

  async readPreview(path: string): Promise<ReadAttachmentPreviewResult> {
    const info = await localEntry(path);
    if (!info.isFile()) throw new Error("只能预览普通文件");
    return preview(path, info.size, classifyAttachment(path, false).mimeType);
  }

  async openLocal(path: string): Promise<OpenLocalAttachmentResult> {
    await localEntry(path);
    const error = await shell.openPath(path);
    if (error) throw new Error(error);
    return { ok: true };
  }
}
