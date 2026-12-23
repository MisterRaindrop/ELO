/// <reference types="vite/client" />
// Manual real-codec checks, excluded from production HTML entries. No bridge,
// no user files, no persistence, no injected browser automation.
import { createRoot } from "react-dom/client";
import { useState } from "react";
import gif from "../../../shared/__fixtures__/animation/sample.gif?url";
import webp from "../../../shared/__fixtures__/animation/sample.webp?url";
import apng from "../../../shared/__fixtures__/animation/sample.apng?url";
import defaultImage from "../../../shared/__fixtures__/animation/default-image.png?url";
import { animationBytes } from "../../../shared/skin-media";
import { parseSkinPack } from "../../../shared/skins";
import { imageToSkin } from "./image-palette";
import { AnimationPlayer, openAnimation } from "./animation-player";

function Check(): React.JSX.Element {
  const [rows, setRows] = useState<string[]>([]), [busy, setBusy] = useState(false);
  const run = async (): Promise<void> => {
    setBusy(true); setRows([]);
    for (const [name, url] of [["GIF", gif], ["WebP", webp], ["APNG", apng], ["APNG（独立封面）", defaultImage]]) {
      let player: AnimationPlayer | undefined;
      try {
        const response = await fetch(url);
        const original = new Uint8Array(await response.arrayBuffer());
        // Intentionally empty MIME and no suffix: content recognition must work.
        const pack = parseSkinPack(await imageToSkin(new File([original], name)));
        if (pack.source.kind !== "animation") throw new Error("import flattened the animation");
        const bytes = animationBytes(pack.source.dataUrl);
        if (bytes.some((byte, i) => original[i] !== byte) || bytes.length !== original.length) throw new Error("bytes changed");
        const decoder = await openAnimation(bytes), hashes = new Set<string>();
        const canvas = document.createElement("canvas"); canvas.width = 8; canvas.height = 6;
        const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
        try {
          for (let i = 0; i < 3; i++) {
            const { image } = await decoder.decode({ frameIndex: i });
            try { ctx.clearRect(0, 0, 8, 6); ctx.drawImage(image, 0, 0); hashes.add([...ctx.getImageData(0, 0, 8, 6).data].join(",")); }
            finally { image.close(); }
          }
        } finally { decoder.close(); }
        if (hashes.size !== 3) throw new Error("frames did not change");
        let draws = 0, failure: unknown;
        const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
        player = new AnimationPlayer(() => openAnimation(bytes), 3, () => { draws++; }, (error) => { failure = error; });
        player.setPlaying(true); await wait(450);
        if (draws < 3 || failure) throw failure ?? new Error("playback did not advance");
        player.setPlaying(false); const frozen = draws; await wait(250);
        if (draws !== frozen) throw new Error("pause did not freeze");
        player.setPlaying(true); await wait(250);
        if (draws <= frozen || failure) throw failure ?? new Error("resume failed");
        setRows((prev) => [...prev, `${name} PASS · 3 个不同画面 · 原始字节不变 · 导入/暂停/恢复通过`]);
      } catch (error) { setRows((prev) => [...prev, `${name} FAIL · ${String(error)}`]); }
      finally { player?.dispose(); }
    }
    setBusy(false);
  };
  return <main style={{ font: "16px/1.8 system-ui", padding: 32 }}><h1>V4 动图格式验证</h1><p>仅使用随项目生成的本地样本；不读取应用数据。</p><button disabled={busy} onClick={() => void run()}>{busy ? "检查中…" : "运行真实解码检查"}</button><ul aria-label="检查结果">{rows.map((row) => <li key={row}>{row}</li>)}</ul><p role="status">{!busy && rows.length === 4 ? "检查结束" : ""}</p></main>;
}
createRoot(document.getElementById("root")!).render(<Check />);
