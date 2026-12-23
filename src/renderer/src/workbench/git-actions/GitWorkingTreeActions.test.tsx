// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ipcChannels, type RemoteGitStatus } from "../../../../shared/contracts";
import {
  defaultGitActionsSettings,
  gitActionChannels,
  type GitActionsSettings,
  type GitBranchState,
  type GitPullRequestLookup,
} from "../../../../shared/git-actions";
import { GitSidebar } from "../GitSidebar";
import { announceGitActionsSettings, commitMessageDrafts } from "./git-actions-client";
import { splitChanges } from "./GitWorkingTreeActions";

afterEach(() => {
  cleanup();
  commitMessageDrafts.clear();
  vi.restoreAllMocks();
});

const status = (changes: RemoteGitStatus["changes"]): RemoteGitStatus => ({
  directory: "/srv/app", repositoryPath: "/srv/app", branch: "feature/login", branches: [], detached: false,
  changes, commits: [], hasMoreCommits: false,
});

it("opens a GitLab MR in the session sidebar and fills a selected failed job only on request", async () => {
  const onSendToSession = vi.fn(async () => undefined);
  const projectUrl = "https://gitlab.example/group/app";
  const pipeline = { id: 17, projectId: 2, status: "failed", url: projectUrl + "/-/pipelines/17",
    failedJobs: [{ id: 23, name: "parser", stage: "test", url: projectUrl + "/-/jobs/23" }] };
  const invoke = fakeInvoke({
    [gitActionChannels.pullRequest]: () => ({ kind: "gitlab", projectUrl, branch: "fix/parser", pipeline,
      mergeRequest: { number: 7, title: "Handle null", state: "opened", url: projectUrl + "/-/merge_requests/7", target: "main" } }),
    [gitActionChannels.gitlabJobLog]: () => "parser.test.ts failed: expected null",
  });
  renderSidebar({ changes: [], invoke, onSendToSession });
  fireEvent.click(await screen.findByRole("button", { name: /Merge Request/u }));
  expect(await screen.findByText("!7 Handle null")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /test \/ parser/u }));
  expect(await screen.findByText("parser.test.ts failed: expected null")).toBeInTheDocument();
  expect(onSendToSession).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "把日志填入 moshi-3" }));
  await waitFor(() => expect(onSendToSession).toHaveBeenCalledWith(expect.stringContaining("parser.test.ts failed: expected null")));
  expect(invoke).toHaveBeenCalledWith(gitActionChannels.gitlabJobLog, expect.objectContaining({ projectId: 2, pipelineId: 17, jobId: 23 }));
});

const pushedState: GitBranchState = {
  branch: "feature/login", detached: false, unborn: false, upstream: "origin/feature/login", ahead: 2, behind: 0,
  remotes: ["origin"], pushTarget: { remote: "origin", branch: "feature/login", setUpstream: false, exists: true, ahead: 2 },
  baseCandidates: ["main", "develop"], defaultBase: "main",
};

function fakeInvoke(overrides: Partial<Record<string, (payload: Record<string, unknown>) => unknown>> = {}, settings: GitActionsSettings = defaultGitActionsSettings()) {
  return vi.fn(async (channel: string, payload?: unknown) => {
    const handler = overrides[channel];
    if (handler) return handler(payload as Record<string, unknown>);
    if (channel === gitActionChannels.settingsGet) return settings;
    if (channel === gitActionChannels.branchState) return pushedState;
    return undefined;
  });
}

function renderSidebar(props: { changes: RemoteGitStatus["changes"]; invoke: ReturnType<typeof fakeInvoke>; onRefresh?: () => void; onSendToSession?: (prompt: string) => Promise<void>; sessionConnected?: boolean; sessionName?: string }) {
  return render(
    <GitSidebar
      language="zh-CN"
      state={{ loading: false, status: status(props.changes) }}
      hostId="host-1"
      invoke={props.invoke as never}
      sessionName={props.sessionName ?? "moshi-3"}
      sessionConnected={props.sessionConnected ?? true}
      onSendToSession={props.onSendToSession}
      onInspect={vi.fn()}
      onRefresh={props.onRefresh ?? vi.fn()}
      onReadDirectory={vi.fn()}
      onOpenChange={vi.fn()}
      onOpenGraph={vi.fn()}
      onSelectBranch={vi.fn()}
    />,
  );
}

