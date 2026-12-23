export type VisualHtmlWarning = {
  code: "private-network" | "parent-access" | "external-form" | "top-navigation" | "cookie-access";
  message: string;
};

export type VisualReplySegment =
  | { kind: "markdown"; content: string }
  | {
    kind: "visual";
    id: string;
    title: string;
    html: string;
    initialHeight: number;
    warnings: VisualHtmlWarning[];
  };

export const VISUAL_REPLY_SANDBOX_ATTR = "allow-scripts";
export const VISUAL_HEIGHT_MIN = 120;
export const VISUAL_HEIGHT_MAX = 2000;

const DEFAULT_TITLE = "Visual reply";
const DEFAULT_INITIAL_HEIGHT = 320;
const MAX_INITIAL_HEIGHT = 1600;
const VISUAL_INFO = /^(?:html-visual|elo-visual|html[ \t]+visual)(?=[ \t]|$)/i;
const POSSIBLE_VISUAL_FENCE = /^ {0,3}`{3,}[ \t]*(?:html-visual|elo-visual|html[ \t]+visual)(?=[ \t\r\n]|$)/im;
const VALID_NONCE = /^[a-zA-Z0-9_-]{8,64}$/;
const HEIGHT_MESSAGE_TYPE = "elo-visual-height";

type Fence = {
  start: number;
  contentStart: number;
  marker: string;
  length: number;
  indent: number;
  attributes: string | null;
};

function* findVisualFences(markdown: string) {
  if (!POSSIBLE_VISUAL_FENCE.test(markdown)) return;

  let open: Fence | undefined;
  for (const line of markdown.matchAll(/([^\r\n]*)(?:\r\n|[\r\n]|$)/g)) {
    const marker = /^( {0,3})(`{3,}|~{3,})([^\r\n]*)$/.exec(line[1]);
    if (!marker) continue;

    const [, indent, run, rest] = marker;
    if (open) {
      if (run[0] !== open.marker || run.length < open.length || !/^[ \t]*$/.test(rest)) continue;
      if (open.attributes !== null) {
        yield { ...open, contentEnd: line.index, end: line.index + line[0].length };
      }
      open = undefined;
      continue;
    }

    if (run[0] === "`" && rest.includes("`")) continue;
    const info = rest.replace(/^[ \t]*/, "");
    const visual = run[0] === "`" ? VISUAL_INFO.exec(info) : null;
    open = {
      start: line.index,
      contentStart: line.index + line[0].length,
      marker: run[0],
      length: run.length,
      indent: indent.length,
      attributes: visual ? info.slice(visual[0].length) : null,
    };
  }
}

function clampHeight(height: number, maxHeight: number): number {
  return Math.min(maxHeight, Math.max(VISUAL_HEIGHT_MIN, height));
}

function parseVisualAttributes(attributes: string) {
  let title = DEFAULT_TITLE;
  let initialHeight = DEFAULT_INITIAL_HEIGHT;
  for (const [, name, doubleQuoted, singleQuoted, unquoted] of attributes.matchAll(
    /(?:^|[ \t]+)([a-z][\w-]*)[ \t]*=[ \t]*(?:"([^"]*)"|'([^']*)'|([^ \t"']+))(?=[ \t]|$)/gi,
  )) {
    const value = (doubleQuoted ?? singleQuoted ?? unquoted).trim();
    switch (name.toLowerCase()) {
      case "title":
        title = value || DEFAULT_TITLE;
        break;
      case "height": {
        const height = Number(value);
        if (value && Number.isFinite(height)) initialHeight = clampHeight(height, MAX_INITIAL_HEIGHT);
        break;
      }
    }
  }
  return { title, initialHeight };
}

export function hasVisualReplyBlock(markdown: string): boolean {
  return findVisualFences(markdown).next().done === false;
}

export function extractVisualReplySegments(markdown: string): VisualReplySegment[] {
  const segments: VisualReplySegment[] = [];
  let cursor = 0;
  let visualCount = 0;

  for (const fence of findVisualFences(markdown)) {
    if (fence.start > cursor) segments.push({ kind: "markdown", content: markdown.slice(cursor, fence.start) });

    let html = markdown.slice(fence.contentStart, fence.contentEnd).replace(/(?:\r\n|[\r\n])$/, "");
    if (fence.indent > 0) {
      html = html.replace(new RegExp(`(^|\\r\\n|[\\r\\n]) {0,${fence.indent}}`, "g"), "$1");
    }
    segments.push({
      kind: "visual",
      id: `visual-${visualCount++}`,
      ...parseVisualAttributes(fence.attributes ?? ""),
      html,
      warnings: scanVisualHtmlWarnings(html),
    });
    cursor = fence.end;
  }

  if (cursor < markdown.length) segments.push({ kind: "markdown", content: markdown.slice(cursor) });
  return segments;
}

function hasPrivateNetworkUrl(html: string): boolean {
  for (const match of html.matchAll(/\/\/[^\s"'`<>\\)]*/g)) {
    if (html.slice(Math.max(0, match.index - 5), match.index).toLowerCase() === "file:") return true;
    const host = URL.parse(`https:${match[0]}`)?.hostname.replace(/\.$/, "");
    if (!host) continue;
    if (host === "localhost" || host.endsWith(".localhost") || host === "[::1]") return true;
    if (/^(?:127\.\d{1,3}|10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01])|169\.254)\.\d{1,3}\.\d{1,3}$/.test(host)) {
      return true;
    }
  }
  return false;
}

