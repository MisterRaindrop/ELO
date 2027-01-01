// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { worktreeCleanupChannels, type WorktreeCleanupHost, type WorktreeCleanupHostScan, type WorktreeCleanupRemoveResult, type WorktreeCleanupRemoveAnswer, type WorktreeCleanupJob } from "../../../shared/worktree-cleanup";
import { WorktreeJobs, WorktreeJobsContext } from "./worktree-jobs";
import { WorktreeCleanupDialog } from "./WorktreeCleanupDialog";
import { candidate, hostScan } from "./worktree-cleanup-fixtures";

afterEach(() => cleanup());

interface Backend {
  hosts?: WorktreeCleanupHost[];
  scans?: Record<string, WorktreeCleanupHostScan | Promise<WorktreeCleanupHostScan> | Error>;
  remove?: (input: Record<string, unknown>) => WorktreeCleanupRemoveAnswer | Promise<WorktreeCleanupRemoveAnswer>;
}

function backend(options: Backend = {}) {
  const hosts = options.hosts ?? [{ hostId: "h1", name: "Dev box", connected: true }];
  const invoke = vi.fn(async (channel: string, payload?: unknown): Promise<any> => {
    const input = (payload ?? {}) as Record<string, unknown>;
    switch (channel) {
      case worktreeCleanupChannels.hosts: return hosts;
      case worktreeCleanupChannels.scan: {
        const scan = options.scans?.[String(input.hostId)];
        if (scan instanceof Error) throw scan;
        return scan ?? hostScan([], { hostId: String(input.hostId) });
      }
      case worktreeCleanupChannels.remove: return options.remove ? options.remove(input) : { id: input.id, ok: true, endedSessions: [] };
      case worktreeCleanupChannels.ignore: return { ...candidate(String(input.id).replace(/^id-/u, "")), flags: ["dismissed"] };
      case worktreeCleanupChannels.restore: return [];
      case worktreeCleanupChannels.sizes: return Object.fromEntries((input.ids as string[]).map((id) => [id, 2 * 1024 ** 3]));
      default: throw new Error(`unexpected ${channel}`);
    }
  });
  return invoke;
}

const rows = () => screen.getByRole("list", { name: "Worktree 清理" });
const row = (name: string) => within(rows()).getByRole("listitem", { name });
const removeCalls = (invoke: ReturnType<typeof backend>) => invoke.mock.calls.filter(([channel]) => channel === worktreeCleanupChannels.remove).map(([, input]) => input as Record<string, unknown>);

