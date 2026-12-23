// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { RemoteGitCommit } from "../../../shared/contracts";

import { DocumentViewer, parseSideBySideDiff } from "./DocumentViewer";
import { buildGraphRows, GitGraphViewer } from "./GitGraphViewer";
import { GitSidebar } from "./GitSidebar";
import { RemoteExplorer } from "./RemoteExplorer";
import { ReviewSidebar } from "./ReviewSidebar";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("remote workbench views", () => {
  it("navigates directories and opens files from the real Explorer model", () => {
    const navigate = vi.fn();
    const open = vi.fn();
    const readDirectory = vi.fn().mockResolvedValue({
      path: "/srv/project/src",
      parentPath: "/srv/project",
      entries: [{ name: "App.tsx", path: "/srv/project/src/App.tsx", kind: "file", symbolicLink: false, size: 120 }],
    });
    render(
      <RemoteExplorer
        language="zh-CN"
        initialPath="/srv/project"
        state={{
          loading: false,
          requestedPath: "/srv/project",
          listing: {
            path: "/srv/project",
            parentPath: "/srv",
            entries: [
              { name: "src", path: "/srv/project/src", kind: "directory", symbolicLink: false, size: 64 },
              { name: "README.md", path: "/srv/project/README.md", kind: "file", symbolicLink: false, size: 90 },
            ],
          },
        }}
        onNavigate={navigate}
        onReadDirectory={readDirectory}
        onOpenFile={open}
        onUploadFiles={vi.fn()}
        onDownloadFile={vi.fn().mockResolvedValue({ status: "cancelled" })}
        onPrepareFileDrag={vi.fn()}
        onStartFileDrag={vi.fn()}
        onRefresh={() => undefined}
      />,
    );

    const tree = screen.getByRole("tree", { name: "远端目录" });
    expect(tree.classList.contains("remote-browser__entries")).toBe(true);
    expect(tree.parentElement?.classList.contains("remote-browser")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "展开 src" }));
    return waitFor(() => expect(screen.getByRole("treeitem", { name: /App\.tsx/ })).toBeTruthy()).then(() => {
      expect(readDirectory).toHaveBeenCalledWith("/srv/project/src");
      fireEvent.doubleClick(screen.getByRole("treeitem", { name: /src/ }));
      expect(navigate).toHaveBeenCalledWith("/srv/project/src");
      fireEvent.doubleClick(screen.getByRole("treeitem", { name: /README\.md/ }));
      expect(open).toHaveBeenCalledWith(expect.objectContaining({ path: "/srv/project/README.md" }));
      fireEvent.click(screen.getByRole("button", { name: "后退" }));
      expect(navigate).toHaveBeenLastCalledWith("/srv/project");
      fireEvent.click(screen.getByRole("button", { name: "前进" }));
      expect(navigate).toHaveBeenLastCalledWith("/srv/project/src");
    });
  });

  it("uploads local drops and prepares remote files for Finder drag-out", async () => {
    const upload = vi.fn().mockResolvedValue(undefined);
    const download = vi.fn().mockResolvedValue({ status: "completed" });
    const prepare = vi.fn().mockResolvedValue({
      token: "11111111-1111-4111-8111-111111111111",
      remotePath: "/srv/project/README.md",
      name: "README.md",
      size: 90,
    });
    const startDrag = vi.fn();
    render(
      <RemoteExplorer
        language="zh-CN"
        state={{
          loading: false,
          listing: {
            path: "/srv/project",
            parentPath: "/srv",
            entries: [
              { name: "README.md", path: "/srv/project/README.md", kind: "file", symbolicLink: false, size: 90 },
            ],
          },
        }}
        onNavigate={() => undefined}
        onOpenFile={() => undefined}
        onUploadFiles={upload}
        onDownloadFile={download}
        onPrepareFileDrag={prepare}
        onStartFileDrag={startDrag}
        onRefresh={() => undefined}
      />,
    );

    const file = new File(["hello"], "hello.txt", { type: "text/plain" });
    fireEvent.drop(screen.getByRole("tree", { name: "远端目录" }).closest(".remote-browser")!, {
      dataTransfer: { types: ["Files"], files: [file], dropEffect: "none" },
    });
    await waitFor(() => expect(upload).toHaveBeenCalledWith([file], "/srv/project"));

    fireEvent.click(screen.getByRole("treeitem", { name: /README\.md/ }));
    fireEvent.click(screen.getByRole("button", { name: "下载 README.md" }));
    await waitFor(() => expect(download).toHaveBeenCalled());

    fireEvent.dragStart(screen.getByRole("treeitem", { name: /README\.md/ }));
    await waitFor(() => expect(startDrag).toHaveBeenCalledWith("11111111-1111-4111-8111-111111111111"));
  });

  it("uploads selected entries, downloads, drags, and deletes folders with explicit confirmation", async () => {
    const uploadEntries = vi.fn().mockResolvedValue({
      status: "completed",
      files: [{ remotePath: "/srv/project/src", name: "src", size: 5, kind: "directory" }],
    });
    const download = vi.fn().mockResolvedValue({ status: "completed" });
    const remove = vi.fn().mockResolvedValue(undefined);
    const prepare = vi.fn().mockResolvedValue({
      token: "22222222-2222-4222-8222-222222222222",
      remotePath: "/srv/project/src",
      name: "src",
      size: 5,
      kind: "directory",
    });
    const startDrag = vi.fn();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(
      <RemoteExplorer
        language="zh-CN"
        state={{
          loading: false,
          listing: {
            path: "/srv/project",
            parentPath: "/srv",
            entries: [
              { name: "src", path: "/srv/project/src", kind: "directory", symbolicLink: false, size: 0 },
            ],
          },
        }}
        onNavigate={() => undefined}
        onOpenFile={() => undefined}
        onUploadFiles={vi.fn()}
        onUploadEntries={uploadEntries}
        onDownloadFile={download}
        onDeleteEntry={remove}
        onPrepareFileDrag={prepare}
        onStartFileDrag={startDrag}
        onRefresh={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "上传" }));
    await waitFor(() => expect(uploadEntries).toHaveBeenCalledWith("/srv/project"));
    expect(screen.queryByRole("menuitem")).toBeNull();
    fireEvent.click(screen.getByRole("treeitem", { name: /src/ }));
    fireEvent.click(screen.getByRole("button", { name: "下载 src" }));
    await waitFor(() => expect(download).toHaveBeenCalledWith(expect.objectContaining({ kind: "directory" })));
    fireEvent.dragStart(screen.getByRole("treeitem", { name: /src/ }));
    await waitFor(() => expect(startDrag).toHaveBeenCalledWith("22222222-2222-4222-8222-222222222222"));
    fireEvent.click(screen.getByRole("button", { name: "删除 src" }));
    expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining("不可恢复"));
    await waitFor(() => expect(remove).toHaveBeenCalledWith(expect.objectContaining({ path: "/srv/project/src" })));
  });

  it("shows Git changes, lazily expands untracked folders, and opens their diff", async () => {
    const open = vi.fn();
    const openCommit = vi.fn();
    const selectBranch = vi.fn();
    const inspect = vi.fn();
    const readDirectory = vi.fn().mockImplementation(async (path: string) => path.endsWith("/nested") ? ({
      path,
      entries: [{ name: "example.ts", path: `${path}/example.ts`, kind: "file", symbolicLink: false, size: 12 }],
    }) : ({
      path,
      entries: [
        { name: "nested", path: `${path}/nested`, kind: "directory", symbolicLink: false, size: 0 },
        { name: "README.md", path: `${path}/README.md`, kind: "file", symbolicLink: false, size: 12 },
      ],
    }));
    render(
      <GitSidebar
        language="zh-CN"
        onSelectBranch={selectBranch}
        initialDirectory="/srv/project"
        state={{
          loading: false,
          status: {
            directory: "/srv/project",
            repositoryPath: "/srv/project",
            branch: "feature/v3",
            branches: ["refs/heads/feature/v3", "refs/remotes/origin/main"],
            detached: false,
            changes: [
              { path: "src/App.tsx", indexStatus: " ", worktreeStatus: "M" },
              { path: "share/", indexStatus: "?", worktreeStatus: "?" },
            ],
            commits: [{
              hash: "1234567890",
              shortHash: "1234567",
              parentHashes: [],
              authorName: "Moshi",
              authoredAt: "2026-09-12T00:00:00Z",
              refs: ["HEAD -> feature/v3"],
              subject: "Add workbench",
            }],
          },
        }}
        directoryOptions={["/srv/project/packages", "/srv/another-project"]}
        onInspect={inspect}
        onRefresh={() => undefined}
        onReadDirectory={readDirectory}
        onOpenChange={open}
        onOpenGraph={openCommit}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "展开 src" }));
    fireEvent.click(screen.getByRole("button", { name: "src/App.tsx" }));
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ path: "src/App.tsx" }));
    fireEvent.click(screen.getByRole("button", { name: "展开 share" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "share/README.md" })).toBeTruthy());
    expect(readDirectory).toHaveBeenCalledWith("/srv/project/share");
    fireEvent.click(screen.getByRole("button", { name: "展开 nested" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "share/nested/example.ts" })).toBeTruthy());
    expect(readDirectory).toHaveBeenCalledWith("/srv/project/share/nested");
    fireEvent.click(screen.getByRole("button", { name: "share/nested/example.ts" }));
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ path: "share/nested/example.ts" }));
    fireEvent.click(screen.getByText("Add workbench").closest("button")!);
    expect(openCommit).toHaveBeenCalledWith(expect.objectContaining({ hash: "1234567890" }));
    fireEvent.change(screen.getByRole("combobox", { name: "查看分支历史" }), { target: { value: "refs/remotes/origin/main" } });
    expect(selectBranch).toHaveBeenCalledWith("refs/remotes/origin/main");

    fireEvent.focus(screen.getByRole("textbox", { name: "Git 查找目录" }));
    expect(screen.getByRole("listbox", { name: "选择目录" })).toBeTruthy();
    fireEvent.mouseDown(screen.getByRole("option", { name: "/srv/another-project" }));
    fireEvent.click(screen.getByRole("option", { name: "/srv/another-project" }));
    expect(inspect).toHaveBeenCalledWith("/srv/another-project");
  });

  it("keeps an unchanged Git tree expanded and ignores a stale directory read from another repository", async () => {
    let finishOldRead!: (listing: { path: string; entries: { name: string; path: string; kind: "file"; symbolicLink: false; size: number }[] }) => void;
    const readDirectory = vi.fn(() => new Promise<Parameters<typeof finishOldRead>[0]>((resolve) => { finishOldRead = resolve; }));
    const status = (repositoryPath: string) => ({
      directory: repositoryPath, repositoryPath, branch: "main", detached: false,
      changes: [{ path: "untracked/", indexStatus: "?", worktreeStatus: "?" }],
      commits: [],
    });
    const props = (repositoryPath: string) => <GitSidebar language="zh-CN" state={{ loading: false, status: status(repositoryPath) }}
      onInspect={vi.fn()} onRefresh={vi.fn()} onReadDirectory={readDirectory} onOpenChange={vi.fn()} onOpenGraph={vi.fn()} onSelectBranch={vi.fn()} />;
    const { rerender } = render(props("/old"));
    fireEvent.click(screen.getByRole("button", { name: "展开 untracked" }));
    expect(readDirectory).toHaveBeenCalledWith("/old/untracked");
    rerender(props("/old")); // a fresh changes array, identical paths and statuses
    expect(screen.getByRole("button", { name: "折叠 untracked" })).toBeTruthy();
    rerender(props("/new"));
    finishOldRead({ path: "/old/untracked", entries: [{ name: "old.txt", path: "/old/untracked/old.txt", kind: "file", symbolicLink: false, size: 1 }] });
    await waitFor(() => expect(screen.queryByRole("button", { name: "untracked/old.txt" })).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "展开 untracked" }));
    expect(readDirectory).toHaveBeenCalledWith("/new/untracked");
  });

  it("renders Markdown safely and displays a Git diff", () => {
    const { rerender } = render(
      <DocumentViewer
        language="zh-CN"
        item={{ id: "readme", kind: "markdown-preview", title: "README.md", path: "/srv/README.md" }}
        state={{
          loading: false,
          file: {
            path: "/srv/README.md",
            size: 28,
            kind: "text",
            content: "# Moshi Hub\n\n**safe** preview",
            limitBytes: 1024,
          },
        }}
        onRefresh={() => undefined}
      />,
    );
    expect(screen.getByRole("heading", { name: "Moshi Hub" })).toBeTruthy();
    expect(screen.getByText("safe").tagName).toBe("STRONG");

    rerender(
      <DocumentViewer
        language="zh-CN"
        item={{
          id: "diff",
          kind: "git-diff",
          title: "App.tsx · diff",
          path: "src/App.tsx",
          repositoryPath: "/srv/project",
        }}
        state={{
          loading: false,
          diff: {
            repositoryPath: "/srv/project",
            path: "src/App.tsx",
            content: "+real content",
            truncated: false,
            limitBytes: 1024,
          },
        }}
        onRefresh={() => undefined}
      />,
    );
    expect(screen.getByText("+real content")).toBeTruthy();

    rerender(
      <DocumentViewer
        language="zh-CN"
        item={{
          id: "commit",
          kind: "git-commit",
          title: "1234567 · Add workbench",
          path: "/srv/project",
          repositoryPath: "/srv/project",
          revision: "1234567890123456789012345678901234567890",
        }}
        state={{
          loading: false,
          commit: {
            repositoryPath: "/srv/project",
            revision: "1234567890123456789012345678901234567890",
            content: "commit 1234567\n\n    Add workbench",
            files: [],
            truncated: false,
            limitBytes: 1024,
          },
        }}
        onRefresh={() => undefined}
      />,
    );
    expect(screen.getByText(/commit 1234567/)).toBeTruthy();
  });

  it("previews restored Markdown files and lets the user inspect their source", () => {
    const file = {
      path: "/srv/README.MD",
      size: 44,
      kind: "text" as const,
      content: "# Project\n\n| Name | State |\n| --- | --- |\n| Voice | Ready |",
      limitBytes: 1024,
    };
    render(
      <DocumentViewer
        language="zh-CN"
        item={{ id: "restored", kind: "file", title: "README.MD", path: file.path }}
        state={{ loading: false, file }}
        onRefresh={() => undefined}
      />,
    );

    expect(screen.getByRole("heading", { name: "Project" })).toBeTruthy();
    expect(screen.getByRole("table")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "源码" }));
    expect(screen.queryByRole("heading", { name: "Project" })).toBeNull();
    expect(screen.getByText((_, element) => element?.tagName === "PRE" && element.textContent === file.content)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "预览" }));
    expect(screen.getByRole("heading", { name: "Project" })).toBeTruthy();
  });

  it("adds a line review comment from a Git diff", () => {
    const addComment = vi.fn();
    render(
      <DocumentViewer
        language="zh-CN"
        item={{
          id: "diff",
          kind: "git-diff",
          title: "App.tsx · diff",
          path: "src/App.tsx",
          repositoryPath: "/srv/project",
        }}
        state={{
          loading: false,
          diff: {
            repositoryPath: "/srv/project",
            path: "src/App.tsx",
            content: "@@ -10,2 +10,2 @@\n-old value\n+new value\n unchanged\n",
            truncated: false,
            limitBytes: 1024,
          },
        }}
        onRefresh={() => undefined}
        onAddReviewComment={addComment}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "修改后 10 · 添加 Review 评论" }));
    fireEvent.change(screen.getByRole("textbox", { name: "写下这行代码需要修改或确认的地方…" }), {
      target: { value: "这里需要保留兼容逻辑" },
    });
    fireEvent.click(screen.getByRole("button", { name: "添加到 Review" }));

    expect(addComment).toHaveBeenCalledWith({
      side: "after",
      line: 10,
      context: "new value",
      body: "这里需要保留兼容逻辑",
    });
  });

  it("does not carry an unfinished line comment over to another diff shown in the same place", () => {
    const diffState = (path: string) => ({
      loading: false,
      diff: { repositoryPath: "/srv/project", path, content: "@@ -10,2 +10,2 @@\n-old value\n+new value\n unchanged\n", truncated: false, limitBytes: 1024 },
    });
    const viewer = (id: string, path: string, onAdd: () => void) => (
      <DocumentViewer
        language="zh-CN"
        item={{ id, kind: "git-diff", title: `${path} · diff`, path, repositoryPath: "/srv/project" }}
        state={diffState(path)}
        onRefresh={() => undefined}
        onAddReviewComment={onAdd}
      />
    );
    const addToApp = vi.fn();
    const { rerender } = render(viewer("diff-app", "src/App.tsx", addToApp));
    fireEvent.click(screen.getByRole("button", { name: "修改后 10 · 添加 Review 评论" }));
    fireEvent.change(screen.getByRole("textbox", { name: "写下这行代码需要修改或确认的地方…" }), { target: { value: "App 的评论" } });

    rerender(viewer("diff-store", "src/store.ts", vi.fn()));

    expect(screen.queryByRole("textbox", { name: "写下这行代码需要修改或确认的地方…" })).toBeNull();
  });

  it("builds and sends the current review to the linked Session input", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    render(
      <ReviewSidebar
        language="zh-CN"
        target={{ repositoryPath: "/srv/project", path: "src/App.tsx", revision: "1234567890" }}
        comments={[{
          id: "review-1",
          repositoryPath: "/srv/project",
          path: "src/App.tsx",
          revision: "1234567890",
          side: "after",
          line: 10,
          context: "new value",
          body: "这里需要保留兼容逻辑",
          status: "draft",
          createdAt: "2026-09-15T00:00:00.000Z",
        }]}
        sessionName="moshi-3"
        sessionConnected
        onAddGeneralComment={() => undefined}
        onDeleteComment={() => undefined}
        onToggleResolved={() => undefined}
        onSend={send}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "填入 Session 输入框" }));
    await waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(send.mock.calls[0][0]).toEqual(["review-1"]);
    expect(send.mock.calls[0][1]).toContain("仓库：/srv/project");
    expect(send.mock.calls[0][1]).toContain("src/App.tsx:10 (修改后)");
    expect(screen.getByText("已放入 Session 输入框，检查后按 Enter。")).toBeTruthy();
  });

  it("keeps Git graph lanes continuous and assigns branch colors", () => {
    const commit = (
      hash: string,
      parentHashes: string[],
      refs: string[] = [],
    ): RemoteGitCommit => ({
      hash,
      shortHash: hash,
      parentHashes,
      authorName: "Moshi",
      authoredAt: "2026-09-12T00:00:00Z",
      refs,
      subject: hash,
    });
    const rows = buildGraphRows([
      commit("merge", ["main", "branch"], ["HEAD -> main"]),
      commit("main", ["base"]),
      commit("branch", ["base"], ["feature/topic"]),
      commit("base", []),
    ]);

    expect(rows[0].after.map((lane) => lane.hash)).toEqual(["main", "branch"]);
    expect(rows[0].after[0].colorIndex).not.toBe(rows[0].after[1].colorIndex);
    expect(rows[1].before).toEqual(rows[0].after);
    expect(rows[2].lane).toBe(1);
    expect(rows[2].colorIndex).toBe(rows[0].after[1].colorIndex);
    expect(rows[3].before).toEqual(rows[2].after);
  });

  it("expands a Git Graph commit and opens a changed file", () => {
    const selectCommit = vi.fn();
    const openFile = vi.fn();
    const loadMore = vi.fn();
    const selectBranch = vi.fn();
    const commit = {
      hash: "1234567890123456789012345678901234567890",
      shortHash: "1234567",
      parentHashes: ["0987654321098765432109876543210987654321"],
      authorName: "Moshi",
      authoredAt: "2026-09-12T00:00:00Z",
      refs: ["HEAD -> feature/v3", "origin/feature/v3"],
      subject: "Add Git Graph",
    };
    const { container } = render(
      <GitGraphViewer
        language="zh-CN"
        onSelectBranch={selectBranch}
        loading={false}
        selectedRevision={commit.hash}
        status={{
          directory: "/srv/project",
          repositoryPath: "/srv/project",
          branch: "feature/v3",
          branches: ["refs/heads/feature/v3", "refs/remotes/origin/main"],
          detached: false,
          changes: [],
          commits: [commit],
          hasMoreCommits: true,
        }}
        detail={{
          repositoryPath: "/srv/project",
          revision: commit.hash,
          content: "commit 1234567\nAuthor: Moshi\n\n    Add Git Graph",
          files: [{ path: "src/App.tsx", status: "M" }],
          truncated: false,
          limitBytes: 1024,
        }}
        onSelectCommit={selectCommit}
        onOpenFile={openFile}
        onRefresh={() => undefined}
        onLoadMore={loadMore}
      />,
    );

    fireEvent.click(screen.getByRole("row", { name: /1234567 Add Git Graph/ }));
    expect(selectCommit).toHaveBeenCalledWith(commit);
    fireEvent.click(screen.getByRole("button", { name: /App\.tsx/ }));
    expect(openFile).toHaveBeenCalledWith(commit, { path: "src/App.tsx", status: "M" });
    fireEvent.click(screen.getByRole("button", { name: "继续加载历史" }));
    expect(loadMore).toHaveBeenCalledOnce();
    fireEvent.change(screen.getByRole("combobox", { name: "查看分支历史" }), { target: { value: "refs/remotes/origin/main" } });
    expect(selectBranch).toHaveBeenCalledWith("refs/remotes/origin/main");

    const graphBody = container.querySelector(".git-graph-viewer__body") as HTMLElement;
    graphBody.scrollBy = vi.fn();
    const wheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 160 });
    graphBody.dispatchEvent(wheel);
    expect(wheel.defaultPrevented).toBe(false);
    expect(graphBody.scrollBy).not.toHaveBeenCalled();
  });

  it("parses Git patches into aligned before and after lines", () => {
    const parsed = parseSideBySideDiff([
      "diff --git a/src/App.tsx b/src/App.tsx",
      "--- a/src/App.tsx",
      "+++ b/src/App.tsx",
      "@@ -10,3 +10,3 @@",
      " unchanged",
      "-old value",
      "+new value",
      " final",
      "",
    ].join("\n"));

    expect(parsed.header).toContain("diff --git a/src/App.tsx b/src/App.tsx");
    expect(parsed.lines).toEqual([
      { kind: "hunk", header: "@@ -10,3 +10,3 @@" },
      { kind: "context", oldNumber: 10, oldText: "unchanged", newNumber: 10, newText: "unchanged" },
      { kind: "change", oldNumber: 11, oldText: "old value", newNumber: 11, newText: "new value" },
      { kind: "context", oldNumber: 12, oldText: "final", newNumber: 12, newText: "final" },
    ]);
  });
});
