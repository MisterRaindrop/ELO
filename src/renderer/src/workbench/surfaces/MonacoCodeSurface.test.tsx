// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { gitActionChannels } from "../../../../shared/git-actions";
import { ipcChannels, type RemoteDirectoryListing, type RemoteGitStatus } from "../../../../shared/contracts";
import { surfaceWorkbenchChannels as ch, type CodeSurfaceTransfer, type SurfaceWorkbenchEvent } from "../../../../shared/surface-workbench";
import { MonacoCodeSurface } from "./MonacoCodeSurface";
import { CodeGitGraphTab } from "./CodeGitGraphTab";
import { CodeCommitReviewTab } from "./CodeCommitReviewTab";
const surfaceStyles = readFileSync("src/renderer/src/workbench/surfaces/MonacoCodeSurface.css", "utf8");
import { defaultCodeEditorSettings, saveCodeEditorSettings } from "../../../../shared/code-editor-settings";
import { addReviewComment, loadReviewComments } from "./CodeReviewCommentsStore";

const fake = vi.hoisted(() => ({
  views: [] as { lineNumber: number; column: number; scrollTop: number; scrollLeft: number }[],
  actions: new Map<string, { run(): void }>(), models: new Map<string, unknown>(), edits: vi.fn(),
  cursors: new Set<(event: { position: { lineNumber: number; column: number } }) => void>() }));

vi.mock("./monaco-setup", () => {
  const register = () => ({ dispose: vi.fn() });
  class Range {
    constructor(public startLineNumber: number, public startColumn: number, public endLineNumber: number, public endColumn: number) {}
  }
  const createModel = (text: string, language: string, uri: { toString(): string }) => {
    let version = 1, disposed = false;
    const model = { uri, getValue: () => text, getValueLength: () => text.length, getLanguageId: () => language, getVersionId: () => version,
      getLineCount: () => text.split("\n").length, getLineMaxColumn: (line: number) => (text.split("\n")[line - 1] ?? "").length + 1,
      getValueInRange: (r: Range) => text.split("\n").slice(r.startLineNumber - 1, r.endLineNumber).join("\n").slice(r.startColumn - 1),
      setValue: (value: string) => { text = value; version++; }, isDisposed: () => disposed,
      dispose: () => { disposed = true; fake.models.delete(uri.toString()); }, updateOptions: vi.fn(), onDidChangeContent: register };
    fake.models.set(uri.toString(), model);
    return model;
  };
  const create = (node: HTMLElement, options: { model: unknown }) => {
    let model = options.model;
    const view = { lineNumber: 1, column: 1, scrollTop: 0, scrollLeft: 0 };
    fake.views.push(view);
    return new Proxy({ getModel: () => model, setModel: (next: unknown) => { model = next; },
      getPosition: () => ({ lineNumber: view.lineNumber, column: view.column }), getSelection: () => null,
      setPosition: (pos: { lineNumber: number; column: number }) => { view.lineNumber = pos.lineNumber; view.column = pos.column; },
      getScrollTop: () => view.scrollTop, getScrollLeft: () => view.scrollLeft,
      setScrollTop: (value: number) => { view.scrollTop = value; }, setScrollLeft: (value: number) => { view.scrollLeft = value; },
      getOption: () => 20, getDomNode: () => node, getTopForLineNumber: () => 0, deltaDecorations: () => [],
      executeEdits: fake.edits,
      onDidChangeCursorPosition: (callback: (event: { position: { lineNumber: number; column: number } }) => void) => {
        fake.cursors.add(callback);
        return { dispose: () => fake.cursors.delete(callback) };
      },
      createContextKey: () => ({ reset: vi.fn() }),
      addAction: (action: { id: string; run(): void }) => { fake.actions.set(action.id, action); return register(); },
      changeViewZones: (cb: (accessor: unknown) => void) => cb({ addZone: () => "zone", removeZone: vi.fn() }),
    }, { get: (target, key) => key in target ? target[key as keyof typeof target] : register });
  };
  return { ensureMonacoSetup: vi.fn(), extractCodeOutline: () => [], detectMonacoLanguage: () => "typescript",
    MOSHI_DARK_THEME: "dark", MOSHI_LIGHT_THEME: "light",
    monaco: { Range, Uri: { parse: (url: string) => ({ toString: () => url }) }, KeyMod: {}, KeyCode: {},
      editor: { setTheme: vi.fn(), registerEditorOpener: register, createModel, create, getModel: (uri: { toString(): string }) => fake.models.get(uri.toString()),
        setModelLanguage: vi.fn(), EditorOption: { lineHeight: 1 } },
      languages: { registerDefinitionProvider: register, registerReferenceProvider: register,
        registerCompletionItemProvider: register, registerHoverProvider: register,
        registerDocumentFormattingEditProvider: register, registerRenameProvider: register } } };
});