describe("splitting changes as Source Control shows them", () => {
  it("puts a file changed after staging in both groups and a conflict among the unstaged", () => {
    const { staged, unstaged } = splitChanges([
      { path: "a.ts", indexStatus: "M", worktreeStatus: "M" },
      { path: "new.ts", originalPath: "old.ts", indexStatus: "R", worktreeStatus: " " },
      { path: "tmp/", indexStatus: "?", worktreeStatus: "?" },
      { path: "both.ts", indexStatus: "U", worktreeStatus: "U" },
    ]);
    expect(staged).toEqual([
      { path: "a.ts", indexStatus: "M", worktreeStatus: " " },
      { path: "new.ts", originalPath: "old.ts", indexStatus: "R", worktreeStatus: " " },
    ]);
    expect(unstaged.map((change) => [change.path, change.indexStatus, change.worktreeStatus])).toEqual([
      ["a.ts", " ", "M"], ["tmp/", "?", "?"], ["both.ts", "U", " "],
    ]);
  });
});

describe("the Git sidebar's stage, commit and push", () => {
  it("stages and unstages files, folders and everything, then reads the status again", async () => {
    const onRefresh = vi.fn();
    const invoke = fakeInvoke();
    renderSidebar({
      changes: [
        { path: "src/app.ts", indexStatus: "M", worktreeStatus: " " },
        { path: "src/login.ts", indexStatus: " ", worktreeStatus: "M" },
        { path: "docs/", indexStatus: "?", worktreeStatus: "?" },
      ],
      invoke,
      onRefresh,
    });
    const stagedTree = await screen.findByRole("tree", { name: "已暂存的更改" });
    const changesTree = screen.getByRole("tree", { name: "更改" });
    fireEvent.click(within(changesTree).getByRole("button", { name: "暂存 docs" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(gitActionChannels.stage, { hostId: "host-1", repositoryPath: "/srv/app", paths: ["docs/"] }));
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
    fireEvent.click(within(changesTree).getByRole("button", { name: "暂存 src" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(gitActionChannels.stage, { hostId: "host-1", repositoryPath: "/srv/app", paths: ["src/login.ts"] }));
    fireEvent.click(within(stagedTree).getByRole("button", { name: "取消暂存 src" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(gitActionChannels.unstage, { hostId: "host-1", repositoryPath: "/srv/app", paths: ["src/app.ts"] }));
    fireEvent.click(screen.getByRole("button", { name: "全部暂存" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(gitActionChannels.stage, { hostId: "host-1", repositoryPath: "/srv/app", all: true }));
    fireEvent.click(screen.getByRole("button", { name: "全部取消暂存" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(gitActionChannels.unstage, { hostId: "host-1", repositoryPath: "/srv/app", all: true }));
  });

  it("keeps the folders the user opened open when staging changes the list", async () => {
    const invoke = fakeInvoke();
    const props = (changes: RemoteGitStatus["changes"]) => (
      <GitSidebar language="zh-CN" state={{ loading: false, status: status(changes) }} hostId="host-1" invoke={invoke as never}
        onInspect={vi.fn()} onRefresh={vi.fn()} onReadDirectory={vi.fn()} onOpenChange={vi.fn()} onOpenGraph={vi.fn()} onSelectBranch={vi.fn()} />
    );
    const view = render(props([
      { path: "src/a.ts", indexStatus: " ", worktreeStatus: "M" },
      { path: "src/b.ts", indexStatus: " ", worktreeStatus: "M" },
    ]));
    fireEvent.click(await screen.findByRole("button", { name: "展开 src" }));
    expect(screen.getByRole("button", { name: "src/a.ts" })).toBeInTheDocument();
    view.rerender(props([
      { path: "src/a.ts", indexStatus: "M", worktreeStatus: " " },
      { path: "src/b.ts", indexStatus: " ", worktreeStatus: "M" },
    ]));
    const changesTree = screen.getByRole("tree", { name: "更改" });
    expect(within(changesTree).getByRole("button", { name: "src/b.ts" })).toBeInTheDocument();
    // The same folder in the staged group has its own open state.
    expect(within(screen.getByRole("tree", { name: "已暂存的更改" })).getByRole("button", { name: "展开 src" })).toBeInTheDocument();
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(gitActionChannels.branchState, expect.anything()));
  });

  it("commits only with something staged and a message, keeps the draft across remounts, and shows a refused commit's reason", async () => {
    let fail = true;
    const invoke = fakeInvoke({
      [gitActionChannels.commit]: () => {
        if (fail) throw new Error("Error invoking remote method 'git-actions:commit': GitActionError: 提交失败：lint: 2 problems");
        return { hash: "a".repeat(40), summary: "Add login" };
      },
    });
    const view = renderSidebar({ changes: [{ path: "a.ts", indexStatus: " ", worktreeStatus: "M" }], invoke });
    const box = await screen.findByRole("textbox", { name: "提交信息" });
    fireEvent.change(box, { target: { value: "Add login" } });
    expect(screen.getByRole("button", { name: "提交" })).toBeDisabled();
    view.unmount();

    renderSidebar({ changes: [{ path: "a.ts", indexStatus: "M", worktreeStatus: " " }], invoke });
    expect(screen.getByRole("textbox", { name: "提交信息" })).toHaveProperty("value", "Add login");
    const commit = screen.getByRole("button", { name: "提交 (1)" });
    fireEvent.click(commit);
    expect(await screen.findByRole("alert")).toHaveTextContent("提交失败：lint: 2 problems");
    expect(screen.getByRole("textbox", { name: "提交信息" })).toHaveProperty("value", "Add login");
    fail = false;
    fireEvent.keyDown(screen.getByRole("textbox", { name: "提交信息" }), { key: "Enter", metaKey: true });
    expect(await screen.findByRole("status")).toHaveTextContent("已提交：Add login");
    expect(screen.getByRole("textbox", { name: "提交信息" })).toHaveProperty("value", "");
    expect(invoke).toHaveBeenCalledWith(gitActionChannels.commit, { hostId: "host-1", repositoryPath: "/srv/app", message: "Add login" });
  });

  it("drafts the message with AI only when AI actions are on, and pushes what is ahead", async () => {
    const invoke = fakeInvoke({
      [gitActionChannels.draftCommitMessage]: () => ({ message: "Add login\n\nWhy it matters", truncated: true, agentLabel: "Claude Code" }),
      [gitActionChannels.push]: () => ({ remote: "origin", branch: "feature/login", setUpstream: false }),
    });
    renderSidebar({ changes: [{ path: "a.ts", indexStatus: "M", worktreeStatus: " " }], invoke });
    fireEvent.click(await screen.findByRole("button", { name: "AI 起草" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "提交信息" })).toHaveProperty("value", "Add login\n\nWhy it matters"));
    expect(screen.getByRole("status")).toHaveTextContent("Claude Code 起草好了，检查后再提交。更改太大，AI 只看了一部分（已截断）。");
    const push = await screen.findByRole("button", { name: "推送 ↑2" });
    expect(screen.getByText(/origin\/feature\/login/u)).toBeInTheDocument();
    fireEvent.click(push);
    expect(await screen.findByText("已推送到 origin/feature/login")).toBeInTheDocument();

    act(() => announceGitActionsSettings({ ...defaultGitActionsSettings(), enabled: false }));
    expect(screen.queryByRole("button", { name: "AI 起草" })).toBeNull();
  });

  it("pushes to a fork that lacks the commits even when the upstream has them", async () => {
    const invoke = fakeInvoke({
      [gitActionChannels.branchState]: () => ({ ...pushedState, ahead: 0, pushTarget: { remote: "fork", branch: "feature/login", setUpstream: false, exists: true, ahead: 3 } }),
    });
    renderSidebar({ changes: [], invoke });
    expect(await screen.findByRole("button", { name: "推送 ↑3" })).toBeEnabled();
    expect(screen.getByText(/^origin\/feature\/login\s+→ fork\/feature\/login ↑3$/u)).toBeInTheDocument();
  });

  it("takes no action on the shown repository while another status is being read", async () => {
    const invoke = fakeInvoke();
    render(
      <GitSidebar language="zh-CN" state={{ loading: true, requestedDirectory: "/srv/other", status: status([{ path: "a.ts", indexStatus: "M", worktreeStatus: "M" }]) }}
        hostId="host-1" invoke={invoke as never} onInspect={vi.fn()} onRefresh={vi.fn()} onReadDirectory={vi.fn()} onOpenChange={vi.fn()} onOpenGraph={vi.fn()} onSelectBranch={vi.fn()} />,
    );
    fireEvent.change(await screen.findByRole("textbox", { name: "提交信息" }), { target: { value: "Add a" } });
    expect(screen.getByRole("button", { name: "提交 (1)" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "全部暂存" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "暂存 a.ts" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "AI 起草" })).toBeDisabled();
    await waitFor(() => expect(screen.getByRole("button", { name: /推送/u })).toBeDisabled());
  });

  it("offers to publish a branch without an upstream and nothing for a detached HEAD", async () => {
    const invoke = fakeInvoke({
      [gitActionChannels.branchState]: () => ({ ...pushedState, upstream: undefined, ahead: 0, pushTarget: { remote: "origin", branch: "feature/login", setUpstream: true, exists: false, ahead: 0 } }),
    });
    const view = renderSidebar({ changes: [], invoke });
    expect(await screen.findByRole("button", { name: "推送并设置上游" })).toBeEnabled();
    expect(screen.getByText("还没有上游分支 → origin/feature/login")).toBeInTheDocument();
    view.unmount();
    renderSidebar({ changes: [], invoke: fakeInvoke({ [gitActionChannels.branchState]: () => ({ ...pushedState, branch: undefined, detached: true, pushTarget: undefined }) }) });
    expect(await screen.findByText("分离 HEAD，不能推送")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "推送" })).toBeDisabled();
  });
});

describe("the branch's pull request", () => {
  const found: GitPullRequestLookup = {
    kind: "found",
    pullRequest: {
      number: 42, title: "Add login", url: "https://github.com/octo/app/pull/42", state: "open", isDraft: false,
      baseRefName: "main", headRefName: "feature/login", mergeStateStatus: "UNSTABLE",
      checks: [
        { name: "lint", status: "completed", conclusion: "success", url: "https://github.com/octo/app/actions/runs/1/job/1", workflowName: "CI" },
        { name: "test", status: "completed", conclusion: "failure", url: "https://github.com/octo/app/actions/runs/1/job/2", workflowName: "CI", jobId: 2 },
      ],
      reviewThreads: [{ id: "T1", path: "src/login.ts", line: 7, isOutdated: false, comments: [{ author: "bob", body: "Handle the empty password.\nmore", url: "https://github.com/octo/app/pull/42#r1" }] }],
    },
  };

  it("shows state, checks and threads only once opened, and fills the linked session's input with what it collected", async () => {
    const onSendToSession = vi.fn(async () => undefined);
    const invoke = fakeInvoke({
      [gitActionChannels.pullRequest]: () => found,
      [gitActionChannels.fixChecksPrompt]: () => ({ prompt: "Investigate the broken checks for PR #42", count: 1 }),
      [gitActionChannels.resolveCommentsPrompt]: () => ({ prompt: "Inspect and fix the selected review feedback for PR #42.", count: 1 }),
    });
    renderSidebar({ changes: [], invoke, onSendToSession });
    await screen.findByRole("button", { name: /推送/u });
    expect(invoke).not.toHaveBeenCalledWith(gitActionChannels.pullRequest, expect.anything());
    fireEvent.click(screen.getByRole("button", { name: /Pull Request/u }));
    expect(await screen.findByText("#42 Add login")).toBeInTheDocument();
    expect(screen.getByText("检查失败")).toBeInTheDocument();
    expect(screen.getByText("1 失败 · 1 通过")).toBeInTheDocument();
    expect(screen.getByText("src/login.ts:7")).toBeInTheDocument();
    fireEvent.click(screen.getByText("CI / test").closest("button")!);
    expect(invoke).toHaveBeenCalledWith(ipcChannels.externalOpen, { url: "https://github.com/octo/app/actions/runs/1/job/2" });

    fireEvent.click(screen.getByRole("button", { name: /把失败的检查发给 Agent/u }));
    await waitFor(() => expect(onSendToSession).toHaveBeenCalledWith("Investigate the broken checks for PR #42"));
    expect(await screen.findByText("已把 1 条失败的检查放入 Session 输入框，检查后按 Enter。")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /把评审意见发给 Agent/u }));
    await waitFor(() => expect(onSendToSession).toHaveBeenCalledWith("Inspect and fix the selected review feedback for PR #42."));
  });

  it("says why nothing was sent without a connected session", async () => {
    const invoke = fakeInvoke({ [gitActionChannels.pullRequest]: () => found });
    renderSidebar({ changes: [], invoke, onSendToSession: vi.fn(), sessionConnected: false });
    fireEvent.click(await screen.findByRole("button", { name: /Pull Request/u }));
    fireEvent.click(await screen.findByRole("button", { name: /把失败的检查发给 Agent/u }));
    expect(await screen.findByRole("alert")).toHaveTextContent("关联的 Session 尚未连接。");
    expect(invoke).not.toHaveBeenCalledWith(gitActionChannels.fixChecksPrompt, expect.anything());
  });

  it("creates a pull request from an AI draft only for a pushed branch", async () => {
    let state = pushedState;
    const invoke = fakeInvoke({
      [gitActionChannels.branchState]: () => state,
      [gitActionChannels.pullRequest]: () => ({ kind: "none" }),
      [gitActionChannels.draftPullRequest]: () => ({ base: "main", title: "Add login", body: "## Problem\nNone", draft: true, truncated: false, agentLabel: "Codex" }),
      [gitActionChannels.createPullRequest]: () => ({ url: "https://github.com/octo/app/pull/43", number: 43 }),
    }, { ...defaultGitActionsSettings(), prCreationDefaults: { draft: false, generateDetailsOnOpen: false, openAfterCreate: true } });
    renderSidebar({ changes: [], invoke });
    fireEvent.click(await screen.findByRole("button", { name: /Pull Request/u }));
    fireEvent.click(await screen.findByRole("button", { name: "创建 PR" }));
    expect(screen.getByRole("combobox", { name: "基础分支" })).toHaveProperty("value", "main");
    expect(screen.getByText("还有 2 个提交没推送，先推送再创建 PR。")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "AI 起草 PR" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "标题" })).toHaveProperty("value", "Add login"));
    expect(screen.getByRole("textbox", { name: "描述" })).toHaveProperty("value", "## Problem\nNone");
    expect(screen.getByRole("checkbox", { name: "创建为草稿" })).toBeChecked();
    const submit = screen.getAllByRole("button", { name: "创建 PR" }).at(-1)!;
    expect(submit).toBeDisabled();

    // Pushed since: the sidebar shows a fresh status, which reads the branch state again.
    state = { ...pushedState, ahead: 0, pushTarget: { ...pushedState.pushTarget!, ahead: 0 } };
    cleanup();
    renderSidebar({ changes: [], invoke });
    fireEvent.click(await screen.findByRole("button", { name: /Pull Request/u }));
    fireEvent.click(await screen.findByRole("button", { name: "创建 PR" }));
    fireEvent.change(screen.getByRole("textbox", { name: "标题" }), { target: { value: "Add login" } });
    const create = screen.getAllByRole("button", { name: "创建 PR" }).at(-1)!;
    await waitFor(() => expect(create).toBeEnabled());
    fireEvent.click(create);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(gitActionChannels.createPullRequest, {
      hostId: "host-1", repositoryPath: "/srv/app", base: "main", title: "Add login", body: "", draft: false,
    }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.externalOpen, { url: "https://github.com/octo/app/pull/43" }));
  });
});
