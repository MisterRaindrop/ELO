// @vitest-environment jsdom
import "../testing/codemirror-dom";
import "@testing-library/jest-dom/vitest";
import { EditorView } from "@codemirror/view";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MarkdownDocumentView, type MarkdownFlush } from "./MarkdownDocumentView";
import { MarkdownAssetCache } from "./asset-cache";
import type { MarkdownTransfer } from "./document-controller";
import { documentText, mockClient, request } from "./test-client";

const mermaid = vi.hoisted(() => ({ render: vi.fn(), initialize: vi.fn() }));
vi.mock("mermaid", () => ({ default: mermaid }));

const props = { ...request, colorScheme: "dark" as const, language: "en" as const, workspaceRoot: "/repo" };
const create = vi.fn(() => "blob:private"), revoke = vi.fn();
beforeEach(() => {
  const permissions = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => permissions.get(key), setItem: (key: string, value: string) => permissions.set(key, value) });
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: create, revokeObjectURL: revoke }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.clearAllMocks(); });

async function editor() {
  const node = await screen.findByRole("textbox", { name: "Markdown editor" });
  return EditorView.findFromDOM(node)!;
}

it("shows the requested source line, retargets the same tab, and searches, nests and jumps by AST outline", async () => {
  const { client } = mockClient("# First\n\nsection\n\n## Second\n\n### Third\n\n# Fourth");
  const view = render(<MarkdownDocumentView {...props} client={client} targetLine={3} />);
  const cm = await editor();
  await waitFor(() => expect(view.container.querySelector<HTMLElement>(".md-target")?.dataset.line).toBe("3"));
  expect(cm.state.selection.main.head).toBe(cm.state.doc.line(3).from);
  view.rerender(<MarkdownDocumentView {...props} client={client} targetLine={7} />);
  expect(cm.state.selection.main.head).toBe(cm.state.doc.line(7).from);
  expect(client.read).toHaveBeenCalledOnce();
  expect(screen.queryByRole("navigation")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Outline" }));
  const outline = within(screen.getByRole("navigation"));
  expect(await outline.findByRole("button", { name: "Third" })).toHaveAttribute("aria-current", "location");
  fireEvent.click(outline.getByRole("button", { name: "Collapse First" }));
  expect(outline.queryByRole("button", { name: "Second" })).toBeNull();
  expect(outline.getByRole("button", { name: "First" })).toHaveAttribute("aria-current", "location");
  fireEvent.change(outline.getByRole("searchbox"), { target: { value: "missing" } });
  expect(outline.getByText("No matching headings")).toBeVisible();
  fireEvent.change(outline.getByRole("searchbox"), { target: { value: "second" } });
  expect(outline.queryByRole("tree")).toBeNull();
  fireEvent.click(outline.getByRole("button", { name: "Second" }));
  expect(screen.queryByRole("navigation")).toBeNull();
  expect(cm.contentDOM.querySelector(".md-target")).toHaveAttribute("data-line", "5");
  expect(cm.contentDOM.querySelector(".md-target")).toHaveClass("md-heading", "md-h2");
  expect(cm.state.selection.main.head).toBe(cm.state.doc.line(7).from);
});

it("keeps the full chapter under one guide and restores folded branches after a flat search", async () => {
  const { client } = mockClient([
    "# 周末读书会选书指南", "## 投票规则", "## 主持人操作步骤", "### 计票脚本",
    "##### 参数说明", "### 本期计票结果", "## 会前清单",
  ].join("\n"));
  render(<MarkdownDocumentView {...props} client={client} targetLine={6} />);
  await editor();
  fireEvent.click(screen.getByRole("button", { name: "Outline" }));
  const outline = within(screen.getByRole("navigation"));
  const tree = await outline.findByRole("tree", { name: "Document outline" });
  const chapter = within(tree).getByRole("treeitem", { name: "周末读书会选书指南", expanded: true });
  const steps = within(tree).getByRole("treeitem", { name: "主持人操作步骤", expanded: true });
  const script = within(tree).getByRole("treeitem", { name: "计票脚本" });
  const branch = (node: HTMLElement) => Array.from(node.querySelectorAll(':scope > .md-outline-children[role="group"] > [role="treeitem"]'),
    child => child.getAttribute("aria-label"));
  expect(tree.children).toHaveLength(1);
  expect(branch(chapter)).toEqual(["投票规则", "主持人操作步骤", "会前清单"]);
  expect(branch(steps)).toEqual(["计票脚本", "本期计票结果"]);
  expect(branch(script)).toEqual(["参数说明"]);

  const label = (name: string) => outline.getByRole("button", { name });
  expect(label("本期计票结果")).toHaveAttribute("aria-current", "location");
  const parent = label("主持人操作步骤");
  parent.scrollIntoView = vi.fn();
  fireEvent.click(label("Collapse 主持人操作步骤"));
  expect(steps).toHaveAttribute("aria-expanded", "false");
  expect(steps.querySelector('[role="group"]')).toBeNull();
  expect(parent).toHaveAttribute("aria-current", "location");
  expect(parent.scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
  expect(branch(chapter)).toEqual(["投票规则", "主持人操作步骤", "会前清单"]);

  const search = outline.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "计票" } });
  expect(outline.queryByRole("tree")).toBeNull();
  expect(outline.queryByRole("group")).toBeNull();
  expect(outline.getAllByRole("listitem").map(row => row.textContent)).toEqual(["计票脚本", "本期计票结果"]);
  expect(label("本期计票结果")).toHaveAttribute("aria-current", "location");
  fireEvent.change(search, { target: { value: "" } });
  expect(label("Expand 主持人操作步骤")).toHaveAttribute("aria-expanded", "false");
  expect(label("主持人操作步骤")).toHaveAttribute("aria-current", "location");
  fireEvent.click(label("Expand 主持人操作步骤"));
  expect(label("本期计票结果")).toHaveAttribute("aria-current", "location");
  fireEvent.keyDown(search, { key: "Escape" });
  expect(screen.queryByRole("navigation")).toBeNull();
});

