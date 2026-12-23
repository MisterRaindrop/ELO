export type ImageDiffMode = "side-by-side" | "swipe" | "onion" | "pixel-diff";

export type ImageDiffMetrics = {
  width: number;
  height: number;
  totalPixels: number;
  changedPixels: number;
  changedRatio: number;
  dimensionMismatch: boolean;
};

type RgbaImage = { width: number; height: number; data: Uint8ClampedArray };

function validateRgbaImage({ width, height, data }: RgbaImage): void {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 0 || height < 0) {
    throw new RangeError("Image dimensions must be nonnegative integers");
  }
  if (data.length !== width * height * 4) {
    throw new RangeError("RGBA data length must match the image dimensions");
  }
}

/** Threshold is the tolerated difference in each channel, including alpha. */
export function computeRgbaPixelDiff(
  before: RgbaImage,
  after: RgbaImage,
  threshold = 0,
): { metrics: ImageDiffMetrics; diffRgba: Uint8ClampedArray } {
  validateRgbaImage(before);
  validateRgbaImage(after);

  const width = Math.max(before.width, after.width);
  const height = Math.max(before.height, after.height);
  const overlapWidth = Math.min(before.width, after.width);
  const overlapHeight = Math.min(before.height, after.height);
  const totalPixels = width * height;
  const diffRgba = new Uint8ClampedArray(totalPixels * 4);
  const tolerance = Number.isNaN(threshold) ? 0 : Math.min(255, Math.max(0, threshold));
  let changedPixels = 0;

  for (let y = 0; y < height; y++) {
    const beforeRow = y * before.width * 4;
    const afterRow = y * after.width * 4;
    for (let x = 0; x < width; x++) {
      const column = x * 4;
      const from = beforeRow + column;
      const to = afterRow + column;
      const changed =
        x >= overlapWidth ||
        y >= overlapHeight ||
        Math.abs(before.data[from] - after.data[to]) > tolerance ||
        Math.abs(before.data[from + 1] - after.data[to + 1]) > tolerance ||
        Math.abs(before.data[from + 2] - after.data[to + 2]) > tolerance ||
        Math.abs(before.data[from + 3] - after.data[to + 3]) > tolerance;
      if (changed) {
        const diffIndex = (y * width + x) * 4;
        diffRgba[diffIndex] = 255;
        diffRgba[diffIndex + 3] = 255;
        changedPixels++;
      }
    }
  }

  return {
    metrics: {
      width,
      height,
      totalPixels,
      changedPixels,
      changedRatio: totalPixels === 0 ? 0 : changedPixels / totalPixels,
      dimensionMismatch: before.width !== after.width || before.height !== after.height,
    },
    diffRgba,
  };
}

export function clampSwipeRatio(ratio: number): number {
  return Number.isNaN(ratio) ? 0.5 : Math.min(1, Math.max(0, ratio));
}

export function clampOpacity(opacity: number): number {
  return Number.isNaN(opacity) ? 0.5 : Math.min(1, Math.max(0, opacity));
}

export function clampImageZoom(zoom: number): number {
  return Number.isNaN(zoom) ? 1 : Math.min(4, Math.max(0.25, zoom));
}