afterEach(() => { cleanup(); fake.views.length = 0; fake.actions.clear(); fake.models.clear(); fake.cursors.clear(); fake.edits.mockClear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it.each(["/repo/subdirectory", "/symlink-to-repo"])("preserves restored graph selection while repository discovery is pending for %s", async workspacePath => {
  const selectedHash = "d".repeat(40);
  const key = `moshi-hub.code-workspace-session.v1::host::${workspacePath}`;
  const values = new Map([[key, JSON.stringify({ tabs: [{ kind: "git-graph", repositoryPath: "/repo", selectedHash }], activeIndex: 0, expandedDirs: [], sidebarView: "explorer" })]]);
  vi.stubGlobal("localStorage", { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) });
  let resolveStatus!: (status: RemoteGitStatus) => void;
  const invoke = vi.fn(async (channel: string) => {
    if (channel === ipcChannels.remoteGitInspect) return new Promise<RemoteGitStatus>(resolve => { resolveStatus = resolve; });
    if (channel === ipcChannels.remoteGitCommitRead) return { files: [], content: "restored" };
  });
  vi.stubGlobal("moshi", { invoke, onSurfaceWorkbench: () => () => {} });
  render(<MonacoCodeSurface hostId="host" workspacePath={workspacePath} language="en" colorScheme="dark"
    onReadRemoteDirectory={async path => ({ path, entries: [] })} />);
  await waitFor(() => expect(resolveStatus).toBeTypeOf("function"));
  await act(async () => {});
  expect(JSON.parse(values.get(key)!).tabs[0]).toMatchObject({ repositoryPath: "/repo", selectedHash });
  await act(async () => { resolveStatus({ directory: workspacePath, repositoryPath: "/repo", detached: false, changes: [], commits: [{
    hash: selectedHash, shortHash: selectedHash.slice(0, 8), parentHashes: [], subject: "Restored selection", refs: [], authorName: "Test", authoredAt: "2026-11-28",
  }] }); });
  expect(await screen.findByRole("row", { name: /Restored selection/ })).toHaveAttribute("aria-expanded", "true");
  expect(JSON.parse(values.get(key)!).tabs[0]).toMatchObject({ repositoryPath: "/repo", selectedHash });
});

it("skips mounted graph and loaded review renders during editor cursor movement", async () => {
  const revision = "e".repeat(40), baseRevision = "f".repeat(40);
  const key = "moshi-hub.code-workspace-session.v1::host::/memo-repo";
  const values = new Map([[key, JSON.stringify({ tabs: [
    { kind: "git-graph", repositoryPath: "/memo-repo" },
    { kind: "commit-review", repositoryPath: "/memo-repo", revision, baseRevision },
    { kind: "file", path: "/memo-repo/a.ts", mode: "source" },
  ], activeIndex: 1, expandedDirs: [], sidebarView: "explorer" })]]);
  vi.stubGlobal("localStorage", { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) });
  vi.stubGlobal("moshi", { invoke: vi.fn(async (channel: string) => {
    if (channel === ipcChannels.remoteGitInspect) return { directory: "/memo-repo", repositoryPath: "/memo-repo", detached: false, commits: [], changes: [] };
    if (channel === ch.gitCompareCommits) return [{ path: "a.ts", status: "M" }];
    if (channel === ipcChannels.remoteGitDiffRead) return { content: "@@ -1 +1 @@\n-old\n+new\n" };
    if (channel === ipcChannels.remoteFileRead) return { path: "/memo-repo/a.ts", kind: "text", content: "source();" };
  }), onSurfaceWorkbench: () => () => {} });
  const graphRender = vi.spyOn(CodeGitGraphTab as unknown as { type(props: unknown): unknown }, "type");
  const reviewRender = vi.spyOn(CodeCommitReviewTab as unknown as { type(props: unknown): unknown }, "type");
  const hiddenStageRule = surfaceStyles.match(/\.monaco-code__git-graph-stage--hidden\s*\{[^}]*\}/u)![0];
  const view = render(<><style>{hiddenStageRule}</style><MonacoCodeSurface hostId="host" workspacePath="/memo-repo" language="en" colorScheme="dark"
    onReadRemoteDirectory={async path => ({ path, entries: [] })} /></>);
  await screen.findByRole("table", { name: "File diff" });
  expect(screen.getByRole("tab", { name: /Review fffffff\.\.eeeeeee/ })).toHaveAttribute("aria-selected", "true");
  fireEvent.click(screen.getByRole("tab", { name: /^a.ts/ }));
  await waitFor(() => expect(fake.cursors.size).toBeGreaterThan(0));
  graphRender.mockClear(); reviewRender.mockClear();
  act(() => { for (const callback of fake.cursors) callback({ position: { lineNumber: 1, column: 8 } }); });
  expect(view.container.querySelector(".monaco-code__footer-pos")).toHaveTextContent("Ln 1, Col 8");
  expect(graphRender).not.toHaveBeenCalled();
  expect(reviewRender).not.toHaveBeenCalled();
  const hiddenStages = view.container.querySelectorAll<HTMLElement>(".monaco-code__git-graph-stage--hidden");
  expect(hiddenStages).toHaveLength(2);
  for (const stage of hiddenStages) {
    expect(stage).toHaveAttribute("aria-hidden", "true");
    expect(stage).toHaveAttribute("inert");
    const style = getComputedStyle(stage);
    expect(style.display).not.toBe("none");
    expect(style.visibility).toBe("hidden");
    expect(style.pointerEvents).toBe("none");
    expect(style.position).toBe("absolute");
    expect(style.zIndex).toBe("-1");
  }
});

