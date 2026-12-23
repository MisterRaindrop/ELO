import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Language } from "../../../shared/contracts";
import {
  builtinSkins, defaultSkinSettings, findSkin, MAX_PACK_BYTES, MAX_SKINS,
  packSkin, parseSkinPack, seasonalSkins, skinEffects, type SeasonArt, type SkinResource, type SkinSettings, type SkinTuning,
} from "../../../shared/skins";
import { imageToSkin } from "./image-palette";
import { skinArtwork, skinVariables } from "./skin-art";
import { SkinLayer } from "./SkinLayer";
import { useReducedMotion } from "./AtmosphereEffect";
import { effectCopy, seasonCopy } from "./skin-copy";
import { skinErrorMessage } from "./skin-errors";
import type { SkinController } from "./useSkinLibrary";
import { defaultDisplaySettings, type DisplaySettings } from "../display-settings";
import { SkinTerminalPreview } from "./SkinTerminalPreview";
import { animationBytes } from "../../../shared/skin-media";
import { openAnimation } from "./animation-player";
import { CheckSymbol, CloseSymbol, PlusSymbol } from "../workbench/symbols";
import { PauseSymbol, PlaySymbol } from "./studio-symbols";

export interface SkinStudioProps {
  controller: SkinController;
  language: Language;
  light: boolean;
  terminalSettings?: DisplaySettings;
  onTerminalFollowSkinChange?(enabled: boolean): void;
  previewOnly?: boolean;
  previewActions?: ReactNode;
  onClose(applied?: boolean): void;
}
const modes = {
  immersive: { clarity: 95, glass: 23 },
  soft: { clarity: 48, glass: 16 },
  focus: { clarity: 10, glass: 3 },
};

function PreviewBoard({ zh }: { zh: boolean }): React.JSX.Element {
  return <div className="skin-demo" aria-hidden="true">
    <aside><b>m<span>oshi</span><i>V4</i></b><small>WORKSPACE</small><strong>◈ {zh ? "我的工作台" : "My workspace"}</strong><span>⌘ {zh ? "所有任务" : "All tasks"}</span><span>◷ {zh ? "最近会话" : "Recent sessions"}</span><small>CONNECTED</small><span><i className="skin-demo__online" /> MacBook Pro</span><span><i className="skin-demo__online" /> dev-server</span><div className="skin-demo__profile">L <span>{zh ? "专注创造，保持好奇" : "Stay curious. Keep building."}</span></div></aside>
    <section><header><span>WORKSPACE / PERSONAL</span><span>⌕ &nbsp; ⌘ K</span></header><h3>{zh ? "让灵感，自由生长。" : "Room for your next idea."}</h3><p>{zh ? "今天也是值得创造的一天。" : "A little space to make something great."}</p>
      <div className="skin-demo__columns">{(zh ? ["计划中", "进行中", "已完成"] : ["Planned", "In progress", "Complete"]).map((title, i) => <div key={title}><h4><i />{title}<span>{i === 1 ? "1" : "2"}</span></h4>
        {(i === 1 ? [0] : [0, 1]).map((j) => <article key={j}><small>{["DESIGN", "BUILD", "EXPLORE"][i]}</small><h5>{(zh ? [["设计新的工作空间", "整理灵感收藏"], ["让界面有一点生命力"], ["完成今天的小目标", "一次新的探索"]] : [["Design a new workspace", "Collect inspiration"], ["Bring the interface to life"], ["Small goals, done", "Something worth exploring"]])[i][j]}</h5><p>{zh ? "把想法变成现实" : "From an idea to something real"}</p><footer><span>{i === 2 ? "✓ 3/3" : "◷ 1/3"}</span><b>{["L", "M", "A"][i]}</b></footer></article>)}</div>)}</div>
    </section>
  </div>;
}

