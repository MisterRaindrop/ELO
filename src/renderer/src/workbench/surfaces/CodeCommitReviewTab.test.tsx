// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ipcChannels, type RemoteGitCommitFile, type RemoteGitDiff } from "../../../../shared/contracts";
import { surfaceWorkbenchChannels as ch } from "../../../../shared/surface-workbench";
import { CodeCommitReviewTab } from "./CodeCommitReviewTab";
import { parseReviewDiff, splitReviewDiff } from "./commit-review-diff";
const reviewStyles = readFileSync("src/renderer/src/workbench/surfaces/CodeCommitReviewTab.css", "utf8");
const treeStyles = readFileSync("src/renderer/src/workbench/CommitFilesTree.css", "utf8");
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });
const revision = "a".repeat(40), baseRevision = "b".repeat(40);
const diff = (content = "@@ -1,2 +1,2 @@\n-old\n+new\n context\n", truncated = false): RemoteGitDiff => ({ repositoryPath: "/repo", path: "src/a.ts", revision, content, truncated, limitBytes: 4194304 });
const files: RemoteGitCommitFile[] = [
  { path: "src/a.ts", status: "R", originalPath: "old.ts", additions: 1, deletions: 1 },
  { path: "src/b.ts", status: "M" },
  { path: "image.png", status: "A", isBinary: true },
  { path: "empty.txt", status: "R" },
];
const props = { hostId: "host", repositoryPath: "/repo", revision, language: "en" as const, subject: "Review changes", onOpenCommitFile: vi.fn() };
it("copies the full revision range via native IPC when the browser clipboard rejects", async () => {
  const writeText = vi.fn().mockRejectedValue(new Error("Browser clipboard denied"));
  const invoke = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  vi.stubGlobal("moshi", { invoke });
  render(<CodeCommitReviewTab {...props} baseRevision={baseRevision} initialFiles={[]} />);

  const copy = screen.getByRole("button", { name: "Copy hash" });
  fireEvent.click(copy);
  await waitFor(() => expect(copy).toHaveAttribute("title", "Copied"));
  const range = `${baseRevision}..${revision}`;
  expect(writeText).toHaveBeenCalledExactlyOnceWith(range);
  expect(invoke).toHaveBeenCalledExactlyOnceWith(ipcChannels.clipboardWriteText, { text: range });
});
it("renders stacked cards, aligns unified/split hunks, marks Viewed, filters and opens real rename diffs", async () => {
  const invoke = vi.fn(async () => diff());
  vi.stubGlobal("moshi", { invoke });
  const onOpenCommitFile = vi.fn();
  const { container } = render(<CodeCommitReviewTab {...props} baseRevision={baseRevision} initialFiles={files} onOpenCommitFile={onOpenCommitFile} />);
  const card = screen.getByRole("region", { name: "src/a.ts" });
  await waitFor(() => expect(within(card).getByRole("table")).toHaveClass("is-unified"));
  expect(invoke).toHaveBeenCalledWith(ipcChannels.remoteGitDiffRead, expect.objectContaining({ baseRevision, originalPath: "old.ts", path: "src/a.ts" }));
  fireEvent.click(screen.getByRole("button", { name: "Split" }));
  expect(within(card).getByRole("table")).toHaveClass("is-split");
  const changedRow = within(card).getByText("old", { selector: "pre" }).closest("tr");
  expect(changedRow).toHaveTextContent("new");
  fireEvent.click(within(card).getByLabelText("Viewed"));
  expect(screen.getByRole("status")).toHaveTextContent("1 / 4 viewed");
  expect(within(card).queryByRole("table")).toBeNull();
  expect(within(screen.getByRole("tree")).getByLabelText("Viewed")).toBeVisible();
  fireEvent.click(within(card).getByLabelText("Viewed"));
  expect(within(card).getByRole("table")).toBeVisible();
  fireEvent.click(within(card).getByRole("button", { name: "Open Diff" }));
  expect(onOpenCommitFile).toHaveBeenCalledWith("src/a.ts", revision, baseRevision, "old.ts");
  fireEvent.click(screen.getByRole("button", { name: "Collapse All" }));
  expect(container.querySelectorAll("table")).toHaveLength(0);
  fireEvent.click(within(screen.getByRole("tree")).getByRole("button", { name: /a.ts/ }));
  expect(within(card).getByRole("table")).toBeVisible();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "b.ts" } });
  expect(screen.queryByRole("region", { name: "src/a.ts" })).toBeNull();
  expect(screen.getByRole("region", { name: "src/b.ts" })).toBeVisible();
});
it("isolates errors with Retry and displays binary, empty and truncated notices bilingually", async () => {
  let attempt = 0;
  const invoke = vi.fn(async (_channel: string, input: { path: string }) => {
    if (input.path === "src/a.ts" && attempt++ === 0) throw new Error("Temporary failure");
    if (input.path === "empty.txt") return diff("");
    if (input.path === "src/b.ts") return diff("Binary files a/b and b/b differ\n");
    return diff(undefined, true);
  });
  vi.stubGlobal("moshi", { invoke });
  const view = render(<CodeCommitReviewTab {...props} initialFiles={files} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Temporary failure");
  expect(screen.getAllByText("Binary file; no text diff available.")).toHaveLength(2);
  expect(screen.getByText("No text changes (renamed or mode change only)")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect(screen.getByText(/Large diff/)).toBeVisible();
  view.rerender(<CodeCommitReviewTab {...props} initialFiles={files} language="zh-CN" />);
  expect(screen.getByText("内容未变更（重命名或仅权限更改）")).toBeVisible();
  expect(screen.getByText(/差异过大/)).toBeVisible();
  expect(screen.getByRole("button", { name: "分栏" })).toBeVisible();
});
it("loads a manifest first, supports manifest retry and comparison manifests", async () => {
  const invoke = vi.fn().mockRejectedValueOnce(new Error("Manifest failed")).mockResolvedValueOnce({ files: [files[0]] }).mockResolvedValue(diff());
  vi.stubGlobal("moshi", { invoke });
  const view = render(<CodeCommitReviewTab {...props} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Manifest failed");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await screen.findByRole("table");
  expect(invoke.mock.calls[0][0]).toBe(ipcChannels.remoteGitCommitRead);
  view.unmount();
  invoke.mockReset().mockImplementation(async (channel: string) => channel === ch.gitCompareCommits ? [files[0]] : diff());
  render(<CodeCommitReviewTab {...props} baseRevision={baseRevision} />);
  await screen.findByRole("table");
  expect(invoke).toHaveBeenCalledWith(ch.gitCompareCommits, expect.objectContaining({ fromRevision: baseRevision, toRevision: revision }));
});
it("bounds concurrent requests at three and prioritizes a clicked file ahead of the eager eight", async () => {
  const manifest = Array.from({ length: 20 }, (_, i) => ({ path: `file-${i}.ts`, status: "M" }));
  const resolvers: (() => void)[] = [];
  const invoke = vi.fn((_channel: string, _input: unknown) => new Promise<RemoteGitDiff>(resolve => resolvers.push(() => resolve(diff()))));
  vi.stubGlobal("moshi", { invoke });
  const view = render(<CodeCommitReviewTab {...props} initialFiles={manifest} />);
  expect(invoke).toHaveBeenCalledTimes(3);
  fireEvent.click(within(screen.getByRole("tree")).getByRole("button", { name: /file-19.ts/ }));
  expect(invoke).toHaveBeenCalledTimes(3);
  await act(async () => { resolvers[0](); });
  expect(invoke).toHaveBeenCalledTimes(4);
  expect(invoke.mock.calls[3][1]).toMatchObject({ path: "file-19.ts" });
  view.unmount();
  await act(async () => { resolvers.slice(1).forEach(resolve => resolve()); });
  expect(invoke).toHaveBeenCalledTimes(4);
});
it("pins a clicked file ahead of observer preemption and keeps the eager batch in document order", async () => {
  let notify!: IntersectionObserverCallback;
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: IntersectionObserverCallback) { notify = callback; }
    observe = vi.fn(); disconnect = vi.fn();
  });
  const manifest = Array.from({ length: 12 }, (_, i) => ({ path: `file-${i}.ts`, status: "M" }));
  const resolvers: ((value: RemoteGitDiff) => void)[] = [];
  const invoke = vi.fn((_channel: string, _input: { path: string }) => new Promise<RemoteGitDiff>(resolve => resolvers.push(resolve)));
  vi.stubGlobal("moshi", { invoke });
  const view = render(<CodeCommitReviewTab {...props} initialFiles={manifest} />);
  const target = screen.getByRole("region", { name: "file-11.ts" });
  const scrollIntoView = vi.fn();
  target.scrollIntoView = scrollIntoView;
  fireEvent.click(within(screen.getByRole("tree")).getByRole("button", { name: /file-11.ts/ }));
  expect(scrollIntoView).toHaveBeenCalledWith({ block: "start", behavior: "auto" });
  const passedCard = screen.getByRole("region", { name: "file-10.ts" });
  act(() => notify([{ isIntersecting: true, target: passedCard } as unknown as IntersectionObserverEntry], {} as IntersectionObserver));
  await act(async () => { resolvers[0](diff()); });
  expect(invoke.mock.calls[3][1]).toMatchObject({ path: "file-11.ts" });
  await act(async () => { resolvers[1](diff()); });
  expect(invoke.mock.calls[4][1]).toMatchObject({ path: "file-10.ts" });
  view.unmount();
  invoke.mockClear(); resolvers.length = 0;
  const observed: Element[] = [];
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: IntersectionObserverCallback) { notify = callback; }
    observe = (node: Element) => { observed.push(node); };
    disconnect = vi.fn();
  });
  const longManifest = Array.from({ length: 20 }, (_, i) => ({ path: `file-${i}.ts`, status: "M" }));
  render(<CodeCommitReviewTab {...props} initialFiles={longManifest} />);
  act(() => notify(
    observed.slice(0, 14).map(target => ({ isIntersecting: true, target }) as unknown as IntersectionObserverEntry),
    {} as IntersectionObserver,
  ));
  await act(async () => { resolvers[0](diff()); });
  await act(async () => { resolvers[1](diff()); });
  expect(invoke.mock.calls.map(call => call[1].path)).toEqual(["file-0.ts", "file-1.ts", "file-2.ts", "file-3.ts", "file-4.ts"]);
});
it.each([false, true])("defers a hidden review's requests until first activation (manifest supplied: %s)", async supplied => {
  const invoke = vi.fn(async (channel: string) => channel === ipcChannels.remoteGitCommitRead ? { files: [files[0]] } : diff());
  vi.stubGlobal("moshi", { invoke });
  const initialFiles = supplied ? [files[0]] : undefined;
  const view = render(<CodeCommitReviewTab {...props} initialFiles={initialFiles} isActive={false} />);
  await act(async () => {});
  expect(invoke).not.toHaveBeenCalled();
  view.rerender(<CodeCommitReviewTab {...props} initialFiles={initialFiles} isActive />);
  await screen.findByRole("table");
  expect(invoke).toHaveBeenCalledTimes(supplied ? 1 : 2);
});
it("uses binary stats and only anchored metadata for the binary fallback", async () => {
  const source = '@@ -0,0 +1,2 @@\n+const text = "Binary files a and b differ";\n+GIT binary patch\n';
  vi.stubGlobal("moshi", { invoke: vi.fn(async () => diff(source)) });
  const view = render(<CodeCommitReviewTab {...props} initialFiles={[{ path: "code.ts", status: "A" }]} />);
  await screen.findByRole("table");
  expect(screen.getByText('const text = "Binary files a and b differ";')).toBeVisible();
  expect(screen.queryByText("Binary file; no text diff available.")).toBeNull();
  view.unmount();
  vi.stubGlobal("moshi", { invoke: vi.fn(async () => diff("Binary files a and b differ\n")) });
  render(<CodeCommitReviewTab {...props} initialFiles={[{ path: "code.ts", status: "M", isBinary: false }]} />);
  await screen.findByText("No text changes (renamed or mode change only)");
  expect(screen.queryByText("Binary file; no text diff available.")).toBeNull();
});
it("distinguishes empty added/deleted files from renames and permission-only changes", async () => {
  vi.stubGlobal("moshi", { invoke: vi.fn(async () => diff("")) });
  render(<CodeCommitReviewTab {...props} initialFiles={[
    { path: "added", status: "A" }, { path: "deleted", status: "D" }, { path: "mode", status: "M" }, { path: "rename", status: "R" },
  ]} />);
  await waitFor(() => expect(screen.getAllByText("Empty file")).toHaveLength(2));
  expect(screen.getAllByText("No text changes (renamed or mode change only)")).toHaveLength(2);
});
it("contains long split lines inside each column and preserves clean file-tree buttons", async () => {
  vi.stubGlobal("moshi", { invoke: vi.fn(async () => diff(`@@ -1 +1 @@\n-${"x".repeat(1000)}\n+right\n`)) });
  const { container } = render(<><style>{treeStyles + reviewStyles}</style><CodeCommitReviewTab {...props} initialFiles={[files[0]]} /></>);
  await screen.findByRole("table");
  expect(getComputedStyle(container.querySelector(".code-commit-review__file-body")!).overflowX).toBe("auto");
  fireEvent.click(screen.getByRole("button", { name: "Split" }));
  const pre = screen.getByText("x".repeat(1000));
  expect(getComputedStyle(pre).whiteSpace).toBe("pre-wrap");
  expect(getComputedStyle(pre).overflowWrap).toBe("anywhere");
  expect(getComputedStyle(pre.closest("td")!).overflow).toBe("hidden");
  expect(getComputedStyle(container.querySelector(".commit-files-tree__row")!).borderTopWidth).toBe("0px");
});
it("clears copy feedback after 1.8 seconds and cancels its timer on unmount", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("moshi", { invoke: vi.fn(async () => undefined) });
  const view = render(<CodeCommitReviewTab {...props} initialFiles={[]} />);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Copy hash" })); });
  expect(screen.getByRole("button", { name: "Copy hash" })).toHaveAttribute("title", "Copied");
  act(() => { vi.advanceTimersByTime(1800); });
  expect(screen.getByRole("button", { name: "Copy hash" })).toHaveAttribute("title", "Copy full hash");
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Copy hash" })); });
  view.unmount();
  expect(vi.getTimerCount()).toBe(0);
});
it("prioritizes IntersectionObserver-visible files and ignores stale results after a commit switch", async () => {
  let notify!: IntersectionObserverCallback;
  const disconnect = vi.fn();
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: IntersectionObserverCallback) { notify = callback; }
    observe = vi.fn(); disconnect = disconnect;
  });
  const manifest = Array.from({ length: 12 }, (_, i) => ({ path: `file-${i}.ts`, status: "M" }));
  const resolvers: ((value: RemoteGitDiff) => void)[] = [];
  const invoke = vi.fn(() => new Promise<RemoteGitDiff>(resolve => resolvers.push(resolve)));
  vi.stubGlobal("moshi", { invoke });
  const view = render(<CodeCommitReviewTab {...props} initialFiles={manifest} />);
  const target = screen.getByRole("region", { name: "file-11.ts" });
  const rect = target.getBoundingClientRect();
  act(() => notify([{ isIntersecting: true, target, boundingClientRect: rect, intersectionRatio: 1, intersectionRect: rect, rootBounds: rect, time: 0 }], {} as IntersectionObserver));
  await act(async () => { resolvers[0](diff()); });
  expect(invoke.mock.calls[3]).toEqual([ipcChannels.remoteGitDiffRead, expect.objectContaining({ path: "file-11.ts" })]);
  // Keep the public component mounted and reuse a path, so a late response could corrupt the new revision.
  view.rerender(<CodeCommitReviewTab {...props} revision={baseRevision} initialFiles={[manifest[0]]} />);
  await act(async () => { resolvers.slice(1, 4).forEach(resolve => resolve(diff("@@ -1 +1 @@\n-stale\n+stale-response"))); });
  expect(screen.queryByText("stale-response")).toBeNull();
  await act(async () => { resolvers[4](diff("@@ -1 +1 @@\n-old\n+current-response")); });
  expect(screen.getByText("current-response")).toBeVisible();
  expect(invoke.mock.calls[4]).toEqual([ipcChannels.remoteGitDiffRead, expect.objectContaining({ revision: baseRevision, path: manifest[0].path })]);
  expect(disconnect).toHaveBeenCalled();
});
it("ends hunks by their counts and resets at type-change section headers", () => {
  const rows = parseReviewDiff("diff --git a/file b/file\n--- a/file\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-link\n" +
    "diff --git a/file b/file\nnew file mode 100644\n--- /dev/null\n+++ b/file\n@@ -0,0 +1,1 @@\n+regular\n--- outside\n+++ outside\n");
  for (const text of ["--- /dev/null", "+++ b/file", "--- outside", "+++ outside"]) {
    expect(rows.find(line => line.text === text)).toMatchObject({ kind: "meta" });
  }
  expect(rows.filter(line => line.kind === "add")).toEqual([{ kind: "add", text: "regular", newLine: 1 }]);
  const headerLikeCode = parseReviewDiff("@@ -1 +1 @@\n--- code\n+++ code\n");
  expect(headerLikeCode.slice(1)).toEqual([{ kind: "del", text: "-- code", oldLine: 1 }, { kind: "add", text: "++ code", newLine: 1 }]);
});
it("pairs replacements across no-newline markers, including zero-count hunks", async () => {
  const source = "@@ -1 +1 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n";
  const rows = parseReviewDiff(source);
  expect(splitReviewDiff(rows)[1]).toEqual({ left: { kind: "del", text: "old", oldLine: 1, noNewline: true }, right: { kind: "add", text: "new", newLine: 1, noNewline: true } });
  expect(parseReviewDiff("@@ -1,0 +1,0 @@\n--- a/file\n+++ b/file").slice(1).every(row => row.kind === "meta")).toBe(true);
  vi.stubGlobal("moshi", { invoke: vi.fn(async () => diff(source)) });
  render(<CodeCommitReviewTab {...props} initialFiles={[files[0]]} />);
  await screen.findByRole("table");
  fireEvent.click(screen.getByRole("button", { name: "Split" }));
  const replacement = screen.getByText("old", { selector: "pre" }).closest("tr")!;
  expect(replacement).toHaveTextContent("new");
  expect(within(replacement).getAllByText("No newline at end of file")).toHaveLength(2);
});
it("parses line numbers, no-newline markers, multiple hunks and unpaired split additions", () => {
  const rows = parseReviewDiff("--- a/a\n+++ b/a\n@@ -10,2 +20,3 @@\n-old\n+new\n+extra\n same\n\\ No newline at end of file\n@@ -30 +40 @@\n-last\n+next\n");
  expect(rows.find(line => line.text === "old")).toMatchObject({ oldLine: 10, kind: "del" });
  expect(rows.find(line => line.text === "same")).toMatchObject({ oldLine: 11, newLine: 22 });
  expect(rows.find(line => line.text === "next")).toMatchObject({ newLine: 40 });
  expect(splitReviewDiff(rows)).toContainEqual({ left: undefined, right: expect.objectContaining({ text: "extra" }) });
});

