/// <reference types="vite/client" />
// Isolated development preview, excluded from the production HTML entry.
// It uses the real components without an Electron bridge or user-data writes.
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { emptySkinLibrary, parseSkinLibrary, parseSkinPack, seasonalSkins } from "../../shared/skins";
import { SkinStudio } from "./skins/SkinStudio";
import type { SkinController } from "./skins/useSkinLibrary";
import { imageToSkin } from "./skins/image-palette";
import demoUrl from "./skins/demo-assets/moonlit-lake.webp?url";
import "./skins/skins.css";
import "./skins/season-preview.css";

function Preview(): React.JSX.Element {
  const [open, setOpen] = useState(true);
  const [revision, setRevision] = useState(0), [loading, setLoading] = useState(false), [error, setError] = useState("");
  const [library, setLibrary] = useState(() => ({ ...emptySkinLibrary(), settings: { id: "spring", ...seasonalSkins[0].tuning } }));
  const controller: SkinController = {
    library, ready: false, error: "",
    async apply() { throw new Error("独立预览不修改应用设置"); },
    async importSkin(pack) {
      const next = parseSkinLibrary({ ...library, custom: [...library.custom, { ...parseSkinPack(pack), id: `custom-${crypto.randomUUID()}` }] });
      setLibrary(next); return next;
    },
    async remove() { return library; }, async exportSkin() { return false; },
  };
  const demo = async (): Promise<void> => {
    setLoading(true); setError("");
    try {
      const response = await fetch(demoUrl);
      if (!response.ok) throw new Error("示例载入失败");
      const pack = await imageToSkin(new File([await response.blob()], "月光湖 · 动图示例.webp", { type: "image/webp" }));
      const id = "custom-demo";
      const next = parseSkinLibrary({ ...library, settings: { ...pack.tuning, id }, custom: [...library.custom.filter((skin) => skin.id !== id), { ...pack, id }] });
      setLibrary(next); setRevision((value) => value + 1); setOpen(true);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setLoading(false); }
  };
  return <main className="season-preview-page"><div className="season-preview-notice">V4 动图试用 · 仅临时预览，不修改应用</div>{open
    ? <SkinStudio key={revision} controller={controller} language="zh-CN" light={false} previewOnly previewActions={<><button type="button" disabled={loading} onClick={() => void demo()}>{loading ? "正在载入…" : "试用月光湖动图"}</button><span>或在下方「导入你的风景」选择自己的动图</span>{error && <span role="alert">{error}</span>}</>} onClose={() => setOpen(false)} />
    : <button className="season-preview-reopen" onClick={() => setOpen(true)}>重新打开四季预览</button>}</main>;
}
const root = createRoot(document.getElementById("root")!);
root.render(<Preview />);
if (import.meta.hot) import.meta.hot.dispose(() => root.unmount());