export function SkinStudio({ controller, language, light, terminalSettings = defaultDisplaySettings, onTerminalFollowSkinChange, previewOnly = false, previewActions, onClose }: SkinStudioProps): React.JSX.Element {
  const zh = language === "zh-CN";
  const [draft, setDraft] = useState<SkinSettings>(() => ({ ...controller.library.settings }));
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [notice, setNotice] = useState("");
  const [animationError, setAnimationError] = useState("");
  const [compare, setCompare] = useState(false), [expanded, setExpanded] = useState(false);
  const [previewSurface, setPreviewSurface] = useState<"board" | "terminal">("board");
  const [draftTerminalFollowSkin, setDraftTerminalFollowSkin] = useState(terminalSettings.terminalFollowSkin);
  const [name, setName] = useState("");
  const panel = useRef<HTMLElement>(null), fileInput = useRef<HTMLInputElement>(null);
  const lock = useRef(false), mounted = useRef(true), close = useRef(onClose);
  const hydrated = useRef(controller.ready), draftEdited = useRef(false);
  close.current = onClose;
  const reduced = useReducedMotion();
  const skin = findSkin(controller.library, draft.id);
  const original = skin.source.kind === "builtin" && skin.source.art === "classic";
  const previewSkin = compare ? builtinSkins[0] : skin;
  const previewTuning = compare ? defaultSkinSettings : draft;
  const dirty = JSON.stringify(draft) !== JSON.stringify(controller.library.settings) || draftTerminalFollowSkin !== terminalSettings.terminalFollowSkin;
  // Escape, the close button and the backdrop all discard the draft, so ask first.
  const discardRef = useRef<() => void>(() => undefined);
  discardRef.current = () => {
    if (dirty && !window.confirm(label("放弃未应用的外观修改？", "Discard skin changes you haven’t applied?"))) return;
    close.current();
  };
  const previewTerminalSkin = draftTerminalFollowSkin && !original && !compare;
  const label = (chinese: string, english: string): string => zh ? chinese : english;
  const effect = draft.effect === "none" ? null : effectCopy[draft.effect];
  const animated = skin.source.kind === "animation";
  const season = previewSkin.source.kind === "builtin" ? seasonCopy[previewSkin.source.art as SeasonArt] : undefined;
  const update = (patch: Partial<SkinTuning>): void => { draftEdited.current = true; setDraft((current) => ({ ...current, ...patch })); setNotice(""); };
  useEffect(() => { setAnimationError(""); }, [skin.id, compare]);
  useEffect(() => {
    if (!controller.ready || hydrated.current) return;
    hydrated.current = true;
    if (!draftEdited.current) setDraft({ ...controller.library.settings });
  }, [controller.ready, controller.library.settings]);
  useEffect(() => {
    mounted.current = true;
    const previous = document.activeElement as HTMLElement | null;
    const target = panel.current!;
    target.querySelector<HTMLButtonElement>("button")?.focus();
    const key = (event: KeyboardEvent): void => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); if (!lock.current) discardRef.current(); }
      if (event.key !== "Tab") return;
      const focusable = [...target.querySelectorAll<HTMLElement>("button:not(:disabled),input:not(:disabled):not([hidden]),select:not(:disabled),[tabindex='0']")].filter((el) => el.getClientRects().length > 0);
      const first = focusable[0], last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || !target.contains(document.activeElement))) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && (document.activeElement === last || !target.contains(document.activeElement))) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener("keydown", key, true);
    return () => { mounted.current = false; document.removeEventListener("keydown", key, true); if (previous?.isConnected) previous.focus(); };
  }, []);
  const run = async (operation: () => Promise<void>): Promise<void> => {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError(""); setNotice("");
    try { await operation(); } catch (reason) { if (mounted.current) setError(skinErrorMessage(reason, language)); }
    finally { lock.current = false; if (mounted.current) setBusy(false); }
  };
  const select = (id: string): void => {
    draftEdited.current = true;
    const selected = findSkin(controller.library, id);
    setDraft(id === controller.library.settings.id ? { ...controller.library.settings } : { id, ...selected.tuning });
    setName(""); setNotice("");
  };
  const importFile = async (file: File): Promise<void> => {
    await run(async () => {
      let pack;
      if (file.name.toLowerCase().endsWith(".json")) {
        if (file.size > MAX_PACK_BYTES) throw new Error(label("皮肤包过大", "Skin package is too large"));
        pack = parseSkinPack(JSON.parse(await file.text()));
        if (pack.source.kind === "animation") {
          const decoder = await openAnimation(animationBytes(pack.source.dataUrl));
          try { const { image } = await decoder.decode({ frameIndex: 0 }); image.close(); } finally { decoder.close(); }
        }
      } else pack = await imageToSkin(file);
      const next = await controller.importSkin(pack);
      const added = next.custom[next.custom.length - 1];
      draftEdited.current = true;
      setDraft({ id: added.id, ...added.tuning });
      setNotice(previewOnly ? label("已载入临时预览，刷新后清除；未修改应用皮肤库。", "Loaded in memory only. Reload clears the preview; app settings are unchanged.") : label("已加入本地皮肤库，点击“应用皮肤”后生效。", "Added to your library. Apply to use this skin."));
    });
  };
  const affectsTerminal = draftTerminalFollowSkin ? <small className="skin-control__terminal">{label("也影响终端", "Also the terminal")}</small> : null;
  // 玻璃通透度 is stored as 0–60; shown as a share of its own range so the end reads 100%.
  const shown = (key: "clarity" | "glass" | "density" | "wind" | "imageX" | "imageY"): string => key === "wind" ? `${draft.wind}` : key === "glass" ? `${Math.round(draft.glass / 60 * 100)}%` : `${draft[key]}%`;
  const slider = (key: "clarity" | "glass" | "density" | "wind" | "imageX" | "imageY", title: string, max = 100, min = 0, note?: ReactNode): React.JSX.Element => <label className="skin-control"><span>{title}{note}<output>{shown(key)}</output></span><input aria-label={title} type="range" min={min} max={max} value={draft[key]} onChange={(event) => update({ [key]: Number(event.target.value) })} /></label>;
  const thumbnail = (item: SkinResource, seasonal = false): React.JSX.Element => <button key={item.id} type="button" role="radio" aria-checked={draft.id === item.id} disabled={busy} onClick={() => select(item.id)} className={draft.id === item.id ? "selected" : ""} data-season={seasonal ? item.id : undefined}>
    <span style={{ backgroundImage: `url("${skinArtwork(item)}")` }}><i aria-hidden="true">{item.id === controller.library.settings.id ? <CheckSymbol size={10} /> : item.source.kind === "animation" ? <PlaySymbol size={10} /> : item.tuning.effect !== "none" ? effectCopy[item.tuning.effect].glyph : ""}</i></span><strong>{zh ? item.name : item.nameEn ?? item.name}</strong><small>{item.source.kind === "animation" ? label("动态", "Animated") : seasonal ? label(...seasonCopy[item.id as SeasonArt].scene) : item.id === "classic" ? label("原生", "Original") : item.id.startsWith("custom-") ? label("自定义", "Custom") : label("内置", "Built-in")}</small>
  </button>;

  return <div className="skin-studio-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) discardRef.current(); }}>
    <section className={`skin-studio${expanded ? " skin-studio--expanded" : ""}`} ref={panel} role="dialog" aria-modal="true" aria-labelledby="skin-studio-title" data-testid="skin-studio">
      <header className="skin-studio__header"><div><span>{label("个性化", "Personalize")} <i>V4</i></span><h2 id="skin-studio-title">{label("外观工作室", "Skin studio")}</h2><p>{label("把工作台，变成你的风景。", "Make your workspace feel like you.")}</p>{previewOnly && previewActions && <div className="skin-preview-tools">{previewActions}</div>}</div><button type="button" className="skin-studio__close" aria-label={label("关闭外观工作室", "Close skin studio")} disabled={busy} onClick={() => discardRef.current()}><CloseSymbol size={11} /></button></header>
      <div className="skin-studio__body">
        <div className="skin-studio__left">
          <div className="skin-studio__preview-bar"><span><i />{label("实时预览 · 示例数据", "Live preview · Sample data")}</span><div><button type="button" aria-pressed={previewSurface === "board"} onClick={() => setPreviewSurface("board")}>{label("看板", "Board")}</button><button type="button" aria-pressed={previewSurface === "terminal"} onClick={() => setPreviewSurface("terminal")}>{label("终端", "Terminal")}</button><button type="button" aria-pressed={compare} onClick={() => setCompare(!compare)}>{label(compare ? "返回皮肤效果" : "对比原生", compare ? "View skin" : "Compare original")}</button><button type="button" aria-pressed={expanded} onClick={() => setExpanded(!expanded)}>{label(expanded ? "收起" : "沉浸预览", expanded ? "Collapse" : "Expand")}</button></div></div>
          <div className="skin-preview" data-original={original || compare ? "true" : undefined} style={skinVariables(previewSkin, previewTuning, light)}>
            {!(original || compare) && <SkinLayer skin={previewSkin} tuning={previewTuning} suspended={busy} terminalEffects={previewTerminalSkin} onAnimationError={setAnimationError} />}
            <div className="skin-preview__caption"><span>{season ? label(...season.subtitle) : label("你的空间，你的节奏", "YOUR SPACE. YOUR PACE.")}</span><strong>{zh ? previewSkin.name : previewSkin.nameEn ?? previewSkin.name}</strong></div>
            {previewSurface === "board" ? <PreviewBoard zh={zh} /> : <SkinTerminalPreview skin={previewSkin} tuning={previewTuning} light={light} followSkin={previewTerminalSkin} settings={terminalSettings} language={language} />}
            <span className="skin-preview__badge">{compare ? label("原生对比", "Original") : label("预览，尚未应用", "Preview only")}</span>
          </div>
          <div className="skin-studio__gallery-head"><strong>{label("四季流转", "The seasons")}</strong><span>{label("四种风景 · 随鼠标而动", "Four landscapes, alive to your touch")}</span></div>
          <div className="skin-gallery skin-gallery--seasons" role="radiogroup" aria-label={label("四季皮肤", "Seasonal skins")}>{seasonalSkins.map((item) => thumbnail(item, true))}</div>
          <div className="skin-studio__gallery-head"><strong>{label("更多风景与自定义", "More landscapes & your own")}</strong><span>{controller.library.custom.length}/{MAX_SKINS} {label("自定义", "custom")}</span></div>
          <div className="skin-gallery" role="radiogroup" aria-label={label("其他皮肤", "Other skins")}>
            {[...builtinSkins.filter((item) => !seasonalSkins.includes(item)), ...controller.library.custom].map((item) => thumbnail(item))}
            <button className="skin-gallery__import" type="button" disabled={busy || controller.library.custom.length >= MAX_SKINS} onClick={() => fileInput.current?.click()}><span><PlusSymbol size={18} /></span><strong>{label("导入你的风景", "Import your own")}</strong><small>{label("图片 / 皮肤包", "Image / skin package")}</small></button>
          </div>
          <input hidden ref={fileInput} type="file" accept="image/jpeg,image/png,image/webp,image/gif,image/apng,.apng,.json" aria-label={label("导入图片或皮肤包", "Import image or skin package")} onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void importFile(file); }} />
          <p className="skin-studio__privacy">{label(previewOnly ? "仅在本页临时预览，不上传、不写入应用。" : "仅保存在本机，不上传。", previewOnly ? "In-memory preview only. No uploads or app writes. " : "Stored locally, never uploaded. ")}{label("支持 JPG / PNG / WebP（12 MB 内）、GIF / 动态 WebP / APNG（8 MB 内）和 ELO 皮肤包。", "JPG / PNG / WebP up to 12 MB; GIF / animated WebP / APNG up to 8 MB; ELO skin packages.")}</p>
        </div>
        <fieldset className="skin-inspector" disabled={busy || original}>
          <div className="skin-inspector__heading"><span>{label("微调", "Fine tune")}</span><strong>{label("恰到好处的个性", "Make it yours")}</strong></div>
          <label className="skin-terminal-switch"><span><strong>{label("终端跟随皮肤", "Terminal follows skin")}</strong><small>{label("让风景和动效进入终端", "Scenery and motion inside your terminal")}</small></span><input type="checkbox" role="switch" aria-label={label("终端跟随皮肤", "Terminal follows skin")} checked={draftTerminalFollowSkin} onChange={(event) => { draftEdited.current = true; setDraftTerminalFollowSkin(event.target.checked); setPreviewSurface("terminal"); setNotice(""); }} /></label>
          <p className="skin-inspector__hint">{label("默认关闭。开启后终端的背景、文字颜色和光标随皮肤，去掉普通 Shell 的黑底色块；字体、字号和 16 色仍按设置里的终端外观。跟随时终端不用 WebGL 加速。只保存在本机，不随皮肤包导出。", "Off by default. When on, terminal background, text and cursor colors follow the skin and dark shell blocks are cleared; font, size and the 16 colors still come from Settings. Terminals don’t use WebGL acceleration while following. Saved on this Mac only, not exported with skin packages.")}</p>
          {animated && <section className="skin-animation-control" aria-label={label("动态背景", "Animated background")}><strong>{label("动态背景", "Animated background")} · {skin.source.kind === "animation" && (skin.source.dataUrl.startsWith("data:image/png") ? "APNG" : skin.source.dataUrl.startsWith("data:image/gif") ? "GIF" : "WebP")}</strong>
            <button type="button" className="skin-motion-button" aria-pressed={draft.backgroundPlaying} disabled={reduced || !!animationError} onClick={() => update({ backgroundPlaying: !draft.backgroundPlaying })}>{draft.backgroundPlaying && !reduced ? <PauseSymbol /> : <PlaySymbol />} {label(draft.backgroundPlaying && !reduced ? "暂停背景动图" : "播放背景动图", draft.backgroundPlaying && !reduced ? "Pause animated background" : "Play animated background")}</button>
            <p className="skin-inspector__hint">{label("循环播放，不跟随鼠标；与下方粒子效果独立。暂停保留当前画面，重新打开时显示封面。", "Loops without pointer interaction, independently of particles. Pause keeps the current frame; reopening shows the poster.")}</p>
            {animationError && <p className="skin-studio__message--error" role="alert">{animationError}</p>}
          </section>}
          <div className="skin-segments" role="radiogroup" aria-label={label("呈现方式", "Presentation")}>{Object.entries(modes).map(([mode, values], i) => <button type="button" key={mode} role="radio" aria-checked={draft.presentation === mode} onClick={() => update({ presentation: mode as SkinTuning["presentation"], ...values })}>{(zh ? ["沉浸", "柔和", "专注"] : ["Immersive", "Soft", "Focus"])[i]}</button>)}</div>
          {slider("clarity", label("风景清晰度", "Scenery clarity"))}
          {slider("glass", label("玻璃通透度", "Glass transparency"), 60, 0, affectsTerminal)}
          <div className="skin-control"><span>{label("点睛色", "Accent color")}{affectsTerminal}</span><div className="skin-swatches" role="radiogroup" aria-label={label("点睛色", "Accent color")}>{skin.palette.map((color, index) => <button type="button" key={`${index}-${color}`} aria-label={`${label("颜色", "Color")} ${index + 1}`} role="radio" aria-checked={draft.accentIndex === index} style={{ background: color }} onClick={() => update({ accentIndex: index })}>{draft.accentIndex === index ? <CheckSymbol size={11} /> : null}</button>)}</div></div>
          {skin.source.kind !== "builtin" && <details><summary>{label("调整图片位置", "Image position")}</summary>{slider("imageX", label("水平位置", "Horizontal"))}{slider("imageY", label("垂直位置", "Vertical"))}</details>}
          <div className="skin-inspector__divider" />
          <label className="skin-control"><span>{label("氛围动效", "Atmosphere")}</span><select value={draft.effect} onChange={(event) => update({ effect: event.target.value as SkinTuning["effect"] })}>{skinEffects.map((id) => <option key={id} value={id}>{id === "none" ? label("不叠加粒子", "No particles") : label(...effectCopy[id].name)}</option>)}</select></label>
          {effect && <><button type="button" className="skin-motion-button" aria-pressed={draft.playing} disabled={reduced} onClick={() => update({ playing: !draft.playing })}>{draft.playing && !reduced ? <PauseSymbol /> : <PlaySymbol />} {label(...(draft.playing && !reduced ? effect.pause : effect.play))}</button>{slider("density", label(...effect.density))}{slider("wind", label("风向与风力", "Wind direction & strength"), 100, -100)}</>}
          {(!animated || effect) && <label className="skin-switch"><input type="checkbox" checked={draft.pointerMotion} disabled={reduced} onChange={(event) => update({ pointerMotion: event.target.checked })} /><span>{label(animated ? "粒子跟随鼠标" : "跟随鼠标的微交互", animated ? "Particle pointer interaction" : "Pointer interaction")}</span></label>}
          {!reduced && draft.pointerMotion && effect && <p className="skin-inspector__interaction"><span aria-hidden="true">{effect.glyph}</span>{draft.playing ? label(...effect.interaction) : label("动效已暂停，播放后即可体验鼠标交互。", "Motion is paused. Play to try the pointer interaction.")}</p>}
          <p className="skin-inspector__hint">{reduced ? label("已遵循系统“减少动态效果”设置。", "Motion is paused by your system preference.") : label(draftTerminalFollowSkin ? "动效已允许进入终端，不接管鼠标点击和选择；代码、Diff 和输入法候选区域仍保持干净。" : "窗口不可见时暂停动效。默认避开终端文字，不影响点击和复制。", draftTerminalFollowSkin ? "Terminal effects never intercept clicks or selection. Code, diffs and IME text remain protected." : "Motion pauses when hidden. Terminal text stays clear by default; clicks and selection remain unchanged.")}</p>
        </fieldset>
      </div>
      {!previewOnly && <footer className="skin-studio__footer">
        <div className="skin-studio__resources"><input value={name} maxLength={60} placeholder={label("自定义副本名称", "Name a custom copy")} aria-label={label("自定义副本名称", "Name a custom copy")} disabled={busy} onChange={(event) => setName(event.target.value)} /><button type="button" disabled={busy || !name.trim() || controller.library.custom.length >= MAX_SKINS} onClick={() => void run(async () => {
          const { id: _id, ...tuning } = draft;
          const next = await controller.importSkin({ ...packSkin(skin, tuning), name: name.trim() });
          draftEdited.current = true;
          setDraft({ ...tuning, id: next.custom[next.custom.length - 1].id }); setName(""); setNotice(label("副本已保存，应用后生效。", "Copy saved. Apply to activate."));
        })}>{label("存为副本", "Save copy")}</button><button type="button" disabled={busy} onClick={() => void run(async () => { const { id: _id, ...tuning } = draft; if (await controller.exportSkin(packSkin(skin, tuning))) setNotice(label("皮肤包已导出。", "Skin package exported.")); })}>{label("导出", "Export")}</button>
          {skin.id.startsWith("custom-") && <button type="button" disabled={busy} onClick={() => { if (window.confirm(label(`删除“${skin.name}”？如果正在使用，会恢复原生外观。`, `Delete “${skin.name}”? An active skin will reset to Original.`))) void run(async () => { const next = await controller.remove(skin.id); draftEdited.current = true; setDraft({ ...next.settings }); setNotice(label("已从本地皮肤库删除。", "Removed from your local library.")); }); }}>{label("删除", "Delete")}</button>}
        </div>
        <div className="skin-studio__actions"><button type="button" disabled={busy} onClick={() => { draftEdited.current = true; setDraft({ ...defaultSkinSettings }); }}>{label("恢复原生", "Reset")}</button><button type="button" className="skin-apply" disabled={busy || !controller.ready || Boolean(controller.error)} onClick={() => void run(async () => { await controller.apply(draft); if (draftTerminalFollowSkin !== terminalSettings.terminalFollowSkin) onTerminalFollowSkinChange?.(draftTerminalFollowSkin); onClose(true); })}>{busy ? label("处理中…", "Working…") : label(dirty ? "应用皮肤" : "应用并关闭", dirty ? "Apply skin" : "Apply & close")}</button></div>
      </footer>}
      {(error || controller.error) && <p className="skin-studio__message skin-studio__message--error" role="alert">{error || controller.error}</p>}
      {notice && <p className="skin-studio__message" role="status">{notice}</p>}
    </section>
  </div>;
}
