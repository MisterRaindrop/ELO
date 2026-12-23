// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatMarkdownContent } from "./ChatMarkdownContent";
import { VisualReplyCard, type VisualReplyBlockSegment } from "./VisualReplyCard";
import {
  buildVisualReplyCsp,
  extractVisualReplySegments,
  VISUAL_HEIGHT_MAX,
  VISUAL_REPLY_SANDBOX_ATTR,
} from "./visual-reply-engine";

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.theme;
  document.documentElement.className = "";
  vi.restoreAllMocks();
});

function extractNonceFromSrcDoc(srcDoc: string): string {
  const match = /const nonce = "([a-zA-Z0-9_-]{8,64})";/.exec(srcDoc);
  if (!match?.[1]) throw new Error("Failed to extract nonce from srcDoc");
  return match[1];
}

function makeSegment(overrides: Partial<VisualReplyBlockSegment> = {}): VisualReplyBlockSegment {
  return {
    kind: "visual",
    id: "visual-0",
    title: "Latency Chart",
    html: "<section><h1>Latency</h1><p>42ms</p></section>",
    initialHeight: 320,
    warnings: [],
    ...overrides,
  };
}

describe("VisualReplyCard", () => {
  it("renders a strictly sandboxed iframe (allow-scripts only, no allow-same-origin) with strict CSP and detected theme", () => {
    document.documentElement.dataset.theme = "light";
    const segment = makeSegment();
    render(<VisualReplyCard segment={segment} />);

    const iframe = screen.getByTitle("Latency Chart") as HTMLIFrameElement;
    expect(iframe.tagName).toBe("IFRAME");
    expect(iframe.getAttribute("sandbox")).toBe(VISUAL_REPLY_SANDBOX_ATTR);
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe.getAttribute("sandbox")).not.toContain("allow-same-origin");

    const srcDoc = iframe.getAttribute("srcdoc") ?? "";
    expect(srcDoc).toContain(buildVisualReplyCsp());
    expect(srcDoc).toContain("color-scheme: light");
    expect(srcDoc).toContain("--elo-bg: #ffffff");
    expect(iframe.style.height).toBe("320px");

    const nonce = extractNonceFromSrcDoc(srcDoc);
    expect(nonce).toMatch(/^[a-zA-Z0-9_-]{16}$/);
  });

  it("uses fallback title 'Visual Preview' when segment title is empty", () => {
    const segment = makeSegment({ title: "   " });
    render(<VisualReplyCard segment={segment} />);
    expect(screen.getByTitle("Visual Preview")).toBeInTheDocument();
  });

  it("accepts height postMessages ONLY when event.source === iframe.contentWindow AND nonce matches", () => {
    const segment = makeSegment({ initialHeight: 300 });
    render(<VisualReplyCard segment={segment} />);

    const iframe = screen.getByTitle("Latency Chart") as HTMLIFrameElement;
    const srcDoc = iframe.getAttribute("srcdoc") ?? "";
    const nonce = extractNonceFromSrcDoc(srcDoc);

    const fakeContentWindow = {} as Window;
    const spoofedWindow = {} as Window;
    Object.defineProperty(iframe, "contentWindow", {
      configurable: true,
      value: fakeContentWindow,
    });

    // 1. Spoofed source with valid nonce -> MUST be rejected
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        source: spoofedWindow,
        data: { type: "elo-visual-height", nonce, height: 640 },
      }));
    });
    expect(iframe.style.height).toBe("300px");

    // 2. Null source with valid nonce -> MUST be rejected
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        source: null,
        data: { type: "elo-visual-height", nonce, height: 640 },
      }));
    });
    expect(iframe.style.height).toBe("300px");

    // 3. Correct source with mismatched nonce -> MUST be rejected
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        source: fakeContentWindow,
        data: { type: "elo-visual-height", nonce: "wrong_nonce_1234", height: 640 },
      }));
    });
    expect(iframe.style.height).toBe("300px");

    // 4. Correct source AND matching nonce -> MUST update height
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        source: fakeContentWindow,
        data: { type: "elo-visual-height", nonce, height: 540 },
      }));
    });
    expect(iframe.style.height).toBe("540px");

    // 5. Out-of-range height with valid source + nonce -> clamped to VISUAL_HEIGHT_MAX
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        source: fakeContentWindow,
        data: { type: "elo-visual-height", nonce, height: 99999 },
      }));
    });
    expect(iframe.style.height).toBe(`${VISUAL_HEIGHT_MAX}px`);
  });

  it("toggles raw HTML source view and copies raw HTML to clipboard", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const segment = makeSegment({ html: "<div class=\"chart\">Hello Visual</div>" });
    render(<VisualReplyCard segment={segment} />);

    // Initially renders iframe, not source code
    expect(screen.getByTitle("Latency Chart")).toBeInTheDocument();
    expect(screen.queryByLabelText("Raw HTML source")).toBeNull();

    // Toggle View HTML on
    const viewBtn = screen.getByRole("button", { name: "View HTML" });
    fireEvent.click(viewBtn);

    const sourcePre = screen.getByLabelText("Raw HTML source");
    expect(sourcePre).toHaveTextContent('<div class="chart">Hello Visual</div>');
    expect(screen.queryByTitle("Latency Chart")).toBeNull();
    expect(screen.getByRole("button", { name: "Hide HTML" })).toHaveAttribute("aria-pressed", "true");

    // Toggle back to iframe preview
    fireEvent.click(screen.getByRole("button", { name: "Hide HTML" }));
    expect(screen.getByTitle("Latency Chart")).toBeInTheDocument();

    // Copy HTML
    const copyBtn = screen.getByRole("button", { name: "Copy HTML" });
    await act(async () => {
      fireEvent.click(copyBtn);
    });
    expect(writeText).toHaveBeenCalledWith('<div class="chart">Hello Visual</div>');
    expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
  });

  it("opens a fullscreen modal dialog with sandboxed iframe and closes on Escape or Close button", () => {
    const segment = makeSegment();
    render(<VisualReplyCard segment={segment} />);

    expect(screen.queryByRole("dialog")).toBeNull();

    // Open modal
    fireEvent.click(screen.getByRole("button", { name: "Expand" }));
    const dialog = screen.getByRole("dialog", { name: "Latency Chart" });
    expect(dialog).toHaveAttribute("aria-modal", "true");

    const modalIframe = within(dialog).getByTitle("Latency Chart") as HTMLIFrameElement;
    expect(modalIframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(modalIframe.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(modalIframe.getAttribute("srcdoc")).toContain(buildVisualReplyCsp());

    // Close via Escape key
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();

    // Reopen and close via Close button
    fireEvent.click(screen.getByRole("button", { name: "Expand" }));
    const reopened = screen.getByRole("dialog", { name: "Latency Chart" });
    fireEvent.click(within(reopened).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("displays security warnings badge when warnings exist and expands details on click", () => {
    const clean = makeSegment({ warnings: [] });
    const { rerender } = render(<VisualReplyCard segment={clean} />);
    expect(screen.queryByRole("button", { name: /security warning/i })).toBeNull();

    const warned = makeSegment({
      warnings: [
        { code: "private-network", message: "This visual references a private network or local file URL." },
        { code: "cookie-access", message: "This visual references document cookies." },
      ],
    });
    rerender(<VisualReplyCard segment={warned} />);

    const badge = screen.getByRole("button", { name: /2 security warnings/i });
    expect(badge).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("This visual references document cookies.")).toBeNull();

    fireEvent.click(badge);
    expect(badge).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("private-network")).toBeInTheDocument();
    expect(screen.getByText("This visual references a private network or local file URL.")).toBeInTheDocument();
    expect(screen.getByText("cookie-access")).toBeInTheDocument();
    expect(screen.getByText("This visual references document cookies.")).toBeInTheDocument();

    fireEvent.click(badge);
    expect(badge).toHaveAttribute("aria-expanded", "false");

    // Hovering also reveals warning details
    fireEvent.mouseEnter(badge.parentElement!);
    expect(badge).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("This visual references document cookies.")).toBeInTheDocument();
    fireEvent.mouseLeave(badge.parentElement!);
    expect(badge).toHaveAttribute("aria-expanded", "false");
  });
});