describe("WorktreeCleanupDialog", () => {
  it("shows the scan under React's StrictMode, which unmounts and remounts once in development", async () => {
    const invoke = backend({ scans: { h1: hostScan([candidate("clean")]) } });
    render(<StrictMode><WorktreeCleanupDialog language="zh-CN" onClose={vi.fn()} invoke={invoke} /></StrictMode>);
    expect(await within(rows()).findAllByRole("listitem")).toHaveLength(1);
    expect(screen.queryByText(/正在检查 worktree/u)).not.toBeInTheDocument();
  });

  it("scans every host, shows each row's evidence, and says when a host is not connected or failed", async () => {
    let resolveSlow!: (scan: WorktreeCleanupHostScan) => void;
    const invoke = backend({
      hosts: [{ hostId: "h1", name: "Dev box", connected: true }, { hostId: "h2", name: "Build", connected: false }, { hostId: "h3", name: "GPU", connected: true }],
      scans: {
        h1: new Promise((resolve) => { resolveSlow = resolve; }),
        h2: hostScan([], { hostId: "h2", hostName: "Build", state: "offline", error: "主机未连接，没有检查它的 worktree" }),
        h3: hostScan([], { hostId: "h3", hostName: "GPU", state: "error", error: "主机上没有 python3，无法检查 worktree", repoErrors: [] }),
      },
    });
    render(<WorktreeCleanupDialog language="zh-CN" onClose={vi.fn()} invoke={invoke} sessionCwds={{ s1: "/srv/wt/a" }} />);
    expect(await screen.findByText("正在检查 worktree（2/3 台主机）")).toBeInTheDocument();
    expect(screen.getByText("Build：远程未连接，没有检查它的 worktree。")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("GPU：主机上没有 python3，无法检查 worktree");
    await act(async () => resolveSlow(hostScan([
      candidate("clean"),
      candidate("dirty", { flags: ["dirty-files"], git: { clean: false, changes: 2 } }),
      candidate("broken", { flags: ["git-status-error"], git: { checked: false, clean: null, unpushed: null, landedIn: undefined } }),
    ], { repoErrors: [{ repo: "/srv/other", message: "fatal: not a git repository" }] })));
    expect(screen.getByText(/^更新于/u)).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith(worktreeCleanupChannels.scan, { hostId: "h1", sessionCwds: { s1: "/srv/wt/a" } });
    expect(within(row("clean · Dev box")).getByText("没有可丢失的内容")).toBeInTheDocument();
    expect(within(row("dirty · Dev box")).getByText("未提交的更改：2")).toBeInTheDocument();
    expect(within(row("broken · Dev box")).getByText("无法验证 Git 状态")).toBeInTheDocument();
    // A row that cannot be verified has no checkbox and no delete.
    expect(within(row("broken · Dev box")).queryByRole("checkbox")).toBeNull();
    expect(within(row("broken · Dev box")).getByRole("img", { name: "不能从这里删除" })).toBeInTheDocument();
    expect(within(row("broken · Dev box")).queryByRole("button", { name: /删除/u })).toBeNull();
    expect(screen.getByText(/无法列出 \/srv\/other 的 worktree/u)).toBeInTheDocument();
  });

  it("says when nothing was found, and when filters hide everything", async () => {
    const invoke = backend();
    const view = render(<WorktreeCleanupDialog language="zh-CN" onClose={vi.fn()} invoke={invoke} />);
    expect(await screen.findByText("没有找到 worktree。")).toBeInTheDocument();
    view.unmount();
    render(<WorktreeCleanupDialog language="zh-CN" onClose={vi.fn()} invoke={backend({ scans: { h1: hostScan([candidate("clean")]) } })} />);
    await screen.findByRole("listitem", { name: "clean" });
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索 worktree" }), { target: { value: "nothing-matches" } });
    expect(screen.getByText("没有 worktree 符合这些筛选条件。")).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "清除筛选" })[0]!);
    expect(screen.getByRole("listitem", { name: "clean" })).toBeInTheDocument();
  });

  it("selects only safety-checked rows with 全选, and deselects rows a filter hides", async () => {
    const invoke = backend({ scans: { h1: hostScan([
      candidate("clean"),
      candidate("busy", { running: { sessions: [{ id: "s1", kind: "tmux", name: "work", agent: "claude", state: "working" }], tmux: [], stoppedChats: 0 } }),
      candidate("dirty", { flags: ["dirty-files"], git: { clean: false, changes: 1 } }),
      candidate("theirs", { flags: ["unmanaged-tmux"], running: { sessions: [], tmux: ["theirs"], stoppedChats: 0 } }),
      candidate("ignored", { flags: ["dismissed"] }),
    ]) } });
    render(<WorktreeCleanupDialog language="zh-CN" onClose={vi.fn()} invoke={invoke} />);
    await screen.findByRole("listitem", { name: "clean" });
    fireEvent.click(screen.getByRole("checkbox", { name: "选择全部 2 个已通过安全检查的 worktree" }));
    expect(screen.getByRole("button", { name: "删除所选（2）" })).toBeEnabled();
    expect(within(row("dirty")).getByRole("checkbox")).not.toBeChecked();
    expect(within(row("theirs")).getByRole("checkbox")).not.toBeChecked();
    // A row with review facts is the user's own tick.
    fireEvent.click(within(row("dirty")).getByRole("checkbox", { name: "选择 dirty" }));
    expect(screen.getByRole("button", { name: "删除所选（3）" })).toBeEnabled();
    fireEvent.change(screen.getByRole("combobox", { name: "Git" }), { target: { value: "dirty" } });
    expect(screen.getByText("所选的 2 个 worktree 被当前筛选条件隐藏，已取消选择。")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "删除所选（1）" })).toBeEnabled();
  });

  it("confirms with what each row loses, ends sessions after the agent stop step, and deletes row by row", async () => {
    const invoke = backend({
      scans: { h1: hostScan([
        candidate("busy", { running: { sessions: [{ id: "s1", kind: "tmux", name: "work", agent: "claude", state: "working" }], tmux: [], stoppedChats: 0 } }),
        candidate("dirty", { flags: ["dirty-files"], branchFate: "keep", git: { clean: false, changes: 1, changeSamples: [{ xy: " M", path: "a.ts" }], landedIn: undefined, unpushed: 1 } }),
      ]) },
      remove: (input) => input.id === "id-dirty"
        ? { id: "id-dirty", ok: false, error: "确认之后这个 worktree 有了变化，请刷新后再看", stale: true, endedSessions: [] }
        : { id: String(input.id), ok: true, endedSessions: ["s1"], branch: { name: "moshi/busy", outcome: "deleted" } },
    });
    const onRemoved = vi.fn();
    render(<WorktreeCleanupDialog language="zh-CN" onClose={vi.fn()} invoke={invoke} onRemoved={onRemoved} />);
    await screen.findByRole("listitem", { name: "busy" });
    fireEvent.click(within(row("busy")).getByRole("checkbox"));
    fireEvent.click(within(row("dirty")).getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "删除所选（2）" }));

    expect(screen.getByRole("heading", { name: "删除 2 个 worktree" })).toBeInTheDocument();
    expect(screen.getByText("这将永久删除它们的本地文件，无法撤销。")).toBeInTheDocument();
    expect(screen.getByText("1 个 worktree 有未提交的更改或子模块，会强制删除")).toBeInTheDocument();
    expect(screen.getByText("1 个未提交的更改会丢失：a.ts")).toBeInTheDocument();
    expect(screen.getByText("分支 moshi/dirty 会保留（有提交不在主分支或远程上）")).toBeInTheDocument();
    expect(screen.getByText("分支 moshi/busy 会一起删除（已合入 main）")).toBeInTheDocument();
    // Escape steps back to the list without deleting anything.
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.getByRole("list", { name: "Worktree 清理" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "删除所选（2）" }));
    fireEvent.click(screen.getByRole("checkbox", { name: /同时删除已合并的本地分支/u }));
    expect(screen.getByText("分支 moshi/busy 会保留")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: /同时删除已合并的本地分支/u }));
    fireEvent.click(screen.getByRole("button", { name: "删除" }));

    // Orca's agent stop step, before anything is deleted.
    expect(screen.getByText("删除将停止代理当前任务。")).toBeInTheDocument();
    expect(screen.getByText("会话：work（Claude 工作中）")).toBeInTheDocument();
    expect(removeCalls(invoke)).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "删除" }));

    await screen.findByText("已删除 1 个 worktree。");
    expect(removeCalls(invoke)).toEqual([
      // The longer path first, so a nested worktree goes before its parent.
      { id: "id-dirty", token: "token-dirty", acknowledged: true, endSessions: false, deleteBranch: true },
      { id: "id-busy", token: "token-busy", acknowledged: false, endSessions: true, deleteBranch: true },
    ]);
    expect(screen.queryByRole("listitem", { name: "busy" })).toBeNull();
    expect(within(row("dirty")).getByRole("alert")).toHaveTextContent("确认之后这个 worktree 有了变化，请刷新后再看");
    expect(screen.getByText("1 个 worktree 没有删除，原因见各行。")).toBeInTheDocument();
    expect(screen.getByText("有 worktree 在确认后发生了变化，请刷新后再看。")).toBeInTheDocument();
    expect(onRemoved).toHaveBeenCalledWith([{ hostId: "h1", path: "/srv/wt/busy" }]);
  });

  it.each([
    { language: "zh-CN", expand: "展开详情", remove: "删除 cloud", confirm: "删除", tag: "Codex 云端", note: "只会关闭本机终端连接，不会停止远端云任务" },
    { language: "en", expand: "Expand details", remove: "Remove cloud", confirm: "Delete", tag: "Codex Cloud", note: "only closes the local terminal connection. It does not stop the remote cloud task" },
  ] as const)("marks cloud terminals without promising to stop remote tasks in $language", async ({ language, expand, remove, confirm, tag, note }) => {
    const invoke = backend({ scans: { h1: hostScan([candidate("cloud", {
      flags: ["dirty-files"],
      running: { sessions: [
        { id: "s1", kind: "daemon", name: "build", agent: "codex", cloud: { provider: "codex" } },
        { id: "s2", kind: "tmux", name: "review", agent: "antigravity", cloud: { provider: "agy" } },
      ] },
    })]) } });
    render(<WorktreeCleanupDialog language={language} invoke={invoke} />);
    const checkRow = () => {
      const cloudRow = within(screen.getByRole("listitem", { name: "cloud" }));
      expect(cloudRow.getByText(tag).parentElement).toHaveTextContent("build");
      expect(cloudRow.getByText(language === "en" ? "AGY Cloud" : "AGY 云端").parentElement).toHaveTextContent("review");
      expect(cloudRow.getByText(note, { exact: false })).toBeInTheDocument();
    };
    await screen.findByRole("listitem", { name: "cloud" });
    checkRow();
    fireEvent.click(screen.getByRole("button", { name: expand }));
    expect(screen.getAllByText(tag)).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: remove }));
    checkRow();
    fireEvent.click(screen.getByRole("button", { name: confirm }));
    checkRow();
    expect(screen.queryByText(/删除将停止|Deleting will stop/u)).toBeNull();
    expect(removeCalls(invoke)).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: confirm }));
    await waitFor(() => expect(removeCalls(invoke)).toEqual([expect.objectContaining({ id: "id-cloud", endSessions: true })]));
  });

  it("shows progress while deleting and cannot be closed until it is done", async () => {
    let finish!: (result: WorktreeCleanupRemoveResult) => void;
    const onClose = vi.fn();
    const invoke = backend({
      scans: { h1: hostScan([candidate("clean")]) },
      remove: () => new Promise((resolve) => { finish = resolve; }),
    });
    render(<WorktreeCleanupDialog language="zh-CN" onClose={onClose} invoke={invoke} />);
    await screen.findByRole("listitem", { name: "clean" });
    fireEvent.click(within(row("clean")).getByRole("button", { name: "删除 clean" }));
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(await screen.findByRole("heading", { name: "正在删除 1 个 worktree" })).toBeInTheDocument();
    expect(screen.getByText("已删除 0/1")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => finish({ id: "id-clean", ok: true, endedSessions: [], branch: { name: "moshi/clean", outcome: "kept", reason: "unmerged" } }));
    expect(await screen.findByText("已删除 1 个 worktree。保留了 1 个本地分支，因为其中可能有未合并的提交；分支里的提交仍在仓库里。")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("keeps the rows being deleted in view with their outcome, and the heading's count fixed", async () => {
    let finishSecond!: (result: WorktreeCleanupRemoveResult) => void;
    const invoke = backend({
      scans: { h1: hostScan([candidate("first-longer"), candidate("second")]) },
      remove: (input) => input.id === "id-first-longer"
        ? { id: "id-first-longer", ok: true, endedSessions: [] }
        : new Promise((resolve) => { finishSecond = resolve; }),
    });
    render(<WorktreeCleanupDialog language="zh-CN" onClose={vi.fn()} invoke={invoke} />);
    await screen.findByRole("listitem", { name: "second" });
    fireEvent.click(screen.getByRole("checkbox", { name: "选择全部 2 个已通过安全检查的 worktree" }));
    fireEvent.click(screen.getByRole("button", { name: "删除所选（2）" }));
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    await screen.findByText("已删除 1/2");
    expect(screen.getByRole("heading", { name: "正在删除 2 个 worktree" })).toBeInTheDocument();
    expect(within(screen.getByRole("listitem", { name: "first-longer" })).getByText("已删除")).toBeInTheDocument();
    expect(within(screen.getByRole("listitem", { name: "second" })).getByText("正在删除…")).toBeInTheDocument();
    await act(async () => finishSecond({ id: "id-second", ok: false, error: "git 没能删除它：busy", endedSessions: [] }));
    expect(await screen.findByText("1 个 worktree 没有删除，原因见各行。")).toBeInTheDocument();
  });

  it("does not open a deletion while a scan is running, and keeps app shortcuts from acting behind it", async () => {
    let finish!: (scan: WorktreeCleanupHostScan) => void;
    let calls = 0;
    const invoke = vi.fn(async (channel: string): Promise<any> => {
      if (channel === worktreeCleanupChannels.hosts) return [{ hostId: "h1", name: "Dev box", connected: true }];
      if (channel === worktreeCleanupChannels.scan) {
        calls += 1;
        return calls === 1 ? hostScan([candidate("clean")]) : new Promise((resolve) => { finish = resolve; });
      }
      throw new Error(channel);
    });
    const onWindowKey = vi.fn();
    window.addEventListener("keydown", onWindowKey);
    render(<WorktreeCleanupDialog language="zh-CN" onClose={vi.fn()} invoke={invoke} />);
    await screen.findByRole("listitem", { name: "clean" });
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    // The old row is still shown, but cannot be confirmed until the new scan says what it is now.
    expect(within(row("clean")).getByRole("button", { name: "删除 clean" })).toBeDisabled();
    fireEvent.click(within(row("clean")).getByRole("checkbox"));
    expect(screen.getByRole("button", { name: "删除所选（1）" })).toBeDisabled();
    await waitFor(() => expect(calls).toBe(2));
    await act(async () => finish(hostScan([candidate("clean", { token: "token-new" })])));
    expect(screen.getByRole("button", { name: "删除所选（1）" })).toBeEnabled();
    fireEvent.keyDown(screen.getByRole("searchbox", { name: "搜索 worktree" }), { key: "k", metaKey: true });
    expect(onWindowKey).not.toHaveBeenCalled();
    window.removeEventListener("keydown", onWindowKey);
  });

  it("drops the old rows when a refresh cannot even read the hosts", async () => {
    let listed = 0;
    const invoke = vi.fn(async (channel: string): Promise<any> => {
      if (channel === worktreeCleanupChannels.hosts) {
        listed += 1;
        if (listed > 1) throw new Error("Error invoking remote method 'worktree-cleanup:hosts': Error: core gone");
        return [{ hostId: "h1", name: "Dev box", connected: true }];
      }
      if (channel === worktreeCleanupChannels.scan) return hostScan([candidate("clean")]);
      throw new Error(channel);
    });
    render(<WorktreeCleanupDialog language="zh-CN" onClose={vi.fn()} invoke={invoke} />);
    await screen.findByRole("listitem", { name: "clean" });
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("无法读取主机列表：core gone");
    expect(screen.queryByRole("listitem", { name: "clean" })).toBeNull();
  });

  it("ignores a row (it leaves 全选) and stops ignoring it", async () => {
    const invoke = backend({ scans: { h1: hostScan([candidate("clean"), candidate("other")]) } });
    render(<WorktreeCleanupDialog language="zh-CN" onClose={vi.fn()} invoke={invoke} />);
    await screen.findByRole("listitem", { name: "clean" });
    expect(screen.getByRole("checkbox", { name: "选择全部 2 个已通过安全检查的 worktree" })).toBeInTheDocument();
    fireEvent.click(within(row("clean")).getByRole("button", { name: "忽略 clean" }));
    await waitFor(() => expect(within(row("clean")).getByText("已忽略")).toBeInTheDocument());
    expect(screen.getByRole("checkbox", { name: "选择全部 1 个已通过安全检查的 worktree" })).toBeInTheDocument();
    fireEvent.click(within(row("clean")).getByRole("button", { name: "取消忽略 clean" }));
    await waitFor(() => expect(within(row("clean")).queryByText("已忽略")).toBeNull());
    expect(invoke).toHaveBeenCalledWith(worktreeCleanupChannels.ignore, { id: "id-clean" });
    expect(invoke).toHaveBeenCalledWith(worktreeCleanupChannels.restore, { id: "id-clean" });
  });

  it("starts narrowed to a project's repository, measures sizes, and expands a row's details", async () => {
    const invoke = backend({ scans: { h1: hostScan([
      candidate("mine", { flags: ["unmanaged-tmux"], running: { sessions: [], tmux: ["theirs"], stoppedChats: 0 } }),
      candidate("api", { repo: "/srv/api", repoName: "api" }),
    ]) } });
    render(<WorktreeCleanupDialog language="zh-CN" onClose={vi.fn()} invoke={invoke} scope={{ hostId: "h1", directory: "/srv/app/src" }} />);
    await screen.findByRole("listitem", { name: "mine" });
    expect(screen.queryByRole("listitem", { name: "api" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "扫描 worktree 大小" }));
    expect(await within(row("mine")).findByText("2.0 GB")).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith(worktreeCleanupChannels.sizes, { ids: ["id-mine"] });
    fireEvent.click(within(row("mine")).getByRole("button", { name: "展开详情" }));
    expect(within(row("mine")).getByText("/srv/wt/mine")).toBeInTheDocument();
    expect(within(row("mine")).getByText(/tmux 会话 theirs 有窗格在这里/u)).toBeInTheDocument();
  });

  it("collapses multiple offline hosts into a compact footer bar below the list", async () => {
    const invoke = backend({
      hosts: [
        { hostId: "h1", name: "Dev box", connected: true },
        { hostId: "h2", name: "host-c", connected: false },
        { hostId: "h3", name: "host-b", connected: false },
      ],
      scans: {
        h1: hostScan([candidate("clean")]),
        h2: hostScan([], { hostId: "h2", hostName: "host-c", state: "offline" }),
        h3: hostScan([], { hostId: "h3", hostName: "host-b", state: "offline" }),
      },
    });
    render(<WorktreeCleanupDialog language="zh-CN" onClose={vi.fn()} invoke={invoke} />);
    await screen.findByRole("listitem", { name: "clean · Dev box" });
    expect(screen.getByText("2 台远程主机未连接，未检查其 worktree")).toBeInTheDocument();
    expect(screen.getByText("host-c：远程未连接，没有检查它的 worktree。")).toBeInTheDocument();
    expect(screen.getByText("host-b：远程未连接，没有检查它的 worktree。")).toBeInTheDocument();
  });

  it("reads in English", async () => {
    render(<WorktreeCleanupDialog language="en" onClose={vi.fn()} invoke={backend({ scans: { h1: hostScan([candidate("clean", { flags: ["ignored-files"], git: { ignoredFiles: { count: 1, samples: [".env"], complete: true } } })]) } })} />);
    await screen.findByRole("listitem", { name: "clean" });
    expect(screen.getByRole("heading", { name: "Worktree cleanup" })).toBeInTheDocument();
    expect(screen.getByText("Ignored files: .env")).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole("listitem", { name: "clean" })).getByRole("button", { name: "Remove clean" }));
    expect(screen.getByText("This permanently deletes their local files. You can't undo this.")).toBeInTheDocument();
  });
});

