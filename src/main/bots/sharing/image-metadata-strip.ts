// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// After src/main/bots/sharing/png-metadata-strip.ts: a shared picture keeps only what draws it; text,
// EXIF, time and other metadata stay home. Moshi's pictures are PNG, JPEG or WebP, so the same rule
// is kept for each.

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DRAWING_CHUNKS = new Set(["IHDR", "PLTE", "tRNS", "gAMA", "sRGB", "IDAT", "IEND"]);

/** The PNG with every non-drawing chunk dropped; null when it isn't a well-formed PNG. */
export function stripPngMetadata(png: Uint8Array): Buffer | null {
  const bytes = Buffer.from(png);
  if (bytes.length < PNG_SIGNATURE.length || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  const kept: Buffer[] = [PNG_SIGNATURE];
  let offset = PNG_SIGNATURE.length;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) return null;
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    if (DRAWING_CHUNKS.has(type)) kept.push(bytes.subarray(offset, end));
    offset = end;
    if (type === "IEND") return Buffer.concat(kept);
  }
  return null;
}

/**
 * The JPEG with every APPn segment but APP0 (JFIF) and every comment dropped: EXIF (APP1), XMP, ICC
 * notes and makers' blocks. Null when it isn't a well-formed baseline or progressive JPEG.
 */
export function stripJpegMetadata(jpeg: Uint8Array): Buffer | null {
  const bytes = Buffer.from(jpeg);
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const kept: Buffer[] = [bytes.subarray(0, 2)];
  let offset = 2;
  while (offset + 2 <= bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1];
    // Fill bytes between segments.
    if (marker === 0xff) { offset += 1; continue; }
    // Markers without a length.
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { kept.push(bytes.subarray(offset, offset + 2)); offset += 2; continue; }
    if (marker === 0xd9) { kept.push(bytes.subarray(offset, offset + 2)); return Buffer.concat(kept); }
    if (offset + 4 > bytes.length) return null;
    const length = bytes.readUInt16BE(offset + 2);
    if (length < 2 || offset + 2 + length > bytes.length) return null;
    const end = offset + 2 + length;
    if (marker === 0xda) {
      // Start of scan: the entropy-coded data runs to the next marker that isn't a stuffed 0xFF00 or a restart.
      let scan = end;
      while (scan + 1 < bytes.length && !(bytes[scan] === 0xff && bytes[scan + 1] !== 0x00 && !(bytes[scan + 1] >= 0xd0 && bytes[scan + 1] <= 0xd7))) scan += 1;
      if (scan + 1 >= bytes.length) return null;
      kept.push(bytes.subarray(offset, scan));
      offset = scan;
      continue;
    }
    const metadata = (marker >= 0xe1 && marker <= 0xef) || marker === 0xfe;
    if (!metadata) kept.push(bytes.subarray(offset, end));
    offset = end;
  }
  return null;
}

/** The WebP with its EXIF and XMP chunks dropped; null when it isn't a well-formed RIFF WebP. */
export function stripWebpMetadata(webp: Uint8Array): Buffer | null {
  const bytes = Buffer.from(webp);
  if (bytes.length < 12 || bytes.toString("latin1", 0, 4) !== "RIFF" || bytes.toString("latin1", 8, 12) !== "WEBP") return null;
  const chunks: Buffer[] = [];
  let offset = 12;
  let vp8x: Buffer | undefined;
  while (offset + 8 <= bytes.length) {
    const type = bytes.toString("latin1", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const end = offset + 8 + size + (size % 2);
    if (offset + 8 + size > bytes.length) return null;
    const chunk = Buffer.from(bytes.subarray(offset, Math.min(end, bytes.length)));
    if (type === "VP8X") vp8x = chunk;
    if (type !== "EXIF" && type !== "XMP ") chunks.push(chunk);
    offset = end;
  }
  if (offset < bytes.length) return null;
  // VP8X flags say whether EXIF (0x08) and XMP (0x04) are present; both are gone now.
  if (vp8x && vp8x.length > 8) vp8x[8] &= ~0x0c;
  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(body.length + 4, 4);
  header.write("WEBP", 8, "latin1");
  return Buffer.concat([header, body]);
}

export type AvatarImageType = "png" | "jpg" | "webp";

/** A data-URL picture's bytes stripped of metadata, with the type it is; null when it isn't a picture Moshi keeps. */
export function strippedAvatar(dataUrl: string): { type: AvatarImageType; bytes: Buffer } | null {
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/u.exec(dataUrl);
  if (!match) return null;
  const raw = Buffer.from(match[2], "base64");
  if (match[1] === "png") { const bytes = stripPngMetadata(raw); return bytes ? { type: "png", bytes } : null; }
  if (match[1] === "jpeg") { const bytes = stripJpegMetadata(raw); return bytes ? { type: "jpg", bytes } : null; }
  const bytes = stripWebpMetadata(raw);
  return bytes ? { type: "webp", bytes } : null;
}

/** The bytes as a picture of `type`, stripped; null when they aren't one. */
export function strippedImage(type: AvatarImageType, raw: Uint8Array): Buffer | null {
  return type === "png" ? stripPngMetadata(raw) : type === "jpg" ? stripJpegMetadata(raw) : stripWebpMetadata(raw);
}

export function avatarDataUrl(type: AvatarImageType, bytes: Uint8Array): string {
  return `data:image/${type === "jpg" ? "jpeg" : type};base64,${Buffer.from(bytes).toString("base64")}`;
}
