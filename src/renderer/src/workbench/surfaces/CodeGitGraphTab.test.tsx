// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ipcChannels,
  type RemoteGitCommit,
  type RemoteGitCommitContent,
  type RemoteGitCommitFile,
  type RemoteGitStatus,
} from "../../../../shared/contracts";
import { surfaceWorkbenchChannels as ch } from "../../../../shared/surface-workbench";
import { CodeGitGraphTab } from "./CodeGitGraphTab";

const repo = { hostId: "host", repositoryPath: "/repo" };
const head = "a".repeat(40), parent = "b".repeat(40), unloadedParent = "c".repeat(40);
const commits: RemoteGitCommit[] = [
  {
    hash: head, shortHash: "a1b2", subject: "Merge status fixes", authorName: "Ada", authoredAt: "2026-11-25T10:00:00Z",
    parentHashes: [parent, unloadedParent],
    refs: ["HEAD -> main", "main", "main", "tag: v2.0", "origin/main", "origin/HEAD -> origin/main", "", "remotes/upstream/fix"],
  },
  {
    hash: parent, shortHash: "b2c3", subject: "Initialize app", authorName: "Sam", authoredAt: "unknown date",
    parentHashes: [], refs: ["HEAD"],
  },
];
const files: RemoteGitCommitFile[] = [
  { path: "src/current.ts", status: "R", originalPath: "src/old.ts", additions: 4, deletions: 2 },
];
const commitMessage = "Fix the status\n\nKeep scroll position.";
const gitStatus: RemoteGitStatus = {
  directory: repo.repositoryPath, repositoryPath: repo.repositoryPath,
  detached: false, branch: "main", headHash: head, historyRef: "refs/remotes/origin/main",
  branches: ["refs/heads/main", "work", "refs/remotes/origin/main", "refs/remotes/upstream/fix"],
  hasMoreCommits: true, commits,
  changes: [{ path: "staged.ts", indexStatus: "M", worktreeStatus: " " }, { path: "draft.ts", indexStatus: "?", worktreeStatus: " " }],
};

function detail(revision: string): RemoteGitCommitContent {
  return {
    repositoryPath: repo.repositoryPath, revision, limitBytes: 1024,
    files: revision === head ? files : [],
    content: revision === head
      ? "commit abc\r\nAuthor: Detailed Ada\r\nCommit: Reviewer\r\n\r\n    Fix the status\r\n\r\n    Keep scroll position."
      : "Author: Sam",
    truncated: revision === head,
  };
}

function props(status = gitStatus) {
  return {
    ...repo, status, language: "en" as const, onSelectBranch: vi.fn(), onRefresh: vi.fn(),
    onOpenCommitFile: vi.fn(), onOpenWorkingFile: vi.fn(), onReviewCommit: vi.fn(), onLoadMore: vi.fn(), onSelectionChange: vi.fn(),
  };
}

