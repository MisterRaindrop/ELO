import type { Language } from "../../../../shared/contracts";
import DOMPurify from "dompurify";
import type { EditorView } from "@codemirror/view";
import { remoteDomain, type MarkdownAssetCache } from "../asset-cache";
import { renderDiagram, type DiagramTheme } from "../mermaid-renderer";

export interface PreviewContext {
  theme: DiagramTheme;
  language: Language;
  assets: MarkdownAssetCache;
  t(zh: string, en: string): string;
  expand(url: string, alt: string): void;
}

export interface WidgetContext extends PreviewContext {
  edit(): void;
  view: EditorView;
  signal: AbortSignal;
}

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, name = "", text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (name) node.className = name;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function button(label: string, run: () => void): HTMLButtonElement {
  const node = element("button", "md-action", label);
  node.type = "button";
  node.onmousedown = e => e.preventDefault();
  node.onclick = e => { e.stopPropagation(); run(); };
  return node;
}

export function copyButton(text: string, { t, signal }: WidgetContext): HTMLButtonElement {
  let reset: ReturnType<typeof setTimeout>;
  const feedback = (ok: boolean) => {
    if (signal.aborted) return;
    clearTimeout(reset);
    copy.textContent = ok ? t("✓ 已复制", "✓ Copied") : t("复制失败", "Copy failed");
    copy.classList.toggle("md-copied", ok);
    reset = setTimeout(() => {
      copy.textContent = t("复制", "Copy");
      copy.classList.remove("md-copied");
    }, 1500);
  };
  const copy = button(t("复制", "Copy"), () => {
    if (!navigator.clipboard?.writeText) return feedback(false);
    void navigator.clipboard.writeText(text).then(() => feedback(true), () => feedback(false));
  });
  copy.setAttribute("aria-live", "polite");
  signal.addEventListener("abort", () => clearTimeout(reset), { once: true });
  return copy;
}

function onVisible(node: HTMLElement, signal: AbortSignal, start: () => void): void {
  if (typeof IntersectionObserver === "undefined") { start(); return; }
  const observer = new IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting)) {
      observer.disconnect();
      if (!signal.aborted) start();
    }
  }, { rootMargin: "240px" });
  observer.observe(node);
  signal.addEventListener("abort", () => observer.disconnect(), { once: true });
}

function previewImage(url: string, alt: string, ctx: WidgetContext): HTMLImageElement {
  const image = element("img");
  image.alt = alt;
  image.onload = () => { if (!ctx.signal.aborted) ctx.view.requestMeasure(); };
  image.onclick = e => { e.stopPropagation(); ctx.expand(url, alt); };
  image.src = url;
  return image;
}

export function diagramCard(source: string, ctx: WidgetContext): HTMLElement {
  const { t, signal, edit } = ctx;
  const card = element("div", "md-diagram");
  const actions = element("div", "md-actions");
  const body = element("div", "md-diagram-body", t("正在绘制图表…", "Rendering diagram…"));
  actions.append(copyButton(source, ctx), button(t("编辑", "Edit"), edit));
  card.append(actions, body);
  onVisible(card, signal, () => {
    void renderDiagram(source, ctx.theme).then(({ url }) => {
      if (signal.aborted) return;
      const label = t("Mermaid 图表", "Mermaid diagram");
      actions.prepend(button(t("放大", "Expand"), () => ctx.expand(url, label)));
      const image = previewImage(url, label, ctx);
      image.onerror = () => body.replaceChildren(element("pre", "md-fallback", source));
      body.replaceChildren(image);
    }).catch(() => {
      if (!signal.aborted) {
        body.replaceChildren(element("pre", "md-fallback", source));
        ctx.view.requestMeasure();
      }
    });
  });
  return card;
}

export function assetImage(src: string, alt: string, ctx: WidgetContext, loadOnce = false): HTMLElement {
  const { t, assets, signal } = ctx;
  const root = element("span", "md-image");
  const body = element("span", "md-image-body", alt || t("图片", "Image"));
  const domain = remoteDomain(src);
  let loading = false;
  function failed() {
    if (signal.aborted) return;
    loading = false;
    body.replaceChildren(t("图片加载失败", "Image unavailable"), button(t("重试", "Retry"), () => load(true)));
    ctx.view.requestMeasure();
  }
  function load(once = false) {
    if (signal.aborted || loading) return;
    loading = true;
    body.textContent = t("正在加载图片…", "Loading image…");
    void assets.load(src, once).then(url => {
      if (signal.aborted) return;
      const img = previewImage(url, alt, ctx);
      img.onerror = () => {
        if (!signal.aborted) { assets.invalidate(src, url); failed(); }
      };
      body.replaceChildren(img);
    }).catch(failed);
  }
  if (domain && !loadOnce && !assets.allowed(domain)) {
    body.replaceChildren(element("span", "md-domain", domain), button(t("点击加载", "Load image"), () => load(true)),
      button(t("允许此域名", "Allow domain"), () => assets.allow(domain)));
    assets.onAllow(allowed => { if (allowed === domain) load(); }, signal);
  } else onVisible(root, signal, () => load(loadOnce));
  root.append(body, button(t("编辑", "Edit"), ctx.edit));
  return root;
}

