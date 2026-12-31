import { EventEmitter } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindow } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FLOATING_LOCAL_HOST_ID } from "../../shared/floating-workspace";
import {
  surfaceWorkbenchChannels as ch,
  surfaceWorkbenchEventChannel,
  type SurfaceWorkbenchEvent,
} from "../../shared/surface-workbench";
import type { RemoteCommandRunner } from "../providers/ccmux/ssh-runner";
import { RemoteFileService } from "../workbench/RemoteFileService";
import { makeScratch, testHost as remoteHost } from "../workbench/git-actions/git-actions-test-support";
import { EmbeddedCodeServerManager } from "./EmbeddedCodeServerManager";
import { InlineAiService } from "./InlineAiService";
import { HTML_PREVIEW_ASSET_LIMIT, LocalHtmlPreviewServer } from "./LocalHtmlPreviewServer";
import { markdownPopoutChannels as pop, type MarkdownPopoutOpen } from "../../shared/markdown-popout";
import { MarkdownPopoutWindowManager, type MarkdownWindowRecord } from "./MarkdownPopoutWindowManager";
import { MarkdownDocumentService } from "./MarkdownDocumentService";
import { SurfaceWebHost } from "./SurfaceWebHost";
import { WorkspaceSymbolIndexService } from "./WorkspaceSymbolIndexService";
import { installSurfaceWorkbench } from "./install-surface-workbench";

type Handler = (event: Electron.IpcMainInvokeEvent, payload: unknown) => Promise<unknown>;
const ipc = vi.hoisted(() => {
  const handlers = new Map<string, Handler>();
  return {
    handlers,
    handle: vi.fn((channel: string, handler: Handler) => { handlers.set(channel, handler); }),
    removeHandler: vi.fn((channel: string) => { handlers.delete(channel); }),
  };
});
const external = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({ ipcMain: ipc, shell: { openExternal: external } }));

const localHost = { ...remoteHost, id: "local-dev", address: "127.0.0.1" };
const installations: ReturnType<typeof installSurfaceWorkbench>[] = [];
const workspace = { hostId: localHost.id, rootPath: "/repo" };

function fakeWindow() {
  return {
    isDestroyed: vi.fn(() => false),
    isMinimized: vi.fn(() => true),
    restore: vi.fn(),
    focus: vi.fn(),
    webContents: { isDestroyed: vi.fn(() => false), send: vi.fn<(channel: string, event: SurfaceWorkbenchEvent) => void>() },
  };
}

function reply(stdout = "", exitCode = 0) {
  return { stdout, stderr: "", exitCode };
}

function setup(overrides: Partial<Parameters<typeof installSurfaceWorkbench>[0]> = {}) {
  const main = fakeWindow();
  const window = vi.fn<() => typeof main | null>(() => main);
  const findHost = vi.fn(async (id: string) => [remoteHost, localHost].find((host) => host.id === id));
  const run = vi.fn<RemoteCommandRunner["run"]>().mockResolvedValue(reply());
  const workbench = installSurfaceWorkbench({
    dataDirectory: tmpdir(),
    localUser: remoteHost.username,
    rendererEntryUrl: () => "file:///renderer.html",
    findHost,
    runner: { run },
    spawner: { spawnStream: vi.fn() },
    secrets: { get: vi.fn(), set: vi.fn(), clear: vi.fn() },
    window: () => window() as unknown as BrowserWindow | null,
    trustedSender: () => true,
    ...overrides,
  });
  installations.push(workbench);
  const invoke = (channel: string, payload?: unknown) => ipc.handlers.get(channel)!({} as Electron.IpcMainInvokeEvent, payload);
  return { main, window, findHost, run, workbench, invoke };
}