function openMenu(subject = /Merge status fixes/) {
  fireEvent.contextMenu(screen.getByRole("row", { name: subject }), { clientX: 40, clientY: 60 });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("CodeGitGraphTab", () => {
  it("filters by commit fields, keeps the selected remote branch visible, and restores search focus and scroll", async () => {
    const options = props();
    const view = render(<CodeGitGraphTab {...options} />);
    const branches = screen.getByRole("combobox", { name: "Branches:" });
    expect(branches).toHaveValue("refs/remotes/origin/main");
    expect(screen.getByRole("option", { name: "upstream/fix" })).toBeVisible();
    expect(screen.queryByTitle("origin/HEAD -> origin/main")).toBeNull();
    expect(screen.getAllByTitle("main")).toHaveLength(1);
    expect(screen.getByText("v2.0")).toBeVisible();
    expect(screen.getByText("unknown date")).toBeVisible();

    fireEvent.click(screen.getByRole("checkbox", { name: "Show Remote Branches" }));
    expect(screen.queryByRole("option", { name: "upstream/fix" })).toBeNull();
    expect(branches).toHaveValue("refs/remotes/origin/main");
    expect(screen.queryByTitle("origin/main")).toBeNull();
    fireEvent.change(branches, { target: { value: "refs/heads/main" } });
    fireEvent.change(branches, { target: { value: "" } });
    expect(options.onSelectBranch.mock.calls).toEqual([["refs/heads/main"], [undefined]]);

    const table = screen.getByRole("region", { name: "Git Graph" });
    fireEvent.scroll(table, { target: { scrollTop: 98, scrollLeft: 12 } });
    view.rerender(<CodeGitGraphTab {...options} isActive={false} />);
    fireEvent.scroll(table, { target: { scrollTop: 0, scrollLeft: 0 } });
    view.rerender(<CodeGitGraphTab {...options} isActive />);
    expect(table.scrollTop).toBe(98);
    expect(table.scrollLeft).toBe(12);

    const searchToggle = screen.getByRole("button", { name: "Search commits (⌘F)" });
    fireEvent.click(searchToggle);
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.keyDown(table, { key: "f", ctrlKey: true });
    const search = screen.getByRole("textbox");
    await waitFor(() => expect(search).toHaveFocus());

    for (const [query, rowName] of [
      ["status fixes", /Merge status fixes/], ["SAM", /Initialize app/],
      [head, /Merge status fixes/], ["b2c3", /Initialize app/], ["v2.0", /Merge status fixes/],
    ] as const) {
      fireEvent.change(search, { target: { value: query } });
      expect(screen.getByRole("row", { name: rowName })).toBeVisible();
      expect(screen.getByText("1 / 2")).toBeVisible();
    }
    fireEvent.change(search, { target: { value: "missing needle" } });
    expect(screen.getByText("No commits match your filter")).toBeVisible();
    expect(screen.queryByRole("button", { name: /Uncommitted Changes/ })).toBeNull();
    fireEvent.keyDown(search, { key: "Escape" });
    expect(search).toHaveValue("");
    fireEvent.change(search, { target: { value: "again" } });
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(search).toHaveFocus();
    expect(search).toHaveValue("");

    fireEvent.click(screen.getByRole("button", { name: "Load More" }));
    expect(options.onLoadMore).toHaveBeenCalledOnce();
    view.rerender(<CodeGitGraphTab {...options} loading />);
    expect(screen.getByRole("button", { name: "Loading…" })).toBeDisabled();
  });

  it("reports search errors and ignores a stale repository search after changing modes", async () => {
    let finishSearch!: (value: unknown[]) => void;
    const invoke = vi.fn()
      .mockRejectedValueOnce(new Error("Error invoking remote method 'git:logSearch': Error: Search timed out"))
      .mockImplementationOnce(() => new Promise(resolve => { finishSearch = resolve; }))
      .mockResolvedValueOnce([{
        hash: "d".repeat(40), shortHash: "dddd", parents: [], refs: [],
        subject: "Result outside this graph page", authorName: "Kai", authorDate: "2026-11-26",
      }]);
    vi.stubGlobal("moshi", { invoke });
    render(<CodeGitGraphTab {...props()} />);
    const mode = screen.getByRole("combobox", { name: "Search mode" });
    const search = screen.getByRole("textbox");
    fireEvent.change(mode, { target: { value: "code" } });
    expect(screen.getByRole("button", { name: "Search" })).toBeDisabled();
    fireEvent.change(search, { target: { value: "  useStatus  " } });
    fireEvent.submit(search.closest("form")!);
    expect(within(await screen.findByRole("alert")).getByText("Search timed out")).toBeVisible();
    expect(invoke).toHaveBeenLastCalledWith(ch.gitLogSearch, {
      ...repo, query: "useStatus", mode: "code", branch: "refs/remotes/origin/main",
    });
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));

    fireEvent.submit(search.closest("form")!);
    expect(screen.getByRole("button", { name: "…" })).toBeDisabled();
    fireEvent.change(mode, { target: { value: "local" } });
    fireEvent.change(search, { target: { value: "Initialize" } });
    await act(async () => { finishSearch([]); });
    expect(screen.getByRole("row", { name: /Initialize app/ })).toBeVisible();

    fireEvent.change(mode, { target: { value: "author" } });
    fireEvent.change(search, { target: { value: "Kai" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(await screen.findByRole("row", { name: /Result outside this graph page/ })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Load More" })).toBeNull();
  });

  it("opens commit files, preserves folder state, copies the hash and message, and jumps to a loaded parent", async () => {
    const invoke = vi.fn(async (channel: string, input: { revision: string }) => {
      if (channel === ipcChannels.remoteGitCommitRead) return detail(input.revision);
      throw new Error(`Unexpected IPC: ${channel}`);
    });
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("moshi", { invoke });
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const options = props();
    render(<CodeGitGraphTab {...options} />);

    const merge = screen.getByRole("row", { name: /Merge status fixes/ });
    fireEvent.click(merge);
    expect(screen.getByText("Loading commit details…")).toBeVisible();
    const drawer = within(screen.getByRole("region", { name: "Commit aaaaaaaa" }));
    const tree = within(await drawer.findByRole("tree"));
    expect(drawer.getByText("Detailed Ada")).toBeVisible();
    expect(drawer.getByText("Commit metadata was truncated.")).toBeVisible();
    expect(drawer.getByText(/Keep scroll position/).textContent).toBe(commitMessage);
    expect(drawer.getByText(unloadedParent.slice(0, 8))).toHaveProperty("tagName", "CODE");
    const dir = tree.getByRole("button", { name: "src" });
    const fileName = /current.ts/;
    fireEvent.keyDown(dir, { key: "ArrowLeft" });
    expect(tree.queryByRole("button", { name: fileName })).toBeNull();
    fireEvent.click(merge);
    fireEvent.click(merge);
    expect(tree.queryByRole("button", { name: fileName })).toBeNull();
    const restoredTree = within(screen.getByRole("tree"));
    fireEvent.keyDown(restoredTree.getByRole("button", { name: "src" }), { key: "ArrowRight" });
    const fileButton = restoredTree.getByRole("button", { name: fileName });
    fireEvent.keyDown(restoredTree.getByRole("button", { name: "src" }), { key: "ArrowDown" });
    expect(fileButton).toHaveFocus();
    fireEvent.click(fileButton);
    expect(options.onOpenCommitFile).toHaveBeenCalledExactlyOnceWith(files[0].path, head, undefined, files[0].originalPath);
    expect(fileButton.closest("[role=treeitem]")).toHaveAttribute("aria-selected", "true");
    fireEvent.click(screen.getByRole("button", { name: "Review Commit" }));
    expect(options.onReviewCommit).toHaveBeenCalledWith(expect.objectContaining({ revision: head, files }));

    fireEvent.click(screen.getByRole("button", { name: "Copy full hash" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Copied");
    expect(writeText).toHaveBeenCalledExactlyOnceWith(head);
    fireEvent.click(screen.getByRole("button", { name: "Copied" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy commit message" }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(commitMessage));
    expect(invoke.mock.calls.filter(([channel]) => channel === ipcChannels.remoteGitCommitRead)).toHaveLength(1);

    const root = screen.getByRole("row", { name: /Initialize app/ });
    const scrollIntoView = vi.fn();
    root.scrollIntoView = scrollIntoView;
    fireEvent.click(screen.getByRole("button", { name: parent.slice(0, 8) }));
    expect(await screen.findByText("Root commit")).toBeVisible();
    expect(await screen.findByText("No file changes in this commit")).toBeVisible();
    expect(options.onSelectionChange).toHaveBeenLastCalledWith(parent, null);
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest", behavior: "smooth" }));
  });

  it("retries detail and comparison errors, swaps revisions, and clears comparison with the keyboard", async () => {
    const invoke = vi.fn(async (channel: string, payload: { revision?: string; fromRevision?: string }) => {
      if (channel === ipcChannels.remoteGitCommitRead) return detail(payload.revision!);
      if (channel === ch.gitCompareCommits && payload.fromRevision === head) return [];
      if (channel === ch.gitCompareCommits) return files;
      throw new Error(`Unexpected IPC: ${channel}`);
    }).mockRejectedValueOnce(new Error("Commit not indexed")).mockRejectedValueOnce("Comparison offline");
    vi.stubGlobal("moshi", { invoke });
    const options = props();
    render(<CodeGitGraphTab {...options} />);
    const target = screen.getByRole("row", { name: /Merge status fixes/ });
    const base = screen.getByRole("row", { name: /Initialize app/ });

    fireEvent.click(target);
    expect(await screen.findByRole("alert")).toHaveTextContent("Commit not indexed");
    fireEvent.click(base, { metaKey: true });
    expect(screen.getByText("Comparing commits…")).toBeVisible();
    expect(await screen.findByRole("alert")).toHaveTextContent("Comparison offline");
    expect(invoke).toHaveBeenLastCalledWith(ch.gitCompareCommits, { ...repo, fromRevision: parent, toRevision: head });
    fireEvent.click(screen.getByRole("button", { name: "Refresh Git Graph" }));

    fireEvent.click(await screen.findByRole("button", { name: "Review Comparison" }));
    expect(options.onReviewCommit).toHaveBeenCalledWith(expect.objectContaining({
      revision: head, baseRevision: parent, files,
    }));
    fireEvent.click(within(screen.getByRole("tree")).getByRole("button", { name: /current.ts/ }));
    expect(options.onOpenCommitFile).toHaveBeenCalledWith(files[0].path, head, parent, "src/old.ts");
    fireEvent.click(screen.getByTitle("Swap comparison order"));
    expect(await screen.findByText("No differences between these two commits")).toBeVisible();
    expect(options.onSelectionChange).toHaveBeenLastCalledWith(parent, head);
    expect(invoke).toHaveBeenLastCalledWith(ch.gitCompareCommits, { ...repo, fromRevision: head, toRevision: parent });

    fireEvent.keyDown(base, { key: "Escape" });
    expect(await screen.findByText("Root commit")).toBeVisible();
    expect(options.onSelectionChange).toHaveBeenLastCalledWith(parent, null);
    fireEvent.click(target, { ctrlKey: true });
    fireEvent.click(screen.getByRole("button", { name: "Clear comparison" }));
    expect(options.onSelectionChange).toHaveBeenLastCalledWith(parent, null);
    fireEvent.keyDown(base, { key: "Escape" });
    expect(base).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(target);
    expect(await screen.findByRole("button", { name: "Review Commit" })).toBeVisible();
  });

  it("shows working changes and reports stage failure while refreshing status after mutations", async () => {
    const invoke = vi.fn().mockRejectedValueOnce("Error invoking remote method 'git:stage': Error: index locked")
      .mockResolvedValueOnce({ ok: true });
    vi.stubGlobal("moshi", { invoke });
    const options = props();
    render(<CodeGitGraphTab {...options} />);
    const working = screen.getByRole("button", { name: /Uncommitted Changes/ });
    fireEvent.click(working);
    expect(working).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByRole("button", { name: /draft.ts/ }));
    expect(options.onOpenWorkingFile).toHaveBeenCalledWith("draft.ts");
    fireEvent.click(screen.getByRole("button", { name: "Stage" }));
    expect(within(await screen.findByRole("alert")).getByText("index locked")).toBeVisible();
    expect(invoke).toHaveBeenLastCalledWith(ch.gitStage, { ...repo, relativePath: "draft.ts" });
    fireEvent.click(screen.getByRole("button", { name: "Unstage" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Unstage · staged.ts");
    expect(invoke).toHaveBeenLastCalledWith(ch.gitUnstage, { ...repo, relativePath: "staged.ts" });
    expect(options.onRefresh).toHaveBeenCalledTimes(2);
    fireEvent.click(working);
    expect(screen.queryByRole("button", { name: "Stage" })).toBeNull();
  });

  it("reports a copy failure when both clipboard APIs reject", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("Browser clipboard denied"));
    const invoke = vi.fn().mockRejectedValue(new Error("Native clipboard unavailable"));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    vi.stubGlobal("moshi", { invoke });
    render(<CodeGitGraphTab {...props()} />);

    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy full hash" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Native clipboard unavailable");
    expect(writeText).toHaveBeenCalledExactlyOnceWith(head);
    expect(invoke).toHaveBeenCalledExactlyOnceWith(ipcChannels.clipboardWriteText, { text: head });
  });

  it("confirms destructive actions and sends branch, tag, and commit menu operations to IPC", async () => {
    const invoke = vi.fn().mockResolvedValue({ ok: true, output: "" });
    vi.stubGlobal("moshi", { invoke });
    render(<CodeGitGraphTab {...props()} />);
    const prompt = () => within(screen.getByRole("form", { name: "Confirm Git action" }));
    const pick = (label: string | RegExp) => fireEvent.click(screen.getByRole("menuitem", { name: label }));

    openMenu();
    pick(/Create branch from commit/);
    expect(prompt().getByRole("button", { name: "Create" })).toBeDisabled();
    fireEvent.change(prompt().getByRole("textbox", { name: "Branch name" }), { target: { value: "  status-fix  " } });
    fireEvent.click(prompt().getByRole("button", { name: "Create" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Branch created");
    expect(invoke).toHaveBeenLastCalledWith(ch.gitCreateBranch, { ...repo, name: "status-fix", startPoint: head });

    openMenu();
    pick(/Create tag/);
    const tagName = prompt().getByRole("textbox", { name: "Tag name" });
    fireEvent.keyDown(tagName, { key: "Escape" });
    expect(screen.queryByRole("form", { name: "Confirm Git action" })).toBeNull();
    expect(invoke).toHaveBeenCalledOnce();
    openMenu();
    pick(/Create tag/);
    fireEvent.change(prompt().getByRole("textbox", { name: "Tag name" }), { target: { value: "  v2.1  " } });
    fireEvent.click(prompt().getByRole("button", { name: "Create" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Tag created");
    expect(invoke).toHaveBeenLastCalledWith(ch.gitCreateTag, { ...repo, name: "v2.1", revision: head });

    openMenu();
    pick("Checkout commit / branch");
    pick("main");
    expect(await screen.findByRole("status")).toHaveTextContent("Checked out");
    expect(invoke).toHaveBeenLastCalledWith(ch.gitCheckout, { ...repo, branch: "main" });
    openMenu(/Initialize app/);
    pick("Checkout commit / branch");
    await screen.findByRole("status");
    expect(invoke).toHaveBeenLastCalledWith(ch.gitCheckout, { ...repo, branch: parent });

    for (const [label, channel, feedback] of [
      ["Cherry-pick commit", ch.gitCherryPick, "Commit cherry-picked"],
      ["Revert commit", ch.gitRevertCommit, "Commit reverted"],
    ] as const) {
      openMenu();
      pick(label);
      await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(feedback));
      expect(invoke).toHaveBeenLastCalledWith(channel, { ...repo, revision: head });
    }
    for (const mode of ["soft", "mixed"] as const) {
      openMenu();
      pick(/Reset current branch/);
      await act(async () => { pick(new RegExp(`^${mode}`, "i")); });
      expect(invoke).toHaveBeenLastCalledWith(ch.gitReset, { ...repo, revision: head, mode });
    }
    openMenu();
    pick(/Reset current branch/);
    pick(/^Hard/);
    expect(invoke).toHaveBeenCalledTimes(8);
    fireEvent.click(prompt().getByRole("button", { name: "Cancel" }));
    expect(invoke).toHaveBeenCalledTimes(8);
    openMenu();
    pick(/Reset current branch/);
    pick(/^Hard/);
    fireEvent.click(prompt().getByRole("button", { name: "Confirm hard reset" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Branch reset"));
    expect(invoke).toHaveBeenLastCalledWith(ch.gitReset, { ...repo, revision: head, mode: "hard" });

    openMenu();
    fireEvent.pointerDown(screen.getByRole("region", { name: "Git Graph" }));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("shows repository loading and empty states and surfaces a missing IPC bridge", () => {
    vi.stubGlobal("moshi", undefined);
    const options = props();
    const view = render(<CodeGitGraphTab {...options} repositoryPath={undefined} status={undefined} />);
    expect(screen.getByText("Current workspace is not a Git repository")).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Branches:" })).toBeDisabled();

    const emptyStatus = { ...gitStatus, commits: [], changes: [] };
    view.rerender(<CodeGitGraphTab {...options} loading status={emptyStatus} />);
    expect(screen.getByText("Loading…")).toBeVisible();
    view.rerender(<CodeGitGraphTab {...options} status={emptyStatus} />);
    expect(screen.getByText("No commits found in this branch")).toBeVisible();

    view.rerender(<CodeGitGraphTab {...options} language="zh-CN" status={{ ...gitStatus, detached: true }} />);
    expect(screen.getByText("HEAD (detached)")).toBeVisible();
    fireEvent.click(screen.getByRole("row", { name: /Merge status fixes/ }));
    expect(screen.getByRole("alert")).toHaveTextContent("IPC bridge unavailable");
    fireEvent.click(screen.getByRole("row", { name: /Initialize app/ }), { ctrlKey: true });
    expect(screen.getByRole("alert")).toHaveTextContent("IPC bridge unavailable");
  });
});