it("navigates visible outline rows with the keyboard and skips collapsed descendants", async () => {
  const { client } = mockClient("# First\n## Child\n# Last");
  render(<MarkdownDocumentView {...props} client={client} />);
  await editor();
  fireEvent.click(screen.getByRole("button", { name: "Outline" }));
  const tree = within(await screen.findByRole("tree"));
  const first = tree.getByRole("button", { name: "First" });
  const child = tree.getByRole("button", { name: "Child" });
  const last = tree.getByRole("button", { name: "Last" });
  fireEvent.keyDown(first, { key: "ArrowRight" });
  expect(child).toHaveFocus();
  fireEvent.keyDown(child, { key: "ArrowLeft" });
  expect(first).toHaveFocus();
  fireEvent.keyDown(first, { key: "ArrowLeft" });
  expect(child).not.toBeInTheDocument();
  fireEvent.keyDown(first, { key: "ArrowDown" });
  expect(last).toHaveFocus();
  fireEvent.keyDown(last, { key: "Home" });
  expect(first).toHaveFocus();
  fireEvent.keyDown(first, { key: "ArrowRight" });
  expect(tree.getByRole("button", { name: "Child" })).toBeVisible();
  fireEvent.keyDown(first, { key: "Escape" });
  expect(screen.queryByRole("navigation")).toBeNull();
});

it("opens native search and replace, saves from the search field and retains one editor on hot refresh", async () => {
  const { client, change } = mockClient("first\nsecond");
  render(<MarkdownDocumentView {...props} client={client} />);
  const cm = await editor();
  act(() => cm.dispatch({ changes: { from: 0, insert: "edit " } }));
  expect(screen.getByLabelText("Unsaved changes")).toBeTruthy();
  fireEvent.keyDown(cm.contentDOM, { key: "f", metaKey: true });
  expect(screen.getByRole("textbox", { name: "Find" })).toBeTruthy();
  fireEvent.keyDown(cm.contentDOM, { key: "ƒ", code: "KeyF", metaKey: true, altKey: true });
  const replace = screen.getByRole("textbox", { name: "Replace" });
  fireEvent.keyDown(replace, { key: "s", metaKey: true });
  await waitFor(() => expect(screen.queryByLabelText("Unsaved changes")).toBeNull());
  expect(client.save).toHaveBeenCalledWith(expect.objectContaining({ content: "edit first\nsecond", expectedDiskVersion: "v1" }));
  client.read.mockResolvedValue(documentText("new first\nsecond", "outside"));
  act(() => change("outside"));
  await waitFor(() => expect(cm.state.doc.toString()).toBe("new first\nsecond"));
  expect(await editor()).toBe(cm);
});