// A badge row should ask once, without granting consent for other images in
// the document. Group only direct image children on the same HTTPS domain.
function groupRemoteBadges(paragraph: Element, ctx: WidgetContext) {
  const { assets, signal, t } = ctx;
  const images = [...paragraph.querySelectorAll(":scope > img")];
  if (images.length < 2 || images.length > 32 || images.length !== paragraph.childElementCount || paragraph.textContent?.trim()) return;
  const items = images.map(img => ({ src: img.getAttribute("src") ?? "", alt: img.getAttribute("alt") ?? "" }));
  const domain = remoteDomain(items[0].src);
  if (!domain || assets.allowed(domain) || items.some(item => remoteDomain(item.src) !== domain)) return;
  const prompt = element("span", "md-image-body");
  prompt.title = items.map(item => item.alt).filter(Boolean).join(" · ");
  const show = (once: boolean) => {
    if (signal.aborted || !prompt.parentNode) return;
    prompt.replaceWith(...items.map(item => assetImage(item.src, item.alt, ctx, once)));
    ctx.view.requestMeasure();
  };
  prompt.append(element("span", "md-domain", domain),
    button(t(`加载 ${items.length} 张图片`, `Load ${items.length} images`), () => show(true)),
    button(t("允许此域名", "Allow domain"), () => assets.allow(domain)));
  assets.onAllow(allowed => { if (allowed === domain) show(false); }, signal);
  paragraph.replaceChildren(prompt);
}

// Parse inside inert template content. No original src/srcset ever reaches the live document.
export function mediaBlock(source: string, ctx: WidgetContext): HTMLElement {
  const template = element("template");
  template.innerHTML = source;
  const clean = DOMPurify.sanitize(template.content, {
    ALLOWED_TAGS: ["picture", "source", "img", "details", "summary", "p", "br", "b", "strong", "em", "i", "code", "pre"],
    ALLOWED_ATTR: ["alt", "src", "srcset", "media", "open", "align"],
    ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false, RETURN_DOM_FRAGMENT: true,
  });
  const host = element("div", "md-html");
  if (!clean) return element("pre", "md-fallback", source);
  // GitHub READMEs commonly wrap pictures and badges in centered paragraphs.
  // Retain only this presentation hint, never arbitrary HTML styles.
  for (const node of clean.querySelectorAll("[align]")) {
    if (node.matches("p") && node.getAttribute("align")?.toLowerCase() === "center") node.classList.add("md-centered");
    node.removeAttribute("align");
  }
  for (const paragraph of clean.querySelectorAll("p")) groupRemoteBadges(paragraph, ctx);
  for (const picture of clean.querySelectorAll("picture")) {
    const img = picture.querySelector("img");
    let src = img?.getAttribute("src");
    for (const item of picture.querySelectorAll("source")) {
      const media = item.getAttribute("media");
      if (media && /prefers-color-scheme:\s*(light|dark)/iu.exec(media)?.[1]?.toLowerCase() !== ctx.theme) continue;
      const candidate = item.getAttribute("srcset")?.trim().split(/[,\s]/u)[0];
      if (candidate) { src = candidate; break; }
    }
    picture.replaceWith(src ? assetImage(src, img?.alt ?? "", ctx) : "");
  }
  for (const item of clean.querySelectorAll("source")) item.remove();
  for (const img of clean.querySelectorAll("img")) {
    const src = img.getAttribute("src");
    img.replaceWith(src ? assetImage(src, img.alt, ctx) : img.alt);
  }
  for (const node of clean.querySelectorAll("[src], [srcset]")) {
    node.removeAttribute("src");
    node.removeAttribute("srcset");
  }
  host.append(clean);
  host.querySelectorAll("details").forEach(details => {
    details.ontoggle = () => { if (!ctx.signal.aborted) ctx.view.requestMeasure(); };
  });
  host.append(button(ctx.t("编辑源码", "Edit source"), ctx.edit));
  return host;
}