it.each(["host", "repository"])("waits for the selected workspace's Git status after a %s switch before opening Review Diff", async change => {
  let nextStatus!: (status: RemoteGitStatus) => void;
  const status = (directory: string): RemoteGitStatus => ({ directory, repositoryPath: directory, detached: false, commits: [],
    changes: [{ path: "changed.ts", indexStatus: " ", worktreeStatus: "M" }] });
  const invoke = vi.fn(async (channel: string, req: { hostId: string; directory?: string }) => {
    if (channel === ipcChannels.remoteGitInspect) {
      if (req.hostId === "a" && req.directory === "/old") return status("/old");
      return new Promise<RemoteGitStatus>(resolve => { nextStatus = resolve; });
    }
    // Leave the diff loading: no native Monaco editor is needed to test the host/repo routing.
    if (channel === ch.gitFilePair) return new Promise(() => {});
  });
  vi.stubGlobal("moshi", { invoke, onSurfaceWorkbench: () => () => {} });
  const props = { hostId: "a", workspacePath: "/old", language: "en" as const, colorScheme: "dark" as const,
    onReadRemoteDirectory: async (path: string) => ({ path, entries: [] }) };
  const view = render(<MonacoCodeSurface {...props} />);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(ipcChannels.remoteGitInspect, expect.objectContaining({ directory: "/old" })));
  await act(async () => {});
  const next = change === "host" ? { hostId: "b", workspacePath: "/other" } : { hostId: "a", workspacePath: "/other" };
  view.rerender(<MonacoCodeSurface {...props} {...next} openTarget={{ nonce: 1, path: "", openSidebarView: "git" }} />);
  expect(invoke.mock.calls.filter(([channel]) => channel === ch.gitFilePair)).toEqual([]);
  await act(async () => { nextStatus(status("/other")); });
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(ch.gitFilePair, expect.objectContaining({ hostId: next.hostId, repositoryPath: "/other", relativePath: "changed.ts" })));
});

it("passes the terminal ACK promise through the mounted editor's inline Agent action", async () => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) });
  saveCodeEditorSettings({ ...defaultCodeEditorSettings, inlineAiTransport: "agent" });
  const invoke = vi.fn(async (channel: string) => {
    if (channel === ipcChannels.remoteFileRead) return { kind: "text", content: "run();", path: "/repo/a.ts" };
  });
  vi.stubGlobal("moshi", { invoke, onSurfaceWorkbench: () => () => {} });
  let failPaste!: (reason: Error) => void;
  const onSendToSession = vi.fn(() => new Promise<void>((_resolve, reject) => { failPaste = reject; }));
  render(<MonacoCodeSurface hostId="a" workspacePath="/repo" language="en" colorScheme="dark"
    openTarget={{ nonce: 1, path: "/repo/a.ts" }} onSendToSession={onSendToSession}
    onReadRemoteDirectory={async path => ({ path, entries: [] })} />);
  await waitFor(() => expect(fake.actions.has("moshi.chat")).toBe(true));
  act(() => fake.actions.get("moshi.chat")!.run());
  const input = await screen.findByPlaceholderText("Chat");
  fireEvent.change(input, { target: { value: "Review this" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(onSendToSession).toHaveBeenCalledOnce();
  await act(async () => {});
  expect(screen.getByRole("dialog", { name: "Inline AI" })).toBeVisible();
  await act(async () => { failPaste(new Error("Paste was rejected")); });
  expect(screen.getByRole("alert")).toHaveTextContent("Paste was rejected");
  expect(screen.getByPlaceholderText("Chat")).toHaveValue("Review this");
});

it("keeps the host's supplied Git repository available before a workspace folder is selected", async () => {
  const invoke = vi.fn(async (channel: string) => channel === ch.gitFilePair ? new Promise(() => {}) : undefined);
  vi.stubGlobal("moshi", { invoke, onSurfaceWorkbench: () => () => {} });
  render(<MonacoCodeSurface hostId="a" language="en" colorScheme="dark"
    gitState={{ loading: false, status: { directory: "/repo", repositoryPath: "/repo", detached: false, commits: [],
      changes: [{ path: "a.ts", indexStatus: " ", worktreeStatus: "M" }] } }}
    openTarget={{ nonce: 1, path: "", openSidebarView: "git" }} onReadRemoteDirectory={async path => ({ path, entries: [] })} />);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(ch.gitFilePair, expect.objectContaining({ hostId: "a", repositoryPath: "/repo", relativePath: "a.ts" })));
});

it.each(["source", "missing", "other repository"])("shows the GitLab log after the manual target changes and fills only a verified popup origin (%s)", async (scenario) => {
  let finish!: (text: string) => void;
  const invoke = vi.fn(async (channel: string) => {
    if (channel === ipcChannels.remoteGitInspect) return { directory: "/repo/src", repositoryPath: "/repo", changes: [], commits: [], detached: false };
    if (channel === gitActionChannels.pullRequest) return { kind: "gitlab", projectUrl: "https://gitlab.example/team/app", branch: "topic",
      pipeline: { id: 7, projectId: 2, status: "failed", failedJobs: [{ id: 8, name: "unit", stage: "test" }] } };
    if (channel === gitActionChannels.gitlabJobLog) return new Promise<string>((resolve) => { finish = resolve; });
  });
  vi.stubGlobal("moshi", { invoke, onSurfaceWorkbench: () => () => {} });
  const fill = vi.fn(async () => {}), manual = vi.fn(async () => {});
  const source = { hostId: "a", sessionId: "session-A", sessionName: "Alpha", directory: scenario === "other repository" ? "/another" : "/repo/src" };
  const props = { hostId: "a", workspacePath: "/repo/src", language: "en" as const, colorScheme: "dark" as const,
    gitLabPopout: { source: scenario === "missing" ? undefined : source, fill }, onSendToSession: manual,
    gitState: { loading: false, status: { directory: "/repo/src", repositoryPath: "/repo", changes: [], commits: [], detached: false } },
    openTarget: { nonce: 1, path: "", openSidebarView: "git" as const }, onReadRemoteDirectory: async (path: string) => ({ path, entries: [] }) };
  const view = render(<MonacoCodeSurface {...props} targetSessionName="Alpha" />);
  fireEvent.click(await screen.findByRole("button", { name: /PR/ }));
  fireEvent.click(await screen.findByRole("button", { name: /test \/ unit/ }));
  view.rerender(<MonacoCodeSurface {...props} targetSessionName="Beta" />);
  await act(async () => finish("A job output"));
  expect(await screen.findByText("A job output")).toBeVisible();
  if (scenario === "source") {
    fireEvent.click(screen.getByRole("button", { name: "Add log to Alpha" }));
    expect(fill).toHaveBeenCalledWith(expect.stringContaining("A job output"),
      { hostId: "a", sessionId: "session-A", sourceDirectory: "/repo/src", repositoryPath: "/repo" });
  } else {
    expect(screen.getByRole("button", { name: /Add log to/ })).toBeDisabled();
    expect(screen.getByText(/no verified source session/i)).toBeVisible();
    expect(fill).not.toHaveBeenCalled();
  }
  expect(manual).not.toHaveBeenCalled();
});

