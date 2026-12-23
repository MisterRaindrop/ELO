// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultCodeEditorSettings, loadCodeEditorSettings } from "../../../../shared/code-editor-settings";
import { type RemoteGitStatus } from "../../../../shared/contracts";
import { surfaceWorkbenchChannels as ch, type InlineAiRunRequest, type LspDiagnosticItem, type SurfaceWorkbenchEvent } from "../../../../shared/surface-workbench";
import { CodeEditorSettingsPage } from "../../forms/CodeEditorSettingsPage";
import { CodeCommandPalette } from "./CodeCommandPalette";
import { CodeGitGraphTab } from "./CodeGitGraphTab";
import { CodeMergeConflictBar, parseMergeConflicts, resolveMergeConflict } from "./CodeMergeConflictBar";
import { CodeProblemsPanel } from "./CodeProblemsPanel";
import { BUILTIN_CODE_PLUGINS, CodePluginRegistry } from "./CodeWorkbenchPluginRegistry";
import { applyDiffHunks, buildDiffHunks, clearInlineAiFileHistory, MonacoInlineAiBox } from "./MonacoInlineAiBox";

afterEach(() => {
  cleanup();
  clearInlineAiFileHistory();
  vi.unstubAllGlobals();
});

describe("merge conflicts", () => {
  const first = "<<<<<<< HEAD\r\none\r\ntwo\n=======\r\nother\r\n>>>>>>> topic";
  const last = "<<<<<<< ours\n=======\nnew\n>>>>>>> theirs";
  const content = "before\r\n" + first + "\r\nbetween\n" + last;
  it("reports exact inclusive 1-based marker lines, labels and text", () => {
    expect(parseMergeConflicts(content)).toEqual([
      { startLine: 2, sepLine: 5, endLine: 7, currentLabel: "HEAD", incomingLabel: "topic",
        currentText: "one\r\ntwo", incomingText: "other" },
      { startLine: 9, sepLine: 10, endLine: 12, currentLabel: "ours", incomingLabel: "theirs",
        currentText: "", incomingText: "new" },
    ]);
  });

  it.each([
    ["current", "one\r\ntwo\n"], ["incoming", "other\r\n"], ["both", "one\r\ntwo\nother\r\n"],
  ] as const)("resolves %s while leaving surrounding bytes and the next block intact", (choice, replacement) => {
    expect(resolveMergeConflict(content, parseMergeConflicts(content)[0], choice)).toBe("before\r\n" + replacement + "between\n" + last);
  });

  it("preserves the final newline convention and empty sides, including consecutive blocks", () => {
    expect(resolveMergeConflict(last, parseMergeConflicts(last)[0], "both")).toBe("new");
    expect(resolveMergeConflict(last, parseMergeConflicts(last)[0], "current")).toBe("");
    const adjacent = last + "\n" + last + "\n";
    expect(resolveMergeConflict(adjacent, parseMergeConflicts(adjacent)[1], "incoming")).toBe(last + "\nnew\n");
    const blank = "<<<<<<<\r\r=======\r>>>>>>>\r";
    expect(resolveMergeConflict(blank, parseMergeConflicts(blank)[0], "current")).toBe("\r");
  });

  it("excludes diff3 ancestors, ignores incomplete and indented markers, and rejects stale blocks", () => {
    const diff3 = "<<<<<<< current branch\nleft\n||||||| base\nold\n=======\nright\n>>>>>>> next branch\n";
    const [block] = parseMergeConflicts(diff3);
    expect(block.currentText).toBe("left");
    expect(resolveMergeConflict(diff3, block, "both")).toBe("left\nright\n");
    const changed = diff3.replace("left", "modified");
    expect(resolveMergeConflict(changed, block, "current")).toBe(changed);
    expect(parseMergeConflicts(" <<<<<<< a\nx\n=======\ny\n>>>>>>> b\n<<<<<<< c\npartial")).toEqual([]);
    expect(parseMergeConflicts("<<<<<<< a\nmissing separator\n>>>>>>> b")).toEqual([]);
  });

  it("navigates cyclically and directs actions to the active conflict", () => {
    const conflicts = parseMergeConflicts(content);
    const onNavigate = vi.fn(), onResolve = vi.fn(), onAskAgent = vi.fn();
    render(<CodeMergeConflictBar language="en" conflicts={conflicts} activeIndex={1} {...{ onNavigate, onResolve, onAskAgent }} />);
    fireEvent.click(screen.getByRole("button", { name: "Next conflict" }));
    expect(onNavigate).toHaveBeenCalledWith(0);
    fireEvent.click(screen.getByRole("button", { name: "Accept incoming" }));
    expect(onResolve).toHaveBeenCalledWith("incoming");
    fireEvent.click(screen.getByRole("button", { name: "Resolve with Agent" }));
    expect(onAskAgent).toHaveBeenCalledWith(conflicts[1]);
  });
});

