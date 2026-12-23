import { describe, expect, it } from "vitest";
import { animationFixture, animatedPack } from "./__fixtures__/animation-fixture";
import { animationBytes, imageDataUrl, inspectImage, MAX_ANIMATION_BYTES, validateAnimation } from "./skin-media";
import { defaultSkinSettings, emptySkinLibrary, packSkin, parseSkinLibrary, parseSkinPack, parseSkinSettings } from "./skins";

describe("bounded animation containers and packages", () => {
  it.each(["sample.gif", "sample.webp", "sample.apng", "default-image.png"])("accepts real %s bytes and preserves them through portable V2 packs", (name) => {
    const bytes = animationFixture(name), info = validateAnimation(bytes);
    expect(info).toMatchObject({ width: 8, height: 6, frames: 3, animated: true });
    expect(animationBytes(imageDataUrl(bytes, info.mime))).toEqual(bytes);
    const pack = animatedPack(name);
    expect(parseSkinPack(JSON.parse(JSON.stringify(pack)))).toEqual(pack);
    expect(packSkin({ ...pack, id: "custom-fixture" }, pack.tuning)).toEqual(pack);
    expect(() => parseSkinPack({ ...pack, version: 1 })).toThrow();
  });
  it("reads old settings and libraries without dropping existing controls", () => {
    const { backgroundPlaying: _unused, ...old } = defaultSkinSettings;
    expect(parseSkinSettings(old)).toEqual(defaultSkinSettings);
    expect(parseSkinLibrary({ ...emptySkinLibrary(), settings: old }).settings).toEqual(defaultSkinSettings);
    expect(() => parseSkinSettings({ ...old, backgroundPlaying: "true" })).toThrow();
  });
  it.each(["sample.gif", "sample.webp", "sample.apng"])("rejects truncated %s before starting a codec", (name) => {
    const bytes = animationFixture(name);
    expect(() => validateAnimation(bytes.subarray(0, bytes.length - 3))).toThrow();
  });
  it("rejects scripts, forged MIME, URLs and animated posters", () => {
    expect(() => inspectImage(new TextEncoder().encode('<svg onload="alert(1)"/>'))).toThrow();
    const pack = animatedPack();
    if (pack.source.kind !== "animation") throw new Error();
    const source = pack.source;
    expect(() => animationBytes(source.dataUrl.replace("image/gif", "image/webp"))).toThrow();
    expect(() => animationBytes("https://example.com/a.gif")).toThrow();
    expect(() => parseSkinPack({ ...pack, source: { ...source, posterUrl: source.dataUrl } })).toThrow();
    expect(() => parseSkinPack({ ...pack, source: { ...pack.source, script: "bad" } })).toThrow();
  });
  it("bounds encoded bytes, canvas dimensions and aggregate frame pixels", () => {
    expect(() => validateAnimation(new Uint8Array(MAX_ANIMATION_BYTES + 1))).toThrow("8 MB");
    const bytes = animationFixture();
    new DataView(bytes.buffer).setUint16(6, 2000, true);
    expect(() => validateAnimation(bytes)).toThrow("解码量");
    // 300 small compressed frames can still describe an enormous canvas.
    const apng = animationFixture("sample.apng");
    const view = new DataView(apng.buffer);
    view.setUint32(16, 1920); view.setUint32(20, 1200);
    // A forged declaration disagrees with fcTL count, rather than being trusted.
    const acTL = apng.findIndex((_, i) => apng[i] === 97 && apng[i + 1] === 99 && apng[i + 2] === 84 && apng[i + 3] === 76);
    view.setUint32(acTL + 4, 300);
    expect(() => validateAnimation(apng)).toThrow();
  });
  it("keeps an explicit byte budget for all animations combined", { timeout: 20_000 }, () => {
    const small = animationFixture();
    // Legal GIF comment blocks bulk up the encoded size without decoding work.
    const comment = Uint8Array.from([0x21, 0xfe, 255, ...new Array(255).fill(65), 0]);
    const bytes = new Uint8Array(small.length + comment.length * 22000);
    bytes.set(small.subarray(0, -1));
    for (let i = 0; i < 22000; i++) bytes.set(comment, small.length - 1 + comment.length * i);
    bytes[bytes.length - 1] = 0x3b;
    const pack = animatedPack();
    const source = { ...pack.source, kind: "animation" as const, dataUrl: imageDataUrl(bytes, "image/gif"), posterUrl: "data:image/jpeg;base64,AA==" };
    const custom = [0, 1, 2].map((id) => ({ ...pack, source, id: `custom-${id}` }));
    expect(() => parseSkinLibrary({ ...emptySkinLibrary(), custom })).toThrow("16 MB");
  });
});
