import { readFile, stat } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";

const electronMock = vi.hoisted(() => ({ read: vi.fn(), createFromBuffer: vi.fn() }));
vi.mock("electron", () => ({
  clipboard: { read: electronMock.read },
  nativeImage: { createFromBuffer: electronMock.createFromBuffer },
}));

import { fitImage, localImageDirectory, pasteTerminalImage, readClipboardImage, saveLocalImage, stageImageBytes } from "./paste-image";

const MB = 1024 * 1024;

/** Real bytes when they could be uploaded; only a length for sizes no test writes out. */
const encoded = (bytes: number): Buffer => bytes <= 64 * MB ? Buffer.alloc(Math.round(bytes)) : { length: Math.round(bytes) } as Buffer;

/**
 * A stand-in NativeImage whose PNG and JPEG weigh `png` and `jpeg` bytes per pixel at whatever
 * size it is; `encodes` counts the encodings made at every size.
 */
function fakeImage(width: number, height: number, png: number, jpeg: number, encodes = { png: 0, jpeg: 0 }) {
  const image = {
    encodes,
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    resize: vi.fn(({ width: w, height: h }: { width: number; height: number }) => fakeImage(w, h, png, jpeg, encodes)),
    toPNG: () => { encodes.png += 1; return encoded(width * height * png); },
    toJPEG: () => { encodes.jpeg += 1; return encoded(width * height * jpeg); },
  };
  return image;
}

const host = { id: "host-1" } as HostRecord;

