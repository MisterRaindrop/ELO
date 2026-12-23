# ELO 主题

[首页](../../README.zh-CN.md) · [English](../en/themes.md)

## 切换外观

在**设置 → 外观**中切换跟随系统、浅色或深色模式，也可设置编辑器和终端主题。要使用壁纸或四季皮肤，请到**设置 → 插件 → 自定义外观**启用插件，再打开**外观工作室**。

1. 选择内置皮肤或导入图片，调整裁切位置、点睛色、清晰度、通透度和粒子动效。应用前可以预览。
2. 如需在终端中使用同一壁纸和皮肤配色，开启**终端跟随皮肤**。终端字体和 ANSI 调色板有独立设置。
3. 点击**应用皮肤**保存预览中的设置。要恢复默认外观，点击**恢复原生**后应用。导入或存为副本后会立即加入本机资源库，之后可单独应用。

## 导入与分享

资源库最多保留 12 套自定义皮肤。静态 JPEG、PNG 和 WebP 图片在本机处理，保存为内嵌 JPEG。动态背景支持 GIF、动态 WebP 和 APNG。单个动图上限为 8 MiB，资源库的动图总量上限为 16 MiB。每个动图最多 1920 × 1200、300 帧，所有帧合计最多 6400 万像素。背景与粒子动效可分别播放或暂停。

外观工作室将资源库保存在应用配置目录下的 `skins.json`。导出包会内嵌素材，动图保留原始字节，可能包含元数据。分享前请先检查素材内容。

## ELO 主题资源包格式

ELO 保留 `.moshi-theme.json` 后缀以兼容已有主题包。主题包只包含数据。使用 `format: "moshi-theme"`、不超过 60 字符的名称、一个六位十六进制底色及五个六位十六进制调色板颜色。导入时会校验格式，并拒绝脚本、CSS、外部 URL、SVG、文件系统路径、未知字段和越界参数。

- 第 1 版可使用内置插图（`source.kind: "builtin"` 和 `art` 标识符）或内嵌位图（`source.kind: "image"`，在 `dataUrl` 中提供 JPEG、PNG 或 WebP 的 base64 data URL）。
- 动图用第 2 版，设置 `source.kind: "animation"`，提供内嵌动图 `dataUrl`、JPEG 封面 `posterUrl` 和独立的 `tuning.backgroundPlaying` 开关。
- `presentation` 可取 `immersive`、`soft` 或 `focus`，`effect` 可取 `none`、`sakura`、`fireflies`、`leaves` 或 `snow`。清晰度、密度、图片位置为 0–100，通透度为 0–60，点睛色索引为 0 到 4 的整数，风力为 −100–100。

```json
{
  "format": "moshi-theme",
  "version": 1,
  "name": "月下花影",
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
