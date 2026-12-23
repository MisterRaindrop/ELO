// Container inspection only, never an image decoder. Run before handing
// untrusted bytes to Chromium, in both the renderer and the IPC boundary.
export const MAX_ANIMATION_BYTES = 8 * 1024 * 1024;
export const MAX_ANIMATION_URL_LENGTH = Math.ceil(MAX_ANIMATION_BYTES / 3) * 4 + 64;
export const MAX_LIBRARY_ANIMATION_BYTES = 16 * 1024 * 1024;
export const MAX_ANIMATION_FRAMES = 300;
export const MAX_ANIMATION_PIXELS = 64_000_000;
export interface ImageInfo {
  mime: "image/gif" | "image/png" | "image/webp" | "image/jpeg";
  width: number;
  height: number;
  frames: number;
  animated: boolean;
}
const invalid = (): never => { throw new Error("图片结构损坏或格式不受支持 / Invalid image container"); };

export function inspectImage(bytes: Uint8Array): ImageInfo {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const need = (offset: number, size: number): void => { if (offset < 0 || size < 0 || offset + size > bytes.length) invalid(); };
  const u16 = (at: number): number => { need(at, 2); return view.getUint16(at, true); };
  const u32 = (at: number, little = false): number => { need(at, 4); return view.getUint32(at, little); };
  const u24 = (at: number): number => { need(at, 3); return bytes[at] + bytes[at + 1] * 256 + bytes[at + 2] * 65536; };
  const text = (at: number, count: number): string => { need(at, count); return String.fromCharCode(...bytes.subarray(at, at + count)); };
  const area = (w: number, h: number): void => { if (!w || !h || w * h > 40_000_000) invalid(); };
  const frame = (x: number, y: number, w: number, h: number, width: number, height: number): void => {
    area(w, h); if (x + w > width || y + h > height) invalid();
  };
  need(0, 3);
  // JPEG stays on the existing static-image path; dimensions are checked
  // after browser decode there and again by nativeImage on native import.
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return { mime: "image/jpeg", width: 0, height: 0, frames: 1, animated: false };
  need(0, 12);
  if (text(0, 6) === "GIF87a" || text(0, 6) === "GIF89a") {
    need(0, 13);
    const width = u16(6), height = u16(8); area(width, height);
    let at = 13 + (bytes[10] & 128 ? 3 * 2 ** ((bytes[10] & 7) + 1) : 0), frames = 0;
    const blocks = (): void => {
      for (;;) { need(at, 1); const n = bytes[at++]; need(at, n); at += n; if (!n) return; }
    };
    while (at < bytes.length) {
      const kind = bytes[at++];
      if (kind === 0x3b) {
        if (!frames || at !== bytes.length) invalid();
        return { mime: "image/gif", width, height, frames, animated: frames > 1 };
      }
      if (kind === 0x21) { need(at, 1); at++; blocks(); }
      else if (kind === 0x2c) {
        need(at, 9); frame(u16(at), u16(at + 2), u16(at + 4), u16(at + 6), width, height);
        const packed = bytes[at + 8]; at += 9;
        if (packed & 128) at += 3 * 2 ** ((packed & 7) + 1);
        need(at, 1); if (bytes[at] < 2 || bytes[at] > 8) invalid(); at++; blocks(); frames++;
        if (frames > MAX_ANIMATION_FRAMES) throw new Error("动图最多支持 300 帧 / Animation exceeds 300 frames");
      } else invalid();
    }
    return invalid();
  }
  if (text(0, 8) === "\x89PNG\r\n\x1a\n") {
    let at = 8, width = 0, height = 0, declared = 0, frames = 0, pixels = false;
    while (at < bytes.length) {
      need(at, 12); const length = u32(at), kind = text(at + 4, 4), data = at + 8;
      need(at, length + 12);
      if (at === 8 && kind !== "IHDR") invalid();
      if (kind === "IHDR") {
        if (at !== 8 || length !== 13) invalid();
        width = u32(data); height = u32(data + 4); area(width, height);
      } else if (kind === "acTL") {
        if (declared || pixels || length !== 8) invalid();
        declared = u32(data); if (!declared || declared > MAX_ANIMATION_FRAMES) invalid();
      } else if (kind === "fcTL") {
        if (!declared || length !== 26) invalid(); frames++;
        frame(u32(data + 12), u32(data + 16), u32(data + 4), u32(data + 8), width, height);
      } else if (kind === "IDAT") pixels = true;
      else if (kind === "fdAT" && (!declared || !frames || length < 4)) invalid();
      at += length + 12;
      if (kind === "IEND") {
        if (length || at !== bytes.length || !pixels || frames !== declared) invalid();
        return { mime: "image/png", width, height, frames: frames || 1, animated: declared > 0 };
      }
    }
    return invalid();
  }
  if (text(0, 4) === "RIFF" && text(8, 4) === "WEBP") {
    if (u32(4, true) + 8 !== bytes.length) invalid();
    let at = 12, width = 0, height = 0, frames = 0, animated = false, animationHeader = false, pixels = false;
    const codecSize = (kind: string, data: number, length: number): [number, number] => {
      if (kind === "VP8L") {
        if (length < 5 || bytes[data] !== 0x2f) invalid();
        const bits = u32(data + 1, true);
        return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
      }
      if (length < 10 || text(data + 3, 3) !== "\x9d\x01\x2a") invalid();
      return [u16(data + 6) & 0x3fff, u16(data + 8) & 0x3fff];
    };
    while (at < bytes.length) {
      need(at, 8); const kind = text(at, 4), length = u32(at + 4, true), data = at + 8;
      need(at, length + 8 + (length & 1));
      if (kind === "VP8X") {
        if (at !== 12 || length !== 10) invalid();
        animated = !!(bytes[data] & 2); width = u24(data + 4) + 1; height = u24(data + 7) + 1; area(width, height);
      } else if (kind === "ANIM") {
        if (!animated || animationHeader || length !== 6) invalid(); animationHeader = true;
      } else if (kind === "ANMF") {
        if (!animationHeader || length < 24) invalid();
        const w = u24(data + 6) + 1, h = u24(data + 9) + 1;
        frame(u24(data) * 2, u24(data + 3) * 2, w, h, width, height); frames++;
        // Do not trust the outer canvas/ANMF headers alone: compressed frame
        // headers must agree, otherwise a tiny declaration could hide a bomb.
        let part = data + 16, found = false;
        while (part < data + length) {
          if (part + 8 > data + length) invalid();
          const code = text(part, 4), size = u32(part + 4, true);
          if (part + 8 + size + (size & 1) > data + length) invalid();
          if (code === "VP8 " || code === "VP8L") {
            const [cw, ch] = codecSize(code, part + 8, size);
            if (found || cw !== w || ch !== h) invalid(); found = true;
          }
          part += 8 + size + (size & 1);
        }
        if (!found) invalid();
      } else if (kind === "VP8 " || kind === "VP8L") {
        const [w, h] = codecSize(kind, data, length); area(w, h);
        if (animated || pixels || (width && (width !== w || height !== h))) invalid();
        width = w; height = h; pixels = true;
      }
      at += length + 8 + (length & 1);
    }
    if (animated ? !frames : !pixels) invalid();
    return { mime: "image/webp", width, height, frames: frames || 1, animated };
  }
  return invalid();
}

