import { drawSkinArtwork, type ArtworkRequest } from "./skin-art";

self.onmessage = async ({ data: { kind, width } }: MessageEvent<ArtworkRequest>) => {
  try {
    const canvas = new OffscreenCanvas(width, width * 5 / 8);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("No offscreen 2D context");
    drawSkinArtwork(ctx, kind);
    self.postMessage(await canvas.convertToBlob({ type: "image/jpeg", quality: .9 }));
  } catch {
    self.postMessage(null);
  }
};