it("marks sent comments in their original store without replacing the new host's queue after a late ACK", async () => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) });
  for (const host of ["a", "b"]) addReviewComment(host, "/repo", { relativePath: "a.ts", side: "modified", startLine: 1, endLine: 1,
    codeSnippet: "run();", body: `Review host ${host}` });
  vi.stubGlobal("moshi", { invoke: vi.fn(async (channel: string) => channel === ipcChannels.remoteGitInspect
    ? { directory: "/repo", repositoryPath: "/repo", detached: false, commits: [], changes: [] } : undefined), onSurfaceWorkbench: () => () => {} });
  let acknowledge!: () => void;
  const onSendToSession = vi.fn(() => new Promise<void>(resolve => { acknowledge = resolve; }));
  const props = { workspacePath: "/repo", language: "en" as const, colorScheme: "dark" as const, onSendToSession,
    openTarget: { nonce: 1, path: "", openSidebarView: "git" as const }, onReadRemoteDirectory: async (path: string) => ({ path, entries: [] }) };
  const view = render(<MonacoCodeSurface {...props} hostId="a" />);
  expect(await screen.findByText("Review host a")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: /Pack 1 comments/ }));
  expect(acknowledge).toBeTypeOf("function");
  view.rerender(<MonacoCodeSurface {...props} hostId="b" />);
  expect(await screen.findByText("Review host b")).toBeVisible();
  await act(async () => { acknowledge(); });
  expect(screen.getByText("Review host b")).toBeVisible();
  expect(screen.queryByText("Review host a")).toBeNull();
  expect(loadReviewComments("a", "/repo")[0].status).toBe("filled");
  expect(loadReviewComments("b", "/repo")[0].status).toBe("pending");
});

it("honors default Edit mode, rejects changed code, and relocates a uniquely shifted selection before applying", async () => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) });
  saveCodeEditorSettings({ ...defaultCodeEditorSettings, inlineAiDefaultMode: "edit" });
  const listeners = new Set<(event: SurfaceWorkbenchEvent) => void>();
  const invoke = vi.fn(async (channel: string, _payload?: unknown) => {
    if (channel === ipcChannels.remoteFileRead) return { kind: "text", content: "before();\nkeep", path: "/repo/a.ts" };
  });
  vi.stubGlobal("moshi", { invoke, onSurfaceWorkbench: (listener: (event: SurfaceWorkbenchEvent) => void) => {
    listeners.add(listener); return () => { listeners.delete(listener); };
  } });
  render(<MonacoCodeSurface hostId="a" workspacePath="/repo" language="en" colorScheme="dark"
    openTarget={{ nonce: 1, path: "/repo/a.ts" }} onReadRemoteDirectory={async path => ({ path, entries: [] })} />);
  await waitFor(() => expect(fake.actions.has("moshi.chat")).toBe(true));
  act(() => fake.actions.get("moshi.chat")!.run());
  const input = screen.getByPlaceholderText("Chat");
  fireEvent.change(input, { target: { value: "Rewrite this" } });
  fireEvent.keyDown(input, { key: "Enter" });
  const request = invoke.mock.calls.find(([channel]) => channel === ch.aiInlineRun)![1] as { requestId: string; mode: string };
  expect(request.mode).toBe("edit");
  const model = [...fake.models.values()][0] as { setValue(value: string): void };
  model.setValue("changed();\nkeep");
  act(() => listeners.forEach(listener => listener({ type: "ai-done", requestId: request.requestId, fullText: "rewritten();", editedCode: "rewritten();" })));
  fireEvent.click(screen.getByRole("button", { name: "✓ Accept" }));
  expect(fake.edits).not.toHaveBeenCalled();
  expect(screen.getByRole("dialog", { name: "Inline AI" })).toBeVisible();
  model.setValue("new header\nbefore();\nkeep");
  fireEvent.click(screen.getByRole("button", { name: "✓ Accept" }));
  expect(fake.edits).toHaveBeenCalledWith("moshi-inline-ai", [expect.objectContaining({
    range: expect.objectContaining({ startLineNumber: 2, endLineNumber: 2 }), text: "rewritten();",
  })]);
});