export function validateAnimation(bytes: Uint8Array): ImageInfo {
  if (bytes.byteLength > MAX_ANIMATION_BYTES) throw new Error("动图需小于 8 MB / Animation exceeds 8 MB");
  const info = inspectImage(bytes);
  if (!info.animated) throw new Error("文件不是动图 / Not an animated image");
  if (info.width > 1920 || info.height > 1200 || info.frames > MAX_ANIMATION_FRAMES || info.width * info.height * info.frames > MAX_ANIMATION_PIXELS) {
    throw new Error("动图解码量过大，请缩小尺寸或减少帧数（最大 1920×1200、300 帧、累计 6400 万像素）/ Animation exceeds the decode budget");
  }
  return info;
}

export function animationBytes(dataUrl: string): Uint8Array<ArrayBuffer> {
  if (dataUrl.length > MAX_ANIMATION_URL_LENGTH) throw new Error("动图需小于 8 MB / Animation exceeds 8 MB");
  const match = /^data:(image\/(?:gif|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!match || match[2].length % 4) return invalid();
  let raw: string;
  try { raw = atob(match[2]); } catch { return invalid(); }
  const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
  const info = validateAnimation(bytes);
  if (info.mime !== match[1]) return invalid();
  return bytes;
}

export function imageDataUrl(bytes: Uint8Array, mime: ImageInfo["mime"]): string {
  let raw = "";
  for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return `data:${mime};base64,${btoa(raw)}`;
}
