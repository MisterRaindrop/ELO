import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ATTACHMENT_LARGE_FOLDER_BYTES, ATTACHMENT_MAX_INLINE_IMAGE_BYTES, ATTACHMENT_MAX_PREVIEW_BYTES,
} from "../../shared/attachments";
import type { HostRecord } from "../../shared/contracts";
import { coreHostId } from "../../shared/execution-contracts";
import { FLOATING_LOCAL_HOST_ID } from "../../shared/floating-workspace";
import type { RemoteFileTransferService } from "../workbench/RemoteFileTransferService";
import { AttachmentStagingService } from "./AttachmentStagingService";

const electron = vi.hoisted(() => ({
  clipboard: { read: vi.fn(), readBuffer: undefined as ReturnType<typeof vi.fn> | undefined },
  nativeImage: { createFromBuffer: vi.fn() },
  shell: { openPath: vi.fn() },
}));
vi.mock("electron", () => electron);

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const imageData = { name: "shot.png", mimeType: "image/png", data: png.toString("base64") };
const job = { jobId: "job", hostId: "local" };
let root: string;

function fakeImage(width = 800, height = 400) {
  return {
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    resize: vi.fn((size: { width: number; height: number }): unknown => fakeImage(size.width, size.height)),
    toPNG: () => png,
    toJPEG: () => Buffer.from([255, 216, 255]),
  };
}