it("keeps conflicts visible until ignore, explicit overwrite or confirmed reload", async () => {
  const { client, change } = mockClient("initial");
  render(<MarkdownDocumentView {...props} client={client} />);
  const cm = await editor();
  act(() => cm.dispatch({ changes: { from: 0, insert: "my " } }));
  act(() => change("v3"));
  fireEvent.click(within(screen.getByRole("alert")).getByText("Ignore"));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(client.save).not.toHaveBeenCalled();
  act(() => change("v4"));
  fireEvent.click(screen.getByRole("button", { name: "Overwrite" }));
  await waitFor(() => expect(client.save).toHaveBeenCalledWith(expect.objectContaining({ forceOverwrite: true, content: "my initial" })));
  act(() => cm.dispatch({ changes: { from: 0, insert: "extra " } }));
  act(() => change("v5"));
  vi.spyOn(window, "confirm").mockReturnValue(true);
  client.read.mockResolvedValue(documentText("from disk", "v5"));
  fireEvent.click(within(screen.getByRole("alert")).getByText("Reload"));
  await waitFor(() => expect(cm.state.doc.toString()).toBe("from disk"));
});

it("provides draft, mode, cursor, outline and scroll state without creating a window", async () => {
  const { client } = mockClient();
  const transfer: MarkdownTransfer = {
    draft: "# Local\nunsaved", diskVersion: "v1", dirty: true, mode: "source", outlineOpen: true, scrollLine: 1,
    cursor: { anchor: 3, head: 5 },
  };
  let flush: MarkdownFlush | null = null;
  const popout = vi.fn();
  const mounted = render(<MarkdownDocumentView {...props} initialTransfer={transfer} client={client}
    onRegisterFlushState={value => { flush = value; }} onRequestPopout={popout} />);
  const cm = await editor();
  expect(cm.state.doc.toString()).toBe(transfer.draft);
  expect(flush!()).toEqual(transfer);
  expect(client.read).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Open in window" }));
  expect(popout).toHaveBeenCalledWith(transfer);
  mounted.unmount();
  expect(flush).toBeNull();
});

it("loads a relative image once, opens the lightbox and releases URLs on switch and unmount", async () => {
  const { client } = mockClient("![a](./a.png)\n\n![b](./a.png)");
  const view = render(<MarkdownDocumentView {...props} client={client} />);
  const image = await screen.findByAltText("a");
  expect(image).toHaveAttribute("src", "blob:private");
  expect(client.asset).toHaveBeenCalledExactlyOnceWith({
    hostId: request.hostId, documentPath: request.filePath, workspaceRoot: "/repo", src: "./a.png", allowRemote: false,
  });
  expect(create).toHaveBeenCalledOnce();
  fireEvent.click(image);
  expect(screen.getByRole("dialog")).toBeTruthy();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  view.rerender(<MarkdownDocumentView {...props} filePath="/repo/other.md" client={client} />);
  expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:private");
  await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
  view.unmount();
  expect(revoke).toHaveBeenCalledTimes(2);
});

it("blocks HTTPS by default, retries a failed load, and remembers consent only for the approved domain", async () => {
  const { client } = mockClient("![remote](https://cdn.example/x.png)");
  client.asset.mockRejectedValueOnce(new Error("offline"));
  const view = render(<MarkdownDocumentView {...props} client={client} />);
  const load = await screen.findByText("Load image");
  expect(client.asset).not.toHaveBeenCalled();
  fireEvent.click(load);
  fireEvent.click(await screen.findByText("Retry"));
  await screen.findByAltText("remote");
  expect(client.asset).toHaveBeenCalledTimes(2);
  expect(client.asset).toHaveBeenLastCalledWith(expect.objectContaining({ allowRemote: true }));
  view.rerender(<MarkdownDocumentView {...props} filePath="/2.md" client={client} />);
  fireEvent.click(await screen.findByText("Allow domain"));
  await screen.findByAltText("remote");
  client.read.mockResolvedValue(documentText("![same](https://cdn.example/next)\n\n![private](https://new.example/other)"));
  view.rerender(<MarkdownDocumentView {...props} filePath="/3.md" client={client} />);
  await screen.findByAltText("same");
  expect(screen.getByText("new.example")).toBeTruthy();
  expect(client.asset).toHaveBeenCalledTimes(4);
});

it("never allocates a blob for a late load from a disposed cache", async () => {
  const { client } = mockClient();
  const cache = new MarkdownAssetCache(client, request);
  const result = cache.load("asset.png");
  cache.clear();
  await expect(result).rejects.toThrow(/detached/);
  expect(create).not.toHaveBeenCalled();
  for (const src of ["data:x", "file:///tmp/a", "http://x.test/secret", "//example.org", "javascript:run()"]) {
    await expect(cache.load(src, true)).rejects.toThrow(/denied/);
  }
  expect(client.asset).toHaveBeenCalledOnce();
});