describe("command palette", () => {
  const commands = [
    { id: "save", category: "File", title: "Save", shortcut: "Meta+S", run: vi.fn() },
    { id: "blocked", title: "Disabled", disabled: true, run: vi.fn() },
    { id: "graph", category: "Git", title: "Open Graph", keywords: ["history", "commits"], run: vi.fn() },
  ];
  it("matches subsequences across category, title and keywords and executes with Enter", () => {
    const onClose = vi.fn();
    render(<CodeCommandPalette open language="en" commands={commands} onClose={onClose} />);
    const input = screen.getByRole("combobox");
    expect(input).toHaveFocus();
    expect(screen.getByText("⌘S")).toBeVisible();
    fireEvent.change(input, { target: { value: "git gph htry" } });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(commands[2].run).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });
  it("skips disabled commands, wraps navigation, and clears search when reopened", () => {
    const onClose = vi.fn();
    const props = { language: "zh-CN" as const, commands, onClose };
    const view = render(<CodeCommandPalette open {...props} />);
    const input = screen.getByRole("combobox");
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(screen.getByRole("option", { selected: true })).toHaveTextContent("Open Graph");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getByRole("option", { selected: true })).toHaveTextContent("Save");
    fireEvent.change(input, { target: { value: "no match" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
    view.rerender(<CodeCommandPalette open={false} {...props} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    view.rerender(<CodeCommandPalette open {...props} />);
    expect(screen.getByRole("combobox")).toHaveValue("");
  });
});

describe("Problems", () => {
  const error: LspDiagnosticItem = { path: "/repo/a.ts", relativePath: "a.ts", startLine: 3, startColumn: 4,
    endLine: 3, endColumn: 6, severity: "error", message: "Unknown symbol", code: "2304", source: "ts" };
  const warning: LspDiagnosticItem = { ...error, path: "/repo/b.ts", relativePath: "b.ts", severity: "warning", message: "Unused name" };
  it("groups files, filters by file or severity, and keeps fix and navigation independent", () => {
    const onJump = vi.fn(), onAskAgentFix = vi.fn(), onClose = vi.fn();
    render(<CodeProblemsPanel language="en" activeFilePath={error.path} diagnostics={[error, warning]} {...{ onJump, onAskAgentFix, onClose }} />);
    expect(screen.getAllByRole("heading")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Current file" }));
    expect(screen.queryByText("Unused name")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Unknown symbol/ }));
    expect(onJump).toHaveBeenCalledWith(error);
    expect(screen.getByText("3:4")).toBeVisible();
    expect(screen.getByText("ts · 2304")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Warnings" }));
    fireEvent.click(screen.getByRole("button", { name: "Fix with Agent" }));
    expect(onAskAgentFix).toHaveBeenCalledWith(warning);
    expect(onJump).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Errors" }));
    expect(screen.queryByText("Unused name")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    expect(screen.getByText("Unused name")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Problems 2" }));
    expect(screen.queryByText("Unknown symbol")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close Problems" }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});

it("registers all built-ins, maps toggles to settings, and replaces/unregisters descriptors by ID", () => {
  const registry = new CodePluginRegistry();
  expect(registry.list().map(plugin => plugin.id)).toEqual(["git-graph", "todo-tree", "inline-blame", "git-gutter", "lsp-diagnostics", "voice-input"]);
  for (const plugin of BUILTIN_CODE_PLUGINS) {
    if (plugin.settingKey) expect(defaultCodeEditorSettings[plugin.settingKey]).toBe(plugin.defaultEnabled);
  }
  expect(registry.get("voice-input")?.settingKey).toBe("voicePluginEnabled");
  const custom = { ...BUILTIN_CODE_PLUGINS[0], id: "custom" };
  registry.register(custom);
  registry.register({ ...custom, badgeCount: 4 });
  expect(registry.get("custom")?.badgeCount).toBe(4);
  expect(registry.list()).toHaveLength(7);
  registry.list().pop();
  expect(registry.unregister("custom")).toBe(true);
  expect(registry.get("custom")).toBeUndefined();
  expect(new CodePluginRegistry([]).list()).toEqual([]);
});

describe("inline edit and recall", () => {
  it("waits for the terminal ACK, prevents duplicate sends and keeps failed sends editable", async () => {
    let rejectSend!: (reason: Error) => void;
    const onSendToTerminal = vi.fn(() => new Promise<void>((_resolve, reject) => { rejectSend = reject; }));
    const onClose = vi.fn();
    render(<MonacoInlineAiBox language="en" topPx={0} canEdit onApplyEdit={vi.fn()} onClose={onClose}
      settings={{ ...defaultCodeEditorSettings, inlineAiTransport: "agent" }} onSendToTerminal={onSendToTerminal}
      target={{ path: "/a.ts", relativePath: "a.ts", language: "typescript", startLine: 1, endLine: 1, selectedCode: "run();" }} />);
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "Check this" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSendToTerminal).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    await act(async () => { rejectSend(new Error("Terminal disconnected")); });
    expect(screen.getByRole("alert")).toHaveTextContent("Terminal disconnected");
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    expect(input).toHaveValue("Check this");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("applies independent replacements, insertions and deletions with repeated lines and CRLF", () => {
    const old = "one\r\nkeep\r\ntwo\r\nkeep\r\nthree\r\n";
    const next = "zero\r\none\r\nkeep\r\nkeep\r\nTHREE";
    const hunks = buildDiffHunks(old, next);
    expect(hunks.length).toBe(3);
    expect(applyDiffHunks(old, hunks)).toBe(next);
    expect(applyDiffHunks(old, [hunks[1]])).toBe(old.replace("two\r\n", ""));
    expect(applyDiffHunks(old, [])).toBe(old);
  });

  it("iterates from the selected proposal, accepts only enabled hunks, and recalls turns for this file", async () => {
    let listener: ((event: SurfaceWorkbenchEvent) => void) | undefined;
    const invoke = vi.fn(async (_channel: string, _req: InlineAiRunRequest) => undefined);
    vi.stubGlobal("moshi", { invoke, onSurfaceWorkbench: (fn: typeof listener) => { listener = fn; return () => { listener = undefined; }; } });
    const target = { path: "/a.cpp", relativePath: "a.cpp", language: "cpp", startLine: 4, endLine: 6, selectedCode: "old\r\nkept\r\nlast" };
    const props = { language: "en" as const, topPx: 10, settings: defaultCodeEditorSettings, initialMode: "edit" as const, target, canEdit: true, onApplyEdit: vi.fn(), onClose: vi.fn() };
    const box = () => render(<MonacoInlineAiBox {...props} />);
    const view = box();
    function send(prompt: string) {
      const input = screen.getByRole("textbox");
      fireEvent.change(input, { target: { value: prompt } });
      fireEvent.keyDown(input, { key: "Enter" });
      return invoke.mock.lastCall![1];
    }
    function finish(requestId: string, editedCode: string) {
      act(() => listener!({ type: "ai-done", requestId, editedCode, fullText: editedCode }));
    }
    const first = send("first edit");
    finish(first.requestId, "new\nkept\nend");
    expect(screen.getByPlaceholderText("Chat")).toBeEnabled();
    fireEvent.click(screen.getByRole("checkbox", { name: /Include change 2/ }));
    const next = send("refine");
    expect(next.selectedCode).toBe("new\r\nkept\r\nlast");
    finish(next.requestId, "better\nkept\nchanged");
    fireEvent.click(screen.getByRole("checkbox", { name: /Include change 2/ }));
    fireEvent.click(screen.getByRole("button", { name: "✓ Accept" }));
    expect(props.onApplyEdit).toHaveBeenCalledWith("better\r\nkept\r\nlast");
    view.unmount();
    const otherFile = render(<MonacoInlineAiBox {...props} target={{ ...target, path: "/b.cpp" }} />);
    expect(screen.queryByRole("button", { name: "Recent file history" })).toBeNull();
    otherFile.unmount();
    box();
    expect(screen.queryByText("first edit")).toBeNull();
    const input = screen.getByRole("textbox");
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(input).toHaveValue("refine");
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(input).toHaveValue("first edit");
    fireEvent.click(screen.getByRole("button", { name: "Recent file history" }));
    expect(screen.getByText("better kept changed")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Clear file history" }));
    expect(screen.queryByRole("button", { name: "Recent file history" })).toBeNull();
  });
  it("labels the target Agent session and retains the ten latest prompts for that file", async () => {
    const onClose = vi.fn();
    const props = {
      language: "zh-CN" as const, topPx: 0, canEdit: true, onApplyEdit: vi.fn(), onClose,
      settings: { ...defaultCodeEditorSettings, inlineAiTransport: "agent" as const },
      target: { path: "/cuda.cpp", relativePath: "cuda.cpp", language: "cpp", startLine: 21, endLine: 21, selectedCode: "launch();" },
      targetSessionName: "arrow-codex", onSendToTerminal: vi.fn(async () => undefined),
    };
    const view = render(<MonacoInlineAiBox {...props} />);
    expect(screen.getByText("发给 arrow-codex")).toBeVisible();
    const input = screen.getByPlaceholderText("Chat");
    for (let i = 1; i <= 11; i++) {
      fireEvent.change(input, { target: { value: "prompt " + i } });
      await act(async () => { fireEvent.keyDown(input, { key: "Enter" }); });
    }
    expect(props.onSendToTerminal.mock.lastCall).toEqual(["prompt 11\n\n`cuda.cpp:L21`\n```cpp\nlaunch();\n```"]);
    view.unmount();
    render(<MonacoInlineAiBox {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "本文件最近对话" }));
    expect(screen.getAllByText("已发送给 arrow-codex")).toHaveLength(10);
    expect(screen.queryByText("prompt 1")).toBeNull();
    expect(screen.getByText("prompt 11")).toBeVisible();
  });
});

it("renders repository code-search hits in the graph and confirms hard reset before IPC", async () => {
  const status: RemoteGitStatus = { directory: "/repo", repositoryPath: "/repo", detached: false,
    commits: [{ hash: "11111111", shortHash: "111", parentHashes: [], refs: [], subject: "Local message", authorName: "Li", authoredAt: "2026-01-01" }],
    changes: [{ path: "a.ts", indexStatus: "M", worktreeStatus: "M" }] };
  const invoke = vi.fn(async (channel: string, _payload: unknown) => channel === ch.gitLogSearch
    ? [{ hash: "22222222", shortHash: "222", parents: [], refs: [], subject: "Other message", authorName: "Yu", authorDate: "2026-02-01" }]
    : { ok: true, output: "" });
  vi.stubGlobal("moshi", { invoke });
  const onRefresh = vi.fn(), onOpenWorkingFile = vi.fn();
  render(<CodeGitGraphTab hostId="host" status={status} language="en" {...{ onRefresh, onOpenWorkingFile }}
    onSelectBranch={vi.fn()} onOpenCommitFile={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: /Uncommitted Changes/ }));
  const staged = screen.getByRole("button", { name: "Unstage" });
  fireEvent.click(within(staged.parentElement!).getByRole("button", { name: /a.ts/ }));
  expect(onOpenWorkingFile).toHaveBeenCalledWith("a.ts");
  fireEvent.click(staged);
  await waitFor(() => expect(onRefresh).toHaveBeenCalledOnce());
  expect(invoke).toHaveBeenCalledWith(ch.gitUnstage, { hostId: "host", repositoryPath: "/repo", relativePath: "a.ts" });
  fireEvent.change(screen.getByLabelText("Search mode"), { target: { value: "code" } });
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "identifier" } });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  const hit = await screen.findByRole("row", { name: /Other message/ });
  expect(invoke).toHaveBeenCalledWith(ch.gitLogSearch, { hostId: "host", repositoryPath: "/repo", mode: "code", query: "identifier" });
  expect(hit.querySelector("svg")).toBeTruthy();
  fireEvent.contextMenu(hit, { clientX: 50, clientY: 80 });
  fireEvent.click(screen.getByRole("menuitem", { name: /Reset current branch/ }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Hard \(/ }));
  expect(invoke.mock.calls.some(([channel]) => channel === ch.gitReset)).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Confirm hard reset" }));
  await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(2));
  expect(invoke).toHaveBeenCalledWith(ch.gitReset, { hostId: "host", repositoryPath: "/repo", revision: "22222222", mode: "hard" });
});

it("tests the current provider draft, selects fetched models, and detects and restarts workspace servers", async () => {
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
  });
  const invoke = vi.fn(async (channel: string, _payload?: unknown) => {
    if (channel === ch.aiTestConnection) return { ok: true, model: "tested", message: "Connected", latencyMs: 23 };
    if (channel === ch.aiListModels) return { models: ["from-provider"] };
    if (channel === ch.lspStatus || channel === ch.lspRestart) return [{ language: "rust", serverName: "rust-analyzer",
      command: null, available: false, state: "unavailable", installHint: "Install rust-analyzer" }];
  });
  render(<CodeEditorSettingsPage language="en" invoke={invoke as never} hostId="host" workspacePath="/repo" />);
  expect(await screen.findByText("Install rust-analyzer")).toBeVisible();
  fireEvent.change(screen.getByLabelText("API key"), { target: { value: "draft-token" } });
  fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
  expect(await screen.findByRole("status")).toHaveTextContent("23 ms");
  expect(invoke).toHaveBeenCalledWith(ch.aiTestConnection, expect.objectContaining({ provider: "deepseek", apiKeyOverride: "draft-token" }));
  fireEvent.click(screen.getByRole("button", { name: "Fetch models" }));
  fireEvent.click(await screen.findByRole("button", { name: "from-provider" }));
  expect(loadCodeEditorSettings().inlineAiModels.deepseek).toBe("from-provider");
  const path = screen.getByRole("textbox", { name: "Rust executable path" });
  fireEvent.change(path, { target: { value: "/tools/my rust-analyzer" } });
  fireEvent.blur(path);
  await waitFor(() => expect(screen.getByRole("button", { name: "Detect / restart" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Detect / restart" }));
  expect(invoke).toHaveBeenCalledWith(ch.lspRestart, expect.objectContaining({ hostId: "host", rootPath: "/repo",
    customPaths: expect.objectContaining({ rust: "/tools/my rust-analyzer" }) }));
  fireEvent.click(screen.getByRole("switch", { name: /Enable voice input plugin/ }));
  expect(loadCodeEditorSettings().voicePluginEnabled).toBe(false);
  await waitFor(() => expect(screen.getByRole("button", { name: "Detect / restart" })).toBeEnabled());
});

it("draws the working edge to a lower HEAD through expanded sections, renders compact commit files, and offers commit/comparison reviews", async () => {
  const hashes = Array.from({ length: 6 }, (_, i) => String(i + 1).repeat(40));
  const commits = hashes.map((hash, i) => ({ hash, shortHash: hash.slice(0, 8), subject: `Commit ${i}`, parentHashes: hashes[i + 1] ? [hashes[i + 1]] : [],
    refs: i === 5 ? ["HEAD -> b1-agent"] : [`datalake/b${6 - i}`], authorName: "Test", authoredAt: "2026-11-28" }));
  const files = [{ path: "contrib/datalake_agent/config/Agent.java", originalPath: "old.java", status: "R", additions: 53, deletions: 13 }];
  const invoke = vi.fn(async (channel: string) => channel === ch.gitCompareCommits ? files : { files, content: "Commit message" });
  vi.stubGlobal("moshi", { invoke });
  const status: RemoteGitStatus = { directory: "/repo", repositoryPath: "/repo", detached: false, headHash: hashes[5], commits,
    changes: [{ path: "a.ts", indexStatus: "M", worktreeStatus: " " }] };
  const onReviewCommit = vi.fn(), onOpenCommitFile = vi.fn();
  const props = { hostId: "host", status, language: "en" as const, onRefresh: vi.fn(), onSelectBranch: vi.fn(), onOpenCommitFile, onReviewCommit };
  const view = render(<CodeGitGraphTab {...props} />);
  const first = screen.getByRole("row", { name: /Commit 0/ });
  const head = screen.getByRole("row", { name: /Commit 5/ });
  expect(first.querySelector('path[stroke-dasharray]')).toHaveAttribute("d", "M 11 0 L 11 26");
  expect(head.querySelectorAll('svg > path')).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: /Uncommitted Changes/ }));
  expect(view.container.querySelector(".code-git-graph__working-files")?.previousElementSibling?.querySelector(".is-working")).toBeTruthy();
  fireEvent.click(first);
  const tree = await screen.findByRole("tree");
  expect(tree).toHaveTextContent("contrib / datalake_agent / config");
  expect(first.nextElementSibling?.querySelector(".is-working")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Review Commit" }));
  expect(onReviewCommit).toHaveBeenCalledWith(expect.objectContaining({ revision: hashes[0], files }));
  fireEvent.click(within(tree).getByRole("button", { name: /Agent.java/ }));
  expect(onOpenCommitFile).toHaveBeenCalledWith(files[0].path, hashes[0], undefined, "old.java");
  fireEvent.click(head, { metaKey: true });
  expect(await screen.findByRole("button", { name: "Review Comparison" })).toHaveAttribute("title", "Review all changed files between these commits in a stacked diff view");
  fireEvent.click(await screen.findByRole("button", { name: "Review Comparison" }));
  expect(onReviewCommit).toHaveBeenLastCalledWith(expect.objectContaining({ baseRevision: hashes[5], revision: hashes[0], files }));
  view.rerender(<CodeGitGraphTab {...props} status={{ ...status, commits: commits.slice(0, 2) }} />);
  const working = screen.getByRole("button", { name: /Uncommitted Changes/ });
  expect(working.querySelector("svg line")).toBeNull();
  expect(screen.getByRole("row", { name: /Commit 0/ }).querySelector('path[stroke-dasharray]')).toBeNull();
});
