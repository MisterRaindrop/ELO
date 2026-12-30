// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import ReactMarkdown from "react-markdown";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MCP_APP_MIME_TYPE, type McpAppDescriptor } from "../../../shared/mcp-apps";
import { ChatMarkdownContent } from "../chat/ChatMarkdownContent";
import { RichText } from "./ExecutionViews";

vi.mock("react-markdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-markdown")>();
  return { ...actual, default: vi.fn(actual.default) };
});

const parsed = () => vi.mocked(ReactMarkdown).mock.calls.map(([props]) => props.children);

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.mocked(ReactMarkdown).mockClear();
});

describe("streaming RichText", () => {
  it.each(["```", "~~~~"])("keeps the toolbar and parses an open %s fence just once across appends", (marker) => {
    const prefix = "## Example\n\n";
    let text = prefix + marker + "ts\nconst first = 1;\n";
    const { container, rerender } = render(<RichText text={text} streaming />);
    const code = container.querySelector("pre code")!;
    const toolbar = container.querySelector(".bot-code[data-lang='ts'] .bot-code__bar")!;
    expect(toolbar.querySelector(".bot-code__lang")?.textContent).toBe("ts");
    for (let i = 0; i < 64; i++) {
      text += "<img src=x> &" + "x".repeat(1000) + "\n";
      rerender(<RichText text={text} streaming />);
    }
    expect(parsed()).toHaveLength(1);
    expect(container.querySelector(".bot-code__bar")).toBe(toolbar);
    expect(container.querySelector("pre code")).toBe(code);
    expect(code.className).toBe("language-ts");
    expect(code.textContent).toBe(text.slice(prefix.length + marker.length + 3));
    expect(container.querySelector("img")).toBeNull();
    text += marker.slice(0, 2);
    rerender(<RichText text={text} streaming />);
    text += marker.slice(2) + "\n\n**after**";
    rerender(<RichText text={text} streaming />);
    expect(parsed()).toHaveLength(2);
    expect(container.querySelector("strong")?.textContent).toBe("after");
    const rendered = container.innerHTML;
    rerender(<RichText text={text} />);
    expect(parsed().at(-1)).toBe(text);
    expect(container.innerHTML).toBe(rendered);
    expect(container.querySelector(".bot-code__bar")).toBe(toolbar);
  });

  it("throttles a growing paragraph without starving the latest token, and flushes on completion", () => {
    vi.useFakeTimers();
    const prefix = "## Report\n\n";
    let text = prefix + "x".repeat(9000);
    const { container, rerender } = render(<RichText text={text} streaming />);
    text += " **first**";
    rerender(<RichText text={text} streaming />);
    act(() => vi.advanceTimersByTime(50));
    text += " **second**";
    rerender(<RichText text={text} streaming />);
    expect(parsed()).toHaveLength(1);
    act(() => vi.advanceTimersByTime(14));
    expect(parsed()).toHaveLength(2);
    expect(parsed().at(-1)).not.toContain("## Report");
    expect(container.querySelectorAll("strong")).toHaveLength(2);
    text += " **third**";
    rerender(<RichText text={text} streaming />);
    expect(parsed()).toHaveLength(2);
    rerender(<RichText text={text} />);
    expect(container.querySelectorAll("strong")).toHaveLength(3);
    act(() => vi.advanceTimersByTime(500));
    expect(parsed()).toHaveLength(3);
    expect(parsed().at(-1)).toBe(text);
  });

  it("interrupts throttled reference-dependent text on a rewrite and cancels on unmount", () => {
    vi.useFakeTimers();
    const text = "[ref]: /read\n\n" + "x".repeat(50_000);
    const { container, rerender, unmount } = render(<RichText text={text} streaming />);
    rerender(<RichText text={text + " [ref]"} streaming />);
    act(() => vi.advanceTimersByTime(200));
    expect(parsed()).toHaveLength(1);
    rerender(<RichText text={"**replacement**\n\n" + text} streaming />);
    expect(container.querySelector("strong")?.textContent).toBe("replacement");
    rerender(<RichText text={"**replacement**\n\n" + text + " more"} streaming />);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reuses completed GFM blocks and preserves the selected text through the final full parse", () => {
    const prefix = [
      "## Results", "", "**First** line", "second [line](https://example.org)", "",
      "- [x] one", "", "- [ ] two", "", "| a | b |", "|---|---|", "| 1 | 2 |", "",
      "```ts", "const a = 1;", "", "const b = 2;", "```", "",
    ].join("\n");
    const { container, rerender } = render(<RichText text={prefix} streaming />);
    const strong = container.querySelector("strong")!;
    const range = document.createRange();
    range.selectNodeContents(strong);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    rerender(<RichText text={prefix + "tail"} streaming />);
    rerender(<RichText text={prefix + "tail ~~done~~"} streaming />);
    expect(parsed()).toEqual([prefix, "\ntail", "\ntail ~~done~~"]);
    expect(container.querySelector("p br")).toBeTruthy();
    expect(container.querySelector("a")?.getAttribute("target")).toBe("_blank");
    expect(container.querySelectorAll("li input")).toHaveLength(2);
    expect(container.querySelectorAll("table td")).toHaveLength(2);
    expect(container.querySelector("pre code")?.textContent).toContain("1;\n\nconst b");
    expect(container.querySelector("del")?.textContent).toBe("done");
    const html = container.innerHTML;
    rerender(<RichText text={prefix + "tail ~~done~~"} />);
    expect(parsed().at(-1)).toBe(prefix + "tail ~~done~~");
    expect(container.innerHTML).toBe(html);
    expect(container.querySelector("strong")).toBe(strong);
    expect(selection.toString()).toBe("First");
  });

  it("only reparses the growing block, including its nested paragraphs, until it closes", () => {
    const prefix = "intro\n\n";
    const list = "1. first\n\n   second\n\n2. last";
    const { rerender } = render(<RichText text={prefix} streaming />);
    rerender(<RichText text={prefix + list} streaming />);
    rerender(<RichText text={prefix + list + "\n\nnext"} streaming />);
    rerender(<RichText text={prefix + list + "\n\nnext word"} streaming />);
    expect(parsed()).toEqual([prefix, "\n\n" + list, "\n\n" + list + "\n\nnext", "\n\nnext word"]);
    rerender(<RichText text="replacement" streaming />);
    expect(parsed().at(-1)).toBe("replacement");
  });

  it.each([
    ["link", "[guide][doc]", "[doc]: https://example.org", "a[href='https://example.org']"],
    ["nested link", "[guide][doc]", "> [doc]: /read", "a[href='/read']"],
    ["footnote", "Read[^1]", "[^1]: note", "section[data-footnotes]"],
  ])("resolves a late %s definition against the entire document", (_, first, definition, selector) => {
    const prefix = first + "\n\nMore.\n\n";
    const { container, rerender } = render(<RichText text={prefix} streaming />);
    rerender(<RichText text={prefix + definition} streaming />);
    expect(parsed().at(-1)).toBe(prefix + definition);
    expect(container.querySelector(selector)).toBeTruthy();
    rerender(<RichText text={prefix + definition + "\n\nEnd"} streaming />);
    expect(container.querySelector(selector)).toBeTruthy();
  });

  it.each([
    ["partial interrupts", "plain\n#", "word\n---", "x\n\nnext"],
    ["table", "A | B\n---", "|---\n1 | 2\n#", "literal\n\nnext"],
    ["table delimiter changes", "line\n2. x\n|--|", "more", "\nend"],
    ["fences", "start\n\n~~~~js\na\n\n", "~~~\n\nmore\n~~~~", "still code\n~~~~\n\nnext"],
    ["loose lists", "1. a\n\n2", ". b\n\n   nested\n\n", "3. c\n\nnext"],
    ["indented code", "start\n\n    example\n\n", "    more\n\n2", ") item"],
    ["quotes", "> foo\n>\n> bar\n#", "text\n\n", "> baz"],
    ["quote interrupting a paragraph", "first\n> 2. item\n", "more", "\n\nlast"],
    ["line endings", "\uFEFFhi\r\n\r", "\n\tcode\r\n\r\n", "你好\r\nend"],
  ])("matches a one-shot render at every update for %s", (_, ...chunks) => {
    const { container, rerender } = render(<></>);
    let text = "";
    for (const chunk of chunks) {
      text += chunk;
      rerender(<><RichText text={text} streaming /><RichText text={text} /></>);
      expect(container.children[0].innerHTML).toBe(container.children[1].innerHTML);
    }
  });

  it.each([
    ["elo-visual title=First", "<p>one</p>", ".chat-markdown-content iframe"],
    ["mcp-app", JSON.stringify({ _meta: { ui: { resourceUri: "ui://weather/report" } } }), ".mcp-app-card"],
  ])("preserves the preceding prose selection when the first %s fence closes", (info, body, card) => {
    const view = (suffix: string) => <ChatMarkdownContent content={"Keep **selected** text.\n\n" + suffix}
      renderMarkdown={(md, key) => <RichText key={key} text={md} streaming />} />;
    const { container, rerender } = render(view(""));
    const paragraph = container.querySelector("p")!;
    const text = paragraph.querySelector("strong")!.firstChild!;
    const selection = window.getSelection()!;
    selection.setBaseAndExtent(text, 0, text, 8);
    const open = "```" + info + "\n" + body + "\n";
    rerender(view(open));
    expect(container.querySelector(card)).toBeNull();
    expect(container.querySelector("p")).toBe(paragraph);
    rerender(view(open + "```"));
    expect(container.querySelector(card)).toBeTruthy();
    expect(container.querySelector("p")).toBe(paragraph);
    expect(selection.anchorNode).toBe(text);
    expect(selection.toString()).toBe("selected");
  });

  it("fetches an MCP resource once across pending and settled trailing updates and refreshes on reload", async () => {
    const onFetchHtml = vi.fn(async (_descriptor: McpAppDescriptor) => "<p>Sunny</p>");
    const view = (suffix: string, title = "Weather", serverName = "weather") => {
      const app = JSON.stringify({ serverName, toolName: "report", _meta: { ui: { title, resourceUri: "ui://weather/report" } } });
      return <ChatMarkdownContent content={["Intro", "```mcp-app", app, "```", suffix].join("\n")}
        mcpAppHandlers={{ onFetchHtml: (descriptor) => onFetchHtml(descriptor) }}
        renderMarkdown={(md, key) => <RichText key={key} text={md} streaming />} />;
    };
    const { container, rerender, findByTitle, getByRole } = render(view(""));
    rerender(view("After"));
    rerender(view("After the"));
    const frame = await findByTitle("Weather");
    rerender(view("After the card"));
    rerender(view("After the card.", "Forecast"));
    expect(onFetchHtml).toHaveBeenCalledTimes(1);
    expect(container.querySelector("iframe")).toBe(frame);
    expect(frame.title).toBe("Forecast");
    await act(async () => { fireEvent.click(getByRole("button", { name: "Reload" })); });
    expect(onFetchHtml).toHaveBeenCalledTimes(2);
    expect(onFetchHtml).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Forecast" }));
    await act(async () => { rerender(view("New server", "Forecast", "other")); });
    expect(onFetchHtml).toHaveBeenCalledTimes(3);
    expect(onFetchHtml).toHaveBeenLastCalledWith(expect.objectContaining({ serverName: "other" }));
  });

  it("keeps both visual cards and the MCP app mounted while the trailing Markdown streams", () => {
    const app = JSON.stringify({
      _meta: { ui: { title: "Weather", resourceUri: "ui://weather/report" } },
      content: [{ type: "resource", resource: { uri: "ui://weather/report", mimeType: MCP_APP_MIME_TYPE, text: "<p>Sunny</p>" } }],
    });
    const prefix = [
      "Intro", "```elo-visual title=First", "<p>one</p>", "```",
      "```mcp-app", app, "```", "```html-visual title=Last", "<p>two</p>", "```",
      "Stable text", "",
    ].join("\n");
    const view = (suffix: string) => <ChatMarkdownContent content={prefix + suffix}
      renderMarkdown={(md, key) => <RichText key={key} text={md} streaming />} />;
    const { container, rerender } = render(view("\n**end"));
    const frames = [...container.querySelectorAll("iframe")];
    expect(frames.map((frame) => frame.title)).toEqual(["First", "Weather", "Last"]);
    expect(frames.every((frame) => frame.getAttribute("sandbox") === "allow-scripts")).toBe(true);
    rerender(view("\n**end**"));
    expect(container.querySelectorAll("iframe")).toHaveLength(3);
    container.querySelectorAll("iframe").forEach((frame, index) => expect(frame).toBe(frames[index]));
    expect(container.querySelector("strong")?.textContent).toBe("end");
    expect(parsed().at(-1)).toBe("\n\n**end**");
  });

  it("evicts the least recently used complete reply by total characters and skips oversized replies", () => {
    const [a, b, c, d] = ["a", "b", "c", "d"].map((char) => char.repeat(300_000));
    const huge = "e".repeat(1_000_001);
    vi.mocked(ReactMarkdown).withImplementation(() => <></>, () => {
      const { rerender } = render(<RichText text={a} />);
      for (const text of [b, c, a, d, a, b, huge, a, huge]) rerender(<RichText text={text} />);
    });
    expect(parsed().map((text) => text?.[0])).toEqual(["a", "b", "c", "d", "b", "e", "e"]);
  });
});
