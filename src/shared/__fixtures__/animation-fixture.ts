// Test-only helpers. No fixture data is included in the production renderer.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { imageDataUrl, inspectImage } from "../skin-media";
import { defaultTuning, SKIN_FORMAT, type SkinPack } from "../skins";
export function animationFixture(name = "sample.gif"): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(readFileSync(resolve("src/shared/__fixtures__/animation", name)));
}
export function animatedPack(name = "sample.gif"): SkinPack {
  const bytes = animationFixture(name);
  return {
    format: SKIN_FORMAT, version: 2, name: "Animated fixture", base: "#171923",
    palette: ["#ffc0cf", "#aaffdd", "#9999ff", "#aaddff", "#ffffff"],
    source: { kind: "animation", dataUrl: imageDataUrl(bytes, inspectImage(bytes).mime), posterUrl: "data:image/jpeg;base64,AA==" },
    tuning: { ...defaultTuning, pointerMotion: false },
  };
}