it("recycles 64-row blocks across large files, preserving measured height and split line numbers", async () => {
  let notify!: IntersectionObserverCallback;
  const observed = new Set<Element>();
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: IntersectionObserverCallback) { notify = callback; }
    observe(target: Element) { observed.add(target); }
    unobserve(target: Element) { observed.delete(target); }
    disconnect() { observed.clear(); }
  });
  const source = "@@ -0,0 +1,6100 @@\n" + Array.from({ length: 6100 }, (_, i) => `+added ${i + 1}`).join("\n");
  expect(parseReviewDiff(source, 3)).toHaveLength(3);
  const manifest = Array.from({ length: 8 }, (_, i) => ({ path: `file-${i}.ts`, status: "A" }));
  vi.stubGlobal("moshi", { invoke: vi.fn(async () => diff(source)) });
  const { container, unmount } = render(<CodeCommitReviewTab {...props} initialFiles={manifest} />);
  await waitFor(() => expect(screen.getAllByText(/Large diff/)).toHaveLength(8));
  const block = (file: number, start: number) => container.querySelector<HTMLElement>(
    `[aria-label="file-${file}.ts"] [data-diff-block="${start}"]`,
  )!;
  const hit = (node: HTMLElement, visible: boolean, height = 1150) => {
    expect(observed.has(node)).toBe(true);
    return { target: node, isIntersecting: visible, boundingClientRect: new DOMRect(0, 0, 400, height) } as unknown as IntersectionObserverEntry;
  };
  const update = (...items: IntersectionObserverEntry[]) => act(() => notify(items, {} as IntersectionObserver));
  update(hit(block(0, 0), true), hit(block(0, 64), true));
  expect(container.querySelectorAll("tr")).toHaveLength(128);
  expect(screen.getByText("added 1")).toBeVisible();
  update(hit(block(0, 0), false, 1205), hit(block(0, 64), false), hit(block(7, 5952), true));
  expect(block(0, 0)).toHaveStyle({ height: "1205px" });
  expect(screen.queryByText("added 1")).toBeNull();
  expect(container.querySelectorAll("tr")).toHaveLength(48);
  expect(screen.getByText("added 5999")).toBeVisible();
  expect(screen.queryByText("added 6000")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Split" }));
  update(hit(block(7, 128), true));
  expect(screen.getByText("added 128").closest("tr")).toHaveTextContent("128added 128");
  update(hit(block(7, 128), false, 2200));
  expect(block(7, 128)).toHaveStyle({ height: "2200px" });
  expect(container.querySelectorAll("tr")).toHaveLength(0);
  unmount();
  expect(observed.size).toBe(0);
});

