import { isPathInsideOrEqual } from "../../shared/orca/file-access/cross-platform-path";
import { FLOATING_LOCAL_HOST_ID } from "../../shared/floating-workspace";
import { RemoteFileService } from "../workbench/RemoteFileService";
import { LocalCommandRunner } from "../remote/local-runner";
import { LocalHtmlPreviewServer, HTML_PREVIEW_ASSET_LIMIT } from "./LocalHtmlPreviewServer";
import { dialog, ipcMain, shell, type BrowserWindow, type Session } from "electron";
import { randomUUID } from "node:crypto";
import { join, posix } from "node:path";
import type {
  BrowserClearProfileCookiesRequest,
  BrowserDiagnosticsClearRequest,
  BrowserDiagnosticsGetRequest,
  BrowserDiagnosticsSnapshot,
  BrowserImportCookiesRequest,
  BrowserInspectModeRequest,
  BrowserScreenshotRequest,
  BrowserScreenshotResult,
  BrowserToggleDevToolsRequest,
} from "../../shared/browser-agent-loop";
import type {
  AllSitesConfirmationRequest,
  BrowserCookieRefreshRequest,
  BrowserCookieSettingsUpdate,
  BrowserCookieTarget,
  BrowserProfileCreateRequest,
  BrowserProfileDeleteRequest,
  BrowserSignInImportOfferRespondRequest,
  ExternalBrowserFamily,
  ExternalCookieImportRequest,
} from "../../shared/browser-cookies/types";
import type { BrowserSessionRuntimeApi } from "../browser-cookies/contracts";
import { createAgentBrowserGateway, type AgentBrowserController } from "../browser-cookies/runtime/agent-browser-gateway";
import type { InlineAiProvider } from "../../shared/code-editor-settings";
import type { HostRecord } from "../../shared/contracts";
import type { NetworkProxySettings } from "../../shared/network/network-proxy";
import { isLocalHost } from "../../shared/session-keeper";
import {
  isValidSurfaceId,
  surfaceWorkbenchChannels as ch,
  surfaceWorkbenchEventChannel,
  type CodePopoutDockRequest,
  type CodePopoutPayload,
  type CodeTransferReceipt,
  type CodeSendToAgentRequest,
  type EmbeddedCodeEnsureRequest,
  type InlineAiRunRequest,
  type InlineAiTestRequest,
  type MarkdownAssetRequest,
  type MarkdownAssetResult,
  type MarkdownDocumentRequest,
  type MarkdownDocumentResult,
  type MarkdownSaveRequest,
  type MarkdownSaveResult,
  type MarkdownWatchRequest,
  type MarkdownWatchResult,
  type WorkspaceIndexRequest,
  type WorkspaceSymbolsRequest,
  type SwitchHeaderSourceRequest,
  type SurfaceHtmlPreviewRequest,
  type SurfaceHtmlPreviewResult,
  type SurfaceFileListRequest,
  type SurfaceFileWriteRequest,
  type SurfaceGitBlameRequest,
  type SurfaceGitCheckoutRequest,
  type SurfaceGitCommitRequest,
  type SurfaceGitCompareRequest,
  type SurfaceGitCreateBranchRequest,
  type SurfaceGitFileHistoryRequest,
  type SurfaceGitFilePairRequest,
  type SurfaceGitGenerateCommitMsgRequest,
  type SurfaceGitGutterRequest,
  type SurfaceGitMutationRequest,
  type SurfaceGitStashRequest,
  type SurfaceSearchRequest,
  type SurfaceSymbolDefRequest,
  type SurfaceTodoScanRequest,
  type SurfaceTunnelResolveRequest,
  type SurfaceWebActionRequest,
  type SurfaceWebPopoutRequest,
  type SurfaceWebSyncItem,
  type SurfaceWindowAdjustRequest,
  type SurfaceWindowAdjustResult,
  type SurfaceWorkbenchEvent,
  type SurfaceWorkspaceWatchRequest,
} from "../../shared/surface-workbench";
import type { ProxyEnvInput } from "../network/proxy-settings";
import type { HostBindingRegistry } from "../hosts/host-binding";
import type { RemoteCommandRunner, RemoteProcessSpawner } from "../providers/ccmux/ssh-runner";
import { CodePopoutWindowManager } from "./CodePopoutWindowManager";
import { CodeSearchService } from "./CodeSearchService";
import { EmbeddedCodeServerManager } from "./EmbeddedCodeServerManager";
import { InlineAiService, type InlineAiSecretStore } from "./InlineAiService";
import { assertSafeAbsPath, LiteCodeService } from "./LiteCodeService";
import { LspManagerService } from "./LspManagerService";
import { MarkdownAssetService } from "./MarkdownAssetService";
import { MarkdownDocumentService, markdownPath } from "./MarkdownDocumentService";
import {
  markdownPopoutChannels as md, type MarkdownAppearance, type MarkdownPopoutOpen,
  type MarkdownPopoutTransfer, type MarkdownRestoreReceipt,
} from "../../shared/markdown-popout";
import { MarkdownPopoutWindowManager, type MarkdownWindowRecord } from "./MarkdownPopoutWindowManager";
import { MarkdownWatchRegistry } from "./MarkdownWatchRegistry";
import { SshPortForwardManager } from "./SshPortForwardManager";
import { SurfaceWebHost } from "./SurfaceWebHost";
import { INDEX_EXCLUDED, WorkspaceSymbolIndexService } from "./WorkspaceSymbolIndexService";
import { WorkspaceWatchService } from "./WorkspaceWatchService";

const MAX_INCREMENTAL_FILES = 24;
const MAX_INCREMENTAL_BYTES = 1024 * 1024;

// The index accepts text for individual edits. Directory changes, removals and
// large batches need its scanner to reconcile the workspace file manifest.
const READ_WATCHED_FILE = `
set -eu
root=$(cd -P -- "$1" && pwd -P)
cd -P -- "$(dirname -- "$2")"
case "$(pwd -P)/" in "\${root%/}/"*) ;; *) exit 1;; esac
file="./$(basename -- "$2")"
[ -f "$file" ] && [ ! -L "$file" ] || exit 1
head -c ${MAX_INCREMENTAL_BYTES + 1} "$file"
`;