describe("terminal clipboard image transfer", () => {
  it("uploads the actual PNG bytes and removes the local staging file", async () => {
    const png = Buffer.from("png clipboard bytes");
    electronMock.read.mockResolvedValueOnce([{
      types: ["image/png"],
      getType: async () => new Blob([png], { type: "image/png" }),
    }]);
    let localPath = "";
    const upload = vi.fn(async (_host: HostRecord, path: string, directory: string) => {
      localPath = path;
      expect(directory).toBe("/tmp");
      expect(await readFile(path)).toEqual(png);
      return { remotePath: "/tmp/image-123.png" };
    });

    await expect(pasteTerminalImage(host, { upload } as never)).resolves.toBe("/tmp/image-123.png");
    expect(upload).toHaveBeenCalledOnce();
    await expect(stat(localPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps an image for a terminal on this Mac as a private local file, without uploading", async () => {
    const { mkdtemp, rm, readdir, utimes, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = await mkdtemp(join(tmpdir(), "zzimg-"));
    try {
      const directory = join(root, "terminal-images");
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
      electronMock.read.mockResolvedValue([{ types: ["image/png"], getType: async () => new Blob([png], { type: "image/png" }) }]);
      const upload = vi.fn();
      const path = await pasteTerminalImage(host, { upload } as never, { directory });
      expect(upload).not.toHaveBeenCalled();
      const escapedDir = directory.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      expect(path).toMatch(new RegExp(`^${escapedDir}[/\\\\]image-[0-9a-f-]+\\.png$`, "u"));
      expect(await readFile(path!)).toEqual(png);
      if (process.platform !== "win32") {
        expect((await stat(path!)).mode & 0o777).toBe(0o600);
        expect((await stat(directory)).mode & 0o777).toBe(0o700);
      }
      // A day-old image goes on the next paste.
      const old = join(directory, "image-00000000-0000-0000-0000-000000000000.png");
      await writeFile(old, "x");
      await utimes(old, new Date(0), new Date(0));
      await pasteTerminalImage(host, { upload } as never, { directory });
      expect(await readdir(directory)).not.toContain("image-00000000-0000-0000-0000-000000000000.png");
      expect(await readdir(directory)).toHaveLength(2);
    } finally {
      electronMock.read.mockReset();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps local images under the temporary directory, per profile and user, and only in a directory of this user", async () => {
    const { lstat: lstatOf, mkdtemp, rm, symlink } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    expect(localImageDirectory("moshi-hub-dev", "/var/folders/x/T", 501)).toBe(join("/var/folders/x/T", "moshi-hub-dev-images-501"));
    expect(localImageDirectory("moshi-hub")).not.toMatch(/\s/u);
    const root = await mkdtemp(join(tmpdir(), "zzimg-"));
    try {
      const png = { data: Buffer.from([1]), ext: "png" as const };
      // A link where the directory should be is refused, not followed.
      await symlink(root, join(root, "link"));
      await expect(saveLocalImage(join(root, "link"), png)).rejects.toThrow("不属于当前用户");
      const saved = await saveLocalImage(join(root, "own"), png);
      if (process.platform !== "win32") expect((await lstatOf(join(root, "own"))).mode & 0o777).toBe(0o700);
      expect(saved.startsWith(join(root, "own", "image-"))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not upload when the clipboard has only text", async () => {
    electronMock.read.mockResolvedValueOnce([{ types: ["text/plain"] }]);
    const upload = vi.fn();

    await expect(pasteTerminalImage(host, { upload } as never)).resolves.toBeNull();
    expect(upload).not.toHaveBeenCalled();
  });

  it("removes the local staging file after an upload error", async () => {
    electronMock.read.mockResolvedValueOnce([{
      types: ["image/png"],
      getType: async () => new Blob([Buffer.from("png")], { type: "image/png" }),
    }]);
    let localPath = "";
    const upload = vi.fn(async (_host: HostRecord, path: string) => {
      localPath = path;
      throw new Error("remote unavailable");
    });

    await expect(pasteTerminalImage(host, { upload } as never)).rejects.toThrow("remote unavailable");
    await expect(stat(localPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("uploads a JPEG as it is instead of growing it into a PNG", async () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]);
    electronMock.read.mockResolvedValueOnce([{
      types: ["image/jpeg"],
      getType: async () => new Blob([jpeg], { type: "image/jpeg" }),
    }]);
    const upload = vi.fn(async (_host: HostRecord, path: string) => {
      expect(path.endsWith(".jpg")).toBe(true);
      expect(await readFile(path)).toEqual(jpeg);
      return { remotePath: "/tmp/image-1.jpg" };
    });

    await expect(pasteTerminalImage(host, { upload } as never)).resolves.toBe("/tmp/image-1.jpg");
    expect(electronMock.createFromBuffer).not.toHaveBeenCalled();
  });

  it("reads a WeChat image from the raw pasteboard bytes when Electron decodes the mislabelled PNG as empty", async () => {
    // WeChat puts JPEG bytes under public.png: image/png comes back empty, the raw formats do not.
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 9]);
    const blobs: Record<string, Blob> = {
      "image/png": new Blob([]),
      'electron application/osclipboard;format="NeXT TIFF v4.0 pasteboard type"': new Blob([Buffer.from("II*\0tiff")]),
      'electron application/osclipboard;format="Apple PNG pasteboard type"': new Blob([jpeg]),
    };
    electronMock.read.mockResolvedValueOnce([{
      types: ["image/png", "electron application/findtext", ...Object.keys(blobs).slice(1)],
      getType: async (type: string) => blobs[type],
    }]);
    const upload = vi.fn(async (_host: HostRecord, path: string) => {
      expect(path.endsWith(".jpg")).toBe(true);
      expect(await readFile(path)).toEqual(jpeg);
      return { remotePath: "/tmp/image-3.jpg" };
    });

    await expect(pasteTerminalImage(host, { upload } as never)).resolves.toBe("/tmp/image-3.jpg");
  });

  it("goes on to the next format when one cannot be read", async () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 7]);
    electronMock.read.mockResolvedValueOnce([{
      types: ["image/png", 'electron application/osclipboard;format="public.jpeg"'],
      getType: async (type: string) => {
        if (type === "image/png") throw new Error("unsupported");
        return new Blob([jpeg]);
      },
    }]);
    const upload = vi.fn(async () => ({ remotePath: "/tmp/image-4.jpg" }));
    await expect(pasteTerminalImage(host, { upload } as never)).resolves.toBe("/tmp/image-4.jpg");
  });

  it("still says the image is empty when no format has bytes", async () => {
    electronMock.read.mockResolvedValueOnce([{ types: ["image/png"], getType: async () => new Blob([]) }]);
    await expect(pasteTerminalImage(host, { upload: vi.fn() } as never)).rejects.toThrow("剪贴板里的图片是空的");
  });

  it("shrinks a clipboard image over 20 MB until it fits, instead of refusing it", async () => {
    // 6000×4000 at 1 byte/pixel as PNG (24 MB) and 0.5 as JPEG (12 MB): JPEG at full size fits.
    electronMock.createFromBuffer.mockReturnValueOnce(fakeImage(6000, 4000, 1, 0.5));
    electronMock.read.mockResolvedValueOnce([{
      types: ["image/png"],
      getType: async () => new Blob([Buffer.alloc(21 * MB)], { type: "image/png" }),
    }]);
    const upload = vi.fn(async (_host: HostRecord, path: string) => {
      expect(path.endsWith(".jpg")).toBe(true);
      expect((await stat(path)).size).toBeLessThanOrEqual(20 * MB);
      return { remotePath: "/tmp/image-2.jpg" };
    });

    await expect(pasteTerminalImage(host, { upload } as never)).resolves.toBe("/tmp/image-2.jpg");
  });

  it("tries the sharper PNG before JPEG at each size, shrinking until one fits, and says so when nothing does", async () => {
    // A screenshot whose PNG fits once it is a little smaller, while JPEG would never be needed.
    const screenshot = fakeImage(8000, 8000, 0.4, 0.39);
    const fitted = await fitImage(screenshot as never, 20 * MB);
    expect(fitted?.ext).toBe("png");
    expect(fitted!.data.length).toBeLessThanOrEqual(20 * MB);
    expect(screenshot.resize).toHaveBeenCalled();

    const photo = fakeImage(8000, 8000, 1, 0.5);
    expect(await fitImage(photo as never, 20 * MB)).toMatchObject({ ext: "jpg" });

    expect(await fitImage(fakeImage(10, 10, 1e12, 1e12) as never, 20 * MB)).toBeUndefined();
  });

  it("does not encode a PNG it knows cannot fit, so a big screenshot costs one or two encodings", async () => {
    // The source PNG is 24 MB: no full-size PNG is made, and the 12 MB JPEG is the only encoding.
    const photo = fakeImage(6000, 4000, 1, 0.5);
    expect(await fitImage(photo as never, 20 * MB, 24 * MB)).toMatchObject({ ext: "jpg" });
    expect(photo.encodes).toEqual({ png: 0, jpeg: 1 });

    // A 60 MB PNG whose 30 MB JPEG does not fit either: one smaller JPEG then does.
    const huge = fakeImage(10000, 6000, 1, 0.5);
    expect(await fitImage(huge as never, 20 * MB, 60 * MB)).toMatchObject({ ext: "jpg" });
    expect(huge.encodes).toEqual({ png: 0, jpeg: 2 });
  });

  it("reads a clipboard image as base64 PNG/JPEG for renderer composers, or null when absent", async () => {
    electronMock.read.mockResolvedValueOnce([{ types: ["text/plain"] }]);
    await expect(readClipboardImage()).resolves.toBeNull();

    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
    electronMock.read.mockResolvedValueOnce([{
      types: ["image/png", 'electron application/osclipboard;format="Apple PNG pasteboard type"'],
      getType: async (type: string) => type === "image/png" ? new Blob([]) : new Blob([jpeg]),
    }]);
    await expect(readClipboardImage()).resolves.toEqual({
      mimeType: "image/jpeg",
      data: jpeg.toString("base64"),
    });
  });

  it.runIf(process.platform === "darwin")("decodes raw TIFF bytes via macOS sips when Electron nativeImage cannot decode TIFF", async () => {
    // Minimal baseline 2x2 uncompressed RGB TIFF (little-endian).
    const tiff = Buffer.alloc(140);
    tiff.write("II", 0, "ascii");
    tiff.writeUInt16LE(42, 2);
    tiff.writeUInt32LE(8, 4); // IFD offset
    tiff.writeUInt16LE(9, 8); // 9 IFD entries
    const writeEntry = (index: number, tag: number, type: number, count: number, value: number) => {
      const offset = 10 + index * 12;
      tiff.writeUInt16LE(tag, offset);
      tiff.writeUInt16LE(type, offset + 2);
      tiff.writeUInt32LE(count, offset + 4);
      if (type === 3 && count === 1) tiff.writeUInt16LE(value, offset + 8);
      else tiff.writeUInt32LE(value, offset + 8);
    };
    writeEntry(0, 256, 3, 1, 2); // ImageWidth
    writeEntry(1, 257, 3, 1, 2); // ImageLength
    writeEntry(2, 258, 3, 3, 122); // BitsPerSample offset
    writeEntry(3, 259, 3, 1, 1); // Compression: none
    writeEntry(4, 262, 3, 1, 2); // PhotometricInterpretation: RGB
    writeEntry(5, 273, 4, 1, 128); // StripOffsets
    writeEntry(6, 277, 3, 1, 3); // SamplesPerPixel
    writeEntry(7, 278, 3, 1, 2); // RowsPerStrip
    writeEntry(8, 279, 4, 1, 12); // StripByteCounts
    tiff.writeUInt32LE(0, 118); // Next IFD
    tiff.writeUInt16LE(8, 122);
    tiff.writeUInt16LE(8, 124);
    tiff.writeUInt16LE(8, 126);
    Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255]).copy(tiff, 128);

    const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    electronMock.createFromBuffer.mockReturnValue({ isEmpty: () => true });
    electronMock.read.mockResolvedValueOnce([{
      types: ['electron application/osclipboard;format="public.tiff"'],
      getType: async () => new Blob([tiff]),
    }]);
    const uploadedBytes: Buffer[] = [];
    const upload = vi.fn(async (_host: HostRecord, path: string) => {
      expect(path.endsWith(".png")).toBe(true);
      uploadedBytes.push(await readFile(path));
      return { remotePath: "/tmp/image-tiff.png" };
    });

    await expect(pasteTerminalImage(host, { upload } as never)).resolves.toBe("/tmp/image-tiff.png");
    expect(uploadedBytes.at(-1)?.subarray(0, 8)).toEqual(pngMagic);

    await expect(stageImageBytes(host, { upload } as never, tiff)).resolves.toBe("/tmp/image-tiff.png");
    expect(uploadedBytes).toHaveLength(2);
    expect(uploadedBytes.at(-1)?.subarray(0, 8)).toEqual(pngMagic);
  });
});
