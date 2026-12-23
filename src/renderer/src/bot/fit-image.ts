/** Encodes the picture at `scale` of its size as `type`; undefined when it cannot. */
export type ImageEncoder = (scale: number, type: "image/png" | "image/jpeg") => Promise<Blob | undefined>;

/**
 * An image file brought under `limit` bytes, as sharp as it fits: PNG first (screenshots of text
 * stay crisp) for a PNG, then JPEG, then both again at smaller sizes. A file that already fits is
 * returned as it is; undefined when nothing fits or the picture cannot be read.
 */
export async function fitImageFile(file: File, limit: number, encode?: ImageEncoder): Promise<Blob | undefined> {
  if (file.size <= limit) return file;
  const bitmap = encode ? undefined : await decode(file);
  const encoder = encode ?? (bitmap && canvasEncoder(bitmap));
  if (!encoder) return undefined;
  try {
    let scale = 1;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (file.type === "image/png") {
        const png = await encoder(scale, "image/png");
        if (png && png.size <= limit) return png;
      }
      const jpeg = await encoder(scale, "image/jpeg");
      if (jpeg && jpeg.size <= limit) return jpeg;
      // Bytes go with the area, so the side shrinks by the square root of the excess, a little more to be sure.
      scale *= Math.min(0.85, Math.sqrt(limit / Math.max(jpeg?.size ?? limit * 2, 1)) * 0.95);
    }
    return undefined;
  } finally {
    // The decoded picture holds width × height × 4 bytes until it is closed.
    bitmap?.close();
  }
}

/** The file decoded once for every size tried; undefined when it cannot be read. */
async function decode(file: File): Promise<ImageBitmap | undefined> {
  if (typeof createImageBitmap !== "function") return undefined;
  return createImageBitmap(file).catch(() => undefined);
}

/** Draws the picture on a canvas at each scale asked for (a GIF keeps its first frame). */
function canvasEncoder(bitmap: ImageBitmap): ImageEncoder {
  return async (scale, type) => {
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (!context) return undefined;
    // JPEG has no transparency: a transparent screenshot goes on white rather than black.
    if (type === "image/jpeg") {
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, canvas.width, canvas.height);
    }
    context.imageSmoothingQuality = "high";
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob ?? undefined), type, 0.9));
  };
}
