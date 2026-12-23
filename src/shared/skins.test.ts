import { describe, expect, it } from "vitest";
import { builtinSkins, defaultSkinSettings, emptySkinLibrary, MAX_IMAGE_URL_LENGTH, packSkin, parseSkinLibrary, parseSkinPack, parseSkinSettings, seasonalSkins } from "./skins";

describe("data-only theme resources", () => {
  const pack = () => packSkin(builtinSkins[4], builtinSkins[4].tuning);
  it("round-trips every built-in, and rejects future versions instead of losing data", () => {
    for (const skin of builtinSkins) expect(parseSkinPack(JSON.parse(JSON.stringify(packSkin(skin, skin.tuning))))).toEqual(packSkin(skin, skin.tuning));
    expect(() => parseSkinPack({ ...pack(), version: 3 })).toThrow();
    expect(parseSkinLibrary(emptySkinLibrary()).settings.id).toBe("classic");
  });
  it("has four distinct animated seasons that can be persisted or shared as data-only copies", () => {
    expect(seasonalSkins.map((skin) => skin.id)).toEqual(["spring", "summer", "autumn", "winter"]);
    expect(seasonalSkins.map((skin) => skin.tuning.effect)).toEqual(["sakura", "fireflies", "leaves", "snow"]);
    for (const skin of seasonalSkins) {
      const settings = { id: skin.id, ...skin.tuning, density: 81, wind: -43, playing: false };
      const custom = { ...packSkin(skin, skin.tuning), id: `custom-${skin.id}` };
      expect(parseSkinLibrary(JSON.parse(JSON.stringify({ version: 1, settings, custom: [custom] })))).toEqual({ version: 1, settings, custom: [custom] });
    }
  });
  it.each(["script", "css", "permissions", "url", "__proto__"])("rejects executable or unknown field %s", (field) => {
    const input = JSON.parse(JSON.stringify(pack()));
    Object.defineProperty(input, field, { value: "malicious", enumerable: true });
    expect(() => parseSkinPack(input)).toThrow();
  });
  it.each(["https://example.com/a.png", "file:///etc/passwd", "data:image/svg+xml;base64,PHN2Zz4=", "data:text/html;base64,AA=="])("rejects non-raster source %s", (dataUrl) => {
    expect(() => parseSkinPack({ ...pack(), source: { kind: "image", dataUrl } })).toThrow();
  });
  it("bounds embedded assets, knobs, names and colors", () => {
    expect(() => parseSkinPack({ ...pack(), source: { kind: "image", dataUrl: `data:image/png;base64,${"A".repeat(MAX_IMAGE_URL_LENGTH)}` } })).toThrow();
    expect(() => parseSkinPack({ ...pack(), base: "url(https://example.com)" })).toThrow();
    expect(() => parseSkinPack({ ...pack(), name: "\ninvalid" })).toThrow();
    expect(() => parseSkinSettings({ ...defaultSkinSettings, glass: 61 })).toThrow();
    expect(() => parseSkinSettings({ ...defaultSkinSettings, wind: NaN })).toThrow();
    expect(() => parseSkinSettings({ ...defaultSkinSettings, accentIndex: 1.5 })).toThrow();
    expect(() => parseSkinSettings({ ...defaultSkinSettings, effect: "arbitrary-code" })).toThrow();
  });
  it("rejects duplicate resources, builtin-id impersonation and dangling active themes", () => {
    const resource = { ...pack(), id: "custom-one" };
    expect(() => parseSkinLibrary({ ...emptySkinLibrary(), custom: [resource, resource] })).toThrow();
    expect(() => parseSkinLibrary({ ...emptySkinLibrary(), custom: [{ ...pack(), id: "rose" }] })).toThrow();
    expect(() => parseSkinLibrary({ ...emptySkinLibrary(), settings: { ...defaultSkinSettings, id: "missing" } })).toThrow();
  });
});