it.each([false, true])("submits a batch, tracks only its own outcomes, and allows closing (inline=%s)", async (inline) => {
  const complete = vi.fn();
  const notify = vi.fn();
  const jobs = new WorktreeJobs(complete, notify);
  const job = (name: string, state: WorktreeCleanupJob["state"]): WorktreeCleanupJob => ({
    ...candidate(name), operationId: name, state, startedAt: 1,
    result: { id: candidate(name).id, ok: state === "completed", endedSessions: [], error: "busy", stale: true },
  });
  const invoke = backend({
    scans: { h1: hostScan([candidate("longer"), candidate("other"), candidate("old")]) },
    remove: ({ id }) => {
      if (id === "id-longer") jobs.receive(job("longer", "completed"));
      return { id: String(id), accepted: true, operationId: String(id).slice(3) };
    },
  });
  vi.stubGlobal("moshi", { invoke: vi.fn().mockResolvedValue(undefined) });
  try {
    jobs.receive(job("old", "unknown"));
    const view = render(<WorktreeJobsContext.Provider value={jobs}>
      <WorktreeCleanupDialog inline={inline} language="zh-CN" onClose={vi.fn()} invoke={invoke} />
    </WorktreeJobsContext.Provider>);
    await screen.findByRole("listitem", { name: "old" });
    expect(within(row("old")).getByText("等待主机…")).toBeVisible();
    expect(within(row("old")).queryByRole("checkbox")).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: "选择全部 2 个已通过安全检查的 worktree" }));
    fireEvent.click(screen.getByRole("button", { name: "删除所选（2）" }));
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    await waitFor(() => expect(removeCalls(invoke)).toHaveLength(2));
    expect(within(row("other")).getByText("正在删除…")).toBeVisible();
    expect(removeCalls(invoke).map((input) => input.id)).toEqual(["id-longer", "id-other"]);
    expect(screen.queryByRole("listitem", { name: "longer" })).toBeNull();
    expect(within(row("other")).queryByRole("checkbox")).toBeNull();
    expect(screen.queryByText(/不要关闭/)).toBeNull();
    expect(screen.queryByText("已删除 1 个 worktree。")).toBeNull();
    if (inline) view.unmount();
    act(() => jobs.receive(job("other", "failed")));
    if (inline) expect(notify).toHaveBeenCalledWith(expect.objectContaining({ operationId: "other" }));
    else {
      expect(within(row("other")).getByRole("alert")).toHaveTextContent(/busy.*刷新/u);
      expect(screen.getByText("已删除 1 个 worktree。")).toBeVisible();
      expect(screen.getByText("1 个 worktree 没有删除，原因见各行。")).toBeVisible();
      expect(notify).not.toHaveBeenCalled();
    }
    act(() => jobs.receive(job("old", "completed")));
    expect(complete).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("listitem", { name: "old" })).toBeNull();
    expect(screen.queryByText("已删除 2 个 worktree。")).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});