it("revokes hidden tab images and restores the same editor, dirty content and cursor when shown again", async () => {
  const { client } = mockClient("![photo](./a.png)\n\nwords");
  const mounted = render(<MarkdownDocumentView {...props} client={client} />);
  const view = await editor();
  await screen.findByAltText("photo");
  act(() => view.dispatch({ changes: { from: view.state.doc.length, insert: "!" }, selection: { anchor: view.state.doc.length + 1 } }));
  mounted.rerender(<MarkdownDocumentView {...props} client={client} active={false} />);
  expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:private");
  mounted.rerender(<MarkdownDocumentView {...props} client={client} />);
  await screen.findByAltText("photo");
  expect(create).toHaveBeenCalledTimes(2);
  expect(await editor()).toBe(view);
  expect(view.state.doc.toString()).toContain("words!");
  expect(view.state.selection.main.anchor).toBe(view.state.doc.length);
  expect(screen.getByLabelText("Unsaved changes")).toBeTruthy();
  expect(client.read).toHaveBeenCalledOnce();
});

it("shows a persistent outline at wide widths and keeps it open while navigating", async () => {
  const { client } = mockClient("# First\n\n## Second");
  const width = Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth")!.get!;
  vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function(this: Element) {
    return this.classList.contains("md-document") ? 880 : width.call(this);
  });
  render(<MarkdownDocumentView {...props} client={client} />);
  const cm = await editor();
  const nav = await screen.findByRole("navigation");
  fireEvent.click(await within(nav).findByRole("button", { name: "Second" }));
  expect(nav).toBeVisible();
  expect(within(nav).getByText("Second")).toHaveAttribute("aria-current", "location");
  expect(cm.contentDOM.querySelector(".md-target")).toHaveClass("md-heading", "md-h2");
  fireEvent.click(within(nav).getByRole("button", { name: "First" }));
  expect(cm.contentDOM.querySelectorAll(".md-target")).toHaveLength(1);
  expect(cm.contentDOM.querySelector(".md-target")).toHaveClass("md-heading", "md-h1");
  expect(cm.contentDOM.querySelector(".md-target")).toHaveAttribute("data-line", "1");
  fireEvent.click(screen.getByRole("button", { name: "Outline" }));
  expect(screen.queryByRole("navigation")).toBeNull();
});