function fixture() {
  const uploadAttachment = vi.fn<RemoteFileTransferService["uploadAttachment"]>(async (_host, path, options) => {
    const size = (await stat(path)).size;
    for (let n = 0; n <= size; n++) options?.onProgress?.(n, size, 0, 1);
    return { size, name: basename(path), kind: "file", remotePath: "/home/me/.moshi/attachments/b/" + basename(path) };
  });
  const service = new AttachmentStagingService({
    hostStore: { get: async (id) => id === "missing" ? undefined : {
      id, address: "127.0.0.1", sshPort: id === "local" ? 22 : 2222, username: "me",
    } as HostRecord },
    fileTransfers: { uploadAttachment }, localUser: "me", localImageDirectory: join(root, "images"),
  });
  return { service, uploadAttachment };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "elo-staging-"));
  electron.nativeImage.createFromBuffer.mockReturnValue(fakeImage());
  electron.clipboard.read.mockResolvedValue([]);
  electron.clipboard.readBuffer = undefined;
});
afterEach(async () => {
  vi.clearAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe("AttachmentStagingService", () => {
  it.each([coreHostId, FLOATING_LOCAL_HOST_ID])("stages folders and clipboard images on %s without any saved host", async (hostId) => {
    const get = vi.fn();
    const uploadAttachment = vi.fn();
    const service = new AttachmentStagingService({
      hostStore: { get }, fileTransfers: { uploadAttachment }, localImageDirectory: join(root, "images"),
    });
    await writeFile(join(root, "note.txt"), "note");
    expect(await service.stage({ ...job, hostId, localPath: root })).toMatchObject({
      hostId, remote: false, stagedPath: root, entryCount: 1, sampleEntries: ["note.txt"],
    });
    const image = await service.stage({ ...job, hostId, imageData, includeInlineImage: true });
    expect(image).toMatchObject({ hostId, remote: false, inlineImage: { data: imageData.data } });
    expect(await readFile(image.stagedPath)).toEqual(png);
    expect(get).not.toHaveBeenCalled();
    expect(uploadAttachment).not.toHaveBeenCalled();
  });

  it("refers to originals on this Mac and computes folder warnings, samples and filtered sizes", async () => {
    const { service, uploadAttachment } = fixture();
    const dir = join(root, "project");
    await mkdir(dir);
    const large = join(dir, "large.pdf");
    await writeFile(large, "");
    await truncate(large, ATTACHMENT_LARGE_FOLDER_BYTES + 1);
    for (let i = 0; i < 18; i++) await writeFile(join(dir, String(i)), "x");
    await writeFile(join(dir, "._foo"), "ignored");
    await writeFile(join(dir, ".DS_Store"), "ignored");
    await symlink(root, join(dir, "link"));
    await mkdir(join(dir, "empty"));
    const [inspected, pdf] = await service.inspectPaths([dir, large]);
    expect(inspected).toMatchObject({ kind: "folder", entryCount: 20, fileCount: 19, sizeBytes: ATTACHMENT_LARGE_FOLDER_BYTES + 19 });
    expect(inspected.sampleEntries).toHaveLength(16);
    expect(inspected.largeWarning).toContain("200 MB");
    expect(pdf.category).toBe("pdf");
    expect(await service.stage({ ...job, localPath: dir })).toMatchObject({
      remote: false, stagedPath: dir, fileCount: 19, skippedCount: 3, entryCount: 20,
    });
    expect(await service.stage({ ...job, localPath: large })).toMatchObject({ remote: false, stagedPath: large });
    expect(uploadAttachment).not.toHaveBeenCalled();
  });

  it("rejects unsafe paths, invalid data, excessive selections and missing hosts", async () => {
    const { service } = fixture();
    const link = join(root, "link");
    await symlink(root, link);
    for (const path of ["relative", link, link + "/", "/bad\npath"]) {
      await expect(service.inspectPaths([path])).rejects.toThrow();
      await expect(service.stage({ ...job, localPath: path })).rejects.toThrow();
      await expect(service.openLocal(path)).rejects.toThrow();
      await expect(service.readPreview(path)).rejects.toThrow();
    }
    await expect(service.inspectPaths(Array(31).fill(root))).rejects.toThrow("30");
    await expect(service.stage({ ...job, hostId: "missing", imageData })).rejects.toThrow("主机");
    await expect(service.stage({ ...job, imageData: { ...imageData, data: "aGVsbG8=" } })).rejects.toThrow("图片");
    expect(electron.shell.openPath).not.toHaveBeenCalled();
  });

  it("preserves readable files and their order when a mixed selection contains a stale entry", async () => {
    const { service } = fixture();
    const file = join(root, "voice.wav");
    await writeFile(file, "audio");
    const [stale, audio] = await service.inspectPaths([join(root, "gone"), file]);
    expect(stale.error).toBeTruthy();
    expect(audio).toMatchObject({ kind: "audio", sizeBytes: 5 });
    expect(await service.readPreview(file)).toEqual({ mimeType: "audio/wav", dataUrl: "data:audio/wav;base64,YXVkaW8=" });
  });

  it("saves private clipboard files and scales previews without changing originals", async () => {
    const { service } = fixture();
    const staged = await service.stage({ ...job, imageData, includeInlineImage: true });
    expect((await stat(staged.stagedPath)).mode & 0o777).toBe(0o600);
    expect(await readFile(staged.stagedPath)).toEqual(png);
    expect(staged.inlineImage?.data).toBe(imageData.data);
    const full = fakeImage();
    electron.nativeImage.createFromBuffer.mockReturnValueOnce(full);
    const [item] = await service.inspectPaths([staged.stagedPath]);
    expect(item).toMatchObject({ width: 800, height: 400, thumbnailDataUrl: "data:image/png;base64," + imageData.data });
    expect(full.resize).toHaveBeenCalledWith({ width: 240, height: 120, quality: "best" });
    expect(item.thumbnailDataUrl!.length).toBeLessThanOrEqual(48 * 1024);
  });

  it("uploads an untouched original plus a compressed vision copy and throttles progress", async () => {
    const { service, uploadAttachment } = fixture();
    const path = join(root, "large.png");
    await writeFile(path, png);
    await truncate(path, ATTACHMENT_MAX_INLINE_IMAGE_BYTES + 1);
    const notify = vi.fn();
    uploadAttachment.mockImplementationOnce(async (_host, local, options) => {
      expect(local).toBe(path);
      const size = (await stat(local)).size;
      for (let n = 0; n < 50; n++) options?.onProgress?.(n, size, 0, 1);
      return { remotePath: "/home/me/.moshi/attachments/b/large.png", name: "large.png", size, kind: "file" };
    });
    const result = await service.stage({ ...job, hostId: "remote", localPath: path, includeInlineImage: true }, notify);
    expect(result.remote).toBe(true);
    expect(result.sizeBytes).toBeGreaterThan(ATTACHMENT_MAX_INLINE_IMAGE_BYTES);
    expect(Buffer.from(result.inlineImage!.data, "base64").length).toBeLessThanOrEqual(ATTACHMENT_MAX_INLINE_IMAGE_BYTES);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ jobId: "job", progress: 100, transferredBytes: result.sizeBytes }));
    expect((await stat(path)).size).toEqual(result.sizeBytes);
  });

  it("deletes remote image inputs on success, cancellation and errors and permits reuse of the job id", async () => {
    const { service, uploadAttachment } = fixture();
    const input = { ...job, hostId: "remote", imageData };
    uploadAttachment.mockImplementationOnce(async (_host, local, options) => {
      expect(await readFile(local)).toEqual(png);
      await expect(service.stage(input)).rejects.toThrow("进行中");
      expect(service.cancel(job.jobId)).toEqual({ cancelled: true });
      expect(service.cancel(job.jobId)).toEqual({ cancelled: false });
      options?.signal?.throwIfAborted();
      throw new Error("unreachable");
    });
    await expect(service.stage(input)).rejects.toThrow("取消");
    uploadAttachment.mockRejectedValueOnce(new Error("offline"));
    await expect(service.stage(input)).rejects.toThrow("offline");
    expect(await service.stage(input)).toMatchObject({ remote: true, inlineImage: imageData, stagedPath: "/home/me/.moshi/attachments/b/shot.png" });
    for (const [, path] of uploadAttachment.mock.calls) await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(service.cancel(job.jobId)).toEqual({ cancelled: false });
  });

  it.each([true, false])("prefers Finder files/folders over copied icons, deduplicates URLs and drops stale paths (legacy %s)", async (legacy) => {
    const { service } = fixture();
    const one = join(root, "a & b.pdf");
    const two = join(root, "folder");
    const three = join(root, "extra space.txt");
    await writeFile(one, "a");
    await mkdir(two);
    await writeFile(three, "b");
    const xml = `<plist><array><string>${one.replace("&", "&amp;")}</string><string>${two}</string><string>/no/such</string></array></plist>`;
    const urls = [two + "/", three].map((path) => pathToFileURL(path).href).join("\n");
    if (legacy) {
      electron.clipboard.readBuffer = vi.fn(() => Buffer.from(xml));
      electron.clipboard.read.mockReturnValueOnce(urls);
    } else {
      electron.clipboard.read.mockResolvedValueOnce([
        { types: ['electron application/osclipboard;format="NSFilenamesPboardType"', "image/png"], getType: async () => new Blob([xml]) },
        { types: ['electron application/osclipboard;format="public.file-url"'], getType: async () => new Blob([urls]) },
      ]);
    }
    const result = await service.readClipboard();
    expect(result?.kind === "files" && result.items.map((item) => item.localPath)).toEqual([one, two, three]);
    expect(electron.nativeImage.createFromBuffer).not.toHaveBeenCalled();
  });

  it("falls back to legacy clipboard image bytes when Finder lists only stale paths", async () => {
    const { service } = fixture();
    electron.clipboard.readBuffer = vi.fn((type: string) => type === "NSFilenamesPboardType"
      ? Buffer.from("<string>/no/such/item</string>") : type === "public.png" ? png : Buffer.alloc(0));
    electron.clipboard.read.mockReturnValueOnce("");
    expect(await service.readClipboard()).toMatchObject({ kind: "image", imageData: { data: imageData.data } });
  });

  it("falls through to the paste-image decoder for mislabelled JPEG and handles no image", async () => {
    const { service } = fixture();
    const bytes = Buffer.from([255, 216, 255, 1]);
    electron.clipboard.read.mockResolvedValueOnce([{ types: ["image/png"], getType: async () => new Blob([bytes]) }]);
    expect(await service.readClipboard()).toMatchObject({
      kind: "image", imageData: { data: bytes.toString("base64"), mimeType: "image/jpeg" },
      item: { kind: "image", thumbnailDataUrl: expect.stringContaining("data:image/") },
    });
    expect(await service.readClipboard()).toBeNull();
  });

  it.runIf(process.platform === "darwin")("decodes binary Finder plists and uses the real sips fallback when Electron rejects TIFF", async () => {
    const exec = promisify(execFile);
    const { service } = fixture();
    const source = join(root, "input.png");
    const path = join(root, "example.tiff");
    await writeFile(source, png);
    await exec("/usr/bin/sips", ["-s", "format", "tiff", source, "--out", path]);
    const plist = join(root, "paths.plist");
    await writeFile(plist, JSON.stringify([path]));
    await exec("/usr/bin/plutil", ["-convert", "binary1", plist]);
    const data = await readFile(plist);
    electron.clipboard.read.mockResolvedValueOnce([{ types: ["NSFilenamesPboardType"], getType: async () => new Blob([data]) }]);
    electron.nativeImage.createFromBuffer.mockReturnValueOnce({ isEmpty: () => true });
    const inspected = await service.readClipboard();
    expect(inspected).toMatchObject({ kind: "files", items: [{ localPath: path, width: 1, height: 1 }] });
    electron.nativeImage.createFromBuffer.mockReturnValueOnce({ isEmpty: () => true });
    const preview = await service.readPreview(path);
    expect(preview.mimeType).toBe("image/png");
    expect(preview.dataUrl).toMatch(/^data:image\/png;base64,iVBOR/u);
  });

  it("caps previews, converts TIFF and opens files/folders only via validated paths", async () => {
    const { service } = fixture();
    const pdf = join(root, "a.pdf");
    await writeFile(pdf, "pdf");
    expect(await service.readPreview(pdf)).toEqual({ dataUrl: "data:application/pdf;base64,cGRm", mimeType: "application/pdf" });
    await truncate(pdf, ATTACHMENT_MAX_PREVIEW_BYTES + 1);
    expect(await service.readPreview(pdf)).toEqual({ tooLarge: true, mimeType: "application/pdf" });
    const path = join(root, "a.tiff");
    await writeFile(path, "II*\0");
    expect(await service.readPreview(path)).toEqual({ dataUrl: "data:image/png;base64," + imageData.data, mimeType: "image/png" });
    electron.shell.openPath.mockResolvedValueOnce("");
    expect(await service.openLocal(root)).toEqual({ ok: true });
    expect(electron.shell.openPath).toHaveBeenCalledWith(root);
    await expect(service.readPreview(root)).rejects.toThrow("普通文件");
  });
});