describe("Markdown workbench IPC", () => {
  const sender = (id: number) => Object.assign(new EventEmitter(), { id, isDestroyed: () => false, send: vi.fn() });
  const invokeAs = (owner: ReturnType<typeof sender>, channel: string, payload: unknown) =>
    ipc.handlers.get(channel)!({ sender: owner } as unknown as Electron.IpcMainInvokeEvent, payload);

  it.each([localHost.id, FLOATING_LOCAL_HOST_ID])("reads, atomically writes and loads local assets for %s", async hostId => {
    const scratch = makeScratch("elo-md-ipc-");
    try {
      const onFileWritten = vi.fn();
      const { invoke, run, findHost } = setup({ onFileWritten });
      const filePath = join(scratch.root, "doc.md");
      const request = { hostId, filePath };
      const content = "# Hello";
      const result = await invoke(ch.markdownDocumentSave, { ...request, content }) as { diskVersion: string };
      expect(result).toMatchObject({ ok: true, path: filePath });
      expect(onFileWritten).toHaveBeenCalledExactlyOnceWith({ hostId, path: filePath, content });
      await expect(invoke(ch.markdownDocumentRead, request)).resolves.toMatchObject({ kind: "text", content, diskVersion: result.diskVersion });
      await expect(invoke(ch.markdownDocumentSave, { ...request, content: "", expectedDiskVersion: "old" }))
        .resolves.toMatchObject({ conflict: true, diskContent: content });
      expect(onFileWritten).toHaveBeenCalledOnce();
      fs.writeFileSync(join(scratch.root, "a.svg"), "<svg/>");
      await expect(invoke(ch.markdownAssetRead, { hostId, documentPath: filePath, src: "a.svg" }))
        .resolves.toMatchObject({ mime: "image/svg+xml", sizeBytes: 6 });
      expect(run).not.toHaveBeenCalled();
      if (hostId === FLOATING_LOCAL_HOST_ID) expect(findHost).not.toHaveBeenCalled();
      else expect(findHost).toHaveBeenCalledWith(localHost.id);
    } finally { scratch.cleanup(); }
  });

  it("rejects other trusted surface windows and unknown hosts before doing any file work", async () => {
    let main = false;
    const { invoke, run, findHost } = setup({ trustedMainWindowSender: () => main });
    const req = { hostId: "missing", filePath: "/a.md", documentPath: "/a.md", src: "x.png", subscriberId: "x" };
    for (const channel of [ch.markdownDocumentRead, ch.markdownDocumentSave, ch.markdownAssetRead, ch.markdownWatchStart, ch.markdownWatchStop]) {
      await expect(invoke(channel, req)).rejects.toThrow("Untrusted Markdown sender");
    }
    expect(findHost).not.toHaveBeenCalled();
    main = true;
    await expect(invoke(ch.markdownDocumentRead, req)).rejects.toThrow("Unknown host");
    await expect(invoke(ch.markdownDocumentSave, { ...req, hostId: localHost.id, filePath: "../bad.md" })).rejects.toThrow(/Invalid/);
    expect(run).not.toHaveBeenCalled();
  });

  it("limits window creation, navigation, appearance and restore receipts to the real main renderer", async () => {
    let main = false;
    const { invoke, findHost } = setup({ trustedMainWindowSender: () => main });
    const payload: MarkdownPopoutOpen = {
      hostId: localHost.id, filePath: "/repo/readme.md", workspaceRoot: "/repo", ownerTabId: "tab", ownerScopeKey: "session:a",
      language: "en", colorScheme: "dark", transfer: { dirty: false, draft: "a", diskVersion: "1", mode: "live",
        cursor: { head: 0, anchor: 0 }, topSourceLine: 1, scrollTop: 0, outlineVisible: false },
    };
    for (const channel of [ch.markdownPopoutOpen, ch.markdownPopoutFocus, ch.markdownPopoutRestored, ch.markdownPopoutAppearance]) {
      await expect(invoke(channel, payload)).rejects.toThrow(/Untrusted Markdown sender/u);
    }
    expect(findHost).not.toHaveBeenCalled();
    main = true;
    const open = vi.spyOn(MarkdownPopoutWindowManager.prototype, "open").mockResolvedValue({ open: true, windowId: "id", reused: false });
    const resolve = vi.spyOn(MarkdownDocumentService.prototype, "resolveCanonicalPath").mockResolvedValue("/tmp/a.md");
    await invoke(ch.markdownPopoutOpen, payload);
    expect(resolve).toHaveBeenCalledWith(localHost, true, payload.filePath, expect.any(AbortSignal));
    expect(open).toHaveBeenCalledWith(payload, localHost.displayName, "/tmp/a.md");
    await expect(invoke(ch.markdownPopoutOpen, { ...payload, workspaceRoot: "/repo/../" })).rejects.toThrow(/Invalid/u);
  });

  it("rejects spoofed grants and pins reads, writes, assets and external links to the isolated sender", async () => {
    const scratch = makeScratch("elo-md-bound-");
    try {
      const { invoke, workbench } = setup({ trustedSender: () => false });
      const owner = sender(42);
      const hostId = FLOATING_LOCAL_HOST_ID;
      const filePath = join(scratch.root, "note.md");
      fs.writeFileSync(filePath, "original");
      fs.writeFileSync(join(scratch.root, "image.svg"), "<svg/>");
      const grant = {
        owner: { filePath, hostId, workspaceRoot: scratch.root }, canonicalPath: fs.realpathSync(filePath),
        contents: owner, subscriberId: "bound-42", lifetime: new AbortController(),
      } as unknown as MarkdownWindowRecord;
      vi.spyOn(MarkdownPopoutWindowManager.prototype, "resolveTrustedWindow")
        .mockImplementation(event => event.sender.id === owner.id ? grant : undefined);
      const bound = (channel: string, request?: unknown) => invokeAs(owner, channel, request);
      const fake = { hostId: "other", filePath: "/other.md", subscriberId: "fake", workspaceRoot: "/" };
      for (const channel of Object.values(pop).filter(c => c !== pop.event)) {
        await expect(invokeAs(sender(43), channel, fake)).rejects.toThrow("Untrusted Markdown window");
        await expect(bound(channel, fake)).rejects.toThrow("Invalid Markdown window request");
      }
      await expect(invoke(ch.markdownDocumentRead, { filePath, hostId })).rejects.toThrow(/Untrusted IPC sender/u);
      const doc = await bound(pop.readDocument) as { content: string; diskVersion: string };
      expect(doc.content).toBe("original");
      await expect(bound(pop.saveDocument, { expectedDiskVersion: doc.diskVersion, content: "saved" })).resolves.toMatchObject({ ok: true });
      expect(fs.readFileSync(filePath, "utf8")).toBe("saved");
      await expect(bound(pop.readAsset, { src: "image.svg" })).resolves.toMatchObject({ mime: "image/svg+xml" });
      await expect(bound(pop.readAsset, { src: "../a.png" })).rejects.toThrow(/outside/u);
      for (const url of ["file:///tmp/doc.md", "javascript:alert(1)", "data:image/png,x", "https://dev:pass@a.example/"]) {
        await expect(bound(pop.openExternal, url)).rejects.toThrow();
      }
      expect(external).not.toHaveBeenCalled();
      for (const url of ["https://example.org/", "http://example.org/", "mailto:hello@example.org"]) {
        await bound(pop.openExternal, url);
        expect(external).toHaveBeenLastCalledWith(url);
      }
      const other = join(scratch.root, "other.md");
      fs.writeFileSync(other, "private");
      fs.unlinkSync(filePath);
      fs.symlinkSync(other, filePath);
      await expect(bound(pop.readDocument)).rejects.toThrow("Markdown path changed");
      await expect(bound(pop.saveDocument, { content: "spoofed", forceOverwrite: true })).rejects.toThrow("Markdown path changed");
      expect(fs.readFileSync(other, "utf8")).toBe("private");
      await workbench.dispose();
      expect(ipc.handlers.has(pop.readDocument)).toBe(false);
    } finally { scratch.cleanup(); }
  });

  it("isolates the popup watch channel and cleans it up on detach", async () => {
    vi.useFakeTimers();
    const dispose = vi.spyOn(MarkdownPopoutWindowManager.prototype, "dispose");
    const { workbench, run, main } = setup();
    const baseline = vi.getTimerCount();
    const contents = sender(44);
    const owner = { hostId: remoteHost.id, filePath: "/repo/doc.md" };
    vi.spyOn(MarkdownPopoutWindowManager.prototype, "resolveTrustedWindow")
      .mockReturnValue({ owner, contents, subscriberId: "fixed" } as unknown as MarkdownWindowRecord);
    run.mockResolvedValueOnce(reply('["v1"]'));
    await invokeAs(contents, pop.watchStart, undefined);
    run.mockResolvedValueOnce(reply('["v2"]'));
    await vi.advanceTimersByTimeAsync(4000);
    expect(contents.send).toHaveBeenCalledExactlyOnceWith(pop.event, {
      type: "markdown-doc-changed", ...owner, subscriberId: "fixed", diskVersion: "v2",
    });
    expect(main.webContents.send).not.toHaveBeenCalled();
    workbench.detach();
    expect(dispose).toHaveBeenCalledOnce();
    expect(contents.listenerCount("destroyed")).toBe(0);
    expect(vi.getTimerCount()).toBe(baseline);
  });

  it("routes notifications to the subscribing webContents and releases subscriptions on navigation or destruction", async () => {
    vi.useFakeTimers();
    const { run, main, workbench } = setup();
    const baseline = vi.getTimerCount(); // LSP has its own GC interval until dispose.
    const first = sender(1), second = sender(2);
    const a = { hostId: remoteHost.id, filePath: "/repo/a.md", subscriberId: "same" };
    const b = { ...a, filePath: "/repo/b.md" };
    run.mockResolvedValueOnce(reply('["v1","v1"]'));
    await Promise.all([invokeAs(first, ch.markdownWatchStart, a), invokeAs(second, ch.markdownWatchStart, b)]);
    expect(run.mock.calls[0][0]).toBe(remoteHost);
    expect(run.mock.calls[0][2]?.stdin).toBe(JSON.stringify([a.filePath, b.filePath]));
    run.mockResolvedValueOnce(reply('["v2","v1"]'));
    await vi.advanceTimersByTimeAsync(4000);
    expect(first.send).toHaveBeenCalledExactlyOnceWith(surfaceWorkbenchEventChannel, {
      type: "markdown-doc-changed", ...a, diskVersion: "v2",
    });
    expect(second.send).not.toHaveBeenCalled();
    expect(main.webContents.send).not.toHaveBeenCalled();
    first.emit("did-navigate");
    expect(first.listenerCount("destroyed")).toBe(0);
    run.mockResolvedValueOnce(reply('["v3"]'));
    await vi.advanceTimersByTimeAsync(4000);
    expect(second.send).toHaveBeenCalledExactlyOnceWith(surfaceWorkbenchEventChannel, {
      type: "markdown-doc-changed", ...b, diskVersion: "v3",
    });
    second.emit("destroyed");
    expect(vi.getTimerCount()).toBe(baseline);
    await workbench.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(ipc.handlers.has(ch.markdownWatchStart)).toBe(false);
  });

  it("continues notifying the same file's other subscribers when one renderer exits during send", async () => {
    vi.useFakeTimers();
    const { run, workbench } = setup();
    const first = sender(1), second = sender(2);
    first.send.mockImplementationOnce(() => { throw new Error("Object has been destroyed"); });
    const req = { hostId: remoteHost.id, filePath: "/repo/a.md", subscriberId: "doc" };
    run.mockResolvedValueOnce(reply('["old"]')).mockResolvedValueOnce(reply('["new"]'));
    await Promise.all([first, second].map(owner => invokeAs(owner, ch.markdownWatchStart, req)));
    await vi.advanceTimersByTimeAsync(4000);
    expect(first.listenerCount("destroyed")).toBe(0);
    expect(second.send).toHaveBeenCalledExactlyOnceWith(surfaceWorkbenchEventChannel, {
      ...req, type: "markdown-doc-changed", diskVersion: "new",
    });
    await workbench.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("merges Code window open files and keeps the other window and Markdown subscriptions alive on stop", async () => {
    vi.useFakeTimers();
    const { run, workbench } = setup();
    const first = sender(11), second = sender(12);
    const workspace = { hostId: remoteHost.id, rootPath: "/repo" };
    const md = { hostId: remoteHost.id, filePath: "/repo/doc.md", subscriberId: "doc" };
    run.mockImplementation(async (_host, argv) => {
      if (argv[0] === "python3") return reply('["v1"]');
      const files = argv.slice(5);
      return reply(["git-status", ...files.map(() => "v1")].join("\n"));
    });
    await invokeAs(first, ch.workspaceWatchStart, { ...workspace, openFiles: ["a", "shared"] });
    await invokeAs(second, ch.workspaceWatchStart, { ...workspace, openFiles: ["shared", "b"] });
    await invokeAs(first, ch.markdownWatchStart, md);
    const codePolls = () => run.mock.calls.filter(([, argv]) => argv[0] === "sh").map(([, argv]) => argv.slice(5));
    await vi.advanceTimersByTimeAsync(4000);
    expect(codePolls().at(-1)).toEqual(["/repo/a", "/repo/shared", "/repo/b"]);
    await invokeAs(first, ch.workspaceWatchStop, workspace);
    await vi.advanceTimersByTimeAsync(4000);
    expect(codePolls().at(-1)).toEqual(["/repo/shared", "/repo/b"]);
    second.emit("destroyed");
    run.mockClear();
    await vi.advanceTimersByTimeAsync(4000);
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0][2]?.stdin).toBe(JSON.stringify([md.filePath]));
    first.emit("render-process-gone");
    run.mockClear();
    await vi.advanceTimersByTimeAsync(4000);
    expect(run).not.toHaveBeenCalled();
    await workbench.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans up pending host lookups, live polls and renderer listeners on unsubscribe, detach and host invalidation", async () => {
    vi.useFakeTimers();
    const { workbench, run, findHost } = setup();
    const baseline = vi.getTimerCount();
    const owner = sender(1);
    const req = { hostId: remoteHost.id, filePath: "/repo/a.md", subscriberId: "view" };
    let finish!: (host: typeof remoteHost) => void;
    findHost.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const registration = invokeAs(owner, ch.markdownWatchStart, req);
    await invokeAs(owner, ch.markdownWatchStop, req);
    finish(remoteHost);
    await expect(registration).rejects.toThrow(/cancelled/);
    expect(run).not.toHaveBeenCalled();
    run.mockResolvedValue(reply('["initial"]'));
    for (const release of [() => workbench.invalidateHost(remoteHost.id), () => workbench.detach()]) {
      await invokeAs(owner, ch.markdownWatchStart, req);
      expect(vi.getTimerCount()).toBe(baseline + 1);
      release();
      expect(owner.listenerCount("destroyed")).toBe(0);
      expect(vi.getTimerCount()).toBe(baseline);
    }
    await invokeAs(owner, ch.markdownWatchStart, req);
    await workbench.dispose();
    expect(owner.listenerCount("destroyed")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("binds the SSH document to the registered host and cancels a read when detached", async () => {
    const { invoke, workbench, run } = setup();
    const req = { hostId: remoteHost.id, filePath: "/repo/file.md" };
    run.mockResolvedValueOnce(reply(JSON.stringify({
      canonicalPath: req.filePath, diskVersion: "v1", sizeBytes: 5, modifiedAt: 1, mode: 420, data: "aGVsbG8=",
    })));
    await expect(invoke(ch.markdownDocumentRead, req)).resolves.toMatchObject({ kind: "text", content: "hello" });
    expect(run.mock.calls[0][0]).toBe(remoteHost);
    const read = vi.spyOn(MarkdownDocumentService.prototype, "readDocument");
    run.mockImplementationOnce((_host, _args, opts) => new Promise((_resolve, reject) => {
      opts!.signal!.addEventListener("abort", () => reject(new Error("read aborted")), { once: true });
    }));
    const pending = invoke(ch.markdownDocumentRead, req);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    workbench.detach();
    await expect(pending).rejects.toThrow("read aborted");
  });
});

beforeEach(() => vi.clearAllMocks());
afterEach(async () => {
  for (const workbench of installations.splice(0)) await workbench.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("surface workbench IPC routing", () => {
  it("uses registered host identity and locality for embedded Code and tunnel routes", async () => {
    const ensure = vi.spyOn(EmbeddedCodeServerManager.prototype, "ensure").mockResolvedValue({
      hostId: remoteHost.id, engine: "code-server", baseUrl: "http://127.0.0.1:17300/",
      url: "http://127.0.0.1:17300/?folder=%2Frepo", isRemote: true, localPort: 17300, remotePort: 18800,
    });
    const stop = vi.spyOn(EmbeddedCodeServerManager.prototype, "stop");
    const { invoke } = setup();
    const request = { hostId: remoteHost.id, folderPath: "/repo", theme: "light" };
    await expect(invoke(ch.codeEnsure, request)).resolves.toMatchObject({ remotePort: 18800, localPort: 17300 });
    expect(ensure).toHaveBeenLastCalledWith({ ...request, host: remoteHost, isLocal: false });
    await invoke(ch.codeEnsure, { ...request, hostId: localHost.id });
    expect(ensure).toHaveBeenLastCalledWith({ ...request, hostId: localHost.id, host: localHost, isLocal: true });
    await invoke(ch.codeEnsure, { ...request, hostId: "unregistered" });
    expect(ensure).toHaveBeenLastCalledWith({ ...request, hostId: "unregistered", host: undefined, isLocal: true });
    await invoke(ch.codeStop, { hostId: remoteHost.id });
    expect(stop).toHaveBeenCalledExactlyOnceWith(remoteHost.id);

    const url = "http://localhost:3000/app";
    await expect(invoke(ch.tunnelResolve, { hostId: localHost.id, url })).resolves.toMatchObject({ targetUrl: url, tunneled: false, hostId: localHost.id });
    await expect(invoke(ch.tunnelResolve, { hostId: "unregistered", url })).resolves.toMatchObject({ targetUrl: url, tunneled: false, hostId: "local" });
    await expect(invoke(ch.tunnelResolve, { hostId: remoteHost.id, url: "file:///tmp/index.html" })).rejects.toThrow("Only http:// and https://");
  });

  it("binds file and Git commands to the resolved host and runs no command for an unknown host", async () => {
    const { invoke, run } = setup();
    const request = { hostId: remoteHost.id, repositoryPath: "/repo", relativePath: "src/a file.ts" };
    await expect(invoke(ch.gitStage, { ...request, hostId: "missing" })).rejects.toThrow("Unknown host");
    expect(run).not.toHaveBeenCalled();
    await invoke(ch.gitStage, request);
    await invoke(ch.gitUnstage, request);
    await invoke(ch.gitDiscard, request);
    expect(run.mock.calls).toEqual([
      [remoteHost, ["git", "--literal-pathspecs", "-C", "/repo", "add", "--", "src/a file.ts"], { timeoutMs: 15_000 }],
      [remoteHost, ["git", "--literal-pathspecs", "-C", "/repo", "reset", "HEAD", "--", "src/a file.ts"], { timeoutMs: 15_000 }],
      [remoteHost, ["sh", "-c", expect.stringContaining("--literal-pathspecs"), "moshi-git-discard", "/repo", "src/a file.ts"], { timeoutMs: 15_000 }],
    ]);

    run.mockResolvedValueOnce(reply("one.ts\ntwo.ts\n"));
    await expect(invoke(ch.fileList, { hostId: remoteHost.id, rootPath: "/repo" })).resolves.toEqual({
      rootPath: "/repo", files: ["one.ts", "two.ts"], truncated: false,
    });
    run.mockResolvedValueOnce(reply("OK\t3\t1234"));
    await expect(invoke(ch.fileWrite, { hostId: remoteHost.id, path: "/repo/one.ts", content: "abc" })).resolves.toEqual({
      path: "/repo/one.ts", size: 3, modifiedAt: 1234,
    });
  });

  it("passes Git diff context to the selected AI provider and rejects an empty diff", async () => {
    const generate = vi.spyOn(InlineAiService.prototype, "generateCommitMessage").mockResolvedValue("Update editor state");
    const { invoke, run } = setup();
    const request = { hostId: remoteHost.id, repositoryPath: "/repo", provider: "openai", model: "example-model", baseUrl: "https://example.test/v1" };
    await expect(invoke(ch.gitGenerateCommitMsg, request)).rejects.toThrow("没有可生成提交信息的改动");
    expect(generate).not.toHaveBeenCalled();
    run.mockResolvedValueOnce(reply("  diff --git a/editor.ts b/editor.ts\n"));
    await expect(invoke(ch.gitGenerateCommitMsg, request)).resolves.toEqual({ message: "Update editor state" });
    expect(generate).toHaveBeenCalledExactlyOnceWith({
      provider: request.provider, model: request.model, baseUrl: request.baseUrl, diffText: "diff --git a/editor.ts b/editor.ts",
    });
  });

  it("loads host-bound editor annotations and falls back to empty results when SSH fails", async () => {
    const { invoke, run } = setup();
    const request = { hostId: remoteHost.id, repositoryPath: "/repo", relativePath: "src/with spaces.ts" };
    const revision = "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0";
    run.mockResolvedValueOnce(reply(`${revision} 1 1 1\nauthor Dev\nauthor-time 1234\nsummary First change\n`));
    await expect(invoke(ch.gitBlame, { ...request, line: 0 })).resolves.toMatchObject({
      commit: revision, author: "Dev", authorTime: 1234, summary: "First change", uncommitted: false,
    });

    run.mockResolvedValueOnce(reply("@@ -12,2 +10,0 @@\n@@ -2,1 +1,0 @@\n@@ -4,0 +3,2 @@\n@@ -8 +8 @@"));
    await expect(invoke(ch.gitGutter, request)).resolves.toEqual({
      added: [3, 4], modified: [8], deleted: [1, 10],
    });
    const date = "2026-10-31T12:00:00Z";
    run.mockResolvedValueOnce(reply([
      [revision, revision.slice(0, 7), "Dev", date, "First change"].join("\x1f"),
      ["b2c3d4e5", "", "", "", ""].join("\x1f"),
    ].join("\x1e\r\n")));
    await expect(invoke(ch.gitFileHistory, { ...request, limit: 1 })).resolves.toEqual([
      { revision, shortRevision: revision.slice(0, 7), author: "Dev", date, subject: "First change" },
      { revision: "b2c3d4e5", shortRevision: "b2c3d4e", author: "", date: "", subject: "" },
    ]);
    expect(run.mock.calls.map(([host, argv]) => [host.id, ...argv.slice(3)])).toEqual([
      [remoteHost.id, "moshi-git-blame", "/repo", request.relativePath, "1"],
      [remoteHost.id, "moshi-git-gutter", "/repo", request.relativePath],
      [remoteHost.id, "moshi-git-file-history", "/repo", request.relativePath, "5"],
    ]);
    run.mockRejectedValue(new Error("SSH disconnected"));
    await expect(invoke(ch.gitBlame, { ...request, line: 12 })).resolves.toBeNull();
    await expect(invoke(ch.gitGutter, request)).resolves.toEqual({ added: [], modified: [], deleted: [] });
    await expect(invoke(ch.gitFileHistory, request)).resolves.toEqual([]);
  });

  it("normalizes malformed web sync payloads and routes guest actions and application proxy changes", async () => {
    const sync = vi.spyOn(SurfaceWebHost.prototype, "sync").mockResolvedValue(undefined);
    const action = vi.spyOn(SurfaceWebHost.prototype, "action").mockResolvedValue(undefined);
    const close = vi.spyOn(SurfaceWebHost.prototype, "close");
    const popout = vi.spyOn(SurfaceWebHost.prototype, "popout").mockReturnValue(true);
    const dock = vi.spyOn(SurfaceWebHost.prototype, "dock");
    const proxy = vi.spyOn(SurfaceWebHost.prototype, "setProxy");
    const { invoke, workbench } = setup();
    const item = { id: "browser-one", kind: "browser", url: "https://example.test/", bounds: { x: 0, y: 0, width: 50, height: 50 } };
    await invoke(ch.webSync, { malformed: true });
    await invoke(ch.webSync, [item]);
    expect(sync.mock.calls).toEqual([[[]], [[item]]]);
    await invoke(ch.webAction, { id: item.id, action: "navigate", url: item.url });
    expect(action).toHaveBeenCalledExactlyOnceWith(item.id, "navigate", item.url);
    await expect(invoke(ch.webPopout, { id: item.id, title: "Browser" })).resolves.toBe(true);
    expect(popout).toHaveBeenCalledExactlyOnceWith(item.id, "Browser");
    await invoke(ch.webDock, { id: item.id });
    await invoke(ch.webClose, { id: item.id });
    expect(dock).toHaveBeenCalledExactlyOnceWith(item.id);
    expect(close).toHaveBeenCalledExactlyOnceWith(item.id);
    const settings = { httpProxyUrl: "http://example.test:8080" };
    await workbench.setProxy(settings);
    expect(proxy).toHaveBeenCalledExactlyOnceWith(settings, undefined);
    expect(workbench.proxySession()).toBeNull();
  });

  it("binds preview assets to the remote root and cancels pending preview registration after detach", async () => {
    const filePath = "/repo/site/index.html";
    const root = "/real/site";
    const preview = { filePath, title: "index.html", url: "http://127.0.0.1:17300/preview/index.html" };
    const register = vi.spyOn(LocalHtmlPreviewServer.prototype, "register").mockResolvedValue(preview);
    const release = vi.spyOn(LocalHtmlPreviewServer.prototype, "release");
    const rootLookup = vi.spyOn(RemoteFileService.prototype, "resolvePreviewRoot").mockResolvedValue(root);
    const asset = vi.spyOn(RemoteFileService.prototype, "readPreviewAsset").mockResolvedValue(Buffer.from("css"));
    const { invoke, workbench } = setup();
    await expect(invoke(ch.htmlPreview, { hostId: remoteHost.id, filePath })).resolves.toEqual(preview);
    expect(rootLookup).toHaveBeenCalledExactlyOnceWith(remoteHost, filePath);
    expect(register).toHaveBeenCalledExactlyOnceWith(filePath, expect.any(Function), root);
    await expect(register.mock.calls[0][1]!(root, "main.css")).resolves.toEqual(Buffer.from("css"));
    expect(asset).toHaveBeenCalledExactlyOnceWith(remoteHost, root, "main.css", HTML_PREVIEW_ASSET_LIMIT);
    await invoke(ch.htmlPreviewRelease, { url: preview.url });
    expect(release).toHaveBeenCalledExactlyOnceWith(preview.url);

    await invoke(ch.htmlPreview, { hostId: FLOATING_LOCAL_HOST_ID, filePath });
    expect(register).toHaveBeenLastCalledWith(filePath, undefined, undefined);
    expect(rootLookup).toHaveBeenCalledOnce();

    let finishLookup!: (root: string) => void;
    rootLookup.mockImplementationOnce(() => new Promise((resolve) => { finishLookup = resolve; }));
    const rejected = expect(invoke(ch.htmlPreview, { hostId: remoteHost.id, filePath })).rejects.toThrow("Preview window detached");
    await Promise.resolve();
    await Promise.resolve();
    workbench.detach();
    finishLookup(root);
    await rejected;
    expect(register).toHaveBeenCalledTimes(2);
  });
});

it("restores the main window for Agent paste, expires the ACK and ignores late replies", async () => {
  vi.useFakeTimers();
  const { main, window, invoke, workbench } = setup();
  window.mockReturnValueOnce(null);
  await expect(invoke(ch.codeSendToAgent, { prompt: "review" })).resolves.toEqual({ ok: false, error: "Main window is not available" });
  const waiting = invoke(ch.codeSendToAgent, { prompt: "review", focusMain: true, reviewReceiptId: "invalid" });
  const [channel, event] = main.webContents.send.mock.calls[0];
  expect(channel).toBe(surfaceWorkbenchEventChannel);
  expect(event).toMatchObject({ type: "send-to-agent", prompt: "review", focusMain: true });
  expect(event).not.toHaveProperty("reviewReceiptId");
  expect(main.restore).toHaveBeenCalledOnce();
  expect(main.focus).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(5_000);
  await expect(waiting).resolves.toEqual({ ok: false, error: "Timed out waiting for Agent terminal paste confirmation" });
  if (event.type !== "send-to-agent") throw new Error("Expected a paste request");
  await invoke(ch.codeSendToAgentAck, { requestId: event.requestId, ok: true });
  await invoke(ch.codeOpenSettings, { page: "codeEditor" });
  expect(main.webContents.send).toHaveBeenLastCalledWith(surfaceWorkbenchEventChannel, { type: "open-settings", page: "codeEditor" });
  expect(main.focus).toHaveBeenCalledTimes(2);
  await workbench.dispose();
  expect(ipc.handlers.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

describe("surface workbench workspace-watch refresh", () => {
  function filesystemWatch() {
    const close = vi.fn();
    const watcher = Object.assign(new EventEmitter(), { close });
    const open = vi.spyOn(fs, "watch").mockReturnValue(watcher as unknown as fs.FSWatcher);
    return {
      close,
      notify: (path: string) => {
        const [, , listener] = open.mock.calls[0] as unknown as [string, fs.WatchOptions, fs.WatchListener<string>];
        listener("change", path);
      },
    };
  }

  it("rebuilds after an unreadable edit and skips excluded and Git-only paths", async () => {
    vi.useFakeTimers();
    const watch = filesystemWatch();
    const ready = vi.spyOn(WorkspaceSymbolIndexService.prototype, "ready").mockResolvedValue(undefined);
    const status = vi.spyOn(WorkspaceSymbolIndexService.prototype, "status").mockReturnValue({
      state: "indexing", fileCount: 0, symbolCount: 0, engine: "scanner", durationMs: 0,
    });
    const update = vi.spyOn(WorkspaceSymbolIndexService.prototype, "updateFile");
    const { invoke, findHost, run, main, workbench } = setup();
    findHost.mockRejectedValueOnce(new Error("Host lookup failed"));
    await expect(invoke(ch.workspaceWatchStart, workspace)).rejects.toThrow("Host lookup failed");
    await invoke(ch.workspaceWatchStart, { ...workspace, rootPath: "/repo/" });
    watch.notify("vendor/ignored.ts");
    watch.notify(".git/index");
    await vi.advanceTimersByTimeAsync(300);
    expect(run).not.toHaveBeenCalled();
    expect(main.webContents.send).toHaveBeenLastCalledWith(surfaceWorkbenchEventChannel, {
      type: "workspace-fs-changed", ...workspace, changedPaths: ["/repo/vendor/ignored.ts"], gitChanged: true,
    });

    run.mockResolvedValueOnce(reply("export const changed = true;")).mockRejectedValueOnce(new Error("Missing file"));
    watch.notify("first.ts");
    watch.notify("removed.ts");
    await vi.advanceTimersByTimeAsync(300);
    expect(run.mock.calls.map(([, argv]) => argv.slice(3))).toEqual([
      ["moshi-index-read", "/repo", "/repo/first.ts"], ["moshi-index-read", "/repo", "/repo/removed.ts"],
    ]);
    expect(update).toHaveBeenCalledExactlyOnceWith(localHost, "/repo/first.ts", "export const changed = true;");
    expect(ready).toHaveBeenCalledTimes(2);
    expect(status).toHaveBeenCalledExactlyOnceWith(localHost, { ...workspace, rebuild: true });
    await invoke(ch.workspaceWatchStop, workspace);
    expect(watch.close).toHaveBeenCalledOnce();
    await workbench.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts the active read and drops queued edits when a workspace detaches", async () => {
    vi.useFakeTimers();
    const watch = filesystemWatch();
    const update = vi.spyOn(WorkspaceSymbolIndexService.prototype, "updateFile");
    const ready = vi.spyOn(WorkspaceSymbolIndexService.prototype, "ready");
    const { invoke, run, workbench } = setup();
    let finishRead!: (result: ReturnType<typeof reply>) => void;
    run.mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }));
    await invoke(ch.workspaceWatchStart, workspace);
    watch.notify("first.ts");
    await vi.advanceTimersByTimeAsync(300);
    const signal = run.mock.calls[0][2]?.signal;
    expect(signal?.aborted).toBe(false);
    watch.notify("queued.ts");
    await vi.advanceTimersByTimeAsync(300);
    expect(run).toHaveBeenCalledOnce();
    workbench.detach();
    expect(signal?.aborted).toBe(true);
    finishRead(reply("export const removed = true;"));
    await vi.advanceTimersByTimeAsync(0);
    expect(update).not.toHaveBeenCalled();
    expect(ready).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledOnce();
    expect(watch.close).toHaveBeenCalledOnce();
    await workbench.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("forwards trusted main-window outward expand requests and rejects untrusted or invalid payloads", async () => {
    const adjustSurfaceWindow = vi.fn(({ expanded, panelWidth }: { expanded: boolean; panelWidth: number }) => ({
      expanded,
      appliedDeltaWidth: expanded ? panelWidth : 0,
    }));
    let allowMain = true;
    const { invoke } = setup({
      adjustSurfaceWindow,
      trustedMainWindowSender: () => allowMain,
    });

    await expect(invoke(ch.windowAdjust, { expanded: true, panelWidth: 560 })).resolves.toEqual({
      expanded: true,
      appliedDeltaWidth: 560,
    });
    expect(adjustSurfaceWindow).toHaveBeenCalledExactlyOnceWith({ expanded: true, panelWidth: 560 });

    await expect(invoke(ch.windowAdjust, { expanded: "yes", panelWidth: 560 })).rejects.toThrow("Invalid surface window adjust request");
    await expect(invoke(ch.windowAdjust, { expanded: true, panelWidth: Number.NaN })).rejects.toThrow("Invalid surface window adjust request");

    allowMain = false;
    await expect(invoke(ch.windowAdjust, { expanded: false, panelWidth: 560 })).rejects.toThrow("Untrusted IPC sender");
  });
});
