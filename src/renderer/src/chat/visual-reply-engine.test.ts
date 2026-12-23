// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest";
import {
  buildSandboxedVisualHtml,
  buildVisualReplyCsp,
  extractVisualReplySegments,
  hasVisualReplyBlock,
  parseVisualHeightMessage,
  scanVisualHtmlWarnings,
  VISUAL_HEIGHT_MAX,
  VISUAL_HEIGHT_MIN,
  VISUAL_REPLY_SANDBOX_ATTR,
} from "./visual-reply-engine";

const NONCE = "visual_nonce-01";
const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none';";

function parseHtml(html: string): Document {
  return new DOMParser().parseFromString(html, "text/html");
}

describe("visual reply fences", () => {
  it("extracts the three tags in order while preserving the surrounding Markdown", () => {
    const markdown = "## Results\r\n\r\n"
      + '```html-visual title="Latency Breakdown" height=420\r\n<section>Latency</section>\r\n```\r\n'
      + "More details\n\n"
      + "```elo-visual title='Request count' height=90\n<p>5</p>\n```\n"
      + '```html visual title="Queue" height=9000\n<p>0</p>\n```\n'
      + "Done.\n";

    expect(hasVisualReplyBlock(markdown)).toBe(true);
    expect(extractVisualReplySegments(markdown)).toEqual([
      { kind: "markdown", content: "## Results\r\n\r\n" },
      { kind: "visual", id: "visual-0", title: "Latency Breakdown", html: "<section>Latency</section>", initialHeight: 420, warnings: [] },
      { kind: "markdown", content: "More details\n\n" },
      { kind: "visual", id: "visual-1", title: "Request count", html: "<p>5</p>", initialHeight: 120, warnings: [] },
      { kind: "visual", id: "visual-2", title: "Queue", html: "<p>0</p>", initialHeight: 1600, warnings: [] },
      { kind: "markdown", content: "Done.\n" },
    ]);
  });

  it("respects fence length, closing syntax, indentation and carriage returns", () => {
    const markdown = "  ````HTML\tvisual\r  <pre>\r  ```\r  ```` trailing\r    </pre>\r  ````` \t\rTail";
    expect(hasVisualReplyBlock(markdown)).toBe(true);
    expect(extractVisualReplySegments(markdown)).toEqual([
      { kind: "visual", id: "visual-0", title: "Visual reply", html: "<pre>\r```\r```` trailing\r  </pre>", initialHeight: 320, warnings: [] },
      { kind: "markdown", content: "Tail" },
    ]);
  });

  it.each([
    "Here is ```html-visual inline``` text",
    "```html\n<div>Normal HTML</div>\n```",
    "```html-visualization\n<p>Other language</p>\n```",
    "```html-visual\n<p>Still streaming</p>",
    "````html-visual\n<p>Short closer</p>\n```",
    "```elo-visual\n<p>Wrong closer</p>\n~~~",
    "````markdown\n```html-visual\n<p>Example</p>\n```\n````",
    "~~~\n```elo-visual\n<p>Example</p>\n```\n~~~",
    "    ```html-visual\n    <p>Indented code</p>\n    ```",
  ])("leaves ordinary or incomplete Markdown alone (%j)", (markdown) => {
    expect(hasVisualReplyBlock(markdown)).toBe(false);
    expect(extractVisualReplySegments(markdown)).toEqual([{ kind: "markdown", content: markdown }]);
  });

  it("defaults malformed attributes, attaches warnings, and keeps a later incomplete visual in Markdown", () => {
    const complete = '```html-visual title="" height=Infinity extra="height=775"\n<a href="http://localhost/">Local</a>\n```\n';
    const incomplete = "```elo-visual\n<p>Still streaming";
    expect(extractVisualReplySegments(complete + incomplete)).toEqual([
      {
        kind: "visual",
        id: "visual-0",
        title: "Visual reply",
        html: '<a href="http://localhost/">Local</a>',
        initialHeight: 320,
        warnings: [expect.objectContaining({ code: "private-network" })],
      },
      { kind: "markdown", content: incomplete },
    ]);
  });
});