it("keeps graph drawers, folder state, last file and scroll position through diff/review tabs and restores the selected commit from the session", async () => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) });
  const revision = "c".repeat(40);
  const commit = { hash: revision, shortHash: revision.slice(0, 8), subject: "Graph review workflow", parentHashes: [], refs: ["HEAD -> main"], authorName: "Test", authoredAt: "2026-11-28" };
  const files = [{ path: "src/a.ts", originalPath: "old.ts", status: "R", additions: 2, deletions: 1 }, { path: "docs/readme.md", status: "M" }];
  const status: RemoteGitStatus = { directory: "/graph-workflow", repositoryPath: "/graph-workflow", headHash: revision, detached: false, commits: [commit], changes: [] };
  const invoke = vi.fn(async (channel: string) => {
    if (channel === ipcChannels.remoteGitInspect) return status;
    if (channel === ipcChannels.remoteGitCommitRead) return { repositoryPath: status.repositoryPath, revision, content: "Commit info", files };
    if (channel === ch.gitFilePair) return new Promise(() => {});
    if (channel === ipcChannels.remoteGitDiffRead) return { content: "@@ -1 +1 @@\n-old\n+new\n", truncated: false };
  });
  vi.stubGlobal("moshi", { invoke, onSurfaceWorkbench: () => () => {} });
  const props = { hostId: "graph-host", workspacePath: "/graph-workflow", language: "en" as const, colorScheme: "dark" as const,
    onReadRemoteDirectory: async (path: string) => ({ path, entries: [] }) };
  const view = render(<MonacoCodeSurface {...props} />);
  fireEvent.click(view.container.querySelector<HTMLButtonElement>(".monaco-code__empty-keys button:last-child")!);
  fireEvent.click(await screen.findByRole("row", { name: /Graph review workflow/ }));
  await screen.findByRole("tree");
  fireEvent.click(screen.getByRole("button", { name: /docs/ }));
  expect(screen.queryByText("readme.md")).toBeNull();
  const scroll = view.container.querySelector<HTMLDivElement>(".code-git-graph__scroll")!;
  scroll.scrollTop = 180; scroll.scrollLeft = 45; fireEvent.scroll(scroll);
  const graphTree = view.container.querySelector<HTMLElement>(".code-git-graph .commit-files-tree")!;
  graphTree.scrollTop = 48; graphTree.scrollLeft = 13;
  fireEvent.click(screen.getByRole("button", { name: /a.ts/ }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(ch.gitFilePair, expect.objectContaining({ originalRelativePath: "old.ts", relativePath: "src/a.ts", revision })));
  expect(view.container.querySelector(".monaco-code__git-graph-stage--hidden .code-git-graph")).toBeTruthy();
  const closeActive = () => fireEvent.click(view.container.querySelector<HTMLButtonElement>('.monaco-code__tab[aria-selected="true"] .monaco-code__tab-close')!);
  // Retain defensive restoration of the main scroller as well as every nested offset.
  scroll.scrollTop = 0; scroll.scrollLeft = 0;
  closeActive();
  expect(screen.getByRole("tab", { name: /Git Graph/ })).toHaveAttribute("aria-selected", "true");
  expect(screen.getByRole("row", { name: /Graph review workflow/ })).toHaveAttribute("aria-expanded", "true");
  expect(screen.queryByText("readme.md")).toBeNull();
  expect(view.container.querySelector('[title="old.ts → src/a.ts"]')).toHaveClass("is-active");
  expect(scroll.scrollTop).toBe(180); expect(scroll.scrollLeft).toBe(45);
  expect(graphTree.scrollTop).toBe(48); expect(graphTree.scrollLeft).toBe(13);
  fireEvent.click(screen.getByRole("button", { name: "Review Commit" }));
  await screen.findByRole("region", { name: "src/a.ts" });
  const reviewTab = screen.getByRole("tab", { name: /Review cccccccc/ });
  expect(reviewTab).toHaveAttribute("aria-selected", "true");
  const card = screen.getByRole("region", { name: "src/a.ts" });
  await screen.findAllByRole("table", { name: "File diff" });
  const reviewSidebar = view.container.querySelector<HTMLElement>(".code-commit-review__sidebar")!;
  const reviewTree = reviewSidebar.querySelector<HTMLElement>(".commit-files-tree")!;
  const horizontalDiff = screen.getByRole("region", { name: "docs/readme.md" }).querySelector<HTMLElement>(".code-commit-review__file-body")!;
  reviewSidebar.scrollTop = 53; reviewTree.scrollTop = 34; reviewTree.scrollLeft = 17; horizontalDiff.scrollLeft = 91;
  fireEvent.click(card.querySelector<HTMLInputElement>('input[type="checkbox"]')!);
  fireEvent.click(screen.getByRole("tab", { name: /Git Graph/ }));
  fireEvent.click(screen.getByRole("button", { name: "Review Commit" }));
  expect(screen.getAllByRole("tab", { name: /Review cccccccc/ })).toHaveLength(1);
  expect(card.querySelector('input[type="checkbox"]')).toBeChecked();
  expect(reviewSidebar.scrollTop).toBe(53);
  expect(reviewTree.scrollTop).toBe(34); expect(reviewTree.scrollLeft).toBe(17);
  expect(horizontalDiff.scrollLeft).toBe(91);
  fireEvent.click(card.querySelector<HTMLButtonElement>("header button:last-child")!);
  await waitFor(() => expect(view.container.querySelector('.monaco-code__tab[aria-selected="true"]')).toHaveTextContent("a.ts"));
  closeActive();
  expect(screen.getByRole("tab", { name: /Review cccccccc/ })).toHaveAttribute("aria-selected", "true");
  closeActive();
  expect(screen.getByRole("row", { name: /Graph review workflow/ })).toHaveAttribute("aria-expanded", "true");
  expect([...values.values()].some(value => value.includes(`"selectedHash":"${revision}"`))).toBe(true);
  view.unmount();
  render(<MonacoCodeSurface {...props} />);
  expect(await screen.findByRole("row", { name: /Graph review workflow/ })).toHaveAttribute("aria-expanded", "true");
});