async function refreshChangedFiles(
  runner: RemoteCommandRunner, index: WorkspaceSymbolIndexService, host: HostRecord,
  rootPath: string, paths: string[], signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  if (paths.length <= MAX_INCREMENTAL_FILES) {
    let needsScan = false;
    for (const path of paths) {
      try {
        const result = await runner.run(host, ["sh", "-c", READ_WATCHED_FILE, "moshi-index-read", rootPath, path],
          { signal, timeoutMs: 10_000 });
        if (signal.aborted) return;
        if (result.exitCode === 0 && !result.stdout.includes("\0") && Buffer.byteLength(result.stdout) <= MAX_INCREMENTAL_BYTES) {
          index.updateFile(host, path, result.stdout);
          continue;
        }
      } catch {
        if (signal.aborted) return;
      }
      needsScan = true;
      break;
    }
    if (!needsScan) return;
  }
  // A rebuild request made during a scan would otherwise be discarded.
  await index.ready(host, rootPath);
  if (signal.aborted) return;
  index.status(host, { hostId: host.id, rootPath, rebuild: true });
  await index.ready(host, rootPath);
}

export function installSurfaceWorkbench(options: {
  dataDirectory: string;
  bindingRegistry?: HostBindingRegistry;
  localUser: string | undefined;
  floatingTerminalCwd?(sessionId: string): Promise<string | undefined>;
  rendererEntryUrl(): string;
  findHost(hostId: string): Promise<HostRecord | undefined>;
  runner: RemoteCommandRunner;
  spawner: RemoteProcessSpawner;
  secrets: InlineAiSecretStore;
  window(): BrowserWindow | null;
  adjustSurfaceWindow?(request: SurfaceWindowAdjustRequest): SurfaceWindowAdjustResult;
  trustedSender(event: Electron.IpcMainInvokeEvent): boolean;
  trustedMainWindowSender?(event: Electron.IpcMainInvokeEvent): boolean;
  browserRuntime?: BrowserSessionRuntimeApi;
  browserCaller?(): string;
  isBrowserCallerActive?(): boolean;
  initialProxySettings?: NetworkProxySettings;
  resolveProxyEnv?: ProxyEnvInput;
  onFileWritten?: (event: { hostId: string; path: string; content: string }) => void;
  onFsChanged?: (event: { hostId: string; rootPath: string; changedPaths: string[] }) => void;
}): {
  detach(): void;
  invalidateHost(hostId: string): void;
  dispose(): Promise<void>;
  setProxy(settings: NetworkProxySettings, env?: ProxyEnvInput): Promise<void>;
  proxySession(): Session | null;
  isTrustedPopoutEvent(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): boolean;
  browser: AgentBrowserController;
} {
  const sendToWindow = (win: BrowserWindow | null, event: SurfaceWorkbenchEvent): void => {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send(surfaceWorkbenchEventChannel, event);
    }
  };

  let popoutManager: CodePopoutWindowManager;

  const emitToMain = (event: SurfaceWorkbenchEvent): void => {
    sendToWindow(options.window(), event);
  };

  const emitToAll = (event: SurfaceWorkbenchEvent): void => {
    sendToWindow(options.window(), event);
    const pop = popoutManager?.getWindow();
    if (pop) sendToWindow(pop, event);
  };

  popoutManager = new CodePopoutWindowManager({
    mainWindow: options.window,
    rendererEntryUrl: options.rendererEntryUrl,
    localUser: () => options.localUser,
    emitToMain,
    emitToAll,
  });

  const htmlPreviews = new LocalHtmlPreviewServer();
  let previewGeneration = 0;
  const previewFiles = new RemoteFileService(options.runner);
  const floatingFiles = new RemoteFileService(new LocalCommandRunner());
  const floatingHost: HostRecord = {
    id: FLOATING_LOCAL_HOST_ID, displayName: "This Mac", address: "127.0.0.1",
    username: options.localUser ?? "", sshPort: 22, authKind: "ssh-agent", preferredTransport: "ssh",
    createdAt: "", updatedAt: "",
  };
  const tunnels = new SshPortForwardManager(options.spawner, options.bindingRegistry);
  const codeServers = new EmbeddedCodeServerManager({
    dataDirectory: options.dataDirectory,
    bindingRegistry: options.bindingRegistry,
    runner: options.runner,
    spawner: options.spawner,
    tunnels,
  });
  const searchService = new CodeSearchService(options.runner);
  const symbolIndex = new WorkspaceSymbolIndexService(options.runner, join(options.dataDirectory, "code-index-cache"));
  const watchKey = (req: SurfaceWorkspaceWatchRequest) => JSON.stringify([req.hostId, assertSafeAbsPath(req.rootPath, "workspace path")]);
  const watches = new Map<string, {
    host: Promise<HostRecord>; controller: AbortController; paths: Set<string>; refreshing: boolean;
    subscribers: Map<number, SurfaceWorkspaceWatchRequest>;
  }>();
  const watchService = new WorkspaceWatchService(options.runner, (event) => {
    emitToAll(event);
    if (event.type !== "workspace-fs-changed" || !event.changedPaths.length) return;
    options.onFsChanged?.({
      hostId: event.hostId,
      rootPath: event.rootPath,
      changedPaths: event.changedPaths,
    });
    const watch = watches.get(watchKey(event));
    if (!watch) return;
    for (const path of event.changedPaths) {
      if (!posix.relative(event.rootPath, path).split("/").some((part) => INDEX_EXCLUDED.has(part))) watch.paths.add(path);
    }
    if (watch.refreshing || !watch.paths.size) return;
    watch.refreshing = true;
    void (async () => {
      try {
        const host = await watch.host;
        while (!watch.controller.signal.aborted && watch.paths.size) {
          const paths = [...watch.paths];
          watch.paths.clear();
          await refreshChangedFiles(options.runner, symbolIndex, host, event.rootPath, paths, watch.controller.signal);
        }
      } catch (error) {
        console.error("Workspace index refresh failed", error);
      } finally {
        watch.refreshing = false;
      }
    })();
  });
  const lspManager = new LspManagerService({ runner: options.runner, spawner: options.spawner, emit: emitToAll });
  const liteCodeService = new LiteCodeService(options.runner, symbolIndex);
  const inlineAiService = new InlineAiService(options.secrets, emitToAll);
  const webHost = new SurfaceWebHost({
    bindCodeSurface: (url) => codeServers.bindSurface(url),
    owner: options.window,
    browserRuntime: options.browserRuntime,
    emit: emitToMain,
    initialProxySettings: options.initialProxySettings,
    resolveProxyEnv: options.resolveProxyEnv,
  });

  const guard = (event: Electron.IpcMainInvokeEvent): void => {
    if (!options.trustedSender(event)) throw new Error("Untrusted IPC sender");
  };

  const registered: string[] = [];
  const handle = <P, R>(channel: string, fn: (payload: P, event: Electron.IpcMainInvokeEvent) => Promise<R> | R): void => {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (event, payload: P) => {
      guard(event);
      return await fn(payload, event);
    });
    registered.push(channel);
  };

  const requireHost = async (hostId: string): Promise<HostRecord> => {
    const host = await options.findHost(hostId);
    if (!host) throw new Error("Unknown host");
    return host;
  };

  const handleHost = <P extends { hostId: string }, R>(channel: string, fn: (host: HostRecord, req: P) => R): void => {
    handle<P, R>(channel, async (req) => fn(await requireHost(req.hostId), req));
  };
  const handleWithLocality = <P extends { hostId: string }, R>(
    channel: string, fn: (host: HostRecord, local: boolean, req: P) => R,
  ): void => {
    handleHost<P, R>(channel, (host, req) => fn(host, isLocalHost(host, options.localUser), req));
  };

  const documents = new MarkdownDocumentService(options.runner);
  const assets = new MarkdownAssetService(options.runner);
  const markdownWatches = new MarkdownWatchRegistry(documents);
  let markdownLifetime = new AbortController();

  // The general surface guard also accepts Code and voice windows. Only the main
  // renderer may request a document by name or issue a new window grant.
  const authorizeMarkdown = (event: Electron.IpcMainInvokeEvent, hostId: string, path: string): string => {
    if (!(options.trustedMainWindowSender ?? options.trustedSender)(event)) throw new Error("Untrusted Markdown sender");
    if (typeof hostId !== "string" || !hostId) throw new Error("Invalid Markdown host");
    return markdownPath(path);
  };
  const markdownHost = async (hostId: string) => {
    const { signal } = markdownLifetime;
    const host = hostId === FLOATING_LOCAL_HOST_ID ? floatingHost : await requireHost(hostId);
    signal.throwIfAborted();
    if (host.id !== hostId) throw new Error("Invalid Markdown host");
    return { host, local: host === floatingHost || isLocalHost(host, options.localUser), signal };
  };

  handle<MarkdownDocumentRequest, MarkdownDocumentResult>(ch.markdownDocumentRead, async (req, event) => {
    const path = authorizeMarkdown(event, req?.hostId, req?.filePath);
    const { host, local, signal } = await markdownHost(req.hostId);
    return documents.readDocument(host, local, path, signal);
  });
  handle<MarkdownSaveRequest, MarkdownSaveResult>(ch.markdownDocumentSave, async (req, event) => {
    const filePath = authorizeMarkdown(event, req?.hostId, req?.filePath);
    const { host, local, signal } = await markdownHost(req.hostId);
    const result = await documents.saveDocument(host, local, { ...req, filePath }, signal);
    if (result.ok) options.onFileWritten?.({ hostId: host.id, path: result.path, content: req.content });
    return result;
  });
  handle<MarkdownAssetRequest, MarkdownAssetResult>(ch.markdownAssetRead, async (req, event) => {
    const documentPath = authorizeMarkdown(event, req?.hostId, req?.documentPath);
    const { host, local, signal } = await markdownHost(req.hostId);
    return assets.readAsset(host, local, { ...req, documentPath }, signal);
  });

  const stopWorkspaceWatch = (req: SurfaceWorkspaceWatchRequest, id: number) => {
    const key = watchKey(req);
    const watch = watches.get(key);
    if (!watch?.subscribers.delete(id)) return;
    watchService.stop(req.hostId, req.rootPath, id);
    if (watch.subscribers.size) return;
    watch.controller.abort();
    watches.delete(key);
  };
  const watchOwners = new Map<Electron.WebContents, {
    requests: Map<string, MarkdownWatchRequest>;
    workspaces: Map<string, SurfaceWorkspaceWatchRequest>;
    release(): void;
  }>();
  const watchOwner = (sender: Electron.WebContents) => {
    const existing = watchOwners.get(sender);
    if (existing) return existing;
    if (sender.isDestroyed()) throw new Error("Workbench window detached");
    const id = sender.id;
    const requests = new Map<string, MarkdownWatchRequest>();
    const workspaces = new Map<string, SurfaceWorkspaceWatchRequest>();
    const release = () => {
      if (watchOwners.get(sender)?.requests !== requests) return;
      requests.clear();
      for (const req of workspaces.values()) stopWorkspaceWatch(req, id);
      workspaces.clear();
      watchOwners.delete(sender);
      markdownWatches.unsubscribeOwner(id);
      sender.removeListener("destroyed", release);
      sender.removeListener("render-process-gone", release);
      sender.removeListener("did-navigate", release);
    };
    sender.once("destroyed", release);
    sender.once("render-process-gone", release);
    sender.once("did-navigate", release);
    const owner = { requests, workspaces, release };
    watchOwners.set(sender, owner);
    return owner;
  };
  const stopMarkdownWatch = (sender: Electron.WebContents, req: MarkdownWatchRequest) => {
    const owner = watchOwners.get(sender);
    const current = owner?.requests.get(req.subscriberId);
    if (!owner || !current || current.hostId !== req.hostId || current.filePath !== req.filePath) return;
    owner.requests.delete(req.subscriberId);
    markdownWatches.unsubscribe(current, sender.id);
    if (!owner.requests.size && !owner.workspaces.size) owner.release();
  };
  const startMarkdownWatch = async (sender: Electron.WebContents, req: MarkdownWatchRequest, channel: string) => {
    const { filePath } = req;
    if (!isValidSurfaceId(req.subscriberId)) throw new Error("Invalid Markdown subscriber");
    const owner = watchOwner(sender);
    const request = { filePath, hostId: req.hostId, subscriberId: req.subscriberId };
    const previous = owner.requests.get(req.subscriberId);
    if (previous && (previous.hostId !== request.hostId || previous.filePath !== filePath)) {
      markdownWatches.unsubscribe(previous, sender.id);
    }
    // Reserve the subscription before host lookup so a quick close cannot
    // install a watcher after the renderer has already unsubscribed.
    owner.requests.set(req.subscriberId, request);
    try {
      const { host, local } = await markdownHost(req.hostId);
      if (owner.requests.get(req.subscriberId) !== request) throw new Error("Markdown subscription cancelled");
      return await markdownWatches.subscribe(host, local, request, change => {
        if (owner.requests.get(req.subscriberId) !== request) return;
        if (sender.isDestroyed()) return owner.release();
        try {
          sender.send(channel, change);
        } catch {
          // A window can disappear between the check and send. Keep delivering to siblings.
          owner.release();
        }
      }, sender.id);
    } catch (error) {
      if (owner.requests.get(req.subscriberId) === request) stopMarkdownWatch(sender, request);
      throw error;
    }
  };
  handle<MarkdownWatchRequest, MarkdownWatchResult>(ch.markdownWatchStart, (req, event) => {
    const filePath = authorizeMarkdown(event, req?.hostId, req?.filePath);
    return startMarkdownWatch(event.sender, { ...req, filePath }, surfaceWorkbenchEventChannel);
  });
  handle<MarkdownWatchRequest, void>(ch.markdownWatchStop, (req, event) => {
    const filePath = authorizeMarkdown(event, req?.hostId, req?.filePath);
    stopMarkdownWatch(event.sender, { ...req, filePath });
  });

  const markdownPopouts = new MarkdownPopoutWindowManager({
    mainWindow: options.window, rendererEntryUrl: options.rendererEntryUrl, emitToMain,
    release: sender => watchOwners.get(sender)?.release(),
  });
  const requireMarkdownOwner = (event: Electron.IpcMainInvokeEvent) => {
    if (!(options.trustedMainWindowSender ?? options.trustedSender)(event)) throw new Error("Untrusted Markdown sender");
  };
  handle<MarkdownAppearance, void>(ch.markdownPopoutAppearance, (appearance, event) => {
    requireMarkdownOwner(event);
    markdownPopouts.updateAppearance(appearance);
  });
  handle<MarkdownRestoreReceipt, boolean>(ch.markdownPopoutRestored, (receipt, event) => {
    requireMarkdownOwner(event);
    return markdownPopouts.restored(receipt);
  });
  handle<MarkdownDocumentRequest & { line?: number }, boolean>(ch.markdownPopoutFocus, (req, event) => {
    const path = authorizeMarkdown(event, req?.hostId, req?.filePath);
    return markdownPopouts.focusDocument(req.hostId, path, req.line);
  });
  handle<MarkdownPopoutOpen, { open: boolean }>(ch.markdownPopoutOpen, async (req, event) => {
    const filePath = authorizeMarkdown(event, req?.hostId, req?.filePath);
    const workspaceRoot = req.workspaceRoot === undefined ? undefined : assertSafeAbsPath(req.workspaceRoot, "workspace root");
    if (![req.ownerScopeKey, req.ownerTabId].every(value => typeof value === "string" && value.length > 0)) {
      throw new Error("Missing Markdown owner");
    }
    const { host, local, signal } = await markdownHost(req.hostId);
    const canonical = await documents.resolveCanonicalPath(host, local, filePath, signal);
    signal.throwIfAborted();
    requireMarkdownOwner(event);
    return markdownPopouts.open({ ...req, filePath, workspaceRoot }, host.displayName, canonical);
  });

  // These handlers intentionally bypass the general workbench guard. A popup
  // cannot supply even its own window id, host, path, asset root or watcher id.
  const bound = <T = void>(channel: string, keys: string[] | "url",
    action: (record: MarkdownWindowRecord, request: T) => unknown) => {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (event, value: T) => {
      const record = markdownPopouts.resolveTrustedWindow(event);
      if (!record) throw new Error("Untrusted Markdown window");
      const valid = keys === "url" ? typeof value === "string" : keys.length === 0 ? value === undefined :
        value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key));
      if (!valid) throw new Error("Invalid Markdown window request");
      return action(record, value);
    });
    registered.push(channel);
  };
  const binding = async (record: MarkdownWindowRecord) => {
    const { host, local } = await markdownHost(record.owner.hostId);
    const { signal } = record.lifetime;
    signal.throwIfAborted();
    return { host, local, signal };
  };
  bound(md.getState, [], record => {
    if (!record.state) throw new Error("Markdown transfer already completed");
    return record.state;
  });
  bound<{ restored: boolean }>(md.ready, ["restored"], (record, req) => markdownPopouts.ready(record, req.restored === true));
  bound<{ transfer: MarkdownPopoutTransfer }>(md.returnToSidebar, ["transfer"], (record, req) =>
    markdownPopouts.returnToSidebar(record, req.transfer));
  bound<{ requestId: string; close: boolean }>(md.confirmClose, ["requestId", "close"], (record, req) =>
    markdownPopouts.confirmClose(record, req.requestId, req.close));
  bound(md.readDocument, [], async record => {
    const { host, local, signal } = await binding(record);
    return documents.readDocument(host, local, record.owner.filePath, signal, record.canonicalPath);
  });
  bound<Pick<MarkdownSaveRequest, "content" | "expectedDiskVersion" | "forceOverwrite">>(
    md.saveDocument, ["content", "expectedDiskVersion", "forceOverwrite"], async (record, req) => {
      const { host, local, signal } = await binding(record);
      const { content, expectedDiskVersion, forceOverwrite } = req;
      const result = await documents.saveDocument(host, local, {
        content, expectedDiskVersion, forceOverwrite, hostId: host.id, filePath: record.owner.filePath,
      }, signal, record.canonicalPath);
      if (result.ok) options.onFileWritten?.({ hostId: host.id, path: result.path, content });
      return result;
    });
  bound<Pick<MarkdownAssetRequest, "src" | "allowRemote">>(md.readAsset, ["src", "allowRemote"], async (record, req) => {
    const { host, local, signal } = await binding(record);
    return assets.readAsset(host, local, {
      hostId: host.id, documentPath: record.owner.filePath, workspaceRoot: record.owner.workspaceRoot,
      src: req.src, allowRemote: req.allowRemote === true,
    }, signal);
  });
  const watchRequest = ({ owner, subscriberId }: MarkdownWindowRecord) =>
    ({ hostId: owner.hostId, filePath: owner.filePath, subscriberId });
  bound(md.watchStart, [], record => startMarkdownWatch(record.contents, watchRequest(record), md.event));
  bound(md.watchStop, [], record => stopMarkdownWatch(record.contents, watchRequest(record)));
  bound<string>(md.openExternal, "url", (_record, url) => {
    const link = new URL(url);
    if (!["https:", "http:", "mailto:"].includes(link.protocol) || link.username || link.password || /[\0\r\n]/u.test(url)) {
      throw new Error("Unsupported Markdown link");
    }
    return shell.openExternal(link.href);
  });

  handle<SurfaceHtmlPreviewRequest, SurfaceHtmlPreviewResult>(ch.htmlPreview, async (request) => {
    const generation = previewGeneration;
    const local = request.hostId === FLOATING_LOCAL_HOST_ID;
    const host = local ? floatingHost : await requireHost(request.hostId);
    const here = local || isLocalHost(host, options.localUser);
    const root = here ? undefined : await previewFiles.resolvePreviewRoot(host, request.filePath);
    if (generation !== previewGeneration) throw new Error("Preview window detached");
    return htmlPreviews.register(request.filePath, here ? undefined
      : (_root, path) => previewFiles.readPreviewAsset(host, root!, path, HTML_PREVIEW_ASSET_LIMIT), root);
  });
  handle<{ url: string }, void>(ch.htmlPreviewRelease, (request) => htmlPreviews.release(request.url));
  handle<{ path: string }, unknown>(ch.localFileRead, (request) => floatingFiles.read(floatingHost, request.path));
  handle<{ sessionId?: string; cwd?: string; paths: string[] }, Record<string, string>>(ch.localFileResolveLinks, async (request) => {
    const cwd = request.sessionId ? await options.floatingTerminalCwd?.(request.sessionId) : undefined;
    return floatingFiles.resolveFiles(floatingHost, cwd ?? request.cwd, request.paths);
  });

  handle<EmbeddedCodeEnsureRequest, unknown>(ch.codeEnsure, async (payload) => {
    const host = await options.findHost(payload.hostId);
    const local = !host || isLocalHost(host, options.localUser);
    return codeServers.ensure({
      host,
      isLocal: local,
      hostId: payload.hostId,
      folderPath: payload.folderPath,
      theme: payload.theme,
    });
  });

  handle<{ hostId: string }, void>(ch.codeStop, (payload) => {
    codeServers.stop(payload.hostId);
  });

  handle<SurfaceTunnelResolveRequest, unknown>(ch.tunnelResolve, async (payload) => {
    const host = await options.findHost(payload.hostId);
    const local = !host || isLocalHost(host, options.localUser);
    return tunnels.resolveUrl(host, local, payload.url);
  });

  handle<{ hostId: string; remotePort: number }, void>(ch.tunnelRelease, (payload) => {
    tunnels.release(payload.hostId, payload.remotePort);
  });

  handle<SurfaceWebSyncItem[], void>(ch.webSync, async (specs) => {
    await webHost.sync(Array.isArray(specs) ? specs : []);
  });

  handle<SurfaceWebActionRequest, void>(ch.webAction, async (payload) => {
    if (payload.action !== "focus") webHost.setDriver(payload.id, "user");
    await webHost.action(payload.id, payload.action, payload.url);
  });

  handle<{ id: string }, void>(ch.webClose, (payload) => {
    webHost.close(payload.id);
  });

  handle<SurfaceWebPopoutRequest, boolean>(ch.webPopout, (payload) => {
    return webHost.popout(payload.id, payload.title);
  });

  handle<{ id: string }, void>(ch.webDock, (payload) => {
    webHost.dock(payload.id);
  });

  handle<BrowserScreenshotRequest, BrowserScreenshotResult>(ch.webCaptureScreenshot, (payload) => {
    return webHost.captureScreenshot(payload.id, payload.rect);
  });

  handle<BrowserInspectModeRequest, { enabled: boolean }>(ch.webInspectMode, (payload) => {
    return webHost.setInspectMode(payload.id, Boolean(payload.enabled));
  });

  handle<BrowserToggleDevToolsRequest, { open: boolean }>(ch.webToggleDevTools, (payload) => {
    return webHost.toggleDevTools(payload.id);
  });

  handle<BrowserDiagnosticsGetRequest, BrowserDiagnosticsSnapshot | null>(ch.webDiagnosticsGet, (payload) => {
    return webHost.getDiagnostics(payload.id, { levels: payload.levels, limit: payload.limit });
  });

  handle<BrowserDiagnosticsClearRequest, void>(ch.webDiagnosticsClear, (payload) => {
    webHost.clearDiagnostics(payload.id);
  });

  // The general workbench also accepts the code popout. Cookie and profile
  // operations require the actual main window, including the legacy channels.
  const mainOnly = <P, R>(channel: string, fn: (payload: P) => R): void => {
    handle<P, R>(channel, (payload, event) => {
      const owner = options.window();
      if (!owner || owner.isDestroyed() || event.sender !== owner.webContents ||
        !event.senderFrame || event.senderFrame !== event.sender.mainFrame ||
        !(options.trustedMainWindowSender ?? options.trustedSender)(event)) {
        throw new Error("Untrusted browser IPC sender");
      }
      return fn(payload);
    });
  };
  const runtime = options.browserRuntime;
  const requireRuntime = () => {
    if (!runtime) throw new Error("Browser runtime unavailable");
    return runtime;
  };
  mainOnly(ch.webProfileList, () => webHost.listProfiles());
  mainOnly(ch.webImportCookies, (req: BrowserImportCookiesRequest) => webHost.importCookies(req));
  mainOnly(ch.webClearProfileCookies, (req: BrowserClearProfileCookiesRequest & { target?: BrowserCookieTarget }) => {
    if (req?.target !== undefined) {
      return requireRuntime().clearCookies(req.target);
    }
    return webHost.clearProfileCookies(req?.profileId);
  });
  mainOnly(ch.webProfileCreate, (req: BrowserProfileCreateRequest) => webHost.createProfile(req));
  mainOnly(ch.webProfileDelete, (req: BrowserProfileDeleteRequest) => webHost.deleteProfile(req.id));
  mainOnly(ch.webCookieDetectBrowsers, () => requireRuntime().detectBrowsers());
  mainOnly(ch.webCookieListSourceSites, (req: { browserFamily: ExternalBrowserFamily; browserProfile?: string }) =>
    requireRuntime().listSourceSites(req.browserFamily, req.browserProfile));
  mainOnly(ch.webCookieConfirmAllSites, async (req: AllSitesConfirmationRequest) => {
    const activeRuntime = requireRuntime();
    const owner = options.window();
    if (!owner || owner.isDestroyed()) throw new Error("No main window");
    const { response } = await dialog.showMessageBox(owner, {
      type: "warning", buttons: ["Cancel", "Confirm all sites"], defaultId: 0, cancelId: 0,
      message: "Confirm access to all sites?",
      detail: `Browser: ${req.browserFamily} / ${req.browserProfile}\nDestination: ${activeRuntime.resolvePartition(req.target)}`,
    });
    if (response !== 1 || owner !== options.window() || owner.isDestroyed()) throw new Error("Confirmation declined");
    return activeRuntime.issueAllSitesConfirmation(req);
  });
  mainOnly(ch.webCookieImportFromBrowser, (req: ExternalCookieImportRequest) => requireRuntime().importFromBrowser(req));
  mainOnly(ch.webCookieRefreshSource, async (req: { target: BrowserCookieTarget }) => ({
    source: await requireRuntime().getRefreshSource(req.target),
  }));
  mainOnly(ch.webCookieRefresh, (req: BrowserCookieRefreshRequest) => requireRuntime().refreshCookies(req));
  mainOnly(ch.webSignInOfferList, (req?: { target?: BrowserCookieTarget }) => requireRuntime().offers.listOffers(req?.target));
  mainOnly(ch.webSignInOfferRespond, (req: BrowserSignInImportOfferRespondRequest) => requireRuntime().offers.respond(req));
  mainOnly(ch.webSignInOfferSetOccluded, (req: { tabId: string; occluded: boolean }) => {
    if (typeof req.tabId !== "string" || typeof req.occluded !== "boolean") throw new Error("Invalid offer visibility");
    requireRuntime().offers.notifyModalOccluded(req.tabId, req.occluded);
  });
  mainOnly(ch.webCookieSettingsGet, () => requireRuntime().settings.getSettings());
  mainOnly(ch.webCookieSettingsSet, (req: BrowserCookieSettingsUpdate) => requireRuntime().settings.updateSettings(req));
  mainOnly(ch.webSignInOfferClearDeclined, () => requireRuntime().settings.clearDeclinedSites());

  handle<SurfaceSearchRequest, unknown>(ch.searchRun, async (payload) => {
    return searchService.search(await requireHost(payload.hostId), payload);
  });
  handleHost(ch.searchReplace, searchService.replaceInFiles.bind(searchService));

  handle<SurfaceWorkspaceWatchRequest, void>(ch.workspaceWatchStart, async (req, { sender }) => {
    const key = watchKey(req);
    const id = sender?.id ?? 0;
    const owner = sender && watchOwner(sender);
    owner?.workspaces.set(key, req);
    const watch = watches.get(key) ?? {
      host: requireHost(req.hostId), controller: new AbortController(), paths: new Set<string>(), refreshing: false,
      subscribers: new Map<number, SurfaceWorkspaceWatchRequest>(),
    };
    watch.subscribers.set(id, req);
    watches.set(key, watch);
    try {
      const host = await watch.host;
      if (!watch.controller.signal.aborted && watch.subscribers.get(id) === req) {
        watchService.start(host, isLocalHost(host, options.localUser), req, id);
      }
    } catch (error) {
      if (watches.get(key) === watch && watch.subscribers.get(id) === req) {
        stopWorkspaceWatch(req, id);
        owner?.workspaces.delete(key);
        if (owner && !owner.workspaces.size && !owner.requests.size) owner.release();
      }
      throw error;
    }
  });
  handle<SurfaceWorkspaceWatchRequest, void>(ch.workspaceWatchStop, (req, { sender }) => {
    stopWorkspaceWatch(req, sender?.id ?? 0);
    const owner = watchOwners.get(sender);
    owner?.workspaces.delete(watchKey(req));
    if (owner && !owner.workspaces.size && !owner.requests.size) owner.release();
  });

  handle<SurfaceFileWriteRequest, unknown>(ch.fileWrite, async (payload) => {
    const result = await liteCodeService.writeFile(await requireHost(payload.hostId), payload);
    options.onFileWritten?.({
      hostId: payload.hostId,
      path: payload.path,
      content: payload.content,
    });
    return result;
  });
  handleHost(ch.fileCreate, liteCodeService.createFile.bind(liteCodeService));
  handleHost(ch.dirCreate, liteCodeService.createDir.bind(liteCodeService));
  handleHost(ch.entryRename, liteCodeService.renameEntry.bind(liteCodeService));
  handleWithLocality(ch.entryDelete, liteCodeService.deleteEntry.bind(liteCodeService));
  handleWithLocality(ch.revealInFinder, liteCodeService.revealInFinder.bind(liteCodeService));

  handle<SurfaceFileListRequest, unknown>(ch.fileList, async (payload) => {
    return liteCodeService.listFiles(await requireHost(payload.hostId), payload);
  });

  handle<SurfaceGitFilePairRequest, unknown>(ch.gitFilePair, async (payload) => {
    return liteCodeService.readGitFilePair(await requireHost(payload.hostId), payload);
  });

  handle<SurfaceGitMutationRequest, void>(ch.gitStage, async (payload) => {
    await liteCodeService.gitStage(await requireHost(payload.hostId), payload);
  });

  handle<SurfaceGitMutationRequest, void>(ch.gitUnstage, async (payload) => {
    await liteCodeService.gitUnstage(await requireHost(payload.hostId), payload);
  });

  handle<SurfaceGitMutationRequest, void>(ch.gitDiscard, async (payload) => {
    await liteCodeService.gitDiscard(await requireHost(payload.hostId), payload);
  });
  handleHost(ch.gitStageHunk, liteCodeService.gitStageHunk.bind(liteCodeService));
  handleHost(ch.gitUnstageHunk, liteCodeService.gitUnstageHunk.bind(liteCodeService));
  handleHost(ch.gitRevertHunk, liteCodeService.gitRevertHunk.bind(liteCodeService));

  handle<SurfaceGitCommitRequest, unknown>(ch.gitCommit, async (payload) => {
    return liteCodeService.gitCommit(await requireHost(payload.hostId), payload);
  });

  handle<SurfaceGitCommitRequest, unknown>(ch.gitCommitAmend, async (payload) => {
    return liteCodeService.gitCommitAmend(await requireHost(payload.hostId), payload);
  });

  handle<SurfaceGitMutationRequest, unknown>(ch.gitUndoLastCommit, async (payload) => {
    return liteCodeService.gitUndoLastCommit(await requireHost(payload.hostId), payload);
  });

  handle<SurfaceGitMutationRequest, unknown>(ch.gitPull, async (payload) => {
    return liteCodeService.gitPull(await requireHost(payload.hostId), payload);
  });

  handle<SurfaceGitMutationRequest, unknown>(ch.gitPush, async (payload) => {
    return liteCodeService.gitPush(await requireHost(payload.hostId), payload);
  });

  handle<SurfaceGitMutationRequest, unknown>(ch.gitFetch, async (payload) => {
    return liteCodeService.gitFetch(await requireHost(payload.hostId), payload);
  });

  handle<SurfaceGitCheckoutRequest, unknown>(ch.gitCheckout, async (payload) => {
    return liteCodeService.gitCheckout(await requireHost(payload.hostId), payload);
  });

  handle<SurfaceGitCreateBranchRequest, unknown>(ch.gitCreateBranch, async (payload) => {
    return liteCodeService.gitCreateBranch(await requireHost(payload.hostId), payload);
  });
  handleHost(ch.gitDeleteBranch, liteCodeService.gitDeleteBranch.bind(liteCodeService));
  handleHost(ch.gitRenameBranch, liteCodeService.gitRenameBranch.bind(liteCodeService));
  handleHost(ch.gitMergeBranch, liteCodeService.gitMergeBranch.bind(liteCodeService));
  handleHost(ch.gitRebaseBranch, liteCodeService.gitRebaseBranch.bind(liteCodeService));
  handleHost(ch.gitCherryPick, liteCodeService.gitCherryPick.bind(liteCodeService));
  handleHost(ch.gitRevertCommit, liteCodeService.gitRevertCommit.bind(liteCodeService));
  handleHost(ch.gitReset, liteCodeService.gitReset.bind(liteCodeService));
  handleHost(ch.gitCreateTag, liteCodeService.gitCreateTag.bind(liteCodeService));
  handleHost(ch.gitTagList, liteCodeService.gitTagList.bind(liteCodeService));
  handleHost(ch.gitDeleteTag, liteCodeService.gitDeleteTag.bind(liteCodeService));

  handle<SurfaceGitStashRequest, unknown>(ch.gitStashPush, async (payload) => {
    return liteCodeService.gitStashPush(await requireHost(payload.hostId), payload);
  });

  handle<SurfaceGitMutationRequest, unknown>(ch.gitStashPop, async (payload) => {
    return liteCodeService.gitStashPop(await requireHost(payload.hostId), payload);
  });
  handleHost(ch.gitStashList, liteCodeService.gitStashList.bind(liteCodeService));
  handleHost(ch.gitStashShow, liteCodeService.gitStashShow.bind(liteCodeService));
  handleHost(ch.gitStashApply, liteCodeService.gitStashApply.bind(liteCodeService));
  handleHost(ch.gitStashDrop, liteCodeService.gitStashDrop.bind(liteCodeService));
  handleHost(ch.gitWorktreeList, liteCodeService.gitWorktreeList.bind(liteCodeService));
  handleHost(ch.gitLogSearch, liteCodeService.gitLogSearch.bind(liteCodeService));

  handle<SurfaceGitGenerateCommitMsgRequest, { message: string }>(ch.gitGenerateCommitMsg, async (payload) => {
    const host = await requireHost(payload.hostId);
    const diffText = await liteCodeService.readDiffForCommitMessage(host, payload.repositoryPath);
    if (!diffText) throw new Error("当前工作区没有可生成提交信息的改动");
    const message = await inlineAiService.generateCommitMessage({
      provider: payload.provider,
      model: payload.model,
      baseUrl: payload.baseUrl,
      diffText,
    });
    return { message };
  });

  handle<SurfaceGitBlameRequest, unknown>(ch.gitBlame, async (payload) => {
    return liteCodeService.gitBlame(await requireHost(payload.hostId), payload);
  });

  handle<SurfaceGitGutterRequest, unknown>(ch.gitGutter, async (payload) => {
    return liteCodeService.gitGutter(await requireHost(payload.hostId), payload);
  });

  handle<SurfaceGitFileHistoryRequest, unknown>(ch.gitFileHistory, async (payload) => {
    return liteCodeService.gitFileHistory(await requireHost(payload.hostId), payload);
  });

  handle<SurfaceGitCompareRequest, unknown>(ch.gitCompareCommits, async (payload) => {
    return liteCodeService.gitCompareCommits(await requireHost(payload.hostId), payload);
  });

  handle<WorkspaceIndexRequest, unknown>(ch.codeIndexStatus, async (payload) => symbolIndex.status(await requireHost(payload.hostId), payload));
  handle<WorkspaceSymbolsRequest, unknown>(ch.codeWorkspaceSymbols, async (payload) => symbolIndex.symbols(await requireHost(payload.hostId), payload));
  handle<SwitchHeaderSourceRequest, unknown>(ch.codeSwitchHeaderSource, async (payload) => symbolIndex.switchHeaderSource(await requireHost(payload.hostId), payload));

  handle<SurfaceSymbolDefRequest, unknown>(ch.symbolDefs, async (payload) => {
    return liteCodeService.findSymbolDefinitions(await requireHost(payload.hostId), payload);
  });

  handle<SurfaceSymbolDefRequest, unknown>(ch.symbolRefs, async (payload) => {
    return liteCodeService.findSymbolReferences(await requireHost(payload.hostId), payload);
  });

  handle<SurfaceTodoScanRequest, unknown>(ch.todoScan, async (payload) => {
    return liteCodeService.scanTodos(await requireHost(payload.hostId), payload);
  });

  handleWithLocality(ch.lspStatus, lspManager.getStatus.bind(lspManager));
  handleWithLocality(ch.lspRestart, lspManager.restart.bind(lspManager));
  handleWithLocality(ch.lspDocumentSync, lspManager.syncDocument.bind(lspManager));
  handleWithLocality(ch.lspDefinition, lspManager.definition.bind(lspManager));
  handleWithLocality(ch.lspReferences, lspManager.references.bind(lspManager));
  handleWithLocality(ch.lspCompletion, lspManager.completion.bind(lspManager));
  handleWithLocality(ch.lspHover, lspManager.hover.bind(lspManager));
  handleWithLocality(ch.lspRenamePreview, lspManager.renamePreview.bind(lspManager));
  handleWithLocality(ch.lspRenameApply, lspManager.renameApply.bind(lspManager));
  handleWithLocality(ch.lspFormat, lspManager.formatDocument.bind(lspManager));

  handle<void, unknown>(ch.aiSecretStatus, async () => {
    return inlineAiService.getSecretStatus();
  });

  handle<{ provider: InlineAiProvider; apiKey: string }, boolean>(ch.aiSecretSet, async (payload) => {
    await inlineAiService.setSecret(payload.provider, payload.apiKey);
    return true;
  });

  handle<{ provider: InlineAiProvider }, boolean>(ch.aiSecretClear, async (payload) => {
    await inlineAiService.clearSecret(payload.provider);
    return true;
  });
  handle(ch.aiTestConnection, (req: InlineAiTestRequest) => inlineAiService.testConnection(req));
  handle(ch.aiListModels, (req: InlineAiTestRequest) => inlineAiService.listModels(req));

  handle<InlineAiRunRequest, unknown>(ch.aiInlineRun, async (payload) => {
    return inlineAiService.run(payload);
  });

  handle<{ requestId: string }, void>(ch.aiInlineCancel, (payload) => {
    inlineAiService.cancel(payload.requestId);
  });

  handle<CodePopoutPayload, { open: boolean }>(ch.codePopoutOpen, (payload) => {
    return popoutManager.open(payload);
  });

  handle<CodePopoutDockRequest | undefined, boolean>(ch.codePopoutDock, (payload, event) => {
    if (payload?.transfer && !popoutManager.isTrustedEvent(event)) return false;
    return popoutManager.dock(payload);
  });

  handle<CodeTransferReceipt, void>(ch.codePopoutReady, (receipt, event) => {
    popoutManager.transferReady(receipt, popoutManager.isTrustedEvent(event));
  });

  handle<void, { open: boolean; payload?: CodePopoutPayload }>(ch.codePopoutState, () => {
    return popoutManager.getState();
  });

  const pendingSendAcks = new Map<
    string,
    {
      resolve: (result: { ok: boolean; error?: string }) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  handle<CodeSendToAgentRequest, { ok: boolean; error?: string }>(ch.codeSendToAgent, (payload) => {
    const main = options.window();
    if (!main || main.isDestroyed()) {
      return { ok: false, error: "Main window is not available" };
    }
    const logTarget = payload.gitLabLogTarget;
    if (logTarget) {
      if (payload.reviewReceiptId) return { ok: false, error: "A GitLab log cannot carry a review receipt." };
      const source = popoutManager.getState().payload?.gitLabLogSource;
      if (!source || source.hostId !== logTarget.hostId || source.sessionId !== logTarget.sessionId
        || source.directory !== logTarget.sourceDirectory || !logTarget.repositoryPath?.startsWith("/")
        || !isPathInsideOrEqual(logTarget.repositoryPath, source.directory)) {
        return { ok: false, error: "The source session for this GitLab log has changed. Reopen it from the session." };
      }
    }
    const requestId = randomUUID();
    return new Promise<{ ok: boolean; error?: string }>((resolve) => {
      const timer = setTimeout(() => {
        pendingSendAcks.delete(requestId);
        resolve({ ok: false, error: "Timed out waiting for Agent terminal paste confirmation" });
      }, 5_000);
      pendingSendAcks.set(requestId, { resolve, timer });
      emitToMain({
        type: "send-to-agent",
        ...(logTarget ? { gitLabLogTarget: logTarget } : {}),
        requestId,
        prompt: payload.prompt,
        ...(typeof payload.reviewReceiptId === "string" && payload.reviewReceiptId.length === 36 ? { reviewReceiptId: payload.reviewReceiptId } : {}),
        focusMain: payload.focusMain,
      });
      if (payload.focusMain) {
        if (main.isMinimized()) main.restore();
        main.focus();
      }
    });
  });

  handle<{ requestId: string; ok: boolean; error?: string }, void>(
    ch.codeSendToAgentAck,
    (payload) => {
      const pending = pendingSendAcks.get(payload.requestId);
      if (!pending) return;
      clearTimeout(pending.timer);
      pendingSendAcks.delete(payload.requestId);
      pending.resolve({ ok: Boolean(payload.ok), ...(payload.error ? { error: payload.error } : {}) });
    },
  );

  handle<{ page: "codeEditor" | "shortcuts" }, void>(ch.codeOpenSettings, (payload) => {
    emitToMain({ type: "open-settings", page: payload.page });
    const main = options.window();
    if (main && !main.isDestroyed()) {
      if (main.isMinimized()) main.restore();
      main.focus();
    }
  });

  handle<SurfaceWindowAdjustRequest, SurfaceWindowAdjustResult>(ch.windowAdjust, (payload, event) => {
    const trustedMain = options.trustedMainWindowSender ?? options.trustedSender;
    if (!trustedMain(event)) throw new Error("Untrusted IPC sender");
    if (!payload || typeof payload.expanded !== "boolean" || typeof payload.panelWidth !== "number" || !Number.isFinite(payload.panelWidth)) {
      throw new Error("Invalid surface window adjust request");
    }
    return options.adjustSurfaceWindow?.(payload) ?? { expanded: payload.expanded, appliedDeltaWidth: 0 };
  });

  const detach = (): void => {
    markdownPopouts.dispose();
    markdownLifetime.abort();
    markdownLifetime = new AbortController();
    for (const owner of watchOwners.values()) owner.release();
    markdownWatches.dispose();
    previewGeneration += 1;
    htmlPreviews.clear();
    for (const watch of watches.values()) watch.controller.abort();
    watches.clear();
    for (const [reqId, pending] of pendingSendAcks.entries()) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: "Window detached before paste confirmation" });
      pendingSendAcks.delete(reqId);
    }
    watchService.dispose();
    webHost.detach();
    popoutManager.dispose();
  };

  const dispose = (): Promise<void> => {
    for (const channel of registered) ipcMain.removeHandler(channel);
    detach();
    symbolIndex.dispose();
    inlineAiService.dispose();
    codeServers.dispose();
    tunnels.dispose();
    return Promise.all([lspManager.dispose(), htmlPreviews.dispose()]).then(() => undefined);
  };

  const browser: AgentBrowserController = {
    ...webHost.createBrowserController(),
    list: () => webHost.listTabSummaries(),
    open: (url, id) => webHost.openUrl(url, id),
    inspect: (id) => webHost.inspectTab(id),
    screenshot: (id) => webHost.captureDesktopScreenshot(id),
    diagnostics: (id) => webHost.getDesktopDiagnostics(id),
  };
  const guardedBrowser = runtime && createAgentBrowserGateway({
    browser, runtime, caller: options.browserCaller,
    resolveTabId: (id) => webHost.resolveTabId(id),
    documentId: (id) => webHost.documentId(id),
    markAgent: (id) => webHost.setDriver(id, "agent"),
    canAccessProtected: (caller) => {
      const owner = options.window();
      return !!owner && !owner.isDestroyed() && !owner.webContents.isDestroyed()
        && (caller === "cli" || (options.isBrowserCallerActive?.() ?? true));
    },
    approve: async ({ caller, profileId, site, action }) => {
      const owner = options.window();
      if (!owner || owner.isDestroyed() || owner.webContents.isDestroyed()) return false;
      const { response } = await dialog.showMessageBox(owner, {
        type: "warning", buttons: ["Deny", "Allow for 15 minutes"], defaultId: 0, cancelId: 0,
        message: `Allow browser access to ${site}?`,
        detail: `Caller: ${caller}\nProfile: ${profileId}\nRequested action: ${action}\n\nAccess includes navigation, diagnostics, page inspection and screenshots of this site.`,
      });
      return response === 1 && owner === options.window() && !owner.isDestroyed() && !owner.webContents.isDestroyed();
    },
  });

  return {
    detach,
    dispose,
    invalidateHost(hostId) {
      for (const [sender, owner] of watchOwners) {
        for (const request of owner.requests.values()) {
          if (request.hostId === hostId) stopMarkdownWatch(sender, request);
        }
        for (const [key, request] of owner.workspaces) {
          if (request.hostId !== hostId) continue;
          stopWorkspaceWatch(request, sender.id);
          owner.workspaces.delete(key);
        }
        if (!owner.requests.size && !owner.workspaces.size) owner.release();
      }
      codeServers.invalidateHost(hostId);
      tunnels.invalidateHost(hostId);
    },
    setProxy: (settings, env) => webHost.setProxy(settings, env),
    proxySession: () => webHost.getProxySession(),
    isTrustedPopoutEvent: (event) => popoutManager.isTrustedEvent(event),
    browser: guardedBrowser ?? browser,
  };
}
