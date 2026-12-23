// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { fitImageFile, type ImageEncoder } from "./fit-image";

const MB = 1024 * 1024;

/** A file that reports `bytes` without holding them. */
const file = (bytes: number, type: string): File => {
  const value = new File([], "pasted", { type });
  Object.defineProperty(value, "size", { value: bytes });
  return value;
};

/** Encodings that weigh `png` / `jpeg` bytes at full size, shrinking with the area. */
const encoder = (png: number, jpeg: number) => vi.fn<ImageEncoder>(async (scale, type) => {
  const blob = new Blob([], { type });
  Object.defineProperty(blob, "size", { value: Math.round((type === "image/png" ? png : jpeg) * scale * scale) });
  return blob;
});

describe("fitImageFile", () => {
  it("keeps an image that already fits as it is", async () => {
    const pasted = file(2 * MB, "image/png");
    const encode = encoder(1, 1);
    await expect(fitImageFile(pasted, 5 * MB, encode)).resolves.toBe(pasted);
    expect(encode).not.toHaveBeenCalled();
  });

  it("shrinks a large screenshot as a PNG while that fits, before turning to JPEG", async () => {
    const fitted = await fitImageFile(file(8 * MB, "image/png"), 5 * MB, encoder(8 * MB, 3 * MB));
    // JPEG would fit at full size, but the PNG is tried first at each size: none at 1, so JPEG wins there.
    expect(fitted?.type).toBe("image/jpeg");

    const crisp = await fitImageFile(file(6 * MB, "image/png"), 5 * MB, encoder(6 * MB, 6 * MB));
    expect(crisp?.type).toBe("image/png");
    expect(crisp!.size).toBeLessThanOrEqual(5 * MB);
  });

  it("goes straight to JPEG for a photo, and gives up when nothing fits", async () => {
    const encode = encoder(40 * MB, 20 * MB);
    const fitted = await fitImageFile(file(20 * MB, "image/jpeg"), 5 * MB, encode);
    expect(fitted?.type).toBe("image/jpeg");
    expect(fitted!.size).toBeLessThanOrEqual(5 * MB);
    expect(encode.mock.calls.every(([, type]) => type === "image/jpeg")).toBe(true);

    await expect(fitImageFile(file(20 * MB, "image/jpeg"), 5 * MB, async () => undefined)).resolves.toBeUndefined();
  });

  it("frees the decoded picture once it is done, whatever the outcome", async () => {
    const close = vi.fn();
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 4000, height: 3000, close })));
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    try {
      await expect(fitImageFile(file(8 * MB, "image/png"), 5 * MB)).resolves.toBeUndefined();
      expect(close).toHaveBeenCalledOnce();
    } finally {
      getContext.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