it("opens CSV files in the rich table viewer by default with Save and View Raw Source toggle", async () => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) });
  const invoke = vi.fn(async (channel: string, payload?: unknown) => {
    if (channel === ipcChannels.remoteGitInspect) return { directory: "/csv-repo", repositoryPath: "/csv-repo", detached: false, commits: [], changes: [] };
    if (channel === ipcChannels.remoteFileRead) return { path: "/csv-repo/data.csv", kind: "text", content: "name,val\nfoo,1\n" };
    if (channel === ch.fileWrite) return { ok: true, payload };
    return undefined;
  });
  vi.stubGlobal("moshi", { invoke, onSurfaceWorkbench: () => () => {} });

  render(
    <MonacoCodeSurface
      hostId="host"
      workspacePath="/csv-repo"
      language="en"
      colorScheme="dark"
      openTarget={{ nonce: 1, path: "/csv-repo/data.csv", mode: "source" }}
      onReadRemoteDirectory={async path => ({ path, entries: [] })}
    />,
  );

  expect(await screen.findByTestId("csv-table-viewer")).toBeInTheDocument();
  expect(screen.getByText("foo")).toBeInTheDocument();

  // Edit cell and save through ch.fileWrite
  fireEvent.click(screen.getByText("foo"));
  const cellInput = screen.getByLabelText("Edit cell");
  fireEvent.change(cellInput, { target: { value: "bar" } });
  fireEvent.keyDown(cellInput, { key: "Enter" });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith(ch.fileWrite, {
      hostId: "host",
      path: "/csv-repo/data.csv",
      content: "name,val\nbar,1\n",
    }),
  );

  // Toggle to raw Monaco source and back to Rich View
  fireEvent.click(screen.getAllByRole("button", { name: "View Raw Source" })[0]);
  await waitFor(() => expect(screen.queryByTestId("csv-table-viewer")).not.toBeInTheDocument());
  fireEvent.click(screen.getByRole("button", { name: "Rich View" }));
  expect(await screen.findByTestId("csv-table-viewer")).toBeInTheDocument();
});

function transferFixture(autoSave: boolean) {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  saveCodeEditorSettings({ ...defaultCodeEditorSettings, autoSave });
  const write = vi.fn().mockResolvedValue({});
  const invoke = vi.fn(async (channel: string, request: { path: string }) => {
    if (channel === ipcChannels.remoteFileRead) return { path: request.path, content: "on disk", kind: "text" };
    if (channel === ch.fileWrite) return write(request);
  });
  vi.stubGlobal("moshi", { invoke, onSurfaceWorkbench: () => () => {} });
  const ready = vi.fn();
  let prepare!: () => Promise<CodeSurfaceTransfer>;
  const mount = (transfer?: CodeSurfaceTransfer) => render(
    <StrictMode><MonacoCodeSurface hostId="host" workspacePath="/repo" language="en" colorScheme="dark"
      openTarget={{ nonce: 1, path: "/repo/a.ts" }} onReadRemoteDirectory={async path => ({ path, entries: [] })}
      onRegisterFlushDirty={fn => { prepare = fn; }} transfer={transfer} onTransferResult={ready} /></StrictMode>,
  );
  const edit = () => {
    const [model] = fake.models.values() as IterableIterator<{ setValue(value: string): void }>;
    model.setValue("unsaved\ntext");
  };
  return { mount, edit, write, ready, prepare: () => prepare(), storage, invoke };
}

it("rejects a handoff promptly when a previously loaded file cannot be reopened", async () => {
  const { mount, ready, invoke } = transferFixture(false);
  invoke.mockImplementation(async channel => {
    if (channel === ipcChannels.remoteFileRead) throw new Error("offline");
  });
  const id = "host::/repo/a.ts";
  mount({ id: "failed", time: Date.now(), tabs: [{ id, kind: "file", path: "/repo/a.ts", hostId: "host", loaded: true }],
    activeTabId: id, drafts: [] });
  await waitFor(() => expect(ready).toHaveBeenCalledExactlyOnceWith({ id: "failed", restored: false }));
});

it("moves dirty buffers and both split views through ten round trips without writing until manual save", async () => {
  const { mount, edit, write, ready, prepare, storage } = transferFixture(false);
  let source = mount();
  await waitFor(() => expect(fake.views).toHaveLength(1));
  edit();
  fireEvent.click(screen.getByRole("button", { name: "Split Editor" }));
  const primary = { lineNumber: 1, column: 4, scrollTop: 42, scrollLeft: 10 };
  const secondary = { lineNumber: 2, column: 3, scrollTop: 87, scrollLeft: 20 };
  Object.assign(fake.views[0], primary);
  Object.assign(fake.views[1], secondary);
  for (let i = 0; i < 20; ++i) {
    const transfer = await prepare();
    expect(transfer.drafts).toEqual([expect.objectContaining({
      hostId: "host", path: "/repo/a.ts", content: "unsaved\ntext", savedContent: "on disk", conflicted: false,
    })]);
    expect(transfer.tabs[0].viewState).toEqual(primary);
    expect(transfer.split?.views).toEqual([[transfer.activeTabId, secondary]]);
    expect(write).not.toHaveBeenCalled();
    source.unmount();
    fake.views.length = 0;
    source = mount(transfer);
    expect(ready).toHaveBeenLastCalledWith({ id: transfer.id, restored: true });
    expect(fake.views).toEqual([primary, secondary]);
    expect(screen.getByTitle("Unsaved")).toBeInTheDocument();
  }
  expect(ready).toHaveBeenCalledTimes(20);
  expect([...storage.values()].some(value => value.includes("unsaved"))).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "More Actions" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Save File/ }));
  await waitFor(() => expect(write).toHaveBeenCalledExactlyOnceWith({ hostId: "host", path: "/repo/a.ts", content: "unsaved\ntext" }));
});

