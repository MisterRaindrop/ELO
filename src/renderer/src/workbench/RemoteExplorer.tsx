import { useEffect, useRef, useState } from "react";
import { confirmAction } from "../components/ConfirmSheet";
import {
  BackSymbol,
  ChevronSymbol,
  CloseSymbol,
  DocumentSymbol,
  DownloadSymbol,
  ForwardSymbol,
  ImageSymbol,
  LinkArrowSymbol,
  RefreshSymbol,
  TrashSymbol,
  UploadSymbol,
} from "./symbols";

import type {
  Language,
  PreparedRemoteFileDrag,
  RemoteDirectoryEntry,
  RemoteDirectoryListing,
  RemoteFileDownloadResult,
  RemoteEntriesUploadResult,
} from "../../../shared/contracts";

export interface RemoteExplorerState {
  requestedPath?: string;
  listing?: RemoteDirectoryListing;
  loading: boolean;
  error?: string;
}

interface RemoteExplorerProps {
  state?: RemoteExplorerState;
  initialPath?: string;
  isLocalHost?: boolean;
  language: Language;
  onNavigate(path?: string): void;
  onReadDirectory?(path: string): Promise<RemoteDirectoryListing>;
  onOpenFile(entry: RemoteDirectoryEntry): void;
  onUploadFiles(files: File[], remoteDirectory: string): Promise<void>;
  onUploadEntries?(remoteDirectory: string): Promise<RemoteEntriesUploadResult>;
  onDownloadFile(entry: RemoteDirectoryEntry): Promise<RemoteFileDownloadResult>;
  onDeleteEntry?(entry: RemoteDirectoryEntry): Promise<void>;
  onPrepareFileDrag(entry: RemoteDirectoryEntry): Promise<PreparedRemoteFileDrag>;
  onStartFileDrag(token: string): void;
  onRefresh(): void;
}

const labels = {
  "zh-CN": {
    path: "远端目录",
    localPath: "本机目录",
    retry: "重试",
    localLoading: "正在读取本机目录…",
    back: "后退",
    forward: "前进",
    loading: "正在读取远端目录…",
    empty: "这个目录是空的",
    hint: "双击文件夹进入，双击文件在标签页中打开。",
    truncated: "目录内容较多，仅显示前 5000 项。",
    uploadDrop: "松开以上传文件或文件夹到当前远端目录",
    uploading: "正在上传",
    uploadComplete: "上传完成",
    downloading: "正在准备下载",
    downloadComplete: "下载完成",
    dragReady: "文件或文件夹已准备好；如果没有开始拖出，请再拖一次。",
    download: "下载",
    upload: "上传",
    expand: (name: string) => `展开 ${name}`,
    collapse: (name: string) => `收起 ${name}`,
    deleting: "正在删除",
    deleteComplete: "删除完成",
    delete: "删除",
    confirmDeleteFile: (name: string) => `确定永久删除“${name}”吗？此操作不可恢复。`,
    confirmDeleteFolder: (name: string) => `确定永久删除文件夹“${name}”及其中所有内容吗？此操作不可恢复。`,
    noDirectory: "请先打开一个远端目录",
    refresh: "刷新",
    symbolicLink: "符号链接",
  },
  en: {
    path: "Remote directory",
    localPath: "Local directory",
    retry: "Retry",
    localLoading: "Reading local directory…",
    back: "Back",
    forward: "Forward",
    loading: "Reading remote directory…",
    empty: "This directory is empty",
    hint: "Double-click folders to enter and files to open them in a tab.",
    truncated: "This directory is large. Only the first 5,000 entries are shown.",
    uploadDrop: "Drop files or folders into the current remote directory",
    uploading: "Uploading",
    uploadComplete: "Upload complete",
    downloading: "Preparing download",
    downloadComplete: "Download complete",
    dragReady: "The file or folder is ready. Drag it again if the Finder drag did not start.",
    download: "Download",
    upload: "Upload",
    expand: (name: string) => `Expand ${name}`,
    collapse: (name: string) => `Collapse ${name}`,
    deleting: "Deleting",
    deleteComplete: "Deleted",
    delete: "Delete",
    confirmDeleteFile: (name: string) => `Permanently delete “${name}”? This cannot be undone.`,
    confirmDeleteFolder: (name: string) => `Permanently delete “${name}” and all of its contents? This cannot be undone.`,
    noDirectory: "Open a remote directory first",
    refresh: "Refresh",
    symbolicLink: "Symbolic link",
  },
} as const;

