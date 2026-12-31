export interface RenderedDiagram { url: string; width: number }
export type DiagramTheme = "dark" | "light";

const cache = new Map<string, RenderedDiagram>();
const pending = new Map<string, Promise<RenderedDiagram>>();
let queue = Promise.resolve();
let nextId = 0;
export const DIAGRAM_LIMIT = 50_000;

export function cachedDiagram(source: string, theme: DiagramTheme = "dark"): RenderedDiagram | undefined {
  return cache.get(`${theme}:${source}`);
}

// Mermaid treats semicolons as statement separators even inside message
// labels. Only retry after a syntax failure so valid compound statements and
// the original copyable source are left untouched.
function escapeMessageSeparators(source: string): string {
  if (!/^\s*sequenceDiagram\b/u.test(source)) return source;
  return source.split("\n").map(line => {
    const colon = line.indexOf(":");
    if (colon < 0 || !/(?:->|^ *note\b)/iu.test(line.slice(0, colon))) return line;
    return line.slice(0, colon) + line.slice(colon).replace(/#\w+;|;(?=\s*\S)/gu, token => token === ";" ? "#59;" : token);
  }).join("\n");
}

export function renderDiagram(source: string, theme: DiagramTheme = "dark"): Promise<RenderedDiagram> {
  if (!source.trim() || source.length > DIAGRAM_LIMIT) return Promise.reject(new Error("Invalid diagram length"));
  const key = `${theme}:${source}`;
  const cached = cache.get(key);
  if (cached) return Promise.resolve(cached);
  const existing = pending.get(key);
  if (existing) return existing;

  // The caller may time out, but Mermaid has no cancellation API. Keep the real
  // operation on the queue until it settles before mutating global configuration.
  let expired = false;
  const run = queue.then(async () => {
    const { default: mermaid } = await import("mermaid");
    if (expired) throw new Error("Diagram expired");
    mermaid.initialize({
      startOnLoad: false, securityLevel: "strict", suppressErrorRendering: true,
      theme: theme === "dark" ? "dark" : "default", htmlLabels: false, maxTextSize: DIAGRAM_LIMIT,
      flowchart: { htmlLabels: false, useMaxWidth: false },
    });
    const render = (text: string) => mermaid.render(`moshi-mermaid-${++nextId}`, text);
    const { svg } = await render(source).catch(error => {
      const escaped = escapeMessageSeparators(source);
      if (expired || escaped === source || !/parse error/iu.test(String(error))) throw error;
      return render(escaped);
    });
    const parsed = new DOMParser().parseFromString(svg, "image/svg+xml");
    const root = parsed.documentElement;
    if (parsed.querySelector("parsererror") || root.localName !== "svg") throw new Error("Invalid diagram");
    const width = Number(root.getAttribute("viewBox")?.split(/[\s,]+/u)[2]);
    const diagram = {
      url: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
      width: Number.isFinite(width) && width > 0 ? Math.min(width, 6_000) : 1_000,
    };
    cache.set(key, diagram);
    if (cache.size > 24) cache.delete(cache.keys().next().value!);
    return diagram;
  });
  queue = run.then(() => undefined, () => undefined);
  const timed = new Promise<RenderedDiagram>((resolve, reject) => {
    const timer = setTimeout(() => { expired = true; reject(new Error("Diagram timed out")); }, 15_000);
    void run.then(resolve, reject).finally(() => clearTimeout(timer));
  }).finally(() => pending.delete(key));
  pending.set(key, timed);
  return timed;
}