it("draws Mermaid only near the viewport, changes theme, copies the fence body and enters source editing", async () => {
  const diagram = "flowchart TB\nA --> B";
  const { client } = mockClient("start\n\n```mermaid\n" + diagram + "\n```\n\nend");
  const clipboard = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", Object.assign(Object.create(window.navigator), { clipboard: { writeText: clipboard } }));
  mermaid.render.mockResolvedValue({ svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 200"/>' });
  let reveal!: () => void;
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
    observe(node: Element) {
      if (node.classList.contains("md-diagram")) reveal = () => this.callback([{ isIntersecting: true }]);
    }
    unobserve() {}
    disconnect() {}
  });
  const view = render(<MarkdownDocumentView {...props} client={client} />);
  const cm = await editor();
  expect(mermaid.render).not.toHaveBeenCalled();
  reveal();
  fireEvent.click(await screen.findByText("Expand"));
  expect(screen.getByRole("dialog")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(mermaid.initialize).toHaveBeenLastCalledWith(expect.objectContaining({ theme: "dark" }));
  view.rerender(<MarkdownDocumentView {...props} client={client} colorScheme="light" />);
  reveal();
  await screen.findByText("Expand");
  expect(mermaid.initialize).toHaveBeenLastCalledWith(expect.objectContaining({ theme: "default" }));
  fireEvent.click(screen.getByText("Copy"));
  expect(clipboard).toHaveBeenCalledWith(diagram);
  fireEvent.click(screen.getByText("Edit"));
  expect(cm.contentDOM.textContent).toContain("```mermaid");
});

it("opens only modified clicks, resolves document links within the workspace, and jumps to heading slugs", async () => {
  const doc = [
    "[**web**](https://example.com/a) [near](../guide%20one.md#L12) [topic](chapter.MDX#sub-topic) [jump](#part-two)",
    "[outside](../../secrets.md) [js](javascript:alert) [bad](file:///tmp/x.md) [auth](https://user:pass@example.com)",
    "[remote](//remote/test.md) [data](data:text/html,hello) [encoded](%2E%2E/%2E%2E/secret.md)",
    "", "## Part two", "", "X | Y", "--- | ---", "a | [table link](https://example.org/table)",
  ].join("\n");
  const { client } = mockClient(doc);
  const onOpenExternal = vi.fn(), onOpenDocument = vi.fn();
  render(<MarkdownDocumentView {...props} filePath="/repo/docs/test.md" client={client}
    onOpenExternal={onOpenExternal} onOpenDocument={onOpenDocument} />);
  const view = await editor();
  const web = screen.getByText("web");
  expect(web.closest("[data-md-href]")?.getAttribute("data-tooltip")).toContain("click to open");
  fireEvent.click(web);
  expect(onOpenExternal).not.toHaveBeenCalled();
  expect(fireEvent.mouseDown(web, { metaKey: true })).toBe(false);
  expect(fireEvent.click(web, { metaKey: true })).toBe(false);
  expect(onOpenExternal).toHaveBeenCalledWith("https://example.com/a");
  fireEvent.click(screen.getByText("near"), { ctrlKey: true });
  expect(onOpenDocument).toHaveBeenCalledWith({ filePath: "/repo/guide one.md", line: 12 });
  fireEvent.click(screen.getByText("topic"), { metaKey: true });
  expect(onOpenDocument).toHaveBeenCalledWith(expect.objectContaining({ filePath: "/repo/docs/chapter.MDX", heading: "sub-topic" }));
  fireEvent.click(screen.getByText("jump"), { metaKey: true });
  await waitFor(() => expect(view.contentDOM.querySelector(".md-target")).toHaveAttribute("data-line", "5"));
  fireEvent.click(screen.getByText("table link"), { ctrlKey: true });
  expect(onOpenExternal).toHaveBeenLastCalledWith("https://example.org/table");
  expect(view.contentDOM.querySelector(".md-table")).not.toBeNull();
  for (const name of ["outside", "js", "bad", "auth", "remote", "data", "encoded"]) {
    fireEvent.click(screen.getByText(name), { metaKey: true });
  }
  expect(onOpenDocument).toHaveBeenCalledTimes(2);
  expect(onOpenExternal).toHaveBeenCalledTimes(2);
  expect(view.state.doc.toString()).toBe(doc);
});

it("switches modes and autosave via toolbar buttons, and updates document and selection statistics", async () => {
  const { client } = mockClient("你好 world\nSecond line");
  render(<MarkdownDocumentView {...props} client={client} />);
  const view = await editor();
  const toolbar = within(screen.getByRole("toolbar"));
  expect(toolbar.queryByRole("checkbox")).toBeNull();
  fireEvent.click(toolbar.getByRole("button", { name: "Auto save", pressed: false }));
  expect(toolbar.getByRole("button", { name: "Auto save", pressed: true })).toBeTruthy();
  fireEvent.click(toolbar.getByRole("button", { name: "Source" }));
  expect(toolbar.getByRole("button", { name: "Source", pressed: true })).toBeTruthy();
  fireEvent.click(toolbar.getByRole("button", { name: "Live Preview" }));
  expect(await editor()).toBe(view);
  const stats = await screen.findByText("5 words · 1 min read");
  fireEvent.click(stats);
  expect(stats).toHaveTextContent("2 lines · 19 characters");
  fireEvent.click(stats);
  act(() => view.dispatch({ selection: { anchor: 0, head: 2 } }));
  await waitFor(() => expect(stats).toHaveTextContent("2 words"));
  act(() => view.dispatch(view.state.replaceSelection("one")));
  await waitFor(() => expect(stats).toHaveTextContent("4 words"));
  expect(view.state.doc.toString()).toBe("one world\nSecond line");
});

it("keeps full-size image captions separate from inline images and gives copy feedback", async () => {
  const { client } = mockClient("![diagram](logo.png)\n\nwith ![icon](logo.png)\n\n```js\nlet x = 1;\n```");
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
  render(<MarkdownDocumentView {...props} client={client} />);
  const view = await editor();
  expect(await screen.findByAltText("diagram")).toBeTruthy();
  expect(view.contentDOM.querySelectorAll(".md-caption")).toHaveLength(1);
  expect(view.contentDOM.querySelector(".md-figure .md-caption")).toHaveTextContent("diagram");
  fireEvent.click(screen.getByRole("button", { name: "Copy" }));
  expect(await screen.findByText("✓ Copied")).toBeVisible();
  expect(writeText).toHaveBeenCalledWith("let x = 1;");
  expect(view.contentDOM.querySelector(".md-code-card")).toBeTruthy();
});