it("keeps an auto-save failure in the source, and hands off a clean tab after a successful retry", async () => {
  const { mount, edit, write, prepare } = transferFixture(true);
  mount();
  await waitFor(() => expect(fake.views).toHaveLength(1));
  edit();
  write.mockRejectedValueOnce(new Error("read only"));
  await act(async () => { await expect(prepare()).rejects.toThrow("read only"); });
  expect(screen.getByText(/Save failed: read only/)).toBeInTheDocument();
  await act(async () => { expect((await prepare()).drafts).toEqual([]); });
  expect(write).toHaveBeenCalledTimes(2);
});

it("acknowledges every unsaved buffer beyond both the hidden model and persisted tab limits", async () => {
  const { mount, prepare, ready, write } = transferFixture(false);
  const drafts = Array.from({ length: 20 }, (_, index) => ({
    hostId: "host", path: `/repo/${index}.ts`, savedContent: "disk", content: `v${index}`, deleted: false, conflicted: false,
  }));
  const tabs = drafts.map(({ hostId, path }) => ({ id: `${hostId}::${path}`, hostId, kind: "file" as const, path }));
  mount({ id: "many", time: Date.now(), drafts, tabs, activeTabId: tabs[19].id });
  expect(ready).toHaveBeenCalledExactlyOnceWith({ id: "many", restored: true });
  expect((await prepare()).drafts).toEqual(drafts);
  expect(screen.getAllByTitle("Unsaved")).toHaveLength(20);
  expect(write).not.toHaveBeenCalled();
});

it("recovers from a directory error and keeps footer controls outside the resizable editor", async () => {
  vi.stubGlobal("moshi", { invoke: vi.fn().mockResolvedValue(undefined), onSurfaceWorkbench: () => () => {} });
  const read = vi.fn().mockRejectedValueOnce(new Error("Error invoking remote method 'remote-directory:list': EACCES"))
    .mockResolvedValue({ path: "/restricted", entries: [{ path: "/restricted/a.ts", name: "a.ts", kind: "file", size: 1 }] });
  const view = render(<MonacoCodeSurface hostId="local" workspacePath="/restricted" language="en" colorScheme="dark"
    onReadRemoteDirectory={read} />);
  const retry = await screen.findByRole("button", { name: "Retry" });
  expect(screen.getByRole("alert")).toHaveTextContent("Access denied");
  expect(screen.queryByText(/remote-directory:list/)).toBeNull();
  fireEvent.click(retry);
  expect(await screen.findByText("a.ts")).toBeVisible();
  expect(read).toHaveBeenLastCalledWith("/restricted", expect.any(AbortSignal));
  const footer = view.container.querySelector(".monaco-code > .monaco-code__footer")!;
  expect(footer.querySelectorAll(".monaco-code__index-status")).toHaveLength(2);
  expect(footer.querySelectorAll("button")[1].title).toContain(footer.querySelectorAll("button")[1].textContent);
});

it("retries the failed subtree without hiding its siblings", async () => {
  vi.stubGlobal("moshi", { invoke: vi.fn().mockResolvedValue(undefined), onSurfaceWorkbench: () => () => {} });
  const read = vi.fn().mockResolvedValueOnce({ path: "/repo", entries: [
    { path: "/repo/src", name: "src", kind: "directory", size: 0 },
    { path: "/repo/root.ts", name: "root.ts", kind: "file", size: 1 },
  ] }).mockRejectedValueOnce(new Error("RemoteCommandError: SSH"))
    .mockResolvedValue({ path: "/repo/src", entries: [{ path: "/repo/src/test.ts", name: "test.ts", kind: "file", size: 1 }] });
  render(<MonacoCodeSurface hostId="remote" workspacePath="/repo" language="zh-CN" colorScheme="dark"
    onReadRemoteDirectory={read} />);
  fireEvent.click(await screen.findByTitle("/repo/src"));
  const retry = await screen.findByRole("button", { name: "重试" });
  expect(screen.getByTitle("/repo/root.ts")).toBeVisible();
  expect(screen.getByRole("alert")).toHaveTextContent("检查主机连接");
  fireEvent.click(retry);
  expect(await screen.findByTitle("/repo/src/test.ts")).toBeVisible();
  expect(read).toHaveBeenLastCalledWith("/repo/src", expect.any(AbortSignal));
});

