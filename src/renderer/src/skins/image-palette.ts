import { defaultTuning, MAX_IMAGE_URL_LENGTH, SKIN_FORMAT, type SkinPack } from "../../../shared/skins";
import { blend, hex, rgb } from "./skin-art";
import { imageDataUrl, inspectImage, validateAnimation } from "../../../shared/skin-media";
import { openAnimation } from "./animation-player";

export function extractPalette(pixels: Uint8ClampedArray): string[] {
  const buckets = new Map<string, { count: number; sums: number[] }>();
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] < 128) continue;
    const values = [pixels[i], pixels[i + 1], pixels[i + 2]];
    const key = values.map((v) => Math.floor(v / 32)).join(",");
    const bucket = buckets.get(key) ?? { count: 0, sums: [0, 0, 0] };
    bucket.count++; values.forEach((v, j) => { bucket.sums[j] += v; }); buckets.set(key, bucket);
  }
  const colors: string[] = [];
  for (const bucket of [...buckets.values()].sort((a, b) => b.count - a.count)) {
    const color = hex(bucket.sums.map((v) => v / bucket.count));
    if (colors.every((other) => rgb(other).reduce((distance, c, i) => distance + (c - rgb(color)[i]) ** 2, 0) > 1500)) colors.push(color);
    if (colors.length === 5) break;
  }
  if (!colors.length) colors.push("#817092");
  const fallbacks = ["#d8c9f1", "#f1d5ca", "#aad6d1", "#b4cae5", "#e8e4eb"];
  while (colors.length < 5) colors.push(blend(colors[0], fallbacks[colors.length], .55));
  return colors.map((color) => blend(color, "#ffffff", .34));
}

export async function imageToSkin(file: File): Promise<SkinPack> {
  if (file.size > 12 * 1024 * 1024) throw new Error("图片需小于 12 MB，动图需小于 8 MB / Image exceeds import size limit");
  const bytes = new Uint8Array(await file.arrayBuffer());
  // Detect PNG-based APNGs and animated WebP even when the OS supplies an
  // empty/wrong MIME or the filename uses .png instead of .apng.
  const info = inspectImage(bytes);
  if (info.animated) {
    validateAnimation(bytes);
    const decoder = await openAnimation(bytes);
    try {
      const { image } = await decoder.decode({ frameIndex: 0, completeFramesOnly: true });
      try {
        if (image.displayWidth !== info.width || image.displayHeight !== info.height) throw new Error("动画尺寸不一致 / Invalid animation dimensions");
        const { palette, dataUrl: posterUrl } = sampleImage(image, info.width, info.height);
        return { format: SKIN_FORMAT, version: 2, name: themeName(file), base: blend(palette[0], "#10101a", .8), palette,
          source: { kind: "animation", dataUrl: imageDataUrl(bytes, info.mime), posterUrl },
          tuning: { ...defaultTuning, pointerMotion: false } };
      } finally { image.close(); }
    } finally { decoder.close(); }
  }
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    if (!image.naturalWidth || !image.naturalHeight || image.naturalWidth * image.naturalHeight > 40_000_000) {
      throw new Error("图片尺寸过大 / Image exceeds 40 megapixels");
    }
    const { palette, dataUrl } = sampleImage(image, image.naturalWidth, image.naturalHeight);
    return { format: SKIN_FORMAT, version: 1, name: themeName(file),
      base: blend(palette[0], "#10101a", .8), palette, source: { kind: "image", dataUrl }, tuning: { ...defaultTuning } };
  } finally { URL.revokeObjectURL(url); }
}

function themeName(file: File): string { return file.name.replace(/\.[^.]+$/, "").replace(/[\x00-\x1f]/g, "").trim().slice(0, 60) || "My skin"; }
function sampleImage(image: CanvasImageSource, width: number, height: number): { palette: string[]; dataUrl: string } {
  const sample = document.createElement("canvas"); sample.width = 56; sample.height = 56;
  const sampler = sample.getContext("2d", { willReadFrequently: true });
  if (!sampler) throw new Error("Image processing unavailable");
  sampler.drawImage(image, 0, 0, 56, 56);
  const palette = extractPalette(sampler.getImageData(0, 0, 56, 56).data);
  const canvas = document.createElement("canvas");
  const scale = Math.min(1, 1920 / width, 1200 / height);
  canvas.width = Math.max(1, Math.round(width * scale)); canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Image processing unavailable");
  ctx.fillStyle = "#16151c"; ctx.fillRect(0, 0, canvas.width, canvas.height); ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  const dataUrl = canvas.toDataURL("image/jpeg", .88);
  if (dataUrl.length > MAX_IMAGE_URL_LENGTH) throw new Error("图片压缩后仍过大，请换一张图片 / Image is too large");
  return { palette, dataUrl };
}
