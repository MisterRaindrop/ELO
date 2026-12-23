# ELO themes

[Home](../../README.md) · [&#31616;&#20307;&#20013;&#25991;](../zh-CN/themes.md)

## Change appearance

Use **Settings → Appearance** to switch between System, Light, and Dark, and to configure editor and terminal themes. For wallpapers or seasonal skins, go to **Settings → Plugins → Custom appearance**, enable the plugin, and open **Skin Studio**.

1. Choose a built-in skin or import a picture. Adjust the crop, accent color, clarity, translucency, and optional particles. Preview your changes before applying.
2. Turn on terminal skin tinting if you want the wallpaper and skin colors to extend into the terminal. Terminal fonts and the ANSI palette have their own settings.
3. Select **Apply skin** to save the preview. To return to the default appearance, select **Reset** and apply it. Importing or saving a custom copy adds it to your library immediately, and you can apply it separately.

## Import and share

The library holds up to 12 custom skins. Static JPEG, PNG, and WebP images are processed locally and saved as embedded JPEGs. GIF, animated WebP, and APNG can be used as animated backgrounds. The limit is 8 MiB per animation and 16 MiB for all animations in the library. Each animation is limited to 1920 × 1200, 300 frames, and 64 million pixels across all frames. Background playback and particle motion have independent controls.

Skin Studio stores the library in `skins.json` in the app profile. An exported package embeds its assets. Animated assets retain their original bytes and may contain metadata, so review them before sharing.

## Theme package format

ELO keeps the `.moshi-theme.json` extension for compatibility with existing theme packages. These packages contain data only. Use `format: "moshi-theme"`, a name up to 60 characters, a six-digit hex base color, and five six-digit hex palette colors. The importer validates the format and rejects scripts, CSS, external URLs, SVG, filesystem paths, unknown keys, and out-of-range values.

- Use version 1 with built-in artwork (`source.kind: "builtin"` and an `art` ID) or an embedded raster image (`source.kind: "image"` and a JPEG, PNG, or WebP base64 data URL in `dataUrl`).
- Use version 2 for `source.kind: "animation"` with the embedded animation `dataUrl`, a JPEG `posterUrl`, and the independent `tuning.backgroundPlaying` flag.
- `presentation` is `immersive`, `soft`, or `focus`. `effect` is `none`, `sakura`, `fireflies`, `leaves`, or `snow`. Use 0–100 for clarity, density, and image position, 0–60 for glass, an integer from 0 to 4 for the accent index, and −100–100 for wind.

```json
{
  "format": "moshi-theme",
  "version": 1,
  "name": "Lunar blossom",
  "base": "#2b213a",
  "palette": ["#eac8f8", "#ffcccf", "#cbbdfc", "#aedede", "#eee6d8"],
  "source": { "kind": "builtin", "art": "rose" },
  "tuning": {
    "presentation": "immersive",
    "clarity": 95,
    "glass": 23,
    "accentIndex": 0,
    "imageX": 50,
    "imageY": 50,
    "pointerMotion": true,
    "effect": "sakura",
    "playing": true,
    "density": 61,
    "wind": 23
  }
}
```