describe("ChatMarkdownContent", () => {
  it("takes the zero-overhead fast path for ordinary markdown and preserves normal ```html blocks", () => {
    const markdown = "Here is normal HTML:\n\n```html\n<div class=\"plain\">Not a visual card</div>\n```\n";
    const renderMarkdown = vi.fn((md: string, key: string) => (
      <div data-testid={`md-${key}`}>{md}</div>
    ));

    render(<ChatMarkdownContent content={markdown} renderMarkdown={renderMarkdown} />);

    expect(renderMarkdown).toHaveBeenCalledTimes(1);
    expect(renderMarkdown).toHaveBeenCalledWith(markdown, "md-0");
    expect(screen.queryByTitle("Visual Preview")).toBeNull();
    expect(document.querySelector("iframe")).toBeNull();
  });

  it("interleaves markdown segments with VisualReplyCard while preserving surrounding prose and ordinary ```html blocks", () => {
    const markdown = [
      "Intro paragraph.",
      "",
      '```html-visual title="Throughput" height=360',
      "<svg><rect width='10' height='10'/></svg>",
      "```",
      "",
      "Plain snippet:",
      "```html",
      "<p>Keep as markdown</p>",
      "```",
      "",
      '```elo-visual title="Errors"',
      "<p>0 errors</p>",
      "```",
      "",
      "Outro paragraph.",
    ].join("\n");

    const segments = extractVisualReplySegments(markdown);
    expect(segments.filter((s) => s.kind === "visual")).toHaveLength(2);

    const renderedMarkdownChunks: string[] = [];
    render(
      <ChatMarkdownContent
        content={markdown}
        renderMarkdown={(md, key) => {
          renderedMarkdownChunks.push(md);
          return <div key={key} data-testid={key}>{md}</div>;
        }}
      />,
    );

    const iframes = document.querySelectorAll("iframe");
    expect(iframes).toHaveLength(2);
    expect(screen.getByTitle("Throughput")).toHaveAttribute("sandbox", "allow-scripts");
    expect(screen.getByTitle("Errors")).toHaveAttribute("sandbox", "allow-scripts");
    expect(renderedMarkdownChunks.join("\n")).toContain("Intro paragraph.");
    expect(renderedMarkdownChunks.join("\n")).toContain("<p>Keep as markdown</p>");
    expect(renderedMarkdownChunks.join("\n")).toContain("Outro paragraph.");
  });
});