/** Keep host diagnostics out of the file tree and explain the next useful action. */
export function directoryErrorMessage(reason: string, language: Language): string {
  const zh = language === "zh-CN";
  if (/ENOENT|ENOTDIR|not a directory/i.test(reason)) {
    return zh ? "找不到目录，请检查路径。" : "Directory not found. Check the path.";
  }
  if (/EACCES|EPERM|permission denied/i.test(reason)) {
    return zh ? "没有读取目录的权限，请检查访问权限。" : "Access denied. Check directory permissions.";
  }
  if (/SSH|RemoteCommandError|ETIMEDOUT|ECONNREFUSED/i.test(reason)) {
    return zh ? "无法读取目录，请检查主机连接后重试。" : "Could not read the directory. Check the host connection and try again.";
  }
  if (/No active Host/i.test(reason)) return zh ? "请先选择主机。" : "Select a host first.";
  return zh ? "无法读取目录，请检查路径和访问权限。" : "Could not read the directory. Check the path and permissions.";
}

export function RemoteExplorer({
  state,
  initialPath,
  isLocalHost,
  language,
  onNavigate,
  onReadDirectory = async () => {
    throw new Error("Remote directory expansion is unavailable");
  },
  onOpenFile,
  onUploadFiles,
  onUploadEntries = async () => ({ status: "cancelled" }),
  onDownloadFile,
  onDeleteEntry = async () => undefined,
  onPrepareFileDrag,
  onStartFileDrag,
  onRefresh,
}: RemoteExplorerProps): React.JSX.Element {
  const t = labels[language];
  const directoryLabel = isLocalHost ? t.localPath : t.path;
  const loadingLabel = isLocalHost ? t.localLoading : t.loading;
  const currentDirectory = state?.error || state?.loading ? undefined : state?.listing?.path;
  const displayedPath = currentDirectory ?? state?.requestedPath ?? initialPath ?? "";
  const [path, setPath] = useState(displayedPath);
  const [dropActive, setDropActive] = useState(false);
  const [navigation, setNavigation] = useState(() => ({
    paths: displayedPath ? [displayedPath] : [] as string[],
    index: displayedPath ? 0 : -1,
  }));
  const [selectedEntry, setSelectedEntry] = useState<RemoteDirectoryEntry>();
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => new Set());
  const [childListings, setChildListings] = useState<Record<string, RemoteDirectoryListing>>({});
  const [childLoading, setChildLoading] = useState<Set<string>>(() => new Set());
  const [childErrors, setChildErrors] = useState<Record<string, string>>({});
  const [uploading, setUploading] = useState(false);
  const [transferMessage, setTransferMessage] = useState<{ error?: boolean; text: string }>();
  // The main process discards prepared files ten minutes after prepare resolves.
  // Refresh a minute early so an expired token is never reused on a later drag.
  const preparedDragTokens = useRef(new Map<string, { token: string; expiresAt: number }>());
  const preparingDragFiles = useRef(new Map<string, Promise<PreparedRemoteFileDrag>>());
  // Path most recently requested from this explorer. The remote side answers
  // with the resolved path (`pwd -P`), which differs for symlinks or typed
  // paths with a trailing slash; that answer replaces the requested history
  // slot instead of being pushed after it, otherwise Back would reopen the
  // unresolved path, resolve again and trap the user on the same folder.
  const pendingNavigation = useRef<string | undefined>(undefined);
  const directoryReadGeneration = useRef(0);
  useEffect(() => { directoryReadGeneration.current += 1; }, [displayedPath]);

  useEffect(() => {
    setPath(displayedPath);
    if (!displayedPath) return;
    const requested = pendingNavigation.current;
    if (state?.loading || state?.error) return;
    pendingNavigation.current = undefined;
    setNavigation((current) => {
      if (current.paths[current.index] === displayedPath) return current;
      if (requested !== undefined && current.paths[current.index] === requested) {
        const paths = [...current.paths];
        paths[current.index] = displayedPath;
        if (current.index > 0 && paths[current.index - 1] === displayedPath) {
          paths.splice(current.index, 1);
          return { paths, index: current.index - 1 };
        }
        return { paths, index: current.index };
      }
      return {
        paths: [...current.paths.slice(0, current.index + 1), displayedPath],
        index: current.index + 1,
      };
    });
  }, [displayedPath, state?.loading, state?.error]);

  const navigateTo = (nextPath: string | undefined, record = true): void => {
    if (!nextPath) return;
    setSelectedEntry(undefined);
    directoryReadGeneration.current += 1;
    pendingNavigation.current = nextPath;
    if (record) {
      setNavigation((current) => {
        if (current.paths[current.index] === nextPath) return current;
        return {
          paths: [...current.paths.slice(0, current.index + 1), nextPath],
          index: current.index + 1,
        };
      });
    }
    onNavigate(nextPath);
  };

  const moveInHistory = (direction: -1 | 1): void => {
    const nextIndex = navigation.index + direction;
    const nextPath = navigation.paths[nextIndex];
    if (!nextPath) return;
    setNavigation((current) => ({ ...current, index: nextIndex }));
    setSelectedEntry(undefined);
    directoryReadGeneration.current += 1;
    pendingNavigation.current = nextPath;
    onNavigate(nextPath);
  };

  const downloadEntry = (entry: RemoteDirectoryEntry): void => {
    setTransferMessage({ text: `${t.downloading}: ${entry.name}` });
    void onDownloadFile(entry).then((result) => {
      setTransferMessage(result.status === "completed"
        ? { text: `${t.downloadComplete}: ${entry.name}` }
        : undefined);
    }).catch((reason: unknown) => {
      setTransferMessage({ error: true, text: errorText(reason) });
    });
  };

  const toggleDirectory = (entry: RemoteDirectoryEntry): void => {
    if (expandedPaths.has(entry.path)) {
      setExpandedPaths((current) => {
        const next = new Set(current);
        next.delete(entry.path);
        return next;
      });
      return;
    }
    setExpandedPaths((current) => new Set(current).add(entry.path));
    if (childListings[entry.path] || childLoading.has(entry.path)) return;
    loadChildDirectory(entry.path);
  };

  const loadChildDirectory = async (directory: string, generation = directoryReadGeneration.current): Promise<void> => {
    setChildLoading((current) => new Set(current).add(directory));
    setChildErrors((current) => {
      const next = { ...current };
      delete next[directory];
      return next;
    });
    try {
      const listing = await onReadDirectory(directory);
      if (generation === directoryReadGeneration.current) {
        setChildListings((current) => ({ ...current, [directory]: listing }));
      }
    } catch (reason) {
      if (generation === directoryReadGeneration.current) {
        setChildErrors((current) => ({ ...current, [directory]: errorText(reason) }));
      }
    } finally {
      if (generation === directoryReadGeneration.current) {
        setChildLoading((current) => {
          const next = new Set(current);
          next.delete(directory);
          return next;
        });
      }
    }
  };

  // Refresh visible expanded folders with at most three remote reads in flight.
  const refresh = (): void => {
    // The parent refreshes the last successful listing. Retry the requested path explicitly
    // when that listing is missing or belongs to a different directory.
    if (!currentDirectory) {
      const target = state?.error ? displayedPath : path.trim() || displayedPath;
      if (target) navigateTo(target);
      else onNavigate();
      return;
    }
    const directories: string[] = [];
    const collectVisible = (entries: RemoteDirectoryEntry[]): void => {
      for (const entry of entries) {
        if (entry.kind !== "directory" || !expandedPaths.has(entry.path)) continue;
        directories.push(entry.path);
        collectVisible(childListings[entry.path]?.entries ?? []);
      }
    };
    collectVisible(state?.listing?.entries ?? []);
    const generation = ++directoryReadGeneration.current;
    setChildListings({});
    setChildErrors({});
    setChildLoading(new Set());
    onRefresh();
    let next = 0;
    const worker = async (): Promise<void> => {
      while (generation === directoryReadGeneration.current && next < directories.length) {
        const directory = directories[next++];
        await loadChildDirectory(directory, generation);
      }
    };
    for (let index = 0; index < Math.min(3, directories.length); index++) void worker();
  };

  const renderEntries = (entries: RemoteDirectoryEntry[], depth = 0): React.JSX.Element[] => entries.map((entry) => {
    const expanded = entry.kind === "directory" && expandedPaths.has(entry.path);
    const childListing = childListings[entry.path];
    return (
      <div className="remote-browser__tree-node" key={entry.path}>
        <div
          className={`remote-browser__entry${selectedEntry?.path === entry.path ? " selected" : ""}`}
          role="treeitem"
          aria-level={depth + 1}
          aria-expanded={entry.kind === "directory" ? expanded : undefined}
          aria-selected={selectedEntry?.path === entry.path}
          tabIndex={0}
          title={entry.path}
          style={{ "--remote-entry-depth": depth } as React.CSSProperties}
          draggable={entry.kind === "file" || entry.kind === "directory"}
          onClick={() => setSelectedEntry(entry)}
          onDoubleClick={() => {
            if (entry.kind === "directory") navigateTo(entry.path);
            else if (entry.kind === "file") onOpenFile(entry);
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            if (entry.kind === "directory") navigateTo(entry.path);
            else if (entry.kind === "file") onOpenFile(entry);
          }}
          onDragStart={(event) => {
            if (entry.kind !== "file" && entry.kind !== "directory") return;
            event.preventDefault();
            event.stopPropagation();
            const preparedToken = preparedDragTokens.current.get(entry.path);
            if (preparedToken && Date.now() < preparedToken.expiresAt) {
              onStartFileDrag(preparedToken.token);
              return;
            }
            setTransferMessage({ text: `${t.downloading}: ${entry.name}` });
            const pending = preparingDragFiles.current.get(entry.path) ?? onPrepareFileDrag(entry);
            preparingDragFiles.current.set(entry.path, pending);
            void pending.then((prepared) => {
              preparedDragTokens.current.set(entry.path, { token: prepared.token, expiresAt: Date.now() + 9 * 60_000 });
              preparingDragFiles.current.delete(entry.path);
              setTransferMessage({ text: t.dragReady });
              onStartFileDrag(prepared.token);
            }).catch((reason: unknown) => {
              preparingDragFiles.current.delete(entry.path);
              setTransferMessage({ error: true, text: errorText(reason) });
            });
          }}
        >
          {entry.kind === "directory" ? (
            <button
              className="remote-browser__directory-toggle"
              type="button"
              title={expanded ? t.collapse(entry.name) : t.expand(entry.name)}
              aria-label={expanded ? t.collapse(entry.name) : t.expand(entry.name)}
              onDoubleClick={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                setSelectedEntry(entry);
                toggleDirectory(entry);
              }}
            >
              <span className="remote-browser__chevron" aria-hidden="true"><ChevronSymbol expanded={expanded} size={11} /></span>
              <FolderIcon open={expanded} />
            </button>
          ) : (
            <span className={`remote-browser__entry-icon remote-browser__entry-icon--${entry.kind}`} aria-hidden="true">
              <EntryIcon entry={entry} />
            </span>
          )}
          <span>{entry.name}</span>
          {entry.symbolicLink ? <small className="remote-browser__link-badge" title={t.symbolicLink} aria-label={t.symbolicLink}><LinkArrowSymbol /></small> : null}
          <span className="remote-browser__entry-actions">
            <button
              className="remote-browser__entry-action remote-browser__entry-action--delete"
              type="button"
              title={`${t.delete} ${entry.name}`}
              data-tooltip={t.delete}
              aria-label={`${t.delete} ${entry.name}`}
              onDoubleClick={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                const message = entry.kind === "directory" && !entry.symbolicLink
                  ? t.confirmDeleteFolder(entry.name)
                  : t.confirmDeleteFile(entry.name);
                void confirmAction({
                  title: t.delete,
                  message,
                  confirmLabel: t.delete,
                  danger: true,
                }).then((confirmed) => {
                  if (!confirmed) return;
                  setTransferMessage({ text: `${t.deleting}: ${entry.name}` });
                  void onDeleteEntry(entry).then(() => {
                    setSelectedEntry((current) => current?.path === entry.path ? undefined : current);
                    setChildListings((current) => Object.fromEntries(
                      Object.entries(current).map(([directory, listing]) => [directory, {
                        ...listing,
                        entries: listing.entries.filter((candidate) => candidate.path !== entry.path),
                      }]),
                    ));
                    setTransferMessage({ text: `${t.deleteComplete}: ${entry.name}` });
                  }).catch((reason: unknown) => {
                    setTransferMessage({ error: true, text: errorText(reason) });
                  });
                });
              }}
            >
              <TrashSymbol />
            </button>
          </span>
        </div>
        {expanded ? (
          <div className="remote-browser__children" role="group">
            {childLoading.has(entry.path) ? <div className="remote-browser__tree-message" style={{ "--remote-entry-depth": depth + 1 } as React.CSSProperties}>{loadingLabel}</div> : null}
            {childErrors[entry.path] ? (
              <div className="remote-browser__tree-message remote-browser__tree-message--error" role="alert"
                style={{ "--remote-entry-depth": depth + 1 } as React.CSSProperties}>
                {directoryErrorMessage(childErrors[entry.path], language)}
                <button type="button" className="remote-browser__retry" onClick={() => void loadChildDirectory(entry.path)}>{t.retry}</button>
              </div>
            ) : null}
            {childListing ? renderEntries(childListing.entries, depth + 1) : null}
            {childListing && !childListing.entries.length ? <div className="remote-browser__tree-message" style={{ "--remote-entry-depth": depth + 1 } as React.CSSProperties}>{t.empty}</div> : null}
          </div>
        ) : null}
      </div>
    );
  });

  const uploadFiles = (files: File[], directory = currentDirectory): void => {
    if (!directory) {
      setTransferMessage({ error: true, text: t.noDirectory });
      return;
    }
    if (!files.length) return;
    setTransferMessage({ text: `${t.uploading}: ${files.map((file) => file.name).join(", ")}` });
    void onUploadFiles(files, directory).then(() => {
      setTransferMessage({ text: `${t.uploadComplete}: ${files.length}` });
    }).catch((reason: unknown) => {
      setTransferMessage({ error: true, text: errorText(reason) });
    });
  };

  const chooseUpload = (directory = currentDirectory): void => {
    if (!directory) {
      setTransferMessage({ error: true, text: t.noDirectory });
      return;
    }
    setUploading(true);
    setTransferMessage({ text: t.uploading });
    void onUploadEntries(directory).then((result) => {
      if (result.status === "cancelled") {
        setTransferMessage(undefined);
        return;
      }
      const summary = result.files.length === 1
        ? result.files[0].name
        : String(result.files.length);
      setTransferMessage({ text: `${t.uploadComplete}: ${summary}` });
    }).catch((reason: unknown) => {
      setTransferMessage({ error: true, text: errorText(reason) });
    }).finally(() => setUploading(false));
  };

  return (
    <div
      className={`remote-browser${dropActive ? " remote-browser--drop-active" : ""}`}
      data-directory-navigation="true"
      onMouseUp={(event) => {
        if (event.button !== 3 && event.button !== 4) return;
        event.preventDefault();
        event.stopPropagation();
        moveInHistory(event.button === 3 ? -1 : 1);
      }}
      onAuxClick={(event) => {
        if (event.button !== 3 && event.button !== 4) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onDragEnter={(event) => {
        if (!hasLocalFiles(event.dataTransfer)) return;
        event.preventDefault();
        setDropActive(true);
      }}
      onDragOver={(event) => {
        if (!hasLocalFiles(event.dataTransfer)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
        setDropActive(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropActive(false);
      }}
      onDrop={(event) => {
        if (!hasLocalFiles(event.dataTransfer)) return;
        event.preventDefault();
        setDropActive(false);
        const files = Array.from(event.dataTransfer.files);
        uploadFiles(files);
      }}
    >
      {dropActive ? <div className="remote-browser__drop-target">{t.uploadDrop}</div> : null}
      <form
        className="remote-browser__toolbar"
        onSubmit={(event) => {
          event.preventDefault();
          navigateTo(path.trim() || undefined);
        }}
      >
        <button
          type="button"
          title={t.back}
          aria-label={t.back}
          disabled={navigation.index <= 0 || state?.loading}
          onClick={() => moveInHistory(-1)}
        >
          <BackSymbol />
        </button>
        <button
          type="button"
          title={t.forward}
          aria-label={t.forward}
          disabled={navigation.index < 0 || navigation.index >= navigation.paths.length - 1 || state?.loading}
          onClick={() => moveInHistory(1)}
        >
          <ForwardSymbol />
        </button>
        <label>
          <span>{directoryLabel}</span>
          <input
            aria-label={directoryLabel}
            value={path}
            placeholder="/root/project"
            onChange={(event) => setPath(event.target.value)}
          />
        </label>
        <button
          type="button"
          title={t.upload}
          aria-label={t.upload}
          disabled={!currentDirectory || state?.loading || uploading}
          onClick={() => chooseUpload()}
        >
          <UploadSymbol />
        </button>
        <button
          type="button"
          title={selectedEntry ? `${t.download} ${selectedEntry.name}` : t.download}
          data-tooltip={t.download}
          aria-label={selectedEntry ? `${t.download} ${selectedEntry.name}` : t.download}
          disabled={!currentDirectory || !selectedEntry || state?.loading}
          onClick={() => selectedEntry && downloadEntry(selectedEntry)}
        >
          <DownloadSymbol />
        </button>
        <button
          type="button"
          title={t.refresh}
          aria-label={t.refresh}
          disabled={state?.loading || (!state?.error && !displayedPath && !path.trim())}
          onClick={refresh}
        >
          <RefreshSymbol />
        </button>
      </form>

      {state?.error ? (
        <div className="remote-browser__error" role="alert">
          <span>{directoryErrorMessage(state.error, language)}</span>
          <button type="button" className="remote-browser__retry" disabled={state.loading} onClick={refresh}>{t.retry}</button>
        </div>
      ) : state?.loading && (!state.listing || state.requestedPath !== state.listing.path) ? (
        <div className="remote-browser__status">{loadingLabel}</div>
      ) : state?.listing?.entries.length ? (
        <div className="remote-browser__entries" role="tree" aria-label={directoryLabel}>
          {state.listing.truncated ? <div className="remote-browser__limit">{t.truncated}</div> : null}
          {renderEntries(state.listing.entries)}
        </div>
      ) : state?.listing ? (
        <div className="remote-browser__status">
          <strong>{t.empty}</strong>
          <span>{t.hint}</span>
        </div>
      ) : (
        <div className="remote-browser__status">{t.hint}</div>
      )}
      {transferMessage ? (
        <div className={`remote-browser__transfer${transferMessage.error ? " remote-browser__transfer--error" : ""}`} role="status">
          <span>{transferMessage.text}</span>
          <button type="button" aria-label={language === "zh-CN" ? "关闭提示" : "Dismiss"} title={language === "zh-CN" ? "关闭提示" : "Dismiss"} onClick={() => setTransferMessage(undefined)}><CloseSymbol size={10} /></button>
        </div>
      ) : null}
    </div>
  );
}

function hasLocalFiles(dataTransfer: DataTransfer): boolean {
  return Array.from(dataTransfer.types).includes("Files");
}

function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function FolderIcon({ open }: { open: boolean }): React.JSX.Element {
  return (
    <svg viewBox="0 0 20 16" aria-hidden="true">
      <path d="M1.5 3.5h6l1.8 2h9.2v8.8H1.5z" />
      {open ? <path d="M2 7h16l-1.7 7.3H1.5z" /> : null}
    </svg>
  );
}

function EntryIcon({ entry }: { entry: RemoteDirectoryEntry }): React.JSX.Element {
  const extension = entry.name.toLowerCase().split(".").at(-1);
  if (["png", "jpg", "jpeg", "gif", "webp", "svg"].includes(extension ?? "")) return <ImageSymbol />;
  return <DocumentSymbol />;
}
