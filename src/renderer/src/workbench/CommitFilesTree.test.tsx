// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CommitFilesTree } from "./CommitFilesTree";
afterEach(cleanup);
it.each([false, true])("keeps file a and directory a/b visible in either manifest order (%s)", reverse => {
  const onOpenFile = vi.fn();
  const conflict = [{ path: "a", status: "A" }, { path: "a/b", status: "D" }];
  const { container } = render(<CommitFilesTree files={reverse ? conflict.reverse() : conflict} language="en" onOpenFile={onOpenFile} activeFilePath="a/b" />);
  const rows = Array.from(container.querySelectorAll<HTMLButtonElement>("button"));
  const directory = rows.find(row => row.parentElement?.hasAttribute("aria-expanded"))!;
  expect(directory).toHaveTextContent("a");
  expect(screen.getByText("b")).toBeVisible();
  expect(container.querySelector(".is-active")).toHaveAttribute("title", "a/b");
  fireEvent.click(rows.find(row => row.title === "a" && row !== directory)!);
  expect(onOpenFile).toHaveBeenCalledWith("a", undefined);
  fireEvent.click(directory);
  expect(screen.queryByText("b")).toBeNull();
  expect(container.querySelectorAll('[title="a"]')).toHaveLength(2);
});
const files = [
  { path: "z.txt", status: "M", additions: 53, deletions: 13 },
  { path: "contrib/datalake_agent/proto/README.md", status: "A" },
  { path: "contrib/datalake_agent/src/main/java/org/example/dlagent/config/Agent.java", status: "R", originalPath: "old.java" },
  { path: "contrib/datalake_agent/src/main/java/org/example/dlagent/error/Error.java", status: "C" },
  { path: "a.png", status: "D", isBinary: true },
];
it("sorts folders first, compacts chains, displays badges, stats, renames and viewed highlights", () => {
  const onOpenFile = vi.fn();
  const { container } = render(<CommitFilesTree files={files} language="en" onOpenFile={onOpenFile} activeFilePath="z.txt" viewedFiles={new Set(["z.txt"])} />);
  const tree = screen.getByRole("tree");
  expect(tree.firstElementChild).toHaveTextContent("contrib / datalake_agent");
  expect(screen.getByText("src / main / java / org / example / dlagent")).toBeVisible();
  expect(container.querySelector('[title="z.txt"]')).toHaveTextContent("(+53 | -13)");
  expect(screen.getByText("Binary")).toBeVisible();
  expect(screen.getByText("← old.java")).toBeVisible();
  expect(container.querySelector('[title="z.txt"]')).toHaveClass("is-active");
  expect(screen.getByLabelText("Viewed")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: /Agent.java/ }));
  expect(onOpenFile).toHaveBeenCalledWith(files[2].path, "old.java");
  for (const status of ["M", "A", "D", "R", "C"]) expect(screen.getByText(status)).toBeVisible();
});
it("toggles expanded folders and preserves controlled collapsed state across rerenders", () => {
  const onToggleDir = vi.fn();
  const props = { files, language: "zh-CN" as const, onOpenFile: vi.fn(), onToggleDir };
  const view = render(<CommitFilesTree {...props} collapsedDirs={new Set()} />);
  fireEvent.click(screen.getByRole("button", { name: /contrib \/ datalake_agent/ }));
  expect(onToggleDir).toHaveBeenCalledWith("contrib/datalake_agent");
  view.rerender(<CommitFilesTree {...props} collapsedDirs={new Set(["contrib/datalake_agent"])} />);
  expect(screen.queryByText("README.md")).toBeNull();
  expect(screen.getByRole("button", { name: /contrib \/ datalake_agent/ }).parentElement).toHaveAttribute("aria-expanded", "false");
  view.rerender(<CommitFilesTree {...props} files={[...files]} collapsedDirs={new Set(["contrib/datalake_agent"])} />);
  expect(screen.queryByText("README.md")).toBeNull();
  expect(screen.getByText("二进制")).toBeVisible();
});
it("supports internal collapse and keyboard folder navigation", () => {
  render(<CommitFilesTree files={files} language="en" onOpenFile={vi.fn()} />);
  const folder = screen.getByRole("button", { name: /contrib \/ datalake_agent/ });
  fireEvent.keyDown(folder, { key: "ArrowLeft" });
  expect(screen.queryByText("README.md")).toBeNull();
  fireEvent.keyDown(folder, { key: "ArrowRight" });
  expect(screen.getByText("README.md")).toBeVisible();
  fireEvent.keyDown(folder, { key: "ArrowDown" });
  expect(document.activeElement).not.toBe(folder);
});