describe("visual HTML warnings", () => {
  it.each([
    "http://localhost:3000/",
    "https://dev.localhost./",
    "http://127.0.0.1:8080/",
    "https://[::1]:8080/",
    "http://10.4.5.6/",
    "//192.168.0.20/",
    "http://172.16.0.1/",
    "ws://172.31.255.254/",
    "http://169.254.50.1/",
    "file:///tmp/visual-fixture.svg",
  ])("warns about a private or local URL (%s)", (url) => {
    expect(scanVisualHtmlWarnings(`<img src="${url}">`)).toEqual([
      expect.objectContaining({ code: "private-network", message: expect.any(String) }),
    ]);
  });

  it("recognizes each warning once across scripts and HTML attributes", () => {
    const html = `
      <script>
        window . parent; window.top;
        top . location; document . cookie;
        fetch("http://localhost/"); fetch("http://127.0.0.1/");
      </script>
      <FORM title="A > B"
        ACTION = '/submit'></FORM>`;
    expect(scanVisualHtmlWarnings(html).map(({ code }) => code)).toEqual([
      "private-network", "parent-access", "external-form", "top-navigation", "cookie-access",
    ]);
  });

  it("avoids marking public hosts, quoted attributes and similar identifiers", () => {
    const html = `
      <img src="https://localhost.example/127.0.0.1">
      <img src="https://example.com/10.1.2.3">
      <img src="https://172.15.0.1/">
      <img src="https://172.32.0.1/">
      <form data-action="/resource" title="word action=example"></form>
      <script>window.parentNode; document.cookieStore; top.locationName;</script>`;
    expect(scanVisualHtmlWarnings(html)).toEqual([]);
  });
});

describe("sandboxed visual documents", () => {
  it("permits only scripts in the iframe sandbox and uses the strict CSP", () => {
    expect(VISUAL_REPLY_SANDBOX_ATTR).toBe("allow-scripts");
    expect(buildVisualReplyCsp()).toBe(CSP);
  });

  it.each(["light", "dark"] as const)("wraps a fragment and injects the %s theme", (theme) => {
    const result = buildSandboxedVisualHtml("<article>Widget</article>", { theme, nonce: NONCE });
    const document = parseHtml(result);
    expect(result.startsWith("<!doctype html>")).toBe(true);
    expect(document.doctype?.name).toBe("html");
    expect(document.head.firstChild).toBe(document.querySelector('meta[http-equiv="Content-Security-Policy"]'));
    expect(document.head.firstElementChild?.getAttribute("content")).toBe(CSP);
    expect(document.body.innerHTML).toBe("<article>Widget</article>");
    const css = document.querySelector("style")?.textContent;
    for (const token of ["bg", "surface", "fg", "muted", "border", "accent"]) {
      expect(css).toContain(`--elo-${token}:`);
    }
    expect(css).toContain(`color-scheme: ${theme}`);
    expect(css).toContain(theme === "light" ? "--elo-bg: #ffffff" : "--elo-bg: #1b1b1d");
  });

  it("strips injected directives from a full document while preserving its legitimate content", () => {
    const raw = `<!DOCTYPE html>
      <html lang="en">
        <head>
          <BASE target="_top" href="https://example.invalid/">
          <meta content="img-src https://example.invalid/" HTTP-EQUIV='Content-Security-Policy'>
          <meta http-equiv=&#67;ontent-Security-Policy content="default-src *">
          <meta http-equiv="Refresh" content="0; url=https://example.invalid/">
          <meta name="description" content="Widget">
          <title>Widget</title>
          <style>p::before { content: "<base>"; }</style>
        </head>
        <body class="widget">
          <p>Hello</p>
          <template><base href="https://example.invalid/"><strong>Preserved</strong></template>
          <script>console.log('<meta http-equiv="Content-Security-Policy">');</script>
        </body>
      </html>`;
    const document = parseHtml(buildSandboxedVisualHtml(raw, { theme: "dark", nonce: NONCE }));
    expect(document.documentElement.lang).toBe("en");
    expect(document.body.className).toBe("widget");
    expect(document.title).toBe("Widget");
    expect(document.body.querySelector("p")?.textContent).toBe("Hello");
    expect(document.querySelector('meta[name="description"]')?.getAttribute("content")).toBe("Widget");
    expect(document.querySelectorAll("meta[http-equiv]")).toHaveLength(1);
    expect(document.head.firstElementChild?.getAttribute("content")).toBe(CSP);
    expect(document.querySelector("base")).toBeNull();
    const template = document.querySelector("template");
    expect(template?.content.querySelector("base")).toBeNull();
    expect(template?.content.textContent).toBe("Preserved");
    expect(document.head.querySelectorAll("style")[1]?.textContent).toContain('content: "<base>"');
    expect(document.body.querySelector("script")?.textContent).toContain('<meta http-equiv="Content-Security-Policy">');
  });

  it.each(["", "short", "a".repeat(65), `${NONCE}\n`, "abc defgh", '</script><script>"'])(
    "rejects an invalid nonce (%j)",
    (nonce) => expect(() => buildSandboxedVisualHtml("", { theme: "dark", nonce })).toThrow(TypeError),
  );

  it("coalesces observer callbacks, reports changes in both directions, and honors the height cap", () => {
    const html = buildSandboxedVisualHtml("<p>Widget</p>", { theme: "dark", nonce: NONCE, maxHeight: 480 });
    const script = parseHtml(html).head.querySelector("script")?.textContent;
    expect(script).toBeTruthy();

    const postMessage = vi.fn();
    const frame = vi.fn<(callback: () => void) => void>();
    const targetWindow = Object.assign(new EventTarget(), { parent: { postMessage } });
    const body = { scrollHeight: 600, offsetHeight: 450 };
    const documentElement = {};
    const targetDocument = Object.assign(new EventTarget(), { body, documentElement });
    const observeResize = vi.fn();
    const observeMutation = vi.fn();
    const resizeObserver = vi.fn(function (_callback: () => void) { return { observe: observeResize }; });
    const mutationObserver = vi.fn(function (_callback: () => void) { return { observe: observeMutation }; });

    const run = new Function("window", "document", "requestAnimationFrame", "ResizeObserver", "MutationObserver", script ?? "");
    run(targetWindow, targetDocument, frame, resizeObserver, mutationObserver);
    targetDocument.dispatchEvent(new Event("DOMContentLoaded"));
    const resize = resizeObserver.mock.calls[0][0];
    const mutate = mutationObserver.mock.calls[0][0];
    expect(observeResize).toHaveBeenCalledWith(body);
    expect(observeMutation).toHaveBeenCalledWith(documentElement, expect.objectContaining({ subtree: true }));

    targetWindow.dispatchEvent(new Event("load"));
    resize();
    mutate();
    expect(frame).toHaveBeenCalledTimes(1);
    frame.mock.calls[0][0]();
    expect(postMessage).toHaveBeenLastCalledWith({ type: "elo-visual-height", nonce: NONCE, height: 480 }, "*");

    resize();
    frame.mock.calls[1][0]();
    expect(postMessage).toHaveBeenCalledTimes(1);

    body.scrollHeight = 80;
    body.offsetHeight = 60;
    mutate();
    frame.mock.calls[2][0]();
    expect(postMessage).toHaveBeenLastCalledWith({ type: "elo-visual-height", nonce: NONCE, height: VISUAL_HEIGHT_MIN }, "*");
  });
});