export function scanVisualHtmlWarnings(rawHtml: string): VisualHtmlWarning[] {
  const warnings: VisualHtmlWarning[] = [];
  if (hasPrivateNetworkUrl(rawHtml)) {
    warnings.push({ code: "private-network", message: "This visual references a private network or local file URL." });
  }
  if (/\bwindow\s*\.\s*(?:parent|top)\b/.test(rawHtml)) {
    warnings.push({ code: "parent-access", message: "This visual references an ancestor window." });
  }
  if (/<form(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*?\saction\s*=/i.test(rawHtml)) {
    warnings.push({ code: "external-form", message: "This visual contains a form with an explicit submission target." });
  }
  if (/\b(?:top|window\s*\.\s*parent)\s*\.\s*location\b/.test(rawHtml)) {
    warnings.push({ code: "top-navigation", message: "This visual references an ancestor window's location." });
  }
  if (/\bdocument\s*\.\s*cookie\b/.test(rawHtml)) {
    warnings.push({ code: "cookie-access", message: "This visual references document cookies." });
  }
  return warnings;
}

export function buildVisualReplyCsp(): string {
  return "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none';";
}

const THEME_VARS = {
  light: {
    bg: "#ffffff",
    surface: "#f5f5f6",
    fg: "#121214",
    muted: "rgba(60, 60, 67, 0.75)",
    border: "rgba(0, 0, 0, 0.13)",
    accent: "#1f9d47",
  },
  dark: {
    bg: "#1b1b1d",
    surface: "#202023",
    fg: "rgba(255, 255, 255, 0.92)",
    muted: "rgba(235, 235, 245, 0.7)",
    border: "rgba(255, 255, 255, 0.12)",
    accent: "#30d158",
  },
};

function stripDocumentDirectives(root: Document | DocumentFragment): void {
  for (const element of root.querySelectorAll("base, meta[http-equiv], template")) {
    if (element instanceof HTMLTemplateElement) {
      stripDocumentDirectives(element.content);
      continue;
    }

    const directive = element.getAttribute("http-equiv")?.trim().toLowerCase();
    if (
      element.localName === "base" ||
      directive === "content-security-policy" ||
      directive === "content-security-policy-report-only" ||
      directive === "refresh"
    ) {
      element.remove();
    }
  }
}

/** Use the result as srcDoc with VISUAL_REPLY_SANDBOX_ATTR. The nonce scopes height messages. */
export function buildSandboxedVisualHtml(
  rawHtml: string,
  options: { theme: "light" | "dark"; nonce: string; maxHeight?: number },
): string {
  const { nonce, maxHeight } = options;
  if (typeof nonce !== "string" || !VALID_NONCE.test(nonce)) {
    throw new TypeError("Invalid visual reply nonce");
  }
  const heightLimit = typeof maxHeight === "number" && Number.isFinite(maxHeight)
    ? clampHeight(maxHeight, VISUAL_HEIGHT_MAX)
    : VISUAL_HEIGHT_MAX;
  const theme = options.theme === "dark" ? "dark" : "light";

  const document = new DOMParser().parseFromString(rawHtml, "text/html");
  stripDocumentDirectives(document);

  const csp = document.createElement("meta");
  csp.httpEquiv = "Content-Security-Policy";
  csp.content = buildVisualReplyCsp();

  const style = document.createElement("style");
  const variables = Object.entries(THEME_VARS[theme]).map(([name, value]) => `  --elo-${name}: ${value};`).join("\n");
  style.textContent = `
:root {
${variables}
  color-scheme: ${theme};
  background: var(--elo-bg);
  color: var(--elo-fg);
  font: 14px/1.5 system-ui, sans-serif;
}
:where(*, *::before, *::after) { box-sizing: border-box; }
:where(body) { display: flow-root; margin: 0; padding: 12px; }
:where(img, svg, video, canvas) { max-width: 100%; }
:where(button, input, select, textarea) { font: inherit; }
`;

  const observer = document.createElement("script");
  observer.textContent = `
(() => {
  const nonce = ${JSON.stringify(nonce)};
  let pending = false;
  let lastHeight = 0;

  function scheduleHeight() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      const body = document.body;
      if (!body) return;
      const height = Math.min(${heightLimit}, Math.max(${VISUAL_HEIGHT_MIN}, body.scrollHeight, body.offsetHeight));
      if (height === lastHeight) return;
      lastHeight = height;
      window.parent.postMessage({ type: ${JSON.stringify(HEIGHT_MESSAGE_TYPE)}, nonce, height }, "*");
    });
  }

  window.addEventListener("load", scheduleHeight, true);
  document.addEventListener("DOMContentLoaded", () => {
    const resize = new ResizeObserver(scheduleHeight);
    resize.observe(document.documentElement);
    if (document.body) resize.observe(document.body);
    new MutationObserver(scheduleHeight).observe(document.documentElement, {
      attributes: true, childList: true, subtree: true, characterData: true,
    });
    scheduleHeight();
  }, { once: true });
})();
`;

  document.head.prepend(csp, style, observer);
  return `<!doctype html>\n${document.documentElement.outerHTML}`;
}

/** The caller also checks that the MessageEvent source is its iframe's contentWindow. */
export function parseVisualHeightMessage(data: unknown, expectedNonce: string): number | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;

  const type: unknown = Object.getOwnPropertyDescriptor(data, "type")?.value;
  const nonce: unknown = Object.getOwnPropertyDescriptor(data, "nonce")?.value;
  const height: unknown = Object.getOwnPropertyDescriptor(data, "height")?.value;
  if (type !== HEIGHT_MESSAGE_TYPE || typeof nonce !== "string" || nonce !== expectedNonce) return null;
  if (typeof height !== "number" || !Number.isFinite(height) || height <= 0) return null;
  return clampHeight(height, VISUAL_HEIGHT_MAX);
}