it("fills a tall viewport and rechecks blocks on mode changes without IntersectionObserver", async () => {
  vi.stubGlobal("IntersectionObserver", undefined);
  const source = "@@ -0,0 +1,160 @@\n" + Array.from({ length: 160 }, (_, i) => `+row ${i + 1}`).join("\n");
  vi.stubGlobal("moshi", { invoke: vi.fn(async () => diff(source)) });
  let height = 1400;
  let offset = 0;
  const rects = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("code-commit-review__stream")) return new DOMRect(0, 0, 800, height);
    if (this.dataset.diffBlock) return new DOMRect(0, Number(this.dataset.diffBlock) * 18 - offset, 800, 1152);
    return new DOMRect();
  });
  try {
    const { container } = render(<CodeCommitReviewTab {...props} initialFiles={[files[0]]} />);
    expect(await screen.findByText("row 100")).toBeVisible();
    expect(screen.queryByText("row 160")).toBeNull();
    height = 2100;
    fireEvent.resize(window);
    expect(screen.getByText("row 160")).toBeVisible();
    offset = 2000;
    fireEvent.scroll(container.querySelector(".code-commit-review__stream")!);
    fireEvent.click(screen.getByRole("button", { name: "Split" }));
    expect(screen.getByText("row 160")).toBeVisible();
    expect(screen.queryByText("row 1")).toBeNull();
  } finally { rects.mockRestore(); }
});