describe("height messages", () => {
  const message = { type: "elo-visual-height", nonce: NONCE, height: 612.5 };

  it("accepts a matching message and clamps only out-of-range heights", () => {
    expect(parseVisualHeightMessage(message, NONCE)).toBe(612.5);
    expect(parseVisualHeightMessage({ ...message, height: 1 }, NONCE)).toBe(VISUAL_HEIGHT_MIN);
    expect(parseVisualHeightMessage({ ...message, height: 8000 }, NONCE)).toBe(VISUAL_HEIGHT_MAX);
  });

  it.each([null, undefined, 320, "message", [], {}, { type: message.type, nonce: NONCE }])(
    "rejects malformed data (%j)",
    (data) => expect(parseVisualHeightMessage(data, NONCE)).toBeNull(),
  );

  it.each([0, -1, NaN, Infinity, -Infinity, "320", null, true, { value: 320 }])(
    "rejects invalid heights (%s)",
    (height) => expect(parseVisualHeightMessage({ ...message, height }, NONCE)).toBeNull(),
  );

  it("requires the exact nonce, message type and own data fields", () => {
    expect(parseVisualHeightMessage(message, "different_nonce")).toBeNull();
    expect(parseVisualHeightMessage({ ...message, nonce: NONCE.toUpperCase() }, NONCE)).toBeNull();
    expect(parseVisualHeightMessage({ ...message, type: "height" }, NONCE)).toBeNull();
    expect(parseVisualHeightMessage(Object.assign([], message), NONCE)).toBeNull();
    expect(parseVisualHeightMessage(Object.create(message), NONCE)).toBeNull();
    const get = vi.fn(() => message.height);
    const accessor = Object.defineProperty({ ...message }, "height", { get });
    expect(parseVisualHeightMessage(accessor, NONCE)).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });
});