it("keeps independent retry rows and correct keyboard offsets in a windowed tree", async () => {
  const root = "/tree-retry";
  const folders = ["a", "b"].map(name => ({
    path: root + "/" + name, name, kind: "directory" as const, symbolicLink: false, size: 0,
  }));
  const files = Array.from({ length: 200 }, (_, i) => {
    const name = String(i).padStart(3, "0") + ".ts";
    return { path: root + "/" + name, name, kind: "file" as const, symbolicLink: false, size: 0 };
  });
  vi.stubGlobal("moshi", { invoke: vi.fn(async () => undefined), onSurfaceWorkbench: () => () => {} });
  const read = vi.fn().mockResolvedValueOnce({ path: root, entries: [...folders, ...files] })
    .mockRejectedValueOnce(new Error("EACCES"))
    .mockRejectedValueOnce(new Error("ETIMEDOUT"))
    .mockResolvedValueOnce({ path: folders[0].path, entries: [{ ...files[0], path: root + "/a/ok.ts", name: "ok.ts" }] });
  const view = render(<MonacoCodeSurface hostId="retry" workspacePath={root} language="en" colorScheme="dark"
    onReadRemoteDirectory={read} />);
  fireEvent.click(await screen.findByTitle(folders[0].path));
  fireEvent.click(screen.getByTitle(folders[1].path));
  await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(2));
  fireEvent.click(screen.getAllByRole("button", { name: "Retry" })[0]);
  const recovered = await screen.findByTitle(root + "/a/ok.ts");
  expect(screen.getByRole("alert")).toHaveTextContent("Check the host connection");
  const tree = view.container.querySelector<HTMLElement>(".monaco-code__tree")!;
  const alertHeight = parseInt(screen.getByRole("alert").style.height, 10);
  fireEvent.keyDown(recovered, { key: "End" });
  const last = await screen.findByTitle(files.at(-1)!.path);
  expect(last).toHaveFocus();
  expect(tree.scrollTop).toBe((files.length + 3) * 23 + alertHeight + 3 - 640);
  fireEvent.keyDown(last, { key: "Home" });
  expect(screen.getByRole("button", { name: "Retry" })).toHaveAttribute("title", folders[1].path);
  expect(tree.querySelectorAll("[data-entry]").length).toBeLessThan(64);
});

it("keeps workspace changes, collapse and same-path host switches from publishing stale listings", async () => {
  const root = "/tree-queue";
  const folder = root + "/src";
  const directory = { path: folder, name: "src", kind: "directory" as const, symbolicLink: false, size: 0 };
  const pending: Array<{ signal: AbortSignal; resolve(name: string): void }> = [];
  const read = vi.fn(async (path: string, signal?: AbortSignal) => {
    if (path === root) return { path, entries: [directory] };
    return new Promise<RemoteDirectoryListing>(resolve => {
      pending.push({
        signal: signal!,
        resolve: name => resolve({ path, entries: [{ ...directory, path: folder + "/" + name, name, kind: "file" }] }),
      });
    });
  });
  const listeners = new Set<(event: SurfaceWorkbenchEvent) => void>();
  vi.stubGlobal("moshi", {
    invoke: vi.fn(async () => undefined),
    onSurfaceWorkbench: (listener: (event: SurfaceWorkbenchEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  const show = (hostId: string) => (
    <MonacoCodeSurface hostId={hostId} workspacePath={root} language="en" colorScheme="dark" onReadRemoteDirectory={read} />
  );
  const view = render(show("first"));
  fireEvent.click(await screen.findByText("src"));
  expect(pending).toHaveLength(1);
  act(() => {
    for (let i = 0; i < 8; i++) {
      for (const listener of listeners) listener({
        type: "workspace-fs-changed", hostId: "first", rootPath: root, gitChanged: true, changedPaths: [],
      });
    }
  });
  expect(pending).toHaveLength(1);
  await act(async () => pending[0].resolve("obsolete"));
  await waitFor(() => expect(pending).toHaveLength(2));
  expect(screen.queryByText("obsolete")).toBeNull();
  fireEvent.click(screen.getByText("src"));
  expect(pending[1].signal.aborted).toBe(true);
  fireEvent.click(screen.getByText("src"));
  expect(pending).toHaveLength(3);
  view.rerender(show("second"));
  expect(pending[2].signal.aborted).toBe(true);
  fireEvent.click(await screen.findByText("src"));
  await act(async () => {
    pending[3].resolve("current");
    pending[2].resolve("wrong host");
    pending[1].resolve("collapsed");
  });
  expect(await screen.findByText("current")).toBeInTheDocument();
  expect(screen.queryByText("wrong host")).toBeNull();
  expect(screen.queryByText("collapsed")).toBeNull();
});

it("windows a 2,000-entry tree and focuses rows outside the mounted region", async () => {
  const root = "/tree-window";
  const entries = Array.from({ length: 2_000 }, (_, i) => {
    const name = `file-${String(i).padStart(4, "0")}.ts`;
    return { path: root + "/" + name, name, kind: "file" as const, symbolicLink: false, size: 0 };
  });
  vi.stubGlobal("moshi", { invoke: vi.fn(async () => undefined), onSurfaceWorkbench: () => () => {} });
  const view = render(<MonacoCodeSurface hostId="window" workspacePath={root} language="en" colorScheme="dark"
    onReadRemoteDirectory={async path => ({ path, entries })} />);
  const first = (await screen.findByText("file-0000.ts")).closest("button")!;
  const tree = view.container.querySelector<HTMLElement>(".monaco-code__tree")!;
  expect(tree.querySelectorAll("[data-entry]").length).toBeLessThan(64);
  expect(screen.queryByText("file-1999.ts")).toBeNull();
  first.focus();
  fireEvent.keyDown(first, { key: "End" });
  const last = (await screen.findByText("file-1999.ts")).closest("button")!;
  expect(last).toHaveFocus();
  expect(tree.scrollTop).toBeGreaterThan(40_000);
  fireEvent.keyDown(last, { key: "Home" });
  expect(screen.getByText("file-0000.ts").closest("button")).toHaveFocus();
  fireEvent.scroll(tree, { target: { scrollTop: 23_000 } });
  expect(screen.getByText("file-1000.ts")).toBeInTheDocument();
  expect(tree.querySelectorAll("[data-entry]").length).toBeLessThan(64);
});
