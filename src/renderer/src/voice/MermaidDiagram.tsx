import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { Language } from "../../../shared/contracts";
import { activeLanguage } from "../locale";
import { overlayRoot } from "../overlay-root";
import { cachedDiagram, DIAGRAM_LIMIT, renderDiagram, type RenderedDiagram } from "../markdown/mermaid-renderer";

export function MermaidDiagram({ source, language }: { source: string; language?: Language }): React.JSX.Element {
  const lang = activeLanguage(language);
  const t = (zh: string, en: string): string => lang === "en" ? en : zh;
  const [diagram, setDiagram] = useState<RenderedDiagram | undefined>(() => cachedDiagram(source));
  const [errorKind, setErrorKind] = useState<"" | "empty" | "syntax" | "image">("");
  const [rendering, setRendering] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [zoom, setZoom] = useState(1);

  useEffect(() => {
    let active = true;
    setErrorKind("");
    if (!source.trim() || source.length > DIAGRAM_LIMIT) {
      setDiagram(undefined);
      setRendering(false);
      setErrorKind("empty");
      return;
    }
    const cached = cachedDiagram(source);
    if (cached) { setDiagram(cached); setRendering(false); return; }
    setRendering(true);
    // A streaming Markdown fence may change several times before its diagram is complete.
    const timer = setTimeout(() => {
      void renderDiagram(source).then((rendered) => {
        if (active) { setDiagram(rendered); setRendering(false); }
      }).catch(() => {
        if (active) { setDiagram(undefined); setRendering(false); setErrorKind("syntax"); }
      });
    }, 180);
    return () => { active = false; clearTimeout(timer); };
  }, [source]);

  const error = errorKind === "empty" ? t("图表内容为空或过长。", "Diagram content is empty or too long.")
    : errorKind === "syntax" ? t("图表语法未能渲染，可查看下方源码。", "Could not render diagram syntax. View the source below.")
    : errorKind === "image" ? t("图表图片未能加载，可查看下方源码。", "Could not load diagram image. View the source below.")
    : "";

  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (event: KeyboardEvent): void => { if (event.key === "Escape") setExpanded(false); };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [expanded]);

  const open = (): void => {
    if (!diagram) return;
    const available = Math.max(300, window.innerWidth * 0.88 - 48);
    setZoom(Math.min(1, Math.max(.25, available / diagram.width)));
    setExpanded(true);
  };

  return <div className="local-voice-diagram" aria-busy={rendering}>
    <div className="local-voice-diagram__header">
      <span>{rendering && diagram ? t("架构图 · 更新中", "Diagram · Updating") : t("架构图", "Diagram")}</span>
      {diagram && !error && !rendering ? <button type="button" onClick={open}>{t("放大查看", "Expand")}</button> : null}
      {diagram ? <button type="button" onClick={() => setShowSource((value) => !value)}>{showSource ? t("收起源码", "Hide source") : t("查看源码", "View source")}</button> : null}
    </div>
    {diagram && !error ? <button type="button" className="local-voice-diagram__preview" aria-label={t("放大架构图", "Expand diagram")} onClick={open}>
      <img src={diagram.url} alt={t("Mermaid 架构图", "Mermaid diagram")} onError={() => setErrorKind("image")}/>
    </button> : error ? null : <div className="local-voice-diagram__loading" role="status">{t("正在绘制架构图…", "Rendering diagram…")}</div>}
    {error ? <p className="local-voice-diagram__error" role="alert">{error}</p> : null}
    {error || showSource ? <pre className="local-voice-diagram__source"><code>{source}</code></pre> : null}
    {expanded && diagram ? createPortal(<div className="local-voice-diagram-overlay" onClick={() => setExpanded(false)}>
      <div className="local-voice-diagram-overlay__dialog" role="dialog" aria-modal="true" aria-label={t("架构图大图", "Expanded diagram")} onClick={(event) => event.stopPropagation()}>
        <header>
          <strong>{t("架构图", "Diagram")}</strong>
          <div>
            <button type="button" aria-label={t("缩小架构图", "Zoom out diagram")} disabled={zoom <= .25} onClick={() => setZoom((value) => Math.max(.25, +(value - .2).toFixed(2)))}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14"/></svg></button>
            <span>{Math.round(zoom * 100)}%</span>
            <button type="button" aria-label={t("放大架构图", "Zoom in diagram")} disabled={zoom >= 3} onClick={() => setZoom((value) => Math.min(3, +(value + .2).toFixed(2)))}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button>
            <button type="button" aria-label={t("关闭架构图", "Close diagram")} onClick={() => setExpanded(false)}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg></button>
          </div>
        </header>
        <div className="local-voice-diagram-overlay__viewport">
          <img src={diagram.url} alt={t("Mermaid 架构图大图", "Expanded Mermaid diagram")} style={{ width: Math.round(diagram.width * zoom) }} />
        </div>
      </div>
    </div>, overlayRoot()) : null}
  </div>;
}
